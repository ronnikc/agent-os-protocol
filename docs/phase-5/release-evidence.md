<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 5 Release Evidence & Clean-Machine Verification Ledger

## Automated CI Evidence (Verified on `ubuntu-latest` & `windows-latest`)

| Sprint | Deliverable | Automated Verification Gate | Status |
| --- | --- | --- | --- |
| **5.0.0 (`AO-5A`)** | 3-directory runtime isolation, compiled Node 22 sidecar (zero `tsx`), multi-workspace registry, localhost 256-bit token + Origin CSRF guard | `npm run verify-desktop-runtime` (8/8 pass) | **Merged** (`#346`) |
| **5.1.0 (`AO-5B`)** | `@agent-os/local-sandbox` — non-Git snapshot diff/apply/1-click undo, OS-native confinement (Seatbelt/bwrap/Job Object), credential-free egress proxy, Tier 2 strict containers | `npm run verify-local-sandbox` (9/9 pass) | **Merged** (`#347`) |
| **5.2.0 (`AO-5C`)** | `apps/desktop/` Tauri v2 shell, OS Keychain (`keyring` v3) + AES-256-GCM vault, native tray, `agent-os://` deep links & System Browser wallet/passkey handoff | `npm run verify-desktop-shell` (3/3 pass) + `.github/workflows/verify-desktop-rust.yml` (`cargo test` green on Ubuntu & Windows) | **Merged** (`#348`) |
| **5.3.0 (`AO-5D`)** | 3-step non-developer onboarding wizard, Workspace Mode vs. Developer Mode toggle, visual Local Sandbox Diff / 1-Click Undo drawer, drag-and-drop Knowledge import, MCP config preview | `npm run verify-ui` (17/17 pass) | **Merged** (`#349`) |
| **5.4.0 (`AO-5E`)** | `.github/workflows/release-desktop.yml` (Win/Mac arm64+x64/Linux), `generate-desktop-release-manifests.mjs` (SHA256SUMS, Homebrew Cask, Winget, Scoop, Ed25519 `latest.json`), SLSA attestation, `/api/desktop/update-check` | `npm run verify-desktop-packaging` (4/4 pass) | **Merged** (`#350`) |
| **5.5.0 (`AO-5F`)** | Automated red-team security suite (path traversal, symlink escape, env secret isolation, localhost CSRF `403`, unauth `401`, wallet replay `401`), OS-aware Website Download Hub | `npm run verify-local-sandbox-security` (6/6 pass) + `npm run verify-launch` | **Delivered** |

## Clean-VM Rehearsal Checklist (Execute on First Tagged Desktop Release `v1.3.0`)

Before announcing public desktop installers to non-developers, trigger `.github/workflows/release-desktop.yml` on tag `v1.3.0` and record clean-VM runs (zero Node.js, npm, or Git pre-installed):

- [ ] **Windows 11 x64 clean VM:** Install `AgentOS_1.3.0_x64.msi` (or `winget install RonniKC.AgentOSProtocol`), confirm tray launch, complete 3-step onboarding wizard (OS Keychain key save), create non-Git folder snapshot, apply diff, run 1-click Undo, uninstall cleanly.
- [ ] **macOS Sequoia Apple Silicon clean VM:** Install via `brew tap ronnikc/agent-os && brew install --cask agent-os --no-quarantine` AND test browser-downloaded `.dmg` 2-step Privacy & Security flow; verify Seatbelt sandbox blocks `~/.ssh` read; verify Concordium Wallet System Browser handoff + `agent-os://` focus return.
- [ ] **Ubuntu 24.04 x64 clean VM:** Run `AgentOS_1.3.0_amd64.AppImage` and `.deb`, verify `bwrap` Tier 1 sandbox detection, verify encrypted vault / Secret Service key save, verify zero warnings on install.
