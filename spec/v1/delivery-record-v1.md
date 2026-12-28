<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Protocol — Verifiable Delivery Record Specification (`v1.0`)

**Schema Version:** `1.0`  
**Envelope Schema:** `agent-os/delivery-record-envelope/v1`  
**Domain Prefix (Record Digest):** `agent-os-delivery-record-v1:`  
**Domain Prefix (Envelope Signature):** `agent-os-delivery-record-envelope-v1:`  
**Status:** Normative (`v7.6.0`, Phase 53)

---

## 1. Purpose & Trust Model

A **Delivery Record `v1.0`** lets an independent recipient outside the originating organization verify **what was agreed, who did it, what changed, what checks passed, what it cost, and what remains open** strictly offline:

- **Zero code execution:** Verifiers parse JSON and verify digests/signatures only. They NEVER execute scripts, hooks, or tests embedded in a delivery bundle.
- **Zero network / provider calls:** Offline verification requires no access to the originating AOS Lobby, Desktop instance, GitHub account, or LLM provider.
- **Explicit out-of-band trust root:** A Delivery Record embedding its own public key is NEVER self-authenticating. Recipients MUST supply one or more independently pinned Ed25519 public keys. Unknown signers fail closed with `integrity: "untrusted"` (`DELIVERY_SIGNER_UNTRUSTED`).
- **Four strictly separate verdicts:** Verifiers MUST NEVER collapse integrity, coverage, freshness, and reproduction into a single pass/fail checkmark.

---

## 2. Canonical Signed Envelope Format

```json
{
  "envelope_schema": "agent-os/delivery-record-envelope/v1",
  "record": { "... ProjectDeliveryRecord (schema_version: '1.0') ..." },
  "redaction_manifest": null,
  "reproduction_spec": {
    "artifact_digests": { "reviewed_selection_digest": "<same 64-hex digest>", "tested_tree_sha256": "<64-hex>" },
    "input_digest": "<64-hex>",
    "reproducible_checks": ["check_id_1"],
    "instructions": "Run agreed acceptance checks on input_digest and compare tested_tree_sha256."
  },
  "signer": {
    "scheme": "ed25519",
    "id": "org-a-release-signer",
    "public_key": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"
  },
  "envelope_digest": "<sha256-hex>",
  "signature": "<128-hex-ed25519-signature>"
}
```

### 2.1 Canonical JSON & Digest Computation
1. **Canonical JSON (`canonicalJson`):** Objects serialize with UTF-16 lexicographically sorted keys (`Object.keys(obj).sort()`), omitting `undefined` values, no insignificant whitespace, preserving array order.
2. **Record Digest (`record.record_sha256`):**
   ```
   record_sha256 = hex(SHA-256("agent-os-delivery-record-v1:" || canonicalJson(record without record_sha256)))
   ```
3. **Envelope Signing Input (`signing_input`):**
   Let `envelope_body` be:
   ```json
   {
     "envelope_schema": "agent-os/delivery-record-envelope/v1",
     "record": "<exact record object including record_sha256>",
     "redaction_manifest": "<object or null>",
     "reproduction_spec": "<object or null>"
   }
   ```
   Then:
   ```
   signing_input = "agent-os-delivery-record-envelope-v1:" || canonicalJson(envelope_body)
   envelope_digest = hex(SHA-256(signing_input))
   signature = hex(Ed25519.Sign(private_key, UTF8(signing_input)))
   ```

---

## 3. Redacted Recipient Exports (`redaction_manifest`)

When an organization exports a Delivery Record for an external recipient while withholding proprietary fields or attachments, it MUST attach a signed `redaction_manifest`:

```json
{
  "redaction_schema": "agent-os/delivery-redaction-manifest/v1",
  "source_record_sha256": "<original-unredacted-record_sha256>",
  "recipient_scope": "external-auditor-org-b",
  "exported_by": "org-a-owner",
  "exported_at": "2026-12-29T00:00:00Z",
  "omissions": [
    {
      "field_path": "checks[1]",
      "omitted_sha256": "<sha256-hex-of-omitted-value>",
      "reason": "Proprietary customer benchmark log withheld per NDA",
      "is_required_evidence": true
    }
  ]
}
```

- Removing a field without declaring it in `redaction_manifest` breaks `record_sha256` / `envelope_digest` (`DELIVERY_RECORD_TAMPERED`).
- Declaring an omission with `is_required_evidence: true` (or omitting any check listed in `record.agreement.acceptance_checks`) preserves `integrity: "verified"` (when validly re-signed by a trusted signer) while MUST report `coverage: "incomplete_omissions"` with reason code `DELIVERY_EVIDENCE_WITHHELD`.
- Declaring an omission with `is_required_evidence: false` (e.g., optional internal cost notes or non-required telemetry) keeps `coverage: "complete"` while surfacing the omission list visibly to the recipient.

---

## 4. The Four Separate Verdicts

