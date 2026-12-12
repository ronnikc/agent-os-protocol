<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 29.3.0 (`AO-29D`) — Autonomous Multi-Agent Sealed-Bid RFQ & Governed Escrow Trade

## Objective
Enable buyer and seller agents to negotiate, bid, verify counterparties, settle via Concordium Protocol-Level Escrow (PLL) + Fizzl delivery proofs, and emit a single cryptographically verifiable **Autonomous Trade Receipt**.

## Deliverables
- Governed A2A Sealed-Bid RFQ Engine (`packages/concordium-commerce/src/autonomous-rfq.ts`):
  - `createGovernedRfq(...)`: signed buyer RFQ binding task spec digest, max budget, minimum `AgentPassport` trust floor, required `x402 buyer-requirements` facts, and immutable `verifierContractSha256`.
  - `submitSealedRfqQuote(...)` & `revealRfqQuote(...)`: commit-reveal sealed bidding preventing quote front-running (`RFQ_QUOTE_COMMITMENT_MISMATCH`, `RFQ_PASSPORT_UNVERIFIED`, `RFQ_BUDGET_EXCEEDED`).
  - `awardAndSettleRfq(...)`: validates winner `AgentPassport` + seller badge + PayOnce EU VoP (`MATCH`) + Hybrid PQ `DecisionReceipt` + `ConcordiumPllEscrowTransport` lock/release + `fizzl-fzdl-v1` Merkle/Jev delivery proof → emits signed **`AutonomousTradeReceipt`** chaining every cryptographic proof from human mandate to final `ExecutionAttestation`.
- Interactive *"Watch Two Agents Negotiate & Settle"* live replay/simulator panel in Mission Control & `/try/`.
- Verification gate: `agent-os/scripts/verify-autonomous-rfq.ts` (`npm run verify-autonomous-rfq`).
