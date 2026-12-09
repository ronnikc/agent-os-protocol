// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Run Trace & Cost Attribution Aggregator — correlates task lifecycle events, recalled skills
 * (`<skillId>@v<version>`), cloud/local workspace runs, guardrail redactions, and token/cost
 * attribution into a unified timeline + lobby budget burn-down summary.
 */

import type { LobbyEvent, LobbyTask } from '@agent-os-protocol/protocol-core';
import type { HostedState } from './hosted-state.js';

export interface TraceEntry {
  at: string;
  kind: 'lifecycle' | 'skill_recall' | 'workspace_run' | 'guardrail' | 'usage';
  summary: string;
  actor?: string;
  detail?: Record<string, unknown>;
}

export interface TaskRunTrace {
  taskId: string;
  title: string;
  status: string;
  assignedTo: string;
  dagState?: string;
  dependsOn: string[];
  recalledSkills: string[];
  tokens: { reserved: number; actual: number; total: number; estimatedCostUsd: number };
  workspaceRuns: Array<{
    id: string;
    kind: 'model' | 'workspace';
    state: string;
    profileId?: string;
    region?: string;
    cleanup?: string;
    exitCode?: number | null;
  }>;
  timeline: TraceEntry[];
}

export interface LobbyBudgetSummary {
  totalReservedTokens: number;
  totalActualTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  periodLimitTokens: number | null;
  utilizationPct: number | null;
  activeRuns: number;
  byTask: Record<string, { tokens: number; costUsd: number; runs: number }>;
}

/** Blended USD cost estimate per token when a provider does not report explicit USD cost. */
export function estimateTokenCostUsd(tokens: number): number {
  return Math.round((tokens * 0.000006) * 100000) / 100000;
}

export function buildTaskRunTrace(input: {
  task: LobbyTask;
  events: LobbyEvent[];
  hostedState?: HostedState;
  localTelemetry?: { runtime?: string; model?: string; tokensUsed?: number; costUsd?: number };
}): TaskRunTrace {
  const { task, events, hostedState, localTelemetry } = input;
  const timeline: TraceEntry[] = [];
  const recalledSet = new Set<string>();
  let reservedTokens = 0;
  let actualTokens = 0;
  let explicitCostUsd = 0;

  for (const ev of events) {
    const d = (ev.detail ?? {}) as Record<string, unknown>;
    const matchesTask = d.task_id === task.task_id || d.taskId === task.task_id;
    if (!matchesTask) continue;
    const isGuardrail = ev.type === 'message_rejected' || ev.type === 'chat_relay_failed';
    timeline.push({
      at: ev.at,
      kind: isGuardrail ? 'guardrail' : 'lifecycle',
      summary: `${ev.type}${d.status ? ` (${d.status})` : ''}${d.dag_unblocked_by ? ` — unblocked by ${d.dag_unblocked_by}` : ''}`,
      actor: ev.actor_id,
      detail: d,
    });
  }

  const workspaceRuns: TaskRunTrace['workspaceRuns'] = [];
  if (hostedState) {
    for (const a of hostedState.audit ?? []) {
      const matchesTask = a.subject === task.task_id || a.target === task.task_id;
      if (!matchesTask) continue;
      if (a.action === 'training_context_prepared') {
        const ids = Array.isArray(a.lessonIds) ? a.lessonIds.map(String) : [];
        ids.forEach(id => recalledSet.add(id));
        timeline.push({
          at: new Date(a.at).toISOString(),
          kind: 'skill_recall',
          summary: `Recalled ${ids.length} skill/lesson record(s): ${ids.join(', ') || 'none'}`,
          actor: a.actor,
          detail: { lessonIds: ids },
        });
      } else {
        timeline.push({
          at: new Date(a.at).toISOString(),
          kind: 'workspace_run',
          summary: `${a.action}${a.subject ? ` (${a.subject})` : ''}`,
          actor: a.actor,
        });
      }
    }

    for (const run of hostedState.runs ?? []) {
      const runTaskId = run.taskId || run.attempt?.taskId;
      if (runTaskId !== task.task_id) continue;
      workspaceRuns.push({
        id: run.id,
        kind: run.kind,
        state: run.state,
        profileId: run.attempt?.profileId,
        region: run.attempt?.region,
        cleanup: run.cleanup,
        exitCode: run.artifacts?.exitCode ?? null,
      });
      timeline.push({
        at: new Date(run.started).toISOString(),
        kind: 'workspace_run',
        summary: `${run.kind === 'workspace' ? 'Workspace' : 'Model'} run ${run.id} → ${run.state}`,
        detail: { kind: run.kind, profileId: run.attempt?.profileId, region: run.attempt?.region, cleanup: run.cleanup },
      });
      for (const u of run.usage ?? []) {
        reservedTokens += u.reserved ?? 0;
        actualTokens += u.actual ?? 0;
      }
      if ((run.usage ?? []).length > 0) {
        const runToks = run.usage.reduce((s, u) => s + (u.actual ?? u.reserved ?? 0), 0);
        timeline.push({
          at: new Date(run.started).toISOString(),
          kind: 'usage',
          summary: `Run ${run.id} usage: ${runToks} tokens`,
          detail: { runId: run.id, tokens: runToks },
        });
      }
    }
  }

  if (localTelemetry?.tokensUsed) {
    actualTokens += localTelemetry.tokensUsed;
    explicitCostUsd += localTelemetry.costUsd ?? 0;
    timeline.push({
      at: new Date().toISOString(),
      kind: 'usage',
      summary: `Local agent (${localTelemetry.runtime ?? 'cli'}${localTelemetry.model ? `/${localTelemetry.model}` : ''}): ${localTelemetry.tokensUsed} tokens`,
      actor: task.assigned_to,
      detail: { ...localTelemetry },
    });
  }

  timeline.sort((a, b) => a.at.localeCompare(b.at));
  const total = actualTokens > 0 ? actualTokens : reservedTokens;
  const estimatedCostUsd = explicitCostUsd > 0 ? explicitCostUsd : estimateTokenCostUsd(total);

  return {
    taskId: task.task_id,
    title: task.title,
    status: task.status,
    assignedTo: task.assigned_to,
    dagState: task.dag_state,
    dependsOn: task.depends_on ?? [],
    recalledSkills: [...recalledSet],
    tokens: { reserved: reservedTokens, actual: actualTokens, total, estimatedCostUsd },
    workspaceRuns,
    timeline,
  };
}

