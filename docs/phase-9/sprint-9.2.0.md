<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 9.2.0 — Mandate-Aware Policy Gate & Signed Receipts Across All 6 Unified Approval Gates (`AO-9C`)

## Goal
Extend canonical `terms_digest` and verifiable `DecisionReceipt` enforcement across all 6 Unified Approvals Inbox gates (`lobby`, `loop`, `skill`, `handoff`, `sandbox`, `finops`) and add a fail-closed Mandate Policy Evaluator backed by `AgentDelegationManager`.

## Deliverables
1. `packages/protocol-core/src/approvals-inbox.ts`: add deterministic `computeUnifiedApprovalTermsDigest(item)` so every Unified Approval item carries a canonical `terms_digest` (loop action/runId/goal, skill diff, handoff review, sandbox changed files, finops budget alert, lobby structured terms).
2. `packages/lobby-server/src/mandate-gate.ts`: `MandatePolicyEvaluator` integrating with `@agent-os/identity-derived`'s `AgentDelegationManager` to check grant status (`active`), expiry, live `accountAuthorityFingerprint` revocation, allowed actions, and optional `spendingCap` against `terms.amount`/`terms.asset` before committing a decision.
3. `agent-os/scripts/agent-os-panel-server.ts`: route all 6 Unified Approval decision sources through the pre-commit hook + receipt binder, persist unified receipts, and expose `GET /api/approvals/unified/receipts` (plus `GET /api/approvals/unified/receipts/:id`).
4. Verification script `agent-os/scripts/verify-mandate-gates.ts` (`npm run verify-mandate-gates`, wired into `verify-all`).
