# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""Independent zero-dependency Python stdlib Delivery Record v1.0 offline verifier
(`spec/v1/delivery-record-v1.md`, Phase 53 Sprint 53.0.1).

Security & honesty guarantees:
- Zero external pip dependencies (Python 3.10+ stdlib + bundled RFC 8032 Ed25519).
- Executes ZERO bundled code and makes ZERO network/provider calls.
- Emits four strictly separate verdicts (`integrity`, `coverage`, `freshness`, `reproduction`)
  matching `@agent-os-protocol/protocol-core` byte-for-byte.
- CLI refuses symlinks and hardlinks on input files.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
import os
import re
import stat
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence

from .client import canonical_json
from .ed25519 import (
    decode_ed25519_public_key,
    decode_ed25519_signature,
    verify_ed25519_signature,
)

DELIVERY_RECORD_SCHEMA_VERSION = "1.0"
DELIVERY_RECORD_V1_1_SCHEMA_VERSION = "1.1"
DELIVERY_RECORD_DOMAIN_PREFIX = "agent-os-delivery-record-v1:"
DELIVERY_RECORD_V1_1_DOMAIN_PREFIX = "agent-os-delivery-record-v1.1:"
DELIVERY_RECORD_ENVELOPE_SCHEMA = "agent-os/delivery-record-envelope/v1"
DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA = "agent-os/delivery-record-envelope/v1.1"
DELIVERY_RECORD_ENVELOPE_DOMAIN_PREFIX = "agent-os-delivery-record-envelope-v1:"
DELIVERY_RECORD_V1_1_ENVELOPE_DOMAIN_PREFIX = "agent-os-delivery-record-envelope-v1.1:"
DELIVERY_REDACTION_MANIFEST_V1_SCHEMA = "agent-os/delivery-redaction-manifest/v1"
DELIVERY_REDACTION_MANIFEST_V1_1_SCHEMA = "agent-os/delivery-redaction-manifest/v1.1"
DELIVERY_VOTE_V1_1_DOMAIN_PREFIX = "agent-os-delivery-vote-v1.1:"
DELIVERY_DEFAULT_MAX_CHECK_AGE_SECONDS = 86_400
DELIVERY_CLOCK_SKEW_SECONDS = 300
DELIVERY_V1_1_MAX_ENVELOPE_BYTES = 1_048_576
DELIVERY_V1_1_MAX_NESTING_DEPTH = 32

_V1_1_EXTENSION_NAMES = frozenset({
    "actor_migrations",
    "swarm_protocol_consensus",
    "local_compositor_provenance",
})
_V1_1_PROTOCOL_KINDS = frozenset({"hierarchical", "peer_to_peer", "adversarial_debate", "self_organizing"})
_V1_1_CONSENSUS_OUTCOMES = frozenset({"decided", "tie", "no_quorum", "timeout", "dissent"})
_V1_1_ENGINE_FAMILIES = frozenset({"ollama", "lmstudio", "llamacpp", "vllm", "sglang", "mlx", "unsloth"})
_V1_1_ALLOWED_KEYS = {
    "envelope": frozenset({"envelope_schema", "record", "redaction_manifest", "reproduction_spec", "signer", "envelope_digest", "signature"}),
    "signer": frozenset({"scheme", "id", "public_key"}),
    "redaction_manifest": frozenset({"redaction_schema", "source_record_sha256", "recipient_scope", "exported_by", "exported_at", "omissions"}),
    "omission": frozenset({"field_path", "omitted_sha256", "reason", "is_required_evidence"}),
    "reproduction_spec": frozenset({"input_digest", "artifact_digests", "reproducible_checks", "instructions"}),
    "record": frozenset({
        "schema_version", "delivery_record_id", "created_at", "agreement", "actors", "changes",
        "checks", "cost_breakdown", "open_items", "linked_audit_bundle_sha256", "linked_attestation_digest",
        "record_sha256", "actor_migrations", "swarm_protocol_consensus", "local_compositor_provenance",
    }),
    "agreement": frozenset({
        "project_id", "task_id", "operation_id", "assignment_revision", "input_digest",
        "acceptance_checks", "allowed_scope", "owner_id", "budget_ceiling_usd", "expires_at",
        "required_v1_1_extensions",
    }),
    "actors": frozenset({"attempt_id", "worker", "reviewer", "execution_location", "decision_receipt_digests"}),
    "actor_identity": frozenset({"account_id", "agent_id", "model_id", "display_name", "runtime_profile"}),
    "changes": frozenset({
        "base_sha", "pr_head_sha", "tested_tree_sha256", "reviewed_selection_digest",
        "selected_files", "pr_number", "pr_url", "pr_draft", "merged_sha",
    }),
    "check": frozenset({"check_id", "name", "provenance", "runner_id", "attempt_id", "observed_at", "verdict", "evidence_digest"}),
    "cost_breakdown": frozenset({"confirmed_usd", "reserved_usd", "estimated_usd", "unresolved_usd", "units"}),
    "cost_unit": frozenset({"category", "amount_usd", "freshness", "unit_label"}),
    "open_item": frozenset({"kind", "summary", "required_authority"}),
    "migration": frozenset({
        "migration_id", "actor_id", "checkpoint_generation", "checkpoint_sha256", "prev_checkpoint_sha256",
        "base_revision", "source_worker_id", "target_worker_id", "file_manifest_sha256",
        "restored_manifest_sha256", "cleanup_canary_scan_result", "observed_at", "assertion_scope",
    }),
    "consensus": frozenset({
        "protocol_kind", "round_id", "round_tuple_digest", "message_log_root_digest",
        "send_budget_used", "send_budget_cap", "quorum_required", "vote_count",
        "outcome", "winning_option", "judge_principal_id", "votes",
    }),
    "vote": frozenset({
        "vote_id", "voter_principal_id", "option", "round_tuple_digest",
        "vote_digest", "voter_public_key_hex", "signature",
    }),
    "compositor": frozenset({
        "gateway_mode", "local_only_enforced", "engines", "tiered_routing_used",
        "draft_attempts", "target_verifier_rollbacks", "first_verified_token_ms",
        "draft_generation_ms", "hardware_tuple",
    }),
    "compositor_engine": frozenset({"engine_id", "family", "model_id", "verified_enrollment"}),
    "hardware_tuple": frozenset({
        "host_os", "arch", "device_label", "unified_memory_counted_once",
        "no_universal_chip_claim", "gpu_vram_telemetry",
    }),
}

_FORBIDDEN_KEY_RE = re.compile(
    r"(api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token|refresh[_-]?token|"
    r"bearer|vault|credential|signing[_-]?key|authorization|mnemonic|wallet[_-]?seed)",
    re.IGNORECASE,
)

