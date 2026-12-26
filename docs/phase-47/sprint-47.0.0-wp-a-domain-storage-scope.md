<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `47.0.0` Work Package A — Project Domain, Persistence, Root/Child Threads, Migration & Scope Resolver

**PR Scope:** PR A (Individually testable & mergeable prerequisite for WP-B and WP-C)  
**Evidence ID:** `E47-00A` · **Traceability:** `T20`  
**Specialist Reviewers:** `lobby-architect`, `backend`, `database-administrator`, `api`, `security`, `enterprise-sso-rbac-architect`, `open-protocol-v2-standards-architect`

---

## 1. Domain Model & Invariants (A1)

### 1.1 Relationship to Lobby & Existing Threads
- A **Lobby** (`LobbySession`) remains the collaboration, identity, wallet, and top-level security container.
- A **Project** belongs to **exactly one** Lobby/workspace (`lobby_id` on Hosted; canonical workspace scope on Desktop), uses that Lobby's configured roster, and acts as a **narrower authorization and work grouping**.
- Multiple Projects may run concurrently inside one Lobby with **strict data isolation** (zero cross-project reads, counts, search hits, or memory leaks).
- Existing standalone Threads and `#general` (`DEFAULT_ROOM_ID = 'general'`) remain 100% unchanged and have `project_id: null`.
- Creating a Project **never** creates another Lobby, clones a roster, grants spend/budget authority, binds a repository without explicit authorization, or activates scheduled automations/training.

### 1.2 Proposed Canonical Project Schema (`packages/protocol-core/src/lobby-protocol.ts`)
*Proposed Phase 47 types extending the verified `1ce52f48` baseline:*

```ts
export type ProjectStatus = 'active' | 'paused' | 'completed' | 'archived';
export type ProjectVisibility = 'private' | 'public_redacted';

export interface ProjectConcurrencyLimits {
  maxActiveWorkers: number;          // <= workspace limit (monotonically clamped)
  maxChildThreads: number;           // bounded project fan-out cap
  maxChildThreadDepth: number;       // default 1 (root -> child); hard ceiling <= 2
  maxConcurrentWorktrees: number;    // <= workspace limit
}

export interface ProjectRepositoryScope {
  repository: string;                // e.g. "owner/repo" or canonical local workspace path
  allowedBranches: string[];         // explicit non-protected working branch patterns
  protectedBranchesBlocked: true;    // main/master/release/* never auto-pushed
  authorizationRef: string;          // reference to existing repo grant (never raw token)
}

export interface ProjectMember {
  principalId: string;               // human DID/account ID
  role: 'project_manager' | 'contributor' | 'reviewer' | 'viewer';
  lobbyRoleSnapshot: string;         // cross-checked live against LobbyMembership on every request!
  addedAt: string;
  addedBy: string;
  status: 'active' | 'revoked';
}

export interface ProjectRecord {
  schemaVersion: 'phase47.project.v1';
  project_id: string;                // immutable server-generated ID (`proj_<uuid>`)
  lobby_id: string;                  // immutable parent Lobby/workspace scope
  name: string;
  goal: string;
  description?: string;
  owner_id: string;
  members: ProjectMember[];
  visibility: ProjectVisibility;     // STRICT DEFAULT: 'private' (even in public Lobbies!)
  status: ProjectStatus;
  revision: number;                  // monotonic CAS fencing counter
  created_at: string;
  updated_at: string;
  archived_at?: string | null;
  archived_by?: string | null;
  governing_policy_ref: string;      // references existing org/workspace policy (cannot widen)
  repository_scope?: ProjectRepositoryScope | null;
  selected_roster_ids: string[];     // existing Lobby roster agent IDs only
  team_preset?: ThreadTeamPresetProvenance | null;
  boss_agent_id?: string | null;     // explicit scoped appointment of an existing roster agent
  root_thread_id: string;            // atomically created single main coordination Thread
  context_index_ref: string;         // canonical `project:<project_id>` scope reference
  limits: ProjectConcurrencyLimits;
  credential_profile_refs: string[]; // opaque references to approved execution profiles/grants ONLY — ZERO secrets!
  schedule_constraints?: {
    allowScheduledTasks: boolean;    // default false; requires explicit existing permission
    maxRunsPerHour?: number;
  };
}
```

**Secret-Free Storage Invariant:** `ProjectRecord` and its serialization MUST reject or strip any embedded API keys, session cookies, PATs, or private key material before persistence (`SECRET_MATERIAL_FORBIDDEN`), storing only opaque references to approved credentials/execution profiles.

### 1.3 Root Thread & Child Threads (Zero Duplicate Chat Storage)
Extend existing `LobbyThread` (`lobby-protocol.ts`) and `WorkbenchThread` (`thread-workbench.ts`) with optional backwards-compatible fields:
- `project_id?: string | null` (Desktop: `projectId?: string | null` — strictly distinct from existing `WorkbenchThread.projectDir` filesystem path!).
- `parent_thread_id?: string | null` (Desktop: `parentThreadId?: string | null`).
- `thread_role?: 'standalone' | 'project_root' | 'project_child'`.
- `thread_depth?: number` (`0` for standalone & `project_root`; `1..limits.maxChildThreadDepth` for `project_child`).
- `linked_task_id?: string | null`, `linked_work_unit_id?: string | null`, `context_revision?: number | null`, `provenance?: { createdBy: string; createdVia: 'human' | 'boss_delegation' | 'migration'; planRevision?: number }`.

