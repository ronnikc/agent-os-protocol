// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Production Desktop Construction Unit Execution Dispatcher.
 *
 * Bridges Adaptive Delivery Construction fan-out on Desktop to REAL local agent execution —
 * never marking a unit `dispatched` merely because a thread, sprint card, or worktree was created:
 *
 *   1. Live `MultiplexedAgentHost` session for the assigned agent (or sole/boss running session when unassigned).
 *   2. Live connected local relay WebSocket agent (`lobby-task-assigned` delivery + `localLobbyStore` task upsert).
 *   3. Installed/configured local runtime adapter (`claude-cli`, `codex-cli`, `gemini-cli`, `antigravity-agy`,
 *      or configured local API runtime) via `detect()` -> `startAgent({ cwd: worktreePath })` -> `sendInput()`.
 *   4. Otherwise FAILS CLOSED (`WORKFLOW_NO_LIVE_EXECUTOR`) so no unit is ever marked dispatched without
 *      an actual started execution run (`linkedRunId`).
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  AgentRuntimeAdapter,
  DeliveryWorkUnit,
  DeliveryWorkflowRecord,
  LobbyTask,
  RuntimeId,
} from '@agent-os-protocol/protocol-core';
import type { MultiplexedAgentHost } from '../../../packages/relay/src/agent-host.js';

export type DesktopWorkflowRunTransport = 'multiplexed-session' | 'local-relay-ws' | 'runtime-adapter';
export type DesktopWorkflowRunState = 'running' | 'completed' | 'failed';

export interface DesktopWorkflowRunRecord {
  runId: string;
  workflowId: string;
  unitId: string;
  planRevision: number;
  idempotencyKey: string;
  linkedThreadId: string;
  linkedSprintCardId: string;
  worktreeBranch?: string;
  worktreePath?: string;
  transport: DesktopWorkflowRunTransport;
  executorId: string;
  modelId?: string;
  status: DesktopWorkflowRunState;
  startedAt: string;
  completedAt?: string;
  outputDigest?: string;
  summary?: string;
  error?: string;
}

export interface DesktopRelaySocketLike {
  readyState: number;
  send: (data: string) => void;
}

export interface DesktopWorkflowDispatcherDeps {
  stateDir: string;
  getActiveWorkspaceDir: () => string;
  multiplexedAgentHost?: Pick<MultiplexedAgentHost, 'isRunning' | 'listSessions' | 'sendTurn'>;
  getLocalRelaySockets?: () => ReadonlyMap<string, DesktopRelaySocketLike>;
  getLocalBossAgentSlug?: () => string | null;
  upsertLocalLobbyTask?: (task: LobbyTask) => Promise<void> | void;
  localLobbyId?: string;
  resolveRuntimeAdapter?: (providerOrRuntimeId: string) => AgentRuntimeAdapter | undefined;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
}

const WS_OPEN = 1;

function buildUnitExecutionPrompt(ctx: {
  workflow: DeliveryWorkflowRecord;
  unit: DeliveryWorkUnit;
  linkedThreadId: string;
  linkedSprintCardId: string;
  worktreeBranch?: string;
  worktreePath?: string;
}): string {
  const paths = ctx.workflow.inception.affectedPaths.slice(0, 20).join(', ') || '(unspecified)';
  const verify = ctx.workflow.inception.verificationCommands.join(' && ') || '(none)';
  const checks = ctx.workflow.inception.acceptanceChecks.slice(0, 10).map((c) => `- ${c}`).join('\n');
  return [
    `[ADAPTIVE DELIVERY UNIT] ${ctx.workflow.title} (${ctx.workflow.track}) — ${ctx.unit.title}`,
    `Workflow: ${ctx.workflow.workflowId} · Plan Revision: ${ctx.workflow.planRevision} · Unit: ${ctx.unit.unitId}`,
    `Thread: ${ctx.linkedThreadId} · Sprint Card: ${ctx.linkedSprintCardId}`,
    ctx.worktreePath ? `Worktree: ${ctx.worktreePath}${ctx.worktreeBranch ? ` (branch: ${ctx.worktreeBranch})` : ''}` : '',
    `Scope: ${ctx.unit.scopeSummary}`,
    `Affected Paths: ${paths}`,
    `Mandatory Verification Commands: ${verify}`,
    checks ? `Acceptance Checks:\n${checks}` : '',
    'Execute this scoped delivery unit in the assigned workspace/worktree and report concrete file changes, commit SHA, and test verification output.',
  ]
    .filter(Boolean)
    .join('\n');
}

