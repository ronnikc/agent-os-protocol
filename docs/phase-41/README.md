<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 41 | Public Website, Hosted Lobby Continuity, Root `DESIGN.md` & Final `6.x` Retirement (`v6.4.0`)

**Start here** · [Execution Sequence](execution.md) · [Design Standard Migration](design-standard-migration.md) · [Route Ledger](route-ledger.md) · [Content & Claim Sources](content-and-claim-sources.md) · [User Journeys (`W64-01`–`W64-20`)](user-journeys.md) · [Component Map](component-map.md) · [Accessibility & Performance](accessibility-and-performance.md) · [Testing Matrix](testing-matrix.md) · [Retirement Ledger](retirement-ledger.md) · [Rollout & Rollback](rollout-and-rollback.md) · [Release Evidence Ledger](release-evidence-ledger.md) · [Website Coverage CSV (`453` rows)](website-coverage-ledger.csv)

**Target Release:** `v6.4.0` (Planned product release in its own right — supersedes the contingency-only designation in the `6.3.0` desktop brief. Documentation-only planning PR; STOP before implementation, deployment, tags, announcements, or real transactions.)  
**Reviewed `main` Baseline:** `8f9e357f` (reconciled against `8f8a307a` source snapshot, PR `#754` `/panel` fix, PR `#755` Permanent UX Standard + `J01`–`J08`, PR `#756` Phase 39 `6.2.0` plan, PR `#757` Phase 40 `6.3.0` plan)  
**Interactive Design References (Revised Edition — Section 08):**
- `Agent_OS_6.4.0_Website_Experience_Lab.html` (`2.13 MB`, explored across `1280×900`, `390×844`, and `320×844` — zero overflow; GitHub visible at `320px`; `142` agents / `142` skills / `31` teams; 16 tour views + separate Agent ID card; `Node.js 22.19.0+` quickstart; 53 news entries)
- `Agent_OS_6.4.0_Lobby_Experience_Lab.html` (`2.13 MB`, explored across `1280×900` and `390×844` — Public Lobby, Guest Panel, 5-chapter Presenter Mode, all 6 degraded/recovery states, and all 4 `W64-06` what-if scenarios verified)
- **Strict exclusion rule:** Offline labs, single-file demo scripts, static counts, embedded screenshot payloads, and test-only lab controls stay strictly outside production bundles.

**Permanent Repository Design Standard:** Root [`DESIGN.md`](../../DESIGN.md) is **replaced in full** in this planning PR (see [design-standard-migration.md](design-standard-migration.md)).  
**Preserved Boundaries:** Apache-2.0 · BYO models (zero shipped LLM) · Browse-Only `$0` default · isolated `wallet.agent-os-protocol.com` origin · owner's deferred physical evidence boundaries (`W01`–`W15`) · draft PR `#647` untouched · sequential `6.1.0` → `6.2.0` → `6.3.0` → `6.4.0` implementation order.

---

## 1. Mission & Product Outcome

1. **Permanent Repository Design Standard:** Replace root [`DESIGN.md`](../../DESIGN.md) in full with the concise UI/UX-only standard aligned 100% with `apps/website/shared/phase38-design-system.css` and the `6.1.0`–`6.4.0` experiences.
2. **Job-led Public Website & Full Content Parity (`453` tracked items):** Give first-time visitors a concrete job with inspectable contributions, immediate GitHub & Quickstart (`Node.js 22.19.0+`, `npm ci`, ports `4800`/`4730`/`4810`/`4802`) access, and canonical generated discovery for all `142` agents, `142` skills, `31` teams, `17` product tour views, `6` technical topics, `3` operating modes, `40` public destinations, and `53` archived release articles (`website-coverage-ledger.csv`).
3. **Seamless Hosted Lobby, Guest Panel & Meeting Continuity:** One-action path from homepage into `lobby.agent-os-protocol.com/` and canonical `/panel/` (preserving `6.2.0` server-side guest boundaries and explicit return path), `< 60s` meeting demonstration, and isolated illustrative what-if quote calculator (`W64-06`).
4. **Honest Evidence, Verified Downloads & Discoverability:** Connect every Concordium/trust claim to dated, scoped evidence; derive Windows/macOS/Linux platform chooser metadata from verified release records; maintain canonical HTML, `sitemap.xml`, `llms.txt`, and `news/rss.xml`.
5. **Final `6.x` Legacy Retirement Gate:** Verify zero reachable classic UI, zero shipped classic assets, and zero unmapped workflows across the website, hosted Lobby/Panel, and packaged desktop builds.

