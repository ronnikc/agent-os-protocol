// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 (WP-A) — Hosted Lobby Project HTTP Routes.
 *
 * Exposes canonical `/api/v1/agent-lobby/lobbies/:lobbyId/projects*` endpoints enforcing:
 * - Unified `resolveAndAuthorizeProjectScope` (6-role live RBAC, private-by-default, zero public leaks)
 * - Atomic Project + Root Thread creation with idempotency keys & secret-free validation
 * - CAS revision fencing (`409 PROJECT_CONFLICT_CAS`), lifecycle transitions (`pause|resume|complete|archive`)
 * - Member management with live Lobby membership checks & immediate revocation callbacks
 * - Validated child Thread creation (same project, non-archived parent, depth <= 2, cycle-free, roster check, Boss check)
 * - Two-step authorized standalone Thread migration (`attach-thread/preview` -> `attach-thread`, refusing `#general`)
 * - Bounded cursor pagination (`?limit=all` refused `400 BOUNDED_PAGINATION_REQUIRED`) & Owner/Manager bounded export
 */

import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  assertNoSecretMaterial,
  clampProjectConcurrencyLimits,
  DEFAULT_ROOM_ID,
  evaluateProjectCompletionReadiness,
  isProjectMemberRole,
  isProjectStatus,
  isProjectVisibility,
  isThreadBossMode,
  normalizeLobbyThread,
  PROJECT_HARD_MAX_CHILD_DEPTH,
  resolveProjectEffectiveBoss,
  validateProjectRepositoryScope,
  type LobbyEventType,
  type LobbySession,
  type LobbyThread,
  type ProjectMember,
  type ProjectRecord,
  type ProjectStatus,
  type ProjectVisibility,
  type ThreadBossMode,
  type ThreadTeamPresetProvenance,
} from '@agent-os-protocol/protocol-core';
import { ProjectStoreError, type LobbyStore } from '../store.js';
import { canActorAccessRoom } from './room-access.js';
import {
  evaluateProjectVisibilityForActor,
  projectPermissions,
  projectWorkForActor,
  redactProjectForPublic,
  resolveAndAuthorizeProjectScope,
  resolveLiveLobbyActor,
} from './project-scope.js';
import {
  EXPORT_DEFAULT_LIMIT,
  EXPORT_MAX_LIMIT,
  parseBoundedLimit,
  THREAD_LIST_DEFAULT_LIMIT,
  THREAD_LIST_MAX_LIMIT,
} from './thread-routes.js';

const PROJECT_LIST_DEFAULT_LIMIT = 50;
const PROJECT_LIST_MAX_LIMIT = 100;
const PROJECT_EXPORT_RATE_LIMIT_MAX_PAGES = 20;
const PROJECT_EXPORT_RATE_LIMIT_WINDOW_MS = 60_000;

export interface ProjectRouteDeps {
  path: string;
  url: URL;
  req: IncomingMessage;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
  recordEvent: (lobbyId: string, type: LobbyEventType, actorId: string, detail?: Record<string, unknown>) => Promise<void>;
  onProjectMemberRevoked?: (lobbyId: string, projectId: string, principalId: string) => Promise<void> | void;
  onProjectArchived?: (lobbyId: string, projectId: string) => Promise<void> | void;
  onProjectThreadAttached?: (lobbyId: string, projectId: string, threadId: string) => Promise<void> | void;
  exportRateLimiter: Map<string, number[]>;
}

function slugifyId(raw: string, fallback: string): string {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return s || fallback;
}

function handleProjectStoreError(err: unknown, json: (data: unknown, status?: number) => void): void {
  if (err instanceof ProjectStoreError) {
    json({ error: err.message, code: err.code }, err.status);
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.startsWith('SECRET_MATERIAL_FORBIDDEN:')) {
    json({ error: msg, code: 'SECRET_MATERIAL_FORBIDDEN' }, 400);
    return;
  }
  json({ error: msg, code: 'PROJECT_INTERNAL_ERROR' }, 500);
}

/** Checks that linking a thread under `parentThreadId` cannot introduce a cycle in the thread tree. */
function detectThreadCycle(
  roomsById: Map<string, LobbyThread>,
  candidateThreadId: string,
  parentThreadId: string,
): boolean {
  let cursor: string | null | undefined = parentThreadId;
  const visited = new Set<string>([candidateThreadId]);
  let hops = 0;
  while (cursor && hops < 16) {
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    cursor = roomsById.get(cursor)?.parent_thread_id;
    hops += 1;
  }
  return false;
}

