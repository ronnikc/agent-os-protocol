<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 10.2.0 — Fail-Closed Signed Execution for Loops & Sandbox + SQLite WAL Local Lobby (`AO-10C`)

## Goal
Enforce optional fail-closed `DecisionReceipt` verification on Durable Loop checkpoint resumptions and Local Sandbox diff applies, and upgrade Local Panel storage to durable `SqliteLobbyStore` WAL mode with automatic migration from legacy JSON state.

## Deliverables
1. `packages/lobby-server/src/signed-execution-gate.ts` (re-exported from `index.ts`): `verifySignedExecutionGate()` enforcing `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1` across Loop checkpoint approvals and Local Sandbox apply actions (verifying `terms_digest` + Ed25519/ES256 signature fail-closed).
2. `packages/lobby-server/src/sqlite-store.ts`: add `LobbyRequest` persistence (`createLobbyRequest`, `getLobbyRequest`, `listLobbyRequests`, `updateLobbyRequest`) to `SqliteLobbyStore` WAL mode + `migrateJsonLobbyToSqlite()` helper.
3. `agent-os/scripts/agent-os-panel-server.ts` & `panel-routes/approvals-routes.ts`: wire SQLite WAL local lobby store (default with automatic JSON fallback/migration) and signed execution enforcement on Loop checkpoint & Sandbox apply routes.
4. Verification script `agent-os/scripts/verify-signed-execution.ts` (`npm run verify-signed-execution`, wired into `verify-all` and `tsconfig.scripts.json`).
