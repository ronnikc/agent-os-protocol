// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live Mid-Turn Steering, Cooperative Human Yield & Environment Worker Boundaries
 * (`@agent-os-protocol/protocol-core`, Phase 21 — Sprint 21.3.0 / AO-21D).
 *
 * Guarantees frictionless human-agent coexistence:
 *  - `< 100 ms` cooperative yield (`HUMAN_INPUT_YIELD`) whenever a human touches a controlled
 *    workspace file, browser tab, or desktop surface, rolling back uncommitted mutations cleanly
 *    and checkpointing state until explicit `resumeTaskRun()`.
 *  - Live mid-turn operator steering (`steer`, `narrow_scope`, `pause_after_step`, `abort_step`)
 *    that can only attenuate remaining authority (never widen — `STEERING_SCOPE_WIDENING_FORBIDDEN`)
 *    and hash-chains every directive for `.agent-os-audit.json` verification.
 *  - Strict `EnvironmentWorkerBoundary` isolating decision controllers from environment workers
 *    (`workspace`, `browser`, `desktop-surface`) via typed `placeScopes` (`WORKER_PLACE_SCOPE_DENIED`).
 */

import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { AUDIT_CHAIN_GENESIS_HASH } from './audit-bundle.js';
import type { LobbyEvent } from './lobby-protocol.js';

export const HUMAN_INPUT_YIELD_CODE = 'HUMAN_INPUT_YIELD' as const;
export const STEERING_SCOPE_WIDENING_FORBIDDEN_CODE = 'STEERING_SCOPE_WIDENING_FORBIDDEN' as const;
export const WORKER_PLACE_SCOPE_DENIED_CODE = 'WORKER_PLACE_SCOPE_DENIED' as const;
export const COOPERATIVE_YIELD_BUDGET_MS = 100;

export type ControlledSurface = 'workspace' | 'browser' | 'desktop-surface';

export type HumanInputSignalKind =
  | 'human_pointer'
  | 'human_keyboard'
  | 'human_file_claim'
  | 'human_window_focus';

export type SteeringDirectiveMode =
  | 'steer'
  | 'narrow_scope'
  | 'pause_after_step'
  | 'abort_step';

export type TaskCoordinatorState =
  | 'idle'
  | 'running'
  | 'yielded_to_human'
  | 'paused'
  | 'completed';

export interface TaskScopeBounds {
  allowedActions: string[];
  maxSpendUsd: number;
  placeScopes: ControlledSurface[];
}

export interface HumanInputSignal {
  surface: ControlledSurface;
  kind: HumanInputSignalKind;
  actor?: string;
  targetRef?: string;
  timestamp?: string;
}

export interface TaskCheckpoint {
  checkpointId: string;
  runId: string;
  stepIndex: number;
  savedAt: string;
  reason: string;
  surface?: ControlledSurface;
  pendingRollbacksExecuted: number;
  scopeSnapshot: TaskScopeBounds;
  metadata?: Record<string, unknown>;
}

export interface SteeringDirectiveInput {
  mode: SteeringDirectiveMode;
  operatorDid: string;
  instruction?: string;
  narrowedActions?: string[];
  narrowedMaxSpendUsd?: number;
  narrowedPlaceScopes?: ControlledSurface[];
  timestamp?: string;
}

export type SteeringAuditKind =
  | 'human_yield'
  | 'human_resume'
  | 'steer_directive'
  | 'steer_denied'
  | 'worker_dispatch'
  | 'worker_denied';

export interface SteeringAuditEntry {
  seq: number;
  kind: SteeringAuditKind;
  timestamp: string;
  summary: string;
  payload: Record<string, unknown>;
  prevHash: string;
  entryHash: string;
}

export interface HumanYieldResult {
  code: typeof HUMAN_INPUT_YIELD_CODE;
  yielded: boolean;
  yieldLatencyMs: number;
  withinBudget: boolean;
  state: TaskCoordinatorState;
  checkpoint: TaskCheckpoint;
  auditEntry: SteeringAuditEntry;
}

export interface ResumeTaskRunResult {
  ok: boolean;
  resumedAt: string;
  state: TaskCoordinatorState;
  auditEntry: SteeringAuditEntry;
}

