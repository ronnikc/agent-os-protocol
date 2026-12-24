<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `43.0.6` — Cross-Surface Verification, 25,000+ Event Performance Benchmark, Compatibility & Docs

**Release:** `v6.6.0` (Phase 43)  
**Traceability:** `T01`–`T05` (`E43-06`)

---

## 1. Mandatory Large-Dataset Performance & Resource Benchmarks

To guarantee the Public Lobby and Hosted Panel stay responsive under true production scale — without making unmeasured universal speed claims — Sprint `43.0.6` runs **two explicit benchmark workloads** against a live local server and records measured results:

1. **Production-Scale Workload (25,000+ Events):**
   - Seed a test lobby with **`>= 25,000` events**, **`>= 1,000` messages** across multiple threads, and **`142` catalog agents (`20` active)**.
   - Measure and report:
     - **Cold & Warm `p50` / `p95` response latencies** for `GET /lobbies`, `GET /events?limit=80`, `GET /events` (bounded default `250`), `GET /threads` (bounded default `50`), `GET /threads/:id/messages?limit=100`, `GET /threads/:id/export?limit=500` (Owner-only bounded export), and `GET /agent-definitions?summary=1`.
     - **Wire payload sizes** (raw & gzipped KB — confirming zero multi-megabyte unbounded responses and confirming `?limit=all` cannot bypass pagination bounds).
     - **Browser main-thread & DOM bounds** in real Chromium (`1440×900` and `390×844`): Lobby initial paint, `#btn-open-lobby-directory` open time, room switch time, Panel tab switch time, rendered DOM node count (confirming bounded pagination, never 25,000 nodes), and server/browser RSS memory footprint.
2. **Mid-Scale Multi-Thread Workload (5,000 Events / 500 Messages):**
   - Seed `5,000` events and `500` messages across 5 active/archived threads (`#general`, Team-Preset Boss thread, Assigned-Boss thread, Direct `none`-Boss thread, and an Archived read-only audit thread).
   - Measure cold/warm `p50`/`p95` timings across thread switching, cursor pagination (`Load older`), Kanban/Gantt load, Repo File Explorer, and Living Memory search.

*All reported figures must state exact hardware/CI runner specs, cold vs warm condition, and `p50`/`p95` distributions — never unmeasured "always sub-second" claims.*

---

## 2. Full Compatibility, Public/Private Authorization & Recovery Verification Matrix

- **Old-Client / New-Client Interoperability:** Legacy `room_id`-only clients and modern `thread_id` clients read/write the same `#general` and custom threads cleanly; mismatched `thread_id !== room_id` rejected fail-closed (`400`/`409`).
- **Migration, Non-Destructive Archiving & Rollback Proof:** Upgrade a seeded `v6.5.0` store snapshot to `v6.6.0` thread schema, verify zero message/attachment/task loss, verify archiving preserves immutable history while rejecting new writes (`409 THREAD_ARCHIVED`), test interrupted migration rollback, and confirm clean restart recovery.
- **Exact 6-Role × Public/Private Visibility × Cross-Thread RBAC Sweep (Aligned with `43.0.1`–`43.0.2`):**
  - **Public Lobby (`visibility: 'public'`):** Confirm `visitor`, `guest`, and `invited` receive **`200` redacted public read-only responses** on public summary routes (`GET /lobbies/:id`, `/agents`, `/tasks`, `/gantt/phases`, bounded `/events`, and `visibility: 'public'` `/threads` + `/threads/:id/messages`), receive **`401` (`visitor`) / `403` (`guest`/`invited`)** on private threads, private files, memory, KB writes, approvals, team, integrations, and export, and receive **`401`/`403`** on ALL write/mutation endpoints.
  - **Private Lobby (`visibility: 'private'`):** Confirm `visitor` receives **`401`** and `guest`/`invited` receive **`403`** on ALL read and write endpoints with zero metadata leakage.
  - **Member, Owner/Admin, Cross-Thread & Revocation:** Confirm `member` reads/posts in authorized threads while denied `403` on Owner-only mutations and export; confirm cross-workspace/cross-thread access returns `403`/`404`; confirm revoked members are immediately denied writes and private reads (`403`) with in-flight work halted and audit history preserved.
  - Confirm `verify-phase37-panel-csp-xss` proves zero inline scripts/handlers/eval across `apps/lobby-web/panel/**`.
- **Real Chromium Cross-Surface Walkthrough (`[CANDIDATE-BROWSER]`):** Desktop (`1440×900`, `960×640`) & mobile (`390×844`) visual, scroll, keyboard accessibility, and zero console/CSP error checks across Public Lobby, Hosted Web Panel (Guest, Member, Owner), and Desktop Workbench.
- **Documentation & Website Accuracy:** Update `docs/phase-43/` verification report & [`evidence-register.csv`](evidence-register.csv) with exact measured outputs and commit SHAs; refresh only directly affected Hosted Panel / Threads documentation & website descriptions (preserving truthful claims).
