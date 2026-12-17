Title: x402 Delivery Recovery, Multi-Runner Safety & Crash Reconciliation
Keywords: x402-delivery-recovery, publish-before-commit, content-addressed-artifact, png-crc-idat-validator, execution-lease-restart, sqlite-busy-hold-retry, rollback-safe-mirror, boundary-decision-indeterminate, repair-failure-counter, eisdir-artifact-isolation
Agents: x402-delivery-recovery-and-lifecycle-auditor, spend-control-and-order-engine-architect, x402-merchant-and-marketplace-architect, harness-reliability-and-recovery-engineer
When to use: Implement or audit paid-but-undelivered x402 recovery, publish-before-commit storage, atomic SQLite boundaries, expired-hold retry, and rollback mirrors.
Version: 1.1.0
Last updated: 2026-12-17

# x402 Delivery Recovery, Multi-Runner Safety & Crash Reconciliation

## Overview

Implement and audit end-to-end post-payment delivery reliability across `packages/lobby-server/src/hosted/hosted-task-runner.ts`, `packages/concordium-commerce/src/order-engine.ts`, `packages/concordium-commerce/src/png-validator.ts`, and `packages/lobby-server/src/routes/x402-services-routes.ts` (aligned with `x402-foundation/x402#4774`), guaranteeing zero duplicate charges, zero stranded holds, and zero lost deliverables across crashes, overlapping runners, lock timeouts, and rollbacks.

## Workflow

1. **Publish & Readback-Verify Before Committing `delivered`:**
   - Stage bytes to an attempt-specific temp file, validate format (`validatePngImageBytes`: full CRC-32, IHDR dimensions, zlib IDAT pixel stream, IEND), atomically publish to immutable content-addressed `<id>.<sha256>.bin`, and verify full readback SHA-256 **before** calling `orderEngine.markDelivered()` with strict `expectedClaimId`.
   - On storage failure, leave the order in `paid_delivery_pending` (HTTP 503 on `/deliver`) so retry and refund remain available; never delete a winning digest file on a losing attempt.
2. **Enforce SQLite Atomic Stop-vs-Commit & `(ownerDid, intentId)` Identity:**
   - Commit `hosted_task_boundaries` (`stopped` vs `committed`) and `hosted_task_intents` (canonical `taskId`, `budgetId`, normalized original request terms including `requestedDelaySeconds` and `requestedScheduledForIso`, and linked `orderId`) inside SQLite WAL `BEGIN IMMEDIATE` — eliminating file-creation-vs-content race windows.
   - Fail closed (`BOUNDARY_DECISION_INDETERMINATE`) on empty/corrupt boundary files; store catalog-resolved URLs separately (`resolvedExternalEndpointUrl`) so slug-only external retries never trigger false `INTENT_TERMS_CONFLICT`.
3. **Recover Interrupted `running` Tasks & Survive Transient `SQLITE_BUSY` Hold Releases:**
   - Track execution leases (`executionLeaseOwner`, `executionLeaseExpiresAt`, `executionRevision`) so `tickDueTasks()` recovers orphaned `running` tasks across restarts without stomping active sibling runners.
   - Route both already-expired and newly-swept pre-submit orders through ONE verified, retryable release path that confirms owner/agent/budget/fundingSource and absence of submission, settlement, internal payment, or external payout before releasing the hosted hold — retrying cleanly on transient `SQLITE_BUSY` instead of marking the task `failed`.
4. **Isolate Unreadable Files, Bound Repairs & Maintain Rollback-Safe Mirrors:**
   - Wrap artifact `statSync().isFile()` + `readFileSync()` so `EISDIR`/unreadable paths return `hasPrivateArtifact: false` without breaking order lists.
   - Count consecutive post-delivery repair failures independently (`repairFailureCount`, 5 attempts), clear retry/eligibility flags on successful recovery while keeping `supportCaseId` history, and maintain a lockfile-serialized rollback mirror in `hosted-tasks.json` containing ONLY terminal and order-linked tasks (zero `queued` tasks).
5. **Apply the Two-Axis x402 Recovery Model, Renewable Leases & Counter-Only Refund Authority (`x402#4774`):**
   - **Order lifecycle vs. portable evidence:** Enforce `paid_delivery_pending` → `delivered` XOR `refunded` atomically, with crash-safe two-phase `beginRefund()` (`refund_pending`) → `completeRefund()` (`refunded`) recording durable `refundSettlementRef` and verifying external `direct_onchain` refund evidence. Bind merchant-signed delivery receipts to payment identity, canonical RFC 8785 (JCS) `requestDigest`, and deliverable SHA-256; treat buyer-signed `accepted` as an optional independent stamp layered on `delivered`, never a blocking peer terminal state.
   - **Client-held recovery identity & separate entitlement:** Key recovery lookup on client-held `paymentIdentifier` / signed payment credential (owner-scoped) instead of `txHash` or server-generated `orderId` alone; validate canonical resource + `requestDigest` as fail-closed bound terms (`409 request_terms_mismatch`) and separately verify buyer entitlement before serving private artifacts (critical when multiple buyers share a treasury).
   - **Typed HTTP `202` pending outcomes, renewable leases & reconciliation pauses:** Branch explicitly on typed `HostedTaskFulfillmentPending` (`HTTP 202`, preserving `Retry-After` up to `86,400s` without closing JSON orders or inflating `deliveryAttempts`), renew long-running leases via `renewDeliveryClaim()` with monotonically checked `claimEpoch` fencing and `x-agent-os-cancel-on-close: 1` propagation, and isolate `reconciliationRequired` / `unknown` rows (`delivered + refunded + pending + unknown == paid`) so polling pauses without setting `refundEligible` or issuing 0-failure credits.
   - **Counter-only refund authority:** Derive both `toPublicTask().refundEligible` and automatic internal ledger credit strictly from qualifying failure counters (`deliveryAttempts >= 5 || repairFailureCount >= 5`) or explicit `operatorOverride` — never trust a stale persisted boolean flag.

## Quality Gate

- `npx tsx agent-os/scripts/verify-phase36-autonomous-agent-payments.ts` (`AO-36AG`, `AO-36AH`, `AO-36AI`, all **22/22 `AO-36AJ`**, and **`AO-36AK`** scenarios) passes on Ubuntu and Windows CI
- Real SQLite lock timeout tests recover full buyer balance with 0 merchant calls and 0 debits
- Rollback to prior scheduler followed by identical owner retry resolves to the original `taskId` and charges once
- Reconciliation pauses (`reconciliationRequired: true`) schedule 0 background retries and issue 0 internal credit below 5 qualifying failures even with stale persisted flags

## Chain Metadata

```yaml
slug: x402-delivery-recovery-and-crash-reconciliation
stage: S4
suggested_next:
  - authoritative-spend-control-and-order-engine
  - verification-gate
```
