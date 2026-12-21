<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.7.3 | One purchase, one paid service invocation

**Phase:** 37 / AO-37G

**Target Release:** v5.9.0

**Status:** Planned

**Created:** 2026-12-20

**Priority:** Required for v5.9.0

**Trace:** 9D · PayOnce · [Release sequence and gates](execution.md)

## Goal

Bind one authorized purchase to a specific service revision, separate the buyer payment from the owner's inference costs and recover the same delivery after interruption.

## Dependencies

Use the accepted outputs of [37.7.2](sprint-37.7.2.md) in the v5.9.0 candidate. Resolve missing evidence before declaring the release ready. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [packages/concordium-commerce/src/governed-x402-pipeline.ts](../../packages/concordium-commerce/src/governed-x402-pipeline.ts)
- [packages/concordium-commerce/src/order-engine.ts](../../packages/concordium-commerce/src/order-engine.ts)
- [packages/concordium-commerce/src/payee-verification.ts](../../packages/concordium-commerce/src/payee-verification.ts)
- [packages/lobby-server/src/job-services-runtime.ts](../../packages/lobby-server/src/job-services-runtime.ts)
- [packages/lobby-server/src/routes/x402-services-routes.ts](../../packages/lobby-server/src/routes/x402-services-routes.ts)

## Work Breakdown

1. Persist buyer, seller, purchase, canonical input digest, listing and service revisions, fee terms, provider fingerprint, delivery policy and verifier before charge. Enforce uniqueness across processes. A changed request never inherits an earlier payment.
2. Maintain separate price, fees, buyer holds, owner inference reserve, measured actual cost, failed attempts and refund records by currency and UTC window. Use integer atomic units and pinned conversion quotes. Keep unresolved holds across midnight.
3. Persist state before dispatch. Map confirmed payment to one durable service operation with a stable provider key and read-only recovery. Store deliverable digest, private access and independent acceptance separately. Without provider idempotency or reliable lookup, stop on uncertain delivery.

## C.1 API Contract Trace

The x402 merchant resolves the signed quote, then invokes the approved revision through a server-owned binding. Keep buyerPaymentEnabled false for the private flow. Expose the original receipt for an identical authorized retry. Reject a reused key with changed intent and never reveal another caller's result.

## C.2 Form Completeness Gate and accessibility

Show one order timeline with payment, work, artifact access, acceptance and reimbursement. Display outstanding holds and an explicit recovery action without offering another purchase as a retry.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Send two identical calls concurrently and after a hard restart. Assert one authorized settlement, one logical execution and one recorded result. A changed input, payee, price or execution fingerprint conflicts before effects.
2. Use 100 units of capacity and two 60-unit holds. Only one succeeds. Repeat with same-asset and separate fees, USD limits, zero owner caps, prior spending, nested grants, unknown cost and rollover. Reconcile exact ledger deltas.
3. Interrupt before and after payment, dispatch and result persistence. Show independent counters for actual calls, charges and lookups. Use the recovery cases in 37.7.5. No retry can select a newer revision.
4. Retest I-JSON keys and values and fixed and chunked 1 MiB limits. At the boundary parse valid input. One byte over returns complete 413 JSON with zero settlement, provider dispatch or mutation.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.7.3-1 through 37.7.3-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-governed-x402-pipeline
npm run verify-payee-vop-and-delivery
npm run verify-phase35-x402-marketplace
npm run verify-phase37-job-services-lifecycle
```

## Risk Assessment and rollback

An ambiguous external effect cannot be safely replayed. Pause admission for that operation, preserve the full hold and reconcile by original identity. Never reset the ledger on unreadable storage.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Order engine and accounting | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Automatic repurchase after timeout | Scope boundary | Require independent resolution and a new owner decision for any different purchase. |
