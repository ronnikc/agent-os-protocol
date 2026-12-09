<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 13 Architecture Specification (`v2.1.0`)

## 1. Live Concordium Network Transport (`@agent-os-protocol/local-wallet`)

`packages/local-wallet/src/network-client.ts` wraps `@concordium/web-sdk`'s `ConcordiumGRPCWebClient` and `wallet-proxy` HTTP APIs behind a clean, mockable `ConcordiumNetworkTransport` interface:

- **Default Endpoints (overridable via env):**
  - **Mainnet (default):** `grpc.mainnet.concordium.software:20000` (gRPC-web) · `https://wallet-proxy.mainnet.concordium.software`
  - **Testnet (1-click sandbox):** `grpc.testnet.concordium.com:20000` (gRPC-web) · `https://wallet-proxy.testnet.concordium.com`
- **Operations:**
  - `getGlobalContext(network)` — fetches live `CryptographicParameters` for `createIdentityRequestWithKeys()` and `createCredentialPayloadNoSeed()`.
  - `submitCredentialDeployment(network, payload)` — submits signed zero-PII (`revealedAttributes: []`) account deployment transactions and returns `{ txHash }`.
  - `getAccountBalanceAndStatus(network, address)` — returns live CCD balance (microCCD + formatted CCD), configured PLT balances, and finalized account existence.
  - `pollTransactionStatus(network, txHash)` — bounded timeout polling (`committed` / `finalized` / `rejected`).
  - `requestTestnetFaucetDrop(address)` — strictly restricted to `network === 'testnet'` (fails closed on Mainnet!).
  - `submitSponsoredAgentMint(config, request)` — HTTP client to `AGENT_OS_AGENT_REGISTRY_MCP_URL` + `AGENT_OS_REGISTRY_SPONSOR_URL` with strict SSRF checks (HTTPS or loopback dev only).

---

## 2. Configurable Multi-Wallet Signer Router (Local, Desktop & Remote Lobby)

Users must **never** be forced into one wallet provider. Agent OS Protocol models signing as a configurable capability via `SigningProviderPreference`:

```ts
export type SigningProviderPreference =
  | 'auto'
  | 'embedded-wallet'
  | 'passkey'
  | 'chrome-wallet'
  | 'walletconnect';
```

### Resolution Policy
1. **Remote / Hosted Lobby (`apps/lobby-web`, non-loopback browser origin):**
   - Never assumes a localhost embedded vault exists.
   - `auto` resolves to: **`chrome-wallet` (`window.concordium`)** if detected → **`passkey` (WebAuthn ES256)** → **`walletconnect` (Concordium Mobile QR)** if configured.
2. **Local Panel & Desktop App (`127.0.0.1` / Tauri shell):**
   - User can explicitly pin any signer in the **Identity & Wallet Drawer** or directly inside the **Signing Confirmation Modal** (`Settings → Signing Provider`, persisted in non-secret `USER_DATA_DIR/signer-preferences.json`).
   - When set to `auto`:
     1. If `@agent-os-protocol/local-wallet` is initialized and unlocked (or OS Keychain / Passkey auto-unseal succeeds) → **In-App Embedded Concordium Wallet** (zero browser tabs, single-use confirmation token).
     2. Else if a Device Passkey is bound → **In-App Device Passkey (`ES256`)**.
     3. Else if WalletConnect v2 Mobile session is active → **WalletConnect v2 Mobile Approval**.
     4. Else → **Chrome Browser Wallet Handoff (`/wallet-handoff` / `window.concordium`)**, preserving 100% compatibility for users who keep their keys exclusively in the Concordium Chrome extension!
   - When explicitly set to `chrome-wallet`, Desktop and Local Panel always route signing through `/wallet-handoff` / `window.concordium` even if an embedded wallet exists.

---

## 3. Verifier-Gated Task Completion & Recomputed Mandate Gate

### 3.1 `TaskVerifierContract` & `VerificationVerdict` (`@agent-os-protocol/protocol-core`)
An agent claiming a task is finished is **a proposal, not proof**. Tasks, Maker-Checker Handoffs, and Loop steps can attach one or more declarative `TaskVerifierContract` checks:

