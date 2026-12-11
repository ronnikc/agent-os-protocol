<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 25 — Autonomous Production Governance: Policy Impact Simulation, Dynamic Team Composer, Native CI/CD SARIF & Polyglot v1.1 Parity (`v3.5.0`)

**Status** — **Implemented on `main` (Ready for `v3.5.0` Release)** · Sprints `25.0.0`–`25.5.0` implemented and verified end-to-end across dual-OS CI. See [Release Evidence](release-evidence.md) and [Autonomous Team Composition & Policy Simulation Guide](../autonomous-team-composition-and-policy-simulation.md).

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Phase 24 plan](../phase-24/README.md) · [Phase 23 plan](../phase-23/README.md)

---

## Release objective

Phase 24 (`v3.4.0`) scaled Agent OS Protocol to its **100 Specialist Agents × 100 Bundled Skills / 16 Team Presets** Century Roster, delivered the offline Concordium Smart Contract Developer Toolkit (`init` / 8-rule `audit` / `Serial` `verify-abi`), shipped the zero-overlap Roster Quality Auditor (`0.2063` max pairwise Jaccard overlap across 4,950 pairs), proved `SmartDispatch-100` (`100%` top-1/top-3 at `< 1.25 ms` p95), and aligned Fizzl's `fizzl-fzdl-v1` offline verifier with Frits's finalized test vector and live TypeSafe Jev verdicts.

**Phase 25 (`v3.5.0`) turns that capability depth into effortless production adoption across engineering teams, CI/CD pipelines, polyglot services, and autonomous multi-agent swarms:**

1. **Policy-as-Code Impact Simulator & Risk-Tiered Approval Routing (`AO-25A`):** Replay recorded execution traces, `.agent-os-audit.json` bundles, and the Phase 22 adversarial attack fixtures against any candidate `PolicyRuleSet` / Mandate offline *before* rollout (`agent-os policy simulate`), emitting a deterministic SHA-256 Policy Impact Report with a fail-closed security regression guard (`POLICY_SIMULATION_WEAKENS_SECURITY`), paired with declarative risk-tiered `ApprovalRouter` rules and an interactive Panel Policy Simulator card.
2. **Dynamic Team Composer & Governed DAG Orchestrator (`AO-25B`):** Upgrade `SmartDispatch-100` from single-agent routing to automatic multi-agent team assembly (`composeTeamPlan` / `agent-os compose "<goal>"`) that selects 2–6 non-overlapping specialists from the 100-agent roster, builds a typed Dependency DAG with mandatory independent Maker-Checker reviewers on high-risk goals (`COMPOSER_MISSING_REVIEWER`), slices per-node `DelegationChain` scopes and FinOps USD/CCD budgets (`COMPOSER_BUDGET_OVERFLOW`), and surfaces a 1-approval **Team Composer** modal in the Panel.
3. **Native SARIF 2.1.0, Reusable GitHub Action & Zero-Config IDE Connectors (`AO-25C`):** Emit industry-standard **SARIF 2.1.0** and **JUnit XML** across `agent-os audit code`, `agent-os concordium contract audit`, `agent-os audit attacks`, and `agent-os roster audit`; ship a drop-in composite GitHub Action (`actions/agent-os-gate/`) for PR-diff code/contract auditing with Code Scanning integration; and add safe, dry-run-previewed `agent-os connect <claude|codex|cursor|vscode|mcp>` wiring that never touches user secrets (`CONNECT_SECRET_EXPOSURE_BLOCKED`).
4. **Full 4-Language Open Protocol `v1.1` & `DelegationChain` Polyglot Parity + `crates.io` Publishing (`AO-25D`):** Bring Go (`sdks/go/agentosbridge`) and Rust (`sdks/rust/agent-os-bridge`) to 100% byte-identical parity with TypeScript and Python across Open Protocol `v1.1` (`workload_identity`, `vop_close_match`, fail-closed `pq_cosignature` guard) and hierarchical `DelegationChain` attenuation + cascading revocation; add `cargo package --locked` verification, a `publish-rust` (`crates.io`) job in `.github/workflows/publish-sdk.yml`, Go sub-module tag release instructions, and a CI-generated 4-Language Conformance Matrix.
5. **Self-Healing Ops, Safe `doctor --fix` & Digest-Preserving Memory Compaction (`AO-25E`):** Ship dry-run-first `agent-os doctor --fix` for safe, non-destructive local remediation (stale PID/locks, SQLite WAL checkpoint/vacuum, drifted catalogs, stale sockets) while strictly blocking any mutation of keys, vaults, mandates, or audit logs (`DOCTOR_FIX_FORBIDDEN_TARGET`), paired with `agent-os memory compact` (deduplicating FTS5 diaries and archiving aged traces without breaking SHA-256 audit chains — `COMPACT_CHAIN_BREAK_PREVENTED`) and a Panel System Health strip.
6. **Interactive `/try/` Playground v2, Phase 25 E2E Gate & Release Readiness (`AO-25F`):** Expand the zero-wallet client-side `/try/` playground with two new pure-browser WebCrypto tabs (**100-Agent SmartDispatch & Team Composer** and **Concordium Contract Auditor & Policy Impact Simulator**), wire `verify-phase25-e2e` and all Phase 25 gates into `npm run verify-all`, publish `docs/autonomous-team-composition-and-policy-simulation.md`, and run Chromium visual QA across desktop and mobile viewports.

