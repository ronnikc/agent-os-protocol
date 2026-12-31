// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 56 / Sprint 56.0.1 — Hosted Process Flow Read & Personal `Mark seen` Routes.
 *
 * Mounted under `/api/v1/agent-lobby/lobbies/:lobbyId/process-flow`:
 * - `GET  /api/v1/agent-lobby/lobbies/:lobbyId/process-flow`
 * - `POST /api/v1/agent-lobby/lobbies/:lobbyId/process-flow/nodes/:nodeId/seen`
 *
 * Security invariants:
 * - Fail-closed live 6-role RBAC via `resolveLiveLobbyActor`, `resolveAndAuthorizeProjectScope`,
 *   and `projectWorkForActor` BEFORE projecting any graph node, edge, counter, cluster, or spend.
 * - `Cache-Control: no-store` on every private response.
 * - Zero existence oracle (hidden or missing nodes both return uniform `404`).
 * - `Mark seen` persists personal triage state only (`400 MARK_SEEN_DONE_NODES_ONLY` on pending
 *   decisions/active/idle nodes; `409 REVISION_MISMATCH` on stale digest; never approves).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildProcessFlowSnapshot,
  isStrictUtcIsoTimestamp,
  isClarificationCategory,
  ProcessFlowError,
  redactOutboxForBoard,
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
} from '@agent-os-protocol/protocol-core';
import type { LobbySession } from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import {
  projectPermissions,
  projectWorkForActor,
  resolveAndAuthorizeProjectScope,
  resolveLiveLobbyActor,
  type ProjectScopeActor,
  type ProjectScopeResolverContext,
} from './project-scope.js';

export interface HostedCoordinatorObservation {
  active: boolean;
  observedAt: string | null;
  startedAt?: string | null;
  modelLabel?: string | null;
  effortLabel?: string | null;
  fencedReason?: string | null;
}

export interface HostedScopedProviderQuota extends ProviderQuotaInput {
  /** Optional owner principal for private provider accounts (never exposed to other principals). */
  ownerPrincipalId?: string | null;
  /** Optional project scope restriction (only visible when caller can read that project). */
  projectId?: string | null;
}

export interface HostedProcessFlowRouteDeps {
  path: string;
  url: URL;
  req: IncomingMessage;
  res: ServerResponse;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
  nowMs?: () => number;
  staleThresholdMs?: number;
  requiresQuorum?: (request: import('@agent-os-protocol/protocol-core').LobbyRequest) => boolean;
  getStreamState?: (lobbyId: string) => {
    freshness?: ProcessFlowStreamFreshness;
    disconnected?: boolean;
    observedAt?: string | null;
    staleThresholdMs?: number;
  };
  getCoordinatorObservation?: (
    lobbyId: string,
    project: ProjectRecord,
  ) => Promise<HostedCoordinatorObservation | null> | HostedCoordinatorObservation | null;
  getProviderQuotas?: (
    lobbyId: string,
    actor: ProjectScopeActor,
    visibleProjectIds: ReadonlySet<string>,
  ) => Promise<HostedScopedProviderQuota[]> | HostedScopedProviderQuota[];
  getSpendOverride?: (
    lobbyId: string,
    actor: ProjectScopeActor,
    visibleProjectIds: ReadonlySet<string>,
  ) =>
    | Promise<{ confirmedSpendUsd?: TaggedMetricInput<number>; reservedSpendUsd?: TaggedMetricInput<number> } | null>
    | { confirmedSpendUsd?: TaggedMetricInput<number>; reservedSpendUsd?: TaggedMetricInput<number> }
    | null;
  onMarkerUpdated?: (lobbyId: string, projectId: string, nodeId: string, operatorId: string) => void;
  streamHub?: HostedProcessFlowStreamHub;
}

interface HostedProcessFlowSubscriber {
  req: IncomingMessage;
  res: ServerResponse;
  lobbyId: string;
  actorIdentity: string;
  scopeId: string;
  seq: number;
  scopeCtx: ProjectScopeResolverContext;
}

