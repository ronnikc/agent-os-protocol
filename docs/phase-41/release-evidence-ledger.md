<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 41 | Release Evidence Ledger (`v6.4.0` Target)

[Phase overview](README.md) · [Testing Matrix](testing-matrix.md) · [Retirement Ledger](retirement-ledger.md)

**Target Release:** `v6.4.0` (Planning PR only — STOP after planning review handoff; no implementation, versioning, deployment, or announcement authorized)  
**Reviewed `main` Baseline:** `8f9e357f` (reconciled against `8f8a307a` handoff snapshot)  
**Root `DESIGN.md`:** Replaced in full (100% token parity verified against `apps/website/shared/phase38-design-system.css`)  
**Experience Labs Explored:** Revised `Agent_OS_6.4.0_Website_Experience_Lab.html` (`2.13 MB`) and `Agent_OS_6.4.0_Lobby_Experience_Lab.html` (`2.13 MB`) verified across `1280×900`, `390×844`, and `320×844` (zero overflow, GitHub visible at `320px`, `142`/`142`/`31` catalog, `53` news entries, `W64-06` what-if scenarios verified).  
**Draft PR #647 Status:** Frozen / untouched  
**License:** Apache-2.0

## 1. Evidence Status Taxonomy

`planned` · `simulated` · `ci_verified` · `deployed_verified` · `installed_verified` · `deferred` · `blocked`

## 2. Sprint Ledger (`41.0.0`–`41.0.9`)

| Sprint | Deliverable | PR / Commit | Status | Evidence Level | Notes |
|---|---|---|---|---|---|
| **Plan** | Phase 41 (`v6.4.0`) plan + complete root `DESIGN.md` replacement + 453-row `website-coverage-ledger.csv` | `docs/phase-41-plan` | Open for review | `ci_verified` (docs lint) | `10/10` sprint specs linted; revised labs explored in browser |
| `41.0.0` | Route inventory & baseline | — | `planned` | `planned` | Cold/warm timings, mobile & meeting screenshots, live ledger refresh |
| `41.0.1` | Foundations & navigation (`DESIGN.md`) | — | `planned` | `planned` | 11-item nav, `320px` GitHub, real `.p38-skip-link`, no-JS HTML |
| `41.0.2` | Homepage & canonical catalog (`142`/`142`/`31`) — Checkpoint A | — | `planned` | `planned` | Generated 315 detail pages, `create-loop`/`train`/`compliance` resolution |
| `41.0.3` | Public Lobby & Panel continuity | — | `planned` | `planned` | Reconcile `6.2.0` shipped gaps, cold-cache `/panel` & `/panel/` |
| `41.0.4` | Meeting & demonstration experience | — | `planned` | `planned` | `<60s` demo, canary-free Presenter, isolated `W64-06` what-if |
| `41.0.5` | Creation & commerce continuity — Checkpoint B | — | `planned` | `planned` | `/launch/`, `/services/`, `/marketplace/`, isolated `/wallet` |
| `41.0.6` | Concordium & evidence | — | `planned` | `planned` | Scoped dated proofs on `/verify/`, `/mainnet-proof`, partner demos |
| `41.0.7` | Desktop acquisition, Quickstart (`Node 22.19.0+`), resources & news (`53`) | — | `planned` | `planned` | Platform chooser, `npm ci`, ports `4800`/`4730`/`4810`/`4802`, 53 articles |
| `41.0.8` | Indexing, accessibility & final `6.x` legacy deletion — Checkpoint C | — | `planned` | `planned` | `sitemap.xml`/`llms.txt`/`rss.xml`, `DEL-07`/`DEL-08` zero-legacy proof |
| `41.0.9` | Independent review, fix sprint & delivery handoff | — | `planned` | `planned` | Stops for separate owner release authorization |

## 3. Acceptance Journey Tracking (`W64-01`–`W64-20`) {#w64}

| Journeys | Automated / CI Status | Human / Real-Device / Deployed Status | Real Device & External Requirements |
|---|---|---|---|
| `W64-01`, `W64-02` | `planned` | `planned` (requires moderated `>=9/10` pilot + live deploy) | First-time non-crypto participants, meeting laptop (`1366×768`), phone (`390×844`) |
| `W64-03`, `W64-04`, `W64-05`, `W64-06` | `planned` (`W64-06` `simulated` in lab) | `planned` (deployed Lobby cold-cache + canary check) | Deployed `lobby.agent-os-protocol.com` + meeting laptop |
| `W64-07`, `W64-08`, `W64-09` | `planned` | `planned` (depends on `6.1.0` shipped surfaces) | Controlled test fixtures + real mobile wallet return where available |
| `W64-10`, `W64-16`, `W64-17` | `planned` | `planned` (clean dir + Node `22.19.0+` + Docker `4810` + real installers) | Windows, macOS (Apple Silicon + Intel), Linux (`AppImage` & `.deb`) |
| `W64-11`, `W64-18`, `W64-19`, `W64-20` | `planned` | `planned` (live HTTP parity vs 453-row ledger) | Deployed candidate + external link `no-referrer` verification |
| `W64-12`, `W64-13` | `planned` | `planned` (separate lab vs field + real human AT) | Real phone (`320`/`390px`), meeting laptop (`1366`), desktop (`1440`), NVDA/VoiceOver |
| `W64-14`, `W64-15` | `planned` | `planned` (installed + hosted zero-legacy audit) | Packaged desktop builds + deployed website & Lobby |
