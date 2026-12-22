<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 40.0.7 | Wallet, Approvals and Native Controls (`v6.3.0`)

[Phase overview](README.md) · [Prev: Sprint 40.0.6](sprint-40.0.6.md) · [Next: Sprint 40.0.8](sprint-40.0.8.md)

## 1. Goal & User Story

Integrate the Phase 38 (`6.1.0`) wallet-only mode, private approval review window, and shared Orders recovery directly into the unified desktop experience — with **zero second vault, signing path, or approval queue** — and deliver rock-solid OS-native controls across Windows (System Tray), macOS (Menu Bar), and Linux (Status Menu + ordinary window fallback when no tray is present).

**User Story:** As a desktop owner, I want my wallet locked by default with one clear place to review approvals, native tray/menu bar controls that accurately explain what continues when I close a window, and guaranteed protection against duplicate charges or deep-link signing.

## 2. Owner, Dependencies & Agent Assignment

- **Responsible Owner:** Wallet & Tauri Native Lead
- **Dependencies:** Phase 38 Sprints `38.0.7`–`38.0.9` (Orders recovery, `--wallet-only`, private approval window, OS Keychain), Sprint `40.0.6`.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Tauri Native / Rust Lead** | Windows tray, macOS menu bar (`Cmd+W`/`Cmd+Q`), Linux `AppImage`/`.deb` status menu & trayless ordinary-window fallback, autostart default OFF |
| **Wallet Security Lead** | Reuse `6.1.0` wallet-only & Orders recovery; deep-link review-only parsing; single-focus pending approval; zero second vault |
| **Accessibility Specialist** | Keyboard trayless parity, high-contrast lock/pause indicators, approval review screen-reader announcements |

## 3. Affected Paths, States & Technical Requirements

- **Affected paths:** `apps/desktop/src-tauri/src/{tray.rs,keychain.rs,lib.rs}`, `apps/workbench-ui/src/views/{WalletView.tsx,ApprovalsView.tsx}`, `agent-os/scripts/verify-phase40-wallet-bridge.ts`.
- **States & copy:** Distinguish `Locked`, `Paused`, `Disconnected`, `Browse only · $0`, and `Authorized (single operation)`; *"Unlocking grants no spend."* Close-window confirmation explains clearly what continues running; `Quit` respects in-flight work; `"Launch at login is off by default."`; Linux trayless note (`"If the desktop has no status menu, use the same actions from Settings."`).
- **C.1 API Contract Trace:** Reuses Phase 38 Tauri IPC & local wallet/approval endpoints (`wallet_status`, `wallet_unlock`, `wallet_pause_all`, `approvals_list`, `approvals_decide_once`, `orders_reconcile`); deep links (`agent-os://...`) parse into read-only review route only.
- **C.2 Form Completeness Gate:** Approval decision dialogs display actor, action, destination, audience, duration, maximum cost including fees, and safe `Decline`/`Cancel`, forcing fresh confirmation on term change and disabling buttons while deciding (`disabled={saving}`).
- **Pagination unwrap (R-23):** Unwrap pending approvals and order/receipt history defensively (`res?.items ?? res?.data ?? []`).
- **Error parsing pattern:** Parse expired requests, changed terms, interrupted delivery, or keychain errors (`err?.response?.data?.error || error.message`) into plain-language recovery guidance with zero blind retry.
- **Button loading state pattern:** `Unlock`, `Approve once`, `Decline`, `Pause all work`, `Check original order`, and `Quit` enforce `disabled={loading}` while pending.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Every tray/menu action is 100% reachable via keyboard inside the ordinary desktop window (mandatory for trayless Linux & keyboard-only users); pending request focuses window once without stealing focus repeatedly.

## 4. Tests, Evidence & Rollback

- **Tests & Evidence:** `cargo test` (`apps/desktop/src-tauri`) + `verify-phase40-wallet-bridge` covering locked startup, deep-link non-execution, unlock non-spend, cancel/expiry/changed-terms, interrupted-delivery recovery, and OS close/quit behavior (`D09`, `D10`). Physical per-OS checks logged separately.
- **Rollback:** Wallet state remains isolated in `6.1.0` vault format; disabling desktop UI integration leaves vault untouched and locked.

## 5. Exclusions (Out of Scope)

| Item | Classification | Action |
|---|---|---|
| Creating a second desktop-only vault or approval queue | Scope boundary | Explicitly forbidden (strict `6.1.0` reuse) |
| Enabling autostart at login by default | Scope boundary | Explicitly forbidden (opt-in only) |
| Live Mainnet transactions | Scope boundary | Controlled fixtures only unless separately authorized |

## 6. Exit Criteria

1. Zero second vault, signing path, or approval queue; `6.1.0` wallet-only mode and Orders recovery integrated cleanly (`D09`).
2. Deep links and unlock grant zero spend; cancel, expiry, changed terms, and interrupted delivery recover with zero duplicate charge.
3. Windows tray/DPI, macOS menu bar/`Cmd+W`/`Cmd+Q`, and Linux `AppImage`/`.deb` status menu + trayless ordinary window fallback verified (`D10`).
