// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Persistent Always-On Background Agent Runner (`@agent-os/lobby-server` — Phase 14 / AO-14D).
 *
 * Powered by Node 22.19+'s built-in `node:sqlite` (`DatabaseSync` with `PRAGMA journal_mode = WAL`):
 * - Persists job definitions (`background_jobs`), execution runs & step checkpoints
 *   (`background_runs`), and global pause/kill-switch state (`background_meta`).
 * - Supports 4 trigger types: `cron`, `fs_watch` (workspace-scoped, debounced),
 *   `webhook_event` (HMAC-SHA256 signed ingress), and `inbox_request`.
 * - Enforces mandatory `maxToolTurns`, `spendCapUsd`, `allowedTools`, and optional
 *   `TaskVerifierContract` gates; pauses cleanly in `awaiting_signature` with native OS
 *   notification deep links (`agent-os://open-approval?request_id=...`).
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import {
  enforceTaskCompletionGate,
  redactSensitiveText,
  type DecisionReceipt,
  type ExecutionGovernancePipeline,
  type ExecutionPipelineResult,
  type OrgMemberRole,
  type TaskVerifierContract,
  type VerificationVerdict,
} from '@agent-os-protocol/protocol-core';
import { matchesCronExpression } from './automations.js';

interface SqliteStatementLike {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface DatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

const require = createRequire(import.meta.url);

function openDatabaseSync(dbPath: string): DatabaseSyncLike {
  const mod = require('node:sqlite') as { DatabaseSync: new (path: string) => DatabaseSyncLike };
  return new mod.DatabaseSync(dbPath);
}

export type BackgroundTriggerConfig =
  | { kind: 'cron'; expression: string }
  | { kind: 'fs_watch'; pathPrefix: string; debounceMs?: number }
  | { kind: 'webhook_event'; eventName: string; webhookSecretHash?: string }
  | { kind: 'inbox_request'; category: string };

export interface BackgroundJobDefinition {
  jobId: string;
  name: string;
  targetAgent: string;
  promptTemplate: string;
  trigger: BackgroundTriggerConfig;
  enabled: boolean;
  /** Mandatory execution guardrails */
  maxToolTurns: number;
  spendCapUsd: number;
  spentUsd: number;
  allowedTools: string[];
  cooldownMs: number;
  sandboxTier?: 'snapshot' | 'os-native' | 'os-native-strict' | 'container';
  allowedEgressDomains?: string[];
  verifierContract?: TaskVerifierContract;
  lastTriggeredAt?: number;
  createdAt: string;
  updatedAt: string;
}

export type BackgroundRunStatus =
  | 'running'
  | 'awaiting_signature'
  | 'completed'
  | 'failed'
  | 'spend_capped'
  | 'verification_failed'
  | 'paused';

export interface BackgroundRunRecord {
  runId: string;
  jobId: string;
  jobName: string;
  status: BackgroundRunStatus;
  triggerSource: string;
  checkpointStep: number;
  checkpointPayload: Record<string, unknown>;
  toolTurnsUsed: number;
  costUsd: number;
  pendingRequestId?: string;
  verdict?: VerificationVerdict;
  error?: string;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface BackgroundNotificationEvent {
  kind: 'approval_required' | 'run_completed' | 'spend_capped';
  title: string;
  body: string;
  jobId: string;
  runId: string;
  requestId?: string;
  deepLink: string;
}

export interface CreateBackgroundJobInput {
  jobId?: string;
  name: string;
  targetAgent: string;
  promptTemplate: string;
  trigger: BackgroundTriggerConfig;
  enabled?: boolean;
  maxToolTurns: number;
  spendCapUsd: number;
  allowedTools: string[];
  cooldownMs?: number;
  sandboxTier?: 'snapshot' | 'os-native' | 'os-native-strict' | 'container';
  allowedEgressDomains?: string[];
  verifierContract?: TaskVerifierContract;
}

export function signBackgroundWebhookPayload(rawPayload: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawPayload, 'utf8').digest('hex')}`;
}

export function verifyBackgroundWebhookSignature(
  rawPayload: string,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader || !secret) return false;
  const expected = signBackgroundWebhookPayload(rawPayload, secret);
  const a = Buffer.from(signatureHeader.trim(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export class BackgroundAgentRunner {
  private readonly db: DatabaseSyncLike;
  private closed = false;
  private readonly fsDebounceTimestamps = new Map<string, number>();
  private governancePipeline?: ExecutionGovernancePipeline;

  constructor(private readonly dbPath: string = ':memory:', governancePipeline?: ExecutionGovernancePipeline) {
    this.governancePipeline = governancePipeline;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = openDatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS background_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS background_jobs (
        job_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        target_agent TEXT NOT NULL,
        trigger_kind TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        spent_usd REAL NOT NULL DEFAULT 0,
        spend_cap_usd REAL NOT NULL DEFAULT 0,
        last_triggered_at INTEGER,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS background_runs (
        run_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        status TEXT NOT NULL,
        checkpoint_step INTEGER NOT NULL DEFAULT 0,
        tool_turns_used INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        pending_request_id TEXT,
        payload TEXT NOT NULL,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bg_runs_job_status ON background_runs(job_id, status);
      CREATE INDEX IF NOT EXISTS idx_bg_runs_status ON background_runs(status);
    `);
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  // ── Global Kill Switch (Persisted in SQLite WAL) ──

  isPausedAll(): boolean {
    const row = this.db.prepare('SELECT value FROM background_meta WHERE key = ?').get('paused_all');
    return row?.value === '1';
  }

  pauseAll(nowIso = new Date().toISOString()): { pausedAll: true } {
    this.db
      .prepare(
        'INSERT INTO background_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      )
      .run('paused_all', '1', nowIso);
    return { pausedAll: true };
  }

  resumeAll(nowIso = new Date().toISOString()): { pausedAll: false } {
    this.db
      .prepare(
        'INSERT INTO background_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      )
      .run('paused_all', '0', nowIso);
    return { pausedAll: false };
  }

  // ── Job Management ──

  createJob(input: CreateBackgroundJobInput, nowIso = new Date().toISOString()): BackgroundJobDefinition {
    if (!input.name?.trim()) throw new Error('Background job name is required');
    if (!input.targetAgent?.trim()) throw new Error('Background job targetAgent is required');
    if (input.trigger.kind === 'cron' && input.trigger.expression.trim().split(/\s+/).length !== 5) {
      throw new Error(`Invalid 5-field cron expression: "${input.trigger.expression}"`);
    }
    if (!Number.isFinite(input.maxToolTurns) || input.maxToolTurns < 1) {
      throw new Error('Background job requires maxToolTurns >= 1');
    }
    if (!Number.isFinite(input.spendCapUsd) || input.spendCapUsd < 0) {
      throw new Error('Background job requires non-negative spendCapUsd');
    }
    if (!Array.isArray(input.allowedTools) || input.allowedTools.length === 0) {
      throw new Error('Background job requires at least one explicit allowedTools entry');
    }

    const job: BackgroundJobDefinition = {
      jobId: input.jobId?.trim() || `bgjob_${randomUUID().slice(0, 10)}`,
      name: redactSensitiveText(input.name).text.trim(),
      targetAgent: input.targetAgent.trim(),
      promptTemplate: redactSensitiveText(input.promptTemplate).text.trim(),
      trigger: input.trigger,
      enabled: input.enabled !== false,
      maxToolTurns: Math.min(200, Math.floor(input.maxToolTurns)),
      spendCapUsd: Number(input.spendCapUsd),
      spentUsd: 0,
      allowedTools: input.allowedTools.map((t) => t.trim()).filter(Boolean),
      cooldownMs: Math.max(0, Math.floor(input.cooldownMs ?? 30_000)),
      ...(input.sandboxTier ? { sandboxTier: input.sandboxTier } : {}),
      ...(input.allowedEgressDomains?.length
        ? { allowedEgressDomains: input.allowedEgressDomains.map((d) => d.trim().toLowerCase()).filter(Boolean) }
        : {}),
      ...(input.verifierContract ? { verifierContract: structuredClone(input.verifierContract) } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.saveJob(job);
    return structuredClone(job);
  }

  private saveJob(job: BackgroundJobDefinition): void {
    this.db
      .prepare(
        `INSERT INTO background_jobs
          (job_id, name, target_agent, trigger_kind, enabled, spent_usd, spend_cap_usd, last_triggered_at, payload, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
           name = excluded.name,
           target_agent = excluded.target_agent,
           trigger_kind = excluded.trigger_kind,
           enabled = excluded.enabled,
           spent_usd = excluded.spent_usd,
           spend_cap_usd = excluded.spend_cap_usd,
           last_triggered_at = excluded.last_triggered_at,
           payload = excluded.payload,
           updated_at = excluded.updated_at`,
      )
      .run(
        job.jobId,
        job.name,
        job.targetAgent,
        job.trigger.kind,
        job.enabled ? 1 : 0,
        job.spentUsd,
        job.spendCapUsd,
        job.lastTriggeredAt ?? null,
        JSON.stringify(job),
        job.createdAt,
        job.updatedAt,
      );
  }

  getJob(jobId: string): BackgroundJobDefinition | undefined {
    const row = this.db.prepare('SELECT payload FROM background_jobs WHERE job_id = ?').get(jobId);
    if (!row || typeof row.payload !== 'string') return undefined;
    return JSON.parse(row.payload) as BackgroundJobDefinition;
  }

  listJobs(): BackgroundJobDefinition[] {
    const rows = this.db.prepare('SELECT payload FROM background_jobs ORDER BY created_at DESC').all();
    return rows
      .filter((r) => typeof r.payload === 'string')
      .map((r) => JSON.parse(r.payload as string) as BackgroundJobDefinition);
  }

  setJobEnabled(jobId: string, enabled: boolean): BackgroundJobDefinition | undefined {
    return this.transaction(() => {
      const job = this.getJob(jobId);
      if (!job) return undefined;
      job.enabled = enabled;
      job.updatedAt = new Date().toISOString();
      this.saveJob(job);
      return structuredClone(job);
    });
  }

  // ── Run Lifecycle & WAL Checkpoints ──

  private saveRun(run: BackgroundRunRecord): void {
    this.db
      .prepare(
        `INSERT INTO background_runs
          (run_id, job_id, status, checkpoint_step, tool_turns_used, cost_usd, pending_request_id, payload, started_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET
           status = excluded.status,
           checkpoint_step = excluded.checkpoint_step,
           tool_turns_used = excluded.tool_turns_used,
           cost_usd = excluded.cost_usd,
           pending_request_id = excluded.pending_request_id,
           payload = excluded.payload,
           updated_at = excluded.updated_at,
           completed_at = excluded.completed_at`,
      )
      .run(
        run.runId,
        run.jobId,
        run.status,
        run.checkpointStep,
        run.toolTurnsUsed,
        run.costUsd,
        run.pendingRequestId ?? null,
        JSON.stringify(run),
        run.startedAt,
        run.updatedAt,
        run.completedAt ?? null,
      );
  }

  getRun(runId: string): BackgroundRunRecord | undefined {
    const row = this.db.prepare('SELECT payload FROM background_runs WHERE run_id = ?').get(runId);
    if (!row || typeof row.payload !== 'string') return undefined;
    return JSON.parse(row.payload) as BackgroundRunRecord;
  }

  listRuns(jobId?: string, limit = 50): BackgroundRunRecord[] {
    const rows = jobId
      ? this.db
          .prepare('SELECT payload FROM background_runs WHERE job_id = ? ORDER BY started_at DESC LIMIT ?')
          .all(jobId, limit)
      : this.db.prepare('SELECT payload FROM background_runs ORDER BY started_at DESC LIMIT ?').all(limit);
    return rows
      .filter((r) => typeof r.payload === 'string')
      .map((r) => JSON.parse(r.payload as string) as BackgroundRunRecord);
  }

  countPendingApprovals(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM background_runs WHERE status = 'awaiting_signature'")
      .get();
    return Number(row?.cnt ?? 0);
  }

  /**
   * Start a persisted background run if the global kill switch is OFF, job is enabled,
   * cooldown has elapsed, and spend cap is not exhausted.
   */
  startRun(jobId: string, triggerSource: string, initialPayload: Record<string, unknown> = {}, nowMs = Date.now()) {
    return this.beginRun(jobId, triggerSource, initialPayload, nowMs);
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Reserve against cumulative job spend before the provider can be called. */
  startJobTrialRun(jobId: string, runId: string, kind: 'scheduled' | 'manual', occurrenceKey: string,
    reservedUsd: number, payload: Record<string, unknown>) {
    if (!jobId.startsWith('bg_jtd_') || !Number.isFinite(reservedUsd) || reservedUsd < 0 || this.getRun(runId)) {
      throw new Error('Invalid job trial reservation.');
    }
    return this.transaction(() => {
      const started = this.beginRun(jobId, `job-trial:${kind}:${occurrenceKey}`,
        { ...payload, occurrenceKey, reservedUsd }, Date.now(), { runId, manual: kind === 'manual' });
      if (!started.ok) return started;
      return this.recordStepCheckpoint(runId, {
        checkpointStep: 0, toolTurnsDelta: 0, costUsdDelta: reservedUsd,
        checkpointPayload: { reservationState: 'reserved' },
      });
    });
  }

  /** Settle once. A larger reported charge is recorded in full and stops this run. */
  settleJobTrialRun(runId: string, actualUsd: number): boolean {
    if (!Number.isFinite(actualUsd) || actualUsd < 0) throw new Error('Invalid model cost.');
    return this.transaction(() => {
      const run = this.getRun(runId);
      if (!run || run.checkpointPayload.reservationState !== 'reserved') return false;
      const job = this.getJob(run.jobId);
      if (!job) return false;
      job.spentUsd = Number(Math.max(0, job.spentUsd - run.costUsd + actualUsd).toFixed(6));
      run.costUsd = actualUsd;
      run.checkpointPayload.reservationState = 'settled';
      job.updatedAt = run.updatedAt = new Date().toISOString();
      if (job.spentUsd > job.spendCapUsd) {
        run.status = 'spend_capped';
        run.error = 'Reported model cost exceeded remaining spend cap.';
        run.completedAt = run.updatedAt;
      }
      this.saveJob(job);
      this.saveRun(run);
      return run.status === 'running';
    });
  }

  failRun(runId: string, reason: string): void {
    const run = this.getRun(runId);
    if (!run || run.status !== 'running') return;
    run.status = 'failed';
    run.error = reason;
    run.updatedAt = run.completedAt = new Date().toISOString();
    this.saveRun(run);
  }

  jobTrialDue(jobId: string, date: Date): boolean {
    const job = this.getJob(jobId);
    return !!job?.enabled && job.trigger.kind === 'cron' && matchesCronExpression(job.trigger.expression, date);
  }

  private beginRun(
    jobId: string,
    triggerSource: string,
    initialPayload: Record<string, unknown> = {},
    nowMs = Date.now(),
    trial?: { runId: string; manual: boolean },
  ):
    | { ok: true; run: BackgroundRunRecord }
    | { ok: false; code: 'PAUSED_ALL' | 'JOB_NOT_FOUND' | 'JOB_DISABLED' | 'COOLDOWN_ACTIVE' | 'SPEND_CAP_EXCEEDED'; error: string } {
    if (this.isPausedAll()) {
      return { ok: false, code: 'PAUSED_ALL', error: 'All background agents are paused by kill switch.' };
    }
    const job = this.getJob(jobId);
    if (!job) {
      return { ok: false, code: 'JOB_NOT_FOUND', error: `Background job "${jobId}" not found.` };
    }
    if ((!job.enabled && !trial?.manual) || (job.jobId.startsWith('bg_jtd_') && !trial)) {
      return { ok: false, code: 'JOB_DISABLED', error: `Background job "${job.name}" is disabled.` };
    }
    if (job.lastTriggeredAt && job.cooldownMs > 0 && nowMs - job.lastTriggeredAt < job.cooldownMs) {
      return { ok: false, code: 'COOLDOWN_ACTIVE', error: 'Trigger suppressed by job cooldown window.' };
    }
    if (job.spentUsd >= job.spendCapUsd && job.spendCapUsd > 0) {
      return { ok: false, code: 'SPEND_CAP_EXCEEDED', error: `Job "${job.name}" reached spendCapUsd ($${job.spendCapUsd.toFixed(2)}).` };
    }

    const nowIso = new Date(nowMs).toISOString();
    job.lastTriggeredAt = nowMs;
    job.updatedAt = nowIso;
    this.saveJob(job);

    const run: BackgroundRunRecord = {
      runId: trial?.runId ?? `bgrun_${randomUUID().slice(0, 12)}`,
      jobId: job.jobId,
      jobName: job.name,
      status: 'running',
      triggerSource,
      checkpointStep: 0,
      checkpointPayload: initialPayload,
      toolTurnsUsed: 0,
      costUsd: 0,
      startedAt: nowIso,
      updatedAt: nowIso,
    };
    this.saveRun(run);
    return { ok: true, run: structuredClone(run) };
  }

  setGovernancePipeline(pipeline: ExecutionGovernancePipeline | undefined): void {
    this.governancePipeline = pipeline;
  }

  /**
   * Execute a governed background step through `ExecutionGovernancePipeline` (`callerKind: 'background-agent'`),
   * automatically pausing the run in `awaiting_signature` if a `DecisionReceipt` is required and persisting
   * atomic checkpoints + verification verdicts when allowed.
   */
  async executeGovernedStep<TResult>(
    runId: string,
    step: {
      checkpointStep: number;
      action: string;
      resource: string;
      toolName?: string;
      toolTurnsDelta?: number;
      costUsdDelta?: number;
      terms?: Record<string, unknown>;
      requireApproval?: boolean;
      decisionReceipt?: DecisionReceipt;
      quorumReceipts?: Array<{ receipt: DecisionReceipt; signerRole: OrgMemberRole }>;
      inputSource?: string;
      untrustedText?: string;
      workspaceDir?: string;
      verifierContract?: TaskVerifierContract;
      execute: (ctx: { traceId: string; termsDigest: string; sanitizedText?: string; receipt?: DecisionReceipt }) => Promise<TResult> | TResult;
    },
  ): Promise<
    | { ok: true; run: BackgroundRunRecord; pipelineResult: ExecutionPipelineResult<TResult> }
    | { ok: false; code: string; error: string; run?: BackgroundRunRecord; notification?: BackgroundNotificationEvent; pipelineResult?: ExecutionPipelineResult<TResult> }
  > {
    const run = this.getRun(runId);
    if (!run) return { ok: false, code: 'RUN_NOT_FOUND', error: `Run "${runId}" not found.` };
    const job = this.getJob(run.jobId);
    if (!job) return { ok: false, code: 'RUN_NOT_FOUND', error: `Job "${run.jobId}" not found.` };

    const pipeline = this.governancePipeline;
    if (!pipeline) {
      const ck = this.recordStepCheckpoint(runId, {
        checkpointStep: step.checkpointStep,
        toolName: step.toolName,
        toolTurnsDelta: step.toolTurnsDelta,
        costUsdDelta: step.costUsdDelta,
      });
      if (!ck.ok) return ck;
      const result = await step.execute({ traceId: `trc_${runId}`, termsDigest: '' });
      return {
        ok: true,
        run: ck.run,
        pipelineResult: {
          ok: true,
          traceId: `trc_${runId}`,
          requestId: `req_${runId}`,
          termsDigest: '',
          result,
          firewallRisk: 'none',
          firewallFindings: [],
          trace: {
            traceId: `trc_${runId}`,
            callerKind: 'background-agent',
            agentId: job.targetAgent,
            action: step.action,
            resource: step.resource,
            status: 'allowed',
            termsDigest: '',
            durationMs: 0,
            firewallRisk: 'none',
            firewallFindings: 0,
            recordedAt: new Date().toISOString(),
          },
        },
      };
    }

    const pipelineResult = await pipeline.execute<TResult>({
      callerKind: 'background-agent',
      action: step.action,
      resource: step.resource,
      title: `Background job ${job.name}: ${step.action}`,
      category: 'background_agent_step',
      amountUsd: run.checkpointPayload.reservationState === 'reserved' ? run.costUsd : step.costUsdDelta,
      inputSource: step.inputSource ?? 'background',
      untrustedText: step.untrustedText,
      terms: step.terms ?? { jobId: job.jobId, runId, action: step.action, resource: step.resource },
      requireApproval: step.requireApproval,
      decisionReceipt: step.decisionReceipt,
      quorumReceipts: step.quorumReceipts,
      verifierContract: step.verifierContract ?? job.verifierContract,
      workspaceDir: step.workspaceDir,
      execute: step.execute,
    });

    if (!pipelineResult.ok) {
      if (pipelineResult.code === 'APPROVAL_REQUIRED' || pipelineResult.code === 'QUORUM_PENDING') {
        const paused = this.pauseRunForSignature(runId, pipelineResult.requestId, pipelineResult.error);
        return {
          ok: false,
          code: pipelineResult.code,
          error: pipelineResult.error,
          run: paused.run,
          notification: paused.notification,
          pipelineResult,
        };
      }
      return {
        ok: false,
        code: pipelineResult.code,
        error: pipelineResult.error,
        run,
        pipelineResult,
      };
    }

    const ck = this.transaction(() => this.recordStepCheckpoint(runId, {
      checkpointStep: step.checkpointStep,
      toolName: step.toolName,
      toolTurnsDelta: step.toolTurnsDelta,
      costUsdDelta: step.costUsdDelta,
      checkpointPayload: {
        lastTraceId: pipelineResult.traceId,
        lastTermsDigest: pipelineResult.termsDigest,
      },
    }));
    if (!ck.ok) {
      return { ...ck, pipelineResult };
    }
    return { ok: true, run: ck.run, pipelineResult };
  }

  /**
   * Persist an atomic step checkpoint to SQLite WAL while enforcing `maxToolTurns` and
   * `spendCapUsd` hard stops.
   */
  recordStepCheckpoint(
    runId: string,
    step: {
      checkpointStep: number;
      toolName?: string;
      toolTurnsDelta?: number;
      costUsdDelta?: number;
      checkpointPayload?: Record<string, unknown>;
      nowMs?: number;
    },
  ):
    | { ok: true; run: BackgroundRunRecord }
    | { ok: false; code: 'RUN_NOT_FOUND' | 'TOOL_NOT_ALLOWED' | 'MAX_TURNS_EXCEEDED' | 'SPEND_CAP_EXCEEDED'; run?: BackgroundRunRecord; notification?: BackgroundNotificationEvent; error: string } {
    const run = this.getRun(runId);
    if (!run) return { ok: false, code: 'RUN_NOT_FOUND', error: `Run "${runId}" not found.` };
    const job = this.getJob(run.jobId);
    if (!job) return { ok: false, code: 'RUN_NOT_FOUND', error: `Job "${run.jobId}" not found.` };

    const nowIso = new Date(step.nowMs ?? Date.now()).toISOString();
    if (step.toolName && !job.allowedTools.includes(step.toolName)) {
      run.status = 'failed';
      run.error = `Tool "${step.toolName}" is not in allowedTools`;
      run.updatedAt = nowIso;
      run.completedAt = nowIso;
      this.saveRun(run);
      return { ok: false, code: 'TOOL_NOT_ALLOWED', run: structuredClone(run), error: run.error };
    }

    const nextTurns = run.toolTurnsUsed + Math.max(0, Math.floor(step.toolTurnsDelta ?? 1));
    if (nextTurns > job.maxToolTurns) {
      run.status = 'failed';
      run.error = `Exceeded maxToolTurns (${job.maxToolTurns})`;
      run.updatedAt = nowIso;
      run.completedAt = nowIso;
      this.saveRun(run);
      return { ok: false, code: 'MAX_TURNS_EXCEEDED', run: structuredClone(run), error: run.error };
    }

    const costDelta = Math.max(0, Number(step.costUsdDelta ?? 0));
    const projectedJobSpend = Number((job.spentUsd + costDelta).toFixed(6));
    if (projectedJobSpend > job.spendCapUsd) {
      run.status = 'spend_capped';
      run.error = `Spend cap exceeded ($${projectedJobSpend.toFixed(2)} > $${job.spendCapUsd.toFixed(2)})`;
      run.updatedAt = nowIso;
      run.completedAt = nowIso;
      this.saveRun(run);
      const notification: BackgroundNotificationEvent = {
        kind: 'spend_capped',
        title: `Background Agent Stopped (Spend Cap): ${job.name}`,
        body: run.error,
        jobId: job.jobId,
        runId: run.runId,
        deepLink: `agent-os://open-scheduled?job_id=${encodeURIComponent(job.jobId)}`,
      };
      return { ok: false, code: 'SPEND_CAP_EXCEEDED', run: structuredClone(run), notification, error: run.error };
    }

    job.spentUsd = projectedJobSpend;
    job.updatedAt = nowIso;
    this.saveJob(job);

    run.checkpointStep = step.checkpointStep;
    run.toolTurnsUsed = nextTurns;
    run.costUsd = Number((run.costUsd + costDelta).toFixed(6));
    if (step.checkpointPayload) {
      run.checkpointPayload = { ...run.checkpointPayload, ...step.checkpointPayload };
    }
    run.updatedAt = nowIso;
    this.saveRun(run);
    return { ok: true, run: structuredClone(run) };
  }

  /**
   * Pause a background run in `awaiting_signature` and build a native OS Desktop notification
   * descriptor linking straight to the in-app Signing Modal.
   */
  pauseRunForSignature(
    runId: string,
    requestId: string,
    summary: string,
    nowMs = Date.now(),
  ): { run: BackgroundRunRecord; notification: BackgroundNotificationEvent } {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Run "${runId}" not found.`);
    const nowIso = new Date(nowMs).toISOString();
    run.status = 'awaiting_signature';
    run.pendingRequestId = requestId;
    run.updatedAt = nowIso;
    this.saveRun(run);

    const notification: BackgroundNotificationEvent = {
      kind: 'approval_required',
      title: `Approval Required: ${run.jobName}`,
      body: redactSensitiveText(summary).text,
      jobId: run.jobId,
      runId: run.runId,
      requestId,
      deepLink: `agent-os://open-approval?request_id=${encodeURIComponent(requestId)}`,
    };
    return { run: structuredClone(run), notification };
  }

  /**
   * Complete a run, enforcing the job's `TaskVerifierContract` gate when configured.
   */
  completeRun(
    runId: string,
    options: { workspaceRoot?: string; providedVerdict?: VerificationVerdict; nowMs?: number } = {},
  ):
    | { ok: true; run: BackgroundRunRecord; notification: BackgroundNotificationEvent }
    | { ok: false; status: number; code: 'RUN_NOT_FOUND' | 'VERIFICATION_REQUIRED'; run?: BackgroundRunRecord; error: string } {
    const run = this.getRun(runId);
    if (!run) return { ok: false, status: 404, code: 'RUN_NOT_FOUND', error: `Run "${runId}" not found.` };
    const job = this.getJob(run.jobId);
    if (!job) return { ok: false, status: 404, code: 'RUN_NOT_FOUND', error: `Job "${run.jobId}" not found.` };

    const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
    if (job.verifierContract) {
      let verdict = options.providedVerdict;
      let passed = Boolean(verdict?.passed);
      let failMsg = 'TaskVerifierContract verification required before completing background run.';
      if (!verdict && options.workspaceRoot) {
        const gate = enforceTaskCompletionGate({
          taskId: run.runId,
          verifiers: [job.verifierContract],
          workspaceDir: options.workspaceRoot,
        });
        verdict = gate.verdicts[0];
        passed = gate.allowed;
        if (!gate.allowed) {
          failMsg = `TaskVerifierContract failed: ${gate.failedVerifierIds.join(', ') || job.verifierContract.id}`;
        }
      }
      if (!passed) {
        run.status = 'verification_failed';
        if (verdict) run.verdict = verdict;
        run.error = failMsg;
        run.updatedAt = nowIso;
        run.completedAt = nowIso;
        this.saveRun(run);
        return {
          ok: false,
          status: 409,
          code: 'VERIFICATION_REQUIRED',
          run: structuredClone(run),
          error: failMsg,
        };
      }
      if (verdict) run.verdict = verdict;
    }

    run.status = 'completed';
    run.updatedAt = nowIso;
    run.completedAt = nowIso;
    this.saveRun(run);

    return {
      ok: true,
      run: structuredClone(run),
      notification: {
        kind: 'run_completed',
        title: `Background Agent Verified: ${job.name}`,
        body: run.verdict ? `Verified: ${run.verdict.summary}` : 'Background run completed cleanly.',
        jobId: job.jobId,
        runId: run.runId,
        deepLink: `agent-os://open-scheduled?run_id=${encodeURIComponent(run.runId)}`,
      },
    };
  }

  /**
   * Crash-safe WAL recovery: returns all runs that were left `running` before a restart/sleep
   * so the daemon can resume from `checkpointStep` without losing progress.
   */
  listInterruptedRuns(): BackgroundRunRecord[] {
    const rows = this.db
      .prepare("SELECT payload FROM background_runs WHERE status = 'running' ORDER BY started_at ASC")
      .all();
    return rows
      .filter((r) => typeof r.payload === 'string')
      .map((r) => JSON.parse(r.payload as string) as BackgroundRunRecord);
  }

  // ── 4 Event Trigger Dispatchers ──

  evaluateCronTick(date: Date): BackgroundRunRecord[] {
    if (this.isPausedAll()) return [];
    const started: BackgroundRunRecord[] = [];
    for (const job of this.listJobs()) {
      if (job.jobId.startsWith('bg_jtd_') || !job.enabled || job.trigger.kind !== 'cron') continue;
      if (!matchesCronExpression(job.trigger.expression, date)) continue;
      const res = this.startRun(job.jobId, `cron:${job.trigger.expression}`, { tickIso: date.toISOString() }, date.getTime());
      if (res.ok) started.push(res.run);
    }
    return started;
  }

  handleFsWatchEvent(relativePath: string, nowMs = Date.now()): BackgroundRunRecord[] {
    if (this.isPausedAll()) return [];
    const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
    const started: BackgroundRunRecord[] = [];
    for (const job of this.listJobs()) {
      if (!job.enabled || job.trigger.kind !== 'fs_watch') continue;
      const prefix = job.trigger.pathPrefix.replace(/\\/g, '/').replace(/^\.\//, '');
      if (!normalized.startsWith(prefix)) continue;
      const debounceKey = `${job.jobId}:${normalized}`;
      const debounceMs = Math.max(0, job.trigger.debounceMs ?? 500);
      const lastFs = this.fsDebounceTimestamps.get(debounceKey) ?? 0;
      if (nowMs - lastFs < debounceMs) continue;
      this.fsDebounceTimestamps.set(debounceKey, nowMs);

      const res = this.startRun(job.jobId, `fs_watch:${normalized}`, { changedPath: normalized }, nowMs);
      if (res.ok) started.push(res.run);
    }
    return started;
  }

  handleSignedWebhookEvent(params: {
    eventName: string;
    rawBody: string;
    signatureHeader?: string;
    secret: string;
    nowMs?: number;
  }): { ok: true; runs: BackgroundRunRecord[] } | { ok: false; status: number; code: string; error: string } {
    if (!verifyBackgroundWebhookSignature(params.rawBody, params.signatureHeader, params.secret)) {
      return { ok: false, status: 401, code: 'INVALID_WEBHOOK_SIGNATURE', error: 'Webhook HMAC signature verification failed.' };
    }
    if (this.isPausedAll()) return { ok: true, runs: [] };
    const nowMs = params.nowMs ?? Date.now();
    const runs: BackgroundRunRecord[] = [];
    for (const job of this.listJobs()) {
      if (!job.enabled || job.trigger.kind !== 'webhook_event') continue;
      if (job.trigger.eventName !== params.eventName) continue;
      const res = this.startRun(job.jobId, `webhook:${params.eventName}`, { eventName: params.eventName }, nowMs);
      if (res.ok) runs.push(res.run);
    }
    return { ok: true, runs };
  }

  handleInboxRequestEvent(category: string, requestId: string, nowMs = Date.now()): BackgroundRunRecord[] {
    if (this.isPausedAll()) return [];
    const started: BackgroundRunRecord[] = [];
    for (const job of this.listJobs()) {
      if (!job.enabled || job.trigger.kind !== 'inbox_request') continue;
      if (job.trigger.category !== category && job.trigger.category !== '*') continue;
      const res = this.startRun(job.jobId, `inbox:${category}`, { requestId, category }, nowMs);
      if (res.ok) started.push(res.run);
    }
    return started;
  }
}
