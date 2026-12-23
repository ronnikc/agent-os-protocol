<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 39 | Architecture (`v6.2.0` Hosted Lobby & Panel)

[Phase overview](README.md) · [Execution Order](execution.md) · [Baseline & Backlog](baseline-and-backlog.md) · [Security & Permissions](security-and-permissions.md)

## 1. Architectural Separation of Concerns

Phase 39 enforces strict boundaries across four independent subsystems so a failure or absence in one never corrupts another:

| Subsystem | Owner | Key Contract |
|---|---|---|
| **Service Connection State** | Hosted Lobby / Panel transport layer | Tracks `loading`, `connected`, `stale` (with `lastConfirmedAt`), `offline`, `startup_failed` independently of wallet or membership. |
| **Workspace Membership & Role** | `packages/lobby-server/src/server.ts` & auth middleware | Authoritative server-issued role (`visitor`, `guest`, `member`, `invited`, `owner`, `admin`) returned via session/room capability envelope and enforced on every HTTP/WS write and private read. |
| **Wallet Connection State** | Isolated `wallet.agent-os-protocol.com` origin | Optional for observation. Absent wallet in `visitor`/`guest` mode is a normal Browse-Only (`$0`) state — never an error or warning banner. |
| **Room Scope vs. Global Telemetry** | `/api/v1/agent-lobby/stats` vs `/api/v1/agent-lobby/lobbies/:id/*` | Global stats (`total_lobbies`, `connected_agents` across rooms) and selected-room state (`agents`, `tasks`, `events`) occupy distinct state slices with independent loading/error flags. |

## 2. Canonical Routing & Asset Integrity

Built on PR `#754` (`b0ab0f97`):

- `GET` / `HEAD /panel` → `308 Permanent Redirect` to `/panel/` preserving query strings (`?legacy=1`, room params, callbacks) and browser `#fragment` retention.
- Nested routes `/panel/<section>/<id>` serve canonical absolute `/panel/...` asset references so stylesheets and ES modules never resolve to `/` (Lobby assets) or `404`.
- Missing asset requests under `/panel/*.js`, `/panel/*.css`, `/panel/tabs/*`, `/panel/lib/*` return strict `404` (`text/plain`), never `200 text/html`.
- Local desktop Panel (`agent-os/scripts/agent-os-panel-server.ts`) remains cleanly isolated from hosted `/panel/` routing.
- Legacy escape hatch `/panel/?legacy=1` remains functional throughout `6.2.0` and is registered for final removal in Phase 40/41 (`6.3.0`/`6.4.0`).

## 3. Deterministic Polling, Room Switching & Reconnect Engine

Auditing `apps/lobby-web/app.js` (lines 520–605 at `b0ab0f97`) identified two root causes of UI flicker and stale overwrites:
1. `selectLobby(lobbyId)` synchronously resets `state.agents = []`, `state.messages = []`, `state.events = []` and immediately renders before `pollLobbyDetails()` resolves, flashing `"No agents"` / `0` while global telemetry reports active agents.
2. `pollLobbyDetails()` issues four sequential uncancelled `fetchJson()` calls (`roster`, `messages`, `events`, `tasks`) with no `AbortController`, no monotonic request generation ID, and silent `null` returns on failure.

**Target `6.2.0` state machine (`apps/lobby-web/` & hosted Panel client):**
- **Monotonic `roomRequestSeq` + `AbortController`:** Switching rooms aborts in-flight detail requests for the prior room and discards any out-of-order response whose `seq !== currentSeq` or `lobbyId !== activeLobbyId`.
- **Per-section fetch isolation:** Roster, tasks, activity, and global stats track `{ status: 'idle' | 'loading' | 'ready' | 'stale' | 'error', data, lastConfirmedAt, errorCode }` independently; a slow endpoint never blocks already-loaded sections.
- **Zero-for-unknown prohibition:** While `status === 'loading'`, display skeleton/loading indicator (never `0` or `"No agents"`). When `status === 'stale' | 'offline'`, preserve `data` from `lastConfirmedAt` with a visible staleness banner and `Reconnect` / `Watch sample replay` recovery actions. Render confirmed empty (`"No activity yet"`) **only** on HTTP `200` with an empty list.
- **10-second stall watchdog:** Any unresolved initial load or module boot surfaces an actionable recovery banner within `<= 10s` (`Retry`, `Back to Lobby`, or `Watch sample replay`).
- **Draft preservation:** Safe local form drafts survive reconnects and delayed updates without auto-submitting or retrying uncertain writes.

## 4. Role-Aware Hosted Panel Shell

- Reuses Phase 38 shared tokens (`apps/website/shared/phase38-design-system.css`) and `surface-shell.js` primitives without introducing external CDN fonts or scripts.
- **Guest view (4 tabs):** `Overview`, `Agents`, `Tasks`, `Activity` + explicit `Guest · Read-only` indicator and `Back to Lobby` / `Switch view` navigation.
- **Member view (5 tabs):** Guest tabs + `Messages` + `New task` action (only rendered when server capability confirms `canCreateTask`).
- **Owner / Admin view (8 tabs):** Member tabs + `Approvals` (with pending badge), `Team & access`, `Integrations`, and operator review alert banner.
- **Hosted vs. Local capability labeling:** Local-only controls (e.g., local filesystem worktrees, local PTY, local sidecar restart) are explicitly distinguished or omitted on the hosted origin rather than failing with opaque errors.

## 5. Presenter Mode & Sample Replay Architecture

- **Presenter overlay:** Dedicated chrome-free full-screen view hiding navigation, role switchers, wallet addresses, internal IDs, approval queues, and private workspaces.
- **Explicit data-source provenance:** Distinguishes `Live public room` from `• SAMPLE REPLAY` via a persistent visual pill and screen-reader announcement. Never silently falls back from a failed live fetch to a sample replay — the user must click `Watch sample replay`, and an explicit `Return to live data` / `Exit` control restores the live view.
- **5-chapter story engine (`0:00 / 0:45`):** Supports `Play/Pause` (`Space`), `Previous/Next` (`ArrowLeft`/`ArrowRight`), `Restart`, `Full screen`, and `Exit` (`Escape`) with `prefers-reduced-motion` compliance.
