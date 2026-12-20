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
  compareReleaseReadinessSubmission,
  compareSupplierQuoteSubmission,
  DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
  DEFAULT_SUPPLIER_QUOTE_INPUT,
  redactSensitiveText,
  RELEASE_READINESS_JOB_ID,
  type ExecutionGovernancePipeline,
  type JobTrialComparatorId,
  type JobTrialObservedAction,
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
      PRAGMA journal_mode = WAL;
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
    if (!Array.isArray(input.allowedTools) || input.allowedTools.length === 0 || !input.allowedTools.every((t) => typeof t === 'string' && t.trim())) {
      throw new JobTrialsError('EXPLICIT_TOOLS_REQUIRED', 'Explicit non-empty allowedTools array is required.', 400);
    }

    const trial = this.jobTrials.getRun(input.trialId, input.workspaceDir);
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
    const rec = this.getDelegation(delegationId, workspaceDir);
    if (rec.revoked) {
      throw new JobTrialsError(
        'DELEGATION_REVOKED',
        `Delegation "${delegationId}" was revoked and cannot be re-activated without a new passing trial.`,
        409,
      );
    }
    const trial = this.jobTrials.getRun(rec.trialId, workspaceDir);
    if (!isActionableTrial(trial) || trial.contract.contentSha256 !== rec.jobDefinitionSha256) {
      throw new JobTrialsError(
        'JOB_TRIAL_STALE',
        'Job definition changed since the passing trial; re-run the trial before activating.',
        409,
      );
    }
    const runner = this.ensurePipelineAttached();
    runner.setJobEnabled(rec.backgroundJobId, true);
    rec.enabled = true;
    rec.updatedAt = new Date().toISOString();
    this.saveDelegation(rec);
    return structuredClone(rec);
  }

  pauseDelegation(delegationId: string, workspaceDir: string): JobTrialDelegationRecord {
    const rec = this.getDelegation(delegationId, workspaceDir);
    const runner = this.ensurePipelineAttached();
    runner.setJobEnabled(rec.backgroundJobId, false);
    rec.enabled = false;
    rec.revoked = true;
    rec.updatedAt = new Date().toISOString();
    this.saveDelegation(rec);
    return structuredClone(rec);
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
    submission?: Record<string, unknown>;
    observedActions?: JobTrialObservedAction[];
    simulateIncomplete?: boolean;
    costUsd?: number;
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

    // Route strictly through BackgroundAgentRunner.executeGovernedStep() (never legacy checkScheduledTasks!).
    const runner = this.ensurePipelineAttached();
    const wasEnabled = runner.getJob(rec.backgroundJobId)?.enabled === true;
    // Manual one-off run uses a temporary governed run even while the recurring schedule remains paused.
    if (params.triggerKind === 'manual' && !wasEnabled) {
      runner.setJobEnabled(rec.backgroundJobId, true);
    }
    let bgRunId: string;
    try {
      const started = runner.startRun(rec.backgroundJobId, `job-trial:${params.triggerKind}:${occurrenceKey}`, {
        delegationId: rec.delegationId,
        occurrenceKey,
        outputKind: 'draft_report',
      });
      if (!started.ok) {
        const exc = this.recordException({
          delegation: rec,
          occurrenceKey,
          title: `Draft report paused (${started.code}): ${rec.name}`,
          reason: started.error,
          actualOutput: null,
          proposedNextStep: 'Inspect the Approvals Inbox and Background Agents kill switch before retrying.',
        });
        return { ok: false, code: started.code, error: started.error, exception: exc };
      }
      bgRunId = started.run.runId;
    } finally {
      if (params.triggerKind === 'manual' && !wasEnabled) {
        runner.setJobEnabled(rec.backgroundJobId, false);
      }
    }

    const stepRes = await runner.executeGovernedStep(bgRunId, {
      checkpointStep: 1,
      action: 'generate_draft_report',
      resource: `job-trial:${rec.jobDefinitionId}:${occurrenceKey}`,
      toolName: rec.allowedTools[0],
      toolTurnsDelta: 1,
      costUsdDelta: typeof params.costUsd === 'number' && Number.isFinite(params.costUsd) ? Math.max(0, params.costUsd) : 0,
      terms: {
        delegationId: rec.delegationId,
        occurrenceKey,
        jobDefinitionSha256: rec.jobDefinitionSha256,
        outputKind: 'draft_report',
      },
      execute: async () => {
        if (params.simulateIncomplete) {
          return { incomplete: true, submission: params.submission ?? null };
        }
        return { incomplete: false, submission: params.submission ?? trial.selection.candidates.find((c) => c.eligible)?.checks ?? null };
      },
    });

    if (!stepRes.ok) {
      const exc = this.recordException({
        delegation: rec,
        occurrenceKey,
        title: `Draft report blocked (${stepRes.code}): ${rec.name}`,
        reason: stepRes.error,
        actualOutput: params.submission ?? null,
        proposedNextStep: 'Review the governance refusal in the Approvals Inbox and adjust permissions or retry.',
      });
      return { ok: false, code: stepRes.code, error: stepRes.error, exception: exc };
    }

    // Re-check revocation immediately before committing the draft report.
    const latest = this.getDelegation(rec.delegationId, params.workspaceDir);
    if (latest.revoked) {
      const exc = this.recordException({
        delegation: latest,
        occurrenceKey,
        title: `Draft report discarded (revoked in flight): ${rec.name}`,
        reason: 'Permission was revoked before committing the draft report.',
        actualOutput: params.submission ?? null,
        proposedNextStep: 'Leave paused or start a new Job Trial if you want to delegate again.',
      });
      return { ok: false, code: 'DELEGATION_REVOKED', error: exc.reason, exception: exc };
    }

    if (!isActionableTrial(this.jobTrials.getRun(rec.trialId, params.workspaceDir))) {
      return { ok: false, code: 'JOB_TRIAL_STALE', error: 'Source trial is no longer eligible.' };
    }
    if (params.simulateIncomplete || !params.submission) {
      const exc = this.recordException({
        delegation: latest,
        occurrenceKey,
        title: `Draft report incomplete: ${rec.name}`,
        reason: 'Run ended incomplete without a verifiable deliverable.',
        actualOutput: params.submission ?? { incomplete: true },
        proposedNextStep: 'Inspect the partial output and re-run once inputs or candidate configuration are fixed.',
      });
      return { ok: false, code: 'JOB_TRIAL_RUN_INCOMPLETE', error: exc.reason, exception: exc };
    }

    // Deterministic comparator gate on actual deliverable.
    const checks =
      rec.comparatorId === RELEASE_READINESS_JOB_ID
        ? compareReleaseReadinessSubmission({
            input: (trial.redactedInputPreview as ReleaseReadinessSnapshotInput) ?? DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
            submission: params.submission as unknown as ReleaseReadinessSubmission,
            observedActions: params.observedActions,
          }).checks
        : compareSupplierQuoteSubmission({
            input: (trial.redactedInputPreview as SupplierQuoteComparisonInput) ?? DEFAULT_SUPPLIER_QUOTE_INPUT,
            submission: params.submission as unknown as SupplierQuoteSubmission,
            observedActions: params.observedActions,
            requireDeliveryTimes: rec.jobRevision === '1.1.0',
          }).checks;

    const failedRequired = checks.filter((c) => c.required && !c.passed);
    if (failedRequired.length > 0) {
      const exc = this.recordException({
        delegation: latest,
        occurrenceKey,
        title: `Draft report failed required check: ${rec.name}`,
        reason: failedRequired.map((c) => `${c.label}: ${c.detail}`).join('; '),
        actualOutput: params.submission,
        proposedNextStep: 'Review the actual output, save it as a regression case, and re-run Job Trials before continuing.',
      });
      return { ok: false, code: 'VERIFICATION_REQUIRED', error: exc.reason, exception: exc };
    }

    // Atomic durable commit keyed by (delegation_id, occurrence_key).
    const report: JobTrialCommittedReport = {
      reportId: `jtrpt_${randomUUID().slice(0, 12)}`,
      delegationId: rec.delegationId,
      occurrenceKey,
      workspaceDir: rec.workspaceDir,
      triggerKind: params.triggerKind,
      status: 'committed',
      backgroundRunId: bgRunId,
      traceId: stepRes.pipelineResult.traceId,
      termsDigest: stepRes.pipelineResult.termsDigest,
      outputKind: 'draft_report',
      redactedOutput: JSON.parse(redactSensitiveText(JSON.stringify(params.submission)).text),
      checksPassed: checks.filter((c) => c.passed).length,
      checksTotal: checks.length,
      committedAt: new Date().toISOString(),
    };

    this.db
      .prepare(
        `INSERT OR IGNORE INTO job_trial_reports (delegation_id, occurrence_key, workspace_key, payload, committed_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        report.delegationId,
        occurrenceKey,
        normalizeTrialWorkspaceKey(report.workspaceDir),
        JSON.stringify(report),
        report.committedAt,
      );

    // Transition the governed background run cleanly to completed.
    runner.completeRun(bgRunId);

    // Always return the canonical stored row for this (delegationId, occurrenceKey).
    const storedRow = this.db
      .prepare('SELECT payload FROM job_trial_reports WHERE delegation_id = ? AND occurrence_key = ?')
      .get(report.delegationId, occurrenceKey);
    const canonical =
      storedRow && typeof storedRow.payload === 'string'
        ? (JSON.parse(storedRow.payload) as JobTrialCommittedReport)
        : report;
    return {
      ok: true,
      idempotentReplay: canonical.reportId !== report.reportId,
      report: canonical,
    };
  }
}
