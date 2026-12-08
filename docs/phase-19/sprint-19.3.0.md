<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 19.3.0 — Live Hosted Signed Marketplace Registry & 1-Click Publish/Install (`AO-19D`)

## Goal
Turn the hosted Lobby (`lobby.agent-os-protocol.com/api/v1/marketplace/*`) into a live, community-searchable signed Marketplace where **publishing requires a verified Concordium `did:ccd:` identity** (eliminating anonymous spam) while discovery and offline-verified 1-click installation stay open to everyone.

## Deliverables
1. **Hosted Signed Marketplace Registry (`packages/lobby-server/src/routes/marketplace-registry-routes.ts`):**
   - `POST /api/v1/marketplace/publish` — requires a verified Concordium `did:ccd:` publisher (`403 PUBLISHER_IDENTITY_REQUIRED` for unverified/anonymous callers), verifies `agent-os-package/v1` Ed25519/ES256 signature, SHA-256 artifact digest, revocation status, and static safety analysis (`analyzeMarketplaceArtifactSafety`) before listing.
   - Open read endpoints: `GET /api/v1/marketplace/search`, `GET /api/v1/marketplace/packages/:slug`, `GET /api/v1/marketplace/revocations` (signed revocation list + proof-backed Bayesian trust scores).
2. **CLI Publish & Desktop Panel 1-Click Install:**
   - `agent-os marketplace publish <manifest.json>` CLI command.
   - Desktop Panel **Marketplace** browser (`marketplace-browser.js`) fetches live search results, refreshes the revocation list, re-verifies every downloaded artifact signature locally offline before install, and blocks revoked or tampered packages fail-closed.
3. **Verification (`agent-os/scripts/verify-live-marketplace-registry.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies `403 PUBLISHER_IDENTITY_REQUIRED` for unverified publishers, verified `did:ccd:` publish & search, proof-backed trust-score ranking, offline client-side signature re-verification, and fail-closed blocking on revoked publisher DIDs or tampered artifacts.
