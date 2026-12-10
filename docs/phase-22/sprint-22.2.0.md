<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 22.2.0 — Verification of Payee (`VoP`), Pay-Once Guard & Proof-of-Delivery Commerce (`AO-22C`)

## Goal
Protect autonomous x402 payments against impostor payees, duplicate invoice payments, and unverified deliveries via a pluggable 4-verdict Verification of Payee (`VoP`) gate, durable pay-once idempotency, CIS-8004/Fizzl/PayOnce badge probes, and a Proof-of-Delivery Merkle verifier for PLL-ready escrow.

## Deliverables
1. **Verification of Payee & Pay-Once Guard (`packages/concordium-commerce/src/payee-verification.ts`):**
   - Implement 4-verdict VoP (`MATCH`, `CLOSE_MATCH` → fail-closed `APPROVAL_REQUIRED` requiring signed `DecisionReceipt`, `NO_MATCH` / `UNVERIFIED` → `PAYEE_VERIFICATION_FAILED`).
   - Implement pluggable `PayeeVerificationProvider` adapters for Concordium's official CIS-8004 badge endpoint (`https://agent-registry-mcp.concordium.com/v1/check-badge/<token>`), Fizzl's `concordium_badge_check`, and opt-in PayOnce `check_payee` (all SSRF-guarded via `validateFacilitatorUrl()`).
   - Implement `PayOnceIdempotencyLedger` rejecting duplicate `(network, invoiceId, payTo, amount, asset)` settlement attempts fail-closed (`PAYABLE_ALREADY_PAID`).
2. **Proof-of-Delivery Merkle Verifier (`packages/concordium-commerce/src/delivery-proof-verifier.ts`):**
   - Verify SHA-256 response delivery hashes and Merkle inclusion proofs (compatible with Fizzl's `GET /delivery/:tx` + daily Concordium mainnet root) and emit a `TaskVerifierContract`-compatible `VerificationVerdict` for `VerifierGatedEscrowEngine` / `PllEscrowTransport`.
3. **Extended `agent-os doctor --x402` (`agent-os/scripts/x402-doctor-cli.ts`):**
   - Add opt-in `--online` seller badge & VoP preflight probes alongside existing `/supported` facilitator checks.
4. **Verification (`agent-os/scripts/verify-payee-vop-and-delivery.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves all 4 VoP verdicts over loopback mock providers, `PAYABLE_ALREADY_PAID` duplicate block, valid & tampered delivery Merkle proof verification, and `PllEscrowTransport` proof-of-delivery release gating.
