<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 21.3.0 — Live Mid-Turn Steering, Cooperative Human Yield & Worker Boundaries (`AO-21D`)

## Goal
Enable frictionless human-agent coexistence with `< 100 ms` cooperative human input yield, live mid-turn task steering hash-chained into the audit trail, and explicit isolation between decision controllers and target environment workers.

## Deliverables
1. **Cooperative Yield & Live Steering Engine (`packages/protocol-core/src/task-steering-yield.ts`):**
   - Implement `TaskRunCoordinator` handling `human_pointer`, `human_keyboard`, `human_file_claim`, and `human_window_focus` yield signals (`HUMAN_INPUT_YIELD` in `< 100 ms`), clean uncommitted-mutation rollback, state checkpointing, and explicit `resumeTaskRun()` handback.
   - Implement `steerTaskRun()` supporting `steer`, `narrow_scope`, `pause_after_step`, and `abort_step` mid-turn directives, rejecting scope-widening attempts fail-closed (`STEERING_SCOPE_WIDENING_FORBIDDEN`) and recording every steering directive in traces and `.agent-os-audit.json`.
2. **Environment Worker Boundary (`EnvironmentWorkerBoundary`):**
   - Enforce typed `placeScopes` (`workspace` | `browser` | `desktop-surface`) separating decision controllers from environment workers across `LocalSnapshotSandbox` and `CdpBrowserTransport`.
3. **Verification (`agent-os/scripts/verify-steering-and-yield.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves `< 100 ms` `HUMAN_INPUT_YIELD` abort & clean resume, live mid-turn `steer` & `narrow_scope` audit hash-chaining, fail-closed `STEERING_SCOPE_WIDENING_FORBIDDEN`, and `EnvironmentWorkerBoundary` place-scope denial.