export interface SteerTaskRunResult {
  ok: boolean;
  code?: typeof STEERING_SCOPE_WIDENING_FORBIDDEN_CODE;
  reason?: string;
  mode: SteeringDirectiveMode;
  state: TaskCoordinatorState;
  effectiveScope: TaskScopeBounds;
  checkpoint?: TaskCheckpoint;
  auditEntry: SteeringAuditEntry;
}

export interface TaskRunCoordinatorOptions {
  runId: string;
  agentId: string;
  initialScope: TaskScopeBounds;
  lobbyId?: string;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function computeSteeringEntryHash(
  entry: Omit<SteeringAuditEntry, 'entryHash'>,
): string {
  return createHash('sha256')
    .update(stableStringify(entry), 'utf8')
    .digest('hex');
}

function cloneScope(scope: TaskScopeBounds): TaskScopeBounds {
  return {
    allowedActions: [...scope.allowedActions],
    maxSpendUsd: scope.maxSpendUsd,
    placeScopes: [...scope.placeScopes],
  };
}

export class TaskRunCoordinator {
  public readonly runId: string;
  public readonly agentId: string;
  public readonly lobbyId: string;

  private state: TaskCoordinatorState = 'idle';
  private stepIndex = 0;
  private scope: TaskScopeBounds;
  private abortController = new AbortController();
  private rollbackCallbacks: Array<() => void> = [];
  private checkpoints: TaskCheckpoint[] = [];
  private auditChain: SteeringAuditEntry[] = [];
  private steeringInstructions: string[] = [];
  private lastYieldLatencyMs = 0;

  constructor(options: TaskRunCoordinatorOptions) {
    this.runId = options.runId;
    this.agentId = options.agentId;
    this.lobbyId = options.lobbyId ?? 'lobby_local_steering';
    this.scope = {
      allowedActions: [...new Set(options.initialScope.allowedActions)],
      maxSpendUsd: Math.max(0, Number(options.initialScope.maxSpendUsd) || 0),
      placeScopes: [...new Set(options.initialScope.placeScopes)],
    };
  }

  public getState(): TaskCoordinatorState {
    return this.state;
  }

  public getStepIndex(): number {
    return this.stepIndex;
  }

  public getScope(): TaskScopeBounds {
    return cloneScope(this.scope);
  }

  public getAbortSignal(): AbortSignal {
    return this.abortController.signal;
  }

  public getCheckpoints(): TaskCheckpoint[] {
    return [...this.checkpoints];
  }

  public getSteeringInstructions(): string[] {
    return [...this.steeringInstructions];
  }

  public getAuditChain(): SteeringAuditEntry[] {
    return [...this.auditChain];
  }

  public getLastYieldLatencyMs(): number {
    return this.lastYieldLatencyMs;
  }

  public startRun(stepIndex = 0): AbortSignal {
    this.stepIndex = stepIndex;
    this.state = 'running';
    this.abortController = new AbortController();
    return this.abortController.signal;
  }

  public advanceStep(stepIndex?: number): void {
    this.stepIndex = typeof stepIndex === 'number' ? stepIndex : this.stepIndex + 1;
  }

  public completeRun(): void {
    this.rollbackCallbacks = [];
    this.state = 'completed';
  }

  public registerRollback(rollback: () => void): void {
    this.rollbackCallbacks.push(rollback);
  }

  public recordAudit(
    kind: SteeringAuditKind,
    summary: string,
    payload: Record<string, unknown>,
    timestamp = new Date().toISOString(),
  ): SteeringAuditEntry {
    const prevHash =
      this.auditChain.length > 0
        ? this.auditChain[this.auditChain.length - 1].entryHash
        : AUDIT_CHAIN_GENESIS_HASH;
    const base: Omit<SteeringAuditEntry, 'entryHash'> = {
      seq: this.auditChain.length,
      kind,
      timestamp,
      summary,
      payload,
      prevHash,
    };
    const entry: SteeringAuditEntry = {
      ...base,
      entryHash: computeSteeringEntryHash(base),
    };
    this.auditChain.push(entry);
    return entry;
  }

  private runPendingRollbacks(): number {
    const callbacks = this.rollbackCallbacks.splice(0, this.rollbackCallbacks.length);
    let executed = 0;
    for (let i = callbacks.length - 1; i >= 0; i--) {
      try {
        callbacks[i]();
      } catch {
        // Rollback isolation: continue cleaning up remaining uncommitted mutations.
      }
      executed += 1;
    }
    return executed;
  }

