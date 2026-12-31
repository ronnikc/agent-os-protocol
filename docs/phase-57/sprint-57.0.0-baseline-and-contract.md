<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `57.0.0` — Baseline Lock, `v8.1.0` vs. `main` Audit & Phase 57 Contract

**Phase:** 57 (`v8.2.0`)  
**Branch:** `sprint/57.0.0-baseline-and-spec`  
**Traceability:** `E57-01`, `V9-08`–`V9-13`, `V9-24`

## 1. Prior Tag vs. Base Reconciliation

| Reference | Commit SHA | Git Tree | Evidence |
|---|---|---|---|
| Released tag `v8.1.0` | `5af26c35d2e47b56ff84d6d2dcb23de5f2261505` | `5adb0d6478989ac181d2ddd43117440bbb821737` | Release run `52906986286` (13/13 incl. `verify-publication`), 20 assets, tag deploy `52906986273` (8/8) |
| Implementation base (`main`) | `d43fa979b5d181e10d980b61abe1dbb8486b337e` | PR `#904` (`6985fd36`) | Post-publication download manifest + `v8.1.0-SHA256SUMS.txt` sync, `Deploy sites` `52913710427` (8/8), live 3-origin `/health` verified `d43fa979` |

## 2. Capability-to-Module & Migration Map

| ID | Reused Modules | Additive Storage (SQLite WAL v3/v4 & Desktop) | Failure Recovery | Acceptance Test |
|---|---|---|---|---|
| `V9-08` | `lobby-protocol.ts`, `sqlite-store.ts`, `store.ts` | `agent_human_ownership`, `agent_owner_claim_invites`, `agent_cursor_tokens` (SHA-256 verifiers only) | Legacy verified-only migration; unclaimed/ambiguous fail closed on privileged actions; immediate token + subscription revocation on transfer/removal | `verify-phase57-ownership-and-cursors.ts` |
| `V9-12` | `server.ts`, `room-access.ts`, `sqlite-store.ts` | `agent_cursor_events`, `agent_cursor_idempotency` (committed atomically with message) | Bounded wait/batch/retention; `410 CURSOR_EXPIRED_RESYNC_REQUIRED`; lost ack / concurrent retry returns exact original committed message; payload mismatch `409` | `verify-phase57-ownership-and-cursors.ts` |
| `V9-09` | `thread-routes.ts`, `hosted-threads-view.js`, `ThreadWorkspaceView.tsx` | `thread_reactions`, `thread_mentions`, `thread_saved_pins`, `thread_notification_prefs`, FTS5/indexed message index | Live ACL filtering before snippet/count assembly; instant purge of snippets/counts/mentions/saved items on revocation | `verify-phase57-collaboration-ui.ts` |
| `V9-10` | `approvals-inbox.ts`, `desktop-project-store.ts`, `project-orchestrator.ts`, `WalletAndApprovalsView.tsx`, `hosted-role-shell.js` | Links clarification `request_id` ↔ `reply_id` ↔ originating `thread_id` | Revocation between read and write fails closed (`403`) leaving request pending; zero approval/permission escalation | `verify-phase57-collaboration-ui.ts` |
| `V9-11` | `thread-routes.ts`, `workbench-routes.ts`, `inline-image-editor.js`, `hosted-threads-view.js`, `ThreadWorkspaceView.tsx` | Scoped artifact metadata & byte-range reader | Credential-isolated sandbox (`sandbox=""`), zero active scripts or remote subresources, decoded size caps, Range/thumbnail ACL enforcement, safe download fallback | `verify-phase57-collaboration-ui.ts` |
| `V9-13` | `sqlite-store.ts`, `v8-upgrade-reconciliation.ts`, `server.ts` | Opt-in encrypted snapshot blobs + Ed25519 manifest + external trusted generation journal | Retains prior verified generation; refuses stale/wrong-tenant/tampered/untrusted snapshots; rotates epoch, invalidates sessions/cursors/invites/leases, rebuilds index, enforces `409 RECONCILIATION_REQUIRED` | `verify-phase57-bucket-snapshot.ts` |
