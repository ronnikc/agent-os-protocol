# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital
"""Zero-dependency Python 3.10+ Governance Bridge client for Agent OS Protocol.

Supports two operating modes with zero third-party pip dependencies:
1. **Zero-server in-process mode** (`LocalGovernanceBridge` or `AgentOsGovernanceClient()`
   with `base_url=None`): local canonical `terms_digest` hashing, fail-closed tool gating on
   `DecisionReceipt`s, local spend-cap enforcement, and tamper-evident offline audit bundles
   with no Agent OS server running.
2. **Remote / Hosted Lobby mode** (`AgentOsGovernanceClient(base_url="https://lobby.agent-os-protocol.com")`
   or local Panel `http://127.0.0.1:4720`): adds remote policy evaluation, facilitator discovery,
   and EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Pack export.
"""

from __future__ import annotations

import hashlib
import json
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional


def canonical_json(value: Any) -> str:
    """Deterministic UTF-8 JSON serialization matching Agent OS Protocol digests."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


@dataclass(frozen=True)
class BridgeResponse:
    ok: bool
    status: int
    data: Dict[str, Any]
    error: Optional[str] = None


class AgentOsGovernanceClient:
    """Pure-stdlib client for external Python agent frameworks (LangGraph, CrewAI, AutoGen).

    Pass `base_url=None` (the default) for 100% zero-server in-process governance, or pass
    a hosted/local Agent OS URL (`https://lobby.agent-os-protocol.com` or `http://127.0.0.1:4720`)
    for remote Lobby/Panel HTTP routes.
    """

    def __init__(
        self,
        base_url: Optional[str] = None,
        lobby_id: str = "local",
        agent_id: str = "python-external-agent",
        max_spend_usd: Optional[float] = None,
        timeout_seconds: float = 10.0,
    ) -> None:
        self.base_url = base_url.rstrip("/") if base_url else None
        self.lobby_id = lobby_id
        self.agent_id = agent_id
        self.max_spend_usd = max_spend_usd
        self.timeout_seconds = timeout_seconds
        self._receipts: List[Dict[str, Any]] = []
        self._refusals: List[Dict[str, Any]] = []
        self._spent_usd: float = 0.0

    @staticmethod
    def compute_terms_digest(title: str, category: str, terms: Dict[str, Any]) -> str:
        payload = canonical_json({"category": category, "terms": terms, "title": title})
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()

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
    def compute_receipt_payload_digest(payload: Dict[str, Any]) -> str:
        """Open Protocol v1.0 canonical DecisionReceipt payload_digest."""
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
        prefixed = f"agent-os-decision-receipt-v1:{canonical_json(normalized)}"
        return hashlib.sha256(prefixed.encode("utf-8")).hexdigest()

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
        if amount_usd < 0:
            refusal = self._record_refusal("spend", resource, "POLICY_DENIED", "Negative spend amount rejected.")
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
        return {"ok": True, "spent_usd": self._spent_usd, "remaining_usd": None if self.max_spend_usd is None else self.max_spend_usd - self._spent_usd}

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
                "or use zero-server local methods (wrap_governed_callable, enforce_spend_cap, export_offline_audit_bundle)."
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
    ) -> Callable[..., Dict[str, Any]]:
        """Wrap any Python tool function so execution fails closed unless a DecisionReceipt is supplied (works zero-server)."""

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
                    f"Verified human DecisionReceipt required to invoke {tool_name}.",
                )
                return {
                    "ok": False,
                    "code": "APPROVAL_REQUIRED",
                    "terms_digest": digest,
                    "refusal": refusal,
                    "error": refusal["reason"],
                }
            receipt_payload = decision_receipt.get("payload", {})
            if receipt_payload.get("terms_digest") != digest:
                refusal = self._record_refusal(
                    tool_name,
                    category,
                    "TERMS_DIGEST_MISMATCH",
                    "DecisionReceipt terms_digest does not match invocation terms.",
                )
                return {
                    "ok": False,
                    "code": "TERMS_DIGEST_MISMATCH",
                    "terms_digest": digest,
                    "refusal": refusal,
                    "error": refusal["reason"],
                }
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
            return {"ok": True, "terms_digest": digest, "result": fn(args)}

        return wrapped


class LocalGovernanceBridge(AgentOsGovernanceClient):
    """Explicit zero-server in-process Python governance bridge (no Agent OS server required)."""

    def __init__(
        self,
        agent_id: str = "python-external-agent",
        lobby_id: str = "local",
        max_spend_usd: Optional[float] = None,
    ) -> None:
        super().__init__(
            base_url=None,
            lobby_id=lobby_id,
            agent_id=agent_id,
            max_spend_usd=max_spend_usd,
        )
