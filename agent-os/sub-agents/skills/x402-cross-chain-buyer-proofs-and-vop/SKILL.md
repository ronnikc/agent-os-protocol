Title: x402 Cross-Chain Buyer Proofs & EU VoP
Keywords: x402-buyer-requirements, concordium-buyer-proof-v2, caip2-base-solana, atomic-statement-v2, payonce-eu-vop, payonce-idempotency-ledger, governed-x402-pipeline
Agents: concordium-pll-and-x402-engineer, commerce-payments, payment-compliance-vop-specialist
When to use: Verify multi-network x402 buyer-requirements, attach Concordium ZKP buyer proofs on Concordium, Base, or Solana, and enforce EU VoP and Pay-Once guards.
Version: 1.3.0
Last updated: 2026-12-17

# x402 Cross-Chain Buyer Proofs & EU VoP

## Overview

Implement and verify the normative x402 Foundation `buyer-requirements` and `concordium-buyer-proof` (v1 `payer-account` and v2 `origin+payer` / `payer-key`) extensions (`x402-foundation/x402#4767`) across TypeScript, Go, and Rust, plus PayOnce EU Verification of Payee (VoP) and duplicate-payment guards.

## Workflow

1. **Enforce Normative `buyer-requirements` Parsing (`x402#4767` `fa99345`):**
   - Strictly validate the 5-fact vocabulary (`adult`, `eu-residence`, `eu-nationality`, `id-document-valid`, `outside-embargo`) pinned to UTC payment day and the exact 27 ISO 3166-1 alpha-2 EU member state codes.
   - Require `minimumLevel` (when present) to be a trust-framework-qualified object `{ framework, level }`, verifying against the actual issuer and trust framework and rejecting unsupported frameworks or insufficient assurance levels fail-closed.
   - Enforce strict `challenge` XOR (`oneOf`): either `url` (HTTPS + same-origin + SSRF-blocked private/metadata hosts) OR `value` together with a strict RFC 3339 `expiresAt` (rejecting invalid calendar dates like Feb 30 or missing timezone offsets while handling fractional seconds and valid offsets) — never both and never neither.
2. **Lock Cross-Language Challenge Vectors, Key Derivation & CAIP-2 Mapping:**
   - Map Concordium CAIP-2 genesis hashes (`ccd:9dd9ca4d19e9393877d2c44b70f89acb` → `mainnet`, `ccd:4221332d34e1694168c2a0c0b3fd0f27` → `testnet`).
   - Enforce normative EVM `payer.key` derivation strictly as **`secp256k1-uncompressed`** (rejecting compressed 33-byte keys fail-closed until upstream supports them) alongside **`ed25519`** for Solana, plus lowercase `origin` and lowercase `eip155` `payer.address` normalization.
   - Keep `spec/conformance/x402-buyer-requirements-4767-vectors.json` as the single shared fixture pack: TypeScript runs the full fixture pack in CI, while Go (`buyer_proof_verifier_test.go`) and Rust (`buyer_proof.rs`) execute the 4 shared normative challenge vectors in CI alongside their native unit suites.
3. **Separate Structural Checks From Cryptographic Chain Verification ("Shape Is Not Proof"):**
   - Fail closed (`BUYER_PROOF_CHAIN_VERIFIER_REQUIRED`) whenever a chain verifier is omitted; never report structural parsing as verified.
   - Return `503 buyer_proof_verifier_unavailable` (never `buyer_proof_invalid` and zero settlement) when the Concordium node is unreachable.
   - Require explicit owner linkability consent (`BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED`) before disclosing linkable credential IDs to new seller origins.

## Quality Gate

- `npm run verify-x402-buyer-requirements`, `npm run verify-x402-chain-verifier`, and `npm run verify-governed-x402-pipeline` pass 100% cleanly against `spec/conformance/x402-buyer-requirements-4767-vectors.json`
- Go (`verify-go-sdk.yml` / `buyer_proof_verifier_test.go`) and Rust (`verify-desktop-rust.yml` / `buyer_proof.rs`) shared challenge vector CI checks pass cleanly
- Zero secret material or raw PII persisted in bundles, logs, or on-chain commitments

## Chain Metadata

```yaml
slug: x402-cross-chain-buyer-proofs-and-vop
stage: S4
suggested_next:
  - authoritative-spend-control-and-order-engine
  - verification-gate
```
