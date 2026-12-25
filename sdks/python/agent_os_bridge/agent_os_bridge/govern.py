# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""2-line drop-in govern() facade and single-contract policy evaluator (Phase 44 Sprint 44.0.3).

Evaluates the exact same `agent-os-govern-policy/v1` contract pinned by
`spec/conformance/govern-policy-v1.json` across TypeScript, Python, Go, and Rust.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence

GOVERN_POLICY_SCHEMA_VERSION = "agent-os-govern-policy/v1"
GOVERN_MEDIATION_BOUNDARY = (
    "Mediates wrapped tool calls, MCP traffic, child process OS confinement, and declared "
    "approval gates; does not mediate opaque uninstrumented in-memory library internals."
)


@dataclass
class GovernPolicyDecision:
    allowed: bool
    code: str
    requires_approval: bool
    reason: str
    mediation_boundary: str = GOVERN_MEDIATION_BOUNDARY


def _matches_pattern(value: str, pattern: str) -> bool:
    p = str(pattern or "").strip()
    if not p:
        return False
    if p == "*":
        return True
    if p.endswith("*"):
        return value.startswith(p[:-1])
    return value == p


def _matches_any_pattern(value: str, patterns: Optional[Sequence[str]]) -> bool:
    if not patterns:
        return False
    return any(_matches_pattern(value, p) for p in patterns)


def _matches_any_prefix(value: str, prefixes: Optional[Sequence[str]]) -> bool:
    if not prefixes:
        return False
    return any(str(pref or "").strip() and value.startswith(str(pref).strip()) for pref in prefixes)


def evaluate_govern_policy(policy: Dict[str, Any], invocation: Dict[str, Any]) -> GovernPolicyDecision:
    """Deterministic evaluator matching spec/conformance/govern-policy-v1.json identically."""
    tool = str(invocation.get("tool") or "").strip()
    resource = str(invocation.get("resource") or "").strip()
    spend_usd = invocation.get("spendUsd", 0)
    cumulative = invocation.get("cumulativeSpendUsd", 0) or 0
    max_spend = policy.get("maxSpendUsd")

    if invocation.get("killSwitchActive"):
        return GovernPolicyDecision(False, "KILL_SWITCH_ACTIVE", False, f'Kill switch is active; blocked "{tool}".')

    if not isinstance(spend_usd, (int, float)) or isinstance(spend_usd, bool) or not math.isfinite(spend_usd) or spend_usd < 0:
        return GovernPolicyDecision(False, "INVALID_SPEND_AMOUNT", False, f"Spend amount must be finite and >= 0 (got {spend_usd!r}).")

    if isinstance(max_spend, (int, float)) and not isinstance(max_spend, bool) and math.isfinite(max_spend):
        if float(cumulative) + float(spend_usd) > float(max_spend) + 1e-9:
            return GovernPolicyDecision(
                False,
                "SPEND_CAP_EXCEEDED",
                False,
                f"Projected spend ${float(cumulative) + float(spend_usd):.4f} exceeds cap ${float(max_spend):.2f}.",
            )

    if _matches_any_pattern(tool, policy.get("deniedTools")):
        return GovernPolicyDecision(False, "TOOL_DENIED", False, f'Tool "{tool}" is explicitly denied by policy.')

    if resource and _matches_any_prefix(resource, policy.get("deniedResourcePrefixes")):
        return GovernPolicyDecision(False, "RESOURCE_DENIED", False, f'Resource "{resource}" matches a denied prefix.')

    allowed_res = policy.get("allowedResourcePrefixes") or []
    if len(allowed_res) > 0:
        if not resource or not _matches_any_prefix(resource, allowed_res):
            return GovernPolicyDecision(False, "RESOURCE_NOT_ALLOWED", False, f'Resource "{resource}" is outside allowedResourcePrefixes.')

    allowed_tools = policy.get("allowedTools") or []
    has_allow_list = len(allowed_tools) > 0
    tool_allowed = _matches_any_pattern(tool, allowed_tools) if has_allow_list else False
    if has_allow_list and not tool_allowed:
        return GovernPolicyDecision(False, "TOOL_NOT_ALLOWED", False, f'Tool "{tool}" is not in allowedTools.')

    if _matches_any_pattern(tool, policy.get("approvalRequiredTools")):
        if invocation.get("hasVerifiedReceipt"):
            if not invocation.get("receiptApproved"):
                return GovernPolicyDecision(False, "DECISION_DENIED", True, f'DecisionReceipt denied "{tool}".')
            if not invocation.get("receiptTermsDigestMatches"):
                return GovernPolicyDecision(False, "TERMS_DIGEST_MISMATCH", True, f'DecisionReceipt terms_digest mismatch for "{tool}".')
            return GovernPolicyDecision(True, "ALLOWED_WITH_RECEIPT", True, f'Approved by verified DecisionReceipt for "{tool}".')
        return GovernPolicyDecision(False, "APPROVAL_REQUIRED", True, f'Tool "{tool}" requires a verified DecisionReceipt.')

    if tool_allowed:
        return GovernPolicyDecision(True, "ALLOWED_BY_POLICY", False, f'Tool "{tool}" permitted by allowlist.')

    if policy.get("defaultEffect") == "allow":
        return GovernPolicyDecision(True, "ALLOWED_BY_DEFAULT", False, f'Tool "{tool}" permitted by defaultEffect=allow.')

    return GovernPolicyDecision(False, "DEFAULT_DENY", False, f'Tool "{tool}" denied by fail-closed defaultEffect=deny.')


