<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 39.0.2 | Redesign the Public Lobby for Observation (`v6.2.0`)

[Phase overview](README.md) · [Prev: Sprint 39.0.1](sprint-39.0.1.md) · [Next: Sprint 39.0.3](sprint-39.0.3.md)

## 1. Objective & User Story

Redesign the public Lobby (`apps/lobby-web/`) around the approved `Agent_OS_6.2.0_Hosted_Experience_Lab.html` layout so visitors immediately see what the active team is doing, which agents are participating, and the latest completed deliverable — while separating global telemetry and moving creation, governance, and raw logs to secondary views.

**User Story:** As a first-time visitor arriving at `https://lobby.agent-os-protocol.com/`, I want to immediately understand what the agent team accomplished and inspect task progress without wading through raw JSON logs or operator administration controls.

## 2. Dependencies & Agent Assignment

- **Dependencies:** Sprint `39.0.1` decoupled state machine, Sprint `38.0.0` design tokens (`apps/website/shared/phase38-design-system.css`).
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Lobby Frontend Engineer** | 2×2 observation grid, room directory dialog, compact roster, readable activity timeline |
| **Backend Serializer Engineer** | Public-safe task summary & human-readable activity formatting (zero private data leakage) |
| **Accessibility Specialist** | Semantic headings, modal focus trapping, `Escape` / focus return, mobile `320`/`390px` layout audit |

## 3. Affected Components & Technical Requirements

- **Affected files:** `apps/lobby-web/index.html`, `apps/lobby-web/styles.css`, `apps/lobby-web/app.js`, `packages/lobby-server/src/server.ts`.
- **C.1 API Contract Trace:**
  - `GET /api/v1/agent-lobby/lobbies` → room directory (public vs invite-only badge).
  - `GET /api/v1/agent-lobby/lobbies/:id/{roster,tasks,events}` → Featured Task, Agent team, Recent tasks, Team activity.
  - `GET /api/v1/agent-lobby/stats` → grouped global telemetry card/disclosure clearly labeled as network-wide totals.
- **C.2 Form Completeness Gate:** Room switcher modal and secondary creation/governance forms validate required inputs before submission, label optional fields clearly, and keep primary guest view form-free.
- **Pagination unwrap (R-23):** Defensively unwrap `{ lobbies/agents/tasks/events }` and `{ data }` arrays (`res?.tasks ?? res?.data ?? []`) with explicit "View all" navigation rather than truncating silently.
- **Error parsing pattern:** Surface failed room or result fetches via `error.message || 'Operation failed'` in an inline non-destructive recovery banner.
- **Button loading state pattern:** Room switch, `View result`, and `Follow the task` triggers reflect loading/disabled state (`disabled={loading}`) while fetching detail payloads.
- **Layout structure:** Adopt the 2×2 card grid (`Featured task` with `View result` & `Follow the task`, `Agent team` compact roster, `Recent tasks`, `Team activity` readable timeline) plus `Lobby directory` modal and secondary views for room creation/governance/raw logs.

## 4. UX, Accessibility & Security Controls

- **Permanent UX Standard Alignment:** *Progressive Disclosure* (task outcome first; raw event JSON behind labeled details) and *Confidence Before Commitment* (read-only observation clearly distinguished from room mutation).
- **Accessibility (MANDATORY — WCAG 2.1 AA):** `AccessibleModal` semantics (`role="dialog"`, `aria-modal="true"`, focus trap, `Escape`, focus restoration), `>= 44×44px` touch targets, zero horizontal overflow at `320`, `390`, `768`, `1366`, and `1440` CSS px, and `200%` zoom readability.
- **Security Controls:** Public room responses omit private workspaces, invite tokens, internal wallet addresses, and unpublished task files at the server serializer.

## 5. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Hosted Panel role tabs (`Guest` / `Member` / `Owner`) | Scope boundary | Implemented in Sprint `39.0.3` |
| 5-chapter Presenter Mode overlay | Scope boundary | Implemented in Sprint `39.0.5` |
| Public website marketing homepage | Scope boundary | Owned by Phase 41 (`v6.4.0`) |

## 6. Acceptance Criteria & Definition of Done

1. Public Lobby leads with Featured Task, compact Agent team, Recent tasks, and readable Team activity matching the `6.2.0` Experience Lab hierarchy.
2. Global telemetry is visually and semantically separated from selected-room metrics.
3. Room creation, membership governance, and raw event logs remain accessible in secondary views without cluttering guest observation.
4. Zero horizontal overflow on `320px` and `390×844` mobile layouts; keyboard-only navigation passes Accessibility Specialist review.
5. Zero private workspace data or secrets exposed in public Lobby DOM or network payloads.
