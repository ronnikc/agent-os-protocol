// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 62 / Sprint 62.0.2 (`V9-22`, Roadmap §7.1–§7.2) — Lossless `v8.0.0` & `v8.6.0` → `v9.0.0`
 * Direct & Sequential Desktop Store Upgrade, Fault-Injected Atomic Rollback, Paused Actor &
 * Legacy Evidence Preservation, and Post-Restore External-Action Reconciliation.
 *
 * Non-negotiable invariants:
 * 1. Accepts ONLY verified source releases (`'8.0.0'` or `'8.6.0'`), rejecting future (`> 9.0.0`),
 *    unsupported, or structurally inconsistent stores BEFORE any write.
 * 2. Refuses symlinks, hardlinks, relative paths, and paths inside `.git` checkouts.
 * 3. Quiesces concurrent writers via an exclusive lockfile (`409 CONCURRENT_UPGRADE_IN_PROGRESS`),
 *    writes an exclusive SHA-256 verified pre-migration backup outside checkouts leaving the original
 *    intact, stages into a fresh path, validates schema/rows/references/digests/paused actors, and
 *    switches atomically.
 * 4. Preserves verbatim: legacy `v7.0.0` `legacy_worker_reported` records (NEVER silently upgraded
 *    to `aos_verified`), `v8.0.0` Delivery Record `v1.0` records, `v8.6.0` Delivery Record `v1.1`
 *    records, owner/role state, decisions, consumption records, pending jobs, balances, reservations,
 *    and paused/hibernated actor checkpoints.
 * 5. Restoring from backup verifies expected SHA-256 (`409 BACKUP_INTEGRITY_MISMATCH`), rotates
 *    `recoveryEpoch`, forces in-flight outbox attempts & open reservations into `reconciliation_required`
 *    persisting across restarts (`409 RECONCILIATION_REQUIRED`), and always discloses
 *    `dbRestoreDoesNotReverseExternalActions: true`.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  linkSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DesktopProjectStoreFile } from './desktop-project-store.js';
import { desktopRecoveryGuards, reconcileRestoredExternalActions, V8UpgradeError } from './v8-upgrade-reconciliation.js';
import type {
  ExternalActionObservation,
  LegacyDesktopOutboxRecord,
  OutboxVerificationProvenance,
} from './v8-upgrade-reconciliation.js';

export const V9_DESKTOP_STORE_SCHEMA_VERSION = '9.0.0' as const;
export const V9_DESKTOP_CAS_LAYOUT_VERSION = 3 as const;

export type V9UpgradeSourceVersion = '8.0.0' | '8.6.0';
export type V9UpgradeFaultPoint =
  | 'before_backup'
  | 'after_backup'
  | 'before_stage'
  | 'after_stage'
  | 'before_verify'
  | 'after_verify'
  | 'before_swap';

export type V9UpgradeErrorCode =
  | 'UNSUPPORTED_SOURCE_VERSION'
  | 'INCONSISTENT_STORE_LAYOUT'
  | 'SYMLINK_OR_HARDLINK_REFUSED'
  | 'CHECKOUT_PATH_FORBIDDEN'
  | 'CONCURRENT_UPGRADE_IN_PROGRESS'
  | 'BACKUP_INTEGRITY_MISMATCH'
  | 'INJECTED_UPGRADE_FAULT'
  | 'RECONCILIATION_REQUIRED'
  | 'UNKNOWN_OUTBOX_ATTEMPT'
  | 'INVALID_RECONCILIATION_OBSERVATION';

export class V9UpgradeError extends Error {
  readonly code: V9UpgradeErrorCode;
  readonly httpStatus: number;

