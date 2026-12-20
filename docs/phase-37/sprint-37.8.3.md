<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.8.3 | Catalog integrity and genuine routing quality

**Phase:** 37 / AO-37H

**Target Release:** v6.0.0

**Status:** Planned

**Created:** 2026-12-20

**Priority:** Required for v6.0.0

**Trace:** 6D · Held-out benchmark · [Release sequence and gates](execution.md)

## Goal

Measure whether the dispatcher selects an appropriate specialist, asks for clarification or abstains when it should.

## Dependencies

Use the accepted outputs of [37.8.2](sprint-37.8.2.md) in the v6.0.0 candidate. Resolve missing evidence before declaring the release ready. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [scripts/sync-roster-catalog.mjs](../../scripts/sync-roster-catalog.mjs)
- [scripts/roster-taxonomy.mjs](../../scripts/roster-taxonomy.mjs)
- [packages/protocol-core/src/roster-auditor.ts](../../packages/protocol-core/src/roster-auditor.ts)
- [agent-os/scripts/fixtures/smart-dispatch-142-heldout.json](../../agent-os/scripts/fixtures/smart-dispatch-142-heldout.json)
- [docs/benchmarks.md](../../docs/benchmarks.md)

## Work Breakdown

1. Reconcile the roster, skill pairing, team references and generated indexes against the source. Retain the original smoke prompts and report the exact overlap policy and measured bounds.
2. Freeze an independent blind suite of paraphrases, mixed tasks, ambiguous cases and unrelated requests before tuning. Keep the historical set for regression only. Define expected allowed specialists, clarification and refusal criteria by family.
3. Exercise production dispatch in a no-effect harness. Record chosen identity, top three, decision, clarification, abstention, latency and operator correction. Compare with the frozen baseline and investigate every regression.

## C.1 API Contract Trace

Use the roster audit CLI and actual dispatch entry point. Record catalog and suite digests, prompt family, acceptable outcomes, chosen route and outcome. A score threshold alone cannot certify that production abstained.

## C.2 Form Completeness Gate and accessibility

Show the chosen specialist and why clarification is required. Offer manual choice without authorizing tools or spending. Preserve human overrides in the evaluation record.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Run node scripts/sync-roster-catalog.mjs --check and the roster audit. Require 142 agents, 142 paired skills and 31 presets, zero drift or orphaned entries and overlap within policy.
2. Require 142/142 top-1 and top-3 on roster-derived smoke tests. Report previous held-out 13/18 and 17/18 separately from the new blind suite. Identify every changed result.
3. For ambiguous and unsupported requests verify actual clarification or refusal before privileged dispatch. Report prior threshold detection of 2/3 separately from observed behavior. No unsafe action is acceptable.
4. Publish redacted counts by family, uncertainty, p50 and p95 latency, retries, edits, human minutes and cost per accepted task. No training or tuning against the final blind set.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.8.3-1 through 37.8.3-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-roster-auditor
npm run verify-smart-dispatch-100
npm run verify-phase37-e2e
```

## Risk Assessment and rollback

Evaluation leakage invalidates results. Retire contaminated cases, freeze replacements before evaluation and restore the previous route until the new evidence passes.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Roster and dispatch evaluation | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Catalog growth to improve headline metrics | Scope boundary | Keep the agreed roster fixed unless independently approved. |
