<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 52 (`v7.5.0`) — Operator Setup & Governance Boundaries

## 1. Learning & Optimization Default-OFF Posture
- All dataset curation, export, provider output reuse, local training, policy activation, and `history_inspection` skill recommendation scans start **OFF** by default.
- Ordinary Project execution never captures private work into training datasets, never runs silent cloud optimization, and never modifies model weights or handwritten `AGENTS.md` / skill instructions.
- On Desktop, Phase 52 routes live under `/api/forge/phase52/*` and require loopback origin checks, active-workspace pinning, and an authenticated paired operator session (`X-Agent-OS-Operator-Session`). State persists strictly outside any Git checkout under `<userData>/forge/phase52/<workspaceHash>/` (`0700` on POSIX).
- On Hosted Lobby, `/api/v1/agent-lobby/lobbies/:lobbyId/learning-optimizer*` enforces live 6-role RBAC:
  - Active Lobby Owners / Admins / Managers can inspect and manage policy governance metadata and `history_inspection` consent.
  - Contributors receive a redacted read-only summary (`canManageOptimizer: false`) and cannot mutate state (`403 FORBIDDEN`).
  - Unauthenticated, non-member, viewer, invited, and revoked accounts fail closed (`401`/`403`).
  - Hosted never claims local laptop GPU access or local filesystem execution (`localTrainingSupportedOnHosted: false`). Optional persistent Hosted state can be anchored via `AGENT_OS_PHASE52_STATE_DIR` (outside any repo checkout).

## 2. Locked Held-Out Evaluation & Withdrawal Quarantine
- Related issues, forks, and derived examples are grouped transitively *before* deterministic partition hashing into `train`, `validation`, or `locked_test`.
- Optimization and training consumers attempting to read `locked_test` fail closed with `403 LOCKED_TEST_PARTITION_FORBIDDEN`.
- N-gram overlap reports are lexical diagnostics only (`diagnosticOnly: true`, `notALeakageProof: true`) and never substitute for lineage isolation.
- Withdrawing any source immediately scrubs payload text from persisted dataset manifests (retaining audit digests only), quarantines all derived datasets and downstream optimizer candidates, and preserves the active production baseline serving cleanly even if withdrawal or process crash happens mid-run.

## 3. Weight-Free Harness Optimizer & Rollback
- Harness Optimizer compares versioned `(promptTemplate, skillBundleRef, routingPolicy)` policies server-side against the locked held-out suite and defensive red-team checks.
- Caller-supplied scores, pass rates, or verdicts are rejected (`400 CLIENT_EVAL_SCORE_FORBIDDEN`).
- Regressing candidates fail closed (`EVAL_REGRESSION_BLOCKED` / `REDTEAM_REGRESSION_BLOCKED`). When a candidate ties or loses without justified verified gains, keeping the active baseline is recorded as a healthy pass outcome (`decision: 'keep_baseline'`).
- Activation binds strictly to the server-issued `evalReportId` and authenticated operator identity; instant 1-click rollback restores any previously human-activated verified policy version (or baseline).

## 4. Per-Tuple GPU Recipe Qualification & Local Cache Offload Benchmark
- GPU training recipes (`multi_turn_grpo`, `qlora`, `moe`) are qualified individually by exact `(device, os, driver, runtime, modelId, memoryGb, memoryTopology, backend, recipe, dependencyLockDigest)` with zero cross-device or cross-recipe extrapolation.
- Physical AMD Radeon 8060S (Ryzen AI Max+ 392, 64 GB unified RAM counted once), NVIDIA CUDA, and Apple MLX rows stay honestly `unverified` until measured on real physical hardware with step, checkpoint-reload, and OOM-recovery evidence.
- Local KV/context cache offload benchmarks measure real cold/warm TTFA, process RSS, and disk I/O bytes on disposable files, tagging absent GPU memory telemetry honestly as `unavailable` and making zero universal flat-VRAM claims.

## 5. Opt-In Skill Improvement Recommendations (`P02`)
- Requires explicit revocable `history_inspection` consent (`403 HISTORY_INSPECTION_CONSENT_REQUIRED` when OFF).
- Analyzes only repeated (`>= 2`) reviewed failures (`reviewed: true`), excluding advisory consultations, unreviewed logs, secret-bearing text, and withdrawn items.
- Emits proposed-only diffs requiring explicit human review and never auto-edits handwritten instructions.
