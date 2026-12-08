# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital
"""Zero-dependency Python 3.10+ Governance Bridge client for Agent OS Protocol."""

from __future__ import annotations

import hashlib
import json
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Dict, Optional


def canonical_json(value: Any) -> str:
    """Deterministic UTF-8 JSON serialization matching Agent OS Protocol digests."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


@dataclass(frozen=True)
class BridgeResponse:
    ok: bool
    status: int
    data: Dict[str, Any]
    error: Optional[str] = None


class AgentOsGovernanceClient:
    """Pure-stdlib HTTP client for external Python agent frameworks (LangGraph, CrewAI, AutoGen)."""

    def __init__(
        self,
        base_url: str,
        lobby_id: str = "local",
        agent_id: str = "python-external-agent",
        timeout_seconds: float = 10.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.lobby_id = lobby_id
        self.agent_id = agent_id
        self.timeout_seconds = timeout_seconds

    @staticmethod
    def compute_terms_digest(title: str, category: str, terms: Dict[str, Any]) -> str:
        payload = canonical_json({"category": category, "terms": terms, "title": title})
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()

    def _request(
        self,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
    ) -> BridgeResponse:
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
        """Fetch configured x402 facilitator presets (self-hosted default + opt-in community presets)."""
        return self._request("GET", "/api/escrow/facilitators")

    def evaluate_policy(self, rule_set: Dict[str, Any], action: str, resource: str, amount_usd: float = 0.0) -> BridgeResponse:
        """Evaluate a declarative Agent OS PolicyRuleSet prior to external tool invocation."""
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
        """Export an EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Pack."""
        q = urllib.parse.urlencode({"framework": framework})
        return self._request("GET", f"/api/compliance/export?{q}")

    def wrap_governed_callable(
        self,
        tool_name: str,
        category: str,
        fn: Callable[..., Any],
    ) -> Callable[..., Dict[str, Any]]:
        """Wrap any Python tool function so execution fails closed unless a DecisionReceipt is supplied."""

        def wrapped(args: Dict[str, Any], decision_receipt: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
            digest = self.compute_terms_digest(
                title=f"Invoke tool {tool_name}",
                category=category,
                terms={"tool": tool_name, "args": args},
            )
            if not decision_receipt:
                return {
                    "ok": False,
                    "code": "APPROVAL_REQUIRED",
                    "terms_digest": digest,
                    "error": f"Verified human DecisionReceipt required to invoke {tool_name}.",
                }
            receipt_payload = decision_receipt.get("payload", {})
            if receipt_payload.get("terms_digest") != digest:
                return {
                    "ok": False,
                    "code": "TERMS_DIGEST_MISMATCH",
                    "terms_digest": digest,
                    "error": "DecisionReceipt terms_digest does not match invocation terms.",
                }
            if receipt_payload.get("decision") != "approved":
                return {
                    "ok": False,
                    "code": "DECISION_DENIED",
                    "terms_digest": digest,
                    "error": "DecisionReceipt decision was not approved.",
                }
            return {"ok": True, "terms_digest": digest, "result": fn(args)}

        return wrapped
