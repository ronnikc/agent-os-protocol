# VPS Isolated Treasury Signer & Payout Worker Runbook (v5.0.0)

This runbook configures the operator-hosted Concordium Mainnet treasury with **strict process, filesystem, and cryptographic separation** between:

1. **`agentos-treasury`** (`agent-os-treasury-signer.service`): Holds the AES-256-GCM encrypted Concordium treasury keystore and listens ONLY on `/run/agent-os-treasury/signer.sock`.
2. **`agentos-payout`** (`agent-os-payout-worker.service`): The **ONLY** OS user in group `agentos-treasury-client` (permitted to connect to `/run/agent-os-treasury/signer.sock`) and the **ONLY** process holding the Ed25519 **Payout Authority** private key (`payout_authority_key`). Independently verifies authoritative `AuthoritativeOrderEngine` records (policy version, freeze, destination, amount, signed buyer fee ceiling, and settled internal seller entitlements), signs single-use payout authorizations, scans finalized deposits automatically, reconciles in-flight payouts, and publishes a read-only readiness + telemetry snapshot (`0640 agentos-payout:agentos-readiness`) bound to the configured treasury account and network.
3. **`lobby-server` (PM2 / deploy user)**: Has **ZERO** access to `/run/agent-os-treasury/signer.sock`, **ZERO** access to the treasury key, and **ZERO** access to `payout_authority_key`. Joins ONLY `agentos-readiness` (read-only access to `/run/agent-os-payout/readiness.json`) and `agentos-ledger` (shared SQLite WAL directory).

> **Security rule:** NEVER put signing keys, wallet exports, passphrases, or payout authority private keys into Git, GitHub Actions secrets, PM2 configs, chat, or logs. Public treasury addresses are non-secret operational identifiers kept in host-only `/etc/agent-os-*` files (outside git).

---

## 1. Create Isolated OS Users, Private Groups & Durable Storage (Root)

Replace `<LOBBY_PM2_USER>` with the OS user running PM2 `lobby-server` (e.g. `lobby`):

```bash
set -euo pipefail
sudo groupadd --system agentos-treasury
sudo groupadd --system agentos-payout
sudo groupadd --system agentos-treasury-client
sudo groupadd --system agentos-readiness
sudo groupadd --system agentos-ledger

sudo useradd --system --gid agentos-treasury --no-create-home --shell /usr/sbin/nologin agentos-treasury
sudo useradd --system --gid agentos-payout --no-create-home --shell /usr/sbin/nologin \
  -G agentos-treasury-client,agentos-readiness,agentos-ledger agentos-payout

# Grant PM2 lobby user read-only readiness + shared ledger access ONLY (NEVER agentos-treasury-client!)
sudo usermod -aG agentos-readiness,agentos-ledger <LOBBY_PM2_USER>
# Remove any legacy socket membership if upgrading an existing host
sudo gpasswd -d <LOBBY_PM2_USER> agentos-treasury-client 2>/dev/null || true

sudo install -d -o root -g root -m 0755 /opt/agent-os-treasury/releases
sudo install -d -o root -g agentos-treasury -m 0750 /etc/agent-os-treasury
sudo install -d -o root -g agentos-payout -m 0750 /etc/agent-os-payout
sudo install -d -o root -g root -m 0755 /etc/agent-os-lobby
sudo install -d -o root -g root -m 0700 /etc/credstore.encrypted
sudo install -d -o agentos-payout -g agentos-ledger -m 2770 /var/lib/agent-os-hosted-ledger
```

Confirm strict group isolation (neither the PM2 lobby user nor any SSH deploy user is in `agentos-treasury-client`):

```bash
getent group agentos-treasury-client
# Expected: agentos-treasury-client:x:<gid>:agentos-payout
getent group agentos-readiness
# Expected: agentos-readiness:x:<gid>:agentos-payout,<LOBBY_PM2_USER>
```

---

## 2. Build From a Reviewed Full Commit, Verify Integrity & Install Root-Owned Release

Verify Node **22.19+** is installed at `/usr/local/bin/node` (accessible under `ProtectHome=true`, never under `~/.nvm`):

```bash
/usr/local/bin/node -v
# Required: v22.19.0 or later (for node:sqlite WAL + built-in crypto)
```

