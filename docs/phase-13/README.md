<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 13 — Live Concordium Network Execution, Configurable Multi-Wallet Signing, Verifier-Gated Autonomy & Turnkey First-Run UX (`v2.1.0`)

**Status** — **Complete (`v2.1.0`)** · Sprints `13.0.0`–`13.5.0` delivered and verified across Ubuntu & Windows CI.

[Release Evidence](release-evidence.md) · [Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Phase 12 status](../phase-12/README.md)

---

## Release objective

Phase 12 (`v2.0.0`) delivered truly self-contained Windows/macOS/Linux Desktop installers (bundled Node.js 22), the encrypted non-custodial `@agent-os-protocol/local-wallet` core, zero-Chrome Human ID & Passkey recovery ceremonies, and 4 public standalone SDK packages.

**Phase 13 (`v2.1.0`) bridges the last mile from verified cryptographic primitives to a live, effortless daily sovereign workstation — without ever locking out Chrome Wallet or Remote Lobby users:**

1. **Live Concordium Mainnet/Testnet Network Execution (`AO-13A`):** Wire real `ConcordiumGRPCWebClient` + `wallet-proxy` transports into `@agent-os-protocol/local-wallet` and `/api/wallet/*` — auto-fetching `/v1/global` cryptographic parameters, submitting live zero-PII credential deployments, reading live CCD & PLT balances and transaction finality, offering a 1-click **Testnet Faucet** drop, and connecting live `AGENT_OS_AGENT_REGISTRY_MCP_URL` + gasless `AGENT_OS_REGISTRY_SPONSOR_URL` endpoints.
2. **Configurable Multi-Wallet Signing Across Local, Desktop & Remote Lobby (`AO-13B`):** Introduce an explicit, configurable **`SigningProviderPreference`** (`auto` | `embedded-wallet` | `passkey` | `chrome-wallet` | `walletconnect`):
   - **Local / Desktop (`auto`):** Signs directly in-app (<1 second, zero browser tabs) via the embedded Concordium Wallet or Device Passkey when initialized, and **seamlessly falls back to Chrome Browser Wallet (`/wallet-handoff` / `window.concordium`)** (or paired WalletConnect v2 Mobile QR) when the user has not set up a local embedded wallet or explicitly chooses Chrome Wallet.
   - **Remote / Hosted Lobby (`apps/lobby-web`):** Defaults natively to **Chrome Browser Wallet (`window.concordium`) / WebAuthn Passkey / WalletConnect v2** so remote users never depend on a localhost vault.
   - Unified in-app confirmation modal displaying canonical `terms_digest`, `MAINNET`/`TESTNET` badge, and spend cap preview across **Requests**, **Sandbox Apply**, **Loop Checkpoints**, and **x402 Payment Prompts**.
3. **OS Keychain Auto-Unlock, WalletConnect v2 Mobile QR & Multi-Account Basics (`AO-13C`):** Wire Rust OS Keychain (`wallet_seal_unlock_key` / `wallet_unseal_unlock_key`) into the Desktop Identity & Wallet Drawer for seamless unlock across launches; add optional **WalletConnect v2 QR** pairing (cleanly gated on `AGENT_OS_WALLETCONNECT_PROJECT_ID`) for Concordium Mobile ID / Wallet users; add multi-account switching and basic CCD/PLT receive/send confirmations.
4. **Verifier-Gated Task Completion, Recomputed Mandate Gate & Typed Refusal Ledger (`AO-13D`):** Enforce OS-grade execution discipline on top of Agent OS Protocol's cryptographic mandates:
   - **`TaskVerifierContract` & `VerificationVerdict`:** Tasks, Maker-Checker Handoffs, and Loop steps cannot transition to `done` on an LLM's self-claim alone; declared runnable checks (tests, lint, JSON schema, file predicate, or review-gated Skill Studio `verifier.json`) must execute and pass, attaching a hash-linked verdict to the audit trail.
   - **Recomputed Per-Action Mandate Gate:** Every local tool call, MCP invocation, and spend request recomputes live `AgentDelegationGrant` + workspace/room bounds at the gate (nothing written into agent state grants new rights).
   - **Typed Refusal Ledger:** Every blocked tool, expired/revoked mandate, or failed verifier writes a typed `capability_refused` / `verification_verdict` row into SQLite WAL and `.agent-os-audit.json` Governance Audit Bundles.
5. **Desktop Verified Auto-Updater, First-Run Welcome Wizard, Explore Demo Mode & Setup Blueprints (`AO-13E`):** Wire Ed25519-verified in-app update checks against GitHub Releases `latest.json`; launch a calm **First-Run Desktop Welcome Wizard** uniting AI Brain setup (auto-detecting Unsloth Desktop / Ollama / LM Studio or storing a Cloud BYOK key in OS Keychain), Identity/Wallet onboarding, a zero-account read-only **Explore Demo Mode**, and secret-free **Import/Export Setup Blueprints (`.agent-os-setup.json`)**.
6. **Phase 13 E2E Gate, Live Testnet Smoke Suite, npm OIDC Trusted Publishing & `v2.1.0` Release (`AO-13F`):** Add deterministic `npm run verify-phase13-e2e` (in `verify-all`) + opt-in `npm run verify-testnet-live` (manual / `workflow_dispatch` against live Concordium Testnet gRPC & wallet-proxy), add **npm OIDC Trusted Publishing** (alongside `NPM_TOKEN` fallback) in `.github/workflows/publish-sdk.yml` for all 4 public `@agent-os/*` SDKs, add the 84th bundled v1.1.0 skill (`live-wallet-and-verifier-gated-execution`), upgrade specialist agents, sync docs & website, and release **`v2.1.0`**.

