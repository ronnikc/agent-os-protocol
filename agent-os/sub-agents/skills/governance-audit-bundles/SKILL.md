Title: Governance Audit Bundles & OTel Receipt Attribution
Keywords: audit-bundle, governance-audit, hash-chain, secret-free, otel, opentelemetry, sqlite-wal, audit-cli, compliance, provenance
Agents: security, backend, lobby-architect, release, incident-responder, finops-steward
When to use: When exporting or verifying tamper-evident `.agent-os-audit.json` Governance Audit Bundles, attaching `DecisionReceipt` digests to OpenTelemetry OTLP/JSON spans, operating the `agent-os audit export|verify` CLI, or migrating Local Panel state to SQLite WAL (`SqliteLobbyStore`).
Version: 1.0.0
Last updated: 2026-12-07

Export, verify, and operate tamper-evident, secret-free Governance Audit Bundles (`.agent-os-audit.json`), OpenTelemetry receipt attribution, and durable SQLite WAL Local Lobby storage introduced in Phase 10.

---

## Workflow

### Step 1 — Export secret-free Governance Audit Bundles
- Programmatically via `@agent-os-protocol/protocol-core`: `exportGovernanceAuditBundle({ workspaceName, lobbyId, events, decisionReceipts, mandateSummaries, paymentReceipts })`.
- Via Local Panel API / Ops Cockpit: `GET /api/ops/audit-bundle` (or click **Export Governance Audit Bundle** in Ops Cockpit).
- Via CLI: `agent-os audit export [--store <path>] [--receipts <json>] [--out governance.agent-os-audit.json]`.
- Every entry is linked in a SHA-256 hash chain (`prevHash` → `entryHash` → `chainHeadHash`) and sealed with top-level `bundleSha256`. All forbidden secret keys and inline token patterns (`sk-*`, `ghp_*`, `AKIA*`, PEM private keys) are automatically stripped/redacted.

### Step 2 — Offline tamper-evident verification (fail-closed)
- Programmatically: `verifyGovernanceAuditBundle(bundle)` checks schema version, scans the entire bundle for secret contamination, recomputes every chain `entryHash` and `chainHeadHash`, checks `bundleSha256`, and cryptographically re-verifies all Ed25519 & ES256 `DecisionReceipt` records.
- Via CLI: `agent-os audit verify <bundle.json> [--json]` — exits `0` on valid bundles and `1` on broken chains, checksum mismatches, secret leaks, or invalid signatures.

### Step 3 — OpenTelemetry DecisionReceipt attribution
- `exportOpenTelemetryTraces()` (`@agent-os/lobby-server`) emits `agent_os.decision_receipt` spans and attaches `agent_os.decision_receipt.payload_digest`, `agent_os.terms_digest`, and `agent_os.mandate_ref` to both receipt spans and attributed outcome spans (`GET /api/ops/otel`).

### Step 4 — Durable SQLite WAL storage & JSON migration
- Local Panel uses `createResilientLocalLobbyStore()` backed by `SqliteLobbyStore` (`node:sqlite` WAL mode with indexed `messages`, `tasks`, `events`, and `lobby_requests` tables).
- Legacy `local-lobby-store-*.json` files migrate losslessly via `migrateJsonLobbyToSqlite(jsonPath, sqlitePath)` without modifying the original JSON backup.

---

## Input Schema

```yaml
input:
  operation:
    type: string
    required: true
    enum: [export_bundle, verify_bundle, export_otel, migrate_sqlite]
  bundle_path:
    type: string
    required: false
    description: "Target .agent-os-audit.json file path for export or offline verification"
  store_path:
    type: string
    required: false
    description: "SQLite or legacy JSON lobby store path"
```

## Output Schema

```yaml
output:
  valid: { type: boolean }
  bundle_sha256: { type: string }
  chain_length: { type: integer }
  verified_receipts: { type: integer }
  secret_clean: { type: boolean }
```

## Quality Gate

- `verifyGovernanceAuditBundle()` fails closed on broken hash chains, checksum tampering, secret injection, or invalid `DecisionReceipt` signatures.
- `agent-os audit verify` returns exit `0` on valid bundles and exit `1` on tampered bundles.
- OTel export includes `agent_os.decision_receipt.payload_digest`, `agent_os.terms_digest`, and `agent_os.mandate_ref` without leaking secrets.
- `npm run verify-audit-bundle` and `npm run verify-signed-execution` pass cleanly.

## Chain Metadata

```yaml
chain_metadata:
  skill_slug: "governance-audit-bundles"
  stage: "S4"
  suggested_next:
    - slug: "verifiable-decision-receipts"
      stage: "S4"
      reason: "Verify individual operator DecisionReceipts against original verbatim terms"
    - slug: "audit-trail-verification"
      stage: "S4"
      reason: "Confirm state-changing backend services emit all expected audit events"
```

## Error Handling

- `FORBIDDEN_KEY_DETECTED` or `SECRET_VALUE_DETECTED` → strip credentials before re-exporting; never distribute contaminated audit archives.
- `CHAIN_ENTRY_HASH_MISMATCH` or `BUNDLE_SHA256_MISMATCH` → treat the archive as tampered and escalate to `security` / `incident-responder`.
- `concordium-account` warning during offline verify → supply on-chain `AccountInfo` snapshot via `verifyDecisionReceiptConcordium()` or `agent-os verify-receipt --account-info`.
