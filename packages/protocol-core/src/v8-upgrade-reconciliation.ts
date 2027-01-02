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

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { hasAuthoritativeTestVerification, type ProjectOutboxRecord } from './project-orchestration.js';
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
  targetRepository?: string;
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
  attemptId: string;
  costReservationId?: string | null;
  reservationOpenOnProvider?: boolean;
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

function refusePath(): never {
  throw new V8UpgradeError('SYMLINK_OR_HARDLINK_REFUSED', 'Use a private, regular file outside a checkout. Linked paths are not allowed.', 403);
}

function assertSafeLocalFilePath(filePath: string, directory = false): void {
  if (!isAbsolute(filePath) || filePath.split(/[\\/]/).includes('..')) refusePath();
  const abs = resolve(filePath);
  for (let p = abs; ; p = dirname(p)) {
    // lstat also catches dangling links. Never create a directory through a linked ancestor.
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (st) {
      if (p === abs && !directory) {
        if (!st.isFile() || st.nlink !== 1 || (process.getuid && st.uid !== process.getuid())) refusePath();
      } else {
        const alias = process.platform === 'darwin' && (p === '/tmp' || p === '/var');
        if ((!st.isDirectory() && !alias) || lstatSync(join(p, '.git'), { throwIfNoEntry: false })) refusePath();
        if (process.getuid && !alias && (st.mode & 0o022) && !(st.mode & 0o1000)) refusePath();
      }
    }
    if (p === dirname(p)) break;
  }
}

function writeExclusive(path: string, bytes: Buffer): void {
  assertSafeLocalFilePath(path);
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  assertSafeLocalFilePath(path);
  if (!readFileSync(path).equals(bytes)) throw new V8UpgradeError('BACKUP_INTEGRITY_MISMATCH', 'Write verification failed.', 500);
}

function backup(path: string, dir: string | undefined, label: string, bytes: Buffer) {
  const parent = dir ?? join(dirname(path), 'backups');
  assertSafeLocalFilePath(parent, true);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertSafeLocalFilePath(parent, true);
  const backupPath = join(parent, randomUUID() + '-' + label);
  const backupSha256 = sha256Buffer(bytes);
  writeExclusive(backupPath, bytes);
  writeExclusive(backupPath + '.sha256', Buffer.from(backupSha256 + '\n'));
  return { backupPath, backupSha256 };
}

function replaceJson(path: string, data: unknown, expected: Buffer): Buffer {
  const bytes = Buffer.from(JSON.stringify(data, null, 2) + '\n');
  const temp = path + '.' + randomUUID() + '.tmp';
  writeExclusive(temp, bytes);
  try {
    assertSafeLocalFilePath(path);
    if (!readFileSync(path).equals(expected)) throw new V8UpgradeError('BACKUP_INTEGRITY_MISMATCH', 'Source changed during upgrade.', 409);
    renameSync(temp, path);
    if (!readFileSync(path).equals(bytes)) throw new V8UpgradeError('BACKUP_INTEGRITY_MISMATCH', 'Commit verification failed.', 500);
    return bytes;
  } finally { rmSync(temp, { force: true }); }
}

function lockedDesktop<T>(path: string, run: (raw: Buffer) => T): T {
  assertSafeLocalFilePath(path);
  const lock = path + '.lock';
  const token = Buffer.from(process.pid + ':' + randomUUID() + '\n');
  writeExclusive(lock, token);
  try { return run(readFileSync(path)); }
  finally { if (readFileSync(lock).equals(token)) unlinkSync(lock); }
}

function invalid(message: string): never {
  throw new V8UpgradeError('INVALID_RECONCILIATION_OBSERVATION', message);
}

function checkId(id: string): boolean {
  return typeof id === 'string' && /^[a-z0-9_.:-]{1,256}$/i.test(id);
}

function amount(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER / 100;
}

