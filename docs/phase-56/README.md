<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 56 (`v8.1.0`) — Detailed Specification: Live Agent Process Flow Canvas & Exception-First Command

**Document Type:** Documentation-Only Planning Specification (No product code edits, version bumps, tags, or deployments in this PR.)  
**Anchored Baseline:** Released [`v8.0.0`](https://github.com/ronnikc/agent-os-protocol/releases/tag/v8.0.0) (`main` at `d7d71ce4`)  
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

### Two Mandatory Anchor Tests (Must Pass Before `v8.1.0` Cut)
1. **Anchor Test A — Live Multi-Coordinator Flow & Inline Decision Resolution (`56.0.1`–`56.0.3`):**
   - Seed a multi-project workspace with `2` active Coordinators (Project Bosses), `7` child work units (`2` waiting for human permission/answer, `2` done to review, `3` actively working), and a `3`-child nested fan-out cluster (including an independent reviewer verdict).
   - Verify Desktop Workbench (`1440×900` & `390×844`) and Hosted Panel render exact synchronized counts (`2 waiting for you` · `2 to review` · `5 working`), expand the `+3` nested fan-out cluster, click `Mark seen` on a completed node, resolve one waiting `DecisionReceipt` inline, and observe the edge transition cleanly from `waiting_for_user` (amber dotted) → `working` (blue animated/solid) with `0` console/CSP errors and `0px` horizontal overflow.
2. **Anchor Test B — Fail-Closed Privacy & Stale-Stream Honesty (`56.0.1` + `56.0.3`):**
   - Query the Hosted Process Flow endpoint as a `Guest` / non-member against a workspace containing private projects and private child threads: confirm `0` private node titles, IDs, counts, or edges appear anywhere in the payload or DOM.
   - Disconnect the live event stream or expire provider quota freshness: confirm affected edges and bottom-docked multi-window quota bars degrade visibly to `stale` / `unavailable` with exact `observed_at` timestamps rather than faking active motion or inventing reset countdowns.

---

## 2. Strict Scope Rule

> **If Sprint `56.0.1` (authoritative graph projection + ACL isolation) or Sprint `56.0.2` (strict-CSP native SVG/DOM `ProcessFlowCanvas` + `Flow ↔ Board` toggle + inline quick actions) slips, defer visual polish animations and secondary filter chips first.** Never add third-party graph/diagramming libraries, never weaken strict CSP (`script-src 'self'`, `script-src-attr 'none'`), and never fabricate live telemetry.

---

## 3. Architecture & Data Flow

```mermaid
flowchart LR
  subgraph Stores["Authoritative v8.0.0 State (Single Source of Truth)"]
    Proj["DesktopProjectStore / Hosted SQLite v4 Projects & Outbox"]
    Inbox["approvals-inbox.ts & Pending Requests"]
    Queue["multi-machine-queue.ts & Paired Nodes"]
    Dec["decision-summary.ts (Source-and-Age Quota & Spend)"]
  end

  subgraph Engine["Process Flow Projection Engine (56.0.1)"]
    Graph["process-flow-graph.ts (Deterministic DAG + Fan-Out Clustering)"]
    ACL["project-scope.ts 6-Role & Private-Thread Redaction"]
  end

  subgraph UI["Desktop Workbench & Hosted Panel (56.0.2–56.0.3)"]
    Header["Exception Strip: N waiting · M to review · K working · Flow/Board Toggle"]
    Canvas["Strict-CSP Native SVG/DOM ProcessFlowCanvas (+N Expandable Clusters)"]
    Board["Synchronized Accessible Board / List View (WCAG AA Keyboard)"]
    Footer["Bottom-Docked Multi-Window Quota & Spend Bar (Freshness + Reset Times)"]
  end

  Proj --> Graph
  Inbox --> Graph
  Queue --> Graph
  Dec --> Graph
  Graph --> ACL
  ACL --> Header
  ACL --> Canvas
  ACL --> Board
  Dec --> Footer
```

---

## 4. Linear R-35 Sprint Plan

| Sprint | Branch | Scope | Verification Gate |
|---|---|---|---|
| **56.0.0** | `sprint/56.0.0-baseline-docs` | Reconfirm `v8.0.0` baseline (`d7d71ce4`), lock `process-flow/v1` schema & operator setup, initialize Phase 56 traceability & evidence register | Docs + CSV + `verify-phase55` intact |
| **56.0.1** | `sprint/56.0.1-process-flow-projection-and-acl` | `packages/protocol-core/src/process-flow-graph.ts` deterministic coordinator → work-unit → nested `+N` fan-out projection, exception counters, `mark_seen` state persistence (out-of-checkout private atomic store), stale-stream degradation, and Desktop/Hosted ACL-scoped API routes | `npm run verify-phase56-projection-and-acl` |
| **56.0.2** | `sprint/56.0.2-desktop-and-hosted-canvas-ui` | Strict-CSP native SVG/DOM `ProcessFlowCanvas.tsx` (Desktop) & `hosted-process-flow.js` (Hosted): `Flow ↔ Board` toggle, exception filter strip, semantic left-to-right Bézier edges (`working`, `waiting_for_user`, `done_to_review`, `fenced_or_stale`, `idle`), collapsible `+N` clusters, inline `Mark seen` / `Open Diff` / `Answer` / `Approve`, and bottom-docked multi-window source-and-age quota strip | `npm run verify-phase56-canvas-ui` |
| **56.0.3** | `sprint/56.0.3-live-stream-actions-and-cdp-gates` | Live event stream reconciliation, inline `DecisionReceipt` & question-answer dispatch, zero-setup offline Process Flow replay (`connect-src 'none'`), and real headless Chrome CDP `1440×900` + `390×844` + WCAG keyboard gate wired at front of `verify-all` | `npm run verify-phase56` |
| **56.0.4** | Independent Astra Review | Independent Phase 56 audit, consolidated remediation PR, parallel signing/hardware matrix recheck, and separately authorized `v8.1.0` release | Full 13/13 CI + Astra sign-off + separate Owner authorization |

---

## 5. Manual vs. Automated Action Matrix (Phase 56)

| Action | Mode | Gate / Authority |
|---|---|---|
| Project authoritative flow graph & exception counts | Automatic (server-computed) | Filtered by authenticated operator / live 6-role RBAC & private-thread ACLs |
| Expand/collapse `+N` nested fan-out clusters & toggle `Flow ↔ Board` | UI-only local state | Zero side effects; keyboard accessible (`Enter`/`Space`/arrow focus) |
| Filter canvas by `waiting for you` / `to review` / `working` | UI-only filter | Zero data mutation; synchronized with Board view |
| `Mark seen` on a completed review node | Explicit operator click | Persists per-operator acknowledgement (`operator_seen_at`) only — **never approves, merges, or completes a review gate** |
| Answer pending question / submit `DecisionReceipt` from inline action | Explicit operator confirmation | Preserves exact existing `DecisionReceipt` digest binding, self-review refusal (`403 SELF_REVIEW_FORBIDDEN`), and `VOICE_CANNOT_SIGN` |
| Open offline bundled Process Flow Replay | Automatic (offline) | Zero network (`connect-src 'none'`), zero model/wallet/credentials required |
| Merge PR, deploy, cut release, transfer funds | **Never automated from Canvas** | Strictly outside canvas quick-actions; requires dedicated authorized paths |

---

## 6. Exit Criteria for Phase 56 (`v8.1.0`)

- `npm run verify-phase56` passes cleanly and is wired at the front of `verify-all` alongside `verify-phase55` through `verify-phase41` (all `116` Phase 42 IDs, `T01`–`T20`, and `P01`–`P27` zero-regression intact).
- Real headless Chrome CDP passes at `1440×900` and `390×844` on both Desktop Workbench and Hosted Panel with `0` console/CSP errors, `0px` horizontal overflow, verified keyboard traversal, and exact `Flow ↔ Board` count parity.
- Independent Astra audit completed, consolidated remediation PR merged on green CI, `docs/phase-56/evidence-register.csv` honestly populated across all 6 evidence classes, and separate explicit Owner authorization obtained before version bump (`8.1.0`), tag, or publication.
