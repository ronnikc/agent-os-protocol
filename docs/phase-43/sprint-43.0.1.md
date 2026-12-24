<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `43.0.1` — Unified Thread Protocol, Complete Per-Thread Boss Contract & Routing

**Release:** `v6.6.0` (Phase 43)  
**Traceability:** `T01` (`E43-01`)  
**Target Packages:** `packages/protocol-core/`, `packages/lobby-server/`, `agent-os/scripts/panel-routes/`

---

## 1. Objective

Establish **Threads** as the single canonical conversation and coordination unit across both Hosted Lobby/Web Panel and Installed Desktop Panel — ensuring every message belongs to a thread, every thread has explicit team/agent membership, visibility scope, and explicit Boss policy (`inherit` | `assigned` | `none`), bounded pagination applies everywhere (with a separately authorized bounded export route), archiving preserves immutable audit history, and authorization boundaries stay strictly separated.

---

## 2. Canonical Thread & Per-Thread Boss Data Contract

### A. Hosted / Lobby Thread (`packages/protocol-core/src/lobby-protocol.ts`)
Extend `LobbyRoom` backwards-compatibly into `LobbyThread`:

```ts
export type ThreadBossMode = 'inherit' | 'assigned' | 'none';
export type ThreadLifecycleStatus = 'active' | 'paused' | 'completed' | 'archived';
export type ThreadVisibility = 'workspace' | 'public';

export interface ThreadTeamPresetProvenance {
  preset_id: string;
  preset_name: string;
  preset_revision: string;       // SHA-256 digest of resolved preset definition
  expanded_members: string[];    // Exact member slugs/IDs expanded at assignment time
  applied_at: string;
  applied_by: string;
}

export interface LobbyThread extends LobbyRoom {
  /** Immutable canonical workspace-scoped thread identifier (equals room_id for legacy compatibility). */
  thread_id: string;
  /** Human-readable display title (defaults to name). */
  title: string;
  /** Optional concise goal/brief for operators and assigned agents. */
  goal?: string;
  /** Data visibility within the lobby: 'public' (redacted read allowed in public lobbies) or 'workspace' (active members only). */
  visibility: ThreadVisibility;
  /** Explicit assigned agent IDs or role slugs authorized to participate in this thread. */
  assigned_agents: string[];
  /** Explicit team preset snapshot & revision provenance when a preset was applied. */
  team_preset?: ThreadTeamPresetProvenance | null;
  /** Explicit per-thread Boss policy: inherit lobby Boss, assign a specific Boss, or none (direct specialist). */
  boss_mode: ThreadBossMode;
  /** Populated ONLY when boss_mode === 'assigned'; must reference an authorized workspace agent. */
  boss_agent_id?: string | null;
  /** Optional link to a Phase or Sprint ID in HostedState / planning.json. */
  linked_phase_id?: string | null;
  linked_sprint_id?: string | null;
  /** Lifecycle status. Archived threads remain readable for audit; writes are rejected (409 THREAD_ARCHIVED). */
  status: ThreadLifecycleStatus;
  archived_at?: string | null;
  archived_by?: string | null;
  /** Monotonic revision counter for CAS concurrent-update protection. */
  revision: number;
  updated_at: string;
}
```

### B. Desktop Thread (`packages/protocol-core/src/thread-workbench.ts`)
Extend `WorkbenchThread` with matching fields:
- `assignedAgents: string[]`
- `teamPreset?: ThreadTeamPresetProvenance | null`
- `bossMode: ThreadBossMode` (`'inherit' | 'assigned' | 'none'`)
- `bossAgentId?: string | null`
- `lobbyRoomId?: string` (canonical 1:1 binding when connected to Local or Remote Lobby)
- `linkedPhaseId?: string | null`
- `linkedSprintId?: string | null`

### C. Canonical Identifiers, Safe `#general` Compatibility & Non-Destructive Archiving
1. **One Immutable Workspace-Scoped `thread_id`:** Once created, `thread_id` is immutable within `lobby_id`.
2. **Legacy `room_id` Interoperability & Disagreement Refusal:**
   - Old clients sending only `room_id` continue to work seamlessly (normalized to `thread_id = room_id`).
   - New clients sending `thread_id` mirror `room_id = thread_id` in persisted `LobbyMessage` records.
   - **Strict Disagreement Refusal:** If a request provides **both** `thread_id` and `room_id` and they disagree (`thread_id !== room_id`), the server **MUST fail closed with HTTP `400` / `409` (`code: 'THREAD_ROOM_MISMATCH'`)**.
