<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 39.0.6 | Verify & Monitor (`v6.2.0`)

[Phase overview](README.md) · [Prev: Sprint 39.0.5](sprint-39.0.5.md) · [Acceptance & Testing](acceptance-and-testing.md) · [Release Evidence Ledger](release-evidence-ledger.md)

## 1. Objective & User Story

Execute comprehensive cross-profile, degraded-network, responsive, and accessibility verification across the redesigned hosted Lobby and Panel, add a read-only post-deploy browser verification probe that validates real rendered data (independently of `/health`), complete the independent UX review against `Agent_OS_6.2.0_Hosted_Experience_Lab.html`, and prepare the release-readiness handover stopping cleanly before version bump or publication.

**User Story:** As the release owner, I want automated post-deploy browser checks and an independent UX audit proving that `/panel`, `/panel/`, and the public Lobby render cleanly for guests and operators — so a broken asset path or stalled loader can never hide behind an HTTP 200 `/health` check again.

## 2. Dependencies & Agent Assignment

- **Dependencies:** Sprints `39.0.0`–`39.0.5`, `Agent_OS_6.2.0_Hosted_Experience_Lab.html`, [Permanent UX Standard](../ux-standard.md).
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **QA & Synthetic Monitoring Lead** | Clean/returning browser matrix + `verify-phase39-post-deploy-probe` |
| **Accessibility Specialist** | Final WCAG 2.1 AA sign-off across `320`, `390`, `768`, `1366`, `1440` CSS px, keyboard-only, `200%` zoom, and screen-reader announcements |
| **Independent UX & Security Reviewer** | Tool-free UX comparison vs `Agent_OS_6.2.0_Hosted_Experience_Lab.html` + RBAC boundary review |
| **Release Engineer** | Evidence ledger consolidation & exact-head CI verification (stop before versioning/publish) |

## 3. Affected Components & Technical Requirements

- **Affected files:** `agent-os/scripts/verify-hosted-panel-parity.ts`, `agent-os/scripts/verify-phase39-post-deploy-probe.ts`, `package.json`, `docs/phase-39/release-evidence-ledger.md`.
- **C.1 API Contract Trace:** Read-only probe verifies `GET /panel` (`308` → `/panel/`), `GET /panel/` (`200 text/html` + valid JS/CSS MIME assets), `GET /` (public Lobby rendered team or confirmed empty state), and `GET /health` separately — alerting on rendered outages, stale views, or unresolved loaders even when `/health` returns `200 OK`.
- **C.2 Form Completeness Gate:** N/A — verification and monitoring sprint adds no new user forms; re-validates all forms introduced in `39.0.2`–`39.0.4`.
- **Pagination unwrap (R-23):** Verify paginated API fixtures in `verify-phase39-post-deploy-probe` handle empty and multi-page arrays (`res?.items ?? res?.data ?? []`) without false zeros.
- **Error parsing pattern:** Probe reports structured failure diagnostics (`error.message`, failing URL, final URL, HTTP status, asset MIME, elapsed ms) with strict secret redaction.
- **Button loading state pattern:** Browser E2E verifies every retry, reconnect, and navigation trigger enforces `disabled={loading}` while pending and recovers cleanly.
- **Verification matrix:** Clean and returning profiles; slow networks, failed assets, delayed responses, empty rooms, offline recovery, guest permissions, tab background/foreground returns, and WebSocket reconnects across `320`, `390`, `768`, `1366`, and `1440` CSS px.

## 4. UX, Accessibility & Security Controls

- **Permanent UX Standard Alignment:** Verifies all three principles and PR evidence artifacts across every Phase 39 journey.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Full Accessibility Specialist sign-off across meeting laptop (`1366×768`), desktop (`1440×900`), tablet (`768px`), and mobile (`320px`, `390×844`) viewports, keyboard-only flows, `200%` zoom, and live-region announcements.
- **Security Controls:** Read-only post-deploy probe uses zero privileged credentials, writes zero mutations, and records zero tokens or private data in logs.

## 5. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Cutting `v6.2.0` release tag, deploy, or announcement | Scope boundary | Held pending independent review, fix sprint, and explicit owner authorization |
| Desktop installed app redesign (`v6.3.0`) | Scope boundary | Owned by Phase 40 (`docs/phase-40/`) |
| Public website redesign & final 6.x legacy deletion (`v6.4.0`) | Scope boundary | Owned by Phase 41 (`docs/phase-41/`) |

## 6. Acceptance Criteria & Definition of Done

1. Clean and returning browser E2E passes all degraded-network, empty-room, reconnect, guest-permission, and tab-return scenarios.
2. Read-only post-deploy browser probe validates `/panel`, `/panel/`, and public Lobby `/` for rendered styles, actual data or confirmed empty state, working Tasks navigation, and zero unresolved startup loaders independently of `/health`.
3. Independent UX review against `Agent_OS_6.2.0_Hosted_Experience_Lab.html` completed, all defects logged and retested after fixes.
4. Exact-head CI passes all checks green; `docs/phase-39/release-evidence-ledger.md` updated honestly with `ci_verified` vs `deployed_verified` vs `pending_owner`.
5. Stops cleanly before `v6.2.0` version bump, tag, production deployment, or announcement.
