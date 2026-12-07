<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 12.3.0 — 1-Click Human → Agent ID Minting, Gasless Sponsor Flow & Unified Identity Drawer (`AO-12D`)

## Goal
Deliver an intuitive, non-developer-friendly **Identity & Wallet Drawer + Guided Ceremony Wizard** inside the Agent OS Panel/Desktop app connecting Human ID creation → Passkey binding → 1-click gasless Agent ID minting → scoped agent delegation mandates, with zero crypto jargon.

## Deliverables
1. **Batch Gasless Agent ID Minting & Mandate Orchestrator (`agent-os/scripts/panel-routes/wallet-vault-routes.ts`):**
   - `POST /api/wallet/agents/mint-batch`: for one or more selected agents, generates canonical Agent Cards + SHA-256 hashes, requests unsigned CIS-8004 `register` payloads from `AGENT_OS_AGENT_REGISTRY_MCP_URL`, signs each locally with the embedded Concordium Wallet (after a single clear consent confirmation), submits via `AGENT_OS_REGISTRY_SPONSOR_URL` (gasless), binds the verified `did:ccd:<network>:agent:<id>`, and optionally issues a scoped `AgentDelegationGrant` (`AgentDelegationManager`) with plain-English capability presets (*Read-Only Assistant*, *Workspace Builder*, *Commerce-Capped Agent*).
2. **Unified "Identity & Wallet" Drawer & 4-Step Guided Wizard (`agent-os-panel/tabs/identity-wallet.js`, wired into `index.html` & `agents.js`):**
   - Accessible from the top header / Day-1 Quickstart (**"Identity & Wallet"** pill showing verified Human ID + Passkey status + network badge `Mainnet` / `Testnet`).
   - **Step 1:** Create New Wallet (24-word guided backup) | Import 24-Word Phrase / `.ccd-wallet` | Recover with Passkey (`.agent-os-recovery.json`) | Connect Mobile Wallet (QR) / Chrome Wallet.
   - **Step 2:** Verify Human Identity (Mainnet default + clear **Switch to Testnet (Free Sandbox)** toggle) & Deploy Account.
   - **Step 3:** Bind Device Passkey (Windows Hello / Touch ID / Security Key) + download optional Passkey-encrypted recovery backup.
   - **Step 4:** Pick agents → click **Mint Verified Agent IDs (Gasless)** → choose plain-English permission & spending-cap scope.
   - **In-App Signing Consent Modal:** clean, human-readable confirmation showing exact network (`MAINNET` / `TESTNET`), action, canonical `terms_digest`, and 1-tap Passkey/Unlock sign button.
3. **Verification:** `agent-os/scripts/verify-agent-id-flow.ts` (`npm run verify-agent-id-flow`, wired into `verify-all` & `tsconfig.scripts.json`) + `npm run verify-panel-live` + `npm run verify-ui`.
