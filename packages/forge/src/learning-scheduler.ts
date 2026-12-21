// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Opt-in continuous improvement policy & durable batch claim store
 * (`@agent-os/forge`, Phase 37 — Sprint 37.6.4 / AO-37F / 8A).
 *
 * - Default policy is `mode: 'off'` — zero jobs are ever scheduled unless the owner explicitly
 *   enables `review_only`, `scheduled_prepare`, or `authorized_local_training`.
 * - Policy updates require optimistic concurrency (`expectedRevision`); stale writes fail with
 *   `FORGE_POLICY_REVISION_CONFLICT` (409).
 * - Batch creation enforces idempotency (`idempotencyKey` + canonical intent hash) and one durable
 *   claim per `(workspaceDir, snapshotDigest, baseModel, recipe, policyRevision)`.
 * - Suspends safely with an explicit `stopReason` on battery power, interactive activity, low
 *   disk, or withdrawn consent — never launching a worker, falling back to a remote/paid model,
 *   or auto-promoting a candidate.
 * - `highWaterMark` advances only when a batch manifest is committed.
 */

import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadVerifiedForgeDataset } from './dataset-store.js';
import type { ForgePermissionStore } from './permissions-and-lineage.js';
import { ForgeError } from './forge-errors.js';
import { atomicWriteFile, canonicalJson, sha256Hex, workspacesEqual } from './forge-paths.js';

export const FORGE_LEARNING_POLICY_DISABLED_CODE = 'FORGE_LEARNING_POLICY_DISABLED' as const;
export const FORGE_POLICY_REVISION_CONFLICT_CODE = 'FORGE_POLICY_REVISION_CONFLICT' as const;
export const FORGE_BATCH_INTENT_CONFLICT_CODE = 'FORGE_BATCH_INTENT_CONFLICT' as const;
export const FORGE_BATCH_NOT_FOUND_CODE = 'FORGE_BATCH_NOT_FOUND' as const;
export const FORGE_LEARNING_SCHEDULER_SCHEMA = 'agent-os.forge.learning-scheduler.v1' as const;

export type ForgeLearningPolicyMode =
  | 'off'
  | 'review_only'
  | 'scheduled_prepare'
  | 'authorized_local_training';

export type ForgeLearningBatchStage =
  | 'pending'
  | 'preparing'
  | 'training'
  | 'evaluating'
  | 'awaiting_review'
  | 'stopped'
  | 'rejected'
  | 'completed';

export interface ForgeLearningPolicy {
  workspaceDir: string;
  mode: ForgeLearningPolicyMode;
  revision: number;
  minNewEligibleExamples: number;
  idleMinutesRequired: number;
  requireAcPower: boolean;
  minFreeDiskMb: number;
  maxMemoryMb: number;
  maxDailyRuns: number;
  maxRunMinutes?: number;
  updatedAt: string;
  /** Explicit cadence for local preparation. An older policy never opts in by migration. */
  prepareEveryMinutes?: number;
  nextPreparationAt?: string;
}

export interface ForgeLearningPolicyUpdate {
  mode?: ForgeLearningPolicyMode;
  prepareEveryMinutes?: number;
  minNewEligibleExamples?: number;
  idleMinutesRequired?: number;
  requireAcPower?: boolean;
  minFreeDiskMb?: number;
  maxMemoryMb?: number;
  maxDailyRuns?: number;
  maxRunMinutes?: number;
}

