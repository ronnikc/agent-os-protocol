# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""
Zero-dependency Python 3.10+ Governance Bridge client for Agent OS Protocol.

Supports two modes:
  1. Zero-server in-process mode (`LocalGovernanceBridge` / `AgentOsGovernanceClient(base_url=None)`):
     - Computes Open Protocol v1.0 canonical `terms_digest` & `payload_digest`
     - Cryptographically verifies Ed25519 `DecisionReceipt` v1 signatures offline using
       pure Python stdlib RFC 8032 verification (zero third-party pip dependencies!)
     - Optional `trusted_public_keys` pinning & optional `cryptography` support for ES256 receipts
     - Enforces in-process `max_spend_usd` caps and records typed refusal ledgers
     - Exports tamper-evident offline JSON audit bundles with SHA-256 verification
  2. Remote / Hosted Lobby mode (`AgentOsGovernanceClient(base_url="https://lobby.agent-os-protocol.com")`):
     - Calls Agent OS Panel / Lobby HTTP routes using Python stdlib `urllib.request`
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import re
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence

from .ed25519 import (
    decode_ed25519_public_key,
    decode_ed25519_signature,
    verify_ed25519_signature,
)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def canonical_json(value: Any) -> str:
    """Deterministic JSON serialization matching Open Protocol v1.0 canonical JSON."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _decode_es256_signature_bytes(sig: str) -> bytes:
    text = (sig or "").strip()
    if not text:
        raise ValueError("MISSING_SIGNATURE")
    padded = text + ("=" * ((4 - len(text) % 4) % 4))
    for decoder in (base64.urlsafe_b64decode, base64.b64decode):
        try:
            raw = decoder(padded)
            if raw:
                return raw
        except Exception:
            continue
    raise ValueError("INVALID_ES256_SIGNATURE_FORMAT")


def _verify_es256_optional(public_key_pem: str, message: bytes, signature_str: str) -> Tuple_Bool_Str:
    """Verify an ES256 (ECDSA P-256 + SHA-256) receipt when optional `cryptography` is installed."""
    try:
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import ec
        from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
    except ImportError:
        return (False, "ES256_VERIFIER_UNAVAILABLE")

    try:
        pub = serialization.load_pem_public_key(public_key_pem.encode("utf-8"))
        if not isinstance(pub, ec.EllipticCurvePublicKey):
            return (False, "INVALID_ES256_PUBLIC_KEY")
        raw_sig = _decode_es256_signature_bytes(signature_str)
        # Accept either IEEE P1363 raw 64-byte (r||s) or ASN.1 DER signatures
        if len(raw_sig) == 64:
            r = int.from_bytes(raw_sig[:32], "big")
            s = int.from_bytes(raw_sig[32:], "big")
            der_sig = encode_dss_signature(r, s)
        else:
            der_sig = raw_sig
        pub.verify(der_sig, message, ec.ECDSA(hashes.SHA256()))
        return (True, "")
    except Exception:
        return (False, "INVALID_RECEIPT_SIGNATURE")


Tuple_Bool_Str = tuple[bool, str]


@dataclass(frozen=True)
class BridgeResponse:
    ok: bool
    status: int
    data: Dict[str, Any]
    error: Optional[str] = None


def verify_decision_receipt(
    receipt: Any,
    expected_terms_digest: Optional[str] = None,
    trusted_public_keys: Optional[Sequence[str]] = None,
    *,
    require_trusted_signer: bool = False,
) -> Dict[str, Any]:
    """
    Cryptographically verify an Open Protocol v1.0/v1.1 DecisionReceipt offline.

    - Enforces `payload.version == 1`, `payload.terms_digest`, and canonical `payload_digest`.
    - Verifies Ed25519 signatures offline via pure Python stdlib (RFC 8032, zero pip deps).
    - Verifies ES256 signatures when optional `cryptography` is installed (fails closed otherwise).
    - When `require_trusted_signer=True` or `trusted_public_keys` is supplied as empty, fails closed
      with `NO_TRUSTED_SIGNERS_CONFIGURED` so self-signed keys cannot pass enforcement gates.
    - Warning: calling this low-level helper with `trusted_public_keys=None` and
      `require_trusted_signer=False` performs an unpinned cryptographic integrity check only
      (for conformance vectors); authorization gates MUST pass `trusted_public_keys` +
      `require_trusted_signer=True` or use `LocalGovernanceBridge`.
    """
    if not isinstance(receipt, dict):
        return {"valid": False, "code": "INVALID_DECISION_RECEIPT", "reason": "Receipt must be a JSON object."}

    payload = receipt.get("payload")
    if not isinstance(payload, dict):
        return {"valid": False, "code": "INVALID_DECISION_RECEIPT", "reason": "Receipt payload is missing."}

    if payload.get("version") != 1:
        return {"valid": False, "code": "UNSUPPORTED_RECEIPT_VERSION", "reason": "Receipt payload.version must be 1."}

    required_fields = ("request_id", "lobby_id", "decision", "agent_id", "terms_digest", "decided_by", "decided_at")
    for field in required_fields:
        val = payload.get(field)
        if not isinstance(val, str) or not val.strip():
            return {
                "valid": False,
                "code": "INVALID_DECISION_RECEIPT",
                "reason": f"Receipt payload.{field} is required.",
            }

    if expected_terms_digest is not None:
        if str(payload["terms_digest"]).lower() != str(expected_terms_digest).lower():
            return {
                "valid": False,
                "code": "TERMS_DIGEST_MISMATCH",
                "reason": "DecisionReceipt terms_digest does not match invocation terms.",
            }

    canonical_bytes = AgentOsGovernanceClient.canonical_receipt_bytes(payload)
    computed_digest = hashlib.sha256(canonical_bytes).hexdigest()
    actual_digest = receipt.get("payload_digest")
    if not isinstance(actual_digest, str) or actual_digest.lower() != computed_digest:
        return {
            "valid": False,
            "code": "PAYLOAD_DIGEST_MISMATCH",
            "reason": "DecisionReceipt payload_digest does not match canonical payload hash.",
        }

    signer = receipt.get("signer")
    signature = receipt.get("signature")
    if not isinstance(signer, dict) or not isinstance(signature, str) or not signature.strip():
        return {
            "valid": False,
            "code": "INVALID_RECEIPT_SIGNATURE",
            "reason": "DecisionReceipt signer and cryptographic signature are required.",
        }

    scheme = str(signer.get("scheme") or "").strip().lower()
    public_key = str(signer.get("public_key") or "").strip()
    if not public_key:
        return {
            "valid": False,
            "code": "MISSING_SIGNER_PUBLIC_KEY",
            "reason": "DecisionReceipt signer.public_key is required for offline cryptographic verification.",
        }

    if scheme == "ed25519":
        if (require_trusted_signer or trusted_public_keys is not None) and not trusted_public_keys:
            return {
                "valid": False,
                "code": "NO_TRUSTED_SIGNERS_CONFIGURED",
                "reason": "Configure trusted_public_keys or a Concordium on-chain account verifier before verifying DecisionReceipts.",
            }
        try:
            pub_bytes = decode_ed25519_public_key(public_key)
            sig_bytes = decode_ed25519_signature(signature)
        except ValueError as exc:
            return {"valid": False, "code": "INVALID_RECEIPT_SIGNATURE", "reason": str(exc)}

        if trusted_public_keys is not None:
            trusted_raw = set()
            for tk in trusted_public_keys:
                try:
                    trusted_raw.add(decode_ed25519_public_key(tk))
                except ValueError:
                    continue
            if pub_bytes not in trusted_raw:
                return {
                    "valid": False,
                    "code": "UNTRUSTED_RECEIPT_SIGNER",
                    "reason": "DecisionReceipt signer public_key is not in trusted_public_keys.",
                }

        if not verify_ed25519_signature(pub_bytes, canonical_bytes, sig_bytes):
            return {
                "valid": False,
                "code": "INVALID_RECEIPT_SIGNATURE",
                "reason": "Ed25519 cryptographic signature verification failed.",
            }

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
            "scheme": "ed25519",
            "signer_id": str(signer.get("id") or payload["decided_by"]),
            "payload_digest": computed_digest,
        }

    if scheme == "es256":
        if (require_trusted_signer or trusted_public_keys is not None) and not trusted_public_keys:
            return {
                "valid": False,
                "code": "NO_TRUSTED_SIGNERS_CONFIGURED",
                "reason": "Configure trusted_public_keys or a Concordium on-chain account verifier before verifying DecisionReceipts.",
            }
        if trusted_public_keys is not None:
            normalized_trusted = {"".join(tk.split()) for tk in trusted_public_keys}
            if "".join(public_key.split()) not in normalized_trusted:
                return {
                    "valid": False,
                    "code": "UNTRUSTED_RECEIPT_SIGNER",
                    "reason": "DecisionReceipt ES256 public_key is not in trusted_public_keys.",
                }
        ok, err_code = _verify_es256_optional(public_key, canonical_bytes, signature)
        if not ok:
            return {
                "valid": False,
                "code": err_code,
                "reason": (
                    "Install optional `cryptography` package to verify ES256 receipts offline."
                    if err_code == "ES256_VERIFIER_UNAVAILABLE"
                    else "ES256 cryptographic signature verification failed."
                ),
            }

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
            "scheme": "es256",
            "signer_id": str(signer.get("id") or payload["decided_by"]),
            "payload_digest": computed_digest,
        }

    return {
        "valid": False,
        "code": "UNSUPPORTED_SIGNER_SCHEME",
        "reason": f"Unsupported offline receipt signer scheme: {scheme or '<empty>'}.",
    }


def verify_workload_identity(artifact: Any) -> Dict[str, Any]:
    """Validate an Open Protocol v1.1 oauth-wag+jwt WorkloadIdentityContext block."""
    if not isinstance(artifact, dict):
        return {"valid": False, "code": "INVALID_WAG_CLAIMS", "reason": "WorkloadIdentityContext must be an object."}
    if artifact.get("scheme") != "oauth-wag+jwt":
        return {"valid": False, "code": "INVALID_WAG_SCHEME", "reason": "WorkloadIdentityContext scheme must be oauth-wag+jwt."}
    for key in ("issuer", "subject", "assertionJti", "verifiedAt"):
        val = artifact.get(key)
        if not isinstance(val, str) or not val.strip():
            return {"valid": False, "code": "INVALID_WAG_CLAIMS", "reason": f"Missing required WAG claim: {key}."}
    return {"valid": True}


def verify_pq_cosignature_envelope(
    payload_digest: str,
    artifact: Any,
    *,
    require_crypto_verifier: bool = False,
) -> Dict[str, Any]:
    """Validate an optional Open Protocol v1.1 Hybrid PQ co-signature envelope."""
    if not isinstance(artifact, dict):
        return {"valid": False, "code": "INVALID_PQ_SIGNATURE", "reason": "pq_cosignature must be an object."}
    if artifact.get("algorithm") not in ("ML-DSA-65", "SLH-DSA-SHA2-128s"):
        return {"valid": False, "code": "UNSUPPORTED_PQ_ALGORITHM", "reason": "Unsupported PQ co-signature algorithm."}
    if artifact.get("domain_prefix") != "agent-os-pq-cosig-v1:":
        return {"valid": False, "code": "INVALID_PQ_DOMAIN_PREFIX", "reason": "Invalid PQ co-signature domain prefix."}
    bound = str(artifact.get("bound_payload_digest") or "").strip().lower()
    if bound != str(payload_digest or "").strip().lower():
        return {"valid": False, "code": "PQ_DIGEST_BINDING_MISMATCH", "reason": "PQ bound_payload_digest mismatch."}
    if not str(artifact.get("public_key_b64") or "").strip() or not str(artifact.get("signature_b64") or "").strip():
        return {"valid": False, "code": "INVALID_PQ_SIGNATURE", "reason": "Missing PQ public_key_b64 or signature_b64."}
    if require_crypto_verifier:
        return {
            "valid": False,
            "code": "PQ_VERIFIER_UNAVAILABLE",
            "reason": "Hybrid PQ cryptographic verifier is not configured in this stdlib Python bridge.",
        }
    return {"valid": True}


_UTC_RFC3339_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$")


def _normalize_utc_iso(ts: str) -> Optional[str]:
    if not isinstance(ts, str):
        return None
    s = ts.strip()
    if not _UTC_RFC3339_RE.match(s):
        return None
    try:
        dt = datetime.fromisoformat(s[:-1] + "+00:00")
    except ValueError:
        return None
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _is_subset(child: Sequence[str], parent: Sequence[str]) -> bool:
    if len(parent) == 1 and parent[0] == "*":
        return True
    allowed = set(parent)
    return all(item in allowed for item in child)


def verify_delegation_chain(
    chain: Sequence[Dict[str, Any]],
    *,
    revoked_ids: Optional[Sequence[str]] = None,
    now_iso_utc: Optional[str] = None,
) -> Dict[str, Any]:
    """Verify hierarchical sub-agent DelegationChain attenuation, depth cap, expiry & revocation."""
    if not chain:
        return {"valid": False, "code": "INVALID_DELEGATION_CHAIN", "reason": "Delegation chain is empty."}
    revoked = set(revoked_ids or ())
    root_human = str(chain[0].get("rootHumanDid") or "").strip()
    if not root_human:
        return {"valid": False, "code": "INVALID_DELEGATION_CHAIN", "reason": "Missing rootHumanDid."}
    max_depth = max(1, int(chain[0].get("maxDelegationDepth") or 1))
    now_norm = _normalize_utc_iso(now_iso_utc) if now_iso_utc else None

    prev: Optional[Dict[str, Any]] = None
    prev_exp: Optional[str] = None

    for idx, link in enumerate(chain):
        for key in ("grantId", "issuerDid", "delegateDid", "rootHumanDid"):
            if str(link.get(key) or "") in revoked:
                return {"valid": False, "code": "DELEGATION_CHAIN_REVOKED", "reason": f"Revoked link identifier: {key}."}
        if int(link.get("depth") or 0) > max_depth or idx >= max_depth:
            return {"valid": False, "code": "DELEGATION_DEPTH_EXCEEDED", "reason": "Delegation depth exceeds cap."}
        exp_norm = _normalize_utc_iso(str(link.get("expiresAt") or ""))
        if exp_norm is None or (now_norm is not None and now_norm > exp_norm):
            return {"valid": False, "code": "DELEGATION_EXPIRED", "reason": "Delegation grant expired."}
        try:
            spend_val = float(link.get("maxSpendUsd") if link.get("maxSpendUsd") is not None else 0.0)
        except (TypeError, ValueError):
            return {"valid": False, "code": "DELEGATION_ATTENUATION_VIOLATION", "reason": "Invalid maxSpendUsd."}
        if not math.isfinite(spend_val) or spend_val < 0.0:
            return {"valid": False, "code": "DELEGATION_ATTENUATION_VIOLATION", "reason": "Non-finite or negative maxSpendUsd."}
        if prev is not None:
            if (
                str(link.get("rootHumanDid") or "") != root_human
                or str(link.get("issuerDid") or "") != str(prev.get("delegateDid") or "")
                or str(link.get("parentGrantId") or "") != str(prev.get("grantId") or "")
            ):
                return {"valid": False, "code": "DELEGATION_ATTENUATION_VIOLATION", "reason": "Broken parent-child delegation link."}
            if int(link.get("maxDelegationDepth") or 0) > int(prev.get("maxDelegationDepth") or 0):
                return {"valid": False, "code": "DELEGATION_ATTENUATION_VIOLATION", "reason": "Child widened maxDelegationDepth."}
            if not _is_subset(link.get("actions") or [], prev.get("actions") or []) or not _is_subset(
                link.get("origins") or [], prev.get("origins") or []
            ):
                return {"valid": False, "code": "DELEGATION_ATTENUATION_VIOLATION", "reason": "Child widened actions or origins."}
            prev_spend = float(prev.get("maxSpendUsd") if prev.get("maxSpendUsd") is not None else 0.0)
            if spend_val > prev_spend + 1e-9:
                return {"valid": False, "code": "DELEGATION_ATTENUATION_VIOLATION", "reason": "Child widened maxSpendUsd."}
            if prev_exp is not None and exp_norm > prev_exp:
                return {"valid": False, "code": "DELEGATION_ATTENUATION_VIOLATION", "reason": "Child extended expiresAt."}
        prev = link
        prev_exp = exp_norm

    return {"valid": True, "rootHumanDid": root_human}


class AgentOsGovernanceClient:
    """Pure-stdlib client for external Python agent frameworks (LangGraph, CrewAI, AutoGen).

    Pass `base_url=None` (the default) for 100% zero-server in-process governance with offline
    RFC 8032 Ed25519 cryptographic signature verification, or pass a hosted/local Agent OS URL
    (`https://lobby.agent-os-protocol.com` or `http://127.0.0.1:4720`) for remote Lobby/Panel routes.
    """

    def __init__(
        self,
        base_url: Optional[str] = None,
        lobby_id: str = "local",
        agent_id: str = "python-external-agent",
        max_spend_usd: Optional[float] = None,
        timeout_seconds: float = 10.0,
        trusted_public_keys: Optional[Sequence[str]] = None,
        trusted_concordium_accounts: Optional[Sequence[str]] = None,
        concordium_verifier: Optional[Callable[[Dict[str, Any], str], Dict[str, Any]]] = None,
        allow_untrusted_self_signed: bool = False,
    ) -> None:
        self.base_url = base_url.rstrip("/") if base_url else None
        self.lobby_id = lobby_id
        self.agent_id = agent_id
        self.max_spend_usd = max_spend_usd
        self.timeout_seconds = timeout_seconds
        self.trusted_public_keys = list(trusted_public_keys) if trusted_public_keys is not None else None
        self.trusted_concordium_accounts = (
            [a.strip() for a in trusted_concordium_accounts if str(a).strip()]
            if trusted_concordium_accounts is not None
            else None
        )
        self.concordium_verifier = concordium_verifier
        self.allow_untrusted_self_signed = bool(allow_untrusted_self_signed)
        self._receipts: List[Dict[str, Any]] = []
        self._refusals: List[Dict[str, Any]] = []
        self._spent_usd: float = 0.0

    @staticmethod
    def compute_terms_digest(
        title: str,
        category: str,
        terms: Dict[str, Any],
        mandate_ref: Optional[str] = None,
    ) -> str:
        """Compute canonical Open Protocol v1.0 terms_digest matching @agent-os-protocol/protocol-core."""
        request: Dict[str, Any] = {"title": title, "category": category, "terms": terms}
        if mandate_ref:
            request["mandate_ref"] = mandate_ref
        return AgentOsGovernanceClient.compute_protocol_terms_digest(request)

    @staticmethod
    def compute_protocol_terms_digest(request: Dict[str, Any]) -> str:
        """Open Protocol v1.0 canonical terms_digest matching @agent-os-protocol/protocol-core."""
        mandate_ref = str(request.get("mandate_ref") or "").strip()
        if not mandate_ref and isinstance(request.get("context"), dict):
            mandate_ref = str(request["context"].get("mandate_ref") or "").strip()

        terms = request.get("terms") if isinstance(request.get("terms"), dict) else None
        if terms is None and isinstance(request.get("context"), dict) and isinstance(request["context"].get("terms"), dict):
            terms = request["context"]["terms"]

        if terms is not None:
            envelope: Dict[str, Any] = {
                "mode": "structured-terms",
                "title": str(request.get("title") or ""),
                "category": str(request.get("category") or "general"),
                "terms": terms,
            }
            if mandate_ref:
                envelope["mandate_ref"] = mandate_ref
        else:
            envelope = {
                "mode": "request-summary",
                "title": str(request.get("title") or ""),
                "category": str(request.get("category") or "general"),
                "description": str(request.get("description") or ""),
            }
            if mandate_ref:
                envelope["mandate_ref"] = mandate_ref
            if isinstance(request.get("context"), dict):
                ctx = {k: v for k, v in request["context"].items() if k != "lobby_id" and v is not None}
                if ctx:
                    envelope["context"] = ctx

        prefixed = f"agent-os-decision-terms-v1:{canonical_json(envelope)}"
        return hashlib.sha256(prefixed.encode("utf-8")).hexdigest()

    @staticmethod
    def canonical_receipt_bytes(payload: Dict[str, Any]) -> bytes:
        """Open Protocol v1.0 domain-separated UTF-8 bytes signed by the human operator."""
        normalized: Dict[str, Any] = {
            "version": 1,
            "request_id": payload["request_id"],
            "lobby_id": payload["lobby_id"],
            "decision": payload["decision"],
            "agent_id": payload["agent_id"],
            "terms_digest": str(payload["terms_digest"]).lower(),
            "decided_by": payload["decided_by"],
            "decided_at": payload["decided_at"],
        }
        mandate_ref = str(payload.get("mandate_ref") or "").strip()
        if mandate_ref:
            normalized["mandate_ref"] = mandate_ref
        return f"agent-os-decision-receipt-v1:{canonical_json(normalized)}".encode("utf-8")

    @staticmethod
    def compute_receipt_payload_digest(payload: Dict[str, Any]) -> str:
        """Open Protocol v1.0 canonical DecisionReceipt payload_digest."""
        return hashlib.sha256(AgentOsGovernanceClient.canonical_receipt_bytes(payload)).hexdigest()

    def verify_receipt(
        self,
        decision_receipt: Any,
        expected_terms_digest: Optional[str] = None,
        trusted_public_keys: Optional[Sequence[str]] = None,
        *,
        require_trusted_signer: bool = False,
    ) -> Dict[str, Any]:
        """Cryptographically verify a DecisionReceipt offline using RFC 8032 Ed25519 (zero-dep)."""
        keys = trusted_public_keys if trusted_public_keys is not None else self.trusted_public_keys
        return verify_decision_receipt(
            decision_receipt,
            expected_terms_digest=expected_terms_digest,
            trusted_public_keys=keys,
            require_trusted_signer=require_trusted_signer,
        )

    def _record_refusal(self, action: str, resource: str, reason_code: str, reason: str) -> Dict[str, Any]:
        entry = {
            "agentId": self.agent_id,
            "action": action,
            "resource": resource,
            "reasonCode": reason_code,
            "reason": reason,
            "recordedAt": _utc_now_iso(),
        }
        self._refusals.append(entry)
        return entry

    def enforce_spend_cap(self, amount_usd: float, resource: str) -> Dict[str, Any]:
        """In-process zero-server spend-cap guard (fails closed when max_spend_usd is exceeded)."""
        if not isinstance(amount_usd, (int, float)) or not math.isfinite(amount_usd) or amount_usd < 0:
            refusal = self._record_refusal("spend", resource, "POLICY_DENIED", "Negative or non-finite spend amount rejected.")
            return {"ok": False, "code": "POLICY_DENIED", "refusal": refusal}
        if self.max_spend_usd is not None and (self._spent_usd + amount_usd) > self.max_spend_usd:
            refusal = self._record_refusal(
                "spend",
                resource,
                "SPEND_CAP_EXCEEDED",
                f"Spend {self._spent_usd + amount_usd:.2f} USD exceeds max_spend_usd ({self.max_spend_usd:.2f}).",
            )
            return {"ok": False, "code": "SPEND_CAP_EXCEEDED", "refusal": refusal}
        self._spent_usd += amount_usd
        return {
            "ok": True,
            "spent_usd": self._spent_usd,
            "remaining_usd": None if self.max_spend_usd is None else self.max_spend_usd - self._spent_usd,
        }

    def export_offline_audit_bundle(self) -> Dict[str, Any]:
        """Export a tamper-evident offline JSON audit bundle (zero server required)."""
        body = {
            "schema": "agent-os-python-audit/v1",
            "lobbyId": self.lobby_id,
            "agentId": self.agent_id,
            "generatedAt": _utc_now_iso(),
            "receipts": list(self._receipts),
            "refusals": list(self._refusals),
            "spentUsd": self._spent_usd,
        }
        digest = hashlib.sha256(canonical_json(body).encode("utf-8")).hexdigest()
        return {**body, "bundleSha256": digest}

    @staticmethod
    def verify_offline_audit_bundle(bundle: Dict[str, Any]) -> bool:
        """Verify an offline audit bundle's SHA-256 integrity hash locally."""
        expected = bundle.get("bundleSha256")
        if not isinstance(expected, str) or len(expected) != 64:
            return False
        body = {k: v for k, v in bundle.items() if k != "bundleSha256"}
        actual = hashlib.sha256(canonical_json(body).encode("utf-8")).hexdigest()
        return actual == expected

    def _request(
        self,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
    ) -> BridgeResponse:
        if not self.base_url:
            raise ValueError(
                "base_url is required for remote Lobby/Panel HTTP calls. "
                "Pass base_url='https://lobby.agent-os-protocol.com' or your local Panel URL, "
                "or use zero-server local methods (wrap_governed_callable, verify_receipt, "
                "enforce_spend_cap, export_offline_audit_bundle)."
            )
        url = f"{self.base_url}{path}"
        req_headers = {"Accept": "application/json", **(headers or {})}
        data_bytes = None
        if body is not None:
            data_bytes = json.dumps(body).encode("utf-8")
            req_headers["Content-Type"] = "application/json"

        req = urllib.request.Request(url, data=data_bytes, headers=req_headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_seconds) as resp:
                raw = resp.read().decode("utf-8")
                parsed = json.loads(raw) if raw else {}
                return BridgeResponse(ok=200 <= resp.status < 300, status=resp.status, data=parsed)
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw) if raw else {}
            except json.JSONDecodeError:
                parsed = {"raw": raw}
            return BridgeResponse(
                ok=False,
                status=exc.code,
                data=parsed,
                error=str(parsed.get("error") or f"HTTP {exc.code}"),
            )

    def list_x402_facilitators(self) -> BridgeResponse:
        """Fetch configured x402 facilitator presets (requires base_url)."""
        return self._request("GET", "/api/escrow/facilitators")

    def evaluate_policy(self, rule_set: Dict[str, Any], action: str, resource: str, amount_usd: float = 0.0) -> BridgeResponse:
        """Evaluate a declarative Agent OS PolicyRuleSet on a running server (requires base_url)."""
        return self._request(
            "POST",
            "/api/compliance/policy/evaluate",
            body={
                "ruleSet": rule_set,
                "context": {
                    "agentId": self.agent_id,
                    "action": action,
                    "resource": resource,
                    "amountUsd": amount_usd,
                },
            },
        )

    def export_compliance_pack(self, framework: str = "all") -> BridgeResponse:
        """Export an EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Pack (requires base_url)."""
        q = urllib.parse.urlencode({"framework": framework})
        return self._request("GET", f"/api/compliance/export?{q}")

    def wrap_governed_callable(
        self,
        tool_name: str,
        category: str,
        fn: Callable[..., Any],
        trusted_public_keys: Optional[Sequence[str]] = None,
    ) -> Callable[..., Dict[str, Any]]:
        """
        Wrap any Python tool function so execution fails closed unless a cryptographically
        verified human DecisionReceipt matching canonical Open Protocol v1.0 terms is supplied.
        Works 100% offline with zero external dependencies (RFC 8032 Ed25519 verification).
        """

        def wrapped(args: Dict[str, Any], decision_receipt: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
            digest = self.compute_terms_digest(
                title=f"Invoke tool {tool_name}",
                category=category,
                terms={"tool": tool_name, "args": args},
            )
            if not decision_receipt:
                refusal = self._record_refusal(
                    tool_name,
                    category,
                    "APPROVAL_REQUIRED",
                    f"Cryptographically verified human DecisionReceipt required to invoke {tool_name}.",
                )
                return {
                    "ok": False,
                    "code": "APPROVAL_REQUIRED",
                    "terms_digest": digest,
                    "refusal": refusal,
                    "error": refusal["reason"],
                }

            signer_obj = decision_receipt.get("signer") if isinstance(decision_receipt, dict) else None
            scheme = str((signer_obj or {}).get("scheme") or "").strip().lower()
            if scheme == "concordium-account":
                if self.concordium_verifier is None:
                    refusal = self._record_refusal(
                        tool_name,
                        category,
                        "NO_TRUSTED_SIGNERS_CONFIGURED",
                        "concordium_verifier must be configured to verify concordium-account receipts on-chain.",
                    )
                    return {
                        "ok": False,
                        "code": "NO_TRUSTED_SIGNERS_CONFIGURED",
                        "terms_digest": digest,
                        "refusal": refusal,
                        "error": refusal["reason"],
                    }
                signer_id = str((signer_obj or {}).get("id") or "").strip()
                if self.trusted_concordium_accounts is not None and signer_id not in self.trusted_concordium_accounts:
                    refusal = self._record_refusal(
                        tool_name,
                        category,
                        "UNTRUSTED_RECEIPT_SIGNER",
                        f"Concordium account {signer_id!r} is not in trusted_concordium_accounts.",
                    )
                    return {
                        "ok": False,
                        "code": "UNTRUSTED_RECEIPT_SIGNER",
                        "terms_digest": digest,
                        "refusal": refusal,
                        "error": refusal["reason"],
                    }
                verification = self.concordium_verifier(decision_receipt, digest)
            else:
                verification = self.verify_receipt(
                    decision_receipt,
                    expected_terms_digest=digest,
                    trusted_public_keys=trusted_public_keys,
                    require_trusted_signer=not self.allow_untrusted_self_signed,
                )
            if not verification.get("valid"):
                code = str(verification.get("code") or "INVALID_RECEIPT_SIGNATURE")
                reason = str(verification.get("reason") or "DecisionReceipt cryptographic verification failed.")
                refusal = self._record_refusal(tool_name, category, code, reason)
                return {
                    "ok": False,
                    "code": code,
                    "terms_digest": digest,
                    "refusal": refusal,
                    "error": reason,
                }

            receipt_payload = decision_receipt.get("payload", {})
            if receipt_payload.get("decision") != "approved":
                refusal = self._record_refusal(
                    tool_name,
                    category,
                    "DECISION_DENIED",
                    "DecisionReceipt decision was not approved.",
                )
                return {
                    "ok": False,
                    "code": "DECISION_DENIED",
                    "terms_digest": digest,
                    "refusal": refusal,
                    "error": refusal["reason"],
                }

            self._receipts.append(decision_receipt)
            return {
                "ok": True,
                "terms_digest": digest,
                "payload_digest": verification["payload_digest"],
                "signer_id": verification["signer_id"],
                "result": fn(args),
            }

        return wrapped


class LocalGovernanceBridge(AgentOsGovernanceClient):
    """Explicit zero-server in-process Python governance bridge (no Agent OS server required).

    Fails closed with `NO_TRUSTED_SIGNERS_CONFIGURED` by default unless `trusted_public_keys`
    or `trusted_concordium_accounts` + `concordium_verifier` are configured (or
    `allow_untrusted_self_signed=True` is explicitly passed for local testing).
    """

    def __init__(
        self,
        agent_id: str = "python-external-agent",
        lobby_id: str = "local",
        max_spend_usd: Optional[float] = None,
        trusted_public_keys: Optional[Sequence[str]] = None,
        trusted_concordium_accounts: Optional[Sequence[str]] = None,
        concordium_verifier: Optional[Callable[[Dict[str, Any], str], Dict[str, Any]]] = None,
        allow_untrusted_self_signed: bool = False,
    ) -> None:
        super().__init__(
            base_url=None,
            lobby_id=lobby_id,
            agent_id=agent_id,
            max_spend_usd=max_spend_usd,
            trusted_public_keys=trusted_public_keys,
            trusted_concordium_accounts=trusted_concordium_accounts,
            concordium_verifier=concordium_verifier,
            allow_untrusted_self_signed=allow_untrusted_self_signed,
        )
