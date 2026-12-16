Title: Agent Harness Reliability, Stream Recovery & Idempotency
Keywords: harness-reliability, tool-call-batching, prompt-cache-stability, per-model-compaction, stream-chunk-recovery, idempotency-retry-backoff, turn-steer-queue-isolation, approval-version-binding, billing-hold-release, human-wait-time-exclusion
Agents: harness-reliability-and-recovery-engineer, harness-optimization-engineer, runtime-adapter, integration-reliability-engineer
When to use: Harden agent harnesses for tool batching, prompt-cache stability, per-model compaction, stream recovery, idempotency, turn steering, atomic SQLite boundaries, and exact-once accounting.
Version: 1.1.0
Last updated: 2026-12-17

# Agent Harness Reliability, Stream Recovery & Idempotency

## Overview

Implement and audit production harness reliability invariants across `packages/protocol-core/src/harness-reliability.ts` and multi-runner autonomous task runners so long-running interactive and background agent sessions survive flaky streams, rapid-fire user corrections, stale approvals, context pressure, SQLite write locks, overlapping runners, rollbacks, and worker crashes without silent data loss or duplicate side effects.

## Workflow

1. **Tool Scheduling, Validation & Lazy Catalog:** Parallelize independent read tool calls while serializing dependent writes; return structured tool errors for missing tools (never killing the session), exact argument names and size-limit overages on validation failures, and paginated/on-demand tool schemas that never trigger OAuth during discovery.
2. **Prompt Cache Stability & Per-Model Compaction:** Keep the system prompt prefix and tool definitions stable across turns (including when web search activates or memory updates), measure context usage per model before compacting, keep only the latest memory version, survive deleted-file references, and refuse to resume sessions with missing history.
3. **Stream Recovery, Idempotency & Abort/Steer Isolation:** Catch error chunks inside HTTP 200 streams, reconnect dying streams without replaying text twice, reuse identical idempotency keys across retries, check write landing before retrying, cap retry backoff before overflow, distinguish user stop from provider abort, prevent late stops from cancelling the next turn, preserve rapid-fire correction order, and hold queued messages after stop.
4. **Multi-Runner Atomic Boundaries & Exact-Once Accounting:** Bind approvals to exact run IDs and request versions (rejecting stale versions); put stop-vs-commit and unique `(owner, intentId)` claims inside ACID SQLite `BEGIN IMMEDIATE` transactions (never relying on `writeFileSync(..., { flag: 'wx' })` existence-vs-content windows); fail closed on indeterminate boundary files; enforce execution leases on `running` tasks; never swallow `SQLITE_BUSY` when releasing expired holds; count cached input tokens once, exclude human-wait time from agent runtime, and log completion exactly once.

## Quality Gate

- `npm run verify-phase32-harness` and `AO-36AI`/`AO-36AJ` (22/22 multi-runner lifecycle scenarios) pass cleanly
- Retries never double-execute writes, browser submits, or payments across crashes, timeouts, or rollbacks
- Stale approval versions and late stop signals fail safe without corrupting active turns
- Truncated vs complete command output and lost exit codes vs exit code `1` are reported unambiguously

## Chain Metadata

```yaml
slug: agent-harness-reliability-streams-and-idempotency
stage: S3
suggested_next:
  - x402-delivery-recovery-and-crash-reconciliation
  - runtime-verification
```