  constructor(code: V9UpgradeErrorCode, message: string, httpStatus = 409) {
    super(`${code}: ${message}`);
    this.name = 'V9UpgradeError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface DesktopPausedActorRecord {
  actorId: string;
  projectId: string;
  checkpointGeneration: number;
  checkpointSha256: string;
  sourceWorkerId: string;
  status: 'hibernated' | 'migrating' | 'reconciliation_required';
  pausedAt: string;
}

export interface DesktopDeliveryEvidenceRef {
  deliveryRecordId: string;
  schemaVersion: '1.0' | '1.1';
  recordSha256: string;
  verificationProvenance: OutboxVerificationProvenance;
}

export interface DesktopOwnerRoleState {
  ownerId: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
  revoked: boolean;
}

export interface DesktopV9ProfileSnapshot {
  schemaVersion: string;
  casLayoutVersion: number;
  recoveryEpoch: number;
  migratedFromVersion?: string;
  migrationHistory?: Array<{
    fromVersion: string;
    toVersion: string;
    backupSha256: string;
    migratedAt: string;
  }>;
  operatorProfileId: string;
  owners: DesktopOwnerRoleState[];
  projects: Array<{ projectId: string; name: string; localOnly: boolean }>;
  pendingDecisions: Array<{ decisionId: string; summary: string; revision: number }>;
  consumptionRecords: Array<{ recordId: string; kind: string; consumedAt: string; actorId: string }>;
  balances: Array<{ accountId: string; currency: string; availableAtomic: string; reservedAtomic: string }>;
  outboxAttempts: LegacyDesktopOutboxRecord[];
  costReservations: Array<{
    reservationId: string;
    operationId: string;
    reservedUsd: number;
    settledUsd: number;
    status: 'open' | 'settled' | 'released' | 'reconciliation_required';
  }>;
  pausedActors: DesktopPausedActorRecord[];
  deliveryRecords: DesktopDeliveryEvidenceRef[];
}

export interface DesktopV9UpgradeResult {
  upgraded: boolean;
  rolledBack: boolean;
  sourceVersion: V9UpgradeSourceVersion;
  targetVersion: typeof V9_DESKTOP_STORE_SCHEMA_VERSION | '8.6.0';
  backupPath: string;
  backupSha256: string;
  recoveryEpoch: number;
  legacyWorkerReportedCount: number;
  preservedDeliveryV10Count: number;
  preservedDeliveryV11Count: number;
  preservedPausedActorCount: number;
  reconciliationRequiredAttemptIds: string[];
  dbRestoreDoesNotReverseExternalActions: true;
  state: DesktopV9ProfileSnapshot;
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function invalid(reason: string): never {
  throw new V9UpgradeError('INCONSISTENT_STORE_LAYOUT', reason, 400);
}

function assertSafeStorePath(targetPath: string, forbidden: readonly string[] = [], directory = false): string {
  if (typeof targetPath !== 'string' || !isAbsolute(targetPath) || targetPath.split(/[\\/]/).includes('..')) {
    throw new V9UpgradeError('SYMLINK_OR_HARDLINK_REFUSED', 'Use an absolute path without parent traversals.', 400);
  }
  const abs = resolve(targetPath);
  for (const checkout of forbidden) {
    const part = relative(resolve(checkout), abs);
    if (part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part)) {
      throw new V9UpgradeError('CHECKOUT_PATH_FORBIDDEN', 'Storage inside a checkout is forbidden.', 400);
    }
  }
  try {
    desktopRecoveryGuards.assertSafeLocalFilePath(abs, directory);
  } catch {
    throw new V9UpgradeError('SYMLINK_OR_HARDLINK_REFUSED', 'Use private unlinked paths outside checkouts.', 400);
  }
  return abs;
}

// DesktopProjectStore uses .lock. Also honor locks left by earlier profile tools.
function acquireUpgradeLock(path: string): () => void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = path + '.lock';
  const token = Buffer.from(process.pid + ':' + randomUUID() + '\n');
  if (lstatSync(path + '.upgrade.lock', { throwIfNoEntry: false })) {
    throw new V9UpgradeError('CONCURRENT_UPGRADE_IN_PROGRESS', 'Profile migration is in progress.');
  }
  try {
    desktopRecoveryGuards.writeExclusive(lock, token);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new V9UpgradeError('CONCURRENT_UPGRADE_IN_PROGRESS', 'Desktop writer is active.');
    }
    throw err;
  }
  return () => {
    if (existsSync(lock) && readFileSync(lock).equals(token)) unlinkSync(lock);
  };
}

function inject(point: V9UpgradeFaultPoint, requested?: V9UpgradeFaultPoint) {
  if (point === requested) throw new V9UpgradeError('INJECTED_UPGRADE_FAULT', 'Injected fault ' + point, 500);
}

function backup(bytes: Buffer, dir: string, version: V9UpgradeSourceVersion, fault?: V9UpgradeFaultPoint) {
  inject('before_backup', fault);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const backupPath = join(dir, 'desktop-v' + version + '-backup-' + randomUUID() + '.json');
  desktopRecoveryGuards.writeExclusive(backupPath, bytes);
  inject('after_backup', fault);
  return { backupPath, backupSha256: sha256Buffer(bytes) };
}

