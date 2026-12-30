<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `56.0.1` — Authoritative Process Flow Graph Projection, Fan-Out Clustering & ACL Isolation

**Phase:** 56 (`v8.1.0`)  
**Branch:** `sprint/56.0.1-process-flow-projection-and-acl`  
**Traceability:** `V9-01`, `V9-02`, `V9-04`, `V9-05`, `V9-07`, `E56-02`  
**Primary Modules:** `packages/protocol-core/src/process-flow-graph.ts` (new), `packages/protocol-core/src/index.ts`, `agent-os/scripts/panel-routes/process-flow-routes.ts` (new), `agent-os/scripts/panel-routes/workbench-routes.ts`, `agent-os/scripts/agent-os-panel-server.ts`, `packages/lobby-server/src/routes/process-flow-routes.ts` (new), `packages/lobby-server/src/server.ts`

---

## 1. Purpose

Build the single authoritative, deterministic graph projection engine that transforms live `ProjectRecord`, `project_dispatch_outbox`, `approvals-inbox.ts`, `multi-machine-queue.ts`, and `decision-summary.ts` state into `agent-os/process-flow/v1`—enforcing strict 6-role × private-thread ACL redaction and out-of-checkout private `mark_seen` persistence.

---

## 2. Functional Requirements

### 2.1 Deterministic Projection Engine (`packages/protocol-core/src/process-flow-graph.ts`)
- Pure projection builder `buildProcessFlowSnapshot(input)` accepting live Projects, outbox units, child threads, pending requests/approvals, multi-machine queue snapshots, and authorized `CanonicalDecisionSummary` quota/spend items and an injected clock. Consume only the prefiltered, allowlisted records described in section 2.3. Use the [shared contract](sprint-56.0.0-baseline-and-contract.md) on both surfaces.
- **Deterministic Ordering & Layout Hints:** Computes stable topological columns (`column: 0` Coordinators → `column: 1` primary Work Units → `column: 2` nested Fan-Out / Independent Review Sub-Tasks) so nodes never jump unpredictably across polls.
- **Automatic Fan-Out Clustering (`childCluster`):** When a work unit spawns `>= 2` nested sub-tasks or verification/review children, groups them behind a collapsible cluster descriptor (`count: N`, aggregated badge state prioritizing `fenced_or_stale` > `waiting_for_user` > `working` > `done_to_review` > `idle`).
- **Exact Exception Counter Consistency:** Count each authorized root and child exactly once. Compare with `decision-summary.ts` by matching decision or run IDs within scope. Preserve unlinked decisions in their original inbox. Count each node once even if it has several decisions.
- **Stale & Disconnected Degradation:** When `nowMs - observedAtMs > staleThresholdMs` (or stream disconnected), transitions affected active nodes and their edges to `fenced_or_stale`, recomputes totals and clusters, disables mutations with `streamFreshness: 'stale' | 'offline'` and preserves exact `observedAt` (heartbeats prove connectivity only; only observed state events advance displayed progress).
- **Zero Lease/Secret Exposure:** Construct closed display DTOs. Never serialize raw stores, request contexts, paths, prompts, free-form errors, signer material, URLs, `lease_token` or `leaseToken`. Bound, sanitize and render approved text fields as plain text. Inject canaries into nested data, titles and labels. Scan responses, events, audit output, client caches and rendered accessibility names.

#### State mapping in priority order

| Source condition | Projection |
|---|---|
| Fenced, failed, reconciliation required, inconsistent evidence or expired active observation | `fenced_or_stale` with a reason and safe recovery path. No privileged inline action. |
| Pending question or permission the current operator can resolve | `waiting_for_user` with the typed blocker. Preserve separate pending items in the scoped inbox. |
| Reviewable output with review outstanding for this operator | `done_to_review`. Only current completed output can be marked seen. Keep the independent review obligation until resolved. |
| Observed active run or coordinator | `working` only from a confirmed operation. A coordinator with active children alone is insufficient. |
| Other authorized state | `idle` with the actual status, such as queued, cancelled, waiting on someone else or completed. Preserve independent verdicts. |

Source statuses remain unchanged. An operator with read-only access sees the appropriate status but no restricted actions. Use one injected clock and the source ageing policy. Test immediately before, at and after expiry. Missing timestamps never establish liveness. If a consistent scoped snapshot cannot be obtained, deny or return an explicit unavailable state. Never return a partial graph as complete.

### 2.2 Per-Operator `Mark Seen` Persistence (Strictly Non-Authorizing)
- `POST /api/workbench/process-flow/nodes/:nodeId/seen` (Desktop, paired operator auth + workspace pin) and `POST /api/v1/agent-lobby/lobbies/:lobbyId/process-flow/nodes/:nodeId/seen` (Hosted, authenticated member with verified project/thread read access).
- Persists `{ scopeId, projectId, nodeId, revisionDigest, seenAt, operatorId }` with the principal, scope and timestamp assigned by the server in out-of-checkout private atomic storage (`0700`/`0600`, symlink/hardlink refusal) on Desktop and a private additive table in the actual Hosted v3/v4 SQLite store. Enforce per-principal uniqueness, bounded retention and atomic writes across processes. Apply equivalent owner-only permissions on Windows. Preserve markers on restart and remove them on the relevant retention or deletion event.
- **Auto-Invalidation:** If the node's `assignment_revision` or `output_digest` advances after `Mark seen`, `seenByOperator` resets automatically to `false`.
- **Strict Non-Approval Invariant:** Calling `Mark seen` on a `waiting_for_user` node or a review gate NEVER approves, signs, resolves a `DecisionReceipt`, or transitions outbox status (`400 MARK_SEEN_DONE_NODES_ONLY` on non-completed nodes).

