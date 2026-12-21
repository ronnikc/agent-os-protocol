// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Durable SQLite Publisher Moderation Store (PR A — Reversible Publisher Suspension).
 *
 * Security & durability invariants:
 *  - Single authoritative SQLite database (`~/.agent-os-lobby/publisher-moderation.sqlite` by default,
 *    outside the repository checkout, WAL mode, `BEGIN IMMEDIATE` write serialization).
 *  - Restrictive directory (`0o700`) and file (`0o600`) permissions enforced BEFORE and AFTER WAL
 *    activation on DB, `-wal`, `-shm`, and `.initialized` sidecars.
 *  - Distinguishes first-ever initialization from a missing, zero-byte, unrelated, missing-table,
 *    unsupported-schema-version, or swapped previously-initialized database via a store-identity-bound
 *    initialization sentinel (`<db>.initialized`); NEVER runs DDL before proving database identity and
 *    NEVER silently recreates an empty suspension list — fails closed with sanitized HTTP 503.
 *  - Keys decisions by `(network, canonical29ByteAccountKey)` so verified Concordium same-account
 *    aliases within ONE network share one authoritative status while mainnet and testnet remain
 *    strictly isolated. Preserves exact case-sensitive DID for audit evidence.
 *  - Never extends admin authority through alias matching (strictly exact `FIXED_PLATFORM_ADMIN_MAINNET_DID`).
 *  - Commits state change, immutable event, bound idempotency record, replay-safe action nonce,
 *    explicit offer-relist approvals, and notification outbox entry in ONE atomic `BEGIN IMMEDIATE` tx.
 *  - True cross-process serialization via `withSerializedCheck` (`BEGIN IMMEDIATE` single lock order:
 *    moderation SQLite -> local store/ledger lock; zero network I/O inside transactions).
 *  - Independent opaque appeal references (`APL-<12 hex>`) that NEVER contain private `caseRef`.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AccountAddress } from '@concordium/web-sdk';
import {
  FIXED_PLATFORM_ADMIN_MAINNET_DID,
  isPlatformAdminDid,
  parseStrictConcordiumDid,
} from '../auth/platform-admin.js';

export const MODERATION_SCHEMA_VERSION = '1' as const;
export const MODERATION_DB_ENV_VAR = 'AGENT_OS_PUBLISHER_MODERATION_DB_PATH' as const;
export const PUBLIC_MODERATION_UNAVAILABLE_MSG =
  'MODERATION_STORE_UNAVAILABLE: Publisher moderation store is unavailable.' as const;

const CORE_REQUIRED_TABLES = [
  'schema_meta',
  'publisher_status',
  'publisher_events',
  'moderation_idempotency',
  'notification_outbox',
] as const;

export type PublisherModerationStatus = 'active' | 'suspended';

export interface PublisherSuspensionCheck {
  suspended: boolean;
  status?: PublisherModerationStatus;
  revision?: number;
  requiresOfferReview?: boolean;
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
  requiresOfferReview: boolean;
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
    | 'offer_relist_approved'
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

export interface ApprovedOfferRevisionSpec {
  kind: 'service' | 'package';
  slug: string;
  revision: number;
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
  /** Optional explicit offer revisions reviewed and approved at reinstatement time. */
  approvedOffers?: ApprovedOfferRevisionSpec[];
  /** Optional fresh wallet-signed action authorization nonce bound to this decision. */
  actionNonce?: string;
  correlationId?: string;
  nowIso?: string;
}

export interface OfferRelistApprovalInput {
  actorDid: string;
  targetDid: string;
  kind: 'service' | 'package';
  slug: string;
  offerRevision: number;
  offerInstanceId?: string;
  offerTermsDigest?: string;
  expectedPublisherRevision: number;
  idempotencyKey: string;
  reasonCode: string;
  caseRef: string;
  confirmTargetDid: string;
  actionNonce?: string;
  correlationId?: string;
  nowIso?: string;
}

export interface OfferRelistApprovalResult {
  ok: true;
  decisionId: string;
  network: 'mainnet' | 'testnet';
  targetDid: string;
  publisherRevision: number;
  kind: 'service' | 'package';
  slug: string;
  offerRevision: number;
  offerInstanceId?: string;
  offerTermsDigest?: string;
  approvedAt: string;
  idempotentReplay: boolean;
}

export interface ModerationDecisionResult {
  ok: true;
  decisionId: string;
  status: PublisherModerationStatus;
  revision: number;
  requiresOfferReview: boolean;
  network: 'mainnet' | 'testnet';
  targetDid: string;
  accountKey: string;
  reasonCode: string;
  caseRef: string;
  appealRef?: string;
  effectiveAt: string;
  nextReviewAt?: string;
  approvedOffers?: ApprovedOfferRevisionSpec[];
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
    | 'ACTION_NONCE_REUSED'
    | 'PUBLISHER_STILL_SUSPENDED'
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

export interface ModerationActionAuthPayload {
  action: 'suspend' | 'reinstate' | 'approve_offer';
  targetDid: string;
  network: 'mainnet' | 'testnet';
  expectedRevision: number;
  caseRef: string;
  reasonCode: string;
  nextReviewAt?: string | null;
  offerKind?: 'service' | 'package';
  offerSlug?: string;
  offerRevision?: number;
  offerInstanceId?: string;
  offerTermsDigest?: string;
  nonce: string;
  expiresAt: string;
}

/**
 * Builds the exact canonical message signed by the fixed mainnet platform admin wallet
 * for fresh action-bound moderation authorization.
 */
export function buildModerationActionAuthMessage(p: ModerationActionAuthPayload): string {
  const lines = [
    'agent-os-publisher-moderation-v1',
    `action=${p.action}`,
    `target=${p.targetDid}`,
    `network=${p.network}`,
    `expectedRevision=${p.expectedRevision}`,
    `caseRef=${p.caseRef}`,
    `reasonCode=${p.reasonCode}`,
    `nextReviewAt=${p.nextReviewAt ? String(p.nextReviewAt).trim() : ''}`,
  ];
  if (p.action === 'approve_offer') {
    lines.push(`offerKind=${p.offerKind ?? ''}`);
    lines.push(`offerSlug=${p.offerSlug ?? ''}`);
    lines.push(`offerRevision=${p.offerRevision ?? ''}`);
    lines.push(`offerInstanceId=${p.offerInstanceId ?? ''}`);
    lines.push(`offerTermsDigest=${p.offerTermsDigest ?? ''}`);
  }
  lines.push(`nonce=${p.nonce}`);
  lines.push(`expiresAt=${p.expiresAt}`);
  return lines.join('\n');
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

function safeChmod(targetPath: string, mode: number): void {
  try {
    if (existsSync(targetPath)) {
      chmodSync(targetPath, mode);
    }
  } catch {
    // Windows / restricted FS ignore
  }
}

interface ParsedSentinel {
  schemaVersion?: number;
  storeId?: string;
  initializedAt?: string;
}

function parseSentinelFile(sentinelPath: string): ParsedSentinel | null {
  try {
    const raw = readFileSync(sentinelPath, 'utf8').trim();
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as ParsedSentinel;
      if (!parsed || typeof parsed !== 'object') return null;
      return parsed;
    }
    return { schemaVersion: 1 };
  } catch {
    return null;
  }
}

export class PublisherModerationStore {
  readonly dbPath: string;
  private readonly sentinelPath: string;
  private readonly nowFn: () => Date;
  private db: DatabaseSync | null = null;
  private storeId: string | null = null;
  private dbIno: number | null = null;
  private txDepth = 0;
  private unavailableError: string | null = null;

