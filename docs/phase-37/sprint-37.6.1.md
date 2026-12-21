<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.6.1 | From verified work to a private training dataset

**Phase:** 37 / AO-37F

**Target Release:** v5.8.0

**Acceptance timing** · The owner will run W04–W06 [after 6.0.0 publication](execution.md#owner-installation-after-publication). Retain the criteria below for the installed run. Verify implementation, regression and safety checks during this sprint.

**Created:** 2026-12-20

**Priority:** Required for v5.8.0

**Trace:** 7C · [W04–W06](windows-learning-acceptance.md) · [Release sequence and gates](execution.md)

## Goal

Let a user correct a real result once, inspect the proposed lesson, approve a skill independently and curate eligible training rows from repository history.

## Dependencies

Use the accepted outputs of [37.6.0](sprint-37.6.0.md) in the v5.8.0 candidate. Resolve missing evidence due for this release. Carry deferred Windows observations forward explicitly. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [packages/memory/src/self-learning-engine.ts](../../packages/memory/src/self-learning-engine.ts)
- [agent-os/scripts/forge-loop-capture.ts](../../agent-os/scripts/forge-loop-capture.ts)
- [agent-os/scripts/forge-capture-hooks.ts](../../agent-os/scripts/forge-capture-hooks.ts)
- [packages/forge/src/background-capture.ts](../../packages/forge/src/background-capture.ts)
- [packages/forge/src/dataset-compiler.ts](../../packages/forge/src/dataset-compiler.ts)
- [packages/forge/src/git-history.ts](../../packages/forge/src/git-history.ts)
- [packages/forge/src/permissions-and-lineage.ts](../../packages/forge/src/permissions-and-lineage.ts)

## Work Breakdown

1. Create independent memory, skill, capture, training and export decisions. Trace a failed task, correction, independently observed success and reviewed diff. Keep unverified generated material in quarantine.
2. Compile allowlisted files, dependency context, commits, diffs, resolved retries, undo and reapply pairs, approved skills, diaries, knowledge, text, HTML, Markdown and PDF. Preserve per-source rights and revoke through lineage. Respect ignores and canonical workspace boundaries.
3. Freeze evaluation cases first by issue, date and source family. Exclude solutions, later diffs, near duplicates and teacher rewrites from training. Separate SFT examples, preference pairs and verifier-backed rewards. Preview rejected rows by reason.

## C.1 API Contract Trace

Panel /api/forge/capture-toggle, /capture/flush, /export-repo, /ingest, /datasets and /permissions under /api/forge. Proposed queue identity binds workspace, source version, event, purpose and consent revision. Recheck at compilation and consumption. Store rows locally under the ignored Forge directory.

For a private task in Forge Studio, bind the agent and run it on the managed local server. After checking the result, enter an owner correction against its receipt, save it for review and accept or dismiss it. A separate approval makes a correction available as a skill note. In a fresh session choose Review corrections for the same workspace and agent. Select up to five notes for one task. Compare the receipt’s artifact, profile, context digest and applied IDs with an unaided task. Withdraw a note and verify it can no longer be selected or used. These are private reference notes. The owner confirmation does not certify an independent evaluation or change an executable skill.

The paired operator uses POST /api/forge/selfforge/lessons. Actions are list, propose, accept_lesson, approve_skill, dismiss_lesson and withdraw. A proposal requires the private receipt ID, agent ID, title, summary and owner verification. Each page holds ten items. The agent-task route resolves selected lessonIds and skillIds at dispatch. Job calls, capture, training and export receive no new permission. The per-agent database is outside the project tree. Preserve it when backing up the local Panel state.

## C.2 Form Completeness Gate and accessibility

Show capture off by default, scoped expiry, retention, preview counts and individual Accept lesson, Approve skill, Allow training, Dismiss and Withdraw controls. Keep hidden answers out of examples and screen-reader labels.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. With capture off, resolve a task and verify no training row. Enable only the selected workspace. Repeat the event after restart and observe one row. A second workspace stays empty.
2. Reopen a fresh thread and verify use of the approved lesson with unchanged model digest. Reject a second lesson and demonstrate it has no effect. A correction alone grants no training right.
3. Seed excluded material, a decoy credential marker, a held-out answer and duplicate history. Assert zero occurrences in compiled rows, logs, diagnostics and portable artifacts. Record counts at each filter.
4. Measure the capture hot path against the original under-2-ms goal. Saturate the queue, observe backpressure and recovery with explicit drop counts. Withdraw before flush and confirm no later consumption.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.6.1-1 through 37.6.1-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-forge-core
npm run verify-phase37-forge-service
npm run verify-self-learning
```

## Risk Assessment and rollback

A retrospective withdrawal can affect already trained generations. Stop affected jobs, quarantine descendants and restore an eligible ancestor. Retrain before claiming removal from weights.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Memory and Forge data | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Customer conversations as default training data | Scope boundary | Require a distinct, purpose-limited reuse decision from every applicable party. |