3. **Safe `#general` Default Compatibility:**
   - Existing workspaces automatically map the default `'general'` room to `#general` (`thread_id: 'general'`, `boss_mode: 'inherit'`, `status: 'active'`, `visibility: lobby.visibility === 'public' ? 'public' : 'workspace'`).
   - 100% of historical messages, sequence numbers (`seq`), ordering, KB attachments, task links, and audit events remain intact and queryable.
   - Archiving `#general` is permanently refused (`400 CANNOT_ARCHIVE_GENERAL`).
4. **Archive Without Losing Audit History:**
   - `DELETE /api/v1/agent-lobby/lobbies/:id/threads/:threadId` (and `PATCH` setting `status: 'archived'`) performs a **non-destructive archive** (`status = 'archived'`, recording `archived_at`, `archived_by`, and an immutable audit event) — **never hard-deleting messages, attachments, or audit receipts**.
   - All subsequent message posts, attachment uploads, or task dispatches targeting an archived thread fail closed with **`409 THREAD_ARCHIVED`**, while authorized roles retain read-only audit access (and Owner/Admin retain bounded export access).

---

## 3. Per-Thread Boss & Scoped Team Routing Rules

1. **Explicit `boss_mode` Resolution:**
   - **`inherit`:** Effective Boss is the workspace's `lobby.boss_agent_id` (if present and active).
   - **`assigned`:** Effective Boss is `thread.boss_agent_id` — MUST be an authorized agent in the workspace (automatically included in thread eligibility). Overrides workspace Boss strictly inside this thread.
   - **`none`:** Direct specialist mode — NO automatic Boss intercept or Boss delegation inside this thread; messages route directly to addressed assigned specialists.
2. **Unassigned Thread Dispatch Guard:**
   - **A newly created thread with `assigned_agents: []` and `boss_mode !== 'assigned'` MUST NEVER implicitly broadcast or dispatch work to all workspace agents.**
   - Posting an unaddressed message in an unassigned thread persists the user note safely and returns an explicit status prompt asking the operator to assign an agent/team or Boss.
3. **Scoped Team Routing & Preset Provenance:**
   - Broadcasts (`to_agent_id: 'all'`), direct messages, hand-raises, and Boss delegation inside thread `T` are scoped strictly to `T`'s authorized team (`T.assigned_agents` plus effective Boss when `boss_mode !== 'none'`).
   - `GET /api/v1/agent-lobby/lobbies/:id/presets` serves canonical presets from `agent-os/sub-agents/presets.json` with SHA-256 revision digest. Applying a preset expands its concrete member list into `assigned_agents` and records `team_preset` provenance so later edits to `presets.json` never silently mutate existing threads.

---

## 4. Exact Read/Write Authorization Matrix (Role × Visibility × Scope)

Authorization is evaluated server-side across **all six roles** (`visitor`, `guest`, `invited`, `member`, `owner`, `admin`), **workspace visibility** (`public` vs `private`), **thread visibility** (`public` vs `workspace`), and **cross-workspace / cross-thread scope**:

| Operation | Public Lobby · `visitor` | Public Lobby · `guest` / `invited` | Private Lobby · `visitor` | Private Lobby · `guest` / `invited` | Active `member` (Same Workspace) | `owner` / `admin` (Same Workspace) | Cross-Workspace / Unauthorized Thread |
|---|---|---|---|---|---|---|---|
| `GET /threads` | `200` redacted list of `visibility: 'public'` threads only (private workspace threads omitted) | `200` redacted list of `visibility: 'public'` threads only | `401` | `403` | `200` authorized workspace threads | `200` all workspace threads | `403` / `404` (never leaks cross-workspace thread IDs) |
| `GET /threads/:threadId/messages` | `200` bounded redacted read if `thread.visibility === 'public'`; `401` if private thread | `200` bounded redacted read if `thread.visibility === 'public'`; `403` if private thread | `401` | `403` | `200` bounded messages for authorized thread (`403` if revoked/unscoped) | `200` bounded messages (including archived) | `403` / `404` fail-closed |
| `POST /threads` | `401` | `403` | `401` | `403` | `201` if workspace policy enables member thread creation; else `403` | `201` | `403` / `404` |
| `POST /threads/:threadId/messages` | `401` | `403` | `401` | `403` | `201` in active authorized thread (`409` if archived; `403` if revoked) | `201` in active thread (`409` if archived) | `403` / `404` |
| `PATCH /threads/:threadId` (team / Boss / visibility / status) | `401` | `403` | `401` | `403` | `403` (Owner/Admin only for team/Boss/visibility/lifecycle mutations) | `200` with CAS `expected_revision` (`409` on stale write) | `403` / `404` |
| `DELETE /threads/:threadId` (Archive) | `401` | `403` | `401` | `403` | `403` | `200` non-destructive archive (`400` on `#general`) | `403` / `404` |
| `GET /threads/:threadId/export` (Bounded Export) | `401` | `403` | `401` | `403` | `403` | `200` bounded export page (`<= 500` items/page, cursor-paginated, rate-limited, audit-logged) | `403` / `404` |
| `GET /presets` | `200` public summary (names/counts) | `200` public summary | `401` | `403` | `200` full presets + revision digest | `200` full presets + revision digest | `403` / `404` |

