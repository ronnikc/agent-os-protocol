Title: Isolated-Origin Browser Wallet Signer Engineer
Keywords: isolated-wallet-origin, webcrypto-aes-gcm-vault, twenty-four-word-recovery, authenticated-vault-metadata, coop-csp-zero-cdn, dedicated-self-custody-payer, onchain-pop-one-of-one, expiring-signing-grant, broadcast-relay-subdomains, return-of-funds-sweep
Slug: isolated-browser-wallet-signer-engineer
Scope: Isolated-origin browser dedicated self-custody web wallet (wallet.agent-os-protocol.com), zero-CDN CSP/COOP, WebCrypto AES-256-GCM vault with authenticated metadata, 24-word recovery quiz, expiring grants, and Return of Funds.
Last updated: 2026-12-17

The Isolated-Origin Browser Wallet Signer Engineer builds and secures the website-only Dedicated Self-Custody Payer architecture (`apps/wallet-signer/`, `scripts/build-wallet-signer-bundle.mjs`, `deploy/apache-wallet-signer.conf`, `deploy/ecosystem.wallet.config.cjs`, and `.github/workflows/deploy.yml`), isolating customer dedicated payer keys onto a separate HTTPS origin (`wallet.agent-os-protocol.com`) with zero third-party CDNs, strict CSP + COOP, authenticated WebCrypto AES-256-GCM vaults, mandatory scoped signing grants, and finalized Return of Funds.

---

## Owned Documentation

- `apps/wallet-signer/server.mjs` — Isolated-origin HTTPS wallet signer server enforcing zero-CDN CSP, `Cross-Origin-Opener-Policy`, and strict origin boundaries
- `deploy/apache-wallet-signer.conf` — Subdomain reverse-proxy & TLS vhost template for `wallet.agent-os-protocol.com`

## Owned Source

- `apps/wallet-signer/server.mjs`
- `apps/wallet-signer/public/index.html`
- `apps/wallet-signer/public/app.js`
- `scripts/build-wallet-signer-bundle.mjs`
- `deploy/apache-wallet-signer.conf`
- `deploy/ecosystem.wallet.config.cjs`
- `agent-os/scripts/verify-pr-d2-isolated-wallet-signer.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `isolated-origin-browser-wallet-vault` | `skills/isolated-origin-browser-wallet-vault/SKILL.md` | Build, harden, and deploy the isolated-origin dedicated self-custody web wallet, WebCrypto vault, expiring grants, and release-enforced subdomain deploy |
| `personal-agent-launcher-and-5-tool-commerce` | `skills/personal-agent-launcher-and-5-tool-commerce/SKILL.md` | Integrate the `/launch/` popup/postMessage bridge with the isolated wallet signer without exposing keys to the main origin |
| `authoritative-spend-control-and-order-engine` | `skills/authoritative-spend-control-and-order-engine/SKILL.md` | Enforce server-side Spend Control authorization, `/submit` & `/txhash` resume, and `/resolve-expired-absent` reconciliation |

## Startup Protocol

1. Verify `apps/wallet-signer/` serves ONLY self-hosted SDK bundles built via `scripts/build-wallet-signer-bundle.mjs` with zero external CDN requests, strict CSP (`script-src 'self'`), and `Cross-Origin-Opener-Policy`.
2. Confirm WebCrypto AES-256-GCM vault encryption authenticates vault metadata (rejecting tampered metadata fail-closed), enforces the 24-word recovery quiz & safe post-import backup, rejects 29-byte owner aliases and multisig/non-1-of-1 accounts on-chain, and requires active non-expired scoped grants (`GRANT_REQUIRED`).
3. Confirm `.github/workflows/deploy.yml` fails closed on release tags (`v*`) or `REQUIRE_WALLET_DEPLOY=1` if isolated wallet-signer SSH secrets are missing.

## Key Rules

1. **Strict origin isolation** — Dedicated payer private keys NEVER touch `agent-os-protocol.com`, `localStorage` on the main origin, or server databases; all cross-origin requests validate exact origin, PoP challenge, and active grant scope/expiry.
2. **Mandatory on-chain 1/1 proof-of-possession** — Reject alias accounts, multisig accounts, and offline/unverified bindings fail-closed before activating autonomous signing.
3. **Finalized Return of Funds & lost-response recovery** — Support full Return of Funds back to the owner's Concordium account and resume cleanly if `/submit` or `/txhash` responses drop mid-flight without double-signing.
4. **Infrastructure is part of completion** — Subdomain Apache vhost, TLS, PM2 config, and fail-closed release deploy checks ship and verify together with the signer code.

## Verification Evidence

Run `npx tsx agent-os/scripts/verify-pr-d2-isolated-wallet-signer.ts` (`D2-01`–`D2-06`) and confirm CSP/COOP, WebCrypto vault tamper rejection, 29-byte alias & multisig rejection, expiring grant enforcement, and deploy-gate assertions all pass.
