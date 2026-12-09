<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 15.2.0 — Verifier-Gated x402 Escrow & Automated Settlement (`AO-15C`)

## Goal
Upgrade `@agent-os-protocol/concordium-commerce` escrow into deterministic **Verifier-Gated Settlement** so CCD/PLT funds locked for cross-org or contractor agent tasks release automatically only when the mutually agreed `TaskVerifierContract` passes — with M-of-N human arbitration backed by tamper-evident `.agent-os-audit.json` evidence if disputed.

## Deliverables
1. **Verifier-Gated Escrow State Machine (`packages/concordium-commerce/src/verifier-escrow.ts`):**
   - Lifecycle: `draft` → `locked` (bound to buyer `DecisionReceipt` + `verifierContractSha256` + on-chain memo hash) → `verifying` → `released` (auto-settlement on verified `VerificationVerdict.passed === true`) | `disputed` → `refunded` / `settled_by_arbitration`.
   - Enforce fail-closed guards: mismatched `verifierContractSha256`, forged verdicts, or model self-claims never release locked funds.
2. **M-of-N Dispute Resolution & Evidence Attachment:**
   - When a task fails verification or times out, bundle the `FederatedHandoffOffer`, `DecisionReceipt`, failed `VerificationVerdict`, and `.agent-os-audit.json` snapshot for designated arbitrators; require an M-of-N arbitrator `DecisionReceipt` quorum to execute `refunded` or partial settlement.
3. **Verification (`agent-os/scripts/verify-escrow-settlement.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves happy-path lock → verified artifact → automatic settlement, proves failed/forged verdict blocks release, and proves M-of-N arbitrator dispute resolution + audit bundle integrity.