function commitStore(path: string, value: unknown, previous: Buffer | null, validate: (raw: string) => unknown,
                     fault?: V9UpgradeFaultPoint) {
  inject('before_stage', fault);
  const stage = path + '.' + randomUUID() + '.stage';
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  desktopRecoveryGuards.writeExclusive(stage, bytes);
  try {
    inject('after_stage', fault);
    inject('before_verify', fault);
    validate(readFileSync(stage, 'utf8'));
    inject('after_verify', fault);
    assertSafeStorePath(path);
    assertSafeStorePath(stage);
    if (!readFileSync(stage).equals(bytes) || (previous ? !readFileSync(path).equals(previous) : existsSync(path))) {
      throw new V9UpgradeError('BACKUP_INTEGRITY_MISMATCH', 'Source or staged generation changed.');
    }
    inject('before_swap', fault);
    if (previous) renameSync(stage, path);
    else linkSync(stage, path); // Exclusive publish. Never replace a running store or the backup itself.
  } finally {
    if (existsSync(stage)) unlinkSync(stage);
  }
}

function verifiedBackup(path: string, expected: string): Buffer {
  if (!existsSync(path) || typeof expected !== 'string' || !/^[a-f0-9]{64}$/i.test(expected)) {
    throw new V9UpgradeError('BACKUP_INTEGRITY_MISMATCH', 'A backup and its independently retained digest are required.');
  }
  const bytes = readFileSync(path);
  if (sha256Buffer(bytes) !== expected.toLowerCase()) {
    throw new V9UpgradeError('BACKUP_INTEGRITY_MISMATCH', 'Backup digest mismatch.');
  }
  return bytes;
}

const digest = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const receiptKey = (s: unknown) => typeof s === 'string' && /^(?:draft_pr:)?[a-f0-9]{64}$/.test(s);
const id = (s: unknown) => typeof s === 'string' && s.trim().length > 0;
const epoch = (n: number) => Number.isSafeInteger(n) && n >= 0 && n < Number.MAX_SAFE_INTEGER;
function unique<T>(rows: T[], key: (r: T) => string, valid: (r: T) => boolean = () => true) {
  const ids = new Set<string>();
  if (!Array.isArray(rows)) invalid('Missing collection.');
  for (const row of rows) {
    if (!row || !id(key(row)) || ids.has(key(row)) || !valid(row)) invalid('Invalid or duplicate record.');
    ids.add(key(row));
  }
  return ids;
}

function checkVersion(source: string, target: string) {
  if (!['8.0.0', '8.6.0'].includes(source) || !(target === '9.0.0' || (source === '8.0.0' && target === '8.6.0'))) {
    throw new V9UpgradeError('UNSUPPORTED_SOURCE_VERSION', 'Expected 8.0.0 or 8.6.0 and a supported newer target.', 400);
  }
}