  constructor(options: PublisherModerationStoreOptions = {}) {
    this.dbPath =
      options.dbPath?.trim() ||
      process.env[MODERATION_DB_ENV_VAR]?.trim() ||
      join(homedir(), '.agent-os-lobby', 'publisher-moderation.sqlite');
    this.sentinelPath = `${this.dbPath}.initialized`;
    this.nowFn = options.nowFn ?? (() => new Date());
    this.initialize();
  }

  private enforcePrivatePermissions(): void {
    safeChmod(dirname(this.dbPath), 0o700);
    safeChmod(this.dbPath, 0o600);
    safeChmod(`${this.dbPath}-wal`, 0o600);
    safeChmod(`${this.dbPath}-shm`, 0o600);
    safeChmod(this.sentinelPath, 0o600);
  }

  private markUnavailable(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {}
    }
    this.db = null;
    this.unavailableError = PUBLIC_MODERATION_UNAVAILABLE_MSG;
  }

  private initialize(): void {
    try {
      const dir = dirname(this.dbPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      safeChmod(dir, 0o700);

      const dbExists = existsSync(this.dbPath);
      const sentinelExists = existsSync(this.sentinelPath);

      if (sentinelExists && !dbExists) {
        this.markUnavailable();
        return;
      }

      if (sentinelExists || dbExists) {
        // Existing / previously initialized installation:
        // PROVE database identity, supported schema version, required tables, and integrity
        // BEFORE running ANY DDL or enabling WAL!
        if (!dbExists) {
          this.markUnavailable();
          return;
        }
        const st = statSync(this.dbPath);
        if (!st.isFile() || st.size === 0) {
          this.markUnavailable();
          return;
        }
        const sentinel = sentinelExists ? parseSentinelFile(this.sentinelPath) : null;
        if (sentinelExists && !sentinel) {
          this.markUnavailable();
          return;
        }
        if (sentinel?.schemaVersion !== undefined && String(sentinel.schemaVersion) !== MODERATION_SCHEMA_VERSION) {
          this.markUnavailable();
          return;
        }

        const db = new DatabaseSync(this.dbPath);
        try {
          db.exec('PRAGMA busy_timeout = 5000;');
          const tableRows = db
            .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
            .all() as Array<{ name: string }>;
          const tableNames = new Set(tableRows.map((r) => String(r.name)));
          for (const required of CORE_REQUIRED_TABLES) {
            if (!tableNames.has(required)) {
              db.close();
              this.markUnavailable();
              return;
            }
          }

          const verRow = db
            .prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`)
            .get() as { value?: string } | undefined;
          if (!verRow || String(verRow.value) !== MODERATION_SCHEMA_VERSION) {
            db.close();
            this.markUnavailable();
            return;
          }

          const initRow = db
            .prepare(`SELECT value FROM schema_meta WHERE key = 'initialized'`)
            .get() as { value?: string } | undefined;
          if (!initRow || String(initRow.value) !== '1') {
            db.close();
            this.markUnavailable();
            return;
          }

          const storeIdRow = db
            .prepare(`SELECT value FROM schema_meta WHERE key = 'store_id'`)
            .get() as { value?: string } | undefined;
          if (sentinel?.storeId) {
            if (!storeIdRow?.value || String(storeIdRow.value) !== sentinel.storeId) {
              db.close();
              this.markUnavailable();
              return;
            }
          }

          const qcRow = db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
          const qcVal = qcRow ? String(Object.values(qcRow)[0] ?? '') : '';
          if (qcVal.toLowerCase() !== 'ok') {
            db.close();
            this.markUnavailable();
            return;
          }

          // Validate publisher_status consistency (must be readable and contain only valid statuses)
          const badStatus = db
            .prepare(`SELECT COUNT(*) AS c FROM publisher_status WHERE status NOT IN ('active','suspended') OR revision < 0`)
            .get() as { c?: number } | undefined;
          if (Number(badStatus?.c || 0) > 0) {
            db.close();
            this.markUnavailable();
            return;
          }

          // Reconcile latest status-changing audit events against publisher_status:
          // if a suspension/reinstatement event exists whose current status row is missing,
          // behind revision_after, or disagrees with status_after, fail closed immediately!
          const missingOrStaleStatus = db
            .prepare(
              `SELECT COUNT(*) AS c
               FROM (
                 SELECT network, account_key, MAX(event_seq) AS max_seq
                 FROM publisher_events
                 WHERE event_type IN ('publisher_suspended', 'publisher_reinstated')
                 GROUP BY network, account_key
               ) latest
               JOIN publisher_events ev ON ev.event_seq = latest.max_seq
               LEFT JOIN publisher_status st
                 ON st.network = latest.network AND st.account_key = latest.account_key
               WHERE st.network IS NULL
                  OR st.revision < COALESCE(ev.revision_after, 0)
                  OR (ev.status_after IS NOT NULL AND st.revision = ev.revision_after AND st.status != ev.status_after)`,
            )
            .get() as { c?: number } | undefined;
          if (Number(missingOrStaleStatus?.c || 0) > 0) {
            db.close();
            this.markUnavailable();
            return;
          }

          // Valid v1 store proven! Now ensure v1 additive columns/auxiliary tables & WAL mode safely.
          const resolvedStoreId = storeIdRow?.value ? String(storeIdRow.value) : randomUUID();
          if (!storeIdRow?.value) {
            db.prepare(`INSERT OR IGNORE INTO schema_meta(key, value) VALUES ('store_id', ?)`).run(resolvedStoreId);
          }
          this.ensureAdditiveV1Objects(db);
          db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');

          if (!sentinelExists || !sentinel?.storeId) {
            writeFileSync(
              this.sentinelPath,
              JSON.stringify({
                schemaVersion: Number(MODERATION_SCHEMA_VERSION),
                storeId: resolvedStoreId,
                initializedAt: sentinel?.initializedAt ?? this.nowFn().toISOString(),
              }) + '\n',
              { mode: 0o600 },
            );
          }

          this.db = db;
          this.storeId = resolvedStoreId;
          this.dbIno = Number(statSync(this.dbPath).ino || 0);
          this.unavailableError = null;
          this.enforcePrivatePermissions();
          return;
        } catch {
          try {
            db.close();
          } catch {}
          this.markUnavailable();
          return;
        }
      }

      // First-ever clean initialization (neither DB nor sentinel exists):
      // Pre-create DB file with 0o600 BEFORE opening SQLite / WAL so permissions never start world-readable.
      const fd = openSync(this.dbPath, 'wx', 0o600);
      closeSync(fd);
      safeChmod(this.dbPath, 0o600);

      const newStoreId = randomUUID();
      const db = new DatabaseSync(this.dbPath);
      try {
        db.exec(`
          PRAGMA journal_mode = WAL;
          PRAGMA busy_timeout = 5000;
          PRAGMA synchronous = FULL;
          CREATE TABLE schema_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
          );
          CREATE TABLE publisher_status (
            network TEXT NOT NULL,
            account_key TEXT NOT NULL,
            canonical_did TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('active','suspended')),
            revision INTEGER NOT NULL,
            requires_offer_review INTEGER NOT NULL DEFAULT 0,
            reason_code TEXT,
            case_ref TEXT,
            appeal_ref TEXT,
            reviewing_admin TEXT,
            effective_at TEXT,
            next_review_at TEXT,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (network, account_key)
          );
          CREATE TABLE publisher_events (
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
          CREATE INDEX idx_pub_events_target ON publisher_events(network, account_key, event_seq DESC);
          CREATE INDEX idx_pub_events_case ON publisher_events(case_ref, event_seq DESC);
          CREATE TABLE moderation_idempotency (
            idempotency_key TEXT PRIMARY KEY,
            actor_did TEXT NOT NULL,
            target_key TEXT NOT NULL,
            action TEXT NOT NULL,
            terms_digest TEXT NOT NULL,
            decision_id TEXT NOT NULL,
            response_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE TABLE notification_outbox (
            outbox_id TEXT PRIMARY KEY,
            event_id TEXT NOT NULL,
            decision_id TEXT,
            created_at TEXT NOT NULL,
            status TEXT NOT NULL,
            payload_json TEXT NOT NULL
          );
        `);
        this.ensureAdditiveV1Objects(db);
        db.prepare(`INSERT INTO schema_meta(key, value) VALUES ('schema_version', ?)`).run(MODERATION_SCHEMA_VERSION);
        db.prepare(`INSERT INTO schema_meta(key, value) VALUES ('initialized', '1')`).run();
        db.prepare(`INSERT INTO schema_meta(key, value) VALUES ('store_id', ?)`).run(newStoreId);
        // Trigger a tiny write so -wal/-shm exist immediately and get 0o600 permissions before returning.
        writeFileSync(
          this.sentinelPath,
          JSON.stringify({
            schemaVersion: Number(MODERATION_SCHEMA_VERSION),
            storeId: newStoreId,
            initializedAt: this.nowFn().toISOString(),
          }) + '\n',
          { mode: 0o600 },
        );
        this.db = db;
        this.storeId = newStoreId;
        this.dbIno = Number(statSync(this.dbPath).ino || 0);
        this.unavailableError = null;
        this.enforcePrivatePermissions();
      } catch {
        try {
          db.close();
        } catch {}
        this.markUnavailable();
      }
    } catch {
      this.markUnavailable();
    }
  }

  private ensureAdditiveV1Objects(db: DatabaseSync): void {
    const cols = db.prepare(`PRAGMA table_info(publisher_status)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'requires_offer_review')) {
      db.exec(`ALTER TABLE publisher_status ADD COLUMN requires_offer_review INTEGER NOT NULL DEFAULT 0;`);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS offer_relist_approvals (
        network TEXT NOT NULL,
        account_key TEXT NOT NULL,
        reinstatement_revision INTEGER NOT NULL,
        offer_kind TEXT NOT NULL CHECK(offer_kind IN ('service','package')),
        slug TEXT NOT NULL,
        approved_revision INTEGER NOT NULL,
        approved_instance_id TEXT,
        approved_terms_digest TEXT,
        approved_by TEXT NOT NULL,
        approved_at TEXT NOT NULL,
        PRIMARY KEY (network, account_key, reinstatement_revision, offer_kind, slug)
      );
      CREATE TABLE IF NOT EXISTS authorized_operations (
        operation_key TEXT PRIMARY KEY,
        network TEXT NOT NULL,
        account_key TEXT NOT NULL,
        publisher_revision INTEGER NOT NULL,
        operation TEXT NOT NULL,
        resource_id TEXT,
        authorized_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS used_action_nonces (
        nonce TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL,
        used_at TEXT NOT NULL
      );
    `);
    const relistCols = db.prepare(`PRAGMA table_info(offer_relist_approvals)`).all() as Array<{ name: string }>;
    if (!relistCols.some((c) => c.name === 'approved_instance_id')) {
      db.exec(`ALTER TABLE offer_relist_approvals ADD COLUMN approved_instance_id TEXT;`);
    }
    if (!relistCols.some((c) => c.name === 'approved_terms_digest')) {
      db.exec(`ALTER TABLE offer_relist_approvals ADD COLUMN approved_terms_digest TEXT;`);
    }
  }

  private ensureAvailableDb(): DatabaseSync | null {
    if (this.unavailableError || !this.db) return null;
    try {
      if (!existsSync(this.dbPath) || !existsSync(this.sentinelPath)) {
        this.markUnavailable();
        return null;
      }
      const st = statSync(this.dbPath);
      if (!st.isFile() || st.size === 0) {
        this.markUnavailable();
        return null;
      }
      if (this.dbIno && st.ino && Number(st.ino) !== this.dbIno) {
        this.markUnavailable();
        return null;
      }
      // Re-tighten WAL/SHM permissions if SQLite recreated them after checkpoint/restart.
      safeChmod(`${this.dbPath}-wal`, 0o600);
      safeChmod(`${this.dbPath}-shm`, 0o600);
      return this.db;
    } catch {
      this.markUnavailable();
      return null;
    }
  }

  isAvailable(): boolean {
    return this.ensureAvailableDb() !== null;
  }

  getUnavailableError(): string | null {
    this.ensureAvailableDb();
    return this.unavailableError;
  }

  getStoreId(): string | null {
    return this.storeId;
  }

  close(): void {
    try {
      this.db?.close();
    } catch {}
    this.db = null;
  }

  private readStatusRow(db: DatabaseSync, network: 'mainnet' | 'testnet', accountKey: string) {
    return db
      .prepare(
        `SELECT status, revision, requires_offer_review, reason_code, case_ref, appeal_ref, effective_at, next_review_at
         FROM publisher_status
         WHERE network = ? AND account_key = ?`,
      )
      .get(network, accountKey) as
      | {
          status: PublisherModerationStatus;
          revision: number;
          requires_offer_review: number;
          reason_code: string | null;
          case_ref: string | null;
          appeal_ref: string | null;
          effective_at: string | null;
          next_review_at: string | null;
        }
      | undefined;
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
        error: PUBLIC_MODERATION_UNAVAILABLE_MSG,
      };
    }
    const key = resolveCanonicalPublisherKey(publisherDid);
    if (!key) {
      return { suspended: false, status: 'active', revision: 0, requiresOfferReview: false };
    }
    try {
      const row = this.readStatusRow(db, key.network, key.accountKey);
      if (!row) {
        return { suspended: false, status: 'active', revision: 0, requiresOfferReview: false };
      }
      return {
        suspended: row.status === 'suspended',
        status: row.status,
        revision: Number(row.revision || 0),
        requiresOfferReview: Number(row.requires_offer_review || 0) === 1,
        reasonCode: row.reason_code ?? undefined,
        caseRef: row.case_ref ?? undefined,
        appealRef: row.appeal_ref ?? undefined,
        effectiveAt: row.effective_at ?? undefined,
        nextReviewAt: row.next_review_at ?? undefined,
      };
    } catch {
      this.markUnavailable();
      return {
        suspended: false,
        unavailable: true,
        error: PUBLIC_MODERATION_UNAVAILABLE_MSG,
      };
    }
  }

  /**
   * Authoritatively verifies that a cached publisher authorization claim has not been invalidated
   * by a suspension or revision bump. Suspended publishers and stale cached revisions fail closed.
   */
  assertPublisherClaimFresh(
    publisherDid: string,
    cachedRevision?: number,
  ): { allowed: boolean; code?: string; reason?: string; currentRevision?: number } {
    const check = this.checkPublisher(publisherDid);
    if (check.unavailable) {
      return {
        allowed: false,
        code: 'MODERATION_STORE_UNAVAILABLE',
        reason: check.error ?? PUBLIC_MODERATION_UNAVAILABLE_MSG,
      };
    }
    const currentRevision = Number(check.revision ?? 0);
    if (check.suspended) {
      return {
        allowed: false,
        code: 'PUBLISHER_SUSPENDED',
        reason: check.reasonCode
          ? `Publisher is suspended (${check.reasonCode}).`
          : 'Publisher is suspended and cannot authorize new work.',
        currentRevision,
      };
    }
    if (cachedRevision !== undefined && cachedRevision !== currentRevision) {
      return {
        allowed: false,
        code: 'STALE_PUBLISHER_CLAIM_CACHE',
        reason: `Cached publisher claim revision (${cachedRevision}) does not match authoritative revision (${currentRevision}).`,
        currentRevision,
      };
    }
    return { allowed: true, currentRevision };
  }

  /**
   * Checks whether a specific offer revision is eligible for public discovery and new sales.
   * For a reinstated publisher (`requires_offer_review = 1`), affected offers remain hidden/non-sellable
   * until the fixed platform admin explicitly approves that exact `(kind, slug, revision)`!
   */
  isOfferApprovedForListing(
    publisherDid: string,
    kind: 'service' | 'package',
    slug: string,
    revision: number,
    offerInstanceId?: string,
    offerTermsDigest?: string,
  ): { allowed: boolean; unavailable?: boolean; reason?: string; error?: string } {
    const db = this.ensureAvailableDb();
    if (!db) {
      return { allowed: false, unavailable: true, error: PUBLIC_MODERATION_UNAVAILABLE_MSG };
    }
    const key = resolveCanonicalPublisherKey(publisherDid);
    if (!key) return { allowed: true };
    try {
      const row = this.readStatusRow(db, key.network, key.accountKey);
      if (!row) return { allowed: true };
      if (row.status === 'suspended') {
        return { allowed: false, reason: 'PUBLISHER_SUSPENDED' };
      }
      if (Number(row.requires_offer_review || 0) !== 1) {
        return { allowed: true };
      }
      const cleanSlug = String(slug || '').trim();
      const appr = db
        .prepare(
          `SELECT approved_revision, approved_instance_id, approved_terms_digest
           FROM offer_relist_approvals
           WHERE network = ? AND account_key = ? AND reinstatement_revision = ? AND offer_kind = ? AND slug = ?`,
        )
        .get(key.network, key.accountKey, Number(row.revision), kind, cleanSlug) as
        | {
            approved_revision: number;
            approved_instance_id: string | null;
            approved_terms_digest: string | null;
          }
        | undefined;
      if (!appr || Number(appr.approved_revision) !== Number(revision)) {
        return { allowed: false, reason: 'OFFER_RELIST_REVIEW_REQUIRED' };
      }
      if (appr.approved_instance_id && (!offerInstanceId || appr.approved_instance_id !== offerInstanceId)) {
        return { allowed: false, reason: 'OFFER_RELIST_REVIEW_REQUIRED' };
      }
      if (appr.approved_terms_digest && (!offerTermsDigest || appr.approved_terms_digest !== offerTermsDigest)) {
        return { allowed: false, reason: 'OFFER_RELIST_REVIEW_REQUIRED' };
      }
      return { allowed: true };
    } catch {
      this.markUnavailable();
      return { allowed: false, unavailable: true, error: PUBLIC_MODERATION_UNAVAILABLE_MSG };
    }
  }

  /**
   * Cross-process serialized authorization boundary (`BEGIN IMMEDIATE` on moderation SQLite).
   * Single lock order: moderation SQLite -> local merchant/ledger lock. Never hold over network I/O!
   * Strictly linearizes suspension decisions against final local writes, debits, and dispatch claims.
   */
  withSerializedCheck<T>(
    publisherDid: string,
    fn: (check: PublisherSuspensionCheck) => T,
    meta?: { operation?: string; resourceId?: string; operationKey?: string },
  ): T {
    const db = this.ensureAvailableDb();
    if (!db) {
      return fn({
        suspended: false,
        unavailable: true,
        error: PUBLIC_MODERATION_UNAVAILABLE_MSG,
      });
    }
    const startedOuterTx = this.txDepth === 0;
    if (startedOuterTx) {
      try {
        db.exec('BEGIN IMMEDIATE');
      } catch {
        this.markUnavailable();
        return fn({
          suspended: false,
          unavailable: true,
          error: PUBLIC_MODERATION_UNAVAILABLE_MSG,
        });
      }
    }
    this.txDepth += 1;
    try {
      const check = this.checkPublisher(publisherDid);
      const result = fn(check);
      if (!check.suspended && !check.unavailable && meta?.operationKey) {
        const key = resolveCanonicalPublisherKey(publisherDid);
        if (key) {
          db.prepare(
            `INSERT OR IGNORE INTO authorized_operations(
               operation_key, network, account_key, publisher_revision, operation, resource_id, authorized_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            sanitizeText(meta.operationKey, 160),
            key.network,
            key.accountKey,
            Number(check.revision ?? 0),
            sanitizeText(meta.operation || 'local_commit', 80),
            meta.resourceId ? sanitizeText(meta.resourceId, 120) : null,
            this.nowFn().toISOString(),
          );
        }
      }
      if (startedOuterTx) {
        db.exec('COMMIT');
        this.enforcePrivatePermissions();
      }
      return result;
    } catch (err) {
      if (startedOuterTx) {
        try {
          db.exec('ROLLBACK');
        } catch {}
      }
      throw err;
    } finally {
      this.txDepth = Math.max(0, this.txDepth - 1);
    }
  }

  /**
   * Read-only lookup for an exact idempotent retry of a previous admin moderation decision.
   * Allows exact retries to succeed cleanly without requiring a second fresh wallet signature.
   */
  lookupIdempotentDecision(input: {
    actorDid: string;
    targetDid: string;
    action: 'suspend' | 'reinstate' | 'approve_offer';
    expectedRevision: number;
    idempotencyKey: string;
    reasonCode: string;
    caseRef: string;
    nextReviewAt?: string;
    offerKind?: 'service' | 'package';
    offerSlug?: string;
    offerRevision?: number;
    offerInstanceId?: string;
    offerTermsDigest?: string;
  }): { status: 'hit'; response: ModerationDecisionResult | OfferRelistApprovalResult } | { status: 'conflict' } | { status: 'miss' } {
    const db = this.ensureAvailableDb();
    if (!db) return { status: 'miss' };
    const target = resolveCanonicalPublisherKey(input.targetDid);
    const idempotencyKey = sanitizeText(input.idempotencyKey, 128);
    if (!target || !idempotencyKey) return { status: 'miss' };
    const targetKey = `${target.network}:${target.accountKey}`;
    const termsDigest = this.computeTermsDigest({
      action: input.action,
      targetKey,
      targetDid: target.canonicalDid,
      expectedRevision: Number(input.expectedRevision),
      reasonCode: sanitizeText(input.reasonCode, 80),
      caseRef: sanitizeText(input.caseRef, 80),
      nextReviewAt: input.nextReviewAt ? sanitizeText(input.nextReviewAt, 40) : null,
      offerKind: input.offerKind,
      offerSlug: input.offerSlug,
      offerRevision: input.offerRevision,
      ...(input.offerInstanceId ? { offerInstanceId: input.offerInstanceId } : {}),
      ...(input.offerTermsDigest ? { offerTermsDigest: input.offerTermsDigest } : {}),
    });
    const row = db
      .prepare(
        `SELECT actor_did, target_key, action, terms_digest, response_json
         FROM moderation_idempotency
         WHERE idempotency_key = ?`,
      )
      .get(idempotencyKey) as
      | { actor_did: string; target_key: string; action: string; terms_digest: string; response_json: string }
      | undefined;
    if (!row) return { status: 'miss' };
    if (
      row.actor_did === input.actorDid &&
      row.target_key === targetKey &&
      row.action === input.action &&
      row.terms_digest === termsDigest
    ) {
      const parsed = JSON.parse(row.response_json);
      return { status: 'hit', response: { ...parsed, idempotentReplay: true } };
    }
    return { status: 'conflict' };
  }

  private computeTermsDigest(fields: Record<string, unknown>): string {
    return sha256Hex(JSON.stringify(fields));
  }

  getPublisherRecord(publisherDid: string): PublisherModerationRecord | null {
    const db = this.ensureAvailableDb();
    if (!db) return null;
    const key = resolveCanonicalPublisherKey(publisherDid);
    if (!key) return null;
    const row = db
      .prepare(
        `SELECT network, account_key, canonical_did, status, revision, requires_offer_review,
                reason_code, case_ref, appeal_ref, reviewing_admin, effective_at, next_review_at, updated_at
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
      requiresOfferReview: Number(row.requires_offer_review || 0) === 1,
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

  /**
   * Explicitly approves a reviewed offer revision (`service` or `package`) for a reinstated publisher
   * before that offer becomes publicly visible/sellable again. Does NOT lift pre-existing quarantines,
   * pauses, deleted slug locks, or package revocations.
   */
  approveOfferForRelist(
    input: OfferRelistApprovalInput,
  ): OfferRelistApprovalResult | ModerationDecisionError {
    if (!isPlatformAdminDid(input.actorDid)) {
      return {
        ok: false,
        status: 403,
        code: 'ADMIN_REQUIRED',
        error: 'Only the verified fixed mainnet platform admin can approve offer relisting.',
      };
    }
    const db = this.ensureAvailableDb();
    if (!db) {
      return { ok: false, status: 503, code: 'MODERATION_STORE_UNAVAILABLE', error: PUBLIC_MODERATION_UNAVAILABLE_MSG };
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
    if (String(input.confirmTargetDid || '').trim() !== target.canonicalDid) {
      return {
        ok: false,
        status: 400,
        code: 'CONFIRMATION_MISMATCH',
        error: 'confirmTargetDid must exactly match targetDid.',
      };
    }
    const expectedRev = Number(input.expectedPublisherRevision);
    const offerRev = Number(input.offerRevision);
    const slug = sanitizeText(input.slug, 120);
    const idempotencyKey = sanitizeText(input.idempotencyKey, 128);
    const reasonCode = sanitizeText(input.reasonCode, 80);
    const caseRef = sanitizeText(input.caseRef, 80);
    const actionNonce = input.actionNonce ? sanitizeText(input.actionNonce, 128) : undefined;
    const correlationId = input.correlationId ? sanitizeText(input.correlationId, 128) : undefined;
    if (
      (input.kind !== 'service' && input.kind !== 'package') ||
      !slug ||
      !Number.isInteger(offerRev) ||
      offerRev < 1 ||
      !Number.isInteger(expectedRev) ||
      expectedRev < 1 ||
      !idempotencyKey ||
      !reasonCode ||
      !caseRef
    ) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_INPUT',
        error: 'Valid kind, slug, offerRevision (>=1), expectedPublisherRevision (>=1), idempotencyKey, reasonCode, and caseRef are required.',
      };
    }
    const targetKey = `${target.network}:${target.accountKey}`;
    const offerInstanceId = input.offerInstanceId ? String(input.offerInstanceId).trim() : undefined;
    const offerTermsDigest = input.offerTermsDigest ? String(input.offerTermsDigest).trim() : undefined;
    const termsDigest = this.computeTermsDigest({
      action: 'approve_offer',
      targetKey,
      targetDid: target.canonicalDid,
      expectedRevision: expectedRev,
      reasonCode,
      caseRef,
      nextReviewAt: null,
      offerKind: input.kind,
      offerSlug: slug,
      offerRevision: offerRev,
      ...(offerInstanceId ? { offerInstanceId } : {}),
      ...(offerTermsDigest ? { offerTermsDigest } : {}),
    });
    const nowIso = input.nowIso || this.nowFn().toISOString();

    db.exec('BEGIN IMMEDIATE');
    try {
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
          existingIdem.action === 'approve_offer' &&
          existingIdem.terms_digest === termsDigest
        ) {
          const parsed = JSON.parse(existingIdem.response_json) as OfferRelistApprovalResult;
          return { ...parsed, idempotentReplay: true };
        }
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          error: 'IDEMPOTENCY_CONFLICT: idempotencyKey was already used for a different approval or terms.',
        };
      }
      if (actionNonce) {
        const usedNonce = db
          .prepare(`SELECT idempotency_key FROM used_action_nonces WHERE nonce = ?`)
          .get(actionNonce) as { idempotency_key: string } | undefined;
        if (usedNonce && usedNonce.idempotency_key !== idempotencyKey) {
          db.exec('ROLLBACK');
          return {
            ok: false,
            status: 409,
            code: 'ACTION_NONCE_REUSED',
            error: 'ACTION_NONCE_REUSED: Fresh wallet action authorization nonce was already consumed.',
          };
        }
      }
      const currentRow = this.readStatusRow(db, target.network, target.accountKey);
      const currentRev = currentRow ? Number(currentRow.revision) : 0;
      const currentStatus: PublisherModerationStatus = currentRow ? currentRow.status : 'active';
      if (currentStatus === 'suspended') {
        db.exec('ROLLBACK');
        return {
          ok: false,
          status: 409,
          code: 'PUBLISHER_STILL_SUSPENDED',
          error: 'Cannot approve offer relisting while publisher is still suspended.',
          currentRevision: currentRev,
          currentStatus,
        };
      }
      if (currentRev !== expectedRev) {
        db.exec('ROLLBACK');
        return {
          ok: false,
          status: 409,
          code: 'REVISION_CONFLICT',
          error: `REVISION_CONFLICT: expectedPublisherRevision=${expectedRev} does not match current revision=${currentRev}.`,
          currentRevision: currentRev,
          currentStatus,
        };
      }

      const decisionId = `mod_rel_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const eventId = `mod_evt_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      db.prepare(
        `INSERT INTO offer_relist_approvals(
           network, account_key, reinstatement_revision, offer_kind, slug, approved_revision,
           approved_instance_id, approved_terms_digest, approved_by, approved_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(network, account_key, reinstatement_revision, offer_kind, slug) DO UPDATE SET
           approved_revision = excluded.approved_revision,
           approved_instance_id = excluded.approved_instance_id,
           approved_terms_digest = excluded.approved_terms_digest,
           approved_by = excluded.approved_by,
           approved_at = excluded.approved_at`,
      ).run(
        target.network,
        target.accountKey,
        currentRev,
        input.kind,
        slug,
        offerRev,
        offerInstanceId ?? null,
        offerTermsDigest ?? null,
        input.actorDid,
        nowIso,
      );

      db.prepare(
        `INSERT INTO publisher_events(
           event_id, timestamp, event_type, network, account_key, target_did, actor_did,
           resource_id, revision_before, revision_after, status_before, status_after,
           reason_code, case_ref, decision_id, correlation_id, details_json
         ) VALUES (?, ?, 'offer_relist_approved', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        eventId,
        nowIso,
        target.network,
        target.accountKey,
        target.canonicalDid,
        input.actorDid,
        `${input.kind}:${slug}@rev${offerRev}`,
        currentRev,
        currentRev,
        currentStatus,
        currentStatus,
        reasonCode,
        caseRef,
        decisionId,
        correlationId ?? null,
        JSON.stringify({ kind: input.kind, slug, offerRevision: offerRev }),
      );

      const response: OfferRelistApprovalResult = {
        ok: true,
        decisionId,
        network: target.network,
        targetDid: target.canonicalDid,
        publisherRevision: currentRev,
        kind: input.kind,
        slug,
        offerRevision: offerRev,
        ...(offerInstanceId ? { offerInstanceId } : {}),
        ...(offerTermsDigest ? { offerTermsDigest } : {}),
        approvedAt: nowIso,
        idempotentReplay: false,
      };
      db.prepare(
        `INSERT INTO moderation_idempotency(
           idempotency_key, actor_did, target_key, action, terms_digest, decision_id, response_json, created_at
         ) VALUES (?, ?, ?, 'approve_offer', ?, ?, ?, ?)`,
      ).run(idempotencyKey, input.actorDid, targetKey, termsDigest, decisionId, JSON.stringify(response), nowIso);
      if (actionNonce) {
        db.prepare(`INSERT INTO used_action_nonces(nonce, idempotency_key, used_at) VALUES (?, ?, ?)`).run(
          actionNonce,
          idempotencyKey,
          nowIso,
        );
      }
      db.exec('COMMIT');
      this.enforcePrivatePermissions();
      return response;
    } catch {
      try {
        db.exec('ROLLBACK');
      } catch {}
      return { ok: false, status: 503, code: 'MODERATION_STORE_UNAVAILABLE', error: PUBLIC_MODERATION_UNAVAILABLE_MSG };
    }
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
        error: PUBLIC_MODERATION_UNAVAILABLE_MSG,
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
    const actionNonce = input.actionNonce ? sanitizeText(input.actionNonce, 128) : undefined;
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

    // Reject bulk `approvedOffers` on reinstatement BEFORE idempotency or any state change:
    // every relisted offer revision MUST be approved via its own separately signed `approve_offer` decision!
    if (Array.isArray(input.approvedOffers) && input.approvedOffers.length > 0) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_INPUT',
        error:
          'Bulk approvedOffers on reinstatement is forbidden; approve each reviewed offer separately via /api/v1/marketplace/admin/publishers/approve-offer with its own signed actionAuth.',
      };
    }
    const approvedOffers: ApprovedOfferRevisionSpec[] = [];

    const targetKey = `${target.network}:${target.accountKey}`;
    const termsDigest = this.computeTermsDigest({
      action,
      targetKey,
      targetDid: target.canonicalDid,
      expectedRevision: expectedRev,
      reasonCode,
      caseRef,
      nextReviewAt: nextReviewAt ?? null,
    });

    const nowIso = input.nowIso || this.nowFn().toISOString();
    const targetStatus: PublisherModerationStatus = action === 'suspend' ? 'suspended' : 'active';
    const requiresOfferReview = action === 'reinstate' ? 1 : 0;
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

      if (actionNonce) {
        const usedNonce = db
          .prepare(`SELECT idempotency_key FROM used_action_nonces WHERE nonce = ?`)
          .get(actionNonce) as { idempotency_key: string } | undefined;
        if (usedNonce && usedNonce.idempotency_key !== idempotencyKey) {
          db.exec('ROLLBACK');
          return {
            ok: false,
            status: 409,
            code: 'ACTION_NONCE_REUSED',
            error: 'ACTION_NONCE_REUSED: Fresh wallet action authorization nonce was already consumed.',
          };
        }
      }

      // 2. Check optimistic concurrency expectedRevision
      const currentRow = this.readStatusRow(db, target.network, target.accountKey);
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
      // Independent opaque appeal ID — NEVER embeds or derives from private `caseRef`!
      const appealRef =
        action === 'suspend' ? `APL-${randomBytes(6).toString('hex').toUpperCase()}` : undefined;

      // 3. Upsert authoritative publisher_status row
      db.prepare(
        `INSERT INTO publisher_status(
           network, account_key, canonical_did, status, revision, requires_offer_review,
           reason_code, case_ref, appeal_ref, reviewing_admin, effective_at, next_review_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(network, account_key) DO UPDATE SET
           canonical_did = excluded.canonical_did,
           status = excluded.status,
           revision = excluded.revision,
           requires_offer_review = excluded.requires_offer_review,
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
        requiresOfferReview,
        reasonCode,
        caseRef,
        appealRef ?? null,
        input.actorDid,
        nowIso,
        nextReviewAt ?? null,
        nowIso,
      );

      // 3b. Record any explicitly reviewed offer revisions approved during reinstatement
      if (action === 'reinstate' && approvedOffers.length > 0) {
        const insOffer = db.prepare(
          `INSERT INTO offer_relist_approvals(
             network, account_key, reinstatement_revision, offer_kind, slug, approved_revision, approved_by, approved_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(network, account_key, reinstatement_revision, offer_kind, slug) DO UPDATE SET
             approved_revision = excluded.approved_revision,
             approved_by = excluded.approved_by,
             approved_at = excluded.approved_at`,
        );
        for (const o of approvedOffers) {
          insOffer.run(target.network, target.accountKey, nextRev, o.kind, o.slug, o.revision, input.actorDid, nowIso);
        }
      }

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
        JSON.stringify({
          nextReviewAt: nextReviewAt ?? null,
          appealRef: appealRef ?? null,
          requiresOfferReview: requiresOfferReview === 1,
          approvedOffersCount: approvedOffers.length,
        }),
      );

      const response: ModerationDecisionResult = {
        ok: true,
        decisionId,
        status: targetStatus,
        revision: nextRev,
        requiresOfferReview: requiresOfferReview === 1,
        network: target.network,
        targetDid: target.canonicalDid,
        accountKey: target.accountKey,
        reasonCode,
        caseRef,
        ...(appealRef ? { appealRef } : {}),
        effectiveAt: nowIso,
        ...(nextReviewAt ? { nextReviewAt } : {}),
        ...(approvedOffers.length > 0 ? { approvedOffers } : {}),
        idempotentReplay: false,
      };

      // 5. Commit idempotency record + consumed action nonce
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
      if (actionNonce) {
        db.prepare(`INSERT INTO used_action_nonces(nonce, idempotency_key, used_at) VALUES (?, ?, ?)`).run(
          actionNonce,
          idempotencyKey,
          nowIso,
        );
      }

      // 6. Commit notification outbox record in the SAME transaction (minimal payload — no raw case notes)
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
          network: target.network,
          revision: nextRev,
          effectiveAt: nowIso,
        }),
      );

      db.exec('COMMIT');
      this.enforcePrivatePermissions();
      return response;
    } catch {
      try {
        db.exec('ROLLBACK');
      } catch {}
      return {
        ok: false,
        status: 503,
        code: 'MODERATION_STORE_UNAVAILABLE',
        error: PUBLIC_MODERATION_UNAVAILABLE_MSG,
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
      throw new Error(PUBLIC_MODERATION_UNAVAILABLE_MSG);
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
