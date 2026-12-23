<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 41.0.7 | Desktop Acquisition, Quickstart, Resources and News (`v6.4.0`)

[Phase overview](README.md) · [Prev: Sprint 41.0.6](sprint-41.0.6.md) · [Content & Claim Sources](content-and-claim-sources.md) · [Next: Sprint 41.0.8](sprint-41.0.8.md)

## 1. User Outcome & Owner

Deliver the verified Windows/macOS/Linux platform & architecture download chooser, the corrected developer Quickstart & self-hosted deployment guides (`Node.js 22.19.0+`, `npm ci`, Local Panel `4800`, CLI `doctor`, Node Lobby `4730`, pinned Docker Lobby `4810` bound to loopback, Website `4802`), searchable Resources hub, and refreshed shell for all **53 archived News articles** (`v1.0.0`–`v6.0.0`) + RSS feed.

- **Responsible Owner:** DevRel & Release Lead
- **Dependencies:** Sprint `41.0.6`, `package.json`, `package-lock.json`, `README.md`, `docs/getting-started.md`, `docs/lobby-hosting.md`, `bin/agent-os.mjs`, `apps/website/server.ts`, `packages/lobby-server/src/server.ts`, `deploy/Dockerfile.lobby-all-in-one`, verified `6.3.0` desktop release metadata.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **DevRel & Release Lead** | Verified `/download/` chooser, Quickstart (`Node 22.19.0+` fix), Resources search, 53 News articles shell refresh + RSS |
| **Infrastructure & Runtime Engineer** | Rehearse clean-dir install (`W64-16`), Node Lobby `4730`, Docker Lobby `4810` persistence, and Website `4802` (`W64-17`) |
| **Accessibility Specialist** | Platform tabs keyboard navigation, clipboard fallback selection & `aria-live` copy announcements, Resources no-match state |

## 2. Affected Files, States, Negative Cases & Technical Requirements

- **Affected files:** `apps/website/download/*`, `apps/website/quickstart/*`, `apps/website/resources/*`, `apps/website/news/*`, `apps/website/news-posts.mjs`, `apps/website/index.html`, `agent-os/scripts/verify-phase41-downloads-and-news.ts`.
- **Download chooser rules (`W64-10`):**
  - Explicit platform & architecture chooser: Windows (`x64` `.exe` / `.msi`), macOS (`Apple silicon` / `Intel` `.dmg`), Linux (`x86-64` `.AppImage` / `.deb`).
  - Show exact released version, source URL, SHA-256 checksum coverage, and honest signing/notarization/auto-updater status derived from verified release publication evidence.
  - **Negative safety rules:** Never advertise a future unshipped release, never ship an LLM, never conceal missing attestations, never suggest bypassing OS warnings; if an artifact is missing or stale, withhold the broken download action and link to release history.
- **Developer Quickstart & deployment rules (`W64-16`, `W64-17`):**
  - Correct stale `Node 20+` copy everywhere to **`Node.js 22.19.0 or later`** and explain why fresh clones run `npm ci`.
  - Clearly separate (1) Local preview (`localhost:4800`, `--port 5000`), (2) CLI `doctor`/runtime-enabled work, (3) Self-hosted Node Lobby (`4730`) & pinned Docker Lobby (`127.0.0.1:4810` with disposable volume restart test), and (4) `npm run website` (`4802`, never mistaken for public deployment). Document prerequisites, working directory, expected result, cost boundary, stop, and recovery path for each.
  - `Copy` buttons send plain text to clipboard and fall back to selecting the code block if clipboard access is denied, announcing via `aria-live="polite"`.
- **News archive (`53` entries, `v1.0.0`–`v6.0.0`):** Refresh shared `DESIGN.md` header/footer/typography while strictly preserving historical dates, canonical URLs, version-specific evidence, and valid `news/rss.xml`. Keep release announcements distinct from engineering plans.
- **C.1 API Contract Trace:** Static release metadata JSON derived from verified GitHub Releases + static Quickstart/Resources/News pages; external links carry `rel="noopener noreferrer"`.
- **C.2 Form Completeness Gate:** Resources search input supports misspellings/filtering, `Clear` button, and meaningful `"No matches"` state; platform tabs preserve keyboard arrow navigation.
- **Pagination unwrap (R-23):** Unwrap news index (`53` entries) and resources items defensively (`res?.items ?? res?.data ?? []`).
- **Error parsing pattern:** Missing/stale release metadata parses `error.message` into a withheld-download notice linking directly to GitHub Releases (`W64-10`).
- **Button loading state pattern:** `Copy`, `Review package`, and filter triggers enforce `disabled={loading}` while active.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Keyboard-accessible platform tabs, code-block scroll/copy focus, `aria-live="polite"` copy confirmation, and `>= 44×44px` controls (`W64-10`, `W64-11`, `W64-12`).

## 3. Tests, Evidence, Rollback & Exclusions

- **Tests & Evidence:** `verify-phase41-downloads-and-news` + rehearsed `W64-16` (empty dir + `Node 22.19.0+` + `npm ci` + `4800` + missing prereq/occupied port/clipboard deny + CLI `doctor`) + rehearsed `W64-17` (Node `4730`, Docker `4810` `/health` & persistence, Website `4802`) recording OS, runtime/digest, and limitations.
- **Rollback:** Static pages and news templates roll back cleanly without mutating archived release history.

| Item | Classification | Action |
|---|---|---|
| Publishing unshipped `v6.4.0` release announcement | Scope boundary | Held until explicit owner release authorization |
| Bundling any LLM or recommending OS Gatekeeper/SmartScreen bypass | Scope boundary | Permanently forbidden |
| SEO/sitemap/final `6.x` legacy deletion | Scope boundary | Completed in Sprint `41.0.8` |

## 4. Exit Criteria

1. `/download/` matches every supported OS/arch to verified release records, honestly discloses signing/checksums, and withholds broken/stale actions (`W64-10`).
2. Zero stale `Node 20+` copy remains; Quickstart (`W64-16`) and Node/Docker/Website rehearsals (`W64-17`) pass and are recorded with OS/digest evidence.
3. Resources search (`W64-11`) and all 53 archived News articles + `rss.xml` pass link, date, and canonical verification.
