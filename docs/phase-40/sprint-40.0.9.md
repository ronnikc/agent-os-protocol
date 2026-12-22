<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 40.0.9 | Installed Acceptance, Cutover, Deletion & Release Review (`v6.3.0`)

[Phase overview](README.md) · [Prev: Sprint 40.0.8](sprint-40.0.8.md) · [Legacy Deletion Register](legacy-deletion-register.md) · [Installed Acceptance Matrix](installed-acceptance-matrix.md)

## 1. Goal & User Story

Verify exact packaged installers, clean installs, and upgrades across Windows, macOS, and Linux (`D01`–`D14` + `W01`–`W15`), run an independent UX/privacy/security/migration review with a consolidated fix sprint, execute **separate independently reviewable PRs for (A) default cutover and (B) desktop legacy code deletion**, verify exact-head CI and post-merge builds, and stop cleanly for explicit owner decisions on default cutover and `v6.3.0` release publication.

**User Story:** As the release owner, I want independently reviewed migration, rollback, and zero-legacy-asset proof on exact packaged installers before I authorize switching the default desktop entry or cutting `v6.3.0`.

## 2. Owner, Dependencies & Agent Assignment

- **Responsible Owner:** QA, Security & Release Lead
- **Dependencies:** Checkpoint C (`40.0.8`), [Legacy Deletion Register](legacy-deletion-register.md), [Rollback Plan](rollback-plan.md).
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Independent Reviewer (Codex / External)** | Tool-free UX, privacy, security, migration, and legacy-deletion audit against `Agent_OS_6.3.0_Desktop_Experience_Lab.html` |
| **Release & Packaging Lead** | Exact packaged installer verification (`msi`/`nsis`/`app`/`dmg`/`appimage`/`deb`), Cutover PR A, Deletion PR B |
| **Accessibility Specialist** | Final `D12` sign-off (including separate recording of human assistive-technology checks) |
| **Owner** | Physical hardware runs (`W01`–`W15` as scheduled), explicit cutover approval, explicit release publication approval |

## 3. Affected Paths, States & Technical Requirements

- **PR A — Default Cutover PR:** `apps/desktop/src/bootstrap.js`, `agent-os/scripts/agent-os-panel-server.ts` (switches default `/` entry to unified desktop shell after independent review accepts migration & rollback evidence).
- **PR B — Legacy Deletion PR:** `apps/desktop/src-tauri/tauri.conf.json` (removes `agent-os-panel/` resource bundling), `apps/workbench-ui/src/App.tsx` (ensures zero `LEGACY_SHORTCUTS`), `agent-os/scripts/agent-os-panel-server.ts` (removes `/?legacy=1` classic HTML serving), `agent-os/scripts/verify-phase37-workbench-packaging.ts` → positive unified-shell + negative zero-legacy-shipped assertions.
- **Carryover tracking:** Any remaining hosted `/panel/?legacy=1` or cross-surface retirement items (`DEL-07`, `DEL-08`) are formally verified against the Phase 41 (`6.4.0`, Sprint `41.0.8`) final `6.x` retirement gate.
- **C.1 API Contract Trace:** Verifies all local desktop endpoints, `agent-os://` deep links, controller cancellation, emergency stop, and confirms `/?legacy=1` never serves classic HTML or replays writes.
- **C.2 Form Completeness Gate:** N/A — verification, cutover, and deletion sprint adds no new forms; re-verifies all forms from `40.0.1`–`40.0.8` during fix sprint.
- **Pagination unwrap (R-23):** Verify all migrated desktop list endpoints handle empty and multi-page collections (`res?.items ?? res?.data ?? []`) without regression after legacy removal.
- **Error parsing pattern:** Verify modern-only repair (`DESK-03`) and migration rollback parse `error.message` cleanly with zero classic UI fallback.
- **Button loading state pattern:** Re-verify `disabled={loading}` guards across boot repair, migration restore, approval, and emergency-stop actions on packaged builds.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Final Accessibility Specialist sign-off across `960×640`, `1366×768`, `1920×1080`, `125/150/200%` DPI, Light/Dark, keyboard-only, and separately logged human AT runs (`D12`).

## 4. Tests, Evidence & Rollback

- **Tests & Evidence:** Full `D01`–`D14` + `W01`–`W15` ledger updated with exact platform, installer SHA-256 hash, commit SHA, profile state, backend, expected vs observed outcome, elapsed time, redacted evidence, and honest status (`planned`, `simulated`, `ci_verified`, `installed_verified`, `blocked`, `owner_deferred`). Preserve honest signing/notarization/updater disclosures (never claiming signing from checksums).
- **Rollback:** Verified prior release installers (`v6.0.0`–`v6.2.x`) and pre-upgrade profile snapshots remain archived outside the `6.3.0` bundle; restore operates with work admission closed.

## 5. Exclusions (Out of Scope)

| Item | Classification | Action |
|---|---|---|
| Version bumping, tagging, or publishing `v6.3.0` without owner decision | Scope boundary | Held strictly behind explicit owner release authorization |
| Deferring legacy deletion to `v7.0` | Scope boundary | Explicitly forbidden; any cross-surface remainder closes in `v6.4.0` (`41.0.8`) |
| Touching draft PR `#647` or `6.1.0`/`6.2.0` release tracks | Scope boundary | Kept strictly independent and untouched |

## 6. Exit Criteria

1. Independent review completed, findings resolved in focused fix sprint, and every failed journey retested on exact candidate installers.
2. Cutover PR A and Legacy Deletion PR B reviewed separately with green exact-head CI and post-merge package inspection confirming zero bundled `agent-os-panel/` assets (`D14`).
3. Modern-only `DESK-03` repair and snapshot restore verified with zero classic UI dependency.
4. Stops cleanly for explicit owner decisions on default cutover and `v6.3.0` publication.
