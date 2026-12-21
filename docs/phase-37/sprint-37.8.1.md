<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.8.1 | One installed journey from repository to verified delivery

**Phase:** 37 / AO-37H

**Target Release:** v6.0.0

**Status:** Planned

**Created:** 2026-12-20

**Priority:** Required for v6.0.0

**Trace:** 6B · [W15](windows-learning-acceptance.md) · [Release sequence and gates](execution.md)

## Goal

Verify service continuity and delivery on clean and upgraded profiles. Complete the learning portion of the evidence chain during the later owner run.

## Dependencies

Use the accepted outputs of [37.8.0](sprint-37.8.0.md) in the v6.0.0 candidate. Resolve missing evidence before declaring the release ready. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [agent-os/scripts/verify-phase37-e2e.ts](../../agent-os/scripts/verify-phase37-e2e.ts)
- [apps/workbench-ui/src/views/ForgeStudio.tsx](../../apps/workbench-ui/src/views/ForgeStudio.tsx)
- [apps/workbench-ui/src/views/JobTrials.tsx](../../apps/workbench-ui/src/views/JobTrials.tsx)
- [apps/workbench-ui/src/views/JobServiceConsole.tsx](../../apps/workbench-ui/src/views/JobServiceConsole.tsx)
- [apps/workbench-ui/src/views/LaborMarket.tsx](../../apps/workbench-ui/src/views/LaborMarket.tsx)

## Work Breakdown

1. Before publication, use an independently prepared, approved engineering generation and its recorded provenance to test the installed service. After publication, the owner uses W01–W13 to trace an accepted correction, a private dataset, training, requalified inference and a second opt-in cycle.
2. Use the approved generation for a developer-authored job. Run a measured trial, a fresh validation, promotion and private use on another device. Bind a separate isolated sale and exact delivered report to the same approved service.
3. Use a redacted correlation record across steps. Keep source-specific private evidence on the owner's device. Rehearse controller stop, human review and a declined action. Repeat from a populated upgrade and a clean build.

## C.1 API Contract Trace

Join evidence references for workspace, source, lesson, dataset, trainer package, adapter, active generation, observed request, job digest, trial, service, grant, listing, purchase, acceptance and disposition. Existing APIs must supply the observed IDs. No new public endpoint for the private trace.

## C.2 Form Completeness Gate and accessibility

Expose a local timeline with evidence level and permission for each transition. An external caller sees only the agreed report and verifiable public receipt. A failed step offers recovery from the last safe state.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Complete W15 on separate engineering profiles using a clean build and an upgrade from 5.6.0. Verify state, consent, recovery and W14 without depending on W01–W13. The [owner run](execution.md#owner-installation-after-publication) after publication covers daily work with service and payment permissions disabled. A hard-coded reply fails the demonstration.
2. Repeat with team review refused, one withheld training source, a failed model and missing evidence. Observe correct refusal, retained baseline and no export.
3. Interrupt a call on revision A. Promote B, restart and resume A. Restore A for new work. Verify each result against its original digest and ensure no duplicate effects.
4. Have an independent reviewer trace one accepted delivery and one dispute to the exact authorized inputs and verifier result. Record test-network versus simulated evidence separately.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.8.1-1 through 37.8.1-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-e2e
npm run verify-phase37-job-services-lifecycle
npm run verify-governed-x402-pipeline
npm run verify-phase37-labor-market-and-provenance
```

## Risk Assessment and rollback

Missing correlation can conceal a substituted model or result. Halt at the broken link, restore the last eligible revision and repeat that stage and every dependent stage.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Integration and product QA | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Public training lineage | Scope boundary | Keep private correlation outside the caller and marketplace payloads. |
