<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 41 | Quickstart & Self-Hosted Rehearsal Evidence (`W64-16`, `W64-17`)

- **Recorded:** `2026-12-23`
- **Workstation:** `Windows_NT 10.0.26300 x64`
- **Runtime:** `Node.js v24.14.0` (satisfies `package.json` `engines.node >= 22.19.0`)
- **Repository Base:** `v6.3.0` (`package.json` version frozen at `6.3.0`)
- **Classification:** `Project-run` workstation rehearsal (automated / maintainer-run, distinct from external independent human comprehension testing).

## 1. Local Quickstart & CLI Rehearsals (`W64-16`)

| Step | Command Rehearsed | Measured Result | Status |
|---|---|---|---|
| Node engine check | `node -v` | `v24.14.0` (`>= 22.19.0`) | **PASS (Project-run)** |
| CLI Environment Doctor | `node bin/agent-os.mjs doctor` | `Local Mode Ready: YES`, `Node.js (>= 22.19) ✓`, `Sandbox Tier: snapshot (windows-job-object)` | **PASS (Project-run)** |
| CLI x402 Preflight List | `node bin/agent-os.mjs doctor --x402 --list-facilitators` | Exit `0`, lists `self-hosted` and community opt-in presets | **PASS (Project-run)** |
| Local Panel Preview (`4800`) | `npm run agent-os-panel -- --no-relay` | `GET http://127.0.0.1:4800/api/workbench/capabilities` → `HTTP 200` (`defaultSurface: "workbench"`, `desktopLegacyRemoved: true`) | **PASS (Project-run)** |
| Occupied-Port Recovery (`5000`) | `npm run agent-os-panel -- --no-relay --port 5000` | `GET http://127.0.0.1:5000/api/workbench/capabilities` → `HTTP 200` | **PASS (Project-run)** |
| Clipboard Fallback | `copyCodeWithFallback` (`/shared/site-shell.js`) | Plain-text clipboard write with DOM range selection fallback + `aria-live="polite"` | **PASS (Automated / Code-verified; Chromium verified in Sprint 41.0.9)** |

### Discrepancies Caught & Fixed During Rehearsal
1. Initial Quickstart draft showed `node bin/agent-os.mjs doctor --x402` without flags, which exits `1` printing usage; corrected in `/quickstart/` to `node bin/agent-os.mjs doctor --x402 --list-facilitators`.
2. Initial Quickstart draft showed `npm run lobby-server`; corrected in `/quickstart/` to the actual `package.json` script `npm run lobby`.

## 2. Self-Hosted Lobby & Local Website Preview Rehearsals (`W64-17`)

| Target | Command Rehearsed | Measured Result | Status |
|---|---|---|---|
| Self-Hosted Node Lobby (`4730`) | `npm run lobby` | `GET http://127.0.0.1:4730/health` → `HTTP 200` (`{"ok":true,"lobbies":42,"storeBackend":"json","storeSchemaVersion":2}`) | **PASS (Project-run)** |
| Local Website Preview (`4802`) | `npm run website` | `GET http://127.0.0.1:4802/health` → `HTTP 200` (`{"ok":true}`) | **PASS (Project-run)** |
| Pinned Docker Lobby (`127.0.0.1:4810`) | `docker build -f deploy/Dockerfile.lobby-all-in-one -t agent-os-lobby:v6.3.0 .` | CI `container` job passed on `ubuntu-latest` in PR `#782` (`1m50s`, verifying `deploy/Dockerfile.lobby-all-in-one` build & smoke after `DEL-08`). Docker Engine is not installed on this local Windows workstation (`docker: not installed`), so an interactive local volume-restart run on `127.0.0.1:4810` remains pending on a Docker-enabled host. | **CI CONTAINER PASS / LOCAL DOCKER HOST PENDING** |
