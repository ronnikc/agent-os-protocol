Title: Universal Governance Bridge, Policy-Scoped Browser Sandbox, Live Control-Plane UI & Supply-Chain Hardening
Keywords: governance-bridge, python-sdk, wrap-governed-tool, browser-tools, browser-sandbox, browser-assert, concordium-escrow-spec, fizzl-facilitator, error-reason-fallback, live-panel-routes, mobile-companion-api, cyclonedx-sbom, chaos-resilience, node24-actions
Agents: api, commerce-payments, frontend, security, infrastructure, test, boss-agent
When to use: When wiring external TypeScript or Python AI agents (LangGraph, CrewAI, AutoGen, Claude Agent SDK, OpenAI Agents SDK, Vercel AI SDK) into Agent OS approvals, x402 payments & compliance packs via `@agent-os-protocol/governance-bridge` or `sdks/python/agent_os_bridge`, running policy-scoped agent browser sessions with `@agent-os/browser-tools`, encoding Concordium CIS-2/PLT + CCD escrow smart-contract parameters, operating live Panel/Lobby compliance, escrow & Mobile Companion routes, or validating CycloneDX 1.5 SBOMs and chaos resilience gates.
Version: 1.1.0
Last updated: 2026-12-08

Operate and verify the Phase 17 unified control-plane UI, 5th standalone SDK (`@agent-os-protocol/governance-bridge`) + zero-dependency Python 3.10+ thin client, policy-scoped `@agent-os/browser-tools` sandbox & `browser-assert` verifier, Concordium escrow contract parameter spec + Fizzl HTTP-200 `errorReason` hardening, CycloneDX 1.5 SBOM generation, and chaos fault-injection suite.

---

## Core Architecture

1. **Live Control-Plane UI & Mobile Companion Routes (`agent-os/scripts/panel-routes/{compliance,escrow}-routes.ts`, `packages/lobby-server/src/routes/companion-routes.ts`, `apps/lobby-web/companion.html`)**
   - Panel routes expose zero-CLI `/api/compliance/{export,verify,policy/evaluate}` and `/api/escrow/{facilitators,list,create,lock,verify-release}` endpoints wired directly to Phase 15–16 engines.
   - Remote Lobby exposes `/api/v1/agent-lobby/:id/companion/{pair,claim,approvals,cosign}` with strict single-use QR tokens (`409` replay, `410` expiry), `VOICE_CANNOT_SIGN` (`403`), and `AGENT_OS_ALLOW_REMOTE_EXECUTION=0`.

2. **Universal External Agent Governance Bridge — TS + Python (`packages/governance-bridge/`, `sdks/python/agent_os_bridge/`)**
   - **5th public standalone npm SDK** (`@agent-os-protocol/governance-bridge`): `AgentOsGovernanceBridge` + `wrapGovernedTool()` add deterministic `DecisionReceipt` approval gates, spend-capped x402 authorization with `FacilitatorRegistry` routing, deliverable verification, and offline-verifiable `.agent-os-audit.json` + EU AI Act / ISO 27001 / SOC 2 Compliance Pack export to any external JS/TS agent framework.
   - **Zero-dependency Python 3.10+ client** (`dependencies = []`): `AgentOsGovernanceClient` talks over stdlib `urllib.request` + `canonical_json` to live Agent OS Lobby/Panel approval, payment, and compliance endpoints.

3. **Policy-Scoped Agent Browser Sandbox & `browser-assert` Verifier (`packages/browser-tools/`)**
   - `PolicyScopedBrowserSession` enforces per-mandate `allowedOrigins`, blocks `file://`/`javascript:`/`data:` and RFC1918/loopback/cloud metadata IPs (`169.254.169.254`), caps `maxActionsPerRun`, scrubs `<input type="password">`, card PANs, SSNs, Bearer tokens, and defangs indirect prompt injections via `InboundPromptFirewall`.
   - `submitForm()`, `clickPaymentOrSubmit()`, and `mutateDom()` fail closed (`BROWSER_MUTATION_RECEIPT_REQUIRED`) without a verified human `DecisionReceipt` bound to `computeBrowserMutationTermsDigest()`.
   - `runBrowserAssertVerifier()` emits standard `VerificationVerdict` records (`kind: 'browser-assert'`).

4. **Concordium Escrow Smart-Contract Spec & Fizzl Live Interoperability (`packages/concordium-commerce/src/escrow-contract-spec.ts`, `facilitator-registry.ts`, `scripts/probe-public-services.mjs`)**
   - Deterministic 32-byte commitment hash (`computeEscrowOnChainCommitment()`, `a0e5` 34-byte memo hex) and canonical entrypoint encoders for `agent_os_escrow.lock` (`CCD`/`PLT`/`CIS2`), `release_with_verdict`, `open_dispute`, and M-of-N `settle_arbitration`.
   - `evaluateFacilitatorCapFallback()` detects HTTP `200` structured x402 `errorReason` refusals (`seller_fee_credit_needed` -> `seller-prepaid-fees`; `*_limit` -> `self-hosted`) alongside HTTP `429`, and `reconcileFacilitatorTransactions()` matches both `transactions[]` and `items[]` (`tx`/`to`/`time`).
   - `scripts/probe-public-services.mjs` adds `fizzl-testnet` & `fizzl-mainnet` targets; opt-in `npm run verify-testnet-escrow-live` rehearses live Concordium Testnet + Fizzl `/supported`.

