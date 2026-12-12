# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""Open Protocol v1.2 Hybrid Post-Quantum Co-Signature verification helpers for Python.

Keeps core `agent-os-bridge` strictly zero-dependency (stdlib only), while supporting
pluggable NIST FIPS-204 (`ML-DSA-65`) and FIPS-205 (`SLH-DSA-SHA2-128s`) verifiers
(or optional `agent-os-bridge[pq]` backends such as `pqcrypto` / `oqs`).
"""

from __future__ import annotations

import base64
import hashlib
from typing import Any, Callable, Dict, Optional, Sequence

PQ_COSIGNATURE_DOMAIN_PREFIX = "agent-os-pq-cosig-v1:"
PQ_DELEGATION_DOMAIN_PREFIX = "agent-os-pq-delegation-v1:"
PQ_PACK_DOMAIN_PREFIX = "agent-os-pq-pack-v1:"
PQ_AUDIT_DOMAIN_PREFIX = "agent-os-pq-audit-v1:"
PQ_ID_HANDOFF_DOMAIN_PREFIX = "agent-os-pq-id-handoff-v1:"

PQ_ALGORITHM_FIPS = {
    "ML-DSA-65": "FIPS-204",
    "SLH-DSA-SHA2-128s": "FIPS-205",
}

PqVerifierCallable = Callable[[str, bytes, bytes, bytes], bool]


def _b64url_decode(raw: str) -> bytes:
    cleaned = raw.strip()
    pad = "=" * ((4 - len(cleaned) % 4) % 4)
    return base64.urlsafe_b64decode(cleaned + pad)


def compute_pq_public_key_sha256(public_key: bytes | str) -> str:
    """Computes lowercase SHA-256 hex digest of raw PQ public key bytes (or base64url string)."""
    raw = _b64url_decode(public_key) if isinstance(public_key, str) else bytes(public_key)
    return hashlib.sha256(raw).hexdigest()


def compute_pq_artifact_signing_bytes(domain_prefix: str, artifact_digest: str) -> bytes:
    """Computes canonical domain-separated UTF-8 bytes signed by NIST FIPS-204/205."""
    return f"{domain_prefix}{artifact_digest.strip().lower()}".encode("utf-8")


def verify_pq_cosignature_v12(
    expected_digest: str,
    expected_domain_prefix: str,
    envelope: Optional[Dict[str, Any]],
    *,
    require_pq: bool = False,
    trusted_pq_key_hashes: Optional[Sequence[str]] = None,
    pq_verifier: Optional[PqVerifierCallable] = None,
) -> Dict[str, Any]:
    """Fail-closed Open Protocol v1.2 PQ co-signature verifier."""
    if envelope is None:
        if require_pq:
            return {
                "valid": False,
                "has_pq": False,
                "pq_verified": False,
                "code": "PQ_DOWNGRADE_REJECTED",
                "reason": "Hybrid PQ co-signature required by policy but absent.",
            }
        return {"valid": True, "has_pq": False, "pq_verified": False}

    if not isinstance(envelope, dict):
        return {
            "valid": False,
            "has_pq": True,
            "pq_verified": False,
            "code": "PQ_COSIGNATURE_INVALID",
            "reason": "pq_cosignature must be a JSON object.",
        }

    domain_prefix = envelope.get("domainPrefix")
    if domain_prefix != expected_domain_prefix:
        return {
            "valid": False,
            "has_pq": True,
            "pq_verified": False,
            "code": "PQ_COSIGNATURE_INVALID",
            "reason": f"Unexpected domainPrefix {domain_prefix!r} (expected {expected_domain_prefix!r}).",
        }

    norm_expected = str(expected_digest or "").strip().lower()
    bound = str(envelope.get("classicalPayloadDigest") or "").strip().lower()
    if bound != norm_expected:
        return {
            "valid": False,
            "has_pq": True,
            "pq_verified": False,
            "code": "PQ_DIGEST_BINDING_MISMATCH",
            "reason": "classicalPayloadDigest does not match artifact digest.",
        }

    alg = str(envelope.get("algorithm") or "")
    fips = str(envelope.get("nistFips") or "")
    if alg not in PQ_ALGORITHM_FIPS or PQ_ALGORITHM_FIPS[alg] != fips:
        return {
            "valid": False,
            "has_pq": True,
            "pq_verified": False,
            "code": "PQ_COSIGNATURE_INVALID",
            "reason": f"Unsupported PQ algorithm/FIPS pair: {alg!r}/{fips!r}.",
        }

    try:
        pub_bytes = _b64url_decode(str(envelope.get("publicKeyBase64Url") or ""))
        sig_bytes = _b64url_decode(str(envelope.get("signatureBase64Url") or ""))
    except Exception:
        return {
            "valid": False,
            "has_pq": True,
            "pq_verified": False,
            "code": "PQ_COSIGNATURE_INVALID",
            "reason": "Malformed base64url publicKeyBase64Url or signatureBase64Url.",
        }

    if not pub_bytes or not sig_bytes:
        return {
            "valid": False,
            "has_pq": True,
            "pq_verified": False,
            "code": "PQ_COSIGNATURE_INVALID",
            "reason": "Empty PQ public key or signature bytes.",
        }

    key_hash = compute_pq_public_key_sha256(pub_bytes)
    if trusted_pq_key_hashes:
        allowed = {h.strip().lower() for h in trusted_pq_key_hashes if h and h.strip()}
        if key_hash not in allowed:
            return {
                "valid": False,
                "has_pq": True,
                "pq_verified": False,
                "pq_key_sha256": key_hash,
                "code": "UNTRUSTED_PQ_SIGNER",
                "reason": f"PQ signer key hash {key_hash[:16]}... is not pinned in trusted_pq_key_hashes.",
            }

    if pq_verifier is None:
        return {
            "valid": False,
            "has_pq": True,
            "pq_verified": False,
            "pq_key_sha256": key_hash,
            "code": "PQ_VERIFIER_UNAVAILABLE",
            "reason": f"No FIPS-204/205 pq_verifier configured for {alg}; install agent-os-bridge[pq] or supply pq_verifier.",
        }

    signing_bytes = compute_pq_artifact_signing_bytes(expected_domain_prefix, norm_expected)
    try:
        ok = bool(pq_verifier(alg, signing_bytes, sig_bytes, pub_bytes))
    except Exception as exc:
        return {
            "valid": False,
            "has_pq": True,
            "pq_verified": False,
            "pq_key_sha256": key_hash,
            "code": "PQ_COSIGNATURE_INVALID",
            "reason": str(exc),
        }

    if not ok:
        return {
            "valid": False,
            "has_pq": True,
            "pq_verified": False,
            "pq_key_sha256": key_hash,
            "code": "PQ_COSIGNATURE_INVALID",
            "reason": "PQ cryptographic signature verification returned False.",
        }

    return {
        "valid": True,
        "has_pq": True,
        "pq_verified": True,
        "pq_algorithm": alg,
        "pq_nist_fips": fips,
        "pq_key_sha256": key_hash,
    }
