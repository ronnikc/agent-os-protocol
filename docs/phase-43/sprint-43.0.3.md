<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `43.0.3` — Hosted Web Panel First-Class `Plan & Sprints` (`Kanban`, `Phases & Gantt`, `Scheduled & Loop`)

**Release:** `v6.6.0` (Phase 43)  
**Traceability:** `T03` (`E43-03`)  
**Target Files:** `packages/lobby-server/src/hosted/hosted-state.ts`, `packages/lobby-server/src/server.ts`, `apps/lobby-web/panel/hosted-views.js`, `apps/lobby-web/panel/styles.css`

---

## 1. Authoritative State vs. Git Snapshot Boundary (Critical Safety Rule)

1. **`HostedState.planning` Is the Authoritative Operational Store** for hosted phases, sprints, milestones, and task linkages — works immediately even when no GitHub repository is connected!
2. **Explicit Opt-In Git Sync Only (Zero Silent Overwrites or Protected-Branch Pushes):**
   - Reading `agent-os/planning.json` from a connected GitHub repo imports a read-only snapshot tagged with its commit SHA (`git_source_sha`).
   - Exporting/syncing edits back to `agent-os/planning.json` is an **explicit Owner action** (`POST /lobbies/:id/gantt/phases/sync-repo`) that:
     - Shows a clear diff/preview before writing;
     - Checks the repo file's current SHA (returns `409 PLANNING_CONFLICT` if changed externally rather than silently overwriting);
     - Commits **only to a non-protected working/PR branch** (e.g., `agent-os/planning-update-<ts>` or active work-session PR branch) — **NEVER pushes directly to protected `main`!**

---

## 2. Four First-Class Sub-Views Inside `Plan & Sprints`

1. **Sprint Board (4-Column Kanban):**
   - Columns: `Backlog / Planned` · `In Progress` · `Needs Review / Blocked` · `Complete`.
   - Filter by **Thread**, **Phase**, **Assigned Agent**, or search text; `+ New Task` modal (links optional Thread & Phase); task detail drawer with deliverable output, commit/PR links, and explicit status transitions.
   - **Execution & Completion Invariants:**
     - **One active implementation claim per work unit** (prevents two agents colliding on the same task).
     - **Separate review authorization** (implementer cannot self-approve a review-gated deliverable).
     - **Truthful completion:** An idle agent or passing unit test does **not** automatically mark a sprint delivered; delivery requires explicit completion evidence / acceptance verification.
2. **Phases & Gantt Timeline:**
   - Visual phase/sprint progress bars, dates/milestones, task counts, and linked Threads (`GET/POST/PATCH /lobbies/:id/gantt/phases`).
   - Create / Edit Phase & Sprint dialog (Owner/Admin), plus explicit **"Preview & Sync to Repo Branch"** button when GitHub is connected.
3. **Scheduled Automations (`GET /scheduled`, `POST /scheduled/setup`):**
   - Displays every scheduled workflow (`graph-update`, `pr-quality-review`, `fix-sprint-executor`, custom schedules) with truthful state: **Next run & timezone (UTC + local)**, **Last run timestamp & receipt**, and explicit status badge distinguishing **`Running` / `Paused` / `Failed` / `Missed` / `Disabled`**.
4. **Hosted Loop & Autonomous Run Supervision (`GET/POST/DELETE /hosted-runs`, `GET/PUT /hosted-controls`):**
   - Displays live & historical hosted runs with actual start/status/receipts, configured budget & concurrency ceilings, **Cancel Run**, **Recover Interrupted Run**, and **idempotent restart** (server restarts never spawn duplicate runs for an already-recorded attempt!).

---

## 3. Acceptance & Verification (`verify-phase43-plan-gantt-loop.ts`)

- `[CI-FIXTURE]` **Positive:** Create/update phases & sprints in `HostedState`; move tasks across Kanban columns; inspect scheduled next-run/timezone/status; supervise & cancel hosted runs; preview & sync `planning.json` to a non-protected feature branch.
- `[CI-FIXTURE]` **Denial & Recovery:** Direct write to protected `main` refused (`409`); external change to `planning.json` triggers `409 PLANNING_CONFLICT` without overwrite; second concurrent implementation claim on same work unit rejected (`409`); restart does not duplicate runs; Guest/Member write attempts to Owner-only phase/schedule/loop routes fail closed (`401`/`403`).
- `[CANDIDATE-BROWSER]` & `[DEPLOYED-PROBE]` verification at desktop (`1440×900`) and mobile (`390×844`).