/**
 * Authenticated scoped SSE invalidation hub for Hosted Process Flow (`Sprint 56.0.3`).
 * - Performs a fresh live `resolveLiveLobbyActor` and optional `resolveAndAuthorizeProjectScope`
 *   check before EVERY delivery.
 * - Maintains a per-subscriber `seq` counter so hidden-project mutations emit zero events and
 *   zero sequence gaps to unauthorized subscribers.
 * - Immediately emits `event: access_changed` and closes the stream on revocation/expiry.
 */
export class HostedProcessFlowStreamHub {
  private readonly subscribers = new Set<HostedProcessFlowSubscriber>();
  private keepaliveTimer: NodeJS.Timeout | null = null;

  subscribe(input: {
    req: IncomingMessage;
    res: ServerResponse;
    lobbyId: string;
    actorIdentity: string;
    scopeCtx: ProjectScopeResolverContext;
    observedAt: string;
  }): void {
    const { req, res, lobbyId, actorIdentity, scopeCtx, observedAt } = input;
    const scopeId = `hosted:${lobbyId}`;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const sub: HostedProcessFlowSubscriber = {
      req,
      res,
      lobbyId,
      actorIdentity,
      scopeId,
      seq: 1,
      scopeCtx,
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
        void this.sendKeepalives();
      }, 20_000);
      this.keepaliveTimer.unref();
    }

    req.on('close', () => {
      this.subscribers.delete(sub);
    });
  }

  private async sendKeepalives(): Promise<void> {
    for (const sub of [...this.subscribers]) {
      if (sub.res.writableEnded || sub.res.destroyed) {
        this.subscribers.delete(sub);
        continue;
      }
      const liveLobby = await sub.scopeCtx.store.getLobby(sub.lobbyId);
      if (!liveLobby) {
        this.revokeSubscriber(sub);
        continue;
      }
      const liveActor = await resolveLiveLobbyActor(
        { ...sub.scopeCtx, scopedLobby: liveLobby },
        liveLobby,
      );
      if (liveActor.identity !== sub.actorIdentity || (!liveActor.isMember && !liveActor.isManager)) {
        this.revokeSubscriber(sub);
        continue;
      }
      try {
        // Comment keepalive NEVER advances observed work.
        sub.res.write(': keepalive\n\n');
      } catch {
        this.subscribers.delete(sub);
      }
    }
    if (this.subscribers.size === 0 && this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private revokeSubscriber(sub: HostedProcessFlowSubscriber, nowMs?: number): void {
    this.subscribers.delete(sub);
    try {
      if (!sub.res.writableEnded && !sub.res.destroyed) {
        sub.seq += 1;
        const payload: ProcessFlowInvalidationEvent = {
          seq: sub.seq,
          scopeId: sub.scopeId,
          reason: 'access_changed',
          observedAt: new Date(nowMs ?? Date.now()).toISOString(),
        };
        sub.res.write(`id: ${sub.seq}\nevent: access_changed\ndata: ${JSON.stringify(payload)}\n\n`);
        sub.res.end();
      }
    } catch {
      // ignore closed socket
    }
  }

  async notify(
    lobbyId: string,
    reason: Exclude<ProcessFlowInvalidationEvent['reason'], 'connected'>,
    opts: { projectId?: string; requestId?: string; operationId?: string; revokedPrincipalId?: string; nowMs?: number } = {},
  ): Promise<void> {
    const observedAt = new Date(opts.nowMs ?? Date.now()).toISOString();
    for (const sub of [...this.subscribers]) {
      if (sub.lobbyId !== lobbyId) continue;
      if (sub.res.writableEnded || sub.res.destroyed) {
        this.subscribers.delete(sub);
        continue;
      }
      const liveLobby = await sub.scopeCtx.store.getLobby(lobbyId);
      if (!liveLobby) {
        this.revokeSubscriber(sub, opts.nowMs);
        continue;
      }
      const freshCtx: ProjectScopeResolverContext = { ...sub.scopeCtx, scopedLobby: liveLobby };
      const liveActor = await resolveLiveLobbyActor(freshCtx, liveLobby);
      if (
        liveActor.identity !== sub.actorIdentity || (!liveActor.isMember && !liveActor.isManager) ||
        liveActor.role === 'revoked' ||
        liveActor.role === 'expired'
      ) {
        this.revokeSubscriber(sub, opts.nowMs);
        continue;
      }
      if (
        reason === 'access_changed' &&
        (!opts.revokedPrincipalId || opts.revokedPrincipalId === sub.actorIdentity)
      ) {
        this.revokeSubscriber(sub, opts.nowMs);
        continue;
      }
      if (opts.projectId) {
        const projScope = await resolveAndAuthorizeProjectScope(freshCtx, {
          lobbyId,
          projectId: opts.projectId,
          action: 'read',
        });
        // Hidden project mutation: emit ZERO events and ZERO sequence gaps to unauthorized callers.
        if (!projScope.ok || projScope.redacted) continue;
        if (opts.requestId || opts.operationId) {
          const visible = await projectWorkForActor(freshCtx.store, projScope);
          if (opts.requestId && !visible.requests.some((r) => r.request_id === opts.requestId)) continue;
          if (opts.operationId && !visible.outbox.some((o) => o.operation_id === opts.operationId)) continue;
        }
      }
      try {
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

  disconnectLobby(lobbyId?: string): void {
    for (const sub of [...this.subscribers]) {
      if (lobbyId && sub.lobbyId !== lobbyId) continue;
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
    this.disconnectLobby();
  }

  subscriberCount(lobbyId?: string): number {
    if (!lobbyId) return this.subscribers.size;
    let count = 0;
    for (const s of this.subscribers) {
      if (s.lobbyId === lobbyId) count += 1;
    }
    return count;
  }
}

/**
 * Resolves the authoritative live Process Flow `revisionDigest` for a Hosted project request's
 * bound node so `POST .../requests/:reqId/answer` and `.../triage` enforce exact optimistic concurrency.
 */
export async function resolveHostedRequestLiveRevisionDigest(
  deps: Pick<
    HostedProcessFlowRouteDeps,
    'store' | 'isVerifiedPlatformAdminReq' | 'verifiedAdminIdentity' | 'sessionIdentity' | 'isLobbyManager' | 'nowMs'
  >,
  lobby: LobbySession,
  projectId: string,
  requestId: string,
): Promise<string | null> {
  const scopeCtx: ProjectScopeResolverContext = {
    store: deps.store,
    scopedLobby: lobby,
    isVerifiedPlatformAdminReq: deps.isVerifiedPlatformAdminReq,
    verifiedAdminIdentity: deps.verifiedAdminIdentity,
    sessionIdentity: deps.sessionIdentity,
    isLobbyManager: deps.isLobbyManager,
  };
  const actor = await resolveLiveLobbyActor(scopeCtx, lobby);
  const nowMs = deps.nowMs?.() ?? Date.now();
  const reqItem = await deps.store.getLobbyRequest(lobby.lobby_id, requestId);
  if (!reqItem || reqItem.project_id !== projectId) return null;
  const { snapshot, actionItems } = await resolveHostedSnapshotForActor(
    deps as HostedProcessFlowRouteDeps,
    lobby,
    actor,
    scopeCtx,
    nowMs,
  );
  return snapshot.nodes.find((n) => n.projectId === projectId &&
    actionItems.get(n.id)?.some((item) => item.requestId === requestId))?.revisionDigest ?? null;
}

const SEEN_ALLOWED_KEYS = new Set(['revisionDigest']);

function hasForbiddenQueryOverrides(url: URL): boolean {
  for (const key of ['operatorId', 'actorId', 'projectId', 'scopeId', 'workspaceDir', 'seenAt']) {
    if (url.searchParams.has(key)) return true;
  }
  return false;
}

async function resolveHostedSnapshotForActor(
  deps: HostedProcessFlowRouteDeps,
  lobby: LobbySession,
  actor: ProjectScopeActor,
  scopeCtx: ProjectScopeResolverContext,
  nowMs: number,
): Promise<{ snapshot: ProcessFlowSnapshot; actionItems: Map<string, ProcessFlowActionItem[]>; reviewTargets: Map<string, ProcessFlowReviewTarget>; visibleProjectIds: Set<string> }> {
  const lobbyId = lobby.lobby_id;
  const streamState = deps.getStreamState?.(lobbyId);
  const visibleProjectIds = new Set<string>();

  // Visitors, guests, and pending invitees NEVER receive operational graphs, private counts, or account metrics.
  if (!actor.isMember && !actor.isManager) {
    const emptySnapshot = buildProcessFlowSnapshot({
      nowMs,
      scopeId: `hosted:${lobbyId}`,
      streamFreshness: streamState?.freshness ?? 'live',
      streamDisconnected: streamState?.disconnected,
      streamObservedAt: streamState?.observedAt ?? null,
      staleThresholdMs: streamState?.staleThresholdMs ?? deps.staleThresholdMs,
      projects: [],
      seenMarkers: [],
      operatorCanViewMetrics: false,
    });
    return { snapshot: emptySnapshot, actionItems: new Map(), reviewTargets: new Map(), visibleProjectIds };
  }

  const allProjects = await deps.store.listProjects(lobbyId);
  const roster = await deps.store.roster(lobbyId);
  const rosterById = new Map(roster.map((a) => [a.agent_id, a]));

  const projectInputs: ProcessFlowProjectInput[] = [];
  let confirmedUsdTotal = 0;
  let reservedUsdTotal = 0;
  let latestSpendMs: number | null = null;
  let hasSpendRecord = false;

  for (const project of allProjects) {
    if (project.status === 'archived') continue;
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, {
      lobbyId,
      projectId: project.project_id,
      action: 'read',
    });
    if (!scope.ok || scope.redacted) continue;

    // Resolve all bidirectional links and ancestor thread ACLs BEFORE projecting anything.
    const work = await projectWorkForActor(deps.store, scope);
    const visibleThreadIds = new Set(work.threads.map((t) => t.thread_id));
    const visibleUnitIds = new Set(work.outbox.map((o) => o.work_unit_id));

    // Drop any outbox unit whose explicit parent_work_unit_id was hidden/filtered out (prevents hidden-subtree leakage).
    const authorizedOutbox = work.outbox
      .filter((op) => {
        if (op.child_thread_id && !visibleThreadIds.has(op.child_thread_id)) return false;
        if (op.parent_work_unit_id && !visibleUnitIds.has(op.parent_work_unit_id)) return false;
        return true;
      })
      .map((op) => redactOutboxForBoard(op));

    const authorizedOpIds = new Set(authorizedOutbox.map((o) => o.operation_id));
    const authorizedTaskIds = new Set(authorizedOutbox.map((o) => o.task_id));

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

    visibleProjectIds.add(project.project_id);

    const perms = projectPermissions(scope);
    const canApprove = !scope.redacted && scope.isProjectManager;
    const canWrite = perms.can_write;

    // Coordinator liveness MUST come from confirmed coordinator observation (active children alone NEVER imply working).
    let coordObs = deps.getCoordinatorObservation ? await deps.getCoordinatorObservation(lobbyId, project) : null;
    if (!coordObs && project.boss_agent_id) {
      const boss = rosterById.get(project.boss_agent_id);
      if (boss && boss.status === 'working') {
        const obsCandidate = boss.last_seen ?? boss.registered_at ?? null;
        coordObs = {
          active: true,
          observedAt: isStrictUtcIsoTimestamp(obsCandidate) ? obsCandidate : null,
          startedAt: isStrictUtcIsoTimestamp(boss.registered_at) ? boss.registered_at : null,
          modelLabel: boss.model ?? boss.runtime ?? null,
          effortLabel: null,
        };
      }
    }

    const threads: ProcessFlowThreadInput[] = work.threads.map((t) => ({
      threadId: t.thread_id,
      parentThreadId: t.parent_thread_id ?? null,
      title: t.title || t.name || t.thread_id,
      linkedTaskId: t.linked_task_id ?? null,
      linkedWorkUnitId: t.linked_work_unit_id ?? null,
      updatedAt: t.updated_at ?? null,
      hasDiffAvailable: false,
    }));

    const requests: ProcessFlowRequestInput[] = work.requests
      .filter((r) => {
        const opId = typeof r.context?.operation_id === 'string' ? r.context.operation_id : null;
        const taskId = r.task_id ?? (typeof r.context?.task_id === 'string' ? r.context.task_id : null);
        const threadId = r.child_thread_id ?? (typeof r.context?.room_id === 'string' ? r.context.room_id : null);
        if (opId && !authorizedOpIds.has(opId)) return false;
        if (taskId && !authorizedTaskIds.has(taskId) && !authorizedOutbox.some((o) => o.task_id === taskId)) {
          // Unbound project-level request stays visible in Approvals inbox, not attached to hidden op.
          return false;
        }
        if (threadId && !visibleThreadIds.has(threadId)) return false;
        return true;
      })
      .map((r) => ({
        requestId: r.request_id,
        projectId: project.project_id,
        threadId: r.child_thread_id ?? (typeof r.context?.room_id === 'string' ? r.context.room_id : null),
        taskId: r.task_id ?? (typeof r.context?.task_id === 'string' ? r.context.task_id : null),
        operationId: typeof r.context?.operation_id === 'string' ? r.context.operation_id : null,
        category: r.category,
        title: r.title,
        status: r.status,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        canCurrentOperatorResolve: isClarificationCategory(r.category) ||
          (!r.quorum && !deps.requiresQuorum?.(r) && r.agent_id !== actor.identity),
        termsDigest: r.terms_digest ?? null,
      }));

    projectInputs.push({
      project,
      workspaceTag: project.repository_scope?.repository || project.name,
      privateScope: project.visibility === 'private',
      coordinatorActive: coordObs?.active ?? false,
      coordinatorObservedAt: coordObs?.observedAt ?? null,
      coordinatorStartedAt: coordObs?.startedAt ?? null,
      coordinatorModelLabel: coordObs?.modelLabel ?? null,
      coordinatorEffortLabel: coordObs?.effortLabel ?? null,
      coordinatorFencedReason: coordObs?.fencedReason ?? null,
      canWrite,
      canApprove,
      canMarkSeen: !scope.redacted,
      canOpenDiff: true,
      threads,
      outbox: authorizedOutbox,
      tasks: work.tasks,
      requests,
    });
  }

  // Load ONLY current authenticated operator's seen markers.
  const operatorId = actor.identity ?? '';
  const rawMarkers = operatorId ? await deps.store.listProcessFlowSeenMarkers(lobbyId, operatorId) : [];
  const seenMarkers = rawMarkers
    .filter((m) => visibleProjectIds.has(m.project_id))
    .map((m) => ({
      projectId: m.project_id,
      nodeId: m.node_id,
      revisionDigest: m.revision_digest,
      seenAt: m.seen_at,
    }));

  // Resolve ONLY principal-authorized provider quotas (never leaking private accounts or hidden-project quotas).
  let providerQuotas: ProviderQuotaInput[] = [];
  const hasAnyAuthorizedWork = visibleProjectIds.size > 0 || actor.isManager;
  if (deps.getProviderQuotas) {
    const raw = await deps.getProviderQuotas(lobbyId, actor, visibleProjectIds);
    providerQuotas = raw.filter((q) => {
      if (q.ownerPrincipalId && q.ownerPrincipalId !== actor.identity) return false;
      if (q.projectId && !visibleProjectIds.has(q.projectId)) return false;
      if (!q.ownerPrincipalId && !q.projectId && !hasAnyAuthorizedWork) return false;
      return true;
    });
  } else if (hasAnyAuthorizedWork) {
    const keys = await deps.store.listProviderKeys(lobbyId);
    const seenProviders = new Set<string>();
    for (const k of keys) {
      if (k.revoked_at || seenProviders.has(k.provider)) continue;
      // A roster assignment does not grant access to the owner's provider account.
      if (k.agent_ref != null && (!actor.identity || k.created_by_identity_ref !== actor.identity)) continue;
      seenProviders.add(k.provider);
      providerQuotas.push({
        provider_id: k.provider,
        label: `${k.provider} (Hosted BYOK)`,
        window_label: 'Configured key',
        limit_status: {
          value: 'configured',
          freshness: 'reported',
          source: 'hosted-provider-custody',
          observed_at: k.updated_at || k.created_at,
        },
        remaining: {
          value: null,
          freshness: 'unavailable',
          source: `${k.provider}:quota`,
          observed_at: null,
        },
        reset_at: {
          value: null,
          freshness: 'unavailable',
          source: `${k.provider}:reset-header`,
          observed_at: null,
        },
      });
    }
  }

  const spendOverride = deps.getSpendOverride
    ? await deps.getSpendOverride(lobbyId, actor, visibleProjectIds)
    : null;
  const spendObsIso = hasSpendRecord && latestSpendMs !== null ? new Date(latestSpendMs).toISOString() : null;
  const confirmedSpendUsd: TaggedMetricInput<number> = spendOverride?.confirmedSpendUsd ?? {
    value: spendObsIso ? Math.round(confirmedUsdTotal * 10000) / 10000 : null,
    freshness: spendObsIso ? 'estimated' : 'unavailable',
    source: 'hosted-project-store',
    observed_at: spendObsIso,
  };
  const reservedSpendUsd: TaggedMetricInput<number> = spendOverride?.reservedSpendUsd ?? {
    value: spendObsIso ? Math.round(reservedUsdTotal * 10000) / 10000 : null,
    freshness: spendObsIso ? 'estimated' : 'unavailable',
    source: 'hosted-project-store',
    observed_at: spendObsIso,
  };

  const actionItems = new Map<string, ProcessFlowActionItem[]>();
  const reviewTargets = new Map<string, ProcessFlowReviewTarget>();
  const snapshot = buildProcessFlowSnapshot({
    actionItems, reviewTargets,
    nowMs,
    scopeId: `hosted:${lobbyId}`,
    streamFreshness: streamState?.freshness ?? 'live',
    streamDisconnected: streamState?.disconnected,
    streamObservedAt: streamState?.observedAt ?? null,
    staleThresholdMs: streamState?.staleThresholdMs ?? deps.staleThresholdMs,
    projects: projectInputs,
    seenMarkers,
    providerQuotas,
    confirmedSpendUsd,
    reservedSpendUsd,
    operatorCanViewMetrics: hasAnyAuthorizedWork,
  });

  // A membership or project revision may have changed while awaiting telemetry or marker reads.
  const liveLobby = await deps.store.getLobby(lobbyId);
  const liveActor = liveLobby && await resolveLiveLobbyActor({ ...scopeCtx, scopedLobby: liveLobby }, liveLobby);
  if (!liveActor || actor.identity !== liveActor.identity || actor.role !== liveActor.role ||
      actor.isManager !== liveActor.isManager || actor.memberRole !== liveActor.memberRole) {
    throw new ProcessFlowError('ACCESS_CHANGED', 'Workspace access changed.', 403);
  }
  for (const { project } of projectInputs) {
    const current = await deps.store.getProject(lobbyId, project.project_id);
    if (!current || current.revision !== project.revision || current.status === 'archived') {
      throw new ProcessFlowError('REVISION_MISMATCH', 'Project changed during refresh.', 409);
    }
  }
  return { snapshot, actionItems, reviewTargets, visibleProjectIds };
}

export async function handleHostedProcessFlowRoutes(deps: HostedProcessFlowRouteDeps): Promise<boolean> {
  const { path, url, req, res, store, scopedLobby, json, readBody } = deps;
  const streamMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/process-flow\/stream$/);
  const match = streamMatch
    ? null
    : path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/process-flow(?:\/nodes\/([^/]+)\/(seen|actions))?$/);
  if (!streamMatch && !match) return false;

  res.setHeader('Cache-Control', 'no-store');

  const lobbyId = decodeURIComponent((streamMatch?.[1] ?? match?.[1])!);
  const nodeId = match?.[2] ? decodeURIComponent(match[2]) : undefined;
  const action = match?.[3];

  if (hasForbiddenQueryOverrides(url)) {
    json({ error: 'Caller-supplied scope or identity overrides are forbidden.', code: 'INVALID_REQUEST' }, 400);
    return true;
  }

  const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
  if (!lobby) {
    json({ error: 'lobby not found', code: 'LOBBY_NOT_FOUND' }, 404);
    return true;
  }

  const scopeCtx: ProjectScopeResolverContext = {
    store,
    scopedLobby: lobby,
    isVerifiedPlatformAdminReq: deps.isVerifiedPlatformAdminReq,
    verifiedAdminIdentity: deps.verifiedAdminIdentity,
    sessionIdentity: deps.sessionIdentity,
    isLobbyManager: deps.isLobbyManager,
  };
  const actor = await resolveLiveLobbyActor(scopeCtx, lobby);

  if (actor.role === 'revoked') {
    json({ error: 'Lobby membership has been revoked.', code: 'MEMBERSHIP_REVOKED' }, 403);
    return true;
  }
  if (actor.role === 'expired') {
    json({ error: 'Lobby membership has expired.', code: 'MEMBERSHIP_EXPIRED' }, 403);
    return true;
  }
  if (lobby.visibility === 'private' && !actor.isMember && !actor.isManager) {
    const status = actor.role === 'visitor' ? 401 : 403;
    json(
      {
        error: status === 401 ? 'Authentication required.' : 'Private lobby membership required.',
        code: status === 401 ? 'AUTH_REQUIRED' : 'ROLE_FORBIDDEN',
      },
      status,
    );
    return true;
  }

  const nowMs = deps.nowMs?.() ?? Date.now();

  // ── GET /api/v1/agent-lobby/lobbies/:lobbyId/process-flow/stream ──
  if (streamMatch) {
    if (req.method !== 'GET') {
      json({ error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, 405);
      return true;
    }
    if (!actor.identity || (!actor.isMember && !actor.isManager)) {
      const status = actor.role === 'visitor' ? 401 : 403;
      json(
        {
          error: status === 401 ? 'Authentication required.' : 'Active lobby member access required for live stream.',
          code: status === 401 ? 'AUTH_REQUIRED' : 'ROLE_FORBIDDEN',
        },
        status,
      );
      return true;
    }
    if (!deps.streamHub) {
      json({ error: 'Process flow stream unavailable.', code: 'STREAM_UNAVAILABLE' }, 503);
      return true;
    }
    deps.streamHub.subscribe({
      req,
      res,
      lobbyId,
      actorIdentity: actor.identity,
      scopeCtx,
      observedAt: new Date(nowMs).toISOString(),
    });
    return true;
  }

  // ── GET /api/v1/agent-lobby/lobbies/:lobbyId/process-flow ──
  if ((!nodeId && !action) || action === 'actions') {
    if (req.method !== 'GET') {
      json({ error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, 405);
      return true;
    }
    try {
      const { snapshot, actionItems, reviewTargets } = await resolveHostedSnapshotForActor(deps, lobby, actor, scopeCtx, nowMs);
      if (nodeId) {
        const node = snapshot.nodes.find((n) => n.id === nodeId);
        const data = node
          ? { nodeId, revisionDigest: node.revisionDigest, items: actionItems.get(nodeId) ?? [], review: reviewTargets.get(nodeId) ?? null }
          : { error: 'Process flow node not found.', code: 'PROCESS_FLOW_NODE_NOT_FOUND' };
        json(data, node ? 200 : 404);
        return true;
      }
      json(snapshot, 200);
    } catch (err) {
      if (err instanceof ProcessFlowError) {
        json({ error: err.message, code: err.code }, err.status);
      } else {
        json({ error: 'Process flow snapshot is currently unavailable.', code: 'PROCESS_FLOW_UNAVAILABLE' }, 503);
      }
    }
    return true;
  }

  // ── POST /api/v1/agent-lobby/lobbies/:lobbyId/process-flow/nodes/:nodeId/seen ──
  if (nodeId && action === 'seen') {
    if (req.method !== 'POST') {
      json({ error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, 405);
      return true;
    }
    if (!actor.identity || (!actor.isMember && !actor.isManager)) {
      const status = actor.role === 'visitor' ? 401 : 403;
      json(
        {
          error: status === 401 ? 'Authentication required.' : 'Active lobby member access required.',
          code: status === 401 ? 'AUTH_REQUIRED' : 'ROLE_FORBIDDEN',
        },
        status,
      );
      return true;
    }

    let rawBody: unknown;
    try {
      rawBody = await readBody(req, 16 * 1024);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid JSON request body.';
      const tooLarge = /too large|413/i.test(msg);
      json({ error: msg, code: tooLarge ? 'BODY_TOO_LARGE' : 'INVALID_JSON' }, tooLarge ? 413 : 400);
      return true;
    }
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      json({ error: 'Request body must be a JSON object containing only { revisionDigest }.', code: 'INVALID_REQUEST' }, 400);
      return true;
    }
    const rec = rawBody as Record<string, unknown>;
    if (rec.__invalid_json || rec.__read_error) {
      json({ error: 'Invalid JSON request body.', code: 'INVALID_JSON' }, 400);
      return true;
    }
    if (rec.__body_too_large) {
      json({ error: 'Request body is too large.', code: 'BODY_TOO_LARGE' }, 413);
      return true;
    }
    const extraKeys = Object.keys(rec).filter((k) => !SEEN_ALLOWED_KEYS.has(k));
    if (extraKeys.length > 0) {
      json({ error: `Unexpected field(s): ${extraKeys.slice(0, 5).join(', ')}.`, code: 'INVALID_REQUEST' }, 400);
      return true;
    }
    const revisionDigest = typeof rec.revisionDigest === 'string' ? rec.revisionDigest.trim() : '';
    if (!revisionDigest || revisionDigest.length > 128) {
      json({ error: 'revisionDigest must be a non-empty string.', code: 'INVALID_REQUEST' }, 400);
      return true;
    }

    try {
      const { snapshot } = await resolveHostedSnapshotForActor(deps, lobby, actor, scopeCtx, nowMs);
      const target = snapshot.nodes.find((n) => n.id === nodeId);
      if (!target) {
        // Uniform 404 for both nonexistent and unauthorized nodes (zero existence oracle).
        json({ error: 'Process flow node not found.', code: 'PROCESS_FLOW_NODE_NOT_FOUND' }, 404);
        return true;
      }

      // Atomically re-verify live scope immediately before persisting.
      const recheck = await resolveAndAuthorizeProjectScope(scopeCtx, {
        lobbyId,
        projectId: target.projectId,
        threadId: target.threadId ?? undefined,
        action: 'read',
      });
      if (!recheck.ok || recheck.redacted) {
        json({ error: 'Process flow node not found.', code: 'PROCESS_FLOW_NODE_NOT_FOUND' }, 404);
        return true;
      }

      if (target.state !== 'done_to_review') {
        json(
          {
            error:
              'Only completed reviewable nodes (done_to_review) can be marked seen; Mark seen never approves or resolves pending requests.',
            code: 'MARK_SEEN_DONE_NODES_ONLY',
          },
          400,
        );
        return true;
      }

      if (!target.quickActions.includes('mark_seen')) {
        json({ error: 'Refresh the live snapshot.', code: 'REVISION_MISMATCH' }, 409);
        return true;
      }
      if (target.revisionDigest !== revisionDigest) {
        json(
          {
            error: 'Node revision digest changed; refresh before marking seen.',
            code: 'REVISION_MISMATCH',
          },
          409,
        );
        return true;
      }

      const saved = await store.upsertProcessFlowSeenMarker({
        lobby_id: lobbyId,
        project_id: target.projectId,
        operator_id: actor.identity,
        node_id: target.id,
        revision_digest: target.revisionDigest,
        seen_at: new Date(nowMs).toISOString(),
      });
      await deps.streamHub?.notify(lobbyId, 'mark_seen', { projectId: target.projectId, operationId: target.operationId ?? undefined, nowMs });
      deps.onMarkerUpdated?.(lobbyId, target.projectId, target.id, actor.identity);
      json(
        {
          nodeId: saved.node_id,
          revisionDigest: saved.revision_digest,
          seenAt: saved.seen_at,
        },
        200,
      );
    } catch (err) {
      if (err instanceof ProcessFlowError) {
        json({ error: err.message, code: err.code }, err.status);
      } else {
        json({ error: 'Unable to persist seen marker.', code: 'SEEN_STORE_UNAVAILABLE' }, 503);
      }
    }
    return true;
  }

  return false;
}
