# Phase 33 — Seamless Concordium Agent Wallets & WalletConnect CAIP-397 (CWP) Integration (`AO-33A` – `AO-33F`)

Phase 33 turns Agent OS Protocol into the **first CAIP-397 (CLI Wallet Protocol) + WalletConnect + Concordium Verified Agent Identity Wallet** — replacing manual key/env-var/stdin ceremonies with a 1-click/QR-scan flow that mints a Concordium Agent ID (DID), locks spending caps & seller allowlists to that specific agent, bridges 700+ multi-chain wallets via WalletConnect's new Agent SDK, and exposes Agent OS itself as a CAIP-397 provider (`wallet-agent-os`) and non-custodial Wallet MCP server.

## Strategic Goal & Security Invariants

1. **Zero Raw Keys in Agent Prompts or `.env`:** Human owners connect once via Concordium Mobile/Browser/Passkey Vault (plus optional EVM/Solana WalletConnect pairing). Agents receive only a cryptographically scoped, agent-locked `sessionId` and never touch owner private keys.
2. **Accountable Human-to-Agent Binding:** Every locked agent wallet traces back to a verified Concordium Human Base ID (`did:ccd:<net>:<owner>`) -> minted Concordium Agent ID (`did:ccd:<net>:agent:...`) -> scoped CAIP-397 session + `AgentDelegationGrant` + Open Protocol v1.2 `DelegationChain`.
3. **Fail-Closed Cross-Agent Isolation:** Every spend request validates `callerAgentDid === session.agentDid` and enforces per-tx cap, daily cap (UTC rollover), recipient/seller allowlist, call limit, expiry TTL, and `VOICE_CANNOT_SIGN`.
4. **Two-Tier Spend Governance:**
   - `amount <= autoApproveMax` & allowed seller -> executes autonomously under the locked session and emits a signed `DecisionReceipt`.
   - `amount > autoApproveMax` (or unlisted seller) -> pauses in a 5-minute expiring approval queue requiring explicit human confirmation via Concordium Wallet, Passkey, or WalletConnect mobile approval.
5. **Bidirectional CAIP-397 Interoperability:**
   - **Consumer:** Agent OS discovers and routes EVM/Solana signing through `wallet-walletconnect` (700+ wallets) or `wallet-companion` *behind* Agent OS policy gates, spend caps, Concordium buyer ZKP proofs, and `DecisionReceipt`s.
   - **Provider (`wallet-agent-os`):** External AI tools (Claude Code, Cursor, OpenClaw, WalletConnect `wallet` CLI, `x402-browser-proxy`) discover `wallet-agent-os` on `PATH` via CAIP-397 and automatically inherit Concordium Agent DIDs, hard spending limits, human escalation, and signed audit trails.

## Workstreams

| Sprint | Module / Surface | Deliverables |
| --- | --- | --- |
| **AO-33A** | `packages/local-wallet/src/cwp-protocol.ts` | Zero-dependency **CAIP-397 (CWP)** core: standard exit codes (`0..6`), cross-platform (Windows + POSIX) `wallet-*` discovery (`~/.config/wallet/config.json`), governed `executeCwpOperation` client, and fail-closed `AgentWalletSessionStore` enforcing `value-limit`, `daily-limit`, `recipient-allowlist`, `call-limit`, `expiry`, `agentDid` lock, and atomic usage tracking. |
| **AO-33B** | `packages/local-wallet/src/walletconnect-bridge.ts` & `packages/concordium-commerce/src/cwp-x402-signer.ts` | Upgrade `WalletConnectPairingBridge` with multi-chain CAIP-2 support (`ccd:mainnet`, `ccd:testnet`, `eip155:*`, `solana:*`) and CWP provider routing (`wallet-walletconnect`, `wallet-companion`); add `createGovernedCwpX402Signer` so x402 payments on EVM/Solana route through WalletConnect wallets while still enforcing Agent OS spend caps, Concordium buyer proofs, and `DecisionReceipt`s. |
| **AO-33C** | `packages/local-wallet/src/agent-wallet-lock.ts` & `agent-os/scripts/panel-routes/wallet-vault-routes.ts` | Atomic **1-Click "Mint Agent ID (DID) & Lock Wallet"** ceremony: mints Concordium Agent ID + creates agent-locked CAIP-397 session + emits `DelegationChain` & optional Concordium `setAgentWallet` (`[10082, 0]`) binding payload in one confirmation; adds `/api/wallet/agents/lock`, `/api/wallet/agents/sessions`, `/api/wallet/agents/spend`, `/api/wallet/agents/approvals`, `/api/wallet/agents/revoke`, `/api/wallet/agents/drain`, and `/api/wallet/cwp/providers`. |
| **AO-33D** | `packages/local-wallet/src/cwp-bin.ts`, `bin/wallet-agent-os.mjs`, & `packages/local-wallet/src/wallet-mcp-server.ts` | Ship CAIP-397 `wallet-agent-os` binary (`info`, `accounts`, `sign-message`, `sign-typed-data`, `sign-transaction`, `send-transaction`, `grant-session`, `revoke-session`, `get-session`, `balance`, `history`, `drain`) + non-custodial `AgentWalletMcpServer` exposing `wallet_status`, `wallet_list_providers`, `wallet_lock_agent`, `wallet_propose_spend`, `wallet_approve_spend`, `wallet_revoke_session` with strict 5-minute expiring plans and `VOICE_CANNOT_SIGN`. |
| **AO-33E** | Panel & Companion UI (`agent-os/scripts/panel-ui/` / `apps/lobby-web/`) | Seamless 3-step **Agent Wallet Wizard** ("1. Connect Human ID & Wallet -> 2. Mint Agent ID & Set Caps -> 3. Live Spend Meter, Approval Queue & 1-Click Revoke/Drain") showing Concordium + WalletConnect CWP providers side-by-side. |
| **AO-33F** | `agent-os/scripts/verify-phase33-agent-wallet.ts`, Skills & Docs | Comprehensive deterministic gate wired into `npm run verify-phase33-agent-wallet` and `npm run verify-all` covering: CAIP-397 mock provider discovery & execution, `wallet-agent-os` CLI exit codes `0..6`, Concordium Agent ID mint + atomic wallet lock, under-cap auto-spend, over-cap human approval escalation, cross-agent session isolation, instant revoke/drain, Wallet MCP 5-minute plan expiry + `VOICE_CANNOT_SIGN`, and governed CWP x402 signing. |
| **AO-33G** | `packages/local-wallet/src/multi-wallet-registry.ts`, `agent-os-panel/tabs/identity-wallet.js` & `apps/panel/js/agent-wallet-wizard.js` | **1-Click Multi-Wallet Linking & Seamless Panel UX:** Single Concordium Human ID anchors multiple Ethereum/Base/Arbitrum/Optimism + Solana wallets via 1-click browser injection (`window.ethereum`, `window.phantom`/`window.solana` + ownership binding signature), WalletConnect QR, or CAIP-397 CLI; plain-English human-decimal spending presets (`Safe $0`, `Standard $5/tx · $25/day`, `Power $25/tx · $100/day`); multi-rail `boundWallets[]` 1-click Agent Lock + atomic multi-rail `Drain All Rails`; and live Tab 5 (`5. Multi-Wallet & Agent Lock`) inside the Panel Identity & Wallet Drawer. |

## Verification

```bash
npm run build-sdk
npm run verify-phase33-agent-wallet
```