function computeAttachPreviewDigest(payload: {
  lobbyId: string;
  projectId: string;
  threadId: string;
  projectRevision: number;
  threadRevision: number;
  targetParentThreadId: string;
}): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export async function handleProjectRoutes(deps: ProjectRouteDeps): Promise<boolean> {
  const { path, url, req, store, scopedLobby, json, readBody, recordEvent } = deps;

  const match = path.match(
    /^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/projects(?:\/([^/]+)(?:\/(lifecycle|members|threads|attach-thread|export)(?:\/([^/]+))?)?)?$/,
  );
  if (!match) return false;

  const lobbyId = decodeURIComponent(match[1]);
  const projectId = match[2] ? decodeURIComponent(match[2]) : undefined;
  const sub = match[3];
  const subId = match[4] ? decodeURIComponent(match[4]) : undefined;

  const scopeCtx = {
    store,
    scopedLobby,
    isVerifiedPlatformAdminReq: deps.isVerifiedPlatformAdminReq,
    verifiedAdminIdentity: deps.verifiedAdminIdentity,
    sessionIdentity: deps.sessionIdentity,
    isLobbyManager: deps.isLobbyManager,
  };

  // ── Collection routes: GET /projects & POST /projects ──
  if (!projectId) {
    const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
    if (!lobby) {
      json({ error: 'lobby not found', code: 'LOBBY_NOT_FOUND' }, 404);
      return true;
    }
    const actor = await resolveLiveLobbyActor(scopeCtx, lobby);
    if (actor.role === 'revoked') {
      json({ error: 'Lobby membership has been revoked.', code: 'MEMBERSHIP_REVOKED' }, 403);
      return true;
    }
    if (actor.role === 'expired') {
      json({ error: 'Lobby membership has expired.', code: 'MEMBERSHIP_EXPIRED' }, 403);
      return true;
    }
    if (lobby.visibility === 'private' && !actor.isMember) {
      json(
        {
          error: actor.role === 'visitor' ? 'Authentication required.' : 'Private lobby membership required.',
          code: actor.role === 'visitor' ? 'AUTH_REQUIRED' : 'ROLE_FORBIDDEN',
        },
        actor.role === 'visitor' ? 401 : 403,
      );
      return true;
    }

    if (req.method === 'GET') {
      const limitCheck = parseBoundedLimit(url.searchParams.get('limit'), PROJECT_LIST_DEFAULT_LIMIT, PROJECT_LIST_MAX_LIMIT);
      if (!limitCheck.ok) {
        json({ error: limitCheck.error, code: limitCheck.code }, limitCheck.status);
        return true;
      }
      const rawOffset = url.searchParams.get('cursor') ?? url.searchParams.get('offset') ?? '0';
      const offset = /^\d+$/.test(rawOffset) ? Number.parseInt(rawOffset, 10) : 0;
      const statusFilter = url.searchParams.get('status')?.trim().toLowerCase() || '';
      const q = url.searchParams.get('q')?.trim().toLowerCase() || '';

      const allProjects = await store.listProjects(lobbyId);
      const visibleProjects: Array<{ project: ProjectRecord; redacted: boolean }> = [];
      for (const proj of allProjects) {
        const vis = evaluateProjectVisibilityForActor(proj, actor);
        if (!vis.visible) continue;
        if (statusFilter && statusFilter !== 'all' && isProjectStatus(statusFilter) && proj.status !== statusFilter) {
          continue;
        }
        if (q) {
          const hay = vis.redacted
            ? `${proj.name} ${proj.goal} ${proj.project_id}`.toLowerCase()
            : `${proj.name} ${proj.goal} ${proj.description ?? ''} ${proj.project_id}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        visibleProjects.push({ project: proj, redacted: vis.redacted });
      }

      const total = visibleProjects.length;
      const page = visibleProjects.slice(offset, offset + limitCheck.limit);
      const nextCursor = offset + page.length < total ? String(offset + page.length) : null;
      json({
        projects: page.map(({ project, redacted }) => redacted ? redactProjectForPublic(project) : ({
          ...project, permissions: projectPermissions(evaluateProjectVisibilityForActor(project, actor)),
        })),
        total,
        limit: limitCheck.limit,
        next_cursor: nextCursor,
      });
      return true;
    }

    if (req.method === 'POST') {
      if (!actor.isManager && !(actor.isMember && lobby.allow_member_threads)) {
        json(
          {
            error: actor.role === 'visitor' ? 'Authentication required.' : 'Lobby owner, admin, or authorized member permission required to create projects.',
            code: actor.role === 'visitor' ? 'AUTH_REQUIRED' : 'ROLE_FORBIDDEN',
          },
          actor.role === 'visitor' ? 401 : 403,
        );
        return true;
      }
      let body: Record<string, any>;
      try {
        body = await readBody(req);
      } catch (err) {
        json({ error: err instanceof Error ? err.message : 'Invalid JSON body', code: 'INVALID_BODY' }, 400);
        return true;
      }
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const goal = typeof body.goal === 'string' ? body.goal.trim() : '';
      if (!name || name.length > 160) {
        json({ error: 'Project name is required (1..160 chars).', code: 'INVALID_PROJECT_NAME' }, 400);
        return true;
      }
      if (!goal || goal.length > 2000) {
        json({ error: 'Project goal is required (1..2000 chars).', code: 'INVALID_PROJECT_GOAL' }, 400);
        return true;
      }

      try {
        assertNoSecretMaterial(body, 'project_create');
      } catch (err) {
        json({ error: err instanceof Error ? err.message : String(err), code: 'SECRET_MATERIAL_FORBIDDEN' }, 400);
        return true;
      }

      const requestedVis: ProjectVisibility = isProjectVisibility(body.visibility) ? body.visibility : 'private';
      if (requestedVis === 'public_redacted' && !actor.isManager) {
        json({ error: 'Only Lobby owners/admins may opt into public_redacted project visibility.', code: 'PROJECT_MANAGER_REQUIRED' }, 403);
        return true;
      }

      const repoCheck = validateProjectRepositoryScope(body.repository_scope);
      if (!repoCheck.ok) {
        json({ error: repoCheck.error, code: repoCheck.code }, 400);
        return true;
      }

      const selectedRosterIds = [
        ...new Set((Array.isArray(body.selected_roster_ids) ? body.selected_roster_ids : []).map((x: unknown) => String(x ?? '').trim()).filter(Boolean)),
      ];
      const bossAgentId = typeof body.boss_agent_id === 'string' && body.boss_agent_id.trim() ? body.boss_agent_id.trim() : null;
      if (bossAgentId && !selectedRosterIds.includes(bossAgentId)) {
        json({ error: `Project Boss "${bossAgentId}" must be in selected_roster_ids.`, code: 'PROJECT_BOSS_INELIGIBLE' }, 400);
        return true;
      }

      if (selectedRosterIds.length) {
        const roster = new Set((await store.roster(lobbyId)).map((agent) => agent.agent_id));
        if (selectedRosterIds.some((id) => !roster.has(id))) {
          json({ error: 'Choose registered agents from this workspace.', code: 'PROJECT_ROSTER_INELIGIBLE' }, 400);
          return true;
        }
      }

      const credentialProfileRefs = [
        ...new Set((Array.isArray(body.credential_profile_refs) ? body.credential_profile_refs : []).map((x: unknown) => String(x ?? '').trim()).filter(Boolean)),
      ];
      const now = new Date().toISOString();
      const newProjectId = `proj_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const rootThreadId = `proj-${newProjectId.slice(5, 13)}-root`;
      const ownerId = actor.identity || 'platform-admin';
      const idempotencyKey = typeof body.idempotency_key === 'string' && body.idempotency_key.trim() ? body.idempotency_key.trim() : undefined;

      const members: ProjectMember[] = [
        {
          principalId: ownerId,
          role: 'project_manager',
          lobbyRoleSnapshot: actor.lobbyRole ?? actor.role,
          addedAt: now,
          addedBy: ownerId,
          status: 'active',
        },
      ];
      if (Array.isArray(body.members)) {
        for (const rawM of body.members) {
          const pid = typeof rawM?.principalId === 'string' ? rawM.principalId.trim() : '';
          const mRole = rawM?.role;
          if (!pid || pid === ownerId || !isProjectMemberRole(mRole)) continue;
          const liveMember = await store.getMember(lobbyId, pid);
          if (!liveMember || liveMember.status !== 'active') {
            json({ error: `Principal "${pid}" is not an active member of lobby "${lobbyId}".`, code: 'LOBBY_MEMBERSHIP_REQUIRED' }, 400);
            return true;
          }
          members.push({
            principalId: pid,
            role: mRole,
            lobbyRoleSnapshot: liveMember.role,
            addedAt: now,
            addedBy: ownerId,
            status: 'active',
          });
        }
      }

      const project: ProjectRecord = {
        schemaVersion: 'phase47.project.v1',
        project_id: newProjectId,
        lobby_id: lobbyId,
        name,
        goal,
        ...(typeof body.description === 'string' && body.description.trim() ? { description: body.description.trim() } : {}),
        owner_id: ownerId,
        members,
        visibility: requestedVis,
        status: 'active',
        revision: 1,
        created_at: now,
        updated_at: now,
        archived_at: null,
        archived_by: null,
        governing_policy_ref:
          typeof body.governing_policy_ref === 'string' && body.governing_policy_ref.trim()
            ? body.governing_policy_ref.trim()
            : `workspace-policy:${lobbyId}`,
        repository_scope: repoCheck.scope,
        selected_roster_ids: selectedRosterIds,
        team_preset: (body.team_preset as ThreadTeamPresetProvenance | null | undefined) ?? null,
        boss_agent_id: bossAgentId,
        root_thread_id: rootThreadId,
        context_index_ref: `project:${newProjectId}`,
        limits: clampProjectConcurrencyLimits(body.limits),
        credential_profile_refs: credentialProfileRefs,
        schedule_constraints: {
          allowScheduledTasks: body.schedule_constraints?.allowScheduledTasks === true,
          ...(typeof body.schedule_constraints?.maxRunsPerHour === 'number'
            ? { maxRunsPerHour: Math.max(1, Math.min(60, Math.floor(body.schedule_constraints.maxRunsPerHour))) }
            : {}),
        },
      };

      const rootThread: LobbyThread = normalizeLobbyThread(
        {
          room_id: rootThreadId,
          thread_id: rootThreadId,
          lobby_id: lobbyId,
          name: `${name} — Root`,
          title: `${name} — Root`,
          goal,
          visibility: 'workspace',
          assigned_agents: selectedRosterIds,
          team_preset: project.team_preset ?? null,
          boss_mode: bossAgentId ? 'inherit' : 'none',
          boss_agent_id: null,
          status: 'active',
          revision: 1,
          created_at: now,
          updated_at: now,
          created_by: ownerId,
          project_id: newProjectId,
          parent_thread_id: null,
          thread_role: 'project_root',
          thread_depth: 0,
          provenance: { createdBy: ownerId, createdVia: 'human' },
        },
        lobby.visibility,
      );

      try {
        const created = await store.createProjectAtomic(project, rootThread, idempotencyKey);
        if (!created.replayed) {
          await recordEvent(lobbyId, 'project_created', ownerId, {
            project_id: created.project.project_id,
            root_thread_id: created.rootThread.thread_id,
            visibility: created.project.visibility,
          });
        }
        json(
          { project: created.project, root_thread: created.rootThread, replayed: created.replayed },
          created.replayed ? 200 : 201,
        );
      } catch (err) {
        handleProjectStoreError(err, json);
      }
      return true;
    }

    json({ error: 'method not allowed' }, 405);
    return true;
  }

  // ── Item route: GET /projects/:projectId & PATCH /projects/:projectId ──
  if (!sub) {
    if (req.method === 'GET') {
      const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'read' });
      if (!scope.ok) {
        json({ error: scope.error, code: scope.code }, scope.status);
        return true;
      }
      if (scope.redacted) {
        json({ project: redactProjectForPublic(scope.project) });
        return true;
      }
      const storedRoot = await store.getRoom(lobbyId, scope.project.root_thread_id);
      const root = storedRoot && normalizeLobbyThread(storedRoot, scope.lobby.visibility);
      const rootRoom = root && root.project_id === projectId && root.lobby_id === lobbyId && canActorAccessRoom(root, scope.actor)
        ? scope.actor.isManager ? root : { ...root, linked_task_id: null, linked_work_unit_id: null }
        : null;
      const bossResolution = resolveProjectEffectiveBoss(
        {
          boss_mode: rootRoom?.boss_mode ?? (scope.project.boss_agent_id ? 'inherit' : 'none'),
          boss_agent_id: rootRoom?.boss_agent_id ?? null,
          project_id: scope.project.project_id,
        },
        scope.project,
      );
      json({
        project: scope.project,
        permissions: projectPermissions(scope),
        root_thread: rootRoom ?? null,
        effective_boss: rootRoom ? bossResolution : null,
      });
      return true;
    }

    if (req.method === 'PATCH') {
      const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
      if (!scope.ok) {
        json({ error: scope.error, code: scope.code }, scope.status);
        return true;
      }
      if (scope.project.status === 'archived') {
        json({ error: `Project "${projectId}" is archived and read-only.`, code: 'PROJECT_ARCHIVED' }, 409);
        return true;
      }
      let body: Record<string, any>;
      try {
        body = await readBody(req);
      } catch (err) {
        json({ error: err instanceof Error ? err.message : 'Invalid JSON body', code: 'INVALID_BODY' }, 400);
        return true;
      }
      const expectedRevision = typeof body.expected_revision === 'number' && Number.isInteger(body.expected_revision) ? body.expected_revision : null;
      if (expectedRevision === null) {
        json({ error: 'expected_revision (integer) is required for CAS updates.', code: 'EXPECTED_REVISION_REQUIRED' }, 400);
        return true;
      }
      try {
        assertNoSecretMaterial(body, 'project_patch');
      } catch (err) {
        json({ error: err instanceof Error ? err.message : String(err), code: 'SECRET_MATERIAL_FORBIDDEN' }, 400);
        return true;
      }
      if (body.visibility !== undefined) {
        if (!isProjectVisibility(body.visibility)) {
          json({ error: 'Invalid project visibility.', code: 'INVALID_VISIBILITY' }, 400);
          return true;
        }
        if (body.visibility === 'public_redacted' && !scope.actor.isManager) {
          json({ error: 'Only Lobby owners/admins may set public_redacted visibility.', code: 'PROJECT_MANAGER_REQUIRED' }, 403);
          return true;
        }
      }
      let nextRepoScope = scope.project.repository_scope ?? null;
      if (body.repository_scope !== undefined) {
        const repoCheck = validateProjectRepositoryScope(body.repository_scope);
        if (!repoCheck.ok) {
          json({ error: repoCheck.error, code: repoCheck.code }, 400);
          return true;
        }
        nextRepoScope = repoCheck.scope;
      }
      const roster = Array.isArray(body.selected_roster_ids) || body.boss_agent_id
        ? new Set((await store.roster(lobbyId)).map((agent) => agent.agent_id))
        : null;

      try {
        const updated = await store.updateProjectCas(lobbyId, projectId, expectedRevision, (cur) => {
          if (cur.status === 'archived') {
            throw new ProjectStoreError('PROJECT_ARCHIVED', `Project "${projectId}" is archived.`, 409);
          }
          const nextRoster =
            Array.isArray(body.selected_roster_ids)
              ? [...new Set(body.selected_roster_ids.map((x: unknown) => String(x ?? '').trim()).filter(Boolean))]
              : cur.selected_roster_ids;
          const nextBoss =
            body.boss_agent_id !== undefined
              ? (typeof body.boss_agent_id === 'string' && body.boss_agent_id.trim() ? body.boss_agent_id.trim() : null)
              : cur.boss_agent_id ?? null;
          if (roster && nextRoster.some((id) => !roster.has(id))) {
            throw new ProjectStoreError('PROJECT_ROSTER_INELIGIBLE', 'Choose registered agents from this workspace.', 400);
          }
          if (nextBoss && !nextRoster.includes(nextBoss)) {
            throw new ProjectStoreError('PROJECT_BOSS_INELIGIBLE', `Project Boss "${nextBoss}" must be in selected_roster_ids.`, 400);
          }
          return {
            ...cur,
            ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name.trim() } : {}),
            ...(typeof body.goal === 'string' && body.goal.trim() ? { goal: body.goal.trim() } : {}),
            ...(body.description !== undefined ? { description: typeof body.description === 'string' && body.description.trim() ? body.description.trim() : undefined } : {}),
            ...(body.visibility !== undefined ? { visibility: body.visibility as ProjectVisibility } : {}),
            ...(typeof body.governing_policy_ref === 'string' && body.governing_policy_ref.trim()
              ? { governing_policy_ref: body.governing_policy_ref.trim() }
              : {}),
            repository_scope: nextRepoScope,
            selected_roster_ids: nextRoster,
            ...(body.team_preset !== undefined ? { team_preset: body.team_preset as ThreadTeamPresetProvenance | null } : {}),
            boss_agent_id: nextBoss,
            ...(body.limits ? { limits: clampProjectConcurrencyLimits(body.limits) } : {}),
            ...(Array.isArray(body.credential_profile_refs)
              ? { credential_profile_refs: [...new Set(body.credential_profile_refs.map((x: unknown) => String(x ?? '').trim()).filter(Boolean))] }
              : {}),
            ...(body.schedule_constraints !== undefined
              ? {
                  schedule_constraints: {
                    allowScheduledTasks: body.schedule_constraints?.allowScheduledTasks === true,
                    ...(typeof body.schedule_constraints?.maxRunsPerHour === 'number'
                      ? { maxRunsPerHour: Math.max(1, Math.min(60, Math.floor(body.schedule_constraints.maxRunsPerHour))) }
                      : {}),
                  },
                }
              : {}),
          };
        });
        await recordEvent(lobbyId, 'project_updated', scope.actor.identity ?? 'platform-admin', {
          project_id: projectId,
          revision: updated.revision,
        });
        json({ project: updated });
      } catch (err) {
        handleProjectStoreError(err, json);
      }
      return true;
    }

    json({ error: 'method not allowed' }, 405);
    return true;
  }

  // ── Lifecycle: POST /projects/:projectId/lifecycle ──
  if (sub === 'lifecycle' && !subId) {
    if (req.method !== 'POST') {
      json({ error: 'method not allowed' }, 405);
      return true;
    }
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
    if (!scope.ok) {
      json({ error: scope.error, code: scope.code }, scope.status);
      return true;
    }
    let body: Record<string, any>;
    try {
      body = await readBody(req);
    } catch (err) {
      json({ error: err instanceof Error ? err.message : 'Invalid JSON body', code: 'INVALID_BODY' }, 400);
      return true;
    }
    const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
    if (!['pause', 'resume', 'complete', 'archive'].includes(action)) {
      json({ error: 'Lifecycle action must be one of pause, resume, complete, archive.', code: 'INVALID_LIFECYCLE_ACTION' }, 400);
      return true;
    }
    const expectedRevision = typeof body.expected_revision === 'number' && Number.isInteger(body.expected_revision) ? body.expected_revision : null;
    if (expectedRevision === null) {
      json({ error: 'expected_revision is required.', code: 'EXPECTED_REVISION_REQUIRED' }, 400);
      return true;
    }
    const actorId = scope.actor.identity ?? 'platform-admin';
    // Phase 47 WP-B2: Strict Project Completion Gate before transitioning to 'completed' (including undispatched required plan nodes)
    if (action === 'complete') {
      const [outboxRecords, lobbyReqs, savedPlan] = await Promise.all([
        store.listProjectOutbox(lobbyId, projectId),
        store.listLobbyRequests(lobbyId),
        store.getProjectPlan(lobbyId, projectId),
      ]);
      const pendingProjectReqs = lobbyReqs
        .filter((r) => r.project_id === projectId && (r.status === 'pending' || r.status === 'quorum_pending' || r.status === 'deferred'))
        .map((r) => r.request_id);
      const readiness = evaluateProjectCompletionReadiness({
        outboxRecords,
        pendingRequestIds: pendingProjectReqs,
        planNodes: savedPlan?.nodes ?? null,
      });
      if (!readiness.ready) {
        // Never return project-wide blocker identifiers to actors subject to narrower child ACLs.
        if (!scope.actor.isManager) {
          json({ error: 'Project-wide completion checks have not passed.', code: 'PROJECT_COMPLETION_BLOCKED' }, 409);
          return true;
        }
        json(
          {
            error: readiness.reason ?? 'Project has unverified work units or unresolved requests.',
            code: 'PROJECT_COMPLETION_BLOCKED',
            blocking_work_units: readiness.blocking_work_units,
            blocking_requests: readiness.blocking_requests,
          },
          409,
        );
        return true;
      }
    }
    try {
      const updated = await store.updateProjectCas(lobbyId, projectId, expectedRevision, (cur) => {
        if (cur.status === 'archived' && action !== 'archive') {
          throw new ProjectStoreError('PROJECT_ARCHIVED', `Archived project "${projectId}" cannot transition via "${action}".`, 409);
        }
        const nextStatus: ProjectStatus =
          action === 'pause' ? 'paused' : action === 'resume' ? 'active' : action === 'complete' ? 'completed' : 'archived';
        const now = new Date().toISOString();
        return {
          ...cur,
          status: nextStatus,
          archived_at: nextStatus === 'archived' ? (cur.archived_at ?? now) : cur.archived_at ?? null,
          archived_by: nextStatus === 'archived' ? actorId : cur.archived_by ?? null,
        };
      });
      if (updated.status === 'archived') {
        const rooms = await store.listRooms(lobbyId);
        const now = new Date().toISOString();
        for (const r of rooms) {
          const t = normalizeLobbyThread(r, scope.lobby.visibility);
          if (t.project_id === projectId && t.status !== 'archived') {
            await store.upsertRoom({
              ...t,
              status: 'archived',
              archived_at: now,
              archived_by: actorId,
              revision: t.revision + 1,
              updated_at: now,
            });
          }
        }
        await deps.onProjectArchived?.(lobbyId, projectId);
      }
      await recordEvent(lobbyId, 'project_lifecycle_changed', actorId, {
        project_id: projectId,
        action,
        status: updated.status,
        revision: updated.revision,
      });
      json({ project: updated });
    } catch (err) {
      handleProjectStoreError(err, json);
    }
    return true;
  }

  // ── Members: GET/POST/PATCH/DELETE /projects/:projectId/members[/:principalId] ──
  if (sub === 'members') {
    if (req.method === 'GET' && !subId) {
      const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'read' });
      if (!scope.ok) {
        json({ error: scope.error, code: scope.code }, scope.status);
        return true;
      }
      if (scope.redacted) {
        json({ error: 'Project member rosters are private.', code: 'PROJECT_MEMBERS_PRIVATE' }, 403);
        return true;
      }
      json({ members: scope.project.members, revision: scope.project.revision });
      return true;
    }

    if ((req.method === 'POST' && !subId) || (req.method === 'PATCH' && subId)) {
      const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
      if (!scope.ok) {
        json({ error: scope.error, code: scope.code }, scope.status);
        return true;
      }
      if (scope.project.status === 'archived') {
        json({ error: `Project "${projectId}" is archived.`, code: 'PROJECT_ARCHIVED' }, 409);
        return true;
      }
      let body: Record<string, any>;
      try {
        body = await readBody(req);
      } catch (err) {
        json({ error: err instanceof Error ? err.message : 'Invalid JSON body', code: 'INVALID_BODY' }, 400);
        return true;
      }
      const principalId = subId || (typeof body.principalId === 'string' ? body.principalId.trim() : typeof body.principal_id === 'string' ? body.principal_id.trim() : '');
      const role = body.role;
      const expectedRevision = typeof body.expected_revision === 'number' && Number.isInteger(body.expected_revision) ? body.expected_revision : scope.project.revision;
      if (!principalId) {
        json({ error: 'principalId is required.', code: 'INVALID_MEMBER' }, 400);
        return true;
      }
      if (!isProjectMemberRole(role)) {
        json({ error: 'Valid project role (project_manager|contributor|reviewer|viewer) is required.', code: 'INVALID_ROLE' }, 400);
        return true;
      }
      if (principalId === scope.project.owner_id && role !== 'project_manager') {
        json({ error: 'Cannot demote the project owner below project_manager.', code: 'CANNOT_DEMOTE_OWNER' }, 400);
        return true;
      }
      const liveMember = await store.getMember(lobbyId, principalId);
      const isLobbyOwner = await deps.isLobbyManager(store, lobbyId, principalId);
      const liveActive = Boolean(
        liveMember &&
        liveMember.status === 'active' &&
        (!liveMember.expires_at || Date.parse(liveMember.expires_at) > Date.now()) &&
        !['viewer', 'guest', 'observer'].includes(String(liveMember.role ?? '')),
      );
      if (!isLobbyOwner && !liveActive) {
        json(
          {
            error: `Principal "${principalId}" must be an active, non-expired contributing member of lobby "${lobbyId}".`,
            code: 'LOBBY_MEMBERSHIP_REQUIRED',
          },
          400,
        );
        return true;
      }
      const actorId = scope.actor.identity ?? 'platform-admin';
      const now = new Date().toISOString();
      try {
        const updated = await store.updateProjectCas(lobbyId, projectId, expectedRevision, (cur) => {
          const rest = cur.members.filter((m) => m.principalId !== principalId);
          rest.push({
            principalId,
            role,
            lobbyRoleSnapshot: liveMember?.role ?? (isLobbyOwner ? 'owner' : 'member'),
            addedAt: now,
            addedBy: actorId,
            status: 'active',
            revokedAt: null,
            revokedBy: null,
          });
          return { ...cur, members: rest };
        });
        await recordEvent(lobbyId, req.method === 'POST' ? 'project_member_added' : 'project_member_updated', actorId, {
          project_id: projectId,
          principal_id: principalId,
          role,
        });
        json({ project: updated, members: updated.members }, req.method === 'POST' ? 201 : 200);
      } catch (err) {
        handleProjectStoreError(err, json);
      }
      return true;
    }

    if (req.method === 'DELETE' && subId) {
      const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
      if (!scope.ok) {
        json({ error: scope.error, code: scope.code }, scope.status);
        return true;
      }
      if (subId === scope.project.owner_id) {
        json({ error: 'Cannot revoke the project owner.', code: 'CANNOT_REVOKE_OWNER' }, 400);
        return true;
      }
      let expectedRevision = scope.project.revision;
      const revQuery = url.searchParams.get('expected_revision');
      if (revQuery && /^\d+$/.test(revQuery)) expectedRevision = Number.parseInt(revQuery, 10);
      const actorId = scope.actor.identity ?? 'platform-admin';
      const now = new Date().toISOString();
      try {
        const updated = await store.updateProjectCas(lobbyId, projectId, expectedRevision, (cur) => ({
          ...cur,
          members: cur.members.map((m) =>
            m.principalId === subId
              ? { ...m, status: 'revoked' as const, revokedAt: now, revokedBy: actorId }
              : m,
          ),
        }));
        await deps.onProjectMemberRevoked?.(lobbyId, projectId, subId);
        await recordEvent(lobbyId, 'project_member_revoked', actorId, {
          project_id: projectId,
          principal_id: subId,
        });
        json({ project: updated, members: updated.members });
      } catch (err) {
        handleProjectStoreError(err, json);
      }
      return true;
    }

    json({ error: 'method not allowed' }, 405);
    return true;
  }

  // ── Project Threads: GET/POST /projects/:projectId/threads ──
  if (sub === 'threads' && !subId) {
    if (req.method === 'GET') {
      const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'read' });
      if (!scope.ok) {
        json({ error: scope.error, code: scope.code }, scope.status);
        return true;
      }
      if (scope.redacted) {
        json({ error: 'Project threads are private to authorized project members.', code: 'PROJECT_THREAD_PRIVATE' }, 403);
        return true;
      }
      const limitCheck = parseBoundedLimit(url.searchParams.get('limit'), THREAD_LIST_DEFAULT_LIMIT, THREAD_LIST_MAX_LIMIT);
      if (!limitCheck.ok) {
        json({ error: limitCheck.error, code: limitCheck.code }, limitCheck.status);
        return true;
      }
      const rawOffset = url.searchParams.get('cursor') ?? url.searchParams.get('offset') ?? '0';
      const offset = /^\d+$/.test(rawOffset) ? Number.parseInt(rawOffset, 10) : 0;

      const { threads } = await projectWorkForActor(store, scope);
      threads.sort((a, b) => {
        if (a.thread_role === 'project_root') return -1;
        if (b.thread_role === 'project_root') return 1;
        return b.updated_at.localeCompare(a.updated_at);
      });
      const total = threads.length;
      const page = threads.slice(offset, offset + limitCheck.limit);
      const nextCursor = offset + page.length < total ? String(offset + page.length) : null;
      json({ threads: page, total, limit: limitCheck.limit, next_cursor: nextCursor });
      return true;
    }

    if (req.method === 'POST') {
      const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'write' });
      if (!scope.ok) {
        json({ error: scope.error, code: scope.code }, scope.status);
        return true;
      }
      if (scope.project.status === 'archived') {
        json({ error: `Project "${projectId}" is archived.`, code: 'PROJECT_ARCHIVED' }, 409);
        return true;
      }
      let body: Record<string, any>;
      try {
        body = await readBody(req);
      } catch (err) {
        json({ error: err instanceof Error ? err.message : 'Invalid JSON body', code: 'INVALID_BODY' }, 400);
        return true;
      }
      const title = typeof body.title === 'string' ? body.title.trim() : typeof body.name === 'string' ? body.name.trim() : '';
      if (!title || title.length > 160) {
        json({ error: 'Child thread title is required (1..160 chars).', code: 'INVALID_THREAD_TITLE' }, 400);
        return true;
      }
      try {
        assertNoSecretMaterial(body, 'project_thread');
      } catch (err) {
        json({ error: err instanceof Error ? err.message : String(err), code: 'SECRET_MATERIAL_FORBIDDEN' }, 400);
        return true;
      }

      // Enforce thread_id === room_id canonical identity if both provided
      const rawTid = typeof body.thread_id === 'string' ? body.thread_id.trim() : '';
      const rawRid = typeof body.room_id === 'string' ? body.room_id.trim() : '';
      if (rawTid && rawRid && rawTid !== rawRid) {
        json({ error: `Conflicting thread_id ("${rawTid}") and room_id ("${rawRid}").`, code: 'THREAD_ROOM_MISMATCH' }, 409);
        return true;
      }
      const explicitId = rawTid || rawRid;
      if (explicitId === DEFAULT_ROOM_ID) {
        json({ error: '#general cannot be created or overwritten as a project thread.', code: 'CANNOT_MIGRATE_GENERAL' }, 400);
        return true;
      }

      const rooms = await store.listRooms(lobbyId);
      const roomsById = new Map<string, LobbyThread>();
      for (const r of rooms) {
        const nt = normalizeLobbyThread(r, scope.lobby.visibility);
        roomsById.set(nt.thread_id, nt);
      }

      const parentThreadId =
        typeof body.parent_thread_id === 'string' && body.parent_thread_id.trim()
          ? body.parent_thread_id.trim()
          : scope.project.root_thread_id;
      const parent = roomsById.get(parentThreadId);
      if (!parent || parent.project_id !== projectId || parent.lobby_id !== lobbyId) {
        json({ error: `Parent thread "${parentThreadId}" does not belong to project "${projectId}".`, code: 'INVALID_PARENT_THREAD' }, 400);
        return true;
      }
      if (parent.status === 'archived') {
        json({ error: `Parent thread "${parentThreadId}" is archived.`, code: 'THREAD_ARCHIVED' }, 409);
        return true;
      }
      const nextDepth = (parent.thread_depth ?? 0) + 1;
      const maxDepth = Math.min(PROJECT_HARD_MAX_CHILD_DEPTH, scope.project.limits.maxChildThreadDepth);
      if (nextDepth > maxDepth) {
        json({ error: `Child thread depth ${nextDepth} exceeds project limit ${maxDepth}.`, code: 'PROJECT_CHILD_DEPTH_EXCEEDED' }, 400);
        return true;
      }
      const existingChildren = [...roomsById.values()].filter(
        (t) => t.project_id === projectId && t.thread_role === 'project_child',
      );
      if (existingChildren.length >= scope.project.limits.maxChildThreads) {
        json({ error: `Project "${projectId}" reached maxChildThreads (${scope.project.limits.maxChildThreads}).`, code: 'PROJECT_CHILD_LIMIT_EXCEEDED' }, 409);
        return true;
      }

      const threadId = explicitId || `${slugifyId(title, 'child')}-${randomUUID().slice(0, 6)}`;
      if (detectThreadCycle(roomsById, threadId, parentThreadId)) {
        json({ error: 'Parent thread selection would create a cycle.', code: 'THREAD_CYCLE_FORBIDDEN' }, 400);
        return true;
      }

      const assignedAgents = [
        ...new Set((Array.isArray(body.assigned_agents) ? body.assigned_agents : []).map((x: unknown) => String(x ?? '').trim()).filter(Boolean)),
      ];
      const rosterSet = new Set(scope.project.selected_roster_ids);
      for (const a of assignedAgents) {
        if (!rosterSet.has(a)) {
          json({ error: `Agent "${a}" is not in project "${projectId}" selected_roster_ids.`, code: 'AGENT_NOT_IN_PROJECT_ROSTER' }, 403);
          return true;
        }
      }

      const bossMode: ThreadBossMode = isThreadBossMode(body.boss_mode) ? body.boss_mode : 'inherit';
      const bossAgentId = bossMode === 'assigned' && typeof body.boss_agent_id === 'string' && body.boss_agent_id.trim() ? body.boss_agent_id.trim() : null;
      const bossRes = resolveProjectEffectiveBoss(
        { boss_mode: bossMode, boss_agent_id: bossAgentId, project_id: projectId },
        scope.project,
      );
      if (!bossRes.ok && bossMode === 'assigned') {
        json({ error: bossRes.reason, code: bossRes.code }, 409);
        return true;
      }

      const now = new Date().toISOString();
      const actorId = scope.actor.identity ?? 'platform-admin';
      const allowedAgents = Array.isArray(body.allowed_agents)
        ? [...new Set(body.allowed_agents.map((x: unknown) => String(x ?? '').trim()).filter(Boolean))]
        : undefined;
      const allowedRoles = Array.isArray(body.allowed_roles)
        ? [...new Set(body.allowed_roles.map((x: unknown) => String(x ?? '').trim()).filter(Boolean))]
        : undefined;

      const childThread: LobbyThread = normalizeLobbyThread(
        {
          room_id: threadId,
          thread_id: threadId,
          lobby_id: lobbyId,
          name: title,
          title,
          goal: typeof body.goal === 'string' ? body.goal.trim() : undefined,
          description: typeof body.description === 'string' ? body.description.trim() : undefined,
          visibility: 'workspace',
          assigned_agents: assignedAgents,
          ...(allowedAgents && allowedAgents.length > 0 ? { allowed_agents: allowedAgents } : {}),
          ...(allowedRoles && allowedRoles.length > 0 ? { allowed_roles: allowedRoles } : {}),
          boss_mode: bossMode,
          boss_agent_id: bossAgentId,
          status: 'active',
          revision: 1,
          created_at: now,
          updated_at: now,
          created_by: actorId,
          project_id: projectId,
          parent_thread_id: parentThreadId,
          thread_role: 'project_child',
          thread_depth: nextDepth,
          linked_task_id: typeof body.linked_task_id === 'string' && body.linked_task_id.trim() ? body.linked_task_id.trim() : null,
          linked_work_unit_id: typeof body.linked_work_unit_id === 'string' && body.linked_work_unit_id.trim() ? body.linked_work_unit_id.trim() : null,
          provenance: {
            createdBy: actorId,
            createdVia: body.created_via === 'boss_delegation' ? 'boss_delegation' : 'human',
            ...(typeof body.plan_revision === 'number' ? { planRevision: body.plan_revision } : {}),
          },
        },
        scope.lobby.visibility,
      );

      try {
        const expectedProjectRevision =
          typeof body.expected_project_revision === 'number' && Number.isInteger(body.expected_project_revision)
            ? body.expected_project_revision
            : undefined;
        const created = await store.createProjectChildThreadAtomic(lobbyId, projectId, childThread, expectedProjectRevision);
        await recordEvent(lobbyId, 'project_thread_created', actorId, {
          project_id: projectId,
          thread_id: created.thread.thread_id,
          parent_thread_id: parentThreadId,
          thread_depth: nextDepth,
        });
        json({ thread: created.thread, project: created.project, effective_boss: bossRes }, 201);
      } catch (err) {
        handleProjectStoreError(err, json);
      }
      return true;
    }

    json({ error: 'method not allowed' }, 405);
    return true;
  }

  // ── Two-Step Standalone Thread Migration: POST /attach-thread/preview & POST /attach-thread ──
  if (sub === 'attach-thread' && (subId === 'preview' || !subId)) {
    if (req.method !== 'POST') {
      json({ error: 'method not allowed' }, 405);
      return true;
    }
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
    if (!scope.ok) {
      json({ error: scope.error, code: scope.code }, scope.status);
      return true;
    }
    if (scope.project.status === 'archived') {
      json({ error: `Project "${projectId}" is archived.`, code: 'PROJECT_ARCHIVED' }, 409);
      return true;
    }
    let body: Record<string, any>;
    try {
      body = await readBody(req);
    } catch (err) {
      json({ error: err instanceof Error ? err.message : 'Invalid JSON body', code: 'INVALID_BODY' }, 400);
      return true;
    }
    const threadId = typeof body.thread_id === 'string' ? body.thread_id.trim() : '';
    if (!threadId) {
      json({ error: 'thread_id is required.', code: 'INVALID_THREAD_ID' }, 400);
      return true;
    }
    if (threadId === DEFAULT_ROOM_ID) {
      json({ error: '#general can NEVER be migrated, attached, archived, or have its identity altered.', code: 'CANNOT_MIGRATE_GENERAL' }, 400);
      return true;
    }
    const rawRoom = await store.getRoom(lobbyId, threadId);
    if (!rawRoom) {
      json({ error: `Standalone thread "${threadId}" not found in lobby "${lobbyId}".`, code: 'THREAD_NOT_FOUND' }, 404);
      return true;
    }
    const thread = normalizeLobbyThread(rawRoom, scope.lobby.visibility);
    const hasSourceManageAuthority =
      scope.actor.isManager ||
      (Boolean(scope.actor.identity) && thread.created_by === scope.actor.identity);
    if (!canActorAccessRoom(thread, scope.actor) || !hasSourceManageAuthority) {
      json(
        {
          error: 'Attaching a standalone thread requires source-thread owner/creator or Lobby manager authority.',
          code: 'THREAD_ACL_DENIED',
        },
        403,
      );
      return true;
    }
    if (thread.status === 'archived') {
      json({ error: `Thread "${threadId}" is archived and cannot be migrated.`, code: 'THREAD_ARCHIVED' }, 409);
      return true;
    }
    if (thread.project_id) {
      json({ error: `Thread "${threadId}" already belongs to project "${thread.project_id}".`, code: 'THREAD_ALREADY_IN_PROJECT' }, 409);
      return true;
    }

    const tasks = await store.listTasks(lobbyId);
    const activeTasks = tasks.filter(
      (t) => t.room_id === threadId && !['completed', 'failed', 'cancelled'].includes(t.status),
    );
    const requests = await store.listLobbyRequests(lobbyId);
    const pendingRequests = requests.filter(
      (r) => (r.context?.room_id === threadId || r.child_thread_id === threadId) && (r.status === 'pending' || r.status === 'quorum_pending' || r.status === 'deferred'),
    );

    const previewDigest = computeAttachPreviewDigest({
      lobbyId,
      projectId,
      threadId,
      projectRevision: scope.project.revision,
      threadRevision: thread.revision,
      targetParentThreadId: scope.project.root_thread_id,
    });

    if (subId === 'preview') {
      json({
        preview: {
          lobby_id: lobbyId,
          project_id: projectId,
          thread_id: threadId,
          project_revision: scope.project.revision,
          thread_revision: thread.revision,
          current_scope: 'standalone',
          target_parent_thread_id: scope.project.root_thread_id,
          target_depth: 1,
          visibility_delta: `standalone (${thread.visibility}) -> project:${projectId} (workspace; messages remain scoped and are NEVER auto-published)`,
          active_task_count: activeTasks.length,
          pending_request_count: pendingRequests.length,
          preview_digest: previewDigest,
        },
      });
      return true;
    }

    // Confirm step: enforce exact preview_digest + CAS revisions
    const expectedProjRev = typeof body.expected_project_revision === 'number' ? body.expected_project_revision : null;
    const expectedThreadRev = typeof body.expected_thread_revision === 'number' ? body.expected_thread_revision : null;
    const suppliedDigest = typeof body.preview_digest === 'string' ? body.preview_digest.trim() : '';
    if (expectedProjRev === null || expectedThreadRev === null || !suppliedDigest) {
      json(
        {
          error: 'Two-step attach confirmation requires expected_project_revision, expected_thread_revision, and preview_digest.',
          code: 'ATTACH_CONFIRMATION_REQUIRED',
        },
        400,
      );
      return true;
    }
    if (suppliedDigest !== previewDigest) {
      json({ error: 'preview_digest mismatch; run /attach-thread/preview again.', code: 'PREVIEW_DIGEST_MISMATCH' }, 409);
      return true;
    }
    const allRooms = await store.listRooms(lobbyId);
    const childCount = allRooms.filter((r) => r.project_id === projectId && r.thread_role === 'project_child').length;
    if (childCount >= scope.project.limits.maxChildThreads) {
      json({ error: `Project "${projectId}" reached maxChildThreads.`, code: 'PROJECT_CHILD_LIMIT_EXCEEDED' }, 409);
      return true;
    }

    const actorId = scope.actor.identity ?? 'platform-admin';
    const updatedThread: LobbyThread = {
      ...thread,
      visibility: 'workspace', // never broaden visibility on attach!
      project_id: projectId,
      parent_thread_id: scope.project.root_thread_id,
      thread_role: 'project_child',
      thread_depth: 1,
      provenance: { createdBy: actorId, createdVia: 'migration' },
    };
    try {
      const attached = await store.attachThreadToProjectAtomic(
        lobbyId,
        projectId,
        threadId,
        expectedProjRev,
        expectedThreadRev,
        updatedThread,
      );
      await deps.onProjectThreadAttached?.(lobbyId, projectId, threadId);
      await recordEvent(lobbyId, 'project_thread_attached', actorId, {
        project_id: projectId,
        thread_id: threadId,
        preview_digest: previewDigest,
      });
      json({ project: attached.project, thread: attached.thread });
    } catch (err) {
      handleProjectStoreError(err, json);
    }
    return true;
  }

  // ── Bounded Authorized Export: GET /projects/:projectId/export ──
  if (sub === 'export' && !subId) {
    if (req.method !== 'GET') {
      json({ error: 'method not allowed' }, 405);
      return true;
    }
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
    if (!scope.ok) {
      json({ error: scope.error, code: scope.code }, scope.status);
      return true;
    }
    const limitCheck = parseBoundedLimit(url.searchParams.get('limit'), EXPORT_DEFAULT_LIMIT, EXPORT_MAX_LIMIT);
    if (!limitCheck.ok) {
      json({ error: limitCheck.error, code: limitCheck.code }, limitCheck.status);
      return true;
    }
    const actorKey = `${lobbyId}:${projectId}:${scope.actor.identity ?? 'admin'}`;
    const nowMs = Date.now();
    const recent = (deps.exportRateLimiter.get(actorKey) ?? []).filter((ts) => nowMs - ts < PROJECT_EXPORT_RATE_LIMIT_WINDOW_MS);
    if (recent.length >= PROJECT_EXPORT_RATE_LIMIT_MAX_PAGES) {
      json({ error: 'Project export rate limit exceeded; retry shortly.', code: 'EXPORT_RATE_LIMITED' }, 429);
      return true;
    }
    recent.push(nowMs);
    deps.exportRateLimiter.set(actorKey, recent);

    const rawOffset = url.searchParams.get('cursor') ?? url.searchParams.get('offset') ?? '0';
    const offset = /^\d+$/.test(rawOffset) ? Number.parseInt(rawOffset, 10) : 0;

    const { threads: rooms, tasks, requests, outbox } = await projectWorkForActor(store, scope);
    const projectThreadIds = new Set(rooms.map((t) => t.thread_id));
    const visibleTasks = new Set(tasks.map((t) => t.task_id));
    const visibleUnits = new Set(outbox.map((o) => o.work_unit_id));
    const allMessages = (await store.listMessages(lobbyId)).filter((m) => {
      if (!projectThreadIds.has(m.thread_id ?? m.room_id ?? DEFAULT_ROOM_ID)) return false;
      if (m.room_id && !projectThreadIds.has(m.room_id)) return false;
      if (m.attachment?.task_id && !visibleTasks.has(m.attachment.task_id)) return false;
      const handoff = m.message_type === 'handoff' && /^\[PROJECT HANDOFF · ([^ ]+) · /.exec(m.content);
      return !handoff || visibleUnits.has(handoff[1]!);
    });
    const pageMessages = allMessages.slice(offset, offset + limitCheck.limit);

    await recordEvent(lobbyId, 'project_exported', scope.actor.identity ?? 'platform-admin', {
      project_id: projectId,
      offset,
      returned_messages: pageMessages.length,
      total_messages: allMessages.length,
    });

    json({
      project: scope.project,
      threads: rooms,
      tasks,
      requests,
      messages: pageMessages,
      total_messages: allMessages.length,
      limit: limitCheck.limit,
      next_cursor: offset + pageMessages.length < allMessages.length ? String(offset + pageMessages.length) : null,
      exported_at: new Date().toISOString(),
    });
    return true;
  }

  return false;
}
