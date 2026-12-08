<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 19 Architecture Specification (`v2.7.0`)

## 1. Time-Travel Trace Debugger & Unified FinOps Cost Ledger (`AO-19A`)

- **Structured Execution Trace Store (`packages/protocol-core/src/trace-debugger.ts`):**
  - Captures every `ExecutionGovernancePipeline` stage as an ordered, secret-redacted `ExecutionStepFrame` (`stepIndex`, `stage`, `actorId`, `toolOrAction`, `durationMs`, `promptFirewallRisk`, `receiptDigest?`, `verdictId?`, `screenshotSha256?`, `tokenUsage?`, `usdCost?`, `ccdAtomicCost?`).
  - Supports **Fork & Replay from Step N (`forkExecutionTraceAtStep`)**: slices deterministic state up to `stepIndex <= N`, restores workspace snapshot via `LocalSnapshotSandbox`, or exports a secret-scrubbed `.agent-os-eval.json` fixture for A/B model comparison.
- **Unified FinOps Cost Ledger (`packages/protocol-core/src/cost-ledger.ts`, Panel route `GET /api/ops/cost-ledger`):**
  - Aggregates LLM token spend (`USD`), x402 settlement spend (`CCD` / `PLT` atomic units + `decisionReceiptDigest`), and sponsored facilitator savings per `organizationId`, `lobbyId`, `agentId`, and `taskId`.
  - Exports deterministic **CSV** and **JSON** finance reports with zero secrets or raw PII.
- **Panel Waterfall UI (`agent-os-panel/tabs/ops-cockpit.js`):**
  - Renders clickable step frames with status badges, redacted output preview, and a 1-click **Fork & Replay** button.

## 2. Governed Event Connectors (GitHub / Slack / Discord) & Prometheus `/metrics` (`AO-19B`)

- **GitHub PR & Issue Governance Connector (`packages/lobby-server/src/connectors/github-connector.ts`):**
  - Verifies `X-Hub-Signature-256` (`timingSafeEqual`) before accepting inbound webhooks (`pull_request`, `issue_comment`, `check_suite`).
  - Dispatches read-only triage/review tasks through `ExecutionGovernancePipeline` & `BackgroundAgentRunner`, posts structured review summaries, and responds to `/agent-os approve` comments with a **deep-link to Desktop Panel / Mobile Companion PWA** — never treating an unsigned GitHub comment as a `DecisionReceipt` (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`).
- **Slack & Discord Interactive Approval Cards (`packages/slack-relay`):**
  - Renders canonical `terms_digest`, risk tier, spend summary, and a 1-tap Mobile Companion PWA / Desktop Panel signing deep-link; blocks unsigned interactive webhook button approvals fail-closed (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`).
- **OpenMetrics / Prometheus Exporter (`GET /metrics` on Lobby & Panel):**
  - Exposes zero-PII counters & histograms (`agent_os_pipeline_executions_total`, `agent_os_capability_refusals_total`, `agent_os_decision_receipts_total`, `agent_os_x402_settlements_total`, `agent_os_store_backend_info`, `agent_os_pipeline_duration_ms`).

## 3. Zero-Knowledge E2EE Multi-Device Sync (`AO-19C`)

- **Strict Sync Scope Allowlist (`packages/protocol-core/src/e2ee-sync.ts`):**
  - **Allowed namespaces ONLY:** `living-memory`, `custom-skills`, `agent-presets`, `finops-policies`.
  - **Hard-blocked (fail-closed `SYNC_SCOPE_FORBIDDEN`):** raw workspace source trees, `.env`, `*.vault.json`, `*.ccd-wallet`, `*.agent-os-recovery.json`, raw private keys, API keys, and raw national ID PII (enforced via static path + secret-pattern scan BEFORE encryption).
