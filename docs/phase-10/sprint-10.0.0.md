<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 10.0.0 — Interactive Browser Signing Page (`/wallet-handoff`) & Receipt Ledger UI (`AO-10A`)

## Goal
Turn `/wallet-handoff` into a real, CSP-hardened non-custodial signing UI supporting Concordium Browser Wallet and WebCrypto ES256 signing, and surface the full 6-gate Verifiable Receipt Ledger inside `requests.js`.

## Deliverables
1. `agent-os/scripts/panel-routes/wallet-handoff-routes.ts` (wired into `agent-os-panel-server.ts`): interactive `/wallet-handoff?nonce=...` page with strict CSP (`X-Frame-Options: DENY`), safe DOM rendering of verbatim `terms`, `mandate_ref`, `terms_digest`, and canonical receipt bytes, plus client-side Concordium Wallet (`window.concordium`) & WebCrypto P-256 (`ES256`) signing posting directly to `/api/wallet-handoff/complete`.
2. `agent-os-panel/tabs/requests.js`: add the **Verifiable Receipt Ledger** section fetching `/api/approvals/unified/receipts` with source filter, scheme/signer badges, `terms_digest` fingerprint, and 1-click JSON download compatible with `agent-os verify-receipt`.
3. Verification updates in `agent-os/scripts/verify-decision-hooks.ts`, `verify-ui.ts`, and `verify-panel-live.ts`.