function parseAndValidateSource(raw: string): DesktopV9ProfileSnapshot {
  let obj: DesktopV9ProfileSnapshot;
  try {
    obj = JSON.parse(raw) as DesktopV9ProfileSnapshot;
  } catch (err) {
    throw new V9UpgradeError('INCONSISTENT_STORE_LAYOUT', `Corrupt Desktop store JSON: ${(err as Error).message}`, 400);
  }
  if (!obj || typeof obj !== 'object' || typeof obj.schemaVersion !== 'string' || !obj.operatorProfileId) {
    throw new V9UpgradeError('INCONSISTENT_STORE_LAYOUT', 'Missing schemaVersion or operatorProfileId.', 400);
  }
  if (!['8.0.0','8.6.0','9.0.0'].includes(obj.schemaVersion)) {
    throw new V9UpgradeError('UNSUPPORTED_SOURCE_VERSION', 'Unknown profile schema.', 400);
  }
  // The original v8 portable adapter predates the extended fleet collections.
  if (obj.schemaVersion === '8.0.0' && !Object.hasOwn(obj, 'casLayoutVersion') &&
      !['recoveryEpoch','owners','consumptionRecords','balances','pausedActors','deliveryRecords'].some(k => k in obj)) {
    Object.assign(obj, { casLayoutVersion: 3, recoveryEpoch: 1, owners: [], consumptionRecords: [],
      balances: [], pausedActors: [], deliveryRecords: [] });
  }
  if (obj.casLayoutVersion !== V9_DESKTOP_CAS_LAYOUT_VERSION) {
    throw new V9UpgradeError(
      'INCONSISTENT_STORE_LAYOUT',
      `Expected Desktop CAS layout ${V9_DESKTOP_CAS_LAYOUT_VERSION}, got ${String(obj.casLayoutVersion)}.`,
      400,
    );
  }
  if (
    !Array.isArray(obj.owners) ||
    !Array.isArray(obj.projects) ||
    !Array.isArray(obj.pendingDecisions) ||
    !Array.isArray(obj.consumptionRecords) ||
    !Array.isArray(obj.balances) ||
    !Array.isArray(obj.outboxAttempts) ||
    !Array.isArray(obj.costReservations) ||
    !Array.isArray(obj.pausedActors) ||
    !Array.isArray(obj.deliveryRecords)
  ) {
    throw new V9UpgradeError('INCONSISTENT_STORE_LAYOUT', 'Missing required Desktop store collection arrays.', 400);
  }
  if (!epoch(obj.recoveryEpoch) || (obj.migrationHistory !== undefined && (!Array.isArray(obj.migrationHistory)
      || obj.migrationHistory.some(h => !h || !digest(h.backupSha256) || !id(h.fromVersion) || !id(h.toVersion)
        || !Number.isFinite(Date.parse(h.migratedAt)))))) invalid('Invalid recovery epoch or migration history.');
  const projects = unique(obj.projects, p => p.projectId, p => id(p.name) && typeof p.localOnly === 'boolean');
  unique(obj.owners, o => o.ownerId, o => typeof o.revoked === 'boolean' && ['owner','admin','member','guest'].includes(o.role));
  unique(obj.pendingDecisions, d => d.decisionId, d => epoch(d.revision) && typeof d.summary === 'string');
  unique(obj.consumptionRecords, r => r.recordId, r => id(r.actorId) && id(r.kind) && Number.isFinite(Date.parse(r.consumedAt)));
  unique(obj.balances, b => JSON.stringify([b.accountId,b.currency]), b => id(b.accountId) && id(b.currency) &&
    [b.availableAtomic,b.reservedAtomic].every(v => typeof v === 'string' && /^\d+$/.test(v)));
  unique(obj.pausedActors, a => JSON.stringify([a.projectId,a.actorId]), a => projects.has(a.projectId) && id(a.actorId) &&
    id(a.sourceWorkerId) && epoch(a.checkpointGeneration) && digest(a.checkpointSha256) && Number.isFinite(Date.parse(a.pausedAt)) &&
    ['hibernated','migrating','reconciliation_required'].includes(a.status));
  unique(obj.deliveryRecords, r => r.deliveryRecordId, r => ['1.0','1.1'].includes(r.schemaVersion) &&
    digest(r.recordSha256) && ['aos_verified','legacy_worker_reported','unverified'].includes(r.verificationProvenance));
  try {
    desktopRecoveryGuards.validateSnapshot(obj);
  } catch {
    invalid('Invalid attempt, project reference, amount or reservation binding.');
  }
  return obj;
}

/**
 * Losslessly upgrades a portable Desktop profile from `v8.0.0` or `v8.6.0` to `v9.0.0`
 * (or intermediate `8.6.0` for sequential `8.0.0 -> 8.6.0 -> 9.0.0` testing).
 */