  private createCheckpoint(
    reason: string,
    pendingRollbacksExecuted: number,
    surface?: ControlledSurface,
    metadata?: Record<string, unknown>,
  ): TaskCheckpoint {
    const checkpoint: TaskCheckpoint = {
      checkpointId: `chk_${randomUUID().slice(0, 12)}`,
      runId: this.runId,
      stepIndex: this.stepIndex,
      savedAt: new Date().toISOString(),
      reason,
      ...(surface ? { surface } : {}),
      pendingRollbacksExecuted,
      scopeSnapshot: cloneScope(this.scope),
      ...(metadata ? { metadata } : {}),
    };
    this.checkpoints.push(checkpoint);
    return checkpoint;
  }

  /**
   * Immediately yields control to the human operator (`< 100 ms`), aborting pending
   * uncommitted mutations, executing registered rollback callbacks, and checkpointing state.
   */
  public signalHumanInput(signal: HumanInputSignal): HumanYieldResult {
    const t0 = performance.now();
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(new Error(`${HUMAN_INPUT_YIELD_CODE}:${signal.kind}:${signal.surface}`));
    }
    const pendingRollbacksExecuted = this.runPendingRollbacks();
    this.state = 'yielded_to_human';
    const checkpoint = this.createCheckpoint(
      `${HUMAN_INPUT_YIELD_CODE}:${signal.kind}`,
      pendingRollbacksExecuted,
      signal.surface,
      {
        actor: signal.actor ?? 'human-operator',
        ...(signal.targetRef ? { targetRef: signal.targetRef } : {}),
      },
    );
    const yieldLatencyMs = Number((performance.now() - t0).toFixed(3));
    this.lastYieldLatencyMs = yieldLatencyMs;

    const auditEntry = this.recordAudit(
      'human_yield',
      `Cooperative yield (${signal.kind}) on ${signal.surface} in ${yieldLatencyMs}ms`,
      {
        code: HUMAN_INPUT_YIELD_CODE,
        runId: this.runId,
        agentId: this.agentId,
        surface: signal.surface,
        signalKind: signal.kind,
        actor: signal.actor ?? 'human-operator',
        targetRef: signal.targetRef ?? null,
        yieldLatencyMs,
        pendingRollbacksExecuted,
        checkpointId: checkpoint.checkpointId,
      },
      signal.timestamp ?? new Date().toISOString(),
    );

    return {
      code: HUMAN_INPUT_YIELD_CODE,
      yielded: true,
      yieldLatencyMs,
      withinBudget: yieldLatencyMs < COOPERATIVE_YIELD_BUDGET_MS,
      state: this.state,
      checkpoint,
      auditEntry,
    };
  }

  /**
   * Explicitly hands control back to the agent after a human yield or pause.
   */
  public resumeTaskRun(operatorDid: string, note?: string): ResumeTaskRunResult {
    const resumedAt = new Date().toISOString();
    this.abortController = new AbortController();
    this.state = 'running';
    const auditEntry = this.recordAudit(
      'human_resume',
      `Operator ${operatorDid} resumed task run ${this.runId}`,
      {
        runId: this.runId,
        agentId: this.agentId,
        operatorDid,
        stepIndex: this.stepIndex,
        ...(note ? { note } : {}),
      },
      resumedAt,
    );
    return {
      ok: true,
      resumedAt,
      state: this.state,
      auditEntry,
    };
  }

