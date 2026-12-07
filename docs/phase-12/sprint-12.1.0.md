<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 12.1.0 — Zero-Chrome Human Identity Issuance & On-Chain Account Creation (`AO-12B`)

## Goal
Implement the complete Concordium Human Identity verification, callback capture, on-chain Account deployment, and 24-word Identity/Account Recovery ceremonies natively inside Agent OS — defaulting to Concordium Mainnet with a 1-click Testnet sandbox toggle and zero Chrome extension requirement.

## Deliverables
1. **Identity Ceremony Engine (`packages/local-wallet/src/identity-ceremony.ts`):**
   - `listIdentityProviders(network, opts?)`: queries Concordium `wallet-proxy` `/v1/ip_info` (Mainnet & Testnet) and caches IP + Anonymity Revoker (`arsInfos`) metadata.
   - `startIdentityIssuance(vault, ipInfo, opts)`: fetches `getCryptographicParameters()` via gRPC, runs `createIdentityRequestWithKeys()`, and returns the IP verification URL bound to `redirect_uri` (`https://agentosprotocol.com/wallet-callback` or loopback dev callback).
   - `completeIdentityIssuance(vault, codeUri)`: polls the IP `code_uri` until the signed `identityObject` is returned and stores it encrypted inside `LocalConcordiumVault`.
   - `deployConcordiumAccount(vault, identityIndex, opts)`: constructs `createCredentialDeploymentPayload()` with `revealedAttributes: []` (zero public PII by default), signs via `signCredentialTransaction()`, submits over gRPC, and records `did:ccd:<network>:<account>`.
   - `recoverIdentitiesAndAccounts(vault, opts)`: executes `createIdentityRecoveryRequestWithKeys()` across configured IPs + gRPC `getAccountInfo()` lookups to restore every existing identity & on-chain account from a 24-word seed phrase.
2. **Static Fragment-Only HTTPS Callback & Tauri Deep-Link (`apps/website/wallet-callback.html`, `apps/desktop/src-tauri/src/sidecar.rs`):**
   - Add zero-backend static `wallet-callback.html` that extracts `#code_uri=...` strictly client-side and launches `agent-os://identity-callback?code_uri=...` (with a 1-click copy fallback if deep-links are blocked).
   - Extend `parse_handoff_deep_link` in Rust to route `agent-os://identity-callback` back to the Desktop window and focus it automatically.
3. **Panel Identity Routes (`agent-os/scripts/panel-routes/wallet-vault-routes.ts`):**
   - `GET /api/wallet/identity-providers`, `POST /api/wallet/identity/start`, `POST /api/wallet/identity/complete`, `POST /api/wallet/account/deploy`, `POST /api/wallet/recover`.
4. **Verification:** `agent-os/scripts/verify-identity-ceremony.ts` (`npm run verify-identity-ceremony`, wired into `verify-all` & `tsconfig.scripts.json`) proving Mainnet/Testnet provider discovery, `idObjectRequest` construction, fragment callback parsing, zero-PII account deployment payload signing, and 24-word identity recovery.
