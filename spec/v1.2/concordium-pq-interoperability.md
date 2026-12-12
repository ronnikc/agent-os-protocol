# Open Protocol v1.2 — Concordium Post-Quantum Interoperability & Honest Boundary

## 1. Honest Architectural Boundary (What Is Quantum-Safe Today vs. L1 Consensus)

Agent OS Protocol explicitly separates **off-chain governance & transport cryptography** (quantum-safe today via Open Protocol `v1.2`) from **Concordium Layer-1 blockchain primitives** (governed by Concordium's own protocol upgrade roadmap):

| Layer | Cryptography Today | Quantum-Safety Status (v1.2) |
|---|---|---|
| Off-chain `DecisionReceipt`, `DelegationChain`, Marketplace Packs | `Ed25519`/`ES256` + `ML-DSA-65` (`FIPS-204`) | **Hybrid Quantum-Safe Today** |
| Archival Audit Bundles & Compliance Evidence Packs | `Ed25519` + `SLH-DSA-SHA2-128s` (`FIPS-205`) | **Hybrid Quantum-Safe Today** |
| E2EE Sync, Workstation Bridge & Ingress Transport | `X25519` + `ML-KEM-768` (`FIPS-203`) / `X25519MLKEM768` | **HNDL-Resistant Today** |
| Concordium On-Chain Memo / CIS-4 PQ Binding | `SHA-256` (`pqKeySha256`) commitment (`<= 256` bytes) | **Grover-Safe Commitment (128-bit PQ security)** |
| External Identity Handoff (`ccd-ext-id-handoff+jwt`) | `Ed25519` + optional `ML-DSA-65` + Zero-PII on-chain guard | **Zero-PII HNDL-Safe** |
| Concordium L1 Account Threshold Signatures & Transaction Auth | On-chain `Ed25519` (BLS12-381 for ID/AR ZKPs) | **Classical L1 (pending future Concordium L1 PQ upgrade)** |

**No Agent OS documentation or telemetry may claim Concordium L1 transactions or on-chain Anonymity Revoker shares are natively post-quantum today.**

## 2. Compact On-Chain Memo Commitment (`<= 256` Bytes)

Because Concordium memos are bounded at `256` bytes while an `ML-DSA-65` public key is `1,952` bytes and signature is `3,309` bytes, on-chain anchoring binds the compact lowercase hex SHA-256 digest:

```text
agent-os:pq-receipt:<payloadDigest[0..16]>:<pqKeySha256[0..16]>
```

- Maximum length: `53` ASCII bytes (well within Concordium's 256-byte CBOR memo cap).
- Off-chain verifiers recompute `sha256(raw_pq_public_key_bytes)` and validate the full `ML-DSA-65` / `SLH-DSA-SHA2-128s` signature alongside Concordium's on-chain Ed25519 threshold verification.

## 3. Zero-PII On-Chain HNDL Guard (`ONCHAIN_PII_REJECTED`)

Any metadata written to Concordium memos, CIS-4 public credential attributes, or public audit descriptors **MUST** never contain raw personally identifiable information (`firstName`, `lastName`, `fullName`, `birthdate`, `dateOfBirth`, `documentNumber`, `passportNumber`, `email`, `phone`, `ssn`, `nationalId`, `streetAddress`). Attempting to anchor raw PII **MUST** fail closed with `ONCHAIN_PII_REJECTED`.

## 4. Crypto-Agile On-Chain Account Key Dispatch

Verifiers abstract Concordium account verify keys behind a tagged scheme (`ed25519` today; reserved `ml-dsa-65-future` hook) so future Concordium L1 protocol upgrades plug in without breaking receipt formats.