export function upgradeDesktopStoreToV9(input: {
  storePath: string;
  backupDir: string;
  targetVersion?: typeof V9_DESKTOP_STORE_SCHEMA_VERSION | '8.6.0';
  forbiddenCheckoutDirs?: readonly string[];
  faultInject?: V9UpgradeFaultPoint;
  now?: string;
}): DesktopV9UpgradeResult {
  const now = input.now ?? new Date().toISOString();
  const targetVersion = input.targetVersion ?? V9_DESKTOP_STORE_SCHEMA_VERSION;
  const forbidden = input.forbiddenCheckoutDirs ?? [];
  const storePath = assertSafeStorePath(input.storePath, forbidden);
  const backupDir = assertSafeStorePath(input.backupDir, forbidden, true);

  if (!existsSync(storePath)) {
    throw new V9UpgradeError('INCONSISTENT_STORE_LAYOUT', `Desktop store not found at "${storePath}".`, 404);
  }

  const releaseLock = acquireUpgradeLock(storePath);
  try {
    const rawBuf = readFileSync(storePath);
    const current = parseAndValidateSource(rawBuf.toString('utf8'));

    checkVersion(current.schemaVersion, targetVersion);
    const sourceVersion = current.schemaVersion as V9UpgradeSourceVersion;
    const { backupPath, backupSha256 } = backup(rawBuf, backupDir, sourceVersion, input.faultInject);

    // 2. Transform into target snapshot in memory, preserving legacy provenance & paused actors verbatim
    const upgradedState: DesktopV9ProfileSnapshot = structuredClone(current);
    upgradedState.schemaVersion = targetVersion;
    upgradedState.migratedFromVersion = sourceVersion;
    upgradedState.recoveryEpoch = current.recoveryEpoch + 1;
    upgradedState.migrationHistory = [
      ...(current.migrationHistory ?? []),
      { fromVersion: sourceVersion, toVersion: targetVersion, backupSha256, migratedAt: now },
    ];

    let legacyWorkerReportedCount = 0;
    const reconciliationRequiredAttemptIds: string[] = [];

    for (const attempt of upgradedState.outboxAttempts) {
      // Preserve legacy v7.0.0 worker-reported provenance verbatim (NEVER silently upgrade to aos_verified!)
      attempt.verification_provenance = desktopRecoveryGuards.classifyOutboxProvenance(attempt);
      if (attempt.verification_provenance === 'legacy_worker_reported') {
        legacyWorkerReportedCount += 1;
      }
      // Fence active/publishing external attempts across version boundaries until reconciled
      if (attempt.status === 'active' || attempt.status === 'publishing' || attempt.status === 'reconciliation_required') {
        attempt.status = 'reconciliation_required';
        attempt.reconciliationReason =
          attempt.reconciliationReason || `Fenced during ${sourceVersion} -> ${targetVersion} upgrade`;
        reconciliationRequiredAttemptIds.push(attempt.attemptId);
      }
    }

    for (const res of upgradedState.costReservations) {
      if (res.status === 'open') {
        const linked = upgradedState.outboxAttempts.find(
          (a) => a.costReservationId === res.reservationId || a.operationId === res.operationId,
        );
        if (linked && linked.status === 'reconciliation_required') {
          res.status = 'reconciliation_required';
        }
      }
    }

    commitStore(storePath, upgradedState, rawBuf, parseAndValidateSource, input.faultInject);

    return {
      upgraded: true,
      rolledBack: false,
      sourceVersion,
      targetVersion,
      backupPath,
      backupSha256,
      recoveryEpoch: upgradedState.recoveryEpoch,
      legacyWorkerReportedCount,
      preservedDeliveryV10Count: upgradedState.deliveryRecords.filter((d) => d.schemaVersion === '1.0').length,
      preservedDeliveryV11Count: upgradedState.deliveryRecords.filter((d) => d.schemaVersion === '1.1').length,
      preservedPausedActorCount: upgradedState.pausedActors.length,
      reconciliationRequiredAttemptIds,
      dbRestoreDoesNotReverseExternalActions: true,
      state: upgradedState,
    };
  } finally {
    releaseLock();
  }
}

// Offline operator inputs must come from outside the snapshot rollback domain.
interface DesktopRestoreInput {
  backupPath: string;
  expectedBackupSha256: string;
  targetStorePath: string;
  priorRecoveryEpoch: number;
  forbiddenCheckoutDirs?: readonly string[];
  faultInject?: V9UpgradeFaultPoint;
}

function restoreFresh<T>(input: DesktopRestoreInput, run: (bytes: Buffer, path: string) => T): T {
  const source = assertSafeStorePath(input.backupPath, input.forbiddenCheckoutDirs);
  const path = assertSafeStorePath(input.targetStorePath, input.forbiddenCheckoutDirs);
  const bytes = verifiedBackup(source, input.expectedBackupSha256);
  if (existsSync(path)) invalid('Restore only to a fresh path. Preserve the running store and backups.');
  if (!epoch(input.priorRecoveryEpoch)) invalid('Supply the latest independently retained recovery epoch.');
  const release = acquireUpgradeLock(path);
  try {
    return run(bytes, path);
  } finally {
    release();
  }
}

