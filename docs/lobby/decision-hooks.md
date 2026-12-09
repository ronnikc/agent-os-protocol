<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Request Decision Hooks & Verifiable Operator Receipts

Agent OS Protocol provides a non-custodial pre-commit hook at the exact point a `LobbyRequest` decision is recorded (both in the **Local Panel** and in the standalone/hosted **Lobby Server**).

This lets an operator (human wallet, passkey, automated policy reviewer, or a separate-process signer such as a Concordium Agent Kit service) sign a verifiable **Decision Receipt** binding:

- `request_id`
- `lobby_id`
- `decision` (`approved` | `rejected` | `deferred`)
- `agent_id`
- `mandate_ref` (optional)
- `terms_digest` — a deterministic SHA-256 hex digest of the exact terms shown before the click
- `decided_by` & `decided_at`

Downstream services can verify the operator's signed receipt directly without having to trust an adapter's post-hoc observation of `lobby-request-decided`.

---

## 1. Canonical Terms & `terms_digest`

When an agent creates a `LobbyRequest` (via WebSocket `lobby-request` or local `POST /api/v1/agent-lobby/lobbies/local/requests`), it may include:

```json
{
  "title": "Approve hotel stay quote",
  "category": "general",
  "description": "€450 refundable rate for 2 nights",
  "mandate_ref": "mandate:travel-eu-2026",
  "terms": {
    "merchant": "Nordic Stay",
    "amount": "450.00",
    "currency": "EUR",
    "nights": 2,
    "refundable": true
  }
}
```

- The Requests card renders structured `terms` **verbatim without silent truncation** alongside `mandate_ref` and a short fingerprint of `terms_digest`.
- Agent OS computes `terms_digest` at creation time as:

```text
sha256("agent-os-decision-terms-v1:" + canonicalJson({
  mode: "structured-terms",
  title,
  category,
  mandate_ref?, // omitted if unset
  terms
}))
```

If structured `terms` are omitted, Agent OS falls back to `mode: "request-summary"` over `{ title, category, description, mandate_ref?, context? }` (excluding internal `lobby_id`).

Changing a single field (for example `refundable: true` → `false`) deterministically changes `terms_digest`. Callers can also pass `expected_terms_digest` on `POST .../requests/:id/decide` — if the stored digest differs, Agent OS returns `409 Conflict` before committing.

---

## 2. Canonical Receipt Payload

```json
{
  "payload": {
    "version": 1,
    "request_id": "req-...",
    "lobby_id": "local-...",
    "decision": "approved",
    "agent_id": "travel-agent",
    "mandate_ref": "mandate:travel-eu-2026",
    "terms_digest": "<64-char lowercase hex sha256>",
    "decided_by": "panel",
    "decided_at": "2026-12-07T10:00:00.000Z"
  },
  "payload_digest": "<sha256 of canonicalDecisionReceiptBytes(payload)>",
  "signer": {
    "scheme": "ed25519",
    "id": "operator:alice",
    "public_key": "-----BEGIN PUBLIC KEY-----\n..."
  },
  "signature": "<base64url or hex signature>",
  "metadata": {}
}
```

The signed bytes are always:

```text
utf8("agent-os-decision-receipt-v1:" + canonicalJson(payload))
```

Supported `signer.scheme` values are `'ed25519'`, `'es256'`, `'concordium-account'`, and `'custom'`. Built-in helpers in `@agent-os-protocol/protocol-core`:

- `computeRequestTermsDigest(request)`
- `buildDecisionReceiptPayload(input)`
- `canonicalDecisionReceiptBytes(payload)`
- `validateDecisionReceiptBinding(receipt, expectedPayload)`
- `signDecisionReceiptEd25519(payload, { privateKey, signerId })`
- `verifyDecisionReceiptEd25519(receipt, { expectedPublicKey?, expectedTermsDigest? })`

---

## 3. Three Hook Seams (All Routed Through One Pre-Commit Pipeline)

### A. Out-of-process loopback HTTP hook (recommended for `npm run agent-os-panel`)

Point the Local Panel or Lobby Server at a local operator signer process:

```bash
AGENT_OS_DECISION_HOOK_URL=http://127.0.0.1:4999/sign-decision \
AGENT_OS_DECISION_HOOK_TOKEN=my-local-secret \
npm run agent-os-panel -- --no-relay
```

Or pass `--decision-hook-url http://127.0.0.1:4999/sign-decision`.

Right before committing the decision (whether clicked in the Requests card or Unified Approvals Inbox), Agent OS sends:

- **Method:** `POST`
- **Headers:** `Content-Type: application/json`, `X-Agent-OS-Hook-Event: request.decide`, optional `Authorization: Bearer <token>`
- **Body:** `{ event: "request.decide", lobby_id, request, decision, decided_by, decided_at, decision_notes, mandate_ref?, terms?, terms_digest, receipt_payload, canonical_bytes_base64, payload_digest, client_receipt? }`

Your hook returns `200 OK` with:

```json
{
  "allow": true,
  "decision_receipt": { ... }
}
```

Or vetoes the decision before commit:

```json
{
  "allow": false,
  "status": 403,
  "reason": "Mandate requires refundable rate"
}
```

**Security invariants:**
- **Loopback-only by default** (`127.0.0.1`, `localhost`, `[::1]`) to prevent SSRF. For hosted deployments, set `AGENT_OS_DECISION_HOOK_ALLOW_REMOTE=1` (requires `https://` and blocks private/link-local IPs).
- **Fail-closed by default** (`AGENT_OS_DECISION_HOOK_MODE=fail-closed`): if the hook is unreachable, returns non-2xx, or returns a receipt whose `request_id`, `decision`, `agent_id`, `mandate_ref`, `terms_digest`, or Ed25519 signature doesn't match, Agent OS refuses to commit the decision (`422` / `502`). Set `AGENT_OS_DECISION_HOOK_MODE=advisory` only if you want non-blocking observation.

### B. Programmatic hook (`LobbyServerOptions.onRequestDecision`)

When embedding `@agent-os/lobby-server`:

```ts
import { startLobbyServer } from '@agent-os/lobby-server';
import { signDecisionReceiptEd25519 } from '@agent-os-protocol/protocol-core';

await startLobbyServer({
  onRequestDecision: async (ctx) => ({
    allow: true,
    decision_receipt: signDecisionReceiptEd25519(ctx.receipt_payload, {
      privateKey: operatorPrivateKey,
      signerId: 'operator:main',
    }),
  }),
});
```

### C. Direct client-signed receipt on `POST .../requests/:id/decide`

A non-custodial browser wallet or automated reviewer can sign the receipt directly and include `decision_receipt` and `expected_terms_digest` in the `/decide` body:

```json
{
  "decision": "approved",
  "decision_notes": "Verified refundable policy",
  "expected_terms_digest": "<terms_digest>",
  "decision_receipt": { ... }
}
```

---

## 4. Retrieving & Verifying Receipts

Once committed, the receipt is:
1. Returned in the `/decide` HTTP response (`request.decision_receipt`).
2. Broadcast on the `lobby-request-decided` WebSocket event (`msg.request.decision_receipt`).
3. Persisted on the `LobbyRequest` (`GET /api/v1/agent-lobby/lobbies/:id/requests`) and fetchable directly at:
   `GET /api/v1/agent-lobby/lobbies/:id/requests/:requestId/receipt`
4. Logged in the durable lobby event log under event type `request_decided`.

---

## 5. Verification

```bash
npm run verify-decision-hooks
```
