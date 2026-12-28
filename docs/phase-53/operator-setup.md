<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 53 (`v7.6.0`) — Operator & External Verifier Setup Guide

This guide covers operator setup for the Phase 53 cross-organization verification, PostgreSQL 16+ multi-worker governance plane, regional residency controls, and guarded voice ergonomics.

## 1. External Cross-Organization Offline Verification (No AOS Account Required)

An external recipient receives:
1. A signed `SignedDeliveryRecordEnvelope` JSON file (full or recipient-redacted).
2. The originating organization's **out-of-band pinned Ed25519 SPKI PEM public key** (never trust a public key solely because it is embedded inside the delivery JSON!).

### Option A — Standalone Node CLI (`agent-os verify-delivery`)
```bash
npx agent-os verify-delivery ./delivery-record.json \
  --trusted-key ./org-trusted-signer.pem \
  --max-age-seconds 86400 \
  --json
```
- Executes **zero bundled code** and makes **zero network calls**.
- Refuses symlinks and hardlinks on input files.
- Emits four independent verdicts (`integrity`, `coverage`, `freshness`, `reproduction`) and exits non-zero if `integrity !== 'verified'`, `coverage !== 'complete'`, or `freshness !== 'fresh'`.

### Option B — Independent Pure-Stdlib Python Verifier (Zero Dependencies)
```bash
python -m agent_os_bridge.delivery_record ./delivery-record.json \
  --trusted-key ./org-trusted-signer.pem \
  --max-age-seconds 86400 \
  --json
```
- Uses only Python standard library + bundled RFC 8032 Ed25519 verification (`sdks/python/agent_os_bridge`).

### Option C — Air-Gapped Browser Reader (`/verify/`)
- Open `https://agent-os-protocol.com/verify/` (or save the static page locally; strict `connect-src 'none'` CSP guarantees zero network calls).
- Paste or upload the `SignedDeliveryRecordEnvelope` JSON and paste the pinned Ed25519 public key (hex, base64url, or SPKI PEM).
- Inspect all four separate verdict badges (`Integrity`, `Coverage`, `Freshness`, `Reproduction`), the explicit **Redaction / Omission Manifest**, and the **Requires Live Lookup** list.

## 2. Multi-Worker Transactional PostgreSQL 16+ Governance Plane (`P15`)

Single-node deployments continue using zero-dependency SQLite WAL (`node:sqlite`). Horizontally scaled Hosted Lobby deployments attach a PostgreSQL 16+ database:

```bash
export AGENT_OS_LOBBY_POSTGRES_URL="postgres://agentos:<password>@127.0.0.1:5432/agentos"
```

### Schema & Transactional Isolation
- `PostgresGovernancePlane.initializeSchema()` provisions idempotent governance tables (`agent_os_gov_model_pricing`, `agent_os_gov_budgets`, `agent_os_gov_reservations`, `agent_os_gov_consumed_receipts`, `agent_os_gov_residency_policies`, `agent_os_gov_audit_log`).
- Every monetary reservation runs inside a single PostgreSQL transaction acquiring `pg_advisory_xact_lock(hash(budget_id))` + `SELECT ... FROM agent_os_gov_budgets WHERE budget_id = $1 FOR UPDATE` so two concurrent workers racing for the last `$0.50` of a `$1.00` cap never double-reserve (`1` atomic `201` + `1` `429 budget_exceeded`).
- Unpriced models fail closed (`403 model_unpriced`) prior to reserving funds or invoking any provider.
- Interrupted external calls marked `unknown_outcome` keep their reservation locked (`409 RECONCILIATION_REQUIRED`) until explicitly reconciled (`reconcileSettled` or `reconcileReleased`).

### Local PostgreSQL 16+ Verification Command
```bash
# Against a real PostgreSQL 16+ database:
AGENT_OS_TEST_POSTGRES_URL="postgres://agentos:agentos@127.0.0.1:5432/agentos_test" \
AGENT_OS_REQUIRE_LIVE_POSTGRES=1 \
npm run verify-phase53-postgres-governance
```
In GitHub Actions, `.github/workflows/verify.yml` runs the `postgres-governance` job automatically against a real `postgres:16-alpine` service container with `AGENT_OS_REQUIRE_LIVE_POSTGRES=1`.

## 3. End-to-End Prompt & Trace Residency
- Configure each tenant's regional residency policy (`allowedRegions`, `requirePromptRedactionInTraces`, `allowedCollectorHosts`).
- Both model dispatch and `exportResidencyCheckedOtlpTraces()` fail closed (`403 RESIDENCY_VIOLATION`) if the target model region or OTLP collector region/host falls outside the tenant policy.

## 4. Guarded Voice Ergonomics (`VOICE_CANNOT_SIGN`)
- Voice input defaults to disabled or strictly loopback local STT/TTS (`127.0.0.1` / `localhost`).
- Voice transcripts can request status summaries, draft editable tasks, brief the Boss Agent, navigate between allowlisted read views (`home`, `projects`, `threads`, `review`, `learning`, `machines`), or open an approval modal for visual inspection.
- Voice input can **never** sign, approve, merge, release, publish, export, pay, transfer, or revoke (`403 VOICE_CANNOT_SIGN`).
