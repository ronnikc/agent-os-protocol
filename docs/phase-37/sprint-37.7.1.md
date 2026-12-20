<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.7.1 | Seller Studio listing from a tested revision

**Phase:** 37 / AO-37G

**Target Release:** v5.9.0

**Status:** Planned

**Created:** 2026-12-20

**Priority:** Required for v5.9.0

**Trace:** 9B · Independent builder · [Release sequence and gates](execution.md)

## Goal

Let a developer publish a test listing for a new job on an isolated deployment and let a separate buyer discover and quote the exact revision.

## Dependencies

Use the accepted outputs of [37.7.0](sprint-37.7.0.md) in the v5.9.0 candidate. Resolve missing evidence before declaring the release ready. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [apps/website/services](../../apps/website/services)
- [apps/website/marketplace](../../apps/website/marketplace)
- [packages/lobby-server/src/moderation/publisher-moderation-store.ts](../../packages/lobby-server/src/moderation/publisher-moderation-store.ts)
- [packages/lobby-server/src/routes/x402-services-routes.ts](../../packages/lobby-server/src/routes/x402-services-routes.ts)
- [packages/concordium-commerce/src/x402-service-merchant.ts](../../packages/concordium-commerce/src/x402-service-merchant.ts)

## Work Breakdown

1. Select a validated revision. Construct a public descriptor with seller, service and definition revisions, execution fingerprint, input and output schemas, evidence policy, price, asset, network, fee terms, expiry and verifier. Exclude private examples, history and prompts.
2. Keep draft, preview, publisher authorization, moderation, visible, accepting payment, suspended and retired states distinct. Publication and changing price never enable wallet access or training. Record immutable versions and audit history.
3. Bind quotes to the listing revision and exact terms. Recheck eligibility before new work. Keep old accepted orders available for recovery when a listing changes, without silently dispatching a substitute.

## C.1 API Contract Trace

Proposed Seller Studio publish request references validated service revision, disclosure digest, price terms, destination and receipt. Resolve active owner, moderation and readiness in the lobby. Return the versioned listing. A stale preview conflicts. The existing HTTP 402 quote binds the public revision.

## C.2 Form Completeness Gate and accessibility

Render a buyer-view preview, seller identity, included evidence, price and fee currency, revision, refund terms and acceptance status. Separate free template previews from listings accepting payment. Support suspension reasons and accessible alerts.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. An independent builder creates a service from 37.6.5, privately validates it, publishes in an isolated test system and finds it through search and filtering on device two. No application edit is required.
2. Compare the quoted digest to the promoted revision. Change price, model, endpoint and seller separately. Old quotes fail closed before charge. Accepted work stays pinned.
3. Suspend the publisher, quarantine the service and retire a listing. All new entry points agree. Existing orders remain visible only to authorized participants with recovery actions.
4. Exercise publisher verification, moderation history, alerts, pagination and empty results. Scan public payloads and generated examples for private markers and owner-only metadata.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.7.1-1 through 37.7.1-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase35-x402-marketplace
npm run verify-phase37-marketplace-lobby-proxy
npm run verify-phase37-job-services-lifecycle
```

## Risk Assessment and rollback

Stale search results could offer unavailable work. Disable admission at the authoritative service and invalidate discovery caches. Restore only a reviewed revision with current permission.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Publishing and Marketplace | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Live public listing from test evidence | Scope boundary | Use isolated listings and require a separate publication decision. |
