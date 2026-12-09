Title: Observability, Zero-Knowledge E2EE Sync, Live Marketplace & Multi-Facilitator Routing
Keywords: time-travel-debugger, cost-ledger, github-connector, slack-approval-cards, prometheus-metrics, e2ee-sync, live-marketplace-registry, facilitator-router, concordium-pll-transport
Agents: api, commerce-payments, frontend, infrastructure, security, test, boss-agent
When to use: Capturing and forking step-by-step execution traces (`ExecutionTraceDebugger`), exporting unified USD + Concordium CCD/PLT FinOps cost ledgers, operating governed GitHub/Slack/Discord connectors and zero-PII Prometheus `/metrics`, syncing user metadata via Zero-Knowledge AES-256-GCM E2EE sync, publishing/installing packages on the hosted `did:ccd:` signed Marketplace registry, or routing x402 payments across multi-facilitator failover chains and Concordium PLL escrow transport.
Version: 1.1.0
Last updated: 2026-12-09

# Observability, Zero-Knowledge E2EE Sync, Live Marketplace & Multi-Facilitator Routing

## Overview

Phase 19 (`v2.7.0`) transforms Agent OS Protocol into a full-lifecycle observable, multi-device, community-extensible platform while preserving strict fail-closed cryptographic governance and zero custom smart contracts:

1. **Time-Travel Execution Debugger & Unified FinOps Cost Ledger (`AO-19A`):** `ExecutionTraceDebugger` captures deterministic step-by-step frames across `ExecutionGovernancePipeline` and supports 1-click **Fork & Replay from Step N** into local sandboxes or eval fixtures, paired with `UnifiedFinOpsCostLedger` (LLM USD + Concordium CCD/PLT BigInt + facilitator savings with JSON/CSV export and formula-injection neutralization).
2. **Governed Event Connectors & Zero-PII Prometheus `/metrics` (`AO-19B`):** `GitHubGovernanceConnector` (`X-Hub-Signature-256` constant-time verification, read-only PR/`check_suite` pipeline triage, fail-closed `403 CRYPTOGRAPHIC_RECEIPT_REQUIRED` on `/agent-os approve` comments), Slack/Discord Interactive Approval Cards, and low-cardinality zero-PII OpenMetrics `GET /metrics` on both Lobby and Desktop Panel.
3. **Zero-Knowledge E2EE Multi-Device Sync (`AO-19C`):** Client-side HKDF-SHA256 + AES-256-GCM sync with AAD `{ ownerDid, namespace, version }` restricted strictly to 4 metadata namespaces (`living-memory`, `custom-skills`, `agent-presets`, `finops-policies`), hard-blocking raw workspace source trees, vaults, private keys, API tokens, and national ID PII (`SYNC_SCOPE_FORBIDDEN`), backed by ciphertext-only Lobby `/api/v1/sync/:namespace` with `409 OCC_VERSION_CONFLICT`.
4. **Live Hosted Signed Marketplace Registry (`AO-19D`):** `POST /api/v1/marketplace/publish` enforces verified Concordium `did:ccd:` publisher identity (`403 PUBLISHER_IDENTITY_REQUIRED`), Ed25519/ES256 signature, SHA-256 digest, revocation list, and static safety checks; open search ranks by proof-backed Bayesian `trustScore`; CLI `agent-os marketplace publish` and Desktop Panel 1-click install always re-verify locally offline against signed `/api/v1/marketplace/revocations`.
5. **Multi-Facilitator Failover Router & Concordium PLL Adapter (`AO-19E`):** `FacilitatorRouter` evaluates ordered facilitator chains across HTTP-200 structured cap refusals (`facilitator_daily_limit`, `seller_fee_credit_needed`) and 429/5xx while enforcing `REQUIRES_RESIGN_FOR_FEE_PAYER` so a signature bound to one `feePayer` is never replayed to another, paired with the zero-contract `PllEscrowTransport` drop-in interface (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`).

## Workflow

1. **Debug & Audit Runs (`AO-19A`):**
   - Attach `traceDebugger.createPipelineSink(...)` to `ExecutionGovernancePipeline`.
   - Inspect session frames via `GET /api/ops/traces`, fork deterministically at any step via `POST /api/ops/traces/fork`, and export unified USD + Concordium CCD/PLT FinOps ledgers via `GET /api/ops/cost-ledger?format=json|csv`.
2. **Connect GitHub, Slack & Discord Safely (`AO-19B`):**
   - Mount `POST /api/v1/connectors/github/webhook` with `AGENT_OS_GITHUB_WEBHOOK_SECRET` and wire Slack/Discord cards via `renderSlackApprovalCard` / `renderDiscordApprovalCard`.
   - Never accept unsigned GitHub comments or chat button clicks as approvals (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`); direct operators via generated Desktop Panel / Mobile Companion PWA deep-links carrying canonical `terms_digest`.
   - Scrape `GET /metrics` on Lobby and Panel for Prometheus/Grafana dashboards without exposing PII, DIDs, prompts, or secrets.
