# Isolated Dedicated Self-Custody Web Wallet Infrastructure (`wallet.agent-os-protocol.com`)

This guide covers the complete VPS, DNS, TLS, Apache, PM2, CI/CD, read-only asset verification, and safe two-profile recovery setup for the isolated browser self-custody signing origin (`apps/wallet-signer/`).

## Why Origin Isolation Matters

Serving the dedicated agent wallet from its own subdomain (`https://wallet.agent-os-protocol.com`) guarantees browser Same-Origin Policy isolation:
- IndexedDB encrypted key storage (`agent_os_isolated_wallet_db`) is strictly inaccessible to `agent-os-protocol.com`, `lobby.agent-os-protocol.com`, AI model outputs, and storefront scripts.
- Strict CSP (`script-src 'self' 'wasm-unsafe-eval'`, `frame-ancestors 'none'`, explicit Concordium proxy/lobby/IP `connect-src`) eliminates third-party CDNs, analytics, and clickjacking while preserving the cross-origin `window.opener` handshake with `https://agent-os-protocol.com`.
- All Concordium & BIP-39 cryptography is bundled locally at build time via `npm run build-wallet-signer` into `apps/wallet-signer/public/vendor/concordium-wallet-sdk.mjs`.

---

## 1. DNS Provisioning

Add `A` (and matching `AAAA` if IPv6 is enabled on the VPS) DNS records pointing to the VPS IP:

```text
Type: A
Name: wallet
Value: <YOUR_VPS_IPV4>
TTL: 300
```

Verify both IPv4 and IPv6 resolution:

```bash
dig +short A wallet.agent-os-protocol.com
dig +short AAAA wallet.agent-os-protocol.com
```

---

## 2. Isolated OS User, Reviewed Checkout & Boot Persistence

Create a dedicated deploy user (`wallet-signer`) separate from the storefront (`website`) and lobby (`lobby`) users. Ensure Node **22.19+** and `pm2` are installed for `wallet-signer`, check out a reviewed full commit SHA, build the self-hosted SDK bundle, record its SHA-256 digest, export `AGENT_OS_REVISION`, and configure `pm2 startup`:

```bash
sudo adduser --disabled-password --gecos "Agent OS Wallet Signer" wallet-signer
sudo -iu wallet-signer bash -lc '
  set -euo pipefail
  git clone https://github.com/ronnikc/agent-os-protocol.git ~/agent-os-wallet
  cd ~/agent-os-wallet
  npm ci
  npm run build-wallet-signer
  EXPECTED_SHA=$(git rev-parse HEAD)
  EXPECTED_SDK_SHA256=$(sha256sum apps/wallet-signer/public/vendor/concordium-wallet-sdk.mjs | awk "{print \$1}")
  echo "Reviewed SHA: $EXPECTED_SHA"
  echo "SDK Bundle SHA-256: $EXPECTED_SDK_SHA256"
  AGENT_OS_REVISION="$EXPECTED_SHA" pm2 startOrReload deploy/ecosystem.config.cjs --only wallet-signer --update-env
  pm2 save
'
# Enable boot persistence for wallet-signer:
# sudo -iu wallet-signer pm2 startup
curl -fsS http://127.0.0.1:4803/health
```

---

## 3. Apache 2.4 Bootstrap (Challenge-Only Port 80 Before Enabling TLS VHost)

> **Important:** NEVER proxy the wallet application over plain HTTP during bootstrap, and do NOT enable `deploy/apache-wallet-signer.conf` before `/etc/letsencrypt/live/wallet.agent-os-protocol.com/*` exists.

1. Enable required modules and write a **challenge-only** port-80 bootstrap vhost serving ONLY `/.well-known/acme-challenge/`:

```bash
sudo a2enmod proxy proxy_http headers ssl rewrite
sudo tee /etc/apache2/sites-available/wallet.agent-os-protocol.com.conf >/dev/null <<'EOF'
<VirtualHost *:80>
    ServerName wallet.agent-os-protocol.com
    DocumentRoot /var/www/html
    <Location />
        Require all denied
    </Location>
    <Location /.well-known/acme-challenge/>
        Require all granted
    </Location>
</VirtualHost>
EOF
sudo a2ensite wallet.agent-os-protocol.com.conf
sudo apache2ctl configtest && sudo systemctl reload apache2
```

2. Issue the Let's Encrypt certificate:

```bash
sudo certbot certonly --webroot -w /var/www/html -d wallet.agent-os-protocol.com
```

3. Install the hardened TLS vhost (`deploy/apache-wallet-signer.conf`, which keeps `/.well-known/acme-challenge/` exempt from HTTPS redirect so automatic renewals succeed without downtime), reload Apache, and test renewal dry-run:

```bash
sudo cp deploy/apache-wallet-signer.conf /etc/apache2/sites-available/wallet.agent-os-protocol.com.conf
sudo apache2ctl configtest && sudo systemctl reload apache2
sudo certbot renew --cert-name wallet.agent-os-protocol.com --dry-run
```

---

## 4. Read-Only Public Revision, Header & SDK Digest Verification

Run on Node **22.19+** supplying `EXPECTED_SHA` and `EXPECTED_SDK_SHA256` from your reviewed build record (independently of the public server):

