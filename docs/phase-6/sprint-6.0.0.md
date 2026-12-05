<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 6.0.0 — Pure-Node Living Memory & Knowledge Graph (`AO-6A`)

## Goal
Replace shell/`jq`-dependent memory, facts, and graph tooling with a zero-dependency cross-platform `@agent-os/memory` workspace package backed by Node 22 `node:sqlite` (WAL + FTS5) so Memory & Knowledge Graph work identically on Windows, macOS, Linux, and non-Git desktop workspaces.

## Deliverables
1. New workspace package `packages/memory/` (`@agent-os/memory`):
   - `sqlite-memory-store.ts`: `MemoryStore` using `node:sqlite` (`WAL`, `memory_entries` + `memory_entries_fts`, `temporal_facts`, `failure_episodes`, `graph_edges`), mandatory `redactSensitiveText()` on all writes, pin/forget toggles, JSONL import/export compatibility with `agent-os/facts.jsonl`.
   - `contradiction-detector.ts`: detects conflicting active `(subject, predicate, object)` facts and supports resolution (`supersede` / `forget`).
   - `dependency-graph.ts`: pure-Node static import/link scanner (`.ts`, `.tsx`, `.js`, `.mjs`, `.rs`, `.md`), incremental update, `agent-os/graph.json` export, and 1-hop/2-hop `computeBlastRadius(changedFiles)` — zero `bash` or `jq`.
2. Update `agent-os/scripts/self-learning-review.mjs` to use the pure-Node graph builder when `jq`/bash is unavailable (eliminating `ERROR: jq is required` on Windows post-merge).
3. Verification suite `agent-os/scripts/verify-memory-v3.ts` (`npm run verify-memory-v3`, wired into `verify-all`).

## Acceptance Criteria
- `npx tsc -b` passes cleanly with `packages/memory` in root workspaces & `tsconfig.json`.
- `npm run verify-memory-v3` passes on both `ubuntu-latest` and `windows-latest` with zero `bash`/`jq` calls.
- Secret redaction, FTS5 search, temporal fact filtering, contradiction detection, and blast-radius queries all verified.
