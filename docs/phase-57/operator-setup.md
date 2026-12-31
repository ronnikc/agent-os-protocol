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

## 3. Open External Gates Carried Forward (`V9-24`)

- Windows Authenticode publisher certificate (SignPath Foundation declined; no reapplication pending).
- Apple Developer Program notarization & stapling (macOS builds remain ad-hoc signed).
- Production Tauri updater signing keys (auto-updater remains closed).
- Microsoft Store MSIX packaging.
- Unsuffixed Go nested modules (`sdks/go/*`).
- Opt-in live external provider trials (`AGENT_OS_LIVE_PROVIDER_SMOKE=1`) and physical AMD Ryzen AI Max+ 392 / Radeon 8060S checks (`O1`–`O8`).
- Parallel Draft PRs `#647` and `#781` remain untouched.
