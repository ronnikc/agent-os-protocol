<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.7.4 | Sub-hiring and evidence-based disputes

**Phase:** 37 / AO-37G

**Target Release:** v5.9.0

**Status:** Planned

**Created:** 2026-12-20

**Priority:** Required for v5.9.0

**Trace:** 9E · Workbench actions · [Release sequence and gates](execution.md)

## Goal

Complete the actual hire, approval, funding, verification and dispute paths through the installed Workbench. Verify server authority on every transition.

## Dependencies

Use the accepted outputs of [37.7.3](sprint-37.7.3.md) in the v5.9.0 candidate. Resolve missing evidence before declaring the release ready. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [apps/workbench-ui/src/views/LaborMarket.tsx](../../apps/workbench-ui/src/views/LaborMarket.tsx)
- [agent-os/scripts/panel-routes/labor-market-routes.ts](../../agent-os/scripts/panel-routes/labor-market-routes.ts)
- [packages/lobby-server/src/routes/labor-market-routes.ts](../../packages/lobby-server/src/routes/labor-market-routes.ts)
- [packages/concordium-commerce/src/agent-labor-market.ts](../../packages/concordium-commerce/src/agent-labor-market.ts)

## Work Breakdown

1. Resolve specialist DID, verified reputation and freshness, current policy, delegated scope, payment path, signer and approved verifier from authoritative records. Bind the job definition, evaluator, output digest requirements and child fee limits before any external effect.
2. Commit acceptance criteria before payment with independent time or ordering evidence. Check delivered bytes against the agreed digest and evaluate them independently. A matched hash alone cannot authorize settlement.
3. Store a signed dispute, evidence digest and frozen disposition. Validate distinct authorized arbiters, quorum, version, original terms and disposition. Reject self-arbitration and changed evidence. Persist the final decision before broadcasting through 37.7.5.

## C.1 API Contract Trace

Exercise /api/v1/labor-market/specialists, /commitments, /hire and /contracts/:id with approve, fund, verify-and-settle, dispute, resolve-dispute and recovery-signal. Use the full agreement in 37.5.0. A caller cannot supply the authoritative policy, finality or verdict. Bind operation ID to kind and digest.

## C.2 Form Completeness Gate and accessibility

Populate selectors from authorized records. Show scoped approval, funding observation, verifier output, evidence picker and quorum. Reject blank or placeholder digests. Complete every action through the actual server, including page two and recovery after refresh.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Exercise a valid fixed-price hire and refusal with a parent and two children. Verify fees, outstanding holds and reputation freshness. A stale policy or changed beneficiary prevents further effects.
2. Commit late, change one artifact byte and send a claimed success without verification. Hold missing or late evidence. A proven failed evaluation opens the signed dispute path. Confirm no release in each case.
3. Race release, return and a dispute. Freeze before collecting quorum. Reject duplicate votes, a vote for different terms and an ineligible arbiter. Show at most one final disposition.
4. Use an installed browser session to drive every transition with valid fixtures and refusal cases. Compare network requests and resulting stored records. Verify the UI presents pending, denied and completed states honestly.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.7.4-1 through 37.7.4-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-labor-market-core
npm run verify-phase37-labor-market-and-provenance
npm run verify-phase37-e2e
```

## Risk Assessment and rollback

A local snapshot cannot establish external ordering. Require independent confirmation or leave criteria_timing_unproven. Freeze uncertain contracts, preserve evidence and disable new hires on that route.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Labor Market and agreement verification | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Arbitration by the party requesting payment | Scope boundary | Require the agreed independent authorities. |
