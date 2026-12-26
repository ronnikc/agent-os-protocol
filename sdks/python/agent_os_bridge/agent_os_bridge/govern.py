# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""2-line drop-in govern() facade and fail-closed single-contract policy evaluator (Phase 44 Sprint 44.0.3 + 44.0.5).

Evaluates the exact same `agent-os-govern-policy/v1` contract pinned by
`spec/conformance/govern-policy-v1.json` across TypeScript, Python, Go, and Rust:
- Absent `maxSpendUsd` enforces Browse-Only `$0` inside `evaluate_govern_policy` itself.
- Malformed policy fields (`maxSpendUsd` < 0 / NaN / non-number, unknown `defaultEffect`) fail closed (`INVALID_POLICY`).
- Malformed spend or cumulative spend fails closed (`INVALID_SPEND_AMOUNT`).
- Exact integer micro-USD accounting (`1 USD = 1_000_000`) eliminates IEEE-754 float drift.
- Thread-safe atomic `GovernBudgetLedger` (per-handle or shared) prevents concurrent calls from
  exceeding spend caps or racing `revoke()`.
- Production wrapper `GovernedCallable` verifies real signed `DecisionReceipt`s against pinned
  `trusted_public_keys` (exact terms_digest, freshness/expiry, revocation, single-use replay) —
  never trusting caller-supplied boolean approval flags.
