<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 12 Architecture Specification (`v2.0.0`)

## 1. Non-Custodial Vault & Trust Boundaries

Agent OS Protocol's core security invariant (`CLAUDE.md`, `docs/security.md`) **never changes**:
- **Lobbies, websites, and cloud services NEVER receive, store, or log raw seed phrases, private keys, identity objects, or PII.**
- All wallet cryptography executes strictly on the user's own local device inside `@agent-os-protocol/local-wallet` (and the Tauri v2 Rust OS Keychain boundary on Desktop).
- WebView UI JavaScript (`agent-os-panel/`) NEVER holds the unlocked 24-word seed phrase in memory or `localStorage`. It communicates with local loopback wallet routes (`/api/wallet/*`) authenticated by a per-launch ephemeral IPC/session nonce and triggers an explicit human-readable **Signing Consent Modal** before any signature is produced.

### 1.1 Vault Encryption Envelope (`v1`)

```json
{
  "format": "agent-os-concordium-vault/v1",
  "walletId": "wlt_...",
  "network": "mainnet",
  "kdf": { "algorithm": "scrypt", "N": 32768, "r": 8, "p": 1, "saltHex": "..." },
  "cipher": { "algorithm": "aes-256-gcm", "ivHex": "...", "authTagHex": "...", "ciphertextHex": "..." },
  "passkeyWrap": {
    "credentialId": "...",
    "prfSaltHex": "...",
    "ivHex": "...",
    "authTagHex": "...",
    "wrappedMasterKeyHex": "..."
  },
  "publicMetadata": {
    "identities": [{ "ipIdentity": 0, "identityIndex": 0, "status": "confirmed", "network": "mainnet" }],
    "accounts": [{ "address": "3...", "did": "did:ccd:mainnet:3...", "identityIndex": 0, "credNumber": 0 }]
  }
}
```

- **Master Key Unlock Paths:**
  1. **OS Keychain Unlock (Desktop default):** Tauri Rust `keychain.rs` seals a 256-bit local vault unlock key in Windows Credential Manager / macOS Keychain / Linux Secret Service.
  2. **Passkey Unlock (`ES256` + WebAuthn PRF):** `derivePairwiseKeyFromPrf()` unwraps `passkeyWrap.wrappedMasterKeyHex` locally after user presence/biometric verification (Windows Hello / Touch ID / FIDO2 key).
  3. **Passphrase Fallback:** `scrypt(passphrase, salt)` unwraps the encrypted seed directly on Linux systems without WebAuthn PRF or during CLI/offline import.
- **Concordium Interoperability:** The underlying secret is a standard **24-word BIP-39 mnemonic** derived with `@concordium/web-sdk`'s `ConcordiumHdWallet.fromSeedPhrase(seedPhrase, network)` — 100% compatible with official Concordium Browser Wallet and Concordium Mobile Wallet.

---

## 2. Zero-Chrome Human Identity Issuance & Account Creation (`AO-12B`)

```mermaid
sequenceDiagram
    participant User
    participant Desktop as Agent OS Desktop / Local Wallet
    participant Proxy as Concordium wallet-proxy
    participant IP as Identity Provider (Mainnet / Testnet)
    participant Relay as /wallet-callback (Static Fragment Relay)
    participant Node as Concordium gRPC Node

    User->>Desktop: Choose Network (Mainnet default / Testnet sandbox)
    Desktop->>Proxy: GET /v1/ip_info
    Desktop->>Node: getCryptographicParameters()
    Desktop->>Desktop: createIdentityRequestWithKeys(hdWallet, ipInfo, idx, globalCtx)
    Desktop->>IP: Open OS browser with idObjectRequest + redirect_uri
    User->>IP: Complete KYC / Liveness (or 1-click approve on Testnet)
    IP-->>Relay: Redirect https://agentosprotocol.com/wallet-callback#code_uri=...
    Note over Relay: URL fragment (#) never sent to server; JS redirects to agent-os://identity-callback?code_uri=...
    Relay-->>Desktop: Deep-link agent-os://identity-callback?code_uri=...
    Desktop->>IP: Poll code_uri until identityObject is issued
    Desktop->>Desktop: Encrypt & store identityObject in local vault
    Desktop->>Desktop: createCredentialDeploymentPayload(hdWallet, identityObject, revealedAttributes=[])
    Desktop->>Node: sendCredentialDeploymentTransaction(tx)
    Node-->>Desktop: Finalized Account (did:ccd:<network>:<account>)
```

### 2.1 Why Mainnet Default + Visible Testnet Toggle Works Cleanly
- Production users immediately land on **Concordium Mainnet** (real verified human identity & mainnet Agent Registry).
- Evaluators, developers, and CI tests toggle **"Testnet (Instant Free Sandbox)"** in 1 click to run the complete flow against Concordium Testnet with zero real KYC documents and instant faucet CCD.
- **Zero-PII Principle:** `revealedAttributes` defaults to `[]` (empty) when creating the on-chain account so zero personal attributes are ever exposed publicly on-chain; proofs use zero-knowledge statements only.

