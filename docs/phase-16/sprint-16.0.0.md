<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 16.0.0 — Live Kernel OS Sandbox Execution & Per-Mandate Egress Allowlist (`AO-16A`)

## Goal
Wire Sprint 15.4's rootless cross-platform OS sandbox plans directly into live tool execution (`LocalWorkspaceToolExecutor` and `BackgroundAgentRunner`) so agent commands actually execute inside OS-confined processes with per-mandate egress domain allowlists and tamper-evident violation logging.

## Deliverables
1. **Live Rootless Process Spawner (`packages/adapters/src/os-process-sandbox.ts`, `packages/adapters/src/local-tools.ts`):**
   - Execute real `sandbox-exec` (macOS) and rootless `bwrap` (Linux) when `sandboxTier` is `os-native` / `os-native-strict` and available.
   - Implement real Win32 Job Object confinement (`CreateJobObjectW` + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` + memory/process caps) in `apps/desktop/src-tauri/src/os_sandbox.rs` (gated with `#[cfg(windows)]` + cross-platform unit tests so Ubuntu & Windows `rust-check` both pass cleanly).
   - Wire `sandboxTier` into `BackgroundAgentRunner` so unattended background jobs run strictly confined.
2. **Per-Mandate Egress Domain Allowlist:**
   - Extend `@agent-os/local-sandbox` egress proxy with per-mandate `allowedDomains` filtering; blocked outbound hosts emit structured `CapabilityRefusalRecord`s (`SANDBOX_EGRESS_DENIED`) into `.agent-os-audit.json`.
3. **Verification (`agent-os/scripts/verify-live-os-sandbox.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Spawns a real confined child command verifying stripped host secrets (`OPENAI_API_KEY`, `CONCORDIUM_SEED`), workspace-scoped execution, fail-closed `os-native-strict` rejection when backend is absent, egress domain blocking emitting a `CapabilityRefusalRecord`, and dual-OS `rust-check` passing Windows Job Object tests.
