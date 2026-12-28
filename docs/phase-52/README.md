<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 52 (`v7.5.0`) — Improve Recurring Work Safely

**Base Release:** `v7.4.0` (`3a8f3ddb167cb49ef617113a45ade3420d12e9ab`, published via `publish-sdk` `52311089823` and live across all 3 origins via `Deploy sites` `52319511356`)  
**Target Minor Release:** `v7.5.0`  
**Roadmap Reference:** `docs/roadmap-v7.1-to-v8.0.md` — Phase 52 (`P18` Forge Harness Optimizer & Qualified GPU Recipes, `P19` Data Quality, Partitions, Withdrawal Quarantine & Calibrated Abstention, `P20` Optional Local KV/Cache Offload Benchmark, `P02` Opt-In Skill Improvement Recommendations)

## User Outcome
Systematically improve recurring engineering and document jobs by comparing versioned prompt, skill, and model-routing changes (and separately qualified local GPU training recipes) against a locked held-out test set — promoting only measured gains with explicit human approval, treating keeping the baseline as a healthy outcome when candidates tie or regress, preserving immediate source-withdrawal quarantine, calibrating when local specialists should abstain/escalate instead of guessing, and offering opt-in skill improvement proposals derived strictly from repeated reviewed failures.

## Non-Negotiable Security & Honesty Invariants
1. **Orthogonal Content Purpose vs Evaluation Partition + Group-Before-Split (`P19`):**
   - Dataset content purpose (`sft_verified`, `preferences_clean`, `preferences_raw`, `rollouts`) is strictly separated from evaluation partition (`train`, `validation`, `locked_test`).
   - Related issues, forks, and derived examples are transitively grouped (union-find over `issueId`, `forkOriginId`, `derivedFromSourceId`, `taskId`, `commitSha`, `sourceId`) *before* deterministic partition hashing so related items never split across `train` and `locked_test`.
   - `locked_test` is strictly inaccessible to optimization and training consumers (`403 LOCKED_TEST_PARTITION_FORBIDDEN`); only the server-side locked evaluator seam reads `locked_test` rows.
   - N-gram overlap (`diagnosticOnly: true`, `notALeakageProof: true`) is emitted strictly as a lexical diagnostic signal — never as a leakage proof.
2. **Source Rights, Immediate Cascading Withdrawal & Crash-Safe Baseline Continuity (`P19`):**
   - Frontier provider outputs remain excluded automatically; secrets and hidden chain-of-thought are redacted before hashing or storage.
   - Withdrawing any source immediately scrubs retained payload text while keeping audit hashes, quarantines all derived datasets and downstream optimizer/model candidates, and preserves the active production baseline serving cleanly even on mid-run withdrawal or worker crash (`0` partial activation).
3. **Calibrated Abstention & Escalation Gate (`P19`):**
   - Local specialist evaluation computes selective precision, abstention recall on errors/unsafe tasks, Expected Calibration Error (ECE), and unsafe guess rate strictly server-side from verified case outcomes — never from client-supplied score fields.
4. **Weight-Free Harness Optimizer, Explicit Activation & Instant Rollback (`P18`):**
   - Compares versioned `(promptTemplate, skillBundleRef, routingPolicy)` policies server-side against the locked held-out suite + defensive red-team checks (`400 CLIENT_EVAL_SCORE_FORBIDDEN` on client-injected scores/verdicts).
   - Regressing or red-team-failing candidates are automatically rejected (`EVAL_REGRESSION_BLOCKED` / `REDTEAM_REGRESSION_BLOCKED`).
   - Keeping the current baseline when candidates tie or lose is recorded explicitly as a healthy pass outcome (`decision: 'keep_baseline'`, `healthyOutcome: true`).
   - Activation requires explicit authenticated human/operator approval bound to the server-issued `evalReportId` and candidate digest; instant 1-click rollback restores any previously human-activated verified policy version (or baseline).