Build unprivileged from a clean, reviewed full commit SHA with locked dependencies, verify `RELEASE-MANIFEST.json` against your reviewed build provenance, stage into root-owned `/opt/agent-os-treasury/releases/<FULL_SHA>`, and keep the previous compatible release directory for rollback:

```bash
set -euo pipefail
FULL_SHA=$(git rev-parse HEAD)
git status --short # Must be clean
npm ci
npm run build-sdk
npx tsc -b

STAGE=$(mktemp -d /tmp/treasury-release.XXXXXX)
node scripts/build-treasury-release.mjs --out "$STAGE"
cat "$STAGE/RELEASE-MANIFEST.json"

sudo mv "$STAGE" "/opt/agent-os-treasury/releases/$FULL_SHA"
sudo chown -R root:root "/opt/agent-os-treasury/releases/$FULL_SHA"
sudo chmod -R a+rX,go-w "/opt/agent-os-treasury/releases/$FULL_SHA"
sudo ln -sfn "/opt/agent-os-treasury/releases/$FULL_SHA" /opt/agent-os-treasury/current
```

Verify concurrent SQLite WAL/SHM read-write access as BOTH `agentos-payout` and `<LOBBY_PM2_USER>` using a **disposable** database in `/var/lib/agent-os-hosted-ledger` (keeping both connections open concurrently, then deleting the disposable files):

```bash
set -euo pipefail
DISP_DB="/var/lib/agent-os-hosted-ledger/.wal-concurrency-test.sqlite"
sudo rm -f "${DISP_DB}" "${DISP_DB}-wal" "${DISP_DB}-shm"
# SQLite creates new files as 0644 & ~umask (at most 0640), so pre-create the test DB as 0660 like the real ones
sudo install -o agentos-payout -g agentos-ledger -m 0660 /dev/null "${DISP_DB}"

# Writer 1 (agentos-payout, pre-created 0660 agentos-payout:agentos-ledger) holds open connection while Writer 2 (<LOBBY_PM2_USER>) commits & reads
sudo -u agentos-payout bash -c 'umask 0007; /usr/local/bin/node -e "
  const { DatabaseSync } = require(\"node:sqlite\");
  const db = new DatabaseSync(process.argv[1]);
  db.exec(\"PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE t(v TEXT); INSERT INTO t VALUES (\x27payout\x27);\");
  setTimeout(() => { console.log(\"payout sees:\", db.prepare(\"SELECT v FROM t\").all()); db.close(); }, 3000);
" "$1"' _ "$DISP_DB" &
PID1=$!
sleep 1
sudo -u <LOBBY_PM2_USER> bash -c 'umask 0007; /usr/local/bin/node -e "
  const { DatabaseSync } = require(\"node:sqlite\");
  const db = new DatabaseSync(process.argv[1]);
  db.exec(\"PRAGMA busy_timeout=5000; INSERT INTO t VALUES (\x27lobby\x27);\");
  console.log(\"lobby sees:\", db.prepare(\"SELECT v FROM t\").all());
  db.close();
" "$1"' _ "$DISP_DB"
wait "$PID1"
sudo rm -f "${DISP_DB}" "${DISP_DB}-wal" "${DISP_DB}-shm"
```

---

## 3. Generate Isolated Ed25519 Payout Authority Keypair (Protected `tmpfs`, Strict Fail-Closed)

Refuses to overwrite an existing credential during ordinary setup, runs with `set -euo pipefail` and `umask 077` inside RAM-backed `/dev/shm`, and cleans up via `trap`:

```bash
sudo bash -c '
  set -euo pipefail
  umask 077
  TARGET="/etc/credstore.encrypted/agent-os-payout-authority.cred"
  if [[ -e "$TARGET" ]]; then
    echo "Refusing to overwrite existing $TARGET. Use an explicit rotation procedure." >&2
    exit 1
  fi
  WORKDIR=$(mktemp -d /dev/shm/aos-cred.XXXXXX)
  trap "rm -rf \"$WORKDIR\"" EXIT
  /usr/local/bin/node /opt/agent-os-treasury/current/bin/agent-os-treasury-signer.mjs \
    init-authority --out-key "$WORKDIR/payout-authority.raw"
  test -s "$WORKDIR/payout-authority.raw"
  systemd-creds encrypt --name=payout_authority_key \
    "$WORKDIR/payout-authority.raw" "$TARGET"
  test -s "$TARGET"
'
```

