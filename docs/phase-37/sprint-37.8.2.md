<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.8.2 | Usability, accessibility and performance

**Phase:** 37 / AO-37H

**Target Release:** v6.0.0

**Status:** Planned

**Created:** 2026-12-20

**Priority:** Required for v6.0.0

**Trace:** 6C · Installed product review · [Release sequence and gates](execution.md)

## Goal

Make every important owner and caller workflow operable by keyboard and assistive technology, including when a request fails or a device disconnects.

## Dependencies

Use the accepted outputs of [37.8.1](sprint-37.8.1.md) in the v6.0.0 candidate. Resolve missing evidence before declaring the release ready. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [apps/workbench-ui/src](../../apps/workbench-ui/src)
- [apps/desktop](../../apps/desktop)
- [apps/website/launch](../../apps/website/launch)
- [apps/website/marketplace](../../apps/website/marketplace)
- [apps/website/services](../../apps/website/services)
- [docs/benchmarks.md](../../docs/benchmarks.md)

## Work Breakdown

1. Inventory controls by role across Desktop, Panel, companion, caller form, wallet, marketplace, seller, dispute and reviewer screens. Include installation, import, approval, withdrawal and rollback. Document permissions, expected focus and failure state.
2. Test keyboard navigation, screen readers, contrast, zoom, status announcements, reduced motion, translated strings where shipped and long values. Make irreversible decisions reviewable with exact terms and safe cancellation.
3. Measure real interactions on a seeded 500-message thread. Record warm-up, sample count, device, build, refresh rate, p50 and p95 per action. Use the same harness on baseline and candidate.

## C.1 API Contract Trace

Trace UI actions to their real handlers in each role, including empty, second page, denied, timeout, pending and completed responses. Compare browser request IDs with stored effects. Performance instrumentation must exclude message content and personal identifiers.

## C.2 Form Completeness Gate and accessibility

Test focus trap and restoration in confirmation dialogs, input error association, keyboard dismissal and persistent status. Keep stop and revoke accessible independently of unrelated operations.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Complete WCAG 2.1 AA review with human keyboard and screen-reader results. Test light and dark modes, high contrast and 200% zoom. Attach defects and independent retests per screen.
2. Measure at least 100 samples after warm-up per palette open, thread selection and hunk expansion. Each input-to-next-paint p95 must remain below 50 ms on the recorded reference setup.
3. Exercise rapid double activation, back navigation, timeout and refresh. Assert a single side effect and accurate pending or completed state with focus retained.
4. Recheck controller stop latency under load. Change the default interface only after installed, performance, accessibility and recovery evidence pass together.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.8.2-1 through 37.8.2-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-workbench
npm run verify-phase37-panel-csp-xss
npm run verify-phase37-controller-capabilities
```

## Risk Assessment and rollback

A faster render can hide missing controls. Restore the previous default and compare equivalent workflows using identical data and permission modes.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Design systems and accessibility | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Declaring accessibility from markup alone | Scope boundary | Require recorded assistive-technology use on the actual build. |
