Title: Embedded Concordium Wallet, Zero-Chrome Identity & Passkey Recovery
Keywords: local-wallet, concordium, embedded-wallet, human-id, zero-chrome, passkey, webauthn-prf, account-recovery, seed-phrase, ccd-wallet, agent-id, gasless-mint, decision-receipt, os-keychain, bundled-node
Agents: identity, security, frontend, developer-experience-engineer, lobby-architect, boss-agent
When to use: Operate the embedded non-custodial Concordium wallet with zero-Chrome Human ID, WebAuthn PRF Passkey recovery, and gasless CIS-8004 minting.
Version: 1.2.0
Last updated: 2026-12-15

Build, audit, and operate Agent OS Protocol's zero-Chrome sovereign identity stack (`@agent-os-protocol/local-wallet` + Tauri OS Keychain + bundled Node.js 22 Desktop runtime).

---

## Core Architecture

1. **Non-Custodial Encrypted Local Vault (`packages/local-wallet/src/vault.ts`)**
   - Standard BIP-39 24-word seed generation & validation (`@scure/bip39`) compatible with official Concordium wallets via `ConcordiumHdWallet.fromSeedPhrase(seed, 'Mainnet' | 'Testnet')`.
   - Default network is **Concordium Mainnet** with a 1-click **Testnet Sandbox** toggle.
   - Encrypted at rest with `scrypt` (`N=32768`) + `AES-256-GCM` (`agent-os-concordium-vault/v1`), sealed unlock key in Rust OS Keychain (`wallet_seal_unlock_key` / `wallet_unseal_unlock_key` / `wallet_clear_unlock_key`).
   - Every signing operation (`signMessage`, `signDecisionReceipt`, `signAccountTransaction`) enforces a single-use `requestSigningConfirmation()` token so agents or WebView scripts can never silently sign.

2. **Zero-Chrome Human ID & Zero-PII Account Ceremony (`packages/local-wallet/src/identity-ceremony.ts`)**
   - Fetches official Identity Providers via `wallet-proxy` `/v1/ip_info` (`listIdentityProviders`).
   - Completes KYC/liveness in the OS browser via the strict-CSP static fragment relay (`apps/website/wallet-callback.html` → `agent-os://identity-callback?code_uri=...`) with strict SSRF/scheme validation (`parseIdentityCallbackUrl` + Rust `parse_identity_callback_deep_link`).
   - Stores raw `identityObject` strictly inside the encrypted vault (never in public status, logs, or exports) and deploys on-chain accounts with `revealedAttributes: []` (zero PII) by default.

3. **Device Passkey Cross-Binding & Dual-Path Account Recovery (`packages/local-wallet/src/passkey-recovery.ts`)**
   - `bindPasskeyToConcordiumAccount()` signs an `agent-os-passkey-binding-v1` attestation with the Concordium account key and wraps the vault master key using WebAuthn PRF (`HKDF-SHA256` → `AES-256-GCM`).
   - **Path A (1-Tap Passkey Recovery):** `exportPasskeyRecoveryEnvelope()` writes `.agent-os-recovery.json` (zero plaintext seed); `recoverVaultWithPasskey()` unwraps in 1 tap via Passkey PRF or falls back seamlessly to passphrase on non-PRF WebViews (e.g. Linux WebKitGTK).
   - **Path B (24-Word Seed Recovery + Revocation):** `recoverIdentitiesAndAccounts()` + `rotatePasskeyAfterSeedRecovery()` restores identities/accounts on a replacement device and atomically revokes lost-device Passkeys in `DerivedPasskeyRegistry`.

