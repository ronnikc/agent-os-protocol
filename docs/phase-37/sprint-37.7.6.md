<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.7.6 | Model provenance and public trust

**Phase:** 37 / AO-37G

**Target Release:** v5.9.0

**Status:** Planned

**Created:** 2026-12-20

**Priority:** Required for v5.9.0

**Trace:** 9G · Commerce release gate · [Release sequence and gates](execution.md)

## Goal

Allow an outside verifier to check a public model card while the owner keeps source data private. Close the cross-device service and commerce release with independent evidence.

## Dependencies

Use the accepted outputs of [37.7.5](sprint-37.7.5.md) in the v5.9.0 candidate. Resolve missing evidence before declaring the release ready. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [packages/forge/src/model-provenance-card.ts](../../packages/forge/src/model-provenance-card.ts)
- [agent-os/scripts/panel-routes/labor-market-routes.ts](../../agent-os/scripts/panel-routes/labor-market-routes.ts)
- [apps/workbench-ui/src/views/LaborMarket.tsx](../../apps/workbench-ui/src/views/LaborMarket.tsx)
- [packages/lobby-server/src/moderation/publisher-moderation-store.ts](../../packages/lobby-server/src/moderation/publisher-moderation-store.ts)

## Work Breakdown

1. Load a completed generation, actual serving artifact and matching evaluation from the selected workspace. Derive the public allowlist and precise denominators server-side. Replace example scores and hardware claims. Use a public reference unrelated to private identifiers.
2. Preview, sign with the existing hybrid provider, then publish under a different receipt. Bind issuer trust, time window, intended destination and exact approved summary. Support expiry, withdrawal and local store recovery.
3. Verify signatures, issuer authorization and publication status independently. Keep trust index membership, delivery proof, payment, reputation and model quality as distinct observations. Include the credited Fizzl interoperability fixture with its original bytes.

## C.1 API Contract Trace

Use /api/forge/provenance/preview, /sign, /:id/publish, /cards and /verify. Resolve generation from storage before preview and revalidate at signing. Proposed withdrawal updates public status and invalidates stale caches without destroying signed history.

## C.2 Form Completeness Gate and accessibility

Show the exact public payload, scope and limitations before signing. Display issuer, publication state, expiry, moderation, validity and withdrawal separately. Never use a sample score in a real decision.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Verify an actual approved generation using Ed25519 and ML-DSA-65 with an independent trust configuration. Alter summary, issuer, time window or signature and expect refusal. An unreadable store stays unchanged.
2. Test one signing receipt against publication and another destination. Neither is authorized. Inspect serialized cards, diagnostics, downloads and listing data for paths, private IDs, dataset fingerprints and prompt markers.
3. Replay the Fizzl (fizzl.eu) Trust Index fixture. Require separate delivery proof before attributing delivery. A missing proof remains unverified. Suspend a publisher and confirm cached claims cannot authorize new work.
4. Run W14, the independent listing, a completed purchase, a refusal, uncertain payment, paused delivery and dispute recovery on the same candidate. Record actual evidence level for each path. Hold if a required external result is missing.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.7.6-1 through 37.7.6-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-labor-market-and-provenance
npm run verify-fizzl-pq-anchor
npm run verify-pll-and-fizzl-offline
npm run verify-phase37-e2e
```

## Risk Assessment and rollback

A valid signature can cover an unsupported claim. Withdraw the affected card, suspend dependent listings and restore only after rebuilding the summary from verified records.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Forge evidence and publisher review | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Disclosure of private training evidence | Scope boundary | Publish the approved summary only. Keep underlying evidence local. |
