// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
// See LICENSE for licensing terms.

/**
 * Shared types for the Agent Lobby — multi-session coordination layer
 * inside UI Assist. Enables multiple Claude CLI sessions to connect,
 * identify themselves, communicate, and coordinate work through a
 * human-reviewed staging interface.
 *
 * Sprint: Multi-Session UI Assist — Agent Lobby (Phase 1)
 */

import type { IdentityVerificationStatus, LobbyJoinPolicy } from './agent-identity.js';

// ── Agent Session ──

/** Status of a connected agent session in the lobby. */
export type LobbyAgentStatus =
  | 'connecting'
  | 'idle'
  | 'working'
  | 'waiting_review'
  | 'disconnected';

/** Role a connected session can hold in the lobby. */
export type LobbyAgentRole = 'agent' | 'boss_agent' | 'human';

/** Participant type — distinguishes CLI agents from browser-based humans. */
export type LobbyParticipantType = 'cli_agent' | 'human';

/** Default room present in every lobby for backward compatibility with single-stream clients. */
export const DEFAULT_ROOM_ID = 'general';

/** External chat channel binding mapped to a specific room inside a lobby. */
export interface RoomExternalBinding {
  provider: 'slack' | 'discord' | 'telegram';
  channel_id: string;
}

/** Explicit per-thread Boss routing policy (Phase 43 / Sprint 43.0.1). */
export type ThreadBossMode = 'inherit' | 'assigned' | 'none';

/** Thread lifecycle status. Archived threads remain readable for audit; writes fail 409. */
export type ThreadLifecycleStatus = 'active' | 'paused' | 'completed' | 'archived';

/** Data visibility within a lobby: public redacted summary (in public lobbies) vs workspace-members only. */
export type ThreadVisibility = 'workspace' | 'public';

/** Snapshot provenance captured when a canonical team preset is applied to a thread. */
export interface ThreadTeamPresetProvenance {
  preset_id: string;
  preset_name: string;
  preset_revision: string;
  expanded_members: string[];
  applied_at: string;
  applied_by: string;
}

export const THREAD_BOSS_MODES: readonly ThreadBossMode[] = Object.freeze(['inherit', 'assigned', 'none'] as const);
export const THREAD_LIFECYCLE_STATUSES: readonly ThreadLifecycleStatus[] = Object.freeze(['active', 'paused', 'completed', 'archived'] as const);
export const THREAD_VISIBILITIES: readonly ThreadVisibility[] = Object.freeze(['workspace', 'public'] as const);

// ── Phase 47 / Sprint 47.0.0 (WP-A) — Canonical Projects Domain Model ──

export type ProjectStatus = 'active' | 'paused' | 'completed' | 'archived';
export type ProjectVisibility = 'private' | 'public_redacted';
export type ProjectMemberRole = 'project_manager' | 'contributor' | 'reviewer' | 'viewer';
export type ProjectThreadRole = 'standalone' | 'project_root' | 'project_child';

export const PROJECT_STATUSES: readonly ProjectStatus[] = Object.freeze(['active', 'paused', 'completed', 'archived'] as const);
export const PROJECT_VISIBILITIES: readonly ProjectVisibility[] = Object.freeze(['private', 'public_redacted'] as const);
export const PROJECT_MEMBER_ROLES: readonly ProjectMemberRole[] = Object.freeze(['project_manager', 'contributor', 'reviewer', 'viewer'] as const);
export const PROJECT_THREAD_ROLES: readonly ProjectThreadRole[] = Object.freeze(['standalone', 'project_root', 'project_child'] as const);

export const PROJECT_HARD_MAX_CHILD_DEPTH = 2;
export const PROJECT_DEFAULT_LIMITS: Readonly<ProjectConcurrencyLimits> = Object.freeze({
  maxActiveWorkers: 4,
  maxChildThreads: 24,
  maxChildThreadDepth: 1,
  maxConcurrentWorktrees: 4,
});

export interface ProjectConcurrencyLimits {
  maxActiveWorkers: number;
  maxChildThreads: number;
  maxChildThreadDepth: number;
  maxConcurrentWorktrees: number;
}

export interface ProjectRepositoryScope {
  repository: string;
  allowedBranches: string[];
  protectedBranchesBlocked: true;
  authorizationRef: string;
}

export interface ProjectMember {
  principalId: string;
  role: ProjectMemberRole;
  lobbyRoleSnapshot: string;
  addedAt: string;
  addedBy: string;
  status: 'active' | 'revoked';
  revokedAt?: string | null;
  revokedBy?: string | null;
}

export interface ProjectScheduleConstraints {
  allowScheduledTasks: boolean;
  maxRunsPerHour?: number;
}

export interface ProjectThreadProvenance {
  createdBy: string;
  createdVia: 'human' | 'boss_delegation' | 'migration';
  planRevision?: number;
}

export interface ProjectRecord {
  schemaVersion: 'phase47.project.v1';
  project_id: string;
  lobby_id: string;
  name: string;
  goal: string;
  description?: string;
  owner_id: string;
  members: ProjectMember[];
  visibility: ProjectVisibility;
  status: ProjectStatus;
  revision: number;
  created_at: string;
  updated_at: string;
  archived_at?: string | null;
  archived_by?: string | null;
  governing_policy_ref: string;
  repository_scope?: ProjectRepositoryScope | null;
  selected_roster_ids: string[];
  team_preset?: ThreadTeamPresetProvenance | null;
  boss_agent_id?: string | null;
  root_thread_id: string;
  context_index_ref: string;
  limits: ProjectConcurrencyLimits;
  credential_profile_refs: string[];
  schedule_constraints?: ProjectScheduleConstraints;
}

export function isProjectStatus(value: unknown): value is ProjectStatus {
  return typeof value === 'string' && (PROJECT_STATUSES as readonly string[]).includes(value);
}

export function isProjectVisibility(value: unknown): value is ProjectVisibility {
  return typeof value === 'string' && (PROJECT_VISIBILITIES as readonly string[]).includes(value);
}

export function isProjectMemberRole(value: unknown): value is ProjectMemberRole {
  return typeof value === 'string' && (PROJECT_MEMBER_ROLES as readonly string[]).includes(value);
}

export function isProjectThreadRole(value: unknown): value is ProjectThreadRole {
  return typeof value === 'string' && (PROJECT_THREAD_ROLES as readonly string[]).includes(value);
}

const PROJECT_SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxai-[A-Za-z0-9_-]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/i,
  /\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|session[_-]?cookie|private[_-]?key)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{12,}/i,
];

/**
 * Secret-Free Storage Invariant: rejects embedded API keys, PATs, session cookies, or private keys
 * before any ProjectRecord or metadata is persisted (`SECRET_MATERIAL_FORBIDDEN`).
 */
export function assertNoSecretMaterial(value: unknown, fieldPath = 'project'): void {
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    for (const pattern of PROJECT_SECRET_PATTERNS) {
      if (pattern.test(value)) {
        throw new Error(`SECRET_MATERIAL_FORBIDDEN: Secret or credential material is not permitted in ${fieldPath}. Store an opaque credential_profile_ref instead.`);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoSecretMaterial(value[i], `${fieldPath}[${i}]`);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/^(?:api_?key|secret|private_?key|password|access_?token|session_?cookie|raw_?token|bearer_?token)$/i.test(k) && v) {
        throw new Error(`SECRET_MATERIAL_FORBIDDEN: Forbidden secret field "${fieldPath}.${k}".`);
      }
      assertNoSecretMaterial(v, `${fieldPath}.${k}`);
    }
  }
}

