<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 40 | Installed Desktop Experience & Legacy Retirement (`v6.3.0`)

**Start here** · [Execution Order](execution.md) · [Architecture](architecture.md) · [Capability Migration Map](capability-migration-map.md) · [Legacy Deletion Register](legacy-deletion-register.md) · [UX & Copy](ux-and-copy.md) · [Privacy & Permissions](privacy-and-permissions.md) · [Installed Acceptance Matrix (`D01`–`D14`)](installed-acceptance-matrix.md) · [Rollback Plan](rollback-plan.md) · [Release Evidence Ledger](release-evidence-ledger.md)

**Target Release:** `v6.3.0` (documentation-only planning PR; STOP for review before implementing `6.3.0`, cutting any release, or switching the default desktop entry)  
**Reviewed `main` Baseline:** `b0ab0f97` · **Current Tag / Package Version:** `v6.0.0` (`6.0.0`)  
**Related PRs & Phase Allocations:**
- `v6.0.0` (Phase 37): `#727` (Windows learning acceptance & owner deferrals `W01`–`W13`), `#745`–`#751`
- `v6.1.0` (Phase 38 — Agent Wallet, Commerce UX & Fizzl Interop): PR `#752` (plan, merged), PR `#753` (Sprint `38.0.0`, merged), PR `#755` (Permanent UX Standard + `J01`–`J08`, open)
- `v6.2.0` (Phase 39 — Hosted Lobby & Role-Aware Panel): PR `#754` (Priority 1 `/panel` repair, merged), PR `#756` (Phase 39 plan, open)
- `v6.3.0` (Phase 40 — **this plan**, Installed Desktop Experience on Windows, macOS & Linux)
- `v6.4.0` (Phase 41 — Planned Public Website, Hosted Lobby Continuity, Root `DESIGN.md` Replacement & Final 6.x Legacy Retirement Gate)

**Interactive Design Reference:** `Agent_OS_6.3.0_Desktop_Experience_Lab.html` (explored locally in desktop browser across all 7 guide journeys, all 11 sidebar workspaces, all 3 OS profiles, and `1280×900`, `1366×768`, `960×640` viewports; 60 screenshots archived; strictly excluded from production bundles).  
**Governing Standards:** [Permanent UX Standard](../ux-standard.md) · [Root Design System](../../DESIGN.md) · [Phase 38 Shared Tokens](../phase-38/ux-and-design-system.md) · [Phase 37 Windows Learning Acceptance](../phase-37/windows-learning-acceptance.md) · [Phase 37 Accessibility & UX Inventory](../phase-37/accessibility-and-ux-inventory.md)  
**Preserved Boundaries:** Apache-2.0 · draft PR `#647` untouched · Browse-Only `$0` default · zero shipped LLM · single wallet authority (reusing `6.1.0` wallet-only mode) · no production keys, real payments, public listings, or signing operations under this planning assignment.

---

## 1. Mission & Product Outcome

Phase 40 delivers a unified, first-time-friendly, power-user-capable installed desktop workstation on **Windows (`msi`/`nsis`)**, **macOS (`app`/`dmg`, Apple Silicon + Intel)**, and **Linux (`AppImage`/`deb`)** that answers three questions on the first screen:
1. **What can I do here?** Try a useful private example with no model, wallet, account, or network — then bring a model, name an agent, complete a real local job, improve it, and turn it into a private service.
2. **What will happen on my device or leave it?** Honest hardware/backend capability verification (treating unified/shared memory once), BYO-model transparency, learning off by default, and Browse-Only `$0` locked wallet.
3. **What should I do next?** One primary action for new owners, immediate resumption for returning professionals, direct access to expert tools (`Advanced`, `Ctrl/Cmd+K`), and safe 60-second presentation mode.

### Explicit Owner Directive — Complete Legacy Removal Within `6.x`

Removing the legacy desktop landing page, classic Panel UI (`agent-os-panel/`), parallel navigation/startup modes, compatibility switches (`/?legacy=1`, `/panel/?legacy=1`), legacy assets, and legacy-only operator journeys **within the `6.x` release line** is an explicit owner requirement. No perpetual second interface and no deferral to `7.0`. Target `6.3.0` for unified desktop default cutover and desktop legacy removal once migration evidence passes, with `6.4.0` (Phase 41) serving as the named final `6.x` retirement gate for any remaining cross-surface/hosted carryover (see [legacy-deletion-register.md](legacy-deletion-register.md)).

## 2. Sprint Sequence & Checkpoints

| Sprint | Deliverable | Owner | Spec |
|---|---|---|---|
| `40.0.0` | Baseline and design review | Desktop Product & UX Lead | [sprint-40.0.0.md](sprint-40.0.0.md) |
| `40.0.1` | Startup, migration and rollback | Desktop Runtime / Rust Lead | [sprint-40.0.1.md](sprint-40.0.1.md) |
| `40.0.2` | Home and navigation | Desktop Frontend Lead | [sprint-40.0.2.md](sprint-40.0.2.md) |
| **Checkpoint A** | *Startup, original profile preservation & discoverability with no model/wallet/account/network* | Independent Reviewer + Owner | [execution.md](execution.md#checkpoint-a) |
| `40.0.3` | Device and model selection | Local AI & Hardware Lead | [sprint-40.0.3.md](sprint-40.0.3.md) |
| `40.0.4` | My Agents, Teams and Work | Agent Runtime & UX Lead | [sprint-40.0.4.md](sprint-40.0.4.md) |
| `40.0.5` | Learning Studio | Forge & Evaluation Lead | [sprint-40.0.5.md](sprint-40.0.5.md) |
| **Checkpoint B** | *Real local inference, user-authored job, rejected unsafe candidate & recovery with zero silent cloud fallback* | Independent Reviewer + Owner | [execution.md](execution.md#checkpoint-b) |
| `40.0.6` | My Services and Marketplace | Services & Forge Lead | [sprint-40.0.6.md](sprint-40.0.6.md) |
| `40.0.7` | Wallet, approvals and native controls | Wallet & Tauri Native Lead | [sprint-40.0.7.md](sprint-40.0.7.md) |
| `40.0.8` | Presentation and advanced workflows | Desktop UX & Workbench Lead | [sprint-40.0.8.md](sprint-40.0.8.md) |
| **Checkpoint C** | *60s presentation, real private service journey, separate native approval recovery & expert workflow parity* | Independent Reviewer + Owner | [execution.md](execution.md#checkpoint-c) |
| `40.0.9` | Installed acceptance and release review | QA, Security & Release Lead | [sprint-40.0.9.md](sprint-40.0.9.md) |

## 3. Open Questions & Owner Decisions Needed

1. **Default cutover vs. legacy code deletion timing:** Confirm whether `6.3.0` executes desktop default cutover + `agent-os-panel/` bundle deletion in two consecutive reviewed PRs within `6.3.0`, leaving only hosted `/panel/?legacy=1` final verification for `6.4.0` (Phase 41), or holds desktop bundle deletion until `6.4.0` after 1 release cycle of installed upgrade telemetry.
2. **Owner hardware verification scheduling (`W01`–`W15` / `D03`–`D13`):** Confirm schedule for physical AMD Ryzen AI Max+ / Radeon 8060S / 64 GB Windows laptop run, Apple Silicon + Intel macOS run, Linux `AppImage`/`.deb` run, and two-device `W14`/`D08` rehearsal.
3. **Code signing & notarization credentials:** Windows Authenticode, Apple Developer ID + notarization, and Ed25519 Tauri updater keys remain `pending_owner`; honest unsigned/ad-hoc disclosures stay in place until supplied.
