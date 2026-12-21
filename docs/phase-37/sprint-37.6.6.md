<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.6.6 | Measured Job Trials and delegated daily work

**Phase:** 37 / AO-37F

**Target Release:** v5.8.0

**Status:** Implemented (PR pending CI / independent review)

**Created:** 2026-12-20

**Priority:** Required for v5.8.0

**Trace:** 8D · Four job families · [Release sequence and gates](execution.md)

## Goal

Choose candidates on fresh measured outcomes, explain failures and let an owner authorize a bounded recurring report independently of service sharing.

## Dependencies

Use the accepted outputs of [37.6.5](sprint-37.6.5.md) in the v5.8.0 candidate. Resolve missing evidence before declaring the release ready. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [agent-os/scripts/job-trials-service.ts](../../agent-os/scripts/job-trials-service.ts)
- [agent-os/scripts/job-trials-delegation.ts](../../agent-os/scripts/job-trials-delegation.ts)
- [agent-os/scripts/panel-routes/job-trials-routes.ts](../../agent-os/scripts/panel-routes/job-trials-routes.ts)
- [agent-os/scripts/panel-routes/approvals-routes.ts](../../agent-os/scripts/panel-routes/approvals-routes.ts)
- [apps/workbench-ui/src/views/JobTrials.tsx](../../apps/workbench-ui/src/views/JobTrials.tsx)

## Work Breakdown

1. Resolve definition, skill, model, environment, destinations and granted tools before sending inputs. Persist frozen evidence per attempt, including failed and interrupted calls. Keep example, mock, replay and measured modes distinct.
2. Apply mandatory checks first. Rank eligible results using declared quality, cost per success including retries and latency. Unknown cost stays unknown. Compute payback only with finite known costs and positive savings. A tie or no winner pauses.
3. Create a paused draft_report delegation with explicit tools, max turns, spend and UTC window. Check revocation again at commit. Close every background run in a terminal or recoverable state. Deduplicate exceptions and report occurrences.

## C.1 API Contract Trace

Workbench and eval trial CLI share the trial service behind /api/job-trials. Persist workspace, trial, definition digest, candidate revision, mode, case and repetition. Authorize through paired operator review and route exceptions through /api/approvals/unified. Repeated decisions cannot expand authority.

## C.2 Form Completeness Gate and accessibility

Compare output, checks, evidence, elapsed time, retries, cost, corrections and disqualification reason. Separate choosing a winner from turning on the schedule. Show the next UTC occurrence and outstanding exception.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Per family run four ordinary, four edge and four required-pause cases three times per candidate. Report 12 unique tasks and 72 attempts for two candidates, with separate denominators for all four families.
2. A cheaper model that loses a required check cannot win. Replaying saved output, alias drift, missing evidence, cancellation and equal leaders cannot silently produce an active route.
3. Restart during a scheduled occurrence and resubmit the same trigger. Commit one verified report per delegation and occurrence. Same occurrence keys across different delegations stay independent.
4. Revoke during a step or exhaust tool limits. Assert no further dispatch or report commit. Resolve a single inbox exception and prove background toggles cannot restore revoked authority.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.6.6-1 through 37.6.6-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-job-trials-replay
npm run verify-phase37-job-trials-panel
npm run verify-phase37-job-trials-delegation
```

## Risk Assessment and rollback

Ranking can mask regressions. Restore the prior route, pause the affected delegation and retain every failed attempt for recalculation.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Trial selection and governance | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Buyer-paid recurring work | Scope boundary | Keep the delegation within the owner's explicit limits. |
