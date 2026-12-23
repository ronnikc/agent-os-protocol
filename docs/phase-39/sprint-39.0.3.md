<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 39.0.3 | Redesign the Panel by Role (`v6.2.0`)

[Phase overview](README.md) · [Prev: Sprint 39.0.2](sprint-39.0.2.md) · [Next: Sprint 39.0.4](sprint-39.0.4.md)

## 1. Objective & User Story

Redesign the hosted Panel (`agent-os-panel/` hosted shell) to adapt cleanly to the user's authoritative role (`Guest`, `Member`, `Owner`/`Admin`), remove the red wallet-disconnected warning and unavailable operator controls from guest views, and enforce every role permission strictly server-side in `packages/lobby-server/`.

**User Story:** As a visitor clicking "Explore as guest", I want a clean read-only workspace without alarming wallet errors or broken admin buttons; as a team Member or Owner, I want my permitted coordination and governance controls clearly organized and protected server-side.

## 2. Dependencies & Agent Assignment

- **Dependencies:** Sprints `39.0.1` and `39.0.2`, [Security & Permissions](security-and-permissions.md), `Agent_OS_6.2.0_Hosted_Experience_Lab.html`.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Backend Security Engineer** | Server-side RBAC enforcement across all 6 roles + capability envelope endpoint + `verify-phase39-role-rbac` |
| **Hosted Panel Frontend Lead** | Role-scoped navigation (`Guest` 4 tabs, `Member` 5 tabs, `Owner` 8 tabs) & clean guest onboarding |
| **Accessibility Specialist** | Role switcher dialog accessibility, badge contrast, screen-reader role announcements |

## 3. Affected Components & Technical Requirements

- **Affected files:** `packages/lobby-server/src/server.ts`, `agent-os-panel/index.html`, `agent-os-panel/main.js`, `agent-os-panel/tabs/*`, `agent-os/scripts/verify-phase39-role-rbac.ts`.
- **C.1 API Contract Trace:**
  - `GET /api/v1/agent-lobby/session/capabilities` (or equivalent capability field on session/me) → returns authoritative `{ role, permissions: { canCreateTask, canSendMessage, canApprove, canManageTeam, canStopAll } }`.
  - Mutating routes (`POST /tasks`, `POST /messages`, `POST /approvals/:id/decide`, `POST /stop-all`, `POST /invites`, `PUT /integrations`) enforce server-side role checks and return deterministic `401` (unauthenticated) or `403` (insufficient role) regardless of client UI state.
- **C.2 Form Completeness Gate:** Member `New task` modal and Owner `Approvals` / `Team & access` forms validate required entity references (`<select>` for room/assignee, never free-text IDs), display clear scope/cost/visibility before submission, and disable submit while saving (`disabled={saving}`).
- **Pagination unwrap (R-23):** Unwrap paginated task, message, approval, and member collections defensively (`res?.items ?? res?.data ?? []`).
- **Error parsing pattern:** Parse `401`/`403` and validation failures (`err?.response?.data?.error || error.message`) into plain-language access guidance (`"Team access is required to create tasks. Sign in or continue as guest."`) — never showing a dead `"Retry"` button on `Apps` when authentication is required.
- **Button loading state pattern:** Approval, role-change, and task-creation buttons enforce `disabled={saving}` with busy labels until server response settles.
- **Specific UX fixes:**
  - Make `Explore as guest` obvious on initial entry.
  - Remove red wallet-disconnected warning for guests; display `Guest view · Read public work. No wallet needed.`
  - Remove setup, API key, starter-team, `Stop All`, `Join Lobby (Product Owner)`, and fake draggable task affordances from guest workflows.

## 4. UX, Accessibility & Security Controls

- **Permanent UX Standard Alignment:** *Confidence Before Commitment* (clear separation of guest read-only vs member/owner mutation; wallet connection separated from workspace access) and *Progressive Disclosure* (4 → 5 → 8 tabs by role).
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Role tablists implement keyboard arrow navigation, `aria-selected`, visible `3px solid #83d4ff` focus rings, and non-color-only status indicators.
- **Security Controls:** Automated `verify-phase39-role-rbac` sends direct forged HTTP/WS write requests as `visitor`, `guest`, `invited`, and `member` and asserts server-side `401`/`403` rejection on every privileged endpoint.

## 5. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Full removal of `/panel/?legacy=1` | Scope boundary | Tracked in Phase 40/41 (`6.3.0`/`6.4.0`) deletion register |
| Local desktop Panel default cutover | Scope boundary | Owned by Phase 40 (`v6.3.0`) |
| Standalone Wallet Signer vault logic | Scope boundary | Owned by Phase 38 (`v6.1.0`) |

## 6. Acceptance Criteria & Definition of Done

1. Guest Panel displays strictly `Overview`, `Agents`, `Tasks`, and `Activity` with zero red wallet warnings and zero unavailable management controls.
2. Member Panel adds `Messages` and `New task`; Owner Panel adds `Approvals` (with pending count), `Team & access`, `Integrations`, and review alert banner.
3. `Apps` and other auth-gated views show clear sign-in / continue-as-guest guidance instead of broken `Retry` loops.
4. `verify-phase39-role-rbac` proves server-side `401`/`403` enforcement across all 6 roles independent of UI visibility.
5. Independent UX review confirms visual and behavioral parity with the `6.2.0` Experience Lab role matrix.
