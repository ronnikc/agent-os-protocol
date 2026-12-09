<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Adopt Agent OS Protocol in 30 Seconds

Drop Agent OS Protocol's non-custodial human `DecisionReceipt` approvals, spend caps, indirect prompt-injection firewall, and offline EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Packs straight into **any** existing AI agent or MCP setup — **zero Agent OS server required**.

---

## Option 1: TypeScript / JavaScript (`npm install`)

Works with Vercel AI SDK, LangGraph.js, OpenAI Agents SDK, Claude Agent SDK, or custom Node.js 22+ agents:

```bash
npm install @agent-os-protocol/governance-bridge @agent-os-protocol/protocol-core
```

```js
import { AgentOsGovernanceBridge, wrapGovernedTool } from '@agent-os-protocol/governance-bridge';

const bridge = new AgentOsGovernanceBridge({
  organizationId: 'my-org',
  lobbyId: 'prod-agents',
  agentId: 'billing-agent',
  maxSpendUsd: 25,
});

const refundTool = wrapGovernedTool({
  bridge,
  toolName: 'issue_refund',
  category: 'billing',
  execute: async ({ orderId, amountUsd }) => ({ refunded: true, orderId, amountUsd }),
});

// Fails closed with canonical termsDigest until a human signs a DecisionReceipt:
const gate = await refundTool({ orderId: 'ORD-42', amountUsd: 19.5 });
console.log(gate.ok, gate.code, gate.termsDigest);
```

See runnable starter: [`examples/vercel-ai-sdk/`](../examples/vercel-ai-sdk/README.md).

---

## Option 2: Python 3.10+ (`pip install`) — Zero Dependencies, Zero Server

Works with LangGraph, CrewAI, AutoGen, or plain Python with **zero third-party pip dependencies**:

```bash
pip install agent-os-bridge
```

```python
from agent_os_bridge import AgentOsGovernanceClient, LocalGovernanceBridge

# Zero-server local mode by default (pass base_url="http://127.0.0.1:4190" for live Panel/Lobby)
client = AgentOsGovernanceClient(
    lobby_id="python-agents",
    agent_id="langgraph-researcher",
    max_spend_usd=25.0,
)

# Fail-closed spend cap enforcement + tamper-evident offline audit bundle
print(client.enforce_spend_cap(amount_usd=15.0, resource="https://api.example/report"))
print(client.enforce_spend_cap(amount_usd=99.0, resource="https://api.example/gpu"))

bundle = client.export_offline_audit_bundle()
assert LocalGovernanceBridge.verify_offline_audit_bundle(bundle)
```

See runnable starter: [`examples/langgraph-python/`](../examples/langgraph-python/README.md).

---

## Option 3: Zero-Code MCP Governance Proxy (Claude Desktop, Cursor, Windsurf)

Wrap **any** existing stdio or Streamable-HTTP MCP server without modifying the client or server:

```bash
npx agent-os mcp-proxy \
  --read-only get_weather,list_files \
  --audit-out .agent-os-audit.json \
  -- node examples/mcp-governance-proxy/mock-upstream-mcp.mjs
```

- Tools in `--read-only` pass through transparently while all upstream outputs are scrubbed by `InboundPromptFirewall` (defanging indirect prompt injections and redacting leaked API keys).
- Every unlisted tool defaults to `mutating` and fails closed with JSON-RPC `-32001 APPROVAL_REQUIRED` + canonical `termsDigest` until a verified human `DecisionReceipt` is supplied.

See runnable starter: [`examples/mcp-governance-proxy/`](../examples/mcp-governance-proxy/README.md).

---

## Full-Stack Health Check (`agent-os doctor --full`)

Check Node 22, rootless OS sandbox, Chrome/Edge CDP availability, local LLMs, SQLite WAL Lobby readiness, MCP Proxy, and CycloneDX 1.5 SBOM status in one command:

```bash
npx agent-os doctor --full
# Add --online to include read-only Fizzl x402 /supported reachability checks:
npx agent-os doctor --full --online
```

## Published Public Packages

| Registry | Package | Install |
| :--- | :--- | :--- |
| npmjs | `@agent-os-protocol/protocol-core` | `npm install @agent-os-protocol/protocol-core` |
| npmjs | `@agent-os-protocol/lobby-client` | `npm install @agent-os-protocol/lobby-client` |
| npmjs | `@agent-os-protocol/concordium-commerce` | `npm install @agent-os-protocol/concordium-commerce` |
| npmjs | `@agent-os-protocol/local-wallet` | `npm install @agent-os-protocol/local-wallet` |
| npmjs | `@agent-os-protocol/governance-bridge` | `npm install @agent-os-protocol/governance-bridge` |
| PyPI | `agent-os-bridge` | `pip install agent-os-bridge` |
