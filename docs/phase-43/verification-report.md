<!-- SPDX-License-Identifier: Apache-2.0 -->
# Phase 43 Verification & Performance Report (`v6.6.0` Candidate Review)

> **Release status:** Candidate under independent review on frozen `package.json` version `6.5.0`. Version bump, `v6.6.0` git tag, and release publication remain strictly on hold pending independent Astra review, fix sprint, and explicit Owner authorization (Sprint `43.0.7`).

---

## 1. Evidence Classification Summary

| Evidence Class | Scope Covered | Status | Notes |
| --- | --- | --- | --- |
| `[CI-FIXTURE]` | `npm run verify-phase43` (6 suites: `43.0.1`–`43.0.6`), `tsc -b`, `build-workbench-ui`, `typecheck-scripts`, Phase 37 CSP/XSS, Phase 39 RBAC/Presenter, Phase 40 Agents/Work, Phase 42 RBAC/Desktop/Connected Journeys | **Pass** | All 6 Phase 43 suites wired into `verify-all` in `package.json` (runs on Ubuntu + Windows in CI) |
| `[CANDIDATE-BROWSER]` | Real Chromium walkthrough on local candidate Hosted Lobby (`127.0.0.1:18743/`), Hosted Panel Guest & Owner (`127.0.0.1:18743/panel/` at `1440×900` & `390×844`), and Desktop Workbench (`127.0.0.1:18744/` at `1440×900`) | **Pass** | 0 console errors, 0 page errors, 0 CSP violations, 0 unexpected HTTP >= 400 responses; 6 initial UI/badge defects fixed and re-verified 6/6 Pass |
| `[NATIVE-CANDIDATE]` | Desktop native bundle / installer smoke (where supported) | **Pending** | Compiled sidecar tested on Linux. Native Tauri installer launch remains unverified. |
| `[AUTH-PROVIDER-LIVE]` | Live external provider smoke | **Not Applicable** | Deferred to Phase 44 (`44.0.1`) opt-in live discovery |
| `[DEPLOYED-PROBE]` | Routine post-merge live probe on `lobby.agent-os-protocol.com` & `/panel/` | **Pass for 5c21faf4** | Guest and static checks only. Probe the new revision after the fix PR merges. |
| `[OWNER-POST-V7]` | Owner physical laptop evaluation (`O1`–`O7`) | **Not Applicable** | Post-`v7.0.0`, strictly non-blocking |

---

## 2. Measured Performance Benchmarks (`verify-phase43-perf-and-compat.ts`)

### Runner Environment
- **Node.js:** `v24.14.0`
- **OS:** `win32 10.0.26300`
- **CPU:** `AMD Ryzen 5 5600H with Radeon Graphics` (12 logical cores)
- **Peak Process RSS during benchmark:** `357.3 MB`
- **Reproduce command:** `npm run verify-phase43-perf-and-compat`

### Workload A — Production-Scale `25,000+` Events & `1,000` Messages (5 Threads, 20 Active Agents)

| Endpoint | Cold (ms) | Warm p50 (ms) | Warm p95 (ms) | Raw Payload (KB) | Gzip Payload (KB) | Bounded Contract Verified |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `GET /lobbies` | `50.14` | `1.67` | `4.42` | `0.6` | `0.3` | Bounded summary projection |
| `GET /lobbies/:id/events?limit=80` | `9.61` | `1.76` | `3.07` | `17.2` | `1.4` | `events.length === 80`, `total === 25000`, `truncated === true` |
| `GET /lobbies/:id/events` (default) | `3.06` | `1.81` | `2.62` | `53.7` | `4.0` | Hard capped at `250` rows (`?limit=all` refused `400 BOUNDED_PAGINATION_REQUIRED`) |
| `GET /lobbies/:id/threads` | `13.32` | `1.52` | `1.86` | `3.3` | `0.6` | Bounded thread summaries (`<= 100`/page) |
| `GET /lobbies/:id/threads/:tid/messages?limit=100` | `1.91` | `1.58` | `1.79` | `27.0` | `1.4` | `messages.length === 100`, `truncated === true`, cursor-paginated |
| `GET /lobbies/:id/threads/:tid/export?limit=500&format=json` | `2.30` | `2.09` | `2.36` | `54.5` | `2.9` | Owner/Admin only, bounded `<= 500`/page, rate-limited & audit-logged |
| `GET /lobbies/:id/agent-definitions?summary=1` | `247.50` | `5.55` | `6.44` | `90.0` | `25.3` | Bounded 142-agent summary projection |

### Workload B — Mid-Scale `5,000` Events & `500` Messages (5 Active/Archived Threads + Gantt + Living Memory)