/** Monotonically clamps project concurrency limits to workspace ceilings and hard depth cap (<= 2). */
export function clampProjectConcurrencyLimits(
  requested?: Partial<ProjectConcurrencyLimits> | null,
  workspaceCeiling?: Partial<ProjectConcurrencyLimits> | null,
): ProjectConcurrencyLimits {
  const ceilWorkers = Math.max(1, Math.min(32, Math.floor(workspaceCeiling?.maxActiveWorkers ?? 16)));
  const ceilChildren = Math.max(1, Math.min(200, Math.floor(workspaceCeiling?.maxChildThreads ?? 64)));
  const ceilDepth = Math.max(1, Math.min(PROJECT_HARD_MAX_CHILD_DEPTH, Math.floor(workspaceCeiling?.maxChildThreadDepth ?? PROJECT_HARD_MAX_CHILD_DEPTH)));
  const ceilWorktrees = Math.max(1, Math.min(16, Math.floor(workspaceCeiling?.maxConcurrentWorktrees ?? 8)));

  const clampNum = (val: unknown, fallback: number, max: number): number => {
    const n = typeof val === 'number' && Number.isFinite(val) ? Math.floor(val) : fallback;
    return Math.max(1, Math.min(max, n));
  };

  return {
    maxActiveWorkers: clampNum(requested?.maxActiveWorkers, PROJECT_DEFAULT_LIMITS.maxActiveWorkers, ceilWorkers),
    maxChildThreads: clampNum(requested?.maxChildThreads, PROJECT_DEFAULT_LIMITS.maxChildThreads, ceilChildren),
    maxChildThreadDepth: clampNum(requested?.maxChildThreadDepth, PROJECT_DEFAULT_LIMITS.maxChildThreadDepth, ceilDepth),
    maxConcurrentWorktrees: clampNum(requested?.maxConcurrentWorktrees, PROJECT_DEFAULT_LIMITS.maxConcurrentWorktrees, ceilWorktrees),
  };
}

const PROTECTED_BRANCH_RE = /^(?:main|master|production|prod|release\/.*|\*)$/i;

/** Validates explicit repository scope and guarantees protected branches remain blocked. */
export function validateProjectRepositoryScope(
  raw: unknown,
): { ok: true; scope: ProjectRepositoryScope | null } | { ok: false; code: string; error: string } {
  if (raw === undefined || raw === null) return { ok: true, scope: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'INVALID_REPOSITORY_SCOPE', error: 'repository_scope must be an object or null.' };
  }
  try {
    assertNoSecretMaterial(raw, 'repository_scope');
  } catch (err) {
    return { ok: false, code: 'SECRET_MATERIAL_FORBIDDEN', error: err instanceof Error ? err.message : String(err) };
  }
  const r = raw as Record<string, unknown>;
  const repository = typeof r.repository === 'string' ? r.repository.trim() : '';
  const authorizationRef = typeof r.authorizationRef === 'string' ? r.authorizationRef.trim() : '';
  if (!repository || repository.length > 260) {
    return { ok: false, code: 'INVALID_REPOSITORY_SCOPE', error: 'repository_scope.repository must be a non-empty string.' };
  }
  if (!authorizationRef || authorizationRef.length > 160) {
    return { ok: false, code: 'REPOSITORY_AUTHORIZATION_REQUIRED', error: 'repository_scope.authorizationRef is required to bind an authorized repository.' };
  }
  const rawBranches = Array.isArray(r.allowedBranches) ? r.allowedBranches : [];
  const allowedBranches: string[] = [];
  for (const b of rawBranches) {
    const trimmed = String(b ?? '').trim();
    if (!trimmed) continue;
    if (PROTECTED_BRANCH_RE.test(trimmed)) {
      return {
        ok: false,
        code: 'PROTECTED_BRANCH_FORBIDDEN',
        error: `Protected or wildcard branch "${trimmed}" cannot be added to project allowedBranches.`,
      };
    }
    if (!allowedBranches.includes(trimmed)) allowedBranches.push(trimmed);
  }
  if (r.protectedBranchesBlocked === false) {
    return { ok: false, code: 'PROTECTED_BRANCH_FORBIDDEN', error: 'protectedBranchesBlocked cannot be disabled.' };
  }
  return {
    ok: true,
    scope: {
      repository,
      allowedBranches,
      protectedBranchesBlocked: true,
      authorizationRef,
    },
  };
}

export function isThreadBossMode(value: unknown): value is ThreadBossMode {
  return typeof value === 'string' && (THREAD_BOSS_MODES as readonly string[]).includes(value);
}

export function isThreadLifecycleStatus(value: unknown): value is ThreadLifecycleStatus {
  return typeof value === 'string' && (THREAD_LIFECYCLE_STATUSES as readonly string[]).includes(value);
}

export function isThreadVisibility(value: unknown): value is ThreadVisibility {
  return typeof value === 'string' && (THREAD_VISIBILITIES as readonly string[]).includes(value);
}

/** A contextual room / channel inside a lobby with isolated history and optional ACLs. */
export interface LobbyRoom {
  room_id: string;
  lobby_id: string;
  name: string;
  description?: string;
  /** Optional allowlist of agent_ids or agent_roles permitted to join/post in this room. */
  allowed_agents?: string[];
  allowed_roles?: string[];
  /** Optional room-specific chat channel bindings (overrides lobby-level global relay). */
  external_bindings?: RoomExternalBinding[];
  created_at: string;
  created_by?: string;
  /** Canonical Phase 43 Thread metadata (backwards-compatible extensions on LobbyRoom). */
  thread_id?: string;
  title?: string;
  goal?: string;
  visibility?: ThreadVisibility;
  assigned_agents?: string[];
  team_preset?: ThreadTeamPresetProvenance | null;
  boss_mode?: ThreadBossMode;
  boss_agent_id?: string | null;
  linked_phase_id?: string | null;
  linked_sprint_id?: string | null;
  status?: ThreadLifecycleStatus;
  archived_at?: string | null;
  archived_by?: string | null;
  revision?: number;
  updated_at?: string;
  idempotency_key?: string;
  /** Phase 47 / Sprint 47.0.0 optional Project association (backwards-compatible; null/absent = standalone). */
  project_id?: string | null;
  parent_thread_id?: string | null;
  thread_role?: ProjectThreadRole;
  thread_depth?: number;
  linked_task_id?: string | null;
  linked_work_unit_id?: string | null;
  context_revision?: number | null;
  provenance?: ProjectThreadProvenance | null;
}

/** Canonical workspace-scoped Thread (Phase 43 / Sprint 43.0.1). */
export interface LobbyThread extends LobbyRoom {
  thread_id: string;
  title: string;
  visibility: ThreadVisibility;
  assigned_agents: string[];
  boss_mode: ThreadBossMode;
  status: ThreadLifecycleStatus;
  revision: number;
  updated_at: string;
}