### 2.3 Fail-closed access checks before projection

**Hosted.** Use the live actor, `resolveAndAuthorizeProjectScope` and `projectWorkForActor` in [project-scope.ts](../../packages/lobby-server/src/routes/project-scope.ts). Resolve both directions of task, unit, request and thread bindings. Require a valid ancestry chain with applicable room restrictions and project membership. A missing required thread, inconsistent scope or cycle is a denial. Only the existing owner/platform manager override applies. A project manager alone has no room override.

| Caller | Required observation |
|---|---|
| Visitor, Guest | Private lobby denied. In a public lobby at most the existing public redacted projection, without operational graph, account metrics or actions. |
| Invited | No project work or actions while invitation is pending. |
| Member | Test non-project member, viewer, contributor, reviewer and project manager. Verify private ancestors, `allowed_agents`, `allowed_roles`, reverse-only links, peer isolation and action-specific permissions. |
| Owner, Admin | Resolve current authority in the requested lobby. No cross-lobby grants, receipt bypass, or automatic access to private provider accounts. |
| Revoked or expired session | Deny existing work, new mutations and live updates, including delayed delivery. Exercise separate project and thread revocations. |

**Desktop.** Mount inside the existing Workbench guards. Require the paired operator, loopback Host and Origin checks, the active workspace and the same project and thread scope as the existing route. Reject attempts to substitute workspace, identity or project. Neither a local socket nor a graph ID authenticates an operator.

**Both.** Filter before composing any edges, counters, badges, fan-out, age, quota, cursor, version or cache key. Never include a hidden descendant in an aggregate for its parent. Test data invariance with and without a hidden subtree at a fixed clock. Scope caches by principal, tenant, workspace and authorization generation. Return `Cache-Control: no-store` on private responses. Re-resolve for each delivery and atomically recheck before mutations. Preserve the existing distinction among authentication failures, known forbidden actions and uniformly hidden or nonexistent targets. Do not expose a node-existence oracle.

---

## 3. Acceptance & Regression Tests (`verify-phase56-projection-and-acl.ts`)

| Case | Verification Requirement | Evidence Class |
|---|---|---|
| **Multi-Coordinator Projection & Fan-Out** | `2` coordinators + `7` work units + `3`-child nested fan-out project deterministically into exact columns, edges, cluster counts, and the [anchor totals](README.md) including the collapsed pending-child variant. Include invalid topology and overlapping decision IDs. | `[CI-FIXTURE]` |
| **Private-Thread & 6-Role Isolation** | Guest, Visitor, Member outside the project, and revoked Member see `0` private coordinators, nodes, edges, or inflated summary counts; `leaseToken` never appears in responses. | `[CI-FIXTURE]` |
| **Mark Seen Lifecycle & Non-Approval** | `Mark seen` persists across restart for `done_to_review` nodes, resets when `output_digest` changes, refuses `waiting_for_user` nodes (`400 MARK_SEEN_DONE_NODES_ONLY`), and never alters outbox approval status. | `[CI-FIXTURE]` |
| **Stale / Offline & Quota Freshness** | Expired stream timestamps mark `streamFreshness: 'stale'` and preserve `observedAt`; missing provider reset windows stay `freshness: 'unavailable'` with `value: null`. Test provider age, absent limits, mismatched units, distinct windows and a legacy single window. | `[CI-FIXTURE]` |
| **Storage Path Hardening** | Rejects in-checkout persistence paths, symlinks, and hardlinks fail-closed. | `[CI-FIXTURE]` |

## 4. Implementation gates

| Agent assignment | Responsibility |
|---|---|
| Neon | Prove real project, approval, queue and provider inputs on both servers. |
| Accessibility Specialist (lead) | Check status semantics for an operator locating blocked work by keyboard. |

### C.1 API Contract Trace

In `agent-os/scripts/panel-routes/workbench-routes.ts` mount `/api/workbench/process-flow`. In `packages/lobby-server/src/server.ts` mount `/api/v1/agent-lobby/lobbies/:lobbyId/process-flow`. Both use the same suffixes.

| Method and suffix | Body and response |
|---|---|
| `GET` at the mount | No body. Single [snapshot](process-flow-v1.schema.json), including an authorized empty result. Pagination unwrap R-23 is N/A. |
| `POST /nodes/:nodeId/seen` | Only `{ revisionDigest }`. Resolve the authorized node, compare its live revision and commit one marker. Return `{ nodeId, revisionDigest, seenAt }`. Identical repeats return the same marker. A stale write returns `409` without changing either version. |

Validate route contracts before the UI sprint. Demonstrate two operators, same node IDs in two projects, wrong workspace, stale output, expired session, concurrent writers, write failure and restart. Re-read the authoritative store after each refusal and prove no mutation.

### C.2 Form Completeness Gate

No edit form. The only input comes from the current authorized result. Reject caller-supplied actor, timestamp, scope, extra fields and malformed input.

### B5/B6/B7 Accessibility and cross-cutting acceptance

- Provide text labels and blocking reasons for each status, including missing observations. Map server codes to safe, actionable errors. Error parsing must handle malformed and non-JSON responses without leaking content.
- Button loading state is N/A on the server. Test duplicate requests now and the corresponding disabled button in `56.0.2`.

### Out of Scope

| Item | Classification | Action |
|---|---|---|
| Canvas and Board | Scheduled | `56.0.2` |
| Live stream, answer and receipt submission | Scheduled | `56.0.3` |
