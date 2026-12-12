# Agent OS Open Protocol v1.2 — Hybrid Post-Quantum Cryptography Extension

**Status:** Normative Additive Extension (100% backward-compatible with Open Protocol `v1.0` and `v1.1`)  
**Target Standards:** NIST FIPS-203 (`ML-KEM-768`), NIST FIPS-204 (`ML-DSA-65`), NIST FIPS-205 (`SLH-DSA-SHA2-128s`)

## Overview

Open Protocol `v1.2` defines wire-level Hybrid Post-Quantum Cryptography (PQC) envelopes, domain-separated signing inputs, key encapsulation transcripts, and compact on-chain Concordium commitment bindings so Agent OS Protocol deployments resist **Harvest-Now, Decrypt-Later (HNDL)** attacks and future Cryptographically Relevant Quantum Computers (CRQCs) without breaking any existing `v1.0` or `v1.1` classical verifier.

### Core Security Invariant: Always Hybrid (`Classical AND Post-Quantum`)

- Classical verification (`Ed25519`, `ES256`, or Concordium Account Threshold Signatures; `X25519` for key agreement) **MUST** remain mandatory.
- Post-quantum verification (`ML-DSA-65`, `SLH-DSA-SHA2-128s`, `ML-KEM-768`) **MUST** run alongside classical cryptography—never in place of it.
- Downgrading or stripping `pq_cosignature` when policy requires `requirePostQuantum: true` **MUST** fail closed with `PQ_DOWNGRADE_REJECTED`.
- Downgrading a hybrid KEM handshake to classical-only **MUST** fail closed with `KEM_DOWNGRADE_REJECTED`.

## Normative Documents

1. [`hybrid-pqc-signatures.md`](./hybrid-pqc-signatures.md) — FIPS-204 (`ML-DSA-65`) & FIPS-205 (`SLH-DSA-SHA2-128s`) domain-separated co-signatures, signer pinning (`UNTRUSTED_PQ_SIGNER`), and refusal codes.
2. [`hybrid-pqc-kem-and-transport.md`](./hybrid-pqc-kem-and-transport.md) — Hybrid `X25519 + ML-KEM-768` (`x25519-mlkem768-v1`) key encapsulation, HKDF-SHA256 transcript binding, and TLS 1.3 `X25519MLKEM768` transport profile.
3. [`concordium-pq-interoperability.md`](./concordium-pq-interoperability.md) — Hybrid Concordium receipts, compact `pqKeySha256` memo/CIS-4 commitments, zero-PII HNDL guard (`ONCHAIN_PII_REJECTED`), and honest L1 vs. off-chain quantum-safety boundary.

## Machine-Readable Schemas & Golden Vectors

- `schemas/hybrid-pq-cosignature.schema.json` (Draft 2020-12)
- `schemas/hybrid-kem-envelope.schema.json` (Draft 2020-12)
- `schemas/concordium-pq-commitment.schema.json` (Draft 2020-12)
- `vectors/conformance-vectors-v1.2.json` — Real NIST FIPS-203, FIPS-204, and FIPS-205 positive & negative conformance vectors verified byte-for-byte across TypeScript, Go, Rust, and Python.