```bash
EXPECTED_SHA="<REVIEWED_40_CHAR_COMMIT_SHA>" \
EXPECTED_SDK_SHA256="<REVIEWED_64_CHAR_SDK_SHA256>" \
node --input-type=module <<'CHECK'
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const base = 'https://wallet.agent-os-protocol.com';
const { EXPECTED_SHA: sha, EXPECTED_SDK_SHA256: hash } = process.env;
assert.match(sha ?? '', /^[a-f0-9]{40}$/);
assert.match(hash ?? '', /^[a-f0-9]{64}$/);
async function read(path, type) {
  const r = await fetch(base + path, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  assert.equal(r.status, 200, path);
  assert.equal(r.headers.get('content-type')?.split(';')[0], type, path);
  const bytes = Buffer.from(await r.arrayBuffer());
  assert.ok(bytes.length, path);
  return bytes;
}
const h = JSON.parse(await read('/health', 'application/json'));
assert.equal(h.ok, true);
assert.equal(h.service, 'agent-os-wallet-signer');
assert.equal(h.revision, sha);
const cfg = JSON.parse(await read('/config.json', 'application/json'));
assert.equal(cfg.lobbyOrigin, 'https://lobby.agent-os-protocol.com');
assert.ok(cfg.allowedLauncherOrigins.includes('https://agent-os-protocol.com'));
await read('/', 'text/html');
for (const p of ['/app.js', '/wallet-core.js']) await read(p, 'text/javascript');
const sdk = await read('/vendor/concordium-wallet-sdk.mjs', 'text/javascript');
assert.equal(createHash('sha256').update(sdk).digest('hex'), hash);
console.log('Wallet revision, routes and SDK digest verified');
CHECK
```

---

## 5. Isolated GitHub Actions Deployment Secrets & Release Preflight

Install a dedicated SSH deploy key strictly for `wallet-signer` (NEVER reuse the website or lobby SSH identity, and NEVER store wallet or treasury keys in GitHub):
- `SSH_USER_WALLET`: `wallet-signer`
- `SSH_PATH_WALLET`: `/home/wallet-signer/agent-os-wallet`
- `SSH_PRIVATE_KEY_WALLET`: dedicated SSH deploy private key for `wallet-signer`

Once provisioned, set repository variable `REQUIRE_WALLET_DEPLOY=1`. `.github/workflows/deploy.yml` preflights wallet deployment secrets BEFORE touching website or lobby, and any skipped wallet deployment on release tags (`v*`) or `REQUIRE_WALLET_DEPLOY=1` fails release verification (`exit 1`).

---

## 6. Safe Two-Profile Recovery & Mainnet Acceptance Sequence

> **Protect existing funds:** NEVER clear site data on the only browser profile holding a funded wallet, NEVER enter your main owner wallet key/seed into the dedicated wallet, and NEVER paste seeds, raw keys, backup files, callback URLs, or private delivery tokens into chat, logs, or support tickets.

1. **Profile A Setup From `/launch/`:** Start at `https://agent-os-protocol.com/launch/`, connect your Concordium Owner Wallet in Step 1, choose **My Dedicated Wallet** in Step 2, and click **Create Agent Wallet (Isolated Signer)**. Confirm the isolated wallet banner shows `✓ Verified Launcher Origin: https://agent-os-protocol.com` and the expected network.
2. **Account Finalization & Fresh Post-Finalization Backup:**
   - *New generated account:* Complete the 24-word backup quiz, Concordium Identity Provider verification, and **Deploy Finalized On-Chain Account** until confirmed finalized on-chain. Then click **Download Encrypted Backup** from Step 4 (after finalization so the `.aos-vault.json` captures the confirmed account & identity).
   - *Imported separate 1/1 account:* Verify on-chain 1/1 credentials (distinct from owner and all 29-byte aliases), download the mandatory **fresh post-import** `.aos-vault.json`, and re-select that downloaded file from disk to verify it decrypts to the exact same dedicated account.
3. **Two-Way Pairing Proof:** Click **Confirm & Send Verified Payer Proof to /launch/** and confirm BOTH `/launch/` reports `✓ On-chain verified 1/1 dedicated payer` AND the isolated wallet receives the two-way acknowledgement (`✓ Two-way pairing verified & acknowledged`).
4. **Safe Profile B Recovery (Before Funding):**
   - Keep Profile A completely untouched!
   - Open a clean **Profile B**, start from `https://agent-os-protocol.com/launch/`, connect the same owner wallet, and open the isolated signer from `/launch/`.
   - Load the `.aos-vault.json` file directly via the **file picker** (avoiding clipboard copy) + passphrase, verify the exact network, owner, dedicated address, and public key restore cleanly, and confirm the fresh two-way proof succeeds in `/launch/`.
   - Test **Clear Site Data** ONLY on disposable Profile B and confirm clean re-restoration.
5. **Phrase Recovery Check (Generated Accounts Only):** For generated HD accounts, test 24-word recovery separately (confirming the actual Identity Provider & derivation indices recover the original account; imported raw keys require their matching `.aos-vault.json` encrypted backup).
6. **Spend Control, Autonomous Purchase, Lock/Reconnect & Finalized Return:**
   - In Profile A, sign your own owner-defined Spend Control limits (blank/0 defaults; explicit Unlimited if chosen).
   - Click **Lock Wallet (Go Offline)** and confirm `/launch/` pauses with **Wallet offline** + **Connect / Reconnect My Agent Wallet** and NEVER switches custody automatically.
   - Reconnect, fund your chosen CCD amount, run one autonomous purchase in Step 4, verify one finalized transfer + private PNG deliverable + receipt, then run **Quote Fee, Broadcast & Return CCD to Owner** (verifying the pinned owner, return amount, live fee, and net remainder confirmation prompt before broadcast) and confirm finalized return on-chain.
