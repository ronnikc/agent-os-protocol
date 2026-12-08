<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 17.3.0 — Concordium Escrow Smart-Contract Spec & Live Testnet/Fizzl Rehearsal (`AO-17D`)

## Goal
Define the canonical Concordium CIS-2/PLT + CCD smart-contract escrow parameter schema & 32-byte commitment hash matching `VerifierGatedEscrowEngine`, and add opt-in live rehearsal probes for Concordium Testnet and Fizzl's Testnet/Mainnet facilitators (`ccd-facilitator.fizzl.eu` & `checkout.fizzl.eu`).

## Deliverables
1. **Concordium Escrow Smart-Contract Schema (`packages/concordium-commerce/src/escrow-contract-spec.ts`):**
   - Canonical entrypoint parameter builders & deterministic 32-byte commitment hash (`computeEscrowOnChainCommitment()`) for `escrow.lock`, `escrow.release_with_verdict`, `escrow.open_dispute`, and `escrow.settle_arbitration`, supporting both native `CCD` and `CIS-2 / PLT` tokens.
   - Validates `verifierContractSha256`, `buyerDecisionReceiptDigest`, `arbitratorQuorumM`, and Concordium address formatting cleanly offline.
2. **Live Rehearsal Tooling (`scripts/probe-public-services.mjs`, `agent-os/scripts/verify-testnet-escrow-live.ts`):**
   - Adds `fizzl-testnet` (`https://ccd-facilitator.fizzl.eu/supported` + `/transactions.json`) and `fizzl-mainnet` (`https://checkout.fizzl.eu/supported` + `/transactions.json`) targets to `scripts/probe-public-services.mjs`.
   - Adds opt-in `npm run verify-testnet-escrow-live` (not in offline `verify-all`) to rehearse live Concordium Testnet & Fizzl `/supported` + commitment preparation on demand.
3. **Verification (`agent-os/scripts/verify-escrow-contract-spec.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Offline deterministic verification of all 4 Concordium escrow entrypoint encoders (`CCD` & `PLT`), 32-byte commitment determinism & tamper sensitivity, invalid address/quorum rejection, and `probe-public-services.mjs` Fizzl target registration.
