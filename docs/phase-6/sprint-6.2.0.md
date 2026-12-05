<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 6.2.0 — Live Durable Loop Mode & Sandbox Auto-Rollback (`AO-6C`)

## Goal
Promote Loop Mode from a simulated dry-run into a live, restart-resilient autonomous execution engine backed by SQLite WAL persistence, real sandboxed evaluators, speculative snapshot auto-rollback on regression, parallel wave delegation, and adaptive stall recovery.

## Deliverables
1. `packages/loop/src/loop-store.ts`: `LoopRunStore` (`node:sqlite` WAL) persisting loop runs, iterations, criterion scores, budget counters, pending checkpoints, and event history with `resume(runId, { approvedAction })`.
2. `packages/loop/src/live-sandbox-driver.ts`:
   - Wires `LoopOrchestrator` to `@agent-os/local-sandbox` (`LocalSnapshotSandbox` + `runSandboxedCommand`).
   - Captures a pre-iteration baseline snapshot and **automatically rolls back** on `regression_blocked`.
   - Evaluates real runnable `tests`/`assertion`/`gate` commands and cross-model `review` gates (`reviewer !== author`).
3. Parallel wave delegation in `packages/loop/src/lobby-driver.ts` (disjoint criteria execute concurrently via `Promise.all`) + adaptive stall recovery hook (`onStallAdapt`: inject failure episodes, escalate model tier, or trigger critique pass).
4. Panel API endpoints (`/api/loop/runs`, `/api/loop/runs/:id/resume`, `/api/loop/runs/:id/checkpoint`) and CLI `--live` / `--resume <id>` support in `agent-os/scripts/loop.ts`.
5. Verification suite `agent-os/scripts/verify-loop-live.ts` (`npm run verify-loop-live`, wired into `verify-all`).

## Acceptance Criteria
- Persisted loop survives simulated restart across `awaiting_checkpoint` and converges after approval.
- Forced regression triggers `regression_blocked` AND restores workspace files byte-for-byte via sandbox rollback.
- Parallel wave runs disjoint criteria concurrently and serializes conflicting scopes.
- `npm run verify-loop` and `npm run verify-loop-live` pass on Ubuntu + Windows.