> **Parked for Phase 14 (`v2.2.0`):** Remote Swarm Lobby multi-user team features, live EUDI Wallet verifier integration, and Voice / Scheduled Background Agents are explicitly parked for Phase 14 so Phase 13 stays focused, clean, and rapidly shippable.

---

## Architecture overview

```mermaid
flowchart LR
    NET["13.0 · Live Concordium Transport\n(Mainnet/Testnet gRPC-Web + wallet-proxy\n+ Balances + Faucet + Live CIS-8004 Sponsor)"]
    SIGN["13.1 · Configurable Signer Router\n(auto | embedded | passkey | chrome | wc2\nLocal In-App + Remote Lobby Chrome Default)"]
    KEY["13.2 · Keychain & Mobile Pairing\n(Rust OS Keychain Auto-Unseal\n+ Optional WalletConnect v2 QR)"]
    VER["13.3 · Verifier & Mandate Gate\n(TaskVerifierContract -> VerificationVerdict\n+ Recomputed Grants + Refusal Ledger)"]
    UX["13.4 · Desktop Auto-Update & First-Run\n(Ed25519 latest.json + Welcome Wizard\n+ Explore Demo + .agent-os-setup.json)"]

    NET --> SIGN --> VER
    KEY --> SIGN
    UX --> SIGN
    UX --> VER
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [13.0.0 — Live Concordium gRPC-Web, Wallet-Proxy & Sponsor Transport (`AO-13A`)](sprint-13.0.0.md) | `@agent-os-protocol/local-wallet` live network client (`/v1/global`, credential deployment submit, CCD/PLT balances, tx status polling, Testnet faucet, live CIS-8004 MCP + gasless sponsor client) + `/api/wallet/balances`, `/api/wallet/faucet` | `npm run verify-live-wallet-transport` · `npm run verify-local-wallet` |
| [13.1.0 — Configurable Multi-Wallet Signing Across Local, Desktop & Remote Lobby (`AO-13B`)](sprint-13.1.0.md) | `SigningProviderPreference` (`auto` \| `embedded-wallet` \| `passkey` \| `chrome-wallet` \| `walletconnect`), unified in-app confirmation modal across Requests / Sandbox / Loop / x402, automatic Chrome fallback when no local wallet is configured, Remote Lobby Chrome/Passkey default | `npm run verify-in-app-signing` · `npm run verify-decision-hooks` · `npm run verify-panel-live` |
| [13.2.0 — OS Keychain Auto-Unlock, WalletConnect v2 QR & Multi-Account (`AO-13C`)](sprint-13.2.0.md) | Desktop OS Keychain seal/unseal wiring in `identity-wallet.js`, optional WalletConnect v2 QR pairing (`AGENT_OS_WALLETCONNECT_PROJECT_ID`), multi-account switcher & CCD/PLT receive/send confirmation modal | `npm run verify-wallet-pairing` · `npm run verify-desktop-shell` · dual-OS `rust-check` |
| [13.3.0 — Verifier-Gated Task Completion, Recomputed Mandate Gate & Typed Refusal Ledger (`AO-13D`)](sprint-13.3.0.md) | `TaskVerifierContract` + `VerificationVerdict`, review-gated Skill Studio `verifier.json`, recomputed live `AgentDelegationGrant` + workspace/room gate per tool/MCP/spend action, typed `capability_refused` & `verification_verdict` rows in SQLite WAL & `.agent-os-audit.json` | `npm run verify-verifier-gate` · `npm run verify-audit-bundle` · `npm run verify-signed-execution` |
| [13.4.0 — Desktop Verified Auto-Updater, First-Run Welcome Wizard, Explore Demo & Setup Blueprints (`AO-13E`)](sprint-13.4.0.md) | Ed25519-verified in-app update checker (`latest.json`), First-Run Welcome Wizard (AI Brain + Identity + Starter Team), zero-account read-only Explore Demo Mode, secret-free `.agent-os-setup.json` Import/Export Blueprints | `npm run verify-setup-blueprints` · `npm run verify-desktop-packaging` · `npm run verify-ui` |
| [13.5.0 — Phase 13 E2E Gate, Live Testnet Smoke Suite, npm OIDC & `v2.1.0` Release (`AO-13F`)](sprint-13.5.0.md) | `verify-phase13-e2e` (in `verify-all`), opt-in `verify-testnet-live`, npm OIDC Trusted Publishing in `publish-sdk.yml`, 84th bundled skill (`live-wallet-and-verifier-gated-execution`), specialist agent upgrades, docs/website sync → `v2.1.0` | `npm run verify-phase13-e2e` · `npm run verify-sdk-packages` · `npm run verify-all` · `npm run verify-launch` |
