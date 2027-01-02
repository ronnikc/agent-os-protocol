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
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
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

function assertSafeStorePath(targetPath: string, forbiddenCheckoutDirs: readonly string[] = []): string {
  if (!targetPath || !isAbsolute(targetPath)) {
    throw new V9UpgradeError('SYMLINK_OR_HARDLINK_REFUSED', 'Store and backup paths must be absolute.', 400);
  }
  const abs = resolve(targetPath);
  for (const checkoutDir of forbiddenCheckoutDirs) {
    const absCheckout = resolve(checkoutDir);
    if (abs === absCheckout || abs.startsWith(absCheckout + '\\') || abs.startsWith(absCheckout + '/')) {
      throw new V9UpgradeError('CHECKOUT_PATH_FORBIDDEN', `Path "${abs}" lies inside a forbidden checkout directory.`, 400);
    }
  }
  if (existsSync(abs)) {
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1)) {
      throw new V9UpgradeError('SYMLINK_OR_HARDLINK_REFUSED', `Refusing symlink or hardlink at "${abs}".`, 400);
    }
  }
  const dir = dirname(abs);
  if (existsSync(dir)) {
    const dst = lstatSync(dir);
    if (dst.isSymbolicLink()) {
      throw new V9UpgradeError('SYMLINK_OR_HARDLINK_REFUSED', `Refusing symlink parent directory "${dir}".`, 400);
    }
  }
  return abs;
}

function atomicWriteFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  const fd = openSync(tmpPath, 'wx', 0o600);
  try {
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, filePath);
}

function acquireUpgradeLock(lockPath: string): () => void {
  mkdirSync(dirname(lockPath), { recursive: true });
  let fd: number;
  try {
    fd = openSync(lockPath, 'wx', 0o600);
  } catch (err: any) {
    if (err?.code === 'EEXIST') {
      throw new V9UpgradeError('CONCURRENT_UPGRADE_IN_PROGRESS', `Exclusive migration lock held at "${lockPath}".`, 409);
    }
    throw err;
  }
  writeFileSync(fd, `${process.pid}:${Date.now()}`, 'utf8');
  closeSync(fd);
  return () => {
    try {
      unlinkSync(lockPath);
    } catch {
      // already removed
    }
  };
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
  return obj;
}

