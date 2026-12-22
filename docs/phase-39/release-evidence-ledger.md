<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 39 | Release Evidence Ledger (`v6.2.0` Target)

[Phase overview](README.md) · [Execution Order](execution.md) · [Acceptance & Testing](acceptance-and-testing.md) · [Permanent UX Standard](../ux-standard.md)

**Target Release:** `v6.2.0` (Planning PR only — STOP before implementation, version bump, deployment, or public announcement)  
**Reviewed `main` Baseline:** `b0ab0f97`  
**Interactive Design Reference:** `Agent_OS_6.2.0_Hosted_Experience_Lab.html` (explored in clean browser: 22 screenshots archived covering Desktop/Mobile Lobby, Guest/Member/Owner Panel roles, all 7 connection/recovery scenarios, and 5-chapter Presenter Mode)  
**Draft PR #647 Status:** Frozen / untouched  
**License:** Apache-2.0

## 1. Evidence Status Taxonomy

`planned` · `simulated` · `ci_verified` · `deployed_verified` · `independently_reviewed` · `blocked` · `owner_deferred`

## 2. Priority 1 Pre-Requisite & Sprint Ledger

| Item / Sprint | Deliverable | PR / Commit | Status | Evidence Level | Verification Suites / Notes |
|---|---|---|---|---|---|
| **Priority 1** | Hosted `/panel` entry canonicalization, nested asset fix & startup recovery | PR `#754` (`b0ab0f97`) | Merged on `main` | `ci_verified` (7/7 CI + local clean browser) | `verify-hosted-panel-parity`; public origin post-deploy check (`https://lobby.agent-os-protocol.com/panel` & `/panel/`) is `pending_owner` deployment |
| **UX Std** | Permanent UX Standard & Phase 38 `J01`–`J08` acceptance matrix | PR `#755` (`c14bf2c1`) | Open (CI running) | `planned` → `ci_verified` | Adds `docs/ux-standard.md`, `.github/PULL_REQUEST_TEMPLATE.md`, `J01`–`J08` |
| **Plan** | Phase 39 (`v6.2.0`) formal planning suite | `docs/phase-39-plan` | Open for review | `ci_verified` (docs lint) | `lint-sprint-spec.sh`, `verify-launch`, 22 prototype exploration screenshots |
| `39.0.0` | Establish the baseline | — | `planned` | `planned` | Full public/role inventory, timings, annotated before-views, design review sign-off |
| `39.0.1` | Make startup trustworthy | — | `planned` | `planned` | `verify-phase39-startup-recovery` (6 polling scenarios, `<=10s` stall recovery, zero-for-unknown fix) |
| `39.0.2` | Redesign the public Lobby for observation | — | `planned` | `planned` | 2×2 Lobby layout, separated telemetry, readable timeline |
| `39.0.3` | Redesign the Panel by role | — | `planned` | `planned` | `verify-phase39-role-rbac` (Guest/Member/Owner/Admin server-side enforcement + zero guest wallet warning) |
| `39.0.4` | Simplify navigation & day-to-day work | — | `planned` | `planned` | Deep links, return paths, responsive/a11y fix, `/panel/?legacy=1` preserved |
| `39.0.5` | Build a meeting-ready demonstration | — | `planned` | `planned` | `verify-phase39-presenter-and-nav` (`<60s` guest demo, 5-chapter Presenter Mode, explicit replay) |
| `39.0.6` | Verify and monitor | — | `planned` | `planned` | `verify-phase39-post-deploy-probe` on `/panel`, `/panel/`, public Lobby `/` |

## 3. Release Gates (`v6.2.0`)

| Gate | Status | Condition |
|---|---|---|
| **Gate 1: Planning PR Review** | `pending` | Owner review of `docs/phase-39-plan` before starting `39.0.0` implementation |
| **Gate 2: Independent UX Review vs. Experience Lab** | `not_started` | Independent comparison of implemented Lobby, Panel roles, recovery states, and Presenter Mode against `Agent_OS_6.2.0_Hosted_Experience_Lab.html` |
| **Gate 3: Post-Deploy Browser Check & Release Authorization** | `held` | Clean-browser verification of public `/panel`, `/panel/`, and Lobby `/` plus explicit owner sign-off |
