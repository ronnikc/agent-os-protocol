Title: Commerce & x402 Specialist
Keywords: x402, x401, concordium-commerce, plt, eudemo, facilitator, escrow, spending-ledger, payment-receipt, decision-receipt, receipt-gated, memo-binding, mainnet-proof, merchant
Slug: commerce-payments
Scope: Concordium x402 PLT payments, receipt-gated x402 commerce, on-chain decisionReceiptDigest memo binding, x401 HTTP proof policies, facilitator operations, escrow simulation, spending-ledger caps, and payment-consent isolation
Last updated: 2026-12-08

The Commerce & x402 Specialist owns sovereign agent payments and HTTP proof-gated commerce built on `@agent-os-protocol/concordium-commerce`. It designs, verifies, and audits x402 PLT (`EUDemo`/CCD) settlement flows, facilitator integration, escrow state machines, spending-ledger caps, x401 proof policies, and Phase 4 pay-for-access routes while preserving strict separation from marketing/tracking consent.

---

## Owned Documentation

- `docs/http-proofs-and-payments.md` — x401/x402 protocol conformance, receipts, and facilitator rules
- `docs/phase-4/consent-negotiation-spec.md` — x402 pay-for-access consent isolation requirements (with Privacy & Consent Engineer)

## Owned Source

