# server2 Setup: Lobby on Node 22, Isolated Treasury & Wallet Subdomain

Adapts [`vps-treasury-runbook.md`](vps-treasury-runbook.md) and [`wallet-signer-infrastructure.md`](wallet-signer-infrastructure.md)
to **server2** (`159.69.58.170`): Ubuntu 22.04, systemd 249, Virtualmin-managed Apache, no TPM, shared with other sites.

**Differences from the original runbooks**

| Original | server2 | Why |
|---|---|---|
| `systemd-creds encrypt` + `LoadCredentialEncrypted=` | Plain files in root-only `/etc/credstore` (`0700`/`0600`) + `LoadCredential=` | systemd 249 has no `systemd-creds` (needs 250+). With no TPM, encryption would have used a key on the same disk anyway. **Exclude `/etc/credstore` from server backups.** |
| `/usr/local/bin/node` | `/opt/node-v22/bin/node` (root-owned) | Putting Node in `/usr/local/bin` would replace `node` for every site on the server. |
| `certbot` + `deploy/apache-wallet-signer.conf` | Virtualmin virtual server + proxy path | Virtualmin owns Apache and certificates here. |
| `pm2 startup` | Per-user `@reboot` crontab | Doesn't need root. |
| Payout Authority key sealed to host only | Optional encrypted offline backup | Runbook §6 requires an offline backup. |

**Who runs what**
- `lobby` = existing PM2 lobby user. Never gets sudo and is never in `agentos-treasury-client`.
- `<ADMIN_USER>` = your personal sudo account (e.g. `viet`). Use it only for setup.
- You type secrets only at hidden prompts on the server. Never put them in chat, files, Git or GitHub.

**Values you need**
```bash
TREASURY_ADDR="<YOUR_OPERATOR_CONCORDIUM_TREASURY_ADDRESS>"   # public, mainnet, single-key (1/1) account, finalized
AUTH_PUB="<filled in after Phase 5>"
```

---

## Phase 1 — Move the lobby to Node 22 (as `lobby`, no sudo; do this now)

Fixes the crash loop (456 restarts) and is required for the hosted ledger (`node:sqlite`).

```bash
pm2 logs lobby-server --err --lines 30 --nostream     # see why it keeps restarting (keep this output)
pm2 describe lobby-server | grep -E "exec cwd"         # note the checkout path
LOBBY_DIR=/home/lobby/public_html   # confirmed from server2 logs

# 1. Consistent backup of lobby data (brief stop)
pm2 env 0 | grep -E "AGENT_OS_(LIVE_TEST_ADMIN|REVISION)" > ~/lobby-env-before.txt   # private note, stays on server
pm2 stop lobby-server
cp -a ~/.agent-os-lobby ~/agent-os-lobby-backup-$(date +%Y%m%d-%H%M)

# 2. Node 22 for the lobby user only
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
source ~/.nvm/nvm.sh
nvm install 22 && nvm alias default 22
node -v                                   # must be >= v22.19.0
npm install -g pm2

# 3. Restart PM2 under Node 22
pm2 kill
cd "$LOBBY_DIR"
git status --short                        # should be empty
npm ci
AGENT_OS_REVISION=$(git rev-parse HEAD) pm2 startOrReload deploy/ecosystem.config.cjs --only lobby-server --update-env
pm2 save
sleep 5; curl -fsS http://127.0.0.1:4730/health; echo
pm2 ls                                    # restart counter (↺) must stay at 0

# 4. Restart after reboots: replace any old pm2 line in crontab
crontab -l 2>/dev/null | grep -v -i pm2 > /tmp/cron.lobby || true
echo "@reboot bash -lc 'source \$HOME/.nvm/nvm.sh && pm2 resurrect'" >> /tmp/cron.lobby
crontab /tmp/cron.lobby && rm /tmp/cron.lobby && crontab -l
```

Then in GitHub → Actions → the deploy workflow → **Run workflow**. That restores any env that CI normally sets
(e.g. `AGENT_OS_LIVE_TEST_ADMIN`). From now on, CI picks up Node 22 automatically, because it sources `~/.nvm/nvm.sh`.

