<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 16.1.0 — Federated Marketplace Index, Verifier-Backed Reputation & Pluggable x402 Facilitators (`AO-16B`)

## Goal
Evolve the signed `agent-os-package/v1` Marketplace into a live federated registry with proof-backed anti-Sybil reputation and 1-click x402 paid pack unlocks — backed by a **Pluggable x402 Facilitator Registry** that keeps self-hosted as default while supporting opt-in community sponsored facilitators (including Fizzl on Concordium Mainnet & Testnet).

## Deliverables
1. **Federated Marketplace Index & Proof-Backed Reputation (`packages/protocol-core/src/marketplace-reputation.ts`, `packages/lobby-server/src/marketplace-index.ts`):**
   - Signed publisher key-rotation and package/DID revocation lists (`verifyMarketplacePackage` fails closed on revoked publisher or digest).
   - Deterministic `computeProofBackedReputation()` computing pass rates and trust scores strictly from signed `VerificationVerdict` + settled `EscrowSettlementRecord` proofs across distinct verified buyer DIDs (rejects unverified ratings/Sybil duplicates).
   - 1-click x402 paid Skill/Verifier unlock flow + signed update alerts in `agent-os-panel/tabs/marketplace-browser.js`.
2. **Pluggable x402 Facilitator Registry (`packages/concordium-commerce/src/facilitator-registry.ts`):**
   - First-class `FacilitatorRegistry` supporting:
     - `self-hosted` (**default** — `agent-os facilitator`).
     - `fizzl-mainnet-sponsored` (**opt-in community preset**) — `https://checkout.fizzl.eu` (`/supported`, `/transactions`, `/transactions.json`), Concordium Mainnet (`ccd:mainnet`), CCD & PLT with sponsored `feePayer` (daily cap `25/day`, `3 free/seller/day`; Agent Registry `payTo` verification at settlement).
     - `fizzl-testnet-sponsored` (**opt-in community preset**) — `https://ccd-facilitator.fizzl.eu` (`/supported`, `/transactions`, `/transactions.json`), Concordium Testnet (`ccd:testnet`), sponsored `feePayer` (`50/day`).
     - `custom` — any HTTPS URL passing SSRF guard + `GET /supported` preflight.
   - Dynamic parsing of optional backward-compatible `operator` metadata (`name`, `contact`, `termsUrl`, `transactionsUrl`, `transactionsJsonUrl`, `sponsorshipCaps`) from `/supported`.
   - Graceful fallback UX when a sponsored facilitator hits daily/per-seller caps (`429` / `SPONSOR_CAP_EXCEEDED`), prompting switch to self-hosted or user-paid fees.
   - Read-only `/transactions.json` reconciliation + explorer links (showing on-chain `decisionReceiptDigest` memo and payee IdP) in Panel Receipt Ledger and `agent-os doctor --x402 --facilitator <preset|url>`.
3. **Verification (`agent-os/scripts/verify-marketplace-reputation.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies publisher revocation fail-closed, proof-backed reputation anti-Sybil rejection, x402 paid pack unlock flow, `FacilitatorRegistry` preset resolution (`self-hosted` default, opt-in Fizzl Mainnet/Testnet presets, SSRF blocking on custom URLs), mock `/supported` + `/transactions.json` reconciliation, and sponsored cap fallback.
