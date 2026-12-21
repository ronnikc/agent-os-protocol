<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.6.11 | Controller reliability and installed release evidence

**Phase:** 37 / AO-37F

**Target Release:** v5.8.0

**Acceptance timing** · The owner will run W01–W13 [after 6.0.0 publication](execution.md#owner-installation-after-publication). Retain the criteria below for the installed run. Verify implementation, regression and safety checks during this sprint. The separate 200-iteration controller benchmark remains with engineering.

**Created:** 2026-12-20

**Priority:** Required for v5.8.0

**Trace:** 7G+7H · Windows release gate · [Release sequence and gates](execution.md)

## Goal

Make Take Over reliable under load and verify the installed 5.8.0 workflow before closing this release.

## Dependencies

Use the accepted outputs of [37.6.10](sprint-37.6.10.md) in the v5.8.0 candidate. Resolve missing evidence due for this release. Carry deferred Windows observations forward explicitly. Begin baseline measurements at installation. This sprint repeats them on the integrated candidate. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [packages/browser-tools/src/target-controllers.ts](../../packages/browser-tools/src/target-controllers.ts)
- [packages/local-sandbox](../../packages/local-sandbox)
- [apps/workbench-ui/src/views/LiveViewport.tsx](../../apps/workbench-ui/src/views/LiveViewport.tsx)
- [agent-os/scripts/benchmark-takeover.ts](../../agent-os/scripts/benchmark-takeover.ts)
- [docs/benchmarks.md](../../docs/benchmarks.md)

## Work Breakdown

1. Separate immediate revocation of local dispatch from longer termination and acknowledgement. Persist the epoch of the active grant. Revalidate before every action and require explicit handback after stop.
2. Apply identical credential isolation, scoped session expiry and authority checks to Computer, Browser and Terminal in Native, Codex and Lite modes. Test actual NOCA or OpenShell drivers where advertised. Refuse unsupported isolation without silent fallback.
3. Book independent engineering devices and external dependencies at release entry. Exclude the owner's post-publication machine. Maintain a named owner, build and result for every missing item including independent commerce evidence due in 5.9. At exit record W01–W13 as deferred to the owner after verified 6.0.0 publication.

## C.1 API Contract Trace

Trace controller actions through Live Viewport, policy, grant and driver. Report request time, acknowledged time, last dispatch, local abort and observed remote completion separately. Preserve redacted receipts. Unknown remote completion remains pending.

## C.2 Form Completeness Gate and accessibility

Keep Take Over and emergency stop usable even when another action is loading. Show target, mode, pending command, last confirmed state and keyboard handback. Explain any unavailable driver or same-user boundary.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. The stop and revoke controls must remain available. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Repeat 200 measured iterations per busy and idle row on a named engineering Windows host. Report p50, p95, maximum and warm-up separately. Require p95 acknowledgement and local abort below 100 ms. Compare to the 127.8 and 165.0 ms busy terminal misses.
2. Stop during a pending action, expire the grant and reconnect. Assert zero new dispatch before explicit handback. Confirm unknown remote completion is visible. Use a safe instrumented target for manual Computer evidence.
3. Verify absence of long-lived credentials from child processes, logs and replay. Mandatory isolation unavailable must prevent the protected action. Repeat on each advertised driver.
4. Review all 5.8.0 sprint records. Verify the two author-defined job types and the form and MCP paths with evidence at the level actually tested. Carry the installed second cycle, active inference and owner service evidence into W01–W13. Do not count a skipped or deferred test as passed.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.6.11-1 through 37.6.11-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-noca-isolation
npm run verify-phase37-controller-capabilities
npm run verify-phase37-controller-drivers
npm run verify-phase37-isolation-drivers
npm run verify-phase37-panel-hardening
```

## Risk Assessment and rollback

A slow driver can hold up stop. Revoke the dispatch epoch first, quarantine the driver and require operator handback. Restore the last verified driver configuration before reuse.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Controller and isolation runtime | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Claiming remote cancellation on local acknowledgement | Scope boundary | Show termination evidence or leave completion unresolved. |
