// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 57 / Sprint 57.0.3 (`V9-13`, Roadmap §7.1–§7.2) — Opt-In Periodic Consistent
 * Encrypted SQLite → Private Bucket Snapshot & Cold-Start Restore with External-Effect Fencing.
 *
 * Security & recovery invariants:
 * - Strictly OPT-IN (`optIn: true` required); disabled by default.
 * - Captures a transactionally consistent SQLite image including committed uncheckpointed WAL
 *   writes (`VACUUM INTO`), stripping ALL runtime secrets (`agent_cursor_tokens`,
 *   `agent_owner_claim_invites`, `cursor_mac_key`, integration secrets, provider keys, nonces)
 *   AND all `local_only` project payloads BEFORE encryption.
 * - Encrypts plaintext SQLite with AES-256-GCM bound via AAD to `(tenant_id, lobby_id, generation,
 *   schema_version, plaintext_sha256)` and signs the manifest with Ed25519 verified strictly against
 *   independently provisioned trusted public keys (NEVER trusting keys embedded in the bucket).
 * - Retains previous verified generations atomically so a partial upload or crash never corrupts
 *   the last good generation.
 * - Maintains an external `TrustedRecoveryJournal` outside the SQLite rollback domain tracking
 *   highest generation, revocations, consumed invitations, and committed/ambiguous external ops.
 * - On verified cold-start restore (including to an empty host):
 *     1. Rejects stale/downgraded signed snapshots, wrong-tenant objects, partial uploads,
 *        tampered ciphertext/plaintext, untrusted signers, future schemas, and concurrent restores.
 *     2. Rotates execution `epoch` and `cursor_mac_key`, invalidating old sessions, cursors,
 *        invitations, tokens, and active work leases.
 *     3. Revalidates membership & consumption from the external journal without EVER restoring
 *        revoked grants from stale rows.
 *     4. Rebuilds FTS5/search indexes cleanly (`rebuildMessageSearchIndex()`).
 *     5. Persists `reconciliation_required: true` blocking dispatch, retries, and restored
 *        authority (`409 RECONCILIATION_REQUIRED`) across restarts until explicitly reconciled
 *        by an authorized non-revoked operator, with `dbRestoreDoesNotReverseExternalActions: true`.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { SqliteLobbyStore } from './sqlite-store.js';

const require = createRequire(import.meta.url);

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

function openSqliteSync(dbPath: string): DatabaseSyncLike {
  const mod = require('node:sqlite') as { DatabaseSync: new (path: string) => DatabaseSyncLike };
  return new mod.DatabaseSync(dbPath);
}

export const BUCKET_SNAPSHOT_FORMAT = 'agent-os-bucket-snapshot-v1' as const;
export const MIN_SUPPORTED_RESTORE_SCHEMA = 3;
export const MAX_SUPPORTED_RESTORE_SCHEMA = 4;

export class BucketSnapshotError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(`${code}: ${message}`);
    this.name = 'BucketSnapshotError';
    this.code = code;
    this.status = status;
  }
}

export interface BucketSnapshotManifest {
  format: typeof BUCKET_SNAPSHOT_FORMAT;
  tenant_id: string;
  lobby_id: string;
  generation: number;
  previous_generation: number | null;
  schema_version: number;
  plaintext_sha256: string;
  ciphertext_sha256: string;
  plaintext_bytes: number;
  ciphertext_bytes: number;
  iv_b64: string;
  auth_tag_b64: string;
  created_at: string;
  periodic_rpo_seconds: number;
  dbRestoreDoesNotReverseExternalActions: true;
  stripped_categories: string[];
  signer_key_id: string;
  signature_b64: string;
}

export interface ExternalOperationJournalEntry {
  operationId: string;
  kind: 'external_charge' | 'pr_publish' | 'message_post' | 'provider_call';
  externalRef: string;
  status: 'committed' | 'ambiguous_timeout';
  committedAt: string;
  requestId?: string;
}

export interface RestoreUnresolvedItem {
  id: string;
  kind: 'external_operation' | 'in_flight_outbox' | 'post_snapshot_commit' | 'ambiguous_timeout' | 'restored_authority';
  reason: string;
  externalRef?: string;
  resolvedAt?: string;
  resolvedBy?: string;
  resolution?: string;
}

export interface RestoreReconciliationState {
  reconciliation_required: boolean;
  execution_epoch: number;
  restored_generation: number | null;
  last_verified_recovery_point: {
    generation: number;
    snapshot_created_at: string;
    restored_at: string;
    periodic_rpo_seconds: number;
    dbRestoreDoesNotReverseExternalActions: true;
  } | null;
  unresolved_items: RestoreUnresolvedItem[];
  dbRestoreDoesNotReverseExternalActions: true;
}

export interface TrustedRecoveryJournalData {
  version: 1;
  tenant_id: string;
  lobby_id: string;
  highest_published_generation: number;
  highest_restored_generation: number;
  execution_epoch: number;
  revoked_principals: Record<string, { revoked_at: string; reason: string }>;
  consumed_invites: Record<string, { consumed_at: string; consumed_by: string }>;
  committed_external_ops: ExternalOperationJournalEntry[];
  last_verified_recovery_point: RestoreReconciliationState['last_verified_recovery_point'];
  reconciliation_required: boolean;
}

export interface SnapshotObjectBucket {
  putObject(key: string, data: Buffer): Promise<void>;
  getObject(key: string): Promise<Buffer | null>;
  deleteObject(key: string): Promise<void>;
  listKeys(prefix?: string): Promise<string[]>;
}

/**
 * Atomic local filesystem implementation of `SnapshotObjectBucket` (S3-compatible key layout).
 * Uses write-temp -> fsync -> atomic rename so crashes never leave half-written objects at live keys.
 */
export class FilesystemSnapshotBucket implements SnapshotObjectBucket {
  constructor(private readonly rootDir: string) {
    mkdirSync(rootDir, { recursive: true });
  }

  private resolveKeyPath(key: string): string {
    const clean = key.replace(/^\/+/, '');
    if (!clean || clean.includes('..') || clean.includes('\0')) {
      throw new BucketSnapshotError('INVALID_BUCKET_KEY', `Invalid bucket object key "${key}".`, 400);
    }
    return join(this.rootDir, clean);
  }

