<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.6.7 | Private specialist revisions from measured trials

**Phase:** 37 / AO-37F

**Target Release:** v5.8.0

**Acceptance timing** · The owner will run W13 [after 6.0.0 publication](execution.md#owner-installation-after-publication). Retain the criteria below for the installed run. Verify implementation, regression and safety checks during this sprint.

**Created:** 2026-12-20

**Priority:** Required for v5.8.0

**Trace:** 8E · [W13](windows-learning-acceptance.md) · [Release sequence and gates](execution.md)

## Goal

Run a user-defined job with a fresh second identity on the same machine using the exact approved agent, skill, verifier and trained generation.

## Dependencies

Use the accepted outputs of [37.6.6](sprint-37.6.6.md) in the v5.8.0 candidate. Resolve missing evidence due for this release. Carry deferred Windows observations forward explicitly. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [packages/lobby-server/src/job-services-runtime.ts](../../packages/lobby-server/src/job-services-runtime.ts)
- [packages/lobby-server/src/routes/job-services-routes.ts](../../packages/lobby-server/src/routes/job-services-routes.ts)
- [agent-os/scripts/panel-routes/job-services-routes.ts](../../agent-os/scripts/panel-routes/job-services-routes.ts)
- [apps/workbench-ui/src/views/JobServiceConsole.tsx](../../apps/workbench-ui/src/views/JobServiceConsole.tsx)

## Work Breakdown

1. Bind only a server-resolved measured winner from the authenticated workspace. Pin the model, definition, instructions, skill, allowed tools, evaluator and output digests. Disclose mutable aliases. Require a fresh synthetic target probe.
2. Generate the form and MCP schema from the same revision. Normalize inputs once. Expose only the caller report, evidence and comparison. Recheck expiry, grant and service pause at invocation and result retrieval.
3. Require explicit owner per-call and UTC daily caps. Reserve probes and calls atomically. Pin revision at admission. Reconcile interrupted runs without dispatch and retain unknown costs. Make promotion, pause, resume and rollback independent decisions.

## C.1 API Contract Trace

Owner /api/job-services/:serviceId/revisions/:revisionId/validate and /promote use paired consent. Caller invoke and POST /mcp/job-services share one runtime. Persist service, caller and idempotency key with canonical input and pinned revision. Same key with changed intent returns conflict.

## C.2 Form Completeness Gate and accessibility

Render typed input errors, expected evidence, owner funding and exact revision. Show historical comparison and which new requests rollback affects. Never request an operator session in the caller UI.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Compare form and MCP on fresh invoice and release evidence, changed, zero and omitted freight. A lower quote must change the winner when warranted. Both interfaces pause on missing required evidence.
2. Try another caller, an expired or revoked grant and a private owner marker. Deny access to other reports, prompts, local paths, memory, credentials and training inputs.
3. Use zero and missing caps, two simultaneous callers competing for the last allowance, duplicate form and MCP retries, process kill and unknown usage. Assert dispatch count, durable holds and final ledger amounts.
4. Promote B while A is busy. Finish A on its original configuration. Reject a failed probe, pause and roll back to the last eligible revision. Restart and verify the next real request.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.6.7-1 through 37.6.7-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-job-services-execution
npm run verify-phase37-job-services-sharing
npm run verify-phase37-job-services-lifecycle
```

## Risk Assessment and rollback

A service can drift from its measured job. Quarantine the candidate, restore the prior verified pointer and hold unfinished runs for reconciliation. Retain old revisions until requests finish.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Service runtime and Workbench | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Cross-device access or payment | Scope boundary | Keep loopback off by default until 37.7.0 introduces the separate caller deployment. |