"""

from __future__ import annotations

import copy
import datetime
import json
import math
import threading
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Set, Tuple

from .client import LocalGovernanceBridge, verify_decision_receipt

GOVERN_POLICY_SCHEMA_VERSION = "agent-os-govern-policy/v1"
GOVERN_DEFAULT_RECEIPT_MAX_AGE_SECONDS = 300.0
GOVERN_RECEIPT_CLOCK_SKEW_SECONDS = 30.0
_MICRO_USD_SCALE = 1_000_000
_MAX_SAFE_USD = 1_000_000_000  # $1B USD = 1e15 micro-USD (safe integer across TS/Python/Go/Rust)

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


def _validate_usd_range(value: Any) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, int):
        if value < 0 or value > _MAX_SAFE_USD:
            return None
        return float(value)
    if not math.isfinite(value) or value < 0.0 or value > _MAX_SAFE_USD:
        return None
    return float(value)


def _spend_to_micro_usd(value: Any) -> Optional[int]:
    """Fail-safe micro-USD conversion for spend amounts: any value > 0 rounds UP (>= 1 micro-USD) to prevent salami slicing."""
    v = _validate_usd_range(value)
    if v is None:
        return None
    if v == 0.0:
        return 0
    scaled = v * _MICRO_USD_SCALE
    nearest = math.floor(scaled + 0.5)
    if nearest > 0 and abs(scaled - nearest) <= 1e-6:
        return int(nearest)
    return max(1, int(math.ceil(scaled)))


def _cap_to_micro_usd(value: Any) -> Optional[int]:
    """Fail-safe micro-USD conversion for caps: fractional sub-micro-USD caps round DOWN so caps never loosen."""
    v = _validate_usd_range(value)
    if v is None:
        return None
    if v == 0.0:
        return 0
    scaled = v * _MICRO_USD_SCALE
    nearest = math.floor(scaled + 0.5)
    if abs(scaled - nearest) <= 1e-6:
        return int(nearest)
    return int(math.floor(scaled))


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Fail-closed redirect blocker preventing approval headers/requests from being redirected."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        raise urllib.error.HTTPError(req.full_url, code, f"Redirect refused ({code})", headers, fp)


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
    if not isinstance(policy, dict):
        return GovernPolicyDecision(False, "INVALID_POLICY", False, "Policy must be a dict.")

    raw_default = policy.get("defaultEffect")
    if raw_default is not None and raw_default != "" and raw_default not in ("deny", "allow"):
        return GovernPolicyDecision(
            False, "INVALID_POLICY", False, f'Invalid defaultEffect "{raw_default}"; must be "deny" or "allow".'
        )
    effective_default = "allow" if raw_default == "allow" else "deny"

    raw_max = policy.get("maxSpendUsd")
    cap_micros = 0 if raw_max is None else _cap_to_micro_usd(raw_max)
    if cap_micros is None:
        return GovernPolicyDecision(
            False, "INVALID_POLICY", False, f"Invalid maxSpendUsd ({raw_max!r}); must be finite in [0, {_MAX_SAFE_USD}]."
        )

    tool = str((invocation or {}).get("tool") or "").strip()
    if not tool:
        return GovernPolicyDecision(False, "INVALID_INVOCATION", False, "Invocation tool name must be non-empty.")
    resource = str((invocation or {}).get("resource") or "").strip()

    if invocation.get("killSwitchActive"):
        return GovernPolicyDecision(False, "KILL_SWITCH_ACTIVE", False, f'Kill switch is active; blocked "{tool}".')

    raw_spend = invocation.get("spendUsd", 0)
    spend_micros = 0 if raw_spend is None else _spend_to_micro_usd(raw_spend)
    if spend_micros is None:
        return GovernPolicyDecision(
            False, "INVALID_SPEND_AMOUNT", False, f"Spend amount must be finite in [0, {_MAX_SAFE_USD}] (got {raw_spend!r})."
        )
    raw_cum = invocation.get("cumulativeSpendUsd", 0)
    cum_micros = 0 if raw_cum is None else _spend_to_micro_usd(raw_cum)
    if cum_micros is None:
        return GovernPolicyDecision(
            False, "INVALID_SPEND_AMOUNT", False, f"Cumulative spend must be finite in [0, {_MAX_SAFE_USD}] (got {raw_cum!r})."
        )

    if cum_micros + spend_micros > cap_micros:
        return GovernPolicyDecision(
            False,
            "SPEND_CAP_EXCEEDED",
            False,
            f"Projected spend ${(cum_micros + spend_micros) / _MICRO_USD_SCALE:.4f} exceeds cap ${cap_micros / _MICRO_USD_SCALE:.2f}.",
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

    if effective_default == "allow":
        return GovernPolicyDecision(True, "ALLOWED_BY_DEFAULT", False, f'Tool "{tool}" permitted by defaultEffect=allow.')

    return GovernPolicyDecision(False, "DEFAULT_DENY", False, f'Tool "{tool}" denied by fail-closed defaultEffect=deny.')


class GovernBudgetLedger:
    """Thread-safe atomic micro-USD budget & replay ledger (per-handle or shared across handles)."""

    def __init__(self, *, max_spend_usd: float = 0.0, scope: str = "shared") -> None:
        cap = _cap_to_micro_usd(max_spend_usd)
        if cap is None:
            raise ValueError(f"INVALID_POLICY: max_spend_usd must be finite in [0, {_MAX_SAFE_USD}] (got {max_spend_usd!r}).")
        self.scope = "handle" if scope == "handle" else "shared"
        self.cap_micros = cap
        self._lock = threading.Lock()
        self._spent_micros = 0
        self._reserved_micros = 0
        self._revoked = False
        self._used_receipt_digests: Set[str] = set()

    def revoke(self) -> None:
        with self._lock:
            self._revoked = True

    @property
    def revoked(self) -> bool:
        with self._lock:
            return self._revoked

    @property
    def spent_usd(self) -> float:
        with self._lock:
            return self._spent_micros / _MICRO_USD_SCALE

    def has_consumed_receipt(self, digest: str) -> bool:
        with self._lock:
            return digest.lower() in self._used_receipt_digests

    def atomic_evaluate_and_reserve(
        self,
        *,
        policy: Dict[str, Any],
        tool: str,
        resource: str,
        spend_usd: float,
        handle_revoked: bool,
        has_verified_receipt: bool,
        receipt_approved: bool,
        receipt_terms_digest_matches: bool,
        receipt_digest: Optional[str],
        allow_replay: bool,
    ) -> Tuple[GovernPolicyDecision, int]:
        with self._lock:
            if handle_revoked or self._revoked:
                return (
                    GovernPolicyDecision(False, "KILL_SWITCH_ACTIVE", False, f'Kill switch is active; blocked "{tool}".'),
                    0,
                )
            if receipt_digest and not allow_replay and receipt_digest.lower() in self._used_receipt_digests:
                return (
                    GovernPolicyDecision(False, "RECEIPT_REPLAYED", True, f'DecisionReceipt "{receipt_digest[:16]}..." was already consumed.'),
                    0,
                )
            committed_usd = (self._spent_micros + self._reserved_micros) / _MICRO_USD_SCALE
            decision = evaluate_govern_policy(
                policy,
                {
                    "tool": tool,
                    "resource": resource,
                    "spendUsd": spend_usd,
                    "cumulativeSpendUsd": committed_usd,
                    "killSwitchActive": False,
                    "hasVerifiedReceipt": has_verified_receipt,
                    "receiptApproved": receipt_approved,
                    "receiptTermsDigestMatches": receipt_terms_digest_matches,
                },
            )
            if not decision.allowed:
                return decision, 0
            spend_micros = _spend_to_micro_usd(spend_usd)
            if spend_micros is None:
                return (
                    GovernPolicyDecision(False, "INVALID_SPEND_AMOUNT", False, f"Invalid spend {spend_usd!r}."),
                    0,
                )
            if self._spent_micros + self._reserved_micros + spend_micros > self.cap_micros:
                return (
                    GovernPolicyDecision(
                        False,
                        "SPEND_CAP_EXCEEDED",
                        False,
                        f"Atomic reservation exceeds cap ${self.cap_micros / _MICRO_USD_SCALE:.2f}.",
                    ),
                    0,
                )
            if receipt_digest and not allow_replay:
                self._used_receipt_digests.add(receipt_digest.lower())
            self._reserved_micros += spend_micros
            return decision, spend_micros

    def settle(self, reservation_micros: int) -> None:
        with self._lock:
            self._reserved_micros = max(0, self._reserved_micros - reservation_micros)
            self._spent_micros += reservation_micros

    def rollback(self, reservation_micros: int) -> None:
        with self._lock:
            self._reserved_micros = max(0, self._reserved_micros - reservation_micros)


def _is_trusted_approval_url(raw_url: str) -> bool:
    try:
        u = urllib.parse.urlparse(raw_url)
        if u.username or u.password:
            return False
        if u.scheme == "https":
            return True
        if u.scheme == "http" and (u.hostname or "").lower() in ("127.0.0.1", "localhost", "::1"):
            return True
        return False
    except Exception:
        return False


def _parse_iso_utc(ts: str) -> Optional[float]:
    try:
        s = str(ts or "").strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return datetime.datetime.fromisoformat(s).timestamp()
    except Exception:
        return None


class GovernedCallable:
    """2-line drop-in fail-closed wrapper enforcing agent-os-govern-policy/v1 on any Python callable."""

    mediation_boundary: str = GOVERN_MEDIATION_BOUNDARY

    def __init__(
        self,
        fn: Callable[..., Any],
        *,
        tool_name: Optional[str] = None,
        policy: Optional[Dict[str, Any]] = None,
        scope_id: Optional[str] = None,
        trusted_public_keys: Optional[Sequence[str]] = None,
        revoked_signers: Optional[Iterable[str]] = None,
        max_receipt_age_seconds: float = GOVERN_DEFAULT_RECEIPT_MAX_AGE_SECONDS,
        allow_receipt_replay: bool = False,
        budget_ledger: Optional[GovernBudgetLedger] = None,
        rollback_budget_on_error: bool = False,
        approval_server_url: Optional[str] = None,
        approval_server_headers: Optional[Dict[str, str]] = None,
        now_fn: Optional[Callable[[], float]] = None,
    ) -> None:
        self._fn = fn
        self.tool_name = (tool_name or getattr(fn, "__name__", "wrapped_tool")).strip()
        # Deep-copy policy on init so post-construction mutation by caller has zero effect!
        raw_policy = copy.deepcopy(policy) if isinstance(policy, dict) else {}
        self.policy: Dict[str, Any] = {
            "schemaVersion": GOVERN_POLICY_SCHEMA_VERSION,
            "defaultEffect": "deny",
            "maxSpendUsd": 0,
            **raw_policy,
        }
        self._scope_id = scope_id
        self._trusted_public_keys = list(trusted_public_keys or [])
        self._revoked_signers: Set[str] = set(revoked_signers or [])
        self._max_receipt_age_seconds = max(1.0, float(max_receipt_age_seconds))
        self._allow_receipt_replay = bool(allow_receipt_replay)
        self._rollback_on_error = bool(rollback_budget_on_error)
        self._approval_server_url = approval_server_url
        self._approval_server_headers = dict(approval_server_headers or {})
        self._now_fn = now_fn or (lambda: datetime.datetime.now(datetime.timezone.utc).timestamp())

        cap = _cap_to_micro_usd(self.policy.get("maxSpendUsd", 0))
        self._ledger = budget_ledger or GovernBudgetLedger(
            max_spend_usd=(cap / _MICRO_USD_SCALE) if cap is not None else 0.0,
            scope="handle",
        )
        self.budget_scope = self._ledger.scope
        self._lock = threading.Lock()
        self._revoked = False
        self.audit_events: List[Dict[str, Any]] = []

    def revoke(self) -> None:
        # Consistent lock order: self._lock -> self._ledger._lock (prevents shared-ledger TOCTOU race)
        with self._lock:
            self._revoked = True
            if self.budget_scope == "handle":
                self._ledger.revoke()

    @property
    def revoked(self) -> bool:
        with self._lock:
            return self._revoked or self._ledger.revoked

    @property
    def spent_usd(self) -> float:
        return self._ledger.spent_usd

    def _verify_real_receipt(self, receipt: Dict[str, Any], terms_digest: str) -> Tuple[bool, str, bool, bool, Optional[str]]:
        if not self._trusted_public_keys:
            return False, "NO_TRUSTED_SIGNERS_CONFIGURED", False, False, None
        payload = receipt.get("payload") if isinstance(receipt, dict) else None
        if not isinstance(payload, dict):
            return False, "APPROVAL_REQUIRED", False, False, None
        if self._scope_id and payload.get("lobby_id") != self._scope_id:
            return False, "TERMS_DIGEST_MISMATCH", False, False, None
        signer = receipt.get("signer") if isinstance(receipt.get("signer"), dict) else {}
        signer_id = str(signer.get("id") or "")
        signer_pk = str(signer.get("public_key") or "")
        if signer_id in self._revoked_signers or (signer_pk and signer_pk in self._revoked_signers):
            return False, "SIGNER_REVOKED", False, False, None
        now_s = self._now_fn()
        decided_s = _parse_iso_utc(str(payload.get("decided_at") or ""))
        if decided_s is None or decided_s > now_s + GOVERN_RECEIPT_CLOCK_SKEW_SECONDS or (now_s - decided_s) > self._max_receipt_age_seconds:
            return False, "RECEIPT_EXPIRED", False, False, None
        v = verify_decision_receipt(
            receipt,
            trusted_public_keys=self._trusted_public_keys,
            require_trusted_signer=True,
        )
        if not v.get("valid"):
            code = str(v.get("code") or "APPROVAL_REQUIRED")
            return False, code, False, False, None
        digest = str(receipt.get("payload_digest") or "").lower()
        terms_match = str(payload.get("terms_digest") or "").lower() == terms_digest.lower()
        approved = payload.get("decision") == "approved"
        return True, "OK", approved, terms_match, digest

    def __call__(
        self,
        *args: Any,
        resource: str = "",
        spend_usd: float = 0.0,
        decision_receipt: Optional[Dict[str, Any]] = None,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        res = resource or f"tool:{self.tool_name}"
        terms_obj: Dict[str, Any] = {
            "tool": self.tool_name,
            "resource": res,
            "spendUsd": spend_usd,
            "args": list(args),
            "kwargs": kwargs,
        }
        if self._scope_id:
            terms_obj["scopeId"] = self._scope_id
        terms_digest = LocalGovernanceBridge.compute_terms_digest(
            f"Invoke {self.tool_name}", "govern_tool", terms_obj
        )

        # GV-01: enforce kill switch BEFORE any outbound approval HTTP call or receipt verification!
        if self.revoked:
            return self._record_deny(
                res,
                spend_usd,
                "KILL_SWITCH_ACTIVE",
                f'Kill switch is active; blocked "{self.tool_name}".',
                terms_digest,
            )
        if _spend_to_micro_usd(spend_usd) is None:
            return self._record_deny(
                res,
                spend_usd,
                "INVALID_SPEND_AMOUNT",
                f"Spend amount must be finite in [0, {_MAX_SAFE_USD}] (got {spend_usd!r}).",
                terms_digest,
            )

        candidate_receipt = decision_receipt
        if candidate_receipt is None and self._approval_server_url and _matches_any_pattern(self.tool_name, self.policy.get("approvalRequiredTools")):
            if not _is_trusted_approval_url(self._approval_server_url):
                return self._record_deny(res, spend_usd, "REMOTE_APPROVAL_UNVERIFIED", "approval_server_url must be https: or loopback.", terms_digest)
            try:
                payload_body: Dict[str, Any] = {
                    "tool": self.tool_name,
                    "resource": res,
                    "spendUsd": spend_usd,
                    "termsDigest": terms_digest,
                }
                if self._scope_id:
                    payload_body["scopeId"] = self._scope_id
                req = urllib.request.Request(
                    f"{self._approval_server_url.rstrip('/')}/api/govern/check",
                    data=json.dumps(payload_body).encode("utf-8"),
                    headers={"Content-Type": "application/json", **self._approval_server_headers},
                    method="POST",
                )
                opener = urllib.request.build_opener(_NoRedirectHandler())
                with opener.open(req, timeout=5) as resp:
                    if getattr(resp, "status", 200) < 200 or getattr(resp, "status", 200) >= 300:
                        return self._record_deny(res, spend_usd, "REMOTE_APPROVAL_UNVERIFIED", f"Remote approval server returned HTTP {resp.status}.", terms_digest)
                    data = json.loads(resp.read().decode("utf-8"))
                returned = data.get("decisionReceipt") or data.get("decision_receipt")
                if not isinstance(returned, dict):
                    return self._record_deny(res, spend_usd, "REMOTE_APPROVAL_UNVERIFIED", "Remote approval server did not return a signed DecisionReceipt.", terms_digest)
                candidate_receipt = returned
            except Exception:
                return self._record_deny(res, spend_usd, "REMOTE_APPROVAL_UNVERIFIED", "Remote approval server unreachable or redirected (fail-closed).", terms_digest)

        has_verified = False
        rec_approved = False
        rec_terms_match = False
        rec_digest: Optional[str] = None
        if candidate_receipt is not None:
            ok, err_code, rec_approved, rec_terms_match, rec_digest = self._verify_real_receipt(candidate_receipt, terms_digest)
            if not ok:
                return self._record_deny(res, spend_usd, err_code, f"Receipt verification failed: {err_code}", terms_digest)
            has_verified = True

        # Hold self._lock across atomic_evaluate_and_reserve so shared-ledger revoke() can never race reservation!
        with self._lock:
            decision, reserved_micros = self._ledger.atomic_evaluate_and_reserve(
                policy=self.policy,
                tool=self.tool_name,
                resource=res,
                spend_usd=spend_usd,
                handle_revoked=self._revoked,
                has_verified_receipt=has_verified,
                receipt_approved=rec_approved,
                receipt_terms_digest_matches=rec_terms_match,
                receipt_digest=rec_digest,
                allow_replay=self._allow_receipt_replay,
            )
        if not decision.allowed:
            return self._record_deny(res, spend_usd, decision.code, decision.reason, terms_digest)

        with self._lock:
            self.audit_events.append(
                {
                    "tool": self.tool_name,
                    "resource": res,
                    "spendUsd": spend_usd,
                    "allowed": True,
                    "code": decision.code,
                    "termsDigest": terms_digest,
                    "budgetScope": self.budget_scope,
                }
            )
        try:
            out = self._fn(*args, **kwargs)
            self._ledger.settle(reserved_micros)
            return {
                "ok": True,
                "code": decision.code,
                "result": out,
                "terms_digest": terms_digest,
                "budget_scope": self.budget_scope,
                "mediation_boundary": GOVERN_MEDIATION_BOUNDARY,
            }
        except Exception:
            if self._rollback_on_error:
                self._ledger.rollback(reserved_micros)
            else:
                self._ledger.settle(reserved_micros)
            raise

    def _record_deny(self, res: str, spend_usd: float, code: str, reason: str, terms_digest: str) -> Dict[str, Any]:
        with self._lock:
            self.audit_events.append(
                {
                    "tool": self.tool_name,
                    "resource": res,
                    "spendUsd": spend_usd,
                    "allowed": False,
                    "code": code,
                    "termsDigest": terms_digest,
                    "budgetScope": self.budget_scope,
                }
            )
        return {
            "ok": False,
            "code": code,
            "error": reason,
            "terms_digest": terms_digest,
            "budget_scope": self.budget_scope,
            "mediation_boundary": GOVERN_MEDIATION_BOUNDARY,
        }


def govern(
    fn: Callable[..., Any],
    *,
    tool_name: Optional[str] = None,
    policy: Optional[Dict[str, Any]] = None,
    scope_id: Optional[str] = None,
    trusted_public_keys: Optional[Sequence[str]] = None,
    revoked_signers: Optional[Iterable[str]] = None,
    max_receipt_age_seconds: float = GOVERN_DEFAULT_RECEIPT_MAX_AGE_SECONDS,
    allow_receipt_replay: bool = False,
    budget_ledger: Optional[GovernBudgetLedger] = None,
    rollback_budget_on_error: bool = False,
    approval_server_url: Optional[str] = None,
    approval_server_headers: Optional[Dict[str, str]] = None,
    now_fn: Optional[Callable[[], float]] = None,
) -> GovernedCallable:
    """2-line drop-in fail-closed governance wrapper for Python agent tools."""
    return GovernedCallable(
        fn,
        tool_name=tool_name,
        policy=policy,
        scope_id=scope_id,
        trusted_public_keys=trusted_public_keys,
        revoked_signers=revoked_signers,
        max_receipt_age_seconds=max_receipt_age_seconds,
        allow_receipt_replay=allow_receipt_replay,
        budget_ledger=budget_ledger,
        rollback_budget_on_error=rollback_budget_on_error,
        approval_server_url=approval_server_url,
        approval_server_headers=approval_server_headers,
        now_fn=now_fn,
    )
