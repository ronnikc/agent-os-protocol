<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 40 | Release Evidence Ledger (`v6.3.0` Target)

[Phase overview](README.md) · [Execution Order](execution.md) · [Installed Acceptance Matrix](installed-acceptance-matrix.md) · [Legacy Deletion Register](legacy-deletion-register.md)

- **Target Release:** `v6.3.0` (Owner-authorized release cut prepared after independent review & fix PR `#776` merged at `ac190ef1`; installed acceptance gates `D01`–`D14` and signing disclosures preserved honestly below)
- **Implementation Baseline:** `v6.2.0` (`63cb010d`)
- **Interactive Design Reference:** `Agent_OS_6.3.0_Desktop_Experience_Lab.html` (explored in desktop browser: 60 screenshots archived across 7 guide journeys, 11 sidebar pages, Windows/macOS/Linux OS profiles, `1280×900`, `1366×768`, `960×640`)
- **Draft PR #647 Status:** Frozen / untouched
- **License:** Apache-2.0

## 1. Status Taxonomy

`planned` · `simulated` · `ci_verified` · `installed_verified` · `blocked` · `owner_deferred`

## Independent review of the merged implementation at 869168ae

**Release held.** The earlier sprint table records checks as originally reported. The following findings supersede those claims for release decisions.

| Area | Observed on the merged build | Correction and evidence boundary |
|---|---|---|
| D02, D13 | A warning could be followed by a workspace redirect. Native restore checked only for the presence of a manifest. | Gate initial startup and retries on the profile version. Prepare a verified copy on explicit confirmation. Validate the manifest, payload and isolated recovery directory. Browser checks use mocked native responses. Installed upgrade and rollback remain open. |
| D03–D04 | A job could return the prompt as a deliverable without inference. Cancelled work could restart. The sidebar pause changed React state alone. | A named agent needs a pinned local model or bound Forge generation. Interrupted jobs need an explicit retry. Pausing local jobs persists across reloads. Controlled runner and loopback transport fixtures exercise these paths. |
| D05–D06 | Caller-supplied scores could manufacture weight changes. | Use actual Forge operations for evaluation, promotion and rollback. Preferences require opt-in per job. A synthetic approval or score cannot verify training. |
| D07–D08 | Nonempty input passed a trial without evaluating the service. | Require fresh output and explicit review of the current trial. Service and runner changes invalidate approval. A disposable local test exercises private access and revocation. Physical two-device use remains open. |
| D09–D10 | A fixed demonstration order could appear recovered. Diagnostics displayed a fixed success message. | Only native commands can provide wallet history, private review or diagnostics in the desktop UI. Missing data stays unavailable. Installed bridge, payment recovery and OS controls remain open. |
| D11–D12 | Tab left Presenter and Ctrl+K could open a second dialog. | Chromium verified modal focus, keyboard navigation, safe return and restored focus. All 11 workspaces fit five window sizes from 960×640 to 1920×1080 in both themes. A separate pass used high contrast, large type, reduced motion and reduced CSS viewport sizes. Installed DPI and assistive technology checks remain open. |

The browser run used the compiled Workbench, real desktop job and service route handlers, a disposable profile, controlled inference responses and fixture data for unrelated APIs. It made no external model calls or purchases. Run the Phase 40 verification suite for the automated checks. The execution fixture is called by the services suite.

Before a cut, reconcile the [installed matrix](installed-acceptance-matrix.md) with real candidate evidence. This includes D01–D02 startup and recovery, D03–D06 model and training runs, D07–D10 sharing and native Wallet, D11–D12 accessibility, D13 disposable upgrade and rollback, and D14 packaged comparison. Preserve documented owner deferrals separately. A green workflow alone cannot establish installed acceptance.

## 2. Sprint Tracking Table

