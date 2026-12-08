<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 17.0.0 — Live Panel & Remote Lobby Wiring for Phase 15–16 Controls (`AO-17A`)

## Goal
Expose Phase 15–16 engines through live Desktop Panel routes, live Remote Lobby Mobile Companion endpoints, and interactive zero-CLI UI controls so operators can discover federated partners, manage verifier-gated escrows & pluggable x402 facilitators (incl. Fizzl), export/verify Compliance Packs, and co-sign via Mobile Companion QR without touching a terminal.

## Deliverables
1. **Panel Compliance & Policy Routes (`agent-os/scripts/panel-routes/compliance-routes.ts`):**
   - `GET /api/compliance/export`, `POST /api/compliance/verify`, `POST /api/compliance/policy/evaluate` wired cleanly into `agent-os/scripts/agent-os-panel-server.ts`.
2. **Panel Escrow & Facilitator Routes (`agent-os/scripts/panel-routes/escrow-routes.ts`):**
   - `GET /api/escrow/list`, `POST /api/escrow/create`, `POST /api/escrow/lock`, `POST /api/escrow/verify-release`, `GET /api/escrow/facilitators` wired into `agent-os-panel-server.ts` and surfaced in `agent-os-panel/tabs/ops-cockpit.js`.
3. **Live Mobile Companion Lobby Routes (`packages/lobby-server/src/server.ts`, `apps/lobby-web/companion.html`):**
   - Wire `CompanionPairingManager` onto `/api/v1/agent-lobby/:id/companion/{pair,claim,approvals,cosign}` enforcing single-use QR pairing (`409`), TTL (`410`), `403 VOICE_CANNOT_SIGN`, `403 REMOTE_EXECUTION_DISABLED`, and `409 TERMS_DIGEST_MISMATCH`.
   - Connect `apps/lobby-web/companion.html` to claim `#pair=...` tokens and list pending approvals live.
4. **Verification (`agent-os/scripts/verify-phase17-ui-wiring.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies live Panel compliance/policy/escrow/facilitator HTTP routes, live Lobby Server Mobile Companion QR pair -> claim -> approvals -> ES256 co-sign end-to-end, and UI wiring assertions.