| Endpoint | Cold (ms) | Warm p50 (ms) | Warm p95 (ms) | Raw Payload (KB) | Gzip Payload (KB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| `GET /lobbies/:id/threads` | `2.13` | `1.95` | `2.27` | `3.2` | `0.6` |
| `GET /lobbies/:id/threads/:tid/messages?limit=100` | `2.34` | `1.74` | `2.66` | `26.4` | `1.4` |
| `GET /lobbies/:id/gantt/phases` | `2.14` | `0.96` | `1.38` | `0.4` | `0.3` |
| `GET /lobbies/:id/memory?q=bounded` | `1.13` | `0.98` | `1.24` | `0.7` | `0.4` |

> **Honest measurement scope:** These timings reflect local loopback (`127.0.0.1`) execution against `InMemoryLobbyStore` on the runner listed above. Production latency over public internet also includes TLS/network RTT and reverse-proxy/hosting overhead.

---

## 3. Real-Chromium `[CANDIDATE-BROWSER]` Walkthrough Results

Verified across `http://127.0.0.1:18743` (Hosted Lobby & Hosted Web Panel) and `http://127.0.0.1:18744` (Installed Desktop Workbench):

- **Telemetry:** `0` console errors, `0` uncaught page errors, `0` CSP violations, `0` unexpected failed network requests (`HTTP >= 400`).
- **Public Lobby (`1440×900`):** Initial load `711 ms`; full vertical scrolling confirmed (`body` height `1929.83 px` > `900 px` viewport); lobby switcher lists `Agent OS Lobby`.
- **Hosted Panel Guest (`1440×900`):** Shows `Guest · Read-only` + `Browse only · $0`, exact `4` sidebar destinations (`Overview`, `Agents`, `Plan & Sprints`, `Activity`), zero write buttons exposed.
- **Hosted Panel Owner (`1440×900` & `390×844`):**
  - Exact `10` grouped sidebar destinations (`Workspace` / `Delivery` / `Governance` / `Admin`).
  - `Threads` 2-pane workspace: Boss badge (`Boss: qa-lead`), Preset provenance badge (`Preset: Delivery Core (sha256:d)`), live send, unassigned non-broadcast notice, archived read-only audit banner with composer removed, New Thread creation persisting across reload, bounded DOM (`249` nodes).
  - `Agents`: Compact horizontal row actions (`Start`, `Set Boss`, `Set ID`, height `36 px`), `Skills Studio`, `Identity & DIDs`.
  - `Plan & Sprints`: 4-column Kanban, `Phases & Gantt` (`Phase 43`, `5/6 complete (83%)`), `Scheduled` (UTC times & status), `Hosted Loop & Runs`.
  - `Files & Code` and `Memory & KB`: Split repo explorer / honest empty state, Living Memory search + add (`18×18` aligned checkbox) + live KB query returning cited `memory:mem-cand-1`.
  - Legacy bookmark `?legacy=1#messages`: Stays on modern Hosted Panel (`Threads` active) with honest retirement notice and zero classic fallback.
  - Mobile `390×844`: Zero horizontal overflow (`375.47 px <= 390 px`), zero mid-word wrapping in nav items.
- **Installed Desktop Workbench (`1440×900`):**
  - Single-use operator pairing (`/workbench/pair#code=...` stripped after pairing).
  - `Work & Threads`: Truthful `/api/workbench/runtime-profiles` (zero fabricated CLI availability, `Shipped LLM: None (BYO model)`), thread creation, 2-column `Team & Boss` inline editor with zero card overflow, non-destructive Archive showing read-only audit banner.
  - `Teams & Lobbies`: Unified Lobby-to-Threads continuity banner and live synced threads from local Lobby (`127.0.0.1:18743`).

## 4. Independent review, Sprint 43.0.7

The reviewed main revision was [5c21faf4](https://github.com/ronnikc/agent-os-protocol/commit/5c21faf4b9547de1a60b96fa4aa56fa92a1d5180).
All seven checks succeeded on each implementation head. The links below identify the verification and audit jobs for each PR.

| PR | Verification | Audits |
| --- | --- | --- |
| #796 | [Ubuntu, Windows and macOS](https://github.com/ronnikc/agent-os-protocol/actions/runs/51536180701) | [Four audit jobs](https://github.com/ronnikc/agent-os-protocol/actions/runs/51536180619) |
| #797 | [Ubuntu, Windows and macOS](https://github.com/ronnikc/agent-os-protocol/actions/runs/51542907449) | [Four audit jobs](https://github.com/ronnikc/agent-os-protocol/actions/runs/51542907526) |
| #798 | [Ubuntu, Windows and macOS](https://github.com/ronnikc/agent-os-protocol/actions/runs/51548413985) | [Four audit jobs](https://github.com/ronnikc/agent-os-protocol/actions/runs/51548413972) |
| #799 | [Ubuntu, Windows and macOS](https://github.com/ronnikc/agent-os-protocol/actions/runs/51557095305) | [Four audit jobs](https://github.com/ronnikc/agent-os-protocol/actions/runs/51557095178) |

### Deployed candidate

[Deploy 51561547049](https://github.com/ronnikc/agent-os-protocol/actions/runs/51561547049) passed all four jobs. Website and Lobby health responses reported the exact reviewed SHA. Read-only HTTP checks matched 17 files byte for byte against that commit, including all nine tour images, three hosted scripts and the wallet HTML and JavaScript. The wallet comparison establishes asset parity only.

Chromium 143 loaded the website and Lobby at 1440 px and the guest panel and isolated wallet at 390 px. All four returned HTTP 200 with no recorded page errors, console errors or HTTP errors. Chromium used the runner proxy with certificate checking disabled for these public pages. Separate HTTP comparisons used normal certificate validation. Authenticated operations ran only on loopback. After merge, repeat the deployed checks for the new SHA.

### Remediation checks on loopback

- Thread filters follow the cursor. Selecting a later page keeps its active thread. Export uses up to twenty 500-message requests and stops with a visible error above 10,000 messages or 32 MiB of compact message data. The paged API remains available for larger exports.
- Planning validates completion evidence, retains it through reload and export, and rejects stale revisions. The editor preserves sprint IDs. Enabled schedules distinguish scheduled, paused and unknown times.
- Review the entire proposed file before explicitly confirming a planning or pinned memory sync. Confirmation sends both the preview digest and the source file digest. The GitHub fixture checks an immutable parent, a deleted source and an occupied destination. Only a new branch can be created. No live integration write was used in testing.
- Local Chromium used fixture responses for the panel. It exercised multi-character Kanban filtering, phase editing, preview and confirmation, later-page selection and multi-page download. Plan and Threads had zero horizontal overflow at 1440 and 390 px.
- The Desktop regression started with 100 saved turns. Appending one note and its acknowledgement previously left 100 rows on disk. The corrected journal retained all 102. After archive, the test recovered the oldest two by cursor. A malformed journal stayed intact on a failed append. The new limit of 100 applies to a response page. The local JSON store still reads and rewrites the complete journal on append. It cannot restore history that older builds already removed.
- The built Desktop sidecar served the Workbench in Chromium. Lobby navigation opened Threads and the runtime selector. Runtime (10), shell (3) and packaging (7) checks passed. This runner lacks the native Rust/Tauri toolchain. Installer smoke, external provider checks and the owner laptop evaluation remain separate.
- The six Phase 43 scripts ran via `node --import tsx` because the runner blocks the standalone tsx command's IPC socket. The earlier Windows measurements remain above. These independent Linux figures are local observations with concurrent workloads.

### Independent Linux benchmark

Node v24.24.0, linux 6.18.64, AMD EPYC 9V74 80-Core Processor, process RSS 356 MB.

| Workload | Operation | Cold ms | p50 ms | p95 ms |
| --- | --- | ---: | ---: | ---: |
| 25k | `lobbies` | 359.32 | 11.96 | 87.19 |
| 25k | `events80` | 42.86 | 17.51 | 138.61 |
| 25k | `eventsDefault` | 6.2 | 3.46 | 17.24 |
| 25k | `threads` | 17.46 | 4.46 | 8.61 |
| 25k | `threadMessages100` | 8.24 | 4.3 | 51.61 |
| 25k | `threadExport500` | 20.49 | 34.98 | 488.17 |
| 25k | `agentDefsSummary` | 79.57 | 85.86 | 689.8 |
| 5k | `threads` | 89.02 | 9.42 | 40.31 |
| 5k | `switchMessages` | 5.87 | 2.63 | 10.04 |
| 5k | `ganttPhases` | 1.63 | 0.84 | 1.78 |
| 5k | `memorySearch` | 1.01 | 1.58 | 3.23 |

### Isolated repeat

The concurrent run showed high variance on export and definitions. The repeat used the same code, machine and fixtures with no other verification commands running. Each series contains one cold request and 11 warm requests.

Node v24.24.0, linux 6.18.64, AMD EPYC 9V74 80-Core Processor, process RSS 346.3 MB.

| Workload | Operation | Cold ms | p50 ms | p95 ms |
| --- | --- | ---: | ---: | ---: |
| 25k | `lobbies` | 72.51 | 7.55 | 26.24 |
| 25k | `events80` | 37.84 | 10.72 | 298.37 |
| 25k | `eventsDefault` | 14.95 | 3.37 | 5.33 |
| 25k | `threads` | 13.1 | 3.95 | 9.08 |
| 25k | `threadMessages100` | 3.49 | 3.18 | 51.01 |
| 25k | `threadExport500` | 5.56 | 4.64 | 9.92 |
| 25k | `agentDefsSummary` | 21.13 | 10.56 | 12.27 |
| 5k | `threads` | 7.71 | 5 | 6.91 |
| 5k | `switchMessages` | 5.89 | 5.08 | 12.79 |
| 5k | `ganttPhases` | 4.78 | 3.64 | 8.19 |
| 5k | `memorySearch` | 1.62 | 2.55 | 5.77 |