| Verdict Field | Possible Values | Semantics |
|---|---|---|
| **`integrity`** | `"verified"`, `"tampered"`, `"untrusted"`, `"invalid"` | Validates schema, zero leaked secrets, `record_sha256`, `envelope_digest`, Ed25519 signature math, and whether `signer.public_key` matches a recipient-pinned trusted key. Self-supplied unpinned keys MUST return `"untrusted"` (`DELIVERY_SIGNER_UNTRUSTED`). |
| **`coverage`** | `"complete"`, `"incomplete_omissions"`, `"missing_required_checks"`, `"invalid"` | Verifies every required check in `agreement.acceptance_checks` has a passing authoritative (`aos_verified`, `ci_observed`, or `independent_reproduction`) entry, `tested_tree_sha256 === reviewed_selection_digest`, no self-review (`worker.agent_id !== reviewer.agent_id`), and zero withheld required evidence in `redaction_manifest`. Worker-reported-only checks NEVER satisfy coverage. |
| **`freshness`** | `"fresh"`, `"stale"`, `"live_lookup_required"` | Checks `agreement.expires_at` against `nowIso` (`DELIVERY_EXPIRED`), checks every required check's `observed_at` age against `maxCheckAgeSeconds` (`DELIVERY_CHECK_STALE`), rejects future-dated timestamps beyond clock skew, and checks for `open_items` of kind `stale_check`. Always emits `requires_live_lookup: ["signer_revocation_status", "current_repository_permissions", "latest_ci_head_status"]` because offline verification cannot prove live post-issuance state. |
| **`reproduction`** | `"verified_reproduced"`, `"reproducible"`, `"reproduction_mismatch"`, `"not_reproducible"` | Checks whether exact input/artifact digests and authoritative check specs exist to repeat verification independently (`"reproducible"`). When the recipient supplies independent reproduction outputs (`reproduced_artifact_sha256` / `reproduced_check_digests`), exact match yields `"verified_reproduced"` and any discrepancy fails closed as `"reproduction_mismatch"` (`DELIVERY_REPRODUCTION_MISMATCH`). |

### 4.1 Overall Acceptance Rule
`overall_acceptable` is `true` **if and only if**:
- `integrity === "verified"` AND
- `coverage === "complete"` AND
- `freshness === "fresh"` AND
- `reproduction !== "reproduction_mismatch"` AND `reproduction !== "not_reproducible"`.

---

## 5. Normative Error & Reason Codes

| Code | Trigger |
|---|---|
| `DELIVERY_INVALID_ENVELOPE` | Malformed JSON, wrong `envelope_schema`, or wrong `record.schema_version` |
| `DELIVERY_SECRET_LEAK_DETECTED` | Forbidden secret key or credential pattern detected anywhere in record or manifest |
| `DELIVERY_RECORD_TAMPERED` | `record.record_sha256` or `envelope_digest` mismatch |
| `DELIVERY_SIGNER_UNTRUSTED` | `trusted_public_keys` empty or `signer.public_key` not in pinned trusted set |
| `DELIVERY_SIGNATURE_INVALID` | Malformed or mathematically invalid Ed25519 signature |
| `DELIVERY_SELF_REVIEW_FORBIDDEN` | `actors.reviewer.agent_id === actors.worker.agent_id` |
| `DELIVERY_SELECTION_DIGEST_MISMATCH` | `changes.tested_tree_sha256 !== changes.reviewed_selection_digest` |
| `DELIVERY_EVIDENCE_WITHHELD` | `redaction_manifest` withholds required evidence (`is_required_evidence: true`) |
| `DELIVERY_MISSING_REQUIRED_CHECK` | One or more `agreement.acceptance_checks` missing a passing authoritative check |
| `DELIVERY_WORKER_ONLY_CHECKS` | Only `worker_reported` or `legacy_worker_reported` checks are present |
| `DELIVERY_EXPIRED` | `agreement.expires_at` is earlier than verification time `now` |
| `DELIVERY_CHECK_STALE` | Required check `observed_at` exceeds `max_check_age_seconds` or `open_items` flags `stale_check` |
| `DELIVERY_INVALID_EVIDENCE` | Missing reviewer, ambiguous required check, empty criteria, invalid evidence digest or a check from a different attempt |
| `DELIVERY_REPRODUCTION_SPEC_INVALID` | Missing instructions or inconsistency with the signed input, tested tree, selection or authoritative passing check IDs |
| `DELIVERY_REPRODUCTION_MISMATCH` | Independent recipient reproduction digest differs from delivered digest |

## Recipient trust and reproduction

The v1 signature excludes the display label `signer.id`. Readers return the complete lower-case hex of the verified, independently pinned public key as `trusted_signer_id`. A recipient can map that key to an identity using their own trusted directory. A missing trust pin, invalid signature or digest mismatch leaves this field unset.

A reproducible record needs nonempty instructions, the agreement input digest, both artifact digests and the exact set of authoritative passing check IDs. A matching independent artifact digest upgrades the verdict to `verified_reproduced`. Check-only comparisons can identify a mismatch but cannot establish that an artifact was reproduced. Readers never run the instructions.