### Independent Authorities, Revocation & Recovery
1. **Five Independent Authorization Planes:** Thread membership, workspace visibility, GitHub repository grants, execution authority, and financial/spending authority remain strictly independent. Assigning a thread Boss grants coordination routing *only* — a Boss cannot broaden any agent's tool allowlist, repo write scope, approval authority, or spending cap.
2. **Immediate Revocation Enforcement:** Revoking a human member or removing an agent from a workspace/thread immediately denies further writes AND private/thread-scoped reads (`403`), interrupts/cancels queued and in-flight dispatches attributed to the revoked principal, evicts stale session/client drafts, and **preserves** all historical messages, attachments, and audit receipts immutably.
3. **Migration, Rollback, CAS & Restart Recovery:**
   - Startup migration upgrades legacy `LobbyRoom` / `LobbyMessage` records non-destructively (copy-on-write atomic persist with pre-migration backup snapshot for clean rollback).
   - Concurrent `PATCH /threads/:threadId` requests enforce optimistic CAS (`expected_revision` → `409 REVISION_CONFLICT`).
   - `POST /threads` and `POST /threads/:threadId/messages` honor `idempotency_key` deduplication across network retries.
   - Server restart reloads all threads, assignments, `boss_mode`, `boss_agent_id`, archive flags, and message history deterministically with zero orphaned or duplicate runs.

---

## 5. Bounded Pagination Everywhere & Separately Authorized Export

- **Zero Unbounded Reads (`?limit=all` Removed):**
  - `GET /threads` (`default: 50`, `max: 100`, cursor `before` / `after`)
  - `GET /threads/:threadId/messages` (`default: 100`, `max: 250`, cursor `before_seq` / `after_seq`, returning `{ messages, total, truncated, next_cursor }`)
  - `GET /events` and legacy `GET /messages` (`default: 100` / `250`, `max: 250`, cursor-paginated — requests exceeding `max` are clamped or rejected `400`, and `?limit=all` is removed from normal read paths so no client can trigger a multi-megabyte unbounded dump!)
- **Separately Authorized Bounded Export Route:**
  - `GET /api/v1/agent-lobby/lobbies/:id/threads/:threadId/export?cursor=<seq>&limit=<1..500>&format=json`
  - Restricted strictly to **Owner / Platform Admin** (`401`/`403` for all lower roles), capped at `500` records per bounded cursor page, rate-limited per workspace, and emits an immutable `thread.exported` audit event.

---

## 6. Mandatory Acceptance & Verification (`verify-phase43-threads-and-boss.ts`)

- `[CI-FIXTURE]` **Positive:** `#general` migration preserves 100% of messages/attachments/tasks; create thread with preset vs individual agents; verify `boss_mode: 'inherit'`, `'assigned'`, and `'none'` routing; verify bounded cursor pagination across `> 300` messages and Owner bounded export (`<= 500`/page + audit event); verify non-destructive archive preserves readable history while returning `409 THREAD_ARCHIVED` on new writes; verify old client (`room_id`) + new client (`thread_id`) interop and restart recovery.
- `[CI-FIXTURE]` **Denial & Recovery:** `thread_id !== room_id` rejected `400`/`409`; unassigned thread sends zero broadcasts; Boss cannot elevate execution/repo/spend authority; exact 6-role × Public/Private × cross-workspace/cross-thread denial tests (`401`/`403`/`404`); `?limit=all` refused/bounded; stale `expected_revision` returns `409`; duplicate `idempotency_key` deduplicates; revocation blocks subsequent read/write and halts in-flight work while retaining archive; migration rollback restores exact pre-migration state.
