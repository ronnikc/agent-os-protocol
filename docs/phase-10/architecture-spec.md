<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 10 Architecture Specification

## 1. End-to-End Cryptographic Execution Chain
Phase 10 connects operator approval receipts directly to downstream execution and settlement:
- **Signing UX (`AO-10A`):** `/wallet-handoff?nonce=...` fetches the pending handoff session's canonical `receipt_payload`, `terms`, `mandate_ref`, and `terms_digest`, renders all terms verbatim, signs `canonicalDecisionReceiptBytes(receipt_payload)` in-browser using either `window.concordium` (Concordium Browser Wallet) or WebCrypto ECDSA P-256 (`ES256`), and posts `{ nonce, decision_receipt }` to `/api/wallet-handoff/complete` (single-use nonce, strict `Content-Security-Policy`, zero private-key transmission).
- **Commerce Binding (`AO-10B`):** `createReceiptGatedAuthorization()` verifies a `DecisionReceipt` (Ed25519 / ES256 / Concordium account) against `computeCommerceQuoteTermsDigest(quote, extraTerms)` and an optional `MandatePolicyHook` before calling the underlying `CommerceAuthorization.authorize(quote)`. `PaymentReceipt` accepts optional `decisionReceiptDigest` so `hashPaymentReceipt()` deterministically commits the operator's signed decision into the Concordium on-chain transfer memo.
- **Execution Binding (`AO-10C`):** `requireSignedExecutionApproval()` gates Durable Loop checkpoint approvals and Local Sandbox diff applies when `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`, verifying both `terms_digest` and receipt signature before mutating workspace state. Local Panel storage upgrades to `SqliteLobbyStore` WAL mode with automatic one-time migration from legacy JSON files.

## 2. Tamper-Evident Governance Audit Bundles (`AO-10D`)
- `exportGovernanceAuditBundle()` builds a deterministic, secret-free `.agent-os-audit.json` containing:
  - `version: 1`, `exportedAt`, `workspaceName`, `lobbyId`
  - Hash-chained `events` (`prevHash` → `entryHash` SHA-256 chain)
  - `receipts` (all `UnifiedDecisionReceiptRecord` entries + `DecisionReceipt` proofs)
  - `paymentReceipts` (deterministic `PaymentReceipt` hashes / tx references, zero private keys)
  - Top-level `bundleSha256` covering canonical JSON of the entire bundle.
- `verifyGovernanceAuditBundle()` fails closed on any secret pattern (`FORBIDDEN_KEY_PATTERN`), broken hash chain, `bundleSha256` mismatch, or invalid Ed25519/ES256 receipt signature.

## 3. Standalone Publishable SDKs & Modular Panel (`AO-10E`)
- `@agent-os-protocol/protocol-core`, `@agent-os-protocol/lobby-client`, and `@agent-os-protocol/concordium-commerce` publish clean dual-usable `exports` (`dist/index.js` + `dist/index.d.ts` built via `tsc -b`, preserving seamless workspace `tsx` execution while enabling external `npm install` consumption).
- Wave 2 panel route extraction moves Files, Apps, Ops Cockpit, and Wallet Handoff routes into typed `agent-os/scripts/panel-routes/` modules checked by `npm run typecheck-scripts`.
