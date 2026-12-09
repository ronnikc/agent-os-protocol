<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# LangGraph / CrewAI Python Governance Starter (`agent-os-bridge`)

Zero-dependency Python 3.10+ governance starter using `agent-os-bridge` from PyPI:
- Runs **100% locally with zero server required** (`LocalGovernanceBridge`)
- Optional remote Agent OS Panel / Lobby toggle (`AGENT_OS_LOBBY_URL`)
- Enforces spend caps, computes canonical `terms_digest`, and exports/verifies tamper-evident `.agent-os-audit.json` bundles

## Install from PyPI

```bash
pip install agent-os-bridge
```

## Run (Zero-Server Mode)

```bash
python examples/langgraph-python/governed_agent.py
```

## Run with Optional Remote Agent OS Lobby

```bash
AGENT_OS_LOBBY_URL=http://127.0.0.1:4190 python examples/langgraph-python/governed_agent.py
```