**Server-Validated Hierarchy & Lifecycle Rules:**
1. **Atomic Root Thread:** Creating a Project atomically creates (or reconciles on idempotent retry via `idempotency_key`) **exactly one** `project_root` Thread with `root_thread_id` bound immutably to `project_id`.
2. **Child Thread Validation:** Server verifies `parent_thread_id` exists in the **exact same `(lobby_id, project_id)`**, is not archived, introduces **no cycle**, and does not exceed `limits.maxChildThreadDepth` (default `1`, max `2`) or `limits.maxChildThreads`.
3. **Canonical Identity Preserved:** `thread_id === room_id` invariant from Sprint `43.0.1` remains mandatory; disagreeing `thread_id` and `room_id` fail closed (`400`/`409 THREAD_ROOM_MISMATCH`). Zero parallel chat streams or duplicate message tables.
4. **Explicit Standalone Thread Migration (Attach/Move):**
   - Attaching an existing standalone Thread to a Project requires a **two-step authorized preview + confirm** flow (`POST .../projects/:projectId/attach-thread/preview` → `POST .../projects/:projectId/attach-thread`) verifying actor authority on BOTH source thread and target project, scope/visibility delta, active work/pending `DecisionReceipt` reconciliation, and exact CAS `revision`.
   - **Hard Refusal:** `#general` (`DEFAULT_ROOM_ID`) may NEVER be migrated, attached, archived, or have its identity altered (`400 CANNOT_MIGRATE_GENERAL`).
   - Attaching a Thread NEVER silently copies its messages into a broader audience or public context.
5. **Lifecycle Operations:** Support `create`, `list`, `search/filter`, `open`, `update` (CAS `expected_revision`), `pause`, `resume`, `complete`, `archive`, and bounded authorized `export`. Archiving stops new dispatch/writes (`409 PROJECT_ARCHIVED` / `409 THREAD_ARCHIVED`), preserves immutable history/receipts, and refuses incompatible mutations. Optional delete (if supported by existing semantics) requires explicit confirmation and NEVER deletes linked repositories or unrelated tasks.

---

## 2. Deterministic Project Boss & Roster Authority (A2)

### 2.1 Deterministic Effective Boss Resolution (`resolveProjectEffectiveBoss`)
Extend `resolveEffectiveThreadBoss` (`packages/protocol-core/src/lobby-protocol.ts`) with exact deterministic precedence:

| Context | Thread `boss_mode` | Effective Boss Result | Failure / Block Behavior |
|---|---|---|---|
| **Inside Project** | `'assigned'` | Thread's `boss_agent_id` **ONLY if** present in `project.selected_roster_ids`, active/connected/eligible, and permitted within project scope | Otherwise **blocked** (`409 PROJECT_BOSS_INELIGIBLE`); never silently falls back |
| **Inside Project** | `'none'` | `null` (direct specialist mode; zero Boss interception, zero broadcast) | Unassigned thread refuses dispatch (`409 THREAD_UNASSIGNED`) |
| **Inside Project** | `'inherit'` | `project.boss_agent_id` (explicit Project Boss) | If `project.boss_agent_id` is absent, removed, disconnected, or ineligible → **blocked / awaiting authorized configuration** (`409 PROJECT_BOSS_UNAVAILABLE`). **NEVER silently substitutes Lobby Boss or a paid model!** |
| **Outside Project** | `'inherit' \| 'assigned' \| 'none'` | Existing Phase 43 `resolveEffectiveThreadBoss` behavior preserved 100% | Preserved unchanged |

- An owner may intentionally appoint the same agent as both Lobby Boss and Project Boss, with zero implicit authority expansion beyond project scope.
- Server resolves agent identities strictly by canonical `agent_id` from `project.selected_roster_ids` and current project `revision` — **never trusting free-text display labels**; ambiguous names, stale revisions, or out-of-roster agents fail closed (`400`/`403`/`409`).
- **Multi-Project Agent Isolation:** One roster agent (e.g., `backend`) may participate in Project A and Project B simultaneously with **strictly separate session handles, context snapshots, and resource claims** — never sharing conversation history across unrelated projects.

### 2.2 Manager vs. Boss Authority Boundary
- **Only authoritative Project Managers** (Owner / Lobby Admin / authorized `project_manager` verified live against Lobby 6-role RBAC) may edit project charter/goal, members, allowed repository/branch scope, `selected_roster_ids`, `boss_agent_id`, visibility, or concurrency/resource ceilings.
- **Project Boss** may coordinate within the project mandate (WP-B), and is **strictly refused** from adding unauthorized agents, self-appointing, granting itself tools or spend, bypassing Requests, approving its own `DecisionReceipt`, granting Forge training/export rights, or elevating roles.

---

## 3. Storage, Transactions, Migrations & API Scope Resolver (A3)