function mapProviderToRuntimeIds(providerId?: string): RuntimeId[] {
  const p = String(providerId ?? '').trim().toLowerCase();
  if (!p) return ['antigravity-agy', 'claude-cli', 'codex-cli', 'gemini-cli', 'api'];
  if (p === 'antigravity-agy' || p === 'antigravity' || p === 'agy') return ['antigravity-agy'];
  if (p === 'claude-cli' || p === 'claude') return ['claude-cli'];
  if (p === 'codex-cli' || p === 'codex') return ['codex-cli'];
  if (p === 'gemini-cli' || p === 'gemini') return ['gemini-cli'];
  if (
    p === 'api' ||
    p === 'local-api' ||
    p === 'ollama-local' ||
    p === 'lmstudio-local' ||
    p === 'unsloth-local' ||
    p.endsWith('-compatible')
  ) {
    return ['api'];
  }
  return [p as RuntimeId];
}

export function createDesktopWorkflowDispatcher(deps: DesktopWorkflowDispatcherDeps) {
  const runsFile = join(deps.stateDir, 'workflow-runs.json');
  const runs = new Map<string, DesktopWorkflowRunRecord>();

  if (existsSync(runsFile)) {
    try {
      const parsed = JSON.parse(readFileSync(runsFile, 'utf8')) as Record<string, DesktopWorkflowRunRecord>;
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v.runId === 'string') runs.set(k, v);
        }
      }
    } catch {
      // ignore corrupt persisted run ledger; start fresh
    }
  }

  const persist = () => {
    mkdirSync(dirname(runsFile), { recursive: true });
    const out: Record<string, DesktopWorkflowRunRecord> = {};
    for (const [k, v] of runs) out[k] = v;
    const tmp = `${runsFile}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(out, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, runsFile);
  };

  const recordRun = (rec: DesktopWorkflowRunRecord) => {
    runs.set(rec.runId, rec);
    persist();
  };

  const updateRun = (runId: string, patch: Partial<DesktopWorkflowRunRecord>) => {
    const cur = runs.get(runId);
    if (!cur) return;
    runs.set(runId, { ...cur, ...patch });
    persist();
  };

  const getWorkflowRunStatus = (runId: string): DesktopWorkflowRunRecord | undefined => {
    const rec = runs.get(runId);
    return rec ? { ...rec } : undefined;
  };

  const listWorkflowRuns = (workflowId?: string): DesktopWorkflowRunRecord[] => {
    const all = [...runs.values()];
    return (workflowId ? all.filter((r) => r.workflowId === workflowId) : all).map((r) => ({ ...r }));
  };

  const dispatchWorkflowUnit = async (ctx: {
    workflow: DeliveryWorkflowRecord;
    unit: DeliveryWorkUnit;
    idempotencyKey: string;
    linkedThreadId: string;
    linkedSprintCardId: string;
    worktreeBranch?: string;
    worktreePath?: string;
  }): Promise<{ linkedRunId: string }> => {
    // Idempotent return if an active/completed run already exists for this exact idempotencyKey
    for (const existing of runs.values()) {
      if (existing.idempotencyKey === ctx.idempotencyKey && existing.status !== 'failed') {
        return { linkedRunId: existing.runId };
      }
    }

    const prompt = buildUnitExecutionPrompt(ctx);
    const assigned = ctx.unit.assignedAgent?.trim() || '';
    const bossSlug = deps.getLocalBossAgentSlug?.() || null;
    const nowIso = new Date().toISOString();
    const runId = `drun_${ctx.workflow.workflowId}_${ctx.unit.unitId}_r${ctx.workflow.planRevision}_${randomUUID().slice(0, 8)}`;

    // 1. Live MultiplexedAgentHost session (never silently substitute a different agent when `assigned` is explicit)
    if (deps.multiplexedAgentHost) {
      let targetSlug: string | null = null;
      if (assigned) {
        if (deps.multiplexedAgentHost.isRunning(assigned)) targetSlug = assigned;
      } else {
        const live = deps.multiplexedAgentHost.listSessions();
        if (bossSlug && live.some((s) => s.slug === bossSlug)) targetSlug = bossSlug;
        else if (live.length > 0) targetSlug = live[0]!.slug;
      }
      if (targetSlug) {
        recordRun({
          runId,
          workflowId: ctx.workflow.workflowId,
          unitId: ctx.unit.unitId,
          planRevision: ctx.workflow.planRevision,
          idempotencyKey: ctx.idempotencyKey,
          linkedThreadId: ctx.linkedThreadId,
          linkedSprintCardId: ctx.linkedSprintCardId,
          worktreeBranch: ctx.worktreeBranch,
          worktreePath: ctx.worktreePath,
          transport: 'multiplexed-session',
          executorId: targetSlug,
          modelId: ctx.unit.modelId,
          status: 'running',
          startedAt: nowIso,
        });
        deps.onEvent?.('workbench_workflow_unit_started', {
          workflowId: ctx.workflow.workflowId,
          unitId: ctx.unit.unitId,
          runId,
          transport: 'multiplexed-session',
          executorId: targetSlug,
        });
        const host = deps.multiplexedAgentHost;
        void host
          .sendTurn(targetSlug, prompt)
          .then((outcome) => {
            const doneAt = new Date().toISOString();
            if (outcome.ok) {
              updateRun(runId, {
                status: 'completed',
                completedAt: doneAt,
                outputDigest: createHash('sha256').update(outcome.output || runId).digest('hex'),
                summary: (outcome.output || '').slice(0, 500),
              });
            } else {
              updateRun(runId, {
                status: 'failed',
                completedAt: doneAt,
                error: outcome.error || 'Agent turn failed.',
              });
            }
            deps.onEvent?.('workbench_workflow_unit_finished', {
              workflowId: ctx.workflow.workflowId,
              unitId: ctx.unit.unitId,
              runId,
              status: outcome.ok ? 'completed' : 'failed',
            });
          })
          .catch((err) => {
            updateRun(runId, {
              status: 'failed',
              completedAt: new Date().toISOString(),
              error: err instanceof Error ? err.message : String(err),
            });
            deps.onEvent?.('workbench_workflow_unit_finished', {
              workflowId: ctx.workflow.workflowId,
              unitId: ctx.unit.unitId,
              runId,
              status: 'failed',
            });
          });
        return { linkedRunId: runId };
      }
    }

    // 2. Live connected local relay WebSocket agent
    if (deps.getLocalRelaySockets) {
      const sockMap = deps.getLocalRelaySockets();
      let targetSlug: string | null = null;
      let targetSock: DesktopRelaySocketLike | undefined;
      if (assigned) {
        const s = sockMap.get(assigned);
        if (s && s.readyState === WS_OPEN) {
          targetSlug = assigned;
          targetSock = s;
        }
      } else {
        if (bossSlug && sockMap.get(bossSlug)?.readyState === WS_OPEN) {
          targetSlug = bossSlug;
          targetSock = sockMap.get(bossSlug);
        } else {
          for (const [slug, sock] of sockMap.entries()) {
            if (sock.readyState === WS_OPEN) {
              targetSlug = slug;
              targetSock = sock;
              break;
            }
          }
        }
      }
      if (targetSlug && targetSock) {
        const task: LobbyTask = {
          task_id: ctx.linkedSprintCardId,
          lobby_id: deps.localLobbyId || 'local-lobby',
          org_id: 'local',
          room_id: ctx.linkedThreadId,
          seq: Date.now(),
          title: `[${ctx.workflow.track}] ${ctx.unit.title}`,
          description: prompt,
          status: 'assigned',
          priority: ctx.workflow.track === 'production-release' ? 'high' : 'normal',
          category: 'implementation',
          assigned_by: 'desktop-operator',
          assigned_to: targetSlug,
          assigned_at: nowIso,
          files: ctx.workflow.inception.affectedPaths,
          branch: ctx.worktreeBranch,
          context: {
            workflow_id: ctx.workflow.workflowId,
            unit_id: ctx.unit.unitId,
            plan_revision: ctx.workflow.planRevision,
            linked_run_id: runId,
            worktree_path: ctx.worktreePath,
          },
        };
        if (deps.upsertLocalLobbyTask) {
          await deps.upsertLocalLobbyTask(task);
        }
        targetSock.send(JSON.stringify({ type: 'lobby-task-assigned', task }));
        recordRun({
          runId,
          workflowId: ctx.workflow.workflowId,
          unitId: ctx.unit.unitId,
          planRevision: ctx.workflow.planRevision,
          idempotencyKey: ctx.idempotencyKey,
          linkedThreadId: ctx.linkedThreadId,
          linkedSprintCardId: ctx.linkedSprintCardId,
          worktreeBranch: ctx.worktreeBranch,
          worktreePath: ctx.worktreePath,
          transport: 'local-relay-ws',
          executorId: targetSlug,
          modelId: ctx.unit.modelId,
          status: 'running',
          startedAt: nowIso,
        });
        deps.onEvent?.('workbench_workflow_unit_started', {
          workflowId: ctx.workflow.workflowId,
          unitId: ctx.unit.unitId,
          runId,
          transport: 'local-relay-ws',
          executorId: targetSlug,
        });
        return { linkedRunId: runId };
      }
    }

    // 3. Direct installed/configured local Runtime Adapter (only when NO explicit offline agent was pinned, or when starting via providerId)
    if (deps.resolveRuntimeAdapter && !assigned) {
      const candidates = mapProviderToRuntimeIds(ctx.unit.providerId);
      const cwd = ctx.worktreePath || deps.getActiveWorkspaceDir();
      for (const runtimeId of candidates) {
        const adapter = deps.resolveRuntimeAdapter(runtimeId);
        if (!adapter) continue;
        const detected = await adapter.detect().catch(() => ({ runtime: runtimeId, installed: false }));
        if (!detected.installed) continue;
        const handle = await adapter.startAgent({
          cwd,
          headless: true,
          model: ctx.unit.modelId,
        });
        try {
          await adapter.sendInput(handle, { type: 'user', content: prompt });
        } catch (sendErr) {
          await adapter.stopAgent(handle).catch(() => undefined);
          throw sendErr;
        }
        recordRun({
          runId,
          workflowId: ctx.workflow.workflowId,
          unitId: ctx.unit.unitId,
          planRevision: ctx.workflow.planRevision,
          idempotencyKey: ctx.idempotencyKey,
          linkedThreadId: ctx.linkedThreadId,
          linkedSprintCardId: ctx.linkedSprintCardId,
          worktreeBranch: ctx.worktreeBranch,
          worktreePath: ctx.worktreePath,
          transport: 'runtime-adapter',
          executorId: `${adapter.id}:${handle.id}`,
          modelId: ctx.unit.modelId,
          status: 'running',
          startedAt: nowIso,
        });
        deps.onEvent?.('workbench_workflow_unit_started', {
          workflowId: ctx.workflow.workflowId,
          unitId: ctx.unit.unitId,
          runId,
          transport: 'runtime-adapter',
          executorId: adapter.id,
        });
        void (async () => {
          let collected = '';
          let failedMsg = '';
          try {
            for await (const ev of adapter.readOutput(handle)) {
              if (ev.type === 'output' && ev.content) collected += ev.content;
              else if (ev.type === 'done' && ev.content && !collected) collected = ev.content;
              else if (ev.type === 'error' && ev.content) failedMsg = ev.content;
            }
            const doneAt = new Date().toISOString();
            if (failedMsg) {
              updateRun(runId, { status: 'failed', completedAt: doneAt, error: failedMsg });
            } else {
              updateRun(runId, {
                status: 'completed',
                completedAt: doneAt,
                outputDigest: createHash('sha256').update(collected || runId).digest('hex'),
                summary: collected.slice(0, 500),
              });
            }
          } catch (err) {
            updateRun(runId, {
              status: 'failed',
              completedAt: new Date().toISOString(),
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            await adapter.stopAgent(handle).catch(() => undefined);
            deps.onEvent?.('workbench_workflow_unit_finished', {
              workflowId: ctx.workflow.workflowId,
              unitId: ctx.unit.unitId,
              runId,
              status: runs.get(runId)?.status ?? 'failed',
            });
          }
        })();
        return { linkedRunId: runId };
      }
    }

    throw new Error(
      assigned
        ? `WORKFLOW_NO_LIVE_EXECUTOR: Assigned local agent "${assigned}" is not running in Desktop (no live multiplexed session or relay connection). Start "${assigned}" before dispatching unit "${ctx.unit.unitId}".`
        : `WORKFLOW_NO_LIVE_EXECUTOR: No live local agent session, connected relay agent, or installed runtime adapter is available to start execution for unit "${ctx.unit.unitId}".`,
    );
  };

  return {
    dispatchWorkflowUnit,
    getWorkflowRunStatus,
    listWorkflowRuns,
  };
}
