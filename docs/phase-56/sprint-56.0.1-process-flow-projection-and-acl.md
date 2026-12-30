<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `56.0.1` — Authoritative Process Flow Graph Projection, Fan-Out Clustering & ACL Isolation

**Phase:** 56 (`v8.1.0`)  
**Branch:** `sprint/56.0.1-process-flow-projection-and-acl`  
**Traceability:** `V9-01`, `V9-02`, `V9-04`, `V9-05`, `V9-07`, `E56-02`  
**Primary Modules:** `packages/protocol-core/src/process-flow-graph.ts` (new), `packages/protocol-core/src/index.ts`, `agent-os/scripts/panel-routes/process-flow-routes.ts` (new), `agent-os/scripts/agent-os-panel-server.ts`, `packages/lobby-server/src/routes/process-flow-routes.ts` (new), `packages/lobby-server/src/server.ts`

---

## 1. Purpose

Build the single authoritative, deterministic graph projection engine that transforms live `ProjectRecord`, `project_dispatch_outbox`, `approvals-inbox.ts`, `multi-machine-queue.ts`, and `decision-summary.ts` state into `agent-os/process-flow/v1`—enforcing strict 6-role × private-thread ACL redaction and out-of-checkout private `mark_seen` persistence.

---

## 2. Functional Requirements

### 2.1 Deterministic Projection Engine (`packages/protocol-core/src/process-flow-graph.ts`)
- Pure projection builder `buildProcessFlowSnapshot(input)` accepting live Projects, outbox units, child threads, pending requests/approvals, multi-machine queue snapshots, and canonical `DecisionSummary` quota/spend items.
- **Deterministic Ordering & Layout Hints:** Computes stable topological columns (`column: 0` Coordinators → `column: 1` primary Work Units → `column: 2` nested Fan-Out / Independent Review Sub-Tasks) so nodes never jump unpredictably across polls.
- **Automatic Fan-Out Clustering (`childCluster`):** When a work unit spawns `>= 2` nested sub-tasks or verification/review children, groups them behind a collapsible cluster descriptor (`count: N`, aggregated badge state prioritizing `waiting_for_user` > `fenced_or_stale` > `working` > `done_to_review` > `idle`).
- **Exact Exception Counter Consistency:** `summary.waitingForYou`, `summary.toReview`, and `summary.working` MUST be derived from the exact post-ACL visible node list and reconcile identically with `decision-summary.ts`.
- **Stale & Disconnected Degradation:** When `nowMs - observedAtMs > staleThresholdMs` (or stream disconnected), transitions active `working` edges to `fenced_or_stale` with `streamFreshness: 'stale' | 'offline'` and preserves exact `observedAt` (heartbeats prove connectivity only; only observed state events advance displayed progress).
- **Zero Lease/Secret Exposure:** Deep-clones and strips any `leaseToken`, auth header, or secret-shaped field before returning snapshots.

### 2.2 Per-Operator `Mark Seen` Persistence (Strictly Non-Authorizing)
- `POST /api/workbench/process-flow/nodes/:nodeId/seen` (Desktop, paired operator auth + workspace pin) and `POST /api/v1/agent-lobby/lobbies/:lobbyId/process-flow/nodes/:nodeId/seen` (Hosted, authenticated member with verified project/thread read access).
- Persists `{ nodeId, revisionDigest, seenAt, operatorId }` in out-of-checkout private atomic storage (`0700`/`0600`, symlink/hardlink refusal) on Desktop and SQLite v4 on Hosted.
- **Auto-Invalidation:** If the node's `assignment_revision` or `output_digest` advances after `Mark seen`, `seenByOperator` resets automatically to `false`.
- **Strict Non-Approval Invariant:** Calling `Mark seen` on a `waiting_for_user` node or a review gate NEVER approves, signs, resolves a `DecisionReceipt`, or transitions outbox status (`400 MARK_SEEN_DONE_NODES_ONLY` on non-completed nodes).

### 2.3 Fail-Closed 6-Role × Private-Thread ACL Filtering
- Hosted `GET /api/v1/agent-lobby/lobbies/:lobbyId/process-flow` resolves every project and child thread through `resolveAndAuthorizeProjectScope()` / `canActorAccessRoom()` per request:
  - Unauthenticated requests to a private lobby fail closed (`401`).
  - `Visitor` / `Guest` / non-member callers receive `0` private project coordinators, `0` private child nodes, `0` private edges, and `summary` counts computed strictly over authorized public items (never leaking existence or counts of private work).
  - Revoked members are immediately excluded on next request (`403` on targeted node mutations).

---

## 3. Acceptance & Regression Tests (`verify-phase56-projection-and-acl.ts`)

| Case | Verification Requirement | Evidence Class |
|---|---|---|
| **Multi-Coordinator Projection & Fan-Out** | `2` coordinators + `7` work units + `3`-child nested fan-out project deterministically into exact columns, edges, cluster counts, and exception totals matching `decision-summary.ts`. | `[CI-FIXTURE]` |
| **Private-Thread & 6-Role Isolation** | Guest, Visitor, non-member Member, and revoked Member see `0` private coordinators, nodes, edges, or inflated summary counts; `leaseToken` never appears in responses. | `[CI-FIXTURE]` |
| **Mark Seen Lifecycle & Non-Approval** | `Mark seen` persists across restart for `done_to_review` nodes, resets when `output_digest` changes, refuses `waiting_for_user` nodes (`400 MARK_SEEN_DONE_NODES_ONLY`), and never alters outbox approval status. | `[CI-FIXTURE]` |
| **Stale / Offline & Quota Freshness** | Expired stream timestamps mark `streamFreshness: 'stale'` and preserve `observedAt`; missing provider reset windows stay `freshness: 'unavailable'` with `value: null`. | `[CI-FIXTURE]` |
| **Storage Path Hardening** | Rejects in-checkout persistence paths, symlinks, and hardlinks fail-closed. | `[CI-FIXTURE]` |
