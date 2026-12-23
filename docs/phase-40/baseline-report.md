<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 40 | Desktop Baseline & Zero-Orphan Design Review (`Sprint 40.0.0`)

- **Measured Baseline Commit:** `63cb010d` (`v6.2.0`, includes Phase 38 `#759`–`#765` and Phase 39 `#766`–`#770`)
- **Interactive Reference:** `Agent_OS_6.3.0_Desktop_Experience_Lab.html` (excluded from production bundles; zero lab controls or simulated scores shipped)
- **Governing Docs:** [Phase 40 README](README.md) · [Architecture](architecture.md) · [Capability Migration Map](capability-migration-map.md) · [Legacy Deletion Register](legacy-deletion-register.md) · [Rollback Plan](rollback-plan.md)

---

## 1. Observed Baseline Findings vs. Hypotheses

| Area | Direct Observation on `v6.2.0` (`63cb010d`) | Phase 40 Remediation Target |
|---|---|---|
| **Desktop Boot (`apps/desktop/src/{index.html,bootstrap.js}`)** | Confirmed: displays `"Starting local runtime & sandbox engine…"`, polls `get_sidecar_info` every `300ms` indefinitely with no `<= 10s` stall watchdog, no retry/repair button, and redirects unconditionally to classic Panel `/`. | Sprint `40.0.1`: Staged boot controller (`first_install`, `upgrade`, `returning`, `offline`, `delayed`, `failed`, `repair`), `<= 10s` actionable `DESK-03` self-contained repair UI, single-instance sidecar retry guard. |
| **Desktop Sidecar (`apps/desktop/src-tauri/src/{sidecar.rs,lib.rs}`)** | Confirmed: `spawn_sidecar` has no duplicate-spawn mutex guard for repeated retries; no migration status, snapshot restore, or sanitized diagnostics export IPC commands. | Sprint `40.0.1`: Single-instance spawn lock (`retry_sidecar_once`), `get_migration_status`, `restore_profile_snapshot`, `export_sanitized_diagnostics`, `get_desktop_platform_info`. |
| **Workbench Entry (`apps/workbench-ui/src/App.tsx`)** | Confirmed: opens directly on `section = 'threads'` (developer worktree view), exposes 11 developer sections plus 6 `LEGACY_SHORTCUTS` (`agents`, `lobby`, `tasks`, `requests`, `memory`, `identity`) pointing back to `/?legacy=1`. | Sprint `40.0.2`: Unified 4-group, 11-workspace desktop shell (`Home`, `My Agents`, `Teams`, `Work`, `Learning Studio`, `My Services`, `Marketplace`, `Wallet`, `Approvals`, `Advanced`, `Settings`), 6-step First Launch Wizard, offline sample task, returning Home summary, `Ctrl/Cmd+K`, and removal of all 6 `LEGACY_SHORTCUTS` (`DEL-03`). |
| **Desktop Bundle (`apps/desktop/src-tauri/tauri.conf.json`)** | Confirmed: enforces strict `script-src 'self' http://127.0.0.1:*;`, `960×640` floor, targets `msi`/`nsis`/`app`/`dmg`/`appimage`/`deb`, and currently bundles `"../../../agent-os-panel/": "agent-os-panel/"`. | Sprint `40.0.9`: Separate Cutover PR A (switch default `/` to unified shell) and Desktop Legacy Deletion PR B (remove `agent-os-panel/` bundle resource `DEL-02` and local `/?legacy=1` serving `DEL-04`). Hosted `/panel/?legacy=1` stays until Phase 41 (`v6.4.0`, `DEL-07`/`DEL-08`). |
| **Hardware & Learning UX (`ForgeStudio.tsx`, `SwarmFeast.tsx`)** | Confirmed: hardware probe and Forge training capabilities exist, but unified/shared memory is not explicitly labeled as counted once, hardware detection is not split visually from verified runtime capability, and fresh-profile learning-off + memory-vs-weights isolation need prominent dedicated controls. | Sprints `40.0.3`–`40.0.5`: Dedicated `DeviceAndModelView`, scoped `MyAgentsView`/`TeamsView`/`WorkView`, and `LearningStudioView` with explicit `Learning: Off` default, immutable baseline weights hash verification, A/B/C/D blind-repeat gates, and one-click rollback. |
| **Desktop Wallet & Approvals (`wallet_mode.rs`, `approval_window.rs`, `tray.rs`)** | Confirmed: Phase 38 (`v6.1.0`) delivered `--wallet-only`, OS Keychain integration, single-operation `DeviceAuthState`, private `ApprovalWindowState` (`NOTIFICATION_CANNOT_SIGN`), and `setup_wallet_tray`. | Sprint `40.0.7`: Strictly reuse Phase 38 vault, Keychain, private approval review window, and Shared Orders recovery inside unified `Wallet` & `Approvals` views with OS-specific tray / menu bar / Linux trayless ordinary-window fallback (`0` duplicate vaults or queues). |
| **Legacy Test Harnesses (`agent-os-panel/x401-test.html`, `x402-merchant.html`)** | Confirmed: developer-only test harness pages inside `agent-os-panel/`. | **Explicit Retirement Decision (`DEL-05`):** Exclude from desktop shipping bundles in Sprint `40.0.9` Deletion PR; automated commerce tests (`verify-phase35`, `verify-phase38`) and `/services/` preview cover all verification needs with zero user workflow lost. |

---

## 2. Zero-Orphan Capability Migration Sign-Off

Every section in `apps/workbench-ui/src/App.tsx` (11 sections + 6 `LEGACY_SHORTCUTS`) and every tab in `agent-os-panel/tabs/` (27 modules) is mapped to a concrete destination in [capability-migration-map.md](capability-migration-map.md) with zero orphaned workflows.

## 3. Baseline Timing & Accessibility Notes

- **Automated baseline (`verify-phase37-workbench-packaging`, `verify-desktop-shell`, `verify-ui`):** All passing on `v6.2.0` (`63cb010d`).
- **Separate owner/human gates preserved honestly:** Moderated human first-launch comprehension pilot (`D01`), physical human assistive-technology checks (`D12`), physical Windows Ryzen AI Max+ / Radeon 8060S / 64 GB laptop runs (`W01`–`W13`), two-device run (`W14`), and signed installer checks remain tracked separately in [release-evidence-ledger.md](release-evidence-ledger.md).