export interface ForgeLearningBatch {
  batchId: string;
  workspaceDir: string;
  idempotencyKey: string;
  intentHash: string;
  claimKey: string;
  stage: ForgeLearningBatchStage;
  policyMode: ForgeLearningPolicyMode;
  policyRevision: number;
  snapshotDigest: string;
  datasetId?: string;
  baseModel: string;
  recipe: string;
  eligibleDelta: number;
  excludedCount: number;
  workerLaunched: boolean;
  stopReason?: string;
  highWaterMark?: string;
  evalReportId?: string;
  preparedGrantId?: string;
  trainingRunId?: string;
  runStartedAt?: string;
  supervisorPid?: number;
  promotedGenerationId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateLearningBatchInput {
  workspaceDir: string;
  idempotencyKey: string;
  snapshotDigest: string;
  baseModel: string;
  recipe: string;
  eligibleDelta: number;
  excludedCount?: number;
  /** Only a verified committed dataset may advance the cursor. */
  datasetId?: string;
  expectedPolicyRevision?: number;
  onBattery?: boolean;
  interactiveActive?: boolean;
  freeDiskMb?: number;
  grantActive?: boolean;
}

interface SchedulerState {
  schema: typeof FORGE_LEARNING_SCHEDULER_SCHEMA;
  policies: Record<string, ForgeLearningPolicy>;
  batches: ForgeLearningBatch[];
  highWaterMarks: Record<string, string>;
  preparedRows?: Record<string, string[]>;
}

const VALID_MODES = new Set<ForgeLearningPolicyMode>([
  'off',
  'review_only',
  'scheduled_prepare',
  'authorized_local_training',
]);

function normalizeWsKey(workspaceDir: string): string {
  const abs = resolve(workspaceDir);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function defaultPolicy(workspaceDir: string): ForgeLearningPolicy {
  return {
    workspaceDir: resolve(workspaceDir),
    mode: 'off',
    revision: 0,
    minNewEligibleExamples: 10,
    idleMinutesRequired: 15,
    requireAcPower: true,
    minFreeDiskMb: 4096,
    maxMemoryMb: 32768,
    maxDailyRuns: 1,
    updatedAt: new Date(0).toISOString(),
  };
}

function clampInt(val: unknown, fallback: number, min: number, max: number, label: string): number {
  if (val === undefined) return fallback;
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < min || val > max) {
    throw new ForgeError('FORGE_INVALID_REQUEST', `${label} must be an integer between ${min} and ${max}.`, 400);
  }
  return val;
}

export class ForgeLearningSchedulerStore {
  private readonly statePath: string;
  private state: SchedulerState;

  constructor(statePath: string) {
    this.statePath = resolve(statePath);
    this.state = this.load();
  }

  private load(): SchedulerState {
    if (!existsSync(this.statePath)) {
      return { schema: FORGE_LEARNING_SCHEDULER_SCHEMA, policies: {}, batches: [], highWaterMarks: {} };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<SchedulerState>;
      const dictionary = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
      if (parsed.schema !== FORGE_LEARNING_SCHEDULER_SCHEMA || !parsed.policies || !dictionary(parsed.policies) ||
          !Array.isArray(parsed.batches) || !dictionary(parsed.highWaterMarks) ||
          !Object.values(parsed.policies).every(p => VALID_MODES.has(p.mode) && Number.isSafeInteger(p.revision)) ||
          !parsed.batches.every(b => typeof b.batchId === 'string' && typeof b.workspaceDir === 'string' &&
            typeof b.intentHash === 'string' && typeof b.idempotencyKey === 'string')) {
        throw new Error('Invalid scheduler state');
      }
      return parsed as SchedulerState;
    } catch {
      throw new ForgeError('FORGE_SCHEDULER_STATE_INVALID', 'Learning state is unreadable. Restore it before retrying.', 503);
    }
  }

