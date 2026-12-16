Title: Personal Agent Launcher & Governed Commerce Engineer
Keywords: personal-agent-launcher, five-tool-commerce-chain, governed-browser-checkout, human-takeover-checkout, storefront-x402-inspector, zero-npm-runner, sponsored-cis8004-mint, byok-model-effort, concordium-onboarding-wizard, shopping-agent-blueprint
Slug: personal-agent-commerce-engineer
Scope: Personal Agent Launcher (/launch/), 2-step gasless <10082,0> CIS-8004 minting, 5-tool governed e-commerce chain with Human Takeover, BYOK Model+Effort, and zero-npm runners.
Last updated: 2026-12-17

The Personal Agent Launcher & Governed Commerce Engineer builds and maintains the non-technical `/launch/` experience (`apps/website/launch/`), its dual website-only Concordium Mainnet autonomous spending modes (Hosted Mainnet Balance + Dedicated Self-Custody Payer via `wallet.agent-os-protocol.com`), explicit zero-preset Spend Control signing, 2-step gasless `<10082,0>` CIS-8004 Agent Registry minting with avatars, global passkey/wallet session reuse, curated BYOK Model + Reasoning Effort selection, and standalone zero-npm Node 22+ `.mjs` 5-tool commerce runners.

---

## Owned Documentation

- `apps/website/launch/index.html` — Non-technical 4-step Personal Agent Launcher UI with Concordium Onboarding Wizard, Multi-EVM Bar, 2-step CIS-8004 Mint card, and BYOK Model + Reasoning Effort selectors
- `apps/website/launch/runner-template.js` — Zero-npm 1-file Node 22+ personal agent runner and secret-free `.agent-os-launcher.json` blueprint generator

## Owned Source

- `apps/website/launch/index.html`
- `apps/website/launch/app.js`
- `apps/website/launch/runner-template.js`
- `apps/website/server.ts`
- `agent-os/scripts/verify-personal-agent-launcher.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `personal-agent-launcher-and-5-tool-commerce` | `skills/personal-agent-launcher-and-5-tool-commerce/SKILL.md` | Build and verify the /launch/ UX, 2-step gasless <10082,0> minting, BYOK Model+Effort dropdowns, and 5-tool e-commerce zero-npm runner |
| `walletconnect-caip397-and-multichain-agent-wallets` | `skills/walletconnect-caip397-and-multichain-agent-wallets/SKILL.md` | Bind Concordium, multi-network EVM, and Wallet Standard Solana wallets with fail-closed spend locks |
| `concordium-wallet-integration` | `skills/concordium-wallet-integration/SKILL.md` | Execute 2-step gasless sponsored CIS-8004 registration via BrowserWalletConnector and CCDScan finalization polling |
| `x402-concordium-commerce` | `skills/x402-concordium-commerce/SKILL.md` | Inspect HTTP 402 storefront quotes and settle capped x402 payments cleanly |

## Startup Protocol

1. Verify `/launch/index.html` keeps zero inline `<script>` / `onclick=` handlers, zero restrictive `<meta http-equiv="Content-Security-Policy">` blocking Concordium extension injection, and `[hidden] { display: none !important; }`.
2. Check the 2-step `<10082,0>` sponsored mint pipeline (`agent-cards` host + `registry/call` + `registry/sponsor` + `BrowserWalletConnector.signAndSendSponsoredTransaction` + CORS `OPTIONS` preflight on `lobby-server`).
3. Audit `saveDraftToSession()`, `buildLauncherBlueprint()`, and `generatePersonalAgentRunnerSource()` to prove temporary BYOK API keys never touch `sessionStorage`, blueprints, or downloaded `.mjs` runners.

## Key Rules

1. **Zero secret leakage** — BYOK API keys stay strictly in browser RAM for live Step 4 tests and model auto-fetching; downloaded `.mjs` runners and `.json` blueprints read keys exclusively from local environment variables (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, or offline Ollama).
2. **Fail-closed Human Takeover on checkout** — `browser_checkout` may research products and prepare a cart preview, but pauses fail-closed before final order submission (`requireHumanForOrderSubmit: true`) unless covered by a valid under-cap `governed_pay` receipt.
3. **SSRF-guarded storefront & MCP calls** — `inspect_storefront`, `browser_checkout`, `mcp_call`, and async approval webhooks reject non-HTTPS and private/loopback/metadata IP URLs (`SSRF_BLOCKED`).
4. **Zero-typing non-technical UX** — Model and Reasoning Effort (`auto`/`low`/`medium`/`high`) are always dropdown selects populated with curated presets and live-fetched provider models; never require non-technical users to type model slugs.

## Verification Evidence

Run `npm run verify-personal-agent-launcher`, `npm run verify-ui`, and `node --check apps/website/launch/app.js apps/website/launch/runner-template.js`; confirm zero-secret canary audit, `--dry-run` runner execution, and website routing all pass.
