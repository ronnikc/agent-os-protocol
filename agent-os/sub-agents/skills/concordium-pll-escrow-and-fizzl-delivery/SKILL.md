Title: Concordium PLL Escrow & Fizzl Delivery Proofs
Keywords: concordium-pll-transport, fizzl-fzdl-v1, fizzl-daily-anchor-memo, typesafe-jev-verdict, zero-contract-pll, verifier-gated-escrow, m-of-n-arbitration
Agents: concordium-pll-and-x402-engineer, autonomous-rfq-commerce-architect, concordium-smart-contract-engineer, commerce-payments
When to use: Configure Concordium Protocol-Level Locking zero-contract escrow, verify Fizzl delivery Merkle proofs plus Jev verdicts and daily mainnet anchor memos, and run M-of-N arbitration.
Version: 1.2.0
Last updated: 2026-12-15

# Concordium PLL Escrow & Fizzl Delivery Proofs

## Overview

Configure Concordium Protocol-Level Locking zero-contract escrow, verify Fizzl delivery Merkle proofs plus Jev verdicts and daily mainnet anchor memos, and run M-of-N arbitration.

## Workflow

1. **Validate Security & Protocol Preconditions:** Confirm pinned trusted signers or Concordium on-chain root of trust, zero-PII guards, and non-custodial key boundaries. When an agent also spends on Solana, pair Fizzl `/delivery/:tx` verification with on-chain `fizzl-limits` v1/v2 spending policy + Squads v4 upgrade-posture verification (`solana-fizzl-limits-merkle-and-squads-v4`).
2. **Implement Against Normative Schemas:** Use canonical JSON serialization, domain-separated digests, and strict fail-closed error codes (`buyer_proof_verifier_unavailable`, canonical PDA mismatch, and v1/v2 layout guards).
3. **Verify End-to-End Offline & Cross-Language:** Run deterministic positive and negative vectors across all targeted runtimes and SDKs (`npm run verify-live-pll-and-fizzl`, `npm run verify-payee-vop-and-delivery`, `npm run verify-fizzl-limits-solana`).

## Quality Gate

- `npm run verify-live-pll-and-fizzl && npm run verify-payee-vop-and-delivery` passes 100% cleanly
- Zero secret material or raw PII persisted in bundles, logs, or on-chain commitments
- Zero dependency security advisories across npm, Cargo, Go, and Python

## Chain Metadata

```yaml
slug: concordium-pll-escrow-and-fizzl-delivery
stage: S4
suggested_next:
  - verification-gate
```
