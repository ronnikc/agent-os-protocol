<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 41 | Sprint 41.0.0 Measured Route Inventory & Baseline Report (`v6.4.0` Target)

[Phase overview](README.md) · [Sprint 41.0.0](sprint-41.0.0.md) · [Route Ledger](route-ledger.md) · [Website Coverage CSV (`453` rows)](website-coverage-ledger.csv)

## 1. Baseline Identity

- **Repository Commit:** `00888f1e585c91787fb9c48874f16f4ef124ba18` (`v6.3.0` published & live-verified)
- **Live Deployed Origins Checked (2026-12-23):**
  - `https://agent-os-protocol.com/health` → `HTTP 200` (`revision: 00888f1e585c91787fb9c48874f16f4ef124ba18`)
  - `https://lobby.agent-os-protocol.com/health` → `HTTP 200` (`revision: 00888f1e585c91787fb9c48874f16f4ef124ba18`, SQLite WAL)
  - `https://wallet.agent-os-protocol.com/health` → `HTTP 200` (`revision: 00888f1e585c91787fb9c48874f16f4ef124ba18`, `originIsolation: true`)
  - Hosted post-deploy probe (`verify-phase39-post-deploy-probe.ts --url https://lobby.agent-os-protocol.com`): `14/14` live checks passing.
- **License & Frozen Boundaries:** `Apache-2.0` · Browse-Only `\$0` default · Draft PR `#647` untouched (`OPEN`, `isDraft: true`, `2ca28e50`).

## 2. 453-Row Coverage Inventory Classification

| Category | Tracked Rows | Pre-`6.4.0` Status | Phase 41 Classification | Owning Sprint | Accountable Owner |
|---|---:|---|---|---|---|
| Homepage sections (`#quickstart`, `#desktop-download`, `#problem`..`#workflows`) | 14 | Single monolithic `/` page | Redesign & preserve all `#anchors` | `41.0.1`, `41.0.2` | Website & Product Lead |
| Technical topics (`#doc-panel`..`#doc-registry`) | 6 | Inline tab panes on `/` | Redesign + `/features/` fragment restore | `41.0.2` | Website & Product Lead |
| Operating modes (`#mode-local`, `#mode-swarm`, `#mode-loop`) | 3 | Inline cards on `/` | Preserve on `/` + `/features/` | `41.0.2` | Website & Product Lead |
| Visual tour views (`16` screens + `live-identity.png`) | 17 | Historical pre-6.x classic Panel PNGs | Replace with current `6.x` captures | `41.0.2`, `41.0.8` | Website & Product Lead |
| Developer guides (Local Panel, CLI, Node Lobby, Docker, Website) | 5 | Mixed into `#quickstart` (`Node 20+` stale) | Redesign & correct (`Node 22.19.0+`, `npm ci`) | `41.0.7` | DevRel Lead |
| Public destinations (internal portals, Lobby, Wallet, GitHub, partner links) | 40 | Scattered nav + stale `/panel/x401-test.html`, `x402-merchant.html`, `lobby/#marketplace` | Keep / Migrate / Map cleanly (`rel="noopener noreferrer"`) | `41.0.3`–`41.0.8` | Platform & SEO Lead |
| News articles (`v1.0.0`–`v6.0.0` baseline; `+v6.1.0..v6.3.0` shipped = `56` total) | 53 (+3 post-baseline) | Old header/CSS template | Refresh shared `DESIGN.md` shell; preserve dates & URLs | `41.0.7` | DevRel Lead |
| Canonical Specialist Agents | 142 | Flat inline cards on `/`, no individual shareable URLs | Generate `/agents/<slug>/` + `/catalog/agents.json` | `41.0.2` | Catalog & Roster Lead |
| Canonical Bundled Skills | 142 | Flat inline cards on `/`, no individual shareable URLs | Generate `/skills/<slug>/` + `/catalog/skills.json` | `41.0.2` | Catalog & Roster Lead |
| Canonical Curated Team Presets | 31 | Not browsable on website | Generate `/teams/<slug>/` + `/catalog/teams.json` | `41.0.2` | Catalog & Roster Lead |
| **Total Tracked Baseline** | **453** | — | **100% owned** | **`41.0.0`–`41.0.9`** | — |

