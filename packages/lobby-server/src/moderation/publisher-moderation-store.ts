// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Durable SQLite Publisher Moderation Store (PR A — Reversible Publisher Suspension).
 *
 * Security & durability invariants:
 *  - Single authoritative SQLite database (`~/.agent-os-lobby/publisher-moderation.sqlite` by default,
 *    outside the repository checkout, WAL mode, `BEGIN IMMEDIATE` write serialization).
 *  - Distinguishes first-ever initialization from a missing/corrupt previously-initialized database
 *    via a companion initialization sentinel (`<db>.initialized`); NEVER silently recreates an empty
 *    suspension list if the DB disappears — fails closed with `MODERATION_STORE_UNAVAILABLE` (HTTP 503).
 *  - Keys decisions by `(network, canonical29ByteAccountKey)` so verified Concordium same-account
 *    aliases within ONE network share one authoritative status while mainnet and testnet remain
 *    strictly isolated. Preserves exact case-sensitive DID for audit evidence.
 *  - Never extends admin authority through alias matching (strictly exact `FIXED_PLATFORM_ADMIN_MAINNET_DID`).
 *  - Commits state change, immutable audit event, bound idempotency record, and notification outbox
 *    entry in ONE atomic SQLite `BEGIN IMMEDIATE` transaction.
 *  - Zero in-memory permission cache across processes: every check reads live committed SQLite state.
 */

import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AccountAddress } from '@concordium/web-sdk';
import {
  FIXED_PLATFORM_ADMIN_MAINNET_DID,
  isPlatformAdminDid,
  parseStrictConcordiumDid,
} from '../auth/platform-admin.js';

export type PublisherModerationStatus = 'active' | 'suspended';

export interface PublisherSuspensionCheck {
  suspended: boolean;
  status?: PublisherModerationStatus;
  revision?: number;
  reasonCode?: string;
  caseRef?: string;
  appealRef?: string;
  effectiveAt?: string;
  nextReviewAt?: string;
  unavailable?: boolean;
  error?: string;
}

export interface PublisherModerationRecord {
  network: 'mainnet' | 'testnet';
  accountKey: string;
  canonicalDid: string;
  status: PublisherModerationStatus;
  revision: number;
  reasonCode?: string;
  caseRef?: string;
  appealRef?: string;
  reviewingAdmin?: string;
  effectiveAt?: string;
  nextReviewAt?: string;
  updatedAt: string;
}

export interface PublisherModerationEvent {
  eventSeq: number;
  eventId: string;
  timestamp: string;
  eventType:
    | 'publisher_suspended'
    | 'publisher_reinstated'
    | 'denied_attempt'
    | 'admin_read'
    | 'store_unavailable';
  network: 'mainnet' | 'testnet' | 'unknown';
  accountKey: string;
  targetDid: string;
  actorDid: string;
  claimedDid?: string;
  resourceId?: string;
  revisionBefore?: number;
  revisionAfter?: number;
  statusBefore?: string;
  statusAfter?: string;
  reasonCode?: string;
  caseRef?: string;
  decisionId?: string;
  correlationId?: string;
  details?: Record<string, unknown>;
}

export interface ModerationDecisionInput {
  actorDid: string;
  targetDid: string;
  expectedRevision: number;
  idempotencyKey: string;
  reasonCode: string;
  caseRef: string;
  confirmTargetDid: string;
  nextReviewAt?: string;
  correlationId?: string;
  nowIso?: string;
}

export interface ModerationDecisionResult {
  ok: true;
  decisionId: string;
  status: PublisherModerationStatus;
  revision: number;
  network: 'mainnet' | 'testnet';
  targetDid: string;
  accountKey: string;
  reasonCode: string;
  caseRef: string;
  appealRef?: string;
  effectiveAt: string;
  nextReviewAt?: string;
  idempotentReplay: boolean;
}

