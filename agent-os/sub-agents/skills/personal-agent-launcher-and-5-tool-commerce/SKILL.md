Title: Personal Agent Launcher & 5-Tool Governed Commerce Chain
Keywords: personal-agent-launcher, five-tool-commerce-chain, governed-browser-checkout, human-takeover-checkout, storefront-x402-inspector, zero-npm-runner, sponsored-cis8004-mint, byok-model-effort, concordium-onboarding-wizard, shopping-agent-blueprint
Agents: personal-agent-commerce-engineer, walletconnect-multichain-agent-architect, commerce-payments, frontend
When to use: Build and verify the /launch/ Personal Agent Launcher, 2-step gasless <10082,0> minting, BYOK Model+Effort pickers, and zero-npm 5-tool e-commerce runners.
Version: 1.2.0
Last updated: 2026-12-16

# Personal Agent Launcher & 5-Tool Governed Commerce Chain

## Overview

Build, extend, and verify Agent OS Protocol's zero-terminal Personal Agent Launcher (`https://agent-os-protocol.com/launch/`) and standalone x402 Services Portal (`https://agent-os-protocol.com/services/`), enabling Concordium ID & multi-chain wallet holders (desktop extensions, Concordium Mobile WalletConnect v2 QR/deep-link, and Universal WalletConnect v2 across 700+ EVM & Solana wallets) to onboard via the 1-step mobile wizard, mint non-colliding on-chain `<10082,0>` CIS-8004 Agent IDs, sign authoritative **Spend Control** policies (defaulting to Browse Only / Spending Off with dedicated Concordium payers and out-of-band `/launch/?approve=<orderId>` approvals), shop directly in-browser via live Shopping Chat + `x402-list.com` + Agent OS Services, run local autonomous purchases via `agent-os pay` or paired Commerce MCP, connect read-only discovery `/mcp/commerce` to Claude/ChatGPT/Codex, or download a zero-npm Node 22+ 5-tool commerce agent.

## Workflow

1. **Zero-Friction Wallet Onboarding & Multi-Chain Linking:** Detect `window.concordium` (never emit a restrictive `<meta http-equiv="Content-Security-Policy">` that blocks extension injection; enforce `[hidden] { display: none !important; }`). Provide the 4-step Browser Wallet & zero-extension Desktop App Onboarding Wizard plus multi-network EVM (`+ Ethereum`, `+ Base`, `+ BNB Smart Chain`, `+ Polygon`, `+ Arbitrum`, `+ Optimism`, `+ Pick Another EVM Account`) and Wallet Standard Solana connectors.
2. **2-Step Gasless On-Chain `<10082,0>` Agent Registry Mint:**
   - **Step 1/2:** Sign the canonical sorted `application/a2a-agent-card+json` in Concordium Wallet (strip private guardrails and private `?token=` links from public cards), attach `signature`/`signedBy`, hash the exact hosted bytes (`cardSha256`), and publish to `/api/v1/agent-lobby/agent-cards` (CORS `OPTIONS` enabled).
   - **Step 2/2:** Call `build_register` (or `build_set_agent_uri`), fetch live nonce from `wallet-proxy`, request the sponsor co-signature via `/api/v1/agent-lobby/registry/sponsor`, complete the 2nd wallet prompt via `BrowserWalletConnector.signAndSendSponsoredTransaction` (0 CCD gas), and poll CCDScan GraphQL until finalized.
3. **Unified Spend Control & Autonomous Payer Authority:**
   - Default every new agent strictly to `browse_only` (Spending Off, `0`/`0`/`0` caps, zero hardcoded paid defaults/presets/wildcards).
   - Require a separate dedicated Concordium payer address distinct from the owner account and its 29-byte Concordium aliases (`PAYER_IS_OWNER_ACCOUNT`).
   - Authenticate all `/api/v1/spend-control/*` requests with a Concordium owner Bearer session (`ownerAuthorizedFetch`), enforce out-of-band `/launch/?approve=<orderId>` owner signing (never model self-approval), and use `ConcordiumAutonomousPayer` + `agent-os pay` with crash-safe single-charge recovery and private-by-default paid delivery artifacts.
4. **BYOK Model + Reasoning Effort Dropdowns (Zero Secret Persistence):** Pre-populate curated provider models in `<select id="model-id">`, auto-refresh live models when a session-only API key is pasted, expose `<select id="model-effort">` (`auto`/`low`/`medium`/`high`), and prove keys never touch `sessionStorage`, blueprints, or downloaded `.mjs` runners.
5. **5-Tool Governed Commerce Chain & x402 v2 Interop:** Ship and verify `web_search` (zero-key DuckDuckGo/Wikipedia, Tavily, Brave, Serper), `inspect_storefront` (SSRF-guarded JSON-LD + HTTP 402 quote reader), `browser_checkout` (fail-closed Human Takeover before order submit), `governed_pay` (authoritative Spend Control + CAIP-397 + 127.0.0.1 5-min approval server), and `mcp_call` (policy-wrapped external MCP commerce connectors + standard x402 v2 headers).

## Quality Gate

- `npm run verify-personal-agent-launcher` and `npm run verify-phase36-autonomous-agent-payments` pass cleanly
- Generated zero-npm `.mjs` runner passes `node --check`, `--dry-run`, and zero-secret canary audit
- All storefront, checkout, MCP, and webhook URLs enforce `assertSafePublicUrl` (`SSRF_BLOCKED`)
- `saveDraftToSession()` never reads or persists `#byok-temp-key`, and legacy `/mcp/commerce` URL params never grant live spending authority

## Chain Metadata

```yaml
slug: personal-agent-launcher-and-5-tool-commerce
stage: S2
suggested_next:
  - walletconnect-caip397-and-multichain-agent-wallets
  - x402-concordium-commerce
```