```ts
export interface TaskVerifierContract {
  id: string;
  kind: 'command' | 'file-exists' | 'json-schema' | 'skill-verifier';
  description: string;
  command?: string;        // executed with buildSanitizedToolEnv() inside workspace/sandbox
  targetPath?: string;     // validated via resolveWorkspaceSafePath()
  timeoutMs?: number;      // bounded, default 30_000
  required: boolean;
}

export interface VerificationVerdict {
  verdictId: string;
  taskId: string;
  verifierId: string;
  passed: boolean;
  artifactSha256: string;
  summary: string;
  executedAt: string;
  durationMs: number;
}
```

- When a task has `required` verifiers, transitioning to `done` **fails closed (`409 VERIFICATION_REQUIRED`)** unless every required verifier ran against the current workspace state and produced `passed: true`.
- Skill Studio skills may optionally include a declarative `verifier.json` descriptor; like all Skill Studio edits, new or modified `verifier.json` files stay `pendingRefinement` until human-approved and linted (`validateSkillRecord`).

### 3.2 Recomputed Per-Action Mandate Gate & Typed Refusal Ledger
- At every local tool call (`LocalWorkspaceToolExecutor`), MCP tool call (`StdioMcpToolBridge`), and commerce/spend action:
  1. Recompute the effective grant fresh from: live `AgentDelegationGrant` (checking active status, expiry, `accountAuthorityFingerprint` revocation, allowed actions, and spending cap) **intersected with** active Workspace/Room ACLs.
  2. Nothing written by an LLM into conversation history, blackboard notes, or task metadata can widen a grant.
  3. Every denial emits a typed **`CapabilityRefusalRecord`** (`reasonCode`, `agentId`, `action`, `resource`, `mandateGrantId`, `timestamp`) appended to SQLite WAL (`governance_events`) and included in `.agent-os-audit.json` Governance Audit Bundles for offline auditability.

---

## 4. Desktop Verified Auto-Updater, Explore Demo Mode & Portable Setup Blueprints

### 4.1 Verified Auto-Updater
- On Desktop launch (opt-outable via Settings), checks `https://github.com/ronnikc/agent-os-protocol/releases/latest/download/latest.json`.
- Verifies the **Ed25519 signature** over `latest.json` using the pinned public key embedded in the app before surfacing a non-intrusive **"Update Available (`vX.Y.Z`)"** banner with release notes and SHA-256 verified download/install handoff. Never auto-executes unsigned binaries.

### 4.2 Portable Secret-Free Setup Blueprints (`.agent-os-setup.json`)
- Schema `agent-os-setup-blueprint/v1` captures:
  - `starterSquad` / agent list & role assignments
  - `providerPreset` (e.g. `unsloth-local`, `ollama-local`, `anthropic-compatible`) + model ID + `harnessProfile` (`auto` | `structured` | `minimal-shell`)
  - `enabledSkillPacks` & custom skill slugs
  - `signingProviderPreference` (`auto` | `embedded-wallet` | `chrome-wallet` | ...) & default `mandatePreset`
- **Strict Secret-Free Invariant:** Export passes through the same fail-closed secret denylist as `.agent-os-audit.json` — API keys, Bearer tokens, 24-word seeds, vault ciphertexts, Passkey credentials, and chat history are **structurally excluded and rejected if detected**.

### 4.3 First-Run Welcome Wizard & Explore Demo Mode
- First launch on a clean `USER_DATA_DIR` presents 3 clear paths:
  1. **Connect AI Brain & Start** (auto-detects local Unsloth Desktop `:8888`, Ollama `:11434`, LM Studio `:1234`, or stores a Cloud API key in OS Keychain)
  2. **Import Setup Blueprint (`.agent-os-setup.json`)** (pre-fills entire setup in 1 click)
  3. **Explore Demo Workspace (Read-Only)** (zero API key, zero wallet required — lets users inspect pre-seeded sample tasks, receipts, audit bundles, and skills safely before configuring anything)