  /**
   * Injects a live mid-turn steering directive. Any attempt to widen allowed actions,
   * spend cap, or place scopes is rejected fail-closed (`STEERING_SCOPE_WIDENING_FORBIDDEN`).
   */
  public steerTaskRun(input: SteeringDirectiveInput): SteerTaskRunResult {
    const timestamp = input.timestamp ?? new Date().toISOString();

    if (input.narrowedActions !== undefined) {
      const currentSet = new Set(this.scope.allowedActions);
      const unauthorized = input.narrowedActions.filter((a) => !currentSet.has(a));
      if (unauthorized.length > 0) {
        const reason = `Cannot widen allowedActions via mid-turn steering: ${unauthorized.join(', ')}`;
        const auditEntry = this.recordAudit(
          'steer_denied',
          `Denied scope widening by ${input.operatorDid}: ${unauthorized.join(', ')}`,
          {
            code: STEERING_SCOPE_WIDENING_FORBIDDEN_CODE,
            runId: this.runId,
            operatorDid: input.operatorDid,
            unauthorizedActions: unauthorized,
          },
          timestamp,
        );
        return {
          ok: false,
          code: STEERING_SCOPE_WIDENING_FORBIDDEN_CODE,
          reason,
          mode: input.mode,
          state: this.state,
          effectiveScope: cloneScope(this.scope),
          auditEntry,
        };
      }
    }

    if (input.narrowedMaxSpendUsd !== undefined) {
      if (
        !Number.isFinite(input.narrowedMaxSpendUsd) ||
        input.narrowedMaxSpendUsd < 0 ||
        input.narrowedMaxSpendUsd > this.scope.maxSpendUsd
      ) {
        const reason = `Cannot widen maxSpendUsd (${input.narrowedMaxSpendUsd} > ${this.scope.maxSpendUsd})`;
        const auditEntry = this.recordAudit(
          'steer_denied',
          `Denied budget widening by ${input.operatorDid}`,
          {
            code: STEERING_SCOPE_WIDENING_FORBIDDEN_CODE,
            runId: this.runId,
            operatorDid: input.operatorDid,
            requestedMaxSpendUsd: input.narrowedMaxSpendUsd,
            currentMaxSpendUsd: this.scope.maxSpendUsd,
          },
          timestamp,
        );
        return {
          ok: false,
          code: STEERING_SCOPE_WIDENING_FORBIDDEN_CODE,
          reason,
          mode: input.mode,
          state: this.state,
          effectiveScope: cloneScope(this.scope),
          auditEntry,
        };
      }
    }

    if (input.narrowedPlaceScopes !== undefined) {
      const currentPlaces = new Set(this.scope.placeScopes);
      const unauthorizedPlaces = input.narrowedPlaceScopes.filter((p) => !currentPlaces.has(p));
      if (unauthorizedPlaces.length > 0) {
        const reason = `Cannot widen placeScopes via mid-turn steering: ${unauthorizedPlaces.join(', ')}`;
        const auditEntry = this.recordAudit(
          'steer_denied',
          `Denied placeScope widening by ${input.operatorDid}: ${unauthorizedPlaces.join(', ')}`,
          {
            code: STEERING_SCOPE_WIDENING_FORBIDDEN_CODE,
            runId: this.runId,
            operatorDid: input.operatorDid,
            unauthorizedPlaceScopes: unauthorizedPlaces,
          },
          timestamp,
        );
        return {
          ok: false,
          code: STEERING_SCOPE_WIDENING_FORBIDDEN_CODE,
          reason,
          mode: input.mode,
          state: this.state,
          effectiveScope: cloneScope(this.scope),
          auditEntry,
        };
      }
    }

    // Apply approved scope narrowing
    if (input.narrowedActions !== undefined) {
      this.scope.allowedActions = [...new Set(input.narrowedActions)];
    }
    if (input.narrowedMaxSpendUsd !== undefined) {
      this.scope.maxSpendUsd = input.narrowedMaxSpendUsd;
    }
    if (input.narrowedPlaceScopes !== undefined) {
      this.scope.placeScopes = [...new Set(input.narrowedPlaceScopes)];
    }

    if (input.instruction?.trim()) {
      this.steeringInstructions.push(input.instruction.trim());
    }

    let checkpoint: TaskCheckpoint | undefined;
    if (input.mode === 'pause_after_step') {
      this.state = 'paused';
      checkpoint = this.createCheckpoint('steer:pause_after_step', 0, undefined, {
        operatorDid: input.operatorDid,
      });
    } else if (input.mode === 'abort_step') {
      if (!this.abortController.signal.aborted) {
        this.abortController.abort(new Error('STEER_ABORT_STEP'));
      }
      const rolledBack = this.runPendingRollbacks();
      this.state = 'paused';
      checkpoint = this.createCheckpoint('steer:abort_step', rolledBack, undefined, {
        operatorDid: input.operatorDid,
      });
    }

    const auditEntry = this.recordAudit(
      'steer_directive',
      `Live steering (${input.mode}) by ${input.operatorDid}${input.instruction ? `: ${input.instruction}` : ''}`,
      {
        runId: this.runId,
        agentId: this.agentId,
        mode: input.mode,
        operatorDid: input.operatorDid,
        ...(input.instruction ? { instruction: input.instruction } : {}),
        effectiveScope: cloneScope(this.scope),
        ...(checkpoint ? { checkpointId: checkpoint.checkpointId } : {}),
      },
      timestamp,
    );

    return {
      ok: true,
      mode: input.mode,
      state: this.state,
      effectiveScope: cloneScope(this.scope),
      ...(checkpoint ? { checkpoint } : {}),
      auditEntry,
    };
  }

