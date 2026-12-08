<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 19.4.0 — Autonomous Multi-Facilitator Failover Router & Concordium PLL Adapter (`AO-19E`)

## Goal
Provide seamless multi-facilitator failover for Concordium x402 payments (preserving non-custodial `feePayer` signature integrity) and define a clean `PllEscrowTransport` adapter boundary so `VerifierGatedEscrowEngine` snaps directly onto Concordium's native Protocol-Level Locking (PLL) upgrade once released — with zero custom Rust/WASM smart contracts.

## Deliverables
1. **`FacilitatorRouter` (`packages/concordium-commerce/src/facilitator-router.ts`):**
   - Evaluates an ordered facilitator chain (e.g. `['fizzl-mainnet-sponsored', 'partner-custom', 'self-hosted']`).
   - Detects HTTP `200` structured x402 cap refusals (`facilitator_daily_limit`, `buyer_daily_limit`, `seller_fee_credit_needed`) and HTTP `429`/`5xx`, surfaces `seller-prepaid-fees` (`feesUrl`) guidance where relevant, advances to the next eligible facilitator, and emits `REQUIRES_RESIGN_FOR_FEE_PAYER` so a signature bound to one `feePayer` is never replayed to another.
   - Reconciles payment receipts across multiple `/transactions.json` feeds (`transactions[]` and `items[]`).
2. **Concordium PLL Drop-In Boundary (`packages/concordium-commerce/src/pll-escrow-transport.ts`):**
   - Defines `PllEscrowTransport` interface (`prepareLock`, `verifyLockFinality`, `releaseWithVerdict`, `settleArbitration`) + deterministic offline `InMemoryPllEscrowTransport` simulator integrated with `VerifierGatedEscrowEngine` and `escrow-contract-spec.ts` (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`).
3. **Verification (`agent-os/scripts/verify-facilitator-router-pll.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies ordered failover from HTTP-200 `facilitator_daily_limit` / `seller_fee_credit_needed` to next facilitator / `self-hosted`, `REQUIRES_RESIGN_FOR_FEE_PAYER` enforcement, cross-feed `/transactions.json` reconciliation, and full `InMemoryPllEscrowTransport` lock -> verify -> release & arbitration lifecycle.
