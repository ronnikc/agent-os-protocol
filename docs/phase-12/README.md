<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 12 — Embedded Non-Custodial Concordium Identity Wallet, Zero-Chrome Human→Passkey→Agent ID & Self-Contained Desktop Runtime (`v2.0.0`)

**Status** — **Complete (`v2.0.0`)** · Sprints `12.0.0`–`12.5.0` delivered and verified across Ubuntu & Windows CI.

[User Guide](../desktop-identity-wallet.md) · [Release Evidence](release-evidence.md) · [Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Phase 11 status](../phase-11/README.md)

---

## Release objective

Phases 1–11 established Agent OS Protocol's multi-CLI & zero-CLI local API runtime, cross-platform workspace tool engine, adaptive execution profiles, cryptographic `DecisionReceipt` governance, tamper-evident audit bundles, and public standalone SDKs. However, two friction points still stand between a non-developer and a truly 1-click sovereign AI workstation:

1. **Identity & wallet signing still requires Chrome + a browser extension** (external `/wallet-handoff` bounce to `window.concordium`).
2. **Desktop installers still rely on a pre-installed system Node.js 22 binary** on fresh Windows/macOS/Linux machines.

**Phase 12 (`v2.0.0`) eliminates both barriers — turning the Agent OS Desktop installer into a completely self-contained, zero-Chrome, zero-prerequisite sovereign AI workstation with an embedded non-custodial Concordium Wallet, native Human ID → Passkey → Agent ID onboarding, and Passkey-backed account recovery:**

1. **Embedded Non-Custodial Local Concordium Wallet Core (`AO-12A`):** Build `@agent-os-protocol/local-wallet` on top of `@concordium/web-sdk` (`ConcordiumHdWallet`, `buildAccountSigner`, `signMessage`) and Rust OS Keychain (`keyring`). Generate or import standard Concordium-compatible 24-word seed phrases, seal them locally with AES-256-GCM + scrypt/Argon2id + OS Keychain, export/import encrypted `.ccd-wallet` / `.agent-os-recovery.json` backups, and expose an isolated signing boundary that **never** leaks raw seeds or private keys to WebView JS or any Lobby server.
2. **Zero-Chrome Human Identity Issuance & On-Chain Account Creation (`AO-12B`):** Implement the full Concordium protocol-level identity ceremony inside the app — defaulting to **Concordium Mainnet** with a visible **"Switch to Testnet (Instant Free Sandbox)"** toggle: fetch `/v1/ip_info` from `wallet-proxy`, construct `createIdentityRequestWithKeys()` locally, hand off KYC/liveness verification cleanly via OS browser + lightweight fragment-only HTTPS redirect bridge (`/wallet-callback` → `agent-os://identity-callback#code_uri=...`, zero server logging), retrieve the signed `identityObject`, and deploy the on-chain Concordium account (`createCredentialDeploymentPayload` + gRPC) — plus full 24-word identity & account recovery (`createIdentityRecoveryRequestWithKeys()`).
3. **Passkey Ceremony, 1-Tap Biometric Signing & Passkey-Backed Account Recovery (`AO-12C`):** Seamlessly bind a synced device **Passkey (`ES256` + WebAuthn PRF)** during Human ID setup (with OS Keychain + passphrase fallback on authenticators without PRF, such as Linux WebKitGTK). Wire two complementary, non-custodial recovery paths:
   - **Passkey-Encrypted Recovery Envelope (`.agent-os-recovery.json`):** wraps the 24-word Concordium seed with a PRF-derived AES-256-GCM key so tapping **"Recover with Passkey"** on a new device decrypts the seed locally and automatically restores all Concordium identities & on-chain accounts via `createIdentityRecoveryRequestWithKeys()`.
   - **24-Word Seed Recovery + Passkey Re-Binding:** restores identities/accounts from any standard Concordium 24-word phrase, rotates `accountAuthorityFingerprint` (revoking lost-device passkeys fail-closed), and binds a new device Passkey.
4. **1-Click Human → Agent ID Minting, Gasless Sponsor Flow & Scoped Mandates (`AO-12D`):** Deliver a unified **"Identity & Wallet" Drawer + Guided Wizard** in the Panel/Desktop app: Human ID → Passkey → select agents → batch-mint **gasless** CIS-8004 Agent IDs signed locally via `AGENT_OS_AGENT_REGISTRY_MCP_URL` + `AGENT_OS_REGISTRY_SPONSOR_URL` → issue scoped `AgentDelegationGrant` mandates (plain-English permissions + optional PLT spending caps) — alongside optional **WalletConnect v2 / Concordium Mobile ID App** QR pairing and existing Chrome Browser Wallet support.
5. **Truly Self-Contained Desktop Installers (`AO-12E`):** Bundle a pinned, checksum-verified Node.js 22 runtime inside the Windows (`.msi`/`.exe`), macOS (`.dmg` arm64/x64), and Linux (`.AppImage`/`.deb`) Tauri v2 installers so fresh laptops require **zero** external installations (no Node, no Chrome, no CLI).
6. **Phase 12 E2E Gate, Security Audit, 83rd Bundled Skill & `v2.0.0` Release (`AO-12F`):** Add `npm run verify-phase12-e2e`, publish `docs/phase-12/release-evidence.md` and `docs/desktop-identity-wallet.md`, add `embedded-concordium-wallet-and-passkeys` v1.1.0 skill (**83 bundled skills**), update specialist agents, sync all docs & website, and release **`v2.0.0`**.

