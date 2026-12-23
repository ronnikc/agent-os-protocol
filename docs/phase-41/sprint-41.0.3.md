<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 41.0.3 | Public Lobby and Panel Continuity (`v6.4.0`)

[Phase overview](README.md) · [Prev: Sprint 41.0.2](sprint-41.0.2.md) · [Retirement Ledger](retirement-ledger.md) · [Next: Sprint 41.0.4](sprint-41.0.4.md)

## 1. User Outcome & Owner

Reconcile the shipped `6.2.0` hosted Lobby and Panel against its planned acceptance cases, close any open gaps, and perfect the cross-origin handoff between `agent-os-protocol.com/` and `lobby.agent-os-protocol.com/` + canonical `/panel/` (preserving room context, shareable task links, guest read-only boundaries enforced server-side, and an explicit safe return path to the website).

- **Responsible Owner:** Hosted Lobby & Website Lead
- **Dependencies:** Checkpoint A (`41.0.2`), shipped `v6.2.0` (Phase 39) Lobby & Panel, PR `#754` canonical `/panel/` redirect.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Hosted Lobby & Website Lead** | Reconcile `6.2.0` gaps, align website → Lobby → Guest Panel → Return handoffs, room context & shareable task links |
| **Backend Security Engineer** | Independent verification that guest read-only permissions hold strictly at the server boundary |
| **Accessibility Specialist** | Cross-origin focus clarity, consistent status badges, `<= 10s` disruption recovery states (`W64-04`) |

## 2. Affected Files, States, Negative Cases & Technical Requirements

- **Affected files:** `apps/website/index.html`, `apps/lobby-web/*`, `packages/lobby-server/src/server.ts`, `agent-os/scripts/verify-hosted-panel-parity.ts`.
- **Single source of truth rule:** Reuse the real `6.2.0` Lobby and Panel on `lobby.agent-os-protocol.com` — **never** bundle a duplicate copy of the Lobby inside `apps/website/`.
- **States & copy:** Distinguish `Live public room`, `Last verified snapshot` (with timestamp), `Explicit sample replay`, and `Confirmed empty room` (`No activity yet`). Separate room counters from global telemetry. Explicit `Back to Home` / referring-page return validated strictly against trusted origin allowlist (zero open-redirect).
- **C.1 API Contract Trace:** Verifies `GET /panel` (`308` → `/panel/` preserving query/fragment), `GET /panel/` (`200` + verified JS/CSS assets), `GET /` (Lobby), and server-side `401`/`403` enforcement for unauthenticated/guest writes.
- **C.2 Form Completeness Gate:** Room selector and shareable-link controls validate trusted origins/room IDs and never leak private tokens or untrusted `returnUrl` parameters.
- **Pagination unwrap (R-23):** Verify Lobby room/task/activity slices unwrap paginated payloads (`res?.items ?? res?.data ?? []`) without false zeros.
- **Error parsing pattern:** Parse slow load, delayed updates, offline, missing asset, dropped WS, and expired link (`err?.response?.data?.error || error.message`) into actionable recovery within `<= 10s` (`W64-04`).
- **Button loading state pattern:** `Reconnect`, `Reload Panel`, `Watch sample replay`, and `Back to Home` enforce `disabled={loading}` while transitioning.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Keyboard and screen-reader verification across website → Lobby → Guest Panel → Return flow at desktop (`1366`/`1440`) and phone (`320`/`390`) widths (`W64-03`, `W64-12`).

## 3. Tests, Evidence, Rollback & Exclusions

- **Tests & Evidence:** Cold-cache clean-browser verification on deployed `/panel`, `/panel/`, refresh, valid deep link, and all 7 disruption scenarios (`W64-02`, `W64-03`, `W64-04`). Any `6.2.0` coverage gap logged explicitly in [retirement-ledger.md](retirement-ledger.md).
- **Rollback:** Cross-origin links and Lobby deploy roll back independently to prior verified modern `v6.3.x` artifacts without reactivating classic UI.

| Item | Classification | Action |
|---|---|---|
| Duplicating Lobby SPA inside `apps/website/` | Scope boundary | Explicitly forbidden (single source of truth on Lobby origin) |
| What-if calculator & meeting rehearsal | Scope boundary | Completed in Sprint `41.0.4` |
| Removing hosted `/panel/?legacy=1` | Scope boundary | Executed in Sprint `41.0.8` final deletion gate |

## 4. Exit Criteria

1. One action from homepage opens the live Public Lobby; `/panel` and `/panel/` resolve identically with verified assets on cold cache (`W64-03`).
2. All 7 disruption states provide actionable recovery within `<= 10s` with zero false zeros or stale room overwrites (`W64-04`).
3. Guest read-only authority holds server-side; Member and Owner functionality remains intact.
4. Explicit safe return path brings visitors back to the website without losing browser Back/Forward history.
