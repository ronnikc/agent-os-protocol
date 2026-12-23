<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 41.0.2 | Homepage and Canonical Catalog Discovery — Checkpoint A (`v6.4.0`)

[Phase overview](README.md) · [Prev: Sprint 41.0.1](sprint-41.0.1.md) · [Content & Claim Sources](content-and-claim-sources.md) · [Next: Sprint 41.0.3](sprint-41.0.3.md)

## 1. User Outcome & Owner

Ship the job-led homepage (concrete task with inspectable 4-agent sample team, `142 agents` / `142 skills` / `31 teams` canonical counts, `Clone and deploy`, distinct paths to observe/create/discover/install/develop) and generate canonical, searchable, shareable discovery pages for all **315 baseline records** (`142` agents, `142` skills, `31` teams) plus all Features sections, resolving source label discrepancies cleanly.

- **Responsible Owner:** Website & Catalog Lead
- **Dependencies:** Sprint `41.0.1`, `agent-os-panel/agents-list.json`, `agent-os/sub-agents/agents/`, `agent-os/sub-agents/skills/README.md`, `SKILL.md` files, `agent-os-panel/presets.json`.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Website & Catalog Lead** | Homepage job showcase, Features (`14` sections, `9` orchestration topics, `6` doc topics, `3` modes, `8` workflows, `17` visual tour entries), canonical 315-page catalog generator |
| **Data & CI Verification Engineer** | `verify-phase41-catalog-parity` checking slugs, memberships, categories, zero sample contamination, zero prompt leakage |
| **Accessibility Specialist** | Search/filter live announcements, zero-results state, keyboard tablists, filter restoration on browser Back |

## 2. Affected Files, States, Negative Cases & Technical Requirements

- **Affected files:** `apps/website/index.html`, `apps/website/app.js`, `apps/website/catalog/*` (or generated `/agents/`, `/skills/`, `/teams/` routes), `apps/website/features/*`, `agent-os/scripts/build-website-catalog.ts`, `agent-os/scripts/verify-phase41-catalog-parity.ts`.
- **Canonical generation rules (Section 08):**
  - Recompute totals dynamically from release sources (`142` agents, `142` skills, `31` teams). Never hardcode the 4-agent Lobby sample team (`Nordic Shopper`, `Scout`, `Ledger`, `Proof`) into the product catalog.
  - Include approved public fields only (zero system prompts, credentials, or internal configuration).
  - Resolve source differences deliberately: keep descriptive search terms for `create-loop`, `train`, and `compliance` (`audit-trail-verification`, `review-reception`), clearly distinguish **Related roles** from **Assigned skills**, resolve labels with maintainers, never emit broken profile links, and never infer runtime authority from a descriptive tag.
  - Capture current `6.x` screenshots for the 16 Visual Tour views + separate Agent ID card (never restoring retired classic UI).
- **C.1 API Contract Trace:** Static/generated canonical JSON/HTML endpoints `/catalog/agents.json`, `/catalog/skills.json`, `/catalog/teams.json` + individual shareable detail URLs `/agents/<slug>/`, `/skills/<slug>/`, `/teams/<slug>/`.
- **C.2 Form Completeness Gate:** Search & category filter bar preserves state in URL query params (shareable URLs + browser Back restoration), offers `Clear filters`, announces result counts via `aria-live="polite"`, and renders a helpful `"No matches"` empty state.
- **Pagination unwrap (R-23):** Defensively unwrap catalog collections (`res?.items ?? res?.data ?? []`) with accessible pagination across all 315 records (`W64-18`).
- **Error parsing pattern:** Parse missing/stale slug lookups (`err?.response?.data?.error || error.message || 'Record not found'`) into a clear 404 catalog card with `Back to Catalog` — never throwing blank screens.
- **Button loading state pattern:** Filter, search, and pagination controls reflect `disabled={loading}` when loading incremental pages.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Keyboard-navigable 4-agent hero switcher, Feature disclosures (`How it works`), Visual Tour gallery, and catalog filters; zero wallet prompts for discovery (`W64-01`, `W64-18`, `W64-19`).

## 3. Tests, Evidence, Rollback & Exclusions

- **Tests & Evidence:** `verify-phase41-catalog-parity` validates all 315 records, bidirectional team ↔ agent ↔ skill links, zero broken slugs, zero leaked system prompts, and zero sample agents in real catalog (`W64-01`, `W64-18`, `W64-19`).
- **Rollback:** Generator output is deterministic from committed source files; reverting restores previous generated assets cleanly.

| Item | Classification | Action |
|---|---|---|
| Embedding system prompts or private config in public catalog | Scope boundary | Strictly forbidden |
| Live hosted Lobby runtime | Scope boundary | Reused & aligned in Sprint `41.0.3` |
| Desktop downloads & Quickstart commands | Scope boundary | Completed in Sprint `41.0.7` |

## 4. Exit Criteria (Checkpoint A Gate)

1. Homepage clearly explains product, BYO-model boundary, local vs hosted, Apache-2.0, `142`/`142`/`31` counts, and distinct observe/create/install/develop actions (`W64-01`).
2. All 315 catalog detail pages generate cleanly from canonical sources with bidirectional links, filter restoration on Back, shareable URLs, and resolved `create-loop`/`train`/`compliance` distinctions (`W64-18`).
3. Every old homepage section and fragment (`W64-19`) has a verified destination, owner, and test.
4. **Checkpoint A** signed off after independent visual review against root `DESIGN.md`.
