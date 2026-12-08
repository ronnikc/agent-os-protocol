<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 16.4.0 — Mobile Companion PWA & Remote M-of-N Push-to-Sign Approvals (`AO-16E`)

## Goal
Ship a zero-install Mobile Companion PWA built directly into `apps/lobby-web` so operators away from their desktop can receive approval alerts, inspect the exact `terms_digest`, diff summary, and verifier output on their phone, and physically co-sign M-of-N `DecisionReceipt`s via WebAuthn Passkey (`ES256`) or WalletConnect v2.

## Deliverables
1. **Built-In Mobile Companion PWA (`apps/lobby-web/companion.html`, `apps/lobby-web/manifest.webmanifest`, `apps/lobby-web/sw.js`):**
   - Responsive installable PWA served alongside `apps/lobby-web` (zero app-store dependency) showing pending approvals, `terms_digest`, redacted diff/escrow terms, quorum progress (`1/2`, `2/2`), and `TaskVerifierContract` status.
2. **Short-Lived QR Pairing & Push/Webhook Alerts (`packages/lobby-server/src/companion-pairing.ts`):**
   - Single-use, 5-minute TTL QR pairing tokens (`POST /api/v1/agent-lobby/:id/companion/pair`, `/claim`) bound to the operator's org member identity.
   - Optional Web Push / signed webhook notification trigger whenever a background agent or cross-org escrow pauses in `awaiting_signature`.
   - Enforces strict non-custodial signing (WebAuthn Passkey `ES256` or WalletConnect v2), `403 VOICE_CANNOT_SIGN`, and `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` (mobile companion can inspect and co-sign approvals only — never bypass local workstation execution controls).
3. **Verification (`agent-os/scripts/verify-mobile-companion.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies QR pairing issuance/claim + single-use replay rejection (`409`) + TTL expiry (`410`), remote M-of-N ES256 `DecisionReceipt` co-signing from a paired mobile companion, fail-closed `403 VOICE_CANNOT_SIGN` & `409 TERMS_DIGEST_MISMATCH`, and PWA manifest/service-worker assets in `apps/lobby-web`.
