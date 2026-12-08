<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 15.4.0 — Rootless Cross-Platform OS Process Sandbox Tier (`AO-15E`)

## Goal
Provide an opt-in physical OS-level process confinement tier (`os-native` / `os-native-strict`) across macOS, Windows, and Linux — strictly **rootless** (zero privileged daemon required) — complementing `LocalSnapshotSandbox` and Docker/Podman without compromising zero-CLI consumer installs.

## Deliverables
1. **Cross-Platform Rootless Sandbox Driver (`packages/adapters/src/os-process-sandbox.ts`, `apps/desktop/src-tauri/src/`):**
   - **macOS:** Generates per-invocation Seatbelt (`sandbox-exec`) profile granting read/write strictly inside the active workspace root + scoped temp dir, denying `~/.ssh`, `~/.aws`, Keychain, and local Concordium vaults, and toggling network access per mandate.
   - **Windows:** Wraps child tool processes in a Win32 Job Object (`KILL_ON_JOB_CLOSE`, memory/process limits) + Restricted Token / sanitized environment so spawned tools cannot escape resource bounds or survive parent exit.
   - **Linux:** Wraps child tool processes via rootless `bubblewrap` (`bwrap`) with `--ro-bind` system libs, `--bind` workspace root only, isolated `/tmp`, and optional `--unshare-net`.
2. **Fail-Closed Mode & Diagnostics:**
   - `sandboxTier: 'os-native-strict'` fails closed with actionable OS install guidance whenever the native backend is missing (never silently downgrading to unconfined execution).
   - Surface active isolation tier (`snapshot` | `os-native` | `container`) cleanly in the Ops Cockpit & `agent-os doctor`.
3. **Verification (`agent-os/scripts/verify-os-sandbox.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies Seatbelt profile generation (asserts vault/SSH/AWS deny rules), Linux `bwrap` argv construction (`--unshare-net`, scoped workspace bind), Windows Job Object wrapper & unit tests (`rust-check`), and fail-closed `os-native-strict` missing-backend rejection.
