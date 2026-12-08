<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 15.1.0 — Signed Skill, Agent & Blueprint Marketplace (`AO-15B`)

## Goal
Deliver a decentralized, cryptographically signed Marketplace where publishers sign Skill Packs, Agent Templates, Verifier Packs, and `.agent-os-setup.json` Blueprints with their verified Concordium `did:ccd:` or Passkey identity — verified offline before 1-click install inside the Desktop & Lobby UI.

## Deliverables
1. **Signed Marketplace Package Format (`packages/protocol-core/src/marketplace-manifest.ts`):**
   - Define `SignedMarketplaceManifest` (`agent-os-package/v1`) supporting `skill`, `agent`, `verifier`, and `blueprint` listings with `publisherDid`, `artifactSha256`, static `safetyScore`, optional `x402Price`, and `concordium-account` / `es256` / `ed25519` signature.
   - Implement `signMarketplaceManifest()` and fail-closed `verifyMarketplacePackage()` (signature check + exact SHA-256 hash check + `validateSkillRecord()` static lint).
   - Add CLI commands `agent-os marketplace sign` and `agent-os marketplace verify`.
2. **Marketplace Browser & 1-Click Verified Install (`agent-os/scripts/panel-routes/marketplace-routes.ts`, `agent-os-panel/`):**
   - Browse configured community/org registry feeds (static JSON/Git/HTTPS), inspect publisher DID badge + safety score + requested permissions, pay optional x402 tip/license via configured wallet, and install into Skill Studio / Agent Templates / Setup Blueprints with explicit confirmation.
3. **Verification (`agent-os/scripts/verify-signed-marketplace.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Tests signing & offline verification across all 4 package kinds, fails closed on tampered archive SHA-256, forged publisher signature, or unsafe shell-pipe skill content, and verifies `/api/marketplace/*` install routes.
