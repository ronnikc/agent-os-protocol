# `agent-os-bridge` (Python 3.10+ Zero-Dependency Client)

Pure Python standard-library governance bridge (`urllib.request`, `json`, `hashlib`, `dataclasses` — **zero third-party pip dependencies**) for LangGraph, CrewAI, AutoGen, and OpenAI Agents SDK.

## Operating Modes

1. **Zero-Server In-Process Mode (`LocalGovernanceBridge`):** Gate Python tools on `DecisionReceipt`s, enforce `max_spend_usd` caps, and export SHA-256 tamper-evident offline audit bundles with **no Agent OS server running**.
2. **Remote / Hosted Lobby Mode (`AgentOsGovernanceClient(base_url=...)`):** Point at the hosted Lobby (`https://lobby.agent-os-protocol.com`) or your self-hosted Agent OS Panel (`http://127.0.0.1:4720`) to evaluate remote `PolicyRuleSet`s, query x402 facilitators, and export EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Packs.

## Installation

> **Registry status:** PyPI publishing (`agent-os-bridge`) is in progress. Install directly from GitHub today:

```bash
pip install "git+https://github.com/ronnikc/agent-os-protocol.git#subdirectory=sdks/python/agent_os_bridge"
```

## Quickstart — Zero-Server In-Process

```python
from agent_os_bridge import LocalGovernanceBridge

bridge = LocalGovernanceBridge(agent_id="crewai-billing", max_spend_usd=25.0)
safe_deploy = bridge.wrap_governed_callable(
    "deploy_release", "merge_readiness", lambda args: {"deployed": args["version"]}
)

blocked = safe_deploy({"version": "2.5.0"})  # fails closed: APPROVAL_REQUIRED
audit = bridge.export_offline_audit_bundle() # tamper-evident JSON, zero server needed
```

## Quickstart — Connected to Hosted or Local Agent OS Server

```python
from agent_os_bridge import AgentOsGovernanceClient

client = AgentOsGovernanceClient(
    base_url="http://127.0.0.1:4720",  # or "https://lobby.agent-os-protocol.com"
    lobby_id="local",
    agent_id="langgraph-billing-agent",
)
facilitators = client.list_x402_facilitators()
compliance = client.export_compliance_pack("eu-ai-act")
```
