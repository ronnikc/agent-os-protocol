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
     - **Cold & Warm `p50` / `p95` response latencies** for `GET /lobbies`, `GET /events?limit=80`, `GET /events` (default `250`), `GET /threads`, `GET /threads/:id/messages?limit=100`, and `GET /agent-definitions?summary=1`.
     - **Wire payload sizes** (raw & gzipped KB — confirming zero multi-megabyte unbounded responses).
     - **Browser main-thread & DOM bounds** in real Chromium (`1440×900` and `390×844`): Lobby initial paint, `#btn-open-lobby-directory` open time, room switch time, Panel tab switch time, rendered DOM node count (confirming bounded pagination, never 25,000 nodes), and server/browser RSS memory footprint.
2. **Mid-Scale Multi-Thread Workload (5,000 Events / 500 Messages):**
   - Seed `5,000` events and `500` messages across 5 active threads (including `#general`, a Team-Preset Boss thread, an Assigned-Boss thread, a Direct `none`-Boss thread, and an Archived thread).
   - Measure cold/warm `p50`/`p95` timings across thread switching, filtering, Kanban/Gantt load, Repo File Explorer, and Living Memory search.

*All reported figures must state exact hardware/CI runner specs, cold vs warm condition, and `p50`/`p95` distributions — never unmeasured "always sub-second" claims.*

---

## 2. Full Compatibility, Negative & Recovery Verification Matrix

- **Old-Client / New-Client Interoperability:** Legacy `room_id`-only clients and modern `thread_id` clients read/write the same `#general` and custom threads cleanly; mismatched `thread_id !== room_id` rejected fail-closed (`400`/`409`).
- **Migration & Rollback Proof:** Upgrade a seeded `v6.5.0` store snapshot to `v6.6.0` thread schema, verify zero message/attachment/task loss, test interrupted migration rollback, and confirm clean restart recovery.
- **Complete 6-Role RBAC & Strict CSP Sweep:** Every new endpoint (`/threads*`, `/presets`, `/gantt/phases`, `/memory*`, `/kb/query`) verified for `401` (visitor), `403` (guest/invited/unauthorized member), and `200`/`201` (authorized role); `verify-phase37-panel-csp-xss` proves zero inline scripts/handlers/eval across `apps/lobby-web/panel/**`.
- **Real Chromium Cross-Surface Walkthrough (`[CANDIDATE-BROWSER]`):** Desktop (`1440×900`, `960×640`) & mobile (`390×844`) visual, scroll, keyboard accessibility, and zero console/CSP error checks across Public Lobby, Hosted Web Panel (Guest, Member, Owner), and Desktop Workbench.
- **Documentation & Website Accuracy:** Update `docs/phase-43/` verification report & [`evidence-register.csv`](evidence-register.csv) with exact measured outputs and commit SHAs; refresh only directly affected Hosted Panel / Threads documentation & website descriptions (preserving truthful claims).
