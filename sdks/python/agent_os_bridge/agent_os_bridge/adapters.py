# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""Zero-dependency drop-in framework adapters for Python agent stacks (Phase 27 — AO-27B).

Compatible via duck-typing with LangGraph / LangChain, CrewAI, OpenAI Agents SDK, and Google ADK
without adding any third-party runtime dependencies to `agent-os-bridge`.
"""

from __future__ import annotations

from typing import Any, Callable, Dict, Iterable, Optional, Sequence


def wrap_langgraph_tool(
    bridge: Any,
    fn: Callable[..., Any],
    *,
    tool_name: Optional[str] = None,
    category: str = "tool_execution",
    read_only: bool = False,
) -> Callable[..., Any]:
    """Wraps a LangGraph / LangChain tool callable with fail-closed Agent OS DecisionReceipt gating."""
    name = tool_name or getattr(fn, "__name__", "langgraph_tool")
    governed = bridge.wrap_governed_callable(name, category, fn)

    def _governed(
        tool_input: Dict[str, Any],
        *,
        decision_receipt: Optional[Dict[str, Any]] = None,
    ) -> Any:
        if read_only:
            return fn(tool_input)
        res = governed(tool_input, decision_receipt=decision_receipt)
        if not res.get("ok"):
            raise PermissionError(f"{res.get('code', 'APPROVAL_REQUIRED')}: {res.get('error', 'Refused')}")
        return res["result"]

    _governed.__name__ = name
    return _governed


def wrap_crewai_tool(
    bridge: Any,
    tool_obj: Any,
    *,
    category: str = "tool_execution",
) -> Callable[..., Any]:
    """Wraps a CrewAI BaseTool-like object exposing `.name` and `._run(**kwargs)` or `.run(**kwargs)`."""
    name = str(getattr(tool_obj, "name", "crewai_tool"))
    runner = getattr(tool_obj, "_run", None) or getattr(tool_obj, "run", None)
    if runner is None:
        raise TypeError("CrewAI tool object must expose ._run or .run")

    governed = bridge.wrap_governed_callable(name, category, lambda args: runner(**args))

    def _run_governed(
        *,
        decision_receipt: Optional[Dict[str, Any]] = None,
        **kwargs: Any,
    ) -> Any:
        res = governed(kwargs, decision_receipt=decision_receipt)
        if not res.get("ok"):
            raise PermissionError(f"{res.get('code', 'APPROVAL_REQUIRED')}: {res.get('error', 'Refused')}")
        return res["result"]

    return _run_governed


def create_openai_agents_guardrail(
    bridge: Any,
    *,
    read_only_tools: Optional[Sequence[str]] = None,
    category: str = "tool_execution",
) -> Callable[[str, Dict[str, Any], Optional[Dict[str, Any]]], Dict[str, Any]]:
    """Returns an OpenAI Agents SDK guardrail returning `tripwire_triggered` on unapproved calls."""
    allowed = set(read_only_tools or ())

    def _guardrail(
        tool_name: str,
        args: Dict[str, Any],
        decision_receipt: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        if tool_name in allowed:
            return {"tripwire_triggered": False, "ok": True, "tool_name": tool_name}
        governed = bridge.wrap_governed_callable(tool_name, category, lambda _args: True)
        res = governed(args, decision_receipt=decision_receipt)
        if not res.get("ok"):
            return {
                "tripwire_triggered": True,
                "ok": False,
                "tool_name": tool_name,
                "code": res.get("code"),
                "reason": res.get("error"),
                "terms_digest": res.get("terms_digest"),
            }
        return {
            "tripwire_triggered": False,
            "ok": True,
            "tool_name": tool_name,
            "terms_digest": res.get("terms_digest"),
        }

    return _guardrail


def create_google_adk_plugin(
    bridge: Any,
    *,
    read_only_tools: Optional[Iterable[str]] = None,
    category: str = "tool_execution",
) -> Dict[str, Any]:
    """Returns a Google ADK `before_tool_callback` plugin dict enforcing Agent OS governance."""
    allowed = set(read_only_tools or ())

    def before_tool_callback(
        tool_name: str,
        args: Dict[str, Any],
        tool_context: Optional[Dict[str, Any]] = None,
    ) -> Optional[Dict[str, Any]]:
        if tool_name in allowed:
            return None  # Returning None allows ADK tool execution
        receipt = (tool_context or {}).get("decision_receipt")
        governed = bridge.wrap_governed_callable(tool_name, category, lambda _args: True)
        res = governed(args, decision_receipt=receipt)
        if not res.get("ok"):
            return {
                "blocked": True,
                "code": res.get("code"),
                "error": res.get("error"),
                "terms_digest": res.get("terms_digest"),
            }
        return None

    return {
        "name": "agent-os-adk-governance",
        "before_tool_callback": before_tool_callback,
    }
