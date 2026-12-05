<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 6.4.0 — Goal Blackboard, File Leases, Typed Handoffs & Smart Routing (`AO-6E`)

## Goal
Elevate multi-agent teamwork in Local Mode and Swarm Mode with shared structured working state, parallel edit conflict prevention, typed Maker-Checker handoffs, and telemetry/quota-aware routing with automatic runtime failover.

## Deliverables
1. `packages/lobby-server/src/coordination.ts`:
   - **`GoalBlackboard`**: versioned per-goal structured state (`planSteps`, `contracts`, `constraints`, `openQuestions`, `decisions`) with optimistic concurrency (`expectedRevision` → `409` on stale write) and secret redaction.
   - **`FileScopeLeaseManager`**: TTL-bounded advisory write-scope leases with conflict detection, explicit release, expiry cleanup, and `arbitrateMerges(patchSets)` overlap analyzer.
   - **`HandoffContractValidator` & Maker-Checker guard**: typed completion handoffs (`summary`, `filesChanged`, `verificationEvidence`, `assumptions`, `openRisks`, `nextOwner`) and independent reviewer enforcement (`reviewer !== author`).
   - **`SmartDispatcher`**: capability + path-ownership + telemetry `first_pass_rate` + active load + runtime quota/health scoring with automatic fallback chain when a runtime is rate-limited.
2. Wire into `LobbyCoordinator`, `LobbyMcpServer` (adding `blackboard_read`, `blackboard_update`, `lease_acquire`, `lease_release`, `handoff_submit`), and Panel API (`/api/coordination/*`).
3. Verification suite `agent-os/scripts/verify-coordination.ts` (`npm run verify-coordination`, wired into `verify-all`).

## Acceptance Criteria
- Concurrent blackboard writes with stale revision are rejected cleanly (`409`).
- Overlapping file leases are detected and expire automatically on TTL or disconnect.
- Maker-Checker tasks reject self-approval and complete only after an independent reviewer approves.
- SmartDispatcher automatically fails over to a healthy fallback runtime when the primary runtime reports quota exhaustion.
- `npm run verify-coordination` and `npm run verify-lobby` pass on Ubuntu + Windows.
