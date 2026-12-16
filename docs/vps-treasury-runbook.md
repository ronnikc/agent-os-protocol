# VPS Isolated Treasury Signer & Payout Worker Runbook (v5.0.0)

This runbook configures the operator-hosted Concordium Mainnet treasury with **strict process, filesystem, and cryptographic separation** between:

1. **`agentos-treasury`** (`agent-os-treasury-signer.service`): Holds the AES-256-GCM encrypted Concordium treasury keystore and listens ONLY on `/run/agent-os-treasury/signer.sock`.
2. **`agentos-payout`** (`agent-os-payout-worker.service`): The **ONLY** OS user in group `agentos-treasury-client` and the **ONLY** process holding the Ed25519 **Payout Authority** private key (`payout_authority_key`). Independently verifies authoritative ledger records, signs single-use payout authorizations, scans finalized deposits automatically, and reconciles in-flight payouts.
3. **`lobby-server` (PM2 / deploy user)**: Has **ZERO** access to `/run/agent-os-treasury/signer.sock`, **ZERO** access to the treasury key, and **ZERO** access to `payout_authority_key`. Reads non-secret host config from `/etc/agent-os-lobby/treasury.env` and the read-only readiness snapshot from `/run/agent-os-payout/readiness.json`.

> **Security rule:** NEVER put signing keys, wallet exports, passphrases, or operator treasury addresses into Git, GitHub Actions secrets, PM2 configs, or logs.

---

## 1. Create Isolated OS Users & Directories (Root)

```bash
sudo groupadd --system agentos-treasury-client
sudo useradd --system --no-create-home --shell /usr/sbin/nologin agentos-treasury
sudo useradd --system --no-create-home --shell /usr/sbin/nologin -G agentos-treasury-client agentos-payout

sudo install -d -o root -g root -m 0755 /opt/agent-os-treasury/releases
sudo install -d -o root -g agentos-treasury -m 0750 /etc/agent-os-treasury
sudo install -d -o root -g agentos-payout -m 0750 /etc/agent-os-payout
sudo install -d -o root -g root -m 0755 /etc/agent-os-lobby
sudo install -d -o root -g root -m 0700 /etc/credstore.encrypted
```

Confirm that neither the PM2 user nor the SSH deploy user is in `agentos-treasury-client`:

```bash
getent group agentos-treasury-client
# Expected: agentos-treasury-client:x:<gid>:agentos-payout
```

---

## 2. Build & Install a Root-Owned Self-Contained Release

Verify the absolute Node 22+ binary accessible under `ProtectHome=true` (copy/symlink outside `/root` or user home if using `nvm`):

```bash
which node
node -v
# If node lives under ~/.nvm, install a system-wide Node 22+ binary at /usr/local/bin/node!
```

Build the self-contained release with locked production dependencies (zero `ERR_MODULE_NOT_FOUND`):

```bash
REV=$(git rev-parse --short HEAD)
npm run build-sdk
npx tsc -b
node scripts/build-treasury-release.mjs --out "/tmp/treasury-release-$REV"

sudo mv "/tmp/treasury-release-$REV" "/opt/agent-os-treasury/releases/$REV"
sudo chown -R root:root "/opt/agent-os-treasury/releases/$REV"
sudo chmod -R a+rX,go-w "/opt/agent-os-treasury/releases/$REV"
sudo ln -sfn "/opt/agent-os-treasury/releases/$REV" /opt/agent-os-treasury/current
```

---

## 3. Generate Isolated Ed25519 Payout Authority Keypair (Root)

Run strictly from the root-owned release (NEVER from the deploy-user checkout):

```bash
sudo /usr/local/bin/node /opt/agent-os-treasury/current/bin/agent-os-treasury-signer.mjs \
  init-authority --out-key /tmp/payout-authority.raw
```

Record the printed `authorityPublicKeyHex`, encrypt the private key with `systemd-creds`, and shred the temporary file:

```bash
sudo systemd-creds encrypt --name=payout_authority_key \
  /tmp/payout-authority.raw \
  /etc/credstore.encrypted/agent-os-payout-authority.cred
sudo shred -u /tmp/payout-authority.raw
```

---

## 4. Initialize & Seal the Concordium Mainnet Treasury Keystore (Interactive TTY)

