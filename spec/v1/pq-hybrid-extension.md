<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Open Protocol v1.0 Extension — Hybrid Post-Quantum Co-Signed DecisionReceipts (`pq-hybrid-v1`)

**Status:** Normative Optional Extension (introduced in Agent OS Protocol `v3.2.0`)
**Compatibility:** 100% backward-compatible with Open Protocol v1.0 classical `DecisionReceipt`s (Ed25519, ES256, Concordium account).

---

## 1. Purpose

Long-lived governance archives (`.agent-os-audit.json` and EU AI Act / ISO 27001 / SOC 2 compliance packs) may require cryptographic authenticity guarantees that outlive classical elliptic-curve assumptions ("harvest now, forge later"). This extension defines an **optional, additive `pq_cosignature` envelope** attached alongside the mandatory classical signature on a `DecisionReceipt`.

Base Agent OS Protocol installations carry **zero native PQ binary bloat**; operators opt in by activating the signed `pq-receipts` capability pack (`agent-os install pq-receipts`) and supplying either native OpenSSL 3.5+ ML-DSA or a pluggable FIPS-204 / FIPS-205 `PqSignatureProvider`.

---

## 2. Wire Schema (`pq_cosignature`)

When present on a `DecisionReceipt`, `pq_cosignature` MUST be a JSON object with the following fields:

```json
{
  "algorithm": "ML-DSA-65",
  "nistFips": "FIPS-204",
  "domainPrefix": "agent-os-pq-cosig-v1:",
  "classicalPayloadDigest": "<64-char lowercase hex SHA-256 matching receipt.payload_digest>",
  "publicKeyBase64Url": "<base64url-encoded PQ public key>",
  "signatureBase64Url": "<base64url-encoded PQ signature>",
  "signedAt": "2026-12-10T00:00:00.000Z"
}
```

### Supported Algorithm & NIST FIPS Pairs

| `algorithm` | `nistFips` | Family |
|---|---|---|
| `ML-DSA-65` | `FIPS-204` | Lattice-based (Module-LWE) |
| `SLH-DSA-SHA2-128s` | `FIPS-205` | Stateless hash-based |

Any other algorithm/FIPS pair MUST be rejected fail-closed with `PQ_COSIGNATURE_INVALID`.

---

## 3. Canonical Signing Input

The PQ co-signature MUST sign the exact UTF-8 byte sequence:

```text
agent-os-pq-cosig-v1:<lowercase receipt.payload_digest>
```

Binding directly to the classical `receipt.payload_digest` ensures that:
1. Any mutation of the `DecisionReceipt` payload invalidates BOTH the classical signature and the PQ digest binding.
2. A valid `pq_cosignature` from Receipt A cannot be transplanted onto Receipt B (`PQ_DIGEST_BINDING_MISMATCH`).
3. Domain separation (`agent-os-pq-cosig-v1:`) prevents cross-protocol signature confusion.

---

## 4. Fail-Closed Verification Rules

Conformant verifiers implementing `verifyHybridDecisionReceipt()` MUST enforce all of the following:

1. **Classical Always Mandatory:** Verify the classical `DecisionReceipt` signature, `payload_digest`, and optional `expectedTermsDigest` first. If classical verification fails, reject immediately (`CLASSICAL_RECEIPT_INVALID`) regardless of `pq_cosignature`.
2. **Backward Compatibility When Absent:** If `pq_cosignature` is omitted:
   - If policy sets `requirePq: false` (default), return `{ valid: true, classicalValid: true, hasPqCosignature: false, pqVerified: false }`.
   - If policy sets `requirePq: true`, fail closed with `PQ_COSIGNATURE_INVALID`.
3. **Strict Dual-Signature Enforcement When Present:** If `pq_cosignature` is present:
   - `domainPrefix` MUST equal `"agent-os-pq-cosig-v1:"`, else fail with `PQ_COSIGNATURE_INVALID`.
   - `classicalPayloadDigest` MUST strictly equal `receipt.payload_digest`, else fail with `PQ_DIGEST_BINDING_MISMATCH`.
   - `(algorithm, nistFips)` MUST be a recognized pair, else fail with `PQ_COSIGNATURE_INVALID`.
   - A matching `PqSignatureProvider` MUST be provided to verify cryptographic signature bytes; if absent, fail closed with `PQ_PROVIDER_REQUIRED`.
   - Cryptographic PQ verification over `computePqCosignatureSigningBytes(receipt.payload_digest)` MUST return `true`, else fail closed with `PQ_COSIGNATURE_INVALID`.

---

## 5. Browser Auditor Portal (`apps/auditor-portal/`)

Air-gapped WebCrypto browser verifiers MUST:
- Always verify the classical signature using pure W3C WebCrypto.
- When `pq_cosignature` is present, verify `domainPrefix`, `(algorithm, nistFips)`, base64url key/signature presence, and strict `classicalPayloadDigest === receipt.payload_digest` binding (`PQ_DIGEST_BINDING_MISMATCH` fail-closed), and display a clear `pqCosignature` status indicator in the audit summary.
