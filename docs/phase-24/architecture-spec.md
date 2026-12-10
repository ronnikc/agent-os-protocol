<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 24 Architecture Specification — Concordium Smart Contract Toolkit, Roster Governance & SmartDispatch-100

[Phase 24 README](README.md) · [Risk & Gaps Register](risk-and-gaps-register.md)

---

## 1. Concordium Smart Contract Developer Toolkit (`packages/concordium-commerce/src/concordium-contract-toolkit.ts`)

### 1.1 Strategic Boundary
Agent OS Protocol's own escrow runtime remains strictly zero-contract (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`, waiting for Concordium Protocol-Level Logic). The Phase 24 toolkit is a **developer-facing scaffold, static security auditor, and binary `Serial` ABI verifier** inside `@agent-os-protocol/concordium-commerce` so `concordium-smart-contract-engineer`, `concordium-contract-auditor`, and external builders can author, audit, and integrate Concordium Rust/WASM smart contracts (`concordium-std` v10/v11) with deterministic offline verification.

### 1.2 Contract Templates (`scaffoldConcordiumContract`)
Supports three production-grade, zero-placeholder `concordium-std` templates emitted in-memory or to disk (`agent-os concordium contract init <template> --name <crate> --out <dir>`):
1. **`cis2-token`** — Minimal CIS-2 fungible/semi-fungible token module implementing `supports` (CIS-0), `balanceOf`, `operatorOf`, `updateOperator`, `transfer` (state updated strictly before CIS-2 receiver hook `invoke_contract`), and `tokenMetadata`.
2. **`cis4-credential`** — Issuer-controlled CIS-4 verifiable credential registry (`register_credential`, `revoke_credential`, `credential_status`, `issuer`, `supports` CIS-0/CIS-4) with `ctx.sender()` owner enforcement and bounded storage.
3. **`guarded-registry`** — Access-controlled on-chain registry pattern (inspired by Payee Book / Agent Registry patterns) with explicit `only_owner` guard, `ensure!` error enum, `Serial` binary parameter schema, and matching TypeScript encoder/decoder module.

Every generated template includes:
- `Cargo.toml` pinned to `concordium-std = "10"` + `crate-type = ["cdylib", "rlib"]`
- `src/lib.rs` passing all 8 static security rules cleanly (`0` findings)
- `abi-encoders.ts` with byte-exact TypeScript `Serial` binary encoders + golden hex test cases
- `README.md` documenting optional `cargo concordium build --schema-embed` and `cargo concordium test` commands (explicitly noting no keys are stored or managed by the toolkit).

### 1.3 Deterministic 8-Class Concordium Static Security Auditor (`auditConcordiumContractSource`)
Pure TypeScript AST/lexical + control-flow heuristic analyzer requiring **zero Rust toolchain** (runs identically on Ubuntu, macOS, Windows, and inside Desktop Panel loopback API):

| Rule ID | Severity | Vulnerability Class | Detection Signal |
|---|---|---|---|
| `CCD-SC-001` | `critical` | **Reentrancy / State-After-`invoke_contract`** | `host.invoke_contract(...)` or `invoke_transfer(...)` followed by `host.state_mut()` / `state.insert(...)` without checks-effects-interactions ordering (or mutable `#[receive(mutable)]` missing reentrancy guard). |
| `CCD-SC-002` | `high` | **`ctx.invoker()` vs `ctx.sender()` Authorization Confusion** | Using `ctx.invoker()` for privileged owner/admin checks instead of `ctx.sender()` (allows malicious intermediate contracts to impersonate the original transaction initiator). |
| `CCD-SC-003` | `high` | **Missing Access Control on Mutating `#[receive]`** | `#[receive(..., mutable)]` entrypoint modifying privileged state (`owner`, `admin`, `paused`, `mint`, `burn`, `withdraw`, `revoke`, `upgrade`) without a `ctx.sender()` / `only_owner` / `ensure!` guard. |
| `CCD-SC-004` | `high` | **Unchecked Arithmetic / Overflow / Lossy `as` Cast** | Arithmetic on `Amount`, `TokenAmount`, balances, or fees using `+`/`-`/`*` without `checked_add`/`checked_sub`/`checked_mul`/`saturating_*`, or narrowing `as u32`/`as u16`/`as u8` casts on amounts/indices. |
| `CCD-SC-005` | `medium` | **Unbounded Iteration / Energy (NRG) DoS** | Loops iterating over entire `StateMap` / `StateSet` / unbounded `Vec` inside a `#[receive]` entrypoint without pagination (`limit`/`cursor`) bounds. |
| `CCD-SC-006` | `medium` | **Panic / `unwrap()` / `expect()` in Contract Entrypoint** | `.unwrap()`, `.expect(`, `panic!(`, or `unreachable!(` inside `#[init]`/`#[receive]` instead of returning typed `Result<_, Error>` via `ensure!` / `?`. |
| `CCD-SC-007` | `medium` | **CIS-0 `supports` Standard Mismatch** | Contract declares CIS-2 or CIS-4 methods (`transfer`/`balanceOf` or `credential_status`) without implementing a `supports` (`CIS-0`) entrypoint advertising the corresponding `StandardIdentifier`. |
| `CCD-SC-008` | `critical` | **Hardcoded Private Key / Secret Material** | High-entropy hex/PEM/mnemonic key literals or custodial secret strings embedded in contract source (`CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS`). |

