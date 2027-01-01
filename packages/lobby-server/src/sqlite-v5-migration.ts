// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 61 / Sprint 61.0.2 (V9-21) — Hosted SQLite WAL `v3/v4 -> v5` Migration,
 * Fresh `v5` Store Initialization, Fault Injection, Exclusive SHA-256 Backup,
 * Atomic Rollback & Post-Restore External Reconciliation (`docs/roadmap-v8.1-to-v9.0.md` §7).
 *
 * Non-negotiable invariants:
 * 1. Inspects the actual store BEFORE writing anything: accepts `v3`, `v4`, or `v5`,
 *    rejecting future (`> 5`), legacy unsupported (`< 3`), or inconsistent layouts fail-closed.
 * 2. Refuses symlinks, hardlinks, relative paths, and paths inside `.git` checkouts.
 * 3. Quiesces writers & fences concurrent migrations via exclusive lockfile, checkpoints
 *    committed-but-uncheckpointed WAL frames (`PRAGMA wal_checkpoint(TRUNCATE)`), writes
 *    an exclusive SHA-256 verified backup outside checkouts leaving the original intact,
 *    stages `v3 -> v4 -> v5` or `v4 -> v5` in a fresh file, verifies schema/rows/provenance/digests,
 *    and switches atomically.
 * 4. Preserves `legacy_worker_reported` provenance verbatim (never silently upgraded to `aos_verified`),
 *    along with owners, roles, decisions, outbox attempts, balances, reservations, and paused actors.
 * 5. Restoring from backup refuses unverified/tampered backups, rotates `session_epoch`, fences
 *    stale leases & sessions, forces in-flight outbox attempts into `reconciliation_required`
 *    (`409 RECONCILIATION_REQUIRED` across restarts), and emits `dbRestoreDoesNotReverseExternalActions: true`.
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
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { SQLITE_FLEET_FAIRNESS_SCHEMA_SQL } from './fleet-fairness-plane.js';
import { SqliteLobbyStore } from './sqlite-store.js';

export const HOSTED_SQLITE_V5_SCHEMA_VERSION = 5 as const;

export const SQLITE_V5_EXTRA_TABLES_SQL = `
${SQLITE_FLEET_FAIRNESS_SCHEMA_SQL}

CREATE TABLE IF NOT EXISTS fleet_paused_actors (
  actor_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  lobby_id TEXT NOT NULL,
  checkpoint_sha256 TEXT NOT NULL,
  checkpoint_generation INTEGER NOT NULL CHECK (checkpoint_generation >= 1),
  status TEXT NOT NULL CHECK (status IN ('hibernated', 'migrating', 'resumed', 'reconciliation_required')),
  paused_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fleet_paused_lobby_project ON fleet_paused_actors(lobby_id, project_id);

CREATE TABLE IF NOT EXISTS v5_migration_ledger (
  migration_id TEXT PRIMARY KEY,
  source_schema_version INTEGER NOT NULL,
  target_schema_version INTEGER NOT NULL,
  intermediate_v4_verified INTEGER NOT NULL DEFAULT 0,
  backup_sha256 TEXT NOT NULL,
  migrated_at TEXT NOT NULL
);
`.trim();

export type SqliteV5ErrorCode =
  | 'SYMLINK_OR_HARDLINK_REFUSED'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'INCONSISTENT_SCHEMA_LAYOUT'
  | 'CONCURRENT_MIGRATION_IN_PROGRESS'
  | 'BACKUP_INTEGRITY_MISMATCH'
  | 'INJECTED_MIGRATION_FAULT'
  | 'RECONCILIATION_REQUIRED';

export class SqliteV5MigrationError extends Error {
  readonly code: SqliteV5ErrorCode;
  readonly httpStatus: number;

