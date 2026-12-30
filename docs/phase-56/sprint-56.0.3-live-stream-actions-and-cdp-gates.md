<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `56.0.3` — Live Stream Reconciliation, Inline Decision Execution, Offline Replay & CDP Gate

**Phase:** 56 (`v8.1.0`)  
**Branch:** `sprint/56.0.3-live-stream-actions-and-cdp-gates`  
**Traceability:** `V9-01`, `V9-04`, `V9-06`, `V9-07`, `E56-04`  
**Primary Modules:** `apps/workbench-ui/src/lib/process-flow-replay.ts` (new), `apps/workbench-ui/src/views/ProcessFlowCanvas.tsx`, `apps/lobby-web/panel/hosted-process-flow.js`, `apps/website/proof-pack/`, project routes and stores on both surfaces, `agent-os/scripts/verify-phase56-live-and-cdp.ts` (new), `agent-os/scripts/verify-phase56.ts` (new), `package.json`

---

## 1. Purpose

Wire real-time event stream reconciliation and live inline decision execution into `ProcessFlowCanvas` across Desktop Workbench and Hosted Panel, ship the zero-setup bundled offline Process Flow Replay (`connect-src 'none'`), and lock the end-to-end headless Chrome CDP (`1440×900` & `390×844`) + WCAG keyboard gate into `npm run verify-phase56` at the front of `verify-all`.

---

## 2. Functional Requirements

### 2.1 Live Event Stream Reconciliation & Honest Stale Handling
- Treat Desktop SSE and Hosted WebSocket events as scoped invalidations. Use an authenticated subscription, server-authorized filters and a fresh scope check at each send. The existing loopback `/api/events` bus alone is insufficient for private data. Keep raw payloads, credentials and cross-project IDs or sequence gaps out of notifications. Coalesce bursts and refresh from the current authorized GET. Use a bounded periodic recheck so silent or missed events cannot leave authority current indefinitely.
- Track the principal, workspace/lobby, project scope, connection generation and latest request locally. Ignore duplicates, abort obsolete fetches, reject delayed responses from previous identities or generations, and resync on gaps. Subscribe before the initial read and repeat it if invalidated in flight. A heartbeat cannot advance observed work. Stop animations and disable mutations immediately on disconnect, missed freshness deadline or reconnect. Preserve the last authorized observation time. Resume only after a successful scoped snapshot.
- On logout, ACL change, session expiry, workspace switch or authorization loss, invalidate subscriptions, cached reads, filters referring to private IDs, DOM and accessibility nodes, open dialogs, tooltips, pending requests and drafts containing private data. Recheck access before showing a restored browser page. Clear private detail on transport loss when scope cannot be revalidated. A stale banner can retain the observation time without retaining private data.

### 2.2 Inline actions and authority

- **Mark seen** uses the [existing sprint contract](sprint-56.0.1-process-flow-projection-and-acl.md). Confirm server persistence before showing a seen marker. Preserve outstanding review and totals.
- **Answer** is available only for a pending, non-authorizing clarification addressed to the operator. Commit a bounded text answer to the scoped request once, recording the principal and time. Return an immutable reply reference for Phase 57. Do not encode text as `decision: approved` or create a receipt. Preserve any separate permission, spend or review blocker.
- **Review & Approve** opens a preflight for one eligible human permission with the current project, agent, task, thread, revision, terms, target, consequences and cost. Reuse the trusted receipt path. The existing signed receipt input never asks for private keys. Independent code review stays in its own workflow. A personal marker, a voice instruction, a role label and a server event confer no grant. Route publication, merge, payment and other unsupported effects to their existing dedicated surfaces.
- **Open Diff** opens the exact authorized assignment and reviewed selection. Use `WorktreeReviewPane` on Desktop. Provide Hosted with an authorized read path for available scoped artifacts and an honest unavailable reason for local-only work. Never accept a client path or fetch a private Desktop checkout from Hosted.
- After a confirmed action, refresh from the authoritative store. A successful HTTP response alone never implies `working`. Preserve queued, blocked and reconciliation states.

### C.1 API Contract Trace

Use the [Flow GET and marker routes](sprint-56.0.1-process-flow-projection-and-acl.md). Define `P` as `/api/workbench/projects/:projectId` on Desktop and `/api/v1/agent-lobby/lobbies/:lobbyId/projects/:projectId` on Hosted. Trace both adapters in [desktop-project-routes.ts](../../agent-os/scripts/panel-routes/desktop-project-routes.ts) and [project-orchestration-routes.ts](../../packages/lobby-server/src/routes/project-orchestration-routes.ts). All responses below are single objects. Pagination unwrap R-23 is N/A.

| Operation | Request and response |
|---|---|
| `POST P/requests/:requestId/answer` (new scoped clarification contract) | `{ threadId, revisionDigest, answer, clientRequestId }`. Bind to the authenticated principal, question and current operation. Reject non-questions, changed revisions, stale threads, empty or oversized content. Persist the reply and its idempotency entry atomically. Return `{ requestId, replyId, answeredAt }`. Return the same result on an identical authorized retry and reject conflicts. |
| `POST P/requests/:requestId/triage` (existing) | Human `decision` plus a signed `decision_receipt` for approval. Bind current scope to the exact terms, assignment and request. Normalize Desktop `{ ok, request, resumedOperationId }` and Hosted `{ request, resumed_operation_id }`. Read current state after either result. |

Recheck identity, eligibility, target, assignment and request under the committing lock or transaction. Require trusted Ed25519 verification, current signer authorization and revocation check, signer-to-actor binding, time validity and durable single use for signed approvals. Compare the current requested operation with the signed terms. Preserve stricter category, quorum and self-review checks across every reachable alias. Refuse stale, bulk or voice signing, wrong-project, wrong-agent, wrong-thread and cross-principal requests even when submitted directly. Test two concurrent submissions and a lost acknowledgement across restart. Never retry an uncertain write automatically. Reconcile the original before another attempt.