Output format (`ConcordiumContractAuditReport`):
- `schemaVersion: 'agent-os-concordium-contract-audit/v1'`
- `auditedFiles: string[]`
- `findings: ConcordiumContractFinding[]` (each citing exact `file`, `line`, `ruleId`, `severity`, `snippet`, `remediation` — verified against real lines on disk!)
- `summary: { critical, high, medium, low, passed }`
- `auditSha256`: canonical SHA-256 over the report payload (verifiable offline)

### 1.4 Byte-Exact `Serial` Binary ABI Verifier (`verifyConcordiumSerialAbi`)
Provides reusable little-endian `Serial` primitives compatible with `concordium-std`:
- `encodeConcordiumU8`, `encodeConcordiumU16Le`, `encodeConcordiumU32Le`, `encodeConcordiumU64Le`, `encodeConcordiumU128Le`
- `encodeConcordiumBytesLenU16`, `encodeConcordiumStringU16`, `encodeConcordiumStringU32`
- `encodeConcordiumContractAddress(index, subindex)` (16-byte LE `u64 + u64`)
- `encodeConcordiumAccountAddressBase58(account)` (32-byte decoded raw payload via Base58Check verification)
- `verifyConcordiumSerialAbi(vectors)`: replays golden TypeScript↔Rust `Serial` parameter vectors and fails closed (`CONCORDIUM_ABI_VECTOR_MISMATCH`) on any single-byte divergence.

---

## 2. Roster Quality Auditor & Catalog Synchronizer (`AO-24B`)

### 2.1 Deterministic Roster Auditor (`packages/protocol-core/src/roster-auditor.ts`)
CLI: `agent-os roster audit [--json] [--max-overlap 0.55]`

Validates the entire shipped roster + skill registry offline:
1. **Structural Schema Check:** Every `agent-os/sub-agents/agents/<slug>.md` must contain:
   - `Title:`, `Keywords:`, `Slug:` (matching filename), `Scope:`, `Last updated:`
   - `## Available Skills`, `## Startup Protocol`, `## Key Rules`, `## Verification Evidence`
2. **Skill Integrity Check:**
   - Every skill referenced in every agent file MUST exist at `agent-os/sub-agents/skills/<skill>/SKILL.md` (`ROSTER_DANGLING_SKILL_REF`).
   - Every skill directory in `agent-os/sub-agents/skills/` MUST be bound to at least one specialist agent (`ROSTER_ORPHAN_SKILL`).
   - Every `SKILL.md` must have valid v1.1.0 YAML frontmatter (`name`, `description`, `version`).
3. **Anti-Bloat Non-Overlap Check:**
   - Computes pairwise Jaccard similarity across normalized `(Keywords ∪ Scope tokens)` for all $\binom{N}{2}$ agent pairs.
   - Fails closed (`ROSTER_EXCESSIVE_OVERLAP`) if any pair exceeds `maxOverlap` (default `0.55`), proving mathematically that none of the 100 agents are thin duplicates of each other.
4. **Preset Integrity Check:**
   - Every agent slug in `agent-os-panel/presets.json` MUST exist in the roster (`ROSTER_UNKNOWN_PRESET_AGENT`).
5. **Deterministic Digest:** Emits `rosterAuditSha256` over sorted agent slugs, skill slugs, preset keys, and check verdicts.

### 2.2 Automated Catalog Synchronizer (`scripts/sync-roster-catalog.mjs`)
Single source of truth:
- `agent-os/sub-agents/agents/*.md` (+ explicit cohort metadata table in `scripts/roster-taxonomy.mjs`)
- `agent-os/sub-agents/skills/*/SKILL.md` (+ explicit category metadata table in `scripts/roster-taxonomy.mjs`)

