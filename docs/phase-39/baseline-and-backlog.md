<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 39 | Baseline Audit, Annotated Views & Severity-Ranked Backlog

[Phase overview](README.md) · [Architecture](architecture.md) · [UX & Design System](ux-and-design-system.md) · [Acceptance & Testing](acceptance-and-testing.md)

**Audited Codebase Revisions:**
- Deployed incident baseline: `dc074e9c91ca4fe2ac24ece258858ca3c90b9ccb`
- Post-Priority-1 `main` baseline: `b0ab0f97` (PR `#754` merged)
- Interactive design reference: `Agent_OS_6.2.0_Hosted_Experience_Lab.html` (22 archived screenshots across `1280×900` and `390×844`)

---

## 1. Annotated Before-and-After Comparison

| Surface / Journey | Before (`dc074e9c` / current `main` `b0ab0f97`) | After (`6.2.0` Target per Hosted Experience Lab) | Sprint |
|---|---|---|---|
| **Direct `/panel` entry** | At `dc074e9c`: HTTP 200 with relative `main.js` → `/main.js` (404) and `styles.css` → `/styles.css` (Lobby CSS); browser stuck on `Loading…` + `Offline`. Fixed locally in PR `#754` (`308` → `/panel/` + startup recovery banner); public deploy verification pending. | Always canonical `/panel/` with verified MIME-typed JS/CSS, clean welcome/guest entry, and `<= 10s` human-readable recovery banner if bundle fails. | PR `#754` + `39.0.1` + `39.0.6` |
| **Public Lobby room switch & initial load** | `apps/lobby-web/app.js` L520–L532 synchronously sets `state.agents = []` and renders `"No agents"` / `0` before `pollLobbyDetails()` resolves, contradicting global telemetry (`20 agents`). Sequential uncancelled `fetchJson()` calls silently return `null` on failure. | Dedicated room-load skeleton (never `0` for unknown), `AbortController` + monotonic sequence ID, room counters separated from global telemetry, stale/offline banner preserving last confirmed data with timestamp. | `39.0.1` + `39.0.2` |
| **Public Lobby information hierarchy** | Telemetry counters, room list, raw event stream, and management controls compete for first-screen attention; hard for a meeting visitor to identify the featured task and outcome within 60s. | Calm 2×2 observation layout: **Featured Task** hero (`View result` + `Follow the task`), compact **Agent team** roster, **Recent tasks**, and readable **Team activity** timeline; management/governance moved to secondary views. | `39.0.2` |
| **Hosted Panel Guest experience** | Guest view displays a red wallet-disconnected warning and mixes read-only status with setup, API key, starter-team, and `Stop All` controls; Lobby tab shows `Join Lobby` with `Product Owner` selected; Tasks implies drag-and-drop; Apps shows `Retry` on auth-required `401/403`. | Explicit `Guest · Read-only` pill (`No wallet needed`), zero red wallet warning, 4 clean read-only tabs (`Overview`, `Agents`, `Tasks`, `Activity`), zero unavailable operator controls, server-enforced read-only APIs. | `39.0.3` + `39.0.4` |
| **Member vs. Owner Panel navigation** | Flat crowded top bar mixing operator tools, local-only panels, raw logs, and guest routes with conflicting connection pills and nested scroll traps. | Progressive role-based nav: Guest (4 tabs), Member (5 tabs: `+Messages`, `New task`), Owner (8 tabs: `+Approvals` badge, `Team & access`, `Integrations`, review banner). Hosted vs local tools clearly distinguished. | `39.0.3` + `39.0.4` |
| **Live meeting demo & Presenter Mode** | No presenter view; screen sharing exposes technical IDs, wallet addresses, raw payloads, and operator controls; empty/offline room derails live demos. | Chrome-free 5-chapter Presenter Mode (`0:00 / 0:45`, keyboard + full-screen) hiding all IDs/wallets/controls, explicit `• SAMPLE REPLAY` badge when live room is unavailable, and explicit return to live data. | `39.0.5` |

---

## 2. Severity-Ranked Backlog (Defects vs. UX Findings vs. Hypotheses)

### A. Confirmed Defects (Reproduced in Code / Browser)

