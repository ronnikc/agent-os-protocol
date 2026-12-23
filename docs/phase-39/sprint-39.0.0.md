<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 39.0.0 | Establish the Baseline (`v6.2.0`)

[Phase overview](README.md) · [Execution Order](execution.md) · [Baseline & Backlog](baseline-and-backlog.md) · [Next: Sprint 39.0.1](sprint-39.0.1.md)

## 1. Objective & User Story

Inventory every public entry, hosted Lobby view, Panel tab, additional menu, membership role, and access state across the deployed hosted stack (`lobby.agent-os-protocol.com`), measure time to first meaningful content and interaction, validate hypotheses (`P39-H01`–`P39-H03`), and secure owner sign-off on a clickable design review before broad implementation begins.

**User Story:** As the product owner and engineering lead, I need an authoritative, measured baseline of every hosted Lobby and Panel entry path and role so redesign work fixes confirmed defects without regressing live operator workflows.

## 2. Dependencies & Agent Assignment

- **Dependencies:** `main` (`b0ab0f97`, PR `#754` merged), `Agent_OS_6.2.0_Hosted_Experience_Lab.html`, [Permanent UX Standard](../ux-standard.md).
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Hosted UX Lead** | Entry-path walkthroughs, annotated before/after screenshots, clickable design review |
| **Backend & RBAC Engineer** | Six-role (`visitor`, `guest`, `invited`, `member`, `owner`, `admin`) route and API audit |
| **Accessibility Specialist** | Baseline keyboard, contrast, focus-ring, zoom (`200%`), and viewport (`320`–`1440px`) audit |
| **QA / Reliability Engineer** | Cold/warm timing measurements and 6-scenario Lobby polling reproduction |

## 3. Affected Components & Technical Requirements

- **Inspected paths (baseline only — zero behavioral edits in this sprint):** `packages/lobby-server/src/server.ts`, `apps/lobby-web/app.js`, `apps/lobby-web/index.html`, `agent-os-panel/index.html`, `agent-os-panel/main.js`, `agent-os-panel/tabs/*`, `agent-os/scripts/verify-hosted-panel-parity.ts`.
- Follow every entry path: homepage demo link, typed `/panel` & `/panel/`, bookmarked deep link, hard refresh, and invitation link.
- Compare all 6 roles (`signed-out visitor`, `guest`, `member`, `invited user`, `owner`, `administrator`) using controlled synthetic test accounts.
- Record for every capture: original URL, final URL, deployment revision, browser version, viewport, role, time to first meaningful content, time to interactive, and reproducible steps.
- **C.1 API Contract Trace:** N/A — no new API endpoints added in baseline audit sprint; existing `/api/v1/agent-lobby/{lobbies,stats,lobbies/:id/roster,messages,events,tasks}` endpoints are inventoried read-only.
- **C.2 Form Completeness Gate:** N/A — no forms added or modified in baseline audit sprint.
- **Pagination unwrap (R-23):** N/A — no paginated client code modified in baseline audit; existing response shapes are cataloged for `39.0.1`.
- **Error parsing & button loading states:** Catalog current `fetchJson` silent `null` failures (`error.message` / toast gap) and unguarded loading/disabled button states (`disabled={loading}`) as inputs to `39.0.1`–`39.0.4`.

## 4. UX, Accessibility & Security Controls

- **Permanent UX Standard Alignment:** Measure baseline gaps against Progressive Disclosure, Confidence Before Commitment, and Recovery by Design.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Accessibility Specialist audits current hosted Lobby and Panel at `320`, `390`, `768`, `1366`, and `1440` CSS px for keyboard navigation, focus visibility, ARIA landmarks/live regions, touch targets (`>= 44×44px`), and `200%` zoom.
- **Security & Redaction:** Use controlled synthetic accounts only; redact all tokens, cookies, invite URLs, and raw secrets from baseline artifacts.

## 5. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Production Lobby/Panel code changes | Scope boundary | Handled in Sprints `39.0.1`–`39.0.5` after Checkpoint `39-A` sign-off |
| Legacy `/panel/?legacy=1` removal | Scope boundary | Deferred to Phase 40/41 (`6.3.0`/`6.4.0`) deletion gate |
| Public website homepage redesign | Scope boundary | Owned by Phase 41 (`v6.4.0`) |

## 6. Acceptance Criteria & Definition of Done

1. Complete route, tab, menu, and 6-role inventory recorded with exact URLs, revision, browser, and viewport.
2. Cold and warm timing measurements recorded for Lobby `/` and Panel `/panel/` (plus `/panel` redirect).
3. All 6 Lobby polling/network scenarios (`delayed initial list`, `empty 200`, `timeout`, `offline`, `reconnect`, `rapid switch`) reproduced and root-caused; any confirmed load blocker escalated immediately.
4. Clickable design review against `Agent_OS_6.2.0_Hosted_Experience_Lab.html` signed off at Checkpoint `39-A`.
5. Zero secrets, tokens, or invite links in captured baseline artifacts.
