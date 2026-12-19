<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Autonomous Team Composition, Policy Impact Simulation & CI/CD Governance Guide

This guide covers the production governance, multi-agent DAG composition, CI/CD SARIF integration, 4-language Open Protocol `v1.1` parity, and self-healing operations shipped in **Phase 25**.

---

## 1. Policy-as-Code Impact Simulation & Risk-Tiered Approval Routing

Before rolling out a tightened or modified `PolicyRuleSet` or mandate, replay historical traces and adversarial regression fixtures offline:

```bash
# Simulate candidate policy against baseline + recorded traces + adversarial attack fixtures
npx agent-os policy simulate \
  --baseline policies/baseline.json \
  --candidate policies/candidate.json \
  --traces .agent-os/traces/ \
  --json

# Evaluate risk-tiered approval routing for a concrete action envelope
npx agent-os policy route \
  --policy policies/approval-routing.json \
  --action '{"actionType":"pay-x402","domain":"commerce","riskTier":"critical","spendUsd":250}' \
  --json
```

**Fail-Closed Invariants:**
- `POLICY_CANNOT_BYPASS_HUMAN_RECEIPT` — Rejects any policy or rule attempting `skipHumanReceipt: true`, `autoApproveCritical: true`, or `requireHumanReceipt: false` on gated high/critical actions.
- `POLICY_SIMULATION_WEAKENS_SECURITY` — Blocks promotion if any adversarial fixture or previously blocked high/critical call becomes `allow`.
- `APPROVAL_ROUTE_UNMATCHED` — Fails closed when a `high` or `critical` action has no matching approval route.

---

## 2. Dynamic Team Composer & Governed DAG Orchestrator

Automatically assemble a minimal 2–6 specialist team from the 100-agent Century Roster for any multi-domain goal:

```bash
npx agent-os compose \
  "Audit our Concordium CIS-2 smart contract, wire x402 VoP billing, and verify WAG auth" \
  --max-agents 5 \
  --max-budget-usd 5 \
  --max-budget-ccd 10 \
  --json
```

Every `ComposedTeamPlan` enforces:
- Valid slugs from the 100-agent roster (`COMPOSER_UNKNOWN_AGENT`)
- Pairwise builder Jaccard overlap `< 0.35`
- Independent `auditing` Maker-Checker reviewer attached to every `high` / `critical` goal (`COMPOSER_MISSING_REVIEWER`)
- Exact USD / micro-CCD budget conservation (`COMPOSER_BUDGET_OVERFLOW`)
- Acyclic dependency DAG verified via Kahn topological sort (`COMPOSER_DAG_CYCLE_DETECTED`)
- Deterministic `planSha256` bound to a single human `DecisionReceipt` approval

You can also compose teams interactively in the Panel (**Agents → Compose Team**), backed by loopback `POST /api/ops/team/compose`.

---

## 3. Native SARIF 2.1.0, JUnit XML, GitHub Action & Zero-Config IDE Connect

All four audit CLIs emit OASIS **SARIF 2.1.0** (compatible with GitHub Code Scanning PR annotations) and **JUnit XML**:

```bash
npx agent-os audit code --dir packages/ --format sarif --out code-audit.sarif
npx agent-os concordium contract audit contracts/ --format sarif --out concordium.sarif
npx agent-os audit attacks --format junit --out attacks-junit.xml
npx agent-os roster audit --format sarif --out roster.sarif
```

Drop the reusable composite GitHub Action into any repository via `actions/agent-os-gate/action.yml` (see [actions/agent-os-gate/README.md](../actions/agent-os-gate/README.md)).

Wire the Agent OS MCP server into Claude Code, Codex CLI, Gemini CLI, OpenCode, Cursor, or VS Code with safe dry-run previews and reversible backups. Each target writes that client's own config file: `.mcp.json` (Claude Code; `mcp` is an alias), `$CODEX_HOME/config.toml` (Codex, user-wide), `.gemini/settings.json`, `opencode.json`, `.cursor/mcp.json`, or `.vscode/mcp.json`. The registered server is the Agent OS Lobby MCP server, bridged to your local Panel (`--lobby-url` to point elsewhere).

```bash
# Preview the resulting config (writes 0 files)
npx agent-os connect cursor --workspace .
```

```bash
# Apply atomically; prints a backup id (backups are kept outside the workspace)
npx agent-os connect cursor --workspace . --apply
```

```bash
# Restore the previous config (removes the file if apply created it)
npx agent-os connect cursor --workspace . --restore <backupId>
```

Unparseable or symlinked config files are refused rather than overwritten, and restore refuses files edited since apply unless you pass `--force`. Generated payloads are scanned and rejected if any secret/token literal is present (`CONNECT_SECRET_EXPOSURE_BLOCKED`).

---

## 4. 4-Language Open Protocol `v1.1` Parity, `crates.io` & Go Sub-Module Publishing

TypeScript, Python (`agent-os-bridge`), Go (`sdks/go/agentosbridge`), and Rust (`agent-os-protocol-bridge` in `sdks/rust/agent-os-bridge`) all enforce byte-identical Open Protocol `v1.0` (18 vectors), Open Protocol `v1.1` (6 vectors: `vop-close-match`, `workload-identity`, `pq-cosignature` with fail-closed `PQ_VERIFIER_UNAVAILABLE`), and hierarchical `DelegationChain` verification (`DELEGATION_ATTENUATION_VIOLATION`, `DELEGATION_DEPTH_EXCEEDED`, `DELEGATION_CHAIN_REVOKED`).

### Publishing Setup for Maintainers
- **Rust (`crates.io` crate `agent-os-protocol-bridge`):** `.github/workflows/publish-sdk.yml` includes `publish-rust` (runs `cargo test`, `cargo package`, stages the `.crate` for the `github-release` owner job that attaches it to the GitHub Release, and publishes `agent-os-protocol-bridge` idempotently when `secrets.CARGO_REGISTRY_TOKEN` is configured; skips cleanly if unset).
- **Go (`proxy.golang.org`):** Push a Go sub-module tag matching the release version: `git tag sdks/go/agentosbridge/v3.5.0 && git push origin sdks/go/agentosbridge/v3.5.0`.

---

## 5. Self-Healing Ops & Digest-Preserving Memory Compaction

```bash
# Dry-run safe local diagnostics (prunes dead locks, checkpoints oversized SQLite WAL, clears expired cache)
npx agent-os doctor --fix
npx agent-os doctor --fix --apply

# Archive aged hash-chained execution traces to gzipped JSONL while preserving unbroken SHA-256 chain head
npx agent-os memory compact --traces .agent-os/traces.json --older-than-days 30 --archive .agent-os/archives/traces.jsonl.gz --dry-run
```

`doctor --fix` unconditionally refuses to touch `.vault-device-key`, `.env*`, wallets, `mandates/`, `receipts/`, `.agent-os-audit.json`, or key files (`DOCTOR_FIX_FORBIDDEN_TARGET`). `memory compact` verifies pre/post chain continuity and rolls back atomically on any digest discrepancy (`COMPACT_CHAIN_BREAK_PREVENTED`).
