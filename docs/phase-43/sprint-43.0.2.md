<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `43.0.2` — Hosted Web Panel 2-Pane `Threads` Workspace & Complete 6-Role Grouped Sidebar (`4 / 6 / 10`)

**Release:** `v6.6.0` (Phase 43)  
**Traceability:** `T01`, `T02` (`E43-02`)  
**Target Files:** `apps/lobby-web/panel/hosted-role-shell.js`, `apps/lobby-web/panel/hosted-views.js`, `apps/lobby-web/panel/styles.css`, `packages/lobby-server/src/server.ts`

---

## 1. Complete Server-Side 6-Role Destination & Action Matrix

Navigation visibility MUST reflect **authoritative server-side enforcement** on every read and write endpoint (`resolvePhase39Capabilities` + route guards) — never client-only hiding:

| Group | Destination ID | Label | Visitor / Guest / Invited (`4`) | Member (`6`, +`approvals` if Approver) | Owner / Platform Admin (`10`) |
|---|---|---|---|---|---|
| **Workspace** | `overview` | Overview | Read public summary | Read + Quick Actions | Full Command Center |
| **Workspace** | `threads` | Threads | Denied (`401`/`403` private) | Read + Post in authorized threads | Full: Create, Assign Team/Preset, Set Boss, Archive |
| **Workspace** | `agents` | Agents | Read public roster & 142 catalog | Read roster & 142 catalog | Start/Stop/Bulk, Skills, Identity/DID, Drafts, Provider Keys |
| **Delivery** | `plan` | Plan & Sprints | Read public tasks & phases | Read + Create tasks | Full: Kanban, Phases/Gantt CRUD, Scheduled & Loop |
| **Delivery** | `files` | Files & Code | Denied (`401`/`403`) | Read (when repo & workspace grant allow) | Full: Tree, Code Viewer, CI Checks, PR, UI Assist |
| **Delivery** | `memory` | Memory & KB | Denied (`401`/`403`) | Denied (`403`) | Full: Living Memory CRUD, Opt-In Sync, KB Upload/Query/Sync |
| **Governance** | `approvals` | Approvals | Denied (`401`/`403`) | Only if `canApprove` (Approver role) | Full: `terms_digest` Decisions, Quorum/Budget, `Stop All` |
| **Governance** | `activity` | Activity | Read redacted public feed | Read workspace activity | Read full workspace activity |
| **Admin** | `team` | Team & access | Denied (`401`/`403`) | Denied (`403`) | Full: Members, Invites, Workspaces, Multi-Wallet & Locks |
| **Admin** | `integrations` | Integrations | Denied (`401`/`403`) | Denied (`403`) | Full: GitHub App, Provider Keys, Cloud Controls, Connected Apps |

### Safe Modern Bookmark Redirects (Zero Legacy Fallback)
- `/panel/#messages` or `?tab=messages` → `threads`
- `/panel/#tasks` or `?tab=tasks` → `plan`
- `/panel/tasks/:id` → `plan` task detail view (deep-link preserved)
- `/panel/#requests` → `approvals`
- `/panel/#apps` → `integrations`
- `/panel/?legacy=1` → modern Hosted Panel with dismissible migration notice (`legacyRetired: true`, `legacyEscapePath: null`, zero classic code).

---

## 2. First-Class 2-Pane `Threads` UI (`DESIGN.md` Compliant)

- **Left Pane (Thread List):**
  - `+ New Thread` primary action (Owner/Admin; authorized Member where enabled).
  - Filter input + status filter (`Active` / `Paused` / `Completed` / `Archived`).
  - Each thread item displays: title, `#general` default badge (when applicable), assigned agent/team count, **Boss badge** (`Inherit` / `Boss: <name>` / `Direct`), latest preview, and timestamp.
- **Right Pane (Thread Detail):**
  - Header bar: Thread title & goal, **Assigned Team chips** (`+ Assign Agent / Apply Team Preset` modal with preset revision transparency), **Boss Mode selector** (`Inherit Workspace Boss` | `Assign Thread Boss` | `No Boss (Direct)`), linked Phase/Sprint pill, and `Create Task from Thread` shortcut.
  - Message feed (`GET /threads/:id/messages?limit=100` with `Load older`): crisp chronological bubbles, sender display name & role badge, markdown-safe escaped output, shared file attachment cards (512 KB upload with KB ingestion, preserving `B15` double-submit lock).
  - Target selector in composer: defaults to **Thread Boss** (when Boss active), or **Specific Assigned Specialist** / **@Assigned Team**; if thread has zero assigned agents and `boss_mode: 'none'`, displays explicit inline guidance (*"Assign an agent or Boss to dispatch work"*) rather than silently failing or broadcasting globally.
  - Watercooler sub-tab toggle inside Threads for read-only / live Watercooler room inspection.

---

## 3. Security, Accessibility & Verification Gates

- Strict CSP preserved (`script-src 'self'`, `script-src-attr 'none'`, zero inline handlers/scripts/eval — verified by `verify-phase37-panel-csp-xss.ts`).
- Full keyboard navigation (`ArrowUp`/`ArrowDown`/`Home`/`End`, `Escape` dialog close with focus return, `3px solid #83d4ff` focus ring, `>= 44×44 px` touch targets) across `390×844`, `960×640`, and `1440×900`.
- Session expiry/revocation evicts stale token & clears private drafts immediately (never `Sign out` + `Guest · Read-only` simultaneously).
- Evidence gates: `[CI-FIXTURE]` (updated `verify-phase39-role-rbac.ts` + `verify-phase43-hosted-threads-ui.ts`), `[CANDIDATE-BROWSER]`, `[DEPLOYED-PROBE]`.
