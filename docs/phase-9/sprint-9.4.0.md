<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 9.4.0 — Panel Server Modularization, Strict Script Typecheck & Live Panel Smoke Gate (`AO-9E`)

## Goal
Eliminate runtime-only blind spots in the Local Panel server by extracting cohesive route modules, enforcing strict TypeScript checking across Panel scripts, booting and probing every Phase 6–9 Panel route live in CI, and refreshing stale platform status docs.

## Deliverables
1. Extract cohesive route handlers from `agent-os/scripts/agent-os-panel-server.ts` into typed modules under `agent-os/scripts/panel-routes/` (`approvals-routes.ts`, `local-requests-routes.ts`, `coordination-routes.ts`, `files-routes.ts`).
2. Add `tsconfig.scripts.json` and `npm run typecheck-scripts` (wired into CI and `verify-launch`) typechecking the modular Panel route handlers and Phase 9 scripts strictly.
3. Add `agent-os/scripts/verify-panel-live.ts` (`npm run verify-panel-live`, wired into `verify-all`) booting `agent-os-panel-server.ts --no-relay` on an ephemeral port and probing `/api/files`, `/api/apps/local/status`, `/api/gantt/phases`, `/api/loop/v2/runs`, `/api/kb/v2/stats`, `/api/automations`, `/api/coordination/*`, `/api/approvals/unified`, and `/api/v1/agent-lobby/lobbies/local/requests`.
4. Refresh `agent-os/STATE.md` (updating from v1.1.0 to current v1.6.0+/Phase 9 status) and fix `CHANGELOG.md` compare links.
