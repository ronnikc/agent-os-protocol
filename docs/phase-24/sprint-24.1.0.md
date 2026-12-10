<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 24.1.0 — Roster Quality Auditor & Automated Catalog Sync (`AO-24B`)

[Phase 24 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Eliminate manual catalog drift and prove mathematically that expanding to 100 agents × 100 skills adds zero thin duplicates, zero dangling skill links, and zero orphan skills by shipping `packages/protocol-core/src/roster-auditor.ts`, `agent-os roster audit`, and `scripts/sync-roster-catalog.mjs`.

## Deliverables

1. **Deterministic Roster Auditor (`packages/protocol-core/src/roster-auditor.ts` + `index.ts` exports):**
   - `auditAgentRoster({ rootDir, maxJaccardOverlap = 0.55 })`:
     - Parses every `agent-os/sub-agents/agents/*.md`, `agent-os/sub-agents/skills/*/SKILL.md`, and `agent-os-panel/presets.json`.
     - Validates required frontmatter/sections (`Title`, `Keywords`, `Slug`, `Scope`, `## Available Skills`, `## Startup Protocol`, `## Key Rules`, `## Verification Evidence`).
     - Enforces zero dangling skill references (`ROSTER_DANGLING_SKILL_REF`), zero orphan skills (`ROSTER_ORPHAN_SKILL`), unique slugs, and valid preset agent references (`ROSTER_UNKNOWN_PRESET_AGENT`).
     - Computes pairwise normalized Jaccard similarity across all agent pairs and fails closed (`ROSTER_EXCESSIVE_OVERLAP`) if any pair exceeds `maxJaccardOverlap`.
     - Emits canonical `rosterAuditSha256`.
2. **CLI Command (`agent-os/scripts/roster-audit-cli.ts`, wired in `bin/agent-os.mjs`):**
   - `agent-os roster audit [--json] [--max-overlap 0.55]`
3. **Single-Source-of-Truth Catalog Synchronizer (`scripts/roster-taxonomy.mjs` + `scripts/sync-roster-catalog.mjs`):**
   - Deterministically generates/updates:
     - `agent-os-panel/agents-list.json`
     - `agent-os/sub-agents/README.md`
     - `agent-os/sub-agents/skills/README.md`
     - Marker-bounded roster & skills catalog blocks in `apps/website/index.html`
   - Supports `--check` mode for CI drift detection without modifying files.
4. **Verification Gate (`agent-os/scripts/verify-roster-auditor.ts`, `npm run verify-roster-auditor`):**
   - Proves offline: (1) live shipped repo passes `auditAgentRoster` cleanly; (2) synthetic fixture with missing skill fails closed (`ROSTER_DANGLING_SKILL_REF`); (3) synthetic orphan skill fails closed (`ROSTER_ORPHAN_SKILL`); (4) synthetic duplicate agent fails closed (`ROSTER_EXCESSIVE_OVERLAP`); (5) `node scripts/sync-roster-catalog.mjs --check` passes with zero drift.

## Exit Criteria

- `npm run verify-roster-auditor`, `npm run verify-launch`, and `npm run verify-ui` pass 100% on dual-OS CI.
- All 75 shipped agents and 99 skills pass `sync-roster-catalog.mjs --check` with zero manual HTML/JSON drift.