/** Restore a portable profile offline. The operator supplies the current membership and consumption journal. */
export function restoreDesktopStoreFromVerifiedBackup(input: DesktopRestoreInput & {
  revokedOwnerIds: readonly string[];
  consumedSinceBackup: DesktopV9ProfileSnapshot['consumptionRecords'];
}) {
  return restoreFresh(input, (rawBuf, targetStorePath) => {
    const state = parseAndValidateSource(rawBuf.toString('utf8'));
    checkVersion(state.schemaVersion, '9.0.0');
    if (input.priorRecoveryEpoch < state.recoveryEpoch || !Array.isArray(input.revokedOwnerIds)
        || !input.revokedOwnerIds.every(id) || !Array.isArray(input.consumedSinceBackup)) {
      invalid('Provide current membership, consumption and recovery information.');
    }
    state.recoveryEpoch = input.priorRecoveryEpoch + 1;
    state.consumptionRecords.push(...input.consumedSinceBackup);
    const revokedSet = new Set(input.revokedOwnerIds);
    for (const o of state.owners) {
      if (revokedSet.has(o.ownerId)) {
        o.revoked = true;
      }
    }

    for (const actor of state.pausedActors) actor.status = 'reconciliation_required';
    const reconciliationRequiredAttemptIds: string[] = [];
    for (const attempt of state.outboxAttempts) {
      attempt.verification_provenance = desktopRecoveryGuards.classifyOutboxProvenance(attempt);
      // An action might have committed after the snapshot, even for a previously queued row.
      if (attempt.status !== 'completed') {
        attempt.status = 'reconciliation_required';
        attempt.reconciliationReason = 'Restored from pre-migration backup; external PR/charge state must be reconciled';
        reconciliationRequiredAttemptIds.push(attempt.attemptId);
      }
    }
    for (const res of state.costReservations) {
      if (res.status === 'open') {
        res.status = 'reconciliation_required';
      }
    }

    commitStore(targetStorePath, state, null, parseAndValidateSource, input.faultInject);
    return {
      restored: true as const,
      backupSha256: sha256Buffer(rawBuf),
      recoveryEpoch: state.recoveryEpoch,
      reconciliationRequiredAttemptIds,
      dbRestoreDoesNotReverseExternalActions: true,
      state,
    };
  });
}

/**
 * Blocks blind retries of fenced attempts across restarts (`409 RECONCILIATION_REQUIRED`).
 */
export function assertDesktopV9AttemptReadyForExecution(
  storePath: string,
  attemptId: string,
  forbiddenCheckoutDirs: readonly string[] = [],
): LegacyDesktopOutboxRecord {
  const safePath = assertSafeStorePath(storePath, forbiddenCheckoutDirs);
  if (existsSync(safePath + '.lock') || existsSync(safePath + '.upgrade.lock')) {
    throw new V9UpgradeError('CONCURRENT_UPGRADE_IN_PROGRESS', 'Desktop writer is active.');
  }
  const state = parseAndValidateSource(readFileSync(safePath, 'utf8'));
  const attempt = state.outboxAttempts.find((a) => a.attemptId === attemptId);
  if (!attempt) {
    throw new V9UpgradeError('UNKNOWN_OUTBOX_ATTEMPT', `Outbox attempt "${attemptId}" not found.`, 404);
  }
  const reservation = state.costReservations.find(r => r.operationId === attempt.operationId);
  if (!['queued','ready_to_resume'].includes(attempt.status) || attempt.prNumber != null || attempt.prUrl ||
      attempt.settledUsd || (reservation && (reservation.status !== 'open' || reservation.settledUsd))) {
    throw new V9UpgradeError(
      'RECONCILIATION_REQUIRED',
      `Attempt "${attemptId}" requires external PR/cost reconciliation before any retry (dbRestoreDoesNotReverseExternalActions=true).`,
      409,
    );
  }
  return attempt;
}

/**
 * Reconciles a fenced attempt against authoritative external observations without repeating
 * already-created PRs or already-settled charges (zero duplicate external actions).
 */
