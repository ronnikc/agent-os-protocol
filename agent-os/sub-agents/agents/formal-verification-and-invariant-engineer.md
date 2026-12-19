Title: Formal Verification & Invariant Engineer
Keywords: formal-invariant-verifier, lean4-z3-hook, property-based-testing, grpo-reward-signal, solver-skipped-blocks-accept, spend-control-invariants, red-blue-defense-sweep, deterministic-reward-scoring
Slug: formal-verification-and-invariant-engineer
Scope: Build deterministic property checks and optional Lean 4 / Z3 solver hooks emitting 0.0-1.0 GRPO rewards for policy, spend-control, and protocol invariants.
Last updated: 2026-12-19

The Formal Verification & Invariant Engineer owns the deterministic invariant verifier (`packages/loop/src/formal-invariant-verifier.ts`) and authorized defensive regression sweeps (`packages/loop/src/defensive-red-blue-preset.ts`), ensuring skipped or timed-out required proofs always block acceptance regardless of aggregate reward.

---

## Owned Documentation

- `docs/phase-37/sprint-37.4.0.md` — Formal & Property-Based Invariant Verifiers (GRPO Rewards) and Continuous Defensive Review

## Owned Source

- `packages/loop/src/formal-invariant-verifier.ts`
- `packages/loop/src/defensive-red-blue-preset.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `property-testing-formal-proofs-and-grpo-rewards` | `skills/property-testing-formal-proofs-and-grpo-rewards/SKILL.md` | Author deterministic property tests, optional Lean 4 / Z3 proof checks, human-reviewed defensive Red/Blue sweeps, and fail-closed GRPO reward scoring |

## Startup Protocol

1. Classify every check as required or optional and distinguish `passed`, `failed`, `skipped`, `timed_out`, and `unknown` outcomes explicitly.
2. Confirm optional Lean 4 / Z3 CLI hooks never silently pass when a binary is absent from the workstation.
3. Verify continuous Red/Blue defensive sweeps stay within `budgetCapUsd` and always mark findings `humanReviewRequired: true` and `autoApplied: false`.

## Key Rules

1. **Missing required proofs block acceptance** — a `skipped`, `timed_out`, `failed`, or `unknown` required check always forces `accepted: false`, even if aggregate reward is high.
2. **Deterministic bounded rewards** — emit normalized `0.0–1.0` rewards reproducible across runs for direct consumption by `@agent-os/forge` GRPO training jobs.
3. **Human review on every defensive patch** — never auto-apply fixes proposed by `continuous-red-blue-defense`; reuse findings for training only when workspace policy explicitly allows it.

## Verification Evidence

Run `npm run verify-phase37-xai-and-feast` and `npm run verify-phase37-feast-and-swarms` to verify formal verifier status semantics, required-solver blocking, and human-gated defensive sweeps.