  public verifySteeringAuditChain(): { valid: boolean; errors: string[] } {
    const errors: string[] = [];
    let expectedPrev = AUDIT_CHAIN_GENESIS_HASH;
    for (let i = 0; i < this.auditChain.length; i++) {
      const entry = this.auditChain[i];
      if (entry.seq !== i) {
        errors.push(`Entry ${i}: seq mismatch (${entry.seq})`);
      }
      if (entry.prevHash !== expectedPrev) {
        errors.push(`Entry ${i}: prevHash mismatch`);
      }
      const { entryHash, ...rest } = entry;
      const recomputed = computeSteeringEntryHash(rest);
      if (recomputed !== entryHash) {
        errors.push(`Entry ${i}: entryHash tampered`);
      }
      expectedPrev = entryHash;
    }
    return { valid: errors.length === 0, errors };
  }

  /**
   * Projects hash-chained steering and human-yield entries as `LobbyEvent[]`
   * so they embed directly into tamper-evident `.agent-os-audit.json` bundles.
   */
  public exportLobbyAuditEvents(): LobbyEvent[] {
    return this.auditChain.map((entry) => ({
      event_id: `steer_${this.runId}_${entry.seq}`,
      lobby_id: this.lobbyId,
      seq: entry.seq + 1,
      type:
        entry.kind === 'steer_denied' || entry.kind === 'worker_denied'
          ? 'capability_denied'
          : 'message_sent',
      actor_id: this.agentId,
      at: entry.timestamp,
      detail: {
        steeringKind: entry.kind,
        summary: entry.summary,
        entryHash: entry.entryHash,
        prevHash: entry.prevHash,
        ...entry.payload,
      },
    }));
  }
}

export interface WorkerDispatchRequest {
  placeScope: ControlledSurface;
  action: string;
  target: string;
  args?: Record<string, unknown>;
}

export interface WorkerExecutionEnvelope<T = unknown> {
  ok: boolean;
  code?: typeof WORKER_PLACE_SCOPE_DENIED_CODE | typeof HUMAN_INPUT_YIELD_CODE;
  reason?: string;
  controllerId: string;
  workerId?: string;
  placeScope: ControlledSurface;
  action: string;
  target: string;
  envelopeSha256: string;
  executedAt: string;
  result?: T;
}

export type EnvironmentWorkerHandler<T = unknown> = (
  request: WorkerDispatchRequest,
  signal?: AbortSignal,
) => Promise<T> | T;

export interface EnvironmentWorkerBoundaryOptions {
  controllerId: string;
  allowedPlaceScopes: ControlledSurface[];
  coordinator?: TaskRunCoordinator;
}

/**
 * Separates the decision controller from isolated target-environment workers
 * (`workspace`, `browser`, `desktop-surface`) behind typed `placeScopes` and
 * cooperative human-yield enforcement.
 */
export class EnvironmentWorkerBoundary {
  public readonly controllerId: string;
  private readonly allowedPlaceScopes: Set<ControlledSurface>;
  private readonly coordinator?: TaskRunCoordinator;
  private readonly workers = new Map<
    ControlledSurface,
    { workerId: string; handler: EnvironmentWorkerHandler }
  >();

  constructor(options: EnvironmentWorkerBoundaryOptions) {
    this.controllerId = options.controllerId;
    this.allowedPlaceScopes = new Set(options.allowedPlaceScopes);
    this.coordinator = options.coordinator;
  }

