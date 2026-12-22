<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 39 | Acceptance Criteria, Test Budgets & Monitoring (`v6.2.0`)

[Phase overview](README.md) · [Baseline & Backlog](baseline-and-backlog.md) · [Release Evidence Ledger](release-evidence-ledger.md) · [Permanent UX Standard](../ux-standard.md)

## 1. Performance & UX Budgets

| Budget | Target | Measurement Surface | Owner |
|---|---|---|---|
| **Time to first meaningful content (cold)** | `<= 2.5s` (p75 desktop/meeting laptop) | Public Lobby `/` & Hosted Panel `/panel/` | Frontend Performance Lead |
| **Stalled dependency recovery visibility** | `<= 10s` (with Retry / Back to Lobby / Sample Replay) | Lobby fetch stall, WS stall, missing `/panel/main.js` | Reliability Lead |
| **First-time visitor meeting comprehension** | `<= 60s` from 1 public link to team + task + author + result (no sign-in) | Public Lobby → Task → Result / Presenter Mode | UX Lead + Independent Reviewer |
| **Zero false-zero metrics** | `0` occurrences of `0` or `"No agents"` during loading/stale/offline | Lobby room switching & reconnect fault suite | QA Lead |
| **Responsive & Accessibility** | Zero horizontal overflow & WCAG 2.1 AA at `320`, `390`, `768`, `1366`, `1440` CSS px; `>= 44×44px` touch targets; keyboard-only & `200%` zoom | All Lobby, Guest/Member/Owner Panel, and Presenter views | Accessibility Specialist |

## 2. Automated Verification Suites (Planned)

| Suite | Sprint | Scope |
|---|---|---|
| `verify-hosted-panel-parity` | PR `#754` + `39.0.1` + `39.0.6` | Tests `/panel` (`308` without auto-follow) and `/panel/`, query/fragment preservation, asset MIME types, `404` on missing assets, `/panel/?legacy=1`, and local Panel isolation. |
| `verify-phase39-startup-recovery` | `39.0.1` | Fault-injects all 6 Lobby polling scenarios (delayed initial list, empty 200, timeout, offline, reconnect, rapid room switch) + missing/delayed `/panel/main.js`; asserts zero false-zero renders and `<= 10s` recovery. |
| `verify-phase39-role-rbac` | `39.0.3` | Exercises all 6 roles (`visitor`, `guest`, `invited`, `member`, `owner`, `admin`) directly against HTTP/WS endpoints and UI views; asserts server-side `401`/`403` enforcement independent of UI state. |
| `verify-phase39-presenter-and-nav` | `39.0.4`–`39.0.5` | Verifies deep links, return paths, hosted vs local capability labeling, 5-chapter Presenter Mode keyboard/pause/exit controls, zero private canary leakage, and explicit `Sample replay` labeling. |
| `verify-phase39-post-deploy-probe` | `39.0.6` | Read-only headless browser check against `/panel`, `/panel/`, and public Lobby `/` asserting rendered styles, actual data or confirmed empty state, working Tasks navigation, and independent alerting beyond `/health`. |

## 3. Clean-Browser & Independent UX Review Matrix

- **Profiles:** Clean browser profile (cold cache, zero storage) + returning profile (cached session/expired token).
- **Network conditions:** Healthy, slow 3G/throttled initial response, dropped asset (`404`/`503`), WebSocket disconnect/reconnect, tab background/foreground return.
- **Independent review rule:** Automated CI passes never substitute for the required independent UX review against `Agent_OS_6.2.0_Hosted_Experience_Lab.html`. Record all defects and retest evidence in [release-evidence-ledger.md](release-evidence-ledger.md).