  async putObject(key: string, data: Buffer): Promise<void> {
    const target = this.resolveKeyPath(key);
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  }

  async getObject(key: string): Promise<Buffer | null> {
    const target = this.resolveKeyPath(key);
    if (!existsSync(target)) return null;
    return readFileSync(target);
  }

  async deleteObject(key: string): Promise<void> {
    const target = this.resolveKeyPath(key);
    if (existsSync(target)) {
      rmSync(target, { force: true });
    }
  }

  async listKeys(prefix = ''): Promise<string[]> {
    const out: string[] = [];
    const { readdirSync, statSync } = await import('node:fs');
    const walk = (dir: string, relBase: string) => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const rel = relBase ? `${relBase}/${entry}` : entry;
        const st = statSync(full);
        if (st.isDirectory()) walk(full, rel);
        else if (!entry.endsWith('.tmp') && (!prefix || rel.startsWith(prefix))) out.push(rel);
      }
    };
    walk(this.rootDir, '');
    return out.sort();
  }
}

/**
 * External trusted recovery journal persisted OUTSIDE the SQLite rollback domain.
 */
export class TrustedRecoveryJournal {
  constructor(
    private readonly journalFilePath: string,
    private readonly tenantId: string,
    private readonly lobbyId: string,
  ) {}

  read(): TrustedRecoveryJournalData {
    if (!existsSync(this.journalFilePath)) {
      return {
        version: 1,
        tenant_id: this.tenantId,
        lobby_id: this.lobbyId,
        highest_published_generation: 0,
        highest_restored_generation: 0,
        execution_epoch: 1,
        revoked_principals: {},
        consumed_invites: {},
        committed_external_ops: [],
        last_verified_recovery_point: null,
        reconciliation_required: false,
      };
    }
    const parsed = JSON.parse(readFileSync(this.journalFilePath, 'utf8')) as TrustedRecoveryJournalData;
    if (parsed.tenant_id !== this.tenantId || parsed.lobby_id !== this.lobbyId) {
      throw new BucketSnapshotError(
        'BUCKET_SNAPSHOT_TENANT_MISMATCH',
        `External recovery journal belongs to (${parsed.tenant_id}/${parsed.lobby_id}), expected (${this.tenantId}/${this.lobbyId}).`,
        403,
      );
    }
    return parsed;
  }