  public registerWorker<T = unknown>(
    placeScope: ControlledSurface,
    workerId: string,
    handler: EnvironmentWorkerHandler<T>,
  ): void {
    this.workers.set(placeScope, {
      workerId,
      handler: handler as EnvironmentWorkerHandler,
    });
  }

  public async dispatch<T = unknown>(
    request: WorkerDispatchRequest,
  ): Promise<WorkerExecutionEnvelope<T>> {
    const executedAt = new Date().toISOString();

    if (this.coordinator) {
      const state = this.coordinator.getState();
      if (state === 'yielded_to_human' || state === 'paused') {
        const reason = `Controller ${this.controllerId} cannot dispatch to ${request.placeScope} while state=${state}`;
        this.coordinator.recordAudit(
          'worker_denied',
          `Blocked worker dispatch during ${state} on ${request.placeScope}`,
          {
            code: HUMAN_INPUT_YIELD_CODE,
            controllerId: this.controllerId,
            placeScope: request.placeScope,
            action: request.action,
            target: request.target,
          },
          executedAt,
        );
        return {
          ok: false,
          code: HUMAN_INPUT_YIELD_CODE,
          reason,
          controllerId: this.controllerId,
          placeScope: request.placeScope,
          action: request.action,
          target: request.target,
          envelopeSha256: createHash('sha256')
            .update(stableStringify({ denied: HUMAN_INPUT_YIELD_CODE, request, executedAt }), 'utf8')
            .digest('hex'),
          executedAt,
        };
      }
    }

    const boundaryAllows = this.allowedPlaceScopes.has(request.placeScope);
    const coordinatorAllows = this.coordinator
      ? this.coordinator.getScope().placeScopes.includes(request.placeScope)
      : true;

    if (!boundaryAllows || !coordinatorAllows) {
      const reason = `Place scope '${request.placeScope}' denied for controller '${this.controllerId}'`;
      this.coordinator?.recordAudit(
        'worker_denied',
        `Denied worker dispatch to unauthorized place scope ${request.placeScope}`,
        {
          code: WORKER_PLACE_SCOPE_DENIED_CODE,
          controllerId: this.controllerId,
          placeScope: request.placeScope,
          action: request.action,
          target: request.target,
        },
        executedAt,
      );
      return {
        ok: false,
        code: WORKER_PLACE_SCOPE_DENIED_CODE,
        reason,
        controllerId: this.controllerId,
        placeScope: request.placeScope,
        action: request.action,
        target: request.target,
        envelopeSha256: createHash('sha256')
          .update(stableStringify({ denied: WORKER_PLACE_SCOPE_DENIED_CODE, request, executedAt }), 'utf8')
          .digest('hex'),
        executedAt,
      };
    }

    const worker = this.workers.get(request.placeScope);
    if (!worker) {
      const reason = `No isolated environment worker registered for place scope '${request.placeScope}'`;
      return {
        ok: false,
        code: WORKER_PLACE_SCOPE_DENIED_CODE,
        reason,
        controllerId: this.controllerId,
        placeScope: request.placeScope,
        action: request.action,
        target: request.target,
        envelopeSha256: createHash('sha256')
          .update(stableStringify({ missingWorker: request.placeScope, executedAt }), 'utf8')
          .digest('hex'),
        executedAt,
      };
    }

    const result = (await worker.handler(request, this.coordinator?.getAbortSignal())) as T;
    const envelopeSha256 = createHash('sha256')
      .update(
        stableStringify({
          controllerId: this.controllerId,
          workerId: worker.workerId,
          placeScope: request.placeScope,
          action: request.action,
          target: request.target,
          executedAt,
          result,
        }),
        'utf8',
      )
      .digest('hex');

    this.coordinator?.recordAudit(
      'worker_dispatch',
      `Dispatched ${request.action} to isolated ${request.placeScope} worker (${worker.workerId})`,
      {
        controllerId: this.controllerId,
        workerId: worker.workerId,
        placeScope: request.placeScope,
        action: request.action,
        target: request.target,
        envelopeSha256,
      },
      executedAt,
    );

    return {
      ok: true,
      controllerId: this.controllerId,
      workerId: worker.workerId,
      placeScope: request.placeScope,
      action: request.action,
      target: request.target,
      envelopeSha256,
      executedAt,
      result,
    };
  }
}
