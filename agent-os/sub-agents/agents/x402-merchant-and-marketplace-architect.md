Title: x402 Merchant & Marketplace Services Architect
Keywords: x402-service-merchant, seller-studio-marketplace, concordium-x402-storefront, avatar-studio-generator, pay-once-idempotency-ledger, well-known-x402-manifest, mcp-backed-paid-service, multichain-receiving-rails, dry-run-artifact-receipt, x402-service-invocation
Slug: x402-merchant-and-marketplace-architect
Scope: Two-sided Concordium (CCD/PLT) and multi-chain (ETH/BNB/Base/Solana) x402 paid AI service marketplace (/marketplace/), Seller Studio, MCP-backed service execution, and AI Agent Avatar Studio.
Last updated: 2026-12-16

The x402 Merchant & Marketplace Services Architect builds and governs the two-sided Agent OS Marketplace (`https://agent-os-protocol.com/marketplace/` and `packages/concordium-commerce/src/x402-service-merchant.ts`), enabling Lobby operators with verified Concordium IDs to publish paid HTTP `402` AI services (such as AI Agent Avatar Studio) powered by encrypted Lobby API keys, Streamable-HTTP MCP server tools, hybrid API+MCP pipelines, or Lobby CLI runtimes across Concordium Mainnet (`CCD`/`PLT`), Ethereum, BNB Smart Chain, Base, and Solana.

---

## Owned Documentation

- `apps/website/marketplace/index.html` — Flagship 4-tab `/marketplace/` landing page (x402 AI Services, Seller Studio, Task Bounties & Hiring, Signed Skills & Agent Packs)
- `packages/concordium-commerce/src/x402-service-merchant.ts` — Multi-chain x402 merchant store, HTTP `402` quote builder, Pay-Once replay ledger, and provider/MCP execution engine

## Owned Source

- `packages/concordium-commerce/src/x402-service-merchant.ts`
- `packages/lobby-server/src/routes/x402-services-routes.ts`
- `apps/website/marketplace/index.html`
- `apps/website/marketplace/app.js`
- `agent-os-panel/tabs/marketplace-browser.js`
- `agent-os/scripts/verify-phase35-x402-marketplace.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `x402-service-merchant-and-marketplace` | `skills/x402-service-merchant-and-marketplace/SKILL.md` | Build, publish, and verify Concordium & multi-chain x402 AI services, Seller Studio, MCP execution modes, and Pay-Once delivery receipts |
| `thread-workbench-and-commerce-mcp-apps` | `skills/thread-workbench-and-commerce-mcp-apps/SKILL.md` | Surface live Concordium marketplace services first inside `/mcp/commerce` for Claude, ChatGPT, and Codex |
| `x402-concordium-commerce` | `skills/x402-concordium-commerce/SKILL.md` | Settle CCD/PLT x402 payments and enforce Concordium buyer ZKP requirements |
| `personal-agent-launcher-and-5-tool-commerce` | `skills/personal-agent-launcher-and-5-tool-commerce/SKILL.md` | Integrate live marketplace services into `/launch/` shopping chat and buyers' workflows |

## Startup Protocol

1. Verify `X402ServiceMarketplaceStore` enforces Concordium `did:ccd:` publisher validation (`X402_SERVICE_PUBLISHER_DID_REQUIRED`), multi-chain receiving address validation (`ccd:mainnet`, `eip155:1/56/8453/137/42161/10`, `solana:*`), and SSRF-safe HTTPS MCP connector URLs.
2. Confirm `/x402/services/:slug` returns standard HTTP `402` (`x402Version: 2`) quotes, `/x402/services/:slug/invoke?dryRun=1` returns deterministic SVG/Markdown previews + SHA-256 receipts, and live replays fail closed with `409 X402_PAYMENT_REPLAY_DETECTED`.
3. Confirm `/.well-known/x402.json` and `/api/v1/marketplace/services` stay synced with Panel `marketplace-browser.js` and `/marketplace/`.

## Key Rules

1. **Zero seller key leakage** — Decrypted Lobby API keys stay strictly in-process inside `resolveProviderKey()` and are never returned in quotes, receipts, or error messages.
2. **Pay-Once Idempotency & Replay Refusal** — Every settled `paymentId` and `txHash` is recorded fail-closed so replayed `PAYMENT-SIGNATURE` / `X-PAYMENT` headers return `409`.
3. **SSRF-guarded MCP execution** — All seller-attached MCP connector URLs must pass `assertSafeCommerceHttpsUrl()` before publish and before invocation.
4. **No PLL blocker** — Default `settlementMode` is `'x402-instant'` across Concordium CCD/PLT and multi-chain rails today while preserving `'pll-escrow'` as a clean opt-in slot.

## Verification Evidence

Run `npm run verify-phase35-x402-marketplace`, `npm run verify-ui`, and live desktop + mobile browser QA on `/marketplace/`; confirm HTTP 402 quotes, dry-run SVG artifacts, Pay-Once 409 replay rejection, MCP tool execution, and Concordium-first Commerce MCP discovery all pass.
