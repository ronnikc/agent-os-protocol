<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.6.4 | Opt-in continuous improvement

**Phase:** 37 / AO-37F

**Target Release:** v5.8.0

**Acceptance timing** · The owner will run W12 [after 6.0.0 publication](execution.md#owner-installation-after-publication). Retain the criteria below for the installed run. Verify implementation, regression and safety checks during this sprint.

**Created:** 2026-12-20

**Priority:** Required for v5.8.0

**Trace:** 8A · [W12](windows-learning-acceptance.md) · [Release sequence and gates](execution.md)

## Goal

Turn later work into a second independently scored training cycle while the owner keeps using the active model.

## Dependencies

Use the accepted outputs of [37.6.3](sprint-37.6.3.md) in the v5.8.0 candidate. Resolve missing evidence due for this release. Carry deferred Windows observations forward explicitly. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [packages/forge/src/background-capture.ts](../../packages/forge/src/background-capture.ts)
- [packages/forge/src/permissions-and-lineage.ts](../../packages/forge/src/permissions-and-lineage.ts)
- [packages/forge/src/uv-worker-runner.ts](../../packages/forge/src/uv-worker-runner.ts)
- [agent-os/scripts/forge-loop-capture.ts](../../agent-os/scripts/forge-loop-capture.ts)
- [apps/workbench-ui/src/views/ForgeStudio.tsx](../../apps/workbench-ui/src/views/ForgeStudio.tsx)

## Work Breakdown

1. Persist workspace policies for off, review only, scheduled preparation and separately authorized local training. Define minimum new eligible examples, schedule, idle time, power, disk, memory, runtime and daily limits. Inherit no authority from a prior run.
2. Acquire one durable claim per workspace, eligible snapshot, base, recipe and policy revision. Save the high-water mark only with the committed manifest. Revalidate rights on resume and at each output boundary. Yield to interactive use.
3. Record pending, preparing, training, evaluating, awaiting review, stopped, rejected or completed. Reuse 37.6.3 evaluation and promotion. Keep the active model pinned until independent approval and successful health checks.

## C.1 API Contract Trace

Proposed paired /api/forge/learning-policy GET and PUT use expected revision. POST /api/forge/learning-batches accepts a policy reference and idempotency key. Return the stored run or a typed conflict on changed intent. Resolve sources server-side. Revoking the grant prevents all further training.

### One approved run on Windows

The default is off. Scheduled preparation permits no training. To queue a run, the owner enables one-run approvals with a cadence, minimum new examples, maximum batches and runs per UTC day, idle time, minimum free workspace disk, maximum total system memory in use and separate waiting and execution time limits of the same length. AC power is required. Create a new local grant for the exact reviewed dataset, digest, model and recipe after saving the policy. Select the prepared batch and review the actual backend and training parameters. The paired operator then confirms this single run using POST /api/forge/learning-batches/:batchId/authorize. This authorization is held only by the running Panel. No caller-supplied resource readings authorize execution.

The desktop samples elapsed idle time and AC status through Windows, disk space on the workspace volume and system memory use. Unsupported or stale readings prevent a start or stop a run. A durable reservation binds the run before dispatch. Refresh the batch list to see the run, stop reason or latest evaluation ID. Closing the Panel cancels the queue. After interruption check the last complete checkpoint and issue a fresh grant before an explicit manual restart. A stopped batch never re-arms itself. No remote trainer, service publication or deployment is selected by this queue.

Evaluation still needs the operator to select and qualify the served artifact and run the frozen evaluation. Record the evaluation ID against its originating batch. Reject a losing candidate, or use the independent measured-gain and owner receipts in [37.6.3](sprint-37.6.3.md) for the selected winner. On rollback turn scheduling off, cancel outstanding runs, reconcile each run and restore the last approved generation.

## C.2 Form Completeness Gate and accessibility

Show next run, local destination, exact eligible delta, excluded examples, resource forecast, checkpoints and stop reason. Provide Pause, Withdraw and Review candidate. No preselected export, sharing or promotion.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. With policies missing or disabled, produce verified work and reboot. Assert zero jobs. With preparation only, produce one manifest and zero worker starts.
2. Use work created after batch one. Race two schedulers and restart each stage. Observe one logical batch, no skipped eligible event and two distinct evaluation records across the two cycles.
3. Switch to battery, resume interactive work, exhaust disk and withdraw consent separately. Prove safe suspension or termination with no unapproved resume, remote call or service change.
4. Reject a worse candidate in the second cycle. Show the first winner still serving an ordinary task. Require an explicit new decision to deploy any better candidate.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.6.4-1 through 37.6.4-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-forge-service
npm run verify-phase37-forge-training
npm run verify-phase37-forge-promotion
```

## Risk Assessment and rollback

A stale lease must never launch a second worker while the first may still run. Stop scheduling, reconcile ownership against the checkpoint and retain the last known generation.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Learning scheduler and Forge | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Self-approval after training | Scope boundary | Keep routing, service revisions and authority changes outside the scheduler. |
