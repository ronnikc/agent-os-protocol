<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 12.2.0 — Passkey Ceremony, Biometric Signing & Passkey-Backed Account Recovery (`AO-12C`)

## Goal
Bind a device Passkey (`ES256` + WebAuthn PRF) directly into the Human ID onboarding flow so users get 1-tap biometric signing across the entire app AND non-custodial Passkey-backed account recovery (plus automatic old-device passkey revocation when recovering from a 24-word seed).

## Deliverables
1. **Passkey-to-Concordium Cross-Binding & Recovery Envelope (`packages/local-wallet/src/passkey-recovery.ts`):**
   - `bindPasskeyToConcordiumAccount()`: pairs a WebAuthn `ES256` credential (`DerivedPasskeyRegistry`) with the user's Concordium account via a canonical account-signed attestation (`agent-os-passkey-binding-v1`).
   - `exportPasskeyRecoveryEnvelope()`: wraps the 24-word Concordium seed using AES-256-GCM keyed by `derivePairwiseKeyFromPrf()` (with scrypt passphrase fallback for authenticators without WebAuthn PRF) into a portable, zero-server `.agent-os-recovery.json` file.
   - `recoverAccountWithPasskey()`: verifies the synced Passkey assertion, unwraps the encrypted seed via PRF locally, runs `recoverIdentitiesAndAccounts()`, and restores full local wallet access in 1 tap.
   - `rotatePasskeyAfterSeedRecovery()`: after a 24-word seed recovery on a replacement machine, rotates `accountAuthorityFingerprint` and revokes lost-device credential IDs fail-closed in `DerivedPasskeyRegistry` and `AgentDelegationManager`.
2. **Native In-App Signing Across Governance & Auth (`agent-os/scripts/panel-routes/wallet-vault-routes.ts` & `wallet-handoff-routes.ts`):**
   - Support signing Lobby wallet-auth challenges, Phase 9/10 `DecisionReceipt`s (both `concordium-account` and `es256`), and x402 PLT commerce authorizations **directly inside the Desktop/Local Panel** without bouncing out to Chrome — while keeping `/wallet-handoff` working seamlessly for external Chrome Wallet users.
3. **Verification:** `agent-os/scripts/verify-passkey-ceremony.ts` (`npm run verify-passkey-ceremony`, wired into `verify-all` & `tsconfig.scripts.json`) proving Passkey-to-Concordium cross-binding, PRF-wrapped `.agent-os-recovery.json` export & 1-tap recovery, passphrase fallback, lost-device passkey revocation (`403`), and native in-app `DecisionReceipt` signing (`verifyDecisionReceipt` + `verifyDecisionReceiptConcordium`).
