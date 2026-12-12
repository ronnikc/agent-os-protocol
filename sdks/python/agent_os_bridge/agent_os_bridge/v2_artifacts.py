# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital
"""Zero-dependency Python stdlib verifiers for Open Protocol v2.0
AgentPassport v2 and ExecutionAttestation v1.2 (Phase 30 / AO-30F)."""

from __future__ import annotations

import hashlib
from typing import Any, Mapping, Sequence

from .client import canonical_json
from .ed25519 import (
    decode_ed25519_public_key,
    decode_ed25519_signature,
    verify_ed25519_signature,
)

AGENT_PASSPORT_V2_DOMAIN_PREFIX = "agent-os-passport-v2:"
EXECUTION_ATTESTATION_DOMAIN_PREFIX = "agent-os-execution-attestation-v1:"


def _is_pem_pinned(pem_text: str, trusted_pems: Sequence[str]) -> bool:
    norm = pem_text.strip()
    return any(t.strip() == norm for t in trusted_pems)


def verify_agent_passport_v2(
    passport: Mapping[str, Any],
    trusted_issuer_pems: Sequence[str],
) -> tuple[bool, str]:
    """Fail-closed verifier for Open Protocol v2.0 `agent-os-passport/v2`."""
    if not trusted_issuer_pems:
        return False, "NO_TRUSTED_SIGNERS_CONFIGURED"
    payload = passport.get("payload")
    if not isinstance(payload, Mapping):
        return False, "PASSPORT_PAYLOAD_MISSING"
    if payload.get("schema") != "agent-os-passport/v2":
        return False, "UNSUPPORTED_PASSPORT_SCHEMA"

    canon = canonical_json(payload)
    recomputed = hashlib.sha256(
        (AGENT_PASSPORT_V2_DOMAIN_PREFIX + canon).encode("utf-8")
    ).hexdigest()
    claimed = str(passport.get("passportDigest", "")).strip().lower()
    if claimed != recomputed:
        return False, "PASSPORT_DIGEST_MISMATCH"

    issuer_pem = str(passport.get("issuerPublicKeyPem", ""))
    if not _is_pem_pinned(issuer_pem, trusted_issuer_pems):
        return False, "PASSPORT_UNTRUSTED_ISSUER"

    try:
        pub_bytes = decode_ed25519_public_key(issuer_pem)
        sig_bytes = decode_ed25519_signature(str(passport.get("signatureBase64Url", "")))
    except Exception:
        return False, "PASSPORT_SIGNATURE_INVALID"

    signing_bytes = (AGENT_PASSPORT_V2_DOMAIN_PREFIX + recomputed).encode("utf-8")
    if not verify_ed25519_signature(pub_bytes, signing_bytes, sig_bytes):
        return False, "PASSPORT_SIGNATURE_INVALID"
    return True, recomputed


def verify_execution_attestation_v12(
    attestation: Mapping[str, Any],
    trusted_signer_pems: Sequence[str],
) -> tuple[bool, str]:
    """Fail-closed verifier for Open Protocol v1.2/v2.0 `agent-os-execution-attestation/v1.2`."""
    if not trusted_signer_pems:
        return False, "NO_TRUSTED_SIGNERS_CONFIGURED"
    payload = attestation.get("payload")
    if not isinstance(payload, Mapping):
        return False, "ATTESTATION_PAYLOAD_MISSING"
    if payload.get("schema") != "agent-os-execution-attestation/v1.2":
        return False, "UNSUPPORTED_ATTESTATION_SCHEMA"

    canon = canonical_json(payload)
    signing_input = EXECUTION_ATTESTATION_DOMAIN_PREFIX + canon
    recomputed = hashlib.sha256(signing_input.encode("utf-8")).hexdigest()
    claimed = str(attestation.get("payload_digest", "")).strip().lower()
    if claimed != recomputed:
        return False, "ATTESTATION_DIGEST_MISMATCH"

    signer = attestation.get("signer")
    if not isinstance(signer, Mapping) or signer.get("scheme") != "ed25519":
        return False, "UNSUPPORTED_ATTESTATION_SCHEME"

    pub_pem = str(signer.get("public_key", ""))
    if not _is_pem_pinned(pub_pem, trusted_signer_pems):
        return False, "ATTESTATION_UNTRUSTED_SIGNER"

    try:
        pub_bytes = decode_ed25519_public_key(pub_pem)
        sig_bytes = decode_ed25519_signature(str(attestation.get("signature", "")))
    except Exception:
        return False, "ATTESTATION_SIGNATURE_INVALID"

    if not verify_ed25519_signature(pub_bytes, signing_input.encode("utf-8"), sig_bytes):
        return False, "ATTESTATION_SIGNATURE_INVALID"
    return True, recomputed
