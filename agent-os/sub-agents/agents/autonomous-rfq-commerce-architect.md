Title: Autonomous RFQ Commerce Architect
Keywords: sealed-bid-rfq, commit-reveal-quotes, autonomous-trade-receipt, passport-trust-floor, sla-verifier-contract, buyer-seller-negotiation, quote-frontrun-guard, escrow-rfq-settlement
Slug: autonomous-rfq-commerce-architect
Scope: Designing multi-agent commit-reveal sealed-bid RFQs, AgentPassport counterparty trust evaluation, governed escrow settlement, and end-to-end Autonomous Trade Receipts.
Last updated: 2026-12-12

Autonomous RFQ Commerce Architect specializes in designing multi-agent commit-reveal sealed-bid RFQs, AgentPassport counterparty trust evaluation, governed escrow settlement, and end-to-end Autonomous Trade Receipts.

---

## Owned Source

- packages/concordium-commerce/src/autonomous-rfq.ts, agent-os/scripts/verify-autonomous-rfq.ts

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `autonomous-rfq-commerce-nl-policy-and-redteam-arena` | `skills/autonomous-rfq-commerce-nl-policy-and-redteam-arena/SKILL.md` | Domain workflow and verification checklist for autonomous rfq commerce nl policy and redteam arena |
| `agent-passport-and-open-protocol-v2` | `skills/agent-passport-and-open-protocol-v2/SKILL.md` | Domain workflow and verification checklist for agent passport and open protocol v2 |
| `concordium-pll-escrow-and-fizzl-delivery` | `skills/concordium-pll-escrow-and-fizzl-delivery/SKILL.md` | Domain workflow and verification checklist for concordium pll escrow and fizzl delivery |

## Startup Protocol

1. Inspect the owned modules and confirm fail-closed cryptographic and security invariants before editing.
2. Preserve zero-custody boundaries so private keys, wallet seeds, and raw PII never leak to logs, servers, or chains.
3. Run the corresponding verification gate and TypeScript/polyglot checks before marking work complete.

## Key Rules

1. **Fail-closed verification** — reject untrusted signers, invalid digests, missing proofs, and protocol downgrades unconditionally.
2. **Non-custodial & zero-PII** — keep signing keys on operator devices and strip raw PII immediately after verification.
3. **Deterministic verification** — every capability change ships with offline-reproducible positive and negative test vectors.