**Rollback:** `pm2 kill; /usr/bin/pm2 resurrect`, or restore `~/agent-os-lobby-backup-*`.

---

## Phase 2 — Root-owned Node 22 in `/opt` (as `<ADMIN_USER>`, sudo)

```bash
set -euo pipefail
uname -m                                  # expect x86_64
cd /tmp
BASE=https://nodejs.org/dist/latest-v22.x
TARBALL=$(curl -fsSL $BASE/SHASUMS256.txt | grep -oE 'node-v22\.[0-9]+\.[0-9]+-linux-x64\.tar\.xz' | head -1)
curl -fsSLO "$BASE/$TARBALL"
curl -fsSL "$BASE/SHASUMS256.txt" | grep " $TARBALL\$" | sha256sum -c -
sudo install -d -o root -g root -m 0755 /opt/node-v22
sudo tar -xJf "$TARBALL" -C /opt/node-v22 --strip-components=1 --no-same-owner
sudo chown -R root:root /opt/node-v22 && sudo chmod -R go-w /opt/node-v22
rm -f "$TARBALL"
/opt/node-v22/bin/node -v                 # >= v22.19.0
node -v                                   # system node unchanged (v20) — expected

# Outbound access the treasury needs (Concordium mainnet gRPC)
timeout 5 bash -c '</dev/tcp/grpc.mainnet.concordium.software/20000' && echo "gRPC reachable"
```

---

## Phase 3 — Users, groups & directories (sudo)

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

sudo usermod -aG agentos-readiness,agentos-ledger lobby
sudo gpasswd -d lobby agentos-treasury-client 2>/dev/null || true

sudo install -d -o root -g root -m 0755 /opt/agent-os-treasury/releases
sudo install -d -o root -g agentos-treasury -m 0750 /etc/agent-os-treasury
sudo install -d -o root -g agentos-payout -m 0750 /etc/agent-os-payout
sudo install -d -o root -g root -m 0755 /etc/agent-os-lobby
sudo install -d -o root -g root -m 0700 /etc/credstore
sudo install -d -o agentos-payout -g agentos-ledger -m 2770 /var/lib/agent-os-hosted-ledger

getent group agentos-treasury-client     # expect: ...:agentos-payout   (NOT lobby, NOT <ADMIN_USER>)
getent group agentos-readiness           # expect: ...:agentos-payout,lobby
```

**Ask the server admin** to exclude `/etc/credstore` and `/etc/agent-os-treasury` from routine server and Virtualmin backups.
Those are backed up separately and offline (Phase 5/6 and the original runbook §6).

---

## Phase 4 — Build & install the treasury release (as `<ADMIN_USER>`, from a clean clone)

Don't build in the lobby checkout: `npm ci` there would replace `node_modules` under the running lobby.

```bash
set -euo pipefail
export PATH=/opt/node-v22/bin:$PATH
rm -rf ~/treasury-build && git clone https://github.com/ronnikc/agent-os-protocol.git ~/treasury-build
cd ~/treasury-build
git checkout <REVIEWED_FULL_SHA>          # the commit you reviewed
FULL_SHA=$(git rev-parse HEAD); echo "$FULL_SHA"
git status --short                        # must be empty
npm ci
npm run build-sdk
npx tsc -b

STAGE=$(mktemp -d /tmp/treasury-release.XXXXXX)
node scripts/build-treasury-release.mjs --out "$STAGE"
cat "$STAGE/RELEASE-MANIFEST.json"        # keep a copy of this with your build record

sudo mv "$STAGE" "/opt/agent-os-treasury/releases/$FULL_SHA"
sudo chown -R root:root "/opt/agent-os-treasury/releases/$FULL_SHA"
sudo chmod -R a+rX,go-w "/opt/agent-os-treasury/releases/$FULL_SHA"
sudo ln -sfn "/opt/agent-os-treasury/releases/$FULL_SHA" /opt/agent-os-treasury/current
```

### Shared SQLite WAL test (sudo)

```bash
set -euo pipefail
NODE=/opt/node-v22/bin/node
DISP_DB="/var/lib/agent-os-hosted-ledger/.wal-concurrency-test.sqlite"
sudo rm -f "${DISP_DB}" "${DISP_DB}-wal" "${DISP_DB}-shm"

