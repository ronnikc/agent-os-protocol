# Open Protocol v1.2 — Hybrid Post-Quantum Key Encapsulation & Transport (`x25519-mlkem768-v1`)

## 1. Threat Model: Harvest-Now, Decrypt-Later (HNDL)

Recorded encrypted payloads from Workstation Bridges, E2EE Sync stores, and Mobile Companion sessions are vulnerable to future quantum decryption if protected solely by classical ECDH (`X25519` / `P-256`). Open Protocol `v1.2` mitigates HNDL immediately via two defense layers:

1. **Transport Layer:** TLS 1.3 key exchange using IETF/NIST hybrid **`X25519MLKEM768`** (`ssl_ecdh_curve X25519MLKEM768:X25519;`) at Enterprise Fleet Ingress and Relay gateways.
2. **Application Layer (`x25519-mlkem768-v1`):** Hybrid `X25519 + ML-KEM-768` (`FIPS-203`) key encapsulation wrapping symmetric `AES-256-GCM` envelopes.

## 2. Hybrid Combiner Construction (`x25519-mlkem768-v1`)

Given recipient public keys `(pk_X25519_spki_der, pk_MLKEM768_raw_1184B)` and UTF-8 `context`:

1. Generate ephemeral X25519 keypair `(sk_eph, pk_eph_spki_der)` and compute `ss_classical = X25519(sk_eph, pk_X25519)` (32 bytes).
2. Run `FIPS-203 ML-KEM-768.Encaps(pk_MLKEM768)` producing `(ct_MLKEM768_1088B, ss_pq_32B)`.
3. Compute transcript hash:
   ```text
   transcript_sha256 = SHA-256(
     utf8("x25519-mlkem768-v1") ||
     pk_X25519_spki_der ||
     pk_eph_spki_der ||
     pk_MLKEM768_raw ||
     ct_MLKEM768_raw ||
     utf8(context)
   )
   ```
4. Derive 32-byte AES-256-GCM key via HKDF-SHA256:
   ```text
   ikm  = ss_classical || ss_pq
   salt = transcript_sha256 (raw 32 bytes)
   info = utf8("agent-os-hybrid-kem-v1:" || context)
   key  = HKDF-SHA256(ikm, salt, info, 32)
   ```
5. Encrypt plaintext with `AES-256-GCM` using a fresh 96-bit random IV and AAD:
   ```text
   aad = utf8("x25519-mlkem768-v1|" || context || "|" || hex(transcript_sha256))
   ```

## 3. Fail-Closed Downgrade Refusal (`KEM_DOWNGRADE_REJECTED`)

When `requireHybridKem = true`, any peer proposing a classical-only suite (`x25519`, `ecdh`, `rsa`, empty string) or presenting an envelope whose `protocol !== "x25519-mlkem768-v1"` **MUST** be rejected fail-closed with `KEM_DOWNGRADE_REJECTED`.
