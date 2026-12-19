// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Server-enforced Task DAG Engine — validates task dependency graphs (no missing prerequisites,
 * no self-dependencies, no cycles), determines when waiting downstream tasks become ready for
 * dispatch after an upstream task completes, and propagates upstream failures cleanly.
 */

import type { LobbyTask } from '@agent-os-protocol/protocol-core';

export interface DagValidationResult {
  ok: boolean;
  error?: string;
}

export interface DagDependencyStatus {
  satisfied: boolean;
  pending: string[];
  failed: string[];
}

export interface DagSummary {
  total: number;
  waiting: number;
  ready: number;
  running: number;
  completed: number;
  failed: number;
  /** Nodes held by the Hybrid Feast router for human review (never silently re-routed). */
  paused: number;
  edges: Array<{ from: string; to: string }>;
}

/** Validate that `dependsOn` references existing tasks and introduces no dependency cycle. */
export function validateTaskDependencies(
  existingTasks: LobbyTask[],
  candidateTaskId: string,
  dependsOn: string[] | undefined,
): DagValidationResult {
  if (!dependsOn || dependsOn.length === 0) return { ok: true };
  const byId = new Map(existingTasks.map(t => [t.task_id, t]));
  const unique = [...new Set(dependsOn.map(d => d.trim()).filter(Boolean))];
  for (const depId of unique) {
    if (depId === candidateTaskId) {
      return { ok: false, error: `Task cannot depend on itself (${depId}).` };
    }
    if (!byId.has(depId)) {
      return { ok: false, error: `Unknown prerequisite task: ${depId}.` };
    }
  }
  // Cycle detection: verify no prerequisite transitively depends on candidateTaskId.
  const adj = new Map<string, string[]>();
  for (const t of existingTasks) {
    adj.set(t.task_id, t.depends_on ?? []);
  }
  adj.set(candidateTaskId, unique);

  const visited = new Set<string>();
  const stack = new Set<string>();
  const hasCycle = (node: string): boolean => {
    if (stack.has(node)) return true;
    if (visited.has(node)) return false;
    visited.add(node);
    stack.add(node);
    for (const next of adj.get(node) ?? []) {
      if (hasCycle(next)) return true;
    }
    stack.delete(node);
    return false;
  };
  if (hasCycle(candidateTaskId)) {
    return { ok: false, error: 'Dependency cycle detected in task DAG.' };
  }
  return { ok: true };
}

/** Evaluate whether every prerequisite in `dependsOn` has completed. */
export function evaluateDependencies(
  tasksById: Map<string, LobbyTask>,
  dependsOn: string[] | undefined,
): DagDependencyStatus {
  if (!dependsOn || dependsOn.length === 0) {
    return { satisfied: true, pending: [], failed: [] };
  }
  const pending: string[] = [];
  const failed: string[] = [];
  for (const depId of dependsOn) {
    const dep = tasksById.get(depId);
    if (!dep) {
      failed.push(depId);
    } else if (dep.status === 'failed' || dep.status === 'cancelled') {
      failed.push(depId);
    } else if (dep.status !== 'completed') {
      pending.push(depId);
    }
  }
  return { satisfied: pending.length === 0 && failed.length === 0, pending, failed };
}

/**
 * Find all `pending` tasks whose prerequisites are now all `completed`. Feast-paused nodes
 * (`dag_state: 'paused'`) stay paused until a human / the Boss resumes them.
 */
export function findNewlyReadyTasks(allTasks: LobbyTask[]): LobbyTask[] {
  const byId = new Map(allTasks.map(t => [t.task_id, t]));
  return allTasks.filter((t) => {
    if (t.status !== 'pending' || !t.depends_on?.length || t.dag_state === 'paused') return false;
    return evaluateDependencies(byId, t.depends_on).satisfied;
  });
}

/** Find all `pending` tasks that are now blocked because at least one upstream prerequisite failed/cancelled. */
export function findBlockedByFailureTasks(allTasks: LobbyTask[]): Array<{ task: LobbyTask; failedDeps: string[] }> {
  const byId = new Map(allTasks.map(t => [t.task_id, t]));
  const blocked: Array<{ task: LobbyTask; failedDeps: string[] }> = [];
  for (const t of allTasks) {
    if (t.status !== 'pending' || !t.depends_on?.length || t.dag_state === 'failed') continue;
    const status = evaluateDependencies(byId, t.depends_on);
    if (status.failed.length > 0) {
      blocked.push({ task: t, failedDeps: status.failed });
    }
  }
  return blocked;
}

/** Compute an aggregate DAG status summary and directed edge list for visualization/monitoring. */
export function computeDagSummary(allTasks: LobbyTask[]): DagSummary {
  let waiting = 0;
  let ready = 0;
  let running = 0;
  let completed = 0;
  let failed = 0;
  let paused = 0;
  const edges: Array<{ from: string; to: string }> = [];
  for (const t of allTasks) {
    for (const dep of t.depends_on ?? []) {
      edges.push({ from: dep, to: t.task_id });
    }
    if (t.status === 'completed') completed++;
    else if (t.status === 'failed' || t.status === 'cancelled' || t.dag_state === 'failed') failed++;
    else if (t.status === 'in_progress' || t.status === 'accepted') running++;
    else if (t.dag_state === 'paused') paused++;
    else if (t.status === 'pending' && t.depends_on?.length) waiting++;
    else ready++;
  }
  return { total: allTasks.length, waiting, ready, running, completed, failed, paused, edges };
}
