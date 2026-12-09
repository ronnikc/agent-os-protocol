<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Open Protocol v1.0 — Canonical JSON & Cryptographic Digests

**Specification ID:** `agent-os/spec/v1/canonical-json-and-digests`  
**Status:** Normative (`v1.0.0`)

---

## 1. Purpose

All cryptographic signatures, hash chains, and cross-language verification across TypeScript, Python, Go, and Rust implementations MUST produce **byte-identical** outputs from the same logical payload. This specification defines the canonical JSON encoding (`canonicalDecisionJson`), SHA-256 digest encoding, domain-separation prefixes, and `terms_digest` calculation.

## 2. Canonical JSON Encoding (`canonicalDecisionJson`)

Given any JSON-compatible value `V`:

1. **Primitives (`null`, `boolean`, `number`, `string`):** Serialize with standard RFC 8259 JSON encoding (`JSON.stringify`).
2. **Arrays:** Serialize each element in order separated by `,` with no extra whitespace, wrapped in `[` and `]`. Any `undefined` element serializes as `null`.
3. **Objects:**
   - Omit every key whose value is `undefined`.
   - Sort remaining property keys lexicographically by UTF-16 code unit order (ASCII/Unicode code point order for BMP keys).
   - Serialize each entry as `JSON.stringify(key) + ":" + canonicalDecisionJson(value)` joined by `,` with no whitespace, wrapped in `{` and `}`.
4. **Encoding:** Encode the resulting string as UTF-8 bytes without a BOM.

## 3. Digest Encoding

All cryptographic digests in Open Protocol v1.0 are **SHA-256** digests formatted as **64-character lowercase hexadecimal** (`^[a-f0-9]{64}$`).

## 4. Normative Domain-Separation Prefixes

Every signed or hashed envelope MUST prepend its exact ASCII domain-separation prefix before UTF-8 canonical JSON bytes:

| Envelope | Prefix |
| :--- | :--- |
| `DecisionReceipt` v1 payload | `agent-os-decision-receipt-v1:` |
| `agent-os-package/v1` Marketplace manifest | `agent-os-package-v1:` |
| Marketplace revocation list | `agent-os-revocations-v1:` |
| Hierarchical `DelegationLink` v1 | `agent-os-delegation-v1:` |
| Org Policy Bundle v1 | `agent-os-org-policy-v1:` |

## 5. Canonical Request `terms_digest`

When computing the canonical `terms_digest` for an approval request (`RequestTermsDigestInput`):

```json
{
  "title": "<trimmed string>",
  "category": "<trimmed string>",
  "description": "<optional trimmed string; omitted if empty>",
  "mandate_ref": "<optional trimmed string; omitted if empty>",
  "context": { "...optional plain object..." },
  "terms": { "...optional plain object..." }
}
```

1. Construct the normalized canonical terms object omitting empty/undefined optional fields.
2. Serialize with `canonicalDecisionJson(normalized)`.
3. Compute `SHA-256` over the UTF-8 bytes and encode as 64-character lowercase hex.

## 6. Cross-Language Parity Requirement

Any conformant SDK (TypeScript, Python, Go, Rust, or third-party) MUST pass every positive and negative vector in `spec/v1/vectors/conformance-vectors-v1.json` with exact byte-for-byte digest equality.