### 3.1 Transactional Persistence & Versioned Migrations
- **Hosted SQLite (`packages/lobby-server/src/sqlite-store.ts`, Schema v2 → v3):**
  - Pre-migration automatic timestamped backup (`<db>.pre-v3-<ts>.bak`) + transactional `BEGIN IMMEDIATE ... COMMIT` migration + verified rollback helper.
  - New normalized tables: `projects`, `project_members`, `project_context_items`, `project_dispatch_outbox`, plus nullable indexed columns `project_id`, `parent_thread_id`, `thread_role`, `thread_depth` on `rooms` and nullable `project_id`, `root_thread_id`, `child_thread_id` on `tasks` and `requests`.
  - Concurrency control: SQLite `BEGIN IMMEDIATE` transactions + mandatory `WHERE project_id = ? AND revision = ?` CAS updates (`409 PROJECT_CONFLICT_CAS`) + durable `idempotency_keys` table (not just atomic file rename!).
  - Full parity in `InMemoryLobbyStore` / `FileLobbyStore` (`store.ts`, `hosted-state.ts`) using per-project revision CAS and advisory file locks.
- **Desktop Native Store (`packages/protocol-core/src/thread-workbench.ts`, `agent-os/scripts/panel-routes/workbench-routes.ts`):**
  - Versioned `DesktopProjectStore` backed by lock-fenced CAS storage (SQLite WAL or lockfile-guarded transactional CAS JSON — never unguarded atomic rename races), migrating existing `WorkbenchThread` records seamlessly with `projectId: null` while preserving `projectDir` (filesystem path) untouched.

### 3.2 Unified Project Scope Resolver & Six-Role Authorization Matrix
Introduce one canonical `resolveAndAuthorizeProjectScope(ctx, tuple)` enforced uniformly across **every** surface: REST routes, WebSocket subscriptions/broadcasts, MCP tools, Desktop sidecar routes (`WORKBENCH_HOSTED_DENIED` + loopback/operator pairing preserved), scheduled jobs, search, exports, notifications, attachments, and file previews.

- **Tuple Validation:** Validates exact ownership chain `(lobby_id, project_id, thread_id?, task_id?, request_id?)` against persisted records; foreign or mismatched tuples fail closed (`403`/`404`, never revealing existence of private projects across boundaries).
- **Visibility & Six-Role Matrix:**
  - In **public Lobbies**, Projects default strictly to `visibility: 'private'`. Unauthenticated Visitors, Guests, and unaccepted Invited users see **zero** private project entries, counts, tasks, requests, context items, or artifacts (`401`/`403`/`404` on direct URL).
  - Opt-in `visibility: 'public_redacted'` (Owner/Admin explicit opt-in only) exposes strictly redacted title/goal/high-level status — NEVER private members, local paths, context bodies, attachments, request payloads, or private child tasks.
  - Thread ACLs may further narrow project visibility (`member` without private-thread access cannot read private child thread even if in the same project).
  - **Immediate Revocation:** Revoking Lobby or Project membership immediately blocks pending/in-flight authorized work, invalidates search/cache/retrieval/attachment access, and retains only permitted audit records.

### 3.3 Proposed API Endpoints (Existing Namespaces, Backwards-Compatible)
- **Hosted (`/api/v1/agent-lobby/lobbies/:lobbyId/...`):**
  - `GET /projects` (bounded cursor pagination, search/status filters; strictly authorized/redacted)
  - `POST /projects` (idempotent atomic create + root Thread)
  - `GET /projects/:projectId` · `PATCH /projects/:projectId` (CAS `expected_revision`) · `POST /projects/:projectId/lifecycle` (`pause|resume|complete|archive`)
  - `GET/POST/PATCH/DELETE /projects/:projectId/members`
  - `GET/POST /projects/:projectId/threads` (create validated child Thread)
  - `POST /projects/:projectId/attach-thread/preview` & `POST /projects/:projectId/attach-thread` (authorized standalone Thread migration; `#general` refused)
  - `GET /projects/:projectId/export` (authorized, bounded, audit-logged)
- **Desktop (`/api/workbench/projects*`):** Mirror endpoints behind existing loopback Origin/Host guard, operator session pairing, and workspace pinning (`403 WORKBENCH_HOSTED_DENIED` on Hosted).

---

## 4. WP-A Verification Suite (`verify-phase47-projects-domain.ts`)
- **Category 1 (Backward Compatibility & Migration):** Seed realistic SQLite v2 + Desktop pre-Phase-47 fixtures (`#general`, standalone Threads, worktrees, messages, tasks); run migration + verify pre-migration backup & rollback; confirm 100% preserved IDs/messages/worktrees; confirm atomic project create/archive, `#general` migration refusal, and Phase 43–46 regressions pass.
- **Category 2 (Scope Enforcement & RBAC):** Exhaustive 6-role × 2-project × visibility (`private`/`public_redacted`) × thread-ACL × cross-lobby matrix across REST, WS, MCP, search, exports, attachments, and Desktop workspace isolation; verify mismatched tuple refusal, zero public count leaks, concurrent CAS `409`, and immediate revocation enforcement.
