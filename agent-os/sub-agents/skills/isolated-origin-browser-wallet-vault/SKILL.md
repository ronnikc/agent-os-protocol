Title: Isolated-Origin Browser Dedicated Self-Custody Wallet Vault
Keywords: isolated-wallet-origin, webcrypto-aes-gcm-vault, twenty-four-word-recovery, authenticated-vault-metadata, coop-csp-zero-cdn, dedicated-self-custody-payer, onchain-pop-one-of-one, expiring-signing-grant, broadcast-relay-subdomains, return-of-funds-sweep
Agents: isolated-browser-wallet-signer-engineer, wallet-security-architect, personal-agent-commerce-engineer, infrastructure
When to use: Build, harden, or deploy the isolated-origin dedicated self-custody web wallet (wallet.agent-os-protocol.com), WebCrypto AES-256-GCM vault, expiring scoped signing grants, and Return of Funds.
Version: 1.0.0
Last updated: 2026-12-17

# Isolated-Origin Browser Dedicated Self-Custody Wallet Vault

## Overview

Design, verify, and deploy Agent OS Protocol's website-only Dedicated Self-Custody Payer (`apps/wallet-signer/`, `scripts/build-wallet-signer-bundle.mjs`, `deploy/apache-wallet-signer.conf`, `deploy/ecosystem.wallet.config.cjs`), isolating dedicated payer keys onto a separate origin (`wallet.agent-os-protocol.com`) with zero third-party CDNs, strict CSP + COOP, authenticated WebCrypto AES-256-GCM vaults, mandatory expiring scoped signing grants, and finalized Return of Funds.

## Workflow

1. **Enforce Isolated-Origin & Zero-CDN Runtime Hygiene:**
   - Bundle all Concordium crypto/SDK dependencies locally via `scripts/build-wallet-signer-bundle.mjs` so zero external scripts or CDNs load on `wallet.agent-os-protocol.com`.
   - Serve strict `Content-Security-Policy` (`default-src 'none'; script-src 'self'`), `Cross-Origin-Opener-Policy`, and exact caller-origin validation on every popup/bridge request.
2. **Harden WebCrypto AES-256-GCM Vault & On-Chain 1/1 Binding:**
   - Authenticate vault metadata under the AES-256-GCM key so tampered metadata is rejected fail-closed; enforce the 24-word recovery quiz, storage-eviction restore, and safe post-import backup.
   - Verify on-chain 1/1 key Proof-of-Possession before activating a dedicated payer, rejecting 29-byte owner aliases, multisig accounts, and offline/unverified bindings.
3. **Require Expiring Scoped Grants, Lost-Response Resume & Finalized Return of Funds:**
   - Refuse every signing request lacking an active, unexpired scoped grant (`GRANT_REQUIRED`) or exceeding the grant's exact atomic cap; validate replay nonces and IP/callback URLs strictly.
   - Resume safely if `/submit` or `/txhash` network responses drop (reconciling via `/resolve-expired-absent` when absent on-chain after expiry) and support full finalized Return of Funds back to the owner's account.
4. **Enforce Subdomain Infrastructure in Release CI:**
   - Maintain `deploy/apache-wallet-signer.conf` and `deploy/ecosystem.wallet.config.cjs`, and ensure `.github/workflows/deploy.yml` fails closed on release tags (`v*`) or `REQUIRE_WALLET_DEPLOY=1` if wallet-signer deploy secrets are missing.

## Quality Gate

- `npx tsx agent-os/scripts/verify-pr-d2-isolated-wallet-signer.ts` (`D2-01`–`D2-06`) passes 100% cleanly
- Vault metadata tampering, 29-byte alias binding, multisig binding, expired grants, and unauthorized origins all fail closed
- Two-profile backup/restore and Return of Funds execute cleanly with zero private-key leakage to the main origin

## Chain Metadata

```yaml
slug: isolated-origin-browser-wallet-vault
stage: S2
suggested_next:
  - authoritative-spend-control-and-order-engine
  - deployment-verification
```
