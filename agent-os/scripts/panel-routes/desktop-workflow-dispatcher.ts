// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Production Desktop Construction Unit Execution Dispatcher.
 *
 * Bridges Adaptive Delivery Construction fan-out on Desktop to REAL local agent execution —
 * never marking a unit `dispatched` merely because a thread, sprint card, or worktree was created,
 * and never marking a unit `completed` until verified linked execution reaches `'succeeded'`:
 *
 *   1. Live `MultiplexedAgentHost` session whose ACTUAL `cwd` matches the unit's assigned workspace
 *      or dedicated Git worktree and whose permissions permit execution.
 *   2. Live connected local relay WebSocket agent whose registered `cwd`/permissions match the unit's
 *      workspace/worktree (`queued` -> `acknowledged` -> `running` -> `succeeded` / `failed`, with
 *      automatic failure on agent disconnect).
 *   3. Installed/configured local runtime adapter (`claude-cli`, `codex-cli`, `gemini-cli`, `antigravity-agy`,
 *      or configured local API runtime) spawned directly in `cwd: expectedWorkspacePath` via
 *      `detect()` -> `startAgent({ cwd })` -> `sendInput()`.
 *   4. Otherwise FAILS CLOSED (`WORKFLOW_EXECUTOR_WORKSPACE_MISMATCH`, `WORKFLOW_EXECUTOR_PERMISSION_DENIED`,
 *      or `WORKFLOW_NO_LIVE_EXECUTOR`) so no unit is ever dispatched into a wrong worktree or marked
 *      completed prematurely.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type {
  AgentCapabilityGrant,
  AgentRuntimeAdapter,
  DeliveryWorkUnit,
  DeliveryWorkflowRecord,
  LobbyTask,
  RuntimeId,
  WorkflowExecutionLifecycleState,
} from '@agent-os-protocol/protocol-core';
import type { MultiplexedAgentHost } from '../../../packages/relay/src/agent-host.js';

export type DesktopWorkflowRunTransport = 'multiplexed-session' | 'local-relay-ws' | 'runtime-adapter';
export type DesktopWorkflowRunState = WorkflowExecutionLifecycleState;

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
  /** Canonical workspace/worktree path the unit was bound to execute in. */
  expectedWorkspacePath: string;
  /** Verified actual workspace/worktree path of the executor process/session. */
  executorWorkspacePath: string;
  executorPermissionMode: string;
  executorPermissionVerified: boolean;
  transport: DesktopWorkflowRunTransport;
  executorId: string;
  modelId?: string;
  status: DesktopWorkflowRunState;
  startedAt: string;
  acknowledgedAt?: string;
  runningAt?: string;
  completedAt?: string;
  outputDigest?: string;
  summary?: string;
  error?: string;
}

export interface DesktopRelaySocketLike {
  readyState: number;
  send: (data: string) => void;
}

export interface DesktopRelayAgentMeta {
  cwd?: string;
  branch?: string;
  permissionMode?: string;
  allowedWorkspaces?: string[];
  capabilities?: AgentCapabilityGrant;
}

export interface DesktopWorkflowDispatcherDeps {
  stateDir: string;
  getActiveWorkspaceDir: () => string;
  multiplexedAgentHost?: Pick<MultiplexedAgentHost, 'isRunning' | 'listSessions' | 'sendTurn'>;
  getLocalRelaySockets?: () => ReadonlyMap<string, DesktopRelaySocketLike>;
  getLocalRelayAgentMeta?: (slug: string) => DesktopRelayAgentMeta | undefined;
  getLocalBossAgentSlug?: () => string | null;
  upsertLocalLobbyTask?: (task: LobbyTask) => Promise<void> | void;
  localLobbyId?: string;
  resolveRuntimeAdapter?: (providerOrRuntimeId: string) => AgentRuntimeAdapter | undefined;
  /** Optional policy hook verifying the executor has permission to mutate `expectedWorkspacePath`. */
  verifyExecutorPermissions?: (ctx: {
    workflow: DeliveryWorkflowRecord;
    unit: DeliveryWorkUnit;
    executorId: string;
    expectedWorkspacePath: string;
    permissionMode?: string;
  }) => Promise<{ allowed: boolean; reason?: string }> | { allowed: boolean; reason?: string };
  /** Phase 45 (T14): Agent SRE + monotonic policy gate checked before dispatching or executing queued runs. */
  authorizeExecution?: (input: {
    action: string;
    actionKind: 'dispatch' | 'mutate' | 'read';
    threadId?: string;
    phase?: 'new' | 'queued' | 'in_flight';
    executionRef?: string;
  }) => { allowed: boolean; status: number; code?: string; reason: string };
  /** Phase 45 (T14): Trusted execution outcome reporter called ONLY when a workflow run reaches terminal succeeded/failed. */
  recordTrustedOutcome?: (input: {
    sli: 'verifier_pass_rate' | 'tool_stability';
    good: boolean;
    source: 'trusted_executor';
    executionRef: string;
    note?: string;
  }) => void;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
}

