<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.5.0 — Autonomous Agent Labor Market, Verifiable Model Provenance & `v6.0.0` Launch (`v6.0.0` / `AO-37E`)

**Status:** Planning Draft (awaiting Phase 37 approval)
**Target Release:** **`v6.0.0`**
**Catalog Milestone:** `141 × 141 × 31` → **`142 × 142 × 31`**

## Goal
Deliver the flagship **`v6.0.0`** milestone — connecting local self-improving intelligence with an **Autonomous Agent Labor Market** (agent-to-agent sub-hiring gated by CIS-8004 reputation, owner-signed Spend Control, x402 escrow, and automated verification/disputes), **Verifiable Local Model Provenance Cards** (`Open Protocol v2.0`), the symmetrical **`142 × 142 × 31`** catalog (`SmartDispatch-142`), and complete Desktop + Web + Docs + Benchmark launch readiness.

## Dependencies
- Sprints `37.1.0`–`37.4.0`.
- Phases 35–36 Spend Control & Marketplace (`/services/`, `/marketplace/`).
- Final resolution of draft `PR #647` (`258fd99`, tracking `x402-foundation/x402#4774`) prior to `v6.0.0` freeze if merged upstream.

## Affected Modules
- `packages/concordium-commerce/src/agent-labor-market.ts` *(autonomous sub-hiring discovery, CIS-8004 reputation scoring, Spend-Control-gated escrow lock, automated `TaskVerifierContract` settlement & signed M-of-N dispute arbitration)*
- `packages/forge/src/model-provenance-card.ts` *(`Open Protocol v2.0` hybrid-signed `LocalModelProvenanceCard`: base model digest, dataset digest with zero private data, tool-call qualification score, zero-regression benchmark delta)*
- `apps/workbench-ui/src/views/LaborMarket.tsx` & `apps/website/` *(`v6.0.0` hero refresh, Desktop Workbench + Forge + NOCA + Labor Market showcase, benchmarks)*
- `agent-os/sub-agents/` *(1 new specialist agent + 1 new bundled skill → final symmetrical **`142 × 142 × 31`** catalog)*
- `agent-os/scripts/verify-phase37-e2e.ts` *(integrated offline E2E gate wired into `npm run verify-all`)*
- `README.md`, `CHANGELOG.md`, `agent-os/STATE.md`, `docs/benchmarks.md`, `docs/release-history.md`, `apps/desktop/src-tauri/tauri.conf.json` *(bump to `6.0.0`)*

## Acceptance Criteria
1. **Autonomous Agent-to-Agent Sub-Hiring (`agent-labor-market.ts`):** A Boss/Coordinator agent discovers external specialist agents on `/marketplace/` or `/services/`, verifies CIS-8004 `did:ccd:` AgentPassport + proof-backed reputation receipts, proposes an x402 micro-bounty strictly inside owner-signed Spend Control caps (Browse-Only `$0` default preserved; over-cap escalates to human approval), executes automated `TaskVerifierContract` acceptance checks on the returned deliverable, and auto-settles on pass — or opens a cryptographically signed dispute bundle on failure.
2. **Verifiable Local Model & Adapter Provenance Cards:** Every promoted local LoRA/GGUF generation emits an `Open Protocol v2.0` hybrid-signed (`Ed25519` + `ML-DSA-65`) `LocalModelProvenanceCard` attesting base weights hash, dataset SHA-256, tool-call qualification score, and held-out benchmark delta (zero raw training text or repo secrets included), optionally publishable to `/marketplace/`.
3. **Symmetrical `142 × 142 × 31` Catalog & `SmartDispatch-142`:** Adds `agent-labor-market-and-dispute-architect` + `autonomous-subhiring-reputation-and-escrow-disputes`; `npm run sync-roster-catalog` and `agent-os roster audit` pass with `0` dangling/orphan skills, `0` catalog drift, pairwise Jaccard overlap within bounds, and `100.0%` `SmartDispatch-142` top-1/top-3 precision.
4. **Integrated Phase 37 E2E Verification Gate (`verify-phase37-e2e.ts`):** Deterministic offline suite proving: Workbench thread + receipt-gated PR → multi-source/repo-to-Unsloth export + parallel Forge capture + local tool-call harness repair + SelfForge promotion block-on-regression/pass-on-win → NOCA zero-credential proxy env check + 3-controller takeover → Hybrid Frontier+Local distillation + Watercooler ACL isolation → Autonomous sub-hiring escrow + dispute resolution + `LocalModelProvenanceCard` verification.
5. **Pagination, Error Parsing & Loading States:** Marketplace specialist discovery, active sub-hire contracts, dispute cases, and provenance cards unwrap paginated `{ data, total, page, page_size }` via `(res as any).data ?? []` per **R-23**; errors parse `err?.response?.data?.error ?? error.message` via `toast.error`; Propose Sub-Hire, Approve Escrow, Verify & Settle, Open Dispute, and Sign Provenance Card buttons enforce `disabled={saving || loading}`.
6. **Flagship `v6.0.0` Release Readiness:** Full parity across `README.md`, `prompt.txt`, `docs/benchmarks.md`, `apps/website/`, Desktop installers (Windows/macOS/Linux), Docker image, npmjs, PyPI, crates.io, and Go module — with `npm run verify-all` 100% green and `0` security advisories.

