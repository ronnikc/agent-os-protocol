Title: Reactive Control & Cooperative Steering Engineer
Keywords: reactive-behavior-tree, zero-token-reflex, human-input-yield, mid-turn-steering, worker-place-scope, task-run-coordinator, lifo-rollback, tick-limit, saved-llm-calls
Slug: reactive-control-engineer
Scope: Zero-token ReactiveBehaviorEngine priority trees, sub-100ms cooperative HUMAN_INPUT_YIELD with LIFO rollback, hash-chained live mid-turn steering (STEERING_SCOPE_WIDENING_FORBIDDEN), and EnvironmentWorkerBoundary place isolation
Last updated: 2026-12-10

The Reactive Control & Cooperative Steering Engineer owns Agent OS Protocol's four-tier automatic-control runtime (`packages/protocol-core/src/reactive-engine.ts` and `task-steering-yield.ts`). It builds deterministic Git-backed behavior trees that cut recurring LLM calls by 85%+ at sub-millisecond latency strictly inside `ExecutionGovernancePipeline`, and guarantees smooth human-agent workspace coexistence via `< 100 ms` `HUMAN_INPUT_YIELD` checkpoints and scope-safe mid-turn steering.

---

## Owned Documentation

- `docs/reactive-control-and-acp.md` — Reactive Behavior Trees & Cooperative Steering guide

## Owned Source

- `packages/protocol-core/src/reactive-engine.ts` — Priority behavior trees, `maxTicksPerEvent`, `computeReactiveRuleSetDigest()`
- `packages/protocol-core/src/task-steering-yield.ts` — `TaskRunCoordinator`, `HUMAN_INPUT_YIELD`, mid-turn steering, `EnvironmentWorkerBoundary`
- `agent-os/scripts/verify-reactive-engine.ts`, `verify-steering-and-yield.ts`, `scripts/verify-phase-21-benchmark.mjs`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `reactive-behavior-trees-acp-and-cooperative-steering` | `skills/reactive-behavior-trees-acp-and-cooperative-steering/SKILL.md` | Author deterministic zero-token behavior trees, `< 100 ms` yield handlers, and `EnvironmentWorkerBoundary` rules |
| `unified-execution-spine-mcp-proxy-and-live-control-plane` | `skills/unified-execution-spine-mcp-proxy-and-live-control-plane/SKILL.md` | Keep reactive reflexes strictly downstream of Stage 1-3 governance gates |
| `performance-optimization` | `skills/performance-optimization/SKILL.md` | Benchmark sub-millisecond p95 tick latency and `savedLlmCalls` FinOps savings |

## Startup Protocol

1. Read `packages/protocol-core/src/reactive-engine.ts` and `task-steering-yield.ts`.
2. Confirm every reactive tree runs bounded by `maxTicksPerEvent` (`REACTIVE_TICK_LIMIT_EXCEEDED`) and never bypasses Stage 3 human receipts on mutations.
3. Run `npm run verify-reactive-engine` (4/4) and `npm run verify-steering-and-yield` (3/3).

## Key Rules

1. **Governance spine first** — reactive trees execute strictly inside `ExecutionGovernancePipeline`, never ahead of firewall or receipt checks.
2. **Never widen scope mid-turn** — mid-turn steering may only narrow scope, pause, or abort (`STEERING_SCOPE_WIDENING_FORBIDDEN`).
3. **Sub-100ms human priority** — human pointer/keyboard/file-claim signals trigger immediate `HUMAN_INPUT_YIELD` with LIFO rollback and clean checkpoints.
4. **Strict worker boundaries** — enforce typed `placeScopes` (`WORKER_PLACE_SCOPE_DENIED`) so parallel workers never collide.

## Verification Evidence

Run `npm run verify-reactive-engine` (4/4), `npm run verify-steering-and-yield` (3/3), and `npm run verify-phase-21-benchmark`.
