<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 13.2.0 — OS Keychain Auto-Unlock, WalletConnect v2 Mobile Pairing & Multi-Account Basics (`AO-13C`)

## Goal
Make daily Desktop wallet usage effortless via Rust OS Keychain auto-unseal, give Concordium Mobile ID / Wallet users optional **WalletConnect v2 QR** pairing without exporting seed phrases, and add multi-account switching plus basic CCD/PLT receive/send confirmations inside the Identity & Wallet Drawer.

## Deliverables
1. **Desktop Rust OS Keychain Auto-Seal / Auto-Unseal (`agent-os-panel/tabs/identity-wallet.js`, `wallet-vault-routes.ts`):**
   - Wire Tauri IPC commands `wallet_seal_unlock_key`, `wallet_unseal_unlock_key`, and `wallet_clear_unlock_key` (built in Sprint 12.0.0) into vault create/unlock/lock flows with an opt-in **"Remember unlock key in OS Keychain (Windows Hello / macOS Keychain / Linux Secret Service)"** checkbox.
   - Add `/api/wallet/unlock-with-key` accepting a 256-bit sealed unlock key strictly from loopback Desktop IPC (signing still enforces single-use `requestSigningConfirmation()` tokens!).
   - Locking or deleting the vault clears the OS Keychain entry immediately.
2. **Optional WalletConnect v2 Mobile Pairing (`packages/local-wallet/src/walletconnect-bridge.ts`, `/api/wallet/walletconnect/*`):**
   - Add lightweight WalletConnect v2 session state manager gated cleanly on `AGENT_OS_WALLETCONNECT_PROJECT_ID` (when unset, UI stays clean with an optional setup note and makes zero outbound relay connections).
   - When configured, generates a pairing URI / QR payload for **Concordium Mobile Wallet / Concordium ID App**, tracks active session accounts & network (`ccd:mainnet` / `ccd:testnet`), and routes `sign_message` / `decision_receipt` requests cleanly.
3. **Multi-Account Switching & Basic Receive/Send Confirmation UX (`agent-os-panel/tabs/identity-wallet.js`):**
   - Add account selector dropdown for wallets with multiple derived Concordium accounts (`accountIndex: 0, 1, ...`), copyable Base58 address + QR receive view, and an explicit confirmation-gated CCD transfer preview (`amount`, `recipient`, `network` badge, `termsDigest`).
4. **Verification (`agent-os/scripts/verify-wallet-pairing.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Tests OS Keychain unlock-key round-trip & fail-closed signing confirmation enforcement, WalletConnect v2 unconfigured graceful mode vs configured session/request lifecycle, and multi-account selection.
