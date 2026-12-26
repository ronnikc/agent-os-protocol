// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 (WP-A) — Desktop Workbench Project HTTP Routes (`/api/workbench/projects*`).
 *
 * Mirror endpoints of Hosted `/lobbies/:lobbyId/projects*` strictly behind:
 * - Loopback Host/Origin guard (`403 WORKBENCH_HOSTED_DENIED` on hosted surface)
 * - Paired operator session enforcement (`refuseWithoutOperator` on mutations)
 * - Active workspace pinning (`getActiveWorkspaceDir()`; cross-workspace rejected `403 SCOPE_MISMATCH`)
 * - Preserves `WorkbenchThread.projectDir` strictly as the filesystem path (never overloaded as `projectId`).
 */

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import {
  DesktopProjectError,
  DesktopProjectStore,
  resolveProjectEffectiveBoss,
  type DecisionReceipt,
  type ProjectMemberRole,
  type ProjectPlanNode,
  type ProjectStatus,
  type ThreadWorkbenchManager,
} from '@agent-os-protocol/protocol-core';
import { createTaskWorktree } from '../../../packages/relay/src/worktree-manager.js';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

export interface DesktopProjectRouteDeps {
  projectStore: DesktopProjectStore;
  threadManager: ThreadWorkbenchManager;
  getActiveWorkspaceDir: () => string;
  operator?: OperatorRequestCheck;
  getOperatorIdentity?: () => string;
  getTrustedSignerKeys?: () => string[];
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  return norm(a) === norm(b);
}

function parseBoundedDesktopLimit(raw: string | null, def: number, max: number): { ok: true; limit: number } | { ok: false; error: string } {
  if (!raw || raw.trim() === '') return { ok: true, limit: def };
  const s = raw.trim().toLowerCase();
  if (s === 'all' || s === '*' || s === 'infinity' || !/^\d+$/.test(s)) {
    return { ok: false, error: `Bounded pagination required (1..${max}); "${raw}" is not allowed.` };
  }
  const n = Number.parseInt(s, 10);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) {
    return { ok: false, error: `Limit ${n} outside bounded range 1..${max}.` };
  }
  return { ok: true, limit: n };
}

function sendProjectErr(ctx: PanelRouteContext, err: unknown): void {
  if (err instanceof DesktopProjectError) {
    ctx.sendJson(ctx.res, { ok: false, error: err.message, code: err.code }, err.status);
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.startsWith('SECRET_MATERIAL_FORBIDDEN:')) {
    ctx.sendJson(ctx.res, { ok: false, error: msg, code: 'SECRET_MATERIAL_FORBIDDEN' }, 400);
    return;
  }
  if (msg.startsWith('THREAD_ARCHIVED:')) {
    ctx.sendJson(ctx.res, { ok: false, error: msg, code: 'THREAD_ARCHIVED' }, 409);
    return;
  }
  if (msg.startsWith('THREAD_REVISION_CONFLICT:') || msg.startsWith('THREAD_ALREADY_IN_PROJECT:')) {
    ctx.sendJson(ctx.res, { ok: false, error: msg, code: msg.split(':')[0] }, 409);
    return;
  }
  ctx.sendJson(ctx.res, { ok: false, error: msg, code: 'DESKTOP_PROJECT_ERROR' }, 500);
}

/**
 * Handles `/api/workbench/projects*` routes (called inside `handleWorkbenchRoutes` after loopback
 * Origin/Host & `WORKBENCH_HOSTED_DENIED` gates have already executed).
 */
