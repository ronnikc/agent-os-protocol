<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.6.0 | Windows installation and local inference

**Phase:** 37 / AO-37F

**Target Release:** v5.8.0

**Acceptance timing** · The owner will run W01–W03 [after 6.0.0 publication](execution.md#owner-installation-after-publication). Retain the criteria below for the installed run. Verify implementation, regression and safety checks during this sprint.

**Created:** 2026-12-20

**Priority:** Required for v5.8.0

**Trace:** 7B · [W01–W03](windows-learning-acceptance.md) · [Release sequence and gates](execution.md)

## Goal

Run a useful local task offline from an installed Windows build with no Agent OS checkout, admin shell or cloud credential. Establish what the laptop can actually load before offering training.

## Dependencies

Begin after v5.7.0 is published and its distribution checks pass. Reserve devices, notebook resources and independent reviewers now. Track external prerequisites for 37.7.5 without enabling any network effects. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [apps/desktop/src-tauri](../../apps/desktop/src-tauri)
- [apps/workbench-ui/src/views/ForgeStudio.tsx](../../apps/workbench-ui/src/views/ForgeStudio.tsx)
- [packages/forge/src/model-tuner-and-worker.ts](../../packages/forge/src/model-tuner-and-worker.ts)
- [agent-os/scripts/panel-routes/forge-routes.ts](../../agent-os/scripts/panel-routes/forge-routes.ts)

## Work Breakdown

1. Install as a standard user in a path containing spaces and non-ASCII characters. Resolve the bundled UI, sidecar, worker, fonts and recovery Panel from installed resources. Preserve existing workspace boundaries.
2. Detect CPU, GPU, driver, usable shared and dedicated memory, disk and model format. Estimate weights, context, KV cache and OS headroom separately. Offer an explicit model download with source, license, size and checksum, or import a local file.
3. Pin the runtime binary, artifact, tokenizer, template and tool policy. Show the process that loaded the model. Stop only an owned instance and re-check identity on reconnect. Label unverified external aliases.

## C.1 API Contract Trace

Panel GET /api/forge/hardware → POST /api/forge/servers/start → /servers/verify → POST /api/forge/qualify under the same Forge prefix. Return actual backend, profile, observed identity and capability. A memory estimate is planning data. Only a verified process can attest loaded weights.

## C.2 Form Completeness Gate and accessibility

Model and format selector, device, context, resource preview, explicit download consent, Start, Stop and Qualify. Announce progress and explain unavailable isolation or accelerators with a local alternative.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Install, disconnect networking, open a permitted repository and complete one real local edit with a test. Reopen after reboot. Prove zero external provider requests and record the actual inference digest both times.
2. Run all 20 tool tasks. Cover Hermes, Qwen, Llama, Mistral and JSON formats where supported. Reject invalid, ambiguous or disallowed calls before dispatch. Keep unqualified models out of autonomous work.
3. Exercise low memory, a busy port, a missing binary and a replaced artifact. The last valid profile stays usable and diagnostics show the failed prerequisite. No silent download or provider switch.
4. Record installer digest, cold start, first token, tokens per second, memory peak, qualification by case and backend. Use the published Windows build on the owner’s laptop and record any comparison profile separately.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.6.0-1 through 37.6.0-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-workbench-packaging
npm run verify-phase37-forge-hardware
npm run verify-phase37-forge-managed-server
npm run verify-phase37-forge-harness
```

## Risk Assessment and rollback

A stale endpoint can misidentify weights. On mismatch stop new work, restore the last verified profile and verify one inference. Leave other processes running.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Desktop and local model runtime | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Automatic cloud fallback | Scope boundary | Offer a separate, explicit choice outside this local workflow. |
