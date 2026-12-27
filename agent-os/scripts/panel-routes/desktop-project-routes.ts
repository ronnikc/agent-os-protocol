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
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DesktopProjectError,
  DesktopProjectStore,
  ProjectContextError,
  ProjectContextSearchIndex,
  buildProjectContextItem,
  detectStaleContextSnapshot,
  browseProjectContextCatalog,
  queryProjectContextItems,
  projectContextWithdrawalIds,
  resolveProjectEffectiveBoss,
  type DecisionReceipt,
  type ProjectContextItem,
  type ProjectContextSourceKind,
  type ProjectContextTier,
  type ProjectMemberRole,
  type ProjectPlanNode,
  type ProjectOutboxRecord,
  redactOutboxForBoard,
  runIndependentWorktreeVerifiers,
  type ProjectStatus,
  type TaskVerifierContract,
  type ThreadWorkbenchManager,
} from '@agent-os-protocol/protocol-core';
import {
  ForgeError,
  ProjectForgeController,
  isFrontierRestrictedProvider,
  type ProjectForgeCandidateItem,
  type ProjectForgeGrantPurpose,
  type ProjectForgeDatasetManifest,
  type ProjectForgeSnapshot,
} from '@agent-os/forge';
import { createTaskWorktree } from '../../../packages/relay/src/worktree-manager.js';
import {
  materializeGitTreeToDirectory,
  type WorkbenchPrProvider,
} from '../../../packages/relay/src/workbench-publisher.js';
import { isRunning, stopRuns } from './desktop-execution.js';
import {
  cancelActiveWorktreeRun,
  startProjectDraft,
  startProjectWorktreeExecution,
  reviewProjectDraft,
  type ProjectDraftRuntime,
  type WorktreeEditingProfile,
} from './desktop-project-execution.js';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

export interface DesktopProjectRouteDeps {
  projectStore: DesktopProjectStore;
  projectDraftRuntime?: ProjectDraftRuntime;
  threadManager: ThreadWorkbenchManager;
  getActiveWorkspaceDir: () => string;
  operator?: OperatorRequestCheck;
  getOperatorIdentity?: () => string;
  getTrustedSignerKeys?: () => string[];
  contextIndex?: ProjectContextSearchIndex;
  forgeController?: ProjectForgeController;
  /** Phase 48 Sprint 48.0.2: resolves an explicit file-editing Desktop profile by profile_id. */
  resolveWorktreeProfile?: (profileId: string, agentId: string) => WorktreeEditingProfile | null;
  /** Phase 48 Sprint 48.0.3: GitHub Draft PR provider for linked Project single-PR publication. */
  prProvider?: WorkbenchPrProvider;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
}