3. **Sync Metadata Across Devices Zero-Knowledge (`AO-19C`):**
   - Use `E2eeSyncClient` with Passkey PRF / recovery secret + salt to push/pull only `living-memory`, `custom-skills`, `agent-presets`, and `finops-policies`.
   - On `409 OCC_VERSION_CONFLICT`, pull the latest ciphertext version, decrypt and merge locally, and push with the incremented `expectedVersion`.
4. **Publish & Install Signed Community Packages (`AO-19D`):**
   - Sign with `agent-os marketplace sign`, publish with a verified Concordium `did:ccd:` via `agent-os marketplace publish`, and install via Desktop Panel `POST /api/marketplace/install-from-registry` (offline signature + SHA-256 + signed revocation verification + explicit human confirmation).
5. **Route x402 Payments & Prepare PLL Escrow (`AO-19E`):**
   - Configure `FacilitatorRouter` with an ordered chain (e.g. `['fizzl-mainnet-sponsored', 'partner-custom', 'self-hosted']`) and supply a `resignForFeePayer` callback whenever failover switches `feePayer`.
   - Use `PllEscrowTransport` (`InMemoryPllEscrowTransport` offline today; native Concordium PLL transport once Concordium releases PLL) with zero custom Rust/WASM smart contracts.

## Input Schema

```yaml
mode: trace-debug | connectors-metrics | e2ee-sync | live-marketplace | facilitator-pll
organizationId: string
lobbyId: string
ownerDid: string                       # did:ccd:mainnet:... or did:ccd:testnet:...
syncNamespace: living-memory | custom-skills | agent-presets | finops-policies
facilitatorChain: list<string>         # ordered presets / HTTPS URLs
escrowMode: pll-ready-no-custom-contract
```

## Output Schema

```yaml
ok: boolean
forkedStepIndex: integer
costLedgerCsvRows: integer
prometheusSeriesCount: integer
syncVersion: integer
marketplaceTrustScore: number
settledFacilitatorId: string
pllLockState: prepared | finalized | released | settled_by_arbitration
```

## Quality Gate

- `npm run verify-time-travel-debugger` passes (4/4)
- `npm run verify-governed-connectors` passes (4/4)
- `npm run verify-e2ee-sync` passes (5/5)
- `npm run verify-live-marketplace-registry` passes (4/4)
- `npm run verify-facilitator-router-pll` passes (4/4)
- `npm run verify-phase19-e2e` passes (5/5)
- `npm run verify-phase-19-benchmark` passes (< 50ms p95 overhead across 500 turns)

## Chain Metadata

```yaml
slug: observability-e2ee-sync-live-marketplace-and-facilitator-routing
stage: S4
suggested_next:
  - unified-execution-spine-mcp-proxy-and-live-control-plane
  - x402-concordium-commerce
  - security-and-hardening
```

## Error Handling

- **Unsigned GitHub comment or Slack/Discord button click:** Reject fail-closed (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`) and emit Desktop Panel + Mobile Companion PWA signing deep-links.
- **Forbidden E2EE sync scope (source tree, `.env`, vault, private key, national ID PII):** Abort before encryption with `SYNC_SCOPE_FORBIDDEN`; reject raw plaintext server PUTs with `400 CIPHERTEXT_ONLY_REQUIRED`.
- **Unverified/anonymous Marketplace publish or revoked publisher:** Block fail-closed (`403 PUBLISHER_IDENTITY_REQUIRED` / `403 PUBLISHER_REVOKED`).
- **Facilitator failover changing `feePayer` without re-signing:** Refuse to replay stale signature (`REQUIRES_RESIGN_FOR_FEE_PAYER`).
