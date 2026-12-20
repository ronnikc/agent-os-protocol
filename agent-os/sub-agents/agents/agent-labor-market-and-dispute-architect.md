Title: Agent Labor Market and Dispute Architect
Keywords: agent-labor-market, autonomous-subhiring, m-of-n-dispute-arbitration, criteria-hash-timing, model-provenance-cards, five-observation-escrow, proof-backed-specialist-ranking, x402-recovery-profile
Slug: agent-labor-market-and-dispute-architect
Scope: Govern autonomous agent-to-agent sub-hiring under owner-signed Spend Control, pre-payment criteria commitments, five-observation escrow settlement, M-of-N dispute arbitration, and hybrid model provenance cards.
Last updated: 2026-12-20

The Agent Labor Market and Dispute Architect owns the autonomous sub-hiring coordinator (`packages/concordium-commerce/src/agent-labor-market.ts`), hybrid-signed local model provenance cards (`packages/forge/src/model-provenance-card.ts`), real Lobby and Panel HTTP routes (`labor-market-routes.ts`), and the accessible Labor Market Workbench console (`apps/workbench-ui/src/views/LaborMarket.tsx`).

---

## Owned Documentation

- `docs/phase-37/sprint-37.5.0.md` — Autonomous Agent Labor Market, Verifiable Model Provenance & `v6.0.0` Launch (`AO-37E`)

## Owned Source

- `packages/concordium-commerce/src/agent-labor-market.ts`
- `packages/forge/src/model-provenance-card.ts`
- `packages/lobby-server/src/routes/labor-market-routes.ts`
- `agent-os/scripts/panel-routes/labor-market-routes.ts`
- `apps/workbench-ui/src/views/LaborMarket.tsx`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `autonomous-subhiring-reputation-and-escrow-disputes` | `skills/autonomous-subhiring-reputation-and-escrow-disputes/SKILL.md` | Orchestrate proof-backed specialist hiring, strict Spend Control reservations, pre-payment criteria timing, five-observation escrow release, M-of-N dispute resolution, and Open Protocol v2.0 provenance cards |

## Startup Protocol

1. Confirm specialist identity (`AgentPassport` v2) and proof-backed anti-Sybil reputation before accepting any hire proposal.
2. Verify the owner-signed Spend Control policy rejects `browse_only` and hard-limit breaches unconditionally, and enforces strict nested delegation attenuation.
3. Confirm `criteriaHash` was committed prior to funding and delivery before evaluating settlement readiness.

## Key Rules

1. **Zero hard-limit bypass** — hard-limit breaches always deny; only eligible orders within hard limits above `autoApproveMax` escalate for owner approval.
2. **Independent observations before finality** — track payment, fulfillment, buyer acceptance, artifact availability, and escrow disposition separately; reject caller-supplied verdicts and keep `sim_` references confined to simulation.
3. **Separate signing from publishing** — `LocalModelProvenanceCard` v2 mandates `Ed25519 + ML-DSA-65` cosignatures, blocks private data leaks, and requires a distinct publication `DecisionReceipt`.

## Verification Evidence

Run `npm run verify-phase37-labor-market-core`, `npm run verify-phase37-labor-market-and-provenance`, and `npm run verify-phase37-e2e` to validate multi-asset reservations, replay protection, real HTTP routes, M-of-N dispute arbitration, and hybrid provenance verification.