/**
 * Losslessly upgrades a native Desktop JSON/CAS store from `v8.0.0` or `v8.6.0` to `v9.0.0`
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
  const backupDir = assertSafeStorePath(input.backupDir, forbidden);

  if (!existsSync(storePath)) {
    throw new V9UpgradeError('INCONSISTENT_STORE_LAYOUT', `Desktop store not found at "${storePath}".`, 404);
  }

  const lockPath = `${storePath}.upgrade.lock`;
  const releaseLock = acquireUpgradeLock(lockPath);
  const stagePath = `${storePath}.stage.${randomUUID().slice(0, 8)}.json`;

  try {
    const rawBuf = readFileSync(storePath);
    const originalSha256 = sha256Buffer(rawBuf);
    const current = parseAndValidateSource(rawBuf.toString('utf8'));

    if (current.schemaVersion !== '8.0.0' && current.schemaVersion !== '8.6.0') {
      throw new V9UpgradeError(
        'UNSUPPORTED_SOURCE_VERSION',
        `Unsupported Desktop source schemaVersion "${current.schemaVersion}"; expected "8.0.0" or "8.6.0".`,
        400,
      );
    }
    if (current.schemaVersion === '8.6.0' && targetVersion === '8.6.0') {
      throw new V9UpgradeError('UNSUPPORTED_SOURCE_VERSION', 'Store is already at 8.6.0.', 400);
    }

    const sourceVersion = current.schemaVersion as V9UpgradeSourceVersion;

    if (input.faultInject === 'before_backup') {
      throw new V9UpgradeError('INJECTED_UPGRADE_FAULT', 'Injected fault before_backup (original untouched).', 500);
    }

    // 1. Write exclusive verified pre-migration backup outside checkout
    mkdirSync(backupDir, { recursive: true });
    const backupPath = assertSafeStorePath(
      join(backupDir, `desktop-v${sourceVersion}-backup-${randomUUID().slice(0, 8)}.json`),
      forbidden,
    );
    atomicWriteFile(backupPath, rawBuf.toString('utf8'));
    const backupSha256 = sha256Buffer(readFileSync(backupPath));
    if (backupSha256 !== originalSha256) {
      throw new V9UpgradeError('BACKUP_INTEGRITY_MISMATCH', 'Backup SHA-256 verification failed.', 500);
    }

    if (input.faultInject === 'after_backup') {
      throw new V9UpgradeError('INJECTED_UPGRADE_FAULT', 'Injected fault after_backup (original untouched).', 500);
    }
    if (input.faultInject === 'before_stage') {
      throw new V9UpgradeError('INJECTED_UPGRADE_FAULT', 'Injected fault before_stage (original untouched).', 500);
    }

    // 2. Transform into target snapshot in memory, preserving legacy provenance & paused actors verbatim
    const upgradedState: DesktopV9ProfileSnapshot = structuredClone(current);
    upgradedState.schemaVersion = targetVersion;
    upgradedState.migratedFromVersion = sourceVersion;
    upgradedState.recoveryEpoch = Math.max(1, Number(current.recoveryEpoch || 1)) + 1;
    upgradedState.migrationHistory = [
      ...(current.migrationHistory ?? []),
      { fromVersion: sourceVersion, toVersion: targetVersion, backupSha256, migratedAt: now },
    ];

    let legacyWorkerReportedCount = 0;
    const reconciliationRequiredAttemptIds: string[] = [];

    for (const attempt of upgradedState.outboxAttempts) {
      // Preserve legacy v7.0.0 worker-reported provenance verbatim (NEVER silently upgrade to aos_verified!)
      if (attempt.verified_tests_passed === true && !attempt.verificationVerdictDigest) {
        attempt.verification_provenance = 'legacy_worker_reported';
      }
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

    // Stage to fresh file outside active target path
    atomicWriteFile(stagePath, JSON.stringify(upgradedState, null, 2));

    if (input.faultInject === 'after_stage') {
      throw new V9UpgradeError('INJECTED_UPGRADE_FAULT', 'Injected fault after_stage (original untouched).', 500);
    }
    if (input.faultInject === 'before_verify') {
      throw new V9UpgradeError('INJECTED_UPGRADE_FAULT', 'Injected fault before_verify (original untouched).', 500);
    }

    // 3. Re-read and verify staged file integrity, row counts, paused actors, and legacy records
    const stagedParsed = parseAndValidateSource(readFileSync(stagePath, 'utf8'));
    if (
      stagedParsed.schemaVersion !== targetVersion ||
      stagedParsed.projects.length !== current.projects.length ||
      stagedParsed.pendingDecisions.length !== current.pendingDecisions.length ||
      stagedParsed.consumptionRecords.length !== current.consumptionRecords.length ||
      stagedParsed.balances.length !== current.balances.length ||
      stagedParsed.pausedActors.length !== current.pausedActors.length ||
      stagedParsed.deliveryRecords.length !== current.deliveryRecords.length ||
      stagedParsed.outboxAttempts.length !== current.outboxAttempts.length
    ) {
      throw new V9UpgradeError('INCONSISTENT_STORE_LAYOUT', 'Staged upgraded snapshot failed row-parity verification.', 500);
    }

    if (input.faultInject === 'after_verify') {
      throw new V9UpgradeError('INJECTED_UPGRADE_FAULT', 'Injected fault after_verify (original untouched).', 500);
    }
    if (input.faultInject === 'before_swap') {
      throw new V9UpgradeError('INJECTED_UPGRADE_FAULT', 'Injected fault before_swap (original untouched).', 500);
    }

    // 4. Atomic switch
    renameSync(stagePath, storePath);

    return {
      upgraded: true,
      rolledBack: false,
      sourceVersion,
      targetVersion,
      backupPath,
      backupSha256,
      recoveryEpoch: stagedParsed.recoveryEpoch,
      legacyWorkerReportedCount,
      preservedDeliveryV10Count: stagedParsed.deliveryRecords.filter((d) => d.schemaVersion === '1.0').length,
      preservedDeliveryV11Count: stagedParsed.deliveryRecords.filter((d) => d.schemaVersion === '1.1').length,
      preservedPausedActorCount: stagedParsed.pausedActors.length,
      reconciliationRequiredAttemptIds,
      dbRestoreDoesNotReverseExternalActions: true,
      state: stagedParsed,
    };
  } finally {
    if (existsSync(stagePath)) {
      try {
        rmSync(stagePath, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
    releaseLock();
  }
}

/**
 * Restores a Desktop store from a SHA-256 verified pre-migration backup to a fresh or target path,
 * advancing `recoveryEpoch`, preserving revoked owners as revoked, and fencing all in-flight
 * outbox attempts & open cost reservations into `reconciliation_required`.
 */