| Sprint | Deliverable | PR / Commit | Status | Evidence Level | Notes |
|---|---|---|---|---|---|
| **Plan** | Phase 40 (`v6.3.0`) formal planning suite | `docs/phase-40-plan` | Merged | `ci_verified` (docs lint) | `10/10` sprint specs linted; 60 prototype exploration screenshots archived |
| `40.0.0` | Baseline & design review | PR `#771` (`94102eb8`) | Merged | `ci_verified` | [baseline-report.md](baseline-report.md), measured inventory & verification baseline |
| `40.0.1` | Startup, migration & rollback | PR `#771` (`94102eb8`) | Merged | `ci_verified` | `10s` stall help, `DESK-03` repair, Rust single-instance IPC + 4 tests, disposable `5.6.0`/`6.0.0`/`6.2.x` migration (`verify-phase40-startup-recovery` 5/5) |
| `40.0.2` | Home & navigation (Checkpoint A) | PR `#771` (`94102eb8`) + `#772` (`9f0f6bf8`) | Merged | `ci_verified` | 11 workspaces across 4 groups, `Ctrl/Cmd+K`, Dark/Light WCAG AA themes, canonical brand mark, zero `LEGACY_SHORTCUTS` (`DEL-03`) |
| `40.0.3` | Device & model selection | PR `#772` (`9f0f6bf8`) | Merged | `ci_verified` | Verified capability vs hardware probe; unified/shared memory counted once; BYO model & egress gate (`verify-phase40-device-models` 3/3) |
| `40.0.4` | My Agents, Teams & Work | PR `#772` (`9f0f6bf8`) + `#773` (`5c908441`) | Merged | `ci_verified` | Scoped agents, custom jobs, restart reopen, native Teams & Lobbies, T3-style 2-pane Thread List + Detail workspace, Sprint/Gantt, Scheduled/Loop, Files (`verify-phase40-agents-work` 4/4) |
| `40.0.5` | Learning Studio (Checkpoint B) | PR `#772` (`9f0f6bf8`) + `#773` (`5c908441`) | Merged | `ci_verified` | Learning off default, memory vs weights isolation, A/B/C/D + blind repeat + rollback, plus Living Memory v3/KB, Skills Studio & Forge Studio (`verify-phase40-learning-consent` 3/3) |
| `40.0.6` | My Services & Marketplace | PR `#773` (`5c908441`) | Merged | `ci_verified` | Blank draft, revision-bound trial, private default, two-device revocation, plus Job Service Console, Trials, Labor Market & Local Apps Hub (`verify-phase40-services` 2/2) |
| `40.0.7` | Wallet, approvals & native controls | PR `#773` (`5c908441`) | Merged | `ci_verified` | Reuses `6.1.0` wallet-only authority; Agent Identity & DIDs; Live Requests & Receipts; Win tray / macOS menu bar / Linux status fallback (`verify-phase40-wallet-bridge` 2/2) |
| `40.0.8` | Presentation & advanced workflows (Checkpoint C) | PR `#773` (`5c908441`) | Merged | `ci_verified` | 45s sample Presenter (`0/7` leaks) + full 35/35 zero-orphan expert parity (Worktree/MCP/PTY/UI Assist/Ops Cockpit/Diagnostics) (`verify-phase40-presenter-privacy` 4/4) |
| `40.0.9` | Installed acceptance, Cutover PR A, Deletion PR B & release review | PR `#774` (`7a97a6f4`, Cutover A) + PR `#775` (`869168ae`, Deletion B) | Merged | `ci_verified` | Separate Cutover PR A (`DEL-01`, 9/9 CI green) & Deletion PR B (`DEL-02`–`DEL-06`, `D14`); real Chromium verified (`0` console errors, `0` failed requests, `0 px` overflow); see independent review above |
| **Review** | Independent review & fix sprint (real inference, persistent pause, SHA-256 restore, Presenter focus) | PR `#776` (`ac190ef1`) | Merged | `ci_verified` | Addressed findings from `869168ae` (`desktop_profile.rs`, `desktop-execution.ts`, `verify-phase40-execution.ts`, native-only Wallet/diagnostics, Presenter focus trap across 5 viewports); installed gates `D01`–`D14` remain open |

## 3. Installed Acceptance & Platform Matrix (`D01`–`D14` / `W01`–`W15`)