export async function handleDesktopProjectRoutes(
  ctx: PanelRouteContext,
  deps: DesktopProjectRouteDeps,
): Promise<boolean> {
  const { method, path, req, res, sendJson, parseBody } = ctx;
  const match = path.match(
    /^\/api\/workbench\/projects(?:\/([^/]+)(?:\/(lifecycle|members|threads|attach-thread|export|board|plan|dispatch|outbox|requests)(?:\/([^/]+)(?:\/(report|control|triage))?)?)?)?$/,
  );
  if (!match) return false;

  const projectId = match[1] ? decodeURIComponent(match[1]) : undefined;
  const sub = match[2];
  const subId = match[3] ? decodeURIComponent(match[3]) : undefined;
  const subAction = match[4];
  const activeWs = deps.getActiveWorkspaceDir();
  const url = new URL(req.url ?? path, 'http://127.0.0.1');

  const reqWs = url.searchParams.get('workspaceDir');
  if (reqWs && !samePath(reqWs, activeWs)) {
    sendJson(res, { ok: false, error: 'Requests are limited to the active workspace.', code: 'SCOPE_MISMATCH' }, 403);
    return true;
  }

  const actorId = deps.getOperatorIdentity?.() || 'desktop-operator';

  const requirePairedOperator = (action = 'workbench.projects.mutate'): boolean => {
    return !refuseWithoutOperator(ctx, deps.operator, action);
  };

  const readJsonBody = async (): Promise<Record<string, any> | null> => {
    let raw: Record<string, any> | undefined;
    try {
      raw = (await parseBody(req)) ?? {};
    } catch (err) {
      sendJson(res, { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON', code: 'WORKBENCH_INVALID_JSON' }, 400);
      return null;
    }
    if (raw.__body_too_large) {
      sendJson(res, { ok: false, error: 'Request body exceeds size limit.', code: 'WORKBENCH_BODY_TOO_LARGE' }, 413);
      return null;
    }
    if (raw.__invalid_json || raw.__read_error) {
      sendJson(res, { ok: false, error: 'Invalid JSON request body.', code: 'WORKBENCH_INVALID_JSON' }, 400);
      return null;
    }
    return raw;
  };

  // ── GET / POST /api/workbench/projects ──
  if (!projectId) {
    if (method === 'GET') {
      const lim = parseBoundedDesktopLimit(url.searchParams.get('limit'), 50, 100);
      if (!lim.ok) {
        sendJson(res, { ok: false, error: lim.error, code: 'BOUNDED_PAGINATION_REQUIRED' }, 400);
        return true;
      }
      const rawCursor = url.searchParams.get('cursor') ?? url.searchParams.get('offset') ?? '0';
      const cursor = /^\d+$/.test(rawCursor) ? Number.parseInt(rawCursor, 10) : 0;
      const status = (url.searchParams.get('status')?.trim().toLowerCase() || 'all') as ProjectStatus | 'all';
      const q = url.searchParams.get('q') ?? undefined;
      try {
        const result = deps.projectStore.listProjects(activeWs, { limit: lim.limit, cursor, status, q });
        sendJson(res, {
          ok: true,
          projects: result.projects,
          total: result.total,
          limit: lim.limit,
          nextCursor: result.nextCursor !== null ? String(result.nextCursor) : null,
        });
      } catch (err) {
        sendProjectErr(ctx, err);
      }
      return true;
    }

    if (method === 'POST') {
      if (!requirePairedOperator()) return true;
      let body: Record<string, any>;
      try {
        body = (await parseBody(req)) ?? {};
      } catch (err) {
        sendJson(res, { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON', code: 'WORKBENCH_INVALID_JSON' }, 400);
        return true;
      }
      if (typeof body.workspaceDir === 'string' && body.workspaceDir.trim() && !samePath(body.workspaceDir, activeWs)) {
        sendJson(res, { ok: false, error: 'Cross-workspace project creation is forbidden.', code: 'SCOPE_MISMATCH' }, 403);
        return true;
      }
      try {
        const created = deps.projectStore.createProject(
          {
            workspaceDir: activeWs,
            name: body.name,
            goal: body.goal,
            description: body.description,
            ownerId: actorId,
            visibility: body.visibility,
            governingPolicyRef: body.governing_policy_ref ?? body.governingPolicyRef,
            repositoryScope: body.repository_scope ?? body.repositoryScope ?? null,
            selectedRosterIds: body.selected_roster_ids ?? body.selectedRosterIds ?? [],
            teamPreset: body.team_preset ?? body.teamPreset ?? null,
            bossAgentId: body.boss_agent_id ?? body.bossAgentId ?? null,
            limits: body.limits ?? null,
            credentialProfileRefs: body.credential_profile_refs ?? body.credentialProfileRefs ?? [],
            scheduleConstraints: body.schedule_constraints ?? body.scheduleConstraints,
            idempotencyKey: body.idempotency_key ?? body.idempotencyKey,
            provider: body.provider,
            model: body.model,
          },
          deps.threadManager,
        );
        deps.onEvent?.('project_created', { projectId: created.project.project_id, rootThreadId: created.rootThread.threadId });
        sendJson(res, { ok: true, project: created.project, rootThread: created.rootThread, replayed: created.replayed }, created.replayed ? 200 : 201);
      } catch (err) {
        sendProjectErr(ctx, err);
      }
      return true;
    }

    sendJson(res, { ok: false, error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' }, 405);
    return true;
  }

  // ── GET / PATCH /api/workbench/projects/:projectId ──
  if (!sub) {
    if (method === 'GET') {
      const project = deps.projectStore.getProject(activeWs, projectId);
      if (!project) {
        sendJson(res, { ok: false, error: `Project "${projectId}" not found in active workspace.`, code: 'PROJECT_NOT_FOUND' }, 404);
        return true;
      }
      const rootThread = deps.threadManager.getThread(project.root_thread_id) ?? null;
      const effectiveBoss = resolveProjectEffectiveBoss(
        {
          boss_mode: rootThread?.bossMode ?? (project.boss_agent_id ? 'inherit' : 'none'),
          boss_agent_id: rootThread?.bossAgentId ?? null,
          project_id: project.project_id,
        },
        project,
      );
      sendJson(res, { ok: true, project, rootThread, effectiveBoss });
      return true;
    }

    if (method === 'PATCH') {
      if (!requirePairedOperator()) return true;
      let body: Record<string, any>;
      try {
        body = (await parseBody(req)) ?? {};
      } catch (err) {
        sendJson(res, { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON', code: 'WORKBENCH_INVALID_JSON' }, 400);
        return true;
      }
      const expectedRevision = body.expected_revision ?? body.expectedRevision;
      if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision)) {
        sendJson(res, { ok: false, error: 'expectedRevision (integer) is required.', code: 'EXPECTED_REVISION_REQUIRED' }, 400);
        return true;
      }
      try {
        const updated = deps.projectStore.updateProject(activeWs, projectId, {
          expectedRevision,
          name: body.name,
          goal: body.goal,
          description: body.description,
          visibility: body.visibility,
          governingPolicyRef: body.governing_policy_ref ?? body.governingPolicyRef,
          repositoryScope: body.repository_scope !== undefined ? body.repository_scope : body.repositoryScope,
          selectedRosterIds: body.selected_roster_ids ?? body.selectedRosterIds,
          teamPreset: body.team_preset !== undefined ? body.team_preset : body.teamPreset,
          bossAgentId: body.boss_agent_id !== undefined ? body.boss_agent_id : body.bossAgentId,
          limits: body.limits,
          credentialProfileRefs: body.credential_profile_refs ?? body.credentialProfileRefs,
          scheduleConstraints: body.schedule_constraints ?? body.scheduleConstraints,
        });
        deps.onEvent?.('project_updated', { projectId, revision: updated.revision });
        sendJson(res, { ok: true, project: updated });
      } catch (err) {
        sendProjectErr(ctx, err);
      }
      return true;
    }

    sendJson(res, { ok: false, error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' }, 405);
    return true;
  }

  // ── POST /api/workbench/projects/:projectId/lifecycle ──
  if (sub === 'lifecycle' && !subId && method === 'POST') {
    if (!requirePairedOperator()) return true;
    let body: Record<string, any>;
    try {
      body = (await parseBody(req)) ?? {};
    } catch (err) {
      sendJson(res, { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON', code: 'WORKBENCH_INVALID_JSON' }, 400);
      return true;
    }
    const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
    const expectedRevision = body.expected_revision ?? body.expectedRevision;
    if (!['pause', 'resume', 'complete', 'archive'].includes(action)) {
      sendJson(res, { ok: false, error: 'Invalid lifecycle action.', code: 'INVALID_LIFECYCLE_ACTION' }, 400);
      return true;
    }
    if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision)) {
      sendJson(res, { ok: false, error: 'expectedRevision is required.', code: 'EXPECTED_REVISION_REQUIRED' }, 400);
      return true;
    }
    try {
      const updated = deps.projectStore.transitionLifecycle(
        activeWs,
        projectId,
        action as 'pause' | 'resume' | 'complete' | 'archive',
        expectedRevision,
        actorId,
        deps.threadManager,
      );
      deps.onEvent?.('project_lifecycle_changed', { projectId, action, status: updated.status });
      sendJson(res, { ok: true, project: updated });
    } catch (err) {
      sendProjectErr(ctx, err);
    }
    return true;
  }

  // ── GET / POST / PATCH / DELETE /api/workbench/projects/:projectId/members[/:principalId] ──
  if (sub === 'members') {
    if (method === 'GET' && !subId) {
      const project = deps.projectStore.getProject(activeWs, projectId);
      if (!project) {
        sendJson(res, { ok: false, error: 'Project not found.', code: 'PROJECT_NOT_FOUND' }, 404);
        return true;
      }
      sendJson(res, { ok: true, members: project.members, revision: project.revision });
      return true;
    }
    if ((method === 'POST' && !subId) || (method === 'PATCH' && subId)) {
      if (!requirePairedOperator()) return true;
      let body: Record<string, any>;
      try {
        body = (await parseBody(req)) ?? {};
      } catch (err) {
        sendJson(res, { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON', code: 'WORKBENCH_INVALID_JSON' }, 400);
        return true;
      }
      const existing = deps.projectStore.getProject(activeWs, projectId);
      if (!existing) {
        sendJson(res, { ok: false, error: 'Project not found.', code: 'PROJECT_NOT_FOUND' }, 404);
        return true;
      }
      const principalId = subId || String(body.principalId ?? body.principal_id ?? '').trim();
      const expectedRevision = typeof (body.expectedRevision ?? body.expected_revision) === 'number'
        ? (body.expectedRevision ?? body.expected_revision)
        : existing.revision;
      try {
        const updated = deps.projectStore.upsertMember(activeWs, projectId, {
          principalId,
          role: body.role as ProjectMemberRole,
          actorId,
          expectedRevision,
        });
        sendJson(res, { ok: true, project: updated, members: updated.members }, method === 'POST' ? 201 : 200);
      } catch (err) {
        sendProjectErr(ctx, err);
      }
      return true;
    }
    if (method === 'DELETE' && subId) {
      if (!requirePairedOperator()) return true;
      const existing = deps.projectStore.getProject(activeWs, projectId);
      if (!existing) {
        sendJson(res, { ok: false, error: 'Project not found.', code: 'PROJECT_NOT_FOUND' }, 404);
        return true;
      }
      const revQuery = url.searchParams.get('expectedRevision') ?? url.searchParams.get('expected_revision');
      const expectedRevision = revQuery && /^\d+$/.test(revQuery) ? Number.parseInt(revQuery, 10) : existing.revision;
      try {
        const updated = deps.projectStore.revokeMember(activeWs, projectId, subId, actorId, expectedRevision);
        sendJson(res, { ok: true, project: updated, members: updated.members });
      } catch (err) {
        sendProjectErr(ctx, err);
      }
      return true;
    }
    sendJson(res, { ok: false, error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' }, 405);
    return true;
  }

  // ── GET / POST /api/workbench/projects/:projectId/threads ──
  if (sub === 'threads' && !subId) {
    if (method === 'GET') {
      const project = deps.projectStore.getProject(activeWs, projectId);
      if (!project) {
        sendJson(res, { ok: false, error: 'Project not found.', code: 'PROJECT_NOT_FOUND' }, 404);
        return true;
      }
      const lim = parseBoundedDesktopLimit(url.searchParams.get('limit'), 50, 100);
      if (!lim.ok) {
        sendJson(res, { ok: false, error: lim.error, code: 'BOUNDED_PAGINATION_REQUIRED' }, 400);
        return true;
      }
      const rawCursor = url.searchParams.get('cursor') ?? url.searchParams.get('offset') ?? '0';
      const offset = /^\d+$/.test(rawCursor) ? Number.parseInt(rawCursor, 10) : 0;
      const threads = deps.threadManager
        .listThreads()
        .filter((t) => t.projectId === projectId && samePath(t.projectDir, activeWs))
        .sort((a, b) => {
          if (a.threadRole === 'project_root') return -1;
          if (b.threadRole === 'project_root') return 1;
          return b.updatedAt.localeCompare(a.updatedAt);
        });
      const total = threads.length;
      const page = threads.slice(offset, offset + lim.limit);
      sendJson(res, {
        ok: true,
        threads: page,
        total,
        limit: lim.limit,
        nextCursor: offset + page.length < total ? String(offset + page.length) : null,
      });
      return true;
    }

    if (method === 'POST') {
      if (!requirePairedOperator('workbench.projects.create_thread')) return true;
      const body = await readJsonBody();
      if (!body) return true;
      if (body.worktreePath !== undefined || body.worktree_path !== undefined) {
        sendJson(
          res,
          {
            ok: false,
            error: 'Arbitrary worktreePath injection is forbidden; project threads are pinned to the active workspace.',
            code: 'WORKTREE_PATH_FORBIDDEN',
          },
          400,
        );
        return true;
      }
      if (body.workspaceMode === 'dedicated') {
        sendJson(
          res,
          {
            ok: false,
            error: 'Dedicated worktree threads must be created through /api/workbench/threads with workspaceMode="dedicated" and attached, or created as shared inside /api/workbench/projects/:id/threads.',
            code: 'DEDICATED_WORKTREE_USE_THREADS_ENDPOINT',
          },
          400,
        );
        return true;
      }
      try {
        const thread = deps.projectStore.createChildThread(activeWs, projectId, deps.threadManager, {
          title: String(body.title ?? '').trim() || 'Child Thread',
          parentThreadId: body.parentThreadId ?? body.parent_thread_id,
          assignedAgents: body.assignedAgents ?? body.assigned_agents,
          bossMode: body.bossMode ?? body.boss_mode,
          bossAgentId: body.bossAgentId ?? body.boss_agent_id,
          provider: body.provider,
          model: body.model,
          workspaceMode: 'shared',
          linkedTaskId: body.linkedTaskId ?? body.linked_task_id,
          linkedWorkUnitId: body.linkedWorkUnitId ?? body.linked_work_unit_id,
          expectedProjectRevision:
            typeof (body.expectedProjectRevision ?? body.expected_project_revision) === 'number'
              ? Number(body.expectedProjectRevision ?? body.expected_project_revision)
              : undefined,
          createdBy: actorId,
          createdVia: body.createdVia === 'boss_delegation' ? 'boss_delegation' : 'human',
          planRevision: typeof body.planRevision === 'number' ? body.planRevision : undefined,
        });
        deps.onEvent?.('project_thread_created', { projectId, threadId: thread.threadId, parentThreadId: thread.parentThreadId });
        sendJson(res, { ok: true, thread }, 201);
      } catch (err) {
        sendProjectErr(ctx, err);
      }
      return true;
    }

    sendJson(res, { ok: false, error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' }, 405);
    return true;
  }

  // ── Two-step Attach Thread: POST /attach-thread/preview & POST /attach-thread ──
  if (sub === 'attach-thread' && (subId === 'preview' || !subId) && method === 'POST') {
    if (!requirePairedOperator()) return true;
    let body: Record<string, any>;
    try {
      body = (await parseBody(req)) ?? {};
    } catch (err) {
      sendJson(res, { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON', code: 'WORKBENCH_INVALID_JSON' }, 400);
      return true;
    }
    const threadId = String(body.threadId ?? body.thread_id ?? '').trim();
    try {
      if (subId === 'preview') {
        const preview = deps.projectStore.previewAttachThread(activeWs, projectId, threadId, deps.threadManager);
        sendJson(res, { ok: true, preview });
        return true;
      }
      const resAttach = deps.projectStore.confirmAttachThread(
        activeWs,
        projectId,
        threadId,
        {
          expectedProjectRevision: body.expectedProjectRevision ?? body.expected_project_revision,
          expectedThreadRevision: body.expectedThreadRevision ?? body.expected_thread_revision,
          previewDigest: String(body.previewDigest ?? body.preview_digest ?? ''),
          actorId,
        },
        deps.threadManager,
      );
      deps.onEvent?.('project_thread_attached', { projectId, threadId });
      sendJson(res, { ok: true, project: resAttach.project, thread: resAttach.thread });
    } catch (err) {
      sendProjectErr(ctx, err);
    }
    return true;
  }

  // ── Phase 47 WP-B: Desktop Orchestration Board, Plan, Dispatch, Outbox & Scoped Requests ──
  if (projectId && sub === 'board' && !subId && method === 'GET') {
    try {
      const board = deps.projectStore.getProjectBoard(activeWs, projectId, deps.threadManager);
      sendJson(res, { ok: true, ...board });
    } catch (err) {
      sendProjectErr(ctx, err);
    }
    return true;
  }

  if (projectId && sub === 'plan' && !subId && method === 'POST') {
    if (!requirePairedOperator('workbench.projects.plan')) return true;
    const body = await readJsonBody();
    if (!body) return true;
    try {
      const saved = deps.projectStore.savePlan(activeWs, projectId, {
        actorId,
        goal: typeof body.goal === 'string' ? body.goal : undefined,
        deliveryWorkflowTrack: body.delivery_workflow_track ?? body.deliveryWorkflowTrack ?? null,
        nodes: Array.isArray(body.nodes) ? (body.nodes as ProjectPlanNode[]) : [],
        projectLocalOnly: body.local_only === true || body.localOnly === true,
        maxBudgetUsd: typeof (body.max_budget_usd ?? body.maxBudgetUsd) === 'number' ? Number(body.max_budget_usd ?? body.maxBudgetUsd) : undefined,
      });
      sendJson(res, { ok: true, plan: saved.plan, topologicalOrder: saved.topologicalOrder }, 201);
    } catch (err) {
      sendProjectErr(ctx, err);
    }
    return true;
  }

  if (projectId && sub === 'dispatch' && !subId && method === 'POST') {
    if (!requirePairedOperator('workbench.projects.dispatch')) return true;
    const body = await readJsonBody();
    if (!body) return true;
    const node = body.node as ProjectPlanNode | undefined;
    if (!node || typeof node !== 'object') {
      sendJson(res, { ok: false, error: 'node is required.', code: 'INVALID_REQUEST' }, 400);
      return true;
    }
    const idempotencyKey = String(body.idempotency_key ?? body.idempotencyKey ?? '');
    // M1.4: Validate ALL project/roster/archive/idempotency preconditions BEFORE creating any git worktree!
    let pre: { canCreateWorktree: boolean; replayed: boolean };
    try {
      pre = deps.projectStore.checkDispatchPreconditions(activeWs, projectId, { idempotencyKey, node });
    } catch (err) {
      sendProjectErr(ctx, err);
      return true;
    }
    let worktree: { branch: string; worktreePath: string; repoSha?: string } | null = null;
    // Create REAL isolated git worktree ONLY when deliverable_kind === 'code_repo' and preconditions permit
    if (pre.canCreateWorktree && !pre.replayed && body.create_worktree !== false) {
      try {
        const unitHash = createHash('sha256').update(node.work_unit_id).digest('hex').slice(0, 8);
        const unitSlug = `${node.work_unit_id.replace(/[^a-z0-9_-]/gi, '-').slice(0, 14)}-${unitHash}`;
        const wt = await createTaskWorktree(
          activeWs,
          `proj-${projectId.slice(5, 11)}-${unitSlug}`,
          node.assignee_agent_id.replace(/[^a-z0-9_-]/gi, '-').slice(0, 20),
        );
        worktree = { branch: wt.branch, worktreePath: wt.worktreePath };
      } catch {
        // Non-git workspace or worktree creation unavailable: continue in shared mode unless explicitly required
        if (body.require_worktree === true) {
          sendJson(res, { ok: false, error: 'Failed to create isolated git worktree for code_repo unit.', code: 'WORKTREE_CREATE_FAILED' }, 409);
          return true;
        }
      }
    }
    try {
      const resDisp = deps.projectStore.dispatchWorkUnit(activeWs, projectId, deps.threadManager, {
        actorId,
        idempotencyKey,
        node,
        repoSha: typeof body.repo_sha === 'string' ? body.repo_sha : null,
        worktree,
        contextSnapshotDigest: typeof body.context_snapshot_digest === 'string' ? body.context_snapshot_digest : null,
        contextRevision: typeof body.context_revision === 'number' ? body.context_revision : null,
      });
      sendJson(
        res,
        {
          ok: true,
          outbox: resDisp.outbox,
          childThread: resDisp.childThread,
          replayed: resDisp.replayed,
          ...(resDisp.blockingRequest ? { blockingRequest: resDisp.blockingRequest } : {}),
        },
        resDisp.replayed ? 200 : 201,
      );
    } catch (err) {
      sendProjectErr(ctx, err);
    }
    return true;
  }

  if (projectId && sub === 'outbox' && subId && subAction === 'report' && method === 'POST') {
    if (!requirePairedOperator('workbench.projects.report')) return true;
    const body = await readJsonBody();
    if (!body) return true;
    try {
      const rep = deps.projectStore.reportOutboxResult(activeWs, projectId, deps.threadManager, {
        operationId: subId,
        expectedAssignmentRevision: Number(body.assignment_revision ?? body.assignmentRevision),
        leaseToken: String(body.lease_token ?? body.leaseToken ?? ''),
        actorAgentId: String(body.actor_agent_id ?? body.actorAgentId ?? actorId),
        status: body.status,
        resultId: String(body.result_id ?? body.resultId ?? ''),
        summary: String(body.summary ?? ''),
        outputDigest: typeof (body.output_digest ?? body.outputDigest) === 'string' ? String(body.output_digest ?? body.outputDigest) : undefined,
        verifiedTestsPassed: typeof (body.verified_tests_passed ?? body.verifiedTestsPassed) === 'boolean' ? Boolean(body.verified_tests_passed ?? body.verifiedTestsPassed) : undefined,
        testCommand: typeof (body.test_command ?? body.testCommand) === 'string' ? String(body.test_command ?? body.testCommand) : undefined,
        commitSha: typeof (body.commit_sha ?? body.commitSha) === 'string' ? String(body.commit_sha ?? body.commitSha) : undefined,
        prUrl: typeof (body.pr_url ?? body.prUrl) === 'string' ? String(body.pr_url ?? body.prUrl) : undefined,
        reviewVerdict: body.review_verdict ?? body.reviewVerdict,
        errorMessage: typeof (body.error_message ?? body.errorMessage) === 'string' ? String(body.error_message ?? body.errorMessage) : undefined,
      });
      sendJson(res, { ok: true, ...rep });
    } catch (err) {
      sendProjectErr(ctx, err);
    }
    return true;
  }

  if (projectId && sub === 'outbox' && subId && subAction === 'control' && method === 'POST') {
    if (!requirePairedOperator('workbench.projects.control')) return true;
    const body = await readJsonBody();
    if (!body) return true;
    try {
      const updated = deps.projectStore.controlOutboxUnit(activeWs, projectId, {
        operationId: subId,
        action: body.action,
        expectedAssignmentRevision: Number(body.expected_assignment_revision ?? body.expectedAssignmentRevision),
        nextAssigneeAgentId: body.next_assignee_agent_id ?? body.nextAssigneeAgentId,
        nextBillingMode: body.next_billing_mode ?? body.nextBillingMode,
        explicitBillingSwitchApproved: body.explicit_billing_switch_approved === true || body.explicitBillingSwitchApproved === true,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      });
      sendJson(res, { ok: true, outbox: updated });
    } catch (err) {
      sendProjectErr(ctx, err);
    }
    return true;
  }

  if (projectId && sub === 'requests' && subId && subAction === 'triage' && method === 'POST') {
    if (!requirePairedOperator('workbench.projects.triage')) return true;
    const body = await readJsonBody();
    if (!body) return true;
    try {
      const resTriage = deps.projectStore.triageRequest(activeWs, projectId, {
        requestId: subId,
        actorKind: body.actor_kind === 'boss' ? 'boss' : 'human',
        actorId,
        decision: body.decision,
        notes: typeof body.notes === 'string' ? body.notes : undefined,
        bulkApproveAll: body.approve_all === true || body.bulk === true,
        receipt: (body.decision_receipt ?? body.decisionReceipt ?? null) as DecisionReceipt | null,
        trustedPublicKeysPem: deps.getTrustedSignerKeys?.() ?? [],
        revokedSignerIds: new Set(
          String(process.env.AGENT_OS_REVOKED_SIGNER_IDS ?? '')
            .split(/[\r\n,;]+/)
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      });
      sendJson(res, { ok: true, ...resTriage });
    } catch (err) {
      sendProjectErr(ctx, err);
    }
    return true;
  }

  // ── GET /api/workbench/projects/:projectId/export ──
  if (sub === 'export' && !subId && method === 'GET') {
    if (!requirePairedOperator('workbench.projects.export')) return true;
    const project = deps.projectStore.getProject(activeWs, projectId);
    if (!project) {
      sendJson(res, { ok: false, error: 'Project not found.', code: 'PROJECT_NOT_FOUND' }, 404);
      return true;
    }
    const lim = parseBoundedDesktopLimit(url.searchParams.get('limit'), 250, 500);
    if (!lim.ok) {
      sendJson(res, { ok: false, error: lim.error, code: 'BOUNDED_PAGINATION_REQUIRED' }, 400);
      return true;
    }
    const rawCursor = url.searchParams.get('cursor') ?? url.searchParams.get('offset') ?? '0';
    const cursor = /^\d+$/.test(rawCursor) ? Number.parseInt(rawCursor, 10) : 0;
    const threads = deps.threadManager
      .listThreads()
      .filter((t) => t.projectId === projectId && samePath(t.projectDir, activeWs));
    const allMessages = threads.flatMap((t) => t.messages.map((m) => ({ ...m, threadId: t.threadId })));
    const page = allMessages.slice(cursor, cursor + lim.limit);
    const nextCursor = cursor + page.length < allMessages.length ? String(cursor + page.length) : null;
    sendJson(res, {
      ok: true,
      project,
      threads,
      messages: page,
      total: allMessages.length,
      truncated: nextCursor !== null,
      nextCursor,
      limit: lim.limit,
      exportedAt: new Date().toISOString(),
    });
    return true;
  }

  return false;
}