---

## 3. Passkey Ceremony & Dual-Path Account Recovery (`AO-12C`)

### 3.1 Human ID → Passkey Binding
1. Immediately after the Concordium Account (`did:ccd:<network>:<account>`) is confirmed, the wizard invokes WebAuthn (`navigator.credentials.create` with `ES256` and optional `prf` extension) via `@agent-os/identity-derived`'s `DerivedPasskeyRegistry`.
2. The embedded Concordium Wallet signs a canonical cross-binding attestation:
   `agent-os-passkey-binding-v1 | did:ccd:<network>:<account> | <passkeyCredentialId> | <jwkThumbprint> | <issuedAt>`
3. Now the user has **two cryptographically linked local signers**:
   - **Concordium Account Signer (`concordium-account`)** — for on-chain transactions (CIS-8004 Agent ID minting, x402 PLT settlement, wallet-signed Lobby auth).
   - **Device Passkey (`es256`)** — for fast 1-tap biometric `DecisionReceipt` approvals, vault unlock, and `AgentDelegationGrant` signing.

### 3.2 Dual-Path Non-Custodial Account Recovery
| Recovery Scenario | Path | Cryptographic Flow |
| :--- | :--- | :--- |
| **New laptop / OS reinstall (has synced Passkey + `.agent-os-recovery.json` backup)** | **1-Tap Passkey Recovery** | User imports `.agent-os-recovery.json` → taps **Recover with Passkey** → synced Passkey (iCloud Keychain / Google Password Manager / Windows Hello / YubiKey) releases WebAuthn PRF key → AES-256-GCM decrypts 24-word Concordium seed locally → `createIdentityRecoveryRequestWithKeys()` queries IPs to restore all verified identities → `getAccountAddress()` + gRPC `getAccountInfo()` discovers all existing on-chain accounts automatically. |
| **Lost device / lost backup file (has 24-word Concordium seed phrase)** | **24-Word Seed Recovery + Passkey Rotation** | User enters 24-word seed phrase (or imports Concordium `.ccd-wallet` JSON) → `createIdentityRecoveryRequestWithKeys()` restores all identities & accounts → wizard rotates `accountAuthorityFingerprint` in `DerivedPasskeyRegistry` (revoking lost-device passkeys fail-closed so stolen hardware cannot sign approvals) and binds a fresh Passkey on the new device. |

---

## 4. 1-Click Gasless Human → Agent ID Minting & Mandates (`AO-12D`)

1. From the **Identity & Wallet Drawer** (or Step 4 of the First-Run Wizard), the user selects one or more agents from their roster.
2. For each selected agent, Agent OS:
   - Generates a canonical Agent Card (`packages/identity-concordium/src/agent-card.ts`) with deterministic SHA-256 metadata hash.
   - Calls `AGENT_OS_AGENT_REGISTRY_MCP_URL` to build the unsigned CIS-8004 `register` payload (`{ hex, schema_json }`).
   - Displays a plain-English consent summary (`Mint Agent ID for "Boss Agent" · Cost: $0.00 (Sponsored)`).
   - Signs locally using the embedded Concordium Wallet (`buildAccountSigner`) after user confirmation / Passkey unlock.
   - Relays to `AGENT_OS_REGISTRY_SPONSOR_URL` for **gasless** submission and persists the verified `did:ccd:<network>:agent:<id>` into the agent's local config.
   - Auto-creates a scoped `AgentDelegationGrant` in `AgentDelegationManager` (e.g., `allowedActions: ['workspace_edit', 'lobby_coordinate']`, explicit `spendingCap` default `0` unless user opts in) linked to the human's Passkey + Concordium account.
3. **Interoperability Preserved:** Users can still click **"Connect Mobile Wallet (QR / WalletConnect)"** or **"Use Chrome Browser Wallet"** at any time — the embedded wallet is additive, never a lock-in.

---

## 5. Self-Contained Desktop Installers (`AO-12E`)

Currently `apps/desktop/src-tauri/src/lib.rs` spawns `node` from system `PATH`, meaning a fresh laptop without Node.js 22 installed cannot boot the sidecar.

In Sprint 12.4.0:
- `scripts/fetch-bundled-node.mjs` downloads the exact pinned Node.js `v22.19.0` binary for the target platform (`win-x64`, `darwin-arm64`, `darwin-x64`, `linux-x64`), verifies its official `SHASUMS256.txt` SHA-256 digest fail-closed, and places it in `apps/desktop/src-tauri/binaries/node-<target-triple>` as a Tauri `externalBin` sidecar.
- `apps/desktop/src-tauri/src/sidecar.rs` resolves the bundled Node binary first (`AGENT_OS_NODE_BIN` env override → bundled Tauri resource/sidecar binary → system `node` fallback for dev mode).
- Result: double-clicking `AgentOS_2.0.0_x64-setup.exe` / `.dmg` / `.AppImage` launches the full Panel, Local Lobby (SQLite WAL), Local Sandbox, Embedded Concordium Wallet, and Local LLM connector on a **100% clean machine with zero pre-installed software**.
