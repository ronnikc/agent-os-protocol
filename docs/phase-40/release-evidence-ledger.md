<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 40 | Release Evidence Ledger (`v6.3.0` Target)

[Phase overview](README.md) · [Execution Order](execution.md) · [Installed Acceptance Matrix](installed-acceptance-matrix.md) · [Legacy Deletion Register](legacy-deletion-register.md)

**Target Release:** `v6.3.0` (Planning PR only — STOP for owner review before implementing `6.3.0`, switching default desktop entry, versioning, or publishing)  
**Reviewed `main` Baseline:** `b0ab0f97` · **Current Tag:** `v6.0.0`  
**Interactive Design Reference:** `Agent_OS_6.3.0_Desktop_Experience_Lab.html` (explored in desktop browser: 60 screenshots archived across 7 guide journeys, 11 sidebar pages, Windows/macOS/Linux OS profiles, `1280×900`, `1366×768`, `960×640`)  
**Draft PR #647 Status:** Frozen / untouched  
**License:** Apache-2.0

## 1. Status Taxonomy

`planned` · `simulated` · `ci_verified` · `installed_verified` · `blocked` · `owner_deferred`

## 2. Sprint Tracking Table

| Sprint | Deliverable | PR / Commit | Status | Evidence Level | Notes |
|---|---|---|---|---|---|
| **Plan** | Phase 40 (`v6.3.0`) formal planning suite | `docs/phase-40-plan` | Open for review | `ci_verified` (docs lint) | `10/10` sprint specs linted; 60 prototype exploration screenshots archived |
| `40.0.0` | Baseline & design review | — | `planned` | `planned` | Installer captures, route/action inventory, clickable design sign-off |
| `40.0.1` | Startup, migration & rollback | — | `planned` | `planned` | `10s` stall help, `DESK-03` repair, disposable upgrade rehearsal |
| `40.0.2` | Home & navigation (Checkpoint A) | — | `planned` | `planned` | 11 workspaces, `Ctrl/Cmd+K`, themes, expert start preference |
| `40.0.3` | Device & model selection | — | `planned` | `planned` | Verified capability vs hardware probe; shared memory honesty; BYO model |
| `40.0.4` | My Agents, Teams & Work | — | `planned` | `planned` | Custom job, scoped permissions, takeover/stop, restart reopen |
| `40.0.5` | Learning Studio (Checkpoint B) | — | `planned` | `planned` | Learning off default, memory vs weights, A/B/C/D + blind repeat + rollback |
| `40.0.6` | My Services & Marketplace | — | `planned` | `planned` | Blank draft, revision-bound trial, private default, two-device revocation |
| `40.0.7` | Wallet, approvals & native controls | — | `planned` | `planned` | Reuses `6.1.0` wallet-only; Win tray / macOS menu bar / Linux status & window |
| `40.0.8` | Presentation & advanced workflows (Checkpoint C) | — | `planned` | `planned` | 60s canary-free Presenter + full expert parity (Worktree/MCP/PTY/Diagnostics) |
| `40.0.9` | Installed acceptance, Cutover PR, Deletion PR & release review | — | `planned` | `planned` | Separate cutover & deletion PRs; independent review + fix sprint |

## 3. Installed Acceptance & Platform Matrix (`D01`–`D14` / `W01`–`W15`)

| Package | Scope | Automated / CI Status | Installed / Physical Status | Platform Coverage Required |
|---|---|---|---|---|
| `D01` | Fresh install `<=90s` sample & `>=9/10` unassisted | `planned` | `planned` (human pilot) | Win (`msi`/`nsis`), macOS (Apple Silicon + Intel), Linux (`AppImage`/`.deb`) |
| `D02` / `W01` | Runtime unavailable `<=10s` recovery & offline reopen | `planned` | `owner_deferred` (`W01`) / `planned` | Win, macOS, Linux |
| `D03` / `W02` | Honest device eligibility & real local model | `planned` | `owner_deferred` (`W02` Ryzen AI Max+ 64 GB) | Win 64 GB unified, Apple Silicon, Intel macOS, Linux w/ & w/o GPU |
| `D04` / `W03` | Named agent, scoped perms, custom job, takeover/restart | `planned` | `owner_deferred` (`W03`) | Win, macOS, Linux |
| `D05` / `W04`–`W06` | Learning off default, memory-only vs weights, exclusions | `planned` | `owner_deferred` (`W04`–`W06`) | Win, macOS, Linux |
| `D06` / `W07`–`W12` | Training route, paired compute, low-mem fallback, A/B/C/D, rollback | `planned` | `owner_deferred` (`W07`–`W12`) | Win 64 GB unified + low-memory Linux host |
| `D07` / `W13` | Blank custom service, revision-bound trial, private activation | `planned` | `owner_deferred` (`W13`) | Win, macOS, Linux |
| `D08` / `W14` | Two-device authorized private invocation & revocation | `planned` | `pending_owner` (separate two-device run) | 2 physical devices |
| `D09` | `6.1.0` wallet-only locked start, approval lifecycle, recovery | `planned` | `planned` | Win, macOS, Linux |
| `D10` | OS native tray / menu bar / Linux formats & window fallback | `planned` | `planned` | Win, macOS, Linux (`AppImage` & `.deb`) |
| `D11` | `<60s` Presenter Mode, private canary exclusion, keyboard/AT | `planned` | `planned` | Win, macOS, Linux |
| `D12` | `960×640`, `1366×768`, `1920×1080`, `125/150/200%` DPI, Light/Dark, AT | `planned` | `planned` (human AT separate) | Win, macOS, Linux |
| `D13` / `W15` | Upgrade from `6.2.x`, `6.0.0`, and `5.6.0` + interrupted recovery | `planned` | `pending_owner` (`W15`) | Disposable snapshots on Win, macOS, Linux |
| `D14` | Cutover comparison, legacy removal proof & modern-only repair | `planned` | `planned` | Packaged builds + hosted verification (`6.4.0` gate) |

## 4. Signing, Notarization & Auto-Updater Disclosures

| Artifact / Capability | Status | Honest Disclosure |
|---|---|---|
| Windows Authenticode signing (`msi`/`nsis`) | `pending_owner` | Unsigned until EV/OV cert provisioned; SHA-256 checksums verify integrity only, never signing. |
| macOS Developer ID signing & notarization (`app`/`dmg`) | `pending_owner` | Ad-hoc signed only until Apple Developer enrollment & notary credentials provisioned. |
| Tauri Ed25519 signed auto-updater | `pending_owner` | Disabled/unsigned until Ed25519 updater keypair provisioned; never advertise verified auto-updates prematurely. |
| Linux `AppImage` & `.deb` integrity | `planned` | Published with SHA-256 checksums and reproducible build metadata. |
