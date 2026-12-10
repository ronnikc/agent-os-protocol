<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 25.4.0 — Self-Healing Ops, Safe `doctor --fix` & Digest-Preserving Memory Compaction (`AO-25E`)

[Phase 25 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Keep long-running Agent OS Protocol workspaces fast, clean, and cryptographically intact with dry-run-first safe self-healing (`agent-os doctor --fix`), digest-preserving SQLite FTS5 & execution-trace compaction (`agent-os memory compact`), and a live read-only **System Health Strip** in the Panel.

## Deliverables

1. **Safe Self-Healing Engine (`agent-os/scripts/doctor-fix.ts`, wired into `agent-os doctor --fix`):**
   - Evaluates safe, deterministic remediation actions in `--dry-run` mode by default; requires explicit `--apply` to execute:
     1. Prune orphaned/stale `.pid` and `.lock` files whose PID is no longer alive.
     2. Run `PRAGMA wal_checkpoint(TRUNCATE)` and `PRAGMA integrity_check` on local SQLite WAL databases when WAL size exceeds threshold.
     3. Detect and repair drifted `agent-os-panel/agents-list.json` via `sync-roster-catalog.mjs`.
     4. Clear expired temporary files inside `.agent-os/cache/`.
   - **Hard Protection Guard (`DOCTOR_FIX_FORBIDDEN_TARGET`):** Any target path resolving to `.vault-device-key`, `.env*`, wallet vaults, `mandates/`, `receipts/`, or `.agent-os-audit.json` is unconditionally rejected before any filesystem operation.
2. **Digest-Preserving Memory & Trace Compactor (`packages/memory/src/memory-compactor.ts` + CLI `agent-os memory compact`):**
   - Deduplicates identical normalized FTS5 diary entries while preserving earliest creation timestamp, latest update timestamp, and provenance links.
   - Compacts execution trace entries older than `--older-than-days` into a gzipped JSONL archive while writing a deterministic **Compaction Anchor Record** (`compactedFromIndex`, `compactedToIndex`, `archivedTraceCount`, `preservedChainHeadSha256`, `archiveSha256`).
   - Verifies pre-compaction and post-compaction SHA-256 audit chain roots; rolls back atomically and throws `COMPACT_CHAIN_BREAK_PREVENTED` on any integrity mismatch.
3. **Panel System Health Endpoint & Strip:**
   - `GET /api/ops/system-health` in `agent-os/scripts/panel-routes/ops-routes.ts` (loopback-only, zero secrets/env vars): returns Node RSS MB, uptime seconds, SQLite WAL byte count, pending safe doctor-fix count, last compaction timestamp, and configured probe summary.
   - Compact **System Health Strip** rendered in `agent-os-panel/tabs/control-plane-live.js`.
4. **Verification Gate (`agent-os/scripts/verify-self-healing-ops.ts`, `npm run verify-self-healing-ops`):**
   - Proves offline in an isolated temp workspace: (1) `doctor --fix` dry-run reports stale lock + oversized WAL without mutating disk; (2) `--apply` cleans stale lock + checkpoints WAL cleanly; (3) attempting to target `.vault-device-key`, `.env`, or `.agent-os-audit.json` fails closed with `DOCTOR_FIX_FORBIDDEN_TARGET`; (4) `memory compact` deduplicates FTS5 rows & archives aged traces while keeping audit chain verification 100% valid, and simulated tamper triggers rollback (`COMPACT_CHAIN_BREAK_PREVENTED`); (5) `GET /api/ops/system-health` returns 200 with zero leaked secret fields.

## Exit Criteria

- `npx tsc -b`, `npm run typecheck-scripts`, `npm run verify-self-healing-ops`, `npm run verify-memory`, `npm run verify-panel-live`, and `npm run verify-ui` pass on Ubuntu and Windows CI.