> **Strategic Boundaries Preserved & Explicitly Parked Items:**
> - **Fizzl Live `/delivery/:tx` Smoke Test & Concordium Daily Mainnet Anchor (`{"FZDL":1,...}`) — Parked:** Fizzl's production `/delivery/:tx` endpoint and daily mainnet anchor launch on Saturday, Dec 12, 2026. Live endpoint smoke testing and on-chain anchor memo verification are intentionally parked for a subsequent phase once Frits publishes live production transactions, avoiding speculative wiring against an unlaunched service.
> - **Agent OS Core Escrow Remains Zero-Contract (`PLL-Ready`):** Core escrow stays in `PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'` awaiting Concordium's native Protocol-Level Logic (PLL) upgrade.
> - **Non-Custodial & Human-in-the-Loop Invariants:** Neither Policy Simulation, Dynamic Team Composition, `doctor --fix`, nor `agent-os connect` can ever bypass human cryptographic `DecisionReceipt` signatures (`POLICY_CANNOT_BYPASS_HUMAN_RECEIPT`), read/export vault secrets (`CONNECT_SECRET_EXPOSURE_BLOCKED`), or mutate private keys/mandates (`DOCTOR_FIX_FORBIDDEN_TARGET`).
> - **Honest Offline vs. Live Claims:** All Phase 25 CI verification gates run 100% deterministically offline on Ubuntu and Windows with zero network or third-party registry dependencies; `publish-rust` gracefully skips live `crates.io` upload until the team configures `CARGO_REGISTRY_TOKEN` or crates.io Trusted Publishing.

---

## Architecture overview

