Title: Property Testing, Formal Proofs & GRPO Rewards
Keywords: formal-invariant-verifier, lean4-z3-hook, property-based-testing, grpo-reward-signal, solver-skipped-blocks-accept, spend-control-invariants, red-blue-defense-sweep, deterministic-reward-scoring
Agents: formal-verification-and-invariant-engineer
When to use: Build deterministic property-based invariant checks, integrate optional user-installed Lean 4 / Z3 solvers, run budget-capped defensive Red/Blue sweeps, or score `@agent-os/forge` GRPO jobs.
Version: 1.0.0
Last updated: 2026-12-19

# Property Testing, Formal Proofs & GRPO Rewards

## Overview

Guide setup of `runFormalInvariantVerifier` (`packages/loop/src/formal-invariant-verifier.ts`) and `runDefensiveRedBlueSweep` (`packages/loop/src/defensive-red-blue-preset.ts`) to turn verifiable policy, spend-control, and protocol invariants into safe GRPO reward signals.

## Workflow

1. **Author Bounded Property Checks:** Encode policy, spend-control, and protocol invariants as deterministic checks returning explicit `passed`, `failed`, `skipped`, `timed_out`, or `unknown` outcomes with optional Lean 4 / Z3 CLI hooks.
2. **Enforce Fail-Closed Acceptance:** Mark critical proofs `required: true`. When a required solver is missing or skipped, emit `accepted: false` regardless of aggregate `0.0–1.0` reward score.
3. **Run Authorized Defensive Sweeps:** Use `continuous-red-blue-defense` within an explicit `budgetCapUsd` against authorized CBOM, SOC-policy, and isolated regression targets; keep `humanReviewRequired: true` and `autoApplied: false` on every finding.
4. **Gate Training Reuse:** Allow captured defensive findings into training datasets only when workspace policy explicitly permits training reuse.

## Quality Gate

- `npm run verify-phase37-xai-and-feast` and `npm run verify-phase37-feast-and-swarms` pass
- Skipped or timed-out required checks always block acceptance

## Chain Metadata

```yaml
slug: property-testing-formal-proofs-and-grpo-rewards
stage: S3
suggested_next:
  - runtime-verification
  - local-model-evaluation
```
