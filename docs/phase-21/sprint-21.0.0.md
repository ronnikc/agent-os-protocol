<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 21.0.0 — Zero-Token Reactive Behavior Tree & Priority Rule Engine (`AO-21A`)

## Goal
Evaluate recurring workspace, webhook, Lobby, and FinOps events locally at **zero LLM token cost** using a deterministic, Git-backed Behavior Tree & Priority Rule Engine wired directly inside `ExecutionGovernancePipeline` (strictly after Stage 1 safety/delegation gates and before LLM wakeups).

## Deliverables
1. **Reactive Behavior Tree Engine (`packages/protocol-core/src/reactive-engine.ts`):**
   - Implement typed `BehaviorNode` primitives (`sequence`, `selector`, `condition`, `action`, `escalate_to_llm`), priority-ordered `ReactiveRuleSet`, deterministic JSON rule loading/hashing, and hard cycle/tick limits (`REACTIVE_TICK_LIMIT_EXCEEDED`).
   - Enforce Stage 1 Mandate/Policy/OPA/Delegation pre-checks on every matched reactive action and require verified `DecisionReceipt`s for any mutating reactive action.
2. **FinOps & Trace Debugger Integration (`packages/protocol-core/src/{trace-debugger,cost-ledger,execution-pipeline}.ts`):**
   - Tag every trace frame with `executionTier: 'reactive-zero-token' | 'compiled-skill' | 'llm-decision'` and record `savedLlmCalls` + `estimatedUsdSaved` in `UnifiedFinOpsCostLedger`.
3. **Verification (`agent-os/scripts/verify-reactive-engine.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves priority selector matching at 0 LLM tokens, `escalate_to_llm` on novel events, fail-closed Stage 1 policy/receipt denial on unauthorized reactive mutations, hard `REACTIVE_TICK_LIMIT_EXCEEDED` loop prevention, and FinOps savings accounting.
