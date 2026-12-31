<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 57 (`v8.2.0`) — Operator Setup & Baseline Verification

**Prior Released Tag:** `v8.1.0` (`5af26c35d2e47b56ff84d6d2dcb23de5f2261505`)  
**Implementation Base:** `main` @ `d43fa979b5d181e10d980b61abe1dbb8486b337e`  
**Delta Between `v8.1.0` Tag and Base:** Exactly one commit (`d43fa979`, PR `#904`: post-publication website download manifest & `v8.1.0-SHA256SUMS.txt` sync + `docs/phase-56/evidence-register.csv` update; zero runtime/protocol changes).

## 1. Local Baseline Commands

```bash
npm ci
npx tsc -b
npm run build-workbench-ui
npm run typecheck-scripts
npm run verify-phase56
npm run verify-phase57
```

## 2. Optional Private Bucket Snapshot Configuration (`V9-13`)

Periodic SQLite → private bucket snapshots are **strictly opt-in** (disabled by default):
- **Encryption key:** Provisioned independently out-of-band (32-byte AES-256-GCM key via secret store or env; never stored inside the snapshot or SQLite database).
- **Manifest signing key / pinned trust:** Provisioned independently out-of-band (Ed25519 signing key on snapshot producer; independently pinned public key on restore target — self-supplied manifest keys are always rejected).
- **Trusted generation floor / external operation journal:** Stored outside the rollback domain so cold-start restore rejects stale/downgraded snapshots and enforces `409 RECONCILIATION_REQUIRED` for any post-snapshot external effects (`dbRestoreDoesNotReverseExternalActions: true`).
- **Exclusions:** Runtime secrets, active token verifiers/sessions, pairing codes, and `local_only` project payloads are stripped before snapshot encryption.
- **Periodic RPO disclosure:** Snapshots capture committed WAL state on a periodic schedule (not synchronous per-message replication). Restores rotate the execution epoch, invalidate old sessions, cursors, invitations, and leases, rebuild search indexes, and block dispatch/retries until explicitly reconciled by an authorized operator.

### Configuring a scheduled backup

Use a dedicated, file-backed `SqliteLobbyStore` for one organization and lobby. The snapshot contains a whole database image. The exporter refuses a mixed database or mismatched organization. Set `autoDefaultLobby: false` when providing your own lobby. Start one writer per journal. Provision a private bucket, a restricted staging directory, an independent journal and keys outside the database. Keep the journal current with revocations, consumed invitations and external operations.

```ts
await startLobbyServer({
  store,
  autoDefaultLobby: false,
  bucketSnapshot: {
    optIn: true, tenantId, lobbyId, stagingDir, bucket, journal,
    encryptionKey, signingPrivateKeyPem, signerKeyId,
    periodicRpoSeconds: 300, retainGenerations: 3,
  },
});
```

The server requests one export immediately and schedules subsequent attempts every 10 to 86400 seconds (default 300). Busy ticks are skipped. The interval is a target. Check the last successful generation and any error under Integrations or `GET /api/v1/agent-lobby/lobbies/{lobbyId}/snapshots/status`. The status resets at process restart. Setting an environment flag alone does not configure a bucket.

### Cold restore

Stop the original writer. Supply the independent journal, pinned signer, key and a new target database path to `restoreEncryptedBucketSnapshot`. The target filesystem must support hard links. If a process crashes while holding a lock, verify that no writer is active and inspect the bucket and journal before removing a stale lock. Preserve the latest generation and journal even if a restore fails.

Sign in again using a verified identity. A manager must compare unresolved items against external records and submit an explicit resolution through `POST /api/v1/agent-lobby/lobbies/{lobbyId}/snapshots/reconcile`. After every item is resolved, the operator must call `journal.markReconciled()` on the matching external journal and restart the server to enable startup workers. Check that the next scheduled export succeeds. Never replay a payment or other external operation solely because the database was restored.

## 3. Open External Gates Carried Forward (`V9-24`)

- Windows Authenticode publisher certificate (SignPath Foundation declined; no reapplication pending).
- Apple Developer Program notarization & stapling (macOS builds remain ad-hoc signed).
- Production Tauri updater signing keys (auto-updater remains closed).
- Microsoft Store MSIX packaging.
- Unsuffixed Go nested modules (`sdks/go/*`).
- Opt-in live external provider trials (`AGENT_OS_LIVE_PROVIDER_SMOKE=1`) and physical AMD Ryzen AI Max+ 392 / Radeon 8060S checks (`O1`–`O8`).
- Parallel Draft PRs `#647` and `#781` remain untouched.