class GovernedCallable:
    """2-line drop-in wrapper enforcing agent-os-govern-policy/v1 on any Python callable."""

    mediation_boundary: str = GOVERN_MEDIATION_BOUNDARY

    def __init__(
        self,
        fn: Callable[..., Any],
        *,
        tool_name: Optional[str] = None,
        policy: Optional[Dict[str, Any]] = None,
    ) -> None:
        self._fn = fn
        self.tool_name = (tool_name or getattr(fn, "__name__", "wrapped_tool")).strip()
        self.policy: Dict[str, Any] = {
            "schemaVersion": GOVERN_POLICY_SCHEMA_VERSION,
            "defaultEffect": "deny",
            "maxSpendUsd": 0,
            **(policy or {}),
        }
        self._revoked = False
        self._spent_usd = 0.0
        self.audit_events: List[Dict[str, Any]] = []

    def revoke(self) -> None:
        self._revoked = True

    @property
    def revoked(self) -> bool:
        return self._revoked

    def __call__(
        self,
        *args: Any,
        resource: str = "",
        spend_usd: float = 0.0,
        has_verified_receipt: bool = False,
        receipt_approved: bool = False,
        receipt_terms_digest_matches: bool = False,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        decision = evaluate_govern_policy(
            self.policy,
            {
                "tool": self.tool_name,
                "resource": resource or f"tool:{self.tool_name}",
                "spendUsd": spend_usd,
                "cumulativeSpendUsd": self._spent_usd,
                "killSwitchActive": self._revoked,
                "hasVerifiedReceipt": has_verified_receipt,
                "receiptApproved": receipt_approved,
                "receiptTermsDigestMatches": receipt_terms_digest_matches,
            },
        )
        self.audit_events.append(
            {
                "tool": self.tool_name,
                "resource": resource or f"tool:{self.tool_name}",
                "spendUsd": spend_usd,
                "allowed": decision.allowed,
                "code": decision.code,
            }
        )
        if not decision.allowed:
            return {
                "ok": False,
                "code": decision.code,
                "error": decision.reason,
                "mediation_boundary": GOVERN_MEDIATION_BOUNDARY,
            }
        self._spent_usd += float(spend_usd)
        return {
            "ok": True,
            "code": decision.code,
            "result": self._fn(*args, **kwargs),
            "mediation_boundary": GOVERN_MEDIATION_BOUNDARY,
        }


def govern(
    fn: Callable[..., Any],
    *,
    tool_name: Optional[str] = None,
    policy: Optional[Dict[str, Any]] = None,
) -> GovernedCallable:
    """2-line drop-in governance wrapper for Python agent tools."""
    return GovernedCallable(fn, tool_name=tool_name, policy=policy)
