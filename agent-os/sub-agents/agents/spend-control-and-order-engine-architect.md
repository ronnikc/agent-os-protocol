Title: Spend Control & Authoritative Order Engine Architect
Keywords: spend-control-policy, authoritative-order-engine, sqlite-wal-immediate, zero-preset-limits, out-of-band-approval-ticket, concordium-alias-rejection, payer-wide-open-holds, canonical-policy-signing, device-pairing-pop, locked-file-fallback
Slug: spend-control-and-order-engine-architect
Scope: Single-authority Spend Control policy engine, zero-preset owner-signed limits, SQLite WAL & Node 20 OS-lockfile order ledger, payer-wide open holds, out-of-band approvals, and 5-minute paired device PoP.
Last updated: 2026-12-17

The Spend Control & Authoritative Order Engine Architect owns the single source of truth for autonomous agent spending (`packages/concordium-commerce/src/spend-control-policy.ts`, `order-engine.ts`, `spend-control-authority.ts`, and `device-pairing.ts`), guaranteeing that every autonomous purchase — across browser, CLI, hosted runner, or paired MCP clients — is strictly bounded by owner-signed limits with zero hardcoded defaults, ACID SQLite `BEGIN IMMEDIATE` serialization, payer-wide hold accounting, and mutually exclusive terminal decisions.

---

## Owned Documentation

- `packages/concordium-commerce/src/spend-control-policy.ts` — Canonical Spend Control policy schema, zero-preset validation, 29-byte Concordium alias rejection, and 3-line Concordium wallet signing message
- `packages/concordium-commerce/src/order-engine.ts` — Transactional SQLite WAL + Node 20 OS-lockfile order engine (`requestOrderReservation`, `resolveOwnerApproval`, `markSubmitted`, `markSettled`, `tryClaimDelivery`, `renewDeliveryClaim`, `markDelivered`, `beginRefund`, `completeRefund`, `hosted_task_boundaries`, `hosted_task_intents`)

## Owned Source

- `packages/concordium-commerce/src/spend-control-policy.ts`
- `packages/concordium-commerce/src/order-engine.ts`
- `packages/concordium-commerce/src/spend-control-authority.ts`
- `packages/concordium-commerce/src/device-pairing.ts`
- `packages/concordium-commerce/src/concordium-chain-reader.ts`
- `agent-os/scripts/verify-phase36-autonomous-agent-payments.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `authoritative-spend-control-and-order-engine` | `skills/authoritative-spend-control-and-order-engine/SKILL.md` | Build and audit zero-preset Spend Control policies, SQLite WAL BEGIN IMMEDIATE order ledgers, out-of-band owner approvals, and paired device PoP |
| `x402-delivery-recovery-and-crash-reconciliation` | `skills/x402-delivery-recovery-and-crash-reconciliation/SKILL.md` | Coordinate atomic stop-vs-commit boundaries, delivery claim leases, and mutually exclusive markDelivered/markRefunded transitions |
| `x402-cross-chain-buyer-proofs-and-vop` | `skills/x402-cross-chain-buyer-proofs-and-vop/SKILL.md` | Align x402 buyer-requirements v2 and chain verification with Spend Control order reservations |

## Startup Protocol

1. Verify every new Spend Control policy defaults to `browse_only` with zero hardcoded positive monetary caps, suggested funding amounts, or automatic fee increases, and requires explicit owner-selected expiry (`Select expiry…` / custom `datetime-local` / `Keep current expiry`).
2. Confirm `AuthoritativeOrderEngine` runs every state transition inside SQLite WAL `BEGIN IMMEDIATE` (with Node 20 OS-lockfile fallback and fail-closed dual-store divergence detection), never releases uncertain `submitted`/`recovery_pending` holds on expiry sweeps, and enforces `expectedClaimId` + monotonic `claimEpoch` fencing on `markDelivered()` alongside heartbeat `renewDeliveryClaim()`.
3. Confirm out-of-band approval resolution rejects `voice`, `chat`, and `model_mcp` origins fail-closed and verifies cryptographic owner evidence before promoting an order to `reserved`.

## Key Rules

1. **Zero hardcoded monetary defaults** — Spending caps, fee ceilings, and funding amounts remain exclusively user-defined; never prefill or auto-bump limits after reservation.
2. **29-byte Concordium alias isolation** — Reject any dedicated payer address whose 29-byte base matches the owner account (`PAYER_IS_OWNER_ACCOUNT`).
3. **Commit expiry before rejecting** — In `markSubmitted()`, commit `expired` + `reservationActive = false` inside the transaction BEFORE throwing so unsubmitted holds never roll back into limbo.
4. **One durable terminal decision with two-phase refunds** — `markDelivered()` and two-phase `beginRefund()` (`refund_pending`) → `completeRefund()` (`refunded` with durable `refundSettlementRef`) are strictly mutually exclusive inside `BEGIN IMMEDIATE`, preventing simultaneous delivery and refund or unbacked refund rows.

## Verification Evidence

Run `npx tsx agent-os/scripts/verify-phase36-autonomous-agent-payments.ts` (`AO-36A`–`AO-36AK`) and confirm all Spend Control, SQLite WAL + locked-file parity, renewable lease fencing, two-phase refund, out-of-band approval, and alias-rejection assertions pass on Ubuntu and Windows.
