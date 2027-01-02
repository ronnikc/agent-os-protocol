<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 61.0.2 — Live Fleet Convergence, Multi-Tenant Fairness & `v3/v4 → v5` / PostgreSQL 16 Migration (`V9-21`)

**Branch:** `sprint/61.0.2-fleet-convergence-and-fairness` (stacked on `61.0.1`)

## Deliverables
- Implement `FleetSlotFairnessPlane` (`packages/lobby-server/src/fleet-fairness-plane.ts`) with identical transactional semantics across **PostgreSQL 16+** (`pg_advisory_xact_lock` + `SELECT ... FOR UPDATE`) and **SQLite WAL `v5`**.
- Enforce reproducible 2-tenant fairness under bounded global pool, tenant ceilings, weights, and max-wait scheduling round bound (both eligible tenants make progress while a busy tenant retries), plus cancellation, tenant revocation, stale-lease fencing (`409 WORK_UNIT_FENCED`), and 2 concurrent schedulers racing the last slot across restart.
- Implement atomic `SQLite WAL v3 → v4 → v5`, `v4 → v5`, and fresh `v5` store migration (`packages/lobby-server/src/sqlite-store.ts` + `packages/lobby-server/src/sqlite-v5-migration.ts`) with exclusive SHA-256 pre-migration backup outside checkouts, fault injection before/after every durable step, atomic rollback preserving legacy evidence/owners/roles/decisions/outbox/reservations/paused actors, future/inconsistent layout refusal, and `409 RECONCILIATION_REQUIRED` + `dbRestoreDoesNotReverseExternalActions: true`.
- Wire live PostgreSQL 16 fairness verification into `.github/workflows/verify.yml` `postgres-governance` job with `AGENT_OS_REQUIRE_LIVE_POSTGRES=1`.
- Converge live Debate/P2P protocol badges, live actor migration hop indicators, and live local compositor utilization inside `ProcessFlowCanvas.tsx` and `hosted-process-flow.js` (strict CSP, zero inline `style=`, paired-node migration credentials isolated from local compositor).
- Verify via `agent-os/scripts/verify-phase61-fairness-and-migration.ts`.