  /** Hold the file claim across reload, revision/intent checks and atomic replacement. */
  private mutate<T>(fn: () => T): T {
    mkdirSync(dirname(this.statePath), { recursive: true, mode: 0o700 });
    // Kernel-managed lock for the JSON read/modify/write. Unlike a sentinel
    // file it is automatically released if the Panel exits mid-transaction.
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
      DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void };
    };
    const guard = new DatabaseSync(this.statePath + '.guard.sqlite');
    try {
      try { guard.exec('BEGIN IMMEDIATE'); }
      catch (err) {
        if (!/busy|locked/i.test(String(err))) throw err;
        throw new ForgeError('FORGE_SCHEDULER_BUSY', 'Learning state is locked. Retry after the current update.', 409);
      }
      this.state = this.load();
      return fn();
    } finally {
      guard.close();
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.statePath), { recursive: true, mode: 0o700 });
    atomicWriteFile(this.statePath, `${JSON.stringify(this.state, null, 2)}\n`);
  }

  getPolicy(workspaceDir: string): ForgeLearningPolicy {
    this.state = this.load();
    const key = normalizeWsKey(workspaceDir);
    const stored = this.state.policies[key];
    return structuredClone(stored ?? defaultPolicy(workspaceDir));
  }

  getHighWaterMark(workspaceDir: string): string | null {
    this.state = this.load();
    return this.state.highWaterMarks[normalizeWsKey(workspaceDir)] ?? null;
  }

  putPolicy(
    workspaceDir: string,
    update: ForgeLearningPolicyUpdate,
    expectedRevision: number,
  ): ForgeLearningPolicy {
    return this.mutate(() => this.putPolicyLocked(workspaceDir, update, expectedRevision));
  }

  private putPolicyLocked(
    workspaceDir: string,
    update: ForgeLearningPolicyUpdate,
    expectedRevision: number,
  ): ForgeLearningPolicy {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'expectedRevision must be a non-negative integer.', 400);
    }
    const key = normalizeWsKey(workspaceDir);
    const current = this.state.policies[key] ?? defaultPolicy(workspaceDir);
    if (current.revision !== expectedRevision) {
      throw new ForgeError(
        FORGE_POLICY_REVISION_CONFLICT_CODE,
        `Policy revision conflict: expected ${expectedRevision}, current is ${current.revision}.`,
        409,
      );
    }
    const mode = update.mode ?? current.mode;
    if (!VALID_MODES.has(mode)) {
      throw new ForgeError('FORGE_INVALID_REQUEST', `Invalid learning policy mode '${String(mode)}'.`, 400);
    }
    const next: ForgeLearningPolicy = {
      workspaceDir: resolve(workspaceDir),
      mode,
      revision: current.revision + 1,
      minNewEligibleExamples: clampInt(update.minNewEligibleExamples, current.minNewEligibleExamples, 1, 100_000, 'minNewEligibleExamples'),
      idleMinutesRequired: clampInt(update.idleMinutesRequired, current.idleMinutesRequired, 0, 1440, 'idleMinutesRequired'),
      requireAcPower: typeof update.requireAcPower === 'boolean' ? update.requireAcPower : current.requireAcPower,
      minFreeDiskMb: clampInt(update.minFreeDiskMb, current.minFreeDiskMb, 256, 10_000_000, 'minFreeDiskMb'),
      maxMemoryMb: clampInt(update.maxMemoryMb, current.maxMemoryMb, 512, 10_000_000, 'maxMemoryMb'),
      maxRunMinutes: clampInt(update.maxRunMinutes, current.maxRunMinutes ?? 60, 1, 1440, 'maxRunMinutes'),
      maxDailyRuns: clampInt(update.maxDailyRuns, current.maxDailyRuns, 1, 100, 'maxDailyRuns'),
      updatedAt: new Date().toISOString(),
    };
    if ((mode === 'scheduled_prepare' || mode === 'authorized_local_training') && update.prepareEveryMinutes !== undefined) {
      next.prepareEveryMinutes = clampInt(update.prepareEveryMinutes, 60, 1, 10080, 'prepareEveryMinutes');
      next.nextPreparationAt = new Date(Date.parse(next.updatedAt) + next.prepareEveryMinutes * 60_000).toISOString();
    }
    for (const batch of this.state.batches) {
      if (workspacesEqual(batch.workspaceDir, workspaceDir) && !batch.workerLaunched &&
          ['pending', 'preparing', 'awaiting_review'].includes(batch.stage)) {
        batch.stage = 'stopped';
        batch.stopReason = 'policy_changed';
        batch.updatedAt = next.updatedAt;
      }
    }
    this.state.policies[key] = next;
    this.persist();
    return structuredClone(next);
  }

  /**
   * The Panel calls this during its local maintenance tick. Only new, explicitly
   * model- and recipe-bound local grants are considered. No worker or remote call.
   * Read the verified split and persist the claim and next tick under the same guard.
   */
  prepareDue(workspaceDir: string, grants: ForgePermissionStore, nowMs = Date.now()): ForgeLearningBatch | null {
    const ws = resolve(workspaceDir);
    const key = normalizeWsKey(ws);
    const policy = this.getPolicy(ws);
    if (!['scheduled_prepare', 'authorized_local_training'].includes(policy.mode) || !policy.nextPreparationAt || Date.parse(policy.nextPreparationAt) > nowMs) return null;
    return this.mutate(() => {
      const current = this.state.policies[key];
      if (current?.revision !== policy.revision || current.mode !== policy.mode ||
          !current.prepareEveryMinutes || !current.nextPreparationAt || !(Date.parse(current.nextPreparationAt) <= nowMs)) return null;
      const now = new Date(nowMs).toISOString();
      const prepared = this.state.batches.filter(b => b.preparedGrantId && workspacesEqual(ws, b.workspaceDir));
      const seen = new Set(this.state.preparedRows?.[key] ?? []);
      const candidates = grants.listGrants(ws).filter(g => g.purpose === 'local-training' && !g.revokedAt &&
        Date.parse(g.issuedAt) >= Date.parse(current.updatedAt) && Date.parse(g.expiresAt) > nowMs)
        .sort((a, b) => a.issuedAt.localeCompare(b.issuedAt));
      for (const b of prepared) {
        if (!b.trainingRunId && b.stage === 'awaiting_review' && !candidates.some(g => g.grantId === b.preparedGrantId)) {
          b.stage = 'stopped';
          b.stopReason = 'grant_unavailable';
          b.updatedAt = now;
        }
      }
      current.nextPreparationAt = new Date(nowMs + current.prepareEveryMinutes * 60_000).toISOString();
      let result: ForgeLearningBatch | null = null;
      if (prepared.filter(b => b.createdAt.slice(0, 10) === now.slice(0, 10)).length < current.maxDailyRuns) {
        for (const g of candidates) {
          const { baseModel, recipe, datasetId, manifestDigest, grantId } = g;
          if (!baseModel || !recipe || !datasetId || !manifestDigest ||
              !['sft-lora','sft-qlora','dpo-lora','orpo-lora','grpo-lora'].includes(recipe) ||
              prepared.some(b => b.snapshotDigest === manifestDigest)) continue;
          const format = recipe.startsWith('sft-') ? 'sft' : recipe === 'grpo-lora' ? 'grpo' : 'dpo';
          let verified;
          try {
            verified = loadVerifiedForgeDataset({ workspaceDir: ws, datasetId, manifestDigest,
              split: 'train', format, purpose: 'local-training', eligibleSources: g.eligibleSources, nowMs });
          } catch { continue; } // stale grant or withdrawn manifest
          if (verified.manifest.reviewRequired) continue;
          const hashes = new Set(verified.rows.map(r => r.lineage.normalizedSha256 ?? r.lineage.contentSha256));
          const fresh = [...hashes].filter(h => !seen.has(h));
          if (fresh.length < current.minNewEligibleExamples) continue;
          if (!grants.checkGrant({ workspaceDir: ws, grantId, purpose: 'local-training',
            datasetId, manifestDigest, baseModel, recipe, nowMs: Math.max(nowMs, Date.now()) }).allowed) continue;
          const intentHash = sha256Hex(canonicalJson({ workspace: key, snapshotDigest: manifestDigest,
            baseModel, recipe, policyRevision: current.revision }));
          if (this.state.batches.some(b => b.claimKey === intentHash)) continue;
          result = {
            batchId: 'lb_' + randomBytes(8).toString('hex'), workspaceDir: ws,
            idempotencyKey: 'schedule-' + intentHash, claimKey: intentHash, intentHash,
            stage: 'awaiting_review', policyMode: current.mode, policyRevision: current.revision,
            snapshotDigest: manifestDigest, datasetId, baseModel, recipe, eligibleDelta: fresh.length,
            excludedCount: Object.values(verified.excluded).reduce((n, count) => n + count, 0) + verified.rows.length - fresh.length,
            workerLaunched: false, preparedGrantId: grantId, highWaterMark: manifestDigest,
            createdAt: now, updatedAt: now,
          };
          (this.state.preparedRows ??= {})[key] = [...seen, ...fresh];
          this.state.batches.unshift(result);
          this.state.highWaterMarks[key] = manifestDigest;
          break;
        }
      }
      this.persist();
      return structuredClone(result);
    });
  }

  createOrGetBatch(input: CreateLearningBatchInput): { batch: ForgeLearningBatch; deduplicated: boolean } {
    return this.mutate(() => this.createOrGetBatchLocked(input));
  }

  private createOrGetBatchLocked(input: CreateLearningBatchInput): { batch: ForgeLearningBatch; deduplicated: boolean } {
    const idempotencyKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
    if (!idempotencyKey || idempotencyKey.length > 160) {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'idempotencyKey is required (max 160 chars).', 400);
    }
    const snapshotDigest = typeof input.snapshotDigest === 'string' ? input.snapshotDigest.trim() : '';
    if (!snapshotDigest || snapshotDigest.length > 128) {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'snapshotDigest is required.', 400);
    }
    const baseModel = typeof input.baseModel === 'string' ? input.baseModel.trim() : '';
    const recipe = typeof input.recipe === 'string' ? input.recipe.trim() : '';
    if (!baseModel || !recipe) {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'baseModel and recipe are required.', 400);
    }
    if (!Number.isSafeInteger(input.eligibleDelta) || input.eligibleDelta < 0) {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'eligibleDelta must be a non-negative integer.', 400);
    }

    const ws = resolve(input.workspaceDir);
    const key = normalizeWsKey(ws);
    const policy = this.state.policies[key] ?? defaultPolicy(ws);

    if (input.expectedPolicyRevision !== undefined && policy.revision !== input.expectedPolicyRevision) {
      throw new ForgeError(
        FORGE_POLICY_REVISION_CONFLICT_CODE,
        `Policy revision mismatch: expected ${input.expectedPolicyRevision}, current is ${policy.revision}.`,
        409,
      );
    }

    if (policy.mode === 'off') {
      throw new ForgeError(
        FORGE_LEARNING_POLICY_DISABLED_CODE,
        'Continuous improvement policy is disabled (mode: off); enable it explicitly before queueing batches.',
        409,
      );
    }

    const intentHash = sha256Hex(
      canonicalJson({ workspace: key, snapshotDigest, baseModel, recipe, policyRevision: policy.revision }),
    );
    const existingByIdem = this.state.batches.find(
      (b) => workspacesEqual(b.workspaceDir, ws) && b.idempotencyKey === idempotencyKey,
    );
    if (existingByIdem) {
      if (existingByIdem.intentHash !== intentHash || existingByIdem.datasetId !== input.datasetId ||
          existingByIdem.eligibleDelta !== input.eligibleDelta) {
        throw new ForgeError(
          FORGE_BATCH_INTENT_CONFLICT_CODE,
          `Idempotency key '${idempotencyKey}' was already used with different batch intent.`,
          409,
        );
      }
      return { batch: structuredClone(existingByIdem), deduplicated: true };
    }

    const claimKey = intentHash;
    const existingByClaim = this.state.batches.find((b) => b.intentHash === intentHash && workspacesEqual(b.workspaceDir, ws));
    if (existingByClaim) {
      if (existingByClaim.datasetId !== input.datasetId || existingByClaim.eligibleDelta !== input.eligibleDelta) {
        throw new ForgeError(FORGE_BATCH_INTENT_CONFLICT_CODE, 'This snapshot already has a different claim.', 409);
      }
      return { batch: structuredClone(existingByClaim), deduplicated: true };
    }

    // Evaluate safety / resource guards before creating or launching anything.
    let stage: ForgeLearningBatchStage;
    let stopReason: string | undefined;

    if (input.grantActive === false) {
      stage = 'stopped';
      stopReason = 'consent_withdrawn';
    } else if (policy.requireAcPower && input.onBattery === true) {
      stage = 'stopped';
      stopReason = 'battery_power';
    } else if (input.interactiveActive === true) {
      stage = 'stopped';
      stopReason = 'interactive_activity';
    } else if (input.freeDiskMb !== undefined && input.freeDiskMb < policy.minFreeDiskMb) {
      stage = 'stopped';
      stopReason = 'disk_insufficient';
    } else if (input.eligibleDelta < policy.minNewEligibleExamples) {
      stage = 'stopped';
      stopReason = 'below_min_eligible_examples';
    } else if (policy.mode === 'review_only') {
      stage = 'awaiting_review';
    } else if (policy.mode === 'scheduled_prepare') {
      stage = 'preparing';
    } else {
      stage = 'pending';
    }

    // An API request alone is not a manifest commit. Verify the stored, workspace-bound
    // training split before accepting its digest as the cursor. Never trust a client cursor.
    let committed: string | undefined;
    if (input.datasetId && stage !== 'stopped') {
      const verified = loadVerifiedForgeDataset({
        workspaceDir: ws, datasetId: input.datasetId, manifestDigest: snapshotDigest,
        split: 'train', purpose: 'local-training',
      });
      if (verified.rows.length < input.eligibleDelta || verified.rows.length === 0) {
        throw new ForgeError('FORGE_INVALID_REQUEST', 'Eligible delta exceeds the verified training rows.', 409);
      }
      committed = verified.manifest.manifestDigest;
    }
    const now = new Date().toISOString();
    const batch: ForgeLearningBatch = {
      batchId: `lb_${randomBytes(8).toString('hex')}`,
      workspaceDir: ws,
      idempotencyKey,
      intentHash,
      claimKey,
      ...(input.datasetId ? { datasetId: input.datasetId } : {}),
      stage,
      policyMode: policy.mode,
      policyRevision: policy.revision,
      snapshotDigest,
      baseModel,
      recipe,
      eligibleDelta: input.eligibleDelta,
      excludedCount: Math.max(0, input.excludedCount ?? 0),
      workerLaunched: false,
      ...(stopReason ? { stopReason } : {}),
      ...(committed ? { highWaterMark: committed } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.state.batches.unshift(batch);
    // Advance high-water mark ONLY when the manifest/batch was committed (never on stopped batches).
    if (committed) this.state.highWaterMarks[key] = committed;
    this.persist();
    return { batch: structuredClone(batch), deduplicated: false };
  }

  /** Commit the one-shot reservation before the supervisor can dispatch a worker. */
  reserveRun(workspaceDir: string, batchId: string, run: {
    runId: string; grantId?: string; datasetId: string; manifestDigest: string; baseModel: string; recipe: string;
  }): void {
    this.mutate(() => {
      const policy = this.state.policies[normalizeWsKey(workspaceDir)];
      const items = this.state.batches.filter(b => workspacesEqual(b.workspaceDir, workspaceDir));
      const b = items.find(item => item.batchId === batchId);
      const now = new Date().toISOString();
      if (!b || !policy || policy.mode !== 'authorized_local_training' || b.policyMode !== policy.mode ||
          policy.revision !== b.policyRevision || b.stage !== 'awaiting_review' || b.trainingRunId ||
          !b.preparedGrantId || b.preparedGrantId !== run.grantId || b.datasetId !== run.datasetId ||
          b.snapshotDigest !== run.manifestDigest || b.baseModel !== run.baseModel || b.recipe !== run.recipe ||
          items.some(item => item.stage === 'training' || (item.trainingRunId && item.preparedGrantId === run.grantId)) ||
          items.filter(item => item.runStartedAt?.slice(0, 10) === now.slice(0, 10)).length >= policy.maxDailyRuns) {
        throw new ForgeError('FORGE_BATCH_INTENT_CONFLICT', 'The reviewed batch, daily allowance or local training slot is no longer available.', 409);
      }
      b.trainingRunId = run.runId;
      b.supervisorPid = process.pid;
      b.stage = 'training';
      b.runStartedAt = b.updatedAt = now;
      this.persist();
    });
  }

  recordRun(workspaceDir: string, runId: string, event: 'running' | 'trained' | 'stopped' | 'evaluated' | 'promoted', detail?: string): void {
    this.mutate(() => {
      const b = this.state.batches.find(item => item.trainingRunId === runId && workspacesEqual(item.workspaceDir, workspaceDir));
      if (!b || b.stage === 'rejected' || b.stage === 'stopped' || b.stage === 'completed') return;
      if (event === 'running' && b.stage === 'training') b.workerLaunched = true;
      else if (event === 'stopped' && b.stage === 'training') {
        b.stage = 'stopped';
        b.stopReason = detail ?? 'interrupted';
      } else if (event === 'trained' && b.stage === 'training') {
        b.workerLaunched = true;
        b.stage = 'awaiting_review';
      } else if (event === 'evaluated' && b.stage === 'awaiting_review' && detail) {
        b.evalReportId = detail;
      } else if (event === 'promoted' && detail && b.evalReportId) {
        b.stage = 'completed';
        b.promotedGenerationId = detail;
      } else return;
      b.updatedAt = new Date().toISOString();
      this.persist();
    });
  }

  stopBatch(workspaceDir: string, batchId: string, reason = 'owner_paused'): ForgeLearningBatch {
    return this.mutate(() => this.stopBatchLocked(workspaceDir, batchId, reason));
  }

  private stopBatchLocked(workspaceDir: string, batchId: string, reason = 'owner_paused'): ForgeLearningBatch {
    const ws = resolve(workspaceDir);
    const batch = this.state.batches.find((b) => b.batchId === batchId && workspacesEqual(b.workspaceDir, ws));
    if (!batch) {
      throw new ForgeError(FORGE_BATCH_NOT_FOUND_CODE, `Learning batch '${batchId}' not found.`, 404);
    }
    if (batch.stage === 'completed' || batch.stage === 'rejected') {
      throw new ForgeError('FORGE_BATCH_INTENT_CONFLICT', 'This decision is final. Use signed rollback for an active model.', 409);
    }
    batch.stage = 'stopped';
    batch.stopReason = reason.trim() || 'owner_paused';
    // Keep the observed launch history when the owner stops or rejects a candidate.
    batch.updatedAt = new Date().toISOString();
    this.persist();
    return structuredClone(batch);
  }

  rejectBatch(workspaceDir: string, batchId: string, reason = 'candidate_rejected'): ForgeLearningBatch {
    return this.mutate(() => this.rejectBatchLocked(workspaceDir, batchId, reason));
  }

  private rejectBatchLocked(workspaceDir: string, batchId: string, reason = 'candidate_rejected'): ForgeLearningBatch {
    const ws = resolve(workspaceDir);
    const batch = this.state.batches.find((b) => b.batchId === batchId && workspacesEqual(b.workspaceDir, ws));
    if (!batch) {
      throw new ForgeError(FORGE_BATCH_NOT_FOUND_CODE, `Learning batch '${batchId}' not found.`, 404);
    }
    if (batch.stage === 'completed') {
      throw new ForgeError('FORGE_BATCH_INTENT_CONFLICT', 'A promoted generation requires signed rollback.', 409);
    }
    batch.stage = 'rejected';
    batch.stopReason = reason.trim() || 'candidate_rejected';
    // Keep the observed launch history when the owner stops or rejects a candidate.
    batch.updatedAt = new Date().toISOString();
    this.persist();
    return structuredClone(batch);
  }

  listBatches(workspaceDir: string): ForgeLearningBatch[] {
    this.state = this.load();
    const ws = resolve(workspaceDir);
    return this.state.batches
      .filter((b) => workspacesEqual(b.workspaceDir, ws))
      .map((b) => structuredClone(b));
  }
}
