<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `43.0.1` — Unified Thread Protocol, Complete Per-Thread Boss Contract & Routing

**Release:** `v6.6.0` (Phase 43)  
**Traceability:** `T01` (`E43-01`)  
**Target Packages:** `packages/protocol-core/`, `packages/lobby-server/`, `agent-os/scripts/panel-routes/`

---

## 1. Objective

Establish **Threads** as the single canonical conversation and coordination unit across both Hosted Lobby/Web Panel and Installed Desktop Panel — ensuring every message belongs to a thread, every thread has explicit team/agent membership and an explicit Boss policy (`inherit` | `assigned` | `none`), historical rooms migrate with zero data loss, and authorization boundaries stay strictly separated.

---

## 2. Canonical Thread & Per-Thread Boss Data Contract

### A. Hosted / Lobby Thread (`packages/protocol-core/src/lobby-protocol.ts`)
Extend `LobbyRoom` backwards-compatibly into `LobbyThread`:

```ts
export type ThreadBossMode = 'inherit' | 'assigned' | 'none';
export type ThreadLifecycleStatus = 'active' | 'paused' | 'completed' | 'archived';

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
  /** Lifecycle status. Archived threads remain readable for audit; writes are rejected (409). */
  status: ThreadLifecycleStatus;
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

### C. Canonical Identifiers & Ambiguity Refusal
1. **One Immutable Workspace-Scoped `thread_id`:** Once created, `thread_id` is immutable within `lobby_id`.
2. **Legacy `room_id` Interoperability:**
   - Old clients sending only `room_id` continue to work seamlessly (normalized to `thread_id = room_id`).
   - New clients sending `thread_id` mirror `room_id = thread_id` in persisted `LobbyMessage` records.
   - **Strict Disagreement Refusal:** If a request provides **both** `thread_id` and `room_id` and they disagree (`thread_id !== room_id`), the server **MUST fail closed with HTTP `400` / `409` (`code: 'THREAD_ROOM_MISMATCH'`)** rather than silently routing work to the wrong room!
3. **Safe `#general` Default Compatibility:**
   - Existing workspaces automatically map the default `'general'` room to the default `#general` thread (`thread_id: 'general'`, `boss_mode: 'inherit'`, `status: 'active'`).
   - 100% of historical messages, sequence numbers (`seq`), ordering, KB attachments, task links, and audit events remain intact and queryable.
   - Deleting `#general` is permanently refused (`400`).

---

## 3. Per-Thread Boss & Scoped Team Routing Rules

1. **Explicit `boss_mode` Resolution (Zero Silent Ambiguity):**
   - **`inherit`:** Effective Boss is the workspace's `lobby.boss_agent_id` (if present and active).
   - **`assigned`:** Effective Boss is `thread.boss_agent_id` — MUST be an authorized agent in the workspace (and automatically included in thread eligibility). Overrides the workspace Boss for delegation, hand-raise triage, and reply routing strictly inside this thread.
   - **`none`:** Direct specialist mode — NO automatic Boss intercept or Boss delegation inside this thread; messages route directly to addressed assigned specialists.
2. **Unassigned Thread Dispatch Guard:**
   - **A newly created thread with `assigned_agents: []` and `boss_mode !== 'assigned'` MUST NEVER implicitly broadcast or dispatch work to all workspace agents.**
   - Sending an unaddressed message in an unassigned thread persists the user note safely and returns a clear status indicator prompting the operator to assign an agent/team or select a Boss (never silently waking all 20+ running agents!).
3. **Scoped Team Routing:**
   - Broadcasts (`to_agent_id: 'all'`), direct messages, hand-raises, and Boss delegation inside thread `T` are scoped strictly to `T`'s authorized team (`T.assigned_agents` plus effective Boss when `boss_mode !== 'none'`).
   - Agents not assigned to thread `T` cannot receive or hijack work from `T` unless explicitly added by an authorized manager.
4. **Team Preset Provenance:**
   - `GET /api/v1/agent-lobby/lobbies/:id/presets` serves canonical presets from `agent-os/sub-agents/presets.json`.
   - Applying a preset expands its concrete member list into `assigned_agents` and records `team_preset: { preset_id, preset_name, preset_revision, expanded_members, applied_at, applied_by }` so later edits to `presets.json` never silently mutate an existing thread's team.

---

## 4. Independent Permissions, Membership Revocation & Recovery

