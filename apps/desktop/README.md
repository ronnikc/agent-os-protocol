<!-- SPDX-License-Identifier: Apache-2.0 -->

# Agent OS Desktop (`apps/desktop/`)

Cross-platform **Tauri v2** desktop shell for Windows, macOS, and Linux wrapping Agent OS Protocol's compiled Node 22 Panel, Relay, Local Lobby, MCP server, and `@agent-os/local-sandbox`.

## Architecture

- **Minimal Rust shell (`src-tauri/`):**
  - Spawns the compiled `agent-os-panel-server.mjs` sidecar in `--desktop --watch-parent` mode and parses its `AGENT_OS_READY:{...}` handshake JSON.
  - Native OS system tray (Open Agent OS, Open in Browser, Quit) and start-at-login toggle.
  - Native OS Keychain integration (`keyring`: Windows Credential Manager, macOS Keychain, Linux Secret Service).
  - Native folder picker (`tauri-plugin-dialog`) and OS notifications (`tauri-plugin-notification`).
  - `agent-os://` custom deep-link handler (`tauri-plugin-deep-link`) + default browser launcher (`tauri-plugin-opener`) for Concordium Browser Wallet and WebAuthn Derived Passkey signing.
- **Zero-cost multi-OS installers:** Built via GitHub Actions (`.github/workflows/release-desktop.yml`) — see [`docs/phase-5/distribution-and-signing.md`](../../docs/phase-5/distribution-and-signing.md).

## Local development

```bash
# 1. Build the compiled Node 22 sidecar bundle
npm run build-desktop-sidecar

# 2. Run the Tauri v2 desktop app (requires Rust toolchain + Tauri v2 CLI)
cd apps/desktop
npm install
npm run tauri:dev
```