## Reuse Check (R-43)
- **Reusing:** `SpendControlPolicy` & `AuthoritativeOrderEngine` (`packages/concordium-commerce`), `VerifierGatedEscrowEngine` (`packages/concordium-commerce`), `AgentPassport` v2 (`packages/protocol-core`), `TaskVerifierContract`, `MarketplaceRegistry`, and `@agent-os/forge` (Sprint `37.2.0`).
- **No match:** `AgentLaborMarketCoordinator` (reputation-weighted autonomous sub-hiring + dispute flow) and `LocalModelProvenanceCard` (`Open Protocol v2.0` model manifest).

## C.1 API Contract Trace
- Mount point: `packages/lobby-server/src/server.ts` & `agent-os/scripts/agent-os-panel-server.ts` → `/api/v1/labor-market/*`, `/api/forge/provenance/*`
- Endpoints:
  - `GET /api/v1/labor-market/specialists` → `{ data: SpecialistListing[], total, page, page_size }` (R-23 unwrap)
  - `POST /api/v1/labor-market/hire` → required: `specialistDid`, `taskSpec`, `verifierContractSha256`, `maxBudgetAtomic`, `spendPolicyId`
  - `POST /api/v1/labor-market/contracts/:id/verify-and-settle` → required: `deliverableSha256`, `verdict`
  - `POST /api/v1/labor-market/contracts/:id/dispute` → required: `reason`, `evidenceBundleSha256`, `decisionReceipt`
  - `POST /api/forge/provenance/sign` & `GET /api/forge/provenance/cards` → `{ data: LocalModelProvenanceCard[], total, page, page_size }`.

## C.2 Form Completeness Gate
- Entity reference check: Specialist DID selector, Spend Control Policy selector, Verifier Contract selector, and Model Generation selector use `<select>` controls.
- Required field check: Matches backend route validation (`maxBudgetAtomic`, `verifierContractSha256`).
- Button state check: Propose Sub-Hire, Approve Escrow, Settle, Open Dispute, and Sign Provenance Card buttons enforce `disabled={saving || loading}`.

## B5 Accessibility (MANDATORY)
- Complete WCAG 2.1 AA review across `LaborMarket.tsx` and the full `v6.0.0` `apps/workbench-ui/` shell; keyboard-navigable escrow/dispute approval cards with verbatim terms preview, `aria-live="polite"` settlement status updates, and focus trap on `DecisionReceipt` confirmation dialogs.

## Agent Assignment
| Role | Responsibility |
|---|---|
| `agent-labor-market-and-dispute-architect` (Lead) | Autonomous sub-hiring coordinator, reputation weighting, escrow settlement & dispute arbitration |
| `commerce-payments` | Spend Control + x402 v2 escrow integration (aligned with final `#4774` outcome) |
| `local-llm-finetuning-and-eval-specialist` | `LocalModelProvenanceCard` (`Open Protocol v2.0` hybrid-signed manifest) |
| `frontend` | `LaborMarket.tsx`, `v6.0.0` website & Desktop polish |
| Accessibility Specialist (Lead) | Final `v6.0.0` WCAG 2.1 AA audit across Workbench UI & Labor Market |
| `release` | `verify-phase37-e2e.ts`, `SmartDispatch-142`, `v6.0.0` release notes & multi-channel packaging |

## Out of Scope
| Item | Classification | Action |
|---|---|---|
| Legacy `?legacy=1` vanilla panel removal | Scope boundary | Remove deprecated vanilla tabs only after `v6.0.0` migration window (`v6.1.0`) if zero blocker regressions |
| Custodial payment holding on public `agent-os-protocol.com` | Scope boundary | Public host stays strictly non-custodial (Option A invariant from `v5.0.1`) |
