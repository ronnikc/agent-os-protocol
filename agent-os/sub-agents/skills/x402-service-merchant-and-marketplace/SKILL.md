Title: x402 Service Merchant & Multi-Chain Marketplace
Keywords: x402-service-merchant, seller-studio-marketplace, concordium-x402-storefront, avatar-studio-generator, pay-once-idempotency-ledger, well-known-x402-manifest, mcp-backed-paid-service, multichain-receiving-rails, dry-run-artifact-receipt, x402-service-invocation
Agents: x402-merchant-and-marketplace-architect, thread-workbench-and-commerce-mcp-engineer, personal-agent-commerce-engineer, commerce-payments
When to use: Build, publish, or verify Concordium and multi-chain x402 paid AI services, Seller Studio (/services/), on-chain settlement verification, pending recovery, and Avatar Studio.
Version: 1.2.0
Last updated: 2026-12-17

# x402 Service Merchant & Multi-Chain Marketplace

## Overview

Design, host, and verify pay-per-use x402 AI agent services inside Agent OS Protocol's standalone Services Portal (`https://agent-os-protocol.com/services/`, separate from task bounties at `/marketplace/`), `packages/concordium-commerce/src/x402-service-merchant.ts`, `packages/concordium-commerce/src/x402-onchain-verifier.ts`, and `packages/lobby-server/src/routes/x402-services-routes.ts`. Enables verified Concordium ID holders to monetize dedicated specialist agents, bundled skills, instruction prompts, encrypted Lobby API keys, and Streamable-HTTP MCP server tools across Concordium Mainnet (`CCD`/`EURQ`), Ethereum, BNB Smart Chain, Base, and Solana with fail-closed 4-field on-chain finality verification, live factual USD spot pricing, and crash-safe paid-delivery recovery.

## Workflow

1. **Publish Verified x402 Services (`POST /api/v1/marketplace/services`):** Require a verified Concordium `did:ccd:` publisher DID (`X402_SERVICE_PUBLISHER_DID_REQUIRED`), validate every receiving address (`ccd:mainnet` 50-char base58, `eip155:1/56/8453/137/42161/10` `0x` hex, `solana:*` base58), populate models exclusively from live capability-tagged provider fetches (thinking vs. image-gen), and validate all attached MCP connector URLs via `assertSafeCommerceHttpsUrl()` (`COMMERCE_SSRF_BLOCKED`).
2. **Enforce Batch-Safe On-Chain Settlement Verification & Factual USD Pricing:** Never trust a bare `txHash` claim or shape check; independently verify `(sender, recipient, exact atomic amount, finalized)` on-chain via `verifyX402PaymentOnChain()` and persist verifier-proven `verifiedEventIndex` + `verifiedEvidenceType` (`simple_transfer`, `event_log`, `parsed_instruction`, `tx_balance_delta`) so multiple payments in one batch tx (`#0`, `#1`, …) stay isolated while aggregate `tx_balance_delta` blocks whole-tx reuse (including reverse checks against consumed `#<n>` events) and legacy `:id:` stores migrate safely with ambiguity flagging. Compute displayed USD estimates strictly from live spot rates (`x402-spot-prices.ts`) while quoting in integer atomic units.
3. **Single OS-Kernel SQLite Lock, Transactional Rollback & Durable Store Certification:** Require built-in `node:sqlite` `BEGIN IMMEDIATE` (`<persistPath>.lock.sqlite`, Node `>=22.19.0`, failing closed with `X402_STORE_SQLITE_REQUIRED` instead of mixing separate file locks) across all persistent writers. Certify pre-existing valid snapshots on startup (`store_meta.snapshot_committed = 1`), validate `version === 1` plus core collections (`services`, `usedPaymentKeys`, `receipts`) and paid-order replay cross-consistency before touching live maps, roll back in-memory maps on write/rename failure, and refuse empty-ledger reinitialization when a certified snapshot disappears (`X402_STORE_CORRUPT` / `X402_STORE_RECOVERY_REQUIRED`). Drain legacy file-lock writers on rollout and back up the JSON snapshot and `.lock.sqlite` sidecar as a pair.
4. **Unified Execution Target, Scope-Bound Idempotency & Conservative Multi-Stage Retry (`x402#4774`):** Resolve the outbound destination ONCE via `resolveX402ExecutionTarget()` and share it between `claimPendingProviderDispatch()` and `executeX402Service()` — binding a non-secret one-way `providerScopeFingerprint` (`pscope_<sha256>`) to exact RFC 3986 path/query case (appending endpoint paths to `pathname` BEFORE query strings), exact model precedence (`service.modelId || resolvedKey.model`), MCP connector ordering (`mcpConnectors[0]` + `toolName`), hybrid dual destinations, and account digest while excluding price/rails so repricing recovers cleanly. Generate opaque server-owned per-purchase `providerOperationKey` (`pop_<hex>`); require proven original-attempt idempotency (`providerSupportsIdempotency === true`, durable original key, matching explicit `providerScopeFingerprint`, and single-stage execution) before automatic retry — pausing legacy `attemptCount > 0` jobs, capability-flipped jobs, destination/account/model/connector-order changes, and multi-stage `hybrid-api-and-mcp` retries at HTTP `202` (`reconciliationRequired: true`) with zero duplicate upstream calls. Fence late `200`/`202`/`503` writers with `expectedAttemptClaimId`, monotonic `providerRevision`, and `prunePendingForFulfilled`.
5. **Support All 4 Execution Backends & Private/Public Artifacts:** Support `lobby-api`, `mcp-tool`, `hybrid-api-and-mcp` (forwarding stage-scoped `<operationKey>:mcp` + `signal` on first execution), and `agent-runtime-cli` (only marking `agent-runtime-cli` live when an authenticated provider/runtime is actually ready); validate PNG outputs (`validatePngImageBytes` CRC/IHDR/IDAT/IEND); serve verified artifacts with `x-agent-os-artifact-sha256` and `X-Content-Type-Options: nosniff`; reject replayed `paymentId`/`txHash`/event indices with `409 X402_PAYMENT_REPLAY_DETECTED`.
6. **Publish Fast, Unified Discovery:** Keep `/services/` (instant 0ms SWR catalog paint, Seller Studio edit + order stats, global passkey/wallet session), `/marketplace/` (task bounties & hiring), Panel `marketplace-browser.js`, `/.well-known/x402.json`, and Concordium-first `/mcp/commerce` strictly in sync.

## Quality Gate

- `npm run verify-phase35-x402-marketplace` and `AO-36AH` / `AO-36AK` verification suites pass cleanly on Ubuntu and Windows CI
- Forged or unfinalized `txHash` submissions fail closed with zero upstream model execution; batch events `#0`/`#1` isolate cleanly
- Concurrent multi-process admission, SQLite kernel lock + `SIGKILL` recovery, failed-write rollback, corrupt/missing snapshot guards, and all 7 destination-scope modes (`reprice`, `lobby`, `endpoint`, `account`, `path-case`, `model`, `mcp-order`) plus hybrid multi-stage pause and query-bearing base URLs pass cleanly
- Zero plaintext seller API keys appear in HTTP responses, persisted snapshots, logs, or receipts

## Chain Metadata

```yaml
slug: x402-service-merchant-and-marketplace
stage: S2
suggested_next:
  - x402-delivery-recovery-and-crash-reconciliation
  - thread-workbench-and-commerce-mcp-apps
```
