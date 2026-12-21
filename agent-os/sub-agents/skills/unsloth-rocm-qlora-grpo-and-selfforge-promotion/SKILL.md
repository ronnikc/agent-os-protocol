Title: Unsloth/ROCm QLoRA, GRPO & SelfForge Zero-Regression Promotion
Keywords: selfforge-promotion-gate, moe-safe-expert-freezing, dependency-license-allowlist, rocm-peft-trl-supervisor, eval-regression-blocked, trusted-signer-model-receipt, generation-rollback-history, qlora-dpo-orpo-grpo-tuning
Agents: local-llm-finetuning-and-eval-specialist
When to use: Configure MoE-safe LoRA/QLoRA/DPO/GRPO jobs, audit training dependency licenses, supervise local GPU training runs, or execute receipt-bound SelfForge model promotions and rollbacks.
Version: 1.0.0
Last updated: 2026-12-19

# Unsloth/ROCm QLoRA, GRPO & SelfForge Zero-Regression Promotion

## Overview

Run license-gated local GPU fine-tuning under `@agent-os/forge` with zero silent cloud fallback, MoE-safe expert freezing, streaming telemetry, idempotent cancellation, and a frozen-suite promotion gate where required regressions always block activation.

## Workflow

1. **Gate Licenses & Grants:** Verify resolved Python wheels against `ALLOWED_TRAINING_LICENSES` (rejecting AGPL-3.0, GPL-3.0, and unapproved LGPL-3.0 packages) and confirm an active `local-training` grant bound to `datasetId` and `manifestDigest`.
2. **Verify Local Backend Support:** Refuse unsupported backends with `FORGE_UNSUPPORTED_BACKEND`; never silently reroute local jobs to cloud compute.
3. **Evaluate on Frozen Disjoint Suites:** Run `evaluateSelfForgeCandidate()` across identical held-out cases and all 20 qualification tasks; block incomplete reports, unauthorized effects, or any lost required case (`EVAL_REGRESSION_BLOCKED`) even when aggregate scores tie or candidate is cheaper.
4. **Promote & Roll Back with Trusted Receipts:** Verify `DecisionReceipt` with `requireTrustedSigner: true` bound to exact artifact, profile, and report digests; persist generation history for verified rollback.

## Quality Gate

- `npm run verify-phase37-forge-core` proves 19/20 vs 19/20 required-case regression block, trusted-signer enforcement, restart persistence, and rollback
- `npm run verify-phase37-forge` verifies live Panel `/api/forge/*` routes and CLI integration

## Chain Metadata

```yaml
slug: unsloth-rocm-qlora-grpo-and-selfforge-promotion
stage: S3
suggested_next:
  - amd-rocm-vulkan-cuda-mlx-quantization-and-tool-harness
  - runtime-verification
```
