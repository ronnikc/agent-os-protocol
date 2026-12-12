<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 26.2.0 — Hybrid `X25519 + ML-KEM-768` Key Exchange & HNDL Transport Hardening (`AO-26C`)

[Phase 26 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Eliminate **Harvest-Now, Decrypt-Later (HNDL)** exposure on Agent OS Protocol's encrypted transports and key exchanges by shipping NIST FIPS-203 **Hybrid `X25519 + ML-KEM-768`** key encapsulation (`x25519-mlkem768-v1`) across Workstation Bridge pairing, E2EE Sync key wrapping, and enterprise TLS 1.3 ingress templates.

## Deliverables

1. **Hybrid KEM Primitives (`packages/protocol-core/src/pq-kem.ts` + `@agent-os-protocol/pq-crypto` FIPS-203 backend):**
   - `generateHybridKemKeyPair()` (`X25519` + `ML-KEM-768`).
   - `encapsulateHybridKem(peerPublicKeys, context)` & `decapsulateHybridKem(envelope, privateKeys, context)`:
     - Combines `ss_x25519 || ss_mlkem768` via domain-separated `HKDF-SHA256("agent-os-hybrid-kem-v1:" + context)` with transcript binding over public keys & ciphertexts.
     - Seals/opens payloads with `AES-256-GCM` (96-bit random IV, authenticated AAD).
   - Fail-closed downgrade protection: `KEM_DOWNGRADE_REJECTED` whenever `requireHybridKem: true` and peer proposes classical-only key exchange.
2. **Workstation Bridge & E2EE Sync Hybrid KEM Integration:**
   - Upgrade Workstation Bridge pairing & E2EE Sync key wrapping (`packages/lobby-server/src/routes/sync-routes.ts`) to support `x25519-mlkem768-v1` envelope headers while keeping Hosted Lobby strictly blind to plaintext.
3. **Enterprise TLS 1.3 `X25519MLKEM768` Ingress Templates (`deploy/enterprise/`):**
   - Add ready-to-enable TLS 1.3 hybrid key-exchange configs (`ssl_ecdh_curve X25519MLKEM768:X25519;`) in Helm/Nginx/Cloudflare templates.
4. **CLI Diagnostic (`agent-os doctor --pqc`):**
   - Inspects host Node/OpenSSL native PQC capabilities, `@agent-os-protocol/pq-crypto` availability, E2EE KEM posture, and configured `requirePostQuantum` policy flags.
5. **Verification Gate (`agent-os/scripts/verify-pq-kem.ts`, `npm run verify-pq-kem`):**
   - Proves real `X25519 + ML-KEM-768` encapsulate/decapsulate round-trip, transcript-tamper rejection, ciphertext-tamper rejection, and `KEM_DOWNGRADE_REJECTED` fail-closed enforcement.

## Exit Criteria

- `npm run verify-pq-kem`, `npm run verify-e2ee-sync`, and `npm run verify-team-bridge` pass on Ubuntu and Windows CI.