/** Normalize any legacy LobbyRoom into a canonical LobbyThread with safe #general compatibility. */
export function normalizeLobbyThread(room: LobbyRoom, lobbyVisibility?: LobbyVisibility): LobbyThread {
  const threadId = room.thread_id || room.room_id || DEFAULT_ROOM_ID;
  const isGeneral = threadId === DEFAULT_ROOM_ID;
  const visibility: ThreadVisibility = isThreadVisibility(room.visibility)
    ? room.visibility
    : isGeneral && lobbyVisibility === 'public'
      ? 'public'
      : 'workspace';
  const assignedAgents = Array.isArray(room.assigned_agents)
    ? [...new Set(room.assigned_agents.map((x) => String(x).trim()).filter(Boolean))]
    : Array.isArray(room.allowed_agents)
      ? [...new Set(room.allowed_agents.map((x) => String(x).trim()).filter(Boolean))]
      : [];
  const bossMode: ThreadBossMode = isThreadBossMode(room.boss_mode) ? room.boss_mode : 'inherit';
  const bossAgentId = bossMode === 'assigned' && typeof room.boss_agent_id === 'string' && room.boss_agent_id.trim()
    ? room.boss_agent_id.trim()
    : null;
  const status: ThreadLifecycleStatus = isThreadLifecycleStatus(room.status)
    ? (isGeneral && room.status === 'archived' ? 'active' : room.status)
    : 'active';
  const revision = typeof room.revision === 'number' && Number.isInteger(room.revision) && room.revision >= 1 ? room.revision : 1;
  const createdAt = room.created_at || new Date().toISOString();
  const updatedAt = room.updated_at || createdAt;
  const projectId = isGeneral
    ? null
    : typeof room.project_id === 'string' && room.project_id.trim()
      ? room.project_id.trim()
      : null;
  const parentThreadId =
    !isGeneral && projectId && typeof room.parent_thread_id === 'string' && room.parent_thread_id.trim()
      ? room.parent_thread_id.trim()
      : null;
  const threadRole: ProjectThreadRole = isGeneral || !projectId
    ? 'standalone'
    : isProjectThreadRole(room.thread_role) && room.thread_role !== 'standalone'
      ? room.thread_role
      : parentThreadId
        ? 'project_child'
        : 'project_root';
  const threadDepth =
    threadRole === 'project_child'
      ? Math.max(1, Math.min(PROJECT_HARD_MAX_CHILD_DEPTH, typeof room.thread_depth === 'number' && Number.isFinite(room.thread_depth) ? Math.floor(room.thread_depth) : 1))
      : 0;
  return {
    ...room,
    room_id: threadId,
    thread_id: threadId,
    name: room.name || room.title || (isGeneral ? 'General' : threadId),
    title: room.title || room.name || (isGeneral ? 'General' : threadId),
    visibility,
    assigned_agents: assignedAgents,
    team_preset: room.team_preset ?? null,
    boss_mode: bossMode,
    boss_agent_id: bossAgentId,
    linked_phase_id: room.linked_phase_id ?? null,
    linked_sprint_id: room.linked_sprint_id ?? null,
    status,
    archived_at: status === 'archived' ? (room.archived_at ?? updatedAt) : null,
    archived_by: status === 'archived' ? (room.archived_by ?? null) : null,
    revision,
    created_at: createdAt,
    updated_at: updatedAt,
    project_id: projectId,
    parent_thread_id: parentThreadId,
    thread_role: threadRole,
    thread_depth: threadDepth,
    linked_task_id: typeof room.linked_task_id === 'string' && room.linked_task_id.trim() ? room.linked_task_id.trim() : null,
    linked_work_unit_id: typeof room.linked_work_unit_id === 'string' && room.linked_work_unit_id.trim() ? room.linked_work_unit_id.trim() : null,
    context_revision: typeof room.context_revision === 'number' && Number.isInteger(room.context_revision) ? room.context_revision : null,
    provenance: room.provenance ?? null,
  };
}

export interface ProjectEffectiveBossResolution {
  ok: boolean;
  bossMode: ThreadBossMode;
  effectiveBossAgentId: string | null;
  code?: 'PROJECT_BOSS_INELIGIBLE' | 'PROJECT_BOSS_UNAVAILABLE' | 'PROJECT_ARCHIVED';
  reason?: string;
}

/**
 * Deterministic Project Boss resolution (Phase 47 / Sprint 47.0.0 WP-A2).
 *
 * Inside a Project:
 * - `'none'`     -> `null` (direct specialist mode; zero Boss interception).
 * - `'assigned'` -> `thread.boss_agent_id` ONLY if in `project.selected_roster_ids` and eligible;
 *                   otherwise blocked (`PROJECT_BOSS_INELIGIBLE`), never silently falling back.
 * - `'inherit'`  -> `project.boss_agent_id` ONLY if present, in `project.selected_roster_ids`, and eligible;
 *                   otherwise blocked (`PROJECT_BOSS_UNAVAILABLE`), NEVER silently substituting Lobby Boss
 *                   or any paid/fallback model.
 * Outside a Project: preserves Phase 43 `resolveEffectiveThreadBoss` unchanged.
 */
export function resolveProjectEffectiveBoss(
  thread: Pick<LobbyThread, 'boss_mode' | 'boss_agent_id' | 'project_id'>,
  project: Pick<ProjectRecord, 'project_id' | 'status' | 'selected_roster_ids' | 'boss_agent_id'> | null | undefined,
  options?: {
    lobbyBossAgentId?: string | null;
    /** Optional set of currently active/connected/eligible canonical agent IDs. */
    eligibleAgentIds?: ReadonlySet<string> | readonly string[] | null;
  },
): ProjectEffectiveBossResolution {
  if (!project) {
    if (thread.project_id) {
      return {
        ok: false,
        bossMode: thread.boss_mode,
        effectiveBossAgentId: null,
        code: 'PROJECT_BOSS_UNAVAILABLE',
        reason: `Project "${thread.project_id}" record is unavailable; refusing silent fallback to Lobby Boss.`,
      };
    }
    const base = resolveEffectiveThreadBoss(thread as LobbyThread, options?.lobbyBossAgentId);
    return { ok: true, bossMode: base.bossMode, effectiveBossAgentId: base.effectiveBossAgentId };
  }
  if (project.status === 'archived') {
    return {
      ok: false,
      bossMode: thread.boss_mode,
      effectiveBossAgentId: null,
      code: 'PROJECT_ARCHIVED',
      reason: `Project "${project.project_id}" is archived; no Boss dispatch is permitted.`,
    };
  }
  if (thread.boss_mode === 'none') {
    return { ok: true, bossMode: 'none', effectiveBossAgentId: null };
  }
  const roster = new Set((project.selected_roster_ids ?? []).map((id) => String(id).trim()).filter(Boolean));
  const eligible = options?.eligibleAgentIds
    ? options.eligibleAgentIds instanceof Set
      ? options.eligibleAgentIds
      : new Set(options.eligibleAgentIds)
    : null;

  if (thread.boss_mode === 'assigned') {
    const candidate = typeof thread.boss_agent_id === 'string' && thread.boss_agent_id.trim() ? thread.boss_agent_id.trim() : null;
    if (!candidate || !roster.has(candidate)) {
      return {
        ok: false,
        bossMode: 'assigned',
        effectiveBossAgentId: null,
        code: 'PROJECT_BOSS_INELIGIBLE',
        reason: `Assigned thread Boss "${candidate ?? '(none)'}" is not in project "${project.project_id}" selected_roster_ids.`,
      };
    }
    if (eligible && !eligible.has(candidate)) {
      return {
        ok: false,
        bossMode: 'assigned',
        effectiveBossAgentId: null,
        code: 'PROJECT_BOSS_INELIGIBLE',
        reason: `Assigned thread Boss "${candidate}" is currently disconnected or ineligible in project "${project.project_id}".`,
      };
    }
    return { ok: true, bossMode: 'assigned', effectiveBossAgentId: candidate };
  }

  // boss_mode === 'inherit' inside a Project resolves strictly to project.boss_agent_id (NEVER lobbyBossAgentId!).
  const projectBoss = typeof project.boss_agent_id === 'string' && project.boss_agent_id.trim() ? project.boss_agent_id.trim() : null;
  if (!projectBoss || !roster.has(projectBoss)) {
    return {
      ok: false,
      bossMode: 'inherit',
      effectiveBossAgentId: null,
      code: 'PROJECT_BOSS_UNAVAILABLE',
      reason: `Project "${project.project_id}" has no authorized Project Boss configured in selected_roster_ids (Lobby Boss is never substituted silently).`,
    };
  }
  if (eligible && !eligible.has(projectBoss)) {
    return {
      ok: false,
      bossMode: 'inherit',
      effectiveBossAgentId: null,
      code: 'PROJECT_BOSS_UNAVAILABLE',
      reason: `Project Boss "${projectBoss}" is currently disconnected or unavailable (awaiting authorized reconfiguration).`,
    };
  }
  return { ok: true, bossMode: 'inherit', effectiveBossAgentId: projectBoss };
}

/**
 * Resolves a project roster agent strictly by canonical `agent_id` in `project.selected_roster_ids`.
 * Never resolves free-text display names or nicknames (zero nickname-to-provider inference).
 */