| ID | Sev | Component / Location | Confirmed Behavior | Owner | Target Sprint |
|---|---|---|---|---|---|
| `P39-D01` | **P0** | `packages/lobby-server/src/server.ts` L10165–10210; `agent-os-panel/index.html` L21, L347 | Exact `GET /panel` returned 200 with relative assets resolving to `/main.js` (404) & `/styles.css` (Lobby CSS); missing assets returned `200 text/html`. **Fixed in PR `#754` (`b0ab0f97`); public post-deploy check pending.** | Backend / Hosted Ops | PR `#754` + `39.0.6` |
| `P39-D02` | **P1** | `apps/lobby-web/app.js` L520–541 (`selectLobby`) | Synchronously clears `state.agents/messages/events` and renders `"No agents"` / `0` before detail fetches resolve, causing false-zero flicker against global telemetry. | Lobby Frontend | `39.0.1` |
| `P39-D03` | **P1** | `apps/lobby-web/app.js` L545–613 (`pollLobbies`, `pollLobbyDetails`) | Sequential uncancelled `fetchJson()` calls with no `AbortController` or generation counter; overlapping timers can overwrite newly selected room state; failed reads return `null` with no stale/offline recovery state. | Lobby Frontend | `39.0.1` |
| `P39-D04` | **P1** | `agent-os/scripts/verify-hosted-panel-parity.ts` & CI/CD | Prior to PR `#754`, parity check only tested `/panel/` and not `/panel`; no post-deploy clean-browser verification exists beyond `/health` HTTP 200. | QA / Release Eng | PR `#754` + `39.0.6` |

### B. Observed Confusing Behavior (UX Findings)

| ID | Sev | Component / Surface | Observed UX Finding | Owner | Target Sprint |
|---|---|---|---|---|---|
| `P39-U01` | **P1** | Hosted Panel Guest view | Red wallet-disconnected warning appears for normal unauthenticated visitors who need no wallet to observe public work. | Panel UX | `39.0.3` |
| `P39-U02` | **P1** | Hosted Panel Guest view | Mixes read-only status with setup, API key, starter-team, and `Stop All` controls; `Lobby` tab offers `Join Lobby` with `Product Owner` pre-selected; `Tasks` implies draggable cards; `Apps` offers `Retry` when authentication is required. | Panel UX + Backend RBAC | `39.0.3` |
| `P39-U03` | **P2** | Public Lobby (`apps/lobby-web/`) | Global telemetry (`20 agents`) sits visually adjacent to selected-room empty state without clear scope distinction; management/governance and raw event JSON crowd out task progress and results. | Lobby UX | `39.0.2` |
| `P39-U04` | **P2** | Hosted Panel header & layout | Header crowding on `1366×768` and mobile `390×844`, conflicting status pills, small touch targets (`< 44px`), nested scrolling containers, and unformatted event JSON payloads. | Panel UX + A11y | `39.0.4` |
| `P39-U05` | **P2** | Hosted demo / meetings | No safe Presenter Mode; visitors cannot explain a completed task in `< 60s` without seeing internal IDs, addresses, or unavailable controls. | Demo / UX Lead | `39.0.5` |

### C. Hypotheses (To Measure & Validate in Sprint `39.0.0`)

| ID | Priority | Hypothesis | Measurement Plan (`39.0.0` / `39.0.1`) |
|---|---|---|---|
| `P39-H01` | High | Meeting's reported persistent Lobby hang (not reproduced locally) may stem from silent `fetchJson()` timeout, blocked WebSocket upgrade on corporate Wi-Fi/proxies, or stalled initial `/api/v1/agent-lobby/lobbies` response. | Reproduce all 6 network scenarios (delayed initial list, empty success, timeout, offline, reconnect, rapid room switch) in `39.0.0` & `39.0.1` and record root cause separately; escalate immediately if a confirmed load blocker exists. |
| `P39-H02` | Medium | Some deep links or OAuth/wallet callback query params may lose fragments or query state across hosted reverse-proxy redirects. | Test every entry path (homepage demo link, typed URL, bookmark, reload, invite link) against deployed edge proxy in `39.0.0`. |
| `P39-H03` | Medium | Controlled multi-role API probe may uncover endpoints where UI hiding masked missing server-side `403` checks for `guest` vs `member` vs `owner`. | Execute full 6-role HTTP/WS authorization matrix in `39.0.0` and `39.0.3`. |
