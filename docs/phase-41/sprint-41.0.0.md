<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 41.0.0 | Route Inventory and Baseline (`v6.4.0`)

[Phase overview](README.md) · [Route Ledger](route-ledger.md) · [Website Coverage CSV](website-coverage-ledger.csv) · [Next: Sprint 41.0.1](sprint-41.0.1.md)

## 1. User Outcome & Owner

Establish a live, refreshed baseline covering all `453` tracked entries in [`website-coverage-ledger.csv`](website-coverage-ledger.csv) (`14` homepage sections, `6` technical topics, `3` operating modes, `17` visual tour views, `5` developer guides, `40` public destinations, `53` news articles, `142` agents, `142` skills, `31` teams), plus cold/warm timings, mobile/meeting screenshots, observed failures, and keep/redesign/migrate/retire classifications with named owners.

- **Responsible Owner:** Website & Platform Lead
- **Dependencies:** `main` (`8f9e357f`), `6.1.0`–`6.3.0` deployed/shipped state, revised `Agent_OS_6.4.0_Website_Experience_Lab.html` & `Agent_OS_6.4.0_Lobby_Experience_Lab.html`.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Website & Platform Lead** | Refresh 453-row route/content ledger against repo + live deploy; classify keep/redesign/migrate/retire |
| **Performance & Analytics Lead** | Capture cold/warm LCP/INP/CLS baselines & inspect existing analytics/privacy behavior |
| **Accessibility Specialist** | Baseline keyboard, pointer, no-JS, `320`–`1440px` & `200%` zoom audit of current website |

## 2. Affected Files, States, Negative Cases & Technical Requirements

- **Inspected paths (baseline only — zero behavioral edits):** `apps/website/index.html`, `apps/website/sitemap.xml`, `apps/website/llms.txt`, `apps/website/robots.txt`, `apps/website/news/*`, `apps/website/images/*`, `apps/website/shared/*`, `packages/lobby-server/src/server.ts`, `agent-os/scripts/verify-hosted-panel-parity.ts`.
- **States & copy audited:** Direct entry, fragment anchors (`#quickstart`, `#desktop-download`, `#problem`, `#solution`, `#showcase`, `#run-workflows`, `#swarm-roster`, `#skills-catalog`, `#docs-detail`, `#architecture`, `#trust-layer`, `#supported-apps`, `#modes`, `#workflows`), no-JS rendering, 404/broken links, and inbound links.
- **C.1 API Contract Trace:** N/A — baseline audit adds no new API endpoints; verifies HTTP status and canonical headers of all public routes and `lobby.agent-os-protocol.com/panel` & `/panel/`.
- **C.2 Form Completeness Gate:** N/A — baseline audit modifies no forms.
- **Pagination unwrap (R-23):** N/A — baseline audit modifies no paginated clients.
- **Error parsing & button loading states:** Catalog broken destinations (`error.message` / 404 handling gaps) and unguarded loading/disabled button states (`disabled={loading}`) as inputs to `41.0.1`–`41.0.8`.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Accessibility Specialist audits current site keyboard order, skip links, touch targets, `320px` GitHub visibility, and scripts-disabled legibility (`W64-12`, `W64-15`).
- **Negative Cases & Privacy:** Verify zero private referrers, raw tokens, or PII in current analytics or baseline captures.

## 3. Tests, Evidence, Rollback & Exclusions

- **Tests & Evidence:** Refreshed `website-coverage-ledger.csv`, exact commit + deployed SHA, cold/warm timings, redacted mobile (`320`/`390`) & meeting (`1366`) screenshots (`W64-19`, `W64-20`).
- **Rollback:** N/A (read-only audit sprint).

| Item | Classification | Action |
|---|---|---|
| Modifying live website templates or CSS | Scope boundary | Executed in Sprints `41.0.1`–`41.0.8` |
| Deleting legacy hosted `/panel/?legacy=1` | Scope boundary | Executed in Sprint `41.0.8` |
| Shipping offline lab bundles | Scope boundary | Permanently excluded from production |

## 4. Exit Criteria

1. All 453 entries in `website-coverage-ledger.csv` refreshed against exact repo & live deploy with keep/redesign/migrate/retire classification and named owner.
2. Cold/warm render timings, no-JS checks, and mobile/meeting screenshots archived.
3. Baseline discrepancies (stale `Node 20+`, catalog tag mismatches, historical tour screenshots) confirmed and assigned.
