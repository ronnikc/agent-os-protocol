Title: Thread Workbench & Hosted Commerce MCP Apps
Keywords: thread-workbench-manager, parallel-model-compare, inline-diff-to-pr, governance-permission-modes, hosted-commerce-mcp, claude-mcpb-manifest, chatgpt-codex-plugin, dual-rail-checkout-router, x402-list-discovery, non-removable-receipt-gate
Agents: thread-workbench-and-commerce-mcp-engineer, x402-merchant-and-marketplace-architect, personal-agent-commerce-engineer, frontend
When to use: Build or verify T3 worktree Thread Workbench, hosted Commerce MCP (/mcp/commerce), Claude/ChatGPT/Codex apps, Dual-Rail checkout, and x402-list discovery.
Version: 1.0.0
Last updated: 2026-12-16

# Thread Workbench & Hosted Commerce MCP Apps

## Overview

Implement and verify Agent OS Protocol's T3-inspired multi-model worktree Thread Workbench (`packages/protocol-core/src/thread-workbench.ts`) and non-custodial Agent OS Commerce MCP server (`packages/concordium-commerce/src/commerce-mcp-server.ts`, `POST /mcp/commerce`), connecting users' Concordium-backed shopping agents into Claude Desktop/Claude.ai, ChatGPT Apps, and Codex with zero private key custody.

## Workflow

1. **T3-Inspired Thread Workbench Governance:** Maintain isolated Git worktree threads, mid-thread model handoffs, parallel 2–4 model worktree compare, SHA-256 diff recording, 1-click PR planning, and 4 permission modes (`supervised`, `auto-accept-edits`, `policy-auto`, `full-access`) where financial spends, PR pushes, and destructive deletions remain permanently gated by verified `DecisionReceipt`s (`GOVERNANCE_RECEIPT_NON_REMOVABLE`).
2. **Hosted & Local Commerce MCP (`2025-03-26`):** Serve both `agent-os commerce mcp|connect` (stdio) and hosted Streamable-HTTP `OPTIONS/GET/POST /mcp/commerce` (`Mcp-Session-Id`, CORS `204`, `custodialKeys: false`) exposing `discover_x402_services`, `get_state_of_x402`, `inspect_storefront_quote`, `evaluate_dual_rail_checkout`, `check_spend_budget` (with explicit `sellerPolicy`), and `prove_buyer_eligibility`.
3. **Dual-Rail Checkout Router & Zero-Secret Client Connectors:** Route cleanly between governed x402 crypto, host tokenized fiat cards (OpenAI ChatGPT Wallet compatible), and Web2 Human Takeover while failing closed on raw PANs (`DUAL_RAIL_CARD_PAN_FORBIDDEN`) and SSRF (`COMMERCE_SSRF_BLOCKED`). Generate zero-secret `.mcpb.json` manifests and step-by-step Custom Connector / Plugin instructions in `/launch/`.
4. **Concordium-First Live Discovery:** Merge live verified Agent OS Marketplace Concordium & multi-chain services ahead of `x402-list.com` inside `discover_x402_services` and `/launch/` Step 3 so Concordium-only sessions always find live verified services.

## Quality Gate

- `npm run verify-phase34-workbench-commerce-mcp` passes all Thread Workbench, Dual-Rail, `/mcp/commerce`, and `/launch/` zero-secret checks
- `check_spend_budget` explicitly reports `sellerPolicy` and `sellerPolicyExplanation`
- `discover_x402_services` with `chains=ccd:mainnet` returns live verified Concordium marketplace services

## Chain Metadata

```yaml
slug: thread-workbench-and-commerce-mcp-apps
stage: S2
suggested_next:
  - x402-service-merchant-and-marketplace
  - personal-agent-launcher-and-5-tool-commerce
```
