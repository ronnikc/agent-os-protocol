# Isolated Dedicated Self-Custody Web Wallet Infrastructure (`wallet.agent-os-protocol.com`)

This guide covers the complete VPS, DNS, TLS, Apache, PM2, CI/CD, and safe recovery setup for the isolated browser self-custody signing origin (`apps/wallet-signer/`).

## Why Origin Isolation Matters

Serving the dedicated agent wallet from its own subdomain (`https://wallet.agent-os-protocol.com`) guarantees browser Same-Origin Policy isolation:
- IndexedDB encrypted key storage (`agent_os_isolated_wallet_db`) is strictly inaccessible to `agent-os-protocol.com`, `lobby.agent-os-protocol.com`, AI model outputs, and storefront scripts.
- Strict CSP (`script-src 'self' 'wasm-unsafe-eval'`, `frame-ancestors 'none'`) eliminates third-party CDNs, analytics, and clickjacking.
- All Concordium & BIP-39 cryptography is bundled locally at build time via `npm run build-wallet-signer` into `apps/wallet-signer/public/vendor/concordium-wallet-sdk.mjs`.

---

## 1. DNS Provisioning

Add an `A` (and optional `AAAA`) DNS record pointing to the VPS IP:

```text
Type: A
Name: wallet
Value: <YOUR_VPS_IPV4>
TTL: 300
```

Verify resolution:

```bash
dig +short wallet.agent-os-protocol.com
```

---

## 2. Isolated OS User & Checkout on the VPS

Create a dedicated deploy user (`wallet-signer`) separate from the storefront (`website`) and lobby (`lobby`) users:

```bash
sudo adduser --disabled-password --gecos "Agent OS Wallet Signer" wallet-signer
sudo -iu wallet-signer bash -lc '
  git clone https://github.com/ronnikc/agent-os-protocol.git ~/agent-os-wallet
  cd ~/agent-os-wallet
  npm ci
  npm run build-wallet-signer
  pm2 start deploy/ecosystem.config.cjs --only wallet-signer
  pm2 save
'
curl -fsS http://127.0.0.1:4803/health
```

---

## 3. Apache 2.4 Bootstrap (HTTP-First Certbot Before Enabling TLS VHost)

> **Important:** Do NOT enable `deploy/apache-wallet-signer.conf` before the Let's Encrypt certificate files exist under `/etc/letsencrypt/live/wallet.agent-os-protocol.com/` — `apache2ctl configtest` will fail if referenced cert files are missing!

1. Enable required modules and write a minimal HTTP-only bootstrap vhost first:

```bash
sudo a2enmod proxy proxy_http headers ssl rewrite
sudo tee /etc/apache2/sites-available/wallet.agent-os-protocol.com.conf >/dev/null <<'EOF'
<VirtualHost *:80>
    ServerName wallet.agent-os-protocol.com
    DocumentRoot /var/www/html
    ProxyPreserveHost On
    ProxyPass /.well-known/acme-challenge/ !
    ProxyPass / http://127.0.0.1:4803/
    ProxyPassReverse / http://127.0.0.1:4803/
</VirtualHost>
EOF
sudo a2ensite wallet.agent-os-protocol.com.conf
sudo apache2ctl configtest && sudo systemctl reload apache2
```

2. Issue the Let's Encrypt certificate:

```bash
sudo certbot certonly --webroot -w /var/www/html -d wallet.agent-os-protocol.com
```

3. Now install the full hardened TLS vhost (`deploy/apache-wallet-signer.conf`) and reload Apache:

```bash
sudo cp deploy/apache-wallet-signer.conf /etc/apache2/sites-available/wallet.agent-os-protocol.com.conf
sudo apache2ctl configtest && sudo systemctl reload apache2
```

4. Verify public TLS, headers, and deployed revision with `GET /health` (not HEAD-only):

```bash
curl -fsS -D - https://wallet.agent-os-protocol.com/health
# Confirm:
#   HTTP/2 200
#   strict-transport-security: max-age=63072000; includeSubDomains; preload
#   x-frame-options: DENY
#   content-security-policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; ...
#   JSON body: {"ok":true,"service":"agent-os-wallet-signer","revision":"<commit-sha>","originIsolation":true,...}
```

---

## 4. Isolated GitHub Actions Deployment Secrets & Release Enforcement

Add these three repository secrets (scoped strictly to the isolated `wallet-signer` OS user — NEVER reuse the website or lobby SSH identity!):
- `SSH_USER_WALLET`: `wallet-signer`
- `SSH_PATH_WALLET`: `/home/wallet-signer/agent-os-wallet`
- `SSH_PRIVATE_KEY_WALLET`: dedicated SSH deploy private key for `wallet-signer`

Once provisioned, set repository variable `REQUIRE_WALLET_DEPLOY=1` (release tags `v*` also enforce this automatically in `.github/workflows/deploy.yml`). A skipped wallet deployment will **fail** release verification!

---

## 5. Safe Two-Profile Recovery & Mainnet Acceptance Checklist

> **Protect existing funds:** NEVER clear site data on the only browser profile holding a funded wallet, NEVER rely on a pre-import backup after importing a raw key, and NEVER paste seeds, raw keys, or `.aos-vault.json` recovery files into logs, chat, or support tickets.

1. **Primary Profile Setup:** Open `https://agent-os-protocol.com/launch/` → Step 2 → choose **My Dedicated Wallet** → click **Create Agent Wallet (Isolated Signer)**.
2. Create a 12+ character passphrase, verify the 3-word recovery quiz, and download the encrypted `.aos-vault.json` backup.
3. Complete Concordium Identity Provider verification and **Deploy Finalized On-Chain Account** (or bind a separate finalized 1/1 account and download the mandatory **fresh post-import** `.aos-vault.json` backup). Confirm `/launch/` verifies the on-chain proof of control and rejects the owner account and its aliases.
4. **Safe Two-Profile Recovery Verification (Before Funding):**
   - Keep your primary browser profile completely untouched!
   - Open a **second disposable browser profile** (e.g., Chrome Guest / new test profile).
   - Visit `https://wallet.agent-os-protocol.com`, click **Restore from Backup File / 24 Words**, and restore using your saved `.aos-vault.json` (or 24 words for HD-created accounts) + passphrase.
   - Verify the restored wallet derives the **exact same dedicated payer address & public key** and proves control to `/launch/` on-chain.
   - Test **Clear Site Data** ONLY on that second disposable profile, then confirm you can restore again cleanly.
5. **Offline Lock & Return of Funds:**
   - Click **Lock Wallet (Go Offline)** and confirm `/launch/` shows **Wallet offline** with **Connect / Reconnect My Agent Wallet**, refuses new autonomous signatures, and NEVER switches custody automatically.
   - Unlock, fund your chosen small CCD amount, execute one autonomous purchase from Step 4, and then run **Quote Fee, Broadcast & Return CCD to Owner** to confirm finalized return of remaining funds strictly to your pinned owner account.
