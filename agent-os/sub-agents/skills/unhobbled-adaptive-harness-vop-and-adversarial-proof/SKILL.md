Title: Unhobbled Adaptive Harness, EU VoP Commerce, Adversarial Proof & Hybrid PQ Receipts
Keywords: harness-audit, eval-ablate, model-capability-tier, vop-payee-verification, pay-once-idempotency, delivery-merkle-proof, attack-scoreboard, hybrid-pq-receipts, ml-dsa-65, try-webcrypto, llms-txt
Agents: api, backend, commerce-payments, infrastructure, security, frontend, test, boss-agent
When to use: Auditing workspace harness bloat (`agent-os harness audit`), running locked fixture ablation sweeps (`agent-os eval ablate`), enforcing EU Reg 2024/886 Verification of Payee (`VoP`), Pay-Once idempotency, or Proof-of-Delivery Merkle escrow releases, executing the 42-attack adversarial scoreboard (`agent-os audit attacks`), or attaching/verifying optional Hybrid Post-Quantum (`ML-DSA-65` / `SLH-DSA`) co-signatures on `DecisionReceipt`s.
Version: 1.1.0
Last updated: 2026-12-10

# Unhobbled Adaptive Harness, EU VoP Commerce, Adversarial Proof & Hybrid PQ Receipts

## Overview

Phase 22 (`v3.2.0`) eliminates obsolete LLM scaffolding overhead on frontier models while strengthening verifiable commerce, adversarial red-team proof, and post-quantum cryptographic longevity — preserving zero custom smart contracts (PLL-ready escrow) and immutable governance gates.

## Workflow

1. **Audit Harness Scaffolding & Apply Model-Capability-Aware Profiles (`AO-22A`):**
   - Run `npx agent-os harness audit [--json]` (or loopback `GET /api/ops/harness-audit`) to classify workspace rules, skills, and hooks into **Keep (`removable: false` on governance gates)**, **Retune**, and **Ablate Candidates**.
   - Use `classifyModelCapabilityTier()` & `resolveAdaptiveExecutionPolicy()` (`@agent-os/adapters`) so frontier cloud models default to lean single-agent execution (`frontierLean` diary mode) while 7B–14B local models keep structured scaffolding.

2. **Prove Scaffolding Removals with the Automated Ablation Lab (`AO-22B`):**
   - Run `npx agent-os eval ablate <fixture.json>` (`runHarnessAblationSuite` in `@agent-os/loop`) to measure exact pass-rate, token, and latency deltas with vs. without removable toggles (`disableRedundantReviewer`, `disableSubAgentSplit`, `trimRitualPhrases`, `switchToMinimalShell`, `leanDiaryMode`).
   - Confirm governance toggles (`disableDecisionReceipt`, `disableMandateGate`, `disablePromptFirewall`, `disableVerifierGate`, `disablePayeeVerification`) always fail closed with `GOVERNANCE_ABLATION_FORBIDDEN`, and any accuracy regression fails closed with `EVAL_REGRESSION_BLOCKED`.

3. **Enforce EU Reg 2024/886 VoP, Pay-Once Idempotency & Delivery Merkle Proofs (`AO-22C`):**
   - Gate x402 / escrow payments through `evaluatePayeeVerificationGate()` (`@agent-os-protocol/concordium-commerce`): `MATCH` allows, `CLOSE_MATCH` pauses with `APPROVAL_REQUIRED`, and `NO_MATCH` / `UNVERIFIED` fail closed with `PAYEE_VERIFICATION_FAILED` even with a human receipt.
   - Persist settled invoices in `PayOnceIdempotencyLedger` (`PAYABLE_ALREADY_PAID` on replay).
   - Verify facilitator Proof-of-Delivery SHA-256 + binary Merkle inclusion proofs (`verifyDeliveryProofForEscrow`, `DELIVERY_HASH_MISMATCH` / `DELIVERY_PROOF_INVALID`) to produce `VerificationVerdict` objects driving `InMemoryPllEscrowTransport.releaseWithVerdict()` with zero custom smart contracts.
   - Run `npx agent-os doctor --x402 --badge <account> --check-payee "<legal name>"` (opt-in `--online` read-only checks) for live seller verification.