const WS_OPEN = 1;
const PROTECTED_BRANCH_RE = /^(?:refs\/heads\/)?(?:main|master|production|prod|release\/.+)$/i;
const DISALLOWED_PERMISSION_MODES = new Set(['read-only', 'readonly', 'observe-only', 'denied', 'none']);

export function normalizeDesktopWorkspacePath(rawPath: string): string {
  const resolved = resolve(rawPath);
  let canonical = resolved;
  try {
    if (existsSync(resolved)) canonical = realpathSync(resolved);
  } catch {
    // keep resolved
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function isPathInsideOrEqual(targetNorm: string, rootNorm: string): boolean {
  if (targetNorm === rootNorm) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const prefix = rootNorm.endsWith(sep) ? rootNorm : `${rootNorm}${sep}`;
  return targetNorm.startsWith(prefix);
}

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
    const prevTerminal = cur.status === 'succeeded' || cur.status === 'failed';
    const next = { ...cur, ...patch };
    runs.set(runId, next);
    persist();
    if (!prevTerminal && (next.status === 'succeeded' || next.status === 'failed')) {
      deps.recordTrustedOutcome?.({
        sli: 'verifier_pass_rate',
        good: next.status === 'succeeded',
        source: 'trusted_executor',
        executionRef: `desktop-workflow:${cur.workflowId}:${cur.unitId}:${runId}`,
        note: next.status === 'succeeded'
          ? `Desktop workflow unit ${cur.unitId} succeeded.`
          : `Desktop workflow unit ${cur.unitId} failed: ${next.error ?? 'unknown error'}`,
      });
    }
  };

  const getWorkflowRunStatus = (runId: string): DesktopWorkflowRunRecord | undefined => {
    const rec = runs.get(runId);
    return rec ? { ...rec } : undefined;
  };

  const listWorkflowRuns = (workflowId?: string): DesktopWorkflowRunRecord[] => {
    const all = [...runs.values()];
    return (workflowId ? all.filter((r) => r.workflowId === workflowId) : all).map((r) => ({ ...r }));
  };

  const validateExecutorWorkspaceAndPermissions = async (input: {
    workflow: DeliveryWorkflowRecord;
    unit: DeliveryWorkUnit;
    linkedThreadId: string;
    expectedRawWorkspace: string;
    executorId: string;
    executorCwd?: string;
    executorBranch?: string;
    executorPermissionMode?: string;
    threadPermissionMode?: string;
    allowedWorkspaces?: string[];
    capabilities?: AgentCapabilityGrant;
  }): Promise<{ ok: true; canonicalWorkspace: string; permissionMode: string } | { ok: false; code: string; reason: string }> => {
    const expectedNorm = normalizeDesktopWorkspacePath(input.expectedRawWorkspace);
    const actualRaw = String(input.executorCwd ?? '').trim();
    if (!actualRaw) {
      return {
        ok: false,
        code: 'WORKFLOW_EXECUTOR_WORKSPACE_MISMATCH',
        reason: `Executor "${input.executorId}" has no verified working directory; expected "${input.expectedRawWorkspace}".`,
      };
    }
    const actualNorm = normalizeDesktopWorkspacePath(actualRaw);
    if (actualNorm !== expectedNorm) {
      return {
        ok: false,
        code: 'WORKFLOW_EXECUTOR_WORKSPACE_MISMATCH',
        reason: `Executor "${input.executorId}" is running in workspace "${actualRaw}" instead of required unit worktree/workspace "${input.expectedRawWorkspace}".`,
      };
    }
    if (Array.isArray(input.allowedWorkspaces) && input.allowedWorkspaces.length > 0) {
      const permitted = input.allowedWorkspaces.some((w) => isPathInsideOrEqual(expectedNorm, normalizeDesktopWorkspacePath(w)));
      if (!permitted) {
        return {
          ok: false,
          code: 'WORKFLOW_EXECUTOR_PERMISSION_DENIED',
          reason: `Executor "${input.executorId}" allowedWorkspaces do not include "${input.expectedRawWorkspace}".`,
        };
      }
    }
    if (input.workflow.track === 'prototype' && input.executorBranch && PROTECTED_BRANCH_RE.test(input.executorBranch)) {
      return {
        ok: false,
        code: 'WORKFLOW_EXECUTOR_WORKSPACE_MISMATCH',
        reason: `Prototype unit "${input.unit.unitId}" cannot run on executor "${input.executorId}" attached to protected branch "${input.executorBranch}".`,
      };
    }

    const threadMode = String(input.threadPermissionMode ?? 'supervised').trim().toLowerCase();
    const execMode = String(input.executorPermissionMode ?? threadMode).trim().toLowerCase();
    if (DISALLOWED_PERMISSION_MODES.has(threadMode) || DISALLOWED_PERMISSION_MODES.has(execMode)) {
      return {
        ok: false,
        code: 'WORKFLOW_EXECUTOR_PERMISSION_DENIED',
        reason: `Executor "${input.executorId}" permission mode "${execMode}" (thread="${threadMode}") does not permit modifying unit "${input.unit.unitId}".`,
      };
    }

    const caps = input.capabilities;
    if (caps?.denied_tools && (caps.denied_tools.includes('*') || (input.workflow.inception.affectedPaths.length > 0 && caps.denied_tools.includes('write_file')))) {
      return {
        ok: false,
        code: 'WORKFLOW_EXECUTOR_PERMISSION_DENIED',
        reason: `Executor "${input.executorId}" capability grant denies required write tools.`,
      };
    }
    if (caps?.allowed_rooms && caps.allowed_rooms.length > 0 && !caps.allowed_rooms.includes('*') && !caps.allowed_rooms.includes(input.linkedThreadId)) {
      return {
        ok: false,
        code: 'WORKFLOW_EXECUTOR_PERMISSION_DENIED',
        reason: `Executor "${input.executorId}" allowed_rooms excludes thread "${input.linkedThreadId}".`,
      };
    }
    if (caps?.path_scopes && caps.path_scopes.length > 0 && !caps.path_scopes.includes('*') && input.workflow.inception.affectedPaths.length > 0) {
      const uncovered = input.workflow.inception.affectedPaths.find(
        (p) => !caps.path_scopes!.some((scope) => p === scope || p.startsWith(scope.endsWith('/') ? scope : `${scope}/`)),
      );
      if (uncovered) {
        return {
          ok: false,
          code: 'WORKFLOW_EXECUTOR_PERMISSION_DENIED',
          reason: `Executor "${input.executorId}" path_scopes do not permit affected path "${uncovered}".`,
        };
      }
    }

    if (deps.verifyExecutorPermissions) {
      const verdict = await deps.verifyExecutorPermissions({
        workflow: input.workflow,
        unit: input.unit,
        executorId: input.executorId,
        expectedWorkspacePath: input.expectedRawWorkspace,
        permissionMode: execMode,
      });
      if (!verdict.allowed) {
        return {
          ok: false,
          code: 'WORKFLOW_EXECUTOR_PERMISSION_DENIED',
          reason: verdict.reason || `Execution policy refused executor "${input.executorId}" on "${input.expectedRawWorkspace}".`,
        };
      }
    }

    return { ok: true, canonicalWorkspace: input.expectedRawWorkspace, permissionMode: execMode };
  };

  /**
   * Advances a `local-relay-ws` workflow run through its truthful lifecycle (`queued` ->
   * `acknowledged` -> `running` -> `succeeded` | `failed`) when the connected local relay agent
   * reports a verified `lobby-task-update`.
   */
  const onLocalRelayTaskUpdate = (
    agentId: string,
    taskId: string,
    status: string | undefined,
    detail: { result?: string; resultFiles?: string[]; cwd?: string } = {},
  ): void => {
    if (!status) return;
    const nowIso = new Date().toISOString();
    for (const rec of runs.values()) {
      if (
        rec.transport !== 'local-relay-ws' ||
        rec.linkedSprintCardId !== taskId ||
        rec.executorId !== agentId ||
        rec.status === 'succeeded' ||
        rec.status === 'failed'
      ) {
        continue;
      }
      if (detail.cwd && normalizeDesktopWorkspacePath(detail.cwd) !== normalizeDesktopWorkspacePath(rec.expectedWorkspacePath)) {
        updateRun(rec.runId, {
          status: 'failed',
          completedAt: nowIso,
          error: `WORKFLOW_EXECUTOR_WORKSPACE_MISMATCH: Relay agent "${agentId}" reported execution in "${detail.cwd}" instead of "${rec.expectedWorkspacePath}".`,
        });
        deps.onEvent?.('workbench_workflow_unit_finished', {
          workflowId: rec.workflowId,
          unitId: rec.unitId,
          runId: rec.runId,
          status: 'failed',
        });
        continue;
      }
      if (status === 'accepted') {
        updateRun(rec.runId, {
          status: 'acknowledged',
          acknowledgedAt: rec.acknowledgedAt ?? nowIso,
        });
      } else if (status === 'in_progress') {
        updateRun(rec.runId, {
          status: 'running',
          acknowledgedAt: rec.acknowledgedAt ?? nowIso,
          runningAt: rec.runningAt ?? nowIso,
        });
      } else if (status === 'completed') {
        const hasDeliverable = Boolean(
          (typeof detail.result === 'string' && detail.result.trim().length > 0) ||
          (Array.isArray(detail.resultFiles) && detail.resultFiles.length > 0),
        );
        if (!hasDeliverable) {
          updateRun(rec.runId, {
            status: 'failed',
            completedAt: nowIso,
            error: 'Relay agent marked task completed without any deliverable result or modified files.',
          });
          deps.onEvent?.('workbench_workflow_unit_finished', {
            workflowId: rec.workflowId,
            unitId: rec.unitId,
            runId: rec.runId,
            status: 'failed',
          });
          continue;
        }
        updateRun(rec.runId, {
          status: 'succeeded',
          acknowledgedAt: rec.acknowledgedAt ?? nowIso,
          runningAt: rec.runningAt ?? nowIso,
          completedAt: nowIso,
          outputDigest: createHash('sha256')
            .update(`${rec.runId}:${taskId}:${detail.result ?? ''}:${(detail.resultFiles ?? []).join(',')}`)
            .digest('hex'),
          summary: (detail.result ?? '').slice(0, 500),
        });
        deps.onEvent?.('workbench_workflow_unit_finished', {
          workflowId: rec.workflowId,
          unitId: rec.unitId,
          runId: rec.runId,
          status: 'succeeded',
        });
      } else if (status === 'failed' || status === 'cancelled') {
        updateRun(rec.runId, {
          status: 'failed',
          completedAt: nowIso,
          error: detail.result || `Local relay task marked ${status}.`,
        });
        deps.onEvent?.('workbench_workflow_unit_finished', {
          workflowId: rec.workflowId,
          unitId: rec.unitId,
          runId: rec.runId,
          status: 'failed',
        });
      }
    }
  };

  /** Fails any active (`queued` | `acknowledged` | `running`) local-relay runs when their agent disconnects. */
  const onLocalRelayAgentDisconnected = (agentId: string): void => {
    const nowIso = new Date().toISOString();
    for (const rec of runs.values()) {
      if (
        rec.transport === 'local-relay-ws' &&
        rec.executorId === agentId &&
        (rec.status === 'queued' || rec.status === 'acknowledged' || rec.status === 'running')
      ) {
        updateRun(rec.runId, {
          status: 'failed',
          completedAt: nowIso,
          error: `Local relay agent "${agentId}" disconnected before completing unit "${rec.unitId}".`,
        });
        deps.onEvent?.('workbench_workflow_unit_finished', {
          workflowId: rec.workflowId,
          unitId: rec.unitId,
          runId: rec.runId,
          status: 'failed',
        });
      }
    }
  };

  const dispatchWorkflowUnit = async (ctx: {
    workflow: DeliveryWorkflowRecord;
    unit: DeliveryWorkUnit;
    idempotencyKey: string;
    linkedThreadId: string;
    linkedSprintCardId: string;
    worktreeBranch?: string;
    worktreePath?: string;
    permissionMode?: string;
  }): Promise<{
    linkedRunId: string;
    executionState: DesktopWorkflowRunState;
    executorId: string;
    executorWorkspacePath: string;
  }> => {
    const expectedWorkspace = ctx.worktreePath || deps.getActiveWorkspaceDir();
    if (deps.authorizeExecution) {
      const sreGate = deps.authorizeExecution({
        action: `desktop.workflow.dispatch:${ctx.workflow.workflowId}:${ctx.unit.unitId}`,
        actionKind: 'dispatch',
        threadId: ctx.linkedThreadId,
        phase: 'new',
        executionRef: `desktop-workflow:${ctx.workflow.workflowId}:${ctx.unit.unitId}`,
      });
      if (!sreGate.allowed) {
        throw new Error(`${sreGate.code ?? 'SRE_CAPABILITY_BLOCKED'}: ${sreGate.reason}`);
      }
    }
    // Idempotent return if an active/succeeded run already exists for this exact idempotencyKey & workspace
    for (const existing of runs.values()) {
      if (
        existing.idempotencyKey === ctx.idempotencyKey &&
        existing.status !== 'failed' &&
        normalizeDesktopWorkspacePath(existing.executorWorkspacePath) === normalizeDesktopWorkspacePath(expectedWorkspace)
      ) {
        return {
          linkedRunId: existing.runId,
          executionState: existing.status,
          executorId: existing.executorId,
          executorWorkspacePath: existing.executorWorkspacePath,
        };
      }
    }

    const prompt = buildUnitExecutionPrompt(ctx);
    const assigned = ctx.unit.assignedAgent?.trim() || '';
    const bossSlug = deps.getLocalBossAgentSlug?.() || null;
    const nowIso = new Date().toISOString();
    const runId = `drun_${ctx.workflow.workflowId}_${ctx.unit.unitId}_r${ctx.workflow.planRevision}_${randomUUID().slice(0, 8)}`;
    let lastValidationFailure: { code: string; reason: string } | null = null;

    // 1. Live MultiplexedAgentHost session — validate ACTUAL session `cwd` & permissions!
    if (deps.multiplexedAgentHost) {
      const liveSessions = deps.multiplexedAgentHost.listSessions();
      const ordered = assigned
        ? liveSessions.filter((s) => s.slug === assigned && deps.multiplexedAgentHost!.isRunning(s.slug))
        : [
            ...liveSessions.filter((s) => bossSlug && s.slug === bossSlug),
            ...liveSessions.filter((s) => !bossSlug || s.slug !== bossSlug),
          ];

      for (const session of ordered) {
        const check = await validateExecutorWorkspaceAndPermissions({
          workflow: ctx.workflow,
          unit: ctx.unit,
          linkedThreadId: ctx.linkedThreadId,
          expectedRawWorkspace: expectedWorkspace,
          executorId: session.slug,
          executorCwd: session.cwd,
          executorPermissionMode: session.permissionMode,
          threadPermissionMode: ctx.permissionMode,
          allowedWorkspaces: session.allowedWorkspaces,
        });
        if (!check.ok) {
          lastValidationFailure = { code: check.code, reason: check.reason };
          if (assigned) {
            throw new Error(`${check.code}: ${check.reason}`);
          }
          continue;
        }
        const initialState: DesktopWorkflowRunState = session.status === 'busy' ? 'queued' : 'running';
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
          expectedWorkspacePath: expectedWorkspace,
          executorWorkspacePath: check.canonicalWorkspace,
          executorPermissionMode: check.permissionMode,
          executorPermissionVerified: true,
          transport: 'multiplexed-session',
          executorId: session.slug,
          modelId: ctx.unit.modelId,
          status: initialState,
          startedAt: nowIso,
          acknowledgedAt: nowIso,
          ...(initialState === 'running' ? { runningAt: nowIso } : {}),
        });
        deps.onEvent?.('workbench_workflow_unit_started', {
          workflowId: ctx.workflow.workflowId,
          unitId: ctx.unit.unitId,
          runId,
          transport: 'multiplexed-session',
          executorId: session.slug,
          status: initialState,
        });
        const host = deps.multiplexedAgentHost;
        void host
          .sendTurn(session.slug, prompt)
          .then((outcome) => {
            const doneAt = new Date().toISOString();
            if (outcome.ok) {
              updateRun(runId, {
                status: 'succeeded',
                runningAt: runs.get(runId)?.runningAt ?? doneAt,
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
              status: outcome.ok ? 'succeeded' : 'failed',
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
        return {
          linkedRunId: runId,
          executionState: runs.get(runId)?.status ?? initialState,
          executorId: session.slug,
          executorWorkspacePath: check.canonicalWorkspace,
        };
      }
    }

    // 2. Live connected local relay WebSocket agent — validate actual `cwd`/permissions and track `queued` -> `acknowledged` -> `running` -> `succeeded`
    if (deps.getLocalRelaySockets) {
      const sockMap = deps.getLocalRelaySockets();
      const candidateSlugs: string[] = [];
      if (assigned) {
        const s = sockMap.get(assigned);
        if (s && s.readyState === WS_OPEN) candidateSlugs.push(assigned);
      } else {
        if (bossSlug && sockMap.get(bossSlug)?.readyState === WS_OPEN) candidateSlugs.push(bossSlug);
        for (const [slug, sock] of sockMap.entries()) {
          if (slug !== bossSlug && sock.readyState === WS_OPEN) candidateSlugs.push(slug);
        }
      }
      for (const slug of candidateSlugs) {
        const targetSock = sockMap.get(slug);
        if (!targetSock || targetSock.readyState !== WS_OPEN) continue;
        const meta = deps.getLocalRelayAgentMeta?.(slug);
        const check = await validateExecutorWorkspaceAndPermissions({
          workflow: ctx.workflow,
          unit: ctx.unit,
          linkedThreadId: ctx.linkedThreadId,
          expectedRawWorkspace: expectedWorkspace,
          executorId: slug,
          executorCwd: meta?.cwd,
          executorBranch: meta?.branch,
          executorPermissionMode: meta?.permissionMode,
          threadPermissionMode: ctx.permissionMode,
          allowedWorkspaces: meta?.allowedWorkspaces,
          capabilities: meta?.capabilities,
        });
        if (!check.ok) {
          lastValidationFailure = { code: check.code, reason: check.reason };
          if (assigned) {
            throw new Error(`${check.code}: ${check.reason}`);
          }
          continue;
        }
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
          assigned_to: slug,
          assigned_at: nowIso,
          files: ctx.workflow.inception.affectedPaths,
          branch: ctx.worktreeBranch,
          context: {
            workflow_id: ctx.workflow.workflowId,
            unit_id: ctx.unit.unitId,
            plan_revision: ctx.workflow.planRevision,
            linked_run_id: runId,
            worktree_path: expectedWorkspace,
          },
        };
        if (deps.upsertLocalLobbyTask) {
          await deps.upsertLocalLobbyTask(task);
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
          expectedWorkspacePath: expectedWorkspace,
          executorWorkspacePath: check.canonicalWorkspace,
          executorPermissionMode: check.permissionMode,
          executorPermissionVerified: true,
          transport: 'local-relay-ws',
          executorId: slug,
          modelId: ctx.unit.modelId,
          status: 'queued',
          startedAt: nowIso,
        });
        try {
          if (targetSock.readyState !== WS_OPEN) {
            throw new Error('WebSocket closed before delivery.');
          }
          targetSock.send(JSON.stringify({ type: 'lobby-task-assigned', task }));
        } catch (sendErr) {
          updateRun(runId, {
            status: 'failed',
            completedAt: new Date().toISOString(),
            error: `WORKFLOW_ASSIGNED_AGENT_DISCONNECTED: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`,
          });
          throw new Error(
            `WORKFLOW_ASSIGNED_AGENT_DISCONNECTED: Failed to dispatch unit "${ctx.unit.unitId}" to local relay agent "${slug}".`,
          );
        }
        deps.onEvent?.('workbench_workflow_unit_started', {
          workflowId: ctx.workflow.workflowId,
          unitId: ctx.unit.unitId,
          runId,
          transport: 'local-relay-ws',
          executorId: slug,
          status: 'queued',
        });
        return {
          linkedRunId: runId,
          executionState: runs.get(runId)?.status ?? 'queued',
          executorId: slug,
          executorWorkspacePath: check.canonicalWorkspace,
        };
      }
    }

    // 3. Direct installed/configured local Runtime Adapter — spawns directly in `cwd: expectedWorkspace`
    if (deps.resolveRuntimeAdapter && !assigned) {
      const candidates = mapProviderToRuntimeIds(ctx.unit.providerId);
      const permCheck = await validateExecutorWorkspaceAndPermissions({
        workflow: ctx.workflow,
        unit: ctx.unit,
        linkedThreadId: ctx.linkedThreadId,
        expectedRawWorkspace: expectedWorkspace,
        executorId: candidates[0] || 'runtime-adapter',
        executorCwd: expectedWorkspace,
        executorBranch: ctx.worktreeBranch,
        threadPermissionMode: ctx.permissionMode,
      });
      if (!permCheck.ok) {
        throw new Error(`${permCheck.code}: ${permCheck.reason}`);
      }
      for (const runtimeId of candidates) {
        const adapter = deps.resolveRuntimeAdapter(runtimeId);
        if (!adapter) continue;
        const detected = await adapter.detect().catch(() => ({ runtime: runtimeId, installed: false }));
        if (!detected.installed) continue;
        const handle = await adapter.startAgent({
          cwd: expectedWorkspace,
          headless: true,
          model: ctx.unit.modelId,
        });
        const ackAt = new Date().toISOString();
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
          expectedWorkspacePath: expectedWorkspace,
          executorWorkspacePath: expectedWorkspace,
          executorPermissionMode: permCheck.permissionMode,
          executorPermissionVerified: true,
          transport: 'runtime-adapter',
          executorId: `${adapter.id}:${handle.id}`,
          modelId: ctx.unit.modelId,
          status: 'acknowledged',
          startedAt: nowIso,
          acknowledgedAt: ackAt,
        });
        try {
          await adapter.sendInput(handle, { type: 'user', content: prompt });
        } catch (sendErr) {
          await adapter.stopAgent(handle).catch(() => undefined);
          updateRun(runId, {
            status: 'failed',
            completedAt: new Date().toISOString(),
            error: sendErr instanceof Error ? sendErr.message : String(sendErr),
          });
          throw sendErr;
        }
        updateRun(runId, { status: 'running', runningAt: new Date().toISOString() });
        deps.onEvent?.('workbench_workflow_unit_started', {
          workflowId: ctx.workflow.workflowId,
          unitId: ctx.unit.unitId,
          runId,
          transport: 'runtime-adapter',
          executorId: adapter.id,
          status: 'running',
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
                status: 'succeeded',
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
        return {
          linkedRunId: runId,
          executionState: runs.get(runId)?.status ?? 'running',
          executorId: `${adapter.id}:${handle.id}`,
          executorWorkspacePath: expectedWorkspace,
        };
      }
    }

    if (lastValidationFailure) {
      throw new Error(`${lastValidationFailure.code}: ${lastValidationFailure.reason}`);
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
    onLocalRelayTaskUpdate,
    onLocalRelayAgentDisconnected,
  };
}
