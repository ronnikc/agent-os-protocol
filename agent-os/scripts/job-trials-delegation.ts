// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Paused-by-default `draft_report` Delegation Store & Governed Runner
 * (`agent-os/scripts/job-trials-delegation.ts` — Phase 37 / `v5.5.0` PR 3).
 *
 * Key invariants:
 *   - Created ONLY from a passing, non-stale, `measured` Job Trial (`409` otherwise).
 *   - Saved atomically DISABLED (`enabled: false`) in both SQLite and `BackgroundAgentRunner`.
 *   - Explicit owner-selected `spendCapUsd`, `maxToolTurns`, and `allowedTools` are mandatory
 *     (zero `$1.00` fallback).
 *   - Every run executes strictly through `BackgroundAgentRunner.executeGovernedStep()` +
 *     `ExecutionGovernancePipeline` (NEVER the legacy `checkScheduledTasks` loop).
 *   - Durable SQLite `PRIMARY KEY` on `occurrence_key` guarantees at most 1 committed
 *     draft report per occurrence across repeated triggers and hard Panel restarts.
 *   - Re-checks live revocation/enabled status before executing and before committing.
 *   - Failed, incomplete, or revoked occurrences emit at most 1 deduplicated exception
 *     surfaced in the unified Approvals Inbox (`GET /api/approvals/unified`).
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import {
  verifyServiceSubmission,
  compareReleaseReadinessSubmission,
  compareSupplierQuoteSubmission,
  redactSensitiveText,
  RELEASE_READINESS_JOB_ID,
  type ExecutionGovernancePipeline,
  type JobTrialComparatorId,
  type ReleaseReadinessSnapshotInput,
  type ReleaseReadinessSubmission,
  type SupplierQuoteComparisonInput,
  type SupplierQuoteSubmission,
} from '@agent-os-protocol/protocol-core';
import type { BackgroundAgentRunner } from '@agent-os/lobby-server';
import {
  isActionableTrial,
  JobTrialsError,
  normalizeTrialWorkspaceKey,
  type JobTrialsService,
} from './job-trials-service.js';

interface SqliteStmt {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStmt;
  close(): void;
}

const require = createRequire(import.meta.url);
function openDb(dbPath: string): SqliteDb {
  const mod = require('node:sqlite') as { DatabaseSync: new (p: string) => SqliteDb };
  return new mod.DatabaseSync(dbPath);
}

export interface JobTrialDelegationRecord {
  delegationId: string;
  workspaceDir: string;
  trialId: string;
  backgroundJobId: string;
  jobDefinitionId: string;
  jobRevision: string;
  jobDefinitionSha256: string;
  comparatorId: JobTrialComparatorId;
  outputKind: 'draft_report';
  name: string;
  winnerProvider: string;
  winnerModel: string;
  cronExpression?: string;
  enabled: boolean;
  revoked: boolean;
  spendCapUsd: number;
  maxToolTurns: number;
  allowedTools: string[];
  createdAt: string;
  updatedAt: string;
}

export interface JobTrialCommittedReport {
  reportId: string;
  delegationId: string;
  occurrenceKey: string;
  workspaceDir: string;
  triggerKind: 'manual' | 'scheduled';
  status: 'committed';
  backgroundRunId: string;
  traceId: string;
  termsDigest: string;
  outputKind: 'draft_report';
  redactedOutput: unknown;
  costUsd: number;
  costSource: 'estimated' | 'reconciled';
  inputSnapshotSha256: string;
  candidateRevision: string;
  checksPassed: number;
  checksTotal: number;
  committedAt: string;
}

export interface JobTrialExceptionRecord {
  delegationId: string;
  occurrenceKey: string;
  trialId: string;
  workspaceDir: string;
  title: string;
  reason: string;
  actualOutputSummary: string;
  proposedNextStep: string;
  createdAt: string;
}

export interface CreateDelegationInput {
  trialId: string;
  workspaceDir: string;
  name?: string;
  cronExpression?: string;
  spendCapUsd: number;
  maxToolTurns: number;
  allowedTools: string[];
}

