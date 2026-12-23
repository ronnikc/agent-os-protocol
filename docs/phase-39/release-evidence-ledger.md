<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 39 | Release Evidence Ledger (`v6.2.0` Target)

[Phase overview](README.md) · [Execution Order](execution.md) · [Acceptance & Testing](acceptance-and-testing.md) · [Permanent UX Standard](../ux-standard.md)

- **Target Release:** `v6.2.0` (Release PR cutting `v6.2.0` after independent review `#769` merged at `61abf9a0`, live deployment `51194579725`, and 14/14 live post-deploy probe)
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
| `39.0.5` | Build a meeting-ready demonstration | PR `#768` (`542fcbf8`) + `#769` (`61abf9a0`) | Merged | `deployed_verified` | `verify-phase39-presenter-and-nav` (5-chapter Presenter Mode, 0/7 private canary leaks, zero silent substitution, explicit `• SAMPLE REPLAY`, keyboard & reduced motion) |
| `39.0.6` | Verify and monitor | PR `#768` (`542fcbf8`) + `#769` (`61abf9a0`) | Merged | `deployed_verified` | `verify-phase39-post-deploy-probe` (14/14 live checks on `https://lobby.agent-os-protocol.com` at `61abf9a0`), real Chromium desktop/mobile review, [codex-handover.md](codex-handover.md) |

## 3. Release Gates (`v6.2.0`)

| Gate | Status | Condition |
|---|---|---|
| **Gate 1: Planning PR Review** | `completed` | PR `#756` merged on `main` |
| **Gate 2: Independent UX Review vs. Experience Lab** | `independently_reviewed` | Astra / Codex independent comparison & fix PR `#769` (`61abf9a0`) merged green (99 Chromium checks across 54 layout states) |
| **Gate 3: Post-Deploy Browser Check & Release Authorization** | `completed` | Live deploy `51194579725` verified (`61abf9a0`), 14/14 live probe passed, and owner explicitly authorized `v6.2.0` cut & publication |

## Independent browser review against the hosted Experience Lab

Reviewed the merged implementation at `542fcbf8` against the interactive reference. The first review reproduced a Guest sign-in overlay, Member and Owner navigation using the Guest tabs, incorrect Tasks routing, and a room heading changing while the old team's data remained visible. A three-second request was continually cancelled by a two-second poll. The assigned task collection was absent from observation, and the live walkthrough reported review and delivery without supporting results.

| Area | Retest on the fix branch | Evidence boundary |
|---|---|---|
| Lobby | Switching clears the old snapshot, a three-second response finishes, a later directory poll preserves a stale room warning, and room drafts return on switching back. Empty and unavailable have distinct states. | Local Chromium with synthetic responses, including the combined coordination and marketplace task response |
| Hosted Panel | Tasks opens on first visit. Guest, Member, designated approver and Owner see 4, 5, 6 and 8 destinations. Back, reload, missing item, Load more, retained filters and the legacy route work. The verified pending count links to review. A missing queue stays uncounted. Signing out clears the sibling Lobby draft and role. | Synthetic roles with the served config and no real credentials. Task assignment, messages and membership updates were intercepted locally. The existing decision panel handles signing. |
| Presenter | Live data loss prompts a choice, pending work has no invented result, the explicit sample reaches 0:45 and exit restores focus. | Real Chromium timer, reduced motion, keyboard and fixture tests |
| Recovery | Missing main bundle shows recovery. Stalled room and capability requests offer recovery within ten seconds and a working retry. | Local response delays |
| Responsive | 54 states across 1440, 1366, 768, 390, 320 and 720 CSS pixels. No horizontal overflow or measured visible target below 44 by 44 CSS pixels. | 720 by 450 models the layout at 200% on a 1440 by 900 display. This is a reflow check. |
| Wallet and storefronts | The wallet displays its local brand mark. Marketplace budget and all seven Launch number fields keep both controls within the field row. Six service cards keep the order or quote button, cart and allowlist action in one row. | Intercepted Chromium fixtures across 1440, 1280, 1024, 768, 640, 390 and 320 CSS pixels, including Services. A simulated workspace draft used a local handler. |

The PR and deployment runs record CI and rollout separately. The HTTP probe covers assets and responses. Browser testing covers interactive behavior. A moderated first-time visitor exercise, physical assistive technology checks and owner authorization for publication remain separate. No version bump or tag is part of this change.
