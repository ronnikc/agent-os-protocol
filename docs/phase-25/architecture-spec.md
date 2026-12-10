<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 25 Architecture Specification — Policy Impact Simulation, Dynamic Team Composer, Native CI/CD SARIF & Polyglot v1.1 Parity

[Phase 25 README](README.md) · [Risk & Gaps Register](risk-and-gaps-register.md)

---

## 1. Policy-as-Code Impact Simulator & Risk-Tiered Approval Routing (`AO-25A`)

### 1.1 Offline Policy Impact Simulator (`packages/protocol-core/src/policy-simulator.ts`)
CLI: `agent-os policy simulate --baseline <current.json> --candidate <draft.json> --traces <file-or-dir> [--include-attacks] [--json]`

Evaluates a candidate `PolicyRuleSet` / Mandate profile against:
1. Historical execution traces / `.agent-os-audit.json` bundles (extracting action class, origin, tool name, spend amount, delegation depth, and baseline verdict).
2. Optional adversarial regression fixtures (from Phase 22's 42-attack catalogue — enabled by default via `--include-attacks`).

Produces a deterministic `PolicySimulationReport`:
- `schemaVersion: 'agent-os-policy-simulation/v1'`
- `baselinePolicySha256`, `candidatePolicySha256`
- `totalEventsEvaluated`, `newlyBlocked[]`, `newlyAllowed[]`, `unchangedCount`
- `spendDeltaUsd`, `spendDeltaMicroCcd`
- `securityRegressions[]`: any known attack or previously blocked critical action that becomes `allow` under the candidate policy.
- `verdict: 'safe_to_promote' | 'review_required' | 'blocked_regression'`
- `simulationSha256`: canonical SHA-256 digest of the report payload.

**Fail-Closed Invariants:**
- `POLICY_SIMULATION_WEAKENS_SECURITY`: If `securityRegressions.length > 0`, simulation returns non-zero exit code and blocks automatic promotion even if the operator passes `--promote`.
- `POLICY_CANNOT_BYPASS_HUMAN_RECEIPT`: Any candidate rule attempting to set `skipHumanReceipt: true` or `autoApproveCritical: true` on spend, egress mutation, or secret-touching actions is rejected outright before simulation begins.

### 1.2 Risk-Tiered Approval Router (`routeApprovalPolicy`)
Maps any structured action envelope `{ actionType, domain, riskTier, spendUsd, spendMicroCcd, touchesProduction }` through an ordered `ApprovalRoutingPolicy` (`rules[]` + `defaultRule`):
- Returns `{ matchedRuleId, requiredQuorum: { m, n }, allowedRoles[], requirePasskeyOrHardware, maxReceiptTtlSeconds, requireMakerChecker }`.
- Enforces **monotonic hardening**: risk tier `critical` can never downgrade below `m >= 1` signed human `DecisionReceipt`, and unmatched high/critical actions fail closed with `APPROVAL_ROUTE_UNMATCHED`.
- Integrated into loopback Panel `POST /api/ops/policy/simulate` (workspace-jailed, read-only) with a live Control Plane card showing newly blocked / newly allowed / security regression badges.

---

## 2. Dynamic Team Composer & Governed DAG Orchestrator (`AO-25B`)

### 2.1 Team Composition Engine (`packages/protocol-core/src/team-composer.ts`)
CLI: `agent-os compose "<goal>" [--max-agents 5] [--max-budget-usd 5] [--max-budget-ccd 10] [--risk auto|low|medium|high|critical] [--dry-run] [--json]`

Builds on Phase 24's WeakMap-cached IDF `routeTaskAcrossRoster` (`roster-auditor.ts`):
1. **Intent Decomposition & Multi-Domain Matching:** Splits the goal into capability facets (e.g., Concordium smart contracts, security audit, backend API, CI/CD, compliance, frontend UX), scores all 100 specialist agents, and greedily selects a minimal non-redundant set (`2 <= teamSize <= maxAgents`, default cap `6`) ensuring pairwise Jaccard overlap among selected builders stays below `0.35`.
2. **Automatic Maker-Checker Pairing:** Classifies goal risk (`low | medium | high | critical`). Whenever the goal touches security, cryptography, smart contracts, payments/x402, compliance, or production deployment, the composer MUST attach an independent specialist reviewer node from the `auditing` cohort (e.g., `security-auditor`, `concordium-contract-auditor`, `red-team-adversarial-tester`, `code-audit-falsifier`) whose upstream edge depends on the builder node(s). Fails closed with `COMPOSER_MISSING_REVIEWER` if a high/critical plan lacks an independent reviewer.
3. **Governed DAG Construction:** Emits a cycle-free `ComposedTeamPlan` (`schemaVersion: 'agent-os-team-plan/v1'`):
   - `nodes[]`: `{ id, agentSlug, role: 'lead' | 'builder' | 'reviewer' | 'verifier', dependsOn[], delegationScope: { allowedTools[], allowedPaths[], maxDepth }, budgetCapUsd, budgetCapMicroCcd, verifierGate }`
   - `edges[]`: `{ from, to, handoffArtifact }`
   - **Budget Conservation Invariant:** `sum(nodes.budgetCapUsd) <= planBudgetCapUsd` and `sum(nodes.budgetCapMicroCcd) <= planBudgetCapMicroCcd`; any overflow fails closed with `COMPOSER_BUDGET_OVERFLOW`.
   - **Acyclic Graph Invariant:** Kahn topological sort verifies `0` cycles (`COMPOSER_DAG_CYCLE_DETECTED`).
   - **Deterministic Digest:** `planSha256` bound to a single human `DecisionReceipt` approval before dispatch.
4. **Panel Team Composer Modal:** Adds `POST /api/ops/team/compose` (loopback) and a **"Compose Team"** button in `agent-os-panel/tabs/agents.js` allowing operators to type a goal, inspect the generated specialist DAG + Maker-Checker edges + budget breakdown, edit agent slots, and materialize the plan into Kanban tasks after approval.

---

## 3. Native SARIF 2.1.0, Reusable GitHub Action & Zero-Config IDE Connectors (`AO-25C`)

### 3.1 Shared SARIF 2.1.0 & JUnit Exporter (`packages/protocol-core/src/sarif-exporter.ts`)
Zero-dependency serializer conforming to OASIS **SARIF v2.1.0** (`https://json.schemastore.org/sarif-2.1.0.json`) and standard JUnit XML:
- Normalizes findings from:
  1. `agent-os audit code --format sarif|junit|json`
  2. `agent-os concordium contract audit <path> --format sarif|junit|json`
  3. `agent-os audit attacks --format sarif|junit|json`
  4. `agent-os roster audit --format sarif|junit|json`
- Guarantees POSIX relative `artifactLocation.uri`, 1-indexed `startLine`, `ruleId`, `level` (`error` / `warning` / `note`), deterministic `partialFingerprints.primaryLocationLineHash`, and zero secret leakage in snippets.

### 3.2 Reusable Composite GitHub Action (`actions/agent-os-gate/action.yml`)
Drop-in composite action supporting inputs:
- `mode`: `code-audit` | `concordium-contract-audit` | `roster-audit` | `receipt-verify`
- `target-path`: workspace path or diff base
- `max-budget-usd`: hard cost cap (default `0` for offline static modes)
- `sarif-output`: path to write `.sarif` report (ready for `github/codeql-action/upload-sarif@v3`)
- `fail-on`: `critical` | `high` | `medium`

### 3.3 Zero-Config IDE & Agent Connector (`agent-os/scripts/connect-cli.ts`)
CLI: `agent-os connect <claude|codex|cursor|vscode|mcp> [--workspace <dir>] [--apply] [--restore <backup>] [--json]`
- **Dry-Run Default:** Without `--apply`, prints exact unified diff of the config file it would write (`.mcp.json`, `.vscode/mcp.json`, `.cursor/mcp.json`, `.claude/settings.local.json`, or Codex MCP snippet).
- **Reversible Backups:** `--apply` creates a timestamped `.agent-os-connect-backup.<ts>.json` before atomic write and supports instant rollback via `--restore`.
- **Secret Isolation Invariant:** Scans generated config blocks and refuses to write if any API key, private key, vault path, or token literal is detected (`CONNECT_SECRET_EXPOSURE_BLOCKED`).

---

## 4. Full 4-Language Open Protocol `v1.1` + `DelegationChain` Parity & `crates.io` Publishing (`AO-25D`)

### 4.1 Polyglot Parity Scope (TypeScript, Python, Go, Rust)
All four governance bridges (`packages/protocol-core`, `sdks/python/agent_os_bridge`, `sdks/go/agentosbridge`, `sdks/rust/agent-os-bridge`) must implement and pass identical golden vectors for:
1. **Open Protocol `v1.0`** (18 golden vectors in `spec/v1/vectors/`): canonical JSON, `terms_digest` (both `structured-terms` and `summary-only`), `payload_digest`, Ed25519 signature verification, spend-cap refusal codes, and audit bundle hash chains.
2. **Open Protocol `v1.1`** (6 golden vectors in `spec/v1.1/vectors/`):
   - Optional `workload_identity` (`oauth-wag+jwt` claim binding; enforces `WAG_CANNOT_REPLACE_HUMAN_RECEIPT`).
   - Optional `vop_close_match` receipt metadata binding.
   - Optional `pq_cosignature` envelope handling: fails closed (`PQ_VERIFIER_UNAVAILABLE` / `PQ_SIGNATURE_INVALID`) whenever a receipt mandates a hybrid PQ co-signature without a verified PQ provider, while remaining 100% backward-compatible with `v1.0` receipts lacking PQ fields.
3. **Hierarchical `DelegationChain` Verification:**
   - Strict subset attenuation check across `actions`, `origins`, `maxSpendUsd`, `maxSpendMicroCcd`, and `expiresAt` (`DELEGATION_ATTENUATION_VIOLATION`).
   - `maxDelegationDepth` cap (`DELEGATION_DEPTH_EXCEEDED`).
   - Cascading revocation check against revoked DID / grant ID set (`DELEGATION_CHAIN_REVOKED`) and `rootHumanDid` extraction.

### 4.2 Rust `crates.io` & Go Module Publishing Pipeline
- **`sdks/rust/agent-os-bridge/Cargo.toml`:** Complete crates.io metadata (`readme`, `homepage`, `documentation`, `keywords`, `categories`, `include` allowlist so test artifacts never bloat the crate).
- **`.github/workflows/publish-sdk.yml` → `publish-rust` job:**
  - Runs `cargo test --manifest-path sdks/rust/agent-os-bridge/Cargo.toml --locked` and `cargo package --manifest-path sdks/rust/agent-os-bridge/Cargo.toml --locked`.
  - Uploads the `.crate` archive as a workflow artifact and attaches it to the GitHub Release on `v*.*.*` tags.
  - On version tags (when `dry_run != 'true'`), publishes to `crates.io` using `secrets.CARGO_REGISTRY_TOKEN` (idempotent: checks `crates.io` API first to skip already-published versions; skips gracefully with a clear notice when `CARGO_REGISTRY_TOKEN` is not configured yet).
- **Go Sub-Module Tagging (`sdks/go/agentosbridge`):** Document and verify clean `go test ./...` + `go vet ./...` with semver sub-module release tag convention (`sdks/go/agentosbridge/v3.5.0`) so `go get github.com/ronnikc/agent-os-protocol/sdks/go/agentosbridge@v3.5.0` works natively via Go proxy.
- **CI 4-Language Conformance Matrix:** `verify-polyglot-conformance.ts` emits a machine-readable JSON & Markdown matrix proving every vector category across TS, Python, Go, and Rust.

---

## 5. Self-Healing Ops, Safe `doctor --fix` & Digest-Preserving Memory Compaction (`AO-25E`)

### 5.1 Safe `agent-os doctor --fix` (`agent-os/scripts/doctor-fix.ts`)
CLI: `agent-os doctor --fix [--apply] [--json]`
- **Strict Target Allowlist (Safe Only):**
  1. Remove orphaned/stale PID and `.lock` files whose owning process is dead.
  2. Run SQLite `PRAGMA wal_checkpoint(TRUNCATE)` and `PRAGMA integrity_check` on local Lobby/Memory DBs when WAL exceeds threshold.
  3. Re-run `scripts/sync-roster-catalog.mjs` when `agents-list.json` is drifted.
  4. Remove expired temp cache files inside `.agent-os/cache/`.
- **Hard Forbidden List (`DOCTOR_FIX_FORBIDDEN_TARGET`):** Strictly refuses to touch `.vault-device-key`, `.env`, wallet keystores, `mandates/`, `receipts/`, or `.agent-os-audit.json` files under any flag combination.
- Defaults to `--dry-run` plan output; requires `--apply` to mutate allowed targets.

### 5.2 Digest-Preserving Memory & Trace Compactor (`packages/memory/src/memory-compactor.ts`)
CLI: `agent-os memory compact [--older-than-days 30] [--dry-run] [--json]`
- Deduplicates identical normalized diary notes in SQLite FTS5 while keeping highest-confidence timestamps and provenance links.
- Archives aged execution trace bodies into a gzipped JSONL archive while storing a **Compaction Anchor Record** (`compactedFromIndex`, `compactedToIndex`, `archivedTraceCount`, `preservedChainHeadSha256`, `archiveSha256`).
- Verifies chain continuity before and after compaction; aborts and rolls back atomically on any digest discrepancy (`COMPACT_CHAIN_BREAK_PREVENTED`).

### 5.3 Panel System Health Strip (`GET /api/ops/system-health`)
Loopback endpoint reporting read-only runtime telemetry (Node RSS MB, uptime, SQLite WAL bytes, pending doctor fixes count, last compaction timestamp, and configured probe reachability flags) rendered cleanly in the Panel Ops header without leaking env vars or secrets.

---

## 6. Interactive `/try/` Playground v2 (`AO-25F`)
Extends `apps/website/try/index.html` using pure browser JavaScript + W3C WebCrypto (`connect-src 'none'` compatible, zero external requests, zero wallets required):
- **Tab 1 — Cryptographic DecisionReceipt:** Existing Ed25519 keygen, canonical JSON, `terms_digest`, live sign & tamper check.
- **Tab 2 — 100-Agent SmartDispatch & Team Composer:** Embedded compact index of all 100 specialist agents + pure-JS IDF router + Maker-Checker DAG composer so visitors type any goal and see the exact specialists, DAG edges, and budget split in `< 5 ms`.
- **Tab 3 — Concordium Contract Auditor & Policy Impact Simulator:** Built-in vulnerable & clean `concordium-std` Rust contract presets (or user-pasted code) running all 8 `CCD-SC-001..008` static rules live in-browser, plus interactive policy rule toggles running live trace + attack regression simulation.

---

## 7. Refusal & Error Codes Introduced in Phase 25

| Code | Component | Trigger |
|---|---|---|
| `POLICY_SIMULATION_WEAKENS_SECURITY` | `policy-simulator.ts` | Candidate policy allows an adversarial fixture or previously blocked critical action |
| `POLICY_CANNOT_BYPASS_HUMAN_RECEIPT` | `policy-simulator.ts` | Candidate policy attempts to disable human `DecisionReceipt` enforcement on gated actions |
| `APPROVAL_ROUTE_UNMATCHED` | `policy-simulator.ts` | High/critical action has no matching approval route and fails closed |
| `COMPOSER_MISSING_REVIEWER` | `team-composer.ts` | High/critical composed team plan lacks an independent Maker-Checker reviewer node |
| `COMPOSER_BUDGET_OVERFLOW` | `team-composer.ts` | Sum of per-node USD or micro-CCD budgets exceeds operator plan cap |
| `COMPOSER_DAG_CYCLE_DETECTED` | `team-composer.ts` | Composed team DAG contains a circular dependency |
| `CONNECT_SECRET_EXPOSURE_BLOCKED` | `connect-cli.ts` | Generated IDE/MCP config snippet contains a secret, key, or token literal |
| `PQ_VERIFIER_UNAVAILABLE` | Go / Rust / Python / TS bridges | Receipt requires hybrid PQ co-signature verification without an active PQ provider |
| `DOCTOR_FIX_FORBIDDEN_TARGET` | `doctor-fix.ts` | Auto-remediation attempted on protected key, vault, mandate, or audit artifact |
| `COMPACT_CHAIN_BREAK_PREVENTED` | `memory-compactor.ts` | Memory/trace compaction detected a SHA-256 audit chain discontinuity and rolled back |
