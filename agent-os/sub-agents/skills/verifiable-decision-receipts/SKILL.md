Title: Verifiable Operator Decision Hooks & Receipts
Keywords: decision-receipt, decision-hooks, terms-digest, mandate-ref, wallet-handoff, ed25519, es256, concordium-account, signed-execution, verify-receipt, outbound-webhooks, request-approval
Agents: security, lobby-architect, backend, frontend, commerce-payments, identity, mcp-architect, boss-agent
When to use: When implementing, integrating, or auditing verifiable operator approvals, pre-commit `RequestDecisionHook` signers, canonical `terms_digest` computation, non-custodial `/wallet-handoff` signing, mandate gating, signed execution for Loops/Sandbox (`AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`), signed outbound webhooks, or offline `agent-os verify-receipt` verification.
Version: 1.0.0
Last updated: 2026-12-07

Build and verify non-custodial, cryptographically verifiable operator approvals across Agent OS Protocol (Phase 9 & Phase 10). Guarantees that downstream services can independently verify exactly which commercial or operational terms an operator saw before clicking Approve — without trusting an adapter or intermediary.

---

## Core Architecture

1. **Canonical Terms Digest (`@agent-os-protocol/protocol-core`)**
   - `computeRequestTermsDigest(input)` hashes canonical JSON of `{ category, title, description, mandate_ref, terms, metadata }` into a deterministic 64-char hex SHA-256 `terms_digest`.
   - `computeUnifiedApprovalTermsDigest(input)` covers all 6 Unified Approvals Inbox sources (`lobby`, `loop`, `skill`, `handoff`, `sandbox`, `finops`).
   - Any mutation to displayed terms (e.g., flipping `refundable: true` → `refundable: false` on an identical €450 quote) invalidates `terms_digest` and rejects fail-closed (`409` TOCTOU / `422` digest mismatch).

2. **Pre-Commit Decision Hooks (`@agent-os/lobby-server`)**
   - Programmatic: `onRequestDecision` hook via `resolveRequestDecisionWithHook()`.
   - Out-of-process HTTP: `AGENT_OS_DECISION_HOOK_URL` (loopback-only by default; HTTPS-only when `AGENT_OS_DECISION_HOOK_ALLOW_REMOTE=1`), `AGENT_OS_DECISION_HOOK_MODE=fail-closed` (default) or `advisory`.
   - Mandate enforcement: `createMandatePolicyHook()` backed by `AgentDelegationManager.checkMandateGrant()`.

3. **Multi-Scheme Non-Custodial Verification**
   - **Ed25519**: `signDecisionReceiptEd25519` / `verifyDecisionReceipt` (`@agent-os-protocol/protocol-core`).
   - **ES256 (WebAuthn / Derived Passkey P-256)**: `signDecisionReceiptEs256` / `verifyDecisionReceipt`.
   - **Concordium Account**: `verifyDecisionReceiptConcordium` (`@agent-os-protocol/concordium-commerce`) against on-chain or cached `AccountInfo`.
   - **Interactive Browser Handoff**: `POST /api/wallet-handoff/start` (`action: 'decision_sign'`) → CSP-hardened `/wallet-handoff?nonce=...` (`X-Frame-Options: DENY`, nonce CSP, DOM `textContent` rendering) supporting **Concordium Wallet** (`window.concordium`) and **Browser Passkey (ES256)**.

4. **Fail-Closed Signed Execution (`AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`)**
   - `verifySignedExecutionGate()`, `computeLoopCheckpointTermsDigest()`, and `computeSandboxApplyTermsDigest()` gate `/api/loop/v2/runs/:id/approve`, `/api/sandbox/:id/apply`, and Unified Approvals `loop`/`sandbox` decisions fail-closed (`403` missing receipt, `409` stale diff/checkpoint digest, `400` tampered signature).

5. **External Interop & Offline Verification**
   - MCP tools on `lobby-mcp-server`: `request_approval` (with verbatim `terms` + `mandate_ref`) and `get_decision_receipt`.
   - Signed outbound webhooks (`AGENT_OS_OUTBOUND_WEBHOOK_URL` + `AGENT_OS_OUTBOUND_WEBHOOK_SECRET`, `X-Agent-OS-Signature-256`).
   - Offline CLI: `agent-os verify-receipt <receipt.json> [--terms <terms.json>] [--account-info <info.json>] [--json]`.
   - Reference integration: `examples/verifiable-approvals/`.

---

## Workflow

1. **Bind verbatim terms first** — construct structured `terms` + `mandate_ref` before presenting the approval in the Panel or calling `request_approval` via MCP. Never summarize away material terms before computing `terms_digest`.
2. **Enforce TOCTOU & fail-closed signing** — pass `expected_terms_digest` from the UI/caller into the decide endpoint so concurrent mutations return `409`. Keep `AGENT_OS_DECISION_HOOK_MODE=fail-closed` for high-stakes workflows.
3. **Verify at the execution boundary** — for x402 payments wrap `CommerceAuthorization` with `createReceiptGatedAuthorization()`; for Loops and Sandbox enable `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`.
4. **Never touch operator private keys** — keys stay exclusively in the operator's Concordium wallet, WebAuthn authenticator, or external local signing daemon.
5. **Run verification gates** — `npm run verify-decision-hooks`, `npm run verify-mandate-gates`, `npm run verify-interop`, `npm run verify-signed-execution`, and `npm run verify-panel-live`.

---

## Input Schema

```yaml
input:
  operation:
    type: string
    required: true
    enum: [wire_hook, sign_handoff, gate_commerce, gate_execution, verify_offline]
  scheme:
    type: string
    required: false
    enum: [ed25519, es256, concordium-account]
    default: ed25519
  require_signed:
    type: boolean
    required: false
    default: false
```

## Output Schema

```yaml
output:
  terms_digest: { type: string }
  payload_digest: { type: string }
  receipt_valid: { type: boolean }
  fail_closed_verified: { type: boolean }
```

## Quality Gate

- `terms_digest` changes when any material commercial or execution term changes.
- SSRF guard enforces loopback-only default for hooks and outbound webhooks; HTTPS-only when remote is explicitly opted in.
- `/wallet-handoff` enforces strict nonce CSP, `X-Frame-Options: DENY`, and XSS-safe `textContent` rendering.
- `agent-os verify-receipt` exits `0` on matching terms and `1` on tampered/swapped terms.
- Zero private keys, seeds, or raw tokens stored in lobby state or receipts.

## Chain Metadata

```yaml
chain_metadata:
  skill_slug: "verifiable-decision-receipts"
  stage: "S4"
  suggested_next:
    - slug: "governance-audit-bundles"
      stage: "S4"
      reason: "Export verified DecisionReceipts and lobby events into a tamper-evident audit bundle"
    - slug: "x402-concordium-commerce"
      stage: "S1"
      reason: "Bind verified DecisionReceipt digests into receipt-gated x402 settlement memos"
```

## Error Handling

- `409 TERMS_DIGEST_MISMATCH` → request terms mutated between display and click; re-read verbatim terms and obtain a fresh operator signature.
- `403 SIGNED_DECISION_RECEIPT_REQUIRED` → `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1` is enabled; obtain a signed Ed25519/ES256 receipt matching `terms_digest`.
- `502` from loopback hook in `fail-closed` mode → diagnose local signing daemon health; never downgrade to unsigned commit without explicit operator action.
