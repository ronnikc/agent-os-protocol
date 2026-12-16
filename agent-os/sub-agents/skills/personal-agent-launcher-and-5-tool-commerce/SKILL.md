Title: Personal Agent Launcher & 5-Tool Governed Commerce Chain
Keywords: personal-agent-launcher, five-tool-commerce-chain, governed-browser-checkout, human-takeover-checkout, storefront-x402-inspector, zero-npm-runner, sponsored-cis8004-mint, byok-model-effort, concordium-onboarding-wizard, shopping-agent-blueprint
Agents: personal-agent-commerce-engineer, walletconnect-multichain-agent-architect, commerce-payments, frontend
When to use: Build and verify the /launch/ Personal Agent Launcher, dual website-only Hosted + Dedicated funding UX, explicit Spend Control expiry/signing, 2-step gasless <10082,0> minting, and zero-npm 5-tool e-commerce runners.
Version: 1.3.0
Last updated: 2026-12-17

# Personal Agent Launcher & 5-Tool Governed Commerce Chain

## Overview

Build, extend, and verify Agent OS Protocol's zero-terminal Personal Agent Launcher (`https://agent-os-protocol.com/launch/`) and standalone x402 Services Portal (`https://agent-os-protocol.com/services/`), supporting **both** website-only Concordium Mainnet autonomous spending modes — **Hosted Mainnet Balance** (browser-closed autonomous execution with pinned-origin withdrawals) and **Dedicated Self-Custody Payer** (via the isolated-origin `wallet.agent-os-protocol.com` vault) — plus 2-step gasless `<10082,0>` CIS-8004 Agent ID minting with avatars, global passkey/wallet session reuse, canonical 3-line Concordium Spend Control policy signing, live Shopping Chat, and zero-npm 5-tool runners.

## Workflow

1. **Zero-Friction Onboarding & Global Passkey/Wallet Session:** Detect `window.concordium` (never emit a restrictive `<meta http-equiv="Content-Security-Policy">` on `/launch/` that blocks extension injection; enforce `[hidden] { display: none !important; }`). Share authenticated wallet/passkey state cleanly across `/launch/`, `/services/`, and `/marketplace/`, and expose multi-network EVM, Solana, and WalletConnect v2 bindings.
2. **2-Step Gasless `<10082,0>` Agent Registry Mint & Avatar Binding:**
   - **Step 1/2:** Sign canonical sorted `application/a2a-agent-card+json` (with optional uploaded or AI-generated avatar + default placeholder; strip private guardrails and private retrieval tokens from public cards) and publish to `/api/v1/agent-lobby/agent-cards`.
   - **Step 2/2:** Build register/update payload, request sponsor co-signature via `/api/v1/agent-lobby/registry/sponsor`, complete sponsored transaction (0 CCD gas), and poll CCDScan until finalized.
3. **Zero-Preset Spend Control & Dual Website-Only Funding UX:**
   - Default every new agent strictly to `browse_only` (`0` caps, blank optional/funding inputs — NEVER prefill positive monetary limits, suggested funding amounts, or automatic fee increases).
   - Default Spend Control expiry to explicit `"Select expiry…"` with presets + custom `datetime-local` input (no arbitrary 365-day cap) and `"Keep current expiry"` when editing an active policy; sign the exact canonical 3-line Concordium policy message.
   - Require separate dedicated payer addresses (rejecting owner account and 29-byte aliases), header-only private artifact retrieval (`Authorization` Bearer + `Blob` preview, never `?token=` URLs), explicit Retry Delivery on missing/404 artifacts, and read-only `View Case <caseId>` buttons for delivered or already-tracked cases (never posting `/refund` on already-delivered orders).
4. **BYOK Model + Reasoning Effort Dropdowns (Zero Secret Persistence):** Auto-fetch capability-tagged provider models when a session-only API key is pasted, expose reasoning effort (`auto`/`low`/`medium`/`high`), and prove temporary keys never touch `sessionStorage`, blueprints, or downloaded `.mjs` runners.
5. **5-Tool Governed Commerce Chain & x402 v2 Interop:** Ship and verify `web_search`, `inspect_storefront`, `browser_checkout` (fail-closed Human Takeover), `governed_pay`, and `mcp_call` (plus paired 5-min Commerce MCP and `agent-os pay`).

## Quality Gate

- `npm run verify-personal-agent-launcher`, `npm run verify-phase36-autonomous-agent-payments`, and `npm run verify-pr-d2-isolated-wallet-signer` pass cleanly
- Live Browser QA confirms HTTP 200, 0 console errors, explicit `"Select expiry…"` default, zero positive prefilled monetary inputs, and clean Step 4 rendering
- `saveDraftToSession()` never persists `#byok-temp-key`, and storage allowlists reject secret material

## Chain Metadata

```yaml
slug: personal-agent-launcher-and-5-tool-commerce
stage: S2
suggested_next:
  - authoritative-spend-control-and-order-engine
  - isolated-origin-browser-wallet-vault
```