sudo -u agentos-payout bash -c 'umask 0007; '"$NODE"' -e "
  const { DatabaseSync } = require(\"node:sqlite\");
  const db = new DatabaseSync(process.argv[1]);
  db.exec(\"PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE t(v TEXT); INSERT INTO t VALUES (\x27payout\x27);\");
  setTimeout(() => { console.log(\"payout sees:\", db.prepare(\"SELECT v FROM t\").all()); db.close(); }, 3000);
" "$1"' _ "$DISP_DB" &
PID1=$!
sleep 1
sudo -u lobby bash -c 'umask 0007; '"$NODE"' -e "
  const { DatabaseSync } = require(\"node:sqlite\");
  const db = new DatabaseSync(process.argv[1]);
  db.exec(\"PRAGMA busy_timeout=5000; INSERT INTO t VALUES (\x27lobby\x27);\");
  console.log(\"lobby sees:\", db.prepare(\"SELECT v FROM t\").all());
  db.close();
" "$1"' _ "$DISP_DB"
wait "$PID1"
sudo rm -f "${DISP_DB}" "${DISP_DB}-wal" "${DISP_DB}-shm"
```

Expected: both lines list `payout` **and** `lobby`.

---

## Phase 5 — Payout Authority key (sudo)

Generates the key in RAM (`/dev/shm`), optionally writes a **passphrase-encrypted offline backup**, then installs the
key root-only. If the treasury runs a single payout worker, keep the backup: without it, losing the host means rotating the key.

```bash
sudo bash -c '
  set -euo pipefail
  umask 077
  NODE=/opt/node-v22/bin/node
  TARGET=/etc/credstore/agent-os-payout-authority.key
  if [[ -e "$TARGET" ]]; then echo "Refusing to overwrite $TARGET (use a rotation procedure)." >&2; exit 1; fi
  WORKDIR=$(mktemp -d /dev/shm/aos-cred.XXXXXX)
  trap "rm -rf \"$WORKDIR\"" EXIT
  $NODE /opt/agent-os-treasury/current/bin/agent-os-treasury-signer.mjs init-authority --out-key "$WORKDIR/payout-authority.raw"
  test -s "$WORKDIR/payout-authority.raw"
  # Offline backup, encrypted with a NEW backup passphrase (store it separately from the file)
  read -rsp "New BACKUP passphrase for the authority key (min 12 chars): " BP; echo
  read -rsp "Confirm BACKUP passphrase: " BP2; echo
  if [[ "$BP" != "$BP2" || ${#BP} -lt 12 ]]; then echo "Backup passphrases differ or are too short." >&2; exit 1; fi
  printf "%s" "$BP" | gpg --batch --yes --pinentry-mode loopback --passphrase-fd 0 --symmetric --cipher-algo AES256 \
      --output /root/aos-payout-authority.key.gpg "$WORKDIR/payout-authority.raw"
  unset BP BP2
  install -m 0600 -o root -g root "$WORKDIR/payout-authority.raw" "$TARGET"
  test -s "$TARGET"
'
```

Write down the printed **`authorityPublicKeyHex`** (public only) as `AUTH_PUB`.

Move the backup off the server, then delete it there:

```bash
sudo install -m 0600 -o "$USER" /root/aos-payout-authority.key.gpg ~/aos-payout-authority.key.gpg
sudo shred -u /root/aos-payout-authority.key.gpg
# On your Mac:  scp <ADMIN_USER>@159.69.58.170:aos-payout-authority.key.gpg ~/Secure-Offline/
# Then on server2:
shred -u ~/aos-payout-authority.key.gpg
```

Store the `.gpg` file and its passphrase in **different** places (e.g. offline USB plus a password manager).

---

## Phase 6 — Treasury keystore + passphrase (sudo)

`init` checks on mainnet that `TREASURY_ADDR` is finalized with a 1/1 threshold and that the key matches, **before** it
seals anything. It prompts (hidden) for the treasury signing key (64-hex or wallet export JSON), then a new keystore
passphrase twice.

```bash
TREASURY_ADDR="<YOUR_OPERATOR_CONCORDIUM_TREASURY_ADDRESS>"
AUTH_PUB="<authorityPublicKeyHex from Phase 5>"
sudo /opt/node-v22/bin/node /opt/agent-os-treasury/current/bin/agent-os-treasury-signer.mjs init \
  --keystore /etc/agent-os-treasury/treasury-mainnet.keystore.json \
  --network ccd:mainnet \
  --address "$TREASURY_ADDR" \
  --authority-pubkey "$AUTH_PUB"
sudo chown root:agentos-treasury /etc/agent-os-treasury/treasury-mainnet.keystore.json
sudo chmod 0640 /etc/agent-os-treasury/treasury-mainnet.keystore.json
```

Store the **same** passphrase for the signer service. No leading or trailing spaces: the signer trims them.

```bash
sudo bash -c '
  set -euo pipefail
  umask 077
  TARGET=/etc/credstore/agent-os-treasury-passphrase
  if [[ -e "$TARGET" ]]; then echo "Refusing to overwrite $TARGET." >&2; exit 1; fi
  read -rsp "Enter treasury keystore passphrase (same as above): " PASS; echo
  trap "unset PASS" EXIT
  if [[ ${#PASS} -lt 12 ]]; then echo "Passphrase must be at least 12 characters." >&2; exit 1; fi
  printf "%s" "$PASS" > "$TARGET"
  chmod 0600 "$TARGET"
  test -s "$TARGET"
'
sudo ls -la /etc/credstore               # both files: -rw------- root root
```

Offline backup (runbook §6): copy `treasury-mainnet.keystore.json` off the server the same way as the `.gpg` file.
It is already encrypted. Keep the passphrase **separately**.

---

## Phase 7 — Env files, systemd units, start (sudo)

```bash
set -euo pipefail
TREASURY_ADDR="<YOUR_OPERATOR_CONCORDIUM_TREASURY_ADDRESS>"
AUTH_PUB="<authorityPublicKeyHex>"

sudo tee /etc/agent-os-treasury/signer.env >/dev/null <<EOF
AGENT_OS_TREASURY_KEYSTORE=/etc/agent-os-treasury/treasury-mainnet.keystore.json
AGENT_OS_TREASURY_NETWORK=ccd:mainnet
AGENT_OS_TREASURY_ADDRESS=$TREASURY_ADDR
AGENT_OS_TREASURY_AUTHORITY_PUBKEY_HEX=$AUTH_PUB
EOF
sudo chown root:agentos-treasury /etc/agent-os-treasury/signer.env && sudo chmod 0640 /etc/agent-os-treasury/signer.env

sudo tee /etc/agent-os-payout/worker.env >/dev/null <<EOF
AGENT_OS_ALLOWANCE_TREASURY_NETWORK=ccd:mainnet
AGENT_OS_ALLOWANCE_TREASURY_CCD=$TREASURY_ADDR
AGENT_OS_ALLOWANCE_TREASURY_SIGNER_REF=unix:///run/agent-os-treasury/signer.sock
AGENT_OS_HOSTED_LEDGER_PATH=/var/lib/agent-os-hosted-ledger/hosted-allowance-ledger.sqlite
AGENT_OS_ORDER_ENGINE_PATH=/var/lib/agent-os-hosted-ledger/spend-control-orders.sqlite
AGENT_OS_REQUIRE_ORDER_ENGINE=1
AGENT_OS_TREASURY_READINESS_FILE=/run/agent-os-payout/readiness.json
EOF
sudo chown root:agentos-payout /etc/agent-os-payout/worker.env && sudo chmod 0640 /etc/agent-os-payout/worker.env

sudo tee /etc/agent-os-lobby/treasury.env >/dev/null <<EOF
AGENT_OS_HOSTED_ALLOWANCE_PILOT_ENABLED=1
AGENT_OS_ALLOWANCE_TREASURY_NETWORK=ccd:mainnet
AGENT_OS_ALLOWANCE_TREASURY_CCD=$TREASURY_ADDR
AGENT_OS_HOSTED_LEDGER_PATH=/var/lib/agent-os-hosted-ledger/hosted-allowance-ledger.sqlite
AGENT_OS_ORDER_ENGINE_PATH=/var/lib/agent-os-hosted-ledger/spend-control-orders.sqlite
AGENT_OS_TREASURY_READINESS_FILE=/run/agent-os-payout/readiness.json
EOF
sudo chmod 0644 /etc/agent-os-lobby/treasury.env

# Units: the repo's units, adapted to systemd 249 + /opt Node (run from the reviewed clone)
cd ~/treasury-build
sudo sed -e 's#/usr/local/bin/node#/opt/node-v22/bin/node#g' \
  -e 's#^LoadCredentialEncrypted=treasury_passphrase:.*#LoadCredential=treasury_passphrase:/etc/credstore/agent-os-treasury-passphrase#' \
  deploy/treasury-signer/agent-os-treasury-signer.service | sudo tee /etc/systemd/system/agent-os-treasury-signer.service >/dev/null
sudo sed -e 's#/usr/local/bin/node#/opt/node-v22/bin/node#g' \
  -e 's#^LoadCredentialEncrypted=payout_authority_key:.*#LoadCredential=payout_authority_key:/etc/credstore/agent-os-payout-authority.key#' \
  deploy/treasury-signer/agent-os-payout-worker.service | sudo tee /etc/systemd/system/agent-os-payout-worker.service >/dev/null
! grep -nE "LoadCredentialEncrypted|/usr/local/bin/node|credstore\.encrypted" /etc/systemd/system/agent-os-*.service
grep -n "LoadCredential=" /etc/systemd/system/agent-os-*.service

sudo systemd-analyze verify /etc/systemd/system/agent-os-treasury-signer.service /etc/systemd/system/agent-os-payout-worker.service
sudo systemctl daemon-reload
sudo systemctl enable --now agent-os-treasury-signer.service
sleep 3; sudo systemctl status --no-pager agent-os-treasury-signer.service
sudo systemctl enable --now agent-os-payout-worker.service
sleep 5; sudo systemctl status --no-pager agent-os-payout-worker.service
sudo journalctl -u agent-os-treasury-signer -u agent-os-payout-worker -n 50 --no-pager
```

If the signer fails with a decrypt or passphrase error, the two passphrases differ. Fix with
`sudo shred -u /etc/credstore/agent-os-treasury-passphrase`, redo that block, then `sudo systemctl restart agent-os-treasury-signer`.

---

## Phase 8 — Lobby picks up the new groups and treasury env (as `lobby`)

Group membership only applies to new logins, so **log out and SSH in again as `lobby`** first.

```bash
id                                        # must list agentos-readiness and agentos-ledger, NOT agentos-treasury-client
source ~/.nvm/nvm.sh
pm2 kill                                  # the daemon must restart to get the new groups
cd /home/lobby/public_html
AGENT_OS_REVISION=$(git rev-parse HEAD) pm2 startOrReload deploy/ecosystem.config.cjs --only lobby-server --update-env
pm2 save
sleep 5; curl -fsS http://127.0.0.1:4730/health; echo
```

Then re-run the GitHub deploy workflow once more, as in Phase 1.

The existing Apache site already proxies everything under `/` to `:4730`, so the hosted routes need no Apache change.

---

## Phase 9 — Verify (sudo; never use `--once` on a live treasury)

```bash
sudo ls -la /run/agent-os-payout/readiness.json        # -rw-r----- agentos-payout agentos-readiness
sudo -u lobby cat /run/agent-os-payout/readiness.json  # verified:true, correct treasuryAddress, lastScanOk:true,
                                                       # lastReconcileOk:true, orderEngineReadable:true, refusedPayoutCount:0
sudo -u lobby /opt/node-v22/bin/node -e "require('net').connect('/run/agent-os-treasury/signer.sock').on('connect',()=>{console.log('CONNECTED: BAD');process.exit(1)}).on('error',e=>console.log('lobby blocked as expected:',e.code))"
sudo ls -la /var/lib/agent-os-hosted-ledger/          # *.sqlite files 0660 agentos-payout:agentos-ledger
```

Then sign in to the lobby and check that `GET https://lobby.agent-os-protocol.com/api/v1/hosted-balance/status` returns `"verifiedDepositReady": true`.

**Reboot test:** server2 hosts other sites, so **agree a time with the admin** before running `sudo reboot`. After it comes back up, check that
`systemctl status agent-os-treasury-signer agent-os-payout-worker` and `pm2 ls` (as `lobby` and `wallet-signer`) all show running, with no prompts.

---

## Phase 10 — Before funding mainnet

1. Do the host-loss and rollback rehearsal from the original runbook §6 on a **disposable** host with **disposable** credentials.
2. Keep only a **small working balance** in the treasury and top it up as needed. server2 is shared, so root compromise via any other site is the main risk.
3. Back up together, at one point in time: `/var/lib/agent-os-hosted-ledger/*.sqlite` (use `sqlite3 <db> ".backup <dst>"`),
   `/var/lib/agent-os-treasury/payout-journal.json`, and the lobby's `~/.agent-os-lobby/` (hosted tasks and artifacts).

---

## Wallet subdomain (`wallet.agent-os-protocol.com`): when Virtualmin access exists

1. **DNS:** `A` record `wallet` → `159.69.58.170`. Check: `dig +short wallet.agent-os-protocol.com`.
2. **Virtualmin:** create virtual server `wallet.agent-os-protocol.com`, admin username `wallet-signer`, features: home dir +
   Apache website + Apache SSL only (no mail, DNS or DB). Request a Let's Encrypt certificate for `wallet.agent-os-protocol.com` only. Turn on the HTTP→HTTPS redirect.
   Add proxy path `/` → `http://127.0.0.1:4803/` and make sure `ProxyPass /.well-known !` is present. Set the user's shell to `/bin/bash`.
   No extra Apache headers are needed: in production the wallet app itself sends CSP, `X-Frame-Options: DENY`, `nosniff`,
   `Referrer-Policy` and HSTS, so they are present behind the Virtualmin-generated proxy too.
3. **SSH keys (Mac):** add your public key to `/home/wallet-signer/.ssh/authorized_keys`. Also create a deploy key:
   `ssh-keygen -t ed25519 -f ~/.ssh/aos_wallet_deploy -N "" -C github-deploy-wallet` and add its `.pub` there too.
4. **As `wallet-signer`:**
   ```bash
   curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
   source ~/.nvm/nvm.sh && nvm install 22 && nvm alias default 22 && node -v
   npm install -g pm2
   ss -ltn | grep 4803 || echo "port 4803 free"
   git clone https://github.com/ronnikc/agent-os-protocol.git ~/agent-os-wallet && cd ~/agent-os-wallet
   npm ci && npm run build-wallet-signer
   echo "SHA: $(git rev-parse HEAD)"
   echo "SDK: $(sha256sum apps/wallet-signer/public/vendor/concordium-wallet-sdk.mjs | awk '{print $1}')"
   AGENT_OS_REVISION=$(git rev-parse HEAD) pm2 startOrReload deploy/ecosystem.config.cjs --only wallet-signer --update-env
   pm2 save
   curl -fsS http://127.0.0.1:4803/health; echo
   (crontab -l 2>/dev/null; echo "@reboot bash -lc 'source \$HOME/.nvm/nvm.sh && pm2 resurrect'") | crontab -
   ```
5. **Verify** from your Mac with §4 of `wallet-signer-infrastructure.md`, using the SHA and SDK values above.
6. **GitHub secrets:** `SSH_USER_WALLET=wallet-signer`, `SSH_PATH_WALLET=/home/wallet-signer/agent-os-wallet`,
   `SSH_PRIVATE_KEY_WALLET` = contents of `~/.ssh/aos_wallet_deploy`. After one successful deploy, set the variable `REQUIRE_WALLET_DEPLOY=1`.
7. **Browser:** do the Profile A/B acceptance test, §6 of `wallet-signer-infrastructure.md`, before funding the dedicated wallet.
