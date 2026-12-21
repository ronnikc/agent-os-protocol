<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.6.8 | Team review, private recall and learning rights

**Phase:** 37 / AO-37F

**Target Release:** v5.8.0

**Status:** Implemented (PR pending CI / independent review)

**Created:** 2026-12-20

**Priority:** Required for v5.8.0

**Trace:** 8F · Team feedback · [Release sequence and gates](execution.md)

## Goal

Make a verified team rescue useful to later local training only when the owner and applicable source rights permit reuse.

## Dependencies

Use the accepted outputs of [37.6.7](sprint-37.6.7.md) in the v5.8.0 candidate. Resolve missing evidence before declaring the release ready. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [packages/lobby-server/src/hybrid-feast-router.ts](../../packages/lobby-server/src/hybrid-feast-router.ts)
- [packages/lobby-server/src/feast-dag-dispatcher.ts](../../packages/lobby-server/src/feast-dag-dispatcher.ts)
- [packages/lobby-server/src/watercooler-bus.ts](../../packages/lobby-server/src/watercooler-bus.ts)
- [packages/forge/src/teacher-student-distiller.ts](../../packages/forge/src/teacher-student-distiller.ts)
- [apps/workbench-ui/src/views/SwarmFeast.tsx](../../apps/workbench-ui/src/views/SwarmFeast.tsx)
- [apps/workbench-ui/src/views/WatercoolerPanel.tsx](../../apps/workbench-ui/src/views/WatercoolerPanel.tsx)

## Work Breakdown

1. Dispatch a dependency graph across two workstations. Pin model capability, destination, provider terms, cost and the maximum allowed retries. Pause when data, model or budget permission is absent.
2. Record the original attempt, reviewed correction and independent task outcome. Filter by capture permission, reuse license, workspace, purpose and source. Link eligible SFT or preference rows to the next private batch.
3. Bind room membership, node identity, author evidence and expiry to every insight. Recheck access at delivery, search, cache and recall. Purge revoked access on reconnect and reject duplicate graph completions.

## C.1 API Contract Trace

Trace Workstation Bridge through the lobby router and Watercooler to the Forge queue. Proposed review record carries task reference, attempt, permitted destination, consent revisions, outcome and reusable scope. Signatures identify only their actual signers. Persist identifiers separately from private content.

## C.2 Form Completeness Gate and accessibility

Test actual Save Routing Policy, Trigger Sweep, Escalate and Pin Beacon controls with valid, missing, denied and pending inputs. Show who receives the review, data categories, maximum cost, measured usage, explicit reuse permission, room status and a reason for every exclusion. Disclose simulated providers.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. With escalation denied, induce a stall and observe zero external calls. Permit review alone and confirm no training rows. Add permitted reuse and verify exactly one independently accepted example in the next batch.
2. Disconnect and resume a participant mid-graph. Preserve completed work and account for all attempts without double billing. Neither participant can approve its own claimed success.
3. Remove a member online and offline. Prove no further insights via delivery, history, search, cache or recall. Enforce 280 characters per beacon and 400 tokens per turn.
4. Exercise the original authorized inventory and SOC review schedules on isolated fixtures. Record reviewer decisions. Never deploy a suggested change without approval.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.6.8-1 through 37.6.8-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-feast-and-swarms
npm run verify-phase37-feast-dag
npm run verify-phase37-feast-relay-bridge
npm run verify-phase37-watercooler
```

## Risk Assessment and rollback

An old room cache can outlive permission. Drop cached entries, stop escalation and invalidate dependent unapproved datasets. Continue local work when permitted.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Hybrid routing and room access | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Broadening teacher rights by participation | Scope boundary | Require an explicit purpose and compatible license for each source. |
