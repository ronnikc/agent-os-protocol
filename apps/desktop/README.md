<!-- SPDX-License-Identifier: Apache-2.0 -->

# Agent OS Desktop (`apps/desktop/`)

Cross-platform **Tauri v2** desktop shell for Windows, macOS, and Linux wrapping Agent OS Protocol's compiled Node 22 Panel, Relay, Local Lobby, MCP server, `@agent-os/local-sandbox`, and the Phase 38 lightweight **Desktop Agent Wallet** mode (`--wallet-only`).

## Architecture

- **Full Workbench Desktop mode (default):**
  - Spawns the compiled `agent-os-panel-server.mjs` sidecar in `--desktop --watch-parent` mode and parses its `AGENT_OS_READY:{...}` handshake JSON.
  - Native OS system tray (Open Agent OS, Background Agents kill switch, Pending Approvals, Launch Minimized at Login, Open in Browser, Quit).
- **Lightweight Agent Wallet mode (`--wallet-only` / Cargo feature `wallet-only`):**
  - Skips spawning the full Workbench Node.js sidecar so the wallet runs as a compact local signer window (`src/wallet.html`) with a dedicated private single-operation approval screen (`src/approval.html`).
  - Always starts **locked** with **Automatic spend: `$0 · Off`** and **Start locked at login** disabled by default (opt-in only).
  - System tray / menu bar / Linux status menu exposes: **Open Agent Wallet**, **Pending approval requests (N)**, **Automatic spend: `$0 · Off`**, **Pause all requests / Resume** (persists across restarts), **Start locked at login**, and **Quit wallet** — with full keyboard/window access when OS tray icons are hidden.
  - `agent-os://open-approval?request_id=...` opens the private approval view in **review-only** mode (never auto-signs); OS notifications are strictly informational (`NOTIFICATION_CANNOT_SIGN`).
  - Single-operation unlock consumes at most one operation ID and immediately re-locks; also re-locks on OS lock, sleep/resume, idle timeout, window close, pause-all, and restart.
  - Raw signing private keys never leave the native boundary and never enter AI agent subprocess environments or WebView state.
- **Standalone Lightweight Wallet Installer Readiness:**
  - The `wallet-only` Cargo feature (`apps/desktop/src-tauri/Cargo.toml`) and isolated `src/wallet.html` + `src/approval.html` frontend allow future releases to package a standalone Agent Wallet installer without bundling Workbench resources. Package version remains frozen at `6.0.0` during Phase 38.

## Code Signing, Notarization & Auto-Updater Status (Owner-Dependent)

- **Windows Authenticode signing**, **Apple Developer Program enrollment & macOS notarization**, and **signed updater key provisioning** are **owner-dependent** release steps — do **not** assume CI builds produce notarized or Authenticode-signed installers until owner certificates and secrets are configured. See [`docs/phase-5/distribution-and-signing.md`](../../docs/phase-5/distribution-and-signing.md) and [`docs/phase-38/release-evidence-ledger.md`](../../docs/phase-38/release-evidence-ledger.md).

## Local development

```bash
# 1. Build the compiled Node 22 sidecar bundle (for full Workbench mode)
npm run build-desktop-sidecar

# 2. Run the Tauri v2 desktop app (requires Rust toolchain + Tauri v2 CLI)
cd apps/desktop
npm install
npm run tauri:dev

# 3. Run in lightweight Agent Wallet mode (skips Workbench sidecar)
cargo run --manifest-path apps/desktop/src-tauri/Cargo.toml -- --wallet-only
```
