# VPS Isolated Treasury Signer & Payout Worker Runbook (v5.0.0)

This runbook configures the operator-hosted Concordium Mainnet treasury with **strict process, filesystem, and cryptographic separation** between:

1. **`agentos-treasury`** (`agent-os-treasury-signer.service`): Holds the AES-256-GCM encrypted Concordium treasury keystore and listens ONLY on `/run/agent-os-treasury/signer.sock`.
2. **`agentos-payout`** (`agent-os-payout-worker.service`): The **ONLY** OS user in group `agentos-treasury-client` (permitted to connect to `/run/agent-os-treasury/signer.sock`) and the **ONLY** process holding the Ed25519 **Payout Authority** private key (`payout_authority_key`). Independently verifies authoritative `AuthoritativeOrderEngine` records (policy, freeze, destination, amount, signed buyer fee ceiling), signs single-use payout authorizations, scans finalized deposits automatically, reconciles in-flight payouts, and publishes a read-only readiness snapshot (`0640 agentos-payout:agentos-readiness`) bound to the configured treasury account and network.
3. **`lobby-server` (PM2 / deploy user)**: Has **ZERO** access to `/run/agent-os-treasury/signer.sock`, **ZERO** access to the treasury key, and **ZERO** access to `payout_authority_key`. Joins ONLY `agentos-readiness` (to read `/run/agent-os-payout/readiness.json`) and `agentos-ledger` (shared SQLite WAL directory).

> **Security rule:** NEVER put signing keys, wallet exports, passphrases, or operator treasury addresses into Git, GitHub Actions secrets, PM2 configs, or logs.

---

## 1. Create Isolated OS Users, Groups & Durable Storage (Root)

Replace `<LOBBY_PM2_USER>` with the OS user running PM2 `lobby-server` (e.g. `lobby`):

```bash
sudo groupadd --system agentos-treasury-client
sudo groupadd --system agentos-readiness
sudo groupadd --system agentos-ledger

sudo useradd --system --no-create-home --shell /usr/sbin/nologin agentos-treasury
sudo useradd --system --no-create-home --shell /usr/sbin/nologin -G agentos-treasury-client,agentos-readiness,agentos-ledger agentos-payout

# Grant PM2 lobby user read-only readiness + shared ledger access ONLY (NEVER agentos-treasury-client!)
sudo usermod -aG agentos-readiness,agentos-ledger <LOBBY_PM2_USER>

sudo install -d -o root -g root -m 0755 /opt/agent-os-treasury/releases
sudo install -d -o root -g agentos-treasury -m 0750 /etc/agent-os-treasury
sudo install -d -o root -g agentos-payout -m 0750 /etc/agent-os-payout
sudo install -d -o root -g root -m 0755 /etc/agent-os-lobby
sudo install -d -o root -g root -m 0700 /etc/credstore.encrypted
sudo install -d -o agentos-payout -g agentos-ledger -m 2770 /var/lib/agent-os-hosted-ledger
```

Confirm strict group isolation (neither the PM2 lobby user nor SSH deploy user is in `agentos-treasury-client`):

```bash
getent group agentos-treasury-client
# Expected: agentos-treasury-client:x:<gid>:agentos-payout
getent group agentos-readiness
# Expected: agentos-readiness:x:<gid>:agentos-payout,<LOBBY_PM2_USER>
```

---

## 2. Build, Verify Integrity & Install Root-Owned Self-Contained Release

Verify Node **22.19+** is installed at `/usr/local/bin/node` (accessible under `ProtectHome=true`, never under `~/.nvm`):

```bash
/usr/local/bin/node -v
# Required: v22.19.0 or later (for node:sqlite WAL + built-in crypto)
```

Build the bundled release with locked production dependencies, inspect `RELEASE-MANIFEST.json` SHA-256 digests BEFORE root installation, and test with disposable credentials first:

```bash
REV=$(git rev-parse --short HEAD)
npm ci
npm run build-sdk
npx tsc -b
node scripts/build-treasury-release.mjs --out "/tmp/treasury-release-$REV"
cat "/tmp/treasury-release-$REV/RELEASE-MANIFEST.json"

sudo mv "/tmp/treasury-release-$REV" "/opt/agent-os-treasury/releases/$REV"
sudo chown -R root:root "/opt/agent-os-treasury/releases/$REV"
sudo chmod -R a+rX,go-w "/opt/agent-os-treasury/releases/$REV"
sudo ln -sfn "/opt/agent-os-treasury/releases/$REV" /opt/agent-os-treasury/current
```

