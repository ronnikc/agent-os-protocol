<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 18.4.0 — Production SQLite WAL Lobby Store & Unified `agent-os doctor --full` (`AO-18E`)

## Goal
Upgrade hosted `lobby-server` from flat JSON file rewrites (`lobby-store-db.json`) to crash-safe **SQLite WAL** by default with automatic lossless migration, and ship unified **`agent-os doctor --full`** diagnostics across the entire integrated stack.

## Deliverables
1. **Hosted Lobby SQLite WAL Store (`packages/lobby-server/src/sqlite-lobby-store.ts`):**
   - `AGENT_OS_LOBBY_STORE_BACKEND=sqlite|postgres|json` selector (defaulting to `sqlite` in `deploy/ecosystem.config.cjs`, keeping `json` fallback).
   - Pure-Node `node:sqlite` WAL (`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;`).
   - Atomic, idempotent one-time migration: on first boot with `sqlite`, imports all lobbies, sealed provider keys, tasks, requests, KB entries, integrations, and nicknames from `lobby-store-db.json`, verifies exact counts, and preserves the legacy JSON as `.migrated.bak`.
   - Exposes `{ storeBackend, storeSchemaVersion, migratedFromJson }` on `GET /health` (zero secrets).
2. **Unified `agent-os doctor --full` (`agent-os/scripts/setup-cli.ts`):**
   - Single-command stack check covering Node 22, OS Sandbox backend (`seatbelt`/`bwrap`/`CreateJobObjectW`), Browser CDP binary availability, Local LLM endpoints (Unsloth/Ollama/LM Studio) & masked BYOK env status, Lobby store backend health, `mcp-proxy` readiness, CycloneDX SBOM freshness, and optional `--online` read-only Concordium RPC + Fizzl `/supported` reachability.
3. **Verification (`agent-os/scripts/verify-lobby-sqlite-migration.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Seeds a realistic legacy `lobby-store-db.json` (lobbies, sealed keys, tasks, requests, KB, integrations), migrates atomically into SQLite WAL, asserts 100% lossless round-trip across simulated restart + crash recovery, verifies `/health` telemetry, and validates `agent-os doctor --full --json` offline.
