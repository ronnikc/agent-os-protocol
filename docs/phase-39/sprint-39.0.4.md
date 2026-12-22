<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 39.0.4 | Simplify Navigation & Day-to-Day Work (`v6.2.0`)

[Phase overview](README.md) · [Prev: Sprint 39.0.3](sprint-39.0.3.md) · [Next: Sprint 39.0.5](sprint-39.0.5.md)

## 1. Objective & User Story

Streamline hosted Panel navigation, deep linking, and day-to-day operator ergonomics: eliminate header crowding, conflicting status indicators, undersized touch controls, nested scrolling traps, and raw unformatted JSON event dumps; distinguish hosted from local capabilities; and retain the tested `/panel/?legacy=1` escape route.

**User Story:** As a returning operator or guest opening a bookmarked task or deep link on a meeting laptop or phone, I want clean navigation, readable event details, clear hosted-vs-local capability labels, and a reliable return path without layout glitches.

## 2. Dependencies & Agent Assignment

- **Dependencies:** Sprint `39.0.3` role-aware Panel, Sprint `38.0.0` shared tokens.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Hosted Panel Frontend Lead** | Header/nav cleanup, deep-link router, return paths, human-readable event formatter |
| **Accessibility Specialist** | Nested scroll audit, `>= 44×44px` touch target check, `1366×768` / `390×844` / `320px` + `200%` zoom verification |
| **QA Engineer** | Deep-link, refresh, bookmark, and `/panel/?legacy=1` regression suite |

## 3. Affected Components & Technical Requirements

- **Affected files:** `agent-os-panel/index.html`, `agent-os-panel/main.js`, `agent-os-panel/styles.css`, `agent-os-panel/tabs/*`, `packages/lobby-server/src/server.ts`.
- **C.1 API Contract Trace:** Preserves existing `/panel/`, `/panel/#<tab>`, `/panel/<section>/<id>`, and `/panel/?legacy=1` routes; verifies every destination resolves canonical absolute assets and returns structured JSON errors on invalid deep-link IDs (`404`).
- **C.2 Form Completeness Gate:** Operator task/message filters and quick-action drawers retain valid non-sensitive inputs on tab switch/refresh, provide visible labels, and enforce required checks before submit.
- **Pagination unwrap (R-23):** Unwrap paginated task and event histories (`res?.items ?? res?.data ?? []`) with explicit "Load more" controls rather than trapped nested scroll areas.
- **Error parsing pattern:** Parse invalid deep-link / missing-task errors (`err?.response?.data?.error || error.message`) into a clear not-found card with `Back to Tasks` and `Back to Lobby` actions.
- **Button loading state pattern:** Tab switches, `Load more`, and operator actions show `disabled={loading}` while pending.
- **Specific UX ergonomics fixes:**
  - Single coherent header status model (no conflicting `Connected` + `Offline` badges).
  - Format event/activity payloads into human-readable summaries with raw JSON tucked inside `<details><summary>Technical details</summary>`.
  - Clearly label hosted vs local capabilities so hosted users never hit local-only dead ends.
  - Keep `/panel/?legacy=1` functional as a documented transition escape route (not promoted in primary guest navigation).

## 4. UX, Accessibility & Security Controls

- **Permanent UX Standard Alignment:** *Progressive Disclosure* (human-readable timeline first; technical details expandable) and *Recovery by Design* (invalid deep links recover gracefully).
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Eliminate nested scroll traps; guarantee `>= 44×44px` touch targets, `52px` desktop / `48px` mobile primary actions, skip-to-content link, keyboard-navigable tablists, and zero clipping at `320`, `390`, `768`, `1366`, `1440` CSS px and `200%` zoom.
- **Security Controls:** Validate deep-link fragments and return targets strictly against same-origin allowlists (zero open-redirect or script injection via hash/query params).

## 5. Out of Scope

| Item | Classification | Action |
|---|---|---|
| 5-chapter Presenter Mode & sample replay | Scope boundary | Implemented in Sprint `39.0.5` |
| Removing `/panel/?legacy=1` permanently | Scope boundary | Executed under Phase 40/41 (`6.3.0`/`6.4.0`) deletion gate |
| Desktop installed navigation shell | Scope boundary | Owned by Phase 40 (`v6.3.0`) |

## 6. Acceptance Criteria & Definition of Done

1. Every existing hosted destination, bookmark, deep link, refresh, and return path resolves cleanly without broken assets or lost fragments.
2. Header renders cleanly with single authoritative status and zero crowding/overflow across `320`, `390`, `768`, `1366`, and `1440` CSS px.
3. Event timelines render plain-English entries with raw JSON behind labeled disclosures; zero nested scroll traps remain.
4. Hosted vs local capabilities are clearly distinguished; `/panel/?legacy=1` continues to work intact.
5. Accessibility Specialist signs off on keyboard, focus, contrast, touch target, and `200%` zoom checks.