  private write(data: TrustedRecoveryJournalData): void {
    mkdirSync(dirname(this.journalFilePath), { recursive: true });
    const tmp = `${this.journalFilePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.journalFilePath);
  }

  recordPublishedGeneration(generation: number): TrustedRecoveryJournalData {
    const cur = this.read();
    cur.highest_published_generation = Math.max(cur.highest_published_generation, generation);
    this.write(cur);
    return cur;
  }

  recordRevokedPrincipal(principalId: string, reason: string, revokedAt = new Date().toISOString()): TrustedRecoveryJournalData {
    const cur = this.read();
    cur.revoked_principals[principalId] = { revoked_at: revokedAt, reason };
    this.write(cur);
    return cur;
  }

  recordConsumedInvite(inviteId: string, consumedBy: string, consumedAt = new Date().toISOString()): TrustedRecoveryJournalData {
    const cur = this.read();
    cur.consumed_invites[inviteId] = { consumed_at: consumedAt, consumed_by: consumedBy };
    this.write(cur);
    return cur;
  }

  recordExternalOperation(entry: ExternalOperationJournalEntry): TrustedRecoveryJournalData {
    const cur = this.read();
    const idx = cur.committed_external_ops.findIndex((o) => o.operationId === entry.operationId);
    if (idx >= 0) cur.committed_external_ops[idx] = entry;
    else cur.committed_external_ops.push(entry);
    this.write(cur);
    return cur;
  }

  recordRestoredGeneration(input: {
    generation: number;
    snapshotCreatedAt: string;
    restoredAt: string;
    periodicRpoSeconds: number;
  }): TrustedRecoveryJournalData {
    const cur = this.read();
    cur.highest_restored_generation = Math.max(cur.highest_restored_generation, input.generation);
    cur.execution_epoch += 1;
    cur.reconciliation_required = true;
    cur.last_verified_recovery_point = {
      generation: input.generation,
      snapshot_created_at: input.snapshotCreatedAt,
      restored_at: input.restoredAt,
      periodic_rpo_seconds: input.periodicRpoSeconds,
      dbRestoreDoesNotReverseExternalActions: true,
    };
    this.write(cur);
    return cur;
  }

  markReconciled(): TrustedRecoveryJournalData {
    const cur = this.read();
    cur.reconciliation_required = false;
    this.write(cur);
    return cur;
  }
}

function sha256Buf(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function canonicalManifestSigningPayload(manifest: Omit<BucketSnapshotManifest, 'signature_b64'>): Buffer {
  const ordered = {
    auth_tag_b64: manifest.auth_tag_b64,
    ciphertext_bytes: manifest.ciphertext_bytes,
    ciphertext_sha256: manifest.ciphertext_sha256,
    created_at: manifest.created_at,
    dbRestoreDoesNotReverseExternalActions: manifest.dbRestoreDoesNotReverseExternalActions,
    format: manifest.format,
    generation: manifest.generation,
    iv_b64: manifest.iv_b64,
    lobby_id: manifest.lobby_id,
    periodic_rpo_seconds: manifest.periodic_rpo_seconds,
    plaintext_bytes: manifest.plaintext_bytes,
    plaintext_sha256: manifest.plaintext_sha256,
    previous_generation: manifest.previous_generation,
    schema_version: manifest.schema_version,
    signer_key_id: manifest.signer_key_id,
    stripped_categories: manifest.stripped_categories,
    tenant_id: manifest.tenant_id,
  };
  return Buffer.from(JSON.stringify(ordered), 'utf8');
}

function snapshotAad(input: {
  tenantId: string;
  lobbyId: string;
  generation: number;
  schemaVersion: number;
  plaintextSha256: string;
}): Buffer {
  return Buffer.from(
    `${BUCKET_SNAPSHOT_FORMAT}|${input.tenantId}|${input.lobbyId}|${input.generation}|${input.schemaVersion}|${input.plaintextSha256}`,
    'utf8',
  );
}

function keyPrefix(tenantId: string, lobbyId: string): string {
  const safeTenant = tenantId.replace(/[^A-Za-z0-9._-]/g, '_');
  const safeLobby = lobbyId.replace(/[^A-Za-z0-9._-]/g, '_');
  return `tenants/${safeTenant}/lobbies/${safeLobby}`;
}

export function snapshotObjectKeys(tenantId: string, lobbyId: string, generation: number) {
  const base = keyPrefix(tenantId, lobbyId);
  return {
    latestKey: `${base}/latest.json`,
    ciphertextKey: `${base}/generations/gen-${generation}.enc`,
    manifestKey: `${base}/generations/gen-${generation}.manifest.json`,
  };
}

function escapeSqlSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

function scrubStagedSnapshotDatabase(stagedDbPath: string): { schemaVersion: number; strippedCategories: string[] } {
  const db = openSqliteSync(stagedDbPath);
  const strippedCategories = [
    'agent_cursor_tokens',
    'agent_owner_claim_invites',
    'cursor_mac_key',
    'integration_secrets',
    'provider_keys',
    'nonces',
    'local_only_payloads',
  ];
  try {
    db.exec('PRAGMA journal_mode = DELETE');
    const verRow = db.prepare('SELECT json FROM kv_snapshots WHERE key = ?').get('schema_version');
    const schemaVersion = verRow ? Number.parseInt(String(verRow.json), 10) : 3;
    if (!Number.isInteger(schemaVersion) || schemaVersion < MIN_SUPPORTED_RESTORE_SCHEMA || schemaVersion > MAX_SUPPORTED_RESTORE_SCHEMA) {
      throw new BucketSnapshotError(
        'BUCKET_SNAPSHOT_FUTURE_SCHEMA',
        `Unsupported SQLite schema_version ${schemaVersion}; supported range is ${MIN_SUPPORTED_RESTORE_SCHEMA}..${MAX_SUPPORTED_RESTORE_SCHEMA}.`,
        409,
      );
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      // 1. Strip transient credential verifiers and MAC keys
      for (const tbl of ['agent_cursor_tokens', 'agent_owner_claim_invites']) {
        try {
          db.exec(`DELETE FROM ${tbl}`);
        } catch {
          // table may not exist in older fixture
        }
      }
      db.prepare('DELETE FROM kv_snapshots WHERE key = ?').run('cursor_mac_key');

      // 2. Identify local_only projects and scrub them + secrets/providerKeys/nonces from kv_snapshots('state')
      const localOnlyProjectIds = new Set<string>();
      const localOnlyRoomIds = new Set<string>();
      const stateRow = db.prepare('SELECT json FROM kv_snapshots WHERE key = ?').get('state');
      if (stateRow && typeof stateRow.json === 'string') {
        const parsed = JSON.parse(stateRow.json) as Record<string, any>;
        parsed.secrets = [];
        parsed.providerKeys = [];
        parsed.agentOwnerClaimInvites = [];
        parsed.agentCursorTokens = [];
        parsed.nonces = [];

        if (Array.isArray(parsed.projects)) {
          parsed.projects = parsed.projects.filter((entry: [string, any]) => {
            const p = entry?.[1];
            const isLocalOnly = Boolean(
              p?.local_only === true ||
              p?.data_boundary === 'local_only' ||
              p?.storage_boundary === 'local_only',
            );
            if (isLocalOnly && p?.project_id) {
              localOnlyProjectIds.add(String(p.project_id));
              if (p.root_thread_id) localOnlyRoomIds.add(String(p.root_thread_id));
              return false;
            }
            return true;
          });
        }
        if (Array.isArray(parsed.projectOutbox)) {
          parsed.projectOutbox = parsed.projectOutbox.filter((entry: [string, any]) => {
            const o = entry?.[1];
            if (!o) return false;
            if (o.local_only === true || localOnlyProjectIds.has(String(o.project_id ?? ''))) {
              if (o.child_thread_id) localOnlyRoomIds.add(String(o.child_thread_id));
              return false;
            }
            return true;
          });
        }
        if (Array.isArray(parsed.projectContextItems)) {
          parsed.projectContextItems = parsed.projectContextItems.filter((entry: [string, any]) => {
            const ci = entry?.[1];
            return !localOnlyProjectIds.has(String(ci?.project_id ?? ''));
          });
        }
        if (Array.isArray(parsed.projectPlans)) {
          parsed.projectPlans = parsed.projectPlans.filter((entry: [string, any]) => {
            const pl = entry?.[1];
            return !localOnlyProjectIds.has(String(pl?.project_id ?? ''));
          });
        }
        if (Array.isArray(parsed.lobbies)) {
          for (const lob of parsed.lobbies) {
            if (Array.isArray(lob.rooms)) {
              lob.rooms = lob.rooms.filter((entry: [string, any]) => {
                const rm = entry?.[1];
                const isLocal = Boolean(
                  localOnlyProjectIds.has(String(rm?.project_id ?? '')) ||
                  localOnlyRoomIds.has(String(rm?.room_id ?? entry?.[0] ?? '')),
                );
                if (isLocal && rm?.room_id) localOnlyRoomIds.add(String(rm.room_id));
                return !isLocal;
              });
            }
            if (Array.isArray(lob.messages)) {
              lob.messages = lob.messages.filter((m: any) => !localOnlyRoomIds.has(String(m?.thread_id ?? m?.room_id ?? '')));
            }
          }
        }
        db.prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)').run(
          'state',
          JSON.stringify(parsed),
          new Date().toISOString(),
        );
      }

      // Also scrub local_only rows from indexed tables
      try {
        const projRows = db.prepare('SELECT project_id, payload FROM projects').all();
        for (const row of projRows) {
          const p = JSON.parse(String(row.payload));
          if (p?.local_only === true || p?.data_boundary === 'local_only' || p?.storage_boundary === 'local_only') {
            localOnlyProjectIds.add(String(row.project_id));
            if (p.root_thread_id) localOnlyRoomIds.add(String(p.root_thread_id));
          }
        }
      } catch {
        // ignore if table absent
      }
      for (const pid of localOnlyProjectIds) {
        for (const sql of [
          'DELETE FROM projects WHERE project_id = ?',
          'DELETE FROM project_members WHERE project_id = ?',
          'DELETE FROM project_context_items WHERE project_id = ?',
          'DELETE FROM project_dispatch_outbox WHERE project_id = ?',
          'DELETE FROM project_rooms WHERE project_id = ?',
          'DELETE FROM tasks WHERE project_id = ?',
          'DELETE FROM lobby_requests WHERE project_id = ?',
        ]) {
          try {
            db.prepare(sql).run(pid);
          } catch {
            // ignore
          }
        }
      }
      try {
        // Scrub any individual outbox rows marked local_only=true
        const obRows = db.prepare('SELECT operation_id, payload FROM project_dispatch_outbox').all();
        for (const row of obRows) {
          const o = JSON.parse(String(row.payload));
          if (o?.local_only === true) {
            if (o.child_thread_id) localOnlyRoomIds.add(String(o.child_thread_id));
            db.prepare('DELETE FROM project_dispatch_outbox WHERE operation_id = ?').run(String(row.operation_id));
          }
        }
      } catch {
        // ignore
      }
      for (const rid of localOnlyRoomIds) {
        for (const sql of [
          'DELETE FROM messages WHERE room_id = ?',
          'DELETE FROM agent_cursor_events WHERE room_id = ?',
          'DELETE FROM thread_reactions WHERE thread_id = ?',
          'DELETE FROM thread_mentions WHERE thread_id = ?',
          'DELETE FROM thread_saved_pins WHERE thread_id = ?',
          'DELETE FROM thread_notification_prefs WHERE thread_id = ?',
          'DELETE FROM thread_attachments WHERE thread_id = ?',
        ]) {
          try {
            db.prepare(sql).run(rid);
          } catch {
            // ignore
          }
        }
      }
      // Drop FTS5 shadow data before snapshotting (always rebuilt cleanly on cold-start restore!)
      try {
        db.exec('DELETE FROM messages_fts');
      } catch {
        // ignore if FTS not present
      }

      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }

    // Reclaim scrubbed pages so zero scrubbed bytes remain in free pages of the snapshot file.
    db.exec('VACUUM');
    return { schemaVersion, strippedCategories };
  } finally {
    db.close();
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${stagedDbPath}${suffix}`;
      if (existsSync(sidecar)) {
        try {
          rmSync(sidecar, { force: true });
        } catch {
          // ignore
        }
      }
    }
  }
}