Verify SQLite WAL/SHM shared access as BOTH `agentos-payout` and `<LOBBY_PM2_USER>` before funding:

```bash
sudo -u agentos-payout /usr/local/bin/node -e "
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync('/var/lib/agent-os-hosted-ledger/hosted-allowance-ledger.sqlite');
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS _probe(id INTEGER PRIMARY KEY);');
  db.close();
"
sudo chmod 0660 /var/lib/agent-os-hosted-ledger/hosted-allowance-ledger.sqlite*
sudo -u <LOBBY_PM2_USER> /usr/local/bin/node -e "
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync('/var/lib/agent-os-hosted-ledger/hosted-allowance-ledger.sqlite');
  console.log(db.prepare('PRAGMA journal_mode').get());
  db.close();
"
```

---

## 3. Generate Isolated Ed25519 Payout Authority Keypair (Protected `tmpfs` Only)

Generate the Payout Authority key inside a root-only RAM-backed directory (`/dev/shm`, never on disk under `/tmp`), encrypt directly into `systemd-creds`, and wipe immediately:

```bash
sudo bash -c '
  umask 077
  WORKDIR=$(mktemp -d /dev/shm/aos-cred.XXXXXX)
  trap "rm -rf \"$WORKDIR\"" EXIT
  /usr/local/bin/node /opt/agent-os-treasury/current/bin/agent-os-treasury-signer.mjs \
    init-authority --out-key "$WORKDIR/payout-authority.raw"
  systemd-creds encrypt --name=payout_authority_key \
    "$WORKDIR/payout-authority.raw" \
    /etc/credstore.encrypted/agent-os-payout-authority.cred
'
```

Record the printed `authorityPublicKeyHex` (public key only).

---

## 4. Initialize & Seal Concordium Mainnet Treasury Keystore (Hidden Input)

Run `init` from the root-owned release — it verifies finalized on-chain Concordium mainnet credentials and `1/1` thresholds via gRPC BEFORE sealing and refuses to overwrite an existing keystore:

```bash
sudo /usr/local/bin/node /opt/agent-os-treasury/current/bin/agent-os-treasury-signer.mjs init \
  --keystore /etc/agent-os-treasury/treasury-mainnet.keystore.json \
  --network ccd:mainnet \
  --address "<YOUR_OPERATOR_CONCORDIUM_TREASURY_ADDRESS>" \
  --authority-pubkey "<AUTHORITY_PUBLIC_KEY_HEX_FROM_STEP_3>"

sudo chown root:agentos-treasury /etc/agent-os-treasury/treasury-mainnet.keystore.json
sudo chmod 0640 /etc/agent-os-treasury/treasury-mainnet.keystore.json
```

Encrypt the keystore unlock passphrase with hidden TTY input (`read -rs`, zero terminal echo, zero disk temp file):

```bash
sudo bash -c '
  umask 077
  read -rsp "Enter treasury keystore passphrase: " PASS; echo
  printf "%s" "$PASS" | systemd-creds encrypt --name=treasury_passphrase - \
    /etc/credstore.encrypted/agent-os-treasury-passphrase.cred
  unset PASS
'
```

Store an encrypted offline backup of `/etc/agent-os-treasury/treasury-mainnet.keystore.json` and test decrypting it on an offline machine before funding the treasury.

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
AGENT_OS_ORDER_ENGINE_PATH=/var/lib/agent-os-hosted-ledger/spend-control-orders.sqlite
AGENT_OS_REQUIRE_ORDER_ENGINE=1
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

Install, enable, and start both systemd units, then reload Apache and PM2 lobby:

```bash
sudo cp deploy/treasury-signer/agent-os-treasury-signer.service /etc/systemd/system/
sudo cp deploy/treasury-signer/agent-os-payout-worker.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now agent-os-treasury-signer.service agent-os-payout-worker.service
sudo systemctl status agent-os-treasury-signer.service agent-os-payout-worker.service
```

Verify permissions and cold-boot recovery:
1. Confirm `ls -la /run/agent-os-payout/readiness.json` shows `0640 agentos-payout:agentos-readiness` and contains `"verified": true` plus the configured `treasuryAddress` and `network`.
2. Confirm `<LOBBY_PM2_USER>` CAN read `/run/agent-os-payout/readiness.json` and CANNOT access `/run/agent-os-treasury/signer.sock` (`Permission denied`).
3. Reboot (`sudo reboot`), wait for services to auto-start without manual secret prompts, reload PM2 if needed, and verify authenticated `GET https://lobby.agent-os-protocol.com/api/v1/hosted-balance/status` returns `"verifiedDepositReady": true`.
