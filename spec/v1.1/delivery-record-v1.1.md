<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Protocol — Verifiable Delivery Record Specification (`v1.1`)

**Schema Version:** `1.1`  
**Envelope Schema:** `agent-os/delivery-record-envelope/v1.1`  
**Redaction Manifest Schema:** `agent-os/delivery-redaction-manifest/v1.1`  
**Domain Prefix (Record Digest):** `agent-os-delivery-record-v1.1:`  
**Domain Prefix (Envelope Signature):** `agent-os-delivery-record-envelope-v1.1:`  
**Domain Prefix (Consensus Vote Signature):** `agent-os-delivery-vote-v1.1:`  
**Status:** Normative (`v8.6.0`, Phase 61 / `V9-20`)  
**Backward Compatibility:** Preserves [`spec/v1/delivery-record-v1.md`](../v1/delivery-record-v1.md) and all 18 original signed vectors in [`spec/conformance/delivery-record-v1.json`](../conformance/delivery-record-v1.json) without modifying a single byte or verdict.

---

## 1. Purpose, Scope & Non-Fallback Rule

A **Delivery Record `v1.1`** extends `v1.0` with three optional, signed fleet-convergence proof sections — `actor_migrations`, `swarm_protocol_consensus`, and `local_compositor_provenance` — while preserving every `v1.0` security invariant across all five offline readers (**TypeScript**, **zero-dependency Python**, **Go**, **Rust**, and **air-gapped browser `/verify/`**):

1. **Strictly offline:** Zero network calls (`made_network_calls: false`) and zero execution of embedded scripts, hooks, or instructions (`executed_bundled_code: false`).
2. **Exact version dispatch & non-fallback rule:**
   - Envelopes declaring `envelope_schema: "agent-os/delivery-record-envelope/v1"` MUST carry `record.schema_version: "1.0"` and optional `redaction_manifest.redaction_schema: "agent-os/delivery-redaction-manifest/v1"`. They are verified strictly under `spec/v1/delivery-record-v1.md`.
   - Envelopes declaring `envelope_schema: "agent-os/delivery-record-envelope/v1.1"` MUST carry `record.schema_version: "1.1"` and optional `redaction_manifest.redaction_schema: "agent-os/delivery-redaction-manifest/v1.1"`.
   - **Mixed schema identifiers** (e.g., `v1.1` envelope with `1.0` record, `v1` envelope with `1.1` record, or mixed `redaction_schema`) MUST fail closed with `DELIVERY_SCHEMA_MISMATCH`.
   - **Unsupported versions** (any other `envelope_schema`, `record.schema_version`, or `redaction_schema`) MUST fail closed with `DELIVERY_UNSUPPORTED_VERSION`.
   - **Never retry a failed `v1.1` verification as `v1.0`.** A failure under `v1.1` rules is final.
3. **Out-of-band trust root:** Self-supplied public keys never authenticate a record. Unknown signers fail closed with `integrity: "untrusted"` (`DELIVERY_SIGNER_UNTRUSTED`).
4. **Four strictly separate verdicts:** `integrity`, `coverage`, `freshness`, and `reproduction` are NEVER collapsed into one checkmark.
5. **Recipient-authorized views only:** Redacted exports MUST be signed with an explicit `redaction_manifest`; withholding required checks, core artifact digests, or any required `v1.1` proof listed in `agreement.required_v1_1_extensions` MUST NEVER produce `coverage: "complete"`.

---

## 2. Raw JSON Hygiene, Canonicalization, Bounds & Closed Objects

Every `v1.1` reader MUST enforce all five pre-verification guards before accepting an envelope:

| Guard | Normative Rule | Failure Code |
|---|---|---|
| **Size & nesting limits** | Raw UTF-8 envelope size MUST be `<= 1,048,576` bytes (`1 MiB`) and JSON nesting depth MUST be `<= 32`. | `DELIVERY_SIZE_LIMIT_EXCEEDED` |
| **Duplicate JSON object keys** | Raw JSON input MUST be scanned prior to/during parsing so duplicate keys within any JSON object at any nesting depth are rejected fail-closed. | `DELIVERY_DUPLICATE_KEY` |
| **Closed objects (`additionalProperties: false`)** | Unknown keys on the `v1.1` envelope, `record`, `agreement`, `actors`, `changes`, `checks[]`, `cost_breakdown`, `redaction_manifest`, `reproduction_spec`, `signer`, and all three `v1.1` extensions MUST be rejected fail-closed. Unsigned/out-of-band extensions placed on the envelope root (outside `record`) MUST fail closed. | `DELIVERY_UNKNOWN_FIELD` (or `DELIVERY_UNSIGNED_EXTENSION` when an extension key appears outside `record`) |
| **Numeric & array bounds** | All numeric fields MUST be finite (`!NaN`, `!Infinity`), non-negative where required, and safe integers for counts/revisions/generations. Array caps: `checks <= 256`, `open_items <= 256`, `omissions <= 256`, `actor_migrations <= 64`, `swarm_protocol_consensus.votes <= 128`, `local_compositor_provenance.engines <= 32`. | `DELIVERY_BOUNDS_EXCEEDED` |
| **Secret scrubbing** | Forbidden credential key names and secret token patterns anywhere in the envelope fail closed. | `DELIVERY_SECRET_LEAK_DETECTED` |

