<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 9 Architecture Specification

## 1. Design Principles
- **Non-custodial by construction:** Agent OS never accesses or stores operator private keys or wallet seeds. Signing happens in an operator-owned browser wallet, OS passkey authenticator, automated policy reviewer, or loopback signing daemon.
- **Deterministic canonical digests:** Every approval artifact computes a domain-separated SHA-256 hex digest over sorted canonical JSON (`agent-os-decision-terms-v1:` and `agent-os-decision-receipt-v1:`). Verifiers never rely on fragile DOM scraping or truncated prose.
- **Fail-closed security:** Out-of-process hooks and outbound webhooks are strictly loopback-only by default (opt-in HTTPS with private/link-local IP blocking), enforce `redirect: 'error'`, and reject mismatched digests (`409`/`422`) or invalid signatures (`400`).
- **Runtime-verified confidence:** Panel server routes must be modular, strictly typechecked (`typecheck-scripts`), and probed live over HTTP (`verify-panel-live`) — never verified solely via static string checks.

## 2. Subsystem Architecture

### 2.1 Verifiable Decision Receipts (`@agent-os-protocol/protocol-core` & `@agent-os-protocol/concordium-commerce`)
- `decision-receipts.ts` provides canonical JSON serialization, `computeRequestTermsDigest()`, `buildDecisionReceiptPayload()`, `validateDecisionReceiptBinding()`, `signDecisionReceiptEd25519()`, `verifyDecisionReceiptEd25519()`, `signDecisionReceiptEs256()`, and `verifyDecisionReceiptEs256()` (supporting raw P-256 SPKI PEM / JWK and WebAuthn authenticatorData+clientDataJSON assertions).
- `@agent-os-protocol/concordium-commerce` provides `verifyDecisionReceiptConcordium()` verifying Concordium account signature maps (`AccountTransactionSignature`) against on-chain/injected `AccountInfo` over `canonicalDecisionReceiptBytes(payload)`.
- `bin/agent-os.mjs verify-receipt` exposes zero-network offline receipt verification against expected terms JSON and public key / Concordium account JSON.

### 2.2 Mandate-Aware Unified Approval Gate (`@agent-os/lobby-server`)
- All 6 Unified Approvals Inbox sources (`lobby`, `loop`, `skill`, `handoff`, `sandbox`, `finops`) normalize into a uniform `ApprovalSubject` with a deterministic `terms_digest` (e.g. diff file hashes for `sandbox`, action+runId+goal for `loop`, proposedRule hash for `skill`, handoff summary+taskId for `handoff`, spend policy delta for `finops`).
- When `mandate_ref` is present and a `MandatePolicyEvaluator` (backed by `AgentDelegationManager`) is configured, the pre-commit gate verifies:
  1. The grant exists, is `active`, and is unexpired.
  2. Live `accountAuthorityFingerprint` matches (instant revocation propagation).
  3. Action and optional `spendingCap` (amount/asset in `terms`) are within policy bounds.
- Decisions across all 6 sources can attach a verified `DecisionReceipt`, stored in a unified decision receipt ledger and queryable via `GET /api/approvals/unified/receipts`.

### 2.3 External Agent Kit Interop (`@agent-os/relay` & `@agent-os/lobby-server`)
- `LobbyMcpServer` adds:
  - `request_approval({ title, description, category?, mandate_ref?, terms?, context? })`
  - `get_decision_receipt({ request_id })`
- `OutboundWebhookDispatcher` (`packages/lobby-server/src/outbound-webhooks.ts`) delivers signed JSON event notifications (`X-Agent-OS-Event`, `X-Agent-OS-Delivery`, `X-Agent-OS-Timestamp`, `X-Agent-OS-Signature-256` HMAC-SHA256 or `X-Agent-OS-Signature-Ed25519`) with SSRF protection, bounded retries, and delivery history.

### 2.4 Panel Server Modularization & Type Safety (`agent-os/scripts/`)
- Extract cohesive route handlers from `agent-os-panel-server.ts` into `agent-os/scripts/panel-routes/` (`approvals-routes.ts`, `local-requests-routes.ts`, `coordination-routes.ts`, `files-routes.ts`).
- Add `tsconfig.scripts.json` + `npm run typecheck-scripts` checking `agent-os/scripts/panel-routes/` and core panel/verification scripts so undeclared symbols (like the pre-existing v1.6.0 `localCoordinator` crash) are caught at compile time.
- Add `npm run verify-panel-live` booting `agent-os-panel-server.ts --no-relay` on an ephemeral port and exercising live GET/POST routes across Files, Apps, Gantt, Loop v2, RAG KB v2, Coordination, Unified Approvals, and Local Requests.
