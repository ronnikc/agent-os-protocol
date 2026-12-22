<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 38.0.8 | Native Desktop Agent Wallet & System Tray Integration

**Phase:** 38 · **Target Release:** `v6.1.0` (repo version frozen at `6.0.0`) · **Status:** Planned

## Objectives

Extend the existing Tauri v2 desktop application (`apps/desktop/`) with a **lightweight Agent Wallet mode** (`--wallet-only`) independent of the full Workbench sidecar. Provide Windows system tray, macOS menu bar, and Linux status menu integration plus normal window/keyboard access when tray icons are hidden. Include opt-in start-locked-at-login, close-to-tray when enabled, emergency pause-all, spending controls summary, transaction history, and clean quit — and structure packaging for a future standalone lightweight wallet installer.

## Dependencies

- [Sprint 38.0.0](sprint-38.0.0.md) shared design tokens.
- [Sprint 38.0.7](sprint-38.0.7.md) orthogonal order/history state model.

## Existing Implementation Assessment

- `apps/desktop/src-tauri/src/lib.rs`, `tray.rs`, and `keychain.rs` already integrate `tauri::tray::TrayIconBuilder`, `tauri-plugin-autostart`, `tauri-plugin-deep-link`, `tauri-plugin-notification`, `tauri-plugin-opener`, and `keyring`.
- Gap: the app currently always spawns the full Workbench Panel Node.js sidecar on startup, lacks `--wallet-only` lightweight mode, lacks dedicated wallet tray menu items (lock state, spending summary, pause all requests, close-to-tray preference), and lacks the calm Experience Lab wallet window UI.

## Affected Components

- `apps/desktop/src-tauri/src/lib.rs`
- `apps/desktop/src-tauri/src/tray.rs`
- `apps/desktop/src-tauri/src/wallet_mode.rs` (new lightweight mode & pause/history state)
- `apps/desktop/src-tauri/tauri.conf.json`
- `apps/desktop/src/wallet.html`, `apps/desktop/src/wallet.js`, `apps/desktop/src/wallet.css` (new lightweight wallet UI matching Experience Lab)
- `apps/desktop/README.md` (document lightweight installer packaging architecture & owner-dependent signing status)

## Technical Requirements

1. **Lightweight `--wallet-only` mode:** When launched with `--wallet-only`, skip spawning the full Workbench Node.js sidecar and open the compact wallet window (or tray-only if `--minimized` + autostart enabled).
2. **Cross-platform tray / menu bar / status menu:** Expose **Open Agent Wallet**, **Pending approval requests (N)**, **Automatic spend: `$0 · Off`**, **Pause all requests / Resume**, **Start locked at login (opt-in, default off)**, and **Quit wallet**. Always retain a normal window + keyboard shortcut fallback when OS tray icons are hidden (e.g., Windows overflow, Linux GNOME).
3. **Close-to-tray semantics:** When close-to-tray is enabled (only when autostart/background mode is active), closing the window hides it to the tray instead of killing active status monitoring; clicking **Quit wallet** shuts down cleanly.
4. **Locked-by-default invariant:** Startup (including login autostart) ALWAYS starts with signing authority locked.
5. **Transaction history & spend summary:** Render read-only recent order/approval history (`R-23` bounded array unwrap + total count), parse safe `error.message` codes from IPC, and disable pause/autostart toggles while updating.
6. **Standalone installer readiness:** Isolate wallet frontend bundle and Tauri feature flags (`wallet-only`) cleanly so a separate lightweight wallet installer can be built without bundling the full Workbench resources. Keep root/tauri version at `6.0.0`.

### C.1 API Contract Trace

- New Tauri IPC commands: `get_wallet_mode_status`, `set_wallet_requests_paused`, `set_wallet_close_to_tray`, `list_wallet_history` (returns bounded array + total count per `R-23`). Existing `keychain_*`, `wallet_*`, and `set_tray_daemon_status` commands preserved.

## UX Requirements

- Match Experience Lab screens `desktop`, `paused`, and `quit`.
- Include the helpful `<details><summary>Where will I find it?</summary>` disclosure explaining Windows hidden-icon tray, macOS menu bar, and Linux status bar + window fallback.
- Clear visual amber state when all requests are paused or when wallet is closed/offline.

### C.2 Form Completeness Gate

- Toggles (Start locked at login, Close to tray, Pause all) use a `disabled` while saving/loading button state while IPC persists state, report safe `error.message` on failure, and revert visually if persistence fails.

### Accessibility (WCAG 2.1 AA)

- Full keyboard navigation inside the compact wallet window without relying on mouse hover over a tray icon; visible focus ring; `aria-live="polite"` announcements for pause/resume/lock state changes.

## Security Controls

- Signing keys never leave native Rust/OS keychain boundary; zero keys or passphrases in webview DOM or agent env.
- Start locked at login by default (`launch_at_login: false` until opted in).
- Emergency **Pause all requests** immediately blocks new approval prompts across restarts until explicitly resumed.
- Document Windows Authenticode signing, Apple Developer enrollment, macOS notarization, and signed updater keys as owner-dependent (do NOT claim signed distribution).

## Regression Coverage

- Rust `cargo test` unit tests in `apps/desktop/src-tauri`: `--wallet-only` flag parsing, default locked & paused-persistence state, autostart default `false`, tray label formatting, bounded history count, close-to-tray logic, and clean quit transitions.

## Acceptance Criteria

1. Desktop app launches cleanly in lightweight `--wallet-only` mode without spawning the Workbench sidecar.
2. Tray/menu-bar/status menu shows locked status, approval count, `$0 · Off`, pause-all, opt-in start-locked-at-login, and quit, with window/keyboard fallback.
3. All `cargo test` checks pass on CI; desktop wallet UI matches Experience Lab `desktop`, `paused`, and `quit`.
4. Standalone lightweight wallet installer boundary is documented and version remains `6.0.0`.

## Definition of Done

- Apache-2.0 headers preserved, Rust tests green, screenshots captured (web preview/built window), owner-dependent signing status noted in ledger, CI green.

## Agent Assignment

| Role | Accountable Work |
|---|---|
| Desktop / Rust Engineer | `--wallet-only` mode, `wallet_mode.rs`, tray/menu-bar/close-to-tray |
| Frontend Engineer | Lightweight `wallet.html` matching Experience Lab |
| Security Engineer | Locked-by-default & persistent pause-all controls |
| Accessibility Specialist | Window/keyboard fallback for hidden tray icons, live announcements |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Biometric device auth & private approval window | Planned downstream | Deliver in Sprint `38.0.9` |
| Acquiring Windows EV cert / Apple Developer enrollment | Owner-dependent | Tracked in `release-evidence-ledger.md` |
| Publishing a signed updater feed | Owner-dependent | Tracked in `release-evidence-ledger.md` |
