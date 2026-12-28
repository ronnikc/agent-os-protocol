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
DELIVERY_RECORD_DOMAIN_PREFIX = "agent-os-delivery-record-v1:"
DELIVERY_RECORD_ENVELOPE_SCHEMA = "agent-os/delivery-record-envelope/v1"
DELIVERY_RECORD_ENVELOPE_DOMAIN_PREFIX = "agent-os-delivery-record-envelope-v1:"
DELIVERY_DEFAULT_MAX_CHECK_AGE_SECONDS = 86_400
DELIVERY_CLOCK_SKEW_SECONDS = 300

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


def compute_delivery_record_digest(record: Mapping[str, Any]) -> str:
    body = {k: v for k, v in record.items() if k != "record_sha256"}
    return _sha256_hex(DELIVERY_RECORD_DOMAIN_PREFIX + canonical_json(body))


def _build_envelope_signing_input(envelope: Mapping[str, Any]) -> str:
    body = {
        "envelope_schema": DELIVERY_RECORD_ENVELOPE_SCHEMA,
        "record": envelope.get("record"),
        "redaction_manifest": envelope.get("redaction_manifest", None),
        "reproduction_spec": envelope.get("reproduction_spec", None),
    }
    return DELIVERY_RECORD_ENVELOPE_DOMAIN_PREFIX + canonical_json(body)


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
    if not isinstance(envelope, Mapping):
        return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Delivery envelope must be a JSON object.")
    if envelope.get("envelope_schema") != DELIVERY_RECORD_ENVELOPE_SCHEMA:
        return fail_invalid(
            "DELIVERY_INVALID_ENVELOPE",
            f"Unsupported envelope_schema {envelope.get('envelope_schema')!r}; expected {DELIVERY_RECORD_ENVELOPE_SCHEMA!r}.",
        )
    record = envelope.get("record")
    if not isinstance(record, Mapping) or record.get("schema_version") != DELIVERY_RECORD_SCHEMA_VERSION:
        return fail_invalid(
            "DELIVERY_INVALID_ENVELOPE",
            f"Unsupported or missing record.schema_version; expected {DELIVERY_RECORD_SCHEMA_VERSION!r}.",
        )

    redaction_manifest = envelope.get("redaction_manifest")
    raw_omissions = (
        redaction_manifest.get("omissions")
        if isinstance(redaction_manifest, Mapping) and isinstance(redaction_manifest.get("omissions"), list)
        else []
    )
    omissions = [o for o in raw_omissions if isinstance(o, Mapping)]

    if redaction_manifest is not None:
        if (not isinstance(redaction_manifest, Mapping)
                or redaction_manifest.get("redaction_schema") != "agent-os/delivery-redaction-manifest/v1"
                or not all(isinstance(redaction_manifest.get(k), str) and redaction_manifest[k].strip()
                           for k in ("exported_by", "recipient_scope", "exported_at"))
                or not _HEX64_RE.fullmatch(str(redaction_manifest.get("source_record_sha256") or ""))
                or not omissions or len(omissions) != len(raw_omissions)
                or any(not isinstance(o.get("is_required_evidence"), bool)
                       or not _HEX64_RE.fullmatch(str(o.get("omitted_sha256") or ""))
                       or not all(isinstance(o.get(k), str) and o[k].strip() for k in ("field_path", "reason"))
                       for o in omissions)):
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
    expected_record_sha = compute_delivery_record_digest(record)
    if not isinstance(claimed_record_sha, str) or claimed_record_sha != expected_record_sha:
        integrity = "tampered"
        add_code("DELIVERY_RECORD_TAMPERED")
        errors.append("record.record_sha256 does not match canonical record bytes.")

    signing_input = _build_envelope_signing_input(envelope)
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
        parsed = json.loads(raw_env)
        keys = [_read_regular_file_strictly(k, "trusted key").strip() for k in ns.trusted_key]
        keys.extend(k.strip() for k in ns.trusted_key_inline if k.strip())
        res = verify_delivery_record_cross_org(
            parsed,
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
