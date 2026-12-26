// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Modular lobby observability routes — Task DAG summary, Task Run Trace, and Lobby Budget Summary.
 */

import type { IncomingMessage } from 'node:http';
import { DEFAULT_ROOM_ID, type LobbySession, type LobbyTask } from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import { computeDagSummary } from '../hosted/task-dag.js';
import { buildLobbyBudgetSummary, buildTaskRunTrace } from '../hosted/run-trace.js';
import {
  canActorAccessRoomWithProjectScope,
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

  return false;
}