export function resolveCanonicalProjectAgentId(
  project: Pick<ProjectRecord, 'project_id' | 'selected_roster_ids'>,
  rawAgentId: unknown,
): { ok: true; agentId: string } | { ok: false; code: 'INVALID_AGENT_ID' | 'AGENT_NOT_IN_PROJECT_ROSTER'; error: string } {
  const candidate = typeof rawAgentId === 'string' ? rawAgentId.trim() : '';
  if (!candidate) {
    return { ok: false, code: 'INVALID_AGENT_ID', error: 'Canonical agent_id is required.' };
  }
  const roster = new Set((project.selected_roster_ids ?? []).map((id) => String(id).trim()).filter(Boolean));
  if (!roster.has(candidate)) {
    return {
      ok: false,
      code: 'AGENT_NOT_IN_PROJECT_ROSTER',
      error: `Agent "${candidate}" is not in project "${project.project_id}" selected_roster_ids (free-text display labels and out-of-roster agents are rejected).`,
    };
  }
  return { ok: true, agentId: candidate };
}

/** Resolve the effective Boss agent strictly for this thread (never mutates permissions). */
export function resolveEffectiveThreadBoss(
  thread: LobbyThread,
  lobbyBossAgentId?: string | null,
): { bossMode: ThreadBossMode; effectiveBossAgentId: string | null } {
  if (thread.boss_mode === 'none') {
    return { bossMode: 'none', effectiveBossAgentId: null };
  }
  if (thread.boss_mode === 'assigned') {
    const assigned = typeof thread.boss_agent_id === 'string' && thread.boss_agent_id.trim() ? thread.boss_agent_id.trim() : null;
    return { bossMode: 'assigned', effectiveBossAgentId: assigned };
  }
  const inherited = typeof lobbyBossAgentId === 'string' && lobbyBossAgentId.trim() ? lobbyBossAgentId.trim() : null;
  return { bossMode: 'inherit', effectiveBossAgentId: inherited };
}

/** True if an agent (by agent_id or agent_role slug) is authorized to participate in this thread. */
export function isAgentEligibleForThread(
  thread: LobbyThread,
  agentId: string,
  agentRole?: string,
  lobbyBossAgentId?: string | null,
): boolean {
  const { effectiveBossAgentId } = resolveEffectiveThreadBoss(thread, lobbyBossAgentId);
  if (effectiveBossAgentId && (effectiveBossAgentId === agentId || (agentRole && effectiveBossAgentId === agentRole))) {
    return true;
  }
  const assigned = thread.assigned_agents ?? [];
  if (assigned.length > 0) {
    return assigned.includes(agentId) || Boolean(agentRole && assigned.includes(agentRole));
  }
  // #general keeps legacy workspace-wide compatibility when no explicit team subset is configured.
  return thread.thread_id === DEFAULT_ROOM_ID;
}

/**
 * Unassigned Thread Dispatch Guard:
 * A newly created non-#general thread with zero assigned agents and boss_mode !== 'assigned'
 * MUST NEVER implicitly broadcast or dispatch work to all workspace agents.
 */
export function shouldThreadDispatchBroadcast(
  thread: LobbyThread,
  lobbyBossAgentId?: string | null,
): { allow: boolean; reason?: 'unassigned_held' | 'archived' | 'paused' } {
  if (thread.status === 'archived') return { allow: false, reason: 'archived' };
  if (thread.status === 'paused') return { allow: false, reason: 'paused' };
  if (thread.thread_id === DEFAULT_ROOM_ID) return { allow: true };
  if (thread.assigned_agents.length > 0) return { allow: true };
  if (thread.boss_mode === 'assigned' && thread.boss_agent_id) return { allow: true };
  // Also allow inherit only when an explicit agent is assigned; an unassigned thread must NOT implicitly wake global agents.
  void lobbyBossAgentId;
  return { allow: false, reason: 'unassigned_held' };
}

/** Per-agent capability grants enforced by the coordinator and runtime adapters. */
export interface AgentCapabilityGrant {
  allowed_tools?: string[];
  denied_tools?: string[];
  allowed_rooms?: string[];
  allowed_connectors?: string[];
  path_scopes?: string[];
}

/** A connected session (agent or human) registered in the lobby. */
export interface LobbyAgent {
  /** Unique agent session ID (assigned on registration). */
  agent_id: string;
  /** Human-readable display name (e.g. "claude-frontend-1" or "Alice"). */
  display_name: string;
  /** Role within the lobby. */
  role: LobbyAgentRole;
  /** Participant type — CLI agent or browser human. Defaults to 'cli_agent'. */
  participant_type: LobbyParticipantType;
  /** Current operational status. */
  status: LobbyAgentStatus;
  /** One-line summary of current work. */
  current_work: string;
  /** Git branch the session is working on. */
  branch?: string;
  /** Working directory path. */
  cwd?: string;
  /** Process ID on the developer's machine. */
  pid?: number;
  /** Relay server port this agent connected through. */
  relay_port?: number;
  /** Agent OS specialist role (e.g. "frontend-specialist", "compliance-specialist"). */
  agent_role?: string;
  /** True when this agent currently holds the Boss role (mirrors LobbySession.boss_agent_id). */
  is_boss?: boolean;
  /** ISO timestamp of registration. */
  registered_at: string;
  /** ISO timestamp of last heartbeat. */
  last_seen: string;
  /** ISO timestamp of disconnection (set when status becomes 'disconnected'). */
  disconnected_at?: string;
  /**
   * Identity verification status stamped at join time (Phase 8) — drives the roster identity badge.
   * Absent/`undefined` means no reference was presented (an unverified/anonymous participant).
   */
  identity_status?: IdentityVerificationStatus;
  /** Non-secret registry reference (the DID) the agent presented, when any. Never a key. */
  identity_ref?: string;
  identity_registry_links?: { registration: string; explorer: string };
  /** API / Model used by the agent (e.g. "gpt-4o-mini"). */
  model?: string;
  /** Runtime environment (e.g. "Claude CLI", "Codex CLI", "API"). */
  runtime?: string;
  /** False when a local relay has joined for observation only. */
  execution_enabled?: boolean;
  /** Rooms this agent is currently joined to (defaults to [DEFAULT_ROOM_ID]). */
  rooms?: string[];
  /** Optional fine-grained capability grants for tools, rooms, connectors, and paths. */
  capabilities?: AgentCapabilityGrant;
  /**
   * Hybrid Feast capability CLAIMS (Sprint 37.4.0). Self-asserted by the agent at registration and
   * NOT verified by the lobby (`self_asserted: true`): the Feast router uses them to route Task DAG
   * nodes (frontier-tier vs local-tier, role capability) and they are shown as claims.
   */
  capability_claims?: LobbyAgentCapabilityClaims;
  /**
   * Phase 57 (`V9-08`): Mandatory human accountability chain.
   * Only verified human ownership enables privileged agent actions and cursor token issuance.
   */
  owned_by_human_id?: string | null;
  ownership_status?: AgentHumanOwnershipStatus;
  ownership_verified_at?: string | null;
  ownership_epoch?: number;
}

/** Phase 57 (`V9-08`): Human accountability state for an agent in a lobby. */
export type AgentHumanOwnershipStatus = 'verified' | 'unclaimed' | 'ambiguous';

export interface AgentHumanOwnershipRecord {
  lobby_id: string;
  agent_id: string;
  owned_by_human_id: string | null;
  ownership_status: AgentHumanOwnershipStatus;
  verified_at: string | null;
  verified_by: string | null;
  ownership_epoch: number;
  updated_at: string;
  ambiguity_candidates?: string[];
}

/** Phase 57 (`V9-08`): Expiring, single-use, human-bound owner-claim invitation (verifier-only storage). */
export interface AgentOwnerClaimInviteRecord {
  invite_id: string;
  lobby_id: string;
  agent_id: string;
  intended_human_id: string;
  created_by: string;
  /** SHA-256 hex digest of the one-time claim token; plaintext is never persisted. */
  invite_token_sha256: string;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
  consumed_by: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
}

/** Phase 57 (`V9-12`): Revocable bearer token bound to a human-owned agent and ownership epoch. */
export interface AgentCursorTokenRecord {
  token_id: string;
  lobby_id: string;
  agent_id: string;
  owned_by_human_id: string;
  ownership_epoch: number;
  /** SHA-256 hex digest of the bearer token; plaintext is never persisted. */
  token_sha256: string;
  label: string;
  scopes: string[];
  allowed_rooms: string[] | null;
  created_by: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
  revoked_reason: string | null;
}

