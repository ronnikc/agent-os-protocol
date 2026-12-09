# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""
Pure Python standard-library RFC 8032 Ed25519 signature verification.

Zero third-party pip dependencies: uses Python's built-in arbitrary-precision
integers and `hashlib.sha512` to verify Ed25519 DecisionReceipts offline.
"""

from __future__ import annotations

import base64
import hashlib
import re
from typing import Optional, Tuple

# Curve25519 / Edwards25519 constants (RFC 8032 Section 5.1)
_P = (1 << 255) - 19
_L = (1 << 252) + 27742317777372353535851937790883648493
_D = (-121665 * pow(121666, _P - 2, _P)) % _P
_I = pow(2, (_P - 1) // 4, _P)  # sqrt(-1) mod p

# Standard Ed25519 SPKI DER header (12 bytes):
# SEQUENCE { SEQUENCE { OID 1.3.101.112 (id-Ed25519) }, BIT STRING (32 bytes) }
_ED25519_SPKI_PREFIX = bytes.fromhex("302a300506032b6570032100")

_Point = Tuple[int, int, int, int]  # Extended homogeneous coordinates (X, Y, Z, T)


def _xrecover(y: int) -> Optional[int]:
    """Recover x >= 0 such that -x^2 + y^2 = 1 + d*x^2*y^2 (mod p), or None if no root."""
    y2 = (y * y) % _P
    u = (y2 - 1) % _P
    v = (_D * y2 + 1) % _P
    if v == 0:
        return None
    v3 = (v * v * v) % _P
    v7 = (v3 * v3 * v) % _P
    x = (u * v3 * pow((u * v7) % _P, (_P - 5) // 8, _P)) % _P
    check = (v * x * x) % _P
    if check == u:
        return x
    if check == (-u) % _P:
        return (x * _I) % _P
    return None


def _point_add(p1: _Point, p2: _Point) -> _Point:
    x1, y1, z1, t1 = p1
    x2, y2, z2, t2 = p2
    a = ((y1 - x1) * (y2 - x2)) % _P
    b = ((y1 + x1) * (y2 + x2)) % _P
    c = (2 * _D * t1 * t2) % _P
    d = (2 * z1 * z2) % _P
    e = (b - a) % _P
    f = (d - c) % _P
    g = (d + c) % _P
    h = (b + a) % _P
    return ((e * f) % _P, (g * h) % _P, (f * g) % _P, (e * h) % _P)


def _point_mul(scalar: int, point: _Point) -> _Point:
    acc: _Point = (0, 1, 1, 0)  # Identity element (0, 1)
    addend = point
    s = scalar
    while s > 0:
        if s & 1:
            acc = _point_add(acc, addend)
        addend = _point_add(addend, addend)
        s >>= 1
    return acc


def _point_equal(p1: _Point, p2: _Point) -> bool:
    x1, y1, z1, _ = p1
    x2, y2, z2, _ = p2
    return ((x1 * z2 - x2 * z1) % _P == 0) and ((y1 * z2 - y2 * z1) % _P == 0)


def _point_decode(encoded: bytes) -> Optional[_Point]:
    """Decode a 32-byte RFC 8032 compressed Edwards25519 point (canonical y < p)."""
    if len(encoded) != 32:
        return None
    y = int.from_bytes(encoded, "little")
    sign = (y >> 255) & 1
    y &= (1 << 255) - 1
    if y >= _P:
        return None
    x = _xrecover(y)
    if x is None:
        return None
    if x == 0 and sign == 1:
        return None
    if (x & 1) != sign:
        x = _P - x
    return (x, y, 1, (x * y) % _P)


def _build_base_point() -> _Point:
    by = (4 * pow(5, _P - 2, _P)) % _P
    bx = _xrecover(by)
    assert bx is not None
    if bx & 1:
        bx = _P - bx
    return (bx, by, 1, (bx * by) % _P)


_BASE_POINT: _Point = _build_base_point()


def decode_ed25519_public_key(raw: str) -> bytes:
    """Decode an Ed25519 public key from SPKI PEM, 64-char hex, or base64/base64url to 32 raw bytes."""
    text = (raw or "").strip()
    if not text:
        raise ValueError("MISSING_PUBLIC_KEY")

    if "BEGIN PUBLIC KEY" in text:
        b64_body = "".join(
            line.strip()
            for line in text.splitlines()
            if line.strip() and not line.strip().startswith("-----")
        )
        der = base64.b64decode(b64_body)
        if len(der) == 44 and der.startswith(_ED25519_SPKI_PREFIX):
            return der[12:]
        raise ValueError("INVALID_ED25519_SPKI_PEM")

    if re.fullmatch(r"[0-9a-fA-F]{64}", text):
        return bytes.fromhex(text)

    padded = text + ("=" * ((4 - len(text) % 4) % 4))
    for decoder in (base64.urlsafe_b64decode, base64.b64decode):
        try:
            decoded = decoder(padded)
            if len(decoded) == 32:
                return decoded
            if len(decoded) == 44 and decoded.startswith(_ED25519_SPKI_PREFIX):
                return decoded[12:]
        except Exception:
            continue

    raise ValueError("INVALID_ED25519_PUBLIC_KEY_FORMAT")


def decode_ed25519_signature(sig: str) -> bytes:
    """Decode a 64-byte Ed25519 signature from hex, base64url, or standard base64."""
    text = (sig or "").strip()
    if not text:
        raise ValueError("MISSING_SIGNATURE")

    if re.fullmatch(r"[0-9a-fA-F]{128}", text):
        return bytes.fromhex(text)

    padded = text + ("=" * ((4 - len(text) % 4) % 4))
    for decoder in (base64.urlsafe_b64decode, base64.b64decode):
        try:
            decoded = decoder(padded)
            if len(decoded) == 64:
                return decoded
        except Exception:
            continue

    raise ValueError("INVALID_ED25519_SIGNATURE_FORMAT")


def verify_ed25519_signature(public_key_bytes: bytes, message: bytes, signature_bytes: bytes) -> bool:
    """Verify an RFC 8032 Ed25519 signature using cofactor-safe equation [8][S]B == [8]R + [8][k]A."""
    if len(public_key_bytes) != 32 or len(signature_bytes) != 64:
        return False

    a_point = _point_decode(public_key_bytes)
    if a_point is None:
        return False

    r_bytes = signature_bytes[:32]
    s_bytes = signature_bytes[32:]
    r_point = _point_decode(r_bytes)
    if r_point is None:
        return False

    s = int.from_bytes(s_bytes, "little")
    if s >= _L:
        return False

    k = int.from_bytes(hashlib.sha512(r_bytes + public_key_bytes + message).digest(), "little") % _L
    lhs = _point_mul((8 * s) % _L, _BASE_POINT)
    rhs = _point_add(_point_mul(8, r_point), _point_mul((8 * k) % _L, a_point))
    return _point_equal(lhs, rhs)
