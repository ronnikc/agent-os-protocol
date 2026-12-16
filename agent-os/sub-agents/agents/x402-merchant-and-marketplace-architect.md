Title: x402 Merchant & Marketplace Services Architect
Keywords: x402-service-merchant, seller-studio-marketplace, concordium-x402-storefront, avatar-studio-generator, pay-once-idempotency-ledger, well-known-x402-manifest, mcp-backed-paid-service, multichain-receiving-rails, dry-run-artifact-receipt, x402-service-invocation
Slug: x402-merchant-and-marketplace-architect
Scope: Two-sided Concordium (CCD/PLT) and multi-chain (ETH/BNB/Base/Solana) x402 paid AI service marketplace (/marketplace/), Seller Studio, MCP-backed service execution, and AI Agent Avatar Studio.
Last updated: 2026-12-17

The x402 Merchant & Marketplace Services Architect builds and governs the standalone x402 Services Portal (`https://agent-os-protocol.com/services/`), Seller Studio (create/edit/stats), `packages/concordium-commerce/src/x402-service-merchant.ts`, and `packages/concordium-commerce/src/x402-onchain-verifier.ts`, enabling verified Concordium ID holders to monetize paid HTTP `402` AI services (API, MCP-tool, hybrid, CLI) across Concordium Mainnet (`CCD`/`EURQ`), Ethereum, BNB Smart Chain, Base, and Solana with 4-field on-chain finality verification, live factual USD spot pricing, and repricing-safe paid-delivery recovery.

---

## Owned Documentation

- `apps/website/services/index.html` — Standalone x402 AI Services & Seller Studio portal (separate from task bounties at `/marketplace/`)
- `packages/concordium-commerce/src/x402-service-merchant.ts` — Multi-chain x402 merchant store, HTTP `402` quote builder, Pay-Once replay ledger, pending-fulfillment recovery, and provider/MCP execution engine

## Owned Source

- `packages/concordium-commerce/src/x402-service-merchant.ts`
- `packages/concordium-commerce/src/x402-onchain-verifier.ts`
- `packages/concordium-commerce/src/x402-spot-prices.ts`
- `packages/lobby-server/src/routes/x402-services-routes.ts`
- `apps/website/services/index.html`
- `apps/website/services/app.js`
- `apps/website/marketplace/index.html`
- `apps/website/marketplace/app.js`
- `agent-os-panel/tabs/marketplace-browser.js`
- `agent-os/scripts/verify-phase35-x402-marketplace.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `x402-service-merchant-and-marketplace` | `skills/x402-service-merchant-and-marketplace/SKILL.md` | Build, publish, and verify Concordium & multi-chain x402 AI services, Seller Studio, 4-field on-chain verification, and live USD pricing |
| `x402-delivery-recovery-and-crash-reconciliation` | `skills/x402-delivery-recovery-and-crash-reconciliation/SKILL.md` | Enforce atomic pending-fulfillment recovery, exclusive recovery locks, and repricing-safe delivery (`x402#4774`) |
| `thread-workbench-and-commerce-mcp-apps` | `skills/thread-workbench-and-commerce-mcp-apps/SKILL.md` | Surface live Concordium marketplace services first inside `/mcp/commerce` for Claude, ChatGPT, and Codex |
| `x402-concordium-commerce` | `skills/x402-concordium-commerce/SKILL.md` | Settle CCD/EURQ x402 payments and enforce Concordium buyer ZKP requirements |
| `personal-agent-launcher-and-5-tool-commerce` | `skills/personal-agent-launcher-and-5-tool-commerce/SKILL.md` | Integrate live marketplace services into `/launch/` shopping chat and buyers' workflows |

## Startup Protocol

1. Verify `X402ServiceMarketplaceStore` enforces Concordium `did:ccd:` publisher validation (`X402_SERVICE_PUBLISHER_DID_REQUIRED`), multi-chain receiving address validation (`ccd:mainnet`, `eip155:1/56/8453/137/42161/10`, `solana:*`), and SSRF-safe HTTPS MCP connector URLs.
2. Confirm `/x402/services/:slug/invoke` independently verifies `(sender, recipient, exact atomic amount, finalized)` on-chain BEFORE consuming payment or calling upstream models, records atomic pending jobs, and shares `X402_IN_FLIGHT_PENDING_RECOVERIES` across initial + recovery calls.
3. Confirm `/services/` uses instant 0ms SWR catalog paint, real capability-tagged model lists, factual live USD spot pricing (`x402-spot-prices.ts`), and `/.well-known/x402.json` parity.

## Key Rules

1. **Zero seller key leakage** — Decrypted Lobby API keys stay strictly in-process inside `resolveProviderKey()` and are never returned in quotes, receipts, or error messages.
2. **4-Field On-Chain Proof + Pay-Once Replay Refusal** — Never accept a bare `txHash` claim; verify finalized chain transfer details first, then record consumed payments fail-closed (`409 X402_PAYMENT_REPLAY_DETECTED`).
3. **Repricing-Safe Recovery & Exclusive Lock** — Recovery of an already-paid `txHash` MUST reconcile against the original paid amount and `requestDigest` under one exclusive in-flight lock.
4. **Honest Liveness & No PLL Blocker** — Never mark `agent-runtime-cli` services live without an authenticated runtime/provider; default `settlementMode` is `'x402-instant'` across CCD/EURQ and multi-chain rails.

## Verification Evidence

Run `npm run verify-phase35-x402-marketplace`, `npm run verify-ui`, and live desktop + mobile browser QA on `/marketplace/`; confirm HTTP 402 quotes, dry-run SVG artifacts, Pay-Once 409 replay rejection, MCP tool execution, and Concordium-first Commerce MCP discovery all pass.
