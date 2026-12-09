<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 17 Architecture Specification (`v2.5.0`)

## 1. Live Panel & Remote Lobby Wiring (`AO-17A`)
- **Panel Compliance & SIEM Routes (`agent-os/scripts/panel-routes/compliance-routes.ts`):**
  - `GET /api/compliance/export?framework=all|eu-ai-act|iso-27001|soc2` — builds a verified Compliance Evidence Pack from live receipts, verdicts, and refusals with mandatory `TECHNICAL EVIDENCE ARTIFACT ONLY` disclaimer.
  - `POST /api/compliance/verify` — offline verifies an uploaded Compliance Evidence Pack, returning `400` on tampering or secret/PII leakage.
  - `POST /api/compliance/policy/evaluate` — evaluates a declarative `PolicyRuleSet` against a sample action and returns allow/refusal trace.
- **Panel Escrow & Facilitator Routes (`agent-os/scripts/panel-routes/escrow-routes.ts`):**
  - `GET /api/escrow/list`, `POST /api/escrow/create`, `POST /api/escrow/lock`, `POST /api/escrow/verify-release`, `GET /api/escrow/facilitators` — exposes `VerifierGatedEscrowEngine` and `BUILTIN_FACILITATOR_PRESETS` (`self-hosted` default + opt-in Fizzl Mainnet/Testnet presets) to the Desktop Panel UI (`agent-os-panel/tabs/ops-cockpit.js`).
- **Live Mobile Companion Lobby Routes (`packages/lobby-server/src/server.ts`, `apps/lobby-web/companion.html`):**
  - Wires `CompanionPairingManager` directly onto `POST /api/v1/agent-lobby/:id/companion/pair`, `POST /api/v1/agent-lobby/:id/companion/claim`, `GET /api/v1/agent-lobby/:id/companion/approvals`, and `POST /api/v1/agent-lobby/:id/companion/cosign` with full `409 PAIRING_TOKEN_REPLAYED`, `410 PAIRING_TOKEN_EXPIRED`, `403 VOICE_CANNOT_SIGN`, `403 REMOTE_EXECUTION_DISABLED`, and `409 TERMS_DIGEST_MISMATCH` enforcement.

## 2. Universal External Agent Governance Bridge — TS + Python (`AO-17B`)
- **5th Public Standalone SDK (`packages/governance-bridge/`, `@agent-os-protocol/governance-bridge`):**
  - Compiled ESM (`dist/index.js`) + TypeScript declarations (`dist/index.d.ts`), packed into `agent-os-governance-bridge-<version>.tgz` in `.github/workflows/publish-sdk.yml` and verified by `npm run verify-sdk-packages`.
  - Exposes `AgentOsGovernanceBridge` with 4 universal primitives for any external framework:
    1. `requireApproval(params)` — computes canonical `terms_digest`, posts approval request to Local Panel or Remote Lobby, verifies returned `DecisionReceipt` (supports M-of-N & Mobile Companion co-signing), fails closed on denial or mismatch.
    2. `verifyDeliverable(contract, workspaceDir)` — runs independent `TaskVerifierContract` and returns signed `VerificationVerdict`.
    3. `authorizeX402Payment(params)` — resolves `FacilitatorRegistry` preset (`self-hosted` / `fizzl-mainnet-sponsored` / `fizzl-testnet-sponsored` / custom), checks spending cap, binds `decisionReceiptDigest`, and returns preflight/authorization bundle.
    4. `exportAuditAndCompliance(framework)` — produces offline-verifiable `.agent-os-audit.json` & EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Pack including all external framework actions.
- **Zero-Dependency Python 3.10+ Client (`sdks/python/agent_os_bridge/`):**
  - Pure Python stdlib (`urllib.request`, `json`, `hashlib`, `dataclasses`) — zero `pip` runtime dependencies so LangGraph, CrewAI, AutoGen, and OpenAI Agents SDK teams drop it in cleanly; includes copy-paste LangGraph & CrewAI middleware snippets.