- **Zero-Knowledge Encryption & OCC Relay (`packages/lobby-server/src/routes/sync-routes.ts`):**
  - Client derives a 256-bit sync key from Passkey PRF or local recovery salt (HKDF-SHA256) and encrypts each namespace payload with **AES-256-GCM** (unique 96-bit nonce + AAD binding `{ ownerDid, namespace, version }`).
  - Server stores only `{ ownerDid, namespace, version, nonceB64, ciphertextB64, authTagB64, updatedAt }` with optimistic concurrency (`409 OCC_VERSION_CONFLICT` on stale version) — zero plaintext ever crosses the wire or rests on the server.

## 4. Live Hosted Signed Marketplace Registry & 1-Click Publish/Install (`AO-19D`)

- **Hosted Registry Routes (`packages/lobby-server/src/routes/marketplace-registry-routes.ts`):**
  - `POST /api/v1/marketplace/publish` — **requires a verified Concordium `did:ccd:` publisher identity** (`registry_verified` / `human_linked` / `org_linked` — rejects anonymous/unverified publishers with `403 PUBLISHER_IDENTITY_REQUIRED`), verifies the `agent-os-package/v1` Ed25519/ES256 signature + SHA-256 artifact digest + revocation status + static safety score (`analyzeMarketplaceArtifactSafety`) server-side before indexing.
  - `GET /api/v1/marketplace/search`, `GET /api/v1/marketplace/packages/:slug`, `GET /api/v1/marketplace/revocations` — open read-only discovery with proof-backed Bayesian trust scores and signed revocation list feed.
- **CLI & Panel 1-Click Install:**
  - `agent-os marketplace publish <manifest.json>` signs & publishes cleanly; Desktop Panel **Marketplace** tab fetches live catalog, verifies signatures locally offline before installing (never blindly trusts registry HTTP), and blocks revoked packages fail-closed.

## 5. Autonomous Multi-Facilitator Failover Router & Concordium PLL Adapter (`AO-19E`)

- **`FacilitatorRouter` (`packages/concordium-commerce/src/facilitator-router.ts`):**
  - Accepts an ordered failover chain (e.g., `['fizzl-mainnet-sponsored', 'custom-partner', 'self-hosted']`).
  - On HTTP `200` structured x402 cap refusals (`facilitator_daily_limit`, `buyer_daily_limit`, `seller_fee_credit_needed`) or HTTP `429`/`5xx`, automatically selects the next eligible facilitator, surfaces `seller-prepaid-fees` (`feesUrl`) guidance where applicable, and **requires fresh `feePayer`-bound `DecisionReceipt` re-signing** before switching fee payers (preserving non-custodial signature binding).
  - Reconciles settlement receipts across multiple `/transactions.json` feeds (`transactions[]` and `items[]`).
- **Concordium PLL Drop-In Boundary (`packages/concordium-commerce/src/pll-escrow-transport.ts`):**
  - Defines `PllEscrowTransport` interface (`prepareLock`, `verifyLockFinality`, `releaseWithVerdict`, `settleArbitration`) with an offline deterministic simulator (`InMemoryPllEscrowTransport`) so `VerifierGatedEscrowEngine` + `escrow-contract-spec.ts` stay **100% custom-smart-contract-free** today and plug cleanly into Concordium's native Protocol-Level Locking (PLL) the moment Concordium releases it.

## 6. Phase 19 E2E Gate, Governance Overhead Benchmark & `v2.7.0` Release (`AO-19F`)

- **`verify-phase19-e2e.ts`:** Offline E2E gate proving Time-Travel trace capture & Step-N fork + FinOps ledger CSV export → signed GitHub/Slack event connector (blocking unsigned approvals) → E2EE multi-device ciphertext round-trip (blocking vault/source leaks) → `did:ccd:` verified Marketplace publish + offline-verified install → `FacilitatorRouter` HTTP-200 cap failover + `PllEscrowTransport` settlement.
- **`scripts/verify-phase-19-benchmark.mjs`:** Reproducible benchmark measuring p50/p95 ms latency overhead of `ExecutionGovernancePipeline`, `agent-os mcp-proxy`, and `InboundPromptFirewall` to prove enterprise-grade throughput.
