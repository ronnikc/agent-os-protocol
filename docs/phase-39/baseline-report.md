<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 39 | Sprint 39.0.0 Measured Baseline Report (`v6.2.0`)

[Phase overview](README.md) · [Execution Order](execution.md) · [Baseline & Backlog](baseline-and-backlog.md) · [Sprint 39.0.0](sprint-39.0.0.md)

- **Captured Baseline Commit:** `8dfc9e56f149ab2b9e89ef2a0dee4c339b8b946b` (`v6.1.0`)
- **Prior Hosted Repair Merged:** PR `#754` (`b0ab0f97` — `/panel` `308` canonicalization, nested asset rewrite, missing-asset `404` JSON, CSP-safe startup recovery watchdog)
- **Redaction Check:** Zero tokens, session cookies, invite URLs, passphrases, or private workspace paths included.

---

## 1. Entry Path & Route Inventory

| Entry Path | Expected Canonical Behavior | Baseline Observation (`8dfc9e56`) | Priority Finding |
|---|---|---|---|
| `GET /` (Public Lobby) | Observation-first public room view with separated global telemetry | Served 3-column operator dashboard (`Create Swarm Lobby`, `Selected Lobby Management`, raw event log) ahead of featured deliverables; loaded external Google Fonts CDN | Reorganize into 2×2 observation grid + secondary management disclosure (`39.0.2`), remove external CDN |
| `GET` / `HEAD /panel` | `308 Permanent Redirect` to `/panel/` preserving `?query` & `#fragment` | Verified working via PR `#754` (`verify-hosted-panel-parity`) | Retain strict same-origin relative redirect + `X-Content-Type-Options: nosniff` |
| `GET /panel/` | Hosted role-aware Panel shell (Guest 4 tabs / Member 5 tabs / Owner 8 tabs) | Served full 15-tab local/operator Panel shell to guests with `Not Connected` wallet bar, `Stop All`, `Setup Wizard`, and `Developer Mode` buttons | Implement server-backed capability envelope & role-aware hosted shell (`39.0.3`–`39.0.4`) |
| `GET /panel/<section>/<id>` | SPA deep link with absolute `/panel/...` assets | Asset path rewriting works via PR `#754`; invalid deep-link IDs lack structured recovery card | Add safe same-origin deep-link router & graceful not-found recovery (`39.0.4`) |
| `GET /panel/?legacy=1` | Preserved transition escape route (retirement deferred to Phase 40/41) | Works cleanly | Keep functional and unpromoted in guest primary nav (`39.0.4`) |
| `GET /panel/missing.{js,css}` | Strict `404` non-HTML response + `nosniff` | Returns `404 application/json` with `nosniff` | Keep fail-closed non-HTML asset 404 invariant |

---

## 2. Six-Role Authorization Baseline (`packages/lobby-server/src/server.ts`)

| Role | Current Public Room Read | Current Private Room Read | Current Write / Operator Route Behavior | Sprint `39.0.3` Hardening Target |
|---|---|---|---|---|
| **Signed-out Visitor** | Allowed (public lobbies) | `401` on private endpoints | `401` on authenticated write routes; no unified `/session/capabilities` endpoint | Expose authoritative `GET /api/v1/agent-lobby/session/capabilities` (`role: 'visitor'`), enforce strict `401` on all writes & private reads, minimize public serializer fields |
| **Guest** | Allowed (read-only) | `403` / `404` | Hosted Panel UI showed disabled/failing operator controls (`Stop All`, `Apps` retry loop) | Enforce server-side `403` on all mutating routes; render strictly 4 read-only tabs (`Overview`, `Agents`, `Tasks`, `Activity`) with zero red wallet warnings |
| **Invited (unaccepted)** | Allowed | `403` until invite accepted | Must not read private rooms or mutate tasks prior to acceptance | Explicitly model `invited` role in capability & RBAC checks (`403` until accepted) |
| **Member** | Allowed | Scoped assigned rooms | Can dispatch tasks/messages; must receive `403` on approvals, `stop-all`, invites, integrations | Render 5 tabs (`+Messages`, `New task`); enforce `403` on owner/admin routes |
| **Owner** | Allowed | Scoped owned rooms | Full workspace management; must receive `403` on platform-admin-only operations | Render 8 tabs (`+Approvals`, `Team & access`, `Integrations`); enforce workspace scope |
| **Platform Admin** | Allowed | Audited / scoped | Platform-wide governance | Explicitly audited `admin` capability role |

---

## 3. Six Lobby Polling & Startup Failure Scenarios Reproduced (`apps/lobby-web/app.js:520-613`)

| # | Scenario | Root Cause in Baseline `apps/lobby-web/app.js` | Sprint `39.0.1` Fix |
|---|---|---|---|
| 1 | **Delayed initial lobby list** | No 10s stall watchdog; header shows `Lobbies: —` and `Loading lobbies...` indefinitely with no retry or sample replay choice | Independent `serviceConnection` state + `<= 10s` watchdog surfacing `Retry` and `Watch sample replay` |
| 2 | **Confirmed empty room (`HTTP 200 []`)** | Indistinguishable from loading or network error (`0 agents` rendered identically) | Separate `status === 'ready'` empty confirmation (`"No activity yet. This room has no connected agents."`) from loading/error |
| 3 | **Upstream request timeout** | `fetchJson` catches exceptions and returns `null`, leaving stale UI with no visible delay banner or timestamp | Structured error parsing (`error.message`) transitions slice to `stale` (preserving `lastConfirmedAt` & read-only data) or `offline` with `Reconnect` |
| 4 | **Browser offline / network drop** | Polling loop silently swallows errors every tick; connection pill stays green (`status-pill connected`) | Offline detection & fetch failure transitions pill to `Offline` with paused-changes notice and preserved local drafts |
| 5 | **Reconnect after outage** | No busy-disabled `Reconnect` trigger; drafts lost if view re-renders naively | Explicit `Reconnect` button (`disabled` while in-flight), restoring `Connected` cleanly with local drafts intact |
| 6 | **Rapid room switching** | `selectLobby()` synchronously wipes `state.agents = []` + renders `0 agents` BEFORE uncancelled sequential fetches resolve, causing false-zero flashes and out-of-order overwrites | Monotonic `roomRequestSeq` + `AbortController` cancelling superseded room fetches; skeleton shown while loading (zero `0`-for-unknown flashes) |

---

## 4. Checkpoint 39-A Sign-Off Summary

- All 6 scenarios reproduced and root-caused deterministically against `8dfc9e56`.
- Existing test contracts audited (`verify-hosted-panel-parity`, `verify-ui`, `verify-in-app-signing`, `verify-phase35-x402-marketplace`, `verify-v5-wallet-and-ux-regressions`) to guarantee zero regression of existing DOM selectors, strict CSP (`script-src 'self'`), or `/panel/?legacy=1`.
- Ready to execute Sprints `39.0.1`–`39.0.6` cleanly against `Agent_OS_6.2.0_Hosted_Experience_Lab.html` and [Permanent UX Standard](../ux-standard.md).