### 2.1 Canonical JSON & Domain-Separated Digests (`v1.1`)
1. **Canonical JSON (`canonicalJson`):** Identical to `v1.0` — object keys sorted lexicographically by UTF-16 code units, `undefined` omitted, no insignificant whitespace, array order preserved.
2. **Record Digest (`record.record_sha256`):**
   ```
   record_sha256 = hex(SHA-256("agent-os-delivery-record-v1.1:" || canonicalJson(record without record_sha256)))
   ```
3. **Envelope Signing Input (`signing_input`):**
   ```json
   {
     "envelope_schema": "agent-os/delivery-record-envelope/v1.1",
     "record": "<exact record object including record_sha256 and all present v1.1 extensions>",
     "redaction_manifest": "<v1.1 manifest object or null>",
     "reproduction_spec": "<object or null>"
   }
   ```
   ```
   signing_input = "agent-os-delivery-record-envelope-v1.1:" || canonicalJson(envelope_body)
   envelope_digest = hex(SHA-256(signing_input))
   signature = hex(Ed25519.Sign(private_key, UTF8(signing_input)))
   ```
4. **Signing Coverage Including Omissions:** Every present `v1.1` extension (`actor_migrations`, `swarm_protocol_consensus`, `local_compositor_provenance`) MUST live inside `record` so it is covered by both `record_sha256` and `envelope_digest`/`signature`. Any omitted or redacted extension MUST be explicitly declared in `redaction_manifest.omissions[]` (which is also signed inside `envelope_body`). Stripping or altering an extension without a newly signed `redaction_manifest` breaks `record_sha256` / `envelope_digest` (`DELIVERY_RECORD_TAMPERED`).

---

## 3. Optional `v1.1` Proof Extensions (Inside `record`)

A feature unused by a job MAY be omitted (absent from `record`). When `agreement.required_v1_1_extensions` lists one or more of `"actor_migrations"`, `"swarm_protocol_consensus"`, or `"local_compositor_provenance"`, the corresponding extension MUST be present and valid — if absent or withheld in `redaction_manifest`, `coverage` MUST fail closed (`incomplete_omissions` or `missing_required_checks`, never `complete`).