Record the printed `authorityPublicKeyHex` (public key only).

---

## 4. Initialize & Seal Concordium Mainnet Treasury Keystore (Hidden Input, Fail-Closed)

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

Encrypt the keystore unlock passphrase with strict error handling (`set -euo pipefail`), non-empty hidden TTY input (`read -rs`), and overwrite refusal:

```bash
sudo bash -c '
  set -euo pipefail
  umask 077
  TARGET="/etc/credstore.encrypted/agent-os-treasury-passphrase.cred"
  if [[ -e "$TARGET" ]]; then
    echo "Refusing to overwrite existing $TARGET." >&2
    exit 1
  fi
  read -rsp "Enter treasury keystore passphrase: " PASS; echo
  trap "unset PASS" EXIT
  if [[ ${#PASS} -lt 12 ]]; then
    echo "Passphrase must be at least 12 characters." >&2
    exit 1
  fi
  printf "%s" "$PASS" | systemd-creds encrypt --name=treasury_passphrase - "$TARGET"
  test -s "$TARGET"
'
```

---

## 5. Write Host-Only Non-Secret Environment Files, Migrate Shared Order DB & Start Services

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
AGENT_OS_ORDER_ENGINE_PATH=/var/lib/agent-os-hosted-ledger/spend-control-orders.sqlite
AGENT_OS_TREASURY_READINESS_FILE=/run/agent-os-payout/readiness.json
```

**One authoritative order store & synchronized backup/migration:** Both `lobby-server` and `agentos-payout` MUST point to the exact same `AGENT_OS_ORDER_ENGINE_PATH` (`/var/lib/agent-os-hosted-ledger/spend-control-orders.sqlite`) and `AGENT_OS_HOSTED_LEDGER_PATH` (`/var/lib/agent-os-hosted-ledger/hosted-allowance-ledger.sqlite`).
- **Fresh installation:** Ensure `/var/lib/agent-os-hosted-ledger` is `2770 agentos-payout:agentos-ledger` (setgid). SQLite always creates new database files as `0644 & ~umask` (at most `0640`, so the group can only read), whatever the service `UMask`, and copies that mode onto its `-wal`/`-shm` files. The payout worker and lobby therefore pre-create a missing database in a setgid directory as `0660` and add group read/write to existing ones they own (`ensureSharedSqliteFile`). On releases before that fix, pre-create both databases before first start:
  ```bash
  for f in hosted-allowance-ledger.sqlite spend-control-orders.sqlite; do
    sudo install -o agentos-payout -g agentos-ledger -m 0660 /dev/null /var/lib/agent-os-hosted-ledger/$f
  done
  ```
  `/run/agent-os-payout/readiness.json` stays explicitly `0640`.
- **Migrating existing databases:** Stop `lobby-server` and `agent-os-payout-worker` first, back up BOTH `spend-control-orders.sqlite` AND any existing `hosted-allowance-ledger.sqlite` via `sqlite3 <src> ".backup <dst>"` (never raw `cp` on an active WAL DB), set `chown agentos-payout:agentos-ledger` + `chmod 0660`, then start both services.
- **Disaster-recovery backups:** Always snapshot BOTH `/var/lib/agent-os-hosted-ledger/hosted-allowance-ledger.sqlite` and `/var/lib/agent-os-hosted-ledger/spend-control-orders.sqlite` **together with** `/var/lib/agent-os-treasury/payout-journal.json` (consistent point-in-time backup) so payouts, order reservations, and signer replay journals never diverge.

Install units, refresh PM2 environment, validate Apache routes, and verify startup persistence:

```bash
set -euo pipefail
sudo cp deploy/treasury-signer/agent-os-treasury-signer.service /etc/systemd/system/
sudo cp deploy/treasury-signer/agent-os-payout-worker.service /etc/systemd/system/
sudo systemd-analyze verify /etc/systemd/system/agent-os-treasury-signer.service /etc/systemd/system/agent-os-payout-worker.service
sudo systemctl daemon-reload
sudo systemctl enable --now agent-os-treasury-signer.service agent-os-payout-worker.service
sudo systemctl status --no-pager agent-os-treasury-signer.service agent-os-payout-worker.service