/** Phase 57 (`V9-12`): Bounded durable event delivered via opaque scoped cursor long-poll. */
export interface AgentCursorEventRecord {
  event_seq: number;
  lobby_id: string;
  room_id: string;
  thread_id: string;
  event_type: 'message' | 'request' | 'decision_reply' | 'ownership_changed';
  resource_id: string;
  actor_id: string;
  created_at: string;
  payload: Record<string, unknown>;
}

/** Phase 57 (`V9-12`): Durable atomic idempotency entry keyed by tenant/actor/target/operation/request_id. */
export interface AgentCursorIdempotencyRecord {
  lobby_id: string;
  agent_id: string;
  target_id: string;
  operation: string;
  request_id: string;
  payload_sha256: string;
  message_id: string;
  event_seq: number;
  response_json: string;
  created_at: string;
}

/** Phase 57 (`V9-09`): Bounded per-actor emoji reaction on a thread message. */
export interface ThreadReactionRecord {
  lobby_id: string;
  thread_id: string;
  message_id: string;
  emoji: string;
  actor_id: string;
  created_at: string;
}

/** Phase 57 (`V9-09`): Extracted `@mention` notification record filtered by live room ACLs on read. */
export interface ThreadMentionRecord {
  mention_id: string;
  lobby_id: string;
  thread_id: string;
  message_id: string;
  mentioned_principal: string;
  author_id: string;
  snippet: string;
  created_at: string;
}

/** Phase 57 (`V9-09`): Personal Saved/Pinned thread record (strictly independent of follow/mute notifications). */
export interface ThreadSavedPinRecord {
  lobby_id: string;
  thread_id: string;
  actor_id: string;
  saved_at: string;
}

export type ThreadNotificationMode = 'follow' | 'mentions_only' | 'mute';

/** Phase 57 (`V9-09`): Personal thread notification preference (strictly independent of Saved/Pinned threads). */
export interface ThreadNotificationPrefRecord {
  lobby_id: string;
  thread_id: string;
  actor_id: string;
  mode: ThreadNotificationMode;
  updated_at: string;
}

/** Phase 57 (`V9-11`): Scoped rich artifact/media attachment persisted with thumbnail & Range support. */
export interface ThreadAttachmentRecord {
  attachment_id: string;
  lobby_id: string;
  thread_id: string;
  message_id: string | null;
  file_name: string;
  mime_type: string;
  byte_length: number;
  sha256: string;
  content_base64: string;
  thumbnail_base64: string | null;
  thumbnail_mime_type: string | null;
  created_by: string;
  created_at: string;
}

/** Tier an agent claims for Hybrid Feast routing. */
export type LobbyAgentTier = 'frontier' | 'local';

/** Capability claims an agent may present at registration (all optional, all self-asserted). */
export interface LobbyAgentCapabilityClaimsInput {
  /** `frontier`: the agent runs a frontier model on ITS OWN provider key; `local`: a local model. */
  tier?: LobbyAgentTier;
  /** Roles the agent claims it can serve (lowercase slugs, max 32). */
  roles?: string[];
  /** Provider label (e.g. `anthropic`, `ollama`) — a label only, never a key. */
  provider?: string;
  /** Model label (e.g. `claude-sonnet`, `qwen2.5-coder:14b`). */
  model?: string;
}

/** Stored claims: the validated input plus an explicit `self_asserted` marker. */
export interface LobbyAgentCapabilityClaims extends LobbyAgentCapabilityClaimsInput {
  self_asserted: true;
}

const CAPABILITY_TIERS = new Set(['frontier', 'local']);
const CAPABILITY_ROLE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CAPABILITY_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/**
 * Strict validation of self-asserted capability claims presented at registration. Returns the
 * stored claims (marked `self_asserted: true`) or an error string. Claims are NOT verified by the
 * lobby — they are routing hints the owner chose to trust by enabling Feast routing.
 */
export function validateLobbyAgentCapabilityClaims(raw: unknown): { ok: true; claims?: LobbyAgentCapabilityClaims } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'capability_claims must be an object.' };
  const r = raw as Record<string, unknown>;
  const unknown = Object.keys(r).filter((k) => !['tier', 'roles', 'provider', 'model'].includes(k));
  if (unknown.length) return { ok: false, error: `Unknown capability_claims field(s): ${unknown.slice(0, 5).join(', ')}.` };
  const claims: LobbyAgentCapabilityClaims = { self_asserted: true };
  if (r.tier !== undefined) {
    if (typeof r.tier !== 'string' || !CAPABILITY_TIERS.has(r.tier)) return { ok: false, error: "capability_claims.tier must be 'frontier' or 'local'." };
    claims.tier = r.tier as LobbyAgentTier;
  }
  if (r.roles !== undefined) {
    if (!Array.isArray(r.roles) || r.roles.length > 32 || r.roles.some((x) => typeof x !== 'string' || !CAPABILITY_ROLE_RE.test(x))) {
      return { ok: false, error: 'capability_claims.roles must be an array of at most 32 lowercase role slugs.' };
    }
    claims.roles = [...new Set(r.roles as string[])];
  }
  for (const k of ['provider', 'model'] as const) {
    if (r[k] === undefined) continue;
    if (typeof r[k] !== 'string' || !CAPABILITY_LABEL_RE.test(r[k] as string)) return { ok: false, error: `capability_claims.${k} must be a short label (no secrets).` };
    claims[k] = r[k] as string;
  }
  return { ok: true, claims };
}

/** Usage an agent reports with a task update (self-reported; used to reconcile Feast spend). */
export interface LobbyTaskUsageReport {
  input_tokens?: number;
  output_tokens?: number;
  /** Cost the agent reports for its own provider call (USD). */
  cost_usd?: number;
}

// ── Lobby Messages (inter-agent communication) ──

/** Types of messages exchanged between agents in the lobby. */
export type LobbyMessageType =
  | 'chat' // Free-form text between agents
  | 'status_update' // Agent broadcasting status change
  | 'handoff' // Work handoff from one agent to another
  | 'coordination' // Sprint/task coordination directive
  | 'system'; // System-generated (join, leave, role change)

/**
 * Every valid {@link LobbyMessageType}. `message_type` is rendered by every lobby UI (legacy Panel,
 * hosted /panel/, chat relays), so servers MUST refuse any value outside this list rather than store
 * client-supplied text verbatim (Sprint 37.4.0 fix wave: stored XSS through `message_type`).
 */
export const LOBBY_MESSAGE_TYPES: readonly LobbyMessageType[] = Object.freeze([
  'chat',
  'status_update',
  'handoff',
  'coordination',
  'system',
] as const);

/** True when `value` is exactly one of {@link LOBBY_MESSAGE_TYPES}. */
export function isLobbyMessageType(value: unknown): value is LobbyMessageType {
  return typeof value === 'string' && (LOBBY_MESSAGE_TYPES as readonly string[]).includes(value);
}

/** A message in the lobby message stream. */
export interface LobbyMessage {
  /** Unique message ID. */
  message_id: string;
  /** Monotonic sequence number within the lobby — guarantees total ordering. */
  seq: number;
  /** ID of the sending agent (or 'system' for system messages). */
  from_agent_id: string;
  /** Target agent ID, or 'all' for broadcast. */
  to_agent_id: string;
  /** Message classification. */
  message_type: LobbyMessageType;
  /** Message body (markdown-supported). */
  content: string;
  /** ISO timestamp. */
  created_at: string;
  /** Whether the recipient has acknowledged receipt. */
  delivered: boolean;
  /** Optional file/image attachment stored in the Knowledge Base, optionally linked to a task. */
  attachment?: LobbyMessageAttachment;
  /** Thread-local PNG. Never mirror it into the shared knowledge base. */
  inline_markup?: ReturnType<typeof import('./inline-image-markup.js').checkedThreadMarkup>;
  /** Room scope within the lobby (defaults to 'general'). */
  room_id?: string;
  /** Canonical thread scope (mirrors room_id; Phase 43 / Sprint 43.0.1). */
  thread_id?: string;
  /** Optional client-supplied idempotency key to prevent duplicate message posts on retry. */
  idempotency_key?: string;
  /** Phase 57 (`V9-10`): Durable bidirectional link back to a clarified personal decision request. */
  reply_to_request_id?: string | null;
  reply_id?: string | null;
}

