<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 26.3.0 — Hybrid Post-Quantum Concordium Governance & HNDL-Safe Identity Binding (`AO-26D`)

[Phase 26 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Make every Agent OS governance artifact touching Concordium quantum-resistant **today** — without misrepresenting Concordium L1's current Ed25519/BLS12-381 consensus boundary — by combining on-chain Concordium account signatures with FIPS-204/205 PQ co-signatures, quantum-resistant `SHA-256` on-chain commitments, and strict zero-PII HNDL protection.

## Deliverables

1. **Hybrid `concordium-account + ML-DSA-65 / SLH-DSA` Verification (`packages/concordium-commerce/src/decision-receipt-verifier.ts`):**
   - `verifyDecisionReceiptConcordiumHybrid(receipt, accountInfo, options)`:
     - Verifies BOTH the live on-chain Concordium account multi-key/multi-credential Ed25519 signature AND the `pq_cosignature` (`ML-DSA-65` or `SLH-DSA-SHA2-128s`), enforcing `trustedPqPublicKeys` / `expectedPqKeySha256` and `requirePq` (`PQ_DOWNGRADE_REJECTED`).
2. **Quantum-Resistant On-Chain Commitment Anchoring (`packages/concordium-commerce` & `packages/governance-bridge`):**
   - Compact Concordium x402 memo helper: `agent-os:pq-receipt:<payloadDigest16>:<pqKeySha256Prefix16>` (fits cleanly inside Concordium's 256-byte transfer memo limit while anchoring the PQ key commitment via quantum-resistant SHA-256).
   - Optional `pqKeySha256` field in `Cis4Web3IdCredentialDraft` metadata linking a CIS-4 Web3 ID credential to the operator's Post-Quantum signing key.
3. **Identity Evidence Bridge PQ Co-Signing & Zero-PII HNDL Guard (`packages/concordium-commerce/src/identity-evidence-bridge.ts` & `services/concordium-identity-bridge/`):**
   - Optional `ML-DSA-65` co-signature attachment on `ccd-ext-id-handoff+jwt` (`agent-os-pq-id-handoff-v1:`) and `cis4CredentialDraft`.
   - Fail-closed `ONCHAIN_PII_REJECTED` guard rejecting any unhashed PII fields (`firstName`, `lastName`, `birthdate`, `documentNumber`, `email`) from on-chain memo or CIS-4 public metadata payloads.
4. **Crypto-Agile Concordium `AccountVerifyKey` Abstraction:**
   - Refactor key-scheme dispatch inside TypeScript, Go, Rust, and Python Concordium verifiers around a typed key-scheme switch (`Ed25519` today; ready to plug in future Concordium L1 PQ `AccountVerifyKey` `oneof` variants with zero breaking changes).
5. **Verification Gate (`agent-os/scripts/verify-concordium-pq.ts`, `npm run verify-concordium-pq`):**
   - Proves hybrid `concordium-account + ML-DSA-65` pass/tamper/downgrade rejection, memo size & digest binding (`<= 256` bytes), `IdentityEvidenceBridge` PQ handoff co-signing, and `ONCHAIN_PII_REJECTED`.

## Exit Criteria

- `npm run verify-concordium-pq`, `npm run verify-identity-bridge`, and `npm run verify-governance-bridge` pass on Ubuntu and Windows CI.
