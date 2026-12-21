Title: Autonomous Sub-Hiring, Reputation & Escrow Disputes
Keywords: agent-labor-market, autonomous-subhiring, m-of-n-dispute-arbitration, criteria-hash-timing, model-provenance-cards, five-observation-escrow, proof-backed-specialist-ranking, x402-recovery-profile
Agents: agent-labor-market-and-dispute-architect
When to use: Coordinate proof-backed specialist sub-hiring, Spend Control reservations, five-observation escrow settlement, M-of-N dispute arbitration, and hybrid model provenance cards.
Version: 1.0.0
Last updated: 2026-12-20

# Autonomous Sub-Hiring, Reputation & Escrow Disputes

## Overview

Guide safe operation of `AgentLaborMarketCoordinator`, `LocalModelProvenanceCard` v2 (`Ed25519 + ML-DSA-65`), and the pinned local x402 recovery profile (`x402-recovery-profile/v1-local`) for autonomous agent-to-agent commerce.

## Workflow

1. **Verify Specialist & Pre-Payment Commitment:** Register specialists with `AgentPassport` v2 and anti-Sybil `computeProofBackedReputation` proofs (rejecting self-claimed ratings). Record the canonical `criteriaHash` and `verifierContractSha256` commitment before funding or delivery.
2. **Enforce Spend Control & Delegation Attenuation:** Evaluate every hire atomically inside SQLite WAL `BEGIN IMMEDIATE` per `(budgetId, network, assetId)` and `feeAssetId` separately. Deny `browse_only` and hard-limit breaches unconditionally; escalate eligible over-auto orders with held capacity; attenuate nested child budgets, expiry, depth, and specialist subsets.
3. **Settle Through Five Independent Observations:** Track payment, fulfillment, acceptance, artifact digest, and escrow disposition independently. Reject caller-supplied verdicts, hold settlement on `criteria_timing_unproven`, confine `sim_` refs to simulation, and require `LiveSettlementTransportVerifier` for `verified_live`.
4. **Arbitrate Disputes & Recover Safely:** Auto-dispute failing verifications with `.agent-os-audit.json` evidence bundles, require M-of-N independent arbitrator `DecisionReceipt`s (never buyer/seller), keep at most one finalized disposition, and apply `#3848` / `#4774` recovery signals without repeat charges.
5. **Sign & Publish Provenance Cards Separately:** Strip all private paths, dataset fingerprints, and prompts before deriving `summaryDigest`, cosign with `Ed25519 + ML-DSA-65`, and require a separate `DecisionReceipt` to publish.

## Quality Gate

- `npm run verify-phase37-labor-market-core`, `npm run verify-phase37-labor-market-and-provenance`, and `npm run verify-phase37-e2e` pass
- Zero hard-limit overrides, zero digest-only releases, and zero private leaks in public provenance cards

## Chain Metadata

```yaml
slug: autonomous-subhiring-reputation-and-escrow-disputes
stage: S3
suggested_next:
  - runtime-verification
  - security-and-hardening
```
