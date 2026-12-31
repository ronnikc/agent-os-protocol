<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `58.0.2` — Elastic Worker-Slot Multiplexer, Verified Cleanup & Cross-Worker Migration (`V9-15`)

**Phase:** 58 (`v8.3.0`)  
**Branch:** `sprint/58.0.2-worker-slot-multiplexer` (stacked on `sprint/58.0.1-actor-hibernation`)  
**Traceability:** `V9-15`, `E58-03`

## 1. Deliverables
- `packages/protocol-core/src/worker-slot-multiplexer.ts` (exported via `packages/protocol-core/src/index.ts`):
  - `WorkerSlotMultiplexer`, `WorkerSlotMultiplexerError`, integrated with `ActorHibernationManager`, `MultiMachineCoordinatorQueue`, and isolated worker slot directories.
  - Enforces strict suspend barrier: quiesce writes → preserve unresolved external attempts → durably verify complete hibernation bundle → fence old lease (`leaseEpoch` increment + secret `leaseToken` revocation) → zeroize/scrub workspace, temp caches, and slot logs + canary scan → quarantine slot on any cleanup failure → release slot.
  - Enforces atomic generation-checked concurrent wake so two simultaneous resumes compete for one fresh lease and never create two executing owners.
  - Re-evaluates live access, node trust (`403 NODE_REVOKED`), `local_only` pinning (`403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED`), pending human gates (`409 PENDING_GATE_REQUIRED`), and budget (`429 BUDGET_EXCEEDED`) before releasing work.
  - Records honest measured slot metrics (`peakSimultaneousLeases`, `waitMs`, `checkpointMs`, `completedCount`, `cleanupFailures`, `capacitySharingOnly: true`).
- Real Desktop Workbench HTTP routes (`agent-os/scripts/panel-routes/phase58-hibernation-routes.ts`, paired operator auth + same-origin GET session check) & Hosted Lobby routes (`packages/lobby-server/src/routes/hibernation-routes.ts`, live 6-role RBAC across SQLite WAL v3 & v4).
- `agent-os/scripts/verify-phase58-slot-multiplexer.ts` (wired into `package.json` and `tsconfig.scripts.json`).

## 2. Mandatory Fail-Closed & Recovery Cases
1. Real `20` actors sharing a strict `4`-slot ceiling (`peakSimultaneousLeases <= 4`), with Actor A writing files on Worker 1, suspending on wait, Worker 1 zeroized & executing Actor B, and Actor A resuming on Worker 4 verifying exact byte/row digests.
2. Canary verification across files, processes, caches, and logs before slot reuse; injected cleanup failure quarantines the slot and refuses reuse.
3. Crash injected at each boundary (pre-checkpoint, mid-write/full-disk `ENOSPC`, post-checkpoint pre-fence, post-fence pre-cleanup) preserves the last verified checkpoint and never creates two executing owners.
4. Concurrent duplicate wake produces strictly 1 winner and 1 fail-closed conflict; late stale-worker result fails closed with `409 WORK_UNIT_FENCED`.
5. Waiting actor stays blocked (`409 PENDING_GATE_REQUIRED`) until the original human approval/clarification gate clears; revoked target node fails closed (`403 NODE_REVOKED`); `local_only` refuses non-local resume (`403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED`).
6. On Linux CI (`ubuntu-latest`), exercises real confined sandbox slot execution & cleanup (`[NATIVE-CANDIDATE]`).