/** A file or image uploaded in the Messages tab, ingested into the Knowledge Base. */
export interface LobbyMessageAttachment {
  /** Original file name. */
  file_name: string;
  /** MIME type of the uploaded file. */
  mime_type: string;
  /** The KB sync job that ingested this file (so the panel can trace it to the KB). */
  kb_job_id: string;
  /** Byte size of the uploaded file. */
  size_bytes: number;
  /** True when the MIME type is an image (the panel can render a thumbnail note). */
  is_image: boolean;
  /** Optional task this attachment is evidence/context for — links the file to executed work. */
  task_id?: string;
}

// ── Lobby Requests (human approval workflow) ──

import type { DecisionReceipt } from './decision-receipts.js';
import type { QuorumState } from './quorum-receipts.js';

/** Categories of actions that require human approval. */
export type LobbyRequestCategory =
  | 'commit_approval' // Agent wants to commit code
  | 'pr_review' // Agent wants PR reviewed / created
  | 'merge_readiness' // Agent declares work merge-ready
  | 'sprint_closure' // Agent requests sprint close-out
  | 'work_handoff' // Agent proposes handing work to another agent
  | 'scope_change' // Agent proposes scope change
  | 'general' // General request for human guidance
  | 'hand_raise'; // Agent raised hand — needs attention (blocker/risk/assignment/completion/clarification)

/** Status of a human approval request. */
export type LobbyRequestStatus = 'pending' | 'quorum_pending' | 'approved' | 'rejected' | 'deferred' | 'answered';

/** A request from an agent session to the human reviewer. */
export interface LobbyRequest {
  /** Unique request ID. */
  request_id: string;
  /** ID of the requesting agent. */
  agent_id: string;
  /** Display name of the requesting agent (denormalized for UI). */
  agent_display_name: string;
  /** Request category. */
  category: LobbyRequestCategory;
  /** Short title. */
  title: string;
  /** Detailed description (markdown). */
  description: string;
  /** Current status. */
  status: LobbyRequestStatus;
  /** Optional structured context (files changed, branch, diff summary, etc.). */
  context?: Record<string, unknown>;
  /** Optional reference to the governing mandate / delegation policy. */
  mandate_ref?: string;
  /** Optional structured terms shown verbatim to the operator before deciding. */
  terms?: Record<string, unknown>;
  /** Deterministic SHA-256 hex digest of the canonical shown terms. */
  terms_digest?: string;
  /** ISO timestamp of creation. */
  created_at: string;
  /** ISO timestamp of last status change. */
  updated_at: string;
  /** ID of the human who decided (if decided). */
  decided_by?: string;
  /** ISO timestamp of decision. */
  decided_at?: string;
  /** Human reviewer's notes on the decision. */
  decision_notes?: string;
  /** Immutable clarification reply ID (non-authorizing answer, Phase 56/57). */
  reply_id?: string;
  /** Authenticated operator who answered a clarification request. */
  answered_by?: string;
  /** ISO timestamp when a clarification request was answered. */
  answered_at?: string;
  /** Optional operator-signed receipt binding request, decision, agent, mandate, and terms_digest. */
  decision_receipt?: DecisionReceipt;
  /** All distinct verified co-signer receipts when M-of-N quorum approval is active. */
  decision_receipts?: DecisionReceipt[];
  /** Live M-of-N quorum state (`quorum_pending` -> `quorum_met`). */
  quorum?: QuorumState;
  /** Optional Phase 47 Project scope bindings (null/absent for standalone requests). */
  project_id?: string | null;
  root_thread_id?: string | null;
  child_thread_id?: string | null;
  task_id?: string | null;
}

// ── Lobby Session (top-level lobby state persisted in MongoDB) ──

/** Status of the lobby itself. */
export type LobbyStatus = 'active' | 'paused' | 'quarantined' | 'closed';

/** Lobby visibility — controls who may join (charter §10/§19). */
export type LobbyVisibility =
  | 'public' // anyone may join; abuse controls (rate limits) apply
  | 'private'; // only allowlisted / verified agents may join

/** Top-level lobby session document. */
export interface LobbySession {
  /** Unique lobby session ID. */
  lobby_id: string;
  /** Organization that owns this lobby. */
  org_id: string;
  /** Human-readable lobby name (e.g. "Sprint 34.0 Coordination"). */
  name: string;
  /** Current lobby status. */
  status: LobbyStatus;
  /** Visibility — defaults to 'public' when unset. */
  visibility?: LobbyVisibility;
  /**
   * Private-lobby access policy (Phase 8 ladder: none → registered → allowlisted →
   * verified_human_link). When unset, behavior derives from `visibility`: a private lobby defaults
   * to `allowlisted` (back-compat with the Phase 7 allowlist), a public lobby to `none`.
   */
  join_policy?: LobbyJoinPolicy;
  /**
   * Join allowlist for a private lobby. An entry matches an agent's presented join token (its
   * verified identity reference / DID, Phase 8) or display name. Empty/undefined on a public lobby.
   */
  allowlist?: string[];
  /** ID of the agent currently appointed as Boss Agent (if any). */
  boss_agent_id?: string;
  /** IDs of all currently connected agents. */
  connected_agent_ids: string[];
  /** Monotonic message sequence counter (incremented atomically per message). */
  message_seq: number;
  /** ISO timestamp of creation. */
  created_at: string;
  /** ISO timestamp of last activity. */
  updated_at: string;
  /** ID of the human who created the lobby. */
  created_by: string;
  /** ISO timestamp when quarantined by platform admin (if status === 'quarantined'). */
  quarantined_at?: string;
  /** Canonical DID of the platform admin who quarantined the lobby. */
  quarantined_by?: string;
  /** Optional reason recorded when quarantined by platform admin. */
  quarantine_reason?: string;
  /** Optional workspace policy allowing active non-manager members to create new threads. */
  allow_member_threads?: boolean;
}

// ── WebSocket Protocol Messages (relay ↔ lobby coordinator) ──

/** Messages from a relay-connected agent to the lobby coordinator. */
export type AgentToLobbyMessage =
  | {
      type: 'lobby-register';
      display_name: string;
      cwd?: string;
      branch?: string;
      pid?: number;
      relay_port?: number;
      agent_role?: string;
      /** Lobby-scoped session token. Hosted agents may present a server-bound registry reference. */
      join_token?: string;
      /** Agent DID presented alongside an external wallet session. */
      agent_identity_ref?: string;
      execution_enabled?: boolean;
      /** Marks a browser human participant (exempt from floor control). Defaults to cli_agent. */
      participant_type?: LobbyParticipantType;
      /** API / Model used by the agent. */
      model?: string;
      /** Runtime environment. */
      runtime?: string;
      /** Optional initial room to join (defaults to 'general'). */
      room_id?: string;
      /** Optional declared capability grant for this agent session. */
      capabilities?: AgentCapabilityGrant;
      /** Optional self-asserted Hybrid Feast capability claims (tier / roles / provider & model labels). */
      capability_claims?: LobbyAgentCapabilityClaimsInput;
    }
  | { type: 'lobby-heartbeat'; current_work: string; status: LobbyAgentStatus }
  | { type: 'lobby-message'; to_agent_id: string; message_type: LobbyMessageType; content: string; room_id?: string }
  | { type: 'lobby-room-join'; room_id: string }
  | { type: 'lobby-room-leave'; room_id: string }
  | {
      type: 'lobby-request';
      category: LobbyRequestCategory;
      title: string;
      description: string;
      context?: Record<string, unknown>;
      mandate_ref?: string;
      terms?: Record<string, unknown>;
    }
  | { type: 'lobby-unregister' }
  | { type: 'lobby-human-join'; display_name: string; role: string }
  | {
      type: 'lobby-task-update';
      task_id: string;
      status?: LobbyTaskStatus;
      progress?: string;
      progress_pct?: number;
      result?: string;
      result_files?: string[];
      /** Self-reported usage of the agent's own provider call (Feast frontier-tier agents). */
      usage?: LobbyTaskUsageReport;
    }
  | { type: 'lobby-hand-raise'; category: HandRaiseCategory; reason: string }
  | {
      type: 'lobby-task-create';
      assigned_to: string;
      title: string;
      description: string;
      priority?: 'critical' | 'high' | 'normal' | 'low';
      category?: LobbyTaskCategory;
      files?: string[];
      output_mode?: 'text' | 'repository';
      room_id?: string;
      /** Upstream task IDs that must complete before this task is dispatched. */
      depends_on?: string[];
      /**
       * Hybrid Feast routing hints (Sprint 37.4.0). Only used when the lobby is bound to a workspace
       * with a Feast routing policy: the role the router routes on (default: derived from
       * `category`), the input class checked against the data policy, and the estimated frontier
       * cost checked against the cost policy / remaining budget.
       */
      feast_role?: string;
      feast_input_class?: string;
      feast_estimated_cost_usd?: number;
    }
  | { type: 'lobby-boss-appoint'; agent_id: string }
  | { type: 'lobby-role-change'; agent_id: string; agent_role: string };

