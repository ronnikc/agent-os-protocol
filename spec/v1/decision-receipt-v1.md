<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Open Protocol v1.0 — Verifiable `DecisionReceipt` v1 & Refusal Codes

**Specification ID:** `agent-os/spec/v1/decision-receipt-v1`  
**Schema:** `spec/v1/schemas/decision-receipt-v1.schema.json`  
**Status:** Normative (`v1.0.0`)

---

## 1. Overview

A **`DecisionReceipt` v1** is a non-custodial, offline-verifiable cryptographic attestation proving that an accountable human operator (or M-of-N human quorum) reviewed and decided a specific action bound to its canonical `terms_digest`.

## 2. Wire Format

```json
{
  "payload": {
    "version": 1,
    "request_id": "req-001",
    "lobby_id": "lobby-main",
    "decision": "approved",
    "agent_id": "deploy-agent",
    "mandate_ref": "mandate-123",
    "terms_digest": "<64-char lowercase hex SHA-256>",
    "decided_by": "did:ccd:mainnet:cred:operator1",
    "decided_at": "2026-12-09T12:00:00.000Z"
  },
  "payload_digest": "<64-char lowercase hex SHA-256 of domain-separated canonical bytes>",
  "signer": {
    "scheme": "ed25519",
    "id": "did:ccd:mainnet:cred:operator1",
    "public_key": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"
  },
  "signature": "<base64url or hex signature>"
}
```

### Supported `signer.scheme` Values
- `ed25519` — Pure Ed25519 signature over `UTF8("agent-os-decision-receipt-v1:" + canonicalDecisionJson(payload))`.
- `es256` — ECDSA P-256 / SHA-256 signature (IEEE P1363 base64url or DER) used by WebAuthn / Derived Passkeys.
- `concordium-account` — Concordium account signature verified against finalized on-chain account credentials.

## 3. Fail-Closed Verification Rules

Verifiers MUST fail closed (reject with `valid: false`) if ANY of the following hold:
1. `payload.version !== 1` or `payload.decision` is not one of `approved`, `rejected`, `deferred`.
2. `payload.terms_digest` does not match the caller's recomputed `expectedTermsDigest` (TOCTOU protection).
3. `payload_digest !== sha256("agent-os-decision-receipt-v1:" + canonicalDecisionJson(payload))`.
4. Cryptographic signature verification fails against `expectedPublicKey ?? signer.public_key`.
5. Approval originated from bare Enterprise SSO (`CRYPTOGRAPHIC_RECEIPT_REQUIRED`), voice transcript (`VOICE_CANNOT_SIGN`), or unsigned GitHub/Slack/Discord chat callback (`CRYPTOGRAPHIC_RECEIPT_REQUIRED`).

## 4. Normative Refusal Reason Codes

| Code | HTTP / JSON-RPC | Meaning |
| :--- | :--- | :--- |
| `APPROVAL_REQUIRED` | `403` / `-32001` | Mutating action requires a signed `DecisionReceipt`. |
| `CRYPTOGRAPHIC_RECEIPT_REQUIRED` | `403` | Unsigned SSO, GitHub comment, or chat button click rejected fail-closed. |
| `VOICE_CANNOT_SIGN` | `403` | Voice input cannot authorize privileged actions or signing. |
| `TERMS_DIGEST_MISMATCH` | `409` / `403` | Request terms mutated after signing (TOCTOU violation). |
| `INVALID_DECISION_RECEIPT` | `403` | Receipt signature or payload digest failed cryptographic verification. |
| `QUORUM_PENDING` | `403` | M-of-N distinct signer quorum threshold not yet satisfied. |
| `MANDATE_REVOKED` | `403` | Delegated mandate grant was revoked before execution. |
| `DELEGATION_CHAIN_REVOKED` | `403` | Ancestor or leaf link in hierarchical delegation chain was revoked. |
| `DELEGATION_SCOPE_ESCALATION` | `403` | Child delegation attempted to widen parent tools, origins, spend cap, or TTL. |
| `SPEND_CAP_EXCEEDED` | `403` | Requested spend exceeds active FinOps or mandate budget cap. |
| `SANDBOX_EGRESS_DENIED` | `403` | Outbound domain or IP blocked by sandbox egress allowlist / SSRF guard. |
| `SYNC_SCOPE_FORBIDDEN` | `403` | Payload attempted to sync disallowed namespace, workspace source, vault, or PII. |
| `PUBLISHER_IDENTITY_REQUIRED` | `403` | Marketplace publish attempted without verified Concordium `did:ccd:` identity. |
| `REQUIRES_RESIGN_FOR_FEE_PAYER` | `409` | Facilitator failover changed `feePayer`; fresh buyer signature required. |
| `FLEET_EMERGENCY_HALT` | `503` / `403` | Org-wide signed emergency halt kill-switch active across fleet. |
