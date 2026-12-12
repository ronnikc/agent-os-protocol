<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 26 Architecture Specification — Production Hybrid Post-Quantum Cryptography & Open Protocol `v1.2`

[Phase 26 README](README.md) · [Risk & Gaps Register](risk-and-gaps-register.md)

---

## 1. Open Protocol `v1.2` Normative Hybrid PQC Specification (`AO-26A`)

Open Protocol `v1.2` extends `v1.0` and `v1.1` additively — every valid `v1.0` and `v1.1` artifact remains valid unless an operator policy explicitly requires `requirePostQuantum: true`.

### 1.1 Normative Hybrid Signature Algorithms
- **`ML-DSA-65` (NIST FIPS-204, Security Category 3):** Default operational hybrid co-signature algorithm for `DecisionReceipt`, `DelegationChain`, Signed Marketplace Packs, and `ccd-ext-id-handoff+jwt` (~1,952 B public key, ~3,309 B signature, sub-millisecond verify).
- **`SLH-DSA-SHA2-128s` (NIST FIPS-205, Stateless Hash-Based):** Long-term archival & root-seal option for Offline Audit Bundles and Compliance Evidence Packs whose security relies solely on SHA-256 assumptions (~32 B public key, ~7,856 B signature).

### 1.2 Domain-Separated Hybrid Binding Envelopes
Every PQ co-signature binds cryptographically to the classical canonical digest via explicit domain separation (preventing cross-protocol replay and stripping attacks):
- `DecisionReceipt`: `agent-os-pq-cosig-v1:<lowercase_sha256_payload_digest>`
- `DelegationChain` root/link grant: `agent-os-pq-delegation-v1:<lowercase_sha256_grant_digest>`
- Signed Marketplace Pack: `agent-os-pq-pack-v1:<lowercase_sha256_manifest_digest>`
- Offline Audit Bundle root seal: `agent-os-pq-audit-v1:<lowercase_sha256_bundle_digest>`
- Concordium Identity Handoff JWT: `agent-os-pq-id-handoff-v1:<lowercase_sha256_handoff_payload>`

### 1.3 Canonical `v1.2` Error & Refusal Codes
- `PQ_VERIFIER_UNAVAILABLE` — PQ co-signature present or required, but no real FIPS-204/205 verifier is configured.
- `PQ_COSIGNATURE_INVALID` — PQ signature verification returned false or key/signature length does not match NIST FIPS-204/205 parameters.
- `PQ_DIGEST_BINDING_MISMATCH` — `bound_payload_digest` does not match the classical canonical digest.
- `UNTRUSTED_PQ_SIGNER` — PQ public key (or its `SHA-256` fingerprint) is not in `trustedPqPublicKeys`.
- `PQ_DOWNGRADE_REJECTED` — `requirePostQuantum: true` is active, but the incoming artifact lacks a verified PQ co-signature.
- `KEM_DOWNGRADE_REJECTED` — Hybrid `x25519-mlkem768-v1` negotiation was downgraded to classical-only key exchange.
- `ONCHAIN_PII_REJECTED` — Attempted to place unhashed PII fields into a Concordium memo or CIS-4 public metadata payload.

---

## 2. Production TypeScript FIPS-204/205 Provider & Policy Enforcement (`AO-26B`)

### 2.1 Optional `@agent-os-protocol/pq-crypto` Package
- New standalone workspace package `packages/pq-crypto` (keeping `@agent-os-protocol/protocol-core` zero-bloat).
- Provider selection order:
  1. **Native Node/OpenSSL 3.5+ (`crypto.generateKeyPairSync('ml-dsa-65')`):** Auto-detected at runtime on Node 24+ / OpenSSL 3.5+ with zero JS overhead.
  2. **Audited Pure-JS NIST FIPS-203/204/205 (`@noble/post-quantum`):** Automatic fallback on Node 22 / browsers / edge runtimes — real NIST FIPS-203 (`ml_kem768`), FIPS-204 (`ml_dsa65`), and FIPS-205 (`slh_dsa_sha2_128s`), zero native C++ compilation or node-gyp breakage across Windows/macOS/Linux.
- `createDeterministicReferencePqProvider()` in `packages/protocol-core/src/pq-receipts.ts` is explicitly marked `@deprecated` for legacy unit tests only and refused when `productionMode: true`.

### 2.2 Trust-Anchor Pinning & Policy Hardening
- Fix `verifyHybridDecisionReceipt()` in `packages/protocol-core/src/pq-receipts.ts` to forward `trustedPublicKeys`, `requireTrustedSigner`, and new `trustedPqPublicKeys` / `trustedPqKeyHashes` (SHA-256 fingerprints) so **both** classical and PQ signers are pinned fail-closed.
- Wire `requirePostQuantum?: boolean` and `trustedPqPublicKeys?: readonly string[]` into `AgentOsGovernanceBridge` and `PolicyRuleSet`.
- Extend `simulatePolicyImpact()` (`policy-simulator.ts`) with fail-closed invariant `POLICY_CANNOT_DOWNGRADE_PQ` whenever a candidate policy disables `requirePostQuantum` on a critical/regulated route where baseline required it.

---

## 3. Hybrid `X25519 + ML-KEM-768` Key Encapsulation & HNDL Mitigation (`AO-26C`)

