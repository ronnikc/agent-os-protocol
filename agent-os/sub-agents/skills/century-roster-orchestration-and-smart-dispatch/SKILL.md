Title: Century Roster Orchestration & SmartDispatch-100
Keywords: century-roster, 100-agents, 100-skills, smart-dispatcher, roster-audit, jaccard-overlap, sync-roster-catalog, team-presets, idf-routing, cohort-search
Agents: boss-agent, lobby-dispatcher, planning, solutions-architect
When to use: Orchestrate squads across the 128-agent roster and 26 team presets, audit overlap hygiene, benchmark IDF dispatch routing, and sync catalogs.
Version: 1.2.0
Last updated: 2026-12-15

# Century Roster Orchestration & SmartDispatch-100

## Overview

Governs Agent OS Protocol's **128 Specialist Agents × 128 Bundled Skills / 26 Team Presets** execution layer with mathematical rigor: zero dangling skill links, zero orphan skills, strict pairwise Jaccard non-overlap ceilings (`ROSTER_EXCESSIVE_OVERLAP`), sub-5ms IDF-weighted task routing (`routeTaskAcrossRoster`), and deterministic single-source-of-truth catalog synchronization across Panel, Markdown docs, and Website.

## Workflow

1. **Select a Curated Team Preset or Route Dynamically:**
   - Start from one of the 26 presets in `agent-os-panel/presets.json` (e.g., `concordium-smart-contracts`, `personal-commerce-and-multiwallet-launch`, `onchain-spend-policy-and-harness-reliability`, `autonomous-soc-blue-team`, `pqc-transition-and-cbom-squad`, `indie-game-studio`, `web3-gamemaster-leagues`, `sprint-full`, `commerce-identity`).
   - For ad-hoc work items, invoke IDF-weighted `routeTaskAcrossRoster(taskPrompt, agents, topK)` so domain-specific tasks route directly to the highest-signal specialist in `< 5 ms`.
2. **Audit Roster Hygiene Before Merging Any Agent or Skill Edit:**
   - Run `npx agent-os roster audit --json` (default `--max-overlap 0.55`).
   - Confirm `ok: true`, `0` dangling skill references (`ROSTER_DANGLING_SKILL_REF`), `0` orphan skills (`ROSTER_ORPHAN_SKILL`), `0` unknown preset slugs (`ROSTER_UNKNOWN_PRESET_AGENT`), and `0` overlap violations (`ROSTER_EXCESSIVE_OVERLAP`).
3. **Synchronize All Catalog Surfaces Deterministically:**
   - Run `node scripts/sync-roster-catalog.mjs` to regenerate `agent-os-panel/agents-list.json`, `agent-os/sub-agents/README.md`, `agent-os/sub-agents/skills/README.md`, and `apps/website/index.html`.
   - Verify CI drift gate via `node scripts/sync-roster-catalog.mjs --check`.
4. **Verify 100-Agent Routing Precision & Latency:**
   - Run `npm run verify-smart-dispatch-100` asserting `>= 85%` top-1 precision, `>= 95%` top-3 precision, and `< 5 ms` p95 latency across 100 canonical domain tasks.

## Input Schema

```yaml
action: audit | sync | route | compose-preset
taskPrompt: string
maxJaccardOverlap: number
presetId: string
```

## Output Schema

```yaml
ok: boolean
agentCount: integer
skillCount: integer
presetCount: integer
maxObservedOverlap: number
top1Precision: number
top3Precision: number
p95DispatchMs: number
rosterAuditSha256: string
```

## Quality Gate

- `npx agent-os roster audit --json` returns `ok: true` with `>= 128` agents, `>= 128` skills, and `>= 26` presets
- `node scripts/sync-roster-catalog.mjs --check` passes with `0 drift`
- `npm run verify-roster-auditor` passes (3/3)
- `npm run verify-smart-dispatch-100` passes (`>= 85%` top-1, `>= 95%` top-3, `< 5 ms` p95)
- `npm run verify-launch` and `npm run verify-ui` pass cleanly

## Chain Metadata

```yaml
slug: century-roster-orchestration-and-smart-dispatch
stage: S2
suggested_next:
  - task-routing
  - sprint-decomposition
  - concordium-smart-contract-development
```

## Error Handling

- If any new agent duplicates an existing specialist's scope (`ROSTER_EXCESSIVE_OVERLAP`), sharpen keywords/scope ownership or merge capabilities into the existing specialist rather than padding the roster.
- If `sync-roster-catalog.mjs --check` fails in CI, re-run `node scripts/sync-roster-catalog.mjs` and commit all 4 synchronized catalog files together.
