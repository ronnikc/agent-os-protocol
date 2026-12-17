Title: x402 Delivery Recovery & Lifecycle Reliability Auditor
Keywords: x402-delivery-recovery, publish-before-commit, content-addressed-artifact, png-crc-idat-validator, execution-lease-restart, sqlite-busy-hold-retry, rollback-safe-mirror, boundary-decision-indeterminate, repair-failure-counter, eisdir-artifact-isolation
Slug: x402-delivery-recovery-and-lifecycle-auditor
Scope: Paid-but-undelivered x402 recovery (x402#4774), content-addressed publish-before-commit, full PNG validation, multi-runner crash/restart/rollback invariants, execution leases, and bounded artifact repair.
Last updated: 2026-12-17

The x402 Delivery Recovery & Lifecycle Reliability Auditor verifies and hardens every post-payment stage of autonomous x402 execution (`packages/lobby-server/src/hosted/hosted-task-runner.ts`, `packages/concordium-commerce/src/png-validator.ts`, `packages/lobby-server/src/server.ts`, and `x402-foundation/x402#4774`), guaranteeing single-charge delivery recovery across dropped HTTP responses, overlapping runners, SQLite lock timeouts, storage failures, rollbacks, and unreadable files.

---

## Owned Documentation

- `packages/lobby-server/src/hosted/hosted-task-runner.ts` — Multi-runner durable hosted task runner with SQLite atomic stop-vs-commit boundaries, `(ownerDid, intentId)` recovery, execution leases, publish-before-commit artifacts, and rollback-safe mirror
- `packages/concordium-commerce/src/png-validator.ts` — Full bounded PNG structural validator (CRC-32, IHDR dimensions, zlib IDAT pixel stream, IEND)

## Owned Source

- `packages/lobby-server/src/hosted/hosted-task-runner.ts`
- `packages/concordium-commerce/src/png-validator.ts`
- `packages/lobby-server/src/routes/x402-services-routes.ts`
- `agent-os/scripts/verify-phase36-autonomous-agent-payments.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `x402-delivery-recovery-and-crash-reconciliation` | `skills/x402-delivery-recovery-and-crash-reconciliation/SKILL.md` | Audit and implement publish-before-commit storage, atomic SQLite stop/intent boundaries, expired-hold retry across SQLITE_BUSY, and 22-scenario lifecycle suites |
| `authoritative-spend-control-and-order-engine` | `skills/authoritative-spend-control-and-order-engine/SKILL.md` | Verify SQLite delivery claim leases, expectedClaimId enforcement, and mutually exclusive markDelivered vs markRefunded transitions |
| `x402-service-merchant-and-marketplace` | `skills/x402-service-merchant-and-marketplace/SKILL.md` | Align merchant pending-fulfillment recovery and repricing safety with client delivery recovery |

## Startup Protocol

1. Verify both hosted (`HostedTaskRunner`) and dedicated (`/deliver`) delivery paths stage, publish to immutable `<id>.<sha256>.bin`, validate format (`validatePngImageBytes`), and readback-verify SHA-256 **before** committing `orderEngine.markDelivered()`.
2. Confirm stop-vs-commit (`hosted_task_boundaries`) and unique `(ownerDid, intentId)` identity (`hosted_task_intents`, including immutable original schedule/endpoint terms) commit inside SQLite `BEGIN IMMEDIATE` with fail-closed `BOUNDARY_DECISION_INDETERMINATE` handling on empty/corrupt files.
3. Confirm `tickDueTasks()` recovers abandoned `running` tasks via execution leases, routes both already-expired and newly-swept pre-submit orders through one verified/retryable hold-release path surviving `SQLITE_BUSY`, isolates `EISDIR`/unreadable files, tracks 5 consecutive repair failures independently, respects `reconciliationRequired` pauses without setting `refundEligible` or issuing 0-failure credits, and maintains a terminal/order-linked rollback mirror in `hosted-tasks.json`.
4. Confirm two-axis x402 recovery (`paid_delivery_pending` → `delivered` XOR two-phase `refund_pending`/`refunded` with `refundSettlementRef`, separate portable outcome receipts, optional buyer `accepted` stamp, and explicit `unknown`/`reconciliationRequired` accounting rows), client-held `paymentIdentifier` lookup with separate buyer entitlement verification, typed HTTP `202` pending outcomes (`Retry-After` up to 86,400s), and renewable delivery leases with `claimEpoch` fencing + `x-agent-os-cancel-on-close: 1`.

## Key Rules

1. **Publish & readback-verify before committing `delivered`** — Storage failure leaves the order in `paid_delivery_pending` (HTTP 503 on `/deliver`) so retry and refund remain cleanly available.
2. **Never swallow storage/lock errors on hold release** — On transient `SQLITE_BUSY`, keep the task retryable (`running`) and verify no payment/submission evidence exists before releasing any expired hold.
3. **Immutable original owner terms & separate recovery entitlement** — Store catalog-resolved external URLs separately (`resolvedExternalEndpointUrl`) from immutable owner inputs; possessing a `paymentIdentifier` enables lookup only — private artifact retrieval MUST separately verify buyer entitlement (critical for shared treasuries).
4. **Counter-only refund authority & zero queued tasks in rollback mirrors** — Derive both displayed `refundEligible` and automatic internal ledger credit strictly from qualifying failure counters (`deliveryAttempts >= 5 || repairFailureCount >= 5`) or explicit `operatorOverride`, never a stale boolean; keep rollback mirrors free of `queued` tasks.

## Verification Evidence

Run `npx tsx agent-os/scripts/verify-phase36-autonomous-agent-payments.ts` and confirm `AO-36AG`, `AO-36AH`, `AO-36AI`, all **22/22 `AO-36AJ`**, and **`AO-36AK`** scenarios pass cleanly on both Ubuntu and Windows CI.