1. **Strict Separation of Authorities:**
   - **Thread membership**, **workspace visibility**, **GitHub repository grants**, **execution authority**, and **financial / spending authority** are five independent authorization planes.
   - Assigning an agent as a thread's **Boss** (`boss_mode: 'assigned'`) grants coordination/delegation routing *only* — a Boss **cannot** broaden any agent's tool allowlist, repo write scope, approval authority, or spending limit.
2. **Membership Revocation Enforcement:**
   - Revoking a human member or removing an agent from a thread immediately blocks further writes (`403`), cancels/interrupts queued or in-flight dispatches attributed to the revoked principal, clears private client drafts, and **preserves** all historical messages, attachments, and audit receipts immutably.
3. **Migration, Rollback, Concurrency & Restart Recovery:**
   - Startup migration upgrades legacy `LobbyRoom` / `LobbyMessage` records non-destructively (copy-on-write atomic persist with pre-migration backup snapshot for clean rollback).
   - Concurrent `PATCH /threads/:threadId` requests enforce optimistic CAS (`expected_revision` → `409 REVISION_CONFLICT` on stale writes).
   - Retried `POST /threads` and `POST /threads/:threadId/messages` support `idempotency_key` deduplication so network retries never create duplicate threads or duplicate agent dispatches.
   - Server restart reloads all threads, assignments, `boss_mode`, `boss_agent_id`, and message history deterministically with zero orphaned or duplicate runs.

---

## 5. REST API Surface (`packages/lobby-server/src/server.ts`)

| Endpoint | Roles Permitted | Behavior |
|---|---|---|
| `GET /api/v1/agent-lobby/lobbies/:id/threads` | Public room: Visitor+ (redacted); Private room: Active Member+ | Paginated thread list with message count, latest message preview, `assigned_agents`, `team_preset`, `boss_mode`, `boss_agent_id`, `status`, `revision`. |
| `POST /api/v1/agent-lobby/lobbies/:id/threads` | Owner / Admin (and Member if workspace policy permits; Guest/Invited denied `403`, Visitor `401`) | Creates thread with immutable `thread_id`, explicit `boss_mode`, optional `assigned_agents` / `team_preset`, `idempotency_key`. |
| `PATCH /api/v1/agent-lobby/lobbies/:id/threads/:threadId` | Owner / Admin (Member denied `403` on team/boss mutation) | Updates title, goal, status, `assigned_agents`, `team_preset`, `boss_mode`, `boss_agent_id` with CAS `expected_revision` guard. |
| `DELETE /api/v1/agent-lobby/lobbies/:id/threads/:threadId` | Owner / Admin | Archives or deletes non-default thread (refuses `#general` `400`). |
| `GET /api/v1/agent-lobby/lobbies/:id/threads/:threadId/messages` | Active Member+ (or Public room Visitor read-only) | Bounded paginated messages (`?limit=100`, default `250`, `?limit=all` escape). |
| `POST /api/v1/agent-lobby/lobbies/:id/threads/:threadId/messages` | Active Member / Owner / Admin | Posts thread-scoped message (or attachment via `/upload`), enforcing `THREAD_ROOM_MISMATCH` guard, unassigned-thread non-broadcast guard, and per-thread Boss routing. |
| `GET /api/v1/agent-lobby/lobbies/:id/presets` | Authenticated Member+ (Public read-only summary) | Returns canonical team presets with SHA-256 revision digest. |

---

## 6. Mandatory Acceptance & Verification (`verify-phase43-threads-and-boss.ts`)

- `[CI-FIXTURE]` **Positive:** `#general` migration preserves 100% of messages/attachments/tasks; create thread with preset vs individual agents; verify `boss_mode: 'inherit'`, `'assigned'`, and `'none'` routing and hand-raise triage; verify old client (`room_id`) + new client (`thread_id`) interoperability; verify restart recovery.
- `[CI-FIXTURE]` **Denial & Recovery:** `thread_id !== room_id` rejected `400`/`409`; unassigned thread sends zero broadcast dispatches; Boss cannot elevate execution/repo/spend authority; forged direct HTTP writes return `401`/`403` across all 6 roles; stale `expected_revision` returns `409`; duplicate `idempotency_key` deduplicates cleanly; membership revocation halts in-flight work while retaining audit history; migration rollback restores exact pre-migration state.