function validateSnapshot(state: DesktopProfileSnapshot) {
  if (!checkId(state.operatorProfileId) || !Array.isArray(state.projects) || !Array.isArray(state.pendingDecisions)
      || !Array.isArray(state.outboxAttempts) || !Array.isArray(state.costReservations)) invalid('Invalid snapshot.');
  const ids = new Set<string>();
  const operations = new Map<string, LegacyDesktopOutboxRecord>();
  for (const a of state.outboxAttempts) {
    if (!a || !checkId(a.attemptId) || !checkId(a.operationId) || !state.projects.some(p => p.projectId === a.projectId)
        || ids.has(a.attemptId) || operations.has(a.operationId)
        || !['active','publishing','reconciliation_required','ready_to_resume','completed','failed','queued'].includes(a.status)
        || !amount(a.reservedUsd ?? 0) || !amount(a.settledUsd ?? 0)) invalid('Ambiguous outbox or invalid assignment.');
    ids.add(a.attemptId);
    operations.set(a.operationId, a);
  }
  const reserved = new Set<string>();
  for (const r of state.costReservations) {
    const op = operations.get(r.operationId);
    if (!op || !checkId(r.reservationId) || reserved.has(r.reservationId) || op.costReservationId !== r.reservationId
        || !amount(r.reservedUsd) || !amount(r.settledUsd) || r.settledUsd > r.reservedUsd
        || (op.reservedUsd !== undefined && op.reservedUsd !== r.reservedUsd)
        || !['open','settled','released','reconciliation_required'].includes(r.status)) invalid('Invalid reservation binding.');
    reserved.add(r.reservationId);
  }
  for (const a of operations.values()) {
    if ((a.costReservationId || a.reservedUsd || a.settledUsd) && !state.costReservations.some(r =>
        r.operationId === a.operationId && r.reservationId === a.costReservationId)) invalid('Missing cost reservation.');
  }
}

