<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `57.0.3` — Periodic Consistent Encrypted Bucket Snapshots, Cold-Start Restore & `verify-phase57` Gate

**Phase:** 57 (`v8.2.0`)  
**Branch:** `sprint/57.0.3-bucket-snapshots-and-cdp-gates`  
**Traceability:** `V9-13`, `E57-04`

## 1. Opt-In Periodic Consistent SQLite → Private Bucket Snapshot (`V9-13`)
- `packages/lobby-server/src/bucket-snapshot.ts` exports a transactionally consistent SQLite snapshot (including committed WAL writes via `VACUUM INTO` / WAL checkpointing) strictly when explicitly opted in.
- Strips runtime secrets (bearer token verifiers, active pairing/session secrets) and `local_only` project payloads BEFORE encryption.
- Encrypts private data (`AES-256-GCM`) with an independently provisioned key and signs the `BucketSnapshotManifest` with Ed25519 against independently provisioned trusted public keys, binding `(tenant_id, lobby_id, generation, schema_version, plaintext_sha256, ciphertext_sha256, created_at, periodic_rpo_seconds, dbRestoreDoesNotReverseExternalActions: true)`.
- Retains the previous verified generation atomically so a partial upload or crash never corrupts the last good snapshot.

## 2. Cold-Start Restore & Section 7.2 Recovery Fencing
- Restores cleanly to an empty host, rebuilding FTS/search indexes automatically.
- Rejects stale/downgraded snapshots (checked against an external trusted generation floor/journal outside the rollback domain), wrong-tenant objects, partial uploads, tampered ciphertext/plaintext, untrusted/missing signers, and incompatible future schemas.
- On verified restore:
  1. Rotates execution `epoch`.
  2. Invalidates all old sessions, cursors, single-use claim invitations, and active work leases.
  3. Revalidates membership and consumption records without restoring revoked grants from stale rows.
  4. Enters `reconciliation_required` blocking dispatch, automatic retries, and restored authority with `409 RECONCILIATION_REQUIRED` across restarts until explicitly reconciled by an authorized operator, while exposing the explicit last verified recovery point and `dbRestoreDoesNotReverseExternalActions: true`.

## 3. Unified Verification Gate
- `agent-os/scripts/verify-phase57-bucket-snapshot.ts` covering all positive, negative, crash, stale-snapshot, post-snapshot-commit, lost-ack, revoked-operator, and empty-host restore cases.
- `agent-os/scripts/verify-phase57.ts` running `57.0.1` + `57.0.2` + `57.0.3` sequentially, wired at the front of `verify-all` in `package.json` and added to `tsconfig.scripts.json`.
