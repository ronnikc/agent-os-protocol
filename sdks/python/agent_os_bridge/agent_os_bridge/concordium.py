# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""
Optional Concordium on-chain account verifier for `agent-os-bridge`.

Keeps the core `agent-os-bridge` package 100% zero-dependency stdlib while enabling
one-line fail-closed verification with Concordium as the cryptographic root of trust:

    from agent_os_bridge import LocalGovernanceBridge, ConcordiumAccountVerifier

    bridge = LocalGovernanceBridge(
        trusted_concordium_accounts=["3XSLuJcXg6xEua6iBPnWacc3iWh93yEDMCqX8FbE3RDSbEnT9P"],
        concordium_verifier=ConcordiumAccountVerifier.mainnet(),
    )

Native gRPC v2 `GetAccountInfo` lookup uses a minimal pure-Python protobuf wire codec
over the optional `grpcio` extra (`pip install "agent-os-bridge[concordium]"`).
Custom HTTP JSON resolvers (`from_http_resolver`) and injected fetchers
(`from_account_info_fetcher`) work with pure Python stdlib and zero extra packages.
"""

from __future__ import annotations

import hashlib
import json
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, Optional, Tuple

from .client import (
    AgentOsGovernanceClient,
    verify_pq_cosignature_envelope,
    verify_workload_identity,
)
from .ed25519 import verify_ed25519_signature

CONCORDIUM_MAINNET_GRPC_ENDPOINT = "grpc.mainnet.concordium.software:20000"
CONCORDIUM_TESTNET_GRPC_ENDPOINT = "grpc.testnet.concordium.com:20000"
_GET_ACCOUNT_INFO_GRPC_METHOD = "/concordium.v2.Queries/GetAccountInfo"

_B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
_B58_MAP = {ch: idx for idx, ch in enumerate(_B58_ALPHABET)}


def decode_concordium_account_address(address: str) -> bytes:
    """Decode and Base58Check-verify a Concordium account address into its raw 32 bytes."""
    raw_str = (address or "").strip()
    if not raw_str:
        raise ValueError("INVALID_CONCORDIUM_ACCOUNT_ADDRESS")

    num = 0
    for ch in raw_str:
        val = _B58_MAP.get(ch)
        if val is None:
            raise ValueError("INVALID_CONCORDIUM_ACCOUNT_ADDRESS")
        num = num * 58 + val

    leading_zeros = 0
    for ch in raw_str:
        if ch == "1":
            leading_zeros += 1
        else:
            break

    raw_bytes = b"" if num == 0 else num.to_bytes((num.bit_length() + 7) // 8, "big")
    decoded = (b"\x00" * leading_zeros) + raw_bytes
    if len(decoded) != 37:  # 1 version byte (0x01) + 32 address bytes + 4 checksum bytes
        raise ValueError("INVALID_CONCORDIUM_ACCOUNT_ADDRESS")

    payload, checksum = decoded[:-4], decoded[-4:]
    expected_checksum = hashlib.sha256(hashlib.sha256(payload).digest()).digest()[:4]
    if checksum != expected_checksum or payload[0] != 1:
        raise ValueError("INVALID_CONCORDIUM_ACCOUNT_ADDRESS")
    return payload[1:]


def encode_concordium_account_address(raw_32: bytes) -> str:
    """Encode 32 raw Concordium account address bytes into Base58Check format (version byte 1)."""
    if len(raw_32) != 32:
        raise ValueError("INVALID_CONCORDIUM_ACCOUNT_ADDRESS")
    payload = b"\x01" + raw_32
    checksum = hashlib.sha256(hashlib.sha256(payload).digest()).digest()[:4]
    full = payload + checksum

    leading_zeros = 0
    for b in full:
        if b == 0:
            leading_zeros += 1
        else:
            break

    num = int.from_bytes(full, "big")
    chars = []
    while num > 0:
        num, rem = divmod(num, 58)
        chars.append(_B58_ALPHABET[rem])
    return ("1" * leading_zeros) + "".join(reversed(chars))


def _read_varint(buf: bytes, pos: int) -> Tuple[int, int]:
    result = 0
    shift = 0
    while pos < len(buf):
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if (b & 0x80) == 0:
            return result, pos
        shift += 7
        if shift > 63:
            raise ValueError("PROTOBUF_VARINT_OVERFLOW")
    raise ValueError("PROTOBUF_TRUNCATED")


def _iter_proto_fields(buf: bytes):
    """Yield `(field_number, wire_type, value)` tuples from a protobuf wire-format message."""
    pos = 0
    end = len(buf)
    while pos < end:
        tag, pos = _read_varint(buf, pos)
        field_num = tag >> 3
        wire_type = tag & 0x07
        if wire_type == 0:  # varint
            val, pos = _read_varint(buf, pos)
            yield field_num, wire_type, val
        elif wire_type == 1:  # 64-bit
            if pos + 8 > end:
                raise ValueError("PROTOBUF_TRUNCATED")
            yield field_num, wire_type, buf[pos : pos + 8]
            pos += 8
        elif wire_type == 2:  # length-delimited
            length, pos = _read_varint(buf, pos)
            if pos + length > end:
                raise ValueError("PROTOBUF_TRUNCATED")
            yield field_num, wire_type, buf[pos : pos + length]
            pos += length
        elif wire_type == 5:  # 32-bit
            if pos + 4 > end:
                raise ValueError("PROTOBUF_TRUNCATED")
            yield field_num, wire_type, buf[pos : pos + 4]
            pos += 4
        else:
            raise ValueError(f"PROTOBUF_UNSUPPORTED_WIRE_TYPE:{wire_type}")


def encode_get_account_info_request(account_bytes_32: bytes) -> bytes:
    """Encode a Concordium v2 `AccountInfoRequest` at `LastFinal` in protobuf wire format."""
    if len(account_bytes_32) != 32:
        raise ValueError("INVALID_CONCORDIUM_ACCOUNT_ADDRESS")
    # field 1: BlockHashInput { last_final (field 2) = Empty {} } => 0x0a 0x02 0x12 0x00
    block_hash_field = b"\x0a\x02\x12\x00"
    # field 2: AccountIdentifierInput { address (field 1) = AccountAddress { value (field 1) = 32B } }
    account_id_field = b"\x12\x24\x0a\x22\x0a\x20" + account_bytes_32
    return block_hash_field + account_id_field


def _decode_uint32_wrapper(buf: bytes) -> int:
    for fnum, wtype, val in _iter_proto_fields(buf):
        if fnum == 1 and wtype == 0:
            return int(val)
    return 0


def _decode_account_verify_key(buf: bytes) -> Optional[str]:
    for fnum, wtype, val in _iter_proto_fields(buf):
        if fnum == 1 and wtype == 2 and len(val) == 32:
            return val.hex()
    return None


def _decode_credential_public_keys(buf: bytes) -> Dict[str, Any]:
    keys: Dict[str, Dict[str, str]] = {}
    threshold = 0
    for fnum, wtype, val in _iter_proto_fields(buf):
        if fnum == 1 and wtype == 2:
            # map<uint32, AccountVerifyKey> entry: key=1 (varint), value=2 (bytes)
            key_idx = 0
            verify_hex: Optional[str] = None
            for ef, ew, ev in _iter_proto_fields(val):
                if ef == 1 and ew == 0:
                    key_idx = int(ev)
                elif ef == 2 and ew == 2:
                    verify_hex = _decode_account_verify_key(ev)
            if verify_hex is not None:
                keys[str(key_idx)] = {"verifyKey": verify_hex}
        elif fnum == 2 and wtype == 2:
            threshold = _decode_uint32_wrapper(val)
    return {"threshold": threshold, "keys": keys}


def _decode_account_credential(buf: bytes) -> Optional[Dict[str, Any]]:
    # AccountCredential: oneof { InitialCredentialValues initial = 1; NormalCredentialValues normal = 2; }
    # Both InitialCredentialValues and NormalCredentialValues store CredentialPublicKeys at field 1.
    for fnum, wtype, val in _iter_proto_fields(buf):
        if fnum in (1, 2) and wtype == 2:
            for cf, cw, cv in _iter_proto_fields(val):
                if cf == 1 and cw == 2:
                    return _decode_credential_public_keys(cv)
    return None


def decode_account_info_protobuf(data: bytes) -> Dict[str, Any]:
    """Decode Concordium v2 `AccountInfo` protobuf bytes into a normalized account-info dict."""
    account_address: Optional[str] = None
    account_threshold = 0
    account_credentials: Dict[str, Any] = {}

    for fnum, wtype, val in _iter_proto_fields(data):
        if fnum == 4 and wtype == 2:
            # map<uint32, AccountCredential> creds entry
            cred_idx = 0
            cred_pub_keys: Optional[Dict[str, Any]] = None
            for ef, ew, ev in _iter_proto_fields(val):
                if ef == 1 and ew == 0:
                    cred_idx = int(ev)
                elif ef == 2 and ew == 2:
                    cred_pub_keys = _decode_account_credential(ev)
            if cred_pub_keys is not None:
                account_credentials[str(cred_idx)] = {
                    "value": {"contents": {"credentialPublicKeys": cred_pub_keys}}
                }
        elif fnum == 5 and wtype == 2:
            account_threshold = _decode_uint32_wrapper(val)
        elif fnum == 10 and wtype == 2:
            for af, aw, av in _iter_proto_fields(val):
                if af == 1 and aw == 2 and len(av) == 32:
                    account_address = encode_concordium_account_address(av)

    return {
        "accountAddress": account_address,
        "accountThreshold": account_threshold,
        "accountCredentials": account_credentials,
    }


def _extract_credential_keys_map(cred_entry: Any) -> Optional[Tuple[int, Dict[str, str]]]:
    """Extract `(threshold, {key_idx_str: ed25519_hex})` from either standard Concordium JSON or compact dict."""
    if not isinstance(cred_entry, dict):
        return None
    pub_keys_obj = (
        cred_entry.get("value", {}).get("contents", {}).get("credentialPublicKeys")
        if isinstance(cred_entry.get("value"), dict)
        else cred_entry.get("credentialPublicKeys") or cred_entry
    )
    if not isinstance(pub_keys_obj, dict):
        return None
    threshold = pub_keys_obj.get("threshold")
    raw_keys = pub_keys_obj.get("keys")
    if not isinstance(threshold, int) or threshold < 1 or not isinstance(raw_keys, dict):
        return None
    normalized: Dict[str, str] = {}
    for k_idx, k_val in raw_keys.items():
        if isinstance(k_val, str):
            normalized[str(k_idx)] = k_val.strip()
        elif isinstance(k_val, dict) and isinstance(k_val.get("verifyKey"), str):
            normalized[str(k_idx)] = k_val["verifyKey"].strip()
    return threshold, normalized


def _parse_account_signature_map(receipt: Dict[str, Any]) -> Optional[Dict[str, Dict[str, str]]]:
    meta = receipt.get("metadata")
    if isinstance(meta, dict) and isinstance(meta.get("account_signature"), dict):
        raw_map = meta["account_signature"]
    else:
        sig_str = receipt.get("signature")
        if not isinstance(sig_str, str) or not sig_str.strip():
            return None
        try:
            raw_map = json.loads(sig_str)
        except json.JSONDecodeError:
            return None
    if not isinstance(raw_map, dict) or not raw_map:
        return None
    out: Dict[str, Dict[str, str]] = {}
    for cred_idx, cred_sigs in raw_map.items():
        if not isinstance(cred_sigs, dict) or not cred_sigs:
            return None
        inner: Dict[str, str] = {}
        for key_idx, sig_hex in cred_sigs.items():
            if not isinstance(sig_hex, str) or not sig_hex.strip():
                return None
            inner[str(key_idx)] = sig_hex.strip()
        out[str(cred_idx)] = inner
    return out


def verify_concordium_account_signature(
    receipt: Any,
    account_info: Any,
    expected_terms_digest: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Cryptographically verify a `signer.scheme == "concordium-account"` DecisionReceipt v1
    against a Concordium `AccountInfo` snapshot using pure-Python RFC 8032 Ed25519 verification.
    """
    if not isinstance(receipt, dict):
        return {"valid": False, "code": "INVALID_DECISION_RECEIPT", "reason": "Receipt must be a JSON object."}
    payload = receipt.get("payload")
    if not isinstance(payload, dict):
        return {"valid": False, "code": "INVALID_DECISION_RECEIPT", "reason": "Receipt payload is missing."}
    if payload.get("version") != 1:
        return {"valid": False, "code": "UNSUPPORTED_RECEIPT_VERSION", "reason": "Receipt payload.version must be 1."}

    signer = receipt.get("signer")
    if not isinstance(signer, dict) or str(signer.get("scheme") or "").strip().lower() != "concordium-account":
        return {"valid": False, "code": "NOT_CONCORDIUM_ACCOUNT_RECEIPT", "reason": "Receipt scheme must be concordium-account."}

    signer_id = str(signer.get("id") or "").strip()
    try:
        signer_bytes = decode_concordium_account_address(signer_id)
    except ValueError:
        return {"valid": False, "code": "INVALID_CONCORDIUM_ACCOUNT_ADDRESS", "reason": "Invalid Concordium Base58 account address."}

    if not isinstance(account_info, dict):
        return {"valid": False, "code": "CONCORDIUM_ACCOUNT_NOT_FOUND", "reason": "On-chain Concordium account info not found."}

    info_addr = account_info.get("accountAddress")
    if isinstance(info_addr, str) and info_addr.strip():
        try:
            if decode_concordium_account_address(info_addr) != signer_bytes:
                return {"valid": False, "code": "ACCOUNT_INFO_ADDRESS_MISMATCH", "reason": "AccountInfo address does not match receipt signer."}
        except ValueError:
            return {"valid": False, "code": "ACCOUNT_INFO_ADDRESS_MISMATCH", "reason": "AccountInfo address is malformed."}

    required_fields = ("request_id", "lobby_id", "decision", "agent_id", "terms_digest", "decided_by", "decided_at")
    for field in required_fields:
        val = payload.get(field)
        if not isinstance(val, str) or not val.strip():
            return {"valid": False, "code": "INVALID_DECISION_RECEIPT", "reason": f"Receipt payload.{field} is required."}

    if expected_terms_digest is not None:
        if str(payload["terms_digest"]).lower() != str(expected_terms_digest).lower():
            return {"valid": False, "code": "TERMS_DIGEST_MISMATCH", "reason": "DecisionReceipt terms_digest mismatch."}

    canonical_bytes = AgentOsGovernanceClient.canonical_receipt_bytes(payload)
    computed_digest = hashlib.sha256(canonical_bytes).hexdigest()
    actual_digest = receipt.get("payload_digest")
    if not isinstance(actual_digest, str) or actual_digest.lower() != computed_digest:
        return {"valid": False, "code": "PAYLOAD_DIGEST_MISMATCH", "reason": "DecisionReceipt payload_digest mismatch."}

    sig_map = _parse_account_signature_map(receipt)
    if sig_map is None:
        return {"valid": False, "code": "INVALID_CONCORDIUM_SIGNATURE_MAP", "reason": "Malformed Concordium account signature map."}

    account_threshold = account_info.get("accountThreshold")
    account_creds = account_info.get("accountCredentials")
    if (
        not isinstance(account_threshold, int)
        or account_threshold < 1
        or len(sig_map) < account_threshold
        or not isinstance(account_creds, dict)
    ):
        return {"valid": False, "code": "INVALID_CONCORDIUM_SIGNATURE", "reason": "Concordium account signature threshold not met."}

    for cred_idx, cred_sigs in sig_map.items():
        cred_entry = account_creds.get(cred_idx)
        parsed_cred = _extract_credential_keys_map(cred_entry)
        if parsed_cred is None:
            return {"valid": False, "code": "INVALID_CONCORDIUM_SIGNATURE", "reason": f"Unknown Concordium credential index: {cred_idx}."}
        cred_threshold, pub_keys = parsed_cred
        if len(cred_sigs) < cred_threshold:
            return {"valid": False, "code": "INVALID_CONCORDIUM_SIGNATURE", "reason": f"Credential {cred_idx} signature threshold not met."}
        for key_idx, sig_hex in cred_sigs.items():
            pub_hex = pub_keys.get(key_idx)
            if not pub_hex:
                return {"valid": False, "code": "INVALID_CONCORDIUM_SIGNATURE", "reason": f"Unknown key index {key_idx} on credential {cred_idx}."}
            try:
                pub_bytes = bytes.fromhex(pub_hex)
                sig_bytes = bytes.fromhex(sig_hex)
            except ValueError:
                return {"valid": False, "code": "INVALID_CONCORDIUM_SIGNATURE", "reason": "Invalid hex key or signature."}
            if len(pub_bytes) != 32 or len(sig_bytes) != 64:
                return {"valid": False, "code": "INVALID_CONCORDIUM_SIGNATURE", "reason": "Invalid Ed25519 key or signature length."}
            if not verify_ed25519_signature(pub_bytes, canonical_bytes, sig_bytes):
                return {"valid": False, "code": "INVALID_CONCORDIUM_SIGNATURE", "reason": "Concordium account Ed25519 signature verification failed."}

    wag = receipt.get("workload_identity")
    if wag is not None:
        wag_res = verify_workload_identity(wag)
        if not wag_res["valid"]:
            return wag_res

    pq = receipt.get("pq_cosignature")
    if pq is not None:
        pq_res = verify_pq_cosignature_envelope(computed_digest, pq, require_crypto_verifier=True)
        if not pq_res["valid"]:
            return pq_res

    return {
        "valid": True,
        "scheme": "concordium-account",
        "signer_id": signer_id,
        "payload_digest": computed_digest,
    }


