<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 9.0.0 — Pre-Commit Request Decision Hooks & Verifiable Operator Receipts (`AO-9A`)

**Status:** **Delivered** (`PR #378`, commit `e2e8593`)

## Goal
Provide a non-custodial pre-commit hook and verifiable operator receipt envelope at the exact point Agent OS records a `LobbyRequest` decision, binding `request_id`, `decision`, `agent_id`, `mandate_ref`, and a deterministic `terms_digest` of the exact terms shown before the click.

## Delivered Artifacts
1. `packages/protocol-core/src/decision-receipts.ts` + `lobby-protocol.ts` + `approvals-inbox.ts`: canonical JSON + SHA-256 `computeRequestTermsDigest()`, `DecisionReceipt` v1 envelope (`ed25519` | `es256` | `concordium-account` | `custom`), `validateDecisionReceiptBinding()`, `signDecisionReceiptEd25519()`, `verifyDecisionReceiptEd25519()`, and `request_decided` audit event.
2. `packages/lobby-server/src/decision-hooks.ts` + `coordinator.ts` + `server.ts`: shared pre-commit pipeline supporting loopback/HTTPS SSRF-guarded `AGENT_OS_DECISION_HOOK_URL`, programmatic `LobbyServerOptions.onRequestDecision`, direct client-signed `decision_receipt` + `expected_terms_digest` (`409` TOCTOU guard), and `GET .../requests/:id/receipt`.
3. `agent-os/scripts/agent-os-panel-server.ts` + `agent-os-panel/tabs/requests.js` + `app.js`: unified local decision pipeline (`recordLocalRequestDecision`), fixed `localCoordinator` alias on `/api/approvals/unified`, verbatim structured `terms` rendering without silent truncation, `expected_terms_digest` on click, and collapsible **Signed Receipt** inspector.
4. `docs/lobby/decision-hooks.md`, `.env.example`, and `agent-os/scripts/verify-decision-hooks.ts` (`npm run verify-decision-hooks`, 6/6 passing, wired into `verify-all`).
