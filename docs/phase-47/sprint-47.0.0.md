<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `47.0.0` — Projects: Orchestrated Teams, Shared Context & Project Learning

**Release:** `v7.0.0` (Phase 47 Lead-In Sprint)  
**Traceability:** `T20` (`E47-00A`, `E47-00B`, `E47-00C`)  
**Prerequisite Gates:** `44.0.5` remediation ([PR `#804`](https://github.com/ronnikc/agent-os-protocol/pull/804)) merged + Phase 45 (`v6.8.0`) + Phase 46 (`v6.9.0`) delivered and verified.  
**Delivery Structure:** Split into **three individually testable Work Packages and PRs** — never merged as one monolithic PR:
- **Work Package A (`E47-00A`, PR A):** [Domain Model, Persistence, Membership, Root/Child Threads, Migration & Scope Resolver](sprint-47.0.0-wp-a-domain-storage-scope.md)
- **Work Package B (`E47-00B`, PR B):** [Roster-Based Project Boss Orchestration, Task DAG, Requests & Complete Hosted/Desktop UX](sprint-47.0.0-wp-b-orchestration-dag-requests.md)
- **Work Package C (`E47-00C`, PR C):** [Scoped Project Shared Context/Memory, Retrieval & Controlled Forge Dataset/Learning Pipeline](sprint-47.0.0-wp-c-context-memory-forge-learning.md)

---

## 1. Objective & Operating Vision

Deliver **Projects** as a first-class, authorization-bounded operational dimension connecting Agent OS Protocol's existing Lobbies, canonical Threads, Tasks, Requests, configured roster specialists, team presets, Living Memory, Knowledge Base, and Forge training compiler across **Hosted Web Panel** and **Installed Desktop Panel**.

- **Real Daily Coordination:** An operator (including the owner post-`v7.0.0` on a Windows laptop with runtime hardware detection) opens one coordinating **Root Project Thread**, nominates an existing configured roster agent as **Project Boss** (distinct from Lobby Boss if desired), assigns configured roster specialists (mixing remote/CLI providers and local offline specialist models concurrently), delegates real tracked child work with dependency graphs and isolated worktrees/PRs, governs high-consequence requests with trusted `DecisionReceipt`s, curates scoped shared project context, and explicitly compiles approved project experience into leak-free local Forge training datasets with specialist review and generation rollback.
- **Strict Non-Goals & Anti-Patterns (Explicitly Forbidden):**
  - Not a cosmetic project tag/label or static dashboard.
  - Not a cloned third-party chat layout, sidebar, or proprietary terminology.
  - Not a duplicate chat store, duplicate task engine, or synthetic "dispatched" prose status.
  - Not an unrestricted transcript dump into every agent's context window.
  - Not automatic background training on user chats or unauthorized frontier model distillation.
  - Not hard-coded provider/model mapping from agent nicknames (`Astra`, `Opus`, `Neon`, `Node`).

---

## 2. Work Package Decomposition & Merge Gate Sequence

| PR / WP | Evidence ID | Core Modules Extended | Verification Entry Point | Merge Gate |
|---|---|---|---|---|
| **PR A (WP-A)** | `E47-00A` | `protocol-core/lobby-protocol.ts`, `protocol-core/thread-workbench.ts`, `lobby-server/{store,sqlite-store,hosted-state,routes/thread-routes}`, `panel-routes/workbench-routes.ts` | `verify-phase47-projects-domain.ts` | Failing-first Cat. 1 & 2 pass + full CI green + specialist review (`lobby-architect`, `database-administrator`, `security`, `enterprise-sso-rbac-architect`) |
| **PR B (WP-B)** | `E47-00B` | `lobby-server/{coordinator,hosted/boss-delegation,hosted/task-dag,hosted/task-repository}`, `protocol-core/delivery-workflow.ts`, `relay/{lobby-mcp-server,agent-host}`, `adapters/api-runtime.ts`, `panel-routes/local-requests-routes.ts`, `apps/lobby-web/panel/*`, `apps/workbench-ui/*` | `verify-phase47-projects-orchestration.ts` + Two-Project Real-Executing Orchestration Exercise + Real Chromium E2E | Failing-first Cat. 3, 4, 5 & UX pass + full CI green + specialist review (`boss-agent`, `runtime-adapter`, `mcp-architect`, `desktop-workbench-ux-architect`, `accessibility`) |
| **PR C (WP-C)** | `E47-00C` | `lobby-server/routes/planning-memory-routes.ts`, `panel-routes/{ops-routes,forge-routes}.ts`, `memory/self-learning-engine.ts`, `forge/{dataset-compiler,dataset-store,permissions-and-lineage,background-capture}`, `agent-os/scripts/forge-service.ts`, Hosted/Desktop Context & Forge UI | `verify-phase47-projects-context-and-forge.ts` + Real Chromium E2E | Failing-first Cat. 6, 7 & 8 pass + full CI green + specialist review (`dataset-curation-and-forge-engineer`, `training`, `security`, `eu-ai-act-compliance-auditor`) |

---

## 3. Mandatory Real-Executing Disposable Orchestration Exercise

Delivered in WP-B and extended with context + Forge export verification in WP-C, executed through **supported real product entry points** (Hosted Lobby HTTP/WS/Panel + installed/native candidate Desktop Workbench sidecar) against a disposable git repository fixture — **zero fabricated task IDs and zero replayed transcripts**:

1. **Setup in One Lobby:**
   - Create **Project A**, **Project B**, and keep one **standalone Thread** + `#general` in the same Lobby.
   - Appoint **distinct Project A Boss** (e.g., roster agent `boss-a` bound to simulated remote adapter) vs **Lobby Boss** (distinct roster agent `lobby-boss` — verify `lobby-boss` is NEVER invoked for Project A).
   - Assign **4 existing named qualified specialists** from the Lobby roster (backend, frontend, independent reviewer, documentation) mixing at least **one local specialist adapter** and **one simulated remote/provider adapter** with real execution lifecycle (optional `[AUTH-PROVIDER-LIVE]` calls strictly separate and only with dedicated approved non-personal test accounts).
2. **Bounded Dependency Graph Execution (Project A):**
   - Enter operator goal in Project A's root Thread.
   - Project A Boss decomposes into tracked DAG: `backend/API` → `frontend` → `independent review` (strictly different agent than implementer) → `fix if needed` → `documentation` → verified acceptance and authorized PR merge in disposable repo.
   - Verify real child Threads, canonical Tasks, isolated worktrees/branches for code units (and zero worktree/PR invented for pure documentation/text units), and structured handoffs back to the root Thread.
3. **Scoped Context, Human Request Decision & Completion:**
   - Publish approved backend finding to `project:A` context; verify authorized Project A frontend specialist retrieves it while unauthorized Project B agents and standalone Thread receive zero leak (canary-verified).
   - Trigger one human-only authority Request (e.g., authorized publish/merge or spend); verify Boss escalates with exact source/terms/consequence, operator decides with a trusted scoped `DecisionReceipt`, and the blocked operation resumes **strictly once**.
   - Verify Project A reaches `completed` only after all required DAG nodes are accepted/dispositioned with verified commit/test/PR evidence and zero unresolved required Requests, producing a factual root summary with artifact links.
4. **Isolation & Alternate Boss Second Run (Project B):**
   - Run a second project (**Project B**) with a **different Boss/provider** and **overlapping specialist roster membership**, carrying distinct canary strings; verify zero cross-project memory/search/count/session bleed and independent per-project agent sessions.
5. **Controlled Forge Export Witness (WP-C):**
   - Explicitly grant capture/curation + export + local-train permissions on approved Project A records only; compile SFT/DPO/GRPO dataset with frozen held-out split; verify manifest digests, excluded-row reasons, zero secrets, and zero Project B leakage; run supported Forge local training witness & candidate evaluation/rollback check.
6. **Cross-Surface Witness:** Run against **both** Hosted Panel/Lobby and Desktop Workbench sidecar; log exact environment boundaries and limitations in `docs/phase-43/evidence-register.csv`.

---

## 4. Eight Mandatory Failing-First Acceptance Categories

Every category below MUST have failing-first automated tests committed permanently across `verify-phase47-projects-{domain,orchestration,context-and-forge,ux-and-perf}.ts`:

| # | Category | Required Positive & Negative Assertions | Owner WP |
|---|---|---|---|
| **1** | **Backward Compatibility & Migration** | Migrate existing Lobby Rooms/Threads, `#general`, worktrees, and messages across SQLite schema v2 → v3 and Desktop store versions with zero lost IDs/history and zero accidental context sharing. Atomic project create/archive (no duplicate root, no orphan graph), pre-migration backup & rollback, reopen, and all project-independent Phase 43–46 paths still pass. | WP-A |
| **2** | **Scope Enforcement & RBAC** | 6 roles × 2 projects × visibility (`private` vs opt-in redacted `public`) × agent/Thread membership × same/different Lobby across REST, WebSocket, MCP, direct URLs, search, tasks, requests, context, files, export, and presenter mode. Stale/mismatched `(lobby_id, project_id, thread_id, task_id)` tuples fail closed. Private projects never counted or leaked to public Guests. Revoked/expired membership immediately blocks access and halts dispatch. | WP-A |
| **3** | **Orchestration & Boss Resolution** | Actual named roster agent dispatch + linked child Thread/Task/worktree; zero broadcast on empty/unassigned child; explicit `none`; `inherit` → Project Boss; explicit allowed child override; unrelated Lobby Boss never invoked; ambiguous/unavailable agent refuses; Boss cannot self-appoint or widen tools/spend/roles; real DAG dependencies, reviewer/implementer separation, and verified acceptance evidence. | WP-B |
| **4** | **Recovery & Contention** | Race duplicate project create & task dispatch, stale CAS revision/file lease rejection, crash before and after side effects, process restart, partial plan reconciliation, provider quota exhaustion, mid-project Boss swap, cancellation, external PR merge/CI state change, offline/disconnect, and resume. Strictly one live attempt per work unit, zero silent paid fallback, zero duplicate PRs. | WP-B |
| **5** | **Requests & Approval Authority** | Scoped human authority vs low-risk Boss coordination triage (`hand_raise`, info clarification). Forged/wrong signer, mismatched project/thread/task/revision/digest, expired/revoked receipt, and denied spend/destructive/publish/training/export actions produce **zero side effects**. Context/memory/CI evidence never grants permission. | WP-B |
| **6** | **Scoped Shared Context & Security** | Two Projects with overlapping roster and distinct canary strings: Project A cannot read, summarize, export, search, count, or train on Project B. Thread-private source stays private after summarization. Revision/supersession conflicts, stale context detection, indirect prompt-injection defense, revoked grant cache/embedding/index eviction, zero secrets/env tokens/hidden CoT in captured artifacts. | WP-C |
| **7** | **Forge Dataset Curation & Local Learning** | Default project performs zero capture/dataset/training. Separate explicit grants for curation, export, local-train, provider-reuse, and activation. Manifest IDs & SHA-256 hashes match exact selected rows; excluded rows carry explicit reasons (including unknown/forbidden frontier provider output terms). Leak-free frozen held-out splits, zero secrets in preview/log/archive, idempotent export, supported local Forge training witness + evaluation/rollback, rights withdrawal blocks future training & quarantines descendants, unsupported local backend reports actionable status without cloud GPU fallback. | WP-C |
| **8** | **End-to-End UX, Accessibility & Performance** | Success + error/recovery/offline/loading/empty states on Hosted & Desktop with real role/permission boundaries; keyboard navigation, focus, screen-reader status announcements, WCAG AA, Light/Dark/System; viewports `390×844`, `960×640`, `1440×900`, `2560×1440` + `200%` zoom; CLI/MCP & 4-language SDK/schema compatibility; measured cold/warm `p50`/`p95` across Phase 43 25k+ event + multi-project graph/context workloads; zero regression across Phases 43–46. | WP-B, WP-C, `47.0.2` |
