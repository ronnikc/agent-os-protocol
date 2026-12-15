Title: WalletConnect CAIP-397 & Multi-Chain Agent Wallets
Keywords: walletconnect-caip397, wallet-agent-os, wallet-walletconnect, multichain-agent-wallet, metamask-caip25, wallet-standard-solana, spend-locked-session, async-spend-approval, chat-notification-cannot-sign, wallet-freeze-revoke-drain
Agents: walletconnect-multichain-agent-architect, personal-agent-commerce-engineer, wallet-security-architect, commerce-payments
When to use: Connect WalletConnect CAIP-397 and multi-chain EVM/Solana/Concordium wallets to an Agent ID with spend locks, 5-minute async approval, and freeze/revoke/drain controls.
Version: 1.0.0
Last updated: 2026-12-15

# WalletConnect CAIP-397 & Multi-Chain Agent Wallets

## Overview

Connect WalletConnect CAIP-397 providers (`wallet-agent-os` and `wallet-walletconnect`) plus browser-injected Concordium, multi-network EVM (MetaMask/Rabby/Coinbase across Ethereum, Base, BNB Smart Chain, Polygon, Arbitrum, Optimism), and Wallet Standard Solana wallets to a single Concordium-anchored Agent ID with fail-closed spending caps and 5-minute async human approval.

## Workflow

1. **Bind Multi-Chain Wallets to the Concordium Owner DID:** Connect the primary Concordium Mainnet account (`ccd:mainnet`), then attach any number of EVM networks (`eip155:*`) and Solana accounts (`solana:*`) via `personal_sign` / `solana:signMessage` ownership attestations. Never overwrite previously linked EVM networks on `chainChanged`; append distinct `(chain, address)` rails.
2. **Discover CAIP-397 Providers:** Resolve `wallet-agent-os` (local Agent OS CWP binary) and `wallet-walletconnect` (700+ wallets via WalletConnect CAIP-397) through `apps/panel/js/agent-wallet-wizard.js` and `packages/concordium-commerce/src/cwp-x402-signer.ts`.
3. **Lock Spend Caps & Auto-Approve Thresholds:** Mint or bind the Agent DID and configure `maxPerPaymentUsd`, `maxPerDayUsd` (UTC reset), `autoApproveMaxUsd`, and optional `allowedSellers` via `AgentWalletLock`.
4. **Enforce Async Approval & Kill-Switch:** Under-cap spends emit signed autonomous `DecisionReceipt`s; mid-cap or new-merchant spends pause for 5-minute human approval with read-only chat alerts (`CHAT_NOTIFICATION_CANNOT_SIGN`); over-cap spends fail closed (`OVER_PAYMENT_LIMIT`, `OVER_DAY_LIMIT`, `READ_ONLY_AGENT`). Support 1-click `freeze`, `revoke`, and `drain`.

## Quality Gate

- `npm run verify-phase33-agent-wallet` passes cleanly
- Zero private keys or seeds are transmitted to Agent OS servers or embedded in runners
- Multi-network EVM binding preserves all previously bound chains when switching networks in MetaMask
- Webhook notifications never carry signing authority (`CHAT_NOTIFICATION_CANNOT_SIGN` enforced)

## Chain Metadata

```yaml
slug: walletconnect-caip397-and-multichain-agent-wallets
stage: S2
suggested_next:
  - personal-agent-launcher-and-5-tool-commerce
  - verifiable-decision-receipts
```
