<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 12.4.0 — Truly Self-Contained Desktop Installers with Bundled Node.js 22 Runtime (`AO-12E`)

## Goal
Bundle a pinned, SHA-256-verified Node.js 22 runtime inside the Windows, macOS (arm64 + x64), and Linux Tauri v2 installers so a brand-new user can double-click the installer on a clean machine and run the full Agent OS Desktop app — including Local Lobby, Embedded Concordium Wallet, Passkeys, and Local LLM connector — with **zero** Node.js, Chrome, or CLI pre-installed.

## Deliverables
1. **Checksum-Verified Node.js 22 Bundler (`scripts/fetch-bundled-node.mjs`):**
   - Downloads pinned Node.js `v22.19.0` archive for the active build target (`win-x64`, `darwin-arm64`, `darwin-x64`, `linux-x64`).
   - Verifies the archive SHA-256 digest against the official `SHASUMS256.txt` manifest (fails closed on mismatch).
   - Extracts only the `node` / `node.exe` binary into `apps/desktop/src-tauri/binaries/node-<target-triple>[.exe]`.
2. **Tauri v2 Sidecar Runtime Resolution (`apps/desktop/src-tauri/src/sidecar.rs` & `lib.rs`, `tauri.conf.json`):**
   - Register `binaries/node` in `tauri.conf.json` (`bundle.externalBin`).
   - Update `resolve_node_binary()` precedence: `AGENT_OS_NODE_BIN` env override → bundled Tauri sidecar binary next to executable → system `node` fallback for local dev.
   - Emit clear startup telemetry showing whether the bundled or system Node runtime is active.
3. **CI & Release Workflow Updates (`.github/workflows/release-desktop.yml`, `.github/workflows/verify-desktop-rust.yml`):**
   - Run `node scripts/fetch-bundled-node.mjs --target <triple>` prior to `tauri build` so all 4 OS installers ship self-contained with SLSA build provenance.
4. **Verification:** Upgrade `agent-os/scripts/verify-desktop-runtime.ts` and `verify-desktop-packaging.ts` to assert bundled Node binary resolution, SHA-256 verification fail-closed checks, and `tauri.conf.json` `externalBin` config, plus dual-OS `rust-check` (`ubuntu-latest` + `windows-latest`).
