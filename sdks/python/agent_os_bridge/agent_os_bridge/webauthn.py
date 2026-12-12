# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""Zero-dependency Python WebAuthn/FIDO2 DecisionReceipt envelope verifier (Open Protocol v2.0)."""

from __future__ import annotations

import base64
import hashlib
import json
import struct
from typing import Any, Callable, Dict, Optional, Tuple


def _b64url_decode(val: str) -> bytes:
    pad = "=" * ((4 - len(val) % 4) % 4)
    return base64.urlsafe_b64decode(val + pad)


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def verify_webauthn_fido2_envelope(
    receipt: Dict[str, Any],
    expected_rp_id: str,
    *,
    require_user_verification: bool = True,
    previous_sign_count: Optional[int] = None,
    es256_verify_fn: Optional[Callable[[bytes, bytes, str], bool]] = None,
) -> Tuple[bool, Optional[str], int]:
    """Verify WebAuthn/FIDO2 authenticatorData, RP-ID, UP/UV flags, signCount, challenge, and optional ES256 sig."""
    signer = receipt.get("signer") or {}
    if signer.get("scheme") != "webauthn-fido2-es256":
        return False, "WEBAUTHN_SIGNATURE_INVALID", 0

    assertion = receipt.get("assertion") or {}
    try:
        auth_data = _b64url_decode(str(assertion.get("authenticatorDataBase64Url", "")))
        client_data_raw = _b64url_decode(str(assertion.get("clientDataJsonBase64Url", "")))
        sig_bytes = _b64url_decode(str(assertion.get("signatureBase64Url", "")))
    except Exception:
        return False, "WEBAUTHN_SIGNATURE_INVALID", 0

    if len(auth_data) < 37:
        return False, "WEBAUTHN_SIGNATURE_INVALID", 0

    if auth_data[:32] != hashlib.sha256(expected_rp_id.encode("utf-8")).digest():
        return False, "WEBAUTHN_RP_ID_MISMATCH", 0

    flags = auth_data[32]
    user_present = (flags & 0x01) != 0
    user_verified = (flags & 0x04) != 0
    sign_count = struct.unpack(">I", auth_data[33:37])[0]

    if not user_present:
        return False, "WEBAUTHN_UP_REQUIRED", sign_count
    if require_user_verification and not user_verified:
        return False, "WEBAUTHN_UV_REQUIRED", sign_count
    if previous_sign_count is not None and sign_count <= previous_sign_count:
        return False, "WEBAUTHN_SIGN_COUNT_ROLLBACK", sign_count

    try:
        client_data = json.loads(client_data_raw.decode("utf-8"))
    except Exception:
        return False, "WEBAUTHN_SIGNATURE_INVALID", sign_count

    if client_data.get("type") != "webauthn.get":
        return False, "WEBAUTHN_CHALLENGE_MISMATCH", sign_count

    payload_digest = str(receipt.get("payload_digest", ""))
    expected_challenge = _b64url_encode(hashlib.sha256(payload_digest.encode("utf-8")).digest())
    if client_data.get("challenge") != expected_challenge:
        return False, "WEBAUTHN_CHALLENGE_MISMATCH", sign_count

    if es256_verify_fn is not None:
        signed_input = auth_data + hashlib.sha256(client_data_raw).digest()
        if not es256_verify_fn(signed_input, sig_bytes, str(signer.get("publicKeyPem", ""))):
            return False, "WEBAUTHN_SIGNATURE_INVALID", sign_count

    return True, None, sign_count
