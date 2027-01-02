<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 61 Operator Setup — Delivery Record v1.1, Multi-Tenant Fairness & `v3/v4 → v5` Migration

**Applies to:** Agent OS Protocol `v8.6.0` (Desktop Workbench, Hosted Swarm Lobby, Polyglot SDKs & Air-Gapped `/verify/`)

---

## 1. Offline Delivery Record `v1.1` Verification & Recipient Redaction

- **Independent Key Pinning:** Always obtain the originating organization's Ed25519 SPKI PEM / 64-hex public key out-of-band. Never trust a `signer.public_key` solely because it is embedded inside a delivery envelope.
- **CLI Verification (Offline, Zero Network, Zero Bundled Code Execution):**
  ```bash
  node bin/agent-os.mjs verify-delivery <record-v1.1.json> --trusted-key <pinned-key.pub.pem>
  ```
- **Polyglot & Browser Parity:** The exact same 4 verdicts (`integrity`, `coverage`, `freshness`, `reproduction`) and reason codes are produced offline by:
  - TypeScript (`@agent-os-protocol/protocol-core` `verifyDeliveryRecordCrossOrg`)
  - Python zero-dep (`agent_os_bridge.delivery_record.verify_delivery_record_cross_org`)
  - Go (`sdks/go/agentosbridge` `VerifyDeliveryRecordCrossOrgJSON`)
  - Rust (`sdks/rust/agent-os-bridge` `verify_delivery_record_cross_org_json`)
  - Air-gapped Browser (`https://agent-os-protocol.com/verify/`, `connect-src 'none'`)
- **Redacted Recipient Exports:** Withholding any required check, core artifact digest, or any extension listed in `agreement.required_v1_1_extensions` sets `is_required_evidence: true` and produces `coverage: "incomplete_omissions"` (`DELIVERY_EVIDENCE_WITHHELD`) even when validly re-signed.

---

## 2. Multi-Tenant Worker-Slot Fairness (`PostgreSQL 16+` & `SQLite WAL v5`)

- Configure global pool capacity (`globalMaxSlots`), per-tenant ceilings (`maxSlots`), and scheduling weights (`weight`) plus a maximum wait bound (`maxWaitRounds`) for eligible tenants.
- **PostgreSQL 16+:** Uses transactional `pg_advisory_xact_lock` + `SELECT ... FOR UPDATE` inside `agent_os_fleet_*` tables (verified live in CI `postgres-governance` with `AGENT_OS_REQUIRE_LIVE_POSTGRES=1`).
- **SQLite WAL `v5`:** Persists identical fairness tables (`agent_os_fleet_pools`, `agent_os_fleet_tenants`, `agent_os_fleet_wait_queue`, `agent_os_fleet_slot_leases`) alongside legacy tables.
- **Migration Credential Separation:** Paired-node migration uses dedicated mutual-Ed25519 paired-node transport credentials (`docs/phase-51/operator-setup.md`). Local `agent-os serve-local` instances run strictly on each host's loopback interface and MUST NEVER be granted paired-node migration credentials.

- Direct admissions yield to eligible waiters. Drain active leases before reducing a pool or tenant limit that they would exceed. The scheduler rejects such changes. A supplied scheduler ID must match the lease on release.
- Actor restore is opt-in. Provision the destination independently with a one-time `claimActorRestore` grant for the exact serialized envelope digest, approved project and tenant, empty destination path, generation floor, policy and keys. Consume the grant atomically. A failed transfer requires reconciliation before a fresh grant. Use `restoreActor` with an approved registry and fresh worker ticket. The production CLI does not provision those grants automatically.
- In Process Flow, load the slot and swarm snapshots to see recent migrations and recorded runs. Hosted shows counts. Desktop also shows the last hop and queries the node-local compositor. Live model runs and scripted runs are counted separately.

---

## 3. Atomic `SQLite WAL v3/v4 → v5` Migration & Rollback Safety

- Schedule maintenance and stop workers. Use the exported `migrateHostedSqliteToV5` helper explicitly on an absolute path outside a checkout. Retain the resulting backup and its digest separately. A busy WAL checkpoint requires a retry after connections drain.
- The helper verifies the staged schema and outbox count, then publishes the changes in a transaction on the original SQLite handle. Existing project, decision, ownership, balance and paused actor data stay in place. The same verified backup path covers already-v5 stores with outstanding WAL frames.
- Future (`schema_version > 5`) or inconsistent layouts fail closed prior to any write.
- All ten injected upgrade faults are before the commit boundary. An error after the schema marker changes still rolls the transaction back. After a committed upgrade, close all connections before an explicit `restoreHostedSqliteFromBackup` with `expectedBackupSha256`.
- Each restore advances the epoch beyond both the live and backed-up values. It retires active leases and pending waiters. Reconcile the affected lobby's external operations before resuming work. A filesystem restore cannot undo a remote action.
- Restoring a backup enforces `409 RECONCILIATION_REQUIRED` on in-flight external actions and explicitly reports `dbRestoreDoesNotReverseExternalActions: true`.
