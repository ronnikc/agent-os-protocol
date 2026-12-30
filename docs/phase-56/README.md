<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 56 (`v8.1.0`) — Detailed Specification: Live Agent Process Flow Canvas & Exception-First Command

**Document Type:** Documentation-Only Planning Specification (No product code edits, version bumps, tags, or deployments in this PR.)  
**Anchored Baseline:** Released [`v8.0.0`](https://github.com/ronnikc/agent-os-protocol/releases/tag/v8.0.0) (`782de63bf596a2eb535cc01f97c3ee442e78db0e`). [#897](https://github.com/ronnikc/agent-os-protocol/pull/897) merged as `dc09683e`. Record the actual implementation base independently.

**Roadmap Reference:** [`docs/roadmap-v8.1-to-v9.0.md`](../roadmap-v8.1-to-v9.0.md)  
**Operator Setup:** [`docs/phase-56/operator-setup.md`](operator-setup.md) · [`Traceability Matrix`](traceability-matrix.csv) · [`Evidence Register`](evidence-register.csv)  
**Sprint Specs:**
- [`sprint-56.0.0-baseline-and-contract.md`](sprint-56.0.0-baseline-and-contract.md) — Phase 56 Baseline Verification, Process Flow Schema Contract & Operator Setup
- [`sprint-56.0.1-process-flow-projection-and-acl.md`](sprint-56.0.1-process-flow-projection-and-acl.md) — Authoritative Graph Projection (`process-flow-graph.ts`), Fan-Out Clustering, Stale Degradation & 6-Role / Private-Thread ACL Isolation
- [`sprint-56.0.2-desktop-and-hosted-canvas-ui.md`](sprint-56.0.2-desktop-and-hosted-canvas-ui.md) — Strict-CSP Native SVG/DOM `ProcessFlowCanvas` (`Flow ↔ Board` Toggle), Semantic Edges, Inline Actions & Bottom-Docked Multi-Window Quota Bar
- [`sprint-56.0.3-live-stream-actions-and-cdp-gates.md`](sprint-56.0.3-live-stream-actions-and-cdp-gates.md) — Live Event Reconciliation, Inline `Mark Seen` / `Answer` / `DecisionReceipt` Execution, Zero-Setup Offline Flow Replay & `1440px`/`390px` CDP + Keyboard Gate
- [`sprint-56.0.4-review-remediation-and-release.md`](sprint-56.0.4-review-remediation-and-release.md) — Astra Independent Review, Consolidated Remediation PR, Parallel Signing Checks & Separately Authorized `v8.1.0` Release

---

## 1. Objective & Release-Earning Exit Test

Phase 56 (`v8.1.0`) solves the multi-coordinator visibility gap in `v8.0.0`: instead of clicking across `Home`, `Projects`, `Threads`, `Approvals`, and `Machines` to reconstruct what is running, waiting for you, or ready for review, operators see the **entire live multi-project agent process flow on one interactive canvas**—backed 100% by authoritative AOS store state and toggleable in one click with the synchronized accessible `Board` view.

### Anchor A. One workload across both renderers

Seed two authorized projects with independently observed active coordinators and the following work. The `+3` is a view control. The three grandchildren are additional records with no pending action in the initial snapshot.

| Group | Seed | Expected state |
|---|---|---|
| Coordinators | `A`, `B` | Two working |
| Direct children of A | `A1` scoped permission, `A2` completed result, `A3` active parent, `A4` active work | One waiting, one to review, two working |
| Direct children of B | `B1` clarification, `B2` completed result, `B3` active work | One waiting, one to review, one working |
| Children of A3 | `C1` and `C2` queued, `C3` completed independent review with recorded verdict | Three idle, with their actual lifecycle labels |

The full snapshot has **12 records and 10 parent edges**. Counts in the order `waitingForYou / toReview / working / idle / fencedOrStale` start at **2 / 2 / 5 / 3 / 0**. Collapse, expand, switch view, filter and mark A2 seen without changing those totals or the review gate. Change C1 to a pending question in a separate variant. Expect **3 / 2 / 5 / 2 / 0** even when collapsed. Selecting the waiting filter reveals C1 and its authorized ancestors.

From the initial state, approve A1 with a valid scoped receipt. After the server confirms an active run expect **1 / 2 / 6 / 3 / 0**. Also exercise approval with dispatch delayed or refused. The UI must wait for observed state. Change A2’s output to clear its personal marker. Answer B1 once and prove no approval or spending authority was created. Run through both real route stacks at `1440×900` and `390×844` in Flow and Board, without browser, CSP or overflow errors.

### Anchor B. Privacy, revocation and stale data

Repeat A with a restricted child, hidden grandchild, private quota and a reverse-only task link. Compare authorized results with those from an otherwise identical store lacking the hidden records. Require equal visible graph, totals, hints, events, freshness and quota data. Revoke access during an open dialog and race a delayed response. No private state may reappear. Drop transport independently of expiring one quota metric, exercise reconnect, and confirm that only an authorized snapshot can restore live state. See the [role cases](sprint-56.0.1-process-flow-projection-and-acl.md) and [browser gates](sprint-56.0.3-live-stream-actions-and-cdp-gates.md).

---

## 2. Strict Scope Rule

> **If Sprint `56.0.1` (authoritative graph projection + ACL isolation) or Sprint `56.0.2` (strict-CSP native SVG/DOM `ProcessFlowCanvas` + `Flow ↔ Board` toggle + inline quick actions) slips, defer visual polish animations and secondary filter chips first.** Never add third-party graph/diagramming libraries, never weaken strict CSP (`script-src 'self'`, `script-src-attr 'none'`), and never fabricate live telemetry.

---

## 3. Architecture & Data Flow

```mermaid
flowchart TD
  S["Projects, work, decisions and telemetry"] --> A["Resolve operator and authorized scope"]
  A --> F["Filter linked work and metric sources"]
  F --> P["Project the authorized snapshot"]
  P --> V["Flow, Board, filters and quota bar"]
  V --> R["Recheck each confirmed action"]
  R --> S
```

The [read contract](process-flow-v1.schema.json) contains display data and action hints. Only the authoritative handlers may commit effects. On a policy or identity change, clear all derived state before reading again.

---

## 4. Linear R-35 Sprint Plan

The merged planning work and its approved revision cover `56.0.0` after the [baseline checks](operator-setup.md). Record their exact inputs. No duplicate baseline PR is needed when they pass. Start `56.0.1` from updated `main`. Stack `56.0.2` and `56.0.3` from their predecessor tips, targeting `main`, and reverify each rebased delta. Return the implementation stack and evidence for independent review before release work.

| Sprint | Branch | Scope | Verification Gate |
|---|---|---|---|
| **56.0.0** | Planning PR and reviewed revision | Reconfirm `v8.0.0` baseline (`782de63b`), lock `process-flow/v1` schema & operator setup, initialize Phase 56 traceability & evidence register | Docs + CSV + `verify-phase55` intact |
| **56.0.1** | `sprint/56.0.1-process-flow-projection-and-acl` | `packages/protocol-core/src/process-flow-graph.ts` deterministic coordinator → work-unit → nested `+N` fan-out projection, exception counters, `mark_seen` state persistence (out-of-checkout private atomic store), stale-stream degradation, and Desktop/Hosted ACL-scoped API routes | `npm run verify-phase56-projection-and-acl` |
| **56.0.2** | `sprint/56.0.2-desktop-and-hosted-canvas-ui` | Strict-CSP native SVG/DOM `ProcessFlowCanvas.tsx` (Desktop) & `hosted-process-flow.js` (Hosted): `Flow ↔ Board` toggle, exception filter strip, semantic left-to-right Bézier edges (`working`, `waiting_for_user`, `done_to_review`, `fenced_or_stale`, `idle`), collapsible `+N` clusters, scoped `Mark seen` / `Open Diff` and previews for `Answer` / `Approve`, and bottom-docked multi-window source-and-age quota strip | `npm run verify-phase56-canvas-ui` |
| **56.0.3** | `sprint/56.0.3-live-stream-actions-and-cdp-gates` | Live event stream reconciliation, inline `DecisionReceipt` & question-answer dispatch, zero-setup offline Process Flow replay (`connect-src 'none'`), and real headless Chrome CDP `1440×900` + `390×844` + WCAG keyboard gate wired at front of `verify-all` | `npm run verify-phase56` |
| **56.0.4** | Independent Astra Review | Independent Phase 56 audit, consolidated remediation PR, parallel signing/hardware matrix recheck, and separately authorized `v8.1.0` release | All applicable current-head checks + Astra sign-off + separate Owner authorization |

---

## 5. Manual vs. Automated Action Matrix (Phase 56)

| Action | Mode | Gate / Authority |
|---|---|---|
| Project authoritative flow graph & exception counts | Automatic (server-computed) | Filtered by authenticated operator / live 6-role RBAC & private-thread ACLs |
| Expand/collapse `+N` nested fan-out clusters & toggle `Flow ↔ Board` | UI-only local state | Zero side effects; keyboard accessible (`Enter`/`Space`/arrow focus) |
| Filter canvas by `waiting for you` / `to review` / `working` | UI-only filter | Zero data mutation; synchronized with Board view |
| `Mark seen` on a completed review node | Explicit operator click | Persists per-operator acknowledgement (`seenAt`) only — **never approves, merges, or completes a review gate** |
| Answer a clarification | Explicit operator action | Bound to the pending question, principal, thread and revision. No receipt, approval, privilege change or external effect |
| Submit scoped permission | Explicit human confirmation | Existing trusted `DecisionReceipt` checks, refusal of self-review (`403 SELF_REVIEW_FORBIDDEN`), and `VOICE_CANNOT_SIGN` |
| Open offline bundled Process Flow Replay | Automatic (offline) | Zero network (`connect-src 'none'`), zero model/wallet/credentials required |
| Merge PR, deploy, cut release, transfer funds | **Never automated from Canvas** | Strictly outside canvas quick-actions; requires dedicated authorized paths |

---

## 6. Exit Criteria for Phase 56 (`v8.1.0`)

- `npm run verify-phase56` passes cleanly and is wired at the front of `verify-all` alongside `verify-phase55` through `verify-phase41` (all `116` Phase 42 IDs, `T01`–`T20`, and `P01`–`P27` zero-regression intact).
- Real headless Chrome CDP passes at `1440×900` and `390×844` on both Desktop Workbench and Hosted Panel with `0` console/CSP errors, `0px` horizontal overflow, verified keyboard traversal, and exact `Flow ↔ Board` count parity.
- Independent Astra audit completed, any required consolidated remediation merged on green CI, `docs/phase-56/evidence-register.csv` honestly populated across all 6 evidence classes, and separate explicit Owner authorization obtained before version bump (`8.1.0`), tag, or publication.