export interface ExportBucketSnapshotOptions {
  optIn: boolean;
  sourceDbPath: string;
  stagingDir: string;
  bucket: SnapshotObjectBucket;
  journal: TrustedRecoveryJournal;
  tenantId: string;
  lobbyId: string;
  encryptionKey: Buffer;
  signingPrivateKeyPem: string;
  signerKeyId: string;
  periodicRpoSeconds?: number;
  retainGenerations?: number;
  nowMs?: number;
  /** Fault injection hook for verification tests. */
  injectFault?: 'partial_upload_before_manifest' | 'partial_upload_before_latest';
}

export interface ExportBucketSnapshotResult {
  manifest: BucketSnapshotManifest;
  keys: ReturnType<typeof snapshotObjectKeys>;
  retainedGenerations: number[];
}

export async function exportEncryptedBucketSnapshot(
  opts: ExportBucketSnapshotOptions,
): Promise<ExportBucketSnapshotResult> {
  if (opts.optIn !== true) {
    throw new BucketSnapshotError(
      'BUCKET_SNAPSHOT_OPT_IN_REQUIRED',
      'Periodic bucket snapshots are strictly opt-in and disabled by default.',
      403,
    );
  }
  if (!Buffer.isBuffer(opts.encryptionKey) || opts.encryptionKey.byteLength !== 32) {
    throw new BucketSnapshotError(
      'BUCKET_SNAPSHOT_KEY_INVALID',
      'AES-256-GCM snapshot encryption key must be exactly 32 bytes.',
      400,
    );
  }
  if (!existsSync(opts.sourceDbPath)) {
    throw new BucketSnapshotError('SOURCE_DB_MISSING', `SQLite source database not found at ${opts.sourceDbPath}.`, 404);
  }

  mkdirSync(opts.stagingDir, { recursive: true });
  const stagedPath = join(opts.stagingDir, `stage-${Date.now()}-${randomUUID().slice(0, 8)}.sqlite`);

  try {
    // 1. Consistent SQLite copy capturing all committed WAL writes via VACUUM INTO.
    const srcDb = openSqliteSync(opts.sourceDbPath);
    try {
      srcDb.exec('PRAGMA busy_timeout = 5000');
      try {
        srcDb.exec(`VACUUM INTO '${escapeSqlSingleQuoted(stagedPath)}'`);
      } catch {
        srcDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        copyFileSync(opts.sourceDbPath, stagedPath);
      }
    } finally {
      srcDb.close();
    }

    // 2. Scrub runtime secrets & local_only payloads BEFORE encryption!
    const { schemaVersion, strippedCategories } = scrubStagedSnapshotDatabase(stagedPath);
    const plaintext = readFileSync(stagedPath);
    const plaintextSha256 = sha256Buf(plaintext);

    // 3. Determine monotonic next generation
    const journalState = opts.journal.read();
    const latestPointerKey = `${keyPrefix(opts.tenantId, opts.lobbyId)}/latest.json`;
    const latestRaw = await opts.bucket.getObject(latestPointerKey);
    const prevBucketGen = latestRaw ? Number((JSON.parse(latestRaw.toString('utf8')) as { generation?: number }).generation ?? 0) : 0;
    const prevGen = Math.max(journalState.highest_published_generation, prevBucketGen);
    const generation = prevGen + 1;

    // 4. Encrypt with AES-256-GCM bound to tenant/lobby/generation/schema/digest via AAD
    const iv = randomBytes(12);
    const aad = snapshotAad({
      tenantId: opts.tenantId,
      lobbyId: opts.lobbyId,
      generation,
      schemaVersion,
      plaintextSha256,
    });
    const cipher = createCipheriv('aes-256-gcm', opts.encryptionKey, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const ciphertextSha256 = sha256Buf(ciphertext);

    const createdAt = new Date(opts.nowMs ?? Date.now()).toISOString();
    const unsignedManifest: Omit<BucketSnapshotManifest, 'signature_b64'> = {
      format: BUCKET_SNAPSHOT_FORMAT,
      tenant_id: opts.tenantId,
      lobby_id: opts.lobbyId,
      generation,
      previous_generation: prevGen > 0 ? prevGen : null,
      schema_version: schemaVersion,
      plaintext_sha256: plaintextSha256,
      ciphertext_sha256: ciphertextSha256,
      plaintext_bytes: plaintext.byteLength,
      ciphertext_bytes: ciphertext.byteLength,
      iv_b64: iv.toString('base64'),
      auth_tag_b64: authTag.toString('base64'),
      created_at: createdAt,
      periodic_rpo_seconds: Math.max(10, Math.floor(opts.periodicRpoSeconds ?? 300)),
      dbRestoreDoesNotReverseExternalActions: true,
      stripped_categories: strippedCategories,
      signer_key_id: opts.signerKeyId,
    };

    const privKey = createPrivateKey(opts.signingPrivateKeyPem);
    const sig = cryptoSign(null, canonicalManifestSigningPayload(unsignedManifest), privKey);
    const manifest: BucketSnapshotManifest = {
      ...unsignedManifest,
      signature_b64: sig.toString('base64'),
    };

    const keys = snapshotObjectKeys(opts.tenantId, opts.lobbyId, generation);

    // 5. Staged upload: ciphertext -> manifest -> latest.json (retaining previous verified generation!)
    await opts.bucket.putObject(keys.ciphertextKey, ciphertext);
    if (opts.injectFault === 'partial_upload_before_manifest') {
      throw new BucketSnapshotError(
        'INJECTED_PARTIAL_UPLOAD',
        'Simulated crash after ciphertext upload before manifest write.',
        500,
      );
    }
    await opts.bucket.putObject(keys.manifestKey, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
    if (opts.injectFault === 'partial_upload_before_latest') {
      throw new BucketSnapshotError(
        'INJECTED_PARTIAL_UPLOAD',
        'Simulated crash after manifest upload before latest pointer update.',
        500,
      );
    }
    await opts.bucket.putObject(
      keys.latestKey,
      Buffer.from(
        JSON.stringify(
          {
            generation,
            manifest_key: keys.manifestKey,
            ciphertext_key: keys.ciphertextKey,
            created_at: createdAt,
          },
          null,
          2,
        ),
        'utf8',
      ),
    );

    opts.journal.recordPublishedGeneration(generation);

    // Retain at least 2 generations (current + prior verified generation)
    const retainCount = Math.max(2, Math.floor(opts.retainGenerations ?? 2));
    const genPrefix = `${keyPrefix(opts.tenantId, opts.lobbyId)}/generations/`;
    const allGenKeys = await opts.bucket.listKeys(genPrefix);
    const gens = [
      ...new Set(
        allGenKeys
          .map((k) => k.match(/gen-(\d+)\.manifest\.json$/)?.[1])
          .filter((x): x is string => Boolean(x))
          .map((n) => Number.parseInt(n, 10)),
      ),
    ].sort((a, b) => b - a);
    const retained = gens.slice(0, retainCount);
    const drop = gens.slice(retainCount);
    for (const oldGen of drop) {
      const oldKeys = snapshotObjectKeys(opts.tenantId, opts.lobbyId, oldGen);
      await opts.bucket.deleteObject(oldKeys.ciphertextKey);
      await opts.bucket.deleteObject(oldKeys.manifestKey);
    }

    return { manifest, keys, retainedGenerations: retained };
  } finally {
    if (existsSync(stagedPath)) {
      try {
        rmSync(stagedPath, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

export interface RestoreBucketSnapshotOptions {
  targetDbPath: string;
  stagingDir: string;
  bucket: SnapshotObjectBucket;
  journal: TrustedRecoveryJournal;
  expectedTenantId: string;
  expectedLobbyId: string;
  encryptionKey: Buffer;
  /** Independently provisioned trusted Ed25519 public keys keyed by signer_key_id. */
  trustedPublicKeysById: Record<string, string>;
  /** Optional explicit generation override (defaults to latest.json pointer). */
  requestedGeneration?: number;
  nowMs?: number;
  /** Test hook: pause briefly while holding restore lock to exercise concurrent recovery refusal. */
  holdLockMs?: number;
}

export interface RestoreBucketSnapshotResult {
  manifest: BucketSnapshotManifest;
  reconciliationState: RestoreReconciliationState;
  rebuiltSearchRows: number;
  fencedOutboxCount: number;
  revalidatedRevokedPrincipals: string[];
  dbRestoreDoesNotReverseExternalActions: true;
}

export async function restoreEncryptedBucketSnapshot(
  opts: RestoreBucketSnapshotOptions,
): Promise<RestoreBucketSnapshotResult> {
  if (!Buffer.isBuffer(opts.encryptionKey) || opts.encryptionKey.byteLength !== 32) {
    throw new BucketSnapshotError('BUCKET_SNAPSHOT_KEY_INVALID', 'AES-256-GCM decryption key must be 32 bytes.', 400);
  }
  mkdirSync(dirname(opts.targetDbPath), { recursive: true });
  mkdirSync(opts.stagingDir, { recursive: true });

  // Acquire exclusive cross-process/concurrent recovery lock!
  const lockPath = `${opts.targetDbPath}.restore.lock`;
  let lockFd: number | null = null;
  try {
    lockFd = openSync(lockPath, 'wx', 0o600);
    writeFileSync(lockFd, `${process.pid}:${Date.now()}`, 'utf8');
  } catch (err: any) {
    if (err?.code === 'EEXIST') {
      throw new BucketSnapshotError(
        'BUCKET_SNAPSHOT_CONCURRENT_RECOVERY',
        'Another bucket snapshot recovery attempt is already in progress.',
        409,
      );
    }
    throw err;
  }

  const stagedRestorePath = join(opts.stagingDir, `restore-${Date.now()}-${randomUUID().slice(0, 8)}.sqlite`);
  try {
    if (opts.holdLockMs && opts.holdLockMs > 0) {
      await new Promise((r) => setTimeout(r, opts.holdLockMs));
    }

    // 1. Resolve target generation & load manifest + ciphertext
    let generation = opts.requestedGeneration;
    if (generation === undefined) {
      const latestRaw = await opts.bucket.getObject(`${keyPrefix(opts.expectedTenantId, opts.expectedLobbyId)}/latest.json`);
      if (!latestRaw) {
        throw new BucketSnapshotError('BUCKET_SNAPSHOT_INCOMPLETE_OR_CORRUPT', 'No verified latest snapshot pointer found in bucket.', 404);
      }
      const parsedLatest = JSON.parse(latestRaw.toString('utf8')) as { generation?: number };
      if (!Number.isInteger(parsedLatest.generation) || (parsedLatest.generation ?? 0) < 1) {
        throw new BucketSnapshotError('BUCKET_SNAPSHOT_INCOMPLETE_OR_CORRUPT', 'Malformed latest snapshot pointer.', 409);
      }
      generation = parsedLatest.generation!;
    }

    const keys = snapshotObjectKeys(opts.expectedTenantId, opts.expectedLobbyId, generation);
    const manifestRaw = await opts.bucket.getObject(keys.manifestKey);
    const ciphertextRaw = await opts.bucket.getObject(keys.ciphertextKey);
    if (!manifestRaw || !ciphertextRaw) {
      throw new BucketSnapshotError(
        'BUCKET_SNAPSHOT_INCOMPLETE_OR_CORRUPT',
        `Snapshot generation ${generation} is missing manifest or ciphertext (partial upload).`,
        409,
      );
    }

    let manifest: BucketSnapshotManifest;
    try {
      manifest = JSON.parse(manifestRaw.toString('utf8')) as BucketSnapshotManifest;
    } catch {
      throw new BucketSnapshotError('BUCKET_SNAPSHOT_INCOMPLETE_OR_CORRUPT', 'Snapshot manifest JSON is corrupted.', 409);
    }

    // 2. Verify independently provisioned trusted Ed25519 signer BEFORE trusting any field!
    if (manifest.format !== BUCKET_SNAPSHOT_FORMAT || typeof manifest.signer_key_id !== 'string' || typeof manifest.signature_b64 !== 'string') {
      throw new BucketSnapshotError('BUCKET_SNAPSHOT_INCOMPLETE_OR_CORRUPT', 'Invalid snapshot manifest format.', 409);
    }
    const trustedPubPem = opts.trustedPublicKeysById[manifest.signer_key_id];
    if (!trustedPubPem) {
      throw new BucketSnapshotError(
        'BUCKET_SNAPSHOT_UNTRUSTED_SIGNER',
        `Snapshot signer "${manifest.signer_key_id}" is not in the independently provisioned trusted key set.`,
        403,
      );
    }
    const { signature_b64, ...unsignedPart } = manifest;
    const sigOk = cryptoVerify(
      null,
      canonicalManifestSigningPayload(unsignedPart),
      createPublicKey(trustedPubPem),
      Buffer.from(signature_b64, 'base64'),
    );
    if (!sigOk) {
      throw new BucketSnapshotError('BUCKET_SNAPSHOT_SIGNATURE_INVALID', 'Snapshot manifest Ed25519 signature verification failed.', 403);
    }

    // 3. Enforce tenant/lobby binding, schema range, and external generation floor (reject stale signed snapshots!)
    if (manifest.tenant_id !== opts.expectedTenantId || manifest.lobby_id !== opts.expectedLobbyId) {
      throw new BucketSnapshotError(
        'BUCKET_SNAPSHOT_TENANT_MISMATCH',
        `Snapshot bound to (${manifest.tenant_id}/${manifest.lobby_id}), expected (${opts.expectedTenantId}/${opts.expectedLobbyId}).`,
        403,
      );
    }
    if (manifest.generation !== generation) {
      throw new BucketSnapshotError(
        'BUCKET_SNAPSHOT_STALE_GENERATION',
        `Manifest generation ${manifest.generation} does not match object generation ${generation}.`,
        409,
      );
    }
    const journalBefore = opts.journal.read();
    const minAcceptableGen = Math.max(journalBefore.highest_published_generation, journalBefore.highest_restored_generation);
    if (manifest.generation < minAcceptableGen) {
      throw new BucketSnapshotError(
        'BUCKET_SNAPSHOT_STALE_GENERATION',
        `Refusing stale signed snapshot generation ${manifest.generation}; external trusted journal requires >= ${minAcceptableGen}.`,
        409,
      );
    }
    if (
      !Number.isInteger(manifest.schema_version) ||
      manifest.schema_version < MIN_SUPPORTED_RESTORE_SCHEMA ||
      manifest.schema_version > MAX_SUPPORTED_RESTORE_SCHEMA
    ) {
      throw new BucketSnapshotError(
        'BUCKET_SNAPSHOT_FUTURE_SCHEMA',
        `Refusing incompatible snapshot schema_version ${manifest.schema_version} (supported ${MIN_SUPPORTED_RESTORE_SCHEMA}..${MAX_SUPPORTED_RESTORE_SCHEMA}).`,
        409,
      );
    }

    // 4. Verify ciphertext digest & decrypt AES-256-GCM + verify plaintext digest
    if (ciphertextRaw.byteLength !== manifest.ciphertext_bytes || sha256Buf(ciphertextRaw) !== manifest.ciphertext_sha256) {
      throw new BucketSnapshotError('BUCKET_SNAPSHOT_DIGEST_MISMATCH', 'Snapshot ciphertext SHA-256 digest mismatch.', 409);
    }
    let plaintext: Buffer;
    try {
      const iv = Buffer.from(manifest.iv_b64, 'base64');
      const authTag = Buffer.from(manifest.auth_tag_b64, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', opts.encryptionKey, iv);
      decipher.setAAD(
        snapshotAad({
          tenantId: manifest.tenant_id,
          lobbyId: manifest.lobby_id,
          generation: manifest.generation,
          schemaVersion: manifest.schema_version,
          plaintextSha256: manifest.plaintext_sha256,
        }),
      );
      decipher.setAuthTag(authTag);
      plaintext = Buffer.concat([decipher.update(ciphertextRaw), decipher.final()]);
    } catch {
      throw new BucketSnapshotError('BUCKET_SNAPSHOT_DECRYPT_FAILED', 'AES-256-GCM authentication or decryption failed.', 403);
    }
    if (plaintext.byteLength !== manifest.plaintext_bytes || sha256Buf(plaintext) !== manifest.plaintext_sha256) {
      throw new BucketSnapshotError('BUCKET_SNAPSHOT_DIGEST_MISMATCH', 'Decrypted plaintext SQLite SHA-256 digest mismatch.', 409);
    }

    // 5. Stage restored SQLite DB and apply Section 7.2 post-restore fencing BEFORE swapping live!
    writeFileSync(stagedRestorePath, plaintext);
    const restoredAt = new Date(opts.nowMs ?? Date.now()).toISOString();
    const journalAfter = opts.journal.recordRestoredGeneration({
      generation: manifest.generation,
      snapshotCreatedAt: manifest.created_at,
      restoredAt,
      periodicRpoSeconds: manifest.periodic_rpo_seconds,
    });

    const unresolvedItems: RestoreUnresolvedItem[] = [];
    const revalidatedRevokedPrincipals: string[] = [];
    let fencedOutboxCount = 0;
    let rebuiltSearchRows = 0;

    // 5a. Low-level SQL fencing (rotate epoch/keys, clear old sessions/tokens/invites, bump ownership epochs, fence outbox, reapply revocations)
    const rawDb = openSqliteSync(stagedRestorePath);
    try {
      const actualVerRow = rawDb.prepare('SELECT json FROM kv_snapshots WHERE key = ?').get('schema_version');
      const actualSchemaVer = actualVerRow ? Number.parseInt(String(actualVerRow.json), 10) : 3;
      if (actualSchemaVer !== manifest.schema_version) {
        throw new BucketSnapshotError(
          'BUCKET_SNAPSHOT_FUTURE_SCHEMA',
          `Snapshot internal schema_version (${actualSchemaVer}) disagrees with manifest (${manifest.schema_version}).`,
          409,
        );
      }
      rawDb.exec('BEGIN IMMEDIATE');
      try {
        // Invalidate ALL pre-restore tokens, claim invites, and cursor MAC key
        try { rawDb.exec('DELETE FROM agent_cursor_tokens'); } catch { /* ignore */ }
        try { rawDb.exec('DELETE FROM agent_owner_claim_invites'); } catch { /* ignore */ }
        rawDb.prepare('DELETE FROM kv_snapshots WHERE key = ?').run('cursor_mac_key');
        rawDb
          .prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)')
          .run('execution_epoch', String(journalAfter.execution_epoch), restoredAt);
        rawDb
          .prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)')
          .run('session_epoch', String(journalAfter.execution_epoch), restoredAt);

        // Bump ownership_epoch on all agent ownership records so pre-restore cursors/tokens can never match
        try {
          const ownRows = rawDb.prepare('SELECT lobby_id, agent_id, payload FROM agent_human_ownership').all();
          for (const row of ownRows) {
            const rec = JSON.parse(String(row.payload));
            const nextEp = (Number(rec.ownership_epoch) || 0) + 1000 + journalAfter.execution_epoch;
            rec.ownership_epoch = nextEp;
            rec.updated_at = restoredAt;
            rawDb
              .prepare('UPDATE agent_human_ownership SET ownership_epoch = ?, updated_at = ?, payload = ? WHERE lobby_id = ? AND agent_id = ?')
              .run(nextEp, restoredAt, JSON.stringify(rec), String(row.lobby_id), String(row.agent_id));
          }
        } catch {
          // ignore
        }

        // Fence every non-terminal outbox operation (rotate lease_token, increment revision, mark reconciliation_required)
        const hasOutboxTable = Boolean(
          rawDb
            .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'project_dispatch_outbox'")
            .get(),
        );
        if (hasOutboxTable) {
          const obRows = rawDb.prepare('SELECT operation_id, payload FROM project_dispatch_outbox').all();
          for (const row of obRows) {
            const op = JSON.parse(String(row.payload));
            if (op.status !== 'completed' && op.status !== 'cancelled' && op.status !== 'failed') {
              op.status = 'blocked';
              op.reconciliation_required = true;
              op.blocked_reason = 'reconciliation_required';
              op.assignment_revision = (Number(op.assignment_revision) || 1) + 1;
              op.lease_token = `fenced_${randomBytes(12).toString('hex')}`;
              op.updated_at = restoredAt;
              rawDb
                .prepare('UPDATE project_dispatch_outbox SET status = ?, assignment_revision = ?, updated_at = ?, payload = ? WHERE operation_id = ?')
                .run(op.status, op.assignment_revision, op.updated_at, JSON.stringify(op), String(row.operation_id));
              fencedOutboxCount += 1;
              unresolvedItems.push({
                id: `outbox:${op.operation_id}`,
                kind: 'in_flight_outbox',
                reason: `In-flight operation "${op.operation_id}" fenced on bucket restore; verify external state before retrying.`,
              });
            }
          }
        }

        // Reapply external journal revocations into BOTH kv_snapshots('state') and indexed project_members/projects tables!
        const revokedIds = Object.keys(journalAfter.revoked_principals);
        if (revokedIds.length > 0) {
          const revokedSet = new Set(revokedIds);
          const stateRow = rawDb.prepare('SELECT json FROM kv_snapshots WHERE key = ?').get('state');
          if (stateRow && typeof stateRow.json === 'string') {
            const st = JSON.parse(stateRow.json) as Record<string, any>;
            if (Array.isArray(st.members)) {
              for (const entry of st.members) {
                const m = entry?.[1];
                if (m && m.lobby_id === opts.expectedLobbyId && revokedSet.has(String(m.identity_ref))) {
                  m.status = 'revoked';
                  if (!revalidatedRevokedPrincipals.includes(String(m.identity_ref))) {
                    revalidatedRevokedPrincipals.push(String(m.identity_ref));
                  }
                }
              }
            }
            if (Array.isArray(st.lobbies)) {
              for (const lob of st.lobbies) {
                if (lob?.id === opts.expectedLobbyId && Array.isArray(lob.lobby?.allowlist)) {
                  lob.lobby.allowlist = lob.lobby.allowlist.filter((id: string) => !revokedSet.has(String(id)));
                }
              }
            }
            if (Array.isArray(st.projects)) {
              for (const entry of st.projects) {
                const proj = entry?.[1];
                if (proj && proj.lobby_id === opts.expectedLobbyId && Array.isArray(proj.members)) {
                  for (const pm of proj.members) {
                    if (revokedSet.has(String(pm.principalId))) pm.status = 'revoked';
                  }
                }
              }
            }
            rawDb
              .prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)')
              .run('state', JSON.stringify(st), restoredAt);
          }
          try {
            const projRows = rawDb.prepare('SELECT project_id, payload FROM projects WHERE lobby_id = ?').all(opts.expectedLobbyId);
            for (const pr of projRows) {
              const proj = JSON.parse(String(pr.payload));
              let changed = false;
              if (Array.isArray(proj.members)) {
                for (const pm of proj.members) {
                  if (revokedSet.has(String(pm.principalId)) && pm.status !== 'revoked') {
                    pm.status = 'revoked';
                    changed = true;
                  }
                }
              }
              if (changed) {
                rawDb.prepare('UPDATE projects SET payload = ?, updated_at = ? WHERE project_id = ?').run(JSON.stringify(proj), restoredAt, String(pr.project_id));
                for (const rpid of revokedIds) {
                  rawDb.prepare('UPDATE project_members SET status = ? WHERE lobby_id = ? AND project_id = ? AND principal_id = ?').run('revoked', opts.expectedLobbyId, String(pr.project_id), rpid);
                }
              }
            }
          } catch {
            // ignore
          }
        }

        // Carry post-snapshot committed external ops & ambiguous timeouts from external journal into reconciliation queue!
        for (const extOp of journalAfter.committed_external_ops) {
          if (Date.parse(extOp.committedAt) >= Date.parse(manifest.created_at) || extOp.status === 'ambiguous_timeout') {
            unresolvedItems.push({
              id: `ext:${extOp.operationId}`,
              kind: extOp.status === 'ambiguous_timeout' ? 'ambiguous_timeout' : 'post_snapshot_commit',
              reason:
                extOp.status === 'ambiguous_timeout'
                  ? `External provider call "${extOp.operationId}" timed out ambiguously; reconcile against authoritative provider before retrying.`
                  : `External action "${extOp.operationId}" (${extOp.kind}) committed after snapshot generation ${manifest.generation}; DB restore cannot reverse it.`,
              externalRef: extOp.externalRef,
            });
          }
        }

        // Always require explicit reconciliation of restored authority on cold-start restore
        unresolvedItems.push({
          id: `authority:gen-${manifest.generation}-epoch-${journalAfter.execution_epoch}`,
          kind: 'restored_authority',
          reason: `Cold-start restore from periodic snapshot generation ${manifest.generation} rotated execution epoch to ${journalAfter.execution_epoch}. Reconcile restored authority before dispatching work.`,
        });

        const reconciliationState: RestoreReconciliationState = {
          reconciliation_required: true,
          execution_epoch: journalAfter.execution_epoch,
          restored_generation: manifest.generation,
          last_verified_recovery_point: journalAfter.last_verified_recovery_point,
          unresolved_items: unresolvedItems,
          dbRestoreDoesNotReverseExternalActions: true,
        };
        rawDb
          .prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)')
          .run(`restore_reconciliation:${opts.expectedLobbyId}`, JSON.stringify(reconciliationState), restoredAt);

        rawDb.exec('COMMIT');
      } catch (err) {
        try {
          rawDb.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    } finally {
      rawDb.close();
    }

    // 5b. Open staged SQLite through SqliteLobbyStore to rotate cursor MAC key & rebuild FTS5 search index!
    const verifyStore = new SqliteLobbyStore(stagedRestorePath);
    try {
      verifyStore.rotateCursorMacKey();
      rebuiltSearchRows = verifyStore.rebuildMessageSearchIndex();
    } finally {
      verifyStore.close();
    }

    // 6. Atomically install restored DB into targetDbPath (cleaning any old WAL/SHM sidecars first)
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${opts.targetDbPath}${suffix}`;
      if (existsSync(sidecar)) {
        try {
          rmSync(sidecar, { force: true });
        } catch {
          // ignore
        }
      }
      const stagedSidecar = `${stagedRestorePath}${suffix}`;
      if (existsSync(stagedSidecar)) {
        try {
          rmSync(stagedSidecar, { force: true });
        } catch {
          // ignore
        }
      }
    }
    renameSync(stagedRestorePath, opts.targetDbPath);

    const finalState: RestoreReconciliationState = {
      reconciliation_required: true,
      execution_epoch: journalAfter.execution_epoch,
      restored_generation: manifest.generation,
      last_verified_recovery_point: journalAfter.last_verified_recovery_point,
      unresolved_items: unresolvedItems,
      dbRestoreDoesNotReverseExternalActions: true,
    };

    return {
      manifest,
      reconciliationState: finalState,
      rebuiltSearchRows,
      fencedOutboxCount,
      revalidatedRevokedPrincipals,
      dbRestoreDoesNotReverseExternalActions: true,
    };
  } finally {
    if (existsSync(stagedRestorePath)) {
      try {
        rmSync(stagedRestorePath, { force: true });
      } catch {
        // ignore
      }
    }
    if (lockFd !== null) {
      try {
        closeSync(lockFd);
      } catch {
        // ignore
      }
    }
    if (existsSync(lockPath)) {
      try {
        unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
  }
}

export function readLobbyRestoreReconciliationState(
  dbPath: string,
  lobbyId: string,
): RestoreReconciliationState | null {
  if (!existsSync(dbPath)) return null;
  const db = openSqliteSync(dbPath);
  try {
    const row = db
      .prepare('SELECT json FROM kv_snapshots WHERE key = ?')
      .get(`restore_reconciliation:${lobbyId}`);
    if (!row || typeof row.json !== 'string') return null;
    return JSON.parse(row.json) as RestoreReconciliationState;
  } finally {
    db.close();
  }
}
