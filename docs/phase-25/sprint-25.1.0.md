<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 25.1.0 — Dynamic Team Composer & Governed DAG Orchestrator (`AO-25B`)

[Phase 25 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Transform the 100-agent Century Roster from manual agent selection into an automatic **Dynamic Team Composer** (`composeTeamPlan` / `agent-os compose`) that turns any multi-domain goal into a cycle-free, Maker-Checker-verified, budget-bounded, `DelegationChain`-scoped execution DAG approved with a single human `DecisionReceipt`.

## Deliverables

1. **Dynamic Team Composer (`packages/protocol-core/src/team-composer.ts` + `index.ts` exports):**
   - `composeTeamPlan({ goal, roster, maxAgents, maxBudgetUsd, maxBudgetMicroCcd, riskOverride, policyRouter })`:
     - Uses WeakMap-cached IDF `routeTaskAcrossRoster` from `roster-auditor.ts` across extracted goal facets to select `2..6` distinct specialist agents from the 100-agent roster with pairwise builder overlap `< 0.35`.
     - Automatically classifies goal risk (`low | medium | high | critical`) and attaches an independent `auditing`-cohort Maker-Checker reviewer node whenever security, cryptography, Concordium contracts, commerce/x402, compliance, or production deployment is touched (`COMPOSER_MISSING_REVIEWER` fail-closed invariant).
     - Assigns attenuated per-node `DelegationChain` scopes (`allowedTools`, `allowedPaths`, `maxDepth`), sliced FinOps budgets (`sum(nodeBudgets) <= planCap`, fail-closed `COMPOSER_BUDGET_OVERFLOW`), and concrete `TaskVerifierContract` gates.
     - Runs Kahn topological sort asserting an acyclic graph (`COMPOSER_DAG_CYCLE_DETECTED`) and computes canonical `planSha256`.
   - `validateComposedTeamPlan(plan, roster)`: standalone deterministic validator usable by Panel, Lobby, and external bridges.
2. **CLI Entrypoint (`agent-os/scripts/team-compose-cli.ts`, wired in `bin/agent-os.mjs`):**
   - `agent-os compose "<goal>" [--max-agents 5] [--max-budget-usd 5] [--max-budget-ccd 10] [--risk auto|low|medium|high|critical] [--dry-run] [--json]`
3. **Panel API & Interactive Team Composer Modal:**
   - `POST /api/ops/team/compose` in `agent-os/scripts/panel-routes/ops-routes.ts` (loopback-only, returns validated `ComposedTeamPlan`).
   - **"Compose Team"** action + modal in `agent-os-panel/tabs/agents.js` letting operators type a goal, preview the specialist nodes, Maker-Checker edges, delegation scopes, and budget split, adjust assignments, and enqueue Kanban tasks after receipt approval.
4. **Verification Gate (`agent-os/scripts/verify-team-composer.ts`, `npm run verify-team-composer`):**
   - Proves offline across 15 diverse multi-domain goals (Concordium CIS-2 + security audit, x402 VoP billing + compliance, Tauri desktop release + SBOM, WAG + Kubernetes Helm, frontend accessibility + RAG): (1) every composed plan uses only valid slugs from the 100-agent roster; (2) 100% of high/critical goals include an independent Maker-Checker reviewer; (3) zero DAG cycles and strict budget conservation (`COMPOSER_BUDGET_OVERFLOW` and `COMPOSER_MISSING_REVIEWER` negative tests pass); (4) p95 composition latency `< 10 ms`.

## Exit Criteria

- `npx tsc -b`, `npm run typecheck-scripts`, `npm run verify-team-composer`, `npm run verify-smart-dispatch-100`, `npm run verify-ui`, and `npm run verify-panel-live` pass on Ubuntu and Windows CI.
