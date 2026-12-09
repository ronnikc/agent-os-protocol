<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Desktop Embedded Concordium Wallet, Human ID, Passkeys & Gasless Agent IDs (`v2.0.0`)

Agent OS Protocol Desktop (`v2.0.0+`) ships as a **completely self-contained installer** for Windows (`.msi`/`.exe`), macOS (Apple Silicon & Intel `.dmg`), and Linux (`.AppImage`/`.deb`) with a **bundled, SHA-256-verified Node.js 22 runtime** and an **embedded, non-custodial Concordium Wallet (`@agent-os-protocol/local-wallet`)**.

You do **not** need Google Chrome, browser extensions, Node.js, or any developer CLI to create your verified Concordium Human ID, bind a Device Passkey, back up and recover your account, mint gasless Agent IDs, and sign verifiable governance receipts.

---

## Security & Custody Guarantees (Zero-Trust Non-Custodial)

- **100% Non-Custodial:** Your 24-word BIP-39 Concordium recovery phrase, private keys, and signed Concordium `identityObject` stay exclusively inside your local encrypted vault (`AES-256-GCM` + `scrypt`, sealed with your OS Keychain on Windows Credential Manager / macOS Keychain / Linux Secret Service).
- **Zero Cloud Custody & Zero WebView Exposure:** Raw seeds, private keys, and raw identity PII are **never** sent to any Lobby server, **never** stored in browser `localStorage`, and **never** written to logs or `.agent-os-audit.json` bundles.
- **Explicit Confirmation on Every Signature:** Every wallet signature (`signMessage`, `signDecisionReceipt`, `signAccountTransaction`, gasless Agent ID minting) requires a fresh single-use confirmation token — agents cannot silently sign on your behalf.
- **Zero-PII On-Chain Account Creation:** Accounts deployed from your Human ID default to `revealedAttributes: []` (accountability without doxxing).

---

## 4-Step Guided Setup (Inside the App)

Click **`🛡️ Identity & Wallet`** in the top header bar of the Agent OS Panel / Desktop app to launch the 4-step wizard:

### Step 1 — Create or Import Your Local Concordium Vault
- Defaults to **Concordium Mainnet**, with a prominent **"Switch to Testnet (Instant Free Sandbox)"** toggle for risk-free experimentation.
- Generates a standard 24-word Concordium-compatible seed phrase (interoperable with Concordium Mobile / Desktop / Browser wallets) and encrypts it locally with your passphrase and OS Keychain.
- Download an encrypted **`.ccd-wallet`** backup file at any time (never contains plaintext seed words).

### Step 2 — Zero-Chrome Human ID & Zero-PII Account Deployment
1. Choose an official Concordium Identity Provider fetched live from `wallet-proxy` (`/v1/ip_info`).
2. Complete KYC/liveness in your default OS browser.
3. The strict-CSP static fragment relay (`https://agentosprotocol.com/wallet-callback#code_uri=...`) hands the one-time callback token directly back to the Desktop app via `agent-os://identity-callback?code_uri=...` (zero server-side logging).
4. Click **Deploy Concordium Account** to create your zero-PII on-chain `did:ccd:` account.

### Step 3 — Bind Device Passkey & Dual-Path Account Recovery
- Click **Bind Device Passkey** (Windows Hello / Touch ID / YubiKey / synced platform Passkey) to cross-sign your Passkey to your Concordium account and wrap the vault master key via WebAuthn PRF (`HKDF-SHA256` → `AES-256-GCM`).
- **Path A — 1-Tap Passkey Recovery (`.agent-os-recovery.json`):** Export your encrypted recovery file and keep it anywhere safe (iCloud Drive, OneDrive, USB). On a new device, tap **Recover with Passkey** to unlock your vault in 1 tap and automatically restore all Concordium identities and accounts (with seamless passphrase fallback on non-PRF WebViews such as Linux WebKitGTK).
- **Path B — 24-Word Seed Recovery + Lost-Device Passkey Revocation:** If a laptop or phone is lost or stolen, restore your wallet from your 24-word phrase on your new device and click **Rotate & Revoke Lost Passkey** — automatically revoking the lost device's Passkey in `DerivedPasskeyRegistry` (fail-closed) and binding a fresh Passkey.

### Step 4 — 1-Click Gasless Agent ID Minting & Scoped Mandates
- Select the agents you want to run (e.g., `boss-agent`, `backend`, `commerce-payments`) and choose a plain-English mandate preset:
  - **Read-Only Assistant** (`$0` spend cap — read workspace & coordinate only)
  - **Workspace Builder** (`$0` spend cap — edit inside local sandbox & run tests)
  - **Commerce-Capped Agent** (bounded x402 payments under your explicit cap + signed approvals)
- Click **Mint Agent IDs (Gasless)** to sign Concordium ownership proofs locally in-app, anchor verifiable CIS-8004 Agent Cards via the gasless sponsor service, and attach scoped mandates.

---

## Signing Approvals & Auditing Offline

When agents request approval in the **Requests** tab (or when `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1` gates Loop checkpoints, Local Sandbox applies, or x402 payments), you can sign cryptographic **`DecisionReceipt`** records directly inside the Desktop app with your embedded Concordium Wallet or Device Passkey — **zero Chrome required**.

Export tamper-evident `.agent-os-audit.json` archives from the **Ops Cockpit** or CLI (`node bin/agent-os.mjs audit export` / `audit verify`) for independent offline verification.

---

## Verification Commands

```bash
npm run build-sdk
npm run verify-local-wallet
npm run verify-identity-ceremony
npm run verify-passkey-ceremony
npm run verify-agent-id-flow
npm run verify-phase12-e2e
npm run verify-desktop-packaging
npm run verify-desktop-runtime
```