export function buildLobbyBudgetSummary(hostedState?: HostedState): LobbyBudgetSummary {
  let totalReservedTokens = 0;
  let totalActualTokens = 0;
  const byTask: Record<string, { tokens: number; costUsd: number; runs: number }> = {};
  for (const run of hostedState?.runs ?? []) {
    const key = run.taskId || run.attempt?.taskId || 'lobby';
    const runReserved = (run.usage ?? []).reduce((s, u) => s + (u.reserved ?? 0), 0);
    const runActual = (run.usage ?? []).reduce((s, u) => s + (u.actual ?? 0), 0);
    totalReservedTokens += runReserved;
    totalActualTokens += runActual;
    const effective = runActual > 0 ? runActual : runReserved;
    const cur = byTask[key] ?? { tokens: 0, costUsd: 0, runs: 0 };
    cur.tokens += effective;
    cur.costUsd = Math.round((cur.costUsd + estimateTokenCostUsd(effective)) * 100000) / 100000;
    cur.runs += 1;
    byTask[key] = cur;
  }
  const totalTokens = totalActualTokens > 0 ? totalActualTokens : totalReservedTokens;
  const periodLimitTokens = hostedState?.policy?.modelPerPeriod ?? null;
  const utilizationPct = periodLimitTokens && periodLimitTokens > 0
    ? Math.min(100, Math.round((totalTokens / periodLimitTokens) * 1000) / 10)
    : null;
  const activeRuns = (hostedState?.runs ?? []).filter(r => r.state === 'provisioning' || r.state === 'running').length;
  return {
    totalReservedTokens,
    totalActualTokens,
    totalTokens,
    estimatedCostUsd: estimateTokenCostUsd(totalTokens),
    periodLimitTokens,
    utilizationPct,
    activeRuns,
    byTask,
  };
}
