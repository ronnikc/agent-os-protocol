<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 5.2.0 — Tauri v2 Desktop Shell, OS Keychain & Browser Handoff (`AO-5C`)

**Goal:** Build the native cross-platform desktop application (`apps/desktop/`) using **Tauri v2**, bundling the compiled Node 22 sidecar, OS Keychain credential storage, native system tray, folder picker, notifications, and System Browser handoff for Concordium Wallet & WebAuthn Passkeys.

**Depends on:** Sprints `5.0.0`, `5.1.0`

---

## Scope

1. **Tauri v2 shell (`apps/desktop/src-tauri/`):**
   - Minimal, auditable Rust shell with strict capability allowlists (`capabilities/default.json`).
   - Bundles the compiled Node 22 runtime + `dist/sidecar/` from Sprint `5.0.0` as an external sidecar binary.
   - Launches sidecar on startup, reads `{ panelPort, relayPort, token }` handshake JSON, injects the session token cleanly into the WebView bootstrap, and shuts down the sidecar cleanly on quit.
2. **Native System Tray, Start-at-Login & Notifications:**
   - Tray menu: **Open Agent OS**, **Open in System Browser**, **Active Workspace**, **Sandbox Status**, **Start at Login** toggle (`tauri-plugin-autostart`), **Quit**.
   - OS desktop notifications when an agent requests human approval, hits a Loop Mode checkpoint, or completes a long task.
3. **Native OS Keychain Vault (`keychain.rs` + sidecar IPC):**
   - Stores BYOK model keys (Anthropic, OpenAI, Gemini) and owner-connected integration secrets inside Windows Credential Manager, macOS Keychain, or Linux Secret Service (`keyring` crate), with encrypted `secret-box.ts` fallback only on headless Linux without a secret service daemon.
   - Exposes `set_secret`, `has_secret` (masked hint only), `delete_secret` — raw secrets are passed strictly to the host egress proxy in memory, never returned to the WebView UI or child sandboxes.
4. **Native Folder Picker & Drag-and-Drop:**
   - Native OS directory chooser (`tauri-plugin-dialog`) wired to `/api/workspaces` so non-developers pick folders with zero typing.
   - File drag-and-drop handler feeding directly into `@agent-os/knowledge-engine` / `/train`.
5. **`agent-os://` Deep Links & System Browser Handoff:**
   - Register custom URL scheme `agent-os://` (`tauri-plugin-deep-link`).
   - Implement `/wallet-handoff?nonce=<nonce>` flow: clicking **Sign with Concordium Wallet**, **Mint CIS-8004 Agent ID**, or **Verify EUDI Derived Passkey** opens the user's default browser (where Concordium Browser Wallet extension & platform WebAuthn passkeys live), posts the verified non-secret proof/txHash back to loopback, and focuses the desktop app via `agent-os://handoff-complete`.

## Verification Gate

- `cargo check` / `cargo test` green in `apps/desktop/src-tauri/` on Windows, macOS, and Linux.
- Sidecar lifecycle test: launch → handshake → authenticated UI load → quit leaves zero lingering Node processes.
- Keychain round-trip test: save → masked hint → proxy use → delete → confirm absent.
- Wallet handoff round-trip test: expired/replayed nonce rejected (`401`), valid nonce completes cleanly and never touches private keys.
