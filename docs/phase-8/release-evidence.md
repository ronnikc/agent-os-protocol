<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 8 Release Evidence (`v1.6.0`)

**Status:** Complete · All 6 implementation sprints (`8.0.0`–`8.5.0`) verified on dual-OS CI (`ubuntu-latest` + `windows-latest`) and integrated end-to-end.

---

## Delivered Sprints & Pull Requests

| Sprint | Code | PR | Key Capabilities Delivered | Verification Gate |
| :--- | :--- | :--- | :--- | :--- |
| Planning Pack | `Phase 8` | `#370` | Architecture spec, risk register (`R8-01`–`R8-05`), 6 sprint specs incl. Jog CI (`https://usejog.com/join/ronnikc`) | `npm run verify-launch` |
| **8.0.0** | `AO-8A` | `#371` | Hardened Workspace Files Explorer (`workspace-files.ts`, `/api/files*` re-rooted to `activeWorkspaceDir` with strict boundary + secret-file denylist `R8-01` + CSRF), workspace search, CRUD, active Agent File-Lease badges, 1-click Index to RAG | `npm run verify-workspace-files` (3/3) · `npm run verify-ui` (20/20) |
| **8.1.0** | `AO-8B` | `#372` | Local-First Apps Hub (`local-apps.ts`, `/api/apps/local/*`), first-class **Jog CI** drop-in GitHub Actions runner tiers (`jog`, `jog-max`, `jog-max-4vcpu`, `jog-max-8vcpu`) + workflow scaffold/converter + referral link `https://usejog.com/join/ronnikc`, **Local MCP Server Manager** (zero plaintext secrets `R8-03`, IDE JSON export), Local AI health & workspace scaffolds | `npm run verify-local-apps` (4/4) · `npm run verify-ui` (21/21) |
| **8.2.0** | `AO-8C` | `#373` | Multi-source Gantt discovery (`gantt-dag.ts`: `planning.json`, `docs/phase-*`, legacy phases, live tasks DAG & parallel waves), Gantt filters & Launch in Loop Mode, Kanban drag-and-drop, filters, SmartDispatcher Auto-Assign, Task Detail Maker-Checker Handoff Review, Sprint pre-flight Wave Preview | `npm run verify-planning-ui` (3/3) · `npm run verify-ui` (22/22) |
| **8.3.0** | `AO-8D` | `#374` | Native Panel UI wiring for Phase 6 & 7 backends: `loop.js` (`/api/loop/v2/runs` launcher & checkpoint approval), `kb.js` (Zero-Python Citation RAG dropzone & `[title#chunk-n]` search), `scheduled.js` (Custom 5-Field Cron & Event Automations builder), `uiassist.js` (`<agent-os-assist>` v2 generator & Firewall sanitizer tester) | `npm run verify-ui` (23/23) |
| **8.4.0** | `AO-8E` | `#375` | Unified Human-in-the-Loop Approvals Inbox (`approvals-inbox.ts`, `/api/approvals/unified*` aggregating all 6 gates into `requests.js`), Messages v2 full-text search, Prompt-Injection Firewall badges, and Local Mode RAG file attachments | `npm run verify-approvals-inbox` (2/2) · `npm run verify-ui` (24/24) |
| **8.5.0** | `AO-8F` | `#376` | Full `verify-phase8-e2e` gate (5/5, wired into `verify-all`), `docs/phase-8/release-evidence.md`, README/docs/website sync → `v1.6.0` multi-OS desktop release | `npm run verify-phase8-e2e` (5/5) · `npm run verify-launch` (58/58) · `npm run build-desktop-sidecar` |

---

## Security & Reliability Risk Register Sign-Off

- **`R8-01` (Workspace File Explorer Path Traversal / Secret Exfiltration):** Enforced via `resolveWorkspaceSafePath()` + fail-closed denylist (`.env*`, `*.pem`, `*.key`, `*.p12`, SSH keys, `secrets.vault.json`, `.git`, `node_modules`) + `isAllowedLocalMutation(req)` on all write/create/rename/delete endpoints. Verified in `verify-workspace-files` and `verify-phase8-e2e`.
- **`R8-02` (Unsafe Local Repo Scaffolding):** `applyLocalWorkspaceScaffold()` skips existing files by default unless `overwrite: true` is explicitly passed; `convertWorkflowToJogRunner()` previews line diffs and preserves non-Ubuntu runners. Verified in `verify-local-apps` and `verify-phase8-e2e`.
- **`R8-03` (Local MCP Config Secret Leakage):** `LocalMcpRegistry` stores env-var references only and fails closed when raw API key/secret patterns appear. Verified in `verify-local-apps` and `verify-phase8-e2e`.
- **`R8-04` (Cross-Origin Approval Hijacking):** `/api/approvals/unified/decide` requires `isAllowedLocalMutation(req)` (same-origin loopback + desktop session token).
- **`R8-05` (Panel Tab Regressions):** All 24 UI checks in `verify-ui.ts` pass and every modified Panel JS module passes `node --check`.
