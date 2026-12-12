<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 27.2.0 (`AO-27C`) — Unified Governed x402 Commerce Orchestrator

## Objective
Combine all 6 commerce verification & settlement primitives into a single fail-closed `payGovernedX402()` orchestrator inside `@agent-os-protocol/concordium-commerce`.

## Deliverables
- `packages/concordium-commerce/src/governed-x402-pipeline.ts`:
  - Single-call 6-stage fail-closed flow: `402` preflight + `buyer-requirements` → Seller Concordium badge check → PayOnce EU VoP + Pay-Once idempotency → Human `DecisionReceipt` + linkable `concordium-buyer-proof` consent → `FacilitatorRouter` settlement → `fizzl-fzdl-v1` Merkle delivery-proof + Jev verdict verification + `GovernedCommerceProofChain` output.
  - Cleanly abstracts escrow behind `PllEscrowTransport` (no live dependency on Jan 27 Concordium PLL or Dec 16 Fizzl `/delivery/:tx`).
- Verification gate: `agent-os/scripts/verify-governed-x402-pipeline.ts` (`npm run verify-governed-x402-pipeline`).