function classifyOutboxProvenance(rec: LegacyDesktopOutboxRecord): OutboxVerificationProvenance {
  // A caller-supplied digest is not a verifier result. Only preserve explicitly attested provenance.
  if (rec.verification_provenance === 'aos_verified' && rec.verified_tests_passed === true &&
      /^[0-9a-f]{64}$/.test(rec.verificationVerdictDigest ?? '')) return 'aos_verified';
  return rec.verified_tests_passed === true || rec.verification_provenance === 'legacy_worker_reported'
    ? 'legacy_worker_reported' : 'unverified';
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
    if (needsReconcile || rec.status === 'reconciliation_required') {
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
  if (options?.markInFlightForReconciliation === false) invalid('Reconciliation cannot be disabled.');
  return lockedDesktop(storeFilePath, raw => {
    const parsed = JSON.parse(raw.toString('utf8')) as DesktopProfileSnapshot;
    const sourceVersion = parsed.schemaVersion;
    if (sourceVersion !== '7.0.0' && sourceVersion !== '7.7.0') {
      throw new V8UpgradeError('UNSUPPORTED_SOURCE_VERSION', 'Expected a v7 desktop profile snapshot.');
    }
    validateSnapshot(parsed);
    const saved = backup(storeFilePath, options?.backupDir, 'desktop-' + sourceVersion + '.json', raw);
    const { next, legacyWorkerReportedCount, reconciliationRequiredAttemptIds } = normalizeStateForV8(parsed, sourceVersion, true);
    // Make the retry fence durable before attempting the version transition. A killed
    // process leaves either a fenced legacy snapshot or a complete v8 snapshot.
    const guarded = { ...parsed, outboxAttempts: next.outboxAttempts, costReservations: next.costReservations };
    const guardedBytes = replaceJson(storeFilePath, guarded, raw);
    const rolledBack = options?.injectMidMigrationFailure === true;
    if (!rolledBack) replaceJson(storeFilePath, next, guardedBytes);
    return {
      upgraded: !rolledBack, rolledBack, sourceVersion, targetVersion: V8_DESKTOP_STORE_SCHEMA_VERSION,
      ...saved, legacyWorkerReportedCount, reconciliationRequiredAttemptIds,
      dbRestoreDoesNotReverseExternalActions: true, state: rolledBack ? guarded : next,
    };
  });
}

/**
 * Refuses any blind retry while an outbox attempt is in `reconciliation_required` (`409 RECONCILIATION_REQUIRED`).
 */
export function assertOutboxAttemptCanRetry(state: DesktopProfileSnapshot, attemptId: string): LegacyDesktopOutboxRecord {
  const attempt = state.outboxAttempts.find((a) => a.attemptId === attemptId);
  if (!attempt) {
    throw new V8UpgradeError('UNKNOWN_OUTBOX_ATTEMPT', `Outbox attempt "${attemptId}" not found.`, 404);
  }
  validateSnapshot(state);
  if (!['queued','ready_to_resume'].includes(attempt.status) || attempt.prNumber != null || attempt.prUrl != null
    || (attempt.settledUsd ?? 0) > 0 || state.costReservations.some(r => r.operationId === attempt.operationId
      && (r.status !== 'open' || r.settledUsd !== 0))) {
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
  validateSnapshot(state);
  const next = structuredClone(state);
  const reconciledAttemptIds: string[] = [];
  const seen = new Set<string>();
  for (const obs of observations) {
    if (!obs || !checkId(obs.operationId) || seen.has(obs.operationId) || typeof obs.githubPrExists !== 'boolean'
        || typeof obs.costReservationSettledOnProvider !== 'boolean') invalid('An unambiguous observation is required.');
    seen.add(obs.operationId);
    const rec = next.outboxAttempts.find(a => a.operationId === obs.operationId);
    if (!rec || rec.status !== 'reconciliation_required' || rec.attemptId !== obs.attemptId ||
        (rec.costReservationId ?? null) !== (obs.costReservationId ?? null)) invalid('Stale observation or wrong reservation.');
    const res = next.costReservations.find(r => r.operationId === rec.operationId);
    const paid = obs.costReservationSettledOnProvider;
    const settled = obs.settledUsdOnProvider;
    if (paid && (!res || !amount(settled) || settled > res.reservedUsd || res.status === 'released'
        || (res.status === 'settled' && res.settledUsd !== settled) || (rec.settledUsd && rec.settledUsd !== settled))) {
      invalid('Provider settlement is incomplete or inconsistent with the reservation.');
    }
    if (res && obs.reservationOpenOnProvider === true && res.status === 'released') invalid('Reservation already released.');
    if (!paid && (settled !== undefined || rec.settledUsd || res?.settledUsd || res?.status === 'settled')) {
      invalid('A known settlement cannot be reopened.');
    }
    if (obs.githubPrExists) {
      const match = /^https:\/\/github\.com\/([a-z\d_.-]+\/[a-z\d_.-]+)\/pull\/([1-9]\d*)$/i.exec(obs.githubPrUrl ?? '');
      if (!match || !Number.isSafeInteger(obs.githubPrNumber) || Number(match[2]) !== obs.githubPrNumber
        || !rec.targetRepository || match[1]!.toLowerCase() !== rec.targetRepository.toLowerCase()
        || (rec.prNumber != null && rec.prNumber !== obs.githubPrNumber) || (rec.prUrl && rec.prUrl !== obs.githubPrUrl)) {
        invalid('PR must match the stored repository and number.');
      }
      rec.prNumber = obs.githubPrNumber;
      rec.prUrl = obs.githubPrUrl;
    } else if (obs.githubPrNumber != null || obs.githubPrUrl != null || rec.prNumber != null || rec.prUrl) {
      invalid('A previously observed PR cannot be retried.');
    }
    if (paid && obs.reservationOpenOnProvider === true) invalid('Conflicting reservation state.');
    if (obs.githubPrExists && next.outboxAttempts.some(other => other !== rec && other.prUrl?.toLowerCase() === rec.prUrl?.toLowerCase())) {
      invalid('PR already assigned to a different operation.');
    }
    if (res && paid) {
      res.status = 'settled';
      res.settledUsd = settled!;
      rec.settledUsd = settled!;
    }
    // Never create or charge again after a one-sided outcome. No PR plus a
    // settled charge needs manual resolution. An open reservation is reusable
    // only if the provider explicitly confirmed it is still open.
    if ((!obs.githubPrExists && paid) || (res && !paid && res.status !== 'released'
        && (obs.githubPrExists || obs.reservationOpenOnProvider !== true))) continue;
    if (res && !paid && res.status !== 'released') res.status = 'open';
    if (!obs.githubPrExists && res?.status === 'released') continue;
    rec.status = obs.githubPrExists ? 'completed' : 'ready_to_resume';
    rec.reconciliationReason = null;
    reconciledAttemptIds.push(rec.attemptId);
  }
  return { state: next, reconciledAttemptIds, duplicatePrsCreated: 0, duplicateChargesCreated: 0,
    dbRestoreDoesNotReverseExternalActions: true };
}

type NativeOutbox = ProjectOutboxRecord & { v8_recovery?: { priorStatus: string; externalChecks: 'required' | 'cleared'; evidenceSha256?: string } };

function protectNative(rec: NativeOutbox, restored = false): NativeOutbox {
  if (!rec || !checkId(rec.operation_id) || !checkId(rec.attempt_id) || !checkId(rec.project_id) ||
      !checkId(rec.lobby_id) || !Number.isSafeInteger(rec.assignment_revision) || rec.assignment_revision < 1 ||
      !['active','publishing','queued','blocked','idle','in_review','completed','failed','cancelled'].includes(rec.status)) {
    invalid('Invalid native assignment.');
  }
  const next = structuredClone(rec);
  if (next.evidence?.verified_tests_passed === true && (!next.evidence.verification_provenance ||
      (next.evidence.verification_provenance === 'aos_verified' && !hasAuthoritativeTestVerification(next.evidence, next.tested_tree_sha256)))) {
    next.evidence.verification_provenance = 'legacy_worker_reported';
  }
  if ((restored && !['completed','cancelled'].includes(next.status)) ||
      ['active','publishing'].includes(next.status) ||
      (!next.reconciliation_required && next.workbench_publish_op_id && !next.pr_url && next.status !== 'completed')) {
    next.v8_recovery = { priorStatus: next.status, externalChecks: 'required' };
    next.reconciliation_required = true;
    next.status = 'blocked';
    next.blocked_reason = 'reconciliation_required';
    if (next.assignment_revision >= Number.MAX_SAFE_INTEGER - 1) invalid('Assignment revision overflow.');
    next.assignment_revision++;
    next.lease_token = 'fenced_' + randomUUID();
    next.runtime_session_id = null;
  }
  return next;
}

/** Upgrade the actual DesktopProjectStore file. Its numeric schema is distinct from a portable profile. */
export function upgradeDesktopProjectStoreToV8(path: string, sourceVersion: UpgradeSourceVersion,
    options?: { backupDir?: string; injectMidMigrationFailure?: boolean }) {
  return lockedDesktop(path, raw => {
    const source = JSON.parse(raw.toString('utf8'));
    if (!['7.0.0','7.7.0'].includes(sourceVersion) || ![1,2,3].includes(source.schemaVersion)
        || !Array.isArray(source.projects) || !Array.isArray(source.outbox) || source.v8_upgrade) {
      throw new V8UpgradeError('UNSUPPORTED_SOURCE_VERSION', 'Expected an unmigrated desktop project store.');
    }
    const ids = new Set<string>();
    const attempts = new Set<string>();
    if (new Set(source.projects.map((p: { project_id: string }) => p.project_id)).size !== source.projects.length) invalid('Ambiguous native project.');
    const outbox: NativeOutbox[] = source.outbox.map((r: NativeOutbox) => {
      if (ids.has(r.operation_id) || attempts.has(r.attempt_id) || !source.projects.some((p: { project_id: string; lobby_id: string }) =>
          p.project_id === r.project_id && p.lobby_id === r.lobby_id)) invalid('Duplicate or unscoped native operation.');
      ids.add(r.operation_id);
      attempts.add(r.attempt_id);
      return protectNative(r);
    });
    const saved = backup(path, options?.backupDir, 'projects-' + sourceVersion + '.json', raw);
    const guarded = { ...source, outbox };
    const staged = replaceJson(path, guarded, raw);
    const rolledBack = options?.injectMidMigrationFailure === true;
    if (!rolledBack) replaceJson(path, { ...guarded, schemaVersion: 3, v8_upgrade: { sourceVersion, version: 1 } }, staged);
    return { ...saved, upgraded: !rolledBack, rolledBack, sourceVersion,
      reconciliationRequiredAttemptIds: outbox.filter(r => r.reconciliation_required).map(r => r.attempt_id),
      legacyWorkerReportedCount: outbox.filter(r => r.evidence?.verification_provenance === 'legacy_worker_reported').length,
      dbRestoreDoesNotReverseExternalActions: true as const };
  });
}

function checkSqlitePaths(path: string) {
  for (const suffix of ['', '-journal', '-wal', '-shm']) assertSafeLocalFilePath(path + suffix);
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
  checkSqlitePaths(dbPath);
  if (existsSync(dbPath)) invalid('Refusing to reseed an existing database.');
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
        verification_provenance TEXT,
        pr_number INTEGER,
        pr_url TEXT
      );
    `);
    db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('schema_version', '3');
    db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('app_version', sourceVersion);
    const ins = db.prepare(`
      INSERT OR REPLACE INTO project_dispatch_outbox
        (attempt_id, operation_id, project_id, status, verified_tests_passed, verification_verdict_digest, verification_provenance, pr_number, pr_url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rows) {
      ins.run(
        r.attemptId,
        r.operationId,
        r.projectId,
        r.status,
        r.verified_tests_passed ? 1 : 0,
        r.verificationVerdictDigest ?? null,
        r.verification_provenance ?? null,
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
  options?: { backupDir?: string; injectMidMigrationFailure?: boolean; sourceVersion?: UpgradeSourceVersion },
): HostedSqliteUpgradeResult {
  checkSqlitePaths(dbPath);
  if (!existsSync(dbPath)) invalid('Missing hosted store.');
  const db = new DatabaseSync(dbPath);
  let transaction = false;
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 1000;');
    const ck = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (ck?.busy !== 0) invalid('Close active WAL readers before migrating.');
    db.exec('BEGIN IMMEDIATE');
    transaction = true;
    checkSqlitePaths(dbPath);
    if (lstatSync(dbPath + '-wal', { throwIfNoEntry: false })?.size) invalid('WAL changed before backup.');
    const native = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kv_snapshots'").get());
    const meta = (key: string) => db.prepare(native ? 'SELECT json AS value FROM kv_snapshots WHERE key=?'
      : 'SELECT value FROM schema_meta WHERE key=?').get(key)?.value;
    const sourceVersion = native ? options?.sourceVersion : meta('app_version');
    if ((sourceVersion !== '7.0.0' && sourceVersion !== '7.7.0') || meta('schema_version') !== '3') {
      throw new V8UpgradeError('UNSUPPORTED_SOURCE_VERSION', 'Expected a v3 database from an identified v7 release.');
    }
    const healthy = () => {
      if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
        throw new V8UpgradeError('BACKUP_INTEGRITY_MISMATCH', 'Invalid hosted state.', 500);
      }
    };
    healthy();
    const saved = backup(dbPath, options?.backupDir, 'hosted-' + sourceVersion + '.sqlite', readFileSync(dbPath));
    let legacyWorkerReportedCount = 0;
    const reconciliationRequiredAttemptIds: string[] = [];
    if (native) {
      const rows = db.prepare('SELECT * FROM project_dispatch_outbox ORDER BY rowid').all();
      const attempts = new Set<string>();
      const update = db.prepare('UPDATE project_dispatch_outbox SET status=?, assignment_revision=?, payload=? WHERE operation_id=? AND assignment_revision=?');
      for (const row of rows) {
        const rec = JSON.parse(String(row.payload)) as NativeOutbox;
        for (const k of ['operation_id','attempt_id','lobby_id','project_id','task_id','work_unit_id','idempotency_key','status','assignment_revision'] as const) {
          if (rec[k] !== row[k]) invalid('Stored operation and payload disagree.');
        }
        if (attempts.has(rec.attempt_id)) invalid('Duplicate hosted attempt.');
        attempts.add(rec.attempt_id);
        const next = protectNative(rec);
        if (next.reconciliation_required) reconciliationRequiredAttemptIds.push(next.attempt_id);
        if (next.evidence?.verification_provenance === 'legacy_worker_reported') legacyWorkerReportedCount++;
        if (update.run(next.status, next.assignment_revision, JSON.stringify(next), rec.operation_id, rec.assignment_revision).changes !== 1) {
          invalid('Stale hosted assignment.');
        }
      }
    } else {
      db.exec("UPDATE project_dispatch_outbox SET status='reconciliation_required' WHERE status IN ('active','publishing')");
      for (const row of db.prepare("SELECT attempt_id FROM project_dispatch_outbox WHERE status='reconciliation_required' ORDER BY rowid").all()) {
        reconciliationRequiredAttemptIds.push(String(row.attempt_id));
      }
    }

    // Keep this barrier even if the process dies during DDL. Never overwrite a live
    // database from a file copy or discard concurrent WAL frames on a lock failure.
    db.exec('COMMIT');
    transaction = false;
    db.exec('BEGIN IMMEDIATE');
    transaction = true;
    if (meta('schema_version') !== '3') invalid('Concurrent migration.');
    if (db.prepare("SELECT 1 FROM project_dispatch_outbox WHERE status IN ('active','publishing')").get()) {
      invalid('New assignment during migration. Stop the hosted writer.');
    }
    if (!native) {
      const columns = db.prepare('PRAGMA table_info(project_dispatch_outbox)').all().map(c => c.name);
      if (!columns.includes('verification_provenance')) db.exec('ALTER TABLE project_dispatch_outbox ADD COLUMN verification_provenance TEXT');
      if (!columns.includes('reconciliation_reason')) db.exec('ALTER TABLE project_dispatch_outbox ADD COLUMN reconciliation_reason TEXT');
      db.exec("UPDATE project_dispatch_outbox SET reconciliation_reason='External checks required' WHERE status='reconciliation_required'");
      const rows = db.prepare('SELECT attempt_id,verified_tests_passed,verification_verdict_digest,verification_provenance FROM project_dispatch_outbox').all();
      const upd = db.prepare('UPDATE project_dispatch_outbox SET verification_provenance=? WHERE attempt_id=?');
      for (const row of rows) {
        const prov = classifyOutboxProvenance({
          verified_tests_passed: row.verified_tests_passed === 1,
          verificationVerdictDigest: row.verification_verdict_digest,
          verification_provenance: row.verification_provenance,
        } as LegacyDesktopOutboxRecord);
        if (prov === 'legacy_worker_reported') legacyWorkerReportedCount++;
        upd.run(prov, row.attempt_id!);
      }
    }
    const put = (k: string, v: string) => native
      ? db.prepare('INSERT OR REPLACE INTO kv_snapshots(key,json,updated_at) VALUES (?,?,?)').run(k,v,new Date().toISOString())
      : db.prepare('INSERT OR REPLACE INTO schema_meta(key,value) VALUES (?,?)').run(k,v);
    put('schema_version','4');
    put('app_version','8.0.0');
    put('migrated_from_version',sourceVersion);
    healthy();
    const rolledBack = options?.injectMidMigrationFailure === true;
    db.exec(rolledBack ? 'ROLLBACK' : 'COMMIT');
    transaction = false;
    if (meta('schema_version') !== (rolledBack ? '3' : '4') || sha256Buffer(readFileSync(saved.backupPath)) !== saved.backupSha256) {
      throw new V8UpgradeError('BACKUP_INTEGRITY_MISMATCH', 'Migration verification failed.', 500);
    }
    return { ...saved, upgraded: !rolledBack, rolledBack, sourceVersion, targetSchemaVersion: V8_HOSTED_SQLITE_SCHEMA_VERSION,
      legacyWorkerReportedCount, reconciliationRequiredAttemptIds, dbRestoreDoesNotReverseExternalActions: true };
  } finally {
    try { if (transaction) db.exec('ROLLBACK'); } finally { db.close(); }
  }
}

export type V8ProjectStoreKind = 'desktop' | 'hosted';

/**
 * Recover a pre-upgrade snapshot into a NEW, private store. Take the expected
 * hash from the operator's independently retained migration record. Never trust
 * a sidecar from the same backup, replace a running store or publish raw bytes.
 */
export function restoreV8ProjectBackup(kind: V8ProjectStoreKind, sourceVersion: UpgradeSourceVersion,
    backupPath: string, expectedSha256: string, destination: string) {
  assertSafeLocalFilePath(backupPath);
  assertSafeLocalFilePath(destination);
  if (!['desktop', 'hosted'].includes(kind) || !/^[0-9a-f]{64}$/.test(expectedSha256) ||
      ['', '.lock', '-wal', '-shm', '-journal'].some(suffix => lstatSync(destination + suffix, { throwIfNoEntry: false }))) {
    invalid('Choose a new destination with no data or lock files.');
  }
  const raw = readFileSync(backupPath);
  if (sha256Buffer(raw) !== expectedSha256) {
    throw new V8UpgradeError('BACKUP_INTEGRITY_MISMATCH', 'Backup digest mismatch.', 409);
  }
  const dir = mkdtempSync(join(dirname(destination), '.restore-'));
  const temp = join(dir, 'candidate');
  try {
    writeExclusive(temp, raw);
    if (kind === 'hosted') {
      const db = new DatabaseSync(temp, { readOnly: true });
      try {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kv_snapshots'").get()) {
          invalid('Expected a hosted lobby backup.');
        }
      } finally { db.close(); }
    }
    const result = kind === 'desktop'
      ? upgradeDesktopProjectStoreToV8(temp, sourceVersion)
      : upgradeHostedSqliteToV8(temp, { sourceVersion });
    if (!result.upgraded || lstatSync(temp + '-wal', { throwIfNoEntry: false })?.size) invalid('Incomplete recovery.');
    // Same-directory exclusive publish. link refuses an existing destination.
    linkSync(temp, destination);
    unlinkSync(temp);
    assertSafeLocalFilePath(destination);
    return { sourceVersion, backupSha256: expectedSha256, reconciliationRequiredAttemptIds: result.reconciliationRequiredAttemptIds,
      dbRestoreDoesNotReverseExternalActions: true as const };
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}

/** Trusted offline operator adapter only. Never accept this type as HTTP input.
 * The observer checks GitHub and the cost ledger for the precise assignment.
 * Only an unambiguous no-action result may return to the normal resume gate.
 * Settled, published, reserved and uncertain work stays with the reconciler.
 */
export interface NativeRecoveryObservation {
  lobbyId: string;
  projectId: string;
  operationId: string;
  attemptId: string;
  expectedAssignmentRevision: number;
  idempotencyKey: string;
  publication: 'none' | 'found' | 'unknown';
  cost: 'no_charge_or_reservation' | 'reserved' | 'settled' | 'unknown';
  evidenceSha256: string;
}

function reconcileNative(rec: NativeOutbox, observed: NativeRecoveryObservation): NativeOutbox {
  if (!rec || rec.lobby_id !== observed.lobbyId || rec.project_id !== observed.projectId ||
      rec.operation_id !== observed.operationId || rec.attempt_id !== observed.attemptId ||
      rec.assignment_revision !== observed.expectedAssignmentRevision || !rec.idempotency_key ||
      rec.idempotency_key !== observed.idempotencyKey || rec.status !== 'blocked' ||
      rec.blocked_reason !== 'reconciliation_required' || !rec.reconciliation_required ||
      rec.v8_recovery?.externalChecks !== 'required' || !/^[0-9a-f]{64}$/.test(observed.evidenceSha256)) {
    invalid('Stale, unscoped or already consumed recovery observation.');
  }
  if (observed.publication !== 'none' || observed.cost !== 'no_charge_or_reservation' ||
      rec.workbench_publish_op_id || rec.pr_url || rec.pr_number != null || rec.evidence?.pr_url ||
      rec.publish_receipt_digest || rec.publish_terms_digest || rec.blocked_by_request_id ||
      rec.approved_request_id || rec.requires_human_approval ||
      rec.billing_mode !== 'free_local' || rec.estimated_cost_usd !== 0 || rec.local_only !== true) {
    throw new V8UpgradeError('RECONCILIATION_REQUIRED', 'Resolve external effects and authorization before any further work.', 409);
  }
  return { ...rec, v8_recovery: { ...rec.v8_recovery, externalChecks: 'cleared', evidenceSha256: observed.evidenceSha256 },
    reconciliation_required: false, blocked_reason: 'paused', lease_token: 'fenced_' + randomUUID(),
    runtime_session_id: null, assignment_revision: rec.assignment_revision + 1, updated_at: new Date().toISOString() };
}

export function reconcileV8ProjectStore(kind: V8ProjectStoreKind, path: string, observed: NativeRecoveryObservation) {
  if (kind === 'desktop') {
    return lockedDesktop(path, raw => {
      const state = JSON.parse(raw.toString('utf8'));
      if ((state.v8_upgrade?.version !== 1 && state.v9_upgrade?.targetVersion !== '9.0.0') || !Array.isArray(state.outbox)) invalid('Complete the desktop upgrade first.');
      const rows = state.outbox.filter((r: NativeOutbox) => r.operation_id === observed.operationId);
      if (rows.length !== 1) invalid('Missing or ambiguous operation.');
      const updated = reconcileNative(rows[0], observed);
      state.outbox[state.outbox.indexOf(rows[0])] = updated;
      replaceJson(path, state, raw);
      return { status: updated.status, revision: updated.assignment_revision };
    });
  }
  if (kind !== 'hosted') invalid('Unknown store.');
  checkSqlitePaths(path);
  if (!existsSync(path)) invalid('Missing hosted store.');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA trusted_schema = OFF; BEGIN IMMEDIATE');
    if (db.prepare("SELECT json FROM kv_snapshots WHERE key='schema_version'").get()?.json !== '4') {
      invalid('Complete the hosted upgrade first.');
    }
    const row = db.prepare('SELECT payload FROM project_dispatch_outbox WHERE operation_id=?').get(observed.operationId);
    if (!row || typeof row.payload !== 'string') invalid('Missing hosted operation.');
    const updated = reconcileNative(JSON.parse(row.payload), observed);
    const change = db.prepare("UPDATE project_dispatch_outbox SET assignment_revision=?, updated_at=?, payload=? WHERE operation_id=? AND lobby_id=? AND project_id=? AND attempt_id=? AND idempotency_key=? AND assignment_revision=? AND status='blocked'")
      .run(updated.assignment_revision, updated.updated_at, JSON.stringify(updated), updated.operation_id, updated.lobby_id,
        updated.project_id, updated.attempt_id, updated.idempotency_key, observed.expectedAssignmentRevision);
    if (change.changes !== 1) invalid('Hosted assignment changed.');
    db.exec('COMMIT');
    return { status: updated.status, revision: updated.assignment_revision };
  } finally { db.close(); }
}

/** @internal Shared by the offline v8 and v9 migration adapters. */
export const desktopRecoveryGuards = Object.freeze({
  assertSafeLocalFilePath, writeExclusive, validateSnapshot, protectNative, classifyOutboxProvenance,
});
