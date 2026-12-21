<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.8.5 | Independent acceptance and release decision

**Phase:** 37 / AO-37H

**Target Release:** v6.0.0

**Status:** Planned

**Created:** 2026-12-20

**Priority:** Required for v6.0.0

**Trace:** 6F · Final decision · [Release sequence and gates](execution.md)

## Goal

Decide whether the exact candidate fulfills the original Phase 37 promises, including security, user-visible quality, upgrade safety and operational recovery.

## Dependencies

Use the accepted outputs of [37.8.4](sprint-37.8.4.md) in the v6.0.0 candidate. Resolve missing evidence before declaring the release ready. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [docs/phase-37/README.md](../../docs/phase-37/README.md)
- [docs/phase-37/architecture-spec.md](../../docs/phase-37/architecture-spec.md)
- [RELEASING.md](../../RELEASING.md)
- [.github/workflows/verify.yml](../../.github/workflows/verify.yml)
- [agent-os/scripts/verify-phase37-e2e.ts](../../agent-os/scripts/verify-phase37-e2e.ts)

## Work Breakdown

1. Reconcile every source requirement and work package with its test, owner, evidence type, environment, expected and observed outcome and rollback. Identify unresolved scope decisions. Keep a failed requirement open across renumbering.
2. Independently replay the primary journeys and adverse cases on the frozen tree. Review permissions, personal data boundaries, supply-chain evidence, budgets, denial paths and recovery. Reproduce defects before focused fixes and replay affected suites after merge.
3. Separate permission to prepare a release, permission to publish and readiness to announce. Record the release owner's decisions independently. Re-open any affected evidence when bytes, permissions or runtime assumptions change.

## C.1 API Contract Trace

Read the release evidence ledger, GitHub check runs and installed evidence. Match PR head, integrated tree, version PR, source commit, workflow, artifact hash and environment. An unavailable observation remains unknown. No new production API is required.

## C.2 Form Completeness Gate and accessibility

Walk the release decision with the evidence table, including skipped tests, expired results and named owners. Verify accessible public disclosure of the final capability matrix and the documented recovery route.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Require a passing result or an explicit owner-approved scope decision on every original criterion. A mandatory safety, privacy or accounting failure blocks release regardless of an aggregate score.
2. Check the full workspace, scripts, installed UI, catalog, platform checks, dependency audits and post-merge verification. No unresolved release-blocking issue, unexplained skip, stale head or unsupported public claim may remain.
3. Repeat the local-only, team, two-device and governed delivery paths with independent witnesses. Demonstrate refusal, interruption, recovery and rollback. Keep private evidence out of public logs.
4. Issue a decision naming the exact commit and tree, release scope, supporting records, known limitations and rollback owner. After authorization and publication, verify all channels before marking the announcement ready. Provide the verified Windows installer and its checksum for the [owner check](windows-learning-acceptance.md#owner-check-after-600-publication). List W01–W13 as deferred by the owner under the [recorded scope decision](execution.md#owner-installation-after-publication). Collect them after publication and keep the outcomes separate from W14 and W15.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.8.5-1 through 37.8.5-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-e2e
npm run verify-release-workflows
npm run verify-prompt-and-readme
npm run verify-phase37-owner-consent
```

## Risk Assessment and rollback

New code after the review invalidates the decision. Hold the candidate, repeat affected tests and reissue the decision for the new tree. Preserve the previous supported build.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Release owner and independent reviewer | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Automatic release on green CI | Scope boundary | Keep publication and announcement as explicit decisions. |