| Package | Scope | Automated / CI Status | Installed / Physical Status | Platform Coverage Required |
|---|---|---|---|---|
| `D01` | Fresh install `<=90s` sample & `>=9/10` unassisted | `ci_verified` (real Chromium offline sample `0` net calls) | `pending_owner` (moderated human pilot) | Win (`msi`/`nsis`), macOS (Apple Silicon + Intel), Linux (`AppImage`/`.deb`) |
| `D02` / `W01` | Runtime unavailable `<=10s` recovery & offline reopen | `ci_verified` (`verify-phase40-startup-recovery` + Rust unit tests) | `owner_deferred` (`W01`) | Win, macOS, Linux |
| `D03` / `W02` | Honest device eligibility & real local model | `ci_verified` (`verify-phase40-device-models` 3/3) | `owner_deferred` (`W02` Ryzen AI Max+ 64 GB) | Win 64 GB unified, Apple Silicon, Intel macOS, Linux w/ & w/o GPU |
| `D04` / `W03` | Named agent, scoped perms, custom job, takeover/restart | `ci_verified` (`verify-phase40-agents-work` 4/4 + Chromium) | `owner_deferred` (`W03`) | Win, macOS, Linux |
| `D05` / `W04`–`W06` | Learning off default, memory-only vs weights, exclusions | `ci_verified` (`verify-phase40-learning-consent` 3/3) | `owner_deferred` (`W04`–`W06`) | Win, macOS, Linux |
| `D06` / `W07`–`W12` | Training route, paired compute, low-mem fallback, A/B/C/D, rollback | `blocked` (score rejection only, no installed training evidence) | `owner_deferred` (`W07`–`W12`) | Win 64 GB unified + low-memory Linux host |
| `D07` / `W13` | Blank custom service, revision-bound trial, private activation | `simulated` (controlled runner, local route handlers) | `owner_deferred` (`W13`) | Win, macOS, Linux |
| `D08` / `W14` | Two-device authorized private invocation & revocation | `simulated` (controlled runner, local route handlers) | `pending_owner` (separate two-device run) | 2 physical devices |
| `D09` | `6.1.0` wallet-only locked start, approval lifecycle, recovery | `blocked` (fallback and command contracts only) | `pending_owner` | Win, macOS, Linux |
| `D10` | OS native tray / menu bar / Linux formats & window fallback | `blocked` (fallback and command contracts only) | `pending_owner` | Win, macOS, Linux (`AppImage` & `.deb`) |
| `D11` | `<60s` Presenter Mode, private canary exclusion, keyboard/AT | `ci_verified` (`verify-phase40-presenter-privacy` 4/4 + Chromium) | `pending_owner` | Win, macOS, Linux |
| `D12` | `960×640`, `1366×768`, `1920×1080`, `125/150/200%` DPI, Light/Dark, AT | `ci_verified` (Chromium `1280×900`/`1366×768`/`960×640`, Dark + Light WCAG AA, `0 px` overflow) | `pending_owner` (human AT separate) | Win, macOS, Linux |
| `D13` / `W15` | Upgrade from `6.2.x`, `6.0.0`, and `5.6.0` + interrupted recovery | `ci_verified` (`verify-phase40-startup-recovery` 5/5) | `pending_owner` (`W15`) | Disposable snapshots on Win, macOS, Linux |
| `D14` | Cutover comparison, legacy removal proof & modern-only repair | `ci_verified` (`verify-phase40-packaging-and-deletion` 4/4 + Chromium `/?legacy=1`) | `pending_owner` (packaged installers) | Packaged builds + hosted verification (`6.4.0` gate preserved) |

## 4. Signing, Notarization & Auto-Updater Disclosures

| Artifact / Capability | Status | Honest Disclosure |
|---|---|---|
| Windows Authenticode signing (`msi`/`nsis`) | `pending_owner` | Unsigned until EV/OV cert provisioned; SHA-256 checksums verify integrity only, never signing. |
| macOS Developer ID signing & notarization (`app`/`dmg`) | `pending_owner` | Ad-hoc signed only until Apple Developer enrollment & notary credentials provisioned. |
| Tauri Ed25519 signed auto-updater | `pending_owner` | Disabled/unsigned until Ed25519 updater keypair provisioned; never advertise verified auto-updates prematurely. |
| Linux `AppImage` & `.deb` integrity | `planned` | Published with SHA-256 checksums and reproducible build metadata at release cut. |