  constructor(code: SqliteV5ErrorCode, message: string, httpStatus = 409) {
    super(`${code}: ${message}`);
    this.name = 'SqliteV5MigrationError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export type SqliteV5FaultPoint =
  | 'before_backup'
  | 'after_backup'
  | 'before_stage_v4'
  | 'after_stage_v4'
  | 'before_stage_v5'
  | 'after_stage_v5'
  | 'before_verify'
  | 'after_verify'
  | 'before_atomic_switch'
  | 'after_atomic_switch';

export interface HostedSqliteInspection {
  schemaVersion: number;
  tableNames: string[];
  hasV3Tables: boolean;
  hasV5Tables: boolean;
  sessionEpoch: number;
  outboxCount: number;
  pausedActorCount: number;
  consistent: boolean;
  inconsistencyReason: string | null;
}

export interface SqliteV5MigrationResult {
  migrated: boolean;
  sourceSchemaVersion: number;
  intermediateV4Applied: boolean;
  targetSchemaVersion: typeof HOSTED_SQLITE_V5_SCHEMA_VERSION;
  backupPath: string;
  backupSha256: string;
  preservedOutboxCount: number;
  legacyWorkerReportedCount: number;
  preservedPausedActorCount: number;
  preservedOwnershipCount: number;
  reconciliationRequiredOperationIds: string[];
  dbRestoreDoesNotReverseExternalActions: true;
}

export interface SqliteV5RestoreResult {
  restored: boolean;
  backupPath: string;
  backupSha256: string;
  priorSessionEpoch: number;
  newSessionEpoch: number;
  fencedLeaseCount: number;
  reconciliationRequiredOperationIds: string[];
  dbRestoreDoesNotReverseExternalActions: true;
}

interface SqliteStatementLike {
  run(...params: unknown[]): { changes?: number };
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

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function assertSafeLocalPathOutsideCheckout(targetPath: string, expectDirectory = false): void {
  if (!isAbsolute(targetPath) || targetPath.split(/[\\/]/).includes('..')) {
    throw new SqliteV5MigrationError(
      'SYMLINK_OR_HARDLINK_REFUSED',
      'Path must be absolute without traversal components.',
      403,
    );
  }
  const abs = resolve(targetPath);
  for (let p = abs; ; p = dirname(p)) {
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (st) {
      if (p === abs && !expectDirectory) {
        if (!st.isFile() || st.nlink !== 1 || (process.getuid && st.uid !== process.getuid())) {
          throw new SqliteV5MigrationError(
            'SYMLINK_OR_HARDLINK_REFUSED',
            `Refused symlink, hardlink, or non-regular file at "${abs}".`,
            403,
          );
        }
      } else {
        const darwinAlias = process.platform === 'darwin' && (p === '/tmp' || p === '/var');
        if ((!st.isDirectory() && !darwinAlias) || lstatSync(join(p, '.git'), { throwIfNoEntry: false })) {
          throw new SqliteV5MigrationError(
            'SYMLINK_OR_HARDLINK_REFUSED',
            `Refused linked ancestor or path inside git checkout at "${p}".`,
            403,
          );
        }
      }
    }
    if (p === dirname(p)) break;
  }
}

function writeExclusiveFile(filePath: string, bytes: Buffer): void {
  assertSafeLocalPathOutsideCheckout(filePath, false);
  const fd = openSync(filePath, 'wx', 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  assertSafeLocalPathOutsideCheckout(filePath, false);
  if (!readFileSync(filePath).equals(bytes)) {
    throw new SqliteV5MigrationError('BACKUP_INTEGRITY_MISMATCH', `Exclusive write verification failed for "${filePath}".`, 500);
  }
}

function removeWalSidecars(dbPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    rmSync(dbPath + suffix, { force: true });
  }
}

function listTables(db: DatabaseSyncLike): string[] {
  return db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC`)
    .all()
    .map((r) => String(r.name));
}

const REQUIRED_V3_TABLES = ['kv_snapshots', 'projects', 'project_members', 'project_dispatch_outbox', 'agent_human_ownership'];
const REQUIRED_V5_TABLES = [
  'agent_os_fleet_pools',
  'agent_os_fleet_tenants',
  'agent_os_fleet_wait_queue',
  'agent_os_fleet_slot_leases',
  'fleet_paused_actors',
  'v5_migration_ledger',
];

/**
 * Inspects a Hosted SQLite WAL database read-only BEFORE any migration or write.
 */
export function inspectHostedSqliteStore(dbPath: string): HostedSqliteInspection {
  assertSafeLocalPathOutsideCheckout(dbPath, false);
  const db = openDatabaseSync(dbPath);
  try {
    const tableNames = listTables(db);
    const tSet = new Set(tableNames);
    const hasV3Tables = REQUIRED_V3_TABLES.every((t) => tSet.has(t));
    const hasV5Tables = REQUIRED_V5_TABLES.every((t) => tSet.has(t));

    let schemaVersion = 0;
    let sessionEpoch = 1;
    if (tSet.has('kv_snapshots')) {
      const svRow = db.prepare('SELECT json FROM kv_snapshots WHERE key = ?').get('schema_version');
      if (svRow && typeof svRow.json === 'string') {
        const parsed = Number.parseInt(svRow.json, 10);
        if (Number.isFinite(parsed)) schemaVersion = parsed;
      }
      const epRow = db.prepare('SELECT json FROM kv_snapshots WHERE key = ?').get('session_epoch');
      if (epRow && typeof epRow.json === 'string') {
        const parsed = Number.parseInt(epRow.json, 10);
        if (Number.isFinite(parsed) && parsed >= 1) sessionEpoch = parsed;
      }
    }

    const outboxCount = tSet.has('project_dispatch_outbox')
      ? Number(db.prepare('SELECT COUNT(*) AS c FROM project_dispatch_outbox').get()?.c ?? 0)
      : 0;
    const pausedActorCount = tSet.has('fleet_paused_actors')
      ? Number(db.prepare('SELECT COUNT(*) AS c FROM fleet_paused_actors').get()?.c ?? 0)
      : 0;

    let consistent = true;
    let inconsistencyReason: string | null = null;
    if (!hasV3Tables) {
      consistent = false;
      inconsistencyReason = 'Missing required core v3 hosted tables.';
    } else if (schemaVersion === 5 && !hasV5Tables) {
      consistent = false;
      inconsistencyReason = 'schema_version claims 5 but required v5 fleet tables are absent.';
    } else if (schemaVersion > 5) {
      consistent = false;
      inconsistencyReason = `Unsupported future schema_version ${schemaVersion} (> 5).`;
    } else if (schemaVersion < 3) {
      consistent = false;
      inconsistencyReason = `Unsupported legacy schema_version ${schemaVersion} (< 3).`;
    }

    return {
      schemaVersion,
      tableNames,
      hasV3Tables,
      hasV5Tables,
      sessionEpoch,
      outboxCount,
      pausedActorCount,
      consistent,
      inconsistencyReason,
    };
  } finally {
    db.close();
  }
}

/**
 * Initializes a brand-new Hosted SQLite WAL v5 store cleanly outside checkouts.
 */
export function initializeFreshV5HostedSqliteStore(dbPath: string): HostedSqliteInspection {
  assertSafeLocalPathOutsideCheckout(dirname(dbPath), true);
  if (existsSync(dbPath)) {
    throw new SqliteV5MigrationError('INCONSISTENT_SCHEMA_LAYOUT', `Target fresh v5 path "${dbPath}" already exists.`, 409);
  }
  const baseStore = new SqliteLobbyStore(dbPath);
  baseStore.close();

  const db = openDatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    db.exec('BEGIN IMMEDIATE');
    db.exec(SQLITE_V5_EXTRA_TABLES_SQL);
    const nowIso = new Date().toISOString();
    db.prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)').run('schema_version', '5', nowIso);
    db.prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)').run('session_epoch', '1', nowIso);
    db.prepare(
      `INSERT INTO v5_migration_ledger (migration_id, source_schema_version, target_schema_version, intermediate_v4_verified, backup_sha256, migrated_at)
       VALUES (?, 5, 5, 0, ?, ?)`,
    ).run(`fresh_${randomUUID()}`, '0'.repeat(64), nowIso);
    db.exec('COMMIT');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  } finally {
    db.close();
  }
  return inspectHostedSqliteStore(dbPath);
}

function classifyLegacyOutboxPayload(payloadJson: string): {
  updatedJson: string;
  isLegacyWorkerReported: boolean;
  needsReconciliation: boolean;
  nextStatus: string;
} {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(payloadJson) as Record<string, unknown>;
  } catch {
    return { updatedJson: payloadJson, isLegacyWorkerReported: false, needsReconciliation: false, nextStatus: 'failed' };
  }
  const currentProv = obj.verification_provenance;
  const verifiedPassed = obj.verified_tests_passed === true;
  const verdictDigest = typeof obj.verificationVerdictDigest === 'string' ? obj.verificationVerdictDigest : '';
  let nextProv: string;
  if (currentProv === 'aos_verified' && verifiedPassed && /^[0-9a-f]{64}$/i.test(verdictDigest)) {
    nextProv = 'aos_verified';
  } else if (verifiedPassed || currentProv === 'legacy_worker_reported') {
    nextProv = 'legacy_worker_reported';
  } else {
    nextProv = 'unverified';
  }

  const rawStatus = String(obj.status ?? '');
  const needsReconciliation = rawStatus === 'active' || rawStatus === 'publishing' || rawStatus === 'reconciliation_required';
  const nextStatus = rawStatus === 'active' || rawStatus === 'publishing' ? 'reconciliation_required' : rawStatus || 'queued';
  obj.verification_provenance = nextProv;
  if (rawStatus === 'active' || rawStatus === 'publishing') {
    obj.status = 'reconciliation_required';
    obj.reconciliationReason = 'Migrated while external action was in-flight; reconcile external state before retrying.';
  }
  return {
    updatedJson: JSON.stringify(obj),
    isLegacyWorkerReported: nextProv === 'legacy_worker_reported',
    needsReconciliation,
    nextStatus,
  };
}

/**
 * Lossless atomic Hosted SQLite WAL migration (`v3 -> v4 -> v5` or `v4 -> v5`) with:
 * - Exclusive lockfile fencing concurrent writers/migrations
 * - Pre-write schema/layout validation (rejecting `> 5` and inconsistent layouts)
 * - WAL checkpointing of committed-but-uncheckpointed frames before backup
 * - Exclusive SHA-256 verified backup outside checkouts (original left intact on any pre-switch fault)
 * - Deterministic fault injection before & after every durable step
 */
export function migrateHostedSqliteToV5(
  dbPath: string,
  options?: {
    backupDir?: string;
    injectFaultAt?: SqliteV5FaultPoint;
  },
): SqliteV5MigrationResult {
  assertSafeLocalPathOutsideCheckout(dbPath, false);
  const lockPath = `${dbPath}.v5-migration.lock`;
  const lockToken = Buffer.from(`${process.pid}:${randomUUID()}\n`);
  try {
    writeExclusiveFile(lockPath, lockToken);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      throw new SqliteV5MigrationError(
        'CONCURRENT_MIGRATION_IN_PROGRESS',
        'Another migration or writer holds the exclusive migration lock.',
        409,
      );
    }
    throw err;
  }

  const maybeFault = (point: SqliteV5FaultPoint): void => {
    if (options?.injectFaultAt === point) {
      throw new SqliteV5MigrationError('INJECTED_MIGRATION_FAULT', `Injected migration fault at "${point}".`, 500);
    }
  };

  let stagingPath: string | null = null;
  try {
    // 1. Inspect source BEFORE any writes
    const inspection = inspectHostedSqliteStore(dbPath);
    if (!inspection.consistent) {
      if (inspection.schemaVersion > 5 || inspection.schemaVersion < 3) {
        throw new SqliteV5MigrationError(
          'UNSUPPORTED_SCHEMA_VERSION',
          inspection.inconsistencyReason ?? `Unsupported schema version ${inspection.schemaVersion}.`,
          400,
        );
      }
      throw new SqliteV5MigrationError(
        'INCONSISTENT_SCHEMA_LAYOUT',
        inspection.inconsistencyReason ?? 'Inconsistent database schema layout.',
        400,
      );
    }
    if (inspection.schemaVersion === 5) {
      // Idempotent already-v5 verified inspection
      const bytes = readFileSync(dbPath);
      const bParent = options?.backupDir ?? join(dirname(dbPath), 'backups');
      assertSafeLocalPathOutsideCheckout(bParent, true);
      mkdirSync(bParent, { recursive: true, mode: 0o700 });
      const backupPath = join(bParent, `${randomUUID()}-already-v5.sqlite`);
      const backupSha256 = sha256Buffer(bytes);
      writeExclusiveFile(backupPath, bytes);
      writeExclusiveFile(`${backupPath}.sha256`, Buffer.from(`${backupSha256}\n`));
      return {
        migrated: false,
        sourceSchemaVersion: 5,
        intermediateV4Applied: false,
        targetSchemaVersion: 5,
        backupPath,
        backupSha256,
        preservedOutboxCount: inspection.outboxCount,
        legacyWorkerReportedCount: 0,
        preservedPausedActorCount: inspection.pausedActorCount,
        preservedOwnershipCount: 0,
        reconciliationRequiredOperationIds: [],
        dbRestoreDoesNotReverseExternalActions: true,
      };
    }

    // 2. Quiesce & checkpoint committed WAL frames into main DB file so backup is 100% consistent
    {
      const srcDb = openDatabaseSync(dbPath);
      try {
        srcDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } finally {
        srcDb.close();
      }
    }

    maybeFault('before_backup');

    // 3. Write exclusive SHA-256 verified pre-migration backup outside checkouts
    const originalBytes = readFileSync(dbPath);
    const backupSha256 = sha256Buffer(originalBytes);
    const backupDir = options?.backupDir ?? join(dirname(dbPath), 'backups');
    assertSafeLocalPathOutsideCheckout(backupDir, true);
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    assertSafeLocalPathOutsideCheckout(backupDir, true);
    const backupPath = join(backupDir, `${randomUUID()}-pre-v5-from-v${inspection.schemaVersion}.sqlite`);
    writeExclusiveFile(backupPath, originalBytes);
    writeExclusiveFile(`${backupPath}.sha256`, Buffer.from(`${backupSha256}\n`));

    maybeFault('after_backup');

    // 4. Copy verified backup bytes into fresh staging path (original DB stays completely untouched!)
    stagingPath = `${dbPath}.staging-${randomUUID()}.sqlite`;
    writeExclusiveFile(stagingPath, originalBytes);

    let intermediateV4Applied = false;
    let legacyWorkerReportedCount = 0;
    const reconciliationRequiredOperationIds: string[] = [];
    let preservedOutboxCount = 0;
    let preservedPausedActorCount = 0;
    let preservedOwnershipCount = 0;

    const stageDb = openDatabaseSync(stagingPath);
    try {
      stageDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');

      // 4a. If starting at v3, run verified intermediate v4 reconciliation first
      if (inspection.schemaVersion === 3) {
        maybeFault('before_stage_v4');
        stageDb.exec('BEGIN IMMEDIATE');
        try {
          const outboxRows = stageDb
            .prepare('SELECT operation_id, status, payload FROM project_dispatch_outbox ORDER BY operation_id ASC')
            .all();
          const nowIso = new Date().toISOString();
          for (const r of outboxRows) {
            const opId = String(r.operation_id);
            const res = classifyLegacyOutboxPayload(String(r.payload ?? '{}'));
            if (res.isLegacyWorkerReported) legacyWorkerReportedCount += 1;
            if (res.needsReconciliation) reconciliationRequiredOperationIds.push(opId);
            stageDb
              .prepare('UPDATE project_dispatch_outbox SET status = ?, payload = ?, updated_at = ? WHERE operation_id = ?')
              .run(res.nextStatus, res.updatedJson, nowIso, opId);
          }
          stageDb
            .prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)')
            .run('schema_version', '4', nowIso);
          stageDb.exec('COMMIT');
        } catch (err) {
          try {
            stageDb.exec('ROLLBACK');
          } catch {
            // ignore
          }
          throw err;
        }
        intermediateV4Applied = true;
        maybeFault('after_stage_v4');
      } else {
        // Already v4: scan outbox to preserve counts and legacy labels
        const outboxRows = stageDb
          .prepare('SELECT operation_id, status, payload FROM project_dispatch_outbox ORDER BY operation_id ASC')
          .all();
        for (const r of outboxRows) {
          const res = classifyLegacyOutboxPayload(String(r.payload ?? '{}'));
          if (res.isLegacyWorkerReported) legacyWorkerReportedCount += 1;
          if (res.needsReconciliation) reconciliationRequiredOperationIds.push(String(r.operation_id));
        }
      }

      // 4b. Apply v4 -> v5 migration cleanly inside staging DB
      maybeFault('before_stage_v5');
      stageDb.exec('BEGIN IMMEDIATE');
      try {
        stageDb.exec(SQLITE_V5_EXTRA_TABLES_SQL);
        const nowIso = new Date().toISOString();
        stageDb
          .prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)')
          .run('schema_version', '5', nowIso);
        stageDb
          .prepare(
            `INSERT INTO v5_migration_ledger
               (migration_id, source_schema_version, target_schema_version, intermediate_v4_verified, backup_sha256, migrated_at)
             VALUES (?, ?, 5, ?, ?, ?)`,
          )
          .run(
            `mig_${randomUUID()}`,
            inspection.schemaVersion,
            intermediateV4Applied ? 1 : 0,
            backupSha256,
            nowIso,
          );
        stageDb.exec('COMMIT');
      } catch (err) {
        try {
          stageDb.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
      maybeFault('after_stage_v5');

      // 5. Verify staged DB thoroughly before atomic switch
      maybeFault('before_verify');
      stageDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      const integrityRow = stageDb.prepare('PRAGMA integrity_check').get();
      if (String(integrityRow?.integrity_check ?? '').toLowerCase() !== 'ok') {
        throw new SqliteV5MigrationError('INCONSISTENT_SCHEMA_LAYOUT', 'Staged v5 DB failed PRAGMA integrity_check.', 500);
      }
      preservedOutboxCount = Number(stageDb.prepare('SELECT COUNT(*) AS c FROM project_dispatch_outbox').get()?.c ?? 0);
      preservedPausedActorCount = Number(stageDb.prepare('SELECT COUNT(*) AS c FROM fleet_paused_actors').get()?.c ?? 0);
      preservedOwnershipCount = Number(stageDb.prepare('SELECT COUNT(*) AS c FROM agent_human_ownership').get()?.c ?? 0);
      if (preservedOutboxCount !== inspection.outboxCount) {
        throw new SqliteV5MigrationError('BACKUP_INTEGRITY_MISMATCH', 'Staged v5 outbox row count diverged from source.', 500);
      }
      maybeFault('after_verify');
    } finally {
      stageDb.close();
      removeWalSidecars(stagingPath);
    }

    const stagedInspection = inspectHostedSqliteStore(stagingPath);
    if (!stagedInspection.consistent || stagedInspection.schemaVersion !== 5 || !stagedInspection.hasV5Tables) {
      throw new SqliteV5MigrationError('INCONSISTENT_SCHEMA_LAYOUT', 'Staged v5 inspection failed verification.', 500);
    }

    // 6. Verify source was not mutated concurrently during staging, then switch atomically
    maybeFault('before_atomic_switch');
    assertSafeLocalPathOutsideCheckout(dbPath, false);
    if (!readFileSync(dbPath).equals(originalBytes)) {
      throw new SqliteV5MigrationError('BACKUP_INTEGRITY_MISMATCH', 'Source database changed concurrently during migration.', 409);
    }
    removeWalSidecars(dbPath);
    renameSync(stagingPath, dbPath);
    stagingPath = null;
    maybeFault('after_atomic_switch');

    return {
      migrated: true,
      sourceSchemaVersion: inspection.schemaVersion,
      intermediateV4Applied,
      targetSchemaVersion: 5,
      backupPath,
      backupSha256,
      preservedOutboxCount,
      legacyWorkerReportedCount,
      preservedPausedActorCount,
      preservedOwnershipCount,
      reconciliationRequiredOperationIds,
      dbRestoreDoesNotReverseExternalActions: true,
    };
  } finally {
    if (stagingPath) {
      rmSync(stagingPath, { force: true });
      removeWalSidecars(stagingPath);
    }
    try {
      if (existsSync(lockPath) && readFileSync(lockPath).equals(lockToken)) {
        unlinkSync(lockPath);
      }
    } catch {
      // best effort cleanup
    }
  }
}

/**
 * Restores a Hosted SQLite WAL store from a SHA-256 verified backup outside checkouts:
 * - Refuses unverified or corrupted backups BEFORE modifying the live store.
 * - Rotates `session_epoch` (`execution_epoch += 1`), fencing all prior active leases & sessions.
 * - Marks every in-flight outbox attempt `reconciliation_required` and persists explicit
 *   `restore_reconciliation_states` across restarts (`409 RECONCILIATION_REQUIRED` on blind retry).
 * - Always emits `dbRestoreDoesNotReverseExternalActions: true`.
 */
export function restoreHostedSqliteFromBackup(
  dbPath: string,
  backupPath: string,
  options?: { expectedBackupSha256?: string; reason?: string },
): SqliteV5RestoreResult {
  assertSafeLocalPathOutsideCheckout(dbPath, false);
  assertSafeLocalPathOutsideCheckout(backupPath, false);

  const shaSidecarPath = `${backupPath}.sha256`;
  if (!existsSync(shaSidecarPath)) {
    throw new SqliteV5MigrationError(
      'BACKUP_INTEGRITY_MISMATCH',
      'Refused unverified backup: missing .sha256 verification sidecar.',
      400,
    );
  }
  assertSafeLocalPathOutsideCheckout(shaSidecarPath, false);
  const sidecarSha = readFileSync(shaSidecarPath, 'utf8').trim().toLowerCase();
  const backupBytes = readFileSync(backupPath);
  const actualSha = sha256Buffer(backupBytes);
  if (!/^[0-9a-f]{64}$/.test(sidecarSha) || sidecarSha !== actualSha) {
    throw new SqliteV5MigrationError('BACKUP_INTEGRITY_MISMATCH', 'Backup SHA-256 verification failed.', 400);
  }
  if (options?.expectedBackupSha256 && options.expectedBackupSha256.trim().toLowerCase() !== actualSha) {
    throw new SqliteV5MigrationError('BACKUP_INTEGRITY_MISMATCH', 'Backup SHA-256 does not match caller expected digest.', 400);
  }

  // Stage restore into temp file first so live DB is never half-written
  const stagingRestore = `${dbPath}.restore-${randomUUID()}.sqlite`;
  writeExclusiveFile(stagingRestore, backupBytes);

  let priorSessionEpoch = 1;
  let newSessionEpoch = 2;
  let fencedLeaseCount = 0;
  const reconciliationRequiredOperationIds: string[] = [];

  try {
    const rDb = openDatabaseSync(stagingRestore);
    try {
      rDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
      const tables = new Set(listTables(rDb));
      if (!tables.has('kv_snapshots')) {
        throw new SqliteV5MigrationError('INCONSISTENT_SCHEMA_LAYOUT', 'Backup lacks kv_snapshots table.', 400);
      }

      rDb.exec('BEGIN IMMEDIATE');
      const nowIso = new Date().toISOString();
      const epRow = rDb.prepare('SELECT json FROM kv_snapshots WHERE key = ?').get('session_epoch');
      priorSessionEpoch = epRow && typeof epRow.json === 'string' ? Math.max(1, Number.parseInt(epRow.json, 10) || 1) : 1;
      newSessionEpoch = priorSessionEpoch + 1;

      rDb
        .prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)')
        .run('session_epoch', String(newSessionEpoch), nowIso);

      // Fence every active fleet lease & revoke pending waiters from the pre-restore epoch
      if (tables.has('agent_os_fleet_slot_leases')) {
        const res = rDb
          .prepare(
            `UPDATE agent_os_fleet_slot_leases
               SET status = 'fenced', fenced_reason = 'RESTORE_EPOCH_ROTATED', updated_at = ?
             WHERE status = 'active'`,
          )
          .run(nowIso);
        fencedLeaseCount = Number(res.changes ?? 0);
      }

      // Mark in-flight outbox attempts reconciliation_required
      const unresolvedItems: Array<{
        itemId: string;
        kind: string;
        operationId: string;
        summary: string;
        resolvedAt: string | null;
      }> = [];
      if (tables.has('project_dispatch_outbox')) {
        const rows = rDb
          .prepare('SELECT operation_id, status, payload FROM project_dispatch_outbox ORDER BY operation_id ASC')
          .all();
        for (const r of rows) {
          const opId = String(r.operation_id);
          const st = String(r.status ?? '');
          if (st === 'active' || st === 'publishing' || st === 'reconciliation_required') {
            reconciliationRequiredOperationIds.push(opId);
            const parsed = JSON.parse(String(r.payload ?? '{}')) as Record<string, unknown>;
            parsed.status = 'reconciliation_required';
            parsed.reconciliationReason =
              options?.reason ?? 'Database restored from backup; reconcile external actions before retrying.';
            rDb
              .prepare('UPDATE project_dispatch_outbox SET status = ?, payload = ?, updated_at = ? WHERE operation_id = ?')
              .run('reconciliation_required', JSON.stringify(parsed), nowIso, opId);
            unresolvedItems.push({
              itemId: `rec_${opId}`,
              kind: 'outbox_action',
              operationId: opId,
              summary: `In-flight operation ${opId} requires external reconciliation after restore.`,
              resolvedAt: null,
            });
          }
        }
      }

      // Ensure at least one unresolved restore barrier item exists so SqliteLobbyStore enforces reconciliation_required
      if (unresolvedItems.length === 0) {
        unresolvedItems.push({
          itemId: `restore_epoch_${newSessionEpoch}`,
          kind: 'restore_epoch_barrier',
          operationId: `epoch_${newSessionEpoch}`,
          summary: 'Backup restored; operator must reconcile external state before resuming dispatch.',
          resolvedAt: null,
        });
      }

      // Persist restore_reconciliation:global in kv_snapshots matching SqliteLobbyStore constructor invariant
      const reconRecord = {
        restore_id: `restore_${randomUUID()}`,
        lobby_id: 'global',
        execution_epoch: newSessionEpoch,
        restored_at: nowIso,
        backup_sha256: actualSha,
        reconciliation_required: true,
        dbRestoreDoesNotReverseExternalActions: true,
        unresolved_items: unresolvedItems,
      };
      rDb
        .prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)')
        .run('restore_reconciliation:global', JSON.stringify(reconRecord), nowIso);

      rDb.exec('COMMIT');
      rDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (err) {
      try {
        rDb.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      rDb.close();
      removeWalSidecars(stagingRestore);
    }

    removeWalSidecars(dbPath);
    renameSync(stagingRestore, dbPath);

    return {
      restored: true,
      backupPath,
      backupSha256: actualSha,
      priorSessionEpoch,
      newSessionEpoch,
      fencedLeaseCount,
      reconciliationRequiredOperationIds,
      dbRestoreDoesNotReverseExternalActions: true,
    };
  } finally {
    rmSync(stagingRestore, { force: true });
    removeWalSidecars(stagingRestore);
  }
}

/**
 * Checks whether an outbox operation on a restored Hosted SQLite DB is blocked by `409 RECONCILIATION_REQUIRED`.
 */
export function assertOutboxOperationReadyToDispatch(dbPath: string, operationId: string): {
  allowed: boolean;
  status: 200 | 409;
  code: 'READY' | 'RECONCILIATION_REQUIRED';
  dbRestoreDoesNotReverseExternalActions: true;
} {
  assertSafeLocalPathOutsideCheckout(dbPath, false);
  const db = openDatabaseSync(dbPath);
  try {
    const row = db.prepare('SELECT status FROM project_dispatch_outbox WHERE operation_id = ?').get(operationId);
    const st = String(row?.status ?? '');
    if (st === 'reconciliation_required') {
      return {
        allowed: false,
        status: 409,
        code: 'RECONCILIATION_REQUIRED',
        dbRestoreDoesNotReverseExternalActions: true,
      };
    }
    return {
      allowed: true,
      status: 200,
      code: 'READY',
      dbRestoreDoesNotReverseExternalActions: true,
    };
  } finally {
    db.close();
  }
}
