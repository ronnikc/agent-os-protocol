<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `56.0.3` — Live Stream Reconciliation, Inline Decision Execution, Offline Replay & CDP Gate

**Phase:** 56 (`v8.1.0`)  
**Branch:** `sprint/56.0.3-live-stream-actions-and-cdp-gates`  
**Traceability:** `V9-01`, `V9-04`, `V9-06`, `V9-07`, `E56-04`  
**Primary Modules:** `apps/workbench-ui/src/lib/process-flow-replay.ts` (new), `apps/workbench-ui/src/views/ProcessFlowCanvas.tsx`, `apps/lobby-web/panel/hosted-process-flow.js`, `apps/website/proof-pack/`, `agent-os/scripts/verify-phase56-live-and-cdp.ts` (new), `agent-os/scripts/verify-phase56.ts` (new), `package.json`

---

## 1. Purpose

Wire real-time event stream reconciliation and live inline decision execution into `ProcessFlowCanvas` across Desktop Workbench and Hosted Panel, ship the zero-setup bundled offline Process Flow Replay (`connect-src 'none'`), and lock the end-to-end headless Chrome CDP (`1440×900` & `390×844`) + WCAG keyboard gate into `npm run verify-phase56` at the front of `verify-all`.

---

## 2. Functional Requirements

### 2.1 Live Event Stream Reconciliation & Honest Stale Handling
- Subscribe to Desktop SSE / Hosted WebSocket project, thread, outbox, and approval events without replacing full DOM state on every heartbeat.
- **Reconnect & Resync:** On WebSocket/SSE disconnect, immediately transition `streamFreshness` to `'offline'` / `'stale'`, halt active edge dash animations, display exact `observedAt` age, and automatically re-fetch authoritative `/process-flow` snapshot on reconnect before restoring `'live'` state.
- **Live Revocation:** When an operator's membership or thread ACL is revoked mid-session on Hosted, the live stream terminates and private nodes disappear immediately from the canvas and Board views (`0` lingering cached private titles).

### 2.2 Inline Quick Actions (Strictly Preserving AOS Authority Gates)
- **`Mark seen` (`done_to_review` nodes only):** Calls `POST .../process-flow/nodes/:nodeId/seen`; dims the review badge locally and persists across full page reload while leaving outbox approval status untouched.
- **`Answer` (`blockerKind === 'answer'`):** Opens an inline accessible drawer/dialog bound to the exact `requestId` and `threadId`; submits the operator's answer through the existing authenticated request-answer route and transitions the node edge from `waiting_for_user` → `working` upon confirmed server event.
- **`Review & Approve` (`blockerKind === 'permission' | 'review'`):** Opens the existing digest-bound `DecisionReceipt` approval sheet displaying exact `scope`, `revisionDigest`, `costEstimate`, and `targetBranch`; enforces server-side Ed25519 signature verification, `403 SELF_REVIEW_FORBIDDEN`, and `VOICE_CANNOT_SIGN` — **never bypasses `DecisionReceipt` or auto-merges a PR from the canvas**.
- **`Open Diff`:** Navigates directly to the exact `WorktreeReviewPane` / Hosted worktree diff for that work unit without losing the active Process Flow filter state on back-navigation.

### 2.3 Zero-Setup Bundled Offline Process Flow Replay (`V9-06`)
- Ship a deterministic, read-only offline fixture (`apps/workbench-ui/src/lib/process-flow-replay.ts` and companion Proof Pack preview under `apps/website/proof-pack/`) requiring zero API keys, zero local model, zero wallet, and zero network (`connect-src 'none'`).
- Walks an evaluator through `2` Coordinators, `7` work units, an expandable `+3` nested fan-out cluster, `Mark seen`, an inline `DecisionReceipt` transition (`waiting_for_user` → `working`), and a simulated stream-disconnect stale degradation step.
- Explicitly labeled **`Replay Fixture · Zero Network · No Live Models`** on screen so synthetic replay data is never confused with a live run.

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