4. **Run the 42-Attack Adversarial Catalogue & Scoreboard (`AO-22D`):**
   - Execute `npx agent-os audit attacks [--json] [--out scoreboard.json]` (or loopback `GET /api/ops/attack-scoreboard`) to run 42 real fail-closed attacks across 7 security domains + 1,000 impostor fuzz trials asserting `falseGreenCount === 0`.
   - Verify the emitted `agent-os-attack-scoreboard/v1` SHA-256 artifact offline in `apps/auditor-portal/`.

5. **Attach & Verify Optional Hybrid Post-Quantum Co-Signatures (`AO-22E`):**
   - Activate the signed on-demand `pq-receipts` capability pack (`agent-os install pq-receipts`) when long-term archives require NIST FIPS-204 (`ML-DSA-65`) or FIPS-205 (`SLH-DSA-SHA2-128s`) co-signatures.
   - Use `attachPqCosignature()` and `verifyHybridDecisionReceipt()` (`@agent-os-protocol/protocol-core`), binding `agent-os-pq-cosig-v1:<classicalPayloadDigest>` and keeping classical-only receipts 100% backward compatible unless `requirePq: true`.

6. **Validate Zero-Wallet `/try/` Tour & `/llms.txt` (`AO-22F`):**
   - Keep `apps/website/try/index.html` 100% client-side W3C WebCrypto with zero external CDNs and visually QA-verify layout changes in Chromium.
   - Keep `apps/website/llms.txt` synchronized with Open Protocol v1.0 specs, published npm/PyPI/Go/Rust bridges, and CLI commands.

## Input Schema

```yaml
mode: harness-audit | eval-ablate | vop-delivery | attack-scoreboard | pq-receipts | try-tour
workspaceDir: string
ablationToggles: list<string>
payeeRequest:
  payTo: string
  expectedLegalName: string
  network: ccd:mainnet | ccd:testnet
pqAlgorithm: ML-DSA-65 | SLH-DSA-SHA2-128s
requirePq: boolean
```

## Output Schema

```yaml
ok: boolean
harnessAuditBucketCounts:
  keep: integer
  retune: integer
  ablate: integer
ablationReportSha256: string
vopVerdict: MATCH | CLOSE_MATCH | NO_MATCH | UNVERIFIED
attacksRefused: integer
falseGreenCount: integer
scoreboardSha256: string
pqVerified: boolean
```

## Quality Gate

- `npm run verify-harness-audit` passes (3/3)
- `npm run verify-eval-ablation` passes (4/4)
- `npm run verify-payee-vop-and-delivery` passes (4/4)
- `npm run verify-attack-catalogue` passes (4/4: 42/42 attacks refused, 0/1,000 false greens)
- `npm run verify-pq-receipts` passes (5/5)
- `npm run verify-phase22-e2e` passes (6/6)

## Chain Metadata

```yaml
slug: unhobbled-adaptive-harness-vop-and-adversarial-proof
stage: S4
suggested_next:
  - reactive-behavior-trees-acp-and-cooperative-steering
  - open-protocol-conformance-delegation-chains-and-enterprise-fleet
  - security-and-hardening
```

## Error Handling

- **Forbidden governance ablation toggle:** Fails closed immediately with `GOVERNANCE_ABLATION_FORBIDDEN`; never bypasses `DecisionReceipt`, mandate, firewall, or VoP gates.
- **Eval pass-rate regression during ablation:** Fails closed with `EVAL_REGRESSION_BLOCKED`; retain the baseline scaffolding toggle.
- **VoP impostor or replay:** `NO_MATCH` / `UNVERIFIED` fail closed with `PAYEE_VERIFICATION_FAILED`; duplicate payable IDs fail closed with `PAYABLE_ALREADY_PAID`.
- **Hybrid PQ tamper or missing provider:** Fails closed with `PQ_DIGEST_BINDING_MISMATCH`, `PQ_COSIGNATURE_INVALID`, or `PQ_PROVIDER_REQUIRED`.
