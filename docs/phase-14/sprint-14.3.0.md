<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 14.3.0 — Always-On Background Agents, Event Triggers & Desktop Tray Daemon (`AO-14D`)

## Goal
Turn scheduled automations into reliable, crash-safe, always-on background agents integrated with the Tauri Desktop system tray daemon, enforcing verifier gates, spend caps, and native OS notification handoffs for human approvals.

## Deliverables
1. **Persistent Background Agent Runner (`packages/lobby-server/src/background-runner.ts`):**
   - Supports 4 trigger types: `cron`, `fs_watch` (workspace-scoped, debounced), `webhook_event` (signed ingress), and `inbox_request`.
   - Persists job definitions, rate-limit windows, and execution checkpoints in SQLite WAL (`background_jobs`, `background_runs`) with crash-safe resume across sleep/restarts.
   - Enforces mandatory `maxToolTurns`, `spendCapUsd`, `allowedTools`, and `TaskVerifierContract`; pauses cleanly in `awaiting_signature` whenever an action requires human approval.
2. **Desktop System Tray Daemon & Native OS Notifications (`apps/desktop/src-tauri/src/tray.rs`, `lib.rs`):**
   - Add tray menu controls: **Background Agents: Active / Pause All** (instant kill switch), **Pending Approvals (N)**, and **Launch Minimized at Login** (`tauri-plugin-autostart`).
   - Emit native OS notifications via `tauri-plugin-notification` when a background job completes verified work or pauses for approval — clicking opens the Desktop window directly to the in-app Signing Modal.
3. **Background Agents Panel Controls (`agent-os-panel/tabs/scheduled.js`):**
   - Live run history, checkpoint status, spend meter per job, verifier verdict badges, and 1-click pause/resume/kill switch.
4. **Verification (`agent-os/scripts/verify-background-agents.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves cron/event trigger execution, crash-safe WAL resume, spend-cap hard stop, verifier-gated completion, pause-all kill switch, and Rust `tray.rs` unit tests (`rust-check` Ubuntu + Windows).
