Title: x402 Cross-Chain Buyer Proofs & EU VoP
Keywords: x402-buyer-requirements, concordium-buyer-proof-v2, caip2-base-solana, atomic-statement-v2, payonce-eu-vop, payonce-idempotency-ledger, governed-x402-pipeline
Agents: concordium-pll-and-x402-engineer, commerce-payments, payment-compliance-vop-specialist
When to use: Verify multi-network x402 buyer-requirements, attach Concordium ZKP buyer proofs on Concordium, Base, or Solana, and enforce PayOnce EU VoP and duplicate-payment guards.
Version: 1.1.0
Last updated: 2026-12-12

# x402 Cross-Chain Buyer Proofs & EU VoP

## Overview

Verify multi-network x402 buyer-requirements, attach Concordium ZKP buyer proofs on Concordium, Base, or Solana, and enforce PayOnce EU VoP and duplicate-payment guards.

## Workflow

1. **Validate Security & Protocol Preconditions:** Confirm pinned trusted signers or Concordium on-chain root of trust, zero-PII guards, and non-custodial key boundaries.
2. **Implement Against Normative Schemas:** Use canonical JSON serialization, domain-separated digests, and strict fail-closed error codes.
3. **Verify End-to-End Offline & Cross-Language:** Run deterministic positive and negative vectors across all targeted runtimes and SDKs.

## Quality Gate

- `npm run verify-x402-buyer-requirements && npm run verify-governed-x402-pipeline` passes 100% cleanly
- Zero secret material or raw PII persisted in bundles, logs, or on-chain commitments
- Zero dependency security advisories across npm, Cargo, Go, and Python

## Chain Metadata

```yaml
slug: x402-cross-chain-buyer-proofs-and-vop
stage: S4
suggested_next:
  - verification-gate
```
