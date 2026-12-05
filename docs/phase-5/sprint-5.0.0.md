<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 5.0.0 — Runtime Decoupling, Compiled Sidecar & Localhost Security (`AO-5A`)

**Goal:** Make the Agent OS Panel + Relay + Local Lobby runnable from a **read-only install directory** with zero `tsx` dependency, clean multi-workspace switching, per-launch localhost auth, and automatic port fallback — while preserving 100% backward compatibility with `npm run agent-os-panel` and `agent-os` CLI.

**Depends on:** `main` (`v1.2.0`)

---

## Scope

1. **Three-directory path contract (`packages/protocol-core/src/runtime-paths.ts`):**
   - Resolve `APP_RESOURCES_DIR` (read-only bundled UI, 68 agents, 79 skills, `presets.json`, `agents-list.json`), `USER_DATA_DIR` (SQLite DB, user skills, custom agents, workspace registry, logs, sandbox root), and `ACTIVE_WORKSPACE_DIR` (user-selected folder).
   - Default smoothly to current repo paths when running in repo dev mode so existing developer workflows require zero config changes.
2. **Multi-workspace switcher API (`agent-os/scripts/agent-os-panel-server.ts`):**
   - Persist recent workspaces in `USER_DATA_DIR/workspaces.json` (detecting whether each folder is a Git repo or non-Git folder).
   - Add `/api/workspaces` (list, add, select, remove) so users can switch folders cleanly without restarting the app.
3. **Compiled standalone Node 22 sidecar bundle (`scripts/build-desktop-sidecar.mjs`):**
   - Compile `agent-os-panel-server.ts`, `packages/relay`, `packages/lobby-server`, and `packages/aesirx-cmp-mcp` into a self-contained ESM bundle (`dist/sidecar/`) runnable directly with `node` (zero `tsx`, zero TypeScript sources needed at runtime).
   - Emit structured startup handshake JSON on `stdout` (`{ ready: true, panelPort, relayPort, token, pid }`) and watch `stdin` EOF so the sidecar exits cleanly if the parent shell dies.
4. **Localhost security & dynamic port binding:**
   - Bind strictly to `127.0.0.1` in desktop mode.
   - Generate a 256-bit random `AGENT_OS_SESSION_TOKEN` per launch; enforce Bearer/HttpOnly cookie auth + strict `Origin` allowlist on `/api/*` and WebSocket upgrades (rejecting external origins with `403`).
   - Auto-select an ephemeral free port if `4800` or `4722` is occupied.
5. **Fix legacy tray launcher path bug:**
   - Fix stale `agent-os/agent-os-panel/favicon.ico` path in `agent-os/scripts/agent-os-panel-tray.ts` → `agent-os-panel/favicon.ico`.

## Verification Gate (`npm run verify-desktop-runtime`)

- Boot compiled sidecar with `APP_RESOURCES_DIR` marked read-only (`chmod -R a-w` on Linux/macOS or write-guard check) — zero write attempts inside `APP_RESOURCES_DIR`.
- Verify unauthenticated `/api/*` call returns `401` and foreign `Origin: https://evil.example` returns `403`.
- Verify port collision fallback when `4800` is pre-bound by a dummy listener.
- Verify workspace switch between a Git repo fixture and a non-Git folder fixture.
- Existing `npm run verify-all` passes 100% on `ubuntu-latest` and `windows-latest`.
