<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.5.0 — Autonomous Agent Labor Market, Verifiable Model Provenance & `v6.0.0` Launch (`v6.0.0` / `AO-37E`)

**Status:** Implemented (PRs `#701`, `#702`, PR 3; awaiting `v6.0.0` release review).
**Target Release:** **`v6.0.0`**
**Catalog Milestone:** `141 × 141 × 31` → **`142 × 142 × 31`**

## Goal
Deliver the flagship **`v6.0.0`** milestone — connecting local self-improving intelligence with an **Autonomous Agent Labor Market** (agent-to-agent sub-hiring gated by CIS-8004 reputation, owner-signed Spend Control, x402 payment and verified escrow support, and automated verification/disputes), **Verifiable Local Model Provenance Cards** (`Open Protocol v2.0`), the symmetrical **`142 × 142 × 31`** catalog (`SmartDispatch-142`), and complete Desktop + Web + Docs + Benchmark launch readiness.

## Dependencies
- Sprints `37.1.0`–`37.4.0`.
- Phases 35–36 Spend Control & Marketplace (`/services/`, `/marketplace/`).
- Choose a versioned recovery adapter at freeze. [Draft #647](https://github.com/ronnikc/agent-os-protocol/pull/647) provides proposed conformance cases for [x402#4774](https://github.com/x402-foundation/x402/issues/4774). Track upstream status separately. A pending proposal does not block local work. Record which cases pass against the actual adapter before claiming interoperability.

## Affected Modules
- `packages/concordium-commerce/src/agent-labor-market.ts` *(autonomous sub-hiring discovery, CIS-8004 reputation scoring, Spend-Control-gated escrow lock, automated `TaskVerifierContract` settlement & signed M-of-N dispute arbitration)*
- `packages/forge/src/model-provenance-card.ts` *(hybrid-signed public summary derived from the private training and evaluation record)*
- `apps/workbench-ui/src/views/LaborMarket.tsx` & `apps/website/` *(`v6.0.0` hero refresh, Desktop Workbench + Forge + NOCA + Labor Market showcase, benchmarks)*
- `agent-os/sub-agents/` *(1 new specialist agent + 1 new bundled skill → final symmetrical **`142 × 142 × 31`** catalog)*
- `agent-os/scripts/verify-phase37-e2e.ts` *(integrated offline E2E gate wired into `npm run verify-all`)*
- `README.md`, `CHANGELOG.md`, `agent-os/STATE.md`, `docs/benchmarks.md`, `docs/release-history.md`, `apps/desktop/src-tauri/tauri.conf.json` *(bump to `6.0.0`)*

## Acceptance Criteria
1. **Autonomous sub-hiring.** Verify specialist identity and reputation, bind the agreement and apply the current owner-signed Spend Control policy. Preserve browse-only by default, ask-every-time and autonomous execution within the owner's limits. A hard-limit breach denies the order. A different limit requires a newly signed policy and fresh evaluation. An eligible order above the automatic threshold can request approval. Reserve outstanding obligations and fees atomically by asset across concurrent hires and nested delegations. Child authority cannot exceed the parent grant.
2. **Provenance cards.** Use the `5.2` private manifest and evaluation evidence to produce a hybrid-signed `LocalModelProvenanceCard` (`Ed25519` + `ML-DSA-65`). Show the proposed public fields and require separate publication authorization. Keep private identifiers, dataset fingerprints, prompts and paths local.
3. **Symmetrical `142 × 142 × 31` Catalog & `SmartDispatch-142`:** Adds `agent-labor-market-and-dispute-architect` + `autonomous-subhiring-reputation-and-escrow-disputes`; `npm run sync-roster-catalog` and `agent-os roster audit` pass with `0` dangling/orphan skills, `0` catalog drift, pairwise Jaccard overlap within bounds, and 100% top-1/top-3 on roster-derived smoke prompts. Freeze a second suite of unseen paraphrases, ambiguous requests and out-of-scope tasks before tuning. Publish sample sizes, top-1/top-3 accuracy, abstentions and regressions by task family separately.
4. **Integrated Phase 37 E2E Verification Gate (`verify-phase37-e2e.ts`):** Deterministic offline suite proving: Workbench thread + receipt-gated PR → multi-source/repo-to-Unsloth export + parallel Forge capture + local tool-call harness repair + SelfForge promotion block-on-regression/pass-on-win → NOCA zero-credential proxy env check + 3-controller takeover → Hybrid Frontier+Local distillation + Watercooler ACL isolation → Simulated sub-hiring escrow + dispute resolution + `LocalModelProvenanceCard` verification.
5. **Pagination, Error Parsing & Loading States:** Marketplace specialist discovery, active sub-hire contracts, dispute cases, and provenance cards unwrap paginated `{ data, total, page, page_size }` via `(res as any).data ?? []` per **R-23**; errors parse `err?.response?.data?.error ?? error.message` via `toast.error`; Propose Sub-Hire, Approve Escrow, Verify & Settle, Open Dispute, and Sign Provenance Card buttons enforce `disabled={saving || loading}`.
6. **Flagship `v6.0.0` Release Readiness:** Full parity across `README.md`, `prompt.txt`, `docs/benchmarks.md`, `apps/website/`, Desktop installers (Windows/macOS/Linux), Docker image, npmjs, PyPI, crates.io, and Go module — with `npm run verify-all` 100% green and `0` security advisories.

### Release evidence for autonomous spending

- Bind one purchase ID to the principal, specialist, signed terms, task, asset, network, amount, fee terms, expiry, verifier version and pre-payment `criteriaHash`. Require independently verifiable evidence that the criteria were committed before payment. A hash first seen after delivery yields `criteria_timing_unproven` even if bytes match. Verify delivered bytes against the committed digest, then independently run the approved verifier or validate a scoped attestation. A caller-supplied verdict cannot authorize payment.
- Track payment, merchant fulfillment, buyer acceptance, artifact availability and escrow disposition independently. A successful download or digest match alone cannot release funds. A proven evaluation failure opens a signed dispute. Missing evidence leaves settlement on hold. Keep immediate payment and escrow funding as distinct settlement paths. Require finalized funding before escrow release. A dispute freezes release pending an authorized resolution.
- For the proposed `#3848` cases, `409 operation_in_flight` with `Retry-After` may become `503 payment_unresolved` without it. Keep the reservation and identity. No repeat charge, refund or fulfillment while unresolved. Only confirmed payment permits the proposed `#4774` delivery reconciliation case. On `202 reconciliationRequired: true` without `Retry-After` pause automatic fulfillment retries with zero additional provider calls. Preserve the purchase ID.
- For Hedera, keep inconclusive evidence `unknown`. Require expired validity and an authoritative lookup covering the entire window for `confirmed_absent`. A fresh transaction ID also requires an explicit new purchase decision. Treat these and the timing case as proposed fixtures until verified.
- Test concurrent hires against one budget, duplicate submissions, crash after broadcast, restart, conflicting release/return and dispute recovery. Persist reservations, operation IDs and states across workers. Reconcile uncertain results before further effects. Require at most one finalized disposition per funded agreement.
- Keep synthetic references confined to simulation. Require a real transport, durable state, policy authorization and independently checked finality for every enabled rail and asset. Exercise funding, release, return, dispute hold and lost-response recovery on the supported test network. Record redacted evidence and actual deployment scope. An offline pass alone cannot enable real funds. Unsupported escrow remains explicitly simulated.

## Reuse Check (R-43)
- **Reusing:** `SpendControlPolicy` & `AuthoritativeOrderEngine` (`packages/concordium-commerce`), `VerifierGatedEscrowEngine` (`packages/concordium-commerce`), `AgentPassport` v2 (`packages/protocol-core`), `TaskVerifierContract`, `MarketplaceRegistry`, and `@agent-os/forge` (Sprint `37.2.0`). Reuse the verifier engine's decision logic. Its in-memory state and optional simulated settlement callback cannot establish live finality. Follow the [existing activation criteria](../escrow-lifecycle.md).
- **No match:** `AgentLaborMarketCoordinator` (reputation-weighted autonomous sub-hiring + dispute flow) and `LocalModelProvenanceCard` (`Open Protocol v2.0` model manifest).

## C.1 API Contract Trace
- Mount point: `packages/lobby-server/src/server.ts` & `agent-os/scripts/agent-os-panel-server.ts` → `/api/v1/labor-market/*`, `/api/forge/provenance/*`
- Endpoints:
  - `GET /api/v1/labor-market/specialists` → `{ data: SpecialistListing[], total, page, page_size }` (R-23 unwrap)
  - `POST /api/v1/labor-market/hire` → `purchaseId`, `specialistDid`, `taskSpec`, `termsDigest`, `network`, `assetId`, `maxBudgetAtomic`, `feeTerms`, `expiresAt`, `spendPolicyId`, `verifierContractSha256`, `criteriaHash` and `commitmentEvidenceId`. Resolve the authenticated principal, signed policy and required authorization server-side. Reject changed terms on replay.
  - `POST /api/v1/labor-market/contracts/:id/verify-and-settle` → `operationId`, `deliverableSha256` and `evidenceBundleId`. Verify evidence against the original contract, authority and current state. Return pending while finality is unknown.
  - `GET /api/v1/labor-market/contracts/:id` → authorized status of each independent observation, disposition and outstanding reconciliation.
  - `POST /api/v1/labor-market/contracts/:id/dispute` → required: `operationId`, `reason`, `evidenceBundleSha256`, `decisionReceipt`
  - `POST /api/v1/labor-market/contracts/:id/resolve-dispute` → `operationId`, `resolutionDigest` and `authorityReceipts[]`. Check the agreed quorum and disposition before applying a resolution.
  - `POST /api/forge/provenance/sign` → `generationId`, `summaryDigest` and `decisionReceipt`. Publication requires separate authorization.
  - `GET /api/forge/provenance/cards` → `{ data: LocalModelProvenanceCard[], total, page, page_size }`.

## C.2 Form Completeness Gate
- Entity reference check: Specialist DID selector, Spend Control Policy selector, Verifier Contract selector, and Model Generation selector use `<select>` controls.
- Required field check covers all hire terms, the current signed policy, commitment evidence and verifier contract. Bind the confirmation view to the exact agreement.
- Button state check: Propose Sub-Hire, Approve Escrow, Settle, Open Dispute, and Sign Provenance Card buttons enforce `disabled={saving || loading}`.

## B5 Accessibility (MANDATORY)
- Complete WCAG 2.1 AA review across `LaborMarket.tsx` and the full `v6.0.0` `apps/workbench-ui/` shell; keyboard-navigable escrow/dispute approval cards with verbatim terms preview, `aria-live="polite"` settlement status updates, and focus trap on `DecisionReceipt` confirmation dialogs.

## Agent Assignment
| Role | Responsibility |
|---|---|
| `agent-labor-market-and-dispute-architect` (Lead) | Autonomous sub-hiring coordinator, reputation weighting, escrow settlement & dispute arbitration |
| `commerce-payments` | Spend Control, versioned recovery profile and separately verified escrow transports |
| `local-llm-finetuning-and-eval-specialist` | `LocalModelProvenanceCard` (`Open Protocol v2.0` hybrid-signed manifest) |
| `frontend` | `LaborMarket.tsx`, `v6.0.0` website & Desktop polish |
| Accessibility Specialist (Lead) | Final `v6.0.0` WCAG 2.1 AA audit across Workbench UI & Labor Market |
| `release` | `verify-phase37-e2e.ts`, `SmartDispatch-142`, `v6.0.0` release notes & multi-channel packaging |

## Out of Scope
| Item | Classification | Action |
|---|---|---|
| Legacy `?legacy=1` vanilla panel removal | Scope boundary | Remove deprecated vanilla tabs only after `v6.0.0` migration window (`v6.1.0`) if zero blocker regressions |
| Custodial payment holding on public `agent-os-protocol.com` | Scope boundary | Public host stays strictly non-custodial (Option A invariant from `v5.0.1`) |
