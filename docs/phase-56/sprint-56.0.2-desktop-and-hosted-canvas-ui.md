<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `56.0.2` — Strict-CSP Native SVG/DOM `ProcessFlowCanvas` (`Flow ↔ Board`) & Multi-Window Quota Bar

**Phase:** 56 (`v8.1.0`)  
**Branch:** `sprint/56.0.2-desktop-and-hosted-canvas-ui`  
**Traceability:** `V9-02`, `V9-03`, `V9-04`, `V9-05`, `E56-03`  
**Primary Modules:** `apps/workbench-ui/src/views/ProcessFlowCanvas.tsx` (new), `apps/workbench-ui/src/views/ProjectsWorkspaceView.tsx`, `apps/workbench-ui/src/views/HomeView.tsx`, `apps/lobby-web/panel/hosted-process-flow.js` (new), `apps/lobby-web/panel/hosted-projects-view.js`, `apps/lobby-web/panel/hosted-role-shell.js`, `apps/lobby-web/panel/styles.css`, `apps/workbench-ui/src/styles.css`

---

## 1. Purpose

Deliver the native Agent OS Protocol **Live Process Flow Canvas** across both Desktop Workbench and Hosted Web Panel in pure strict-CSP SVG + semantic HTML/CSS (zero external graph libraries, zero inline styles or script handlers), honoring root [`DESIGN.md`](../../DESIGN.md) and keeping full keyboard/screen-reader parity via a 1-click synchronized **`Flow ↔ Board`** toggle.

---

## 2. Visual & Interaction Requirements (AOS `DESIGN.md` Native Grammar)

### 2.1 Exception-First Header Strip & Mode Toggle
- On Desktop place the controls in **Projects**, directly reachable from **Home**. On Hosted use the role-aware project surface, including the Projects bookmark mapped to Threads, and a permitted Overview entry. Keep the existing destinations and role restrictions.
  - Interactive filter counters: **`N waiting for you`** (amber `--amber`), **`M to review`** (mint `--mint`), **`K working`** (blue/cyan), plus **`Reset filter`** when active.
  - Right-aligned **`Flow ↔ Board`** pair of labelled toggle buttons (`aria-pressed`, exactly one selected) switching instantaneously between the spatial flow canvas and the synchronized structured Board/List view with identical data and actions.

### 2.2 Left-to-Right Organic Flow Canvas (Pure SVG + HTML Nodes)
- **Column 0 (Coordinators / Project Bosses):** Rounded pill-cards displaying Coordinator role, Project title, active runtime/model + effort, status indicator, and elapsed duration (`working for 2 min`).
- **Semantic Bézier Edges (SVG):** Smooth cubic Bézier paths connecting Coordinator → Work Unit → Fan-Out Cluster → Sub-Tasks with a state label and icon at each target plus these strokes (never color-only):
  - `working`: solid cyan/blue stroke with subtle CSS stroke-dash flow animation (disabled automatically under `@media (prefers-reduced-motion: reduce)`).
  - `waiting_for_user`: amber dotted stroke (`stroke-dasharray: 4 6`).
  - `done_to_review`: solid mint stroke (`--mint`).
  - `fenced_or_stale`: muted coral/amber dashed stroke with explicit warning badge.
  - `idle`: muted slate stroke (`--edge`).
- Keep visible focus and parent context on expansion, filtering and return from a diff. Reveal matches under collapsed ancestors. Show full counts beside the filtered result count. Use the same ordering and available actions in both views. Render relationships in accessible HTML and keep decorative paths out of the focus order.
- **Column 1 (Child Work Units):** Displays title, model + effort, explicit status (`working for 12 min` · `done 26 min ago` · `! needs you: a permission` · `! needs you: an answer`), workspace/repo tag pill, and compact inline quick actions (`Mark seen`, `Open Diff`, `Review & Approve`, `Answer`).
- **Collapsible Nested Fan-Out Clusters (`+N`):** Interactive circular count pill (`button` with `aria-expanded`) between a parent node and its sub-tasks (`Column 2`), expanding or collapsing child sub-tasks and independent reviewer checkmarks without page reload.
- **Responsive `390px` Mobile Layout:** Automatically stacks into a crisp, zero-overflow vertical hierarchy with indentation connectors (or defaults gracefully to synchronized Board cards on narrow viewports with `Flow` still accessible without horizontal page overflow).

