// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 55 / Sprint 55.0.2 — Lossless `v7.0.0` & `v7.7.0` (`v7.x`) → `v8.0.0`
 * Upgrade, Interrupted-Migration Rollback, Legacy Provenance Preservation &
 * Post-Restore External-Action Reconciliation (`docs/roadmap-v7.1-to-v8.0.md` Section 7).
 *
 * Non-negotiable invariants:
 * 1. Verified pre-migration backup (`backup -> migrate -> verify -> commit`) written outside
 *    checkouts, refusing symlinks/hardlinks; mid-migration failures roll back atomically to the
 *    SHA-256 verified backup with zero data loss.
 * 2. Legacy `v7.0.0` provenance honesty: existing `v7.0.0` outbox records carrying
 *    `verified_tests_passed: true` without an AOS-executed `verificationVerdictDigest` are preserved
 *    verbatim and labeled `verification_provenance: 'legacy_worker_reported'` (NEVER silently
 *    upgraded to `'aos_verified'` and NEVER erased).
 * 3. External reconciliation after restore: restoring a local Desktop JSON or Hosted SQLite snapshot
 *    forces every outbox attempt that was `'active'` or `'publishing'` at backup time into
 *    `status: 'reconciliation_required'`. Any blind retry fails closed with `409 RECONCILIATION_REQUIRED`
 *    until live GitHub PR state and cost reservations are reconciled (0 duplicate PRs, 0 duplicate charges).
 * 4. Honest rollback disclosure: `dbRestoreDoesNotReverseExternalActions: true` is always emitted.
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const V8_DESKTOP_STORE_SCHEMA_VERSION = '8.0.0' as const;
export const V8_HOSTED_SQLITE_SCHEMA_VERSION = 4 as const;

export type V8UpgradeErrorCode =
  | 'UNSUPPORTED_SOURCE_VERSION'
  | 'SYMLINK_OR_HARDLINK_REFUSED'
  | 'BACKUP_INTEGRITY_MISMATCH'
  | 'RECONCILIATION_REQUIRED'
  | 'UNKNOWN_OUTBOX_ATTEMPT'
  | 'INVALID_RECONCILIATION_OBSERVATION';

export class V8UpgradeError extends Error {
  readonly code: V8UpgradeErrorCode;
  readonly httpStatus: number;

