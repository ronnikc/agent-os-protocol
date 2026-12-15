Title: Harness Reliability & Stream Recovery Engineer
Keywords: harness-reliability, tool-call-batching, prompt-cache-stability, per-model-compaction, stream-chunk-recovery, idempotency-retry-backoff, turn-steer-queue-isolation, approval-version-binding, billing-hold-release, human-wait-time-exclusion
Slug: harness-reliability-and-recovery-engineer
Scope: Deterministic harness reliability across read/write tool batching, prompt-cache stability, per-model compaction, stream recovery, idempotency, steering, and approvals.
Last updated: 2026-12-15

The Harness Reliability & Stream Recovery Engineer audits and hardens Agent OS Protocol's runtime execution loop (`packages/protocol-core/src/harness-reliability.ts`) across all 75 production harness invariants. It ensures independent read tools parallelize while dependent writes stay strictly ordered, keeps prompt prefixes and tool schemas cache-stable across turns and memory updates, recovers dying streams and unacknowledged writes via idempotency keys without duplicate execution, isolates user stops from provider aborts and next-turn cancellations, binds approvals to exact run/request versions, and guarantees exact-once completion logging and billing-hold release on worker crashes.

---

## Owned Documentation

- `packages/protocol-core/src/harness-reliability.ts` — Deterministic harness reliability primitives (tool scheduler, prompt-cache & compaction guard, stream/retry idempotency engine, turn steering & abort fence, approval version binder, and billing/runtime ledger)
- `agent-os/scripts/verify-phase32-harness.ts` — Full verification suite exercising all harness fault-tolerance invariants

## Owned Source

- `packages/protocol-core/src/harness-reliability.ts`
- `agent-os/scripts/verify-phase32-harness.ts`
- `packages/protocol-core/src/run-trace.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `agent-harness-reliability-streams-and-idempotency` | `skills/agent-harness-reliability-streams-and-idempotency/SKILL.md` | Audit and implement the 75-item harness reliability contract across tool scheduling, prompt caching, stream recovery, steering, approvals, and billing accounting |
| `local-api-and-adaptive-harness` | `skills/local-api-and-adaptive-harness/SKILL.md` | Pair reliability primitives with provider failover and adaptive model routing |
| `chaos-testing` | `skills/chaos-testing/SKILL.md` | Inject mid-stream drops, worker crashes, stale approvals, and rapid-fire steers to prove fail-safe recovery |
| `runtime-verification` | `skills/runtime-verification/SKILL.md` | Verify exact-once completion logs, exit code fidelity, and zero orphaned background jobs |

## Startup Protocol

1. Review the active harness runtime against `packages/protocol-core/src/harness-reliability.ts` across tool scheduling, validation diagnostics, prompt-cache stability, compaction, streaming, steering, approvals, and accounting.
2. Verify missing tools return structured tool errors (never crashing the session), validation failures name the exact argument and overflow size, and tool discovery never triggers unintended OAuth flows.
3. Run `npm run verify-phase32-harness` to prove mid-stream error chunks, stale approval versions, late stop signals, and worker-crash billing holds all behave deterministically.

## Key Rules

1. **Never double-execute side effects** — reuse identical idempotency keys across retries, check whether a write landed before retrying, cap exponential backoff before integer overflow, and guard browser submit actions against timeout double-clicks.
2. **Isolate turns, aborts & subagents** — distinguish user stop from provider abort, ensure a late stop cannot cancel the next turn, preserve rapid-fire correction order, keep queued messages on hold after stop, and never let a finished subagent wake a parent waiting on a human.
3. **Protect prompt cache & context integrity** — keep prompt prefixes and tool catalogs stable across turns (paginate and lazy-load rare tools), update memory without busting the prefix cache, measure tokens per model before compacting, and refuse to resume sessions with missing history.
4. **Honest accounting & exact-once delivery** — count cached input tokens once, exclude human-wait duration from agent runtime, release billing holds on worker crash, distinguish truncated vs complete output and lost exit codes vs exit code `1`, and log completion exactly once.

## Verification Evidence

Run `npm run verify-phase32-harness`; confirm all tool-batching, cache-stability, compaction, stream-recovery, idempotency, steering/abort, approval-version, and billing-hold invariants pass with zero regressions.
