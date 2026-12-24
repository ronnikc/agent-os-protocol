<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `43.0.0` — Folded `#795` (`2514a5bf`) Baseline Verification

**Release:** `v6.6.0` (Phase 43)  
**Status:** Delivered on `origin/main` via merged [PR `#795`](https://github.com/ronnikc/agent-os-protocol/pull/795) (`2514a5bfa71400c41dc0f074c86da567bb7bd795`) and deployed live via run `51515775858`.

---

## 1. Delivered Scope Folded into `v6.6.0`

1. **Public Lobby Load & Polling Hardening (`packages/lobby-server/src/server.ts`, `apps/lobby-web/app.js`, `apps/lobby-web/index.html`):**
   - Bounded tail pagination (`?limit=N`, default `250`, plus `total`/`truncated`) on `GET /api/v1/agent-lobby/lobbies/:id/events` and `GET /api/v1/agent-lobby/lobbies/:id/messages` (Note: Sprint `43.0.1` removes the temporary `?limit=all` escape hatch in favor of strict bounded cursor pagination throughout + a separately authorized Owner/Admin bounded export route).
   - Frontend requests `/events?limit=80` and `/messages?limit=100`, skips DOM rebuilds when `#lobby-secondary-manage` is collapsed or unchanged, skips `/tasks/:id/bids` when Marketplace is hidden, pauses polls when `document.hidden`, and throttles poll cadences (`6s / 10s / 15s / 20s`).
2. **Public Lobby Desktop Scrolling (`apps/lobby-web/styles.css`):**
   - Replaced desktop `body { overflow: hidden; height: 100vh; }` trap with `overflow-y: auto; overflow-x: hidden; min-height: 100vh; height: auto;` and sticky `.header`.
3. **Hosted Panel Auth Lockout Fix, Stale Token Guard & Direct Sign-In (`packages/lobby-server/src/auth/identityProof.ts`, `packages/lobby-server/src/server.ts`, `apps/lobby-web/panel/hosted-auth.js`, `apps/lobby-web/panel/hosted-role-shell.js`):**
   - Fixed `validateSessionToken` null-dereference (`if (!payload || !lobbyId || payload.lobbyId !== lobbyId) return null;`) preventing HTTP `500` on `GET /lobbies` with malformed/expired Bearer tokens.
   - Added fail-closed `POST /api/v1/agent-lobby/session/exchange` for valid canonical `did:ccd:` sessions switching workspaces (`403` on unauthorized private lobbies, `401` on invalid/expired tokens).
   - Added direct **Concordium Wallet** and **Device Passkey (WebAuthn)** sign-in inside the Hosted Panel modal, silent cross-room session exchange, and automatic stale-token eviction (eliminating `Sign out` alongside `Guest · Read-only`).
4. **Initial Desktop Workspace Restoration (`apps/lobby-web/panel/`):**
   - Full-width desktop 2-column Hosted Panel layout, 142-specialist catalog & live roster controls, Provider Keys (Server-Side Encrypted Custody), custom agent drafts, `stop-all` stopping live hosted agent instances, and permanent regression checks in `agent-os/scripts/verify-hosted-panel-parity.ts`.

---

## 2. Re-Verification Gate Before Starting `43.0.1`

- Confirm `origin/main` head matches `2514a5bfa71400c41dc0f074c86da567bb7bd795` (or newer clean planning commit).
- Confirm existing suites remain green: `npm run build-sdk`, `npm run verify-hosted-panel-parity`, `npm run verify-phase37-panel-csp-xss`, `npm run verify-phase39-role-rbac`, `npm run verify-phase41-zero-legacy`, `npm run verify-phase42-hosted-rbac-and-rooms`.
- Evidence recorded in [`evidence-register.csv`](evidence-register.csv) row `E43-00` (`[CI-FIXTURE]`: Pass, `[CANDIDATE-BROWSER]`: Pass, `[DEPLOYED-PROBE]`: Pass, `[OWNER-POST-V7]`: Pending).
