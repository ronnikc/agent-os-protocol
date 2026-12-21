<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.6.9 | Hardware qualification and independently scored rewards

**Phase:** 37 / AO-37F

**Target Release:** v5.8.0

**Status** · Implementation under independent review. Hardware matrix evidence belongs to engineering on separate hardware. [Owner installation follows 6.0.0 publication](execution.md#owner-installation-after-publication).

**Created:** 2026-12-20

**Priority:** Required for v5.8.0

**Trace:** 8G · Device evidence · [Release sequence and gates](execution.md)

## Goal

Document which training recipes, model formats and validation tools actually work, including resource failures and recovery on each supported backend.

## Dependencies

Use the accepted outputs of [37.6.8](sprint-37.6.8.md) in the v5.8.0 candidate. Resolve missing evidence before declaring the release ready. Start collecting the hardware matrix during 37.6.0. The separate role of this sprint is to close all remaining rows. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [packages/forge/src/grpo-formal-bridge.ts](../../packages/forge/src/grpo-formal-bridge.ts)
- [packages/forge/src/model-tuner-and-worker.ts](../../packages/forge/src/model-tuner-and-worker.ts)
- [packages/forge/worker](../../packages/forge/worker)
- [packages/loop/src/formal-invariant-verifier.ts](../../packages/loop/src/formal-invariant-verifier.ts)
- [packages/loop/src/defensive-red-blue-preset.ts](../../packages/loop/src/defensive-red-blue-preset.ts)

## Work Breakdown

1. Record separate rows for Windows and Linux Radeon 8060S Vulkan inference, ROCm inference and training, CUDA, Apple MLX training, Metal inference and CPU notebook preparation. Record actual device, OS, driver, runtime and reviewed dependency lock. Only report results for measured configurations. An unmeasured 8060S row stays unverified until tested independently or during the later owner run.
2. Exercise LoRA, QLoRA, SFT, DPO, ORPO and GRPO where specified. Show sparse model presets, actual context, offload, attention, KV cache, sampling and template settings. Treat a plan estimate separately from applied settings.
3. Run bounded property checks and approved Lean and Z3 cases per completion. Record tool versions, exit status, score and proof reference. Independently requalify merged and quantized GGUF or MLX output under the exact serving backend.

## C.1 API Contract Trace

Panel Forge tune, quantize, train, merge, qualify and evaluate handlers consume one immutable profile. Correlate worker run, completion ID, checker digest, reward and final artifact. A missing required checker records blocked and cannot yield a passing score.

## C.2 Form Completeness Gate and accessibility

Display support per device and recipe, estimated versus observed resources, dependencies, progress, cancel, last checkpoint and the reason a combination is unavailable. Never use a single GPU badge for all backends.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. On each claimed training row complete an actual step, checkpoint, reload, inference, cancellation and memory exhaustion recovery. Record failed combinations separately. Keep original hardware targets open until measured.
2. Two different completions for one prompt receive their own independently verified scores. A timeout, skipped tool or malformed certificate cannot count as a pass or reward.
3. Change a tuning parameter and prove the runtime applied it. Require post-conversion tool qualification and blind comparison. A regression leaves the active model unchanged.
4. Exercise the worker from the installed build under the supported isolation mode. Missing prerequisites must be visible. Check dependency and artifact licenses independently before use.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.6.9-1 through 37.6.9-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-forge-hardware
npm run verify-phase37-forge-limitations
npm run verify-phase37-forge-managed-server
npm run verify-phase37-forge-training
npm run verify-phase37-feast-and-swarms
```

## Risk Assessment and rollback

An unsupported backend can appear healthy after fallback. Record effective device and stop on mismatch. Restore the verified profile, checkpoint and worker lock.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Forge workers and verification | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Support extrapolated from a related device | Scope boundary | Publish results per measured combination only. |
