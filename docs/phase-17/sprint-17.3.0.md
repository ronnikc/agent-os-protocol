<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 17.3.0 — Protocol-Level Escrow Commitment Schema (PLL-Ready) & Read-Only Fizzl Probes (`AO-17D`)

## Goal
Standardize the canonical 32-byte commitment hash, 34-byte `a0e5` Concordium transfer memo, and parameter encoders matching `VerifierGatedEscrowEngine` — explicitly **without deploying custom Rust/WASM smart contracts** (aligned with waiting for Concordium's Protocol-Level Locking / PLL upgrade) — and add strictly read-only reachability probes for Fizzl's Testnet/Mainnet facilitators (`ccd-facilitator.fizzl.eu` & `checkout.fizzl.eu`) plus HTTP-200 `errorReason` / `items[]` interoperability hardening.

## Deliverables
1. **Protocol-Level Escrow Commitment & Memo Schema (`packages/concordium-commerce/src/escrow-contract-spec.ts`):**
   - Deterministic 32-byte commitment hash (`computeEscrowOnChainCommitment()`, `a0e5` memo hex) and canonical JSON/hex encoders for `lock`, `release_with_verdict`, `open_dispute`, and `settle_arbitration`, supporting both native `CCD` and `PLT` / `CIS2` tokens.
   - `PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'` — no custom smart contract is deployed; commitments attach to native Concordium transfer memos today and target Concordium's PLL upgrade once released.
   - Validates `verifierContractSha256`, `buyerDecisionReceiptDigest`, `arbitratorQuorumM`, and Concordium address formatting cleanly offline.
2. **Read-Only Facilitator Probes & Offline Commitment Dry-Run (`scripts/probe-public-services.mjs`, `agent-os/scripts/verify-testnet-escrow-live.ts`):**
   - Adds strictly read-only `GET` targets `fizzl-testnet` (`https://ccd-facilitator.fizzl.eu/supported` + `/transactions.json`) and `fizzl-mainnet` (`https://checkout.fizzl.eu/supported` + `/transactions.json`) to `scripts/probe-public-services.mjs` (never calls `/prepare`, `/verify`, or `/settle`; 0 CCD spent).
   - Adds opt-in `npm run verify-testnet-escrow-live` (not in offline `verify-all`) performing a read-only Fizzl Testnet `/supported` probe + offline commitment/memo dry-run with synthetic addresses (zero on-chain txs).
3. **Verification (`agent-os/scripts/verify-escrow-contract-spec.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Offline deterministic verification of all 4 escrow commitment/parameter encoders (`CCD` & `PLT`), 32-byte commitment determinism & tamper sensitivity, invalid address/quorum rejection, Fizzl HTTP-200 `errorReason` (`seller_fee_credit_needed`, `*_limit`) & `items[]` reconciliation, and `probe-public-services.mjs` Fizzl target registration.
