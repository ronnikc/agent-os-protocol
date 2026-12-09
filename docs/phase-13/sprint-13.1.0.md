<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 13.1.0 — Configurable Multi-Wallet Signing Across Local, Desktop & Remote Lobby (`AO-13B`)

## Goal
Deliver instant 1-click in-app signing with the Embedded Concordium Wallet & Device Passkey across **Requests**, **Sandbox Apply**, **Loop Checkpoints**, and **x402 Payment Prompts** while keeping **Chrome Browser Wallet (`/wallet-handoff` / `window.concordium`)** and **WalletConnect v2** first-class configurable options — automatically falling back to Chrome Wallet when no local wallet is configured and defaulting cleanly to Chrome/Passkey on Remote Lobbies.

## Deliverables
1. **Configurable Signing Provider Preference (`@agent-os-protocol/protocol-core` & `/api/wallet/signer-preference`):**
   - Add `SigningProviderPreference` (`'auto' | 'embedded-wallet' | 'passkey' | 'chrome-wallet' | 'walletconnect'`) and `resolveEffectiveSigningProvider({ preference, surface: 'desktop' | 'local-browser' | 'remote-lobby', embeddedWalletReady, passkeyBound, walletConnectPaired, chromeWalletAvailable })`.
   - Persist non-secret preference in `USER_DATA_DIR/signer-preferences.json` via `GET/POST /api/wallet/signer-preference`.
   - **Resolution Rules:**
     - `remote-lobby` (`apps/lobby-web`): `auto` defaults to `chrome-wallet` → `passkey` → `walletconnect` (never assumes localhost embedded wallet).
     - `desktop` / `local-browser`: `auto` picks `embedded-wallet` (when initialized & unlocked) → `passkey` → `walletconnect` → **`chrome-wallet` (`/wallet-handoff`)** when no local wallet is set up.
     - Explicit user override (e.g., pinning `chrome-wallet`) is always respected everywhere.
2. **Unified In-App Signing Confirmation Modal (`agent-os-panel/tabs/identity-wallet.js` + `requests.js` + `sandbox` / `loop`):**
   - Expose `window.agentOsSignDecision({ payload, summary, category, spendPreview })` so **Requests** (`Sign & Approve`), **Sandbox Apply**, **Loop Checkpoints**, and **x402 Payment Prompts** route through the configured signer:
     - Shows a clear modal with canonical terms, `terms_digest`, bold `MAINNET`/`TESTNET` network badge, and a live signer switcher dropdown (`Embedded Wallet` · `Device Passkey` · `Chrome Browser Wallet` · `WalletConnect QR`).
     - When signing with Embedded Wallet, executes `/api/wallet/sign/prepare` → `/api/wallet/sign/decision-receipt` and submits the signed `DecisionReceipt` directly to `/decide` in <1 second with zero browser tabs.
     - When signing with Chrome Wallet (by preference or automatic fallback), launches `/api/wallet-handoff/start` cleanly just as before.
3. **Remote Lobby Signer Selector Parity (`apps/lobby-web/`):**
   - Surface the same signer preference selector (`Chrome Browser Wallet` default · `Device Passkey` · `WalletConnect Mobile QR`) in Remote Lobby approval prompts.
4. **Verification (`agent-os/scripts/verify-in-app-signing.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies `resolveEffectiveSigningProvider()` across all combinations (Desktop with/without local wallet, explicit `chrome-wallet` override, Remote Lobby Chrome default), end-to-end in-app embedded-wallet approval → `DecisionReceipt` commit on `/decide`, and fallback to `/wallet-handoff` when uninitialized or configured for Chrome.
