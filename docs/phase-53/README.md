<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 53 (`v7.6.0`) — Cross-Organization Verification, SDK v2 & Multi-Worker Governance

**Base Release:** `v7.5.0` (`54de996c728cb1a9d93f17a3f226419f6ef1a44d`, published via `publish-sdk` `52358165292` and verified live across all 3 origins via `Deploy sites` `52365768492`)  
**Target Minor Release:** `v7.6.0`  
**Roadmap Reference:** `docs/roadmap-v7.1-to-v8.0.md` — Phase 53 (`P07` Pinned-Schema Governed MCP Typed Client, `P15` Transactional PostgreSQL 16+ Multi-Worker Governance & End-to-End Residency, `P16` Completed Mechanized Formal Verification Models & Multi-Store Trace Replay, `P21` Unified SDK v2 4-Language Contracts & Guarded Voice Ergonomics, plus Delivery Record `v1.0` Cross-Org Offline Verification)

## User Outcome
Hand a completed **Delivery Record `v1.0`** to an external team that has **zero access to the originating AOS account** and let them verify `integrity`, `coverage`, `freshness`, and `reproduction` strictly offline (`0` code execution, `0` provider calls) using an independent CLI, air-gapped `/verify/` browser reader, or independent second-language verifier — while running multi-worker Hosted governance cleanly against transactional **PostgreSQL 16+** alongside SQLite WAL with fail-closed `403 model_unpriced`, atomic `429 budget_exceeded`, prompt+trace residency enforcement, completed formal kernel models replayed against real stores, pinned-schema governed MCP typed clients, and strictly guarded voice ergonomics (`VOICE_CANNOT_SIGN`).

## Non-Negotiable Security & Honesty Invariants
1. **Delivery Record `v1.0` 4-Verdict Separation & Zero-Trust Offline Verification:**
   - Normative specification published at [`spec/v1/delivery-record-v1.md`](../../spec/v1/delivery-record-v1.md).
   - Verifiers execute **zero bundled code**, make **zero network/provider calls**, and emit **four strictly separate verdicts** — never collapsing them into one green checkmark:
     - `integrity`: `'verified' | 'tampered' | 'untrusted' | 'invalid'`
     - `coverage`: `'complete' | 'incomplete_omissions' | 'missing_required_checks' | 'invalid'`
     - `freshness`: `'fresh' | 'stale' | 'live_lookup_required'` (always disclosing `requiresLiveLookup` for revocations, current permissions, and live CI head)
     - `reproduction`: `'verified_reproduced' | 'reproducible' | 'reproduction_mismatch' | 'not_reproducible'`
   - Self-supplied unknown signer keys fail closed (`integrity: 'untrusted'`, `DELIVERY_SIGNER_UNTRUSTED`) even when the embedded signature matches the embedded key.
   - Modified bytes fail closed (`integrity: 'tampered'`, `DELIVERY_RECORD_TAMPERED` / `DELIVERY_SIGNATURE_INVALID`).
   - Recipient-scoped redacted exports require explicit operator authorization, bind `source_record_sha256`, record every omission with SHA-256 hash + `is_required_evidence` flag in `redaction_manifest`, and surface withheld required evidence as `coverage: 'incomplete_omissions'` (`DELIVERY_EVIDENCE_WITHHELD`) even when `integrity === 'verified'`.
   - CLI file inputs refuse symlinks and hardlinks (`lstat.isSymbolicLink() || lstat.nlink !== 1`).
2. **Independent Second-Language Verifier & 4-Language SDK v2 Conformance (`P21`):**
   - Pure-stdlib Python verifier (`sdks/python/agent_os_bridge/agent_os_bridge/delivery_record.py` + `python -m agent_os_bridge.delivery_record`) independently verifies the identical signed Delivery Record envelopes and golden conformance vectors (`spec/conformance/delivery-record-v1.json`).
   - Shared 4-language handoff & delivery-result conformance suite (`spec/conformance/sdk-v2-handoff-result-v1.json`) verified identically across **TypeScript, Python, Go, and Rust** (`verify-go-sdk.yml` & `verify-desktop-rust.yml` on Ubuntu and Windows).
3. **Pinned-Schema Governed MCP Typed Client (`P07`):**
   - Generates and executes a typed MCP client bound to a pinned JSON Schema manifest (`schemaSha256`) routed directly through `McpGovernanceProxy` / `evaluateGovernPolicy` / `GovernBudgetLedger`.
   - Runtime tool-list or schema drift fails closed (`MCP_SCHEMA_DRIFT_DETECTED`), invalid arguments fail closed before transport (`MCP_TYPED_INPUT_INVALID`), and mutating tools require verified single-use `DecisionReceipt`s.