5. **Supply-Chain Hygiene, Node 24 Actions, CycloneDX 1.5 SBOM & Chaos Resilience (`scripts/generate-sbom.mjs`, `agent-os/scripts/verify-chaos-resilience.ts`)**
   - Deterministic CycloneDX 1.5 SBOM (`agent-os-sbom.cdx.json`) generated via `npm run generate-sbom` and attached to GitHub Releases.
   - All GitHub Actions workflows run natively on Node 24 (`actions/checkout@v7`, `actions/setup-node@v7`, `actions/upload-artifact@v7`, `actions/download-artifact@v8`, `actions/attest-build-provenance@v4`).
   - `verify-chaos-resilience` proves SQLite WAL mid-run crash recovery, Postgres advisory-lock contention rollback & recovery, SIEM double-503 outage recovery with zero secret leaks, facilitator failover, and runaway confined-process timeout termination.

---

## Workflow

1. **Wrap external agent tools** — instantiate `AgentOsGovernanceBridge` (TS) or `AgentOsGovernanceClient` (Python) and gate side-effecting tools & x402 payments on verified `DecisionReceipt`s.
2. **Scope browser automation** — construct `PolicyScopedBrowserSession` with explicit `allowedOrigins` and `maxActionsPerRun`; require signed `DecisionReceipt`s for any form submission, payment click, or DOM mutation; assert post-action DOM with `runBrowserAssertVerifier()`.
3. **Prepare Concordium escrow commitments** — call `encodeEscrowLockParams()` / `encodeEscrowReleaseParams()` / `encodeEscrowArbitrationParams()` and reconcile sponsored facilitator settlements via `reconcileFacilitatorTransactions()` + `evaluateFacilitatorCapFallback()`.
4. **Verify supply-chain & chaos posture** — run `npm run generate-sbom`, `npm run verify-chaos-resilience`, and `npm run verify-phase17-e2e`.

---

## Input Schema

```yaml
bridge_runtime: "typescript (@agent-os-protocol/governance-bridge) | python (agent_os_bridge)"
allowed_origins: ["https://staging.example.com"]
escrow_asset_kind: "CCD | PLT | CIS2"
facilitator_preset: "self-hosted | fizzl-mainnet-sponsored | fizzl-testnet-sponsored | https://..."
sbom_output_path: "agent-os-sbom.cdx.json"
```

## Output Schema

```yaml
status: "verified | blocked"
governance_bridge_ok: true
browser_sandbox_verdict_passed: true
escrow_commitment_hex: "64-char sha256 hex"
compliance_pack_verified: true
sbom_spec_version: "1.5"
verification_commands:
  - "npm run build-sdk"
  - "npm run verify-phase17-ui-wiring"
  - "npm run verify-governance-bridge"
  - "npm run verify-browser-sandbox"
  - "npm run verify-escrow-contract-spec"
  - "npm run verify-chaos-resilience"
  - "npm run verify-phase17-e2e"
```

## Quality Gate

- [ ] External TS and Python bridge clients fail closed without verified `DecisionReceipt`s and never transmit private keys or raw PII.
- [ ] `PolicyScopedBrowserSession` blocks forbidden schemes & SSRF targets, defangs prompt injections, redacts passwords/PANs/SSNs/Bearer tokens, and enforces `BROWSER_MUTATION_RECEIPT_REQUIRED`.
- [ ] Concordium escrow encoders reject invalid addresses, non-passing release verdicts, invalid quorum `M > N`, and bps sums `!= 10000`.
- [ ] `evaluateFacilitatorCapFallback` handles both HTTP `429` and HTTP `200` structured x402 `errorReason` codes (`seller_fee_credit_needed`, `*_limit`).
- [ ] `generate-sbom.mjs` emits deterministic CycloneDX `1.5` JSON with `pkg:npm/...` PURLs and integrity hashes.

## Chain Metadata

```yaml
skill_slug: universal-governance-bridge-browser-sandbox-and-live-cockpit
stage: S4
suggested_next:
  - production-scale-sandbox-marketplace-and-mobile-signing
  - federated-a2a-escrow-and-compliance-packs
  - security-and-hardening
  - release-checklist
```

## Error Handling

- **`BROWSER_SSRF_BLOCKED` / `BROWSER_ORIGIN_DENIED`:** Add the exact HTTPS origin to `allowedOrigins` in the mandate; never allow cloud metadata or private IPs.
- **`BROWSER_MUTATION_RECEIPT_REQUIRED`:** Present `computeBrowserMutationTermsDigest()` to the human operator (Desktop Panel or Mobile Companion PWA) and pass the signed `DecisionReceipt`.
- **`seller_fee_credit_needed` (HTTP 200):** Direct seller to `operator.sponsorshipCaps.feesUrl` or fall back to `--facilitator self-hosted`.
- **`facilitator_daily_limit` / `buyer_daily_limit` (HTTP 200):** Switch to `--facilitator self-hosted` or user-paid CCD gas.
