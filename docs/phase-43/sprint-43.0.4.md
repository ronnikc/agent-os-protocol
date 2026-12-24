<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `43.0.4` — Hosted Web Panel `Files & Code`, `Memory & KB`, `Skills Studio` & `Identity & DIDs`

**Release:** `v6.6.0` (Phase 43)  
**Traceability:** `T04`, `T05` (`E43-04`)  
**Target Files:** `packages/lobby-server/src/server.ts`, `packages/lobby-server/src/hosted/hosted-state.ts`, `apps/lobby-web/panel/hosted-views.js`, `apps/lobby-web/panel/styles.css`

---

## 1. First-Class `Files & Code` Workspace (`T04`)

Elevates repository visibility out of `Integrations` into its own top-level Delivery destination:
- **Split-Pane Repo File Explorer & Code Viewer:** Left directory tree with breadcrumbs + branch selector (`GET /repo/tree`); right syntax-clean code preview (`GET /repo/file`) with line count, truncation disclosure, and link back to GitHub.
- **CI Checks & Active PR Panel:** Live check-run summary (`GET /repo/checks`) and current work-session branch/PR link (`GET /lobbies/:id/session` / work-session metadata).
- **UI Assist Setup Sub-Tab:** One-click preview & install of the UI Assist embed widget into the connected repo (`POST /repo/ui-assist`) with clear disclosure of exact files written.
- **Honest Local-vs-Hosted Boundary:** Clearly states that editing local disk files or running interactive PTY shells requires the Desktop App, while hosted file browsing reads strictly from the authorized connected GitHub repository.

---

## 2. First-Class `Memory & KB` Workspace (`T05`)

### A. Hosted Living Memory (`GET/POST/PATCH/DELETE /lobbies/:id/memory`)
- **Authoritative Storage:** Structured memory entries live in `HostedState.memories` (works immediately with or without GitHub) with `id`, `title`, `content`, `scope` (`workspace` | `thread:<id>`), `tags`, `pinned`, `provenance` (`manual` | `retrospective` | `repo-sync`), `revision`, `created_at`, `updated_at`.
- **UI Capabilities:** Full search, Add Memory Note, Pin/Unpin, Forget (with confirmation), and read-only inspection of distilled repo lessons (`agent-os/shared-memory/LESSONS.md`, `facts.jsonl`, task retrospectives) when GitHub is connected.
- **Strict Privacy, Sanitization & Authorization Boundaries:**
  1. **Zero silent cross-scope leakage:** Private thread messages, credentials/secrets (scanned by `hasRosterSecret` / secret patterns), customer material, and raw execution traces are **NEVER** silently committed to GitHub, uploaded, or indexed across workspaces.
  2. **Opt-In Sanitized Repo Sync Only:** Syncing selected project knowledge into `agent-os/shared-memory/` requires explicit Owner action with a full sanitized preview, revision conflict check (`409`), and commit to a non-protected branch (never `main`).
  3. **Truthful Retention Disclosure:** Clearly states where entries reside (`HostedState` vs connected repo branch) and that forgetting an entry removes it from active `HostedState` immediately while previously committed Git history requires standard Git history management.
  4. **Evidence, Never Authorization:** Imported text, KB documents, and Living Memory entries are strictly informational context — they can NEVER grant tool permissions, repo rights, or financial approval!

### B. Knowledge Base (`GET/POST /kb`, `/kb/upload`, `/kb/jobs`, `/kb/sync`, + new `GET /kb/query`)
- Dedicated sub-tab right alongside Living Memory: configure KB repo/root path, upload documents (up to 4 MB), trigger manual sync, inspect live ingestion jobs, and run live **KB Search/Query** returning matched snippets and source citations.

---

## 3. `Agents` Sub-Tabs (`Skills Studio`, `Identity & DIDs`) & Compact Table Polish

- **`Roster & Cloud Controls`:** Keep the full 142-agent searchable catalog & live roster, upgrading the right-hand `Action` column to crisp **horizontal inline compact buttons** (fixing vertical stacking of `Stop` / `Set Boss` / `Set ID` on desktop rows).
- **`Skills Studio`:** Wire `GET/POST /lobbies/:id/skills` so Owners can browse all 124 bundled skills, inspect skill specs, and create/version/diff custom workspace skills directly in the browser.
- **`Identity & DIDs`:** Dedicated view showing verified vs unverified Agent DIDs, registry status, Agent ID Card inspection drawer, and Bind/Set DID workflow (`POST /agents/:slug/identity`).

---

## 4. Acceptance & Verification (`verify-phase43-files-memory-skills.ts`)

- `[CI-FIXTURE]` **Positive:** Repo tree/file/CI/UI Assist rendering; Hosted Living Memory CRUD + search + pin + forget + opt-in sanitized sync; KB query/upload/sync; Skills Studio browse/create/version/diff; Agent DID binding.
- `[CI-FIXTURE]` **Denial & Recovery:** Secret-containing memory notes rejected fail-closed (`400`); zero silent repo commits; revision conflict (`409`) handled cleanly; unauthorized roles (`visitor`/`guest`/`member`) denied (`401`/`403`) on private files, memory, KB writes, skill writes, and DID writes; memory content injection cannot bypass RBAC or policy gates.
- `[CANDIDATE-BROWSER]` & `[DEPLOYED-PROBE]` checks at `1440×900` and `390×844`.