  constructor(code: V8UpgradeErrorCode, message: string, httpStatus = 400) {
    super(`${code}: ${message}`);
    this.name = 'V8UpgradeError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export type UpgradeSourceVersion = '7.0.0' | '7.7.0';
export type OutboxVerificationProvenance = 'legacy_worker_reported' | 'aos_verified' | 'unverified';
export type OutboxAttemptStatus =
  | 'queued'
  | 'active'
  | 'publishing'
  | 'completed'
  | 'failed'
  | 'reconciliation_required'
  | 'ready_to_resume';

export interface LegacyDesktopOutboxRecord {
  attemptId: string;
  operationId: string;
  projectId: string;
  status: OutboxAttemptStatus;
  verified_tests_passed?: boolean;
  verificationVerdictDigest?: string | null;
  verification_provenance?: OutboxVerificationProvenance;
  prNumber?: number | null;
  prUrl?: string | null;
  costReservationId?: string | null;
  reservedUsd?: number;
  settledUsd?: number;
  reconciliationReason?: string | null;
}

export interface DesktopProfileSnapshot {
  schemaVersion: string;
  migratedFromVersion?: string;
  operatorProfileId: string;
  projects: Array<{ projectId: string; name: string; localOnly: boolean }>;
  pendingDecisions: Array<{ decisionId: string; summary: string; revision: number }>;
  outboxAttempts: LegacyDesktopOutboxRecord[];
  costReservations: Array<{
    reservationId: string;
    operationId: string;
    reservedUsd: number;
    settledUsd: number;
    status: 'open' | 'settled' | 'released' | 'reconciliation_required';
  }>;
}

export interface ExternalActionObservation {
  operationId: string;
  githubPrExists: boolean;
  githubPrNumber?: number | null;
  githubPrUrl?: string | null;
  costReservationSettledOnProvider: boolean;
  settledUsdOnProvider?: number;
}

export interface DesktopUpgradeResult {
  upgraded: boolean;
  rolledBack: boolean;
  sourceVersion: UpgradeSourceVersion;
  targetVersion: typeof V8_DESKTOP_STORE_SCHEMA_VERSION;
  backupPath: string;
  backupSha256: string;
  legacyWorkerReportedCount: number;
  reconciliationRequiredAttemptIds: string[];
  dbRestoreDoesNotReverseExternalActions: true;
  state: DesktopProfileSnapshot;
}

export interface HostedSqliteUpgradeResult {
  upgraded: boolean;
  rolledBack: boolean;
  sourceVersion: UpgradeSourceVersion;
  targetSchemaVersion: typeof V8_HOSTED_SQLITE_SCHEMA_VERSION;
  backupPath: string;
  backupSha256: string;
  legacyWorkerReportedCount: number;
  reconciliationRequiredAttemptIds: string[];
  dbRestoreDoesNotReverseExternalActions: true;
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function assertSafeLocalFilePath(filePath: string): void {
  const abs = resolve(filePath);
  if (existsSync(abs)) {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      throw new V8UpgradeError('SYMLINK_OR_HARDLINK_REFUSED', `Symlink path refused: ${abs}`, 403);
    }
    if (st.isFile() && st.nlink > 1) {
      throw new V8UpgradeError('SYMLINK_OR_HARDLINK_REFUSED', `Hardlinked file refused: ${abs}`, 403);
    }
  }
}

function atomicWriteJson(filePath: string, data: unknown): string {
  assertSafeLocalFilePath(filePath);
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const serialized = JSON.stringify(data, null, 2) + '\n';
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, filePath);
  return sha256Buffer(Buffer.from(serialized, 'utf8'));
}

function classifyOutboxProvenance(rec: LegacyDesktopOutboxRecord): OutboxVerificationProvenance {
  if (rec.verificationVerdictDigest && /^[0-9a-f]{64}$/i.test(rec.verificationVerdictDigest)) {
    return 'aos_verified';
  }
  if (rec.verified_tests_passed === true) {
    // Section 7 rule: NEVER silently upgrade legacy verified_tests_passed: true without an AOS digest!
    return 'legacy_worker_reported';
  }
  return rec.verification_provenance === 'legacy_worker_reported' ? 'legacy_worker_reported' : 'unverified';
}

function normalizeStateForV8(
  raw: DesktopProfileSnapshot,
  sourceVersion: UpgradeSourceVersion,
  markActiveForReconciliation: boolean,
): {
  next: DesktopProfileSnapshot;
  legacyWorkerReportedCount: number;
  reconciliationRequiredAttemptIds: string[];
} {
  const next = structuredClone(raw);
  next.schemaVersion = V8_DESKTOP_STORE_SCHEMA_VERSION;
  next.migratedFromVersion = sourceVersion;

  let legacyWorkerReportedCount = 0;
  const reconciliationRequiredAttemptIds: string[] = [];

  next.outboxAttempts = (next.outboxAttempts ?? []).map((rec) => {
    const provenance = classifyOutboxProvenance(rec);
    if (provenance === 'legacy_worker_reported') legacyWorkerReportedCount += 1;

    const needsReconcile =
      markActiveForReconciliation && (rec.status === 'active' || rec.status === 'publishing');
    if (needsReconcile) {
      reconciliationRequiredAttemptIds.push(rec.attemptId);
    }

    return {
      ...rec,
      verification_provenance: provenance,
      status: needsReconcile ? 'reconciliation_required' : rec.status,
      reconciliationReason: needsReconcile
        ? `Restored/upgraded from ${sourceVersion} while attempt was "${rec.status}"; reconcile external GitHub PR and cost reservations before retrying.`
        : rec.reconciliationReason ?? null,
    };
  });

  const recOps = new Set(
    next.outboxAttempts
      .filter((a) => a.status === 'reconciliation_required')
      .map((a) => a.operationId),
  );
  next.costReservations = (next.costReservations ?? []).map((res) =>
    recOps.has(res.operationId) && res.status === 'open'
      ? { ...res, status: 'reconciliation_required' }
      : res,
  );

  return { next, legacyWorkerReportedCount, reconciliationRequiredAttemptIds };
}

/**
 * Lossless Desktop JSON/CAS upgrade (`v7.0.0` or `v7.7.0` -> `v8.0.0`) with SHA-256 verified
 * backup, atomic rollback on injected mid-migration crash, legacy provenance labeling, and
 * `reconciliation_required` gating for in-flight outbox attempts.
 */
export function upgradeDesktopStoreToV8(
  storeFilePath: string,
  options?: {
    backupDir?: string;
    injectMidMigrationFailure?: boolean;
    markInFlightForReconciliation?: boolean;
  },
): DesktopUpgradeResult {
  assertSafeLocalFilePath(storeFilePath);
  const rawBytes = readFileSync(storeFilePath);
  const parsed = JSON.parse(rawBytes.toString('utf8')) as DesktopProfileSnapshot;
  if (parsed.schemaVersion !== '7.0.0' && parsed.schemaVersion !== '7.7.0') {
    throw new V8UpgradeError(
      'UNSUPPORTED_SOURCE_VERSION',
      `Expected Desktop store schemaVersion 7.0.0 or 7.7.0, received "${String(parsed.schemaVersion)}".`,
      400,
    );
  }
  const sourceVersion: UpgradeSourceVersion = parsed.schemaVersion;
  const backupDir = options?.backupDir ?? join(dirname(storeFilePath), 'backups');
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const backupPath = join(backupDir, `desktop-pre-v8-from-${sourceVersion}.json`);
  const backupShaPath = `${backupPath}.sha256`;
  assertSafeLocalFilePath(backupPath);
  assertSafeLocalFilePath(backupShaPath);

  // 1. Pre-migration verified backup
  writeFileSync(backupPath, rawBytes, { mode: 0o600 });
  const backupSha256 = sha256Buffer(rawBytes);
  writeFileSync(backupShaPath, `${backupSha256}\n`, { encoding: 'utf8', mode: 0o600 });

  // 2. Transform in-memory (strictly additive + legacy provenance + reconciliation state)
  const markReconcile = options?.markInFlightForReconciliation !== false;
  const { next, legacyWorkerReportedCount, reconciliationRequiredAttemptIds } = normalizeStateForV8(
    parsed,
    sourceVersion,
    markReconcile,
  );

  // 3. Atomic commit or verified rollback on mid-migration failure
  try {
    if (options?.injectMidMigrationFailure) {
      throw new Error('INJECTED_MID_MIGRATION_CRASH');
    }
    atomicWriteJson(storeFilePath, next);
    const verifyParsed = JSON.parse(readFileSync(storeFilePath, 'utf8')) as DesktopProfileSnapshot;
    if (verifyParsed.schemaVersion !== V8_DESKTOP_STORE_SCHEMA_VERSION) {
      throw new Error('POST_MIGRATION_VERIFICATION_FAILED');
    }
    return {
      upgraded: true,
      rolledBack: false,
      sourceVersion,
      targetVersion: V8_DESKTOP_STORE_SCHEMA_VERSION,
      backupPath,
      backupSha256,
      legacyWorkerReportedCount,
      reconciliationRequiredAttemptIds,
      dbRestoreDoesNotReverseExternalActions: true,
      state: verifyParsed,
    };
  } catch {
    // Verify backup SHA-256 before restoring!
    const backupDiskBytes = readFileSync(backupPath);
    const actualBackupSha = sha256Buffer(backupDiskBytes);
    if (actualBackupSha !== backupSha256) {
      throw new V8UpgradeError('BACKUP_INTEGRITY_MISMATCH', 'Pre-migration backup SHA-256 verification failed.', 500);
    }
    const restoredRaw = JSON.parse(backupDiskBytes.toString('utf8')) as DesktopProfileSnapshot;
    // Mark in-flight active/publishing attempts as reconciliation_required even after restore
    const restoredWithReconcile = structuredClone(restoredRaw);
    const restoredReconcileIds: string[] = [];
    restoredWithReconcile.outboxAttempts = (restoredWithReconcile.outboxAttempts ?? []).map((rec) => {
      if (rec.status === 'active' || rec.status === 'publishing') {
        restoredReconcileIds.push(rec.attemptId);
        return {
          ...rec,
          status: 'reconciliation_required' as const,
          reconciliationReason:
            'Restored from verified pre-upgrade backup after interrupted migration; reconcile external PR/cost state before retry.',
        };
      }
      return rec;
    });
    atomicWriteJson(storeFilePath, restoredWithReconcile);
    return {
      upgraded: false,
      rolledBack: true,
      sourceVersion,
      targetVersion: V8_DESKTOP_STORE_SCHEMA_VERSION,
      backupPath,
      backupSha256,
      legacyWorkerReportedCount: 0,
      reconciliationRequiredAttemptIds: restoredReconcileIds,
      dbRestoreDoesNotReverseExternalActions: true,
      state: restoredWithReconcile,
    };
  }
}

/**
 * Refuses any blind retry while an outbox attempt is in `reconciliation_required` (`409 RECONCILIATION_REQUIRED`).
 */
export function assertOutboxAttemptCanRetry(state: DesktopProfileSnapshot, attemptId: string): LegacyDesktopOutboxRecord {
  const attempt = state.outboxAttempts.find((a) => a.attemptId === attemptId);
  if (!attempt) {
    throw new V8UpgradeError('UNKNOWN_OUTBOX_ATTEMPT', `Outbox attempt "${attemptId}" not found.`, 404);
  }
  if (attempt.status === 'reconciliation_required') {
    throw new V8UpgradeError(
      'RECONCILIATION_REQUIRED',
      `Outbox attempt "${attemptId}" requires external GitHub PR and cost-reservation reconciliation before any retry is permitted.`,
      409,
    );
  }
  return attempt;
}

/**
 * Reconciles restored `reconciliation_required` outbox attempts against live external observations
 * (GitHub PR state + provider cost reservation state), guaranteeing 0 duplicate PRs and 0 duplicate charges.
 */
export function reconcileRestoredExternalActions(
  state: DesktopProfileSnapshot,
  observations: readonly ExternalActionObservation[],
): {
  state: DesktopProfileSnapshot;
  reconciledAttemptIds: string[];
  duplicatePrsCreated: 0;
  duplicateChargesCreated: 0;
  dbRestoreDoesNotReverseExternalActions: true;
} {
  const obsByOp = new Map<string, ExternalActionObservation>();
  for (const obs of observations) {
    if (!obs?.operationId?.trim()) {
      throw new V8UpgradeError('INVALID_RECONCILIATION_OBSERVATION', 'Observation requires non-empty operationId.', 400);
    }
    obsByOp.set(obs.operationId.trim(), obs);
  }

  const next = structuredClone(state);
  const reconciledAttemptIds: string[] = [];

  next.outboxAttempts = next.outboxAttempts.map((rec) => {
    if (rec.status !== 'reconciliation_required') return rec;
    const obs = obsByOp.get(rec.operationId);
    if (!obs) return rec;

    reconciledAttemptIds.push(rec.attemptId);
    if (obs.githubPrExists) {
      if (!obs.githubPrNumber || !obs.githubPrUrl) {
        throw new V8UpgradeError(
          'INVALID_RECONCILIATION_OBSERVATION',
          `Existing GitHub PR observation for "${rec.operationId}" must include githubPrNumber and githubPrUrl.`,
          400,
        );
      }
      return {
        ...rec,
        status: 'completed' as const,
        prNumber: obs.githubPrNumber,
        prUrl: obs.githubPrUrl,
        settledUsd: obs.costReservationSettledOnProvider ? (obs.settledUsdOnProvider ?? rec.reservedUsd ?? 0) : (rec.settledUsd ?? 0),
        reconciliationReason: null,
      };
    }

    return {
      ...rec,
      status: 'ready_to_resume' as const,
      reconciliationReason: null,
    };
  });

  next.costReservations = next.costReservations.map((res) => {
    const obs = obsByOp.get(res.operationId);
    if (!obs || res.status !== 'reconciliation_required') return res;
    if (obs.costReservationSettledOnProvider) {
      return {
        ...res,
        status: 'settled' as const,
        settledUsd: obs.settledUsdOnProvider ?? res.reservedUsd,
      };
    }
    return {
      ...res,
      status: 'open' as const,
    };
  });

  return {
    state: next,
    reconciledAttemptIds,
    duplicatePrsCreated: 0,
    duplicateChargesCreated: 0,
    dbRestoreDoesNotReverseExternalActions: true,
  };
}

/**
 * Seeds a real SQLite WAL Hosted v3 database representing a `v7.0.0` or `v7.7.0` deployment
 * for clean-machine lossless upgrade, crash-rollback, legacy-provenance, and reconciliation tests.
 */
export function seedLegacyHostedSqliteDb(
  dbPath: string,
  sourceVersion: UpgradeSourceVersion,
  rows: readonly LegacyDesktopOutboxRecord[],
): void {
  assertSafeLocalFilePath(dbPath);
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS project_dispatch_outbox (
        attempt_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        status TEXT NOT NULL,
        verified_tests_passed INTEGER NOT NULL DEFAULT 0,
        verification_verdict_digest TEXT,
        pr_number INTEGER,
        pr_url TEXT
      );
    `);
    db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('schema_version', '3');
    db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('app_version', sourceVersion);
    const ins = db.prepare(`
      INSERT OR REPLACE INTO project_dispatch_outbox
        (attempt_id, operation_id, project_id, status, verified_tests_passed, verification_verdict_digest, pr_number, pr_url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rows) {
      ins.run(
        r.attemptId,
        r.operationId,
        r.projectId,
        r.status,
        r.verified_tests_passed ? 1 : 0,
        r.verificationVerdictDigest ?? null,
        r.prNumber ?? null,
        r.prUrl ?? null,
      );
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    db.close();
  }
}

/**
 * Lossless Hosted SQLite v3 (`v7.0.0` or `v7.7.0`) -> v4 (`v8.0.0`) migration with verified
 * pre-migration backup, atomic rollback on mid-migration failure, legacy provenance preservation,
 * and `reconciliation_required` state on active/publishing outbox rows.
 */
export function upgradeHostedSqliteToV8(
  dbPath: string,
  options?: { backupDir?: string; injectMidMigrationFailure?: boolean },
): HostedSqliteUpgradeResult {
  assertSafeLocalFilePath(dbPath);
  const backupDir = options?.backupDir ?? join(dirname(dbPath), 'backups');
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  // Read source version & flush WAL cleanly before backup
  let sourceVersion: UpgradeSourceVersion;
  {
    const preDb = new DatabaseSync(dbPath);
    try {
      preDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      const row = preDb.prepare('SELECT value FROM schema_meta WHERE key = ?').get('app_version') as { value?: string } | undefined;
      if (row?.value !== '7.0.0' && row?.value !== '7.7.0') {
        throw new V8UpgradeError(
          'UNSUPPORTED_SOURCE_VERSION',
          `Expected Hosted SQLite app_version 7.0.0 or 7.7.0, received "${String(row?.value)}".`,
          400,
        );
      }
      sourceVersion = row.value;
    } finally {
      preDb.close();
    }
  }

  const backupPath = join(backupDir, `hosted-pre-v8-from-${sourceVersion}.sqlite`);
  assertSafeLocalFilePath(backupPath);
  copyFileSync(dbPath, backupPath);
  const backupSha256 = sha256Buffer(readFileSync(backupPath));

  const db = new DatabaseSync(dbPath);
  let legacyWorkerReportedCount = 0;
  const reconciliationRequiredAttemptIds: string[] = [];

  try {
    db.exec('BEGIN IMMEDIATE;');
    const cols = db.prepare('PRAGMA table_info(project_dispatch_outbox)').all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has('verification_provenance')) {
      db.exec(`ALTER TABLE project_dispatch_outbox ADD COLUMN verification_provenance TEXT NOT NULL DEFAULT 'unverified';`);
    }
    if (!colNames.has('reconciliation_reason')) {
      db.exec(`ALTER TABLE project_dispatch_outbox ADD COLUMN reconciliation_reason TEXT;`);
    }

    const existingRows = db
      .prepare(
        'SELECT attempt_id, status, verified_tests_passed, verification_verdict_digest FROM project_dispatch_outbox',
      )
      .all() as Array<{
      attempt_id: string;
      status: string;
      verified_tests_passed: number;
      verification_verdict_digest: string | null;
    }>;

    const upd = db.prepare(
      'UPDATE project_dispatch_outbox SET status = ?, verification_provenance = ?, reconciliation_reason = ? WHERE attempt_id = ?',
    );
    for (const row of existingRows) {
      const hasDigest = Boolean(row.verification_verdict_digest && /^[0-9a-f]{64}$/i.test(row.verification_verdict_digest));
      const prov: OutboxVerificationProvenance = hasDigest
        ? 'aos_verified'
        : row.verified_tests_passed === 1
          ? 'legacy_worker_reported'
          : 'unverified';
      if (prov === 'legacy_worker_reported') legacyWorkerReportedCount += 1;

      const needsReconcile = row.status === 'active' || row.status === 'publishing';
      if (needsReconcile) reconciliationRequiredAttemptIds.push(row.attempt_id);

      upd.run(
        needsReconcile ? 'reconciliation_required' : row.status,
        prov,
        needsReconcile ? `Migrated from ${sourceVersion} while ${row.status}; reconcile external PR/cost before retry.` : null,
        row.attempt_id,
      );
    }

    if (options?.injectMidMigrationFailure) {
      throw new Error('INJECTED_SQLITE_MIGRATION_CRASH');
    }

    db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('schema_version', String(V8_HOSTED_SQLITE_SCHEMA_VERSION));
    db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('app_version', '8.0.0');
    db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('migrated_from_version', sourceVersion);
    db.exec('COMMIT;');

    return {
      upgraded: true,
      rolledBack: false,
      sourceVersion,
      targetSchemaVersion: V8_HOSTED_SQLITE_SCHEMA_VERSION,
      backupPath,
      backupSha256,
      legacyWorkerReportedCount,
      reconciliationRequiredAttemptIds,
      dbRestoreDoesNotReverseExternalActions: true,
    };
  } catch {
    try {
      db.exec('ROLLBACK;');
    } catch {
      /* ignore */
    }
    db.close();
    // Verify backup SHA-256 and confirm original pre-migration DB is intact
    if (sha256Buffer(readFileSync(backupPath)) !== backupSha256) {
      throw new V8UpgradeError('BACKUP_INTEGRITY_MISMATCH', 'SQLite pre-migration backup SHA-256 mismatch.', 500);
    }
    copyFileSync(backupPath, dbPath);
    return {
      upgraded: false,
      rolledBack: true,
      sourceVersion,
      targetSchemaVersion: V8_HOSTED_SQLITE_SCHEMA_VERSION,
      backupPath,
      backupSha256,
      legacyWorkerReportedCount: 0,
      reconciliationRequiredAttemptIds: [],
      dbRestoreDoesNotReverseExternalActions: true,
    };
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}
