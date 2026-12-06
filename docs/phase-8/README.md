<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 8 — Complete Panel Experience, Local-First Apps (incl. Jog CI), Live DAG Gantt & Unified Approvals

**Status** — **Complete (`v1.6.0`)** · All Sprints `8.0.0`–`8.5.0` shipped on `main` with dual-OS CI verification.

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Release Evidence](release-evidence.md) · [Phase 7 status](../phase-7/README.md)

---

## Release objective

Phases 5–7 shipped the cross-platform Tauri v2 Desktop App, Tiered Local Sandbox, Living SQLite Memory, Durable Live Loop Mode, Closed-Loop Self-Learning, Precision Coordination, Offline Local AI, Zero-Python Citation RAG, Prompt-Injection Firewall, Custom Automations, UI Assist v2, and the Operations & FinOps Cockpit. **Phase 8 completes the user-facing Panel experience and eliminates every remaining stub or legacy view across all tabs:**

1. **Hardened Workspace Files Explorer (`AO-8A`).** Re-root `/api/files` to `activeWorkspaceDir` with strict `assertInsideRoot()` boundary checks, CSRF mutation protection, and secret-file denylisting (`.env*`, `*.pem`, `*.key`, vault files). Add workspace file & content search, create/rename/delete, Sandbox-backed save/undo, active Phase 6 **File-Lease badges**, and 1-click **Index to Knowledge RAG**.
2. **Local-First Apps Hub, MCP Server Manager & Jog CI (`AO-8B`).** Turn the Apps tab into a full Local & Desktop powerhouse (no more hosted-only empty screen): **Local MCP Server Manager** (register, health-check, toggle, export IDE configs for Claude Desktop / Cursor / Windsurf), **Jog CI** drop-in GitHub Actions runner integration (`jog`, `jog-max`, `jog-max-4vcpu`, `jog-max-8vcpu` workflow scaffold + existing workflow converter + [Jog CI sign-up](https://usejog.com/join/ronnikc)), Local AI (Ollama/LM Studio) health card, local chat/webhook bridge configuration, and sandboxed CI/Vercel/Supabase repo scaffolds.
3. **Live DAG Gantt & Smart Kanban/Sprint (`AO-8C`).** Auto-detect `docs/phase-*/`, `agent-os/planning.json`, and live tasks in Gantt; visualize `depends_on` DAG links, blocked/critical-path tasks, and parallel execution waves with 1-click **Run Sprint in Loop Mode**. Upgrade Tasks Kanban with drag-and-drop, search/filter bar, DAG chips, **1-click SmartDispatcher Auto-Assign**, and Task Detail Run Trace + Maker-Checker Handoff review; add pre-flight wave/conflict preview in Sprint Planner.
4. **Native Panel UI Wiring for Phase 6 & Phase 7 Engines (`AO-8D`).** Upgrade the 4 legacy tabs directly to their live Phase 6/7 backends:
   - **Loop Tab** → real `/api/loops/v2` live sandbox runs, auto-rollback diff badges, and parallel wave view.
   - **KB Tab** → Local Zero-Python Document Dropzone (`.pdf`/`.docx`/`.html`/`.csv`/`.json`/`.md`), Citation RAG search (`[title#chunk-n]`), and Prompt-Injection Firewall badges (`/api/kb/v2/*`).
   - **Scheduled Tab** → Custom 5-Field Cron & Typed Event Automation Builder + execution history (`/api/automations/*`).
   - **UI Assist Tab** → `<agent-os-assist>` v2 1-tag Web Component snippet generator, interactive preview, and live diagnostics redaction tester.
5. **Unified Approvals Inbox & Messages v2 (`AO-8E`).** Consolidate all human-in-the-loop approvals into `requests.js` (Lobby Requests, Durable Loop Checkpoints, FinOps Spend Pauses, Sandbox Diff Applies, Skill Proposals, Maker-Checker Handoffs) via `/api/approvals/unified`; add full-text search, local RAG file attachments, `@agent` quick-insert, and Firewall warning badges to `messages.js`.
6. **Phase 8 E2E Gate, Docs/Website Sync & `v1.6.0` Release (`AO-8F`).** Add `npm run verify-phase8-e2e` (in `verify-all`), expand `verify-ui`, publish `docs/phase-8/release-evidence.md`, update `README.md`, `docs/`, and `apps/website/index.html`, and ship `v1.6.0` multi-OS installers.

---

## Architecture overview

```mermaid
flowchart TB
    subgraph S80["8.0 · Hardened Workspace Files Explorer"]
        FAPI["/api/files (activeWorkspaceDir)\nassertInsideRoot + Secret Denylist"]
        FUI["files.js: Search · CRUD · Leases\nSandbox Save · Index to RAG"]
    end

    subgraph S81["8.1 · Local Apps Hub, MCP & Jog CI"]
        MCP["Local MCP Server Manager\n& IDE Config Export"]
        JOG["Jog CI App (usejog.com)\nDrop-In Runner Scaffold & Converter"]
        SCAF["Sandboxed CI / Vercel / Supabase\n& Local Chat Bridge"]
    end

    subgraph S82["8.2 · Live DAG Gantt & Smart Kanban"]
        GNT["gantt.js: Auto-Detect Phases\nDAG Deps · Waves · Launch Loop"]
        KNB["tasks.js + sprint.js: DnD · Filter\nSmartDispatcher · Handoff Review"]
    end

    subgraph S83["8.3 · Native Phase 6/7 Tab Upgrades"]
        LP["loop.js -> /api/loops/v2"]
        KB["kb.js -> /api/kb/v2 RAG"]
        SC["scheduled.js -> /api/automations"]
        UA["uiassist.js -> <agent-os-assist> v2"]
    end

    subgraph S84["8.4 · Unified Approvals & Messages v2"]
        APP["requests.js -> /api/approvals/unified\n(Lobby · Loops · FinOps · Skills · Handoffs)"]
        MSG["messages.js: Search · RAG Attach\nFirewall Risk Badges"]
    end

    FAPI --> FUI
    MCP --> SCAF
    JOG --> SCAF
    GNT --> KNB --> LP
    KB --> MSG
    APP --> LP
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [8.0.0 — Hardened Workspace Files Explorer (`AO-8A`)](sprint-8.0.0.md) | `activeWorkspaceDir` file API with strict boundary + secret-file denylist + CSRF, file/content search, CRUD, File-Lease badges, 1-click RAG index | `npm run verify-workspace-files` · `npm run verify-ui` |
| [8.1.0 — Local-First Apps Hub, MCP Manager & Jog CI (`AO-8B`)](sprint-8.1.0.md) | Local & Hosted **Jog CI** App (`https://usejog.com/join/ronnikc`, workflow scaffold + runner label converter), Local MCP Server Manager, Local AI health card, sandboxed repo scaffolds | `npm run verify-local-apps` · `npm run verify-ui` |
| [8.2.0 — Live DAG Gantt, Smart Kanban & Sprint Wave Preview (`AO-8C`)](sprint-8.2.0.md) | Multi-source Gantt auto-detection (`docs/phase-*/`, `planning.json`, live tasks), DAG dependencies & waves, Kanban DnD/filter/SmartDispatcher/Run Trace/Handoffs, Sprint wave & cost preview | `npm run verify-planning-ui` · `npm run verify-ui` |
| [8.3.0 — Native UI Wiring for Phase 6/7 Engines (`AO-8D`)](sprint-8.3.0.md) | Wire `loop.js` (`/api/loops/v2`), `kb.js` (`/api/kb/v2/*`), `scheduled.js` (`/api/automations/*`), and `uiassist.js` (`<agent-os-assist>` v2 + diagnostics tester) | `npm run verify-ui` · `npm run verify-phase7-e2e` |
| [8.4.0 — Unified Approvals Inbox & Messages v2 (`AO-8E`)](sprint-8.4.0.md) | `/api/approvals/unified` aggregating all 6 human gates into `requests.js`, plus `messages.js` search, local RAG attachments & firewall badges | `npm run verify-approvals-inbox` · `npm run verify-ui` |
| [8.5.0 — Phase 8 E2E Suite, Docs/Website Sync & `v1.6.0` Release (`AO-8F`)](sprint-8.5.0.md) | `verify-phase8-e2e` (in `verify-all`), `docs/phase-8/release-evidence.md`, README/docs/website sync → `v1.6.0` multi-OS release | `npm run verify-phase8-e2e` · `npm run verify-all` |