4. **Transactional Multi-Worker PostgreSQL 16+ Governance & Residency (`P15`):**
   - Authoritative `PostgresGovernancePlane` alongside `SqliteGovernancePlane` enforces identical transactional invariants:
     - `403 model_unpriced` for unknown/unpriced models before opening a reservation.
     - Atomic `429 budget_exceeded` via PostgreSQL `SELECT ... FOR UPDATE` + `pg_advisory_xact_lock`: two real concurrent worker connections racing for the last `$0.50` of a `$1.00` budget result in strictly 1 reservation and 1 `429 budget_exceeded`.
     - Single-use `DecisionReceipt` replay rejection (`409 RECEIPT_REPLAYED`) across concurrent workers.
     - Unknown external outcome locks the reservation (`409 RECONCILIATION_REQUIRED`) until reconciled (`reconcileUnknownOutcome` with `settled` or `released`), guaranteeing zero double settlement or over-budget retry.
     - End-to-end prompt + trace regional residency (`403 RESIDENCY_VIOLATION` if prompt target OR OTLP collector URL/region violates tenant residency policy) with secret & prompt scrubbing in `exportResidencyCheckedOtlpTraces`.
   - Dedicated CI job `postgres-governance` in `.github/workflows/verify.yml` runs against a real `postgres:16-alpine` service container with `AGENT_OS_REQUIRE_LIVE_POSTGRES=1` (failing closed if Postgres is unavailable; local runs without a Postgres daemon honestly report `[SKIP-NO-PG-DAEMON]` while still running real SQLite WAL parity).
5. **Completed Mechanized Formal Models & Cross-Store Replay (`P16`):**
   - Publishes `v1.1.0` policy-kernel models (`spec/formal/policy-kernel-v1.md`, `spec/formal/v1.1/*.json`) and canonical witness/adversarial trace bundle (`spec/formal/policy-kernel-v1.1-traces.json`) replayed against real TypeScript, SQLite, PostgreSQL 16+, Python, Go, and Rust verifiers (`modelProofDoesNotReplaceRuntimeChecks: true`).
6. **Guarded Voice Ergonomics (`P21`):**
   - Restricts voice intents strictly to status summaries, editable task drafts, boss briefings, allowlisted UI navigation (`navigate_view`), and opening approval modals (`open_approval_modal`). `VOICE_CANNOT_SIGN` remains immutable for all approval, signing, merge, release, publish, export, payment, and revoke verbs.

## Sprint Breakdown (R-35 Linear Stack)
- **Sprint `53.0.0` (`sprint/53.0.0-baseline-docs`):** Phase 53 specification, traceability matrix, 6-class evidence register, operator setup guide (`docs/phase-53/`), and normative `spec/v1/delivery-record-v1.md`.
- **Sprint `53.0.1` (`sprint/53.0.1-delivery-record-verifier-and-redaction`):** `packages/protocol-core/src/delivery-record-verifier.ts`, `agent-os/scripts/verify-delivery-cli.ts` (`agent-os verify-delivery`), pure-stdlib Python second-language verifier (`sdks/python/agent_os_bridge/agent_os_bridge/delivery_record.py`), golden vectors (`spec/conformance/delivery-record-v1.json`), and `verify-phase53-delivery-verifier.ts`.
- **Sprint `53.0.2` (`sprint/53.0.2-sdk-v2-contracts-mcp-typed-voice`):** Shared 4-language handoff/result vectors (`spec/conformance/sdk-v2-handoff-result-v1.json`), TypeScript/Python/Go/Rust SDK v2 contracts (`packages/governance-bridge/src/sdk-v2-contract.ts`, `sdks/{python,go,rust}/`), pinned-schema governed MCP typed client (`packages/governance-bridge/src/typed-mcp-client.ts`), guarded voice navigation ergonomics (`packages/adapters/src/voice-provider.ts`), and `verify-phase53-sdk-mcp-voice.ts`.
- **Sprint `53.0.3` (`sprint/53.0.3-postgres-formal-and-verify-ui`):** Transactional `PostgresGovernancePlane` + `SqliteGovernancePlane` + residency-checked redacted OTLP (`packages/lobby-server/src/postgres-governance-plane.ts`, `otel-export.ts`), real `postgres:16-alpine` CI job (`postgres-governance` in `.github/workflows/verify.yml`), completed `v1.1.0` formal models + cross-store trace replay (`spec/formal/`, `formal-policy-checker.ts`), air-gapped `/verify/` 4-verdict Delivery Record UI (`apps/website/verify/`), `verify-phase53-postgres-governance.ts`, `verify-phase53-formal-and-verify-ui.ts`, and `npm run verify-phase53` wired at the front of `verify-all` + `tsconfig.scripts.json`.
- **Sprint `53.0.4`** [Independent review and consolidated fixes](https://github.com/ronnikc/agent-os-protocol/pull/877) add signed negative fixtures, browser recipient copies, strict MCP preflight, tenant-scoped outbox recovery and runtime trace tests. The [operator guide](operator-setup.md) explains key distribution and recovery. Release authorization and deployment remain separate.