4. **1-Click Gasless Agent ID Minting, Hosted WebAuthn Passkeys & Onboarding Wizard**
   - `mintAgentIdsWithEmbeddedWallet()` signs Concordium ownership proofs locally, invokes optional gasless CIS-8004 `<10082,0>` sponsors, and issues scoped plain-English mandates (`read-only`, `workspace-builder`, `commerce-capped`).
   - In Hosted Mode (`https://lobby.agent-os-protocol.com/panel/`), Tab 3 supports direct browser WebAuthn ES256 Device Passkey binding (`navigator.credentials.create`), recovery JSON export, and device revocation without requiring the local loopback daemon.
   - Non-technical users on `/launch/` can complete either Path A (4-step Concordium Browser Wallet Onboarding Wizard with live extension auto-detection & secret-free session draft persistence) or Path B (zero-Chrome Agent OS Desktop App installer).
   - `scripts/fetch-bundled-node.mjs` + `apps/desktop/src-tauri/src/sidecar.rs` (`resolve_node_binary`) ship a SHA-256-verified Node.js 22 runtime (`binaries/agent-os-node`) inside Win/Mac/Linux installers so fresh laptops require zero Node, Chrome, or CLI.

---

## Workflow

1. **Verify cryptographic isolation first** — confirm `wallet.vault.json`, `.ccd-wallet`, and `.agent-os-recovery.json` never contain plaintext seed words or raw `identityObject` attributes, and remain in `.gitignore`.
2. **Drive the 4-step Identity & Wallet Wizard** — open `#btn-open-identity-wallet` (`agent-os-panel/tabs/identity-wallet.js`) or loopback `/api/wallet/*` routes: (1) Create/Import 24-word vault → (2) Human ID & zero-PII account → (3) Bind Passkey & export recovery backups → (4) Batch-mint gasless Agent IDs & scoped mandates.
3. **Verify zero-Chrome signing & auditability** — sign `DecisionReceipt` records via `LocalConcordiumVault.signDecisionReceipt()`, verify offline via `verifyDecisionReceiptConcordium()`, and export `.agent-os-audit.json` bundles.
4. **Verify self-contained Desktop packaging** — run `npm run verify-desktop-packaging` and `npm run verify-desktop-runtime` to confirm fail-closed SHA-256 Node bundling and Rust `resolve_node_binary` precedence.

---

## Input Schema

```yaml
network: "mainnet | testnet"
operation: "create_vault | issue_human_id | deploy_account | bind_passkey | recover_passkey | rotate_passkey | mint_agents | sign_receipt"
mandate_preset: "read-only | workspace-builder | commerce-capped"
vault_path: "optional path inside USER_DATA_DIR (never inside workspace repo)"
```

## Output Schema

```yaml
status: "ready | locked | recovered | minted"
network: "mainnet | testnet"
owner_did: "did:ccd:mainnet:<account> | did:ccd:testnet:<account>"
passkey_bound: true
zero_pii_verified: true
verification_commands:
  - "npm run build-sdk"
  - "npm run verify-local-wallet"
  - "npm run verify-identity-ceremony"
  - "npm run verify-passkey-ceremony"
  - "npm run verify-agent-id-flow"
  - "npm run verify-phase12-e2e"
  - "npm run verify-sdk-packages"
```

## Quality Gate

- [ ] Raw 24-word seeds, private keys, and raw `identityObject` PII never appear in status JSON, logs, WebView `localStorage`, backups, or audit bundles.
- [ ] All signing routes require single-use confirmation tokens and fail closed on replay or missing tokens.
- [ ] Callback deep-link & fragment parsers reject `javascript:`, `file:`, private IP SSRF, and non-HTTPS URLs.
- [ ] Lost-device 24-word recovery revokes prior Passkeys in `DerivedPasskeyRegistry` (fail-closed).
- [ ] `npm run build-sdk && npm run verify-phase12-e2e` passes on Ubuntu and Windows.

## Chain Metadata

```yaml
skill: embedded-concordium-wallet-and-passkeys
stage: S4
suggested_next:
  - verifiable-decision-receipts
  - governance-audit-bundles
  - verification-gate
```

## Error Handling

- **WebAuthn PRF unavailable (e.g., Linux WebKitGTK or older authenticators):** fall back transparently to `scrypt` passphrase unlock/recovery while preserving full Passkey ES256 signing where supported.
- **Lost or stolen device:** never bypass revocation; restore from 24-word seed phrase and run `rotatePasskeyAfterSeedRecovery()` so the lost device's Passkey attestation is immediately rejected.
- **Bundled Node.js checksum mismatch during Desktop build:** `fetch-bundled-node.mjs` fails closed and aborts the build — never disable SHA-256 verification.
