<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 52 (`v7.5.0`) — Operator Setup & Governance Boundaries

## 1. Learning & Optimization Default-OFF Posture
- All dataset curation, export, provider output reuse, local training, policy activation, and `history_inspection` skill recommendation scans start **OFF** by default.
- Ordinary Project execution never captures private work into training datasets, never runs silent cloud optimization, and never modifies model weights or handwritten `AGENTS.md` / skill instructions.
- On Desktop, Phase 52 routes live under `/api/forge/phase52/*` and require loopback origin checks, active-workspace pinning, and an authenticated paired operator session (`X-Agent-OS-Operator-Session`). State persists strictly outside any Git checkout under `<userData>/forge/phase52/<workspaceHash>/` (`0700` on POSIX).
- On Hosted Lobby, `/api/v1/agent-lobby/lobbies/:lobbyId/learning-optimizer*` enforces live 6-role RBAC:
  - Active Lobby Owners, Admins and Managers can manage policy comparisons. Only the Lobby owner controls history inspection and reviews proposals.
  - Contributors receive a redacted read-only summary (`canManageOptimizer: false`) and cannot mutate state (`403 FORBIDDEN`).
  - Unauthenticated, non-member, viewer, invited, and revoked accounts fail closed (`401`/`403`).
  - Use one server writer per private state root. Use an absolute path outside the workspace and private directories (0700 on POSIX). The server refuses stale snapshots.\n  - Hosted never claims local laptop GPU access or local filesystem execution (`localTrainingSupportedOnHosted: false`). Optional persistent Hosted state can be anchored via `AGENT_OS_PHASE52_STATE_DIR` (outside any repo checkout).

## 2. Locked Held-Out Evaluation & Withdrawal Quarantine
- Related issues, forks, and derived examples are grouped transitively *before* deterministic partition hashing into `train`, `validation`, or `locked_test`.
- Optimization and training consumers attempting to read `locked_test` fail closed with `403 LOCKED_TEST_PARTITION_FORBIDDEN`.
- N-gram overlap reports are lexical diagnostics only (`diagnosticOnly: true`, `notALeakageProof: true`) and never substitute for lineage isolation.
- Withdrawing any source immediately scrubs payload text from persisted dataset manifests (retaining audit digests only), quarantines all derived datasets and downstream optimizer candidates, and preserves the active production baseline serving cleanly even if withdrawal or process crash happens mid-run.

## 3. Weight-Free Harness Optimizer & Rollback
- The built-in CPU runner extracts failed CI checks from one JSON object per line (`{"name":"build","status":"fail"}`) or open tasks from Markdown checklists. Version 2 adds CI errors, asterisk lists and section headings. Both versions defer unsupported inputs to a human. The two registered prompt templates and the local checklist or combined routing profiles run the same way in the evaluator and the active job endpoint. Arbitrary instruction text is ineligible for activation.
- Try `* [ ] Verify build` before and after approval in Learning Studio. The baseline escalates this input and version 2 returns `Verify build`. Roll back and verify escalation resumes. The active policy is scoped to these structured jobs. No general model or arbitrary workflow is replaced. Local provider charges are zero on both arms. Timings exclude network and model inference.
- To add project evidence on Desktop, select reviewed Project context item IDs, their Project ID and an explicit `project:dataset_curate` grant. Include parent items and an explicit `project:provider_output_reuse` grant for eligible provider outputs. Give each independent example a separate source reference. Use job input as title and exact expected output lines as content. Select the compiled benchmark in Learning Studio. All locked project jobs must pass as well as the built-in gates. Hosted comparisons use only built-in jobs.
- Export, training and model activation remain separate Project Forge operations with their own `project:dataset_export`, `project:local_train` and `project:model_activate` grants. A harness approval confers none of those rights.
- Harness Optimizer compares versioned `(promptTemplate, skillBundleRef, routingPolicy)` policies server-side against the locked held-out suite and defensive red-team checks.
- Caller-supplied scores, pass rates, or verdicts are rejected (`400 CLIENT_EVAL_SCORE_FORBIDDEN`).
- Regressing candidates fail closed (`EVAL_REGRESSION_BLOCKED` / `REDTEAM_REGRESSION_BLOCKED`). When a candidate ties or loses without justified verified gains, keeping the active baseline is recorded as a healthy pass outcome (`decision: 'keep_baseline'`).
- Activation binds strictly to the server-issued `evalReportId`, `candidatePolicyDigest`, current activation history and authenticated operator identity. Instant rollback restores any previously human-activated verified policy version (or baseline).

## 4. Per-Tuple GPU Recipe Qualification & Local Cache Offload Benchmark
- GPU training recipes (`multi_turn_grpo`, `qlora`, `moe`) are qualified individually by exact `(device, os, driver, runtime, modelId, memoryGb, memoryTopology, backend, recipe, dependencyLockDigest)` with zero cross-device or cross-recipe extrapolation.
- Physical AMD Radeon 8060S (Ryzen AI Max+ 392, 64 GB unified RAM counted once), NVIDIA CUDA, and Apple MLX rows stay honestly `unverified` until measured on real physical hardware with step, checkpoint-reload, and OOM-recovery evidence.
- The disposable prefix-cache benchmark checks cold and warm symbol lookup and digest agreement and reports elapsed time through completion, sampled process RSS and application I/O bytes. GPU measurements require a live sensor. This does not measure LLM inference, physical disk traffic or model KV memory. The native CPU fit checks JSON reload and held-out performance only. Physical OOM recovery remains untested.

## 5. Opt-In Skill Improvement Recommendations (`P02`)
- Requires explicit revocable `history_inspection` consent (`403 HISTORY_INSPECTION_CONSENT_REQUIRED` when OFF).
- Mark rejected evaluations as reviewed in Learning Studio. Consent lets the service analyze those stored reviews only. The API rejects submitted failure lists. Revocation invalidates proposals.\n- Analyzes only repeated (`>= 2`) reviewed failures (`reviewed: true`), excluding advisory consultations, unreviewed logs, secret-bearing text, and withdrawn items.
- Emits proposed-only diffs requiring explicit human review and never auto-edits handwritten instructions.
