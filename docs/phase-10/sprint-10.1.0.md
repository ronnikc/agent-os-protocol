<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 10.1.0 — Receipt-Gated x402 Commerce & On-Chain Memo Binding (`AO-10B`)

## Goal
Create an unbroken cryptographic chain from operator approval to on-chain x402 settlement by gating `CommerceAuthorization.authorize(quote)` on a verified `DecisionReceipt` and committing `decisionReceiptDigest` into `PaymentReceipt` memo hashes.

## Deliverables
1. `packages/concordium-commerce/src/statements-receipts.ts`: add optional `decisionReceiptDigest?: string` (64-char hex) to `PaymentReceipt`, validated and included in `canonicalReceiptJson()` and `hashPaymentReceipt()`.
2. `packages/concordium-commerce/src/receipt-gated-commerce.ts` (re-exported from `index.ts`): `computeCommerceQuoteTermsDigest()`, `createReceiptGatedAuthorization()` verifying Ed25519 / ES256 / Concordium account `DecisionReceipt` against the exact live x402 quote + commercial terms (and optional `MandatePolicyHook`) before returning a signer.
3. Verification script `agent-os/scripts/verify-receipt-commerce.ts` (`npm run verify-receipt-commerce`, wired into `verify-all` and `tsconfig.scripts.json`).
