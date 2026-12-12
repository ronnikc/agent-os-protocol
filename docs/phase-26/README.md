<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 26 — Production Hybrid Post-Quantum Cryptography & Open Protocol `v1.2` (`v3.7.0`)

**Status** — **Implemented & Verified ([Release Evidence](release-evidence.md))** · Targets **`v3.7.0`** across TypeScript, Go, Rust, Python, Desktop, Hosted Lobby, and Concordium governance surfaces.

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Phase 25 plan](../phase-25/README.md) · [Phase 24 plan](../phase-24/README.md)

---

## Release objective

Agent OS Protocol `v3.6.0` established fail-closed trust-anchor enforcement by default (`NO_TRUSTED_SIGNERS_CONFIGURED`), 1-line on-chain Concordium account verifiers across all four SDKs, and the pluggable Concordium Identity Evidence Bridge (EUDI PID, Google/Apple mDL, and Persona KYC → CIS-4 Web3 ID ZKPs & Native IdP handoff). Meanwhile, symmetric storage (`AES-256-GCM`), key derivation (`HKDF-SHA256`), hashes (`SHA-256`), and webhook MACs (`HMAC-SHA256`) are already quantum-resistant at 128-bit post-quantum security.

However, classical asymmetric primitives (`Ed25519`, `ES256`, `X25519` ECDHE, and Concordium's current L1 Ed25519/BLS12-381 layer) remain exposed to Shor's algorithm — including immediate **Harvest-Now, Decrypt-Later (HNDL)** exposure on recorded key exchanges and long-term signature forgery risks on archived governance proofs. While `v1.1` introduced the optional `pq_cosignature` wire envelope, Node 22 lacks native OpenSSL 3.5 ML-DSA support and Go/Rust/Python currently fail closed with `PQ_VERIFIER_UNAVAILABLE`.

**Phase 26 (`v3.7.0`) upgrades Agent OS Protocol to production-grade, standards-compliant Hybrid Post-Quantum Cryptography (NIST FIPS-203, FIPS-204, FIPS-205) and publishes Open Protocol `v1.2`:**

1. **Open Protocol `v1.2` Normative Hybrid PQC Specification & Real Golden Vectors (`AO-26A`):** Publish normative RFC specs (`spec/v1.2/`), Draft 2020-12 JSON Schemas, and real NIST FIPS-203/204/205 golden test vectors (positive, tamper, and downgrade-rejection) verified by `@agent-os-protocol/conformance`.
2. **Production NIST FIPS-204 (`ML-DSA-65`) & FIPS-205 (`SLH-DSA-SHA2-128s`) Signing in TypeScript (`AO-26B`):** Replace test-only PQ mocks with real audited FIPS-204/205 cryptography (automatic native OpenSSL 3.5+ detection on Node 24+ with audited pure-JS fallback via optional `@agent-os-protocol/pq-crypto`), add `trustedPqPublicKeys` pinning (`UNTRUSTED_PQ_SIGNER`) & `requirePostQuantum` policy enforcement (`PQ_DOWNGRADE_REJECTED`), and extend hybrid PQ co-signing to `DelegationChain`, Signed Marketplace Packs, Offline Audit Bundles, and Identity Handoff JWTs.
3. **Hybrid `X25519 + ML-KEM-768` (FIPS-203) Key Encapsulation & HNDL Transport Hardening (`AO-26C`):** Eliminate Harvest-Now, Decrypt-Later exposure across Workstation Bridge pairing, E2EE Sync key agreement, and Mobile Companion bootstrap using domain-separated hybrid `X25519 + ML-KEM-768 → HKDF-SHA256 → AES-256-GCM`, paired with TLS 1.3 `X25519MLKEM768` enterprise ingress templates and `agent-os doctor --pqc`.
4. **Hybrid Post-Quantum Concordium Governance & HNDL-Safe Identity Discipline (`AO-26D`):** Pair on-chain `concordium-account` receipts & x402 authorizations with mandatory hybrid `ML-DSA-65` / `SLH-DSA` co-signatures and quantum-resistant `SHA-256` PQ key-commitment anchoring in Concordium memos / CIS-4 metadata, enforce zero-PII on-chain HNDL hygiene (`ONCHAIN_PII_REJECTED`), and future-proof all 4 Concordium verifiers for future Concordium L1 `AccountVerifyKey` PQ upgrades.
5. **Polyglot Optional PQC Companion Packages Across Go, Rust & Python (`AO-26E`):** Ship real FIPS-203/204/205 verification in optional companion sub-packages (`sdks/go/agentosbridge-pq`, `sdks/rust/agent-os-protocol-pq`, `agent-os-bridge[pq]`) passing all `spec/v1.2/` golden vectors byte-for-byte with zero CVEs — while keeping core Go and Python bridges 100% zero-dependency and core Rust minimal. Also replaces hardcoded Panel/CLI version strings with dynamic `package.json` resolution.
6. **Interactive `/try/#pqc` Playground, 4-Language `v1.2` Conformance Matrix & Phase 26 E2E Gate (`AO-26F`):** Add a pure-browser Hybrid PQC verification & downgrade-rejection demo on `/try/`, publish `docs/post-quantum-hybrid-governance.md`, and lock `verify-phase26-e2e` into dual-OS CI.

> **Honest Cryptographic & L1 Boundaries (Zero Overselling):**
> - **Always Hybrid (`Classical AND Post-Quantum`), Never PQ-Only Replacement:** Every `v1.2` hybrid signature requires BOTH the classical signature (`Ed25519` / `ES256` / `concordium-account`) AND the NIST FIPS-204/205 co-signature to verify; every hybrid KEM combines BOTH `X25519` and `ML-KEM-768` shared secrets. Security is strictly at least as strong as the stronger primitive.
> - **Concordium L1 Boundary:** Agent OS Protocol cannot alter Concordium L1 consensus (`Ed25519` transactions, `BLS12-381` / Bulletproofs / ElGamal AR shares). Phase 26 makes **Agent OS governance approvals, audit seals, key exchanges, off-chain identity proofs, and on-chain hash commitments** quantum-safe today while staying crypto-agile for Concordium's future L1 PQ upgrades.
> - **Zero Bloat in Core Bridges:** Core `sdks/go/agentosbridge` (`0` deps), core `sdks/python/agent_os_bridge` (`dependencies = []`), and core `sdks/rust/agent-os-bridge` stay lightweight; all PQC dependencies live in dedicated opt-in companion packages/extras.

---

## Architecture overview

```mermaid
flowchart TB
    SPEC["Open Protocol v1.2 Spec & Vectors (26.0)\n(FIPS-203 ML-KEM-768 · FIPS-204 ML-DSA-65 · FIPS-205 SLH-DSA)"]
    TSPQ["TypeScript Hybrid PQ Signing & Policy (26.1)\n(@agent-os-protocol/pq-crypto · requirePostQuantum)"]
    KEM["Hybrid X25519 + ML-KEM-768 & TLS 1.3 (26.2)\n(Workstation Bridge · E2EE Sync · agent-os doctor --pqc)"]
    CCD["Hybrid PQ Concordium Governance (26.3)\n(concordium-account + ML-DSA-65 · Zero-PII CIS-4 · Memo Anchors)"]
    POLY["Polyglot Optional PQC Sub-Packages (26.4)\n(Go agentosbridge-pq · Rust agent-os-protocol-pq · Python [pq])"]
    E2E["/try/#pqc Demo & 4-Language v1.2 Conformance (26.5)\n(verify-phase26-e2e · Release Readiness)"]

    SPEC --> TSPQ
    SPEC --> KEM
    TSPQ --> CCD
    SPEC --> POLY
    TSPQ --> POLY
    KEM --> E2E
    CCD --> E2E
    POLY --> E2E
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [26.0.0 — Open Protocol `v1.2` Normative Hybrid PQC Spec, Schemas & Golden Vectors (`AO-26A`)](sprint-26.0.0.md) | `spec/v1.2/` RFC specs (`hybrid-pqc-signatures.md`, `hybrid-pqc-kem-and-transport.md`, `concordium-pq-interoperability.md`), Draft 2020-12 JSON Schemas, real FIPS-203/204/205 golden vectors, `@agent-os-protocol/conformance` `v1.2` runner | `npm run verify-protocol-conformance` · `npm run verify-pqc-vectors` |
| [26.1.0 — Real NIST FIPS-204/205 Signing, Key Pinning & Extended Artifact Co-Signing (`AO-26B`)](sprint-26.1.0.md) | Optional `@agent-os-protocol/pq-crypto` (native OpenSSL 3.5+ auto-detect + audited pure-JS FIPS-204/205 fallback), `trustedPqPublicKeys` (`UNTRUSTED_PQ_SIGNER`), `requirePostQuantum` (`PQ_DOWNGRADE_REJECTED`), hybrid PQ co-signing on `DecisionReceipt`, `DelegationChain`, Marketplace Packs & Audit Bundles | `npm run verify-pq-receipts` · `npm run verify-policy-simulator` |
| [26.2.0 — Hybrid `X25519 + ML-KEM-768` Key Exchange & HNDL Transport Hardening (`AO-26C`)](sprint-26.2.0.md) | `packages/protocol-core/src/pq-kem.ts` (`x25519-mlkem768-v1` → `HKDF-SHA256` → `AES-256-GCM`), Workstation Bridge & E2EE Sync hybrid KEM upgrade (`KEM_DOWNGRADE_REJECTED`), TLS 1.3 `X25519MLKEM768` enterprise ingress configs, `agent-os doctor --pqc` | `npm run verify-pq-kem` · `npm run verify-e2ee-sync` |
| [26.3.0 — Hybrid Post-Quantum Concordium Governance & HNDL-Safe Identity Binding (`AO-26D`)](sprint-26.3.0.md) | Hybrid `concordium-account + ML-DSA-65/SLH-DSA` `DecisionReceipt` & x402 enforcement, `pqKeySha256` commitment anchoring in Concordium memos & CIS-4 metadata, `IdentityEvidenceBridge` PQ co-signing + `ONCHAIN_PII_REJECTED` guard, crypto-agile `AccountVerifyKey` verifier interface | `npm run verify-concordium-pq` · `npm run verify-identity-bridge` |
| [26.4.0 — Polyglot Optional PQC Companion Packages (Go, Rust & Python) + Dynamic Version Resolution (`AO-26E`)](sprint-26.4.0.md) | `sdks/go/agentosbridge-pq` (Go stdlib `crypto/mlkem` + FIPS-204/205, 0 `govulncheck` CVEs), `sdks/rust/agent-os-protocol-pq` (RustCrypto `ml-dsa`/`ml-kem`, 0 RustSec advisories), `sdks/python/agent_os_bridge` `[pq]` extra (`dependencies = []` preserved), dynamic `package.json` version helper across Panel/CLIs | `npm run verify-polyglot-conformance` · dual-OS `go-test` & `rust-check` · `security-audit.yml` |
| [26.5.0 — Interactive `/try/#pqc` Playground, 4-Language `v1.2` Conformance Matrix & Phase 26 E2E Gate (`AO-26F`)](sprint-26.5.0.md) | `/try/#pqc` browser Hybrid PQC verification & downgrade-rejection demo, `verify-phase26-e2e` wired into `verify-all`, `docs/post-quantum-hybrid-governance.md`, `docs/phase-26/release-evidence.md` | `npm run verify-phase26-e2e` · `npm run verify-all` · `npm run verify-ui` |

---

## Definition of Done

Phase 26 is ready to cut **`v3.7.0`** when:
1. Open Protocol `v1.2` RFCs, JSON Schemas, and real NIST FIPS-203/204/205 golden vectors pass deterministically across TypeScript, Go, Rust, and Python with zero mock-only skips.
2. `AgentOsGovernanceBridge` and all 4 language bridges enforce `trustedPqPublicKeys` (`UNTRUSTED_PQ_SIGNER`) and fail-closed `requirePostQuantum` (`PQ_DOWNGRADE_REJECTED`) when configured, while staying 100% backward-compatible with Open Protocol `v1.0` and `v1.1` receipts.
3. Workstation Bridge pairing and E2EE Sync key agreement negotiate hybrid `X25519 + ML-KEM-768` (`x25519-mlkem768-v1`) and fail closed on downgrade (`KEM_DOWNGRADE_REJECTED`).
4. `concordium-account` receipts support mandatory hybrid `ML-DSA-65` / `SLH-DSA-SHA2-128s` co-signatures bound to `pqKeySha256` memo/CIS-4 commitments, and zero raw PII can ever enter on-chain payloads (`ONCHAIN_PII_REJECTED`).
5. All 4 ecosystem security audits (`npm audit`, RustSec `cargo audit`, Go `govulncheck`, Python zero-dep check) pass with 0 advisories on core packages and all new optional PQC companion packages.
6. Dual-OS (`ubuntu-latest` + `windows-latest`) CI and `verify-phase26-e2e` pass 100% green offline.
