Title: Authoritative Spend Control & Transactional Order Engine
Keywords: spend-control-policy, authoritative-order-engine, sqlite-wal-immediate, zero-preset-limits, out-of-band-approval-ticket, concordium-alias-rejection, payer-wide-open-holds, canonical-policy-signing, device-pairing-pop, locked-file-fallback
Agents: spend-control-and-order-engine-architect, personal-agent-commerce-engineer, hosted-treasury-and-payout-security-engineer, security
When to use: Design or audit zero-preset Spend Control policies, SQLite WAL + OS-lockfile order engines, payer-wide holds, out-of-band approvals, and paired device PoP.
Version: 1.1.0
Last updated: 2026-12-17

# Authoritative Spend Control & Transactional Order Engine

## Overview

Implement and audit Agent OS Protocol's single source of authority for autonomous agent payments (`packages/concordium-commerce/src/spend-control-policy.ts`, `order-engine.ts`, `spend-control-authority.ts`, and `device-pairing.ts`), guaranteeing user-defined zero-preset limits, ACID SQLite WAL `BEGIN IMMEDIATE` serialization (with Node 20 OS-lockfile parity), payer-wide hold conservation, cryptographic out-of-band owner approvals, and 5-minute paired device proof-of-possession.

## Workflow

1. **Enforce Zero-Preset Owner-Signed Spend Control Policies:**
   - Default every new policy strictly to `browse_only` (`0` caps, blank optional/funding fields, explicit `"Select expiry…"` with custom `datetime-local` and `"Keep current expiry"` on edits — no arbitrary 365-day cap and zero hardcoded spending limits or auto-increases).
   - Sign and verify the canonical 3-line Concordium policy message; reject dedicated payer addresses matching the owner's 29-byte Concordium alias (`PAYER_IS_OWNER_ACCOUNT`).
2. **Serialize All Order State Inside ACID `BEGIN IMMEDIATE` Transactions:**
   - Deduplicate reservations by `(budgetId, idempotencyKey)` and hosted `(ownerDid, intentId)`; compute payer-wide open holds across both purchase and fee assets (passing `alreadyHeldOrderIds` to avoid double-deduction with `HostedPilotLedger`).
   - Commit expired unsubmitted order transitions (`expired`, `reservationActive = false`) BEFORE throwing in `markSubmitted()`, and NEVER release uncertain `submitted` or `recovery_pending` holds on expiry sweeps.
3. **Enforce Out-of-Band Approvals, Renewable Delivery Leases & Two-Phase Terminal States:**
   - Reject `voice`, `chat`, and `model_mcp` approval origins fail-closed; require fresh cryptographic owner evidence on `/launch/?approve=<orderId>`.
   - Support heartbeat lease extension via `renewDeliveryClaim()` with monotonically checked `claimEpoch` fencing on `markDelivered()` (alongside valid unexpired `expectedClaimId`) so stalled runners can never commit after takeover.
   - Enforce strict 4-field on-chain settlement evidence on `/settle`, and keep `markDelivered()` strictly mutually exclusive with two-phase `beginRefund()` (`refund_pending`) → `completeRefund()` (`refunded`) inside `BEGIN IMMEDIATE` (recording durable `refundSettlementRef` and `refundIdempotencyKey`, and verifying external `direct_onchain` refund evidence).
4. **Authenticate Paired Devices & Preserve Node 20/22+ Store Integrity:**
   - Enforce 5-minute pairing codes and per-request Ed25519 PoP headers on paired MCP/CLI clients (`device-pairing.ts`), and fail closed (`ORDER_LEDGER_AMBIGUOUS_DUAL_STORE` / `ORDER_LEDGER_SQLITE_REQUIRES_NODE22`) on diverged SQLite vs locked-file stores.

## Quality Gate

- `npx tsx agent-os/scripts/verify-phase36-autonomous-agent-payments.ts` (`AO-36A`–`AO-36AK`) passes on both `sqlite-wal` and `locked-file`
- Zero hardcoded positive monetary caps or suggested funding amounts exist in UI or policy defaults
- Concurrent reservation, approval, freeze, lease-fencing, and two-phase delivery/refund races maintain exact accounting conservation

## Chain Metadata

```yaml
slug: authoritative-spend-control-and-order-engine
stage: S2
suggested_next:
  - isolated-treasury-signer-and-hosted-ledger
  - x402-delivery-recovery-and-crash-reconciliation
```
