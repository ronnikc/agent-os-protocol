# `agent-os-bridge` (Python 3.10+ Zero-Dependency Client)

Drop-in pure Python standard-library client (`urllib.request`, `json`, `hashlib`, `dataclasses` — **zero third-party pip dependencies**) connecting LangGraph, CrewAI, AutoGen, and OpenAI Agents SDK agents to Agent OS Protocol's non-custodial governance, M-of-N approvals, pluggable x402 facilitators, and EU AI Act / ISO 27001 / SOC 2 Compliance Packs.

## Quickstart (LangGraph / CrewAI)

```python
from agent_os_bridge import AgentOsGovernanceClient

bridge = AgentOsGovernanceClient(
    base_url="http://127.0.0.1:4720",
    lobby_id="local",
    agent_id="langgraph-billing-agent",
)

digest = bridge.compute_terms_digest(
    title="Deploy production release",
    category="merge_readiness",
    terms={"env": "prod", "version": "2.5.0"},
)
facilitators = bridge.list_x402_facilitators()
compliance = bridge.export_compliance_pack("eu-ai-act")
```