export function reconcileDesktopV9OutboxAttempt(input: {
  storePath: string;
  observation: ExternalActionObservation;
  expectedRecoveryEpoch: number;
  forbiddenCheckoutDirs?: readonly string[];
}): {
  attemptId: string;
  newStatus: 'completed' | 'ready_to_resume';
  duplicatePrPrevented: boolean;
  duplicateChargePrevented: boolean;
  dbRestoreDoesNotReverseExternalActions: true;
} {
  const safePath = assertSafeStorePath(input.storePath, input.forbiddenCheckoutDirs ?? []);
  const release = acquireUpgradeLock(safePath);
  try {
    const raw = readFileSync(safePath);
    const state = parseAndValidateSource(raw.toString('utf8'));
    const obs = input.observation;
    const attempt = state.outboxAttempts.find(a => a.attemptId === obs?.attemptId);
    if (!attempt) throw new V9UpgradeError('UNKNOWN_OUTBOX_ATTEMPT', 'Unknown attempt.', 404);
    if (state.recoveryEpoch !== input.expectedRecoveryEpoch ||
        (obs.reservationOpenOnProvider !== undefined && typeof obs.reservationOpenOnProvider !== 'boolean')) {
      throw new V9UpgradeError('INVALID_RECONCILIATION_OBSERVATION', 'Stale epoch or ambiguous provider state.', 400);
    }
    const reservation = state.costReservations.find(r => r.operationId === attempt.operationId);
    const free = reservation?.reservedUsd === 0 && !obs.costReservationSettledOnProvider && !obs.githubPrExists;
    // Use the same identity, PR, reservation and settlement checks as the v8 ledger.
    // A zero-dollar local hold has no upstream reservation to query.
    const result = reconcileRestoredExternalActions(state, [{
      ...obs, reservationOpenOnProvider: obs.reservationOpenOnProvider ?? (free ? true : undefined),
    }]);
    const next = result.state as DesktopV9ProfileSnapshot;
    const updated = next.outboxAttempts.find(a => a.attemptId === attempt.attemptId)!;
    // Persist partial observations without reopening a PR or charge on a later retry.
    commitStore(safePath, next, raw, parseAndValidateSource);
    if (updated.status !== 'completed' && updated.status !== 'ready_to_resume') {
      throw new V9UpgradeError('RECONCILIATION_REQUIRED', 'Provider or PR result remains unresolved.');
    }
    return {
      attemptId: updated.attemptId, newStatus: updated.status,
      duplicatePrPrevented: obs.githubPrExists,
      duplicateChargePrevented: obs.costReservationSettledOnProvider,
      dbRestoreDoesNotReverseExternalActions: true,
    };
  } catch (err) {
    if (err instanceof V8UpgradeError) throw new V9UpgradeError('INVALID_RECONCILIATION_OBSERVATION', err.message, 400);
    throw err;
  } finally {
    release();
  }
}

/** Native DesktopProjectStore uses numeric schema 3 in both released versions.
 * App version is explicit operator input. A portable profile is never a project store. */
function parseNative(raw: string): DesktopProjectStoreFile {
  let s: DesktopProjectStoreFile;
  try { s = JSON.parse(raw); } catch { invalid('Invalid Desktop JSON.'); }
  const map = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!s || s.schemaVersion !== 3 || !map(s.idempotencyKeys) || !map(s.deliveryRecords)
      || !Array.isArray(s.outbox) || !Array.isArray(s.consumedReceiptDigests)
      || !Array.isArray(s.plans) || !Array.isArray(s.requests) || !Array.isArray(s.contextItems)
      || (s.clarificationReplies !== undefined && !Array.isArray(s.clarificationReplies))
      || (s.v9_upgrade !== undefined && (!s.v9_upgrade || !epoch(s.v9_upgrade.recoveryEpoch)
        || !digest(s.v9_upgrade.backupSha256) || !['8.6.0','9.0.0'].includes(s.v9_upgrade.targetVersion)))) {
    invalid('Expected a numeric schema-3 DesktopProjectStore.');
  }
  const ids = unique(s.projects, p => p.project_id, p => id(p.lobby_id) && id(p.owner_id)
    && id(p.root_thread_id) && epoch(p.revision) && p.schemaVersion === 'phase47.project.v1');
  const scoped = (r: { project_id: string; lobby_id: string }) =>
    s.projects.some(p => p.project_id === r.project_id && p.lobby_id === r.lobby_id);
  unique(s.outbox, o => o.operation_id, o => scoped(o) && id(o.idempotency_key));
  unique(s.outbox, o => o.attempt_id);
  unique(s.requests, r => r.request_id, scoped);
  unique(s.plans, p => p.project_id, p => ids.has(p.project_id));
  unique(s.contextItems, i => JSON.stringify([i.project_id,i.item_id]), i => id(i.item_id) && scoped(i));
  unique(s.consumedReceiptDigests, d => d, receiptKey);
  unique(s.clarificationReplies ?? [], r => JSON.stringify([r.scopeId,r.projectId,r.requestId,r.clientRequestId]),
    r => ids.has(r.projectId) && id(r.scopeId) && id(r.requestId) && id(r.clientRequestId));
  if (Object.values(s.idempotencyKeys).some(v => !v || !ids.has(v.projectId)) ||
      Object.values(s.deliveryRecords!).some(r => !r || !id(r.delivery_record_id))) invalid('Invalid native reference.');
  return s;
}

