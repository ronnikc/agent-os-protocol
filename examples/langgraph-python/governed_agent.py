#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""
LangGraph / CrewAI Python governance starter using `agent-os-bridge`.

Runs completely offline with ZERO server required by default (`LocalGovernanceBridge`),
or connects to an optional remote Agent OS Panel / Lobby when `AGENT_OS_LOBBY_URL` is set.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

# Allow running straight from a cloned repo even before `pip install agent-os-bridge`
REPO_SDK_DIR = Path(__file__).resolve().parents[2] / "sdks" / "python" / "agent_os_bridge"
if REPO_SDK_DIR.exists() and str(REPO_SDK_DIR) not in sys.path:
    sys.path.insert(0, str(REPO_SDK_DIR))

from agent_os_bridge import AgentOsGovernanceClient, LocalGovernanceBridge  # noqa: E402


def main() -> None:
    lobby_url = os.environ.get("AGENT_OS_LOBBY_URL") or None
    client = AgentOsGovernanceClient(
        base_url=lobby_url,
        lobby_id="python-starter",
        agent_id="langgraph-research-agent",
        max_spend_usd=25.0,
    )

    terms = {"tool": "publish_report", "target": "q4-summary", "amountUsd": 15.0}
    digest = AgentOsGovernanceClient.compute_terms_digest(
        title="Publish Q4 summary",
        category="tool_execution",
        terms=terms,
    )
    print(f"1. Canonical terms_digest: {digest}")

    # Enforce spend cap fail-closed locally (zero server needed)
    ok_check = client.enforce_spend_cap(amount_usd=15.0, resource="https://api.example/report")
    denied_check = client.enforce_spend_cap(amount_usd=99.0, resource="https://api.example/gpu")
    print(
        "2. Spend cap checks:",
        json.dumps({"within_cap": ok_check["ok"], "over_cap_blocked": not denied_check["ok"]}),
    )

    # Export and offline-verify tamper-evident audit bundle
    bundle = client.export_offline_audit_bundle()
    verified = LocalGovernanceBridge.verify_offline_audit_bundle(bundle)
    print("3. Offline audit bundle verified:", json.dumps({"valid": verified, "refusals": len(bundle["refusals"])}))


if __name__ == "__main__":
    main()
