<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 8 Architecture Specification

## 1. Workspace Files API Security & Parity (`AO-8A`)
- **Workspace Root Resolution:** All `/api/files*` endpoints operate strictly inside `activeWorkspaceDir` (falling back to `REPO_ROOT` only when no workspace is selected).
- **Strict Boundary Guard (`resolveWorkspaceSafePath`):** Uses `path.resolve` + `path.relative` verification (rejecting `..`, absolute escapes, NUL bytes, and sibling-prefix collisions) and a fail-closed secret-file denylist blocking `.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `id_rsa`, `id_ed25519`, `.git/`, `node_modules/`, and `secrets.vault.json`.
- **Same-Origin Mutation Guard:** Every write (`PUT /api/files`, `POST /api/files/create`, `POST /api/files/rename`, `DELETE /api/files`) requires `isAllowedLocalMutation(req)`.
- **Workspace Search (`GET /api/files/search?q=...`):** Fast pure-Node filename & line-content search bounded by file count, byte size (`<= 256 KB` per file), and denylisted directories.
- **File Leases & RAG Integration:** Directory listings attach active Phase 6 `FileScopeLeaseManager` owners; the file viewer provides 1-click **Index to Knowledge RAG** (`/api/kb/v2/ingest`).

## 2. Local-First Apps Hub, MCP Manager & Jog CI (`AO-8B`)
- **Local MCP Registry (`packages/protocol-core/src/local-apps.ts`):** Persists workspace-scoped MCP server definitions (stdio or HTTP, enabled flag, env var names only — zero plaintext secret values) and generates drop-in JSON snippets for Claude Desktop, Cursor, and Windsurf.
- **Jog CI Integration (`https://usejog.com/join/ronnikc`):**
  - Supports Jog CI drop-in GitHub Actions runner tiers: `jog` (standard drop-in), `jog-max`, `jog-max-4vcpu`, `jog-max-8vcpu`.
  - `generateJogCiWorkflow()` produces a clean `.github/workflows/jog-ci.yml` template using the selected runner label.
  - `convertWorkflowToJogRunner()` non-destructively rewrites `runs-on: ubuntu-latest` (or `ubuntu-22.04` / `ubuntu-24.04`) in an existing `.github/workflows/*.yml` to the selected Jog runner label and returns a diff preview before writing.
  - Exposed on both Local/Desktop Mode (`POST /api/apps/local/scaffold`) and Hosted Mode in `agent-os-panel/tabs/apps.js`.
- **Local Repo Scaffolds:** Pure-Node template generators for GitHub Actions CI, Jog CI, Vercel (`vercel.json`), and Supabase migration starter files — applied cleanly inside `activeWorkspaceDir` with diff preview & rollback safety.

## 3. Live DAG Gantt, Smart Kanban & Sprint Wave Preview (`AO-8C`)
- **Multi-Source Gantt Loader (`getGanttData()`):** Discovers phases in priority order:
  1. `agent-os/planning.json` inside `activeWorkspaceDir`
  2. `docs/phase-*/` directories (parsing `README.md` and `sprint-*.md` deliverables & checklists)
  3. Legacy `docs/product/phases/`
  4. Live lobby/local tasks merged onto matching sprints or a `Live Tasks` phase, carrying `depends_on`, `status`, and `assigned_to`.
- **DAG & Wave Overlay:** Computes topological wave levels and blocked status per task so `gantt.js` displays dependency badges, critical-path blockers, and a 1-click **Run in Loop Mode** action.
- **Smart Kanban & Sprint Planner:** `tasks.js` adds HTML5 drag-and-drop column transitions, multi-criteria filtering, DAG chips, **Auto-Assign (SmartDispatcher)** calling `/api/coordination/dispatch`, and **Maker-Checker Handoffs + Run Trace** in Task Detail; `sprint.js` adds pre-flight parallel wave & file-lease conflict checks.

## 4. Native Tab Upgrades (`AO-8D`)
- **`loop.js`:** Switches primary execution panel to `/api/loops/v2` (`POST /api/loops/v2/runs`, `GET /api/loops/v2`, checkpoint decision, rollback badge, and parallel wave breakdown) while preserving simulated presets as an explicit secondary dry-run option.
- **`kb.js`:** Adds a **Citation RAG (Zero-Python)** primary sub-tab in Local Mode with drag-and-drop file upload (`.pdf`, `.docx`, `.html`, `.csv`, `.json`, `.yaml`, `.md`), indexed document list, FTS5 query box returning `[title#chunk-n]` citations, and Prompt-Injection Firewall status.
- **`scheduled.js`:** Adds a **Custom Cron & Event Automations** section above the legacy 3 daily tasks, backed by `/api/automations/{rules,trigger,history}` with rule creation, toggle, delete, manual event test trigger, and execution log.
- **`uiassist.js`:** Adds a **UI Assist v2 (`<agent-os-assist>`)** card with 1-tag Web Component snippet copy, interactive attribute builder (`endpoint`, `mode`, `theme`), and live Diagnostics Sanitizer tester.

## 5. Unified Approvals Inbox & Messages v2 (`AO-8E`)
- **`GET /api/approvals/unified`:** Aggregates pending items across all 6 human gates into a uniform schema (`{ id, source, title, summary, agent, createdAt, approveAction, rejectAction }`):
  1. Lobby hand-raise requests
  2. Paused Durable Loop checkpoints (`/api/loops/v2`)
  3. Pending Self-Learning Skill Studio proposals (`/api/learning/proposals`)
  4. Pending Maker-Checker handoff reviews (`/api/coordination/handoffs`)
  5. Pending Local Sandbox diffs (`/api/sandbox/diff`)
  6. FinOps spend pause alerts (`/api/finops/policy`)
- **`requests.js`:** Renders filter pills by gate type with 1-click Approve / Reject / Inspect actions directly from the inbox.
- **`messages.js`:** Adds live text search across the feed, `@agent` quick-mention pills, local file drop → `/api/kb/v2/ingest` attachment flow, and Prompt-Injection Firewall sanitized-content badges.