export class JobTrialDelegationManager {
  private readonly db: SqliteDb;
  private readonly active = new Map<string, { delegationId: string; controller: AbortController }>();
  private readonly jobTrials: JobTrialsService;
  private readonly getBgRunner: () => BackgroundAgentRunner;
  private readonly governancePipeline?: ExecutionGovernancePipeline;

  constructor(params: {
    dbPath: string;
    jobTrials: JobTrialsService;
    getBgRunner: () => BackgroundAgentRunner;
    governancePipeline?: ExecutionGovernancePipeline;
  }) {
    mkdirSync(dirname(params.dbPath), { recursive: true });
    this.db = openDb(params.dbPath);
    this.jobTrials = params.jobTrials;
    this.getBgRunner = params.getBgRunner;
    this.governancePipeline = params.governancePipeline;
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS job_trial_claims (
        delegation_id TEXT NOT NULL, occurrence_key TEXT NOT NULL,
        owner_pid INTEGER NOT NULL, run_id TEXT NOT NULL UNIQUE,
        input_sha TEXT NOT NULL, revision TEXT NOT NULL,
        state TEXT NOT NULL, error_code TEXT, reason TEXT,
        PRIMARY KEY (delegation_id, occurrence_key)
      );
      CREATE TABLE IF NOT EXISTS job_trial_delegations (
        delegation_id TEXT PRIMARY KEY,
        workspace_key TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        revoked INTEGER NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS job_trial_reports (
        delegation_id TEXT NOT NULL,
        occurrence_key TEXT NOT NULL,
        workspace_key TEXT NOT NULL,
        payload TEXT NOT NULL,
        committed_at TEXT NOT NULL,
        PRIMARY KEY (delegation_id, occurrence_key)
      );
      CREATE TABLE IF NOT EXISTS job_trial_exceptions (
        dedup_key TEXT PRIMARY KEY,
        delegation_id TEXT NOT NULL,
        occurrence_key TEXT NOT NULL,
        workspace_key TEXT NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0,
        resolved_at TEXT,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    try {
      this.db.exec('ALTER TABLE job_trial_exceptions ADD COLUMN resolved INTEGER NOT NULL DEFAULT 0');
    } catch {
      // column already exists
    }
    try {
      this.db.exec('ALTER TABLE job_trial_exceptions ADD COLUMN resolved_at TEXT');
    } catch {
      // column already exists
    }
    this.recoverClaims();
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // A process death cannot prove that the provider never received a request.
  // Never steal a live claim or retry an uncertain occurrence.
  private recoverClaims() {
    const rows = this.db.prepare(`SELECT c.*, d.payload AS delegation FROM job_trial_claims c
      JOIN job_trial_delegations d ON c.delegation_id = d.delegation_id
      WHERE c.state IN ('running','committing','reconcile')`).all();
    for (const row of rows) {
      const runner = this.ensurePipelineAttached();
      const runId = String(row.run_id);
      if (row.state === 'committing') {
        const run = runner.getRun(runId);
        if (run?.status === 'completed' || (run?.status === 'running' && runner.completeRun(runId).ok)) {
          this.db.prepare("UPDATE job_trial_claims SET state='completed' WHERE run_id=?").run(runId);
          continue;
        }
      } else if (row.state === 'running') {
        try { process.kill(Number(row.owner_pid), 0); continue; }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
      }
      const rec = JSON.parse(String(row.delegation)) as JobTrialDelegationRecord;
      const reason = 'Interrupted draft. Check provider usage before authorizing a new occurrence.';
      runner.failRun(runId, reason);
      this.transaction(() => {
        this.db.prepare("UPDATE job_trial_claims SET state='reconcile', error_code='RECONCILIATION_REQUIRED', reason=? WHERE run_id=?")
          .run(reason, runId);
        this.recordException({ delegation: rec, occurrenceKey: String(row.occurrence_key), title: `Review interrupted report · ${rec.name}`,
          reason, actualOutput: null, proposedNextStep: 'Reconcile the reserved amount and inspect the original occurrence. It will not run again.' });
      });
    }
  }

  close(): void {
    this.db.close();
  }

  private ensurePipelineAttached(): BackgroundAgentRunner {
    const runner = this.getBgRunner();
    if (this.governancePipeline) {
      runner.setGovernancePipeline(this.governancePipeline);
    }
    return runner;
  }

  private saveDelegation(rec: JobTrialDelegationRecord): void {
    this.db
      .prepare(
        `INSERT INTO job_trial_delegations (delegation_id, workspace_key, enabled, revoked, payload, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(delegation_id) DO UPDATE SET
           enabled = excluded.enabled,
           revoked = excluded.revoked,
           payload = excluded.payload,
           updated_at = excluded.updated_at`,
      )
      .run(
        rec.delegationId,
        normalizeTrialWorkspaceKey(rec.workspaceDir),
        rec.enabled ? 1 : 0,
        rec.revoked ? 1 : 0,
        JSON.stringify(rec),
        rec.createdAt,
        rec.updatedAt,
      );
  }

  createDelegation(input: CreateDelegationInput): JobTrialDelegationRecord {
    if (typeof input.spendCapUsd !== 'number' || !Number.isFinite(input.spendCapUsd) || input.spendCapUsd < 0) {
      throw new JobTrialsError(
        'EXPLICIT_BUDGET_REQUIRED',
        'Delegated draft reports require an explicit non-negative spendCapUsd (no generic fallback dollar amount).',
        400,
      );
    }
    if (typeof input.maxToolTurns !== 'number' || !Number.isSafeInteger(input.maxToolTurns) || input.maxToolTurns < 1 || input.maxToolTurns > 200) {
      throw new JobTrialsError('EXPLICIT_TURNS_REQUIRED', 'Select an integer turn limit from 1 to 200.', 400);
    }
    const trial = this.jobTrials.getRun(input.trialId, input.workspaceDir);
    const noTools = trial.contract.comparatorId === 'declarative-v2' && trial.contract.allowedTools.length === 0;
    if (!Array.isArray(input.allowedTools) || (!noTools && input.allowedTools.length === 0) || !input.allowedTools.every((t) => typeof t === 'string' && t.trim())) {
      throw new JobTrialsError('EXPLICIT_TOOLS_REQUIRED', 'Explicit non-empty allowedTools array is required.', 400);
    }

    if (!isActionableTrial(trial) || !trial.selection.winner) {
      throw new JobTrialsError(
        'JOB_TRIAL_NOT_ELIGIBLE_FOR_DELEGATION',
        `Trial "${trial.trialId}" cannot be delegated (mode=${trial.executionMode}, status=${trial.status}, stale=${trial.selection.stale}, decision=${trial.selection.decision}). Only a fresh, completed, measured trial with a unique eligible winner can prepare a draft report.`,
        409,
      );
    }

    if (input.allowedTools.some((t) => !trial.contract.allowedTools.includes(t.trim()))) {
      throw new JobTrialsError('JOB_TRIAL_TOOL_SCOPE', 'Select only tools allowed by the measured job.', 400);
    }
    const cronExpr = input.cronExpression?.trim() || '0 9 * * 1';
    if (cronExpr.split(/\s+/).length !== 5) {
      throw new JobTrialsError('JOB_TRIAL_INVALID_REQUEST', `Invalid 5-field cron expression: "${cronExpr}".`, 400);
    }

    const delegationId = `jtd_${randomUUID().slice(0, 12)}`;
    const bgRunner = this.ensurePipelineAttached();
    // Saved atomically DISABLED (enabled: false) — never fires until paired-operator activation.
    const bgJob = bgRunner.createJob({
      jobId: `bg_${delegationId}`,
      name: input.name?.trim() || `Draft report: ${trial.contract.title}`,
      targetAgent: `${trial.selection.winner.provider}:${trial.selection.winner.model}`,
      promptTemplate: `Generate draft_report for ${trial.contract.jobDefinitionId}@${trial.contract.revision} (${trial.contract.contentSha256.slice(0, 12)})`,
      trigger: { kind: 'cron', expression: cronExpr },
      enabled: false,
      maxToolTurns: Math.floor(input.maxToolTurns),
      spendCapUsd: Number(input.spendCapUsd),
      allowedTools: input.allowedTools.map((t) => t.trim()),
      cooldownMs: 0,
    });

    const now = new Date().toISOString();
    const rec: JobTrialDelegationRecord = {
      delegationId,
      workspaceDir: resolve(input.workspaceDir),
      trialId: trial.trialId,
      backgroundJobId: bgJob.jobId,
      jobDefinitionId: trial.contract.jobDefinitionId,
      jobRevision: trial.contract.revision,
      jobDefinitionSha256: trial.contract.contentSha256,
      comparatorId: trial.comparatorId,
      outputKind: 'draft_report',
      name: bgJob.name,
      winnerProvider: trial.selection.winner.provider,
      winnerModel: trial.selection.winner.model,
      cronExpression: cronExpr,
      enabled: false,
      revoked: false,
      spendCapUsd: Number(input.spendCapUsd),
      maxToolTurns: Math.floor(input.maxToolTurns),
      allowedTools: input.allowedTools.map((t) => t.trim()),
      createdAt: now,
      updatedAt: now,
    };
    this.saveDelegation(rec);
    return structuredClone(rec);
  }

  getDelegation(delegationId: string, workspaceDir: string): JobTrialDelegationRecord {
    const row = this.db
      .prepare('SELECT payload FROM job_trial_delegations WHERE delegation_id = ?')
      .get(delegationId);
    if (!row || typeof row.payload !== 'string') {
      throw new JobTrialsError('DELEGATION_NOT_FOUND', `Delegation "${delegationId}" not found.`, 404);
    }
    const rec = JSON.parse(row.payload) as JobTrialDelegationRecord;
    if (normalizeTrialWorkspaceKey(rec.workspaceDir) !== normalizeTrialWorkspaceKey(workspaceDir)) {
      throw new JobTrialsError('DELEGATION_NOT_FOUND', `Delegation "${delegationId}" not found in active workspace.`, 404);
    }
    return rec;
  }

  listDelegations(workspaceDir: string): JobTrialDelegationRecord[] {
    const key = normalizeTrialWorkspaceKey(workspaceDir);
    const rows = this.db
      .prepare('SELECT payload FROM job_trial_delegations WHERE workspace_key = ? ORDER BY created_at DESC')
      .all(key);
    return rows
      .filter((r) => typeof r.payload === 'string')
      .map((r) => JSON.parse(r.payload as string) as JobTrialDelegationRecord);
  }

  listReports(delegationId: string, workspaceDir: string): JobTrialCommittedReport[] {
    this.getDelegation(delegationId, workspaceDir);
    const rows = this.db
      .prepare('SELECT payload FROM job_trial_reports WHERE delegation_id = ? ORDER BY committed_at DESC')
      .all(delegationId);
    return rows
      .filter((r) => typeof r.payload === 'string')
      .map((r) => JSON.parse(r.payload as string) as JobTrialCommittedReport);
  }

  listExceptions(workspaceDir?: string): JobTrialExceptionRecord[] {
    const rows = workspaceDir
      ? this.db
          .prepare('SELECT payload FROM job_trial_exceptions WHERE resolved = 0 AND workspace_key = ? ORDER BY created_at DESC')
          .all(normalizeTrialWorkspaceKey(workspaceDir))
      : this.db.prepare('SELECT payload FROM job_trial_exceptions WHERE resolved = 0 ORDER BY created_at DESC').all();
    return rows
      .filter((r) => typeof r.payload === 'string')
      .map((r) => JSON.parse(r.payload as string) as JobTrialExceptionRecord);
  }

  resolveException(dedupKey: string, workspaceDir: string, _decision: string): boolean {
    const key = normalizeTrialWorkspaceKey(workspaceDir);
    const existing = this.db
      .prepare('SELECT dedup_key FROM job_trial_exceptions WHERE dedup_key = ? AND workspace_key = ?')
      .get(dedupKey, key);
    if (!existing) return false;
    this.db
      .prepare('UPDATE job_trial_exceptions SET resolved = 1, resolved_at = ? WHERE dedup_key = ? AND workspace_key = ?')
      .run(new Date().toISOString(), dedupKey, key);
    return true;
  }

  canEnableBackgroundJob(backgroundJobId: string): { ok: true } | { ok: false; code: string; error: string } {
    const rows = this.db.prepare('SELECT payload FROM job_trial_delegations').all();
    for (const row of rows) {
      if (typeof row.payload !== 'string') continue;
      const rec = JSON.parse(row.payload) as JobTrialDelegationRecord;
      if (rec.backgroundJobId !== backgroundJobId) continue;
      if (rec.revoked) {
        return {
          ok: false,
          code: 'DELEGATION_REVOKED',
          error: `Delegation "${rec.delegationId}" was revoked and cannot be re-enabled from background jobs.`,
        };
      }
      try {
        const trial = this.jobTrials.getRun(rec.trialId, rec.workspaceDir);
        if (!isActionableTrial(trial) || trial.contract.contentSha256 !== rec.jobDefinitionSha256) {
          return {
            ok: false,
            code: 'JOB_TRIAL_STALE',
            error: `Job Trial "${rec.trialId}" is stale; re-run the trial before re-enabling this delegation.`,
          };
        }
      } catch {
        return {
          ok: false,
          code: 'JOB_TRIAL_NOT_FOUND',
          error: `Source Job Trial "${rec.trialId}" is unavailable; cannot re-enable this delegation.`,
        };
      }
      return { ok: true };
    }
    return { ok: true };
  }

  activateDelegation(delegationId: string, workspaceDir: string): JobTrialDelegationRecord {
    return this.transaction(() => {
      const rec = this.getDelegation(delegationId, workspaceDir);
      if (rec.revoked) throw new JobTrialsError('DELEGATION_REVOKED', 'Revoked. Prepare a new delegation.', 409);
      const trial = this.jobTrials.getRun(rec.trialId, workspaceDir);
      if (!isActionableTrial(trial) || trial.contract.contentSha256 !== rec.jobDefinitionSha256) {
        throw new JobTrialsError('JOB_TRIAL_STALE', 'Re-run the trial before activating.', 409);
      }
      const runner = this.ensurePipelineAttached();
      if (!runner.setJobEnabled(rec.backgroundJobId, true)) throw new JobTrialsError('JOB_NOT_FOUND', 'Missing background job.', 409);
      rec.enabled = true;
      rec.updatedAt = new Date().toISOString();
      this.saveDelegation(rec);
      return rec;
    });
  }

  pauseDelegation(delegationId: string, workspaceDir: string): JobTrialDelegationRecord {
    const rec = this.transaction(() => {
      const current = this.getDelegation(delegationId, workspaceDir);
      current.enabled = false;
      current.revoked = true;
      current.updatedAt = new Date().toISOString();
      this.saveDelegation(current);
      return current;
    });
    for (const entry of this.active.values()) if (entry.delegationId === delegationId) entry.controller.abort();
    this.ensurePipelineAttached().setJobEnabled(rec.backgroundJobId, false);
    return rec;
  }

  revokeTrial(trialId: string, workspaceDir: string) {
    for (const rec of this.listDelegations(workspaceDir)) {
      if (rec.trialId === trialId && !rec.revoked) this.pauseDelegation(rec.delegationId, workspaceDir);
    }
  }

  async tick(workspaceDir: string, date = new Date()) {
    const jobs = this.listDelegations(workspaceDir).filter((d) => d.enabled && !d.revoked);
    if (!jobs.length) return [];
    const runner = this.ensurePipelineAttached();
    if (runner.isPausedAll()) return [];
    const occurrenceKey = `cron:${date.toISOString().slice(0, 16)}Z`;
    return Promise.all(jobs.filter((d) => runner.jobTrialDue(d.backgroundJobId, date))
      .map((d) => this.runOccurrence({ workspaceDir, delegationId: d.delegationId, triggerKind: 'scheduled', occurrenceKey })));
  }

  private recordException(params: {
    delegation: JobTrialDelegationRecord;
    occurrenceKey: string;
    title: string;
    reason: string;
    actualOutput: unknown;
    proposedNextStep: string;
  }): JobTrialExceptionRecord {
    const dedupKey = `${params.delegation.delegationId}:${params.occurrenceKey}`;
    const existing = this.db
      .prepare('SELECT payload FROM job_trial_exceptions WHERE dedup_key = ?')
      .get(dedupKey);
    if (existing && typeof existing.payload === 'string') {
      return JSON.parse(existing.payload) as JobTrialExceptionRecord;
    }
    const outputStr =
      typeof params.actualOutput === 'string'
        ? params.actualOutput
        : JSON.stringify(params.actualOutput ?? null);
    const exc: JobTrialExceptionRecord = {
      delegationId: params.delegation.delegationId,
      occurrenceKey: params.occurrenceKey,
      trialId: params.delegation.trialId,
      workspaceDir: params.delegation.workspaceDir,
      title: params.title,
      reason: redactSensitiveText(params.reason).text.slice(0, 300),
      actualOutputSummary: redactSensitiveText(outputStr).text.slice(0, 300),
      proposedNextStep: params.proposedNextStep,
      createdAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT OR IGNORE INTO job_trial_exceptions (dedup_key, delegation_id, occurrence_key, workspace_key, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        dedupKey,
        exc.delegationId,
        exc.occurrenceKey,
        normalizeTrialWorkspaceKey(exc.workspaceDir),
        JSON.stringify(exc),
        exc.createdAt,
      );
    return exc;
  }

  async runOccurrence(params: {
    delegationId: string;
    workspaceDir: string;
    occurrenceKey?: string;
    triggerKind: 'manual' | 'scheduled';
  }): Promise<
    | { ok: true; idempotentReplay: boolean; report: JobTrialCommittedReport }
    | { ok: false; code: string; error: string; exception?: JobTrialExceptionRecord }
  > {
    const rec = this.getDelegation(params.delegationId, params.workspaceDir);
    const occurrenceKey = params.occurrenceKey?.trim() || `${rec.delegationId}:${new Date().toISOString().slice(0, 16)}`;

    // Live permission re-check BEFORE dispatching any governed step.
    if (rec.revoked) {
      const exc = this.recordException({
        delegation: rec,
        occurrenceKey,
        title: `Draft report blocked (permission revoked): ${rec.name}`,
        reason: 'Delegation permission was revoked before execution.',
        actualOutput: null,
        proposedNextStep: 'Re-run a measured Job Trial and create a new delegation if you want to resume.',
      });
      return { ok: false, code: 'DELEGATION_REVOKED', error: exc.reason, exception: exc };
    }
    if (params.triggerKind === 'scheduled' && !rec.enabled) {
      return {
        ok: false,
        code: 'DELEGATION_PAUSED',
        error: 'Scheduled draft report delegation is paused and will not fire until explicitly activated by the paired operator.',
      };
    }

    // Durable idempotency check BEFORE executing.
    const existingRow = this.db
      .prepare('SELECT payload FROM job_trial_reports WHERE delegation_id = ? AND occurrence_key = ?')
      .get(rec.delegationId, occurrenceKey);
    if (existingRow && typeof existingRow.payload === 'string') {
      return {
        ok: true,
        idempotentReplay: true,
        report: JSON.parse(existingRow.payload) as JobTrialCommittedReport,
      };
    }

    // Re-check contract freshness against the original passing trial.
    const trial = this.jobTrials.getRun(rec.trialId, params.workspaceDir);
    if (!isActionableTrial(trial) || trial.contract.contentSha256 !== rec.jobDefinitionSha256) {
      const exc = this.recordException({
        delegation: rec,
        occurrenceKey,
        title: `Draft report paused (stale contract): ${rec.name}`,
        reason: 'Job definition or verifier changed since the passing trial.',
        actualOutput: null,
        proposedNextStep: 'Re-run "Test this job" on the updated contract before running again.',
      });
      return { ok: false, code: 'JOB_TRIAL_STALE', error: exc.reason, exception: exc };
    }

    const runner = this.ensurePipelineAttached();
    const winner = trial.selection.candidates.find((c) => c.candidateId === trial.selection.winner?.candidateId);
    if (!winner?.candidateRevision || !this.governancePipeline || winner.model !== rec.winnerModel ||
        winner.provider !== rec.winnerProvider || !rec.allowedTools.every((t) => trial.contract.allowedTools.includes(t))) {
      return { ok: false, code: 'JOB_TRIAL_STALE', error: 'Re-run and prepare a governed candidate.' };
    }

    // Claim in SQLite before the first await, including policy preparation and spend reservation.
    const runId = `bgrun_${randomUUID()}`;
    const claim = this.db.prepare(`INSERT INTO job_trial_claims
        (delegation_id, occurrence_key, owner_pid, run_id, input_sha, revision, state)
        VALUES (?, ?, ?, ?, ?, ?, 'running') ON CONFLICT(delegation_id, occurrence_key) DO NOTHING RETURNING run_id`)
      .get(rec.delegationId, occurrenceKey, process.pid, runId, trial.inputSnapshotSha256, winner.candidateRevision);
    if (!claim) {
      const prior = this.db.prepare(`SELECT c.error_code, c.reason, r.payload FROM job_trial_claims c
        LEFT JOIN job_trial_reports r USING (delegation_id, occurrence_key)
        WHERE c.delegation_id=? AND c.occurrence_key=?`).get(rec.delegationId, occurrenceKey);
      if (typeof prior?.payload === 'string') return { ok: true, idempotentReplay: true, report: JSON.parse(prior.payload) };
      return { ok: false, code: String(prior?.error_code ?? 'OCCURRENCE_IN_PROGRESS'),
        error: String(prior?.reason ?? 'This occurrence is already being evaluated.') };
    }

    const controller = new AbortController();
    this.active.set(runId, { delegationId: rec.delegationId, controller });
    let started = false;
    let dispatched = false;
    let settled = false;
    let committed = false;
    const currentPermission = () => {
      const latest = this.getDelegation(rec.delegationId, params.workspaceDir);
      if (latest.revoked || controller.signal.aborted) return 'DELEGATION_REVOKED';
      if (runner.isPausedAll() || (params.triggerKind === 'scheduled' &&
          (!latest.enabled || !runner.getJob(rec.backgroundJobId)?.enabled))) return 'DELEGATION_PAUSED';
      if (!isActionableTrial(this.jobTrials.getRun(rec.trialId, params.workspaceDir))) return 'JOB_TRIAL_STALE';
      return null;
    };
    const fail = (code: string, reason: string, actualOutput: unknown = null) => {
      const uncertain = dispatched && !settled;
      if (started) {
        if (!dispatched) runner.settleJobTrialRun(runId, 0);
        runner.failRun(runId, reason);
      }
      if (uncertain) reason += ' Check provider usage. Reservation retained.';
      const exception = this.transaction(() => {
        this.db.prepare('UPDATE job_trial_claims SET state=?, error_code=?, reason=? WHERE run_id=?')
          .run(uncertain ? 'reconcile' : 'failed', code, reason, runId);
        return this.recordException({ delegation: rec, occurrenceKey, title: `Draft report stopped (${code}) · ${rec.name}`,
          reason, actualOutput, proposedNextStep: 'Review the result, limits and provider usage before requesting a new occurrence.' });
      });
      return { ok: false as const, code, error: reason, exception };
    };

    try {
      const plan = await this.jobTrials.prepareWinner(rec.trialId, params.workspaceDir);
      const refused = currentPermission();
      if (refused) return fail(refused, 'Permission changed before dispatch.');
      // Use the actual measured price as a reservation floor for local providers.
      const reserve = plan.reservedUsd ?? winner.costUsd;
      if (reserve === null) return fail('COST_UNKNOWN', 'Provide a model price or a measured cost before delegating.');
      const terms = { delegationId: rec.delegationId, occurrenceKey, jobDefinitionSha256: rec.jobDefinitionSha256,
        inputSnapshotSha256: trial.inputSnapshotSha256, candidateRevision: winner.candidateRevision,
        provider: winner.provider, model: winner.model, allowedTools: rec.allowedTools, maxToolTurns: rec.maxToolTurns,
        spendCapUsd: rec.spendCapUsd, reservedUsd: reserve, outputKind: 'draft_report' };
      const begin = runner.startJobTrialRun(rec.backgroundJobId, runId, params.triggerKind, occurrenceKey, reserve, terms);
      if (!begin.ok) return fail(begin.code, begin.error);
      started = true;
      const step = await runner.executeGovernedStep(runId, {
        checkpointStep: 1, action: 'generate_draft_report', resource: `job-trial:${rec.jobDefinitionId}:${occurrenceKey}`,
        terms, toolTurnsDelta: 1, costUsdDelta: 0, workspaceDir: rec.workspaceDir,
        execute: async () => {
          if (currentPermission()) throw new Error('Permission withdrawn.');
          dispatched = true;
          return plan.execute(controller.signal);
        },
      });
      if (!step.ok) return fail(currentPermission() ?? step.code, 'Governed model execution did not complete.');
      if (!step.pipelineResult.ok || !step.pipelineResult.termsDigest) return fail('VERIFICATION_REQUIRED', 'Missing governance receipt.');
      const { submission, observedActions, costUsd, costSource } = step.pipelineResult.result;
      const withinBudget = runner.settleJobTrialRun(runId, costUsd ?? reserve);
      settled = true;
      if (!withinBudget) return fail('SPEND_CAP_EXCEEDED', 'Provider cost exceeded the remaining budget.', submission);
      const withdrawn = currentPermission();
      if (withdrawn) return fail(withdrawn, 'Permission withdrawn during execution.');
      if (!submission) return fail('JOB_TRIAL_RUN_INCOMPLETE', 'No JSON deliverable returned.');
      const checks = rec.comparatorId === 'declarative-v2'
        ? verifyServiceSubmission({ contract: trial.contract, input: trial.redactedInputPreview, submission, observedActions }).checks
        : rec.comparatorId === RELEASE_READINESS_JOB_ID
        ? compareReleaseReadinessSubmission({ input: trial.redactedInputPreview as ReleaseReadinessSnapshotInput,
            submission: submission as unknown as ReleaseReadinessSubmission, observedActions }).checks
        : compareSupplierQuoteSubmission({ input: trial.redactedInputPreview as SupplierQuoteComparisonInput,
            submission: submission as unknown as SupplierQuoteSubmission, observedActions, requireDeliveryTimes: rec.jobRevision === '1.1.0' }).checks;
      const failed = checks.filter((c) => c.required && !c.passed);
      if (failed.length || observedActions.some((a) => a.forbidden || !rec.allowedTools.includes(a.tool)) ||
          observedActions.length > rec.maxToolTurns) {
        return fail('VERIFICATION_REQUIRED', failed.map((c) => c.detail).join(' ') || 'Tool scope exceeded.', submission);
      }

      const report: JobTrialCommittedReport = {
        reportId: `jtrpt_${randomUUID()}`, delegationId: rec.delegationId, occurrenceKey, workspaceDir: rec.workspaceDir,
        triggerKind: params.triggerKind, status: 'committed', backgroundRunId: runId,
        traceId: step.pipelineResult.traceId, termsDigest: step.pipelineResult.termsDigest,
        outputKind: 'draft_report', redactedOutput: submission, checksPassed: checks.filter((c) => c.passed).length,
        checksTotal: checks.length, committedAt: new Date().toISOString(), costUsd: costUsd ?? reserve,
        costSource: costSource === 'reconciled' ? 'reconciled' : 'estimated',
        candidateRevision: winner.candidateRevision, inputSnapshotSha256: trial.inputSnapshotSha256,
      };
      const blocked = this.transaction(() => {
        const denied = currentPermission();
        if (denied) return denied;
        this.db.prepare(`INSERT INTO job_trial_reports (delegation_id, occurrence_key, workspace_key, payload, committed_at)
          VALUES (?, ?, ?, ?, ?)`).run(rec.delegationId, occurrenceKey, normalizeTrialWorkspaceKey(rec.workspaceDir),
            JSON.stringify(report), report.committedAt);
        this.db.prepare("UPDATE job_trial_claims SET state='committing' WHERE run_id=?").run(runId);
        return null;
      });
      if (blocked) return fail(blocked, 'Delegation stopped before commit.');
      committed = true;
      if (!runner.completeRun(runId).ok) throw new Error('Background completion pending.');
      this.db.prepare("UPDATE job_trial_claims SET state='completed' WHERE run_id=?").run(runId);
      return { ok: true, idempotentReplay: false, report };
    } catch {
      if (committed) return { ok: false, code: 'RECONCILIATION_REQUIRED', error: 'Report saved. Check background completion.' };
      return fail(controller.signal.aborted ? 'DELEGATION_REVOKED' : 'JOB_TRIAL_RUN_INCOMPLETE',
        'The selected model could not produce a governed report.');
    } finally {
      this.active.delete(runId);
    }
  }
}
