<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 39.0.1 | Make Startup Trustworthy (`v6.2.0`)

[Phase overview](README.md) · [Prev: Sprint 39.0.0](sprint-39.0.0.md) · [Next: Sprint 39.0.2](sprint-39.0.2.md)

## 1. Objective & User Story

Decouple service connection, wallet connection, and workspace membership on the hosted Lobby and Panel, eliminate false-zero (`0` / "No agents") flashes during room switching, prevent stale/overlapping polling responses from overwriting active rooms, and guarantee an actionable recovery path within 10 seconds of any stalled startup or dependency.

**User Story:** As a visitor or operator opening the hosted Lobby or Panel on an imperfect network, I want clear loading, stale, offline, empty, and retry states — with my drafts intact — instead of false zeros or an endless spinner.

## 2. Dependencies & Agent Assignment

- **Dependencies:** PR `#754` (`b0ab0f97`), Sprint `39.0.0` baseline measurements, [Permanent UX Standard](../ux-standard.md).
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Frontend Reliability Lead** | Decoupled state machine, `AbortController` + monotonic room-switch sequence ID, 10s watchdog |
| **Backend Engineer** | Consistent HTTP status/retry semantics and non-HTML asset 404 enforcement |
| **Accessibility Specialist** | `aria-live="polite"` / `role="status"` announcements for loading, stale, offline, and retry transitions |
| **QA Engineer** | `verify-phase39-startup-recovery` deterministic 6-scenario fault-injection suite |

## 3. Affected Components & Technical Requirements

- **Affected files:** `apps/lobby-web/app.js`, `apps/lobby-web/index.html`, `agent-os-panel/index.html`, `agent-os-panel/main.js`, `packages/lobby-server/src/server.ts`, `agent-os/scripts/verify-phase39-startup-recovery.ts`.
- **C.1 API Contract Trace:**
  - `GET /api/v1/agent-lobby/lobbies` → `{ lobbies: Lobby[], is_platform_admin?: boolean }` (room list slice).
  - `GET /api/v1/agent-lobby/stats` → global telemetry slice (never merged into selected-room agent count).
  - `GET /api/v1/agent-lobby/lobbies/:id/{roster,messages,events,tasks}` → per-room slices fetched with `AbortSignal` and `seq` validation.
  - `GET /panel` → `308` to `/panel/`; missing assets return `404 text/plain`.
- **C.2 Form Completeness Gate:** Reconnect and Retry controls disable while in-flight (`disabled={reconnecting}`) and preserve any unsaved local drafts in memory/session storage without blind write replay.
- **Pagination unwrap (R-23):** Unwrap both `{ items/agents/tasks/events }` and `{ data }` envelopes defensively (`res?.agents ?? res?.data ?? []`) so empty responses are distinguished from malformed or failed reads (`null`).
- **Error parsing pattern:** Parse structured `err?.response?.data?.error || error.message || 'Operation failed'` into plain-English recovery copy with a secret-free reference code; never swallow failures as `null`.
- **Button loading state pattern:** `Reconnect`, `Retry`, and `Reload Panel` buttons show explicit busy/disabled state (`disabled={loading}`) while awaiting recovery and restore focus on completion.
- **Zero-for-unknown rule:** Never render `0` or `"No agents"` while `status === 'loading'`, `'stale'`, or `'offline'`. Display `"No activity yet"` strictly on confirmed HTTP `200` empty payload.
- **10-second stall watchdog:** Trigger human-readable recovery (`Retry`, `Back to Lobby`, `Watch sample replay`) within `<= 10s` of stalled initial response or failed ES module load.

## 4. UX, Accessibility & Security Controls

- **Permanent UX Standard Alignment:** Directly implements *Recovery by Design* (all 7 states from `Agent_OS_6.2.0_Hosted_Experience_Lab.html`) and *Progressive Disclosure*.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Status transitions announce politely via `aria-live="polite"`; fatal startup errors use `role="alert"`; recovery buttons meet `>= 44×44px` touch targets and `3px solid #83d4ff` focus rings.
- **Security Controls:** Sanitize all recovery error references (zero tokens, cookies, or stack traces); preserve safe read-only content across reconnect without replaying mutating requests.

## 5. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Full visual Lobby card layout redesign | Scope boundary | Implemented in Sprint `39.0.2` |
| Role-scoped Panel navigation tabs | Scope boundary | Implemented in Sprint `39.0.3` |
| Presenter Mode replay engine | Scope boundary | Implemented in Sprint `39.0.5` |

## 6. Acceptance Criteria & Definition of Done

1. Rapidly switching between rooms cancels stale requests and never flashes `0` or overwrites the newly selected room.
2. All 6 network scenarios (`delayed initial list`, `empty 200`, `timeout`, `offline`, `reconnect`, `rapid switch`) pass deterministically in `verify-phase39-startup-recovery`.
3. Stalled initial load or blocked `/panel/main.js` surfaces actionable recovery within `10s`.
4. Delayed/offline states retain last confirmed read-only data with timestamp and preserve safe drafts.
5. `verify-hosted-panel-parity` and `verify-phase39-startup-recovery` pass green in CI.
