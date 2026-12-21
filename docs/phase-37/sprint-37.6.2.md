<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.6.2 | Runnable trainer packages and paired return

**Phase:** 37 / AO-37F

**Target Release:** v5.8.0

**Acceptance timing** · The owner will run W07–W09 [after 6.0.0 publication](execution.md#owner-installation-after-publication). Retain the criteria below for the installed run. Verify implementation, regression and safety checks during this sprint.

**Created:** 2026-12-20

**Priority:** Required for v5.8.0

**Trace:** 7D · [W07–W09](windows-learning-acceptance.md) · [Release sequence and gates](execution.md)

## Goal

Create a notebook with real approved training data from Desktop, complete training and return an adapter to the same laptop without hand-editing files or copying credentials.

## Dependencies

Use the accepted outputs of [37.6.1](sprint-37.6.1.md) in the v5.8.0 candidate. Resolve missing evidence due for this release. Carry deferred Windows observations forward explicitly. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [apps/workbench-ui/src/views/ForgeStudio.tsx](../../apps/workbench-ui/src/views/ForgeStudio.tsx)
- [packages/forge/src/notebook-exporter.ts](../../packages/forge/src/notebook-exporter.ts)
- [packages/forge/src/candidate-import.ts](../../packages/forge/src/candidate-import.ts)
- [packages/forge/src/uv-worker-runner.ts](../../packages/forge/src/uv-worker-runner.ts)
- [agent-os/scripts/panel-routes/forge-import-routes.ts](../../agent-os/scripts/panel-routes/forge-import-routes.ts)

## Work Breakdown

1. Generate a versioned manifest with base and tokenizer revisions, recipe, seed, approved environment lock, rights, permitted purpose and destination, train split digest, memory plan, expected output paths, import steps and checksums. Keep holdouts local and separate.
2. Offer synthetic rehearsal, private local notebook or managed worker, and separately authorized non-private export. Run a real training step, checkpoint, resume and finish. Report actual compute location. An external run never establishes Windows GPU support.
3. Add a paired return flow to Studio with a folder picker. Match the original manifest. Stage bounded data files only, verify format, integrity and base compatibility, then register once. Require an explicit compatible merge or conversion where needed.

## C.1 API Contract Trace

POST /api/forge/notebook or /api/forge/train → GET /api/forge/runs/:runId and stream. Paired POST /api/forge/imports → GET /api/forge/imports/:runId → POST /api/forge/imports/:runId/requalify. Persist source package, output digest and actual served identity. Repeated return of identical bytes resolves one candidate.

The generated notebook pins its direct dependencies. Inspect the host inventory with forge_environment() and review unresolved licenses, wheel versions and model terms separately. Training checks the direct pins, resolves model and tokenizer references to immutable commits, and writes agent-os-forge-environment.json in the notebook runtime. Use its SHA-256 as REVIEWED_ENVIRONMENT_SHA256 to require the same resolved inventory on a repeat. A completed run also writes agent-os-forge-evidence.json next to the output directory. Retain both files locally with the reviewed notebook. Verify the package manifest checksum, runtime digest, exact revisions and individual output hashes independently before import. Do not put these files in the adapter folder or treat host-supplied metadata as proof of rights. A dry run provides no environment qualification.

## C.2 Form Completeness Gate and accessibility

Show row count, exclusions, license, destination, disk, model, recipe, seed and artifact summary before creation. Distinguish Download, Train, Cancel, Resume, Import and Requalify. Keep activation separate.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Execute the generated notebook with a permitted repository on compatible private compute. Show nonempty changed adapter, checkpoint reload, locally served inference and a live 20-case requalification. Synthetic data alone fails this test.
2. Generate both Colab and Kaggle packages offline. Verify no private examples, absolute paths, identities or test answers. Require explicit non-private export permission and record at least one authorized external notebook round trip for the claimed path.
3. Reject a mismatched base, modified manifest, incompatible tensor shape, unapproved file type or path outside the selected folder. Restart mid-import and verify no partial candidate becomes active.
4. Cancel and resume on the exact input snapshot. Simulate disk exhaustion and a failed conversion. Keep diagnostics and the last complete checkpoint, with no fallback to a paid model.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.6.2-1 through 37.6.2-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-forge-training
npm run verify-phase37-forge-import
npm run verify-phase37-forge-managed-server
```

## Risk Assessment and rollback

An imported file could be treated as runnable code. Accept approved data formats only and never execute package hooks. Remove incomplete staging, retain the prior server and retry by package identity.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Forge Studio and training worker | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Unattended upload or automatic activation | Scope boundary | Require separate authorization for export and reviewed promotion. |
