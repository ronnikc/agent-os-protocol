<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 26 Risk & Gaps Register — Hybrid Post-Quantum Cryptography & Open Protocol `v1.2`

[Phase 26 README](README.md) · [Architecture Spec](architecture-spec.md)

---

| ID | Risk / Gap | Severity | Concrete Mitigation Built Into Phase 26 |
|---|---|---|---|
| **R26-01** | **Downgrade Attack (Stripping `pq_cosignature` or Hybrid KEM):** An attacker strips `pq_cosignature` from a receipt or downgrades a Workstation Bridge handshake to classical `X25519` only. | Critical | Fail-closed `requirePostQuantum: true` (`PQ_DOWNGRADE_REJECTED`) and `requireHybridKem: true` (`KEM_DOWNGRADE_REJECTED`) + Policy Simulator guard `POLICY_CANNOT_DOWNGRADE_PQ`. |
| **R26-02** | **Unpinned PQ Public Key Footgun:** A caller verifies a PQ co-signature against an untrusted attacker-generated `ML-DSA-65` key embedded in the receipt. | Critical | Mirror `v3.5.2`'s fail-closed pinning on the PQ side: `trustedPqPublicKeys` / `trustedPqKeyHashes` required whenever `requirePostQuantum: true` (`UNTRUSTED_PQ_SIGNER` / `NO_TRUSTED_SIGNERS_CONFIGURED`). |
| **R26-03** | **PQ Library Maturity / New Cryptographic Bugs:** Pure PQ libraries are younger than Ed25519; a flaw in a PQ library alone must never weaken today's classical security. | High | Strictly **Hybrid (`Classical AND PQ`)** everywhere — both signatures must verify and both KEM secrets feed `HKDF-SHA256`. Classical security is never weakened. |
| **R26-04** | **Concordium L1 Quantum Boundary Misrepresentation:** Overselling Concordium transactions or native Base ID AR shares as "quantum-safe on-chain today" when Concordium L1 still uses Ed25519 & BLS12-381/ElGamal. | High | Explicit normative disclosure in `spec/v1.2/concordium-pq-interoperability.md`, docs, and UI: Agent OS secures off-chain governance approvals, audit seals, key exchanges, and SHA-256 on-chain commitments today; L1 transaction/AR consensus upgrades remain Concordium Foundation protocol scope. |
| **R26-05** | **Dependency Bloat & Supply-Chain CVEs Across 4 Ecosystems:** Pulling heavy C/C++ bindings (`liboqs`) into core bridges breaks zero-dep Python/Go installs and Windows builds. | High | Keep core Go/Python/Rust/TS packages slim; isolate all PQC crypto in opt-in companion packages (`@agent-os-protocol/pq-crypto`, `sdks/go/agentosbridge-pq`, `sdks/rust/agent-os-protocol-pq`, `agent-os-bridge[pq]`) audited by `security-audit.yml` (`npm audit`, `govulncheck`, `cargo audit`). |
| **R26-06** | **Signature Size Impact on HTTP Headers, QR Codes & Memos:** `ML-DSA-65` signatures are ~3.3 KB (`SLH-DSA-SHA2-128s` ~7.8 KB), exceeding 256-byte Concordium transfer memos and dense QR codes. | Medium | Never place raw PQ signatures in Concordium memos or QR codes; commit only the 32-byte `SHA-256` digest / `pqKeySha256` on-chain and carry full PQ co-signatures in JSON receipt/audit envelopes. |
| **R26-07** | **Reference Mock Provider Accidentally Used in Production:** `createDeterministicReferencePqProvider()` (HMAC-SHA512 test helper from Phase 22) could be mistaken for real FIPS-204. | High | Mark `createDeterministicReferencePqProvider()` `@deprecated`, block it in production verifier paths, and verify all `spec/v1.2/` golden vectors using real NIST FIPS-204/205 algorithms. |
| **R26-08** | **Version Constant Drift Across Releases:** Hardcoded version strings in Panel telemetry (`ops-routes.ts`) and CLIs can lag behind `package.json` on release PRs (observed during `v3.6.0`). | Low | Introduce shared `getRuntimeVersion()` reading root `package.json` dynamically in Sprint `26.4.0`. |