export interface ModerationDecisionError {
  ok: false;
  status: number;
  code:
    | 'ADMIN_REQUIRED'
    | 'INVALID_TARGET_DID'
    | 'CONFIRMATION_MISMATCH'
    | 'INVALID_INPUT'
    | 'SELF_SUSPENSION_FORBIDDEN'
    | 'REVISION_CONFLICT'
    | 'IDEMPOTENCY_CONFLICT'
    | 'MODERATION_STORE_UNAVAILABLE';
  error: string;
  currentRevision?: number;
  currentStatus?: PublisherModerationStatus;
}

export interface DeniedAttemptInput {
  operation: string;
  reasonCode: string;
  actorDid: string;
  targetDid?: string;
  claimedDid?: string;
  resourceId?: string;
  correlationId?: string;
  details?: Record<string, unknown>;
}

export interface PublisherModerationStoreOptions {
  dbPath?: string;
  nowFn?: () => Date;
}

export function resolveCanonicalPublisherKey(
  rawDid: string | undefined | null,
): { network: 'mainnet' | 'testnet'; accountKey: string; canonicalDid: string; address: string } | null {
  const parsed = parseStrictConcordiumDid(rawDid);
  if (!parsed) return null;
  let accountKey = `addr:${parsed.address}`;
  try {
    const decoded = AccountAddress.fromBase58(parsed.address).decodedAddress;
    if (decoded && decoded.length >= 29) {
      accountKey = `ccd29:${Buffer.from(decoded.subarray(0, 29)).toString('hex')}`;
    }
  } catch {
    // Non-Concordium-checksum synthetic DID in unit fixtures falls back cleanly to exact address
  }
  return {
    network: parsed.network,
    accountKey,
    canonicalDid: parsed.canonicalDid,
    address: parsed.address,
  };
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function sanitizeText(raw: unknown, maxLen = 160): string {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export class PublisherModerationStore {
  readonly dbPath: string;
  private readonly sentinelPath: string;
  private readonly nowFn: () => Date;
  private db: DatabaseSync | null = null;
  private unavailableError: string | null = null;

  constructor(options: PublisherModerationStoreOptions = {}) {
    this.dbPath =
      options.dbPath?.trim() ||
      process.env.AGENT_OS_MODERATION_DB_PATH?.trim() ||
      join(homedir(), '.agent-os-lobby', 'publisher-moderation.sqlite');
    this.sentinelPath = `${this.dbPath}.initialized`;
    this.nowFn = options.nowFn ?? (() => new Date());
    this.initialize();
  }

  private initialize(): void {
    try {
      const dir = dirname(this.dbPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      const dbExists = existsSync(this.dbPath);
      const sentinelExists = existsSync(this.sentinelPath);
      if (sentinelExists && !dbExists) {
        this.unavailableError =
          'MODERATION_STORE_UNAVAILABLE: Previously initialized publisher moderation database is missing; refusing to recreate an empty suspension list.';
        this.db = null;
        return;
      }
      const db = new DatabaseSync(this.dbPath);
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS schema_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS publisher_status (
          network TEXT NOT NULL,
          account_key TEXT NOT NULL,
          canonical_did TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('active','suspended')),
          revision INTEGER NOT NULL,
          reason_code TEXT,
          case_ref TEXT,
          appeal_ref TEXT,
          reviewing_admin TEXT,
          effective_at TEXT,
          next_review_at TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (network, account_key)
        );
        CREATE TABLE IF NOT EXISTS publisher_events (
          event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT UNIQUE NOT NULL,
          timestamp TEXT NOT NULL,
          event_type TEXT NOT NULL,
          network TEXT NOT NULL,
          account_key TEXT NOT NULL,
          target_did TEXT NOT NULL,
          actor_did TEXT NOT NULL,
          claimed_did TEXT,
          resource_id TEXT,
          revision_before INTEGER,
          revision_after INTEGER,
          status_before TEXT,
          status_after TEXT,
          reason_code TEXT,
          case_ref TEXT,
          decision_id TEXT,
          correlation_id TEXT,
          details_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_pub_events_target ON publisher_events(network, account_key, event_seq DESC);
        CREATE INDEX IF NOT EXISTS idx_pub_events_case ON publisher_events(case_ref, event_seq DESC);
        CREATE TABLE IF NOT EXISTS moderation_idempotency (
          idempotency_key TEXT PRIMARY KEY,
          actor_did TEXT NOT NULL,
          target_key TEXT NOT NULL,
          action TEXT NOT NULL,
          terms_digest TEXT NOT NULL,
          decision_id TEXT NOT NULL,
          response_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS notification_outbox (
          outbox_id TEXT PRIMARY KEY,
          event_id TEXT NOT NULL,
          decision_id TEXT,
          created_at TEXT NOT NULL,
          status TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
      `);
      db.prepare(`INSERT OR IGNORE INTO schema_meta(key, value) VALUES ('schema_version', '1')`).run();
      db.prepare(`INSERT OR IGNORE INTO schema_meta(key, value) VALUES ('initialized', '1')`).run();
      try {
        chmodSync(this.dbPath, 0o600);
      } catch {
        // Windows / restricted FS ignore
      }
      if (!sentinelExists) {
        writeFileSync(
          this.sentinelPath,
          JSON.stringify({ schemaVersion: 1, initializedAt: this.nowFn().toISOString() }) + '\n',
          { mode: 0o600 },
        );
      }
      this.db = db;
      this.unavailableError = null;
    } catch (err) {
      this.db = null;
      this.unavailableError = `MODERATION_STORE_UNAVAILABLE: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  private ensureAvailableDb(): DatabaseSync | null {
    if (this.unavailableError || !this.db) return null;
    if (existsSync(this.sentinelPath) && !existsSync(this.dbPath)) {
      this.unavailableError =
        'MODERATION_STORE_UNAVAILABLE: Previously initialized publisher moderation database is no longer present on disk.';
      try {
        this.db.close();
      } catch {}
      this.db = null;
      return null;
    }
    return this.db;
  }

  isAvailable(): boolean {
    return this.ensureAvailableDb() !== null;
  }

  getUnavailableError(): string | null {
    this.ensureAvailableDb();
    return this.unavailableError;
  }

  close(): void {
    try {
      this.db?.close();
    } catch {}
    this.db = null;
  }

  /**
   * Live fail-closed check against committed SQLite state (zero stale in-memory permission cache).
   * Implements `PublisherModerationPolicy`.
   */
  checkPublisher(publisherDid: string): PublisherSuspensionCheck {
    const db = this.ensureAvailableDb();
    if (!db) {
      return {
        suspended: false,
        unavailable: true,
        error: this.unavailableError || 'MODERATION_STORE_UNAVAILABLE: Moderation store is unavailable.',
      };
    }
    const key = resolveCanonicalPublisherKey(publisherDid);
    if (!key) {
      return { suspended: false, status: 'active', revision: 0 };
    }
    try {
      const row = db
        .prepare(
          `SELECT status, revision, reason_code, case_ref, appeal_ref, effective_at, next_review_at
           FROM publisher_status
           WHERE network = ? AND account_key = ?`,
        )
        .get(key.network, key.accountKey) as
        | {
            status: PublisherModerationStatus;
            revision: number;
            reason_code: string | null;
            case_ref: string | null;
            appeal_ref: string | null;
            effective_at: string | null;
            next_review_at: string | null;
          }
        | undefined;
      if (!row) {
        return { suspended: false, status: 'active', revision: 0 };
      }
      return {
        suspended: row.status === 'suspended',
        status: row.status,
        revision: Number(row.revision || 0),
        reasonCode: row.reason_code ?? undefined,
        caseRef: row.case_ref ?? undefined,
        appealRef: row.appeal_ref ?? undefined,
        effectiveAt: row.effective_at ?? undefined,
        nextReviewAt: row.next_review_at ?? undefined,
      };
    } catch (err) {
      this.unavailableError = `MODERATION_STORE_UNAVAILABLE: ${err instanceof Error ? err.message : String(err)}`;
      return {
        suspended: false,
        unavailable: true,
        error: this.unavailableError,
      };
    }
  }

  withSerializedCheck<T>(publisherDid: string, fn: (check: PublisherSuspensionCheck) => T): T {
    // Re-read committed SQLite state immediately at the mutation boundary without holding a DB lock over network I/O.
    const check = this.checkPublisher(publisherDid);
    return fn(check);
  }

  getPublisherRecord(publisherDid: string): PublisherModerationRecord | null {
    const db = this.ensureAvailableDb();
    if (!db) return null;
    const key = resolveCanonicalPublisherKey(publisherDid);
    if (!key) return null;
    const row = db
      .prepare(
        `SELECT network, account_key, canonical_did, status, revision, reason_code, case_ref, appeal_ref, reviewing_admin, effective_at, next_review_at, updated_at
         FROM publisher_status
         WHERE network = ? AND account_key = ?`,
      )
      .get(key.network, key.accountKey) as any;
    if (!row) return null;
    return {
      network: row.network,
      accountKey: row.account_key,
      canonicalDid: row.canonical_did,
      status: row.status,
      revision: Number(row.revision),
      reasonCode: row.reason_code ?? undefined,
      caseRef: row.case_ref ?? undefined,
      appealRef: row.appeal_ref ?? undefined,
      reviewingAdmin: row.reviewing_admin ?? undefined,
      effectiveAt: row.effective_at ?? undefined,
      nextReviewAt: row.next_review_at ?? undefined,
      updatedAt: row.updated_at,
    };
  }

  suspendPublisher(input: ModerationDecisionInput): ModerationDecisionResult | ModerationDecisionError {
    return this.applyDecision('suspend', input);
  }

  reinstatePublisher(input: ModerationDecisionInput): ModerationDecisionResult | ModerationDecisionError {
    return this.applyDecision('reinstate', input);
  }

  private applyDecision(
    action: 'suspend' | 'reinstate',
    input: ModerationDecisionInput,
  ): ModerationDecisionResult | ModerationDecisionError {
    if (!isPlatformAdminDid(input.actorDid)) {
      return {
        ok: false,
        status: 403,
        code: 'ADMIN_REQUIRED',
        error: 'Only the verified fixed mainnet platform admin can moderate publishers.',
      };
    }
    const db = this.ensureAvailableDb();
    if (!db) {
      return {
        ok: false,
        status: 503,
        code: 'MODERATION_STORE_UNAVAILABLE',
        error: this.unavailableError || 'MODERATION_STORE_UNAVAILABLE: Moderation store is unavailable.',
      };
    }
    const target = resolveCanonicalPublisherKey(input.targetDid);
    if (!target) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_TARGET_DID',
        error: 'targetDid must be a valid network-bound did:ccd:(mainnet|testnet):<address>.',
      };
    }
    const confirmClean = String(input.confirmTargetDid || '').trim();
    if (confirmClean !== target.canonicalDid) {
      return {
        ok: false,
        status: 400,
        code: 'CONFIRMATION_MISMATCH',
        error: 'confirmTargetDid must exactly match targetDid before applying a moderation decision.',
      };
    }
    // Prevent self-suspension of the sole fixed mainnet platform admin (exact DID OR same-account alias on mainnet!)
    const adminKey = resolveCanonicalPublisherKey(FIXED_PLATFORM_ADMIN_MAINNET_DID);
    if (
      action === 'suspend' &&
      adminKey &&
      target.network === adminKey.network &&
      target.accountKey === adminKey.accountKey
    ) {
      return {
        ok: false,
        status: 403,
        code: 'SELF_SUSPENSION_FORBIDDEN',
        error:
          'SELF_SUSPENSION_FORBIDDEN: Cannot suspend the sole fixed platform admin identity. Use resource-level quarantine for individual admin-owned listings.',
      };
    }

    const expectedRev = Number(input.expectedRevision);
    const idempotencyKey = sanitizeText(input.idempotencyKey, 128);
    const reasonCode = sanitizeText(input.reasonCode, 80);
    const caseRef = sanitizeText(input.caseRef, 80);
    const nextReviewAt = input.nextReviewAt ? sanitizeText(input.nextReviewAt, 40) : undefined;
    const correlationId = input.correlationId ? sanitizeText(input.correlationId, 128) : undefined;
    if (!Number.isInteger(expectedRev) || expectedRev < 0 || !idempotencyKey || !reasonCode || !caseRef) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_INPUT',
        error: 'expectedRevision (>=0 integer), idempotencyKey, reasonCode, and caseRef are required.',
      };
    }
    if (nextReviewAt && Number.isNaN(Date.parse(nextReviewAt))) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_INPUT',
        error: 'nextReviewAt must be a valid ISO-8601 UTC timestamp.',
      };
    }

    const targetKey = `${target.network}:${target.accountKey}`;
    const termsDigest = sha256Hex(
      JSON.stringify({
        action,
        targetKey,
        targetDid: target.canonicalDid,
        expectedRevision: expectedRev,
        reasonCode,
        caseRef,
        nextReviewAt: nextReviewAt ?? null,
      }),
    );

    const nowIso = input.nowIso || this.nowFn().toISOString();
    const targetStatus: PublisherModerationStatus = action === 'suspend' ? 'suspended' : 'active';
    const eventType = action === 'suspend' ? 'publisher_suspended' : 'publisher_reinstated';

    db.exec('BEGIN IMMEDIATE');
    try {
      // 1. Check idempotency key FIRST inside the transaction
      const existingIdem = db
        .prepare(
          `SELECT actor_did, target_key, action, terms_digest, response_json
           FROM moderation_idempotency
           WHERE idempotency_key = ?`,
        )
        .get(idempotencyKey) as
        | { actor_did: string; target_key: string; action: string; terms_digest: string; response_json: string }
        | undefined;
      if (existingIdem) {
        db.exec('ROLLBACK');
        if (
          existingIdem.actor_did === input.actorDid &&
          existingIdem.target_key === targetKey &&
          existingIdem.action === action &&
          existingIdem.terms_digest === termsDigest
        ) {
          const parsed = JSON.parse(existingIdem.response_json) as ModerationDecisionResult;
          return { ...parsed, idempotentReplay: true };
        }
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          error: 'IDEMPOTENCY_CONFLICT: idempotencyKey was already used for a different actor, target, action, or terms.',
        };
      }

      // 2. Check optimistic concurrency expectedRevision
      const currentRow = db
        .prepare(
          `SELECT status, revision, appeal_ref
           FROM publisher_status
           WHERE network = ? AND account_key = ?`,
        )
        .get(target.network, target.accountKey) as
        | { status: PublisherModerationStatus; revision: number; appeal_ref: string | null }
        | undefined;
      const currentRev = currentRow ? Number(currentRow.revision) : 0;
      const currentStatus: PublisherModerationStatus = currentRow ? currentRow.status : 'active';
      if (currentRev !== expectedRev) {
        db.exec('ROLLBACK');
        return {
          ok: false,
          status: 409,
          code: 'REVISION_CONFLICT',
          error: `REVISION_CONFLICT: expectedRevision=${expectedRev} does not match current revision=${currentRev}. Refresh impact preview and retry.`,
          currentRevision: currentRev,
          currentStatus,
        };
      }

      const nextRev = currentRev + 1;
      const decisionId = `mod_dec_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const eventId = `mod_evt_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const outboxId = `mod_out_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const appealRef =
        action === 'suspend'
          ? `APPEAL-${caseRef.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24)}-${decisionId.slice(-6).toUpperCase()}`
          : undefined;

      // 3. Upsert authoritative publisher_status row
      db.prepare(
        `INSERT INTO publisher_status(
           network, account_key, canonical_did, status, revision, reason_code, case_ref, appeal_ref,
           reviewing_admin, effective_at, next_review_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(network, account_key) DO UPDATE SET
           canonical_did = excluded.canonical_did,
           status = excluded.status,
           revision = excluded.revision,
           reason_code = excluded.reason_code,
           case_ref = excluded.case_ref,
           appeal_ref = excluded.appeal_ref,
           reviewing_admin = excluded.reviewing_admin,
           effective_at = excluded.effective_at,
           next_review_at = excluded.next_review_at,
           updated_at = excluded.updated_at`,
      ).run(
        target.network,
        target.accountKey,
        target.canonicalDid,
        targetStatus,
        nextRev,
        reasonCode,
        caseRef,
        appealRef ?? null,
        input.actorDid,
        nowIso,
        nextReviewAt ?? null,
        nowIso,
      );

      // 4. Append immutable publisher_events row
      db.prepare(
        `INSERT INTO publisher_events(
           event_id, timestamp, event_type, network, account_key, target_did, actor_did,
           revision_before, revision_after, status_before, status_after,
           reason_code, case_ref, decision_id, correlation_id, details_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        eventId,
        nowIso,
        eventType,
        target.network,
        target.accountKey,
        target.canonicalDid,
        input.actorDid,
        currentRev,
        nextRev,
        currentStatus,
        targetStatus,
        reasonCode,
        caseRef,
        decisionId,
        correlationId ?? null,
        JSON.stringify({ nextReviewAt: nextReviewAt ?? null, appealRef: appealRef ?? null }),
      );

      const response: ModerationDecisionResult = {
        ok: true,
        decisionId,
        status: targetStatus,
        revision: nextRev,
        network: target.network,
        targetDid: target.canonicalDid,
        accountKey: target.accountKey,
        reasonCode,
        caseRef,
        ...(appealRef ? { appealRef } : {}),
        effectiveAt: nowIso,
        ...(nextReviewAt ? { nextReviewAt } : {}),
        idempotentReplay: false,
      };

      // 5. Commit idempotency record
      db.prepare(
        `INSERT INTO moderation_idempotency(
           idempotency_key, actor_did, target_key, action, terms_digest, decision_id, response_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        idempotencyKey,
        input.actorDid,
        targetKey,
        action,
        termsDigest,
        decisionId,
        JSON.stringify(response),
        nowIso,
      );

      // 6. Commit notification outbox record in the SAME transaction
      db.prepare(
        `INSERT INTO notification_outbox(outbox_id, event_id, decision_id, created_at, status, payload_json)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
      ).run(
        outboxId,
        eventId,
        decisionId,
        nowIso,
        JSON.stringify({
          eventType,
          decisionId,
          caseRef,
          network: target.network,
          revision: nextRev,
          effectiveAt: nowIso,
        }),
      );

      db.exec('COMMIT');
      return response;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      return {
        ok: false,
        status: 503,
        code: 'MODERATION_STORE_UNAVAILABLE',
        error: `MODERATION_STORE_UNAVAILABLE: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  recordDeniedAttempt(input: DeniedAttemptInput): { eventId: string } | null {
    const db = this.ensureAvailableDb();
    if (!db) return null;
    try {
      const actorKey = resolveCanonicalPublisherKey(input.actorDid);
      const targetKey = resolveCanonicalPublisherKey(input.targetDid || input.actorDid);
      const eventId = `mod_evt_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const nowIso = this.nowFn().toISOString();
      db.prepare(
        `INSERT INTO publisher_events(
           event_id, timestamp, event_type, network, account_key, target_did, actor_did,
           claimed_did, resource_id, reason_code, correlation_id, details_json
         ) VALUES (?, ?, 'denied_attempt', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        eventId,
        nowIso,
        actorKey?.network ?? targetKey?.network ?? 'unknown',
        actorKey?.accountKey ?? targetKey?.accountKey ?? 'unattributed',
        targetKey?.canonicalDid ?? sanitizeText(input.targetDid || input.actorDid, 120),
        actorKey?.canonicalDid ?? sanitizeText(input.actorDid, 120),
        input.claimedDid ? sanitizeText(input.claimedDid, 120) : null,
        input.resourceId ? sanitizeText(input.resourceId, 120) : null,
        sanitizeText(input.reasonCode, 80),
        input.correlationId ? sanitizeText(input.correlationId, 128) : null,
        JSON.stringify({
          operation: sanitizeText(input.operation, 80),
          ...(input.details || {}),
        }),
      );
      return { eventId };
    } catch {
      return null;
    }
  }

  listPublisherEvents(filters: {
    caseRef?: string;
    publisherDid?: string;
    eventType?: string;
    since?: string;
    until?: string;
    cursor?: string;
    limit?: number;
  } = {}): { events: PublisherModerationEvent[]; nextCursor: string | null } {
    const db = this.ensureAvailableDb();
    if (!db) {
      throw new Error(this.unavailableError || 'MODERATION_STORE_UNAVAILABLE');
    }
    const where: string[] = [];
    const params: any[] = [];
    if (filters.caseRef?.trim()) {
      where.push('case_ref = ?');
      params.push(filters.caseRef.trim());
    }
    if (filters.publisherDid?.trim()) {
      const k = resolveCanonicalPublisherKey(filters.publisherDid.trim());
      if (k) {
        where.push('(network = ? AND account_key = ?)');
        params.push(k.network, k.accountKey);
      } else {
        where.push('(target_did = ? OR actor_did = ?)');
        params.push(filters.publisherDid.trim(), filters.publisherDid.trim());
      }
    }
    if (filters.eventType?.trim()) {
      where.push('event_type = ?');
      params.push(filters.eventType.trim());
    }
    if (filters.since?.trim()) {
      where.push('timestamp >= ?');
      params.push(filters.since.trim());
    }
    if (filters.until?.trim()) {
      where.push('timestamp <= ?');
      params.push(filters.until.trim());
    }
    if (filters.cursor?.trim()) {
      const m = filters.cursor.trim().match(/^seq:(\d+)$/);
      if (m) {
        where.push('event_seq < ?');
        params.push(Number(m[1]));
      }
    }
    const limit = Math.max(1, Math.min(200, Number(filters.limit || 50)));
    const sql = `
      SELECT event_seq, event_id, timestamp, event_type, network, account_key, target_did, actor_did,
             claimed_did, resource_id, revision_before, revision_after, status_before, status_after,
             reason_code, case_ref, decision_id, correlation_id, details_json
      FROM publisher_events
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY event_seq DESC
      LIMIT ?
    `;
    const rows = db.prepare(sql).all(...params, limit + 1) as any[];
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const events: PublisherModerationEvent[] = pageRows.map((r) => ({
      eventSeq: Number(r.event_seq),
      eventId: String(r.event_id),
      timestamp: String(r.timestamp),
      eventType: r.event_type,
      network: r.network,
      accountKey: String(r.account_key),
      targetDid: String(r.target_did),
      actorDid: String(r.actor_did),
      claimedDid: r.claimed_did ?? undefined,
      resourceId: r.resource_id ?? undefined,
      revisionBefore: r.revision_before !== null && r.revision_before !== undefined ? Number(r.revision_before) : undefined,
      revisionAfter: r.revision_after !== null && r.revision_after !== undefined ? Number(r.revision_after) : undefined,
      statusBefore: r.status_before ?? undefined,
      statusAfter: r.status_after ?? undefined,
      reasonCode: r.reason_code ?? undefined,
      caseRef: r.case_ref ?? undefined,
      decisionId: r.decision_id ?? undefined,
      correlationId: r.correlation_id ?? undefined,
      details: r.details_json ? JSON.parse(r.details_json) : undefined,
    }));
    const nextCursor = hasMore && events.length > 0 ? `seq:${events[events.length - 1].eventSeq}` : null;
    return { events, nextCursor };
  }
}
