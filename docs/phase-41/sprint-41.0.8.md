<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 41.0.8 | Indexing, Accessibility and Final `6.x` Legacy Deletion — Checkpoint C (`v6.4.0`)

[Phase overview](README.md) · [Prev: Sprint 41.0.7](sprint-41.0.7.md) · [Retirement Ledger](retirement-ledger.md) · [Next: Sprint 41.0.9](sprint-41.0.9.md)

## 1. User Outcome & Owner

Prove full route parity, SEO/metadata/machine-readable integrity (`sitemap.xml`, `llms.txt`, `robots.txt`, `rss.xml`, canonical & OG cards), WCAG 2.1 AA inclusive layout (`W64-12`), performance/privacy budgets (`W64-13`), and **execute the final `6.x` legacy deletion gate (`W64-14`)** — closing every remaining carryover from `6.3.0` (`DEL-07`, `DEL-08`) so the website, hosted Panel, and packaged desktop no longer ship or load any classic UI.

- **Responsible Owner:** QA, Accessibility & Release Lead
- **Dependencies:** Sprint `41.0.7`, [Retirement Ledger](retirement-ledger.md), `docs/phase-40/legacy-deletion-register.md`, `docs/phase-41/website-coverage-ledger.csv`.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Release & Retirement Lead** | Execute `DEL-07` (remove hosted `/panel/?legacy=1` classic bundle) & `DEL-08` (relocate canonical catalog JSON & remove classic `agent-os-panel/` UI assets); run `verify-phase41-zero-legacy` |
| **SEO & Content Parity Engineer** | Reconcile `sitemap.xml`, `llms.txt`, `robots.txt`, `rss.xml`, canonical/OG tags, `no-referrer` outbound links vs refreshed 453-row ledger (`W64-20`) |
| **Accessibility Specialist** | Full `W64-12` inclusive audit across `320`, `390`, `768`, `1024`, `1366`, `1440` CSS px, real laptop & phone, keyboard, human SR, `200%` zoom, contrast, `>=44px` targets, reduced motion |
| **Performance & Privacy Engineer** | `W64-13` LCP (`<=2.5s`), INP (`<=200ms`), CLS (`<=0.1`) lab vs field separation, weak network/no-JS, zero PII telemetry audit |

## 2. Affected Files, States, Negative Cases & Technical Requirements

- **Affected files:** `apps/website/{sitemap.xml,llms.txt,robots.txt,news/rss.xml}`, `packages/lobby-server/src/server.ts` (retire hosted `/panel/?legacy=1` classic HTML serving; map old bookmarks cleanly to modern `/panel/` or migration notice), `agent-os-panel/` (final retirement after canonical `agents-list.json`/`presets.json` relocation), `agent-os/scripts/{verify-phase41-content-parity.ts,verify-phase41-zero-legacy.ts}`, updated test suites removing old-default assertions.
- **C.1 API Contract Trace:** Every canonical page returns useful `200 text/html` with accessible `<title>`, `<meta name="description">`, canonical `<link>`, and OG preview; machine-readable endpoints (`/sitemap.xml`, `/llms.txt`, `/robots.txt`, `/news/rss.xml`, `/x402/directory.json`) return exact MIME types; legacy routes (`/panel/?legacy=1`, `/?legacy=1`) return modern equivalent or honest migration guidance — never classic UI and never replaying writes.
- **C.2 Form Completeness Gate:** Re-verify all search, filter, feedback, and verifier forms retain valid inputs, clear errors, and safe cancellation after legacy deletion.
- **Pagination unwrap (R-23):** Verify catalog, news, and Lobby endpoints unwrap paginated arrays cleanly (`res?.items ?? res?.data ?? []`) with zero dependency on deleted classic Panel scripts.
- **Error parsing pattern:** Verify practical `404`, `410`/moved, maintenance, and partial-outage pages parse `error.message` cleanly and never redirect unrelated broken URLs to `/`.
- **Button loading state pattern:** Re-verify `disabled={loading}` guards across website, Lobby, and recovery views under weak networks.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Full `W64-12` sign-off on real meeting laptop, real phone, and desktop browsers; human screen-reader runs recorded separately from automated axe checks.

## 3. Tests, Evidence, Rollback & Exclusions

- **Tests & Evidence:** `verify-phase41-content-parity` (against refreshed 453-row ledger `W64-20`), `verify-phase41-zero-legacy` (across website, hosted Lobby/Panel, and packaged desktop `W64-14`), `W64-12` a11y report, `W64-13` lab vs field performance & privacy audit.
- **Rollback:** Roll back to known-good modern `v6.3.x` build only — **never** reactivate classic UI or silently revert user data.

| Item | Classification | Action |
|---|---|---|
| Deferring any remaining legacy UI to `v7.0` | Scope boundary | Explicitly forbidden by owner `6.x` retirement directive |
| Keeping release logistics/inventories inside root `DESIGN.md` | Scope boundary | Strictly forbidden (stays in `docs/phase-41/`) |
| Versioning or publishing `v6.4.0` | Scope boundary | Handled after Sprint `41.0.9` independent review & owner authorization |

## 4. Exit Criteria (Checkpoint C Gate)

1. `sitemap.xml`, `llms.txt`, `robots.txt`, `rss.xml`, canonical tags, OG cards, and all 453 ledger items pass live parity (`W64-20`).
2. `W64-12` (inclusive layout + real device + human SR) and `W64-13` (LCP/INP/CLS + no-JS + zero-PII privacy) pass with lab vs field separated.
3. `W64-14` proves zero reachable classic UI, zero shipped classic assets, zero unmapped workflows, and modern-only recovery across website, hosted Panel, and packaged desktop.
4. **Checkpoint C** signed off after independent comparison against current deployment and both `6.4.0` labs plus full retirement audit.
