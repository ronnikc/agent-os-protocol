<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 39 | Release Evidence Ledger (`v6.2.0` Target)

[Phase overview](README.md) · [Execution Order](execution.md) · [Acceptance & Testing](acceptance-and-testing.md) · [Permanent UX Standard](../ux-standard.md)

- **Target Release:** `v6.2.0` (Implementation complete on `6.1.0` frozen version — STOP before `v6.2.0` version bump, tag, publication, or announcement)
- **Implementation Baseline:** `v6.1.0` (`8dfc9e56`, includes Phase 38 `#752`–`#765` and Priority 1 PR `#754`)
- **Interactive Design Reference:** `Agent_OS_6.2.0_Hosted_Experience_Lab.html` (22 archived exploration screenshots covering Desktop/Mobile Lobby, Guest/Member/Owner Panel roles, all 7 connection/recovery scenarios, and 5-chapter Presenter Mode)
- **Draft PR #647 Status:** Frozen / untouched
- **License:** Apache-2.0

## 1. Evidence Status Taxonomy

`planned` · `simulated` · `ci_verified` · `deployed_verified` · `independently_reviewed` · `blocked` · `owner_deferred`

## 2. Priority 1 Pre-Requisite & Sprint Ledger

| Item / Sprint | Deliverable | PR / Branch | Status | Evidence Level | Verification Suites / Notes |
|---|---|---|---|---|---|
| **Priority 1** | Hosted `/panel` entry canonicalization, nested asset fix & startup recovery | PR `#754` (`b0ab0f97`) | Merged | `deployed_verified` | `verify-hosted-panel-parity`, live `/panel` `308` & `/panel/` verified |
| **UX Std** | Permanent UX Standard & `J01`–`J08` acceptance matrix | PR `#755` (`8f9e357f`) | Merged | `ci_verified` | `docs/ux-standard.md`, `.github/PULL_REQUEST_TEMPLATE.md` |
| **Plan** | Phase 39 (`v6.2.0`) formal planning suite | PR `#756` (`4ca78568`) | Merged | `ci_verified` | `lint-sprint-spec.sh`, `verify-launch`, `Check_Alignment.py` |
| `39.0.0` | Establish the baseline | PR `#766` (`836115a7`) | Merged | `ci_verified` | [baseline-report.md](baseline-report.md): 6-role inventory, entry audit, 6 polling failure root causes |
| `39.0.1` | Make startup trustworthy | PR `#766` (`836115a7`) | Merged | `ci_verified` | `verify-phase39-startup-recovery` (6/6 polling scenarios, `<=10s` stall watchdog, zero-for-unknown, draft preservation) |
| `39.0.2` | Redesign the public Lobby for observation | PR `#766` (`836115a7`) | Merged | `ci_verified` | Zero-CDN 2×2 observation grid, separated telemetry, AccessibleModal Lobby directory & Featured Task, human-readable timeline |
| `39.0.3` | Redesign the Panel by role | PR `#767` (`e694d48c`) | Merged | `ci_verified` | `verify-phase39-role-rbac` (6-role `/session/capabilities`, server-side `401`/`403` enforcement, 4/5/8 hosted tabs, zero guest wallet warning) |
| `39.0.4` | Simplify navigation & day-to-day work | PR `#767` (`e694d48c`) | Merged | `ci_verified` | Safe same-origin deep links, hosted vs local capability labels, `<details>` raw JSON, `/panel/?legacy=1` preserved, `verify-phase37-panel-csp-xss` (7/7) |
| `39.0.5` | Build a meeting-ready demonstration | `feat/phase-39-presenter-probe-handover-5-6` | Implemented | `ci_verified` | `verify-phase39-presenter-and-nav` (5-chapter Presenter Mode, 0/7 private canary leaks, zero silent substitution, explicit `• SAMPLE REPLAY`, keyboard & reduced motion) |
| `39.0.6` | Verify and monitor | `feat/phase-39-presenter-probe-handover-5-6` | Implemented | `ci_verified` | `verify-phase39-post-deploy-probe` (14/14 checks independent of `/health`), real Chromium desktop/mobile check, [codex-handover.md](codex-handover.md) |

## 3. Release Gates (`v6.2.0`)

| Gate | Status | Condition |
|---|---|---|
| **Gate 1: Planning PR Review** | `completed` | PR `#756` merged on `main` |
| **Gate 2: Independent UX Review vs. Experience Lab** | `ready_for_review` | Astra / Codex independent comparison of implemented Lobby, Panel roles, recovery states, and Presenter Mode against `Agent_OS_6.2.0_Hosted_Experience_Lab.html` |
| **Gate 3: Post-Deploy Browser Check & Release Authorization** | `held` | Strictly halted — requires Gate 2 completion, fix sprint, live probe, and explicit owner sign-off before `v6.2.0` bump/publish |