---

## Architecture overview

```mermaid
flowchart LR
    VAULT["12.0 · Local Encrypted Wallet Vault\n(BIP-39 24-word + ConcordiumHdWallet\n+ AES-256-GCM + Rust OS Keychain)"]
    ID["12.1 · Human ID & Account Ceremony\n(Mainnet default / Testnet toggle\nwallet-proxy /v1/ip_info + agent-os:// callback)"]
    PK["12.2 · Passkey & Account Recovery\n(WebAuthn ES256 + PRF Envelope\n+ 24-word Recovery + Old-Passkey Revocation)"]
    AGENT["12.3 · Gasless Agent ID & Mandates\n(CIS-8004 MCP + Sponsor Service\n+ Scoped AgentDelegationGrant + 1-Tap Sign)"]
    RUNTIME["12.4 · Self-Contained Desktop Installer\n(Tauri v2 + Bundled Node 22 Runtime\nZero Chrome · Zero Node · Zero CLI)"]

    VAULT --> ID --> PK --> AGENT
    VAULT --> PK
    RUNTIME --> VAULT
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [12.0.0 — Embedded Non-Custodial Concordium Wallet Core (`AO-12A`)](sprint-12.0.0.md) | `@agent-os-protocol/local-wallet`: BIP-39 24-word seed gen/import, `ConcordiumHdWallet`, AES-256-GCM encrypted vault, Rust OS Keychain sealing, `.ccd-wallet` portable backup, isolated signing API (`signMessage`, `signTransaction`, `signDecisionReceipt`) | `npm run verify-local-wallet` · `npm run typecheck-scripts` |
| [12.1.0 — Zero-Chrome Human ID Issuance & On-Chain Account Creation (`AO-12B`)](sprint-12.1.0.md) | Mainnet default + Testnet toggle, `wallet-proxy` `/v1/ip_info`, `createIdentityRequestWithKeys`, `/wallet-callback` → `agent-os://identity-callback`, `createCredentialDeploymentPayload` + gRPC submit, `createIdentityRecoveryRequestWithKeys` | `npm run verify-identity-ceremony` · `npm run verify-identity` |
| [12.2.0 — Passkey Ceremony, Biometric Signing & Passkey Account Recovery (`AO-12C`)](sprint-12.2.0.md) | WebAuthn `ES256` + PRF Passkey binding (OS Keychain/passphrase fallback), cross-binding proof to Concordium account, PRF-encrypted `.agent-os-recovery.json` recovery flow, 24-word recovery + old-device passkey revocation, native in-app `DecisionReceipt` & Lobby signing | `npm run verify-passkey-ceremony` · `npm run verify-decision-hooks` · `npm run verify-signed-execution` |
| [12.3.0 — 1-Click Human → Agent ID Minting, Gasless Sponsor & Identity Drawer (`AO-12D`)](sprint-12.3.0.md) | Unified Identity & Wallet Drawer + Guided Wizard, batch gasless CIS-8004 Agent ID minting signed by embedded wallet, auto-issued scoped `AgentDelegationGrant` mandates, WalletConnect v2 / Mobile QR option | `npm run verify-agent-id-flow` · `npm run verify-panel-live` · `npm run verify-ui` |
| [12.4.0 — Self-Contained Desktop Installers with Bundled Node.js 22 (`AO-12E`)](sprint-12.4.0.md) | Checksum-verified bundled Node.js 22 sidecar binary for Windows/macOS(arm64+x64)/Linux in Tauri v2, zero-Node fresh-machine boot, updated `release-desktop.yml` & `verify-desktop-rust.yml` | `npm run verify-desktop-runtime` · `npm run verify-desktop-packaging` · dual-OS `rust-check` |
| [12.5.0 — Phase 12 E2E Gate, 83rd Bundled Skill, Docs Sync & `v2.0.0` Release (`AO-12F`)](sprint-12.5.0.md) | `verify-phase12-e2e` (in `verify-all`), `docs/phase-12/release-evidence.md`, `docs/desktop-identity-wallet.md`, new skill `embedded-concordium-wallet-and-passkeys` (83 skills), specialist agent upgrades, docs/website sync → `v2.0.0` | `npm run verify-phase12-e2e` · `npm run verify-all` · `npm run verify-launch` |
