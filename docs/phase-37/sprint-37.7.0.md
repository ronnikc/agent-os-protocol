<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.7.0 | Private access from a second machine

**Phase:** 37 / AO-37G

**Target Release:** v5.9.0

**Status:** Planned

**Created:** 2026-12-20

**Priority:** Required for v5.9.0

**Trace:** 9A · [W14](windows-learning-acceptance.md) · [Release sequence and gates](execution.md)

## Goal

Let a named colleague open the generated form or use authenticated MCP from a separate clean device after the owner restarts the host.

## Dependencies

Begin after v5.8.0 is published and its distribution checks pass. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [packages/lobby-server/src/server.ts](../../packages/lobby-server/src/server.ts)
- [packages/lobby-server/src/routes/job-services-routes.ts](../../packages/lobby-server/src/routes/job-services-routes.ts)
- [packages/lobby-server/src/job-services-runtime.ts](../../packages/lobby-server/src/job-services-runtime.ts)
- [agent-os/scripts/panel-routes/job-services-routes.ts](../../agent-os/scripts/panel-routes/job-services-routes.ts)
- [apps/workbench-ui/src/views/JobServiceConsole.tsx](../../apps/workbench-ui/src/views/JobServiceConsole.tsx)

## Work Breakdown

1. Keep the existing optional loopback listener unchanged. Provide a supported self-hosted TLS caller origin with stable DNS, health checks, renewal, persistent configuration and a narrow authenticated connection to the approved execution runner. Document setup and removal end to end.
2. Resolve trial evidence by authenticated owner and revision at the host. Transfer only the necessary service description and validated references. Keep Panel, Forge, operator keys, repository, training data and model control private.
3. Scope invitations to tenant, service, caller, actions, audience and expiry. Issue revocable credentials through an authenticated exchange. Recheck permission for invocation, result, streaming and comparison, including cached results. Apply bounded quotas.

## C.1 API Contract Trace

Caller GET /api/v1/job-services/:serviceId, POST /api/v1/job-services/:serviceId/invoke and POST /mcp/job-services reach one runtime. Keep grants and lifecycle mutations on the management surface. Resolve owner and caller server-side. Deny unavailable identity or missing trial resolution before dispatch.

## C.2 Form Completeness Gate and accessibility

Show verified caller URL, host health, named recipient, expiry, rights and revoke confirmation. Never place a bearer token in links, history or diagnostics. Show which requests may still be running.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Prepare an approved private service independently of the deferred W13 run. Use two OS accounts on physically separate test machines with no personal tunnel, owner credential or shared session. The [owner’s first installation](execution.md#owner-installation-after-publication) remains scheduled after 6.0.0 publication. Submit fresh inputs by form and MCP and record equivalent verified reports and actual backend identity.
2. Restart host and client. The same stable URL works. Rotate credentials. Prior grants, wrong audiences, expired access and revoked callers fail without new work or disclosure.
3. Pause or disconnect during a request. A same-key retry recovers only the authorized outcome. A new caller cannot read the first result. Withhold result access on revocation.
4. Document installation, backup, recovery and uninstall by a second operator. Show no access from the caller service to operator-only functions. A disabled deployment preserves existing local use.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.7.0-1 through 37.7.0-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-job-services-execution
npm run verify-phase37-job-services-sharing
npm run verify-phase37-job-services-lifecycle
npm run verify-phase37-operator-auth
```

## Risk Assessment and rollback

If the gateway loses the grant store or execution binding, stop admissions, revoke affected credentials and reconcile outstanding calls before re-enabling.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Service deployment and caller identity | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Public marketplace publication | Scope boundary | Keep private deployments unlisted until 37.7.1 and a separate decision. |
