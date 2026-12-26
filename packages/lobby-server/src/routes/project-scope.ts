// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 (WP-A3) — Unified Project Scope Resolver & 6-Role Authorization Matrix.
 *
 * Single authoritative authorization boundary enforced across REST routes, Thread routes,
 * WebSocket subscriptions/broadcasts, MCP tools, search, exports, tasks, and requests.
 *
 * Security invariants:
 * - Private by default even inside public Lobbies (unauthenticated Visitors, Guests, Invited,
 *   Revoked, and Expired actors see ZERO private project records, counts, tasks, or search hits).
 * - Live cross-check against LobbyMember status/expiry on every request (never trusting stale snapshots).
 * - Thread ACLs (`canActorAccessRoom`) narrow project access monotonically; a project member
 *   without private-thread ACL cannot read or mutate that thread.
 * - Mismatched `(lobby_id, project_id, thread_id?, task_id?, request_id?)` tuples always fail closed.
 */

import {
  normalizeLobbyThread,
  type LobbyRequest,
  type LobbyRoom,
  type LobbySession,
  type LobbyTask,
  type LobbyThread,
  type ProjectMember,
  type ProjectRecord,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import { canActorAccessRoom, type RoomAccessActor } from './room-access.js';

export type ProjectScopeAction = 'read' | 'write' | 'manage';

export interface ProjectScopeActor extends RoomAccessActor {
  /** Resolved live LobbyMember role string when present. */
  lobbyRole: string | null;
}

export interface ProjectScopeTuple {
  lobbyId: string;
  projectId: string;
  threadId?: string | null;
  taskId?: string | null;
  requestId?: string | null;
  agentId?: string | null;
  action: ProjectScopeAction;
}

export type ProjectScopeResolution =
  | {
      ok: true;
      lobby: LobbySession;
      project: ProjectRecord;
      actor: ProjectScopeActor;
      projectMember: ProjectMember | null;
      isProjectManager: boolean;
      redacted: boolean;
      thread?: LobbyThread;
      task?: LobbyTask;
      request?: LobbyRequest;
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
    };

export interface ProjectScopeResolverContext {
  store: LobbyStore;
  scopedLobby?: LobbySession;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
}

/** Resolves the actor's live 6-role Lobby status on every call (never trusting cached snapshots). */
export async function resolveLiveLobbyActor(
  ctx: ProjectScopeResolverContext,
  lobby: LobbySession,
): Promise<ProjectScopeActor> {
  if (ctx.isVerifiedPlatformAdminReq) {
    const id = ctx.verifiedAdminIdentity ?? ctx.sessionIdentity(lobby.lobby_id) ?? 'platform-admin';
    return {
      role: 'admin',
      memberRole: 'admin',
      lobbyRole: 'admin',
      identity: id,
      isManager: true,
      isMember: true,
    };
  }
  const identity = ctx.sessionIdentity(lobby.lobby_id);
  if (!identity) {
    return {
      role: 'visitor',
      memberRole: null,
      lobbyRole: null,
      identity: null,
      isManager: false,
      isMember: false,
    };
  }
  const member = await ctx.store.getMember(lobby.lobby_id, identity);
  const status = String(member?.status ?? '');
  if (status === 'revoked') {
    return { role: 'revoked', memberRole: member?.role ?? null, lobbyRole: member?.role ?? null, identity, isManager: false, isMember: false };
  }
  if (status === 'invited' || status === 'pending') {
    return { role: 'invited', memberRole: member?.role ?? null, lobbyRole: member?.role ?? null, identity, isManager: false, isMember: false };
  }
  if (member?.expires_at && Date.parse(member.expires_at) <= Date.now()) {
    return { role: 'expired', memberRole: member.role ?? null, lobbyRole: member.role ?? null, identity, isManager: false, isMember: false };
  }
  const mgr = await ctx.isLobbyManager(ctx.store, lobby.lobby_id, identity);
  if (mgr || (status === 'active' && member?.role === 'owner')) {
    return {
      role: 'owner',
      memberRole: member?.role ?? 'owner',
      lobbyRole: member?.role ?? 'owner',
      identity,
      isManager: true,
      isMember: true,
    };
  }
  const rawRole = String(member?.role ?? '');
  if (status === 'active' && !['viewer', 'guest', 'observer'].includes(rawRole)) {
    return {
      role: 'member',
      memberRole: rawRole || 'member',
      lobbyRole: rawRole || 'member',
      identity,
      isManager: false,
      isMember: true,
    };
  }
  return {
    role: 'guest',
    memberRole: rawRole || null,
    lobbyRole: rawRole || null,
    identity,
    isManager: false,
    isMember: false,
  };
}

export function isPublicReadOnlyActor(actor: ProjectScopeActor): boolean {
  return (
    actor.role === 'visitor' ||
    actor.role === 'guest' ||
    actor.role === 'invited' ||
    actor.role === 'revoked' ||
    actor.role === 'expired'
  );
}

/** Redacted public view for opt-in `visibility: 'public_redacted'` projects (zero private leaks). */
export function redactProjectForPublic(project: ProjectRecord): Record<string, unknown> {
  return {
    schemaVersion: project.schemaVersion,
    project_id: project.project_id,
    lobby_id: project.lobby_id,
    name: project.name,
    goal: project.goal,
    visibility: project.visibility,
    status: project.status,
    revision: project.revision,
    created_at: project.created_at,
    updated_at: project.updated_at,
    redacted: true,
  };
}

/** True if `actor` can see `project` in a listing (and whether it must be redacted). */
export function evaluateProjectVisibilityForActor(
  project: ProjectRecord,
  actor: ProjectScopeActor,
): { visible: boolean; redacted: boolean; projectMember: ProjectMember | null; isProjectManager: boolean } {
  // Revoked, invited, or expired Lobby members are immediately blocked from ALL projects (even public_redacted write/member status).
  if (actor.role === 'revoked' || actor.role === 'expired') {
    return { visible: false, redacted: false, projectMember: null, isProjectManager: false };
  }
  if (actor.isManager) {
    const pm = actor.identity ? project.members.find((m) => m.principalId === actor.identity) ?? null : null;
    return { visible: true, redacted: false, projectMember: pm, isProjectManager: true };
  }
  const pm = actor.identity ? project.members.find((m) => m.principalId === actor.identity) ?? null : null;
  if (pm && pm.status === 'revoked') {
    return { visible: false, redacted: false, projectMember: pm, isProjectManager: false };
  }
  if (actor.isMember && pm && pm.status === 'active') {
    return {
      visible: true,
      redacted: false,
      projectMember: pm,
      isProjectManager: pm.role === 'project_manager',
    };
  }
  // Opt-in public_redacted is visible read-only to visitors/guests/non-member lobby users ONLY when not revoked/expired.
  if (project.visibility === 'public_redacted' && actor.role !== 'invited') {
    return { visible: true, redacted: true, projectMember: null, isProjectManager: false };
  }
  return { visible: false, redacted: false, projectMember: null, isProjectManager: false };
}

/**
 * Authoritative Project Scope Resolver: validates Lobby membership, Project visibility/membership,
 * role permission (`read` | `write` | `manage`), and exact tuple ownership (`thread_id`, `task_id`,
 * `request_id`, `agent_id`).
 */
export async function resolveAndAuthorizeProjectScope(
  ctx: ProjectScopeResolverContext,
  tuple: ProjectScopeTuple,
): Promise<ProjectScopeResolution> {
  const lobby =
    ctx.scopedLobby?.lobby_id === tuple.lobbyId
      ? ctx.scopedLobby
      : await ctx.store.getLobby(tuple.lobbyId);
  if (!lobby) {
    return { ok: false, status: 404, code: 'LOBBY_NOT_FOUND', error: 'lobby not found' };
  }

  const actor = await resolveLiveLobbyActor(ctx, lobby);
  if (actor.role === 'revoked') {
    return { ok: false, status: 403, code: 'MEMBERSHIP_REVOKED', error: 'Lobby membership has been revoked.' };
  }
  if (actor.role === 'expired') {
    return { ok: false, status: 403, code: 'MEMBERSHIP_EXPIRED', error: 'Lobby membership has expired.' };
  }
  if (lobby.visibility === 'private' && !actor.isMember) {
    return {
      ok: false,
      status: actor.role === 'visitor' ? 401 : 403,
      code: actor.role === 'visitor' ? 'AUTH_REQUIRED' : 'ROLE_FORBIDDEN',
      error: actor.role === 'visitor' ? 'Authentication required.' : 'Private lobby membership required.',
    };
  }

  const project = await ctx.store.getProject(tuple.lobbyId, tuple.projectId);
  if (!project || project.lobby_id !== tuple.lobbyId) {
    return { ok: false, status: 404, code: 'PROJECT_NOT_FOUND', error: 'Project not found.' };
  }

  // Check explicit project member revocation before visibility fallback
  const existingMember = actor.identity ? project.members.find((m) => m.principalId === actor.identity) ?? null : null;
  if (!actor.isManager && existingMember?.status === 'revoked') {
    return { ok: false, status: 403, code: 'PROJECT_MEMBERSHIP_REVOKED', error: 'Project membership has been revoked.' };
  }

  const vis = evaluateProjectVisibilityForActor(project, actor);
  if (!vis.visible) {
    // Return uniform 404 for private projects (even for unauthenticated visitors) so private
    // project existence is never distinguishable from non-existence (no existence oracle!).
    if (project.visibility === 'private') {
      return { ok: false, status: 404, code: 'PROJECT_NOT_FOUND', error: 'Project not found.' };
    }
    if (actor.role === 'visitor') {
      return { ok: false, status: 401, code: 'AUTH_REQUIRED', error: 'Authentication required.' };
    }
    return {
      ok: false,
      status: 403,
      code: 'PROJECT_ACCESS_DENIED',
      error: 'Project access denied.',
    };
  }

  if (tuple.action === 'manage') {
    if (!vis.isProjectManager) {
      return {
        ok: false,
        status: 403,
        code: 'PROJECT_MANAGER_REQUIRED',
        error: 'Project manager, Lobby owner, or platform admin authority is required.',
      };
    }
  } else if (tuple.action === 'write') {
    if (vis.redacted) {
      return {
        ok: false,
        status: actor.role === 'visitor' ? 401 : 403,
        code: 'PROJECT_WRITE_FORBIDDEN',
        error: 'Active project contributor or manager membership is required for write operations.',
      };
    }
    if (!vis.isProjectManager && vis.projectMember?.role === 'viewer') {
      return {
        ok: false,
        status: 403,
        code: 'PROJECT_VIEWER_READ_ONLY',
        error: 'Project viewers hold read-only access.',
      };
    }
  }

  // Validate optional thread tuple ownership + Thread ACL narrowing
  let resolvedThread: LobbyThread | undefined;
  if (tuple.threadId) {
    const rawRoom = await ctx.store.getRoom(tuple.lobbyId, tuple.threadId);
    if (!rawRoom) {
      return { ok: false, status: 404, code: 'SCOPE_TUPLE_MISMATCH', error: 'Thread not found in project scope.' };
    }
    const thread = normalizeLobbyThread(rawRoom, lobby.visibility);
    if (thread.project_id !== project.project_id || thread.lobby_id !== tuple.lobbyId) {
      return {
        ok: false,
        status: 403,
        code: 'SCOPE_TUPLE_MISMATCH',
        error: `Thread "${tuple.threadId}" does not belong to project "${project.project_id}".`,
      };
    }
    if (vis.redacted) {
      // Public redacted project viewers never gain access to private project threads
      return {
        ok: false,
        status: actor.role === 'visitor' ? 401 : 403,
        code: 'PROJECT_THREAD_PRIVATE',
        error: 'Project threads are private to authorized project members.',
      };
    }
    if (!canActorAccessRoom(thread, actor)) {
      return {
        ok: false,
        status: 403,
        code: 'THREAD_ACL_DENIED',
        error: `Thread "${tuple.threadId}" ACL denies access for this actor.`,
      };
    }
    resolvedThread = thread;
  }

  // Validate optional task tuple ownership
  let resolvedTask: LobbyTask | undefined;
  if (tuple.taskId) {
    const task = await ctx.store.getTask(tuple.lobbyId, tuple.taskId);
    if (!task || task.lobby_id !== tuple.lobbyId || task.project_id !== project.project_id) {
      return {
        ok: false,
        status: 403,
        code: 'SCOPE_TUPLE_MISMATCH',
        error: `Task "${tuple.taskId}" does not belong to project "${project.project_id}".`,
      };
    }
    if (resolvedThread && task.child_thread_id && task.child_thread_id !== resolvedThread.thread_id && task.room_id !== resolvedThread.thread_id) {
      return {
        ok: false,
        status: 403,
        code: 'SCOPE_TUPLE_MISMATCH',
        error: `Task "${tuple.taskId}" is bound to a different thread than "${resolvedThread.thread_id}".`,
      };
    }
    if (vis.redacted) {
      return {
        ok: false,
        status: 403,
        code: 'PROJECT_TASK_PRIVATE',
        error: 'Project tasks are private to authorized project members.',
      };
    }
    // Enforce narrowed Thread ACL when task is attached to a child/room thread
    const taskRoomId = task.child_thread_id || task.room_id;
    if (taskRoomId && !resolvedThread) {
      const taskRoom = await ctx.store.getRoom(tuple.lobbyId, taskRoomId);
      if (taskRoom && !canActorAccessRoom(taskRoom, actor)) {
        return {
          ok: false,
          status: 403,
          code: 'THREAD_ACL_DENIED',
          error: `Thread "${taskRoomId}" ACL denies access to task "${tuple.taskId}".`,
        };
      }
    }
    resolvedTask = task;
  }

  // Validate optional request tuple ownership
  let resolvedRequest: LobbyRequest | undefined;
  if (tuple.requestId) {
    const reqItem = await ctx.store.getLobbyRequest(tuple.lobbyId, tuple.requestId);
    const reqLobbyId = typeof reqItem?.context?.lobby_id === 'string' && reqItem.context.lobby_id.trim()
      ? reqItem.context.lobby_id.trim()
      : null;
    if (!reqItem || reqLobbyId !== tuple.lobbyId || reqItem.project_id !== project.project_id) {
      return {
        ok: false,
        status: 403,
        code: 'SCOPE_TUPLE_MISMATCH',
        error: `Request "${tuple.requestId}" does not belong to project "${project.project_id}".`,
      };
    }
    if (vis.redacted) {
      return {
        ok: false,
        status: 403,
        code: 'PROJECT_REQUEST_PRIVATE',
        error: 'Project requests are private to authorized project members.',
      };
    }
    const reqRoomId =
      reqItem.child_thread_id ||
      (typeof reqItem.context?.room_id === 'string' ? reqItem.context.room_id : undefined);
    if (reqRoomId && !resolvedThread) {
      const reqRoom = await ctx.store.getRoom(tuple.lobbyId, reqRoomId);
      if (reqRoom && !canActorAccessRoom(reqRoom, actor)) {
        return {
          ok: false,
          status: 403,
          code: 'THREAD_ACL_DENIED',
          error: `Thread "${reqRoomId}" ACL denies access to request "${tuple.requestId}".`,
        };
      }
    }
    resolvedRequest = reqItem;
  }

  // Validate optional canonical agent roster membership
  if (tuple.agentId) {
    const canonical = tuple.agentId.trim();
    if (!project.selected_roster_ids.includes(canonical)) {
      return {
        ok: false,
        status: 403,
        code: 'AGENT_NOT_IN_PROJECT_ROSTER',
        error: `Agent "${canonical}" is not in project "${project.project_id}" selected_roster_ids.`,
      };
    }
  }

  return {
    ok: true,
    lobby,
    project,
    actor,
    projectMember: vis.projectMember,
    isProjectManager: vis.isProjectManager,
    redacted: vis.redacted,
    ...(resolvedThread ? { thread: resolvedThread } : {}),
    ...(resolvedTask ? { task: resolvedTask } : {}),
    ...(resolvedRequest ? { request: resolvedRequest } : {}),
  };
}

/**
 * Helper for thread/room/WS filters: verifies whether `actor` may read/receive events for a room
 * that may belong to a Project. Non-project rooms fall back to standard `canActorAccessRoom`.
 */
export async function canActorAccessRoomWithProjectScope(
  store: LobbyStore,
  lobbyId: string,
  room: LobbyRoom | undefined,
  actor: ProjectScopeActor,
): Promise<boolean> {
  if (!room) return true;
  if (room.project_id) {
    const project = await store.getProject(lobbyId, room.project_id);
    if (!project) return false;
    const vis = evaluateProjectVisibilityForActor(project, actor);
    if (!vis.visible || vis.redacted) return false;
    return canActorAccessRoom(room, actor);
  }
  return canActorAccessRoom(room, actor);
}

/** Same capability decisions as resolveAndAuthorizeProjectScope; lifecycle checks remain independent. */
export function projectPermissions(scope: {
  redacted: boolean;
  projectMember: ProjectMember | null;
  isProjectManager: boolean;
}) {
  return {
    can_manage: !scope.redacted && scope.isProjectManager,
    can_write: !scope.redacted && (scope.isProjectManager || scope.projectMember?.role !== 'viewer'),
  };
}

/** Project membership never broadens a child ACL. Resolve linked records before
 * computing totals, graph edges or readiness, including links carried only by the
 * restricted child (e.g. legacy tasks without a child_thread_id of their own). */
export async function projectWorkForActor(store: LobbyStore, scope: Extract<ProjectScopeResolution, { ok: true }>) {
  const { project_id: pid, lobby_id: lid } = scope.project;
  const [plan, operations, rooms, allTasks, allRequests] = await Promise.all([
    store.getProjectPlan(lid, pid), store.listProjectOutbox(lid, pid), store.listRooms(lid),
    store.listTasks(lid), store.listLobbyRequests(lid),
  ]);
  const threads = rooms.filter((r) => r.lobby_id === lid && r.project_id === pid)
    .map((r) => normalizeLobbyThread(r, scope.lobby.visibility));
  const tasks = allTasks.filter((t) => t.lobby_id === lid && t.project_id === pid);
  const requests = allRequests.filter((r) => r.project_id === pid && (!r.context?.lobby_id || r.context.lobby_id === lid));
  const outbox = operations.filter((op) => op.lobby_id === lid && op.project_id === pid);
  // Only a live Lobby owner or platform administrator has the room ACL override.
  if (scope.actor.isManager) return { threads, tasks, requests, outbox, plan };

  const byThread = new Map(threads.map((t) => [t.thread_id, t]));
  const permitted = (id: string): boolean => {
    let thread = byThread.get(id);
    const seen = new Set<string>();
    while (thread && canActorAccessRoom(thread, scope.actor) && !seen.has(thread.thread_id)) {
      if (thread.thread_id === scope.project.root_thread_id) return true;
      seen.add(thread.thread_id);
      thread = byThread.get(thread.parent_thread_id ?? scope.project.root_thread_id);
    }
    return false;
  };
  const visible = new Set(threads.filter((t) => permitted(t.thread_id)).map((t) => t.thread_id));
  const allowed = (...ids: unknown[]) => ids.every((id) => !id || (typeof id === 'string' && visible.has(id)));
  const readable = (item: LobbyTask | LobbyRequest) => allowed(
    scope.project.root_thread_id, item.root_thread_id, item.child_thread_id,
    'room_id' in item ? item.room_id : null, item.context?.room_id, item.context?.thread_id, item.context?.child_thread_id,
  );

  // Propagate denial through the task ↔ work unit ↔ operation bindings. Distinct
  // namespaces prevent a task ID from shadowing an unrelated work unit ID.
  const hidden = new Set<string>();
  const links = new Map<string, Set<string>>();
  const key = (kind: string, id: unknown) => typeof id === 'string' && id ? kind + ':' + id : '';
  const task = (id: unknown) => key('task', id);
  const unit = (id: unknown) => key('unit', id);
  const operation = (id: unknown) => key('operation', id);
  const bind = (read: boolean, ...values: string[]) => {
    const ids = values.filter(Boolean);
    for (const id of ids) {
      if (!read) hidden.add(id);
      if (!links.has(id)) links.set(id, new Set());
      for (const other of ids) links.get(id)!.add(other);
    }
  };
  for (const t of threads) bind(visible.has(t.thread_id), task(t.linked_task_id), unit(t.linked_work_unit_id));
  for (const t of tasks) bind(
    readable(t), task(t.task_id), task(t.context?.task_id), unit(t.work_unit_id),
    unit(t.context?.work_unit_id), operation(t.context?.operation_id),
  );
  for (const op of outbox) bind(visible.has(op.child_thread_id), task(op.task_id), unit(op.work_unit_id), operation(op.operation_id));
  for (const id of hidden) for (const next of links.get(id) ?? []) hidden.add(next);

  const visibleTasks = tasks.filter((t) => !hidden.has(task(t.task_id)));
  const taskIds = new Set(visibleTasks.map((t) => t.task_id));
  const visibleOps = outbox.filter((op) => !hidden.has(operation(op.operation_id)));
  const opIds = new Set(visibleOps.map((op) => op.operation_id));
  const visibleRequests = requests.filter((r) => readable(r)
    && [r.task_id, r.context?.task_id].every((id) => !id || (typeof id === 'string' && taskIds.has(id)))
    && (!r.context?.operation_id || opIds.has(String(r.context.operation_id)))
    && !hidden.has(unit(r.context?.work_unit_id)));
  const requestIds = new Set(visibleRequests.map((r) => r.request_id));
  const visibleUnits = (id: string) => !hidden.has(unit(id));

  return {
    threads: threads.filter((t) => visible.has(t.thread_id)).map((t) => ({
      ...t,
      linked_task_id: t.linked_task_id && taskIds.has(t.linked_task_id) ? t.linked_task_id : null,
      linked_work_unit_id: t.linked_work_unit_id && visibleUnits(t.linked_work_unit_id) ? t.linked_work_unit_id : null,
    })),
    tasks: visibleTasks.map((t) => ({
      ...t,
      depends_on: t.depends_on?.filter((id) => taskIds.has(id)),
      related_tasks: t.related_tasks?.filter((id) => taskIds.has(id)),
      review: t.review && taskIds.has(t.review.taskId) ? t.review : undefined,
    })),
    requests: visibleRequests,
    outbox: visibleOps.map((op) => ({
      ...op,
      context_refs: undefined,
      depends_on: op.depends_on.filter(visibleUnits),
      dependency_digests: Object.fromEntries(Object.entries(op.dependency_digests).filter(([id]) => visibleUnits(id))),
      blocked_by_request_id: op.blocked_by_request_id && requestIds.has(op.blocked_by_request_id) ? op.blocked_by_request_id : null,
      blocked_reason: op.blocked_reason?.startsWith('file_lease_busy:') ? 'file_lease_busy' : op.blocked_reason,
    })),
    plan: plan && {
      ...plan,
      nodes: plan.nodes.filter((node) => visibleUnits(node.work_unit_id))
        .map((node) => ({ ...node, depends_on: (node.depends_on ?? []).filter(visibleUnits) })),
    },
  };
}
