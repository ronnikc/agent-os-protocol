<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Zero-Code MCP Governance Proxy Starter (`agent-os mcp-proxy`)

Wrap **any** existing stdio or Streamable-HTTP MCP server (for Claude Desktop, Cursor, Windsurf, LangGraph, CrewAI) with Agent OS Protocol's:
- Default-deny mutating tool classification (explicit `--read-only` allowlist)
- Fail-closed cryptographic `DecisionReceipt` mutation gate (`-32001 APPROVAL_REQUIRED` + canonical `termsDigest`)
- `InboundPromptFirewall` indirect prompt-injection defanging & secret redaction on upstream tool outputs
- Tamper-evident `.agent-os-audit.json` & EU AI Act / ISO 27001 / SOC 2 Compliance Pack output

## Run the interactive demo

```bash
node examples/mcp-governance-proxy/run-demo.mjs
```

## Wrap any existing MCP server via CLI

```bash
npx agent-os mcp-proxy \
  --read-only get_weather,list_files \
  --audit-out .agent-os-audit.json \
  -- node examples/mcp-governance-proxy/mock-upstream-mcp.mjs
```

## Claude Desktop / Cursor MCP config snippet

```json
{
  "mcpServers": {
    "governed-server": {
      "command": "npx",
      "args": [
        "agent-os",
        "mcp-proxy",
        "--read-only",
        "get_weather",
        "--audit-out",
        ".agent-os-audit.json",
        "--",
        "node",
        "examples/mcp-governance-proxy/mock-upstream-mcp.mjs"
      ]
    }
  }
}
```