```mermaid
flowchart TB
    POL["Policy Impact Simulator & ApprovalRouter (25.0)\n(agent-os policy simulate · Risk-Tiered Signers)"]
    COMP["Dynamic Team Composer & Governed DAG (25.1)\n(100-Agent IDF + Maker-Checker + DelegationChain)"]
    DEVX["SARIF 2.1.0, GitHub Action & IDE Connect (25.2)\n(actions/agent-os-gate · agent-os connect)"]
    POLY["4-Language Open Protocol v1.1 Parity (25.3)\n(TS · Python · Go · Rust + crates.io Workflow)"]
    OPS["Self-Healing Ops & Memory Compactor (25.4)\n(agent-os doctor --fix · Digest-Safe Compact)"]
    TRY["Interactive /try/ v2 & Phase 25 E2E Gate (25.5)\n(Pure Browser WebCrypto · verify-phase25-e2e)"]

    POL --> COMP
    COMP --> DEVX
    POLY --> DEVX
    POL --> OPS
    COMP --> TRY
    POL --> TRY
    DEVX --> TRY
    POLY --> TRY
    OPS --> TRY
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [25.0.0 — Policy-as-Code Impact Simulator & Risk-Tiered Approval Routing (`AO-25A`)](sprint-25.0.0.md) | `packages/protocol-core/src/policy-simulator.ts` (`simulatePolicyImpact`, `routeApprovalPolicy`), CLI `agent-os policy simulate`, fail-closed `POLICY_SIMULATION_WEAKENS_SECURITY` & `POLICY_CANNOT_BYPASS_HUMAN_RECEIPT`, Panel `POST /api/ops/policy/simulate` & live card | `npm run verify-policy-simulator` · `npm run verify-attack-catalogue` |
| [25.1.0 — Dynamic Team Composer & Governed DAG Orchestrator (`AO-25B`)](sprint-25.1.0.md) | `packages/protocol-core/src/team-composer.ts` (`composeTeamPlan`), 2–6 specialist DAG assembly over 100-agent roster, mandatory Maker-Checker pairing (`COMPOSER_MISSING_REVIEWER`), budget & `DelegationChain` slicing (`COMPOSER_BUDGET_OVERFLOW`), CLI `agent-os compose`, Panel Team Composer modal | `npm run verify-team-composer` · `npm run verify-smart-dispatch-100` |
| [25.2.0 — Native SARIF 2.1.0, Reusable GitHub Action & Zero-Config IDE Connectors (`AO-25C`)](sprint-25.2.0.md) | Shared SARIF 2.1.0 & JUnit emitters across 4 audit CLIs, composite GitHub Action `actions/agent-os-gate/action.yml`, safe dry-run `agent-os connect <claude\|codex\|cursor\|vscode\|mcp>` (`CONNECT_SECRET_EXPOSURE_BLOCKED`) | `npm run verify-sarif-and-connect` · `npm run verify-concordium-contract-toolkit` |
| [25.3.0 — Full 4-Language Open Protocol `v1.1` + `DelegationChain` Parity & `crates.io` Workflow (`AO-25D`)](sprint-25.3.0.md) | Go (`sdks/go/agentosbridge`) & Rust (`sdks/rust/agent-os-bridge`) `v1.1` + `DelegationChain` parity matching all `spec/v1/` & `spec/v1.1/` vectors byte-for-byte, `cargo package --locked`, `publish-rust` job in `.github/workflows/publish-sdk.yml`, Go module tag guide, 4-language Conformance Matrix | `npm run verify-polyglot-conformance` · `npm run verify-delegation-chains` |
| [25.4.0 — Self-Healing Ops, Safe `doctor --fix` & Digest-Preserving Memory Compaction (`AO-25E`)](sprint-25.4.0.md) | Dry-run-first `agent-os doctor --fix` (`DOCTOR_FIX_FORBIDDEN_TARGET`), `agent-os memory compact` with unbroken SHA-256 chain verification (`COMPACT_CHAIN_BREAK_PREVENTED`), Panel System Health strip (`GET /api/ops/system-health`) | `npm run verify-self-healing-ops` · `npm run verify-panel-live` |
| [25.5.0 — Interactive `/try/` Playground v2, Phase 25 E2E Gate & Release Readiness (`AO-25F`)](sprint-25.5.0.md) | `/try/` Tabs 2 & 3 (pure client-side SmartDispatch/Team Composer + Concordium Contract Auditor/Policy Simulator), `verify-phase25-e2e` wired into `verify-all`, `docs/autonomous-team-composition-and-policy-simulation.md`, `docs/phase-25/release-evidence.md`, Chromium visual QA | `npm run verify-phase25-e2e` · `npm run verify-all` · `npm run verify-ui` · `npm run verify-launch` |

---

## Definition of Done

Phase 25 is ready to cut **`v3.5.0`** when:
1. All 5 new verification gates (`verify-policy-simulator`, `verify-team-composer`, `verify-sarif-and-connect`, `verify-self-healing-ops`, `verify-phase25-e2e`) plus updated `verify-polyglot-conformance` pass deterministically offline on both `ubuntu-latest` and `windows-latest` CI.
2. `agent-os policy simulate` replays recorded traces and adversarial fixtures with `0` unflagged security regressions and emits deterministic `simulationSha256` reports.
3. `composeTeamPlan` composes valid, cycle-free, Maker-Checker-verified, budget-bounded DAGs across the 100-agent roster in `< 10 ms` p95 with zero unknown agent slugs.
4. SARIF 2.1.0 output validates against the SARIF 2.1.0 schema across all 4 audit CLIs, `actions/agent-os-gate/` passes offline smoke verification, and `agent-os connect` passes secret-exclusion and reversible-backup tests.
5. TypeScript, Python, Go, and Rust all pass byte-identical Open Protocol `v1.0` + `v1.1` + `DelegationChain` verification, `cargo package --locked` passes cleanly, and `.github/workflows/publish-sdk.yml` includes the guarded `publish-rust` (`crates.io`) job alongside clear team onboarding instructions.
6. `apps/website/try/index.html` passes desktop (`1440×900`) and mobile (`390×844`) Chromium visual QA with zero console errors or network egress (`connect-src 'none'` compatible).
