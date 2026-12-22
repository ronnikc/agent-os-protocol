<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 40.0.4 | My Agents, Teams and Work (`v6.3.0`)

[Phase overview](README.md) · [Prev: Sprint 40.0.3](sprint-40.0.3.md) · [Next: Sprint 40.0.5](sprint-40.0.5.md)

## 1. Goal & User Story

Deliver intuitive, permission-scoped **My Agents**, **Teams**, and **Work** workspaces so an owner can create and edit a named agent (distinguishing local draft ID from verified Agent ID), invite a specialist, run an original user-authored job, exercise explicit pause/cancel/review/human-takeover/recovery controls, and reopen the exact same task after restarting the app.

**User Story:** As a desktop owner, I want to give a named agent minimal permissions to run my own job, pause or take over immediately if needed, inspect the delivered artifact, and pick up right where I left off after restarting my computer.

## 2. Owner, Dependencies & Agent Assignment

- **Responsible Owner:** Agent Runtime & UX Lead
- **Dependencies:** Sprints `40.0.2`–`40.0.3`, `packages/relay/src/local-task-runs.ts`, `apps/workbench-ui/src/isolation/IsolationControl.tsx`, `6.2.0` readable task timeline conventions.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Agent Runtime Lead** | Per-agent permission scoping (zero cross-agent authority bleed), durable task persistence across restart |
| **Desktop Frontend Engineer** | `My Agents`, `Teams`, and `Work` views, custom job composer, takeover/pause/cancel/recovery controls |
| **Accessibility Specialist** | Form labels, inline validation, keyboard-accessible takeover/stop controls, readable artifact inspection |

## 3. Affected Paths, States & Technical Requirements

- **Affected paths:** `apps/workbench-ui/src/views/{MyAgentsView.tsx,TeamsView.tsx,WorkView.tsx}`, `agent-os/scripts/panel-routes/`, `packages/relay/src/local-task-runs.ts`, `agent-os/scripts/verify-phase40-agents-work.ts`.
- **States & copy:** Local draft identifier (`Local · agent-01`) vs `Verified Agent ID`; canonical task labels (`Planned`, `In progress`, `Blocked`, `Complete`, `Cancelled`); explicit `Pause`, `Cancel`, `Take over`, `Stop`, and `Recover` actions; `Team scope: This device only` when local.
- **C.1 API Contract Trace:** `GET/POST/PUT /api/agents` (per-agent name, purpose, skills, model, workspace, scoped permissions), `GET/POST /api/tasks` (user-authored custom jobs), `POST /api/tasks/:id/{pause,cancel,takeover,recover}`, `GET /api/tasks/:id/artifact`.
- **C.2 Form Completeness Gate:** Agent creation and custom job forms require explicit name, purpose, model (`<select>`), and minimal permissions (defaulting to Files: None, Network: Off, Spending: `$0`), validate inline, preserve drafts on error, and disable submit while saving (`disabled={saving}`).
- **Pagination unwrap (R-23):** Unwrap agents, specialist catalog, tasks, and activity histories defensively (`res?.items ?? res?.data ?? []`).
- **Error parsing pattern:** Parse refusal, runtime crash, or permission denial (`err?.response?.data?.error || error.message`) into plain-language recovery copy stating what was saved and safe next actions.
- **Button loading state pattern:** `Create agent`, `Run job`, `Pause`, `Cancel`, `Take over`, and `Recover` enforce `disabled={loading}` while pending.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** `Ctrl/Cmd+Shift+T` / `Y` takeover shortcuts remain active across all views; forms link errors via `aria-describedby` + `role="alert"`; artifact viewer supports keyboard scroll and zoom.

## 4. Tests, Evidence & Rollback

- **Tests & Evidence:** `verify-phase40-agents-work` verifies named agent creation, minimum permissions, custom user-authored job, refusal, human takeover, stop, restart reopen of same task, and negative test proving **zero authority carries over to a second agent** (`D04`, `W03`).
- **Rollback:** Task and agent writes use durable local journals; cancelling or rolling back an agent edit preserves prior completed artifacts.

## 5. Exclusions (Out of Scope)

| Item | Classification | Action |
|---|---|---|
| Model weight training & A/B/C/D evaluation | Scope boundary | Implemented in Sprint `40.0.5` |
| Publishing a custom service externally | Scope boundary | Implemented in Sprint `40.0.6` |
| Hosted multi-user Swarm Lobby UI | Scope boundary | Owned by Phase 39 (`v6.2.0`) |

## 6. Exit Criteria

1. Owner creates a named agent with minimal permissions, distinguishes local ID from verified Agent ID, and runs an original user-authored job.
2. Refusal, pause, cancel, human takeover, stop, and narrow recovery all operate cleanly and reopen the exact task after restart (`D04`).
3. Automated negative test confirms zero permissions or approvals bleed from one agent to another.
