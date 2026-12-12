<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 26.0.0 — Open Protocol `v1.2` Normative Hybrid PQC Spec, Schemas & Golden Vectors (`AO-26A`)

[Phase 26 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Freeze the wire-level **Open Protocol `v1.2`** Hybrid Post-Quantum Cryptography specification (`spec/v1.2/`), JSON Schemas, and **real NIST FIPS-203/204/205 golden conformance vectors** before writing cross-language implementations so TypeScript, Go, Rust, Python, and independent third-party verifiers agree byte-for-byte.

## Deliverables

1. **Normative Specifications (`spec/v1.2/`):**
   - `spec/v1.2/README.md`: Compatibility guarantees (`v1.0` & `v1.1` additive compatibility), normative refusal codes (`PQ_VERIFIER_UNAVAILABLE`, `PQ_COSIGNATURE_INVALID`, `PQ_DIGEST_BINDING_MISMATCH`, `UNTRUSTED_PQ_SIGNER`, `PQ_DOWNGRADE_REJECTED`, `KEM_DOWNGRADE_REJECTED`, `ONCHAIN_PII_REJECTED`).
   - `spec/v1.2/hybrid-pqc-signatures.md`: Exact `ML-DSA-65` (FIPS-204) and `SLH-DSA-SHA2-128s` (FIPS-205) domain-separated signing prefixes and verification rules across `DecisionReceipt`, `DelegationChain`, Marketplace Packs, Audit Bundles, and Identity Handoff JWTs.
   - `spec/v1.2/hybrid-pqc-kem-and-transport.md`: Normative `x25519-mlkem768-v1` hybrid KEM transcript combiner (`HKDF-SHA256` → `AES-256-GCM`) and TLS 1.3 `X25519MLKEM768` transport profile.
   - `spec/v1.2/concordium-pq-interoperability.md`: Clear boundary between Concordium L1 classical primitives and Agent OS hybrid PQ governance, `pqKeySha256` memo/CIS-4 commitments, zero-PII HNDL rules, and future `AccountVerifyKey` extensibility.
2. **Draft 2020-12 JSON Schemas (`spec/v1.2/schemas/`):**
   - `hybrid-pq-cosignature.schema.json`
   - `hybrid-kem-envelope.schema.json`
   - `concordium-pq-commitment.schema.json`
3. **Real Cryptographic Golden Vectors (`spec/v1.2/vectors/conformance-vectors-v1.2.json`):**
   - Positive and negative vectors generated with real NIST FIPS-204 `ML-DSA-65`, FIPS-205 `SLH-DSA-SHA2-128s`, and FIPS-203 `ML-KEM-768 + X25519` (valid hybrid receipt, tampered PQ signature, swapped classical digest, untrusted PQ key, stripped PQ downgrade, valid hybrid KEM round-trip, tampered KEM ciphertext).
4. **Conformance Runner Extension (`packages/conformance`):**
   - Extend `@agent-os-protocol/conformance` to discover and validate `spec/v1.2/` schemas and vectors alongside `v1.0` and `v1.1`.
5. **Verification Gate (`agent-os/scripts/verify-pqc-vectors.ts`, `npm run verify-pqc-vectors`):**
   - Validates all `spec/v1.2/` schemas, deterministic vector integrity, and refusal code coverage offline.

## Exit Criteria

- `npm run verify-protocol-conformance` and `npm run verify-pqc-vectors` pass deterministically on Ubuntu and Windows CI.
