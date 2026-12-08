<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 18.0.0 — Live npm (`@agent-os-protocol/*`) + PyPI (`agent-os-bridge`) Launch & Zero-Code MCP Governance Proxy (`AO-18A`)

## Goal
Complete the official package scope migration to `@agent-os-protocol/*` for npmjs and wire PyPI OIDC Trusted Publishing for `agent-os-bridge`, then ship **`agent-os mcp-proxy`** so any MCP client (Claude Desktop, Cursor, Windsurf, LangGraph, CrewAI) can wrap any existing MCP server with Agent OS governance in 1 command without changing agent code.

## Deliverables
1. **Official Public Registry Scope & PyPI Workflow:**
   - Migrate all 5 public standalone SDKs to `@agent-os-protocol/{protocol-core,lobby-client,concordium-commerce,local-wallet,governance-bridge}` atomically across workspace manifests, imports, `verify-sdk-packages.ts`, and `.github/workflows/publish-sdk.yml`.
   - Add Python wheel + sdist build and PyPI OIDC Trusted Publishing job (`pypa/gh-action-pypi-publish`) for `sdks/python/agent_os_bridge/` (`agent-os-bridge`).
2. **Universal Zero-Code MCP Governance Proxy (`packages/governance-bridge/src/mcp-proxy.ts`, CLI `agent-os mcp-proxy`):**
   - JSON-RPC `2024-11-05` proxy wrapping any stdio or Streamable-HTTP MCP server.
   - Default-deny mutating tool classification (explicit read-only allowlist), `PolicyRuleSet` + `AgentDelegationGrant` preflight, fail-closed `DecisionReceipt` gate (`-32001 APPROVAL_REQUIRED` + canonical `terms_digest`), `InboundPromptFirewall` sanitization on all upstream tool outputs, and automatic `.agent-os-audit.json` / Compliance Pack recording.
3. **Runnable Starter Kits (`examples/`):**
   - `examples/langgraph-python/` (zero-server `LocalGovernanceBridge` + optional hosted Lobby toggle)
   - `examples/vercel-ai-sdk/` (`@agent-os-protocol/governance-bridge` `wrapGovernedTool`)
   - `examples/mcp-governance-proxy/` (zero-code stdio MCP server wrapper demo)
4. **Verification (`agent-os/scripts/verify-mcp-proxy.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies read-only tool pass-through, fail-closed mutating tool rejection without `DecisionReceipt`, pass with verified Ed25519 receipt, indirect prompt-injection defanging & secret redaction on upstream MCP tool output, and offline audit bundle verification.
