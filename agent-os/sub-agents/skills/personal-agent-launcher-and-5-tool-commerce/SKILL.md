Title: Personal Agent Launcher & 5-Tool Governed Commerce Chain
Keywords: personal-agent-launcher, five-tool-commerce-chain, governed-browser-checkout, human-takeover-checkout, storefront-x402-inspector, zero-npm-runner, sponsored-cis8004-mint, byok-model-effort, concordium-onboarding-wizard, shopping-agent-blueprint
Agents: personal-agent-commerce-engineer, walletconnect-multichain-agent-architect, commerce-payments, frontend
When to use: Build and verify the /launch/ Personal Agent Launcher, 2-step gasless <10082,0> minting, BYOK Model+Effort pickers, and zero-npm 5-tool e-commerce runners.
Version: 1.1.0
Last updated: 2026-12-16

# Personal Agent Launcher & 5-Tool Governed Commerce Chain

## Overview

Build, extend, and verify Agent OS Protocol's zero-terminal Personal Agent Launcher (`https://agent-os-protocol.com/launch/`), enabling Concordium ID & multi-chain wallet holders (desktop extensions, Concordium Mobile WalletConnect v2 QR/deep-link, and Universal WalletConnect v2 across 700+ EVM & Solana wallets) to onboard via the 1-step mobile wizard, mint non-colliding on-chain `<10082,0>` CIS-8004 Agent IDs, shop directly in-browser via live Shopping Chat + `x402-list.com` + Agent OS Marketplace services, connect in 1 click to Claude Desktop/Claude.ai, ChatGPT Apps, and Codex (with step-by-step Custom Connector/Plugin help), or download a zero-npm Node 22+ 5-tool commerce agent.

## Workflow

1. **Zero-Friction Wallet Onboarding & Multi-Chain Linking:** Detect `window.concordium` (never emit a restrictive `<meta http-equiv="Content-Security-Policy">` that blocks extension injection; enforce `[hidden] { display: none !important; }`). Provide the 4-step Browser Wallet & zero-extension Desktop App Onboarding Wizard plus multi-network EVM (`+ Ethereum`, `+ Base`, `+ BNB Smart Chain`, `+ Polygon`, `+ Arbitrum`, `+ Optimism`, `+ Pick Another EVM Account`) and Wallet Standard Solana connectors.
2. **2-Step Gasless On-Chain `<10082,0>` Agent Registry Mint:**
   - **Step 1/2:** Sign the canonical sorted `application/a2a-agent-card+json` in Concordium Wallet, attach `signature`/`signedBy`, hash the exact hosted bytes (`cardSha256`), and publish to `/api/v1/agent-lobby/agent-cards` (CORS `OPTIONS` enabled).
   - **Step 2/2:** Call `build_register` (or `build_set_agent_uri`), fetch live nonce from `wallet-proxy`, request the sponsor co-signature via `/api/v1/agent-lobby/registry/sponsor`, complete the 2nd wallet prompt via `BrowserWalletConnector.signAndSendSponsoredTransaction` (0 CCD gas), and poll CCDScan GraphQL until finalized.
3. **BYOK Model + Reasoning Effort Dropdowns (Zero Secret Persistence):** Pre-populate curated provider models in `<select id="model-id">`, auto-refresh live models when a session-only API key is pasted, expose `<select id="model-effort">` (`auto`/`low`/`medium`/`high`), and prove keys never touch `sessionStorage`, blueprints, or downloaded `.mjs` runners.
4. **5-Tool Governed Commerce Chain:** Ship and verify `web_search` (zero-key DuckDuckGo/Wikipedia, Tavily, Brave, Serper), `inspect_storefront` (SSRF-guarded JSON-LD + HTTP 402 quote reader), `browser_checkout` (fail-closed Human Takeover before order submit), `governed_pay` (caps + CAIP-397 + 127.0.0.1 5-min approval server), and `mcp_call` (policy-wrapped external MCP commerce connectors).

## Quality Gate

- `npm run verify-personal-agent-launcher` passes 4/4 checks cleanly
- Generated zero-npm `.mjs` runner passes `node --check`, `--dry-run`, and zero-secret canary audit
- All storefront, checkout, MCP, and webhook URLs enforce `assertSafePublicUrl` (`SSRF_BLOCKED`)
- `saveDraftToSession()` never reads or persists `#byok-temp-key`

## Chain Metadata

```yaml
slug: personal-agent-launcher-and-5-tool-commerce
stage: S2
suggested_next:
  - walletconnect-caip397-and-multichain-agent-wallets
  - x402-concordium-commerce
```