## 3. Policy-Scoped Agent Browser Sandbox & Visual Verifier (`AO-17C`)
- **Package (`packages/browser-tools/src/browser-sandbox.ts`, `@agent-os/browser-tools`):**
  - `BrowserSandboxPolicy`: `{ allowedOrigins: string[]; allowFormSubmission?: boolean; allowPaymentClicks?: boolean; requireDecisionReceiptForMutations?: boolean; maxActionsPerRun?: number; }`
  - **SSRF & Origin Guard:** Enforces exact origin allowlist, blocks private RFC1918/link-local/cloud metadata IPs (`169.254.169.254`), `file://`, `javascript:`, and `data:` navigation schemes.
  - **Human Mutation Gate:** Clicking submit/checkout/delete buttons or submitting forms requires an explicit verified `DecisionReceipt` bound to canonical action `terms_digest` (`403 BROWSER_MUTATION_RECEIPT_REQUIRED`), emitting `CapabilityRefusalRecord`s on denied actions.
  - **Secret & PII DOM Redaction:** Strips `<input type="password">`, bearer/API tokens, credit-card/SSN patterns, and hidden auth cookies before returning DOM snapshots to the LLM.
  - **`browser-assert` Verifier:** Extends `TaskVerifierContract` with deterministic DOM/assertion verification (`expectedSelector`, `expectedText`, `forbiddenText`, `allowedOrigin`) producing a standard `VerificationVerdict`.

## 4. Concordium Escrow Smart-Contract Spec & Live Rehearsal (`AO-17D`)
- **Canonical Contract Interface (`packages/concordium-commerce/src/escrow-contract-spec.ts`):**
  - Defines deterministic JSON/CBOR parameter encoders & commitment hashes for Concordium CIS-2/PLT and native CCD verifier-gated escrow entrypoints: `escrow.lock`, `escrow.release_with_verdict`, `escrow.open_dispute`, and `escrow.settle_arbitration`.
  - Commits `verifierContractSha256`, `buyerDecisionReceiptDigest`, and `arbitratorQuorumM` into a canonical 32-byte on-chain memo/commitment digest verifiable offline and on-chain.
- **Live Rehearsal Tooling (`scripts/probe-public-services.mjs`, `agent-os/scripts/verify-testnet-escrow-live.ts`):**
  - Adds opt-in `fizzl-testnet` (`https://ccd-facilitator.fizzl.eu/supported` + `/transactions.json`) and `fizzl-mainnet` (`https://checkout.fizzl.eu/supported` + `/transactions.json`) live probes.
  - Keeps offline CI (`npm run verify-all`) 100% network-independent.

## 5. Supply-Chain Hygiene, Node 24 Actions, CycloneDX SBOM & Chaos Suite (`AO-17E`)
- **Dependency Hygiene & Node 24 Actions:** Resolve transitive lockfile vulnerabilities without breaking runtime APIs; upgrade `.github/workflows/*.yml` actions cleanly to Node 24-compatible major versions (eliminating deprecation warnings).
- **CycloneDX 1.5 SBOM (`scripts/generate-sbom.mjs`):** Zero-dependency generator producing deterministic `agent-os-sbom.cdx.json` from `package-lock.json` + workspace manifests, verified by `verify-desktop-packaging` and attached to GitHub Releases.
- **Chaos & Resilience Gate (`agent-os/scripts/verify-chaos-resilience.ts`):** Fault-injection tests proving:
  1. SQLite WAL `BackgroundAgentRunner` mid-run crash recovery without duplicate completed steps.
  2. `PostgresStateCoordinator` advisory-lock contention rollback & clean recovery after lock release.
  3. `EnterpriseSiemDispatcher` transient 503 outage recovery with exponential retry & zero secret leakage.
  4. `FacilitatorRegistry` `429` sponsored-cap failover to `seller-prepaid-fees` (`feesUrl`) and `self-hosted`.
  5. Runaway confined child process killed cleanly on timeout with zero orphan leak.