### 2.3 Bottom-Docked Multi-Window Source-and-Age Quota Bar
- Compact footer strip anchored beneath the canvas displaying only authorized provider observations (`5 hours`, `week`, or active `$` cap) from `quotaBar[]`:
  - Provider icon/name + exact observation age (`read 1 min ago`, or `stale · 14 min ago`, or `unavailable`).
  - Show confirmed and reserved spend separately with units and source age. Preserve access to Emergency Pause and the isolated Wallet. Render a determinate bar only with a supported percentage, plus exact reset time when reported (`resets 12:11` / `resets Thu 31 13:11`), or explicit `reset time unavailable` when the provider does not expose reset headers.
- Strict CSP compliance: progress bar widths use discrete CSS data-width classes or `<progress>` / SVG `<rect width="...">` attributes—**zero inline `style="..."` attributes** (`inlineStyleCount === 0`!).

---

## 3. Acceptance & Regression Tests (`verify-phase56-canvas-ui.ts`)

| Case | Verification Requirement | Evidence Class |
|---|---|---|
| **Strict CSP & Zero Inline Styles** | Static + live DOM scan confirms `0` inline scripts, `0` inline `style=` attributes, `0` external CDN requests, and `0` third-party graph libraries. | `[CI-FIXTURE]` + `[CANDIDATE-BROWSER]` |
| **`Flow ↔ Board` Parity & Filter Pills** | Clicking `waiting for you` isolates amber blocked nodes; toggling `Board` displays exact same visible items and counts. | `[CANDIDATE-BROWSER]` |
| **Fan-Out Cluster Expand/Collapse** | Clicking the `+3` cluster button toggles `aria-expanded`, renders all 3 sub-tasks + reviewer status, and recalculates SVG edge paths cleanly. | `[CANDIDATE-BROWSER]` |
| **Quota Bar Truthfulness** | Renders reported multi-window bars + reset times alongside an `unavailable` provider without fabricating percentages or countdowns. | `[CANDIDATE-BROWSER]` |
| **Reduced Motion & `390px` Layout** | `0px` horizontal overflow at `1440×900` and `390×844` across Desktop Workbench and Hosted Panel; animations stop cleanly under `prefers-reduced-motion: reduce`. | `[CANDIDATE-BROWSER]` |

## 4. Operator journey and implementation gates

| Agent assignment | Responsibility |
|---|---|
| Neon | Deliver a working read path in both clients and preserve existing project routes. |
| Accessibility Specialist (lead) | Verify that a keyboard or screen-reader user can find and inspect the same waiting child without relying on the spatial graph. |

### C.1 API Contract Trace

Use the [two GET mounts and seen POST](sprint-56.0.1-process-flow-projection-and-acl.md) through each authenticated client. Parse the single typed object directly. Pagination unwrap R-23 is N/A. Reject incompatible snapshots. Re-fetch after a confirmed marker write. Test real authorized reads, empty workspace, slow and failed reads, permission loss, long labels and a dense graph. Never substitute a sample fixture for a failed live load.

### C.2 Form Completeness Gate

Enable only actions backed by a scoped server handler. Open Diff requires an authorized target. Wire `Mark seen` to the supplied revision. Keep preview-only Answer and Review controls explicitly unavailable until `56.0.3` wires both real paths. Show who acts, on which project, the pending request, target, cost or unknown cost, and cancellation before any commitment. No free-form IDs, credentials or editable scope.

### B5/B6/B7 Accessibility and cross-cutting acceptance

- Test contrast, reduced motion, focus order, 200% zoom and long translated labels. Keep focused controls clear of the footer. Preserve selection across Flow and Board. Give accessible names to filters, clusters and progress bars. Announce meaningful transitions once, never each timer tick.
- Verify button loading state prevents duplicate submission. Restore focus on failure. Error parsing handles known codes, invalid JSON, timeout and denial with safe messages and recovery actions. Clear sensitive state on scope loss.
- Include [UX evidence](../ux-standard.md) for both clients and viewports, keyboard steps, actual outcomes and residual limitations. Distinguish automation from manual assistive-technology results.

### Out of Scope

| Item | Classification | Action |
|---|---|---|
| Live subscription and inline decisions | Scheduled | `56.0.3` |
| New global navigation or permission system | Excluded | Reuse existing shell and authority routes. |
