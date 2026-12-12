# Open Protocol v1.2 — Hybrid Post-Quantum Co-Signatures (`ML-DSA-65` & `SLH-DSA-SHA2-128s`)

## 1. Supported Post-Quantum Signature Algorithms

| Algorithm Identifier | NIST Standard | Public Key Size | Signature Size | Intended Scope |
|---|---|---|---|---|
| `ML-DSA-65` | `FIPS-204` | `1,952` bytes | `3,309` bytes | Operational co-signing (`DecisionReceipt`, `DelegationChain`, Marketplace Packs, Identity Handoff JWTs) |
| `SLH-DSA-SHA2-128s` | `FIPS-205` | `32` bytes | `7,856` bytes | Stateless hash-based multi-decade archival seals (`GovernanceAuditBundle`, `ComplianceEvidencePack`) |

Implementations **MUST** reject mismatched algorithm/FIPS pairs and malformed key or signature lengths fail-closed with `PQ_COSIGNATURE_INVALID`.

## 2. Domain-Separated Signing Inputs

Every PQ co-signature signs the exact UTF-8 byte sequence:

```text
signing_bytes = utf8(domainPrefix || lowercase_hex(artifact_digest))
```

where `artifact_digest` is a 64-character lowercase hexadecimal SHA-256 digest of the classically signed artifact, and `domainPrefix` is strictly one of:

| Artifact Type | `domainPrefix` | Bound Digest |
|---|---|---|
| `DecisionReceipt` | `agent-os-pq-cosig-v1:` | `receipt.payload_digest` |
| `DelegationChain` link | `agent-os-pq-delegation-v1:` | `link.payload_digest` |
| Marketplace Package Manifest | `agent-os-pq-pack-v1:` | `manifest.artifactSha256` |
| Offline Audit Bundle / Compliance Pack | `agent-os-pq-audit-v1:` | `bundle.bundle_sha256` |
| External Identity Handoff JWT | `agent-os-pq-id-handoff-v1:` | `sha256(jws_compact_string)` |

Cross-domain replay (reusing a signature produced under one `domainPrefix` for another artifact type) **MUST** fail closed with `PQ_COSIGNATURE_INVALID`.

## 3. Wire Envelope (`pq_cosignature`)

```json
{
  "algorithm": "ML-DSA-65",
  "nistFips": "FIPS-204",
  "domainPrefix": "agent-os-pq-cosig-v1:",
  "classicalPayloadDigest": "<64 lowercase hex chars>",
  "publicKeyBase64Url": "<unpadded base64url raw public key>",
  "signatureBase64Url": "<unpadded base64url raw signature>",
  "signedAt": "2026-12-12T00:00:00.000Z"
}
```

## 4. Fail-Closed Verification Rules & Standardized Refusal Codes

1. **Classical First:** The classical signature (`Ed25519`, `ES256`, or Concordium Account signature) and `terms_digest` **MUST** verify first.
2. **Downgrade Prevention (`PQ_DOWNGRADE_REJECTED`):** If verifier policy sets `requirePostQuantum = true` and `pq_cosignature` is absent, verification **MUST** fail closed with `PQ_DOWNGRADE_REJECTED`.
3. **Digest Binding (`PQ_DIGEST_BINDING_MISMATCH`):** `pq_cosignature.classicalPayloadDigest` **MUST** equal the verified artifact digest byte-for-byte.
4. **Signer Pinning (`UNTRUSTED_PQ_SIGNER`):** If `trustedPqPublicKeys` or `trustedPqKeyHashes` (`sha256(raw_pq_public_key_bytes)` lowercase hex) is configured, the signer's key **MUST** match an entry or fail closed with `UNTRUSTED_PQ_SIGNER`.
5. **Provider Availability (`PQ_PROVIDER_REQUIRED` / `PQ_VERIFIER_UNAVAILABLE`):** If `pq_cosignature` is present and no matching FIPS-204/205 verifier is available (or a non-FIPS test stub is supplied in production mode), verification **MUST** fail closed.
6. **Cryptographic Verification (`PQ_COSIGNATURE_INVALID`):** Standard NIST FIPS-204 `ML-DSA.Verify` (empty context `""`) or FIPS-205 `SLH-DSA.Verify` (empty context `""`) **MUST** return `true`.
7. **Policy Monotonicity (`POLICY_CANNOT_DOWNGRADE_PQ`):** A candidate policy in `PolicySimulator` **MUST NOT** change `requirePostQuantum` from `true` to `false`.
