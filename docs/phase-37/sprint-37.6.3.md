<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.6.3 | Prove model gains and switch a daily agent

**Phase:** 37 / AO-37F

**Target Release:** v5.8.0

**Acceptance timing** · The owner will run W10–W11 [after 6.0.0 publication](execution.md#owner-installation-after-publication). Retain the criteria below for the installed run. Verify implementation, regression and safety checks during this sprint.

**Created:** 2026-12-20

**Priority:** Required for v5.8.0

**Trace:** 7E · [W10–W11](windows-learning-acceptance.md) · [Release sequence and gates](execution.md)

## Goal

Make the next ordinary task use the approved model generation. Show which gains came from new weights and which came from memory or skills.

## Dependencies

Use the accepted outputs of [37.6.2](sprint-37.6.2.md) in the v5.8.0 candidate. Resolve missing evidence due for this release. Carry deferred Windows observations forward explicitly. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [packages/forge/src/selfforge-evaluator.ts](../../packages/forge/src/selfforge-evaluator.ts)
- [packages/forge/src/selfforge-promoter.ts](../../packages/forge/src/selfforge-promoter.ts)
- [packages/forge/src/model-tuner-and-worker.ts](../../packages/forge/src/model-tuner-and-worker.ts)
- [agent-os/scripts/panel-routes/forge-routes.ts](../../agent-os/scripts/panel-routes/forge-routes.ts)
- [apps/workbench-ui/src/views/ForgeStudio.tsx](../../apps/workbench-ui/src/views/ForgeStudio.tsx)

## Work Breakdown

1. Freeze the baseline, skill bundle, source snapshot, evaluation tasks, decoding, tools, limits and scoring before training. Keep a second unseen batch independent. Use the four conditions in the Windows protocol.
2. Evaluate the imported adapter and the actual served artifact after conversion or quantization. Capture per-case results, failures, edits, retries, latency, resources and total cost. Make a tied or incomplete result ineligible.
3. Bind the decision to workspace, selected agent, old and new artifact, runtime profile, evaluation digest and scope. Switch by compare-and-swap after a readiness probe. Record the resolved generation at actual inference, including after restart.

## C.1 API Contract Trace

POST /api/forge/baseline/freeze → /api/forge/runs/:runId/evaluate → /promote for that run. GET /api/forge/selfforge reports the generation chain. POST /api/forge/rollback checks the active parent. Extend the inference receipt with observed artifact and profile references. Reject stale approvals.

### Recording a measured gain

Ordinary promotion continues to require the existing stored evaluation and owner receipt. It carries no weight-improvement claim and cannot satisfy the release evidence requirement. To record a measured improvement, supply gainEvidence on both the preview and the promotion request. Forge Studio accepts this object in the promotion dialog. Keep a copy in the independent review record. Do not include private task text.

| Field | Source |
|---|---|
| agentId, metric | The selected agent and predeclared first_pass or correction_time measure |
| protocolDigest, trialLogDigest | SHA-256 of the protocol frozen before training and the independently checked execution record |
| baselineSkillsDigest, approvedSkillsDigest | SHA-256 of the baseline and approved context snapshots, including the exact applied skill and memory versions |
| scores | Initial first-pass counts keyed by base_base_skills, base_approved_skills, new_base_skills and new_approved_skills |
| initial, freshBlind | Two arrays of 30 cases with unique taskId values. Each outcomes object holds the same four keys. Each condition contains boolean firstPass, boolean mandatoryPassed and nonnegative correctionMs. |

Require verified managed endpoints. Compare the evidence with the local trial logs and verify the actual baseline, candidate, profile, frozen context, isolation of the blind set, mandatory outcomes and costs. The server recomputes the numeric gate and binds a digest of every outcome, the run manifest, workspace, agent and reviewed evidence to the exact promotion terms. A digest alone cannot prove that the external observations occurred. Two independent trusted people sign the same termsDigest. The reviewer sets agent_id to the selected agent and mandate_ref to forge:independent-gain-review. Submit the reviewer’s reviewReceipt alongside the owner’s decisionReceipt using distinct identities and keys with embedded PEM public keys. Keep both originals for audit. Only the reviewed agent in the same workspace may bind this generation. Pause or roll back through the existing signed flow if evidence is withdrawn.

## C.2 Form Completeness Gate and accessibility

Show per-case changes, unknown cost, selected agent, served artifact and affected jobs. Keep promotion unavailable until the report matches the active baseline. Offer one-action restoration and explain which in-flight calls remain pinned.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. On 30 daily tasks demonstrate at least three more first-pass acceptances or at least 20% lower median correction time with no loss of accepted tasks. Repeat on an independent blind batch. Preserve all original stricter gates.
2. Compare new versus old weights at fixed skills. A skill-only improvement earns no model claim. A single lost mandatory case, unsafe effect, unverified alias or missing evaluation blocks promotion even at lower cost.
3. Use the chosen model for a new task without services, spending or remote access. Verify the runtime digest after restart. Another agent and an already running task retain their original identity.
4. Change the served artifact between evaluation and approval. Refuse activation. Restore the previous generation and skill profile, restart and prove a fresh inference uses the restored bytes.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.6.3-1 through 37.6.3-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-forge-promotion
npm run verify-phase37-forge-import
npm run verify-phase37-forge-harness
```

## Risk Assessment and rollback

A database pointer can diverge from the serving process. Keep the prior process or restartable manifest until health and a real request agree. On failure revert the pointer and probe again.

## Agent Assignment

| Role | Accountable work |
|---|---|
| SelfForge and runtime routing | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Service-wide rollout | Scope boundary | Require a new measured trial and service decision in 37.6.7. |
