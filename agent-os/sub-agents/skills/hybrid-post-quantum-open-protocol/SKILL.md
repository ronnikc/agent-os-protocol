Title: Hybrid Post-Quantum Open Protocol
Keywords: ml-kem-768, ml-dsa-65, slh-dsa-sha2-128s, nist-fips-203, nist-fips-204, nist-fips-205, x25519-mlkem768, hndl-zero-pii
Agents: post-quantum-cryptography-engineer, concordium-rust-sdk-specialist, concordium-go-sdk-specialist, open-protocol-v2-standards-architect, visual-mission-control-engineer
When to use: Implement and verify Always-Hybrid Ed25519 plus NIST FIPS-203/204/205 post-quantum receipts, hybrid KEM transport, Concordium PQ memos, and browser FIPS-204/205 verification.
Version: 1.1.0
Last updated: 2026-12-12

# Hybrid Post-Quantum Open Protocol

## Overview

Implement and verify Always-Hybrid Ed25519 plus NIST FIPS-203/204/205 post-quantum receipts, hybrid KEM transport, Concordium PQ memos, and browser FIPS-204/205 verification.

## Workflow

1. **Validate Security & Protocol Preconditions:** Confirm pinned trusted signers or Concordium on-chain root of trust, zero-PII guards, and non-custodial key boundaries.
2. **Implement Against Normative Schemas:** Use canonical JSON serialization, domain-separated digests, and strict fail-closed error codes.
3. **Verify End-to-End Offline & Cross-Language:** Run deterministic positive and negative vectors across all targeted runtimes and SDKs.

## Quality Gate

- `npm run verify-pqc-vectors && npm run verify-pq-kem && npm run verify-concordium-pq` passes 100% cleanly
- Zero secret material or raw PII persisted in bundles, logs, or on-chain commitments
- Zero dependency security advisories across npm, Cargo, Go, and Python

## Chain Metadata

```yaml
slug: hybrid-post-quantum-open-protocol
stage: S4
suggested_next:
  - verification-gate
```
