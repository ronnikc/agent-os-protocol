// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Modular lobby observability routes — Task DAG summary, Task Run Trace, and Lobby Budget Summary.
 */

import type { IncomingMessage } from 'node:http';
import type { LobbySession } from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import { computeDagSummary } from '../hosted/task-dag.js';
import { buildLobbyBudgetSummary, buildTaskRunTrace } from '../hosted/run-trace.js';

export interface ObservabilityRouteContext {
  path: string;
  req: IncomingMessage;
  scopedLobby: LobbySession | undefined;
  store: LobbyStore;
  json: (data: unknown, status?: number) => void;
}

/** Returns true if the route was handled. */
export async function handleObservabilityRoutes(ctx: ObservabilityRouteContext): Promise<boolean> {
  const { path, req, scopedLobby, store, json } = ctx;
  if (req.method !== 'GET') return false;

  const taskDagMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/tasks\/dag$/);
  if (taskDagMatch) {
    const lobbyId = taskDagMatch[1];
    if (!scopedLobby) { json({ error: 'lobby not found' }, 404); return true; }
    const tasks = await store.listTasks(lobbyId);
    json({ dag: computeDagSummary(tasks) });
    return true;
  }

  const taskTraceMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/tasks\/([^/]+)\/trace$/);
  if (taskTraceMatch) {
    const lobbyId = taskTraceMatch[1];
    const taskId = taskTraceMatch[2];
    if (!scopedLobby) { json({ error: 'lobby not found' }, 404); return true; }
    const task = await store.getTask(lobbyId, taskId);
    if (!task) { json({ error: 'task not found' }, 404); return true; }
    const events = await store.listEvents(lobbyId);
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
