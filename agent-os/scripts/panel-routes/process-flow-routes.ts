// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 56 / Sprint 56.0.1 — Desktop Workbench Process Flow Read & Personal `Mark seen` Routes.
 *
 * Mounted inside `handleWorkbenchRoutes` (after loopback Host/Origin & `WORKBENCH_HOSTED_DENIED` gates):
 * - `GET  /api/workbench/process-flow`
 * - `POST /api/workbench/process-flow/nodes/:nodeId/seen`
 *
 * Security invariants:
 * - Paired operator authentication required on BOTH `GET` and `POST` (neither a local socket nor a
 *   graph ID authenticates an operator).
 * - Active workspace pinned; cross-workspace substitution fails closed (`403 SCOPE_MISMATCH`).
 * - `Cache-Control: no-store` on every response.
 * - Out-of-checkout private atomic `ProcessFlowSeenStore` (`0700`/`0600`, Windows NTFS ACLs,
 *   symlink/hardlink/in-checkout refusal).
 * - `Mark seen` records personal operator triage only (`400 MARK_SEEN_DONE_NODES_ONLY` on
 *   non-reviewable nodes; `409 REVISION_MISMATCH` on stale digest; never approves).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, resolve } from 'node:path';
import {
  buildProcessFlowSnapshot,
  isClarificationCategory,
  DesktopProjectStore,
  ProcessFlowError,
  ProcessFlowSeenStorageError,
  ProcessFlowSeenStore,
  ThreadWorkbenchManager,
  type ProcessFlowInvalidationEvent,
  type ProcessFlowProjectInput,
  type ProcessFlowActionItem,
  type ProcessFlowReviewTarget,
  type ProcessFlowRequestInput,
  type ProcessFlowSnapshot,
  type ProcessFlowStreamFreshness,
  type ProcessFlowThreadInput,
  type ProjectRecord,
  type ProviderQuotaInput,
  type TaggedMetricInput,
  type WorkbenchThread,
} from '@agent-os-protocol/protocol-core';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

interface DesktopProcessFlowSubscriber {
  req: IncomingMessage;
  res: ServerResponse;
  workspaceDir: string;
  actorId: string;
  scopeId: string;
  seq: number;
  canReadProject: (id: string) => boolean;
  checkAccess: () => boolean;
}

/**
 * Authenticated scoped SSE invalidation hub for Desktop Process Flow (`Sprint 56.0.3`).
 * Emits ONLY minimal opaque invalidation descriptors (`{ seq, scopeId, reason, observedAt }`) —
 * zero raw payloads, credentials, node titles, or cross-workspace IDs.
 */
export class DesktopProcessFlowStreamHub {
  private readonly subscribers = new Set<DesktopProcessFlowSubscriber>();
  private keepaliveTimer: NodeJS.Timeout | null = null;

  subscribe(input: {
    req: IncomingMessage;
    res: ServerResponse;
    workspaceDir: string;
    actorId: string;
    scopeId: string;
    observedAt: string;
    canReadProject: (id: string) => boolean;
    checkAccess: () => boolean;
  }): void {
    const { req, res, workspaceDir, actorId, scopeId, observedAt, checkAccess } = input;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const sub: DesktopProcessFlowSubscriber = {
      req,
      res,
      workspaceDir,
      actorId,
      scopeId,
      seq: 1,
      checkAccess,
      canReadProject: input.canReadProject,
    };
    const connectedPayload: ProcessFlowInvalidationEvent = {
      seq: sub.seq,
      scopeId,
      reason: 'connected',
      observedAt,
    };
    res.write(`id: ${sub.seq}\nevent: connected\ndata: ${JSON.stringify(connectedPayload)}\n\n`);
    this.subscribers.add(sub);

    if (!this.keepaliveTimer) {
      this.keepaliveTimer = setInterval(() => {
        for (const s of [...this.subscribers]) {
          if (s.res.writableEnded || s.res.destroyed) {
            this.subscribers.delete(s);
            continue;
          }
          if (!s.checkAccess()) {
            this.revokeSubscriber(s);
            continue;
          }
          try {
            // Comment keepalive NEVER advances observed work or state.
            s.res.write(': keepalive\n\n');
          } catch {
            this.subscribers.delete(s);
          }
        }
        if (this.subscribers.size === 0 && this.keepaliveTimer) {
          clearInterval(this.keepaliveTimer);
          this.keepaliveTimer = null;
        }
      }, 20_000);
      this.keepaliveTimer.unref();
    }

    req.on('close', () => {
      this.subscribers.delete(sub);
    });
  }