_SECRET_VALUE_PATTERNS = (
    re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----"),
    re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bsk-ant-[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{20,}\b"),
    re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b", re.IGNORECASE),
)

_HEX64_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_HEX128_RE = re.compile(r"^[0-9a-fA-F]{128}$")
_ED25519_SPKI_PREFIX = bytes.fromhex("302a300506032b6570032100")


def _sha256_hex(data: str | bytes) -> str:
    raw = data.encode("utf-8") if isinstance(data, str) else data
    return hashlib.sha256(raw).hexdigest()


def _detect_leaked_secrets(value: Any, path: str, findings: list[str]) -> None:
    if isinstance(value, str):
        for pat in _SECRET_VALUE_PATTERNS:
            if pat.search(value):
                findings.append(f"DELIVERY_SECRET_LEAK_DETECTED at {path}")
                return
        return
    if isinstance(value, list):
        for i, item in enumerate(value):
            _detect_leaked_secrets(item, f"{path}[{i}]", findings)
        return
    if isinstance(value, Mapping):
        for k, v in value.items():
            key_str = str(k)
            if _FORBIDDEN_KEY_RE.search(key_str):
                findings.append(f"DELIVERY_SECRET_LEAK_DETECTED forbidden key at {path}.{key_str}")
                continue
            _detect_leaked_secrets(v, f"{path}.{key_str}", findings)


def normalize_ed25519_public_key_hex(raw_key: str) -> str | None:
    trimmed = str(raw_key or "").strip()
    if not trimmed:
        return None
    if "BEGIN PUBLIC KEY" in trimmed:
        try:
            pub = decode_ed25519_public_key(trimmed)
            return pub.hex().lower() if len(pub) == 32 else None
        except Exception:
            return None
    hex_candidate = trimmed[2:] if trimmed.lower().startswith("0x") else trimmed
    if _HEX64_RE.match(hex_candidate):
        return hex_candidate.lower()
    try:
        b64 = trimmed.replace("-", "+").replace("_", "/")
        pad = "" if len(b64) % 4 == 0 else "=" * (4 - (len(b64) % 4))
        raw = base64.b64decode(b64 + pad, validate=True)
        if len(raw) == 32:
            return raw.hex().lower()
        if len(raw) == 44 and raw[:12] == _ED25519_SPKI_PREFIX:
            return raw[12:].hex().lower()
    except Exception:
        return None
    return None


def _parse_timestamp_seconds(raw: Any) -> float | None:
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        val = float(raw)
        if not math.isfinite(val):
            return None
        # Accept epoch milliseconds (> 1e11) or epoch seconds
        return val / 1000.0 if val > 1e11 else val
    if isinstance(raw, str) and raw.strip():
        text = raw.strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(text)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp()
        except ValueError:
            return None
    return None


def compute_delivery_record_digest(record: Mapping[str, Any], *, v1_1: bool = False) -> str:
    body = {k: v for k, v in record.items() if k != "record_sha256"}
    prefix = DELIVERY_RECORD_V1_1_DOMAIN_PREFIX if v1_1 else DELIVERY_RECORD_DOMAIN_PREFIX
    return _sha256_hex(prefix + canonical_json(body))


def compute_delivery_record_digest_v1_1(record: Mapping[str, Any]) -> str:
    return compute_delivery_record_digest(record, v1_1=True)


def _build_envelope_signing_input(envelope: Mapping[str, Any], *, v1_1: bool = False) -> str:
    schema = DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA if v1_1 else DELIVERY_RECORD_ENVELOPE_SCHEMA
    prefix = DELIVERY_RECORD_V1_1_ENVELOPE_DOMAIN_PREFIX if v1_1 else DELIVERY_RECORD_ENVELOPE_DOMAIN_PREFIX
    body = {
        "envelope_schema": schema,
        "record": envelope.get("record"),
        "redaction_manifest": envelope.get("redaction_manifest", None),
        "reproduction_spec": envelope.get("reproduction_spec", None),
    }
    return prefix + canonical_json(body)


def _check_json_depth(value: Any, depth: int = 0) -> bool:
    if depth > DELIVERY_V1_1_MAX_NESTING_DEPTH:
        return False
    if isinstance(value, Mapping):
        return all(_check_json_depth(v, depth + 1) for v in value.values())
    if isinstance(value, list):
        return all(_check_json_depth(v, depth + 1) for v in value)
    return True


def _is_nonneg_int(val: Any) -> bool:
    return type(val) is int and val >= 0


def _is_nonneg_num(val: Any) -> bool:
    return type(val) in (int, float) and math.isfinite(val) and val >= 0


def _check_closed_keys(obj: Mapping[str, Any], allowed: frozenset[str], label: str) -> str | None:
    for k in obj.keys():
        if k not in allowed:
            return f"Unknown field {k!r} on {label}."
    return None


def verify_delivery_record_cross_org_json(
    raw_json: str | bytes,
    *,
    trusted_public_keys: Sequence[str],
    now: str | float | int | None = None,
    max_check_age_seconds: int | float = DELIVERY_DEFAULT_MAX_CHECK_AGE_SECONDS,
    reproduced_artifact_sha256: str | None = None,
    reproduced_check_digests: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Verify raw JSON Delivery Record (`v1.0` & `v1.1`) enforcing size, depth, and duplicate-key guards."""
    raw_bytes = raw_json.encode("utf-8") if isinstance(raw_json, str) else raw_json
    requires_live_lookup = [
        "signer_revocation_status",
        "current_repository_permissions",
        "latest_ci_head_status",
    ]

    def fail_raw(code: str, msg: str) -> dict[str, Any]:
        return {
            "overall_acceptable": False,
            "verdicts": {"integrity": "invalid", "coverage": "invalid", "freshness": "stale", "reproduction": "not_reproducible"},
            "reason_codes": [code],
            "errors": [msg],
            "warnings": [],
            "requires_live_lookup": requires_live_lookup,
            "omissions": [],
            "trusted_signer_id": None,
            "record_sha256": None,
            "envelope_digest": None,
            "executed_bundled_code": False,
            "made_network_calls": False,
        }

    if len(raw_bytes) > DELIVERY_V1_1_MAX_ENVELOPE_BYTES:
        return fail_raw("DELIVERY_SIZE_LIMIT_EXCEEDED", "Envelope exceeds 1 MiB limit.")

    class _DupKeyError(Exception):
        pass

    def _no_dup_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for k, v in pairs:
            if k in out:
                raise _DupKeyError(k)
            out[k] = v
        return out

    try:
        parsed = json.loads(raw_bytes.decode("utf-8"), object_pairs_hook=_no_dup_pairs)
    except _DupKeyError as dup:
        return fail_raw("DELIVERY_DUPLICATE_KEY", f"Duplicate JSON object key {str(dup)!r}.")
    except Exception as exc:
        return fail_raw("DELIVERY_INVALID_ENVELOPE", f"Malformed JSON envelope: {exc}")

    if not _check_json_depth(parsed, 0):
        return fail_raw("DELIVERY_SIZE_LIMIT_EXCEEDED", "JSON nesting depth exceeds 32.")

    return verify_delivery_record_cross_org(
        parsed,
        trusted_public_keys=trusted_public_keys,
        now=now,
        max_check_age_seconds=max_check_age_seconds,
        reproduced_artifact_sha256=reproduced_artifact_sha256,
        reproduced_check_digests=reproduced_check_digests,
    )


def _is_authoritative_check(check: Mapping[str, Any]) -> bool:
    return check.get("provenance") in (
        "aos_verified",
        "ci_observed",
        "independent_reproduction",
    )


def verify_delivery_record_cross_org(
    envelope: Any,
    *,
    trusted_public_keys: Sequence[str],
    now: str | float | int | None = None,
    max_check_age_seconds: int | float = DELIVERY_DEFAULT_MAX_CHECK_AGE_SECONDS,
    reproduced_artifact_sha256: str | None = None,
    reproduced_check_digests: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Verify a Delivery Record v1.0 envelope strictly offline with 4 separate verdicts."""
    reason_codes: list[str] = []
    errors: list[str] = []
    warnings: list[str] = []
    requires_live_lookup = [
        "signer_revocation_status",
        "current_repository_permissions",
        "latest_ci_head_status",
    ]

    def add_code(code: str) -> None:
        if code not in reason_codes:
            reason_codes.append(code)

    def fail_invalid(code: str, message: str) -> dict[str, Any]:
        add_code(code)
        errors.append(message)
        return {
            "overall_acceptable": False,
            "verdicts": {
                "integrity": "invalid",
                "coverage": "invalid",
                "freshness": "stale",
                "reproduction": "not_reproducible",
            },
            "reason_codes": reason_codes,
            "errors": errors,
            "warnings": warnings,
            "requires_live_lookup": requires_live_lookup,
            "omissions": [],
            "trusted_signer_id": None,
            "record_sha256": None,
            "envelope_digest": None,
            "executed_bundled_code": False,
            "made_network_calls": False,
        }

    if (type(max_check_age_seconds) not in (float, int) or not math.isfinite(max_check_age_seconds)
            or max_check_age_seconds < 0 or (now is not None and _parse_timestamp_seconds(now) is None)):
        return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Invalid verification time or age limit.")
    if isinstance(envelope, (str, bytes)):
        return verify_delivery_record_cross_org_json(
            envelope,
            trusted_public_keys=trusted_public_keys,
            now=now,
            max_check_age_seconds=max_check_age_seconds,
            reproduced_artifact_sha256=reproduced_artifact_sha256,
            reproduced_check_digests=reproduced_check_digests,
        )
    if not isinstance(envelope, Mapping):
        return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Delivery envelope must be a JSON object.")
    env_schema = envelope.get("envelope_schema")
    is_v1 = env_schema == DELIVERY_RECORD_ENVELOPE_SCHEMA
    is_v11 = env_schema == DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA
    if not is_v1 and not is_v11:
        if isinstance(env_schema, str) and env_schema.startswith("agent-os/delivery-record-envelope/"):
            return fail_invalid("DELIVERY_UNSUPPORTED_VERSION", f"Unsupported envelope_schema {env_schema!r}.")
        return fail_invalid(
            "DELIVERY_INVALID_ENVELOPE",
            f"Unsupported envelope_schema {env_schema!r}; expected {DELIVERY_RECORD_ENVELOPE_SCHEMA!r} or {DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA!r}.",
        )
    record = envelope.get("record")
    if not isinstance(record, Mapping):
        return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Missing record object.")
    rec_version = record.get("schema_version")
    if (is_v1 and rec_version == DELIVERY_RECORD_V1_1_SCHEMA_VERSION) or (is_v11 and rec_version == DELIVERY_RECORD_SCHEMA_VERSION):
        return fail_invalid("DELIVERY_SCHEMA_MISMATCH", f"Mixed schema identifiers {env_schema!r} and {rec_version!r}.")
    if is_v11 and rec_version != DELIVERY_RECORD_V1_1_SCHEMA_VERSION:
        return fail_invalid("DELIVERY_UNSUPPORTED_VERSION", f"Unsupported record.schema_version {rec_version!r}.")
    if is_v1 and rec_version != DELIVERY_RECORD_SCHEMA_VERSION:
        if isinstance(rec_version, str) and rec_version.strip():
            return fail_invalid("DELIVERY_UNSUPPORTED_VERSION", f"Unsupported record.schema_version {rec_version!r}.")
        return fail_invalid("DELIVERY_INVALID_ENVELOPE", f"Unsupported or missing record.schema_version; expected {DELIVERY_RECORD_SCHEMA_VERSION!r}.")

    # Strict v1.1 unsigned-extension, closed-object, and numeric bounds checks (never fall back to v1.0)
    if is_v11:
        for ext_key in _V1_1_EXTENSION_NAMES:
            if ext_key in envelope:
                return fail_invalid("DELIVERY_UNSIGNED_EXTENSION", f"Extension {ext_key!r} must live inside signed record.")
        if (err := _check_closed_keys(envelope, _V1_1_ALLOWED_KEYS["envelope"], "envelope")):
            return fail_invalid("DELIVERY_UNKNOWN_FIELD", err)
        if (err := _check_closed_keys(record, _V1_1_ALLOWED_KEYS["record"], "record")):
            return fail_invalid("DELIVERY_UNKNOWN_FIELD", err)
        for sub_val, key_name, label in (
            (envelope.get("signer"), "signer", "signer"),
            (envelope.get("reproduction_spec"), "reproduction_spec", "reproduction_spec"),
            (envelope.get("redaction_manifest"), "redaction_manifest", "redaction_manifest"),
            (record.get("agreement"), "agreement", "record.agreement"),
            (record.get("actors"), "actors", "record.actors"),
            (record.get("actors", {}).get("worker") if isinstance(record.get("actors"), Mapping) else None, "actor_identity", "record.actors.worker"),
            (record.get("actors", {}).get("reviewer") if isinstance(record.get("actors"), Mapping) else None, "actor_identity", "record.actors.reviewer"),
            (record.get("changes"), "changes", "record.changes"),
            (record.get("cost_breakdown"), "cost_breakdown", "record.cost_breakdown"),
        ):
            if isinstance(sub_val, Mapping):
                if (err := _check_closed_keys(sub_val, _V1_1_ALLOWED_KEYS[key_name], label)):
                    return fail_invalid("DELIVERY_UNKNOWN_FIELD", err)
        rm_raw = envelope.get("redaction_manifest")
        if isinstance(rm_raw, Mapping) and isinstance(rm_raw.get("omissions"), list):
            if len(rm_raw["omissions"]) > 256:
                return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "redaction_manifest.omissions exceeds 256 entries.")
            for om in rm_raw["omissions"]:
                if isinstance(om, Mapping) and (err := _check_closed_keys(om, _V1_1_ALLOWED_KEYS["omission"], "omission")):
                    return fail_invalid("DELIVERY_UNKNOWN_FIELD", err)
        if isinstance(record.get("checks"), list):
            if len(record["checks"]) > 256:
                return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "record.checks exceeds 256 entries.")
            for c in record["checks"]:
                if isinstance(c, Mapping) and (err := _check_closed_keys(c, _V1_1_ALLOWED_KEYS["check"], "check")):
                    return fail_invalid("DELIVERY_UNKNOWN_FIELD", err)
        if isinstance(record.get("open_items"), list):
            if len(record["open_items"]) > 256:
                return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "record.open_items exceeds 256 entries.")
            for oi in record["open_items"]:
                if isinstance(oi, Mapping) and (err := _check_closed_keys(oi, _V1_1_ALLOWED_KEYS["open_item"], "open_item")):
                    return fail_invalid("DELIVERY_UNKNOWN_FIELD", err)
        cb_raw = record.get("cost_breakdown")
        if isinstance(cb_raw, Mapping) and isinstance(cb_raw.get("units"), list):
            for u in cb_raw["units"]:
                if isinstance(u, Mapping) and (err := _check_closed_keys(u, _V1_1_ALLOWED_KEYS["cost_unit"], "cost_unit")):
                    return fail_invalid("DELIVERY_UNKNOWN_FIELD", err)
        agr_raw = record.get("agreement")
        if (
            not isinstance(agr_raw, Mapping)
            or not _is_nonneg_int(agr_raw.get("assignment_revision"))
            or agr_raw["assignment_revision"] < 1
            or not _is_nonneg_num(agr_raw.get("budget_ceiling_usd"))
            or not isinstance(cb_raw, Mapping)
            or not all(_is_nonneg_num(cb_raw.get(k)) for k in ("confirmed_usd", "reserved_usd", "estimated_usd", "unresolved_usd"))
        ):
            return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "Numeric bounds violated on agreement or cost_breakdown.")

    redaction_manifest = envelope.get("redaction_manifest")
    raw_omissions = (
        redaction_manifest.get("omissions")
        if isinstance(redaction_manifest, Mapping) and isinstance(redaction_manifest.get("omissions"), list)
        else []
    )
    omissions = [o for o in raw_omissions if isinstance(o, Mapping)]

    if redaction_manifest is not None:
        if not isinstance(redaction_manifest, Mapping):
            return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Invalid redaction manifest.")
        rm_schema = redaction_manifest.get("redaction_schema")
        if (is_v1 and rm_schema == DELIVERY_REDACTION_MANIFEST_V1_1_SCHEMA) or (is_v11 and rm_schema == DELIVERY_REDACTION_MANIFEST_V1_SCHEMA):
            return fail_invalid("DELIVERY_SCHEMA_MISMATCH", f"Mixed redaction_schema {rm_schema!r}.")
        expected_rm_schema = DELIVERY_REDACTION_MANIFEST_V1_1_SCHEMA if is_v11 else DELIVERY_REDACTION_MANIFEST_V1_SCHEMA
        if rm_schema != expected_rm_schema:
            if isinstance(rm_schema, str) and rm_schema.startswith("agent-os/delivery-redaction-manifest/"):
                return fail_invalid("DELIVERY_UNSUPPORTED_VERSION", f"Unsupported redaction_schema {rm_schema!r}.")
            return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Invalid redaction manifest.")
        if (
            not all(isinstance(redaction_manifest.get(k), str) and redaction_manifest[k].strip()
                    for k in ("exported_by", "recipient_scope", "exported_at"))
            or not _HEX64_RE.fullmatch(str(redaction_manifest.get("source_record_sha256") or ""))
            or not omissions or len(omissions) != len(raw_omissions)
            or any(not isinstance(o.get("is_required_evidence"), bool)
                   or not _HEX64_RE.fullmatch(str(o.get("omitted_sha256") or ""))
                   or not all(isinstance(o.get(k), str) and o[k].strip() for k in ("field_path", "reason"))
                   for o in omissions)
        ):
            return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Invalid redaction manifest.")
    for key in ("checks", "open_items"):
        entries = record.get(key, [])
        if not isinstance(entries, list) or not all(isinstance(item, Mapping) for item in entries):
            return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Malformed delivery evidence.")

    # 1. INTEGRITY
    integrity = "verified"
    trusted_signer_id: str | None = None

    secret_leaks: list[str] = []
    _detect_leaked_secrets(envelope, "envelope", secret_leaks)
    if secret_leaks:
        integrity = "invalid"
        add_code("DELIVERY_SECRET_LEAK_DETECTED")
        errors.extend(secret_leaks)

    claimed_record_sha = record.get("record_sha256")
    expected_record_sha = compute_delivery_record_digest(record, v1_1=is_v11)
    if not isinstance(claimed_record_sha, str) or claimed_record_sha != expected_record_sha:
        integrity = "tampered"
        add_code("DELIVERY_RECORD_TAMPERED")
        errors.append("record.record_sha256 does not match canonical record bytes.")

    signing_input = _build_envelope_signing_input(envelope, v1_1=is_v11)
    expected_env_digest = _sha256_hex(signing_input)
    claimed_env_digest = envelope.get("envelope_digest")
    if not isinstance(claimed_env_digest, str) or claimed_env_digest != expected_env_digest:
        integrity = "tampered"
        add_code("DELIVERY_RECORD_TAMPERED")
        errors.append("envelope_digest does not match canonical envelope bytes.")

    signer = envelope.get("signer")
    signature_str = envelope.get("signature")
    if (
        not isinstance(signer, Mapping)
        or signer.get("scheme") != "ed25519"
        or not isinstance(signer.get("public_key"), str)
        or not isinstance(signature_str, str)
    ):
        integrity = "invalid"
        add_code("DELIVERY_SIGNATURE_INVALID")
        errors.append("Envelope signer metadata or Ed25519 signature is missing.")
    else:
        signer_hex = normalize_ed25519_public_key_hex(signer["public_key"])
        sig_clean = signature_str.strip()
        if not signer_hex or not _HEX128_RE.match(sig_clean):
            integrity = "tampered"
            add_code("DELIVERY_SIGNATURE_INVALID")
            errors.append("Malformed Ed25519 public key or 64-byte hex signature.")
        else:
            pub_bytes = bytes.fromhex(signer_hex)
            sig_bytes = decode_ed25519_signature(sig_clean)
            if not verify_ed25519_signature(pub_bytes, signing_input.encode("utf-8"), sig_bytes):
                integrity = "tampered"
                add_code("DELIVERY_SIGNATURE_INVALID")
                errors.append("Ed25519 signature does not verify against canonical envelope bytes.")
            else:
                pinned_hex = {
                    h
                    for k in (trusted_public_keys or [])
                    if (h := normalize_ed25519_public_key_hex(k)) is not None
                }
                if not pinned_hex or signer_hex not in pinned_hex:
                    if integrity == "verified":
                        integrity = "untrusted"
                    add_code("DELIVERY_SIGNER_UNTRUSTED")
                    errors.append(
                        "Signer public key is not in the recipient-pinned trusted key set; self-supplied keys are never trusted."
                    )
                else:
                    trusted_signer_id = signer_hex if integrity == "verified" else None

    # 2. COVERAGE
    coverage = "complete"
    actors = record.get("actors") if isinstance(record.get("actors"), Mapping) else {}
    worker = actors.get("worker") if isinstance(actors.get("worker"), Mapping) else None
    reviewer = actors.get("reviewer") if isinstance(actors.get("reviewer"), Mapping) else None
    if worker and reviewer and reviewer.get("agent_id") == worker.get("agent_id"):
        coverage = "invalid"
        add_code("DELIVERY_SELF_REVIEW_FORBIDDEN")
        errors.append("Worker and reviewer identities must be distinct.")

    changes = record.get("changes") if isinstance(record.get("changes"), Mapping) else {}
    tested_tree = changes.get("tested_tree_sha256")
    reviewed_sel = changes.get("reviewed_selection_digest")
    if not tested_tree or not reviewed_sel or tested_tree != reviewed_sel:
        if coverage == "complete":
            coverage = "invalid"
        add_code("DELIVERY_SELECTION_DIGEST_MISMATCH")
        errors.append("reviewed_selection_digest does not match tested_tree_sha256.")

    checks = [c for c in (record.get("checks") or []) if isinstance(c, Mapping)]
    authoritative_passing = [
        c for c in checks if _is_authoritative_check(c) and c.get("verdict") == "passed"
    ]
    worker_only = [c for c in checks if not _is_authoritative_check(c)]
    if worker_only:
        warnings.append(f"{len(worker_only)} check(s) carry non-authoritative worker-reported provenance.")

    agreement = record.get("agreement") if isinstance(record.get("agreement"), Mapping) else {}
    raw_req = agreement.get("acceptance_checks")
    required_checks = (
        [str(s).strip() for s in raw_req if str(s).strip()] if isinstance(raw_req, list) else []
    )
    required_v11_exts: list[str] = []
    if is_v11 and "required_v1_1_extensions" in agreement:
        raw_exts = agreement.get("required_v1_1_extensions")
        if (
            not isinstance(raw_exts, list)
            or any(not isinstance(e, str) or e not in _V1_1_EXTENSION_NAMES for e in raw_exts)
            or len(set(raw_exts)) != len(raw_exts)
        ):
            return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Invalid agreement.required_v1_1_extensions.")
        required_v11_exts = list(raw_exts)

    check_ids = [str(c.get("check_id") or "") for c in checks]
    if (not all(isinstance((a or {}).get("agent_id"), str) and a["agent_id"].strip() for a in (worker, reviewer))
            or not required_checks or len(set(required_checks)) != len(required_checks)
            or len(set(check_ids)) != len(check_ids)
            or any(sum(q in (c.get("check_id"), c.get("name")) for c in checks) > 1 for q in required_checks)
            or any(not c.get("check_id") or not c.get("attempt_id") or c.get("attempt_id") != actors.get("attempt_id")
                   or not _HEX64_RE.fullmatch(str(c.get("evidence_digest") or "")) for c in authoritative_passing)):
        coverage = "invalid"
        add_code("DELIVERY_INVALID_EVIDENCE")
    withheld_required: list[Mapping[str, Any]] = []
    for om in omissions:
        if bool(om.get("is_required_evidence")):
            withheld_required.append(om)
            continue
        fp = str(om.get("field_path") or "")
        if fp.startswith("changes.tested_tree_sha256") or fp.startswith("agreement.input_digest"):
            withheld_required.append(om)
        elif fp.startswith("checks[") and fp.endswith("]"):
            inner = fp[len("checks[") : -1]
            if inner in required_checks:
                withheld_required.append(om)
        elif is_v11 and fp in required_v11_exts:
            withheld_required.append(om)

    if withheld_required:
        if coverage == "complete":
            coverage = "incomplete_omissions"
        add_code("DELIVERY_EVIDENCE_WITHHELD")
        errors.append(
            f"Redacted export withheld {len(withheld_required)} required evidence item(s): "
            + ", ".join(str(o.get("field_path")) for o in withheld_required)
            + "."
        )
    elif omissions:
        warnings.append(
            f"Redacted export omitted {len(omissions)} optional field(s): "
            + ", ".join(str(o.get("field_path")) for o in omissions)
            + "."
        )

    missing_required = [
        req
        for req in required_checks
        if not any(c.get("check_id") == req or c.get("name") == req for c in authoritative_passing)
    ]

    if not authoritative_passing:
        if coverage == "complete":
            coverage = "incomplete_omissions" if withheld_required else "missing_required_checks"
        add_code("DELIVERY_WORKER_ONLY_CHECKS" if worker_only else "DELIVERY_MISSING_REQUIRED_CHECK")
        errors.append("No passing authoritative (aos_verified / ci_observed / independent_reproduction) checks present.")
    elif missing_required:
        if coverage == "complete":
            coverage = "missing_required_checks"
        add_code("DELIVERY_MISSING_REQUIRED_CHECK")
        errors.append(f"Missing passing authoritative check(s): {', '.join(missing_required)}.")

    # 3. FRESHNESS
    freshness = "fresh"
    now_sec = _parse_timestamp_seconds(now)
    if now_sec is None:
        now_sec = datetime.now(timezone.utc).timestamp()

    expires_at = agreement.get("expires_at")
    if expires_at is not None:
        exp_sec = _parse_timestamp_seconds(expires_at)
        if exp_sec is None or exp_sec <= now_sec:
            freshness = "stale"
            add_code("DELIVERY_EXPIRED")
            errors.append(f"Delivery agreement expired at {expires_at}.")

    for c in authoritative_passing:
        obs_sec = _parse_timestamp_seconds(c.get("observed_at"))
        if obs_sec is None:
            freshness = "stale"
            add_code("DELIVERY_CHECK_STALE")
            errors.append(f"Check {c.get('check_id')!r} has invalid observed_at timestamp.")
            continue
        age_sec = now_sec - obs_sec
        if age_sec > float(max_check_age_seconds):
            freshness = "stale"
            add_code("DELIVERY_CHECK_STALE")
            errors.append(
                f"Check {c.get('check_id')!r} observation is stale ({round(age_sec)}s old > max {max_check_age_seconds}s)."
            )
        elif age_sec < -DELIVERY_CLOCK_SKEW_SECONDS:
            freshness = "stale"
            add_code("DELIVERY_CHECK_STALE")
            errors.append(f"Check {c.get('check_id')!r} observed_at is in the future beyond clock skew tolerance.")

    open_items = [i for i in (record.get("open_items") or []) if isinstance(i, Mapping)]
    if any(i.get("kind") == "stale_check" for i in open_items):
        freshness = "stale"
        add_code("DELIVERY_CHECK_STALE")
        errors.append("Delivery Record open_items flags one or more stale checks.")

    # 3b. v1.1 OPTIONAL EXTENSIONS VERIFICATION
    if is_v11:
        omitted_paths = {str(o.get("field_path") or "") for o in omissions}
        for req_ext in required_v11_exts:
            if req_ext not in record and req_ext not in omitted_paths:
                if coverage == "complete":
                    coverage = "missing_required_checks"
                add_code("DELIVERY_REQUIRED_EXTENSION_MISSING")
                errors.append(f"Required v1.1 extension {req_ext!r} is missing.")

        if "actor_migrations" in record:
            migs = record.get("actor_migrations")
            if not isinstance(migs, list) or len(migs) == 0:
                coverage = "invalid"
                add_code("DELIVERY_MIGRATION_LINEAGE_INVALID")
            elif len(migs) > 64:
                return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "actor_migrations exceeds 64 entries.")
            else:
                last_by_actor: dict[str, tuple[int, str]] = {}
                seen_mig_ids: set[str] = set()
                for m in migs:
                    if not isinstance(m, Mapping):
                        coverage = "invalid"
                        add_code("DELIVERY_MIGRATION_LINEAGE_INVALID")
                        break
                    if (err := _check_closed_keys(m, _V1_1_ALLOWED_KEYS["migration"], "actor_migrations[]")):
                        return fail_invalid("DELIVERY_UNKNOWN_FIELD", err)
                    mig_id = m.get("migration_id")
                    actor_id = m.get("actor_id")
                    gen = m.get("checkpoint_generation")
                    ckpt = m.get("checkpoint_sha256")
                    prev_ckpt = m.get("prev_checkpoint_sha256")
                    f_sha = m.get("file_manifest_sha256")
                    r_sha = m.get("restored_manifest_sha256")
                    basics_ok = (
                        isinstance(mig_id, str) and bool(mig_id.strip()) and mig_id not in seen_mig_ids
                        and isinstance(actor_id, str) and bool(actor_id.strip())
                        and _is_nonneg_int(gen) and gen >= 1
                        and isinstance(ckpt, str) and bool(_HEX64_RE.fullmatch(ckpt))
                        and isinstance(m.get("base_revision"), str) and bool(m["base_revision"].strip())
                        and isinstance(m.get("source_worker_id"), str) and bool(m["source_worker_id"].strip())
                        and isinstance(m.get("target_worker_id"), str) and bool(m["target_worker_id"].strip())
                        and isinstance(f_sha, str) and bool(_HEX64_RE.fullmatch(f_sha))
                        and isinstance(r_sha, str) and bool(_HEX64_RE.fullmatch(r_sha))
                        and f_sha.lower() == r_sha.lower()
                        and m.get("assertion_scope") == "producer_recorded_evidence"
                    )
                    if not basics_ok:
                        coverage = "invalid"
                        add_code("DELIVERY_MIGRATION_LINEAGE_INVALID")
                    else:
                        seen_mig_ids.add(mig_id)
                        prev = last_by_actor.get(actor_id)
                        if prev is None:
                            prev_ok = (prev_ckpt is None) if gen == 1 else (isinstance(prev_ckpt, str) and bool(_HEX64_RE.fullmatch(prev_ckpt)))
                            if not prev_ok:
                                coverage = "invalid"
                                add_code("DELIVERY_MIGRATION_LINEAGE_INVALID")
                        else:
                            if gen <= prev[0] or not isinstance(prev_ckpt, str) or prev_ckpt.lower() != prev[1].lower():
                                coverage = "invalid"
                                add_code("DELIVERY_MIGRATION_LINEAGE_INVALID")
                        last_by_actor[actor_id] = (gen, ckpt)

                    scan_res = m.get("cleanup_canary_scan_result")
                    if scan_res in ("failed", "quarantined"):
                        coverage = "invalid"
                        add_code("DELIVERY_MIGRATION_CLEANUP_FAILED")
                    elif scan_res != "passed":
                        coverage = "invalid"
                        add_code("DELIVERY_MIGRATION_LINEAGE_INVALID")

                    m_obs = _parse_timestamp_seconds(m.get("observed_at"))
                    if m_obs is None or (now_sec - m_obs) > float(max_check_age_seconds) or (now_sec - m_obs) < -DELIVERY_CLOCK_SKEW_SECONDS:
                        freshness = "stale"
                        add_code("DELIVERY_CHECK_STALE")

        if "swarm_protocol_consensus" in record:
            con = record.get("swarm_protocol_consensus")
            if not isinstance(con, Mapping):
                coverage = "invalid"
                add_code("DELIVERY_CONSENSUS_VOTE_INVALID")
            else:
                if (err := _check_closed_keys(con, _V1_1_ALLOWED_KEYS["consensus"], "swarm_protocol_consensus")):
                    return fail_invalid("DELIVERY_UNKNOWN_FIELD", err)
                sb_used = con.get("send_budget_used")
                sb_cap = con.get("send_budget_cap")
                quorum_req = con.get("quorum_required")
                vote_cnt = con.get("vote_count")
                if (
                    not _is_nonneg_int(sb_used) or not _is_nonneg_int(sb_cap) or sb_cap < 1 or sb_used > sb_cap
                    or not _is_nonneg_int(quorum_req) or quorum_req < 1 or not _is_nonneg_int(vote_cnt)
                ):
                    return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "Consensus numeric bounds violated.")
                outcome = con.get("outcome")
                win_opt = con.get("winning_option")
                judge_id = con.get("judge_principal_id")
                rt_dig = con.get("round_tuple_digest")
                ml_dig = con.get("message_log_root_digest")
                header_ok = (
                    con.get("protocol_kind") in _V1_1_PROTOCOL_KINDS
                    and outcome in _V1_1_CONSENSUS_OUTCOMES
                    and isinstance(con.get("round_id"), str) and bool(con["round_id"].strip())
                    and isinstance(rt_dig, str) and bool(_HEX64_RE.fullmatch(rt_dig))
                    and isinstance(ml_dig, str) and bool(_HEX64_RE.fullmatch(ml_dig))
                    and ((isinstance(win_opt, str) and bool(win_opt.strip())) if outcome == "decided" else (win_opt is None))
                    and (judge_id is None or (isinstance(judge_id, str) and bool(judge_id.strip())))
                )
                votes = con.get("votes")
                if not header_ok:
                    coverage = "invalid"
                    add_code("DELIVERY_CONSENSUS_VOTE_INVALID")
                elif not isinstance(votes, list):
                    coverage = "invalid"
                    add_code("DELIVERY_VOTE_SUMMARY_UNVERIFIABLE")
                elif len(votes) > 128:
                    return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "swarm_protocol_consensus.votes exceeds 128 entries.")
                else:
                    if len(votes) != vote_cnt or (vote_cnt > 0 and len(votes) == 0):
                        coverage = "invalid"
                        add_code("DELIVERY_VOTE_SUMMARY_UNVERIFIABLE")
                    seen_vids: set[str] = set()
                    seen_voters: set[str] = set()
                    seen_vdigs: set[str] = set()
                    valid_winner_votes = 0
                    for v in votes:
                        if not isinstance(v, Mapping):
                            coverage = "invalid"
                            add_code("DELIVERY_CONSENSUS_VOTE_INVALID")
                            continue
                        if (err := _check_closed_keys(v, _V1_1_ALLOWED_KEYS["vote"], "swarm_protocol_consensus.votes[]")):
                            return fail_invalid("DELIVERY_UNKNOWN_FIELD", err)
                        vid = v.get("vote_id")
                        voter = v.get("voter_principal_id")
                        opt = v.get("option")
                        vrt = v.get("round_tuple_digest")
                        vdig = v.get("vote_digest")
                        vpub = v.get("voter_public_key_hex")
                        vsig = v.get("signature")
                        if not (
                            isinstance(vid, str) and bool(vid.strip())
                            and isinstance(voter, str) and bool(voter.strip())
                            and isinstance(opt, str) and bool(opt.strip())
                            and isinstance(vrt, str) and bool(_HEX64_RE.fullmatch(vrt))
                            and isinstance(vdig, str) and bool(_HEX64_RE.fullmatch(vdig))
                            and isinstance(vpub, str) and bool(_HEX64_RE.fullmatch(vpub))
                            and isinstance(vsig, str) and bool(_HEX128_RE.fullmatch(vsig))
                        ):
                            coverage = "invalid"
                            add_code("DELIVERY_CONSENSUS_VOTE_INVALID")
                            continue
                        if (
                            vid in seen_vids or voter in seen_voters or vdig.lower() in seen_vdigs
                            or vrt.lower() != rt_dig.lower()
                        ):
                            coverage = "invalid"
                            add_code("DELIVERY_CONSENSUS_VOTE_REPLAYED")
                            continue
                        seen_vids.add(vid)
                        seen_voters.add(voter)
                        seen_vdigs.add(vdig.lower())
                        if judge_id is not None and voter == judge_id:
                            coverage = "invalid"
                            add_code("DELIVERY_CONSENSUS_VOTE_INVALID")
                            continue
                        vote_signing = DELIVERY_VOTE_V1_1_DOMAIN_PREFIX + canonical_json({
                            "option": opt,
                            "round_tuple_digest": vrt,
                            "vote_id": vid,
                            "voter_principal_id": voter,
                        })
                        exp_vdig = _sha256_hex(vote_signing)
                        sig_ok = (
                            vdig.lower() == exp_vdig
                            and verify_ed25519_signature(bytes.fromhex(vpub.lower()), vote_signing.encode("utf-8"), decode_ed25519_signature(vsig))
                        )
                        if not sig_ok:
                            coverage = "invalid"
                            add_code("DELIVERY_CONSENSUS_VOTE_INVALID")
                            continue
                        if outcome == "decided" and opt == win_opt:
                            valid_winner_votes += 1
                    if outcome == "decided" and valid_winner_votes < quorum_req:
                        coverage = "invalid"
                        add_code("DELIVERY_VOTE_SUMMARY_UNVERIFIABLE")

        if "local_compositor_provenance" in record:
            comp = record.get("local_compositor_provenance")
            if not isinstance(comp, Mapping):
                coverage = "invalid"
                add_code("DELIVERY_COMPOSITOR_PROVENANCE_INVALID")
            else:
                if (err := _check_closed_keys(comp, _V1_1_ALLOWED_KEYS["compositor"], "local_compositor_provenance")):
                    return fail_invalid("DELIVERY_UNKNOWN_FIELD", err)
                d_att = comp.get("draft_attempts")
                rb = comp.get("target_verifier_rollbacks")
                fvt = comp.get("first_verified_token_ms")
                dgm = comp.get("draft_generation_ms")
                if (
                    not _is_nonneg_int(d_att) or not _is_nonneg_int(rb) or rb > d_att
                    or (fvt is not None and not _is_nonneg_num(fvt))
                    or (dgm is not None and not _is_nonneg_num(dgm))
                ):
                    return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "Local compositor numeric bounds violated.")
                engines = comp.get("engines")
                if isinstance(engines, list) and len(engines) > 32:
                    return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "local_compositor_provenance.engines exceeds 32 entries.")
                hw = comp.get("hardware_tuple")
                if isinstance(hw, Mapping):
                    if (err := _check_closed_keys(hw, _V1_1_ALLOWED_KEYS["hardware_tuple"], "hardware_tuple")):
                        return fail_invalid("DELIVERY_UNKNOWN_FIELD", err)
                engines_ok = isinstance(engines, list) and len(engines) > 0
                if engines_ok:
                    for eng in engines:
                        if not isinstance(eng, Mapping):
                            engines_ok = False
                            break
                        if (err := _check_closed_keys(eng, _V1_1_ALLOWED_KEYS["compositor_engine"], "compositor_engine")):
                            return fail_invalid("DELIVERY_UNKNOWN_FIELD", err)
                        if not (
                            isinstance(eng.get("engine_id"), str) and bool(eng["engine_id"].strip())
                            and isinstance(eng.get("model_id"), str) and bool(eng["model_id"].strip())
                            and eng.get("family") in _V1_1_ENGINE_FAMILIES
                            and eng.get("verified_enrollment") is True
                        ):
                            engines_ok = False
                            break
                hw_ok = (
                    isinstance(hw, Mapping)
                    and isinstance(hw.get("host_os"), str) and bool(hw["host_os"].strip())
                    and isinstance(hw.get("arch"), str) and bool(hw["arch"].strip())
                    and isinstance(hw.get("device_label"), str) and bool(hw["device_label"].strip())
                    and hw.get("unified_memory_counted_once") is True
                    and hw.get("no_universal_chip_claim") is True
                    and hw.get("gpu_vram_telemetry") in ("measured", "unavailable")
                )
                mode_ok = comp.get("gateway_mode") in ("loopback_only", "lan_authenticated")
                if (
                    not mode_ok
                    or not isinstance(comp.get("local_only_enforced"), bool)
                    or not isinstance(comp.get("tiered_routing_used"), bool)
                    or not engines_ok
                    or not hw_ok
                ):
                    coverage = "invalid"
                    add_code("DELIVERY_COMPOSITOR_PROVENANCE_INVALID")

    # 4. REPRODUCTION
    reproduction = "not_reproducible"
    input_digest = agreement.get("input_digest")
    has_input_digest = isinstance(input_digest, str) and bool(_HEX64_RE.match(input_digest))
    has_tree_digest = isinstance(tested_tree, str) and bool(_HEX64_RE.match(tested_tree))
    spec = envelope.get("reproduction_spec")
    spec = spec if isinstance(spec, Mapping) else {}
    listed = spec.get("reproducible_checks")
    artifacts = spec.get("artifact_digests")
    bound = (spec.get("input_digest") == input_digest and isinstance(spec.get("instructions"), str)
             and spec["instructions"].strip() and isinstance(artifacts, Mapping)
             and artifacts.get("tested_tree_sha256") == tested_tree
             and artifacts.get("reviewed_selection_digest") == reviewed_sel
             and isinstance(listed, list) and len(listed) == len(authoritative_passing)
             and all(c.get("check_id") in listed for c in authoritative_passing))
    if not bound or not has_input_digest or not has_tree_digest:
        add_code("DELIVERY_REPRODUCTION_SPEC_INVALID")
    if has_input_digest and has_tree_digest and authoritative_passing and not withheld_required and bound:
        reproduction = "reproducible"
        supplied_art = (reproduced_artifact_sha256 or "").strip().lower()
        if supplied_art or (reproduced_check_digests and len(reproduced_check_digests) > 0):
            mismatch = False
            if supplied_art and supplied_art != str(tested_tree).lower():
                mismatch = True
                add_code("DELIVERY_REPRODUCTION_MISMATCH")
                errors.append(
                    f"Reproduced artifact digest {supplied_art} does not match delivered tested_tree_sha256 {tested_tree}."
                )
            if reproduced_check_digests:
                for cid, exp_ev in reproduced_check_digests.items():
                    matched = next((c for c in authoritative_passing if c.get("check_id") == cid), None)
                    if not matched or str(matched.get("evidence_digest", "")).lower() != str(exp_ev).strip().lower():
                        mismatch = True
                        add_code("DELIVERY_REPRODUCTION_MISMATCH")
                        errors.append(f"Reproduced check evidence digest mismatch for {cid!r}.")
            reproduction = "reproduction_mismatch" if mismatch else ("verified_reproduced" if supplied_art else "reproducible")

    overall_acceptable = (
        integrity == "verified"
        and coverage == "complete"
        and freshness == "fresh"
        and reproduction not in ("reproduction_mismatch", "not_reproducible")
    )

    return {
        "overall_acceptable": overall_acceptable,
        "verdicts": {
            "integrity": integrity,
            "coverage": coverage,
            "freshness": freshness,
            "reproduction": reproduction,
        },
        "reason_codes": reason_codes,
        "errors": errors,
        "warnings": warnings,
        "requires_live_lookup": requires_live_lookup,
        "omissions": [dict(o) for o in omissions],
        "trusted_signer_id": trusted_signer_id,
        "record_sha256": claimed_record_sha if isinstance(claimed_record_sha, str) else None,
        "envelope_digest": claimed_env_digest if isinstance(claimed_env_digest, str) else None,
        "executed_bundled_code": False,
        "made_network_calls": False,
    }


