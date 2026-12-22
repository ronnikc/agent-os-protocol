<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 41 | Route & Content Ledger (`v6.4.0`)

[Phase overview](README.md) · [Content & Claim Sources](content-and-claim-sources.md) · [Website Coverage CSV (`453` rows)](website-coverage-ledger.csv)

The complete **453-row baseline coverage inventory** (`14` homepage sections, `6` technical topics, `3` operating modes, `17` visual tour images, `5` developer guides, `40` public destinations, `53` news articles, `142` agents, `142` skills, `31` teams) is tracked in [`website-coverage-ledger.csv`](website-coverage-ledger.csv), refreshed against `main` (`8f9e357f`). Every route must be refreshed again immediately prior to production cutover.

## 1. Canonical Public Route Contract

| Source / Current Route | `6.4.0` Destination | Classification | Content Owner | Success / Degraded / Return Contract | Regression Test |
|---|---|---|---|---|---|
| `https://agent-os-protocol.com/` (`#problem`, `#solution`, `#showcase`, `#run-workflows`, `#docs-detail`, `#architecture`, `#trust-layer`, `#supported-apps`, `#modes`, `#workflows`) | Canonical job-led homepage + dedicated `/features/` (preserving old `#anchors` via tested fragment routing/redirects) | Redesign | Website & Product Lead | Static HTML works with JS disabled; 4-agent team showcase + catalog totals (`142`/`142`/`31`) + `Clone and deploy` visible above fold | `W64-01`, `W64-15`, `W64-19` |
| `/#quickstart` + local CLI / Node Lobby / Docker / Website guides | `/quickstart/` (preserving `/#quickstart`) | Redesign & Correct | DevRel Lead | Copyable commands (`Node.js 22.19.0+`, `npm ci`, ports `4800`/`4730`/`4810`/`4802`), clipboard fallback selects text if denied | `W64-16`, `W64-17` |
| `/#swarm-roster`, `/#skills-catalog`, team presets | `/catalog/` (`/agents/`, `/skills/`, `/teams/` — `315` generated detail pages) | Redesign (Generated) | Catalog & Roster Lead | Search, filter, pagination, zero-results state, shareable URLs, filter preservation on back; zero sample agents in catalog | `W64-18` |
| `https://lobby.agent-os-protocol.com/`, `/panel`, `/panel/` | Hosted `6.2.0` Public Lobby & canonical `/panel/` (separate origin; never duplicated inside website bundle) | Reuse & Align | Hosted Lobby Lead | `308` `/panel` → `/panel/`; live vs snapshot vs explicit `Sample replay` vs confirmed empty; explicit `Back to Home` return; guest read-only enforced server-side | `W64-02`, `W64-03`, `W64-04`, `W64-05`, `W64-06` |
| `/launch/`, `/services/`, `/marketplace/` | Owned by `6.1.0` storefront surfaces, aligned to revised `DESIGN.md` shell | Align & Preserve | Commerce UX Lead | Blank custom job on `/launch/`, free preview vs paid review on `/services/`, discovery vs creator on `/marketplace/`, `Orders` recovery | `W64-07`, `W64-08` |
| `https://wallet.agent-os-protocol.com/` | Separate trusted isolated origin (`apps/wallet-signer/`) | Preserve Isolated | Wallet Security Lead | Standalone guidance + safe return path; zero private keys/passphrases/signing prompts on marketing site | `W64-09` |
| `/verify/`, `/mainnet-proof`, `/demo/persona-concordium/` | Trust & Evidence hub (`/trust/`, `/verify/`, `/mainnet-proof`, `/demo/persona-concordium/`) | Redesign & Scope | Trust & Security Lead | Distinct proofs (registration ≠ delegation ≠ settlement ≠ sponsorship ≠ delivery); offline verify option; dated independent vs project-run labels | `W64-09`, `W64-20` |
| `/try/`, `/try/mission-control.html`, `/apps/age-of-jarls/` | Maintained demos & apps linked from `/resources/` & `/features/` | Keep & Label Status | Platform & Demo Lead | Operational status explicit; stale `/panel/x401-test.html`, `/panel/x402-merchant.html`, & `lobby/#marketplace` links mapped cleanly to supported equivalents | `W64-11`, `W64-19`, `W64-20` |
| `/#desktop-download` | `/download/` (preserving `/#desktop-download`) | Redesign | Release Eng Lead | Windows (`x64` `.exe`/`.msi`), macOS (`Apple silicon`/`Intel` `.dmg`), Linux (`x86-64` `.AppImage`/`.deb`) derived from verified release records; honest missing/signing states | `W64-10` |
| `/news/` + `v1.0.0.html`–`v6.0.0.html` (`53` articles) + `/news/rss.xml` | `/news/` + all `53` canonical archived articles + RSS feed | Refresh Shell / Preserve Archive | DevRel Lead | Shared `DESIGN.md` template refresh; preserve original dates, canonical URLs, version-specific evidence, and RSS validity | `W64-11`, `W64-20` |
| `/sitemap.xml`, `/llms.txt`, `/robots.txt` | Machine-readable canonical endpoints | Reconcile | Platform & SEO Lead | Exact parity with live routes, canonical tags, OG cards, and zero dead links; practical `404`, `410`/moved, maintenance, and partial-outage pages (never blind redirect to `/`) | `W64-11`, `W64-20` |
