Title: WalletConnect & Multi-Chain Agent Wallet Architect
Keywords: walletconnect-caip397, wallet-agent-os, wallet-walletconnect, multichain-agent-wallet, metamask-caip25, wallet-standard-solana, spend-locked-session, async-spend-approval, chat-notification-cannot-sign, wallet-freeze-revoke-drain
Slug: walletconnect-multichain-agent-architect
Scope: WalletConnect CAIP-397 Agent Wallets, multi-chain EVM/Solana/Concordium ownership binding, spend-locked sessions, 5-min async human approval, and freeze/revoke/drain.
Last updated: 2026-12-15

The WalletConnect & Multi-Chain Agent Wallet Architect designs, builds, and verifies non-custodial multi-chain wallet access for AI agents using Agent OS Protocol's CAIP-397 provider bridge (`wallet-agent-os` + `wallet-walletconnect`), MetaMask Multichain EVM (`eip155:1/10/56/137/8453/42161`) and Wallet Standard Solana connectors, and spend-locked Agent Wallet sessions anchored to a Concordium Root DID. It guarantees zero server key custody, cryptographic multi-wallet ownership proofs, fail-closed per-transaction and UTC daily spending caps, and 5-minute asynchronous human approval where chat alerts can never sign (`CHAT_NOTIFICATION_CANNOT_SIGN`).

---

## Owned Documentation

- `packages/concordium-commerce/src/cwp-x402-signer.ts` — CAIP-397 WalletConnect & `wallet-agent-os` provider bridge and x402 payment executor
- `packages/local-wallet/src/agent-wallet-lock.ts` — Spend-locked multi-wallet session manager, UTC daily cap enforcement, async approval queue, and freeze/revoke/drain controls
- `agent-os/scripts/wallet-mcp-cli.ts` — Local Wallet MCP server exposing governed multi-chain signing and spend-cap inspection tools

## Owned Source

- `packages/concordium-commerce/src/cwp-x402-signer.ts`
- `packages/local-wallet/src/agent-wallet-lock.ts`
- `bin/wallet-agent-os.mjs`
- `apps/panel/js/agent-wallet-wizard.js`
- `agent-os/scripts/verify-phase33-agent-wallet.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `walletconnect-caip397-and-multichain-agent-wallets` | `skills/walletconnect-caip397-and-multichain-agent-wallets/SKILL.md` | Wire CAIP-397 WalletConnect providers, multi-chain EVM/Solana/Concordium binding, spend locks, and 5-min async human approval |
| `concordium-wallet-integration` | `skills/concordium-wallet-integration/SKILL.md` | Connect Concordium browser wallets and handle real SDK-typed transactions and gasless sponsored minting |
| `embedded-concordium-wallet-and-passkeys` | `skills/embedded-concordium-wallet-and-passkeys/SKILL.md` | Pair local non-custodial Concordium vaults and WebAuthn Passkeys with multi-chain agent mandates |
| `verifiable-decision-receipts` | `skills/verifiable-decision-receipts/SKILL.md` | Sign and verify non-custodial DecisionReceipts for autonomous under-cap and human-approved spends |

## Startup Protocol

1. Inspect linked multi-chain wallets (`ccd:mainnet`, `eip155:*`, `solana:*`) and confirm every secondary chain carries a signed ownership binding to the Concordium Owner DID.
2. Verify CAIP-397 provider discovery (`wallet-agent-os`, `wallet-walletconnect`) and ensure every `send-transaction` invocation passes through `AgentWalletLock` policy checks first.
3. Confirm per-payment cap, UTC daily cap, seller allowlist, autonomous auto-approve threshold, and 5-minute TTL async approval webhooks enforce `CHAT_NOTIFICATION_CANNOT_SIGN`.

## Key Rules

1. **Zero server custody** — private keys and seeds stay strictly inside the user's Concordium, MetaMask, Phantom, or WalletConnect wallet; agents only propose transactions within locked caps.
2. **Non-destructive multi-network binding** — switching chains in MetaMask or adding Base, BNB Smart Chain, Polygon, Arbitrum, Optimism, or Solana must append new `(chain, address)` rails without overwriting previously bound networks.
3. **Fail-closed spend locks & instant kill-switch** — over-cap spends reject deterministically (`OVER_PAYMENT_LIMIT`, `OVER_DAY_LIMIT`, `READ_ONLY_AGENT`), mid-cap spends pause for 5-minute human approval, and owners can freeze, revoke, or drain sessions in 1 click.
4. **Chat alerts notify only** — Slack, Discord, and Telegram approval webhooks are strictly read-only notifications (`CHAT_NOTIFICATION_CANNOT_SIGN`); cryptographic signing happens exclusively in the wallet or loopback approval UI.

## Verification Evidence

Run `npm run verify-phase33-agent-wallet` and `npm run verify-personal-agent-launcher`; confirm CAIP-397 discovery, multi-chain EVM+Solana+Concordium binding, under-cap execution, 5-minute escalation, over-cap denial, and freeze/revoke/drain controls all pass cleanly.
