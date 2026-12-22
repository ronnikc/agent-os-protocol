<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 39.0.5 | Build a Meeting-Ready Demonstration (`v6.2.0`)

[Phase overview](README.md) · [Prev: Sprint 39.0.4](sprint-39.0.4.md) · [Next: Sprint 39.0.6](sprint-39.0.6.md)

## 1. Objective & User Story

Deliver a meeting-ready public demonstration and privacy-safe 5-chapter **Presenter Mode** so a first-time visitor can follow one public link, inspect a real agent team, open one task, identify who did the work, and view a useful deliverable within **60 seconds** without signing in — with an explicit, clearly labeled curated sample replay whenever live activity is unavailable.

**User Story:** As a founder or team lead presenting Agent OS Protocol in a live meeting, I want one public link and a distraction-free Presenter Mode that hides internal IDs, wallet addresses, and private workspaces while guaranteeing the demo succeeds even if a live room is empty or offline.

## 2. Dependencies & Agent Assignment

- **Dependencies:** Sprints `39.0.2` and `39.0.4`, `Agent_OS_6.2.0_Hosted_Experience_Lab.html`.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Hosted UX & Presenter Lead** | 5-chapter Presenter Mode overlay, keyboard/timed playback, explicit sample replay switcher |
| **Security & Privacy Reviewer** | Allowlist-only presenter projection & private-canary redaction verification |
| **Accessibility Specialist** | Keyboard (`Space`, `ArrowLeft`/`ArrowRight`, `Escape`), full-screen focus management, `prefers-reduced-motion`, screen-reader chapter announcements |

## 3. Affected Components & Technical Requirements

- **Affected files:** `apps/lobby-web/app.js`, `apps/lobby-web/index.html`, `apps/lobby-web/styles.css`, `agent-os-panel/main.js`, `agent-os/scripts/verify-phase39-presenter-and-nav.ts`.
- **C.1 API Contract Trace:**
  - Live Presenter projection reads strictly public room summary & approved task deliverable from `GET /api/v1/agent-lobby/lobbies/:id/{roster,tasks}` via an allowlist sanitizer (never querying private rooms, wallet endpoints, or operator approvals).
  - Curated sample replay loads strictly from a static, clearly labeled sample payload (`source: 'sample_replay'`) only on explicit user action.
- **C.2 Form Completeness Gate:** N/A — Presenter Mode contains playback/navigation buttons only (no data-entry forms).
- **Pagination unwrap (R-23):** N/A — Presenter Mode projects a single selected task's bounded 5-chapter story (`Brief`, `Assignment`, `Comparison`, `Review`, `Delivery`).
- **Error parsing pattern:** If the live room becomes unavailable before or during presentation, parse `error.message || 'Live workspace unavailable'` into an honest prompt offering explicit `Watch sample replay` or `Retry live room` — **never** silently substituting sample data for live work.
- **Button loading state pattern:** `Enter Presenter Mode`, `Return to live data`, and `Toggle full screen` reflect busy/disabled state (`disabled={loading}`) while transitioning and restore focus cleanly on exit.
- **Presenter Mode contract:**
  - Strips top nav, role switcher, workspace switcher, wallet addresses, internal IDs, operator controls, and toast notifications from private work.
  - Persistent `• SAMPLE REPLAY` pill when replaying curated sample data; explicit `Return to live data` / `Exit` control.
  - Supports `Play/Pause` (`Space`), `Previous/Next` (`ArrowLeft`/`ArrowRight`), `Restart`, `Full screen`, and `Exit` (`Escape`).

## 4. UX, Accessibility & Security Controls

- **Permanent UX Standard Alignment:** *Progressive Disclosure* (5-chapter narrative), *Confidence Before Commitment* (explicit sample vs live provenance; zero silent substitution), and *Recovery by Design* (graceful live outage handling).
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Full keyboard control (`Space`, arrows, `Escape`), `aria-live="polite"` chapter announcements, `prefers-reduced-motion` pauses auto-advance by default, focus returns to trigger on exit, and meeting-laptop (`1366×768`) + desktop (`1440×900`) legibility verified.
- **Security & Privacy Controls:** Seed private canary strings (wallet address, private filename, internal ID, pending approval notice) in test fixtures and assert `0` occurrences anywhere in Presenter Mode DOM, overlays, or exit transition.

## 5. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Interactive "What-if" budget/deadline calculator on website | Scope boundary | Owned by Phase 41 (`v6.4.0`, Sprint `41.0.4`) |
| Desktop installed Presenter Mode | Scope boundary | Owned by Phase 40 (`v6.3.0`, Sprint `40.0.8`) |
| Automatic silent fallback to sample data | Scope boundary | Explicitly forbidden by product standard |

## 6. Acceptance Criteria & Definition of Done

1. First-time visitor reaches Public Lobby, identifies the team, opens one task, identifies who performed the work, and reads a useful result in `<= 60s` without signing in.
2. Presenter Mode hides all technical IDs, wallet addresses, operator controls, and private workspace data (verified with seeded private canaries).
3. Unavailable or empty live room offers explicit `Watch sample replay` with `• SAMPLE REPLAY` badge and explicit return to live data; never silently substitutes replay for live work.
4. Keyboard navigation (`Space`, arrows, `Escape`), full-screen toggle, and `prefers-reduced-motion` pass Accessibility Specialist audit.
5. `verify-phase39-presenter-and-nav` passes green in CI.
