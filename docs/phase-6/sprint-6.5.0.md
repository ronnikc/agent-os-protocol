<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 6.5.0 — Phase 6 E2E Flywheel Verification, Desktop UX Polish & Docs/Website Sync (`AO-6F`)

## Goal
Prove the entire Phase 6 flywheel end-to-end, polish the Desktop/Panel surfaces (Memory Inspector, Overnight Loop resume banner, Learning Scorecards & Goal Blackboard drawer), clean up Linux release artifact collection (`linuxdeploy*` exclusion), and synchronize all docs and `apps/website/` ahead of the `v1.4.0` multi-OS release.

## Deliverables
1. End-to-end flywheel test `agent-os/scripts/verify-phase6-e2e.ts` (`npm run verify-phase6-e2e`, wired into `verify-all`):
   - Goal Blackboard created → SmartDispatcher routes task → File lease acquired → Live Loop runs in Local Sandbox → Forced regression triggers automatic rollback → Failure episode recorded → Adaptive retry converges → Maker-Checker approves handoff → Self-learning emits review-gated Skill Studio proposal + A/B eval → Task-scoped hybrid recall surfaces the learned rule on the next task.
2. Panel/Desktop UX integration polish (`agent-os-panel/tabs/memory-inspector.js`, `agent-os-panel/index.html`, `styles.css`) + `verify-ui.ts` coverage.
3. Exclude cached `linuxdeploy*.AppImage` helper binaries in `.github/workflows/release-desktop.yml` `Collect installer artifacts`.
4. Full docs & website sync: `docs/phase-6/README.md`, `docs/phase-6/release-evidence.md`, `docs/README.md`, `README.md`, and `apps/website/index.html` + `verify-launch.ts` parity check.

## Acceptance Criteria
- `npx tsc -b` and full `npm run verify-all` pass green on `ubuntu-latest` and `windows-latest`.
- Ready for `v1.4.0` version bump, changelog update, and multi-OS desktop release publication.