### C.2 Form Completeness Gate

Bind IDs from the selected authorized object. No editable identifiers, secrets, bulk controls or preselected approval. Validate required input, show errors inline, preserve only permitted drafts and restore focus on cancel. The button loading state prevents duplicate submission. Error parsing handles structured errors, invalid bodies, timeout, policy changes and conflicts. Reopen with fresh terms after revision drift.

### 2.3 Zero-Setup Bundled Offline Process Flow Replay (`V9-06`)
- Ship a deterministic, read-only offline fixture (`apps/workbench-ui/src/lib/process-flow-replay.ts` and companion Proof Pack preview under `apps/website/proof-pack/`) requiring no keys, model, wallet or network. Package all replay assets for local use and enforce `connect-src 'none'` in the isolated replay document. Apply restrictive resource policies to scripts, fonts, media and frames as well. Never weaken or replace live application CSP.
- Walks an evaluator through `2` Coordinators, `7` work units, an expandable `+3` nested fan-out cluster, `Mark seen`, an inline `DecisionReceipt` transition (`waiting_for_user` → `working`), and a simulated stream-disconnect stale degradation step.
- Explicitly labeled **`Replay Fixture · Zero Network · No Live Models`** on screen so synthetic replay data is never confused with a live run. Simulate transitions in memory only, with no mounted live handlers, signing, durable writes or external navigation. Test a cold bundled launch with network disabled and inspect all browser requests, including subresources and beacons. A downloaded page in a warm cache alone is insufficient.

### 2.4 Real Headless Chrome CDP & WCAG Keyboard Verification Gate
- `agent-os/scripts/verify-phase56-live-and-cdp.ts` launches both Desktop Workbench server and Hosted Lobby/Panel against isolated disposable stores and drives real Chromium via CDP at `1440×900` and `390×844`:
  1. Verifies Anchor Test A (`2` Coordinators, `7` work units, `+3` fan-out expand, `Mark seen`, inline `DecisionReceipt` approval transition `waiting_for_user` → `working`, exact `Flow ↔ Board` count parity).
  2. Verifies Anchor Test B (Guest/non-member sees `0` private nodes/counts/edges; disconnected stream degrades visibly to `stale` with exact `observedAt`; missing quota reset window stays `unavailable`).
  3. Verifies keyboard-only navigation (`Tab`, `Enter`, `Space`, `Escape`) across header filters, `Flow ↔ Board` toggle, `+3` cluster button, and inline action drawers.
  4. Asserts `0` console errors, `0` uncaught exceptions, `0` CSP violations, `0` inline `style=` attributes, and `0px` horizontal overflow (`scrollWidth <= clientWidth`).
- Wire `npm run verify-phase56` (`verify-phase56-projection-and-acl` + `verify-phase56-canvas-ui` + `verify-phase56-live-and-cdp`) at the front of `verify-all` alongside `verify-phase55` through `verify-phase41`.

---

## 3. Acceptance & Regression Tests (`verify-phase56.ts`)

| Case | Verification Requirement | Evidence Class |
|---|---|---|
| **Anchor Test A (Desktop + Hosted CDP `1440px` & `390px`)** | Full multi-coordinator canvas, `+3` fan-out expand, `Mark seen` persistence, inline `DecisionReceipt` transition, `Flow ↔ Board` parity, `0` CSP/console errors, `0px` overflow. | `[CANDIDATE-BROWSER]` |
| **Anchor Test B (Privacy + Live Revocation + Stale Stream)** | Non-member & revoked member see `0` private nodes/counts; stream drop marks edges `stale` with `observedAt`; quota `unavailable` stays explicit. | `[CI-FIXTURE]` + `[CANDIDATE-BROWSER]` |
| **Authority Guardrails** | `Mark seen` never satisfies approval; self-review refuses (`403 SELF_REVIEW_FORBIDDEN`); stale `revisionDigest` refuses (`409`); no auto-merge endpoint exposed on canvas. | `[CI-FIXTURE]` |
| **Zero-Setup Offline Replay** | Runs cleanly under `connect-src 'none'` with zero keys/wallet and clear replay-fixture provenance banner. | `[CANDIDATE-BROWSER]` |
| **Carry-Forward Zero Regression** | `npm run verify-all` passes all Phase `56` + `55`..`41` checks (`116` Phase 42 IDs, `T01`–`T20`, `P01`–`P27`). | `[CI-FIXTURE]` |

### B5/B6/B7 Accessibility and operator acceptance

| Agent assignment | Responsibility |
|---|---|
| Neon | Demonstrate both live route stacks against disposable authoritative stores and the isolated replay separately. |
| Accessibility Specialist (lead) | Verify keyboard operation, dialog naming, focus return and announcements for the operator answering or approving a request. |

Run the expanded [anchor cases](README.md), including a pending child in a collapsed cluster, an answer with a concurrent permission blocker, delayed dispatch, a late response after revocation, a reconnect gap, out-of-order responses, a failed write, a stale receipt and a view switch during refresh. Check persisted effects across reload and server restart. Test keyboard cancellation without submitting, retained focus after live changes and safe focus fallback when a node disappears. Verify that hidden items leave no accessible name or count behind.

### Out of Scope

| Item | Classification | Action |
|---|---|---|
| Personal Decisions reply mirrored into source threads | Scheduled | `57.0.2` reuses the question and reply IDs. |
| Release authorization | Separate decision | `56.0.4` review and Owner authorization. |
