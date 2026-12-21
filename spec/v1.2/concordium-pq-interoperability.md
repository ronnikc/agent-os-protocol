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

## 5. Fizzl x402 Trust Index interoperability replay (FZTI v4)

**Fizzl (fizzl.eu)** provided the Trust Index anchor and cosignature.

The [19 December 2026 fixture](vectors/fizzl-fzti-v4-2026-12-19.json) pairs the exact 252 bytes of [Concordium mainnet RegisterData at block 55,768,404](https://ccdexplorer.io/mainnet/transaction/dac3f047dfee821996b9603114416b51ee5a28ab81c882ff3cdb6c0201e23bf6) with the original public cosignature from [x402 Doctor](https://x402-doctor.fizzl.eu/api/v1/anchor-pq?kind=trust&day=2026-12-19). The snapshot retains the public key, signature, root and transaction ID. It omits the service's computed verdicts.

After the workspace build, run `npm run verify-fizzl-pq-anchor` offline. The existing `verify-live-pll-and-fizzl` gate also runs it under `verify-all`.

1. Check the transaction reference and the SHA-256 digest of the captured CBOR bytes. Decode the text string and compare the version, day, record count (133,830) and root with the expected snapshot.
2. Verify Fizzl's `pq-hybrid-v1` artifact cosignature with the pinned public key fingerprint and the Agent OS ML-DSA-65 provider. The signed message is the UTF-8 encoding of `agent-os-pq-attestation-v1:` followed by the lowercase hex root.
3. Recompute the FZTI v4 `pq` field as SHA-256 of the **32 raw root bytes followed by the 3,309 raw signature bytes**. Compare it with the commitment in the captured registration. The signer fingerprint is a separate SHA-256 of the raw public key.

The key pin applies only to this historical vector. The replay checks the signed root and its commitment. It does not query a node, establish chain finality, prove a seller's inclusion, verify an individual delivery or change Concordium transaction authentication. The [FZDL v1 delivery fixture](vectors/fizzl-live-delivery-replay.json) remains independent.
