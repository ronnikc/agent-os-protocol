<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 12.0.0 — Embedded Non-Custodial Concordium Wallet Core & Vault (`AO-12A`)

## Goal
Build the local, strictly non-custodial Concordium HD Wallet vault (`@agent-os-protocol/local-wallet`) sealed with AES-256-GCM + Rust OS Keychain so Agent OS Desktop & Local Panel can create, import, back up, and sign with standard 24-word Concordium wallets without Chrome or any browser extension.

## Deliverables
1. **New Workspace Package (`packages/local-wallet/`):**
   - `generateWalletSeedPhrase()` / `validateWalletSeedPhrase()` (standard 24-word BIP-39 mnemonic compatible with Concordium Browser & Mobile Wallet).
   - `LocalConcordiumVault`: derives keys via `@concordium/web-sdk`'s `ConcordiumHdWallet.fromSeedPhrase(seed, network)` (supporting `mainnet` and `testnet`), encrypts the vault payload with AES-256-GCM + `scrypt` (`N=32768`), supports OS Keychain unlock key sealing, and exports/imports encrypted portable `.ccd-wallet` / `.agent-os-recovery.json` files.
   - Isolated signer methods (`signWalletMessage`, `signDecisionReceiptConcordium`, `signAccountTransaction`) that require an unlocked session + explicit confirmation token and **never** return or log raw private keys or seed words.
2. **Tauri v2 Rust OS Keychain Wallet Seal (`apps/desktop/src-tauri/src/keychain.rs` & `lib.rs`):**
   - Add dedicated `wallet_seal_unlock_key` / `wallet_unseal_unlock_key` / `wallet_clear_unlock_key` commands scoped to `com.agentosprotocol.desktop.wallet` (never exposed to untrusted origins).
3. **Local Wallet API Routes (`agent-os/scripts/panel-routes/wallet-vault-routes.ts`):**
   - `GET /api/wallet/status` (public addresses, network, lock state, identity count — zero secrets).
   - `POST /api/wallet/create`, `POST /api/wallet/import`, `POST /api/wallet/unlock`, `POST /api/wallet/lock`, `POST /api/wallet/export-backup`, `POST /api/wallet/sign-message`.
4. **Verification:** `agent-os/scripts/verify-local-wallet.ts` (`npm run verify-local-wallet`, wired into `verify-all` & `tsconfig.scripts.json`) proving 24-word deterministic address derivation, AES-256-GCM tamper rejection, encrypted export/import round-trip, `verifyAccountSignature` cryptographic verification, and zero raw key leakage.
