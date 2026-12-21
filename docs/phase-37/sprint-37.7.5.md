<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.7.5 | Settlement, fulfillment and escrow recovery

**Phase:** 37 / AO-37G

**Target Release:** v5.9.0

**Status:** Planned

**Created:** 2026-12-20

**Priority:** Required for v5.9.0

**Trace:** 9F · Independent finality · [Release sequence and gates](execution.md)

## Goal

Prove recovery after a lost response without confusing uncertain payment with a paid order awaiting delivery. Require independent escrow evidence for every enabled rail.

## Dependencies

Use the accepted outputs of [37.7.4](sprint-37.7.4.md) in the v5.9.0 candidate. Resolve missing evidence before declaring the release ready. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [packages/concordium-commerce/src/verifier-escrow.ts](../../packages/concordium-commerce/src/verifier-escrow.ts)
- [packages/concordium-commerce/src/pll-escrow-transport.ts](../../packages/concordium-commerce/src/pll-escrow-transport.ts)
- [packages/concordium-commerce/src/agent-labor-market.ts](../../packages/concordium-commerce/src/agent-labor-market.ts)
- [packages/concordium-commerce/src/governed-x402-pipeline.ts](../../packages/concordium-commerce/src/governed-x402-pipeline.ts)
- [docs/escrow-lifecycle.md](../../docs/escrow-lifecycle.md)

## Work Breakdown

1. Use disjoint immediate-payment and escrow state machines. Record the exact supported network, asset, deployed adapter, verifier and finality rule. Persist a unique disposition claim before broadcast. Store provider operation reference and reconcile via authoritative observation.
2. Keep payment, delivery, acceptance, artifact availability and escrow outcome independent. Do not trigger work from an unknown payment. Stop automatic fulfillment on explicit reconciliation. Preserve the original identity for reads.
3. Pin a local recovery profile independent of draft #647. Validate transport, wallet and SDK compatibility on a separately authorized test deployment. Capture redacted confirmations for funding, release, return, hold and lost responses. Keep simulator state separate.

## C.1 API Contract Trace

Map provider responses to a durable observation journal. Treat recovery-signal as a request to check the original operation. Only verified evidence can move a hold. Reject different operation kinds or amounts on replay. Return pending without scheduling unauthorized effects.

## C.2 Form Completeness Gate and accessibility

Display settlement uncertainty separately from delivery reconciliation. Show the last observed reference, date, reason, next permitted action and unresolved amount. Disable conflicting actions while a disposition remains pending.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Exercise #3848 with 409 operation_in_flight and Retry-After then 503 payment_unresolved without Retry-After. Retain one purchase and its reserve. Observe no new charge, refund or fulfillment. Resolve to one confirmed settlement. A 606-second observation sets no threshold.
2. Only after payment confirmation exercise #4774 with 202 reconciliationRequired true and no Retry-After. Pause automatic fulfillment, prove zero extra provider calls during repeated checks and restart, then recover the original result.
3. Kill the worker after escrow broadcast. Race another worker and contradictory returns. Establish a single finalized outcome by independent lookup. Require finalized funding first and a hold through dispute. Never apply escrow release to an immediate payment.
4. For Hedera require node-specific evidence and authoritative coverage of the entire validity window after expiry before confirmed absence. Incomplete evidence stays unknown. A new transaction needs a fresh decision. Prove Concordium lock and asset support separately.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.7.5-1 through 37.7.5-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-escrow-settlement
npm run verify-escrow-contract-spec
npm run verify-governed-x402-pipeline
npm run verify-x402-chain-verifier
npm run verify-phase37-labor-market-core
```

## Risk Assessment and rollback

If finality or rail support cannot be proved, disable new funding on that rail, retain obligations, reconcile read-only and block the corresponding release claim. A simulated transaction cannot close an external evidence requirement.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Settlement adapters and reconciliation | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Authorization to move funds | Scope boundary | Use offline and isolated fixtures here. Any network exercise requires separate approval and controlled resources. |