### 3.1 Hybrid KEM Construction (`packages/protocol-core/src/pq-kem.ts`)
Protocol identifier: `x25519-mlkem768-v1` (aligned with IETF TLS/HPKE hybrid combiners):
1. Classical ECDH: `ss_classical = X25519(sk_x25519, pk_peer_x25519)` (32 bytes).
2. Post-Quantum KEM: `(ct_mlkem, ss_pq) = ML-KEM-768.Encaps(pk_peer_mlkem768)` (1,088 B ciphertext, 32 B shared secret).
3. Combiner KDF (binds both secrets + both public keys + ciphertexts + context transcript to prevent substitution):
   `sessionKey = HKDF-SHA256(ikm = ss_classical || ss_pq, salt = sha256(transcript), info = "agent-os-hybrid-kem-v1:" + context, len = 32)`
4. Data encryption: `AES-256-GCM` with 96-bit random nonce and AAD committing to protocol version & sender/recipient IDs.

### 3.2 Transport & Operational Surfaces
- **Workstation Bridge & Mobile Companion Pairing:** Negotiate `x25519-mlkem768-v1` when both peers advertise `v1.2`; fail closed (`KEM_DOWNGRADE_REJECTED`) when `requireHybridKem: true`.
- **E2EE Sync (`packages/lobby-server/src/routes/sync-routes.ts`):** Upgrade wrapped namespace sync keys from classical ECDH/passphrase wrapping to optional `x25519-mlkem768-v1` envelope headers while keeping the Lobby server strictly blind to plaintext.
- **Enterprise TLS Ingress (`deploy/enterprise/`):** Document & ship ready-to-enable TLS 1.3 `X25519MLKEM768` group settings for Nginx / Envoy / Cloudflare / Helm values.
- **Diagnostics (`agent-os doctor --pqc`):** Reports host Node/OpenSSL native ML-DSA/ML-KEM status, `@agent-os-protocol/pq-crypto` availability, TLS cipher group support, and active bridge PQC posture.

---

## 4. Hybrid Post-Quantum Concordium Governance (`AO-26D`)

### 4.1 Honest L1 vs. Application-Layer Cryptographic Boundary
- Concordium Mainnet/Testnet currently uses classical `Ed25519` for account signatures and `BLS12-381` / Bulletproofs / ElGamal for native identities & CIS-4 ZKPs.
- **What Phase 26 secures immediately:**
  1. **Hybrid `concordium-account + ML-DSA-65/SLH-DSA` Receipts:** `verifyDecisionReceiptConcordiumHybrid()` verifies BOTH the live on-chain Concordium account multi-key threshold signature AND the operator's FIPS-204/205 `pq_cosignature`.
  2. **Quantum-Resistant On-Chain Commitment Anchoring:** Bind the operator's `pqKeySha256` (`sha256(pqPublicKeyBytes)`) into Concordium x402 transfer memos (`agent-os:pq-receipt:<payloadDigest>:<pqKeySha256Prefix>`) and CIS-4 credential metadata (`pqKeySha256`). Because SHA-256 is quantum-resistant, the on-chain chain-of-custody to the PQ key remains unforgeable even if Ed25519 is broken later.
  3. **Zero-PII HNDL Defense on Concordium:** Enforce strict `ONCHAIN_PII_REJECTED` validation across `IdentityEvidenceBridge` and CIS-4 metadata builders so no raw PII or classically encrypted PII is ever committed on-chain (preventing retroactive quantum decryption of historical chain state).
  4. **Crypto-Agile `AccountVerifyKey` Interface:** Concordium's gRPC v2 `AccountVerifyKey` protobuf uses `oneof key { bytes ed25519_key = 1; }` explicitly anticipating future schemes. All 4 Concordium verifiers abstract key dispatch by scheme enum (`Ed25519 | FutureMlDsa65`) so future Concordium L1 PQ keys drop in without breaking SDK signatures.

---

## 5. Polyglot Optional PQC Companion Packages (`AO-26E`)

Every companion package stays cleanly decoupled from the lightweight core bridge:

| Ecosystem | Core Bridge (Unchanged Footprint) | Optional PQC Package | Underlying Audited Crypto |
|---|---|---|---|
| **TypeScript** | `@agent-os-protocol/protocol-core` | `@agent-os-protocol/pq-crypto` | Native Node 24+ OpenSSL 3.5+ / `@noble/post-quantum` (FIPS-203/204/205) |
| **Go** | `sdks/go/agentosbridge` (`0` deps, Go 1.22+) | `sdks/go/agentosbridge-pq` | Go stdlib `crypto/mlkem` + `github.com/cloudflare/circl` (`mldsa65`, `slhdsa`) |
| **Rust** | `sdks/rust/agent-os-bridge` (`ed25519-dalek 3`, 0 advisories) | `sdks/rust/agent-os-protocol-pq` | RustCrypto `ml-dsa` (FIPS-204) + `ml-kem` (FIPS-203) |
| **Python** | `agent-os-bridge` (`dependencies = []`) | `agent-os-bridge[pq]` | Optional PQ provider adapter + `PqVerifier` hook in `LocalGovernanceBridge` |

Additionally, Sprint `26.4.0` introduces a single `getRuntimeVersion()` helper reading root `package.json` dynamically across `agent-os/scripts/panel-routes/ops-routes.ts`, `setup-routes.ts`, and audit CLIs so version bumps never drift during releases.