def _validate_http_resolver_url(base_url: str) -> str:
    parsed = urllib.parse.urlparse(base_url.strip())
    if parsed.scheme == "https":
        if not parsed.netloc:
            raise ValueError("INVALID_RESOLVER_URL")
        return base_url.strip().rstrip("/")
    if parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "localhost", "::1"):
        return base_url.strip().rstrip("/")
    raise ValueError("CONCORDIUM_HTTP_RESOLVER_REQUIRES_HTTPS")


class ConcordiumAccountVerifier:
    """
    Callable Concordium on-chain account verifier pluggable into `LocalGovernanceBridge`:

        bridge = LocalGovernanceBridge(
            trusted_concordium_accounts=["3XSL..."],
            concordium_verifier=ConcordiumAccountVerifier.mainnet(),
        )
    """

    def __init__(self, fetcher: Callable[[str], Optional[Dict[str, Any]]]) -> None:
        self._fetcher = fetcher

    @classmethod
    def from_account_info_fetcher(
        cls,
        fetcher: Callable[[str], Optional[Dict[str, Any]]],
    ) -> "ConcordiumAccountVerifier":
        """Build a verifier from a custom callable `(account_base58) -> account_info_dict | None`."""
        return cls(fetcher)

    @classmethod
    def from_http_resolver(
        cls,
        base_url: str,
        *,
        timeout_seconds: float = 10.0,
    ) -> "ConcordiumAccountVerifier":
        """
        Build a zero-dependency verifier backed by an HTTPS JSON account-info gateway
        serving `GET <base_url>/<account_base58>` (loopback HTTP allowed for local dev).
        """
        clean_base = _validate_http_resolver_url(base_url)

        def _fetch(account_base58: str) -> Optional[Dict[str, Any]]:
            decode_concordium_account_address(account_base58)
            url = f"{clean_base}/{urllib.parse.quote(account_base58, safe='')}"
            req = urllib.request.Request(url, headers={"Accept": "application/json"}, method="GET")
            try:
                with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
                    if resp.status < 200 or resp.status >= 300:
                        return None
                    raw = resp.read().decode("utf-8")
                    data = json.loads(raw)
                    return data if isinstance(data, dict) else None
            except (urllib.error.URLError, json.JSONDecodeError, OSError):
                return None

        return cls(_fetch)

    @classmethod
    def from_grpc(
        cls,
        endpoint: str,
        *,
        use_tls: bool = True,
        timeout_seconds: float = 10.0,
    ) -> "ConcordiumAccountVerifier":
        """
        Build a native Concordium gRPC v2 verifier using the optional `grpcio` extra
        (`pip install "agent-os-bridge[concordium]"`).
        """
        target = endpoint.strip()
        if not target:
            raise ValueError("CONCORDIUM_NODE_ADDRESS_REQUIRED")

        def _fetch(account_base58: str) -> Optional[Dict[str, Any]]:
            try:
                import grpc  # type: ignore[import-not-found]
            except ImportError as exc:
                raise RuntimeError(
                    'CONCORDIUM_GRPC_EXTRA_MISSING: install optional gRPC support with `pip install "agent-os-bridge[concordium]"`.'
                ) from exc

            raw_addr = decode_concordium_account_address(account_base58)
            req_bytes = encode_get_account_info_request(raw_addr)
            channel = (
                grpc.secure_channel(target, grpc.ssl_channel_credentials())
                if use_tls
                else grpc.insecure_channel(target)
            )
            try:
                rpc = channel.unary_unary(
                    _GET_ACCOUNT_INFO_GRPC_METHOD,
                    request_serializer=lambda b: b,
                    response_deserializer=lambda b: b,
                )
                resp_bytes = rpc(req_bytes, timeout=timeout_seconds)
                return decode_account_info_protobuf(resp_bytes)
            except Exception:
                return None
            finally:
                channel.close()

        return cls(_fetch)

    @classmethod
    def mainnet(cls, *, timeout_seconds: float = 10.0) -> "ConcordiumAccountVerifier":
        """One-line verifier targeting Concordium's public Mainnet gRPC v2 node over TLS."""
        return cls.from_grpc(CONCORDIUM_MAINNET_GRPC_ENDPOINT, use_tls=True, timeout_seconds=timeout_seconds)

    @classmethod
    def testnet(cls, *, timeout_seconds: float = 10.0) -> "ConcordiumAccountVerifier":
        """One-line verifier targeting Concordium's public Testnet gRPC v2 node over TLS."""
        return cls.from_grpc(CONCORDIUM_TESTNET_GRPC_ENDPOINT, use_tls=True, timeout_seconds=timeout_seconds)

    def __call__(self, receipt: Dict[str, Any], expected_terms_digest: str) -> Dict[str, Any]:
        signer = receipt.get("signer") if isinstance(receipt, dict) else None
        signer_id = str((signer or {}).get("id") or "").strip()
        if not signer_id:
            return {"valid": False, "code": "INVALID_CONCORDIUM_ACCOUNT_ADDRESS", "reason": "Missing Concordium account address."}
        try:
            decode_concordium_account_address(signer_id)
        except ValueError:
            return {"valid": False, "code": "INVALID_CONCORDIUM_ACCOUNT_ADDRESS", "reason": "Invalid Concordium account address."}

        try:
            info = self._fetcher(signer_id)
        except RuntimeError as exc:
            return {"valid": False, "code": "CONCORDIUM_VERIFIER_UNAVAILABLE", "reason": str(exc)}
        except Exception as exc:
            return {"valid": False, "code": "CONCORDIUM_ACCOUNT_LOOKUP_FAILED", "reason": str(exc)}

        if info is None:
            return {"valid": False, "code": "CONCORDIUM_ACCOUNT_NOT_FOUND", "reason": f"Could not resolve on-chain Concordium account {signer_id}."}

        return verify_concordium_account_signature(
            receipt,
            info,
            expected_terms_digest=expected_terms_digest,
        )
