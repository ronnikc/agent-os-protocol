# Isolated Dedicated Self-Custody Web Wallet Infrastructure (`wallet.agent-os-protocol.com`)

This guide covers the complete VPS, DNS, TLS, Apache, PM2, CI/CD, and recovery setup for the isolated browser self-custody signing origin (`apps/wallet-signer/`) required by **PR D2**.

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

## 3. Apache 2.4 VHost & Let's Encrypt TLS

```bash
sudo a2enmod proxy proxy_http headers ssl rewrite
sudo cp deploy/apache-wallet-signer.conf /etc/apache2/sites-available/wallet.agent-os-protocol.com.conf
sudo a2ensite wallet.agent-os-protocol.com.conf
sudo certbot --apache -d wallet.agent-os-protocol.com
sudo apache2ctl configtest && sudo systemctl reload apache2
```

Verify TLS + strict security headers:

```bash
curl -fsSI https://wallet.agent-os-protocol.com/health
# Confirm:
#   HTTP/2 200
#   strict-transport-security: max-age=63072000; includeSubDomains; preload
#   x-frame-options: DENY
#   content-security-policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; ...
```

---

## 4. Isolated GitHub Actions Deployment Secrets

Add these three repository secrets to activate automatic isolated deployment in `.github/workflows/deploy.yml`:
- `SSH_USER_WALLET`: `wallet-signer`
- `SSH_PATH_WALLET`: `/home/wallet-signer/agent-os-wallet`
- `SSH_PRIVATE_KEY_WALLET`: dedicated SSH deploy private key for `wallet-signer`

---

## 5. Browser Storage Eviction & Recovery Acceptance Checklist

1. Open `https://agent-os-protocol.com/launch/` → Step 2 → choose **My Dedicated Wallet** → click **Create Agent Wallet (Isolated Web Signer)**.
2. Create a 12+ character passphrase, verify the 3-word recovery quiz, and download the encrypted `.aos-vault.json` backup.
3. Confirm a finalized dedicated Concordium account (must differ from the owner account and all 29-byte aliases).
4. **Simulate storage eviction:** Open DevTools on `https://wallet.agent-os-protocol.com` → Application → Clear Site Data (wiping IndexedDB completely).
5. Reload `https://wallet.agent-os-protocol.com`, click **Restore from Backup File / 24 Words**, paste the `.aos-vault.json` backup (or 24 words) + passphrase, and confirm the exact dedicated payer address and signing capability restore cleanly.
6. Click **Lock Wallet (Go Offline)** and confirm `/launch/` displays **Wallet offline** with **Reconnect Wallet** and refuses new signatures until unlocked again.
7. Execute **Return Unused CCD to Owner** and verify funds return strictly to the verified owner account.
