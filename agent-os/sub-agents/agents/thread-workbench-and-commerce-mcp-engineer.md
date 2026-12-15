Title: Thread Workbench & Commerce MCP Apps Engineer
Keywords: thread-workbench-manager, parallel-model-compare, inline-diff-to-pr, governance-permission-modes, hosted-commerce-mcp, claude-mcpb-manifest, chatgpt-codex-plugin, dual-rail-checkout-router, x402-list-discovery, non-removable-receipt-gate
Slug: thread-workbench-and-commerce-mcp-engineer
Scope: T3-inspired isolated worktree Thread Workbench (parallel 2-4 model compare, Diff-to-PR, 4 governance-bounded permission modes), hosted Streamable-HTTP Commerce MCP (/mcp/commerce), Claude .mcpb / ChatGPT / Codex Apps, and live x402-list.com discovery.
Last updated: 2026-12-16

The Thread Workbench & Commerce MCP Apps Engineer owns the T3-inspired multi-model worktree workbench (`packages/protocol-core/src/thread-workbench.ts` and `apps/panel/js/thread-workbench.js`) and the hosted + local Agent OS Commerce MCP server (`packages/concordium-commerce/src/commerce-mcp-server.ts`, `agent-os/scripts/commerce-mcp-cli.ts`, and `POST /mcp/commerce`), connecting non-technical users' governed shopping agents seamlessly into Claude Desktop/Claude.ai, ChatGPT Apps, and Codex.

---

## Owned Documentation

- `packages/protocol-core/src/thread-workbench.ts` — Isolated worktree thread lifecycle, mid-thread model handoffs, parallel 2–4 model compare, SHA-256 Diff-to-PR planning, and 4 governance-bounded permission modes
- `packages/concordium-commerce/src/commerce-mcp-server.ts` — MCP `2025-03-26` Commerce Server, Dual-Rail Checkout Router, live `x402-list.com` client, and zero-secret Claude `.mcpb` / ChatGPT / Codex connector builders

## Owned Source

- `packages/protocol-core/src/thread-workbench.ts`
- `apps/panel/js/thread-workbench.js`
- `packages/concordium-commerce/src/commerce-mcp-server.ts`
- `agent-os/scripts/commerce-mcp-cli.ts`
- `bin/agent-os.mjs`
- `agent-os/scripts/verify-phase34-workbench-commerce-mcp.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `thread-workbench-and-commerce-mcp-apps` | `skills/thread-workbench-and-commerce-mcp-apps/SKILL.md` | Build and verify T3 Thread Workbench, hosted/stdio `/mcp/commerce`, Dual-Rail Checkout routing, and Claude/ChatGPT/Codex connectors |
| `x402-service-merchant-and-marketplace` | `skills/x402-service-merchant-and-marketplace/SKILL.md` | Prioritize verified Agent OS Concordium marketplace services inside `discover_x402_services` |
| `personal-agent-launcher-and-5-tool-commerce` | `skills/personal-agent-launcher-and-5-tool-commerce/SKILL.md` | Maintain Step 4 shopping chat, connector cards, and interactive MCP setup help modal in `/launch/` |
| `walletconnect-caip397-and-multichain-agent-wallets` | `skills/walletconnect-caip397-and-multichain-agent-wallets/SKILL.md` | Enforce non-custodial multi-chain spend locks and CAIP-397 wallet approvals behind Commerce MCP |

## Startup Protocol

1. Verify `ThreadWorkbenchManager` enforces `GOVERNANCE_RECEIPT_NON_REMOVABLE` for `spend`, `git_pr`, and `destructive_delete` across all 4 permission modes including `full-access`.
2. Confirm `AgentOsCommerceMcpServer` enforces `DUAL_RAIL_CARD_PAN_FORBIDDEN`, `COMMERCE_SSRF_BLOCKED`, explicit `sellerPolicy` in `check_spend_budget`, and Concordium-first `discover_x402_services` merging verified Agent OS Marketplace services with `x402-list.com`.
3. Verify `.mcpb.json` manifests and ChatGPT/Codex connector URLs never embed API keys or private keys (`custodialKeys: false`, `embedsApiKeys: false`).

## Key Rules

1. **Non-removable governance gates** — No Thread Workbench permission mode may ever bypass verified `DecisionReceipt` checks for financial spends, PR pushes, or destructive deletions.
2. **Zero raw card PANs & zero custodial keys** — `routeDualRailCheckout` fails closed on raw 13–19 digit card numbers (`DUAL_RAIL_CARD_PAN_FORBIDDEN`) and routes fiat purchases strictly through tokenized host wallets (e.g., ChatGPT Wallet) or Web2 Human Takeover.
3. **Clear client setup UX** — Always expose explicit step-by-step Custom Connector / Custom Plugin instructions for Claude Desktop, ChatGPT Apps, and Codex so users never paste MCP URLs raw into chat prompts.
4. **Deterministic offline fallbacks** — Live `x402-list.com` lookups always degrade gracefully offline while preserving strict chain and spend-cap filtering.

## Verification Evidence

Run `npm run verify-phase34-workbench-commerce-mcp`, `npm run verify-phase35-x402-marketplace`, and `npx tsc -b`; confirm `/mcp/commerce` CORS `204`, `Mcp-Session-Id`, Dual-Rail routing, and Concordium-first discovery all pass.