Run `init` from the root-owned release — it verifies finalized on-chain Concordium mainnet credentials and `1/1` thresholds via gRPC BEFORE sealing (and refuses to overwrite an existing keystore):

```bash
sudo /usr/local/bin/node /opt/agent-os-treasury/current/bin/agent-os-treasury-signer.mjs init \
  --keystore /etc/agent-os-treasury/treasury-mainnet.keystore.json \
  --network ccd:mainnet \
  --address "<YOUR_OPERATOR_CONCORDIUM_TREASURY_ADDRESS>" \
  --authority-pubkey "<AUTHORITY_PUBLIC_KEY_HEX_FROM_STEP_3>"

sudo chown root:agentos-treasury /etc/agent-os-treasury/treasury-mainnet.keystore.json
sudo chmod 0640 /etc/agent-os-treasury/treasury-mainnet.keystore.json
```

Encrypt the keystore unlock passphrase for `systemd`:

```bash
sudo systemd-creds encrypt --name=treasury_passphrase - \
  /etc/credstore.encrypted/agent-os-treasury-passphrase.cred
# Paste passphrase, press Enter + Ctrl-D
```

---

## 5. Write Host-Only Non-Secret Environment Files & Start Services

### `/etc/agent-os-treasury/signer.env` (`0640 root:agentos-treasury`)

```ini
AGENT_OS_TREASURY_KEYSTORE=/etc/agent-os-treasury/treasury-mainnet.keystore.json
AGENT_OS_TREASURY_NETWORK=ccd:mainnet
AGENT_OS_TREASURY_ADDRESS=<YOUR_OPERATOR_CONCORDIUM_TREASURY_ADDRESS>
AGENT_OS_TREASURY_AUTHORITY_PUBKEY_HEX=<AUTHORITY_PUBLIC_KEY_HEX_FROM_STEP_3>
```

### `/etc/agent-os-payout/worker.env` (`0640 root:agentos-payout`)

```ini
AGENT_OS_ALLOWANCE_TREASURY_NETWORK=ccd:mainnet
AGENT_OS_ALLOWANCE_TREASURY_CCD=<YOUR_OPERATOR_CONCORDIUM_TREASURY_ADDRESS>
AGENT_OS_ALLOWANCE_TREASURY_SIGNER_REF=unix:///run/agent-os-treasury/signer.sock
AGENT_OS_HOSTED_LEDGER_PATH=/var/lib/agent-os-hosted-ledger/hosted-allowance-ledger.sqlite
AGENT_OS_TREASURY_READINESS_FILE=/run/agent-os-payout/readiness.json
```

### `/etc/agent-os-lobby/treasury.env` (`0644 root:root` — loaded automatically by `deploy/ecosystem.config.cjs`)

```ini
AGENT_OS_HOSTED_ALLOWANCE_PILOT_ENABLED=1
AGENT_OS_ALLOWANCE_TREASURY_NETWORK=ccd:mainnet
AGENT_OS_ALLOWANCE_TREASURY_CCD=<YOUR_OPERATOR_CONCORDIUM_TREASURY_ADDRESS>
AGENT_OS_HOSTED_LEDGER_PATH=/var/lib/agent-os-hosted-ledger/hosted-allowance-ledger.sqlite
AGENT_OS_TREASURY_READINESS_FILE=/run/agent-os-payout/readiness.json
```

*(Note: Give `agentos-payout` and the PM2 lobby user shared read/write SQLite WAL group ownership on `/var/lib/agent-os-hosted-ledger`, while keeping the PM2 lobby user strictly OUT of `agentos-treasury-client`!)*

Install and start both systemd units:

```bash
sudo cp deploy/treasury-signer/agent-os-treasury-signer.service /etc/systemd/system/
sudo cp deploy/treasury-signer/agent-os-payout-worker.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now agent-os-treasury-signer.service agent-os-payout-worker.service
sudo systemctl status agent-os-treasury-signer.service agent-os-payout-worker.service
```

Verify cold-boot recovery (`sudo reboot`), confirm `/run/agent-os-payout/readiness.json` reports `"verified": true` without manual secret prompts, and confirm `GET https://lobby.agent-os-protocol.com/api/v1/hosted-balance/status` shows `"verifiedDepositReady": true`.
