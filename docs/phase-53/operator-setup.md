<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 53 (`v7.6.0`) — Operator & External Verifier Setup Guide

This guide covers operator setup for the Phase 53 cross-organization verification, PostgreSQL 16+ multi-worker governance plane, regional residency controls, and guarded voice ergonomics.

## 1. External Cross-Organization Offline Verification (No AOS Account Required)

An external recipient receives:
1. A signed `SignedDeliveryRecordEnvelope` JSON file (full or recipient-redacted).
2. The originating organization's **out-of-band pinned Ed25519 SPKI PEM public key** (never trust a public key solely because it is embedded inside the delivery JSON!).

Use a previously installed and built checkout with dependencies available locally for the Node command. The repository CLI uses `tsx`.

### Option A — Standalone Node CLI (`agent-os verify-delivery`)
```bash
node bin/agent-os.mjs verify-delivery ./delivery-record.json \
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
- Open `https://agent-os-protocol.com/verify/` (or save the static page locally; the reader uses local assets and a `connect-src 'none'` policy).
- Paste or upload the `SignedDeliveryRecordEnvelope` JSON and paste the pinned Ed25519 public key (hex, base64url, or SPKI PEM).
- Inspect all four separate verdict badges (`Integrity`, `Coverage`, `Freshness`, `Reproduction`), the explicit **Redaction / Omission Manifest**, and the **Requires Live Lookup** list.

### Prepare a recipient copy

After verifying a complete original, open **Prepare a recipient copy**. Enter the recipient, authorizer and reason, select the field and sign locally. Inspect the copy before sharing. A selected path could also appear in another field. Send the displayed one-time public key through an independently authenticated channel. This key attests to the new copy, and the source hash links to the original. The key cannot establish the identity of the original signer. For an organization-managed key, use `createRedactedDeliveryExport` with a trusted source key and approved export identity. Re-export from the original to preserve the full omission history.

## 2. Multi-Worker Transactional PostgreSQL 16+ Governance Plane (`P15`)

Single-node deployments continue using zero-dependency SQLite WAL (`node:sqlite`). Horizontally scaled Hosted Lobby deployments attach a PostgreSQL 16+ database:

```bash
export AGENT_OS_LOBBY_POSTGRES_URL="postgres://agentos:<password>@127.0.0.1:5432/agentos"
```

### Schema & Transactional Isolation
- `PostgresGovernancePlane.initializeSchema()` provisions idempotent governance tables (`agent_os_gov_model_pricing`, `agent_os_gov_budgets`, `agent_os_gov_reservations`, `agent_os_gov_consumed_receipts`, `agent_os_gov_residency_policies`, `agent_os_gov_outbox`).
- Every monetary reservation runs inside a single PostgreSQL transaction acquiring `pg_advisory_xact_lock(hash(budget_id))` + `SELECT ... FROM agent_os_gov_budgets WHERE budget_id = $1 FOR UPDATE` so two concurrent workers racing for the last `$0.50` of a `$1.00` cap never double-reserve (`1` atomic `201` + `1` `429 budget_exceeded`).
- Unpriced models fail closed (`403 model_unpriced`) prior to reserving funds or invoking any provider.
- Interrupted external calls marked `unknown_outcome` keep their reservation locked (`409 RECONCILIATION_REQUIRED`) until explicitly reconciled (`reconcileUnknownOutcome` with `outcome` set to `settled` or `released`).

A database connection alone does not mediate calls. Bind `tenantId` to the authenticated tenant at the service boundary. Set an explicit residency policy and register pricing before admitting work. `createOrResetBudget` can adjust a cap while preserving commitments and operation history. It rejects reassignment and caps below committed spend.

Reserve and persist the dispatch ticket atomically with `reserveModelCall`. Use `listOpenDispatches(tenantId, afterOperationId)` to recover up to 100 open tickets in operation ID order. Resume after the last ID and rescan from the start on the next pass. Payloads stay in the tenant store. Check the model and region against the ticket. A claimed or unknown ticket is for reconciliation only. Call `claimDispatch` with the same tenant, budget and operation immediately before sending to the registered model. Only the winning worker may dispatch. A failed claim never authorizes a retry. Mark a lost response or an interrupted claim as unknown, verify the provider outcome, then reconcile once. Use a new operation ID only after confirmed release. `consumeDecisionReceipt` tracks replay after independent receipt verification. The store does not authenticate signatures itself.

### Local PostgreSQL 16+ Verification Command
```bash
# Use a disposable PG16+ database with CREATE SCHEMA privileges.
AGENT_OS_TEST_POSTGRES_URL="postgres://agentos:agentos@127.0.0.1:5432/agentos_test" \
AGENT_OS_REQUIRE_LIVE_POSTGRES=1 \
npm run verify-phase53-postgres-governance
```
In GitHub Actions, `.github/workflows/verify.yml` runs the `postgres-governance` job automatically against a real `postgres:16-alpine` service container with `AGENT_OS_REQUIRE_LIVE_POSTGRES=1`.

## 3. End-to-End Prompt & Trace Residency
- Pin an HTTPS collector by hostname on port 443 at `/v1/traces`. Supply its region from trusted infrastructure configuration. The helper constructs a payload locally. The transport must retain the approved endpoint and disable redirects.
- Configure each tenant's regional residency policy (`allowedRegions`, `requirePromptRedactionInTraces`, `allowedCollectorHosts`).
- Both model dispatch and `exportResidencyCheckedOtlpTraces()` fail closed (`403 RESIDENCY_VIOLATION`) if the target model region or OTLP collector region/host falls outside the tenant policy.

## 4. Guarded Voice Ergonomics (`VOICE_CANNOT_SIGN`)
- Voice input defaults to disabled or strictly loopback local STT/TTS (`127.0.0.1` / `localhost`).
- Voice transcripts can request status summaries, draft editable tasks, brief the Boss Agent, navigate between allowlisted read views (`home`, `projects`, `threads`, `review`, `learning`, `machines`), or open an approval modal for visual inspection.
- Voice input can **never** sign, approve, merge, release, publish, export, pay, transfer, or revoke (`403 VOICE_CANNOT_SIGN`).
