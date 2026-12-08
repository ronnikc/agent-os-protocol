<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 14.2.0 — Live EUDI Wallet OID4VP Verifier & Selective-Disclosure Credential Bridge (`AO-14C`)

## Goal
Move `@agent-os/identity-derived` from fixture verification to a live, standards-aligned **OpenID4VP (`dc+sd-jwt`) EUDI Wallet Verifier** with Trusted Issuer Registry & Status List revocation checks, zero raw PID retention, and 1-click bridging into Derived Passkeys and scoped `AgentDelegationGrant` mandates.

## Deliverables
1. **Live OpenID4VP Verifier Engine (`packages/identity-derived/src/oid4vp-verifier.ts`):**
   - Generates nonce-bound, single-use OpenID4VP presentation requests (`client_id`, `nonce`, `response_uri`, minimal-disclosure `presentation_definition`: e.g., `age_over_18`, `issuing_country`, org attestation).
   - Verifies incoming `vp_token` (`dc+sd-jwt` + KB-JWT holder binding) against a configurable **Trusted Issuer Registry** (`EU LOTL` / sandbox issuers) and **Status List** revocation endpoint (fail-closed on revoked or untrusted credentials).
   - Immediately discards raw `vp_token` / PII after emitting a non-reversible predicate attestation (`verifiedPredicates`, `issuerId`, `verifiedAt`, `expiresAt`).
2. **EUDI Wallet QR & Deep-Link Routes (`packages/lobby-server/src/routes/eudi-oid4vp-routes.ts`, Identity & Wallet Drawer):**
   - `POST /api/eudi/oid4vp/request` (returns QR `openid4vp://` URI + session poll ID), `POST /api/eudi/oid4vp/callback`, and `GET /api/eudi/oid4vp/status/:id`.
   - 1-click bridge in the Identity & Wallet Drawer + Remote Lobby: scan EUDI Wallet QR → verify selective disclosure → enroll Derived Passkey (`national_authority`) → issue scoped `AgentDelegationGrant`.
3. **Verification (`agent-os/scripts/verify-eudi-oid4vp.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Tests full OID4VP request → signed `dc+sd-jwt` + KB-JWT callback → Derived Passkey + mandate issuance, plus fail-closed rejection on nonce replay, untrusted issuer, revoked Status List entry, and asserts zero raw PID fields persisted.