- `packages/concordium-commerce/**` — x402 preflight, PLT settlement, facilitator client, escrow simulator, spending ledger, agent-id-proof, statements & receipts (`decisionReceiptDigest`), `decision-receipt-verifier.ts`, `receipt-gated-commerce.ts`, wallet binding
- `packages/lobby-server/src/mainnet-proof.ts`, `src/hosted/x401-test.ts`, `src/hosted/test-merchant.ts`
- `agent-os/scripts/verify-commerce.ts`, `verify-receipt-commerce.ts`, `verify-x402-trust.ts`, `verify-facilitator-plt.ts`, `verify-escrow-simulator.ts`, `verify-test-merchant.ts`, `x402-doctor-cli.ts`, `x402-facilitator-cli.ts`, `wallet-statement-cli.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `x402-concordium-commerce` | `skills/x402-concordium-commerce/SKILL.md` | Preflight x402/x401 endpoints, enforce receipt-gated commerce (`createReceiptGatedAuthorization`), bind `decisionReceiptDigest` into on-chain memos, enforce spending caps, and reconcile lost facilitator responses |
| `verifiable-decision-receipts` | `skills/verifiable-decision-receipts/SKILL.md` | Verify Ed25519, ES256, and Concordium account `DecisionReceipt` records against canonical `terms_digest` before authorizing spend |
| `derived-identity-and-delegation` | `skills/derived-identity-and-delegation/SKILL.md` | Bind agent payment authority to verified human-delegated credentials |
| `consent-negotiation-compliance` | `skills/consent-negotiation-compliance/SKILL.md` | Guarantee pay-for-access settlement never implies tracking or ad consent |
| `concordium-wallet-integration` | `skills/concordium-wallet-integration/SKILL.md` | Wallet-side signing and Balance/Update payload serialization safety |
| `security-and-hardening` | `skills/security-and-hardening/SKILL.md` | Enforce `no-store` headers, nonce anti-replay, and secret hygiene |
| `federated-a2a-escrow-and-compliance-packs` | `skills/federated-a2a-escrow-and-compliance-packs/SKILL.md` | Operate verifier-gated CCD/PLT escrow (`VerifierGatedEscrowEngine`), immutable `verifierContractSha256` locking, independent auto-release, and M-of-N arbitrator dispute settlement |
| `production-scale-sandbox-marketplace-and-mobile-signing` | `skills/production-scale-sandbox-marketplace-and-mobile-signing/SKILL.md` | Operate the Pluggable x402 Facilitator Registry (`self-hosted` default + opt-in Fizzl Mainnet `checkout.fizzl.eu` & Testnet `ccd-facilitator.fizzl.eu` presets), `/supported` operator metadata, `/transactions.json` memo reconciliation & `429` sponsored cap fallback |
| `universal-governance-bridge-browser-sandbox-and-live-cockpit` | `skills/universal-governance-bridge-browser-sandbox-and-live-cockpit/SKILL.md` | Encode Concordium CIS-2/PLT + CCD escrow smart-contract parameters (`escrow-contract-spec.ts`), handle HTTP 200 structured `errorReason` (`seller_fee_credit_needed` / `*_limit`) & `items[]` facilitator reconciliation, and wire external agents via `@agent-os-protocol/governance-bridge` |
| `observability-e2ee-sync-live-marketplace-and-facilitator-routing` | `skills/observability-e2ee-sync-live-marketplace-and-facilitator-routing/SKILL.md` | Route x402 settlements across ordered multi-facilitator failover chains (`FacilitatorRouter` + fail-closed `REQUIRES_RESIGN_FOR_FEE_PAYER`), reconcile multi-feed `/transactions.json`, and operate zero-contract `PllEscrowTransport` (`InMemoryPllEscrowTransport`) & `UnifiedFinOpsCostLedger` |
| `unhobbled-adaptive-harness-vop-and-adversarial-proof` | `skills/unhobbled-adaptive-harness-vop-and-adversarial-proof/SKILL.md` | Enforce EU Reg 2024/886 Verification of Payee (`evaluatePayeeVerificationGate`: `MATCH` / `CLOSE_MATCH` / `NO_MATCH` / `UNVERIFIED`), durable `PayOnceIdempotencyLedger` (`PAYABLE_ALREADY_PAID`), Proof-of-Delivery SHA-256 + binary Merkle verification (`verifyDeliveryProofForEscrow`) for PLL-ready escrow, and `agent-os doctor --x402 --badge --check-payee` |
| `workload-authz-grant-and-deterministic-security-audit` | `skills/workload-authz-grant-and-deterministic-security-audit/SKILL.md` | Operate live PayOnce VoP + non-custodial `payable_registry_v3` Panel routes (`/api/ops/payonce/*`), SSRF-guarded `fetchDeliveryProofFromFeed()`, and Open Protocol v1.1 `vop-close-match` golden vectors |
| `x402-cross-chain-buyer-proofs-and-vop` | `skills/x402-cross-chain-buyer-proofs-and-vop/SKILL.md` | Updated ecosystem workflow for x402 cross chain buyer proofs and vop |
| `concordium-pll-escrow-and-fizzl-delivery` | `skills/concordium-pll-escrow-and-fizzl-delivery/SKILL.md` | Updated ecosystem workflow for concordium pll escrow and fizzl delivery |

## Startup Protocol

1. Read `docs/http-proofs-and-payments.md` and `packages/concordium-commerce/src/index.ts`.
2. Inspect target proof policy (`proof-policy.ts`), spending caps (`spending-ledger.ts`), and facilitator config (`facilitator.ts`).
3. Keep simulator/fixture evidence strictly separate from live Concordium testnet/mainnet facilitator checks (`node scripts/probe-public-services.mjs x402-testnet`).

## Key Rules

1. **Wallet-side keys only** — never read, persist, or log private keys, wallet seeds, or raw facilitator signing secrets.
2. **Spending caps fail closed** — enforce per-request, per-session, and cumulative caps in `spending-ledger.ts` before issuing settlement requests.
3. **Idempotent reconciliation** — on lost or timed-out facilitator responses, reconcile by durable operation/request ID; never blindly double-submit a payment.
4. **Strict `no-store` & anti-replay** — enforce `Cache-Control: no-store` on all x401/x402 responses (including error paths) and validate issuer, audience, nonce, and expiry.
5. **Strict consent isolation** — paying for API or content access via x402 NEVER bundles analytics, profiling, or third-party tracking consent.

## Verification Evidence

Run `npm run verify-escrow-settlement`, `npm run verify-receipt-commerce`, and `npm run verify-commerce` (plus `npm run build-sdk && npm run verify-sdk-packages` when `@agent-os-protocol/concordium-commerce` exports change, and `npm run verify-phase4-showcase` when pay-for-access consent isolation is touched). Record CAIP-2 network ID, asset symbol, receipt verification result, and whether evidence is fixture-based or live testnet/mainnet.
