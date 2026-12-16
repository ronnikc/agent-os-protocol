Title: x402 Service Merchant & Multi-Chain Marketplace
Keywords: x402-service-merchant, seller-studio-marketplace, concordium-x402-storefront, avatar-studio-generator, pay-once-idempotency-ledger, well-known-x402-manifest, mcp-backed-paid-service, multichain-receiving-rails, dry-run-artifact-receipt, x402-service-invocation
Agents: x402-merchant-and-marketplace-architect, thread-workbench-and-commerce-mcp-engineer, personal-agent-commerce-engineer, commerce-payments
When to use: Build, publish, or verify Concordium and multi-chain x402 paid AI services, Seller Studio (/services/), on-chain settlement verification, pending recovery, and Avatar Studio.
Version: 1.1.0
Last updated: 2026-12-17

# x402 Service Merchant & Multi-Chain Marketplace

## Overview

Design, host, and verify pay-per-use x402 AI agent services inside Agent OS Protocol's standalone Services Portal (`https://agent-os-protocol.com/services/`, separate from task bounties at `/marketplace/`), `packages/concordium-commerce/src/x402-service-merchant.ts`, `packages/concordium-commerce/src/x402-onchain-verifier.ts`, and `packages/lobby-server/src/routes/x402-services-routes.ts`. Enables verified Concordium ID holders to monetize dedicated specialist agents, bundled skills, instruction prompts, encrypted Lobby API keys, and Streamable-HTTP MCP server tools across Concordium Mainnet (`CCD`/`EURQ`), Ethereum, BNB Smart Chain, Base, and Solana with fail-closed 4-field on-chain finality verification, live factual USD spot pricing, and crash-safe paid-delivery recovery.

## Workflow

1. **Publish Verified x402 Services (`POST /api/v1/marketplace/services`):** Require a verified Concordium `did:ccd:` publisher DID (`X402_SERVICE_PUBLISHER_DID_REQUIRED`), validate every receiving address (`ccd:mainnet` 50-char base58, `eip155:1/56/8453/137/42161/10` `0x` hex, `solana:*` base58), populate models exclusively from live capability-tagged provider fetches (thinking vs. image-gen), and validate all attached MCP connector URLs via `assertSafeCommerceHttpsUrl()` (`COMMERCE_SSRF_BLOCKED`).
2. **Enforce 4-Field On-Chain Settlement Verification & Factual USD Pricing:** Never trust a bare `txHash` claim or shape check; independently verify `(sender, recipient, exact atomic amount, finalized)` on-chain via `verifyX402PaymentOnChain()` before consuming a payment or invoking paid upstream AI models. Compute displayed USD estimates strictly from live spot rates (`x402-spot-prices.ts`, never hardcoded approximations) while pricing quotes authoritatively in integer atomic units (`microCCD`, `wei`, `lamports`, `EURQ` base units).
3. **Atomic Pending-Fulfillment & Repricing-Safe Delivery Recovery (`x402#4774`):** Record `X402PendingDeliveryRecord` atomically once payment verifies on-chain; serialize concurrent initial invocations and recovery retries for the same `txHash` behind `X402_IN_FLIGHT_PENDING_RECOVERIES` so upstream models run once; enforce immutable original request terms (`requestDigest`) and honor the original paid amount even if the seller subsequently reprices the listing.
4. **Support All 4 Execution Backends & Private/Public Artifacts:** Support `lobby-api`, `mcp-tool`, `hybrid-api-and-mcp`, and `agent-runtime-cli` (only marking `agent-runtime-cli` live when an authenticated provider/runtime is actually ready); validate PNG outputs (`validatePngImageBytes` CRC/IHDR/IDAT/IEND); serve verified artifacts with `x-agent-os-artifact-sha256` and `X-Content-Type-Options: nosniff`; reject replayed `paymentId`/`txHash` with `409 X402_PAYMENT_REPLAY_DETECTED`.
5. **Publish Fast, Unified Discovery:** Keep `/services/` (instant 0ms SWR catalog paint, Seller Studio edit + order stats, global passkey/wallet session), `/marketplace/` (task bounties & hiring), Panel `marketplace-browser.js`, `/.well-known/x402.json`, and Concordium-first `/mcp/commerce` strictly in sync.

## Quality Gate

- `npm run verify-phase35-x402-marketplace` and `AO-36AH` repricing/recovery tests pass cleanly
- Forged or unfinalized `txHash` submissions fail closed with zero upstream model execution
- Concurrent initial + recovery calls invoke the AI provider exactly once and preserve original paid terms
- Zero plaintext seller API keys appear in HTTP responses, logs, or receipts

## Chain Metadata

```yaml
slug: x402-service-merchant-and-marketplace
stage: S2
suggested_next:
  - x402-delivery-recovery-and-crash-reconciliation
  - thread-workbench-and-commerce-mcp-apps
```