### 3.1 `actor_migrations[]` (Optional)
Documents checkpointed actor handoffs across workers (`Phase 58`). Each entry MUST contain strictly these fields:
- `migration_id` (non-empty string)
- `actor_id` (non-empty string)
- `checkpoint_generation` (integer `>= 1`)
- `checkpoint_sha256` (`64`-hex)
- `prev_checkpoint_sha256` (`null` for first generation of an `actor_id`, or `64`-hex equal to the immediately preceding entry's `checkpoint_sha256` for that `actor_id` with strictly increasing `checkpoint_generation`)
- `base_revision` (non-empty string)
- `source_worker_id` (non-empty string)
- `target_worker_id` (non-empty string)
- `file_manifest_sha256` (`64`-hex)
- `restored_manifest_sha256` (`64`-hex; MUST equal `file_manifest_sha256` — any discrepancy fails with `DELIVERY_MIGRATION_LINEAGE_INVALID`)
- `cleanup_canary_scan_result` (`"passed" | "failed" | "quarantined"` — `"failed"` or `"quarantined"` cannot yield `coverage: "complete"`, emits `DELIVERY_MIGRATION_CLEANUP_FAILED`)
- `observed_at` (ISO-8601 UTC timestamp, checked under `freshness`)
- `assertion_scope` (literal `"producer_recorded_evidence"` — explicitly discloses that offline readers verify only the signed assertion and included lineage digests, not live worker host memory)

### 3.2 `swarm_protocol_consensus` (Optional)
Documents declarative Swarm Protocol consensus (`Phase 59`). MUST contain strictly these fields:
- `protocol_kind`: `"hierarchical" | "peer_to_peer" | "adversarial_debate" | "self_organizing"`
- `round_id`: non-empty string
- `round_tuple_digest`: `64`-hex digest binding question, evidence revision, roster, quorum, tie, and timeout rules
- `message_log_root_digest`: `64`-hex deterministic hash-chain root of the `SwarmMessageBus` log
- `send_budget_used`: integer `>= 0`
- `send_budget_cap`: integer `>= 1` (`send_budget_used <= send_budget_cap`, else `DELIVERY_BOUNDS_EXCEEDED`)
- `quorum_required`: integer `>= 1`
- `vote_count`: integer `>= 0` (MUST equal `votes.length`)
- `outcome`: `"decided" | "tie" | "no_quorum" | "timeout" | "dissent"`
- `winning_option`: non-empty string when `outcome === "decided"`, else `null`
- `judge_principal_id`: non-empty string or `null` (when non-null, MUST NOT appear in `votes[].voter_principal_id`, else `DELIVERY_CONSENSUS_VOTE_INVALID`)
- `votes`: array (`<= 128`) of **signed individual vote proofs**. Each vote MUST contain strictly:
  - `vote_id` (non-empty string, unique within `votes`)
  - `voter_principal_id` (non-empty string, unique within `votes` — prevents alias/replay double-voting)
  - `option` (non-empty string)
  - `round_tuple_digest` (`64`-hex, MUST equal parent `swarm_protocol_consensus.round_tuple_digest`, else `DELIVERY_CONSENSUS_VOTE_REPLAYED`)
  - `vote_digest` (`64`-hex = `SHA-256("agent-os-delivery-vote-v1.1:" || canonicalJson({option, round_tuple_digest, vote_id, voter_principal_id}))`)
  - `voter_public_key_hex` (`64`-hex raw 32-byte Ed25519 public key)
  - `signature` (`128`-hex Ed25519 signature over `UTF8("agent-os-delivery-vote-v1.1:" || canonicalJson({option, round_tuple_digest, vote_id, voter_principal_id}))`)

**Non-Equivalence of Vote Summaries (`§4.1` Mandatory Rule):**
> *A signed summary of votes alone cannot prove who voted.*

- If `votes` is omitted, empty while `vote_count > 0`, empty when `outcome === "decided"`, or has `votes.length !== vote_count` or (for `outcome === "decided"`) fewer distinct valid votes for `winning_option` than `quorum_required`, verifiers MUST fail closed with `DELIVERY_VOTE_SUMMARY_UNVERIFIABLE` (setting `coverage: "invalid"`).
- Duplicate `vote_id`, duplicate `voter_principal_id`, duplicate `vote_digest`, or cross-round `round_tuple_digest` mismatch MUST fail closed with `DELIVERY_CONSENSUS_VOTE_REPLAYED`.
- Any invalid `vote_digest` or Ed25519 `signature` MUST fail closed with `DELIVERY_CONSENSUS_VOTE_INVALID`.

### 3.3 `local_compositor_provenance` (Optional)
Documents governed local inference via `agent-os serve-local` (`Phase 60`). MUST contain strictly these fields:
- `gateway_mode`: `"loopback_only" | "lan_authenticated"`
- `local_only_enforced`: boolean
- `engines`: non-empty array (`1..32`) of `{ engine_id, family, model_id, verified_enrollment }`, where `family` ∈ `{"ollama","lmstudio","llamacpp","vllm","sglang","mlx","unsloth"}` and `verified_enrollment` MUST be `true` (discovery alone never authorizes an engine; `verified_enrollment !== true` fails with `DELIVERY_COMPOSITOR_PROVENANCE_INVALID`).
- `tiered_routing_used`: boolean
- `draft_attempts`: integer `>= 0`
- `target_verifier_rollbacks`: integer `>= 0` (`target_verifier_rollbacks <= draft_attempts`, else `DELIVERY_BOUNDS_EXCEEDED`)
- `first_verified_token_ms`: finite number `>= 0` or `null`
- `draft_generation_ms`: finite number `>= 0` or `null`
- `hardware_tuple`: required closed object containing:
  - `host_os` (non-empty string)
  - `arch` (non-empty string)
  - `device_label` (non-empty string)
  - `unified_memory_counted_once`: literal `true`
  - `no_universal_chip_claim`: literal `true`
  - `gpu_vram_telemetry`: `"measured" | "unavailable"`

Missing `hardware_tuple`, empty `engines`, `no_universal_chip_claim !== true`, `unified_memory_counted_once !== true`, or `verified_enrollment !== true` fails closed with `DELIVERY_COMPOSITOR_PROVENANCE_INVALID`.

---

## 4. Redaction & Coverage Rules (`v1.1`)

Redacted `v1.1` exports support all `v1.0` targets (`cost_units`, `selected_files`, `linked_audit_bundle`, `check:<id>`) plus `v1.1` extension targets (`actor_migrations`, `swarm_protocol_consensus`, `local_compositor_provenance`):
- If an omitted `v1.1` extension is listed in `record.agreement.required_v1_1_extensions` OR marked `is_required_evidence: true`, `coverage` MUST be `"incomplete_omissions"` with `DELIVERY_EVIDENCE_WITHHELD` (even when `integrity: "verified"`).
- `createRedactedDeliveryExport` MUST upgrade `is_required_evidence` to `true` automatically whenever a required `v1.1` extension is redacted, and MUST verify the unredacted source envelope before emitting a recipient copy.

---

## 5. Additional Normative Error & Reason Codes (`v1.1`)

All `v1.0` codes from `spec/v1/delivery-record-v1.md` §5 remain unchanged. `v1.1` adds:

| Code | Trigger |
|---|---|
| `DELIVERY_UNSUPPORTED_VERSION` | Unknown `envelope_schema`, `record.schema_version`, or `redaction_schema` |
| `DELIVERY_SCHEMA_MISMATCH` | Mixed `v1.0` and `v1.1` schema identifiers across envelope, record, or redaction manifest |
| `DELIVERY_DUPLICATE_KEY` | Duplicate key detected in any raw JSON object |
| `DELIVERY_SIZE_LIMIT_EXCEEDED` | Envelope exceeds `1 MiB` or JSON nesting depth exceeds `32` |
| `DELIVERY_UNKNOWN_FIELD` | Undeclared field inside a closed `v1.1` object |
| `DELIVERY_UNSIGNED_EXTENSION` | `v1.1` extension key placed outside the signed `record` object |
| `DELIVERY_BOUNDS_EXCEEDED` | Non-finite/negative number, non-integer count, `rollbacks > draft_attempts`, `send_budget_used > send_budget_cap`, or array cap exceeded |
| `DELIVERY_REQUIRED_EXTENSION_MISSING` | An extension declared in `agreement.required_v1_1_extensions` is absent without redaction |
| `DELIVERY_MIGRATION_LINEAGE_INVALID` | Broken `prev_checkpoint_sha256` chain, non-monotonic generation, or `restored_manifest_sha256 !== file_manifest_sha256` |
| `DELIVERY_MIGRATION_CLEANUP_FAILED` | Migration entry records `cleanup_canary_scan_result` of `"failed"` or `"quarantined"` |
| `DELIVERY_VOTE_SUMMARY_UNVERIFIABLE` | Consensus lacks distinct signed individual votes matching `vote_count` and `quorum_required` |
| `DELIVERY_CONSENSUS_VOTE_REPLAYED` | Duplicate `vote_id`, duplicate `voter_principal_id`, duplicate `vote_digest`, or cross-round `round_tuple_digest` mismatch |
| `DELIVERY_CONSENSUS_VOTE_INVALID` | Invalid vote digest, invalid Ed25519 vote signature, or conflicted judge voting |
| `DELIVERY_COMPOSITOR_PROVENANCE_INVALID` | Missing `hardware_tuple`, unverified engine enrollment, unsupported engine family, or missing `no_universal_chip_claim: true` / `unified_memory_counted_once: true` |

---

## 6. Cross-Reader Conformance Requirement

All five offline readers (**TypeScript**, **zero-dep Python**, **Go**, **Rust**, and **air-gapped browser `/verify/`**) MUST pass:
1. All **18 unchanged `v1.0` vectors** in `spec/conformance/delivery-record-v1.json`.
2. The pinned **`v1.1` corpus** in `spec/conformance/delivery-record-v1.1.json` covering: valid `v1.1` (full + unused-extension-omitted), independently reproduced match & mismatch, stale, altered bytes, recipient-redacted (required & optional), unknown signer (`untrusted`), unsupported version, mixed schema identifiers, duplicate JSON keys, stripped/unsigned extensions, unknown field, replayed vote, vote-summary-only refusal, altered migration lineage, and missing/invalid compositor provenance — matching all four verdicts, reason codes, and `requires_live_lookup` at a fixed reference time with zero network calls and zero code execution.
