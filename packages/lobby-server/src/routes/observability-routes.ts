// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Modular lobby observability routes — Task DAG summary, Task Run Trace, and Lobby Budget Summary.
 */

import type { IncomingMessage } from 'node:http';
import {
  DEFAULT_ROOM_ID,
  buildCanonicalDecisionSummary,
  formatTrayDecisionPayload,
  type ActiveRunInput,
  type LobbySession,
  type LobbyTask,
  type PendingDecisionItem,
  type ProviderQuotaInput,
  type ReconciliationItem,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import { computeDagSummary } from '../hosted/task-dag.js';
import { buildLobbyBudgetSummary, buildTaskRunTrace } from '../hosted/run-trace.js';
import {
  canActorAccessRoomWithProjectScope,
  evaluateProjectVisibilityForActor,
  resolveAndAuthorizeProjectScope,
  resolveLiveLobbyActor,
  type ProjectScopeResolverContext,
} from './project-scope.js';

export interface ObservabilityRouteContext {
  path: string;
  req: IncomingMessage;
  scopedLobby: LobbySession | undefined;
  store: LobbyStore;
  json: (data: unknown, status?: number) => void;
  /** Optional Phase 47 live actor/scope context — when provided, private project tasks & traces fail closed. */
  scopeCtx?: Omit<ProjectScopeResolverContext, 'store' | 'scopedLobby'>;
  /** Optional clock seam for deterministic testing. */
  nowMs?: () => number;
}

/** Returns true if the route was handled. */
export async function handleObservabilityRoutes(ctx: ObservabilityRouteContext): Promise<boolean> {
  const { path, req, scopedLobby, store, json, scopeCtx } = ctx;
  if (req.method !== 'GET') return false;

  const fullScopeCtx: ProjectScopeResolverContext | null = scopeCtx
    ? { ...scopeCtx, store, scopedLobby }
    : null;

  const canViewTaskInObservability = async (lobbyId: string, task: LobbyTask): Promise<boolean> => {
    const room = task.room_id ? await store.getRoom(lobbyId, task.room_id) : undefined;
    const effectiveProjectId = task.project_id ?? room?.project_id ?? null;
    const tCtx = task.context as Record<string, unknown> | undefined;
    const isPrivate = Boolean(
      effectiveProjectId ||
      tCtx?.private_workflow === true ||
      (room && room.visibility !== 'public'),
    );
    if (!isPrivate) return true;
    if (!fullScopeCtx || !scopedLobby) return false;
    if (effectiveProjectId) {
      const res = await resolveAndAuthorizeProjectScope(fullScopeCtx, {
        lobbyId,
        projectId: effectiveProjectId,
        threadId: room?.project_id === effectiveProjectId ? room.room_id : undefined,
        taskId: task.project_id === effectiveProjectId ? task.task_id : undefined,
        action: 'read',
      });
      return res.ok && !res.redacted;
    }
    const actor = await resolveLiveLobbyActor(fullScopeCtx, scopedLobby);
    if (actor.isManager) return true;
    if (!actor.isMember || !actor.identity) return false;
    if (room) return canActorAccessRoomWithProjectScope(store, lobbyId, room, actor);
    return task.assigned_to === actor.identity || task.assigned_by === actor.identity;
  };

  const taskDagMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/tasks\/dag$/);
  if (taskDagMatch) {
    const lobbyId = taskDagMatch[1];
    if (!scopedLobby) { json({ error: 'lobby not found' }, 404); return true; }
    const allTasks = await store.listTasks(lobbyId);
    const visibleTasks: LobbyTask[] = [];
    for (const t of allTasks) {
      if (await canViewTaskInObservability(lobbyId, t)) visibleTasks.push(t);
    }
    json({ dag: computeDagSummary(visibleTasks) });
    return true;
  }

  const taskTraceMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/tasks\/([^/]+)\/trace$/);
  if (taskTraceMatch) {
    const lobbyId = taskTraceMatch[1];
    const taskId = taskTraceMatch[2];
    if (!scopedLobby) { json({ error: 'lobby not found' }, 404); return true; }
    const task = await store.getTask(lobbyId, taskId);
    if (!task) { json({ error: 'task not found' }, 404); return true; }
    if (!(await canViewTaskInObservability(lobbyId, task))) {
      json({ error: 'task not found' }, 404);
      return true;
    }
    const rawEvents = await store.listEvents(lobbyId);
    const roomsById = new Map((await store.listRooms(lobbyId)).map((r) => [r.room_id, r]));
    const actor = fullScopeCtx ? await resolveLiveLobbyActor(fullScopeCtx, scopedLobby) : null;
    const isMgr = Boolean(actor?.isManager);
    const events = isMgr
      ? rawEvents
      : rawEvents.filter((ev) => {
          const det = ev.detail as Record<string, unknown> | undefined;
          if (!det) return true;
          if (det.private === true) return false;
          if (typeof det.project_id === 'string' && det.project_id && det.project_id !== task.project_id) return false;
          const rid = typeof det.room_id === 'string' ? det.room_id : (typeof det.thread_id === 'string' ? det.thread_id : undefined);
          if (rid && rid !== DEFAULT_ROOM_ID) {
            const r = roomsById.get(rid);
            if (r && r.project_id && r.project_id !== task.project_id) return false;
          }
          return true;
        });
    const hostedState = store.readHostedState(lobbyId);
    json({
      trace: buildTaskRunTrace({ task, events, hostedState }),
      budget: buildLobbyBudgetSummary(hostedState),
    });
    return true;
  }

  const budgetSummaryMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/budget-summary$/);
  if (budgetSummaryMatch) {
    const lobbyId = budgetSummaryMatch[1];
    if (!scopedLobby) { json({ error: 'lobby not found' }, 404); return true; }
    const hostedState = store.readHostedState(lobbyId);
    json({ budget: buildLobbyBudgetSummary(hostedState) });
    return true;
  }

  // Phase 48 / Sprint 48.0.4 — Canonical Decision Summary (`GET /api/v1/agent-lobby/lobbies/:lobbyId/decision-summary`)
  const decisionSummaryMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/decision-summary$/);
  if (decisionSummaryMatch) {
    const lobbyId = decodeURIComponent(decisionSummaryMatch[1]!);
    if (scopedLobby?.lobby_id !== lobbyId) { json({ error: 'lobby not found' }, 404); return true; }
    if (!scopedLobby) { json({ error: 'lobby not found' }, 404); return true; }
    const actor = fullScopeCtx ? await resolveLiveLobbyActor(fullScopeCtx, scopedLobby) : null;
    const isMemberOrMgr = Boolean(actor && (actor.isManager || actor.isMember));
    const isRevokedOrExpired = actor?.role === 'revoked' || actor?.role === 'expired';
    if (isRevokedOrExpired) {
      json({ error: 'Lobby membership is revoked or expired.' }, 403);
      return true;
    }

    const nowMs = ctx.nowMs?.() ?? Date.now();
    // Filter projects strictly through the authoritative 6-role visibility evaluator.
    const allProjects = await store.listProjects(lobbyId);
    const fullAccessProjectIds = new Set<string>();
    for (const p of allProjects) {
      if (!actor) continue;
      const vis = evaluateProjectVisibilityForActor(p, actor);
      if (vis.visible) {
        if (!vis.redacted) fullAccessProjectIds.add(p.project_id);
      }
    }

    // Pending approval requests — only visible to authenticated members/managers and scoped to visible projects.
    const pendingDecisions: PendingDecisionItem[] = [];
    if (isMemberOrMgr) {
      const allRequests = await store.listLobbyRequests(lobbyId);
      for (const reqItem of allRequests) {
        if (reqItem.status !== 'pending' && reqItem.status !== 'quorum_pending') continue;
        // Legacy stores also list unbound requests. Never project those into another lobby.
        if (reqItem.context?.lobby_id !== lobbyId) continue;
        const roomId = reqItem.child_thread_id || (typeof reqItem.context.room_id === 'string' ? reqItem.context.room_id : null);
        if (roomId) {
          const room = await store.getRoom(lobbyId, roomId);
          if (!room || !actor || room.lobby_id !== lobbyId || (room.project_id ?? null) !== (reqItem.project_id ?? null)
              || !await canActorAccessRoomWithProjectScope(store, lobbyId, room, actor)) continue;
        }
        if (reqItem.project_id && (!fullAccessProjectIds.has(reqItem.project_id) || !fullScopeCtx ||
            !(await resolveAndAuthorizeProjectScope(fullScopeCtx, { lobbyId, projectId: reqItem.project_id,
              requestId: reqItem.request_id, action: 'read' })).ok)) continue;
        const kind: PendingDecisionItem['kind'] =
          reqItem.category === 'scope_change'
            ? 'scope'
            : reqItem.category === 'pr_review' || reqItem.category === 'merge_readiness'
              ? 'review'
              : 'approval';
        const termsCost =
          reqItem.terms && typeof reqItem.terms.estimated_cost_usd === 'number'
            ? reqItem.terms.estimated_cost_usd
            : null;
        pendingDecisions.push({
          decision_id: reqItem.request_id,
          kind,
          title: reqItem.title,
          summary: reqItem.description,
          project_id: reqItem.project_id ?? null,
          request_id: reqItem.request_id,
          target_view: 'approvals',
          action_label: 'Review approval',
          action_path: `/panel/?lobby=${encodeURIComponent(lobbyId)}&tab=approvals`,
          requested_at: reqItem.created_at,
          estimated_cost_usd: termsCost,
        });
      }
    }

    // Active project outbox runs (for authorized project members/managers) + active visible lobby tasks.
    const activeRuns: ActiveRunInput[] = [];
    const reconciliationItems: ReconciliationItem[] = [];
    const seenRunIds = new Set<string>();
    let projectConfirmedUsd = 0;
    let projectReservedUsd = 0;
    let latestProjectSpendMs: number | null = null;

    for (const projectId of fullAccessProjectIds) {
      const outboxList = await store.listProjectOutbox(lobbyId, projectId);
      for (const op of outboxList) {
        if (op.child_thread_id && fullScopeCtx && !actor?.isManager) {
          const access = await resolveAndAuthorizeProjectScope(fullScopeCtx, {
            lobbyId, projectId, threadId: op.child_thread_id, action: 'read',
          });
          if (!access.ok || access.redacted) continue;
        }
        const obs = Date.parse(op.updated_at || op.created_at);
        if (Number.isFinite(obs) && (latestProjectSpendMs === null || obs > latestProjectSpendMs)) {
          latestProjectSpendMs = obs;
        }
        const cost = Number(op.estimated_cost_usd ?? 0);
        if (op.status === 'completed') {
          projectConfirmedUsd += op.billing_mode === 'free_local' ? 0 : cost;
        } else if (op.status === 'active' || op.status === 'queued' || op.status === 'blocked') {
          projectReservedUsd += op.billing_mode === 'free_local' ? 0 : cost;
        }
        if (op.reconciliation_required) {
          reconciliationItems.push({
            id: op.operation_id,
            summary: `Work unit ${op.work_unit_id} has an in-flight external action requiring reconciliation.`,
            external_action_note:
              'Local state rollback never reverses external actions such as completed payments or public GitHub PRs.',
          });
        }
        if (op.status === 'active' || op.status === 'blocked') {
          const rid = op.runtime_session_id || op.operation_id;
          seenRunIds.add(rid);
          seenRunIds.add(op.task_id);
          activeRuns.push({
            run_id: rid,
            title: `${op.work_unit_id} (${op.assignee_agent_id})`,
            project_id: op.project_id,
            operation_id: op.operation_id,
            execution_mode: op.execution_mode || 'draft_proposal',
            status: op.status,
            last_confirmed_event: op.evidence?.summary
              ? `Report: ${op.evidence.summary}`
              : op.workbench_publish_op_id
                ? 'Draft PR publish intent recorded'
                : op.runtime_session_id
                  ? `Running in ${op.execution_mode || 'draft_proposal'}`
                  : `Assigned (${op.status})`,
            last_confirmed_at: op.evidence?.reported_at || op.updated_at || op.created_at,
            last_heartbeat_at: op.updated_at || null,
            reconciliation_required: Boolean(op.reconciliation_required),
          });
        }
      }
    }

    const allTasks = await store.listTasks(lobbyId);
    for (const t of allTasks) {
      if (t.status !== 'in_progress' && t.status !== 'assigned') continue;
      if (!(await canViewTaskInObservability(lobbyId, t))) continue;
      if (seenRunIds.has(t.task_id)) continue;
      const taskObservedAt = t.started_at || t.accepted_at || t.assigned_at;
      activeRuns.push({
        run_id: t.task_id,
        title: t.title,
        project_id: t.project_id ?? null,
        execution_mode: 'hosted_task',
        status: t.status,
        last_confirmed_event: `Task ${t.status}`,
        last_confirmed_at: taskObservedAt,
        last_heartbeat_at: taskObservedAt,
        reconciliation_required: false,
      });
    }

    const providerQuotas: ProviderQuotaInput[] = [];
    if (isMemberOrMgr) {
      const keys = await store.listProviderKeys(lobbyId);
      const seenProviders = new Set<string>();
      for (const k of keys) {
        if (k.revoked_at || seenProviders.has(k.provider)) continue;
        seenProviders.add(k.provider);
        providerQuotas.push({
          provider_id: k.provider,
          label: `${k.provider} (Hosted BYOK)`,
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
            note: 'Provider did not expose live remaining quota header.',
          },
          reset_at: {
            value: null,
            freshness: 'unavailable',
            source: `${k.provider}:reset-header`,
            observed_at: null,
            note: 'Provider did not expose a reset header; countdown not invented.',
          },
        });
      }
    }

    const spendObsIso = latestProjectSpendMs !== null ? new Date(latestProjectSpendMs).toISOString() : null;
    // The lobby token aggregate includes private projects and may overlap the same assignments.
    const confirmedUsd = isMemberOrMgr && spendObsIso ? Math.round(projectConfirmedUsd * 10000) / 10000 : null;
    const reservedUsd = isMemberOrMgr && spendObsIso ? Math.round(projectReservedUsd * 10000) / 10000 : null;

    const summary = buildCanonicalDecisionSummary({
      surface: 'hosted',
      nowMs,
      backgroundPaused: scopedLobby.status === 'paused',
      walletMode: 'browse_only_zero',
      walletAutomaticSpendUsd: 0,
      pendingDecisions,
      activeRuns,
      confirmedSpendUsd: {
        value: confirmedUsd,
        freshness: 'estimated',
        source: 'hosted-project-store',
        observed_at: spendObsIso,
      },
      reservedSpendUsd: {
        value: reservedUsd,
        freshness: 'estimated',
        source: 'hosted-project-store',
        observed_at: spendObsIso,
      },
      providerQuotas,
      gpuThermal: {
        value: null,
        freshness: 'unavailable',
        source: 'hosted-cloud-surface',
        observed_at: null,
        note: 'Host GPU thermals are not available on Hosted surfaces.',
      },
      reconciliationItems,
    });

    json({ ok: true, summary, tray: formatTrayDecisionPayload(summary) });
    return true;
  }

  return false;
}
