<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.8.0 | Clean installation, upgrade and safe recovery

**Phase:** 37 / AO-37H

**Target Release:** v6.0.0

**Status:** Planned

**Created:** 2026-12-20

**Priority:** Required for v6.0.0

**Trace:** 6A · Upgrade matrix · [Release sequence and gates](execution.md)

## Goal

Provide a documented, reversible path to the major release without losing a workspace, altering authority or repeating an external effect.

## Dependencies

Begin after v5.9.0 is published and its distribution checks pass. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [apps/desktop/src-tauri](../../apps/desktop/src-tauri)
- [apps/workbench-ui/src/App.tsx](../../apps/workbench-ui/src/App.tsx)
- [agent-os/scripts/agent-os-panel-server.ts](../../agent-os/scripts/agent-os-panel-server.ts)
- [packages/forge/src/selfforge-promoter.ts](../../packages/forge/src/selfforge-promoter.ts)
- [packages/lobby-server/src/job-services-runtime.ts](../../packages/lobby-server/src/job-services-runtime.ts)

## Work Breakdown

1. Inventory the persisted formats, routes, CLI and SDK contracts since 5.0. Record compatible, migrated, deprecated and removed items with rationale, replacement and migration test. Document the actual major-version decision before changing defaults.
2. Build clean and populated fixtures for Windows, Linux and macOS on both supported Mac architectures. Include direct upgrades from 5.6, 5.7 and 5.9 plus sequential upgrades through 5.8. Include legacy settings and uncommitted work.
3. Use a recoverable migration journal and a verified local backup before changing state. Make every step restartable. Reconcile unresolved orders with current durable observations before re-enabling effects. Never roll back a spent balance by restoring an old snapshot.

## C.1 API Contract Trace

Trace installed bootstrap through sidecar readiness, schema compatibility, local resources, operator pairing and recovery. Record migration ID, from and to schema, counts, validation and terminal status. Refuse newer incompatible formats with a recovery path.

## C.2 Form Completeness Gate and accessibility

Show prerequisites, disk usage, backup destination, irreversible steps, progress and a status report. Offer keyboard-accessible retry and recovery. Preserve the legacy interface during the migration window.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Run installed builds offline with no developer checkout. Verify fonts, icons, strict script policy, shell capabilities, sidecar restart and legacy recovery under a normal user.
2. Compare models, projects, approved skills, policies, grants, revocations, service versions, pending purchases and audit counts before and after every path. No widened authority or implicit opt-in.
3. Interrupt between backup, write and commit. Restart twice, exhaust disk, then restore. Show one consistent profile and zero additional payment or provider submissions.
4. Verify legacy job definitions and clients against supported versions. Report every incompatible change and recovery instruction before accepting the upgrade.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.8.0-1 through 37.8.0-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-workbench-packaging
npm run verify-phase37-workbench-recovery
npm run verify-phase37-panel-hardening
npm run verify-release-workflows
```

## Risk Assessment and rollback

An older snapshot can resurrect permissions. Restore data with admission closed, apply current revocations and reconcile durable effects before allowing new work.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Desktop packaging and data migration | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Removing the legacy Panel | Scope boundary | Retain recovery until a separate post-major removal review. |