## 3. Confirmed Pre-`6.4.0` Baseline Defects & Remediation Assignments

1. **External font CDN on marketing site (`apps/website/index.html:58-60`):** Loads `fonts.googleapis.com` / `fonts.gstatic.com`. **Fix (`41.0.1`):** Remove external font CDN links; use root `DESIGN.md` system stack (`Inter, system-ui, ...`).
2. **Navigation & `320px` GitHub visibility (`W64-15`):** Current 14-item top header hides GitHub inside the collapsed hamburger menu on mobile phones (`320px`/`390px`) and lacks a focus-trapped `<dialog>` mobile menu and real `.p38-skip-link`. **Fix (`41.0.1`):** Implement 11-item primary nav (`Features | Catalog | Quickstart | Lobby | Create | Services | Marketplace | Resources | GitHub | Download`), always-visible labeled `GitHub` at `320px`, real `.p38-skip-link`, and accessible `Site menu` `<dialog>`.
3. **Plain-text `404` & missing canonical routes:** `apps/website/server.ts` returns raw `404 Not Found` text for unknown routes; dedicated `/features/`, `/catalog/`, `/agents/`, `/skills/`, `/teams/`, `/quickstart/`, `/download/`, `/resources/`, `/trust/`, `/wallet/` routes do not yet exist. **Fix (`41.0.1`, `41.0.2`, `41.0.5`–`41.0.7`):** Add practical `404.html` + all canonical static pages.
4. **Catalog source discrepancies (`content-and-claim-sources.md`):**
   - `create-loop` and `train` are cited in `agent-os/sub-agents/skills/README.md` without default agent assignments in `agents-list.json` (`assigned: []`).
   - `audit-trail-verification` and `review-reception` cite `compliance`, which has no matching slug in the 142-agent roster (`hasComplianceSlug: false`).
   - **Fix (`41.0.2`):** Explicitly separate **Assigned by default** from **Related roles / descriptive search tags**; never emit broken `/agents/compliance/` links and never imply runtime authority from descriptive tags.
5. **Stale `Node 20+` copy (`apps/website/index.html:159`):** Contradicts `package.json` `engines.node >= 22.19.0`. **Fix (`41.0.2`, `41.0.7`):** Update to `Node.js 22.19.0 or later` everywhere and document `npm ci`, ports `4800`/`4730`/`4810`/`4802`, and pinned Docker tags.
6. **Non-verifying `/verify/` page (`apps/website/verify/index.html`):** Uses `'unsafe-inline'` CSP and reports `verifiedOffline: true` after mere JSON parsing + SHA-256 hashing without signature verification or signer pinning. **Fix (`41.0.6`):** Move to strict `script-src 'self'` external `verifier.js` with real fail-closed WebCrypto Ed25519/ES256 + NIST FIPS-204/205 verification, pinned signer requirement, and 9-dimension proof separation.
7. **Legacy Panel carryover (`DEL-07`, `DEL-08`):** Hosted `/panel/?legacy=1`, `agent-os-panel/` classic UI files, `hosted-role-shell.js` links to `/panel/?legacy=1`, `apps/workbench-ui/src/views/JobTrials.tsx:980` (`/?legacy=1#requests`), stale `/panel/x401-test.html` & `/panel/x402-merchant.html`, and pre-6.x tour screenshots remain until Sprint `41.0.8`. **Fix (`41.0.8`):** Relocate canonical `agents-list.json` / `presets.json` / `ui-assist-widget.js`, move modern Hosted Panel to `apps/lobby-web/panel/` with native Sign-In / Approvals / Team / Integrations dialogs, remove `/panel/?legacy=1` and `agent-os-panel/`, and replace tour screenshots with current `6.x` captures.

## 4. Honest Evidence Boundaries

- Baseline measurements above reflect repository inspection (`00888f1e`) and live `/health` + `verify-phase39-post-deploy-probe` (`14/14`) checks.
- Field telemetry (p75 RUM LCP/INP/CLS), moderated first-time human comprehension (`W64-01`, `>=9/10`), and human NVDA/VoiceOver assistive-technology checks (`W64-12`) remain separate real-user gates tracked honestly in [release-evidence-ledger.md](release-evidence-ledger.md).
