<!-- SPDX-License-Identifier: Apache-2.0 -->
# Phase 43 Verification & Performance Report (`v6.6.0` Pre-Review Candidate)

> **Release status:** Pre-review candidate on frozen `package.json` version `6.5.0`. Version bump, `v6.6.0` git tag, and release publication remain strictly on hold pending independent Astra review, fix sprint, and explicit Owner authorization (Sprint `43.0.7`).

---

## 1. Evidence Classification Summary

| Evidence Class | Scope Covered | Status | Notes |
| --- | --- | --- | --- |
| `[CI-FIXTURE]` | `npm run verify-phase43` (6 suites: `43.0.1`–`43.0.6`), `tsc -b`, `build-workbench-ui`, `typecheck-scripts`, Phase 37 CSP/XSS, Phase 39 RBAC/Presenter, Phase 40 Agents/Work, Phase 42 RBAC/Desktop/Connected Journeys | **Pass** | All 6 Phase 43 suites wired into `verify-all` in `package.json` (runs on Ubuntu + Windows in CI) |
| `[CANDIDATE-BROWSER]` | Real Chromium walkthrough on local candidate Hosted Lobby (`127.0.0.1:18743/`), Hosted Panel Guest & Owner (`127.0.0.1:18743/panel/` at `1440×900` & `390×844`), and Desktop Workbench (`127.0.0.1:18744/` at `1440×900`) | **Pass** | 0 console errors, 0 page errors, 0 CSP violations, 0 unexpected HTTP >= 400 responses; 6 initial UI/badge defects fixed and re-verified 6/6 Pass |
| `[NATIVE-CANDIDATE]` | Desktop native bundle / installer smoke (where supported) | **Pending** | Covered by Desktop release verification / Astra review sprint (`43.0.7`) |
| `[AUTH-PROVIDER-LIVE]` | Live external provider smoke | **Not Applicable** | Deferred to Phase 44 (`44.0.1`) opt-in live discovery |
| `[DEPLOYED-PROBE]` | Routine post-merge live probe on `lobby.agent-os-protocol.com` & `/panel/` | **Pending** | Executes immediately after PR B merges and automatic `deploy.yml` finishes |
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