type NativeTransition = {
  storePath: string;
  sourceVersion: V9UpgradeSourceVersion;
  targetVersion?: '8.6.0' | '9.0.0';
  forbiddenCheckoutDirs?: readonly string[];
  faultInject?: V9UpgradeFaultPoint;
};

function prepareNative(bytes: Buffer, version: V9UpgradeSourceVersion, target: '8.6.0' | '9.0.0', prior?: number) {
  checkVersion(version, target);
  const state = parseNative(bytes.toString('utf8'));
  const previous = state.v9_upgrade;
  if (previous && (previous.targetVersion !== version || (prior !== undefined && prior < previous.recoveryEpoch))) {
    invalid('Inconsistent native version or recovery epoch.');
  }
  try {
    state.outbox = state.outbox!.map(row => desktopRecoveryGuards.protectNative(row, prior !== undefined));
  } catch { invalid('Inconsistent native assignment.'); }
  const recoveryEpoch = (prior ?? previous?.recoveryEpoch ?? 0) + 1;
  state.v9_upgrade = { sourceVersion: version, targetVersion: target, backupSha256: sha256Buffer(bytes), recoveryEpoch };
  return {
    state, recoveryEpoch,
    reconciliationRequiredAttemptIds: state.outbox.filter(r => r.reconciliation_required).map(r => r.attempt_id),
    dbRestoreDoesNotReverseExternalActions: true as const,
  };
}

export function upgradeDesktopProjectStoreToV9(input: NativeTransition & { backupDir: string }) {
  const path = assertSafeStorePath(input.storePath, input.forbiddenCheckoutDirs);
  const dir = assertSafeStorePath(input.backupDir, input.forbiddenCheckoutDirs, true);
  if (!existsSync(path)) invalid('Missing Desktop project store.');
  const release = acquireUpgradeLock(path);
  try {
    const raw = readFileSync(path);
    const result = prepareNative(raw, input.sourceVersion, input.targetVersion ?? '9.0.0');
    const saved = backup(raw, dir, input.sourceVersion, input.faultInject);
    commitStore(path, result.state, raw, parseNative, input.faultInject);
    return { ...saved, ...result };
  } finally { release(); }
}

/** Trusted offline operator only. Use the latest external membership/decisions
 * and consumption journal. Refuse stale authority rather than publishing it. */
export function restoreDesktopProjectStoreV9(input: DesktopRestoreInput & {
  sourceVersion: V9UpgradeSourceVersion;
  currentAuthoritySha256: string;
  consumedSinceBackup: readonly string[];
}) {
  return restoreFresh(input, (bytes, path) => {
    const result = prepareNative(bytes, input.sourceVersion, '9.0.0', input.priorRecoveryEpoch);
    const { projects, requests, consumedReceiptDigests } = result.state;
    const authority = projects.map(p => [p.lobby_id, p.project_id, p.owner_id, p.members, p.status, p.revision]);
    if (!Array.isArray(input.consumedSinceBackup) || !input.consumedSinceBackup.every(receiptKey) ||
        sha256Buffer(Buffer.from(JSON.stringify([authority, requests]))) !== input.currentAuthoritySha256) {
      throw new V9UpgradeError('RECONCILIATION_REQUIRED', 'Resolve membership, decisions and consumption against current records.');
    }
    result.state.consumedReceiptDigests = [...new Set([...consumedReceiptDigests!, ...input.consumedSinceBackup])];
    commitStore(path, result.state, null, parseNative, input.faultInject);
    return result;
  });
}
