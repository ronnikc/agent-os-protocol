<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 21.1.0 — Fixture-Tested Skill Compilation & Self-Improvement Eval Loop (`AO-21B`)

## Goal
Turn verified recurring LLM execution traces into deterministic compiled skills and reactive rule candidates that must pass 100% of extracted replay fixtures ("Test-Before-Admit") before becoming eligible for human-approved promotion.

## Deliverables
1. **Trace-to-Fixture Skill Compiler (`packages/protocol-core/src/skill-compiler.ts`):**
   - Extract `SkillAdmissionFixture` sets (positive + regression fixtures) from `ExecutionTraceDebugger` sessions and synthesize `CompiledSkillCandidate` / `ReactiveRuleCandidate` bundles.
   - Implement `evaluateSkillAdmission()` enforcing static safety lint (`validateSkillRecord`), 100% fixture pass against `TaskVerifierContract`, deterministic `SkillAdmissionProof` SHA-256 hashing, and fail-closed `pending_approval` staging (never auto-activating; optional signed `DecisionReceipt` gate).
2. **Locked Self-Improvement Eval Loop (`packages/loop/src/self-improve-eval.ts` + `agent-os eval improve`):**
   - Replay locked failure/regression suites against candidate skill/rule patches, reject regressions fail-closed (`EVAL_REGRESSION_BLOCKED`), measure token/latency deltas, and emit an auditable promotion diff for human approval.
3. **Verification (`agent-os/scripts/verify-skill-compiler.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves trace-to-fixture synthesis, passing candidate promotion with `SkillAdmissionProof`, fail-closed rejection on failing fixture / unsafe shell-pipe / missing human receipt, and `EVAL_REGRESSION_BLOCKED` on benchmark regression.