## 2. Primary Navigation Contract (Revised Section 08)

`Home (logo) | Features | Catalog | Quickstart | Lobby | Create | Services | Marketplace | Resources | GitHub | Download`

- `Trust`, `Wallet`, `News`, and `Guest Panel` remain directly reachable from Home and `All destinations` / mobile `Site menu`.
- Labeled **GitHub** link (`https://github.com/ronnikc/agent-os-protocol`, opening in a new tab with accessible name) remains immediately visible even at `320px` width and collapsed navigation.
- Catalog totals (`142 agents`, `142 skills`, `31 teams` — computed from release sources, never hardcoded from the 4-agent sample team) and `Clone and deploy` stay visible in the hero section.
- Production Sprint `41.0.1` adds a real, labeled accessible skip-to-main-content link (`.p38-skip-link`, fixing the empty `.skip64` anchor noted during prototype inspection).

## 3. Sprint Sequence & Checkpoints

| Sprint | Deliverable | Owner | Spec |
|---|---|---|---|
| `41.0.0` | Route inventory and baseline (`453`-row coverage ledger) | Website & Platform Lead | [sprint-41.0.0.md](sprint-41.0.0.md) |
| `41.0.1` | Apply revised `DESIGN.md` to foundations & navigation | Design System & Frontend Lead | [sprint-41.0.1.md](sprint-41.0.1.md) |
| `41.0.2` | Homepage and canonical catalog discovery (`142`/`142`/`31`) | Website & Catalog Lead | [sprint-41.0.2.md](sprint-41.0.2.md) |
| **Checkpoint A** | *Search → homepage → direct bookmark walk; every old destination owned & tested* | Independent Reviewer + Owner | [execution.md](execution.md#checkpoint-a) |
| `41.0.3` | Public Lobby and Panel continuity (reconciling `6.2.0` gaps) | Hosted Lobby & Website Lead | [sprint-41.0.3.md](sprint-41.0.3.md) |
| `41.0.4` | Meeting & demonstration experience (`<60s` + isolated what-if `W64-06`) | Demo & UX Lead | [sprint-41.0.4.md](sprint-41.0.4.md) |
| `41.0.5` | Creation & commerce continuity (`/launch/`, `/services/`, `/marketplace/`, `/wallet`) | Commerce UX Lead | [sprint-41.0.5.md](sprint-41.0.5.md) |
| **Checkpoint B** | *Public + creator + recovery journeys on laptop & phone; cold-cache `/panel` & `/panel/`* | Independent Reviewer + Owner | [execution.md](execution.md#checkpoint-b) |
| `41.0.6` | Concordium & evidence (`/verify/`, `/mainnet-proof`, `/demo/persona-concordium/`) | Trust & Security Lead | [sprint-41.0.6.md](sprint-41.0.6.md) |
| `41.0.7` | Desktop acquisition, Quickstart (`Node 22.19.0+`), resources & news (`53` articles) | DevRel & Release Lead | [sprint-41.0.7.md](sprint-41.0.7.md) |
| `41.0.8` | Indexing, accessibility & final `6.x` legacy deletion | QA, A11y & Release Lead | [sprint-41.0.8.md](sprint-41.0.8.md) |
| **Checkpoint C** | *Independent comparison vs current deployment & both labs; installed + hosted retirement proof* | Independent Reviewer + Owner | [execution.md](execution.md#checkpoint-c) |
| `41.0.9` | Independent review, fixes and delivery (stop before release publication) | Release & Security Lead | [sprint-41.0.9.md](sprint-41.0.9.md) |

## 4. Owner Decisions Needed & Estimated Dependencies

1. **Source-label discrepancies (`create-loop`, `train`, `compliance` tag):** Maintainer confirmation on whether to keep these as descriptive related-role tags vs explicit default assignments in `agent-os-panel/agents-list.json` before `41.0.2` generator lands (see [content-and-claim-sources.md](content-and-claim-sources.md)).
2. **Real device & human test pool (`W64-01`, `W64-12`):** Moderated `>= 9/10` first-time participant session, real phone (`320`/`390px`), meeting laptop (`1366×768`), desktop (`1440×900`), and human assistive-technology (NVDA/VoiceOver) verification.
3. **Sequential prerequisites:** Phase 38 (`6.1.0`), Phase 39 (`6.2.0`), and Phase 40 (`6.3.0`) complete and publish sequentially before `6.4.0` implementation cuts over.
