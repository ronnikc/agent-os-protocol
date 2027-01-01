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
- **SQLite WAL `v5`:** Persists identical fairness tables (`fleet_fairness_pools`, `fleet_tenant_policies`, `fleet_slot_leases`, `fleet_fairness_rounds`) alongside legacy tables.
- **Migration Credential Separation:** Paired-node migration uses dedicated mutual-Ed25519 paired-node transport credentials (`docs/phase-51/operator-setup.md`). Local `agent-os serve-local` instances run strictly on each host's loopback interface and MUST NEVER be granted paired-node migration credentials.

---

## 3. Atomic `SQLite WAL v3/v4 → v5` Migration & Rollback Safety

- Before mutating a `v3` or `v4` SQLite WAL store, the migrator quiesces writers, checkpoints committed WAL frames, writes an exclusive SHA-256-verified backup outside any Git checkout (`0o700`/`0o600`, refusing symlinks and hardlinks), migrates atomically inside a staged/transactional flow (`v3 → v4 → v5` or `v4 → v5`), and verifies legacy rows, owners, roles, decisions, outbox attempts, reservations, and paused actors before committing.
- Future (`schema_version > 5`) or inconsistent layouts fail closed prior to any write.
- Any injected or real fault before/after durable steps rolls back atomically to the verified backup.
- Restoring a backup enforces `409 RECONCILIATION_REQUIRED` on in-flight external actions and explicitly reports `dbRestoreDoesNotReverseExternalActions: true`.