5. **Per-Tuple GPU Recipe Qualification & Honest Local Cache Offload Telemetry (`P18`, `P20`):**
   - Extends `hardware-matrix.ts` (`assertNoCrossDeviceExtrapolation`) to qualify `multi_turn_grpo`, `qlora`, and `moe` individually by exact `(device, os, driver, runtime, modelId, memoryGb, memoryTopology, backend, recipe, dependencyLockDigest)`.
   - Physical AMD Radeon 8060S (64 GB unified RAM counted once), NVIDIA CUDA, and Apple MLX recipes remain honestly marked `unverified` (`Pending` owner hardware) until measured on real hardware — never substituted with CI fixtures.
   - Optional prefix-cache benchmarking measures cold and warm symbol lookup including digest verification, sampled process RSS and application I/O on disposable files. It records missing GPU telemetry as `unavailable`. Model inference and physical GPU memory savings require separate evidence.
6. **Opt-In Skill Improvement Recommendations (`P02`):**
   - Disabled by default (`history_inspection` consent OFF). Scanning without active owner consent fails closed (`403 HISTORY_INSPECTION_CONSENT_REQUIRED`, `0` records scanned).
   - Draws exclusively from repeated (`>= 2`) reviewed failures (`reviewed: true`, excluding advisory/unreviewed/withdrawn/secret-bearing items) and produces proposed-only diffs requiring explicit human review without mutating handwritten `AGENTS.md` or skill files.

## Sprint Breakdown (R-35 Linear Stack)
- **Sprint `52.0.0` (`sprint/52.0.0-phase52-baseline`):** Phase 52 specification, traceability matrix, evidence register, and operator setup contract (`docs/phase-52/`).
- **Sprint `52.0.1` (`sprint/52.0.1-data-partitions-quarantine-abstention`):** `packages/forge/src/data-partitions-and-abstention.ts` (`P19`: content-type vs partition separation, transitive group-before-split, `403 LOCKED_TEST_PARTITION_FORBIDDEN`, diagnostic-only n-gram overlap, immediate cascading withdrawal quarantine + crash-safe baseline continuity, and calibrated abstention/escalation metrics) + `verify-phase52-partitions-abstention.ts` (5/5).
- **Sprint `52.0.2` (`sprint/52.0.2-harness-optimizer-gpu-recipes-cache`):** `packages/forge/src/harness-optimizer.ts` (`P18` weight-free policy comparison, regression blocking, healthy `keep_baseline`, activation & 1-click rollback), `packages/forge/src/gpu-recipe-qualification.ts` (`P18` per-tuple `multi_turn_grpo`/`qlora`/`moe` ledger), `packages/providers/src/local-cache-offload-benchmark.ts` (`P20` real cold/warm TTFA/RSS/disk I/O benchmark with honest `unavailable` GPU telemetry), `packages/forge/src/skill-recommendations.ts` (`P02` consent-gated repeated reviewed-failure proposals), and `verify-phase52-optimizer-recipes-cache.ts` (5/5).
- **Sprint `52.0.3` (`sprint/52.0.3-learning-studio-optimizer-ui-and-routes`):** Desktop (`/api/forge/phase52/*` behind operator auth & workspace pin) and Hosted (`/api/v1/agent-lobby/lobbies/:lobbyId/learning-optimizer*` behind live 6-role RBAC + `AGENT_OS_PHASE52_STATE_DIR`) routes, strict-CSP Learning Studio panel (`apps/workbench-ui/src/views/Phase52OptimizerPanel.tsx` + Hosted comparison dialog), `verify-phase52-learning-ui.ts` (incl. `390px` & `1440px` headless Chrome CDP), and `npm run verify-phase52` wired at the front of `verify-all`.
- **Sprint `52.0.4`:** Independent review by Astra + consolidated remediation PR prior to cutting `v7.5.0`.

## Independent review scope (52.0.4)

The runnable benchmark covers local CI results and Markdown checklists. Learning Studio can add authorized Desktop project holdouts. Evaluation and active execution share a closed extractor with explicit human fallback. The evidence covers this workload only. General LLM routing, physical GPU training and model KV measurements remain unverified.

See [operator setup](operator-setup.md) for the grant boundaries, supported inputs and approval sequence. CI evidence belongs to the reviewed commit. Release, deployment and owner hardware acceptance are separate.
