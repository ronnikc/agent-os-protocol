Title: x402 Service Merchant & Multi-Chain Marketplace
Keywords: x402-service-merchant, seller-studio-marketplace, concordium-x402-storefront, avatar-studio-generator, pay-once-idempotency-ledger, well-known-x402-manifest, mcp-backed-paid-service, multichain-receiving-rails, dry-run-artifact-receipt, x402-service-invocation
Agents: x402-merchant-and-marketplace-architect, thread-workbench-and-commerce-mcp-engineer, personal-agent-commerce-engineer, commerce-payments
When to use: Build, publish, or verify Concordium and multi-chain x402 paid AI services, Seller Studio (/marketplace/), MCP service execution, and Avatar Studio.
Version: 1.0.0
Last updated: 2026-12-16

# x402 Service Merchant & Multi-Chain Marketplace

## Overview

Design, host, and verify pay-per-use x402 AI agent services inside Agent OS Protocol's two-sided marketplace (`https://agent-os-protocol.com/marketplace/`, `packages/concordium-commerce/src/x402-service-merchant.ts`, and `packages/lobby-server/src/routes/x402-services-routes.ts`), enabling verified Concordium ID holders to monetize dedicated specialist agents, bundled skills, instruction prompts, encrypted Lobby API keys, and Streamable-HTTP MCP server tools across Concordium Mainnet (`CCD`/`PLT`), Ethereum, BNB Smart Chain, Base, and Solana.

## Workflow

1. **Publish Verified x402 Services (`POST /api/v1/marketplace/services`):** Require a verified Concordium `did:ccd:` publisher DID (`X402_SERVICE_PUBLISHER_DID_REQUIRED`), validate every receiving address (`ccd:mainnet` 50-char base58, `eip155:1/56/8453/137/42161/10` `0x` hex, `solana:*` base58), and validate all attached MCP connector URLs via `assertSafeCommerceHttpsUrl()` (`COMMERCE_SSRF_BLOCKED`).
2. **Support All 4 Service Execution Backends:**
   - `lobby-api`: Resolves seller's encrypted Lobby provider key in-process (`resolveProviderKey`) for OpenAI (`gpt-image-1`, `dall-e-3`, `gpt-4o`, `gpt-5`), Gemini (`imagen-3.0-generate-002`, `gemini-2.5-flash-image`, `gemini-2.5-pro`), Anthropic (`claude-sonnet-4-5`), or Ollama.
   - `mcp-tool`: Delegates directly to a seller-configured Streamable-HTTP MCP `2025-03-26` server tool (`tools/call`) behind the x402 payment wall.
   - `hybrid-api-and-mcp`: Enriches the seller's AI model execution with output from attached MCP server tools.
   - `agent-runtime-cli`: Routes paid jobs to a connected Claude Code / Codex CLI / Gemini CLI agent runtime in the seller's Lobby.
3. **Enforce Standard HTTP `402` & Pay-Once Replay Refusal:** Return `402 Payment Required` (`x402Version: 2`, `accepts[]`, `buyerRequirements`, `inputSchema`, `paymentId`) on `GET /x402/services/:slug` and unpaid `POST /invoke`; support free `?dryRun=1` deterministic SVG/Markdown previews; reject replayed `paymentId` / `txHash` headers with `409 X402_PAYMENT_REPLAY_DETECTED`; serve generated PNG/SVG deliverables at `/x402/artifacts/:id` with `x-agent-os-artifact-sha256` and `X-Content-Type-Options: nosniff`.
4. **Publish Unified UI & Discovery:** Keep `/marketplace/` (4 tabs: x402 AI Services, Seller Studio, Task Bounties, Signed Packages), Panel `marketplace-browser.js`, `/.well-known/x402.json`, and `/mcp/commerce` Concordium-first discovery strictly in sync.

## Quality Gate

- `npm run verify-phase35-x402-marketplace` passes all unit, HTTP 402, dry-run artifact, Pay-Once 409 replay, MCP execution, SSRF, and UI assertions
- Zero plaintext seller API keys appear in HTTP responses, logs, or receipts
- Live desktop & mobile browser QA confirms `/marketplace/` renders with 0 console errors and 0 horizontal overflow

## Chain Metadata

```yaml
slug: x402-service-merchant-and-marketplace
stage: S2
suggested_next:
  - thread-workbench-and-commerce-mcp-apps
  - x402-concordium-commerce
```