  private revokeSubscriber(sub: DesktopProcessFlowSubscriber): void {
    this.subscribers.delete(sub);
    try {
      if (!sub.res.writableEnded && !sub.res.destroyed) {
        sub.seq += 1;
        const payload: ProcessFlowInvalidationEvent = {
          seq: sub.seq,
          scopeId: sub.scopeId,
          reason: 'access_changed',
          observedAt: new Date().toISOString(),
        };
        sub.res.write(`id: ${sub.seq}\nevent: access_changed\ndata: ${JSON.stringify(payload)}\n\n`);
        sub.res.end();
      }
    } catch {
      // ignore closed socket
    }
  }

  notify(
    workspaceDir: string,
    reason: Exclude<ProcessFlowInvalidationEvent['reason'], 'connected'>,
    nowMs?: number,
    projectId?: string,
  ): void {
    const observedAt = new Date(nowMs ?? Date.now()).toISOString();
    for (const sub of [...this.subscribers]) {
      if (sub.res.writableEnded || sub.res.destroyed) {
        this.subscribers.delete(sub);
        continue;
      }
      if (!samePath(sub.workspaceDir, workspaceDir)) continue;
      if (!sub.checkAccess() || reason === 'access_changed') {
        this.revokeSubscriber(sub);
        continue;
      }
      try {
        if (projectId && !sub.canReadProject(projectId)) continue;
        sub.seq += 1;
        const payload: ProcessFlowInvalidationEvent = {
          seq: sub.seq,
          scopeId: sub.scopeId,
          reason,
          observedAt,
        };
        sub.res.write(`id: ${sub.seq}\nevent: invalidate\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {
        this.subscribers.delete(sub);
      }
    }
  }

  /** Forcefully disconnects active streams for a workspace (used for shutdown & disconnect tests). */
  disconnectWorkspace(workspaceDir?: string): void {
    for (const sub of [...this.subscribers]) {
      if (workspaceDir && !samePath(sub.workspaceDir, workspaceDir)) continue;
      this.subscribers.delete(sub);
      try {
        if (!sub.res.writableEnded && !sub.res.destroyed) sub.res.end();
      } catch {
        // ignore
      }
    }
  }

  closeAll(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    this.disconnectWorkspace();
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }
}

export interface DesktopCoordinatorObservation {
  active: boolean;
  observedAt: string | null;
  startedAt?: string | null;
  modelLabel?: string | null;
  effortLabel?: string | null;
  fencedReason?: string | null;
}

export interface DesktopProcessFlowRouteDeps {
  projectStore: Pick<DesktopProjectStore, 'getWorkspaceProcessFlowInputs'>;
  threadManager: ThreadWorkbenchManager;
  seenStore: ProcessFlowSeenStore;
  getActiveWorkspaceDir: () => string;
  operator?: OperatorRequestCheck;
  getOperatorIdentity?: () => string;
  nowMs?: () => number;
  staleThresholdMs?: number;
  getStreamState?: (workspaceDir: string) => {
    freshness?: ProcessFlowStreamFreshness;
    disconnected?: boolean;
    observedAt?: string | null;
    staleThresholdMs?: number;
  };
  getCoordinatorObservation?: (
    workspaceDir: string,
    project: ProjectRecord,
  ) => DesktopCoordinatorObservation | null;
  getDecisionSpendAndQuotas?: () => {
    confirmedSpendUsd?: TaggedMetricInput<number>;
    reservedSpendUsd?: TaggedMetricInput<number>;
    providerQuotas?: ProviderQuotaInput[];
    stalledThresholdMs?: number;
  };
  streamHub?: DesktopProcessFlowStreamHub;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
}

const SEEN_ALLOWED_KEYS = new Set(['revisionDigest']);

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  return norm(a) === norm(b);
}

function hasForbiddenQueryOverrides(url: URL): boolean {
  for (const key of ['operatorId', 'actorId', 'projectId', 'scopeId', 'seenAt']) {
    if (url.searchParams.has(key)) return true;
  }
  return false;
}

function canDesktopActorAccessThread(
  project: ProjectRecord,
  actorId: string,
  thread: WorkbenchThread,
  threadsById: Map<string, WorkbenchThread>,
): boolean {
  const isOwner = actorId === project.owner_id;
  const isActiveProjectMember = project.members.some(
    (m) => m.principalId === actorId && m.status === 'active',
  );
  let cur: WorkbenchThread | undefined = thread;
  const visited = new Set<string>();
  while (cur && !visited.has(cur.threadId)) {
    visited.add(cur.threadId);
    if (cur.projectId !== project.project_id) return false;
    // `assignedAgents` lists AI agents assigned to execute the thread; restrict only non-member agent principals.
    if (
      !isOwner &&
      !isActiveProjectMember &&
      Array.isArray(cur.assignedAgents) &&
      cur.assignedAgents.length > 0 &&
      !cur.assignedAgents.includes(actorId)
    ) {
      return false;
    }
    if (cur.threadId === project.root_thread_id) return true;
    if (!cur.parentThreadId) return false;
    cur = threadsById.get(cur.parentThreadId);
  }
  return false;
}

function buildDesktopProcessFlowSnapshot(
  deps: DesktopProcessFlowRouteDeps,
  activeWs: string,
  actorId: string,
  nowMs: number,
): { snapshot: ProcessFlowSnapshot; actionItems: Map<string, ProcessFlowActionItem[]>; reviewTargets: Map<string, ProcessFlowReviewTarget>; lobbyId: string } {
  const inputs = deps.projectStore.getWorkspaceProcessFlowInputs(activeWs);
  const allThreads = deps.threadManager.listThreads().filter((t) => samePath(t.projectDir, activeWs));
  const streamState = deps.getStreamState?.(activeWs);
  // Desktop telemetry describes the entire local account. A shared project grants no account access.
  const ownsWorkspace = inputs.projects.length > 0 && inputs.projects.every((p) => p.owner_id === actorId);
  const telemetry = ownsWorkspace ? deps.getDecisionSpendAndQuotas?.() : undefined;

  const projectInputs: ProcessFlowProjectInput[] = [];
  const visibleProjectIds = new Set<string>();
  let confirmedUsdTotal = 0;
  let reservedUsdTotal = 0;
  let latestSpendMs: number | null = null;
  let hasSpendRecord = false;

  for (const project of inputs.projects) {
    // Enforce project membership & revocation for Desktop operator identity.
    const isOwner = actorId === project.owner_id;
    const member = project.members.find((m) => m.principalId === actorId) ?? null;
    if (!isOwner) {
      if (!member || member.status !== 'active') continue;
    }

    const projectThreads = allThreads.filter((t) => t.projectId === project.project_id);
    const threadsById = new Map(projectThreads.map((t) => [t.threadId, t]));
    const visibleThreads = projectThreads.filter((t) => canDesktopActorAccessThread(project, actorId, t, threadsById));
    const visibleThreadIds = new Set(visibleThreads.map((t) => t.threadId));

    const projectOutbox = inputs.outbox.filter((o) => o.project_id === project.project_id);
    const hiddenUnitIds = new Set<string>();
    const hiddenOpIds = new Set<string>();
    const hiddenTaskIds = new Set<string>();

    for (const op of projectOutbox) {
      if (op.child_thread_id && !visibleThreadIds.has(op.child_thread_id)) {
        hiddenUnitIds.add(op.work_unit_id);
        hiddenOpIds.add(op.operation_id);
        if (op.task_id) hiddenTaskIds.add(op.task_id);
      }
    }
    // Propagate hidden parent work unit denials to nested children.
    let changed = true;
    while (changed) {
      changed = false;
      for (const op of projectOutbox) {
        if (!hiddenOpIds.has(op.operation_id) && op.parent_work_unit_id && hiddenUnitIds.has(op.parent_work_unit_id)) {
          hiddenUnitIds.add(op.work_unit_id);
          hiddenOpIds.add(op.operation_id);
          if (op.task_id) hiddenTaskIds.add(op.task_id);
          changed = true;
        }
      }
    }

    const authorizedOutbox = projectOutbox.filter((op) => !hiddenOpIds.has(op.operation_id));
    const authorizedOpIds = new Set(authorizedOutbox.map((o) => o.operation_id));

    for (const op of authorizedOutbox) {
      hasSpendRecord = true;
      const obsMs = Date.parse(op.updated_at || op.created_at);
      if (Number.isFinite(obsMs) && (latestSpendMs === null || obsMs > latestSpendMs)) {
        latestSpendMs = obsMs;
      }
      const cost = Number(op.estimated_cost_usd ?? 0);
      if (op.status === 'completed') {
        confirmedUsdTotal += op.billing_mode === 'free_local' ? 0 : cost;
      } else if (op.status === 'active' || op.status === 'queued' || op.status === 'blocked') {
        reservedUsdTotal += op.billing_mode === 'free_local' ? 0 : cost;
      }
    }

    const authorizedRequests: ProcessFlowRequestInput[] = inputs.requests
      .filter((r) => {
        if (r.project_id !== project.project_id) return false;
        if (r.child_thread_id && !visibleThreadIds.has(r.child_thread_id)) return false;
        if (r.operation_id && !authorizedOpIds.has(r.operation_id)) return false;
        if (r.task_id && hiddenTaskIds.has(r.task_id)) return false;
        return true;
      })
      .map((r) => ({
        requestId: r.request_id,
        projectId: r.project_id,
        threadId: r.child_thread_id ?? r.root_thread_id ?? null,
        taskId: r.task_id ?? null,
        operationId: r.operation_id ?? null,
        category: r.category,
        title: r.title,
        status: r.status,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        canCurrentOperatorResolve: r.agent_id !== actorId || isClarificationCategory(r.category),
        termsDigest: r.terms_digest,
      }));

    visibleProjectIds.add(project.project_id);
    const isManager = isOwner || member?.role === 'project_manager';
    const canWrite = isManager || member?.role !== 'viewer';

    const coordObs = deps.getCoordinatorObservation?.(activeWs, project) ?? null;

    const mappedThreads: ProcessFlowThreadInput[] = visibleThreads.map((t) => ({
      threadId: t.threadId,
      parentThreadId: t.parentThreadId ?? null,
      title: t.title,
      linkedTaskId: t.linkedTaskId ?? null,
      linkedWorkUnitId: t.linkedWorkUnitId ?? null,
      updatedAt: t.updatedAt ?? null,
      hasDiffAvailable: t.workspaceMode === 'dedicated' || Boolean(t.worktreePath),
    }));

    projectInputs.push({
      project,
      workspaceTag: project.repository_scope?.repository || basename(activeWs) || project.name,
      privateScope: project.visibility === 'private',
      coordinatorActive: coordObs?.active ?? false,
      coordinatorObservedAt: coordObs?.observedAt ?? null,
      coordinatorStartedAt: coordObs?.startedAt ?? null,
      coordinatorModelLabel: coordObs?.modelLabel ?? null,
      coordinatorEffortLabel: coordObs?.effortLabel ?? null,
      coordinatorFencedReason: coordObs?.fencedReason ?? null,
      canWrite,
      canApprove: isManager,
      canMarkSeen: true,
      canOpenDiff: true,
      threads: mappedThreads,
      outbox: authorizedOutbox,
      requests: authorizedRequests,
    });
  }

  const seenMarkers = deps.seenStore
    .listMarkers(inputs.lobbyId, actorId)
    .filter((m) => visibleProjectIds.has(m.projectId));

  const spendObsIso = hasSpendRecord && latestSpendMs !== null ? new Date(latestSpendMs).toISOString() : null;
  const confirmedSpendUsd: TaggedMetricInput<number> = telemetry?.confirmedSpendUsd ?? {
    value: spendObsIso ? Math.round(confirmedUsdTotal * 10000) / 10000 : null,
    freshness: spendObsIso ? 'estimated' : 'unavailable',
    source: 'desktop-project-store',
    observed_at: spendObsIso,
  };
  const reservedSpendUsd: TaggedMetricInput<number> = telemetry?.reservedSpendUsd ?? {
    value: spendObsIso ? Math.round(reservedUsdTotal * 10000) / 10000 : null,
    freshness: spendObsIso ? 'estimated' : 'unavailable',
    source: 'desktop-project-store',
    observed_at: spendObsIso,
  };

  const actionItems = new Map<string, ProcessFlowActionItem[]>();
  const reviewTargets = new Map<string, ProcessFlowReviewTarget>();
  const snapshot = buildProcessFlowSnapshot({
    actionItems, reviewTargets,
    nowMs,
    scopeId: inputs.lobbyId,
    streamFreshness: streamState?.freshness ?? 'live',
    streamDisconnected: streamState?.disconnected,
    streamObservedAt: streamState?.observedAt ?? null,
    staleThresholdMs: streamState?.staleThresholdMs ?? telemetry?.stalledThresholdMs ?? deps.staleThresholdMs,
    projects: projectInputs,
    seenMarkers,
    providerQuotas: telemetry?.providerQuotas ?? [],
    confirmedSpendUsd,
    reservedSpendUsd,
    operatorCanViewMetrics: true,
  });

  return { snapshot, actionItems, reviewTargets, lobbyId: inputs.lobbyId };
}

/**
 * Computes the live Process Flow `revisionDigest` for a Desktop project request's bound node
 * so `POST .../requests/:requestId/answer` and `.../triage` enforce exact optimistic concurrency.
 */
export function resolveDesktopRequestLiveRevisionDigest(
  deps: Pick<DesktopProcessFlowRouteDeps, 'projectStore' | 'threadManager' | 'getStreamState' | 'getCoordinatorObservation' | 'getDecisionSpendAndQuotas' | 'staleThresholdMs'> & {
    seenStore?: ProcessFlowSeenStore;
  },
  activeWs: string,
  actorId: string,
  projectId: string,
  requestId: string,
  nowMs: number,
): string | null {
  const inputs = deps.projectStore.getWorkspaceProcessFlowInputs(activeWs);
  const reqItem = inputs.requests.find((r) => r.request_id === requestId && r.project_id === projectId);
  if (!reqItem) return null;
  const project = inputs.projects.find((p) => p.project_id === projectId);
  if (!project) return null;
  if (deps.seenStore) {
    const { snapshot, actionItems } = buildDesktopProcessFlowSnapshot(
      {
        ...deps,
        getActiveWorkspaceDir: () => activeWs,
      } as DesktopProcessFlowRouteDeps,
      activeWs,
      actorId,
      nowMs,
    );
    return snapshot.nodes.find((n) => n.projectId === projectId &&
      actionItems.get(n.id)?.some((item) => item.requestId === requestId))?.revisionDigest ?? null;
  }
  return null;
}

export async function handleDesktopProcessFlowRoutes(
  ctx: PanelRouteContext,
  deps: DesktopProcessFlowRouteDeps,
): Promise<boolean> {
  const { req, res, path, method, url, parseBody, sendJson } = ctx;
  const isStreamRoute = path === '/api/workbench/process-flow/stream';
  const match = isStreamRoute
    ? null
    : path.match(/^\/api\/workbench\/process-flow(?:\/nodes\/([^/]+)\/(seen|actions))?$/);
  if (!isStreamRoute && !match) return false;

  res.setHeader('Cache-Control', 'no-store');

  const nodeId = match?.[1] ? decodeURIComponent(match[1]) : undefined;
  const action = match?.[2];
  const activeWs = deps.getActiveWorkspaceDir();

  // Enforce active workspace pinning & refuse identity/scope overrides.
  const reqWs = url.searchParams.get('workspaceDir');
  if (reqWs && !samePath(reqWs, activeWs)) {
    sendJson(
      res,
      { ok: false, error: 'Requests are limited to the active workspace.', code: 'SCOPE_MISMATCH' },
      403,
      req,
    );
    return true;
  }
  if (hasForbiddenQueryOverrides(url)) {
    sendJson(
      res,
      { ok: false, error: 'Caller-supplied scope or identity overrides are forbidden.', code: 'WORKBENCH_INVALID_REQUEST' },
      400,
      req,
    );
    return true;
  }

  // Paired operator authentication is mandatory for BOTH reads and mutations.
  const requirePairedOperatorRead = (act: string): boolean => {
    if (deps.operator?.isOperatorBrowserRequest(req)) return true;
    if (deps.operator?.hasOperatorSession?.(req)) {
      const sfs = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
      if (!sfs || sfs === 'same-origin' || sfs === 'none') return true;
    }
    return !refuseWithoutOperator(ctx, deps.operator, act);
  };

  const actorId = deps.getOperatorIdentity?.() || 'desktop-operator';
  const nowMs = deps.nowMs?.() ?? Date.now();

  // ── GET /api/workbench/process-flow/stream (Authenticated scoped SSE invalidation) ──
  if (isStreamRoute) {
    if (method !== 'GET') {
      sendJson(res, { ok: false, error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, 405, req);
      return true;
    }
    if (!requirePairedOperatorRead('workbench.process-flow.stream')) return true;
    if (!deps.streamHub) {
      sendJson(res, { ok: false, error: 'Process flow stream unavailable.', code: 'STREAM_UNAVAILABLE' }, 503, req);
      return true;
    }
    const inputs = deps.projectStore.getWorkspaceProcessFlowInputs(activeWs);
    deps.streamHub.subscribe({
      req,
      res,
      workspaceDir: activeWs,
      actorId,
      scopeId: inputs.lobbyId,
      observedAt: new Date(nowMs).toISOString(),
      canReadProject: (id) => deps.projectStore.getWorkspaceProcessFlowInputs(activeWs).projects.some((p) =>
        p.project_id === id && (p.owner_id === actorId || p.members.some((m) =>
          m.principalId === actorId && m.status === 'active'))),
      checkAccess: () => {
        if (!samePath(deps.getActiveWorkspaceDir(), activeWs)) return false;
        const currentActor = deps.getOperatorIdentity?.() || 'desktop-operator';
        if (currentActor !== actorId) return false;
        return Boolean(
          deps.operator?.isOperatorBrowserRequest(req) || deps.operator?.hasOperatorSession?.(req),
        );
      },
    });
    return true;
  }

  // ── GET /api/workbench/process-flow ──
  if ((!nodeId && !action) || action === 'actions') {
    if (method !== 'GET') {
      sendJson(res, { ok: false, error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, 405, req);
      return true;
    }
    if (!requirePairedOperatorRead('workbench.process-flow.read')) return true;
    try {
      const { snapshot, actionItems, reviewTargets } = buildDesktopProcessFlowSnapshot(deps, activeWs, actorId, nowMs);
      if (nodeId) {
        const node = snapshot.nodes.find((n) => n.id === nodeId);
        const data = node
          ? { nodeId, revisionDigest: node.revisionDigest, items: actionItems.get(nodeId) ?? [], review: reviewTargets.get(nodeId) ?? null }
          : { error: 'Process flow node not found.', code: 'PROCESS_FLOW_NODE_NOT_FOUND' };
        sendJson(res, data, node ? 200 : 404, req);
        return true;
      }
      sendJson(res, snapshot, 200, req);
    } catch (err) {
      if (err instanceof ProcessFlowError || err instanceof ProcessFlowSeenStorageError) {
        sendJson(res, { ok: false, error: err.message, code: err.code }, err.status, req);
      } else {
        sendJson(
          res,
          { ok: false, error: 'Process flow snapshot is currently unavailable.', code: 'PROCESS_FLOW_UNAVAILABLE' },
          503,
          req,
        );
      }
    }
    return true;
  }

  // ── POST /api/workbench/process-flow/nodes/:nodeId/seen ──
  if (nodeId && action === 'seen') {
    if (method !== 'POST') {
      sendJson(res, { ok: false, error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, 405, req);
      return true;
    }
    if (refuseWithoutOperator(ctx, deps.operator, 'workbench.process-flow.seen')) return true;

    let raw: unknown;
    try {
      raw = await parseBody(req);
    } catch {
      sendJson(res, { ok: false, error: 'Request body is not valid JSON.', code: 'WORKBENCH_INVALID_JSON' }, 400, req);
      return true;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      sendJson(
        res,
        { ok: false, error: 'Request body must be a JSON object containing only { revisionDigest }.', code: 'WORKBENCH_INVALID_REQUEST' },
        400,
        req,
      );
      return true;
    }
    const rec = raw as Record<string, unknown>;
    if (rec.__invalid_json || rec.__read_error) {
      sendJson(res, { ok: false, error: 'Request body is not valid JSON.', code: 'WORKBENCH_INVALID_JSON' }, 400, req);
      return true;
    }
    if (rec.__body_too_large) {
      sendJson(res, { ok: false, error: 'Request body is too large.', code: 'WORKBENCH_BODY_TOO_LARGE' }, 413, req);
      return true;
    }
    const extraKeys = Object.keys(rec).filter((k) => !SEEN_ALLOWED_KEYS.has(k));
    if (extraKeys.length > 0) {
      sendJson(
        res,
        { ok: false, error: `Unknown field(s): ${extraKeys.slice(0, 5).join(', ')}.`, code: 'WORKBENCH_INVALID_REQUEST' },
        400,
        req,
      );
      return true;
    }
    const revisionDigest = typeof rec.revisionDigest === 'string' ? rec.revisionDigest.trim() : '';
    if (!revisionDigest || revisionDigest.length > 128) {
      sendJson(
        res,
        { ok: false, error: 'revisionDigest must be a non-empty string.', code: 'WORKBENCH_INVALID_REQUEST' },
        400,
        req,
      );
      return true;
    }

    try {
      const { snapshot, lobbyId } = buildDesktopProcessFlowSnapshot(deps, activeWs, actorId, nowMs);
      const target = snapshot.nodes.find((n) => n.id === nodeId);
      if (!target) {
        sendJson(res, { ok: false, error: 'Process flow node not found.', code: 'PROCESS_FLOW_NODE_NOT_FOUND' }, 404, req);
        return true;
      }
      if (target.state !== 'done_to_review') {
        sendJson(
          res,
          {
            ok: false,
            error:
              'Only completed reviewable nodes (done_to_review) can be marked seen; Mark seen never approves or resolves pending requests.',
            code: 'MARK_SEEN_DONE_NODES_ONLY',
          },
          400,
          req,
        );
        return true;
      }
      if (!target.quickActions.includes('mark_seen')) {
        sendJson(res, { error: 'Refresh the live snapshot.', code: 'REVISION_MISMATCH' }, 409, req);
        return true;
      }
      if (target.revisionDigest !== revisionDigest) {
        sendJson(
          res,
          { ok: false, error: 'Node revision digest changed; refresh before marking seen.', code: 'REVISION_MISMATCH' },
          409,
          req,
        );
        return true;
      }

      const saved = deps.seenStore.upsertMarker({
        scopeId: lobbyId,
        projectId: target.projectId,
        operatorId: actorId,
        nodeId: target.id,
        revisionDigest: target.revisionDigest,
        seenAt: new Date(nowMs).toISOString(),
      });
      deps.streamHub?.notify(activeWs, 'mark_seen', nowMs, target.projectId);
      deps.onEvent?.('process_flow_updated', {
        projectId: target.projectId,
        nodeId: target.id,
        action: 'mark_seen',
      });
      sendJson(
        res,
        {
          nodeId: saved.nodeId,
          revisionDigest: saved.revisionDigest,
          seenAt: saved.seenAt,
        },
        200,
        req,
      );
    } catch (err) {
      if (err instanceof ProcessFlowError || err instanceof ProcessFlowSeenStorageError) {
        sendJson(res, { ok: false, error: err.message, code: err.code }, err.status, req);
      } else {
        sendJson(res, { ok: false, error: 'Unable to persist seen marker.', code: 'SEEN_STORE_UNAVAILABLE' }, 503, req);
      }
    }
    return true;
  }

  return false;
}