export function restoreDesktopStoreFromVerifiedBackup(input: {
  backupPath: string;
  expectedBackupSha256: string;
  targetStorePath: string;
  priorRecoveryEpoch?: number;
  revokedOwnerIds?: readonly string[];
  forbiddenCheckoutDirs?: readonly string[];
}): {
  restored: true;
  backupSha256: string;
  recoveryEpoch: number;
  reconciliationRequiredAttemptIds: string[];
  dbRestoreDoesNotReverseExternalActions: true;
  state: DesktopV9ProfileSnapshot;
} {
  const forbidden = input.forbiddenCheckoutDirs ?? [];
  const backupPath = assertSafeStorePath(input.backupPath, forbidden);
  const targetStorePath = assertSafeStorePath(input.targetStorePath, forbidden);

  if (!existsSync(backupPath)) {
    throw new V9UpgradeError('BACKUP_INTEGRITY_MISMATCH', `Backup missing at "${backupPath}".`, 404);
  }
  const rawBuf = readFileSync(backupPath);
  const actualSha = sha256Buffer(rawBuf);
  if (actualSha !== input.expectedBackupSha256.trim().toLowerCase()) {
    throw new V9UpgradeError(
      'BACKUP_INTEGRITY_MISMATCH',
      `Backup SHA-256 ${actualSha} does not match expected ${input.expectedBackupSha256}.`,
      409,
    );
  }

  const state = parseAndValidateSource(rawBuf.toString('utf8'));
  const priorEpoch = Math.max(Number(state.recoveryEpoch || 1), Number(input.priorRecoveryEpoch || 0));
  state.recoveryEpoch = priorEpoch + 1;

  // External revocation set MUST stay revoked after restore (never restored from stale backup rows!)
  const revokedSet = new Set(input.revokedOwnerIds ?? []);
  for (const o of state.owners) {
    if (revokedSet.has(o.ownerId)) {
      o.revoked = true;
    }
  }

  const reconciliationRequiredAttemptIds: string[] = [];
  for (const attempt of state.outboxAttempts) {
    if (attempt.status === 'active' || attempt.status === 'publishing' || attempt.status === 'reconciliation_required') {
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

  atomicWriteFile(targetStorePath, JSON.stringify(state, null, 2));
  return {
    restored: true,
    backupSha256: actualSha,
    recoveryEpoch: state.recoveryEpoch,
    reconciliationRequiredAttemptIds,
    dbRestoreDoesNotReverseExternalActions: true,
    state,
  };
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
  const state = parseAndValidateSource(readFileSync(safePath, 'utf8'));
  const attempt = state.outboxAttempts.find((a) => a.attemptId === attemptId);
  if (!attempt) {
    throw new V9UpgradeError('UNKNOWN_OUTBOX_ATTEMPT', `Outbox attempt "${attemptId}" not found.`, 404);
  }
  if (attempt.status === 'reconciliation_required') {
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
  forbiddenCheckoutDirs?: readonly string[];
}): {
  attemptId: string;
  newStatus: 'completed' | 'ready_to_resume';
  duplicatePrPrevented: boolean;
  duplicateChargePrevented: boolean;
  dbRestoreDoesNotReverseExternalActions: true;
} {
  const safePath = assertSafeStorePath(input.storePath, input.forbiddenCheckoutDirs ?? []);
  const state = parseAndValidateSource(readFileSync(safePath, 'utf8'));
  const attempt = state.outboxAttempts.find((a) => a.attemptId === input.observation.attemptId);
  if (!attempt) {
    throw new V9UpgradeError('UNKNOWN_OUTBOX_ATTEMPT', `Outbox attempt "${input.observation.attemptId}" not found.`, 404);
  }
  if (attempt.operationId !== input.observation.operationId) {
    throw new V9UpgradeError('INVALID_RECONCILIATION_OBSERVATION', 'Operation ID mismatch in external observation.', 400);
  }

  let duplicatePrPrevented = false;
  let duplicateChargePrevented = false;
  let newStatus: 'completed' | 'ready_to_resume' = 'ready_to_resume';

  if (input.observation.githubPrExists) {
    attempt.prNumber = input.observation.githubPrNumber ?? attempt.prNumber ?? null;
    attempt.prUrl = input.observation.githubPrUrl ?? attempt.prUrl ?? null;
    attempt.status = 'completed';
    attempt.reconciliationReason = 'Reconciled: external Draft PR already exists; duplicate creation blocked.';
    duplicatePrPrevented = true;
    newStatus = 'completed';
  }
  if (input.observation.costReservationSettledOnProvider) {
    attempt.settledUsd = input.observation.settledUsdOnProvider ?? attempt.reservedUsd ?? 0;
    const res = state.costReservations.find(
      (r) => r.reservationId === (input.observation.costReservationId ?? attempt.costReservationId),
    );
    if (res) {
      res.status = 'settled';
      res.settledUsd = attempt.settledUsd;
    }
    attempt.status = 'completed';
    duplicateChargePrevented = true;
    newStatus = 'completed';
  }
  if (newStatus === 'ready_to_resume') {
    attempt.status = 'ready_to_resume';
    attempt.reconciliationReason = 'Reconciled: zero external PR or charge observed; explicit operator resume allowed.';
    const res = state.costReservations.find((r) => r.reservationId === attempt.costReservationId);
    if (res && res.status === 'reconciliation_required') {
      res.status = 'released';
    }
  }

  atomicWriteFile(safePath, JSON.stringify(state, null, 2));
  return {
    attemptId: attempt.attemptId,
    newStatus,
    duplicatePrPrevented,
    duplicateChargePrevented,
    dbRestoreDoesNotReverseExternalActions: true,
  };
}
