<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 9.1.0 — Native Wallet/Passkey Signing & Offline Receipt Verifier CLI (`AO-9B`)

## Goal
Complete cryptographic verification for `es256` (WebAuthn / Derived Passkey) and `concordium-account` decision receipts, wire non-custodial Wallet/Passkey signing directly into the Requests card via `/api/wallet-handoff/*`, and ship an offline `agent-os verify-receipt` CLI command.

## Deliverables
1. `packages/protocol-core/src/decision-receipts.ts`: add `signDecisionReceiptEs256()` and `verifyDecisionReceiptEs256()` (supporting P-256 SPKI PEM / JWK and IEEE P1363 / DER signatures).
2. `packages/concordium-commerce/src/decision-receipt-verifier.ts`: add `verifyDecisionReceiptConcordium()` verifying Concordium `AccountTransactionSignature` maps over `canonicalDecisionReceiptBytes(payload)` via `@concordium/web-sdk`'s `verifyAccountSignature`.
3. `agent-os/scripts/agent-os-panel-server.ts` + `agent-os-panel/tabs/requests.js`: add `decision_sign` Wallet Handoff action and **Sign & Approve / Sign & Reject** UX in `requests.js` feeding the completed handoff receipt into `/decide`.
4. `bin/agent-os.mjs`: add `agent-os verify-receipt <receipt.json> [--terms <terms.json>] [--pubkey <key.pem|jwk>] [--json]` for offline downstream verification.
5. Expand `agent-os/scripts/verify-decision-hooks.ts` to verify ES256, Concordium account signature verification, wallet handoff `decision_sign`, and `agent-os verify-receipt` CLI exit codes.
