<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 6.1.0 — Task-Scoped Hybrid Recall, Episodic Failure Memory & Memory Inspector (`AO-6B`)

## Goal
Upgrade agent spawn context from static top-100-line diary slicing to ranked task-scoped hybrid recall with proactive episodic failure warnings, and give humans full visibility and control via a Panel **Memory Inspector**.

## Deliverables
1. `packages/memory/src/hybrid-recall.ts`:
   - Combines FTS5 BM25 + sparse TF-IDF cosine + pinned boost + path/blast-radius overlap + temporal fact validity + recency decay within a strict character/token budget.
   - Injects matching `failure_episodes` into a dedicated `## Warnings from Past Failures` section.
2. Wire `packages/relay/src/spawn-prompt-context.ts` to support task-scoped hybrid recall (`renderTaskAwareMemoryContext`) while preserving 100% backward compatibility with `renderDiaryContext()`.
3. Panel REST API in `agent-os/scripts/agent-os-panel-server.ts`:
   - `GET /api/memory/search`, `POST /api/memory/entries`, `POST /api/memory/pin`, `POST /api/memory/forget`, `GET /api/memory/contradictions`, `POST /api/memory/contradictions/resolve`, `GET /api/memory/episodes`, `GET /api/memory/graph`.
4. Panel **Memory Inspector** UI module (`agent-os-panel/tabs/memory-inspector.js` wired into Panel UI & `verify-ui.ts`): search memories, inspect source provenance, resolve contradictions, view failure episodes, pin/forget in 1 click.

## Acceptance Criteria
- Task-scoped recall outranks unrelated diary entries, respects `maxChars`, excludes forgotten entries, and surfaces past failure warnings for touched files.
- `npm run verify-memory-v3` and `npm run verify-ui` pass cleanly on Ubuntu + Windows.
