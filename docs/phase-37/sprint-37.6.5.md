<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.6.5 | Author jobs and verify unfamiliar inputs

**Phase:** 37 / AO-37F

**Target Release:** v5.8.0

**Status:** Implemented (PR pending CI / independent review)

**Created:** 2026-12-20

**Priority:** Required for v5.8.0

**Trace:** 8B+8C · Custom definitions · [Release sequence and gates](execution.md)

## Goal

Allow an independent developer to define two new job families using the installed editor without changing Agent OS or adding an application comparator branch.

## Dependencies

Use the accepted outputs of [37.6.4](sprint-37.6.4.md) in the v5.8.0 candidate. Resolve missing evidence before declaring the release ready. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [packages/protocol-core/src/job-trials.ts](../../packages/protocol-core/src/job-trials.ts)
- [packages/protocol-core/src/job-services.ts](../../packages/protocol-core/src/job-services.ts)
- [agent-os/scripts/job-trials-service.ts](../../agent-os/scripts/job-trials-service.ts)
- [apps/workbench-ui/src/views/JobTrials.tsx](../../apps/workbench-ui/src/views/JobTrials.tsx)

## Work Breakdown

1. Keep v1.0 bytes, hashes and comparators valid. Introduce a versioned declarative schema with typed required and optional fields, units, output shape, permitted tools, synthetic examples, checks, destinations and explicit pause reasons. Store immutable revisions and canonical digests.
2. Compile a bounded rule set for required evidence, integer minor units, quantities, arithmetic, ranges, equality, joins, uniqueness, source references and unknowns. Bound depth, collections, numeric precision and work. Disallow executable clauses. Derive expected answers independently of the model.
3. Add create, edit, validate, preview, sanitized export and import as an untrusted draft. A semantic edit creates a new revision and invalidates qualification. Bind private instructions by local reference. Resolve tool IDs from the current workspace policy.

## C.1 API Contract Trace

Proposed paired Panel /api/job-definitions, /:id/revisions and /:id/validate under that collection. Accept schema version, expected parent and definition. Return digest, structured field errors and per-example outcomes. Reject unsupported versions and conflicting parents. Prevent imported authority and hidden instructions.

## C.2 Form Completeness Gate and accessibility

Show the input, output, evidence and rule editors side by side with the generated preview. Link each invalid field to the rule and example. Explain exactly which eligibility records will be invalidated.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. A developer builds invoice-to-PO matching and release-note evidence review in a stock installation. Export and reimport elsewhere. Canonical public content survives. Credentials, owner examples, grants and private history do not transfer.
2. Use three items at 125 minor units with 25 shipping. Expect 400, then 375 with explicit zero shipping. Missing shipping, duplicate IDs, incompatible currencies and unclear rounding pause. A claimed 399 fails independent arithmetic.
3. Require a release-note claim to reference an actual change and passing evidence. Unsupported claims fail. Missing source data pauses. A valid new commit changes the report without new code.
4. Round-trip both shipped job definitions unchanged. A rule edit, unsupported operator, unsafe numeric result, excessive input or missing permission produces no eligible trial.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.6.5-1 through 37.6.5-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-job-trials-replay
npm run verify-phase37-job-services-execution
```

## Risk Assessment and rollback

Version drift can silently change answers. Retain old verifier versions for pinned work and revert the active draft pointer. Refuse to substitute an unavailable verifier.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Protocol contracts and Workbench editor | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Executable third-party plugins | Scope boundary | Keep the rule language bounded and data-only. |