# Refresh PM2 lobby-server environment & ensure boot persistence
sudo -iu <LOBBY_PM2_USER> bash -lc 'cd ~/agent-os-lobby && pm2 startOrReload deploy/ecosystem.config.cjs --only lobby-server --update-env && pm2 save'
# Configure PM2 boot startup if not already installed: sudo -iu <LOBBY_PM2_USER> pm2 startup

# Validate and reload Apache lobby proxy routes (/api/v1/hosted-balance/, /api/v1/hosted-tasks, /api/v1/spend-control/)
sudo apache2ctl configtest && sudo systemctl reload apache2
```

### Verification & Cold-Boot Proof (Do NOT Use `--once` as a Read-Only Health Check)

> **Warning:** `agent-os-payout-worker.mjs --once` processes real queued payouts — NEVER run it as a read-only health check on a live treasury! Inspect `/run/agent-os-payout/readiness.json` and authenticated HTTP status instead.

1. Confirm `ls -la /run/agent-os-payout/readiness.json` shows `0640 agentos-payout:agentos-readiness` and reports `"verified": true`, exact `treasuryAddress`, `"lastScanOk": true`, `"lastReconcileOk": true`, `"orderEngineReadable": true`, and `"refusedPayoutCount": 0`.
2. Confirm `<LOBBY_PM2_USER>` CAN read `/run/agent-os-payout/readiness.json` and CANNOT connect to `/run/agent-os-treasury/signer.sock` (`Permission denied`).
3. Reboot (`sudo reboot`), confirm all systemd units and PM2 processes start cleanly with zero manual prompts, and verify authenticated `GET https://lobby.agent-os-protocol.com/api/v1/hosted-balance/status` returns `"verifiedDepositReady": true`.

---

## 6. Complete Host-Loss Recovery Rehearsal

Before funding mainnet, rehearse full recovery on an isolated replacement host with disposable credentials:
1. Maintain offline encrypted backups (separate custody from the host/TPM) of:
   - `/etc/agent-os-treasury/treasury-mainnet.keystore.json` and separately protected keystore passphrase
   - Matching Payout Authority private key (or rehearsed authorized rotation + keystore reseal)
   - `/var/lib/agent-os-treasury/payout-journal.json` (prevents duplicate signing after host loss!)
   - `/var/lib/agent-os-hosted-ledger/hosted-allowance-ledger.sqlite` (isolated buyer balances, holds, seller payables, external payouts, withdrawals)
   - `/var/lib/agent-os-hosted-ledger/spend-control-orders.sqlite` (budgets, orders, idempotency index, durable `hosted_task_boundaries`, and durable `hosted_task_intents`)
   - Under the **lobby process user's home**, back up `~/.agent-os-lobby/hosted-tasks.json` (rollback mirror), `~/.agent-os-lobby/hosted-tasks.json.pre-migration-backup` (if present), `~/.agent-os-lobby/hosted-tasks-store/` (task records and boundary audit files) and `~/.agent-os-lobby/hosted-artifacts/` (private deliverables). Resolve the home directory as the user running the lobby. The two SQLite path overrides do not relocate these files. Capture a consistent snapshot with the databases and signer journal, preserve ownership and permissions, and verify a private download after restoring the snapshot.
2. Fence/power-off the old signer and payout worker BEFORE bringing up the replacement host.
3. Restore the journal + SQLite databases + task store + private artifacts first, verify all in-flight `broadcasting` `txHash` and `nonce` values reconcile against finalized chain state before resuming new payouts, and **NEVER rewind the ledger to match a stale task snapshot**.
4. **Rollback Rehearsal:** Before cutting over production, rehearse rolling back to the prior build (or a rollback build that reads the per-task store) against a copy of the state directory and verify:
   - The rolled-back scheduler performs zero duplicate charges on previously queued or delivered work.
   - An identical owner retry `(ownerDid, intentId)` after rollback resolves to the original `taskId` and `orderId` with zero second debit.
   - Existing delivered private artifacts remain downloadable and digest-verified.