Running `node scripts/sync-roster-catalog.mjs` deterministically updates (with `--check` dry-run mode for CI):
1. `agent-os-panel/agents-list.json` — full 100-agent static fallback list with `slug`, `name`, `scope`, `keywords`, `cohort`, `skills`, `system_prompt`
2. `agent-os/sub-agents/README.md` — 100-agent division table + directory
3. `agent-os/sub-agents/skills/README.md` — 100-skill registry table + agent bindings
4. `apps/website/index.html` — roster filter buttons (`All Cohorts (100 Agents)` + per-cohort counts), all 100 `.roster-card` elements, skills catalog heading (`The 100-Skill Bundled Catalog`), category filter buttons (`All Categories (100 Skills)` + per-category counts), and all 100 `.skill-card` elements — bounded by clear HTML marker comments (`<!-- ROSTER_CATALOG_START -->` .. `<!-- ROSTER_CATALOG_END -->`, `<!-- SKILLS_CATALOG_START -->` .. `<!-- SKILLS_CATALOG_END -->`) so surrounding layout/CSS/scripts are never disturbed!

---

## 3. SmartDispatcher 100-Agent Routing & Panel UX (`AO-24E`)

### 3.1 SmartDispatcher Scaling & 100-Task Benchmark
- Ensure `SmartDispatcher` (`packages/memory/` / `agent-os/scripts/`) scores candidate agents using normalized slug + keyword + scope + skill token weights (with IDF-style rarity boost so hyper-specific keywords like `concordium-std`, `oauth-wag+jwt`, `ml-dsa-65`, `fizzl-fzdl-v1`, `cyclonedx`, `tauri` route directly to the exact specialist rather than a generic `backend`/`security` catch-all!).
- `npm run verify-smart-dispatch-100` runs **100 canonical domain tasks** (1 per specialist agent) and asserts:
  - Top-1 accuracy `>= 85%` and Top-3 accuracy `>= 95%`
  - p95 dispatch latency `< 5 ms` across all 100 agents
  - Zero unhandled exceptions or empty-route fallbacks

### 3.2 Panel 100-Agent Search/Cohort UX & Concordium Audit Control Plane Card
- **`agent-os-panel/tabs/agents.js`:** Adds cohort filter pills (`All (100)`, `Engineering`, `Auditing`, `CMS & Platform`, `Growth & Sales`) + live debounced search box filtering by agent title, slug, keyword, or bound skill so users can locate any of the 100 agents in `< 2` keystrokes.
- **`agent-os/scripts/panel-routes/ops-routes.ts`:** Adds loopback `POST /api/ops/concordium-contract/audit` accepting either `{ sourceCode, fileName }` or `{ relativePath }` (jailed strictly inside `activeWorkspaceDir` with path-traversal block) and returning `ConcordiumContractAuditReport`.
- **`agent-os-panel/tabs/control-plane-live.js`:** Adds a **Concordium Contract Auditor** card showing finding counts, severity badges, rule IDs (`CCD-SC-001`..`008`), and deterministic `auditSha256`.

---

## 4. Refusal & Error Codes Introduced in Phase 24

| Code | Component | Trigger |
|---|---|---|
| `CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS` | `concordium-contract-toolkit.ts` | Private key / mnemonic / secret detected in contract source or init options |
| `CONCORDIUM_ABI_VECTOR_MISMATCH` | `concordium-contract-toolkit.ts` | Encoded binary `Serial` bytes diverge from golden Rust `concordium-std` vector |
| `ROSTER_DANGLING_SKILL_REF` | `roster-auditor.ts` | Agent references a skill missing from `agent-os/sub-agents/skills/` |
| `ROSTER_ORPHAN_SKILL` | `roster-auditor.ts` | Bundled skill is not referenced by any specialist agent |
| `ROSTER_EXCESSIVE_OVERLAP` | `roster-auditor.ts` | Two agents exceed the Jaccard keyword/scope overlap ceiling |
| `ROSTER_UNKNOWN_PRESET_AGENT` | `roster-auditor.ts` | Team preset references a non-existent agent slug |
| `SMART_DISPATCH_PRECISION_BELOW_THRESHOLD` | `verify-smart-dispatch-100.ts` | 100-agent routing precision falls below top-3 `95%` or latency exceeds `5 ms` p95 |
