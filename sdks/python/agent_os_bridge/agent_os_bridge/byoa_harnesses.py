# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital
"""Zero-dependency Python BYOA framework harnesses for PydanticAI, LlamaIndex,
AWS Strands, and AG2 / AutoGen (Phase 31 / AO-31B)."""

from __future__ import annotations

from typing import Any, Callable, Dict, Optional


def _wrap_byoa_python_tool(
    framework: str,
    bridge: Any,
    tool_name: str,
    fn: Callable[..., Any],
) -> Callable[..., Any]:
    full_name = f"{framework}:{tool_name}"
    governed = bridge.wrap_governed_callable(full_name, f"byoa_{framework}", fn)

    def wrapped(
        args: Dict[str, Any],
        *,
        decision_receipt: Optional[Dict[str, Any]] = None,
    ) -> Any:
        res = governed(dict(args), decision_receipt=decision_receipt)
        if not res.get("ok"):
            raise PermissionError(f"{res.get('code', 'APPROVAL_REQUIRED')}: {res.get('error', 'Refused')}")
        return res["result"]

    wrapped.__name__ = f"governed_{framework}_{tool_name}"
    return wrapped


def wrap_pydantic_ai_tool(bridge: Any, tool_name: str, fn: Callable[..., Any]) -> Callable[..., Any]:
    return _wrap_byoa_python_tool("pydantic_ai", bridge, tool_name, fn)


def wrap_llamaindex_tool(bridge: Any, tool_name: str, fn: Callable[..., Any]) -> Callable[..., Any]:
    return _wrap_byoa_python_tool("llamaindex", bridge, tool_name, fn)


def wrap_strands_tool(bridge: Any, tool_name: str, fn: Callable[..., Any]) -> Callable[..., Any]:
    return _wrap_byoa_python_tool("aws_strands", bridge, tool_name, fn)


def wrap_ag2_tool(bridge: Any, tool_name: str, fn: Callable[..., Any]) -> Callable[..., Any]:
    return _wrap_byoa_python_tool("ag2", bridge, tool_name, fn)
