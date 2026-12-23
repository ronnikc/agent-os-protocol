<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 39 | Independent Review & Fix Sprint Handover (`v6.2.0` Pre-Release)

- **Prepared for:** Astra / Codex Independent Review & Final Fix Sprint
- **Repository Version:** `6.1.0` (**FROZEN** — no `v6.2.0` version bump, git tag, npm/PyPI/crates publish, release cut, or public announcement created)
- **Related Documents:** [Phase 39 README](README.md) · [Baseline Report](baseline-report.md) · [Release Evidence Ledger](release-evidence-ledger.md) · [Security & Permissions](security-and-permissions.md) · [Acceptance & Testing](acceptance-and-testing.md) · [Permanent UX Standard](../ux-standard.md)

---

## 1. Hard Pre-Release Stop Confirmation

- Root `package.json`, standalone SDKs, Rust crates, Python SDK, and Desktop `tauri.conf.json` remain at **`6.1.0`**.
- **No** `v6.2.0` version bump, git tag, registry publication, or public announcement has been executed.
- **Draft PR `#647`** remains frozen and untouched (`isDraft: true`, `state: OPEN`).
- `/panel/?legacy=1` transition escape route remains functional (retirement scheduled in Phase 40/41).
- Apache-2.0 SPDX headers and Browse-Only `$0` defaults are preserved across all modified and added files.

---

## 2. Phase 39 Delivery Inventory (`39.0.0` – `39.0.6`)

| Sprints | PR / Branch | Key Deliverables | Verification Suites |
|---|---|---|---|
| `39.0.0`–`39.0.2` | PR `#766` (`836115a7`, merged, 7/7 CI) · `feat/phase-39-startup-lobby-0-2` | Measured baseline ([baseline-report.md](baseline-report.md)), decoupled Lobby reliability state machine (`apps/lobby-web/lobby-state.js`) with `AbortController` + monotonic `roomRequestSeq`, zero-for-unknown guard, `<=10s` stall watchdog, all 7 recovery states, safe local draft preservation, zero-CDN observation-first 2×2 Public Lobby (`apps/lobby-web/{index.html,styles.css,app.js,lobby-observation.js}`), AccessibleModal Lobby directory & Featured Task modals, separated network-wide telemetry | `verify-phase39-startup-recovery` (6/6), `verify-hosted-panel-parity`, `verify-ui` (26/26), `verify-in-app-signing`, `verify-v5-wallet-and-ux-regressions` |
| `39.0.3`–`39.0.4` | PR `#767` (`e694d48c`, merged, 7/7 CI) · `feat/phase-39-role-panel-nav-3-4` | Authoritative 6-role server-side RBAC (`visitor`/`guest`/`invited`/`member`/`owner`/`admin`) & `GET /api/v1/agent-lobby/session/capabilities` in `packages/lobby-server/src/server.ts`, strict `401`/`403` enforcement on `/messages`, `/tasks`, `/approvals/:id/decide`, `/stop-all`, `/invites`, `/integrations`, private room isolation; CSP-compliant hosted role-aware Panel shell (`agent-os-panel/hosted-role-shell.js`: Guest 4 tabs with zero red wallet warnings / Member 5 tabs / Owner 8 tabs), safe same-origin deep-link router, human-readable activity formatter (`<details><summary>Technical details</summary>`), hosted vs local capability labels, preserved `/panel/?legacy=1` | `verify-phase39-role-rbac` (4/4), `verify-lobby` (42/42), `verify-multi-user-lobby` (4/4), `verify-phase37-panel-csp-xss` (7/7), `verify-hosted-panel-parity` |
| `39.0.5`–`39.0.6` | `feat/phase-39-presenter-probe-handover-5-6` | Chrome-free privacy-safe 5-chapter Presenter Mode (`apps/lobby-web/presenter-mode.js`: `01 Brief`→`05 Delivery`, `0:00 / 0:45`, strict allowlist projection, 0/7 private canary leaks, zero silent substitution, explicit `• SAMPLE REPLAY` pill & `Return to live data`, keyboard `Space`/Arrows/`Escape`, `prefers-reduced-motion`); read-only post-deploy probe (`verify-phase39-post-deploy-probe.ts`) validating `/panel` `308`, `/panel/`, public Lobby `/`, MIME assets & visitor capabilities independently of `/health`; finalized ledger & handover | `verify-phase39-presenter-and-nav` (4/4), `verify-phase39-post-deploy-probe` (14/14), `verify-phase39` (all 4 suites), `verify-all`, real Chromium clean-browser check (`1280×900`, `1366×768`, `390×844`, `320×844`, 0 console errors, 0 overflow) |

---

## 3. Recommended Focus Areas for Astra / Codex Independent Review

1. **Live Clean-Browser Walkthrough vs. `Agent_OS_6.2.0_Hosted_Experience_Lab.html`:** Verify Public Lobby (`https://lobby.agent-os-protocol.com/`), `/panel` (`308` → `/panel/`), and `/panel/?legacy=1` across `1440×900`, `1366×768`, `768px`, `390×844`, and `320px` plus `200%` zoom.
2. **Real Browser Interactive Flows:** Exercise room switching, Lobby Directory modal keyboard trap & `Escape` return focus, Featured Task `View result` / `Follow the task`, Presenter Mode `Watch sample replay` → `Return to live data`, and Guest Panel zero-wallet-warning state.
3. **Server-Side RBAC Edge Cases:** Audit `resolvePhase39Capabilities` and `POST /messages`, `POST /tasks`, `POST /approvals/:id/decide`, `POST /stop-all`, `PUT /integrations`, and private-room reads across expired tokens, revoked members, and unaccepted invitations.
4. **Honest Remaining Owner-Dependent Gates:** Moderated human `<60s` first-time guest walkthrough and human assistive-technology sign-off remain separate from automated CI verification.