const fallbackDesktopContextIndex = new ProjectContextSearchIndex();
const fallbackDesktopForgeController = new ProjectForgeController();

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
  if (err instanceof ProjectContextError) {
    ctx.sendJson(ctx.res, { ok: false, error: err.message, code: err.code, ...err.details }, err.status);
    return;
  }
  if (err instanceof ForgeError) {
    const status =
      err.code === 'FORGE_PERMISSION_DENIED' || err.code === 'FORGE_GRANT_REVOKED'
        ? 403
        : err.code === 'DATASET_NOT_FOUND' || err.code === 'GENERATION_NOT_FOUND'
          ? 404
          : err.code === 'DATASET_PREVIEW_CHANGED' || err.code === 'FORGE_SPLIT_LEAKAGE_DETECTED' || err.code === 'DATASET_SOURCE_WITHDRAWN' || err.code === 'GENERATION_QUARANTINED'
            ? 409
            : 400;
    ctx.sendJson(ctx.res, { ok: false, error: err.message, code: err.code }, status);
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
    /^\/api\/workbench\/projects(?:\/([^/]+)(?:\/(lifecycle|members|threads|attach-thread|export|board|plan|dispatch|outbox|requests|context|forge)(?:\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?)?)?)?$/,
  );
  if (!match) return false;

  const projectId = match[1] ? decodeURIComponent(match[1]) : undefined;
  const sub = match[2];
  const subId = match[3] ? decodeURIComponent(match[3]) : undefined;
  const subAction = match[4] ? decodeURIComponent(match[4]) : undefined;
  const subLeaf = match[5] ? decodeURIComponent(match[5]) : undefined;
  const contextIndex = deps.contextIndex ?? fallbackDesktopContextIndex;
  const forgeController = deps.forgeController ?? fallbackDesktopForgeController;
  const activeWs = deps.getActiveWorkspaceDir();
  const url = new URL(req.url ?? path, 'http://127.0.0.1');

  const reqWs = url.searchParams.get('workspaceDir');
  if (reqWs && !samePath(reqWs, activeWs)) {
    sendJson(res, { ok: false, error: 'Requests are limited to the active workspace.', code: 'SCOPE_MISMATCH' }, 403);
    return true;
  }

  const actorId = deps.getOperatorIdentity?.() || 'desktop-operator';
  const currentRuns = (id: string) => {
    if (!deps.projectDraftRuntime) return [];
    const board = deps.projectStore.getProjectBoard(activeWs, id, deps.threadManager);
    return (board.outbox as Omit<ProjectOutboxRecord, 'lease_token'>[])
      .filter((op) => op.status === 'active' && op.runtime_session_id);
  };

  // Commit the assignment first. Never fall back to executing repository changes in the shared checkout.
  const provisionWorktree = async (id: string, operationId: string) => {
    const op = deps.projectStore.pendingProjectWorktree(activeWs, id, operationId);
    if (!op) return null;
    const suffix = createHash('sha256').update(op.attempt_id + op.operation_id).digest('hex').slice(0, 12);
    let wt: { branch: string; worktreePath: string };
    try {
      wt = await createTaskWorktree(activeWs, `proj-${id.slice(5, 11)}-${suffix}`,
        op.assignee_agent_id.replace(/[^a-z0-9_-]/gi, '-').slice(0, 20));
    } catch {
      return deps.projectStore.settleProjectWorktree(op, deps.threadManager, null);
    }
    return deps.projectStore.settleProjectWorktree(op, deps.threadManager, { branch: wt.branch, worktreePath: wt.worktreePath });
  };

  const requirePairedOperator = (action = 'workbench.projects.mutate'): boolean => {
    return !refuseWithoutOperator(ctx, deps.operator, action);
  };

  /** Same-origin GET requests from browsers omit `Origin` header, so accept `hasOperatorSession` (secret header) or full `isOperatorBrowserRequest`. */
  const requirePairedOperatorRead = (action = 'workbench.projects.read'): boolean => {
    if (deps.operator?.isOperatorBrowserRequest(req)) return true;
    if (deps.operator?.hasOperatorSession?.(req)) {
      const sfs = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
      if (!sfs || sfs === 'same-origin' || sfs === 'none') return true;
    }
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
      const running = action === 'resume' ? [] : currentRuns(projectId);
      const updated = deps.projectStore.transitionLifecycle(
        activeWs,
        projectId,
        action as 'pause' | 'resume' | 'complete' | 'archive',
        expectedRevision,
        actorId,
        deps.threadManager,
      );
      if (deps.projectDraftRuntime) {
        for (const op of running) stopRuns(deps.projectDraftRuntime.stateDir, op.runtime_session_id!);
      }
      if (action === 'archive') {
        contextIndex.invalidateProjectCache(updated.lobby_id, projectId);
      }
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
        contextIndex.evictPrincipal(updated.lobby_id, projectId, subId);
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
      if (deps.projectDraftRuntime) {
        for (const op of board.outbox as Omit<ProjectOutboxRecord, 'lease_token'>[]) {
          if (op.status === 'active' && op.runtime_session_id && !isRunning(deps.projectDraftRuntime.stateDir, op.runtime_session_id)) {
            // Present interrupted work honestly after a restart. Never re-run implicitly from a GET.
            op.status = 'blocked';
            op.blocked_reason = 'local_run_interrupted';
          }
        }
      }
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
    if (node.deliverable_kind === 'code_repo' && !pre.replayed && body.create_worktree === false) {
      sendJson(res, { ok: false, error: 'Repository changes require an isolated worktree.', code: 'WORKTREE_REQUIRED' }, 409);
      return true;
    }
    try {
      const resDisp = deps.projectStore.dispatchWorkUnit(activeWs, projectId, deps.threadManager, {
        actorId,
        idempotencyKey,
        node,
        repoSha: typeof body.repo_sha === 'string' ? body.repo_sha : null,
        worktree: null,
      });
      if (!resDisp.replayed) {
        const prepared = await provisionWorktree(projectId, resDisp.outbox.operation_id);
        if (prepared) {
          resDisp.outbox = prepared;
          resDisp.childThread = deps.threadManager.getThread(prepared.child_thread_id) ?? resDisp.childThread;
        }
      }
      if (resDisp.outbox.blocked_reason === 'worktree_create_failed') {
        sendJson(res, { ok: false, code: 'WORKTREE_CREATE_FAILED', error: 'Fix the Git checkout and resume the blocked operation.', outbox: resDisp.outbox }, 409);
        return true;
      }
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

  if (projectId && sub === 'outbox' && subId && (subAction === 'start' || subAction === 'accept' || subAction === 'review') && method === 'POST') {
    if (!requirePairedOperator(`workbench.projects.${subAction}`)) return true;
    const body = await readJsonBody();
    if (!body) return true;
    const revision = body.expected_assignment_revision;
    if (body.confirmed !== true || !Number.isSafeInteger(revision)) {
      sendJson(res, { ok: false, code: 'PROJECT_CONFIRMATION_REQUIRED', error: 'Confirm this specific assignment and its revision.' }, 400);
      return true;
    }
    try {
      if (subAction === 'accept') {
        const report = deps.projectStore.acceptLocalDraft(activeWs, projectId, subId, revision, String(body.output_digest ?? ''), deps.threadManager);
        for (const id of report.promotedOperationIds) await provisionWorktree(projectId, id);
        sendJson(res, { ok: true, outbox: redactOutboxForBoard(report.outbox) });
      } else {
        if (!deps.projectDraftRuntime) throw new DesktopProjectError('LOCAL_AGENT_UNAVAILABLE', 'Open Desktop with a bound local agent.', 409);
        if (subAction === 'review' && (body.review_verdict !== undefined || body.reviewVerdict !== undefined || body.verdict !== undefined)) {
          throw new DesktopProjectError('REVIEWER_VERDICT_REQUIRED', 'Only the assigned local reviewer can return a verdict.', 400);
        }
        const runDraft = subAction === 'review' ? reviewProjectDraft : startProjectDraft;
        const outbox = await runDraft({
          digest: typeof body.output_digest === 'string' ? body.output_digest : '',
          workspaceDir: activeWs, projectId, operationId: subId, expectedRevision: revision,
          runtime: deps.projectDraftRuntime, store: deps.projectStore, manager: deps.threadManager,
          getWorkspace: deps.getActiveWorkspaceDir, onEvent: deps.onEvent,
          onPromoted: async (ids) => {
            for (const id of ids) await provisionWorktree(projectId, id);
          },
        });
        sendJson(res, { ok: true, outbox }, 202);
      }
    } catch (err) {
      sendProjectErr(ctx, err);
    }
    return true;
  }

  // ── Phase 48 / Sprint 48.0.2 — Explicit Isolated Worktree Execution & Independent AOS Verification ──
  if (projectId && sub === 'outbox' && subId && subAction === 'execute-worktree' && method === 'POST') {
    if (!requirePairedOperator('workbench.projects.execute-worktree')) return true;
    const body = await readJsonBody();
    if (!body) return true;
    const revision = Number(body.expected_assignment_revision ?? body.expectedAssignmentRevision);
    if (body.confirmed !== true || !Number.isSafeInteger(revision)) {
      sendJson(res, { ok: false, code: 'PROJECT_CONFIRMATION_REQUIRED', error: 'Confirm this specific assignment and its revision.' }, 400);
      return true;
    }
    try {
      const board = deps.projectStore.getProjectBoard(activeWs, projectId, deps.threadManager);
      const op = (board.outbox as Omit<ProjectOutboxRecord, 'lease_token'>[]).find((o) => o.operation_id === subId);
      if (!op) throw new DesktopProjectError('OUTBOX_NOT_FOUND', `Outbox "${subId}" not found.`, 404);
      const profileId = String(body.profile_id ?? body.profileId ?? '').trim() || 'text-only-default';
      const resolvedProfile: WorktreeEditingProfile =
        deps.resolveWorktreeProfile?.(profileId, op.assignee_agent_id) ?? {
          profileId,
          kind: 'text_only',
          label: `${profileId} (text-only local draft)`,
          modelId: op.provider_profile || 'local-text',
          localOnlyCapable: true,
        };
      const verifiers = Array.isArray(body.verifiers) ? (body.verifiers as TaskVerifierContract[]) : [];
      const result = await startProjectWorktreeExecution({
        workspaceDir: activeWs,
        projectId,
        operationId: subId,
        expectedRevision: revision,
        profile: resolvedProfile,
        verifiers,
        timeoutMs: typeof body.timeout_ms === 'number' ? body.timeout_ms : undefined,
        store: deps.projectStore,
        manager: deps.threadManager,
        getWorkspace: deps.getActiveWorkspaceDir,
        stateDir: deps.projectDraftRuntime?.stateDir,
        onEvent: deps.onEvent,
      });
      sendJson(res, { ok: true, ...result }, 200);
    } catch (err) {
      sendProjectErr(ctx, err);
    }
    return true;
  }

  if (projectId && sub === 'outbox' && subId && subAction === 'verify' && method === 'POST') {
    if (!requirePairedOperator('workbench.projects.verify')) return true;
    const body = await readJsonBody();
    if (!body) return true;
    try {
      const board = deps.projectStore.getProjectBoard(activeWs, projectId, deps.threadManager);
      const op = (board.outbox as Omit<ProjectOutboxRecord, 'lease_token'>[]).find((o) => o.operation_id === subId);
      if (!op || !op.worktree_path) {
        throw new DesktopProjectError('WORKTREE_REQUIRED', 'Dedicated worktree required for independent AOS verification.', 409);
      }
      const verifiers = Array.isArray(body.verifiers) ? (body.verifiers as TaskVerifierContract[]) : [];
      if (!verifiers.length) {
        throw new DesktopProjectError('VERIFIER_CONTRACT_REQUIRED', 'At least one TaskVerifierContract is required.', 400);
      }
      const verification = runIndependentWorktreeVerifiers({
        taskId: op.task_id,
        worktreeDir: op.worktree_path,
        verifiers,
      });
      sendJson(res, { ok: true, verification }, 200);
    } catch (err) {
      sendProjectErr(ctx, err);
    }
    return true;
  }

  // ── Phase 48 / Sprint 48.0.3 — Exact-Tree Separate Review, Hunk Retest, Single-PR Draft Publication & Delivery Record v1 ──
  if (projectId && sub === 'outbox' && subId && subAction === 'review-selection' && method === 'POST') {
    if (!requirePairedOperator('workbench.projects.review-selection')) return true;
    const body = await readJsonBody();
    if (!body) return true;
    try {
      const reviewed = deps.projectStore.recordReviewedSelection(activeWs, projectId, {
        operationId: subId,
        expectedAssignmentRevision: Number(body.expected_assignment_revision ?? body.expectedAssignmentRevision),
        reviewerId: String(body.reviewer_id ?? body.reviewerId ?? actorId),
        reviewedSelectionDigest: String(body.reviewed_selection_digest ?? body.reviewedSelectionDigest ?? ''),
        selectedFiles: Array.isArray(body.selected_files) ? body.selected_files.map(String) : undefined,
      });
      sendJson(res, { ok: true, ...reviewed }, reviewed.retestRequired ? 409 : 200);
    } catch (err) {
      sendProjectErr(ctx, err);
    }
    return true;
  }

  if (projectId && sub === 'outbox' && subId && subAction === 'retest-selection' && method === 'POST') {
    if (!requirePairedOperator('workbench.projects.retest-selection')) return true;
    const body = await readJsonBody();
    if (!body) return true;
    const tmpCheckout = mkdtempSync(join(tmpdir(), 'aos-selection-retest-'));
    try {
      const board = deps.projectStore.getProjectBoard(activeWs, projectId, deps.threadManager);
      const op = (board.outbox as Omit<ProjectOutboxRecord, 'lease_token'>[]).find((o) => o.operation_id === subId);
      if (!op || !op.worktree_path) {
        throw new DesktopProjectError('WORKTREE_REQUIRED', 'Dedicated worktree required to retest trimmed selection.', 409);
      }
      const verifiers = Array.isArray(body.verifiers) ? (body.verifiers as TaskVerifierContract[]) : [];
      if (!verifiers.length) {
        throw new DesktopProjectError('VERIFIER_CONTRACT_REQUIRED', 'At least one TaskVerifierContract is required.', 400);
      }
      const treeOid = typeof body.tree_oid === 'string' && body.tree_oid.trim() ? body.tree_oid.trim() : null;
      const targetDir = treeOid ? tmpCheckout : op.worktree_path;
      if (treeOid) {
        await materializeGitTreeToDirectory(op.worktree_path, treeOid, tmpCheckout);
      }
      const verification = runIndependentWorktreeVerifiers({
        taskId: op.task_id,
        worktreeDir: targetDir,
        verifiers,
      });
      const expectedDigest = String(body.reviewed_selection_digest ?? body.reviewedSelectionDigest ?? verification.testedTreeSha256);
      const saved = deps.projectStore.recordSelectionRetestVerdict(activeWs, projectId, deps.threadManager, {
        operationId: subId,
        expectedAssignmentRevision: Number(body.expected_assignment_revision ?? body.expectedAssignmentRevision ?? op.assignment_revision),
        reviewedSelectionDigest: expectedDigest,
        passed: verification.passed,
        verdicts: verification.verdicts,
        summary: verification.passed
          ? `Independent AOS retest passed on trimmed selection (${verification.verdicts.length} check(s)).`
          : `Independent AOS retest failed on trimmed selection: ${verification.failedVerifierIds.join(', ')}.`,
      });
      sendJson(res, { ok: true, outbox: redactOutboxForBoard(saved.outbox), verification }, verification.passed ? 200 : 409);
    } catch (err) {
      sendProjectErr(ctx, err);
    } finally {
      try { rmSync(tmpCheckout, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); } catch { /* ignore */ }
    }
    return true;
  }

  if (projectId && sub === 'outbox' && subId && subAction === 'publish-draft-pr' && method === 'POST') {
    if (!requirePairedOperator('workbench.projects.publish-draft-pr')) return true;
    const body = await readJsonBody();
    if (!body) return true;
    try {
      const targetRepo = String(body.target_repo ?? body.targetRepo ?? 'https://github.com/example/repo');
      const targetBaseBranch = String(body.target_base_branch ?? body.targetBaseBranch ?? 'main');
      const expectedRev = Number(body.expected_assignment_revision ?? body.expectedAssignmentRevision);
      const receipt = (body.decision_receipt ?? body.decisionReceipt ?? null) as DecisionReceipt | null;
      const intent = deps.projectStore.beginDraftPrPublishIntent(activeWs, projectId, {
        operationId: subId,
        expectedAssignmentRevision: expectedRev,
        targetRepo,
        targetBaseBranch,
        receipt,
        trustedPublicKeysPem: deps.getTrustedSignerKeys?.() ?? [],
        revokedSignerIds: new Set(
          String(process.env.AGENT_OS_REVOKED_SIGNER_IDS ?? '')
            .split(/[\r\n,;]+/)
            .map((s) => s.trim())
            .filter(Boolean),
        ),
        reviewerId: typeof body.reviewer_id === 'string' ? body.reviewer_id : undefined,
      });

      if (intent.alreadyPublished) {
        const existingRec = deps.projectStore.getDeliveryRecord(activeWs, projectId, subId);
        sendJson(res, { ok: true, reconciled: true, outbox: redactOutboxForBoard(intent.outbox), deliveryRecord: existingRec }, 200);
        return true;
      }

      if (!deps.prProvider) {
        throw new DesktopProjectError('PR_PROVIDER_UNAVAILABLE', 'Configure a GitHub PR provider to publish Draft PRs.', 503);
      }

      const headSha = String(body.head_sha ?? body.headSha ?? intent.outbox.tested_tree_sha256 ?? '0'.repeat(40));
      const baseSha = String(body.base_sha ?? body.baseSha ?? intent.outbox.repo_sha ?? '0'.repeat(40));
      const target = {
        destination: String(body.destination ?? 'origin'),
        remoteUrl: targetRepo,
        headBranch: intent.publishBranch,
        headSha,
        baseBranch: targetBaseBranch,
      };
      // Crash-recovery single-PR reconciliation: query existing PR for deterministic branch BEFORE creating!
      const existingPr = await deps.prProvider.findExistingPr(target);
      const pr = existingPr ?? (await deps.prProvider.createPr({
        ...target,
        title: String(body.pr_title ?? body.prTitle ?? `Draft: ${intent.outbox.work_unit_id}`),
        body: `Agent OS Protocol Phase 48 verified Draft PR (operation=${intent.publishOpId}, selection=${intent.outbox.reviewed_selection_digest}).`,
        treeOid: intent.outbox.reviewed_selection_digest!,
        receiptDigest: receipt!.payload_digest,
        draft: true,
      }));

      const completed = deps.projectStore.completeDraftPrPublication(activeWs, projectId, deps.threadManager, {
        operationId: subId,
        expectedAssignmentRevision: expectedRev,
        publishOpId: intent.publishOpId,
        receiptDigest: receipt!.payload_digest,
        prNumber: pr.prNumber,
        prUrl: pr.prUrl,
        baseSha,
        prHeadSha: headSha,
        selectedFiles: Array.isArray(body.selected_files) ? body.selected_files.map(String) : intent.outbox.target_paths,
      });
      sendJson(
        res,
        {
          ok: true,
          reconciled: Boolean(existingPr),
          draft: true,
          outbox: redactOutboxForBoard(completed.outbox),
          deliveryRecord: completed.deliveryRecord,
        },
        200,
      );
    } catch (err) {
      sendProjectErr(ctx, err);
    }
    return true;
  }

  if (projectId && sub === 'outbox' && subId && subAction === 'delivery-record' && method === 'GET') {
    if (!requirePairedOperatorRead('workbench.projects.delivery-record')) return true;
    const rec = deps.projectStore.getDeliveryRecord(activeWs, projectId, subId);
    if (!rec) {
      sendJson(res, { ok: false, code: 'DELIVERY_RECORD_NOT_FOUND', error: 'No Delivery Record v1 recorded for this work unit yet.' }, 404);
      return true;
    }
    sendJson(res, { ok: true, deliveryRecord: rec }, 200);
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
      for (const id of [...rep.promotedOperationIds]) {
        const prepared = await provisionWorktree(projectId, id);
        if (prepared && prepared.status !== 'active') rep.promotedOperationIds = rep.promotedOperationIds.filter((v) => v !== id);
      }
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
      const running = currentRuns(projectId).find((op) => op.operation_id === subId);
      const promotedOperationIds: string[] = [];
      const updated = deps.projectStore.controlOutboxUnit(activeWs, projectId, {
        threadManager: deps.threadManager, promotedOperationIds,
        operationId: subId,
        action: body.action,
        expectedAssignmentRevision: Number(body.expected_assignment_revision ?? body.expectedAssignmentRevision),
        nextAssigneeAgentId: body.next_assignee_agent_id ?? body.nextAssigneeAgentId,
        nextBillingMode: body.next_billing_mode ?? body.nextBillingMode,
        explicitBillingSwitchApproved: body.explicit_billing_switch_approved === true || body.explicitBillingSwitchApproved === true,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      });
      if (running?.runtime_session_id && deps.projectDraftRuntime) stopRuns(deps.projectDraftRuntime.stateDir, running.runtime_session_id);
      if (body.action === 'cancel' || body.action === 'pause' || body.action === 'reassign') {
        cancelActiveWorktreeRun(subId);
      }
      for (const id of promotedOperationIds) await provisionWorktree(projectId, id);
      const prepared = await provisionWorktree(projectId, updated.operation_id);
      sendJson(res, { ok: true, outbox: prepared ?? updated });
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
      if (resTriage.resumedOperationId) {
        const prepared = await provisionWorktree(projectId, resTriage.resumedOperationId);
        if (prepared && prepared.status !== 'active') resTriage.resumedOperationId = null;
      }
      sendJson(res, { ok: true, ...resTriage });
    } catch (err) {
      sendProjectErr(ctx, err);
    }
    return true;
  }

  const canAccessDesktopThread = (principalId: string) => (tid: string): boolean => {
    const th = deps.threadManager.getThread(tid);
    if (!th || th.projectId !== projectId || !samePath(th.projectDir, activeWs)) return false;
    if (principalId !== actorId && Array.isArray(th.assignedAgents) && th.assignedAgents.length > 0) {
      return th.assignedAgents.includes(principalId);
    }
    return true;
  };

  const canReadDesktopContextItem = (item: ProjectContextItem, principalId: string, lobbyId: string): boolean => {
    if (item.project_id !== projectId || item.lobby_id !== lobbyId) return false;
    const canTh = canAccessDesktopThread(principalId);
    const reqThreads = new Set<string>();
    if (item.source_thread_id) reqThreads.add(item.source_thread_id);
    if (item.scope.startsWith('thread:')) {
      const tid = item.scope.slice('thread:'.length).trim();
      if (tid) reqThreads.add(tid);
    }
    for (const tid of item.required_thread_ids ?? []) reqThreads.add(tid);
    for (const tid of reqThreads) {
      if (!canTh(tid)) return false;
    }
    if (Array.isArray(item.strictest_acl_principals) && !item.strictest_acl_principals.includes(principalId)) {
      return false;
    }
    return true;
  };

  // ── Phase 47 WP-C: Desktop Canonical `project:<id>` Context & Controlled Local Forge Routes ──
  if (projectId && sub === 'context') {
    // H1: Protect Desktop context reads (session secret) & writes (session secret + same-origin Origin)!
    if (method === 'GET') {
      if (!requirePairedOperatorRead('workbench.projects.context.read')) return true;
    } else if (!requirePairedOperator('workbench.projects.context')) {
      return true;
    }
    const project = deps.projectStore.getProject(activeWs, projectId);
    if (!project) {
      sendJson(res, { ok: false, error: 'Project not found in active workspace.', code: 'PROJECT_NOT_FOUND' }, 404);
      return true;
    }

    const isDesktopPrincipalInProject = (principalId: string): boolean =>
      principalId === actorId
      || project.selected_roster_ids.includes(principalId)
      || project.members.some((m) => m.principalId === principalId && m.status === 'active');

    if (!subId && method === 'GET') {
      const requestedAsAgent = url.searchParams.get('as_agent_id')?.trim() || '';
      if (requestedAsAgent && !isDesktopPrincipalInProject(requestedAsAgent)) {
        sendJson(res, { ok: false, error: `Agent "${requestedAsAgent}" is not on project "${projectId}" roster.`, code: 'AGENT_NOT_IN_PROJECT_ROSTER' }, 403);
        return true;
      }
      const principalId = String(requestedAsAgent || actorId).trim();
      const allItems = deps.projectStore.listContextItems(activeWs, projectId);
      const tiersRaw = url.searchParams.get('tiers');
      const tiers = tiersRaw ? (tiersRaw.split(',').map((s) => s.trim()).filter(Boolean) as ProjectContextTier[]) : undefined;
      const dest: 'local_device' | 'external_provider' = url.searchParams.get('destination_boundary') === 'external_provider' ? 'external_provider' : 'local_device';
      const access = {
        project,
        items: allItems,
        principalId,
        canAccessThread: canAccessDesktopThread(principalId),
        query: url.searchParams.get('q') ?? undefined,
        tiers,
        includeSuperseded: url.searchParams.get('include_superseded') === '1',
        destinationBoundary: dest,
        externalProviderHost: url.searchParams.get('provider_host') ?? undefined,
        projectLocalOnly: url.searchParams.get('local_only') === '1',
        limit: Number(url.searchParams.get('limit') ?? 25),
      };
      if (url.searchParams.get('catalog') === '1') {
        const page = browseProjectContextCatalog({ ...access, offset: Number(url.searchParams.get('offset') ?? 0) });
        sendJson(res, { ok: true, ...page });
        return true;
      }
      const result = queryProjectContextItems({ ...access, maxTokens: Number(url.searchParams.get('max_tokens') ?? 2000) });
      contextIndex.cacheStore(
        project.lobby_id,
        projectId,
        principalId,
        `${url.searchParams.get('q') ?? ''}:${dest}`,
        result.snapshot.context_snapshot_digest,
        result.items.map((i) => i.item_id),
      );
      sendJson(res, { ok: true, items: result.items, total_accessible: result.totalAccessible, snapshot: result.snapshot });
      return true;
    }

    if (!subId && method === 'POST') {
      const body = await readJsonBody();
      if (!body) return true;
      try {
        const requestedAsAgent = typeof body.as_agent_id === 'string' ? body.as_agent_id.trim() : '';
        if (requestedAsAgent && !isDesktopPrincipalInProject(requestedAsAgent)) {
          sendJson(res, { ok: false, error: `Agent "${requestedAsAgent}" is not on project "${projectId}" roster.`, code: 'AGENT_NOT_IN_PROJECT_ROSTER' }, 403);
          return true;
        }
        const effectivePrincipal = requestedAsAgent || actorId;
        // H1: Validate BOTH `body.scope` (`thread:<id>`) and `body.source_thread_id`!
        const fromField = typeof body.source_thread_id === 'string' && body.source_thread_id.trim() ? body.source_thread_id.trim() : null;
        const fromScope = typeof body.scope === 'string' && body.scope.trim().startsWith('thread:')
          ? body.scope.trim().slice('thread:'.length).trim() || null
          : null;
        if (fromField && fromScope && fromField !== fromScope) {
          sendJson(res, { ok: false, error: 'Conflicting scope thread and source_thread_id.', code: 'SCOPE_TUPLE_MISMATCH' }, 400);
          return true;
        }
        const sourceThreadId = fromField ?? fromScope;
        if (sourceThreadId) {
          const th = deps.threadManager.getThread(sourceThreadId);
          if (!th || th.projectId !== projectId || !samePath(th.projectDir, activeWs)) {
            sendJson(res, { ok: false, error: `Source thread "${sourceThreadId}" does not belong to project "${projectId}".`, code: 'SCOPE_MISMATCH' }, 403);
            return true;
          }
          if (!canAccessDesktopThread(effectivePrincipal)(sourceThreadId)) {
            sendJson(res, { ok: false, error: `Actor "${effectivePrincipal}" lacks ACL access to thread "${sourceThreadId}".`, code: 'CONTEXT_ACL_DENIED' }, 403);
            return true;
          }
        }
        let supersedesItem: ProjectContextItem | null = null;
        if (typeof body.supersedes_item_id === 'string' && body.supersedes_item_id.trim()) {
          supersedesItem = deps.projectStore.getContextItem(activeWs, projectId, body.supersedes_item_id.trim()) ?? null;
          if (!supersedesItem) {
            sendJson(res, { ok: false, error: `Supersede target "${body.supersedes_item_id}" not found.`, code: 'CONTEXT_ITEM_NOT_FOUND' }, 404);
            return true;
          }
          if (!canReadDesktopContextItem(supersedesItem, effectivePrincipal, project.lobby_id)) {
            sendJson(res, { ok: false, error: `Cannot supersede restricted item "${supersedesItem.item_id}".`, code: 'CONTEXT_ACL_DENIED' }, 403);
            return true;
          }
        }
        const derivedFromItems: ProjectContextItem[] = [];
        if (Array.isArray(body.derived_from_item_ids)) {
          for (const rawId of body.derived_from_item_ids) {
            const p = deps.projectStore.getContextItem(activeWs, projectId, String(rawId));
            if (!p || p.withdrawn_at) {
              sendJson(res, { ok: false, error: `Source context item "${String(rawId)}" not found or withdrawn.`, code: 'CONTEXT_ITEM_NOT_FOUND' }, 404);
              return true;
            }
            if (!canReadDesktopContextItem(p, effectivePrincipal, project.lobby_id)) {
              sendJson(res, { ok: false, error: `Cannot derive summary from restricted item "${p.item_id}".`, code: 'CONTEXT_ACL_DENIED' }, 403);
              return true;
            }
            derivedFromItems.push(p);
          }
        }
        const rawProv = typeof body.model_provider_id === 'string' && body.model_provider_id.trim() ? body.model_provider_id.trim() : null;
        const effectiveRights = isFrontierRestrictedProvider(rawProv)
          ? 'frontier_provider_restricted'
          : (requestedAsAgent && (!body.rights_classification || body.rights_classification === 'owned_permitted')
              ? 'unknown'
              : body.rights_classification);
        const built = buildProjectContextItem(project, {
          scope: typeof body.scope === 'string' ? body.scope : undefined,
          sourceThreadId,
          tier: (body.tier ?? 'reviewed_knowledge') as ProjectContextTier,
          sourceKind: (body.source_kind ?? (requestedAsAgent ? 'task_handoff' : 'human_pinned')) as ProjectContextSourceKind,
          sourceRef: String(body.source_ref ?? `thread:${project.root_thread_id}`),
          contributorId: effectivePrincipal,
          modelProviderId: rawProv,
          approvalState: requestedAsAgent ? 'draft' : body.approval_state,
          rightsClassification: effectiveRights,
          title: String(body.title ?? ''),
          content: String(body.content ?? ''),
          tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
          supersedesItem,
          derivedFromItems,
          explicitAclPrincipals: Array.isArray(body.acl_principals) ? body.acl_principals.map(String) : null,
          localOnly: body.local_only === true,
          allowDirectApprove: !requestedAsAgent,
        });
        const saved = deps.projectStore.upsertContextItem(activeWs, projectId, built, supersedesItem?.item_id ?? null);
        if (supersedesItem) contextIndex.evictItem(project.lobby_id, projectId, supersedesItem.item_id);
        contextIndex.indexItem(saved);
        deps.onEvent?.('project_context_published', { projectId, itemId: saved.item_id, tier: saved.tier });
        sendJson(res, { ok: true, item: saved }, 201);
      } catch (err) {
        sendProjectErr(ctx, err);
      }
      return true;
    }

    if (subId === 'snapshot' && !subAction && method === 'POST') {
      const body = await readJsonBody();
      if (!body) return true;
      const allItems = deps.projectStore.listContextItems(activeWs, projectId);
      if (Array.isArray(body.expected_refs) && body.expected_refs.length > 0) {
        const staleness = detectStaleContextSnapshot(body.expected_refs.map(String), allItems);
        if (staleness.stale) {
          sendJson(res, { ok: false, error: 'Pinned dispatch context snapshot is stale.', code: 'CONTEXT_SUPERSEDED', ...staleness }, 409);
          return true;
        }
      }
      const requestedAsAgent = typeof body.as_agent_id === 'string' && body.as_agent_id.trim() ? body.as_agent_id.trim() : '';
      if (requestedAsAgent && !isDesktopPrincipalInProject(requestedAsAgent)) {
        sendJson(res, { ok: false, error: `Agent "${requestedAsAgent}" is not on project "${projectId}" roster.`, code: 'AGENT_NOT_IN_PROJECT_ROSTER' }, 403);
        return true;
      }
      const principalId = requestedAsAgent || actorId;
      const result = queryProjectContextItems({
        project,
        items: allItems,
        principalId,
        canAccessThread: canAccessDesktopThread(principalId),
        query: typeof body.query === 'string' ? body.query : undefined,
        destinationBoundary: body.destination_boundary === 'external_provider' ? 'external_provider' : 'local_device',
        externalProviderHost: typeof body.provider_host === 'string' ? body.provider_host : undefined,
        projectLocalOnly: body.local_only === true,
        limit: typeof body.limit === 'number' ? body.limit : 25,
        maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens : 2000,
      });
      sendJson(res, { ok: true, snapshot: result.snapshot, items: result.items });
      return true;
    }

    if (subId && subAction === 'withdraw' && !subLeaf && method === 'POST') {
      if (project.status === 'archived') {
        sendJson(res, { ok: false, error: `Project "${projectId}" is archived and read-only.`, code: 'PROJECT_ARCHIVED' }, 409);
        return true;
      }
      const body = await readJsonBody();
      if (!body) return true;
      const latest = deps.projectStore.getForgeSnapshot();
      if (latest) forgeController.importSnapshot(latest as unknown as ProjectForgeSnapshot);
      const reason = String(body.reason ?? 'withdrawn_by_operator');
      const ids = projectContextWithdrawalIds(deps.projectStore.listContextItems(activeWs, projectId), subId);
      let withdrawn: ProjectContextItem | undefined;
      const quarantined = new Set<string>();
      const affected = new Set<string>();
      for (const id of ids) {
        const item = deps.projectStore.withdrawContextItem(activeWs, projectId, id, actorId, reason);
        if (!item) continue;
        if (id === subId) withdrawn = item;
        contextIndex.evictItem(project.lobby_id, projectId, id);
        const impact = forgeController.withdrawSourceOrGrant({ lobbyId: project.lobby_id, projectId, sourceId: id, reason });
        for (const generation of impact.quarantined_generation_ids) quarantined.add(generation);
        for (const dataset of impact.affected_dataset_ids) affected.add(dataset);
      }
      if (!withdrawn) {
        sendJson(res, { ok: false, error: `Context item "${subId}" not found.`, code: 'CONTEXT_ITEM_NOT_FOUND' }, 404);
        return true;
      }
      sendJson(res, { ok: true, item: withdrawn, evicted_from_index: true, withdrawn_item_ids: ids,
        quarantined_generation_ids: [...quarantined], affected_dataset_ids: [...affected] });
      return true;
    }
  }

  if (projectId && sub === 'forge') {
    if (method === 'GET') {
      if (!requirePairedOperatorRead('workbench.projects.forge.read')) return true;
    } else if (!requirePairedOperator('workbench.projects.forge')) {
      return true;
    }
    const project = deps.projectStore.getProject(activeWs, projectId);
    if (!project) {
      sendJson(res, { ok: false, error: 'Project not found in active workspace.', code: 'PROJECT_NOT_FOUND' }, 404);
      return true;
    }

    // Sibling desktop panels share the durable store. Refresh grants/context/manifests
    // immediately before every synchronous operation (including after async readJsonBody()).
    let current = new Map<string, ReturnType<typeof deps.projectStore.listContextItems>[number]>();
    let manifests: ProjectForgeDatasetManifest[] = [];
    const reloadForgeState = () => {
      const latest = deps.projectStore.getForgeSnapshot();
      if (latest) forgeController.importSnapshot(latest as unknown as ProjectForgeSnapshot);
      current = new Map(deps.projectStore.listContextItems(activeWs, projectId).map((it) => [it.item_id, it]));
      manifests = forgeController.listManifests(project.lobby_id, projectId);
    };
    reloadForgeState();
    const accessible = (manifest: ProjectForgeDatasetManifest, agentId?: string) =>
      manifest.created_by === actorId && !manifest.withdrawn_sources.length && !manifest.revoked_grants?.length
      && manifest.source_refs.every((ref) => {
        const item = current.get(ref.source_id);
        return item && item.revision === ref.source_revision && !item.withdrawn_at && item.conflict_status === 'clean'
          && (item.approval_state === 'reviewed' || item.approval_state === 'approved')
          && item.rights_classification === ref.rights_status
          && canReadDesktopContextItem(item, actorId, project.lobby_id)
          && (!agentId || canReadDesktopContextItem(item, agentId, project.lobby_id));
      });
    const requireDataset = (datasetId: string, agentId?: string, digest?: string) => {
      const manifest = manifests.find((m) => m.dataset_id === datasetId);
      if (!manifest) throw new ForgeError('DATASET_NOT_FOUND', 'Dataset not found in this project.');
      if (!accessible(manifest, agentId) || (digest !== undefined && manifest.dataset_digest !== digest)) {
        throw new ForgeError('FORGE_PERMISSION_DENIED', 'Dataset sources are no longer available to this operator or agent.');
      }
    };
    const requireGeneration = (generationId: string | null) => {
      if (!generationId) return;
      const gen = forgeController.listGenerations(project.lobby_id, projectId).find((g) => g.generation_id === generationId);
      if (!gen) throw new ForgeError('GENERATION_NOT_FOUND', 'Generation not found in this project.');
      if (gen.status === 'quarantined') throw new ForgeError('GENERATION_QUARANTINED', 'This generation has been quarantined.');
      if (!project.selected_roster_ids.includes(gen.agent_id)) {
        throw new ForgeError('FORGE_PERMISSION_DENIED', 'Generation agent is no longer in the project roster.');
      }
      requireDataset(gen.dataset_id, gen.agent_id);
    };

    if (subId === 'grants') {
      if (!subAction && method === 'GET') {
        sendJson(res, {
          ok: true,
          grants: forgeController.listGrants(project.lobby_id, projectId),
          manifests: manifests.map((m) => {
            const available = project.status !== 'archived' && accessible(m);
            return { ...m, available, sample_redacted_preview: available ? m.sample_redacted_preview : [] };
          }),
          generations: forgeController.listGenerations(project.lobby_id, projectId),
          hardware: forgeController.localTrainingCapability(),
          default_capture_enabled: false,
        });
        return true;
      }
      if (!subAction && method === 'POST') {
        if (project.status === 'archived') {
          sendJson(res, { ok: false, error: `Project "${projectId}" is archived and read-only.`, code: 'PROJECT_ARCHIVED' }, 409);
          return true;
        }
        const body = await readJsonBody();
        if (!body) return true;
        reloadForgeState();
        const callerIsBossOrAgent =
          body.actor_kind === 'boss'
          || typeof body.as_agent_id === 'string'
          || actorId === project.boss_agent_id
          || project.selected_roster_ids.includes(actorId);
        if (callerIsBossOrAgent) {
          sendJson(res, { ok: false, error: 'Only the authenticated human desktop operator may issue Project Forge grants.', code: 'FORGE_PERMISSION_DENIED' }, 403);
          return true;
        }
        try {
          const targetAgentId = typeof body.target_agent_id === 'string' ? body.target_agent_id.trim() : '';
          if (body.purpose === 'project:local_train' && (!targetAgentId || !project.selected_roster_ids.includes(targetAgentId))) {
            sendJson(res, { ok: false, error: 'Choose a roster agent for this training run.', code: 'AGENT_NOT_IN_PROJECT_ROSTER' }, 400);
            return true;
          }
          if (typeof body.dataset_id === 'string' && body.dataset_id) {
            requireDataset(body.dataset_id, body.purpose === 'project:local_train' ? targetAgentId : undefined,
              typeof body.dataset_digest === 'string' ? body.dataset_digest : undefined);
          }
          if (body.purpose === 'project:model_activate' && typeof body.target_generation_id === 'string') {
            requireGeneration(body.target_generation_id);
          }
          const grant = forgeController.issueGrant({
            targetAgentId,
            projectId,
            lobbyId: project.lobby_id,
            purpose: body.purpose as ProjectForgeGrantPurpose,
            grantedBy: actorId,
            actorKind: 'human',
            datasetId: typeof body.dataset_id === 'string' ? body.dataset_id : null,
            datasetDigest: typeof body.dataset_digest === 'string' ? body.dataset_digest : null,
            targetGenerationId: typeof body.target_generation_id === 'string' ? body.target_generation_id : null,
            allowedProviders: Array.isArray(body.allowed_providers) ? body.allowed_providers.map(String) : null,
            ttlMs: typeof body.ttl_ms === 'number' ? body.ttl_ms : undefined,
          });
          sendJson(res, { ok: true, grant }, 201);
        } catch (err) {
          sendProjectErr(ctx, err);
        }
        return true;
      }
      if (subAction && !subLeaf && method === 'DELETE') {
        if (project.status === 'archived') {
          sendJson(res, { ok: false, error: `Project "${projectId}" is archived and read-only.`, code: 'PROJECT_ARCHIVED' }, 409);
          return true;
        }
        const impact = forgeController.withdrawSourceOrGrant({
          lobbyId: project.lobby_id,
          projectId,
          grantId: subAction,
          reason: 'revoked_by_operator',
        });
        if (!impact.grant_found) {
          sendJson(res, { ok: false, error: `Forge grant "${subAction}" not found in project "${projectId}".`, code: 'FORGE_GRANT_NOT_FOUND' }, 404);
          return true;
        }
        sendJson(res, { ok: true, revoked: true, grant_id: subAction, ...impact });
        return true;
      }
    }

    if (subId === 'dataset' && method === 'POST') {
      if (project.status === 'archived') {
        sendJson(res, { ok: false, error: `Project "${projectId}" is archived and read-only.`, code: 'PROJECT_ARCHIVED' }, 409);
        return true;
      }
      const body = await readJsonBody();
      if (!body) return true;
      reloadForgeState();
      try {
        if (subAction === 'preview' || subAction === 'compile') {
          // C1: Never trust raw caller-supplied candidates array — resolve strictly from stored Desktop context items!
          if (Array.isArray(body.candidates)) {
            sendJson(res, { ok: false, error: 'Direct caller-supplied candidates arrays are rejected; select authoritative stored project items via selected_item_ids / format_specs.', code: 'UNTRUSTED_CANDIDATES_FORBIDDEN' }, 400);
            return true;
          }
          if (!Array.isArray(body.selected_item_ids) || !body.selected_item_ids.length
            || body.selected_item_ids.some((id: unknown) => typeof id !== 'string' || !id.trim())) {
            sendJson(res, { ok: false, error: 'Select at least one source item.', code: 'DATASET_SELECTION_REQUIRED' }, 400);
            return true;
          }
          const selectedIds = new Set<string>(body.selected_item_ids);
          const formatSpecs = new Map<string, Record<string, any>>();
          if (Array.isArray(body.format_specs)) {
            for (const fs of body.format_specs) {
              if (fs && typeof fs.source_id === 'string') formatSpecs.set(fs.source_id, fs);
            }
          }
          const items = deps.projectStore.listContextItems(activeWs, projectId);
          const candidates: ProjectForgeCandidateItem[] = [];
          for (const it of items) {
            if (!selectedIds.has(it.item_id)) continue;
            if (it.conflict_status === 'superseded') continue;
            if (!canReadDesktopContextItem(it, actorId, project.lobby_id)) continue;
            const spec = formatSpecs.get(it.item_id);
            const fmt: 'sft' | 'dpo' | 'grpo' = spec?.format === 'dpo' || spec?.format === 'grpo' ? spec.format : 'sft';
            candidates.push({
              source_id: it.item_id,
              source_revision: it.revision,
              source_family: it.source_kind,
              project_id: it.project_id,
              task_id: it.source_ref,
              commit_sha: null,
              kind: fmt === 'dpo' ? 'correction_dpo' : fmt === 'grpo' ? 'grpo_verifier_task' : it.tier === 'durable_memory' ? 'approved_memory' : 'reviewed_context',
              format: fmt,
              prompt: it.title,
              response: it.content,
              chosen: fmt === 'dpo' ? it.content : undefined,
              rejected: fmt === 'dpo' && typeof spec?.rejected === 'string' ? spec.rejected : undefined,
              verifier_command: fmt === 'grpo' && typeof spec?.verifier_command === 'string' ? spec.verifier_command : undefined,
              verifier_expected: fmt === 'grpo' && typeof spec?.verifier_expected === 'string' ? spec.verifier_expected : undefined,
              source_provider_id: it.model_provider_id ?? null,
              rights_status: it.rights_classification,
              reviewed: it.approval_state === 'reviewed' || it.approval_state === 'approved',
              withdrawn_at: it.withdrawn_at ?? null,
            });
          }
          if (candidates.length !== selectedIds.size) {
            sendJson(res, { ok: false, error: 'Selected source unavailable. Refresh and preview again.', code: 'DATASET_PREVIEW_CHANGED' }, 409);
            return true;
          }
          const compiled = forgeController.compileProjectDataset({
            expectedDatasetDigest: typeof body.expected_dataset_digest === 'string' ? body.expected_dataset_digest : undefined,
            lobbyId: project.lobby_id,
            projectId,
            actorId,
            residencyBoundary: 'local-device-only',
            candidates,
            previewOnly: subAction === 'preview',
            curateGrantId: typeof body.curate_grant_id === 'string' ? body.curate_grant_id : undefined,
            providerReuseGrantId: typeof body.provider_reuse_grant_id === 'string' ? body.provider_reuse_grant_id : undefined,
          });
          sendJson(
            res,
            { ok: true, preview_only: subAction === 'preview', manifest: compiled.manifest, cloud_training_started: false },
            subAction === 'compile' ? 201 : 200,
          );
          return true;
        }
        if (subAction === 'export') {
          requireDataset(String(body.dataset_id ?? ''));
          const exported = forgeController.exportPortableArchive({
            lobbyId: project.lobby_id,
            projectId,
            datasetId: String(body.dataset_id ?? ''),
            exportGrantId: typeof body.export_grant_id === 'string' ? body.export_grant_id : undefined,
          });
          sendJson(res, { ok: true, ...exported });
          return true;
        }
        sendJson(res, { ok: false, code: 'NOT_FOUND', error: 'Unknown dataset operation.' }, 404);
      } catch (err) {
        sendProjectErr(ctx, err);
      }
      return true;
    }

    if (subId === 'predict' && !subAction && method === 'POST') {
      const body = await readJsonBody();
      if (!body) return true;
      reloadForgeState();
      const agentId = String(body.agent_id ?? '').trim();
      if (project.status !== 'active' || !project.selected_roster_ids.includes(agentId)) {
        sendJson(res, { ok: false, error: 'Select an agent in an active project.', code: 'FORGE_PERMISSION_DENIED' }, 403);
        return true;
      }
      try {
        requireGeneration(forgeController.getActiveGenerationId(project.lobby_id, projectId, agentId));
        const result = forgeController.predictActiveResponse({
          lobbyId: project.lobby_id, projectId, agentId, prompt: String(body.prompt ?? ''),
        });
        sendJson(res, { ok: true, ...result, cloud_fallback_attempted: false });
      } catch (err) {
        sendProjectErr(ctx, err);
      }
      return true;
    }

    if (subId === 'train' && !subAction && method === 'POST') {
      if (project.status === 'archived') {
        sendJson(res, { ok: false, error: `Project "${projectId}" is archived and read-only.`, code: 'PROJECT_ARCHIVED' }, 409);
        return true;
      }
      const body = await readJsonBody();
      if (!body) return true;
      reloadForgeState();
      const targetAgentId = String(body.agent_id ?? '').trim();
      if (!targetAgentId || !project.selected_roster_ids.includes(targetAgentId)) {
        sendJson(res, { ok: false, error: `Agent "${targetAgentId}" must be on project "${projectId}" selected_roster_ids.`, code: 'AGENT_NOT_IN_PROJECT_ROSTER' }, 400);
        return true;
      }
      try {
        requireDataset(String(body.dataset_id ?? ''), targetAgentId);
        const out = forgeController.runLocalTrainingJob({
          lobbyId: project.lobby_id,
          projectId,
          datasetId: String(body.dataset_id ?? ''),
          agentId: targetAgentId,
          baselineModelId: String(body.baseline_model_id ?? 'qwen2.5-coder:7b'),
          baselineModelDigest: String(body.baseline_model_digest ?? 'sha256:baseline-fixture'),
          method: (body.method === 'sft_classifier' || body.method === 'dpo' || body.method === 'grpo' ? body.method : 'sft_lora'),
          backend: body.backend ?? 'cpu_fixture',
          trainGrantId: typeof body.train_grant_id === 'string' ? body.train_grant_id : undefined,
          overseerAgentId: typeof body.overseer_agent_id === 'string' ? body.overseer_agent_id : null,
          overseerReviewTaskId: typeof body.overseer_review_task_id === 'string' ? body.overseer_review_task_id : null,
          evalHeldOutScore: typeof body.eval_held_out_score === 'number' ? body.eval_held_out_score : Number.NaN,
          baselineScore: typeof body.baseline_score === 'number' ? body.baseline_score : Number.NaN,
          redteamGatePassed: body.redteam_gate_passed === true,
        });
        if (!out.ok) {
          sendJson(res, { ok: false, code: out.code, error: out.error, cloud_fallback_attempted: false }, 422);
          return true;
        }
        sendJson(res, { ok: true, generation: out.generation, cloud_fallback_attempted: false }, 201);
      } catch (err) {
        sendProjectErr(ctx, err);
      }
      return true;
    }

    if (subId === 'generations' && subAction && subLeaf === 'activate' && method === 'POST') {
      if (project.status === 'archived') {
        sendJson(res, { ok: false, error: `Project "${projectId}" is archived and read-only.`, code: 'PROJECT_ARCHIVED' }, 409);
        return true;
      }
      const body = await readJsonBody();
      if (!body) return true;
      reloadForgeState();
      try {
        requireGeneration(subAction);
        const gen = forgeController.activateGeneration({
          lobbyId: project.lobby_id,
          projectId,
          generationId: subAction,
          actorId,
          activateGrantId: typeof body.activate_grant_id === 'string' ? body.activate_grant_id : undefined,
        });
        sendJson(res, { ok: true, generation: gen });
      } catch (err) {
        sendProjectErr(ctx, err);
      }
      return true;
    }

    if (subId === 'rollback' && !subAction && method === 'POST') {
      if (project.status === 'archived') {
        sendJson(res, { ok: false, error: `Project "${projectId}" is archived and read-only.`, code: 'PROJECT_ARCHIVED' }, 409);
        return true;
      }
      const body = await readJsonBody();
      if (!body) return true;
      reloadForgeState();
      const targetAgentId = String(body.agent_id ?? '').trim();
      if (!targetAgentId || !project.selected_roster_ids.includes(targetAgentId)) {
        sendJson(res, { ok: false, error: `Agent "${targetAgentId}" must be on project "${projectId}" selected_roster_ids.`, code: 'AGENT_NOT_IN_PROJECT_ROSTER' }, 400);
        return true;
      }
      try {
        requireGeneration(String(body.target_generation_id ?? '').trim() || null);
        const rb = forgeController.rollbackGeneration({
          lobbyId: project.lobby_id,
          projectId,
          agentId: targetAgentId,
          targetGenerationId: typeof body.target_generation_id === 'string' && body.target_generation_id.trim()
            ? body.target_generation_id.trim()
            : null,
        });
        sendJson(res, { ok: true, ...rb });
      } catch (err) {
        sendProjectErr(ctx, err);
      }
      return true;
    }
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
