<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `58.0.0` — Baseline Lock (`v8.2.0` vs. `main`), Hibernation Schema & Acceptance Contract

**Phase:** 58 (`v8.3.0`)  
**Branch:** `sprint/58.0.0-baseline-and-spec` (branched directly from `main` @ `088734b2`)  
**Traceability:** `E58-01`, `V9-14`, `V9-15`, `V9-24`

## 1. Released Tag vs. `main` Base Reconciliation
- **Released tag `v8.2.0`:** Commit `093c873c3f2946151e4a1f607e530f27616f6e28` (tree `fd461b4695d29914c88730293e8d368dd5c6c9d1`).
  - Release workflow `53002720565`: **13/13 PASS** (6 Desktop installers, 7 npm SDKs, PyPI, crates.io, GHCR images, SBOMs, SLSA provenance, `SHA256SUMS.txt`).
  - Deploy sites `53002720462`: **8/8 PASS**.
- **Current `main` base:** Commit `088734b2399dff7cb75dfd757296db6977a8cf87` (PR `#915` `chore(release): sync v8.2.0 published download manifest and SHA256SUMS`, 12/12 CI pass).
- **Delta `v8.2.0..main`:** Strictly post-publication `/download/` manifest, `quickstart` Docker tag, `resources.js`, `docs/phase-43/evidence/v8.2.0-SHA256SUMS.txt`, and `docs/phase-57/evidence-register.csv`.
- **Version Policy:** Root `package.json` stays **`8.2.0`** across Sprints `58.0.0`–`58.0.3` and Astra audit (`58.0.4`) until separate Owner release authorization.

## 2. Reused Predecessor Modules
- `packages/local-sandbox/src/{snapshot-pool,snapshot-workspace,paired-node-runner}.ts`
- `packages/protocol-core/src/{paired-execution-node,multi-machine-queue,worker-handoff,desktop-project-store,decision-summary,process-flow-graph,guardrails}.ts`
- `apps/workbench-ui/src/views/{ProcessFlowCanvas,MachinesAndEnvironmentsView}.tsx`
- `apps/lobby-web/panel/{hosted-process-flow,hosted-role-shell}.js`

## 3. Exit Criteria
- All 10 documents under `docs/phase-58/` pass `scripts/ci/pr_scope.py` (strict RFC-4180 CSV & Markdown validation).
- Zero product code edits or version bumps; locked Phase 38–42 docs and Draft PRs `#647` & `#781` remain untouched.