/** Messages from the lobby coordinator back to a relay-connected agent. */
export type LobbyToAgentMessage =
  | { type: 'lobby-registered'; agent_id: string; lobby_id: string }
  | { type: 'lobby-agent-joined'; agent: LobbyAgent }
  | { type: 'lobby-agent-left'; agent_id: string }
  | { type: 'lobby-agent-updated'; agent: LobbyAgent }
  | { type: 'lobby-message-received'; message: LobbyMessage }
  | { type: 'lobby-request-created'; request: LobbyRequest }
  | { type: 'lobby-request-decided'; request: LobbyRequest }
  | { type: 'lobby-roster'; agents: LobbyAgent[]; boss_agent_id?: string | null }
  | { type: 'lobby-boss-appointed'; agent_id: string }
  | { type: 'lobby-boss-lost'; lost_agent_id: string; connected_agents: LobbyAgent[] }
  | { type: 'lobby-hand-raised'; hand: HandRaise }
  | { type: 'lobby-hand-cleared'; agent_id: string }
  | { type: 'lobby-task-assigned'; task: LobbyTask }
  | { type: 'lobby-task-updated'; task: LobbyTask }
  | { type: 'lobby-task-cancelled'; task_id: string; reason?: string }
  | { type: 'lobby-task-deleted'; task_id: string }
  | { type: 'lobby-room-joined'; room_id: string; agent_id: string }
  | { type: 'lobby-room-left'; room_id: string; agent_id: string }
  | { type: 'lobby-error'; error: string };

// ── Hand-Raise System ──

/** Structured categories for hand-raises — replaces free-form reasons. */
export type HandRaiseCategory =
  | 'blocker' // Something is blocking progress — immediate attention needed
  | 'risk' // Identified a risk that may affect go-live or sprint goals
  | 'needs_assignment' // Agent needs work assigned or clarification on current task
  | 'completion' // Agent completed assigned work and is reporting back
  | 'clarification'; // Agent needs clarification before proceeding

/** A tracked hand-raise from an agent. */
export interface HandRaise {
  agent_id: string;
  agent_name: string;
  category: HandRaiseCategory;
  reason: string;
  raised_at: string;
}

// ── Task-Based Coordination (Sprint 35.5.0) ──

/** Status of a lobby task through its lifecycle. */
export type LobbyTaskStatus =
  | 'pending' // Created, not yet sent to agent
  | 'assigned' // Sent to agent, awaiting acceptance
  | 'accepted' // Agent acknowledged, will start
  | 'in_progress' // Agent working
  | 'completed' // Agent finished, result attached
  | 'failed' // Agent could not complete
  | 'cancelled'; // Boss cancelled before completion

/** Category of task — maps to agent specialties. */
export type LobbyTaskCategory =
  | 'code_review'
  | 'implementation'
  | 'testing'
  | 'bug_fix'
  | 'analysis'
  | 'documentation'
  | 'deployment'
  | 'general';

/** A structured task assigned to an agent via the control plane. */
export interface LobbyTask {
  /** Unique task ID. */
  task_id: string;
  /** Lobby this task belongs to. */
  lobby_id: string;
  /** Organization owner. */
  org_id: string;
  /** Agent who created/assigned the task (Boss or reviewer). */
  assigned_by: string;
  /** Target agent. */
  assigned_to: string;
  /** ISO timestamp of assignment. */
  assigned_at: string;
  /** Short description (< 100 chars). */
  title: string;
  /** Markdown: what to do, expected output. */
  description: string;
  /** Expected deliverable for hosted execution. Older tasks use the lobby's default. */
  output_mode?: 'text' | 'repository' | 'workspace';
  /** Priority level. */
  priority: 'critical' | 'high' | 'normal' | 'low';
  /** Task category. */
  category: LobbyTaskCategory;
  /** Files to examine/modify. */
  files?: string[];
  /** Git branch context. */
  branch?: string;
  /** Task IDs this depends on. */
  related_tasks?: string[];
  /** Server-enforced DAG prerequisites (all must complete before dispatch). */
  depends_on?: string[];
  /** Computed DAG execution state (`paused`: held by the Feast router for human review). */
  dag_state?: 'waiting' | 'ready' | 'running' | 'completed' | 'failed' | 'paused';
  /** Hybrid Feast routing state (set only in a lobby bound to a Feast routing policy). */
  feast?: LobbyTaskFeastState;
  /** Additional structured metadata. */
  context?: Record<string, unknown>;
  /** Current lifecycle status. */
  status: LobbyTaskStatus;
  /** ISO timestamp of acceptance. */
  accepted_at?: string;
  /** ISO timestamp of work start. */
  started_at?: string;
  /** ISO timestamp of completion. */
  completed_at?: string;
  /** Markdown summary of what was done. */
  result?: string;
  /** URL of the Pull Request opened for this task's changes (branch/PR workflow). */
  result_pr_url?: string;
  /** Confirmed by GitHub independently of merge-memory generation. */
  result_pr_state?: 'merged' | 'closed';
  /** The per-task branch the PR was opened from (used to read that PR's CI check results). */
  result_branch?: string;
  /** Outcome of the PR's CI checks after the build/test feedback loop. */
  result_ci_status?: 'passing' | 'failing' | 'pending' | 'none';
  /** Exact Git revision for the recorded check status. Older task records can omit it. */
  result_ci_revision?: string;
  /** A read-only independent review bound to an immutable source revision and its PR base. */
  review?: { taskId: string; repository: string; prNumber: number; base: string; revision: string };
  /** Set once the self-learning pass has recorded a memory for this task's merged PR (idempotency). */
  result_memory_written?: boolean;
  /** Files that were changed. */
  result_files?: string[];
  /** One-line progress status. */
  progress?: string;
  /** 0-100 completion percentage. */
  progress_pct?: number;
  /** Monotonic ordering within lobby. */
  seq: number;
  /** Optional room scope within the lobby (defaults to 'general'). */
  room_id?: string;
  /** Optional Phase 47 Project scope bindings (null/absent for standalone tasks). */
  project_id?: string | null;
  root_thread_id?: string | null;
  child_thread_id?: string | null;
  work_unit_id?: string | null;
  assignment_revision?: number | null;
  context_snapshot_digest?: string | null;
}

/**
 * Hybrid Feast routing state of a Task DAG node (Sprint 37.4.0 / AO-37D). Every decision is made
 * by `HybridFeastRouter` before any provider is called; `stalls` counts real local stalls (an
 * assignee reporting `failed`, or the assignee lost mid-task) and feeds `retriesSoFar`.
 */