def _read_regular_file_strictly(path_str: str, label: str) -> str:
    p = Path(path_str)
    st = os.lstat(p)
    if stat.S_ISLNK(st.st_mode):
        raise ValueError(f"SYMLINK_INPUT_FORBIDDEN: Refusing symlinked {label} {path_str!r}.")
    if not stat.S_ISREG(st.st_mode):
        raise ValueError(f"INVALID_FILE_TYPE: {label} {path_str!r} is not a regular file.")
    if st.st_nlink != 1:
        raise ValueError(f"HARDLINK_INPUT_FORBIDDEN: Refusing hardlinked {label} {path_str!r} (nlink={st.st_nlink}).")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(p, flags)
    with os.fdopen(fd, "rb") as stream:
        actual = os.fstat(fd)
        if (not stat.S_ISREG(actual.st_mode) or actual.st_nlink != 1 or not os.path.samestat(st, actual)
                or actual.st_size > 16 * 1024 * 1024):
            raise ValueError("INPUT_CHANGED_OR_TOO_LARGE")
        return stream.read().decode("utf-8")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m agent_os_bridge.delivery_record",
        description="Offline zero-dependency Delivery Record v1.0 verifier.",
    )
    parser.add_argument("envelope", help="Path to SignedDeliveryRecordEnvelope JSON file")
    parser.add_argument("--trusted-key", action="append", default=[], help="Path to pinned Ed25519 key file")
    parser.add_argument("--trusted-key-inline", action="append", default=[], help="Inline pinned Ed25519 key")
    parser.add_argument("--now", default=None, help="Override verification reference ISO-8601 UTC timestamp")
    parser.add_argument("--max-age-seconds", type=float, default=DELIVERY_DEFAULT_MAX_CHECK_AGE_SECONDS)
    parser.add_argument("--reproduced-artifact-sha256", default=None)
    parser.add_argument("--json", action="store_true", dest="as_json")
    ns = parser.parse_args(list(argv) if argv is not None else None)

    try:
        raw_env = _read_regular_file_strictly(ns.envelope, "delivery envelope")
        keys = [_read_regular_file_strictly(k, "trusted key").strip() for k in ns.trusted_key]
        keys.extend(k.strip() for k in ns.trusted_key_inline if k.strip())
        res = verify_delivery_record_cross_org_json(
            raw_env,
            trusted_public_keys=keys,
            now=ns.now,
            max_check_age_seconds=ns.max_age_seconds,
            reproduced_artifact_sha256=ns.reproduced_artifact_sha256,
        )
        if ns.as_json:
            print(json.dumps(res, indent=2))
        else:
            v = res["verdicts"]
            print(f"Delivery Record v1.0 Offline Verification (Python stdlib, 0 code executed, 0 network calls)")
            print(f"  Overall Acceptable: {'YES' if res['overall_acceptable'] else 'NO'}")
            print(f"  1. Integrity:       {v['integrity']}")
            print(f"  2. Coverage:        {v['coverage']}")
            print(f"  3. Freshness:       {v['freshness']}")
            print(f"  4. Reproduction:    {v['reproduction']}")
        return 0 if res["overall_acceptable"] else 1
    except Exception as exc:
        if ns.as_json:
            print(json.dumps({"overall_acceptable": False, "error": str(exc)}, indent=2))
        else:
            print(f"[delivery_record] ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
