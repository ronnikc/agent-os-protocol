<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `47.0.0` Work Package B — Project Boss Orchestration, Task DAG, Requests & Complete Hosted/Desktop UX

**PR Scope:** PR B (Builds on merged WP-A `E47-00A`, `44.0.5` remediation `#804`, and Phase 45 work claims/file leases/fencing)  
**Evidence ID:** `E47-00B` · **Traceability:** `T20`  
**Specialist Reviewers:** `boss-agent`, `runtime-adapter`, `mcp-architect`, `desktop-workbench-ux-architect`, `frontend`, `ux`, `accessibility`, `spend-control-and-order-engine-architect`, `e2e-architect`

---

## 1. Human Workflow & Real Roster-Based Orchestration (B1)

### 1.1 End-to-End Operator Flow
1. From a new or existing Project, the operator works in the **Root Project Thread**, chooses existing configured roster agents and an explicit **Project Boss** (e.g., an existing roster agent configured on the owner's chosen runtime/model), and optionally links an explicitly authorized repository scope / DeliveryWorkflow track.
2. Operator states a real multi-part goal (e.g., *"Complete backend schema and API, frontend views, independently review security/quality, document the new capability, and deliver verified PRs"*).
3. Project Boss produces a bounded dependency graph (concrete deliverables, path/task scope, acceptance tests, assignee requirements, cost/data boundaries, and required human approvals), asks clarifying questions only when genuinely needed, and dispatches **actual tracked tasks** via existing `coordinator.ts`, `boss-delegation.ts`, `task-dag.ts`, `task-repository.ts`, and `delivery-workflow.ts` (never fabricating IDs or declaring "dispatched" from prose!).
4. Active `DeliveryWorkflow` track gates (`Express Fix`, `Prototype`, `Feature Bolt`, `Production Release`) are respected without imposing a second redundant mandatory approval on already-authorized work.

### 1.2 Decoupled Roster Selection & Provider-Neutral Structured Tools
- **Zero Hard-Coded Agent/Model Names:** Every specialist runs on the exact provider, model, runtime profile (`antigravity-agy`, `claude-cli`, `codex-cli`, `gemini-cli`, `api`, `local-offline`), and skills configured on its roster entry. Local offline specialists and frontier remote specialists are equally eligible and can review each other's work.
- **Qualification & Capacity Matching:** Boss matches roster agents by configured skills, live availability, tool/repo permissions, provider auth/quota state, `localOnly` lock, budget cap, and current worker load. Never auto-creates ad-hoc unconfigured agents or delegates outside `project.selected_roster_ids`.
- **Canonical Server-Side Structured Tools (`packages/relay/src/lobby-mcp-server.ts`, `packages/adapters/src/api-runtime.ts`):**
  - `create_project_child_thread`, `assign_project_task`, `inspect_project_board`, `ask_project_agent` (advisory consultation without creating a tracked task), `triage_project_request`.
  - Existing directive parser remains safely supported for older clients, strictly enforcing project scope and server-side canonical `agent_id` resolution (never free-text ambiguity).
  - Native adapter subagents (where supported) integrate ONLY via explicitly registered roster-bound roles and existing execution policies — never bypassing project roster membership.

### 1.3 Real Linked Artifacts & Honest Execution State
- Each tracked work unit atomically creates/links:
  - One real **child Thread** (`thread_role: 'project_child'`, `parent_thread_id: project.root_thread_id`).
  - One canonical **Task** (`LobbyTask` / Desktop Sprint card — single state machine, never duplicated per view).
  - For repository-mutating units only: one isolated git **worktree/branch**, authorized runtime handle, and publication operation. Pure text/research/documentation tasks **never** invent worktrees or PRs.
- **Independent Review Separation:** Required review work units enforce `reviewer_agent_id !== implementer_agent_id` server-side.
- **Root Responsiveness & Structured Handoffs:** Child threads execute asynchronously while the Root Thread remains interactive for follow-ups, status inspection, and request decisions. Child results travel back to the root via structured progress/handoff envelopes with exact artifact/commit/test references — never equating a provider turn finishing with verified task acceptance.
- **Truthful Execution States:** `queued`, `active`, `blocked`, `in_review`, `idle`, `completed`, `failed`, `cancelled` derived strictly from actual runtime/evidence state.

---

## 2. Coordination Reliability, Recovery & Resource Limits (B2)

### 2.1 Durable Outbox, Fencing & Crash/Restart Reconciliation
- Persist a durable **`project_dispatch_outbox`** record per work unit before spawning runtime/worktree side effects containing: `operation_id`, `idempotency_key`, `project_id`, `task_id`, `work_unit_id`, `attempt_id`, `assignment_revision`, `lease_token` (Phase 45 work claims & file leases), `runtime_session_id`, `repo_sha`, and `dependency_digests`.
- **Parallel vs. Serial Execution:** Independent DAG nodes run in parallel up to project & global worker limits; conflicting file/branch mutations or merge steps serialize via Phase 45 file leases and repository branch protections (never an arbitrary global single-PR limit).
- **Fencing & Idempotency:** Stale worker outputs carrying superseded `assignment_revision` or expired `lease_token` are rejected (`409 WORK_UNIT_FENCED`). Unique event and result IDs prevent duplicate handoffs, duplicate PRs, duplicate notifications, or double-completed tasks.
- **Full Failure & Recovery Matrix:** Clean audited handling for explicit cancel, pause, resume, process crash before/after dispatch, daemon restart, provider quota exhaustion, unavailable runtime, provider pause, network disconnect, external PR merge/CI state drift, and authorized agent replacement.
- **Zero Silent Billing/Account Switches:** Reassigning a task or resuming after failure preserves exact `task_id` and context identity while strictly obeying `localOnly` and zero-silent-billing-switch invariants from Phase 44 (`44.0.1` / `44.0.5`).

### 2.2 Resource Awareness, Event-Driven Updates & Honest Completion
- Enforce project & global worker caps plus runtime-detected memory/VRAM/storage pressure checks; queue safely when resources, quotas, or required reviews block progress.
- Clearly surface **continuation boundaries** in UI (e.g., which Desktop-local workers stop on laptop sleep/close/disconnect vs. which Hosted runs continue server-side).
- Scheduled/loop tasks may link to `project_id` ONLY under explicit existing scheduling grants (`project.schedule_constraints.allowScheduledTasks === true`); project creation activates zero background automations.
- Project Boss consumes **event-driven state updates** and explicit milestone reconciliation rather than continuous expensive polling loops, summarizing to the operator at consequential milestones or when human intervention is required.
- **Project Completion Gate:** Transitioning a Project to `completed` requires every required DAG node to be accepted with verified deliverables/CI/PR evidence (or explicitly dispositioned/skipped honestly) and zero unresolved required Requests.

---

## 3. Unified Task & Requests Integration (B3)

- **Single Canonical System:** Extend `LobbyTask`, `LobbyRequest`, sprint cards, phases, runs, reviews, and evidence records with nullable `project_id`, `root_thread_id`, and `child_thread_id`. Existing global Task/Kanban/Plan & Sprints/Requests/Activity views remain valid and gain project-scoped filtering backed by the exact same authoritative store.
- **DAG Cycle & Evidence Enforcement:** Dependency edges validated strictly within the same `project_id` with cycle rejection (`400 TASK_DAG_CYCLE`). Completion requires real test/CI/PR evidence (built directly on `44.0.5` `verifyOperationsEvidence` — never caller/model booleans).
- **Coordination Triage vs. Human-Only Authority:**
  - **Boss-triagable coordination:** `hand_raise`, clarification questions, permitted within-mandate work reassignment.
  - **Human-only authority (always escalated to authorized human):** charter/scope change, sensitive file/repo access, destructive action, publish/merge, financial spend, Forge training/export, role/member changes.
  - Requests display exact `project_id`, `child_thread_id`, `task_id`, decision terms, options, and consequences, and bind to a single-use trusted `DecisionReceipt` (`packages/protocol-core/src/decision-receipts.ts`).
  - On approval, **only the exact blocked operation resumes strictly once** matching `(receipt_digest, revision, project_id, task_id, actor)`. Denied/revoked receipts never authorize retries; project membership, Boss prose, memory, or green CI never infer approval; **no "approve all" bypass endpoint**.

---

## 4. Product Experience & `DESIGN.md` Requirements (Hosted & Desktop)

- **Native Extension of Existing UI:** Add **Projects** as a first-class entry and scope selector inside existing Hosted Panel (`apps/lobby-web/panel/hosted-role-shell.js`, `hosted-plan-view.js`) and Desktop React Workbench (`apps/workbench-ui/src/App.tsx`, `views/ThreadWorkspaceView.tsx`) using existing `DESIGN.md` tokens, typography, cards, forms, and strict CSP (`script-src 'self'`, zero inline handlers/eval). No duplicate parallel navigation; smooth switching between selected Project, standalone Threads, and Lobby overview with preserved selection/search/filter state and deep links.
- **Operational Clarity (Progressive Disclosure):**
  - Default Project view centers on the interactive **Root Thread** + concise Project Header (name, goal, appointed Boss & runtime badge, active roster chips, live worker/task status, cost/`\$0` boundary badge, and one-click Stop/Pause).
  - Child Threads, Project Tasks/DAG/Kanban, Requests, Shared Context (WP-C), and Forge Dataset actions (WP-C) are directly reachable without CLI or developer mode while keeping raw Thread and Task histories intact.
  - Every active worker visibly displays **who** is working, **where** (Desktop local / Desktop harness / Hosted cloud), **provider/model identity**, **permission & spend/quota boundary**, **what is blocked**, and **what stops on desktop close/sleep**.
- **Accessibility, Themes & Responsive Targets:**
  - Keyboard navigation, focus management, ARIA live status announcements, WCAG AA contrast, Light/Dark/System themes.
  - Verified in real Chromium across **`390×844`**, **`960×640`**, **`1440×900`**, **`2560×1440`**, and **`200%` browser zoom** covering live data, empty, loading, error, offline, and slow-network states with zero horizontal overflow, zero console/CSP errors, and zero secrets in URLs/logs/presenter/guest views.

---

## 5. WP-B Verification Suite (`verify-phase47-projects-orchestration.ts` + Chrome E2E)
- **Category 3 (Orchestration):** Named roster dispatch, linked child Thread/Task/worktree, zero broadcast on unassigned child, `none`/`inherit`/override Boss resolution, Lobby Boss non-interference, ambiguous/unavailable refusal, Boss privilege-escalation refusal, DAG ordering, independent reviewer enforcement.
- **Category 4 (Recovery & Contention):** Duplicate create/dispatch races, stale revision/lease fencing, crash pre-/post-side-effect + restart reconciliation, quota exhaustion, Boss swap, live cancellation, external PR/CI state change, offline/disconnect recovery, zero silent paid fallback, zero duplicate PRs.
- **Category 5 (Requests):** Coordination triage vs human-only escalation; forged/wrong signer, wrong project/thread/task/revision, expired/revoked receipt, and denied spend/destructive/publish actions produce zero side effects; once-only resumption on valid receipt.
- **Real-Executing Disposable Two-Project Orchestration Exercise:** Executed on BOTH Hosted Lobby/Panel and Desktop Workbench sidecar + real Chromium desktop/mobile E2E (`1440×900`, `390×844`).