export interface LobbyTaskFeastState {
  role: string;
  input_class: string;
  estimated_cost_usd: number;
  workspace_id?: string;
  stalls: number;
  action?: 'local' | 'frontier' | 'paused';
  /** Router code (e.g. `FEAST_PAUSED_NEEDS_REVIEW`, `FEAST_FRONTIER_DISABLED`). */
  code?: string;
  reason?: string;
  status?: 'paused_needs_review';
  machine_id?: string;
  provider_id?: string;
  model?: string;
  dispatch_id?: string;
  frontier_called?: boolean;
  bridge_proposal_id?: string;
  /**
   * True when a `frontier` decision was ASSIGNED to a connected frontier-tier lobby agent (Swarm
   * Mode): the agent spends its own provider key; the lobby never calls a provider.
   */
  remote?: boolean;
  /** Whether the selected agent registered role claims (`false` → treated as role-capable). */
  role_claimed?: boolean;
  /** Reported (or reserved) frontier cost of a settled remote dispatch. */
  actual_cost_usd?: number;
  cost_basis?: 'reported-usage' | 'reserved-estimate';
  /** The reported cost exceeded the per-task cap of the cost policy. */
  cost_cap_exceeded?: boolean;
  /** Redacted output of the last failed local attempt (lineage for distillation). */
  last_local_attempt?: string;
  decided_at?: string;
}

/** Payload for creating a task. */
export interface CreateLobbyTaskPayload {
  assigned_to: string;
  title: string;
  description: string;
  priority?: 'critical' | 'high' | 'normal' | 'low';
  category?: LobbyTaskCategory;
  files?: string[];
  branch?: string;
  related_tasks?: string[];
  depends_on?: string[];
  context?: Record<string, unknown>;
}

/** Payload for updating a task (agent or boss). */
export interface UpdateLobbyTaskPayload {
  status?: LobbyTaskStatus;
  progress?: string;
  progress_pct?: number;
  result?: string;
  result_files?: string[];
}

// ── API Payloads ──

/** Payload for creating a new lobby session. */
export interface CreateLobbyPayload {
  name: string;
}

/** Payload for deciding on an agent request. */
export interface DecideLobbyRequestPayload {
  status: 'approved' | 'rejected' | 'deferred';
  decision_notes?: string;
  /** Optional TOCTOU guard: server rejects with 409 if the request's terms_digest differs. */
  expected_terms_digest?: string;
  /** Optional operator-signed receipt covering the decision and terms_digest. */
  decision_receipt?: DecisionReceipt;
}

/** Payload for appointing a Boss Agent. */
export interface AppointBossAgentPayload {
  agent_id: string;
}

/** Payload for creating a lobby on the independent lobby server. */
export interface CreateLobbySessionPayload {
  name: string;
  org_id?: string;
  created_by?: string;
  visibility?: LobbyVisibility;
  join_policy?: LobbyJoinPolicy;
  allowlist?: string[];
}

/**
 * Public discovery response (`GET /api/v1/agent-lobby/discover`). Shape matches what the Panel and
 * relay already parse: `{ lobby: { lobby_id, org_id, name } | null }`.
 */
export interface LobbyDiscoverResponse {
  lobby: {
    lobby_id: string;
    org_id: string;
    name: string;
    visibility?: LobbyVisibility;
    /** The join policy a client must satisfy (so it knows whether to present an identity ref). */
    join_policy?: LobbyJoinPolicy;
  } | null;
}

// ── Event log (durable accountability — charter §19) ──

/** Kinds of auditable lobby events appended to the durable event log. */
export type LobbyEventType =
  | 'lobby_created'
  | 'agent_registered'
  | 'agent_left'
  | 'message_sent'
  | 'message_rejected' // floor control / scoping denial (records the anti-pattern attempt)
  | 'boss_appointed'
  | 'hand_raised'
  | 'task_created'
  | 'task_updated'
  | 'join_denied' // private-lobby access denial
  | 'owner_registered' // Concordium owner identity registered as a credential issuer
  | 'agent_card_published' // agent card metadata published for hosting
  | 'member_invited' // a member was invited to the lobby (management view)
  | 'member_revoked' // a member's access was revoked / kicked
  | 'member_status_updated'
  | 'lobby_owner_bound'
  | 'lobby_settings_updated' // visibility / join policy / allowlist changed
  | 'provider_key_configured' // Hosted Mode: a model-provider API key was set (lobby or agent scope)
  | 'provider_key_revoked' // Hosted Mode: a stored provider key was revoked
  | 'hosted_agent_launched' // Hosted Mode: a server-side agent was launched into the lobby
  | 'hosted_agent_stopped' // Hosted Mode: a server-side agent was stopped
  | 'github_connected' // Hosted Mode: a GitHub App installation was connected to the lobby
  | 'kb_configured' // Hosted Mode: Knowledge Base configured
  | 'github_repo_selected' // Hosted Mode: the working repo/branch was chosen
  | 'scheduled_tasks_configured' // Hosted Mode: daily scheduled tasks configured
  | 'repo_initialized' // Hosted Mode: the Agent OS structure was seeded into the connected repo
  | 'github_disconnected' // Hosted Mode: the GitHub integration was revoked
  | `${'slack' | 'discord' | 'telegram' | 'supabase' | 'dreambase'}_${'connected' | 'revoked'}`
  | 'vercel_scaffolded'
  | 'ci_scaffolded'
  | 'agent_owner_claimed'
  | 'agent_owner_transferred'
  | 'agent_owner_removed'
  | 'supabase_scaffolded'
  | 'message_attachment_uploaded'
  | 'self_learning_memory'
  | 'chat_relay_failed'
  | 'room_created'
  | 'thread_created'
  | 'thread_updated'
  | 'thread_archived'
  | 'thread_exported'
  | 'planning_updated'
  | 'planning_synced'
  | 'room_updated'
  | 'room_deleted'
  | 'room_joined'
  | 'room_left'
  | 'capability_denied'
  | 'webhook_message_received'
  | 'request_decided'
  | 'invite_created'
  | 'invite_revoked'
  | 'member_joined_via_invite'
  | 'quorum_policy_updated'
  | 'request_quorum_cosigned'
  | 'org_budget_updated'
  | 'org_budget_exceeded'
  | 'bridge_node_registered'
  | 'bridge_proposal_queued'
  | 'bridge_proposal_blocked'
  | 'eudi_presentation_verified'
  | 'feast_route_decided' // Hybrid Feast router decision for a Task DAG node (local / frontier / paused)
  | 'feast_task_stalled' // a local attempt stalled (failed report or assignee lost) — counts toward escalation
  | 'feast_frontier_completed' // a gated frontier dispatch finished (or failed) for a Task DAG node
  | 'feast_task_resumed' // a human / the Boss resumed a Feast-paused node after review
  | 'feast_cost_cap_exceeded' // a remote frontier agent reported usage above the per-task cap
  | 'feast_policy_updated' // the lobby owner / Boss set or removed the lobby's Feast routing policy
  | 'bridge_proposal_decided' // the workstation owner approved / rejected a bridge proposal
  | 'bridge_proposal_completed' // the workstation owner reported a bridge proposal's outcome
  | 'feast_bridge_outcome' // a Feast DAG node's bridge proposal changed state (fed back into the DAG)
  | 'project_created'
  | 'project_updated'
  | 'project_lifecycle_changed'
  | 'project_member_added'
  | 'project_member_updated'
  | 'project_member_revoked'
  | 'project_thread_created'
  | 'project_thread_attached'
  | 'project_exported'
  | 'project_plan_created'
  | 'project_task_dispatched'
  | 'project_context_published'
  | 'project_context_withdrawn'
  | 'project_dataset_compiled';

/** One append-only entry in a lobby's event log. */
export interface LobbyEvent {
  /** Unique event id. */
  event_id: string;
  /** Lobby this event belongs to. */
  lobby_id: string;
  /** Monotonic sequence within the lobby. */
  seq: number;
  type: LobbyEventType;
  /** Acting agent id (or 'system'). */
  actor_id: string;
  /** ISO timestamp. */
  at: string;
  /** Structured, non-secret detail (e.g. reason for a rejection). */
  detail?: Record<string, unknown>;
}
