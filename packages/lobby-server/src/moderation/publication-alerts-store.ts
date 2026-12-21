// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Durable SQLite Publication Alerts & Admin Security Inbox Store (PR B).
 *
 * Non-negotiable invariants:
 *  - Alerts trigger human review ONLY — no automated rule may ever suspend a publisher,
 *    lift a suspension, or alter user-defined Spend Control limits.
 *  - Every persisted event and outbound notification uses strictly allowlisted,
 *    bounded-length fields — raw request bodies, query strings, cookies, bearer tokens,
 *    signatures, raw payment headers, provider secrets, seed phrases, and private outputs
 *    are NEVER stored or transmitted.
 *  - Caller-supplied `X-Request-Id` is recorded strictly as untrusted correlation metadata
 *    and is NEVER used to collapse distinct denied operations.
 *  - Cross-process durable SQLite (`BEGIN IMMEDIATE` + WAL + `.initialized` sentinel)
 *    preserves counters, open cases, preservation holds, stable source-bucket keys,
 *    and serialized delivery leases across restarts and workers.
 *  - Previously initialized databases are strictly validated (sentinel, storeId,
 *    supported schema_version, and required tables) BEFORE any DDL runs so damaged or
 *    incomplete restores fail closed without recreating missing evidence tables.
 */

import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, chmodSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { resolveCanonicalPublisherKey } from './publisher-moderation-store.js';

export const ALERT_RULES_CONFIG_VERSION = 1 as const;
export const ALERT_SCHEMA_VERSION = 1 as const;
export const PUBLIC_ALERTS_UNAVAILABLE_MSG =
  'Security alerts store is temporarily unavailable; moderation containment remains enforced.';

const REQUIRED_ALERTS_TABLES = [
  'alerts_store_meta',
  'alert_events',
  'alert_cases',
  'alert_delivery_queue',
  'alert_audit_log',
] as const;

export type PublicationAlertEventType =
  | 'pub.authz.foreign_publisher_claim'
  | 'pub.authz.foreign_resource_edit'
  | 'pub.authz.lobby_binding_denied'
  | 'pub.authz.suspended_write_attempt'
  | 'pub.auth.unauthenticated_denied'
  | 'pub.diag.ordinary_collision'
  | 'pub.infra.store_unavailable'
  | 'pub.post_suspension.breach_confirmed'
  | 'mod.decision.suspended'
  | 'mod.decision.reinstated'
  | 'mod.decision.offer_approved'
  | 'admin.audit.read_or_export';

export type PublicationAlertOutcome = 'denied' | 'committed' | 'unavailable';
export type PublicationAlertResourceKind = 'service' | 'package' | 'lobby' | 'store' | 'admin' | 'workspace';
export type PublicationAlertRuleId = 'R1' | 'R2' | 'R3' | 'R4';
export type PublicationAlertSeverity = 'medium' | 'high' | 'critical';
export type PublicationAlertCaseStatus = 'open' | 'acknowledged' | 'investigating' | 'resolved';
export type PublicationAlertConfidence = 'verified_actor' | 'unattributed_source' | 'system_authoritative';

export interface AlertRulesConfig {
  version: typeof ALERT_RULES_CONFIG_VERSION;
  r1Threshold: number;
  r1WindowMs: number;
  r2Threshold: number;
  r2WindowMs: number;
  r3Threshold: number;
  r3WindowMs: number;
  r4Threshold: number;
  cooldownMs: number;
  retryDedupWindowMs: number;
  maxDeliveryAttempts: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  deliveryClaimLeaseMs: number;
}

export const DEFAULT_ALERT_RULES_CONFIG: Readonly<AlertRulesConfig> = Object.freeze({
  version: ALERT_RULES_CONFIG_VERSION,
  r1Threshold: 3,
  r1WindowMs: 10 * 60_000,
  r2Threshold: 1,
  r2WindowMs: 10 * 60_000,
  r3Threshold: 20,
  r3WindowMs: 5 * 60_000,
  r4Threshold: 1,
  cooldownMs: 30 * 60_000,
  retryDedupWindowMs: 5 * 60_000,
  maxDeliveryAttempts: 5,
  baseBackoffMs: 10_000,
  maxBackoffMs: 10 * 60_000,
  deliveryClaimLeaseMs: 30_000,
});

export interface RecordPublicationAlertEventInput {
  eventType: PublicationAlertEventType;
  outcome: PublicationAlertOutcome;
  reasonCode: string;
  /** Verified authenticated actor DID (strictly null/omitted when unauthenticated). */
  verifiedActorDid?: string | null;
  /** Unverified publisher DID claimed by the caller (kept separate, never used for attribution). */
  claimedPublisherDid?: string | null;
  /** Target publisher DID owning the affected resource (never blamed for another actor's attempt). */
  targetPublisherDid?: string | null;
  resourceKind: PublicationAlertResourceKind;
  resourceId?: string | null;
  revision?: number | null;
  httpMethod?: string | null;
  routeGroup?: string | null;
  /** Server-generated per-request ID so one HTTP request across route+store layers counts at most once. */
  serverRequestId?: string | null;
  /** Verified server-side idempotency token (NEVER caller-supplied X-Request-Id). */
  serverIdempotencyKey?: string | null;
  /** Untrusted caller correlation header (`X-Request-Id`), bounded <= 128 chars, metadata only. */
  correlationId?: string | null;
  decisionId?: string | null;
  /** Trusted remote IP (or forwarded IP only when `trustProxy` is enabled). */
  sourceIp?: string | null;
  forwardedFor?: string | null;
}

export interface StoredPublicationAlertEvent {
  seq: number;
  serverEventId: string;
  occurredAt: string;
  eventType: PublicationAlertEventType;
  outcome: PublicationAlertOutcome;
  reasonCode: string;
  verifiedActorKey: string | null;
  verifiedActorDid: string | null;
  verifiedActorMasked: string;
  verifiedNetwork: 'ccd:mainnet' | 'ccd:testnet' | null;
  claimedPublisherRef: string | null;
  claimedUnverified: boolean;
  targetPublisherRef: string | null;
  resourceKind: PublicationAlertResourceKind;
  resourceId: string | null;
  revision: number | null;
  routeGroup: string | null;
  caseId: string | null;
  decisionId: string | null;
  correlationId: string | null;
  sourceBucketHash: string | null;
  evidenceConfidence: PublicationAlertConfidence;
}

export interface PublicationAlertCaseRecord {
  caseId: string;
  ruleId: PublicationAlertRuleId;
  groupingKey: string;
  severity: PublicationAlertSeverity;
  status: PublicationAlertCaseStatus;
  /** Canonical alias-grouping key (`ccd:<net>:ccd29:<hex>`). Never pass directly as a DID. */
  verifiedActorKey: string | null;
  /** Verified original network-bound DID (admin-only inbox view; never emitted in outbound notifications). */
  verifiedActorDid: string | null;
  verifiedActorMasked: string;
  verifiedNetwork: 'ccd:mainnet' | 'ccd:testnet' | null;
  sourceBucketHash: string | null;
  evidenceConfidence: PublicationAlertConfidence;
  firstSeenAt: string;
  lastSeenAt: string;
  eventCount: number;
  distinctTargets: string[];
  affectedTargetCount: number;
  latestReasonCode: string;
  latestEventType: PublicationAlertEventType;
  lastNotifiedAt: string | null;
  lastNotifiedSeverity: PublicationAlertSeverity | null;
  notificationCount: number;
  reopenCount: number;
  resolvedAfterSeq: number;
  ownerDid: string | null;
  resolutionCode: string | null;
  preservationHold: boolean;
  holdOwner: string | null;
  holdReviewAt: string | null;
  holdReleaseCriteria: string | null;
  holdUpdatedAt: string | null;
  updatedAt: string;
  revision: number;
}

/** Strictly allowlisted minimal outbound notification payload (no raw bodies, secrets, or unmasked PII). */
export interface UrgentAlertNotificationPayload {
  schemaVersion: 1;
  alertId: string;
  caseId: string;
  ruleId: PublicationAlertRuleId;
  severity: PublicationAlertSeverity;
  eventCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  maskedActorRef: string;
  affectedTargetCount: number;
  adminInboxUrl: string;
}

export interface AlertDeliveryRecord {
  deliveryId: string;
  alertId: string;
  caseId: string;
  ruleId: PublicationAlertRuleId;
  severity: PublicationAlertSeverity;
  payload: UrgentAlertNotificationPayload;
  status: 'pending' | 'in_flight' | 'retrying' | 'delivered' | 'dead_letter';
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string;
  claimId: string | null;
  claimExpiresAt: string | null;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
  deliveredAt: string | null;
}

export interface AlertDeliveryHealthSummary {
  pendingCount: number;
  inFlightCount: number;
  retryingCount: number;
  deadLetterCount: number;
  deliveredCount: number;
  oldestPendingAgeMs: number;
  lastErrorCode: string | null;
  destinationConfigured: boolean;
  dispatcherRunning: boolean;
  retentionRunning: boolean;
}

export type AlertNotificationAdapter = (args: {
  destinationUrl: string;
  payload: UrgentAlertNotificationPayload;
  payloadJson: string;
  signatureHeader: string;
  deliveryId: string;
  alertId: string;
}) => Promise<{ ok: boolean; status?: number; errorCode?: string }>;

export interface PublicationAlertsStoreOptions {
  /** Durable SQLite path. Defaults to `~/.agent-os-lobby/publication-alerts.sqlite`. */
  dbPath?: string;
  /** Operator-configurable detection & cooldown rules. */
  rules?: Partial<AlertRulesConfig>;
  /** Host-managed signing secret required when `destinationUrl` is enabled. */
  signingSecret?: string;
  /** Optional explicit deployment-wide HMAC key for source bucketing (defaults to persisted store key). */
  sourceBucketKey?: string;
  /** Whether to trust `X-Forwarded-For` (default false — ignore untrusted proxy headers). */
  trustProxy?: boolean;
  /** Fixed host-configured approved notification destination URL (HTTPS or loopback for tests). */
  destinationUrl?: string;
  /** Authenticated admin inbox URL embedded in notifications. */
  adminInboxUrl?: string;
  /** Optional custom delivery adapter (defaults to signed HTTPS fetch when destinationUrl is configured). */
  deliveryAdapter?: AlertNotificationAdapter;
  /** Background delivery flush interval in ms (0 disables scheduled flushing; default 5000 when destination configured). */
  flushIntervalMs?: number;
  /** Background retention sweep interval in ms (0 disables scheduled sweep; default 3600000). */
  retentionIntervalMs?: number;
  /** Event retention window in ms for scheduled sweep (default 30 days). */
  eventRetentionMs?: number;
  /** Resolved case retention window in ms for scheduled sweep (default 90 days). */
  resolvedCaseRetentionMs?: number;
  /** Injectable deterministic clock for testing (defaults to `Date.now`). */
  nowMs?: () => number;
}

interface SqliteAlertsDb {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes?: number; lastInsertRowid?: number | bigint };
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Array<Record<string, unknown>>;
  };
  close(): void;
}

const requireNodeModule = createRequire(import.meta.url);

const SEVERITY_RANK: Record<PublicationAlertSeverity, number> = {
  medium: 1,
  high: 2,
  critical: 3,
};

const R1_EVENT_TYPES = new Set<PublicationAlertEventType>([
  'pub.authz.foreign_publisher_claim',
  'pub.authz.foreign_resource_edit',
  'pub.authz.lobby_binding_denied',
]);

const R4_EVENT_TYPES = new Set<PublicationAlertEventType>([
  'pub.infra.store_unavailable',
  'pub.post_suspension.breach_confirmed',
]);

function clampBoundedString(raw: string | null | undefined, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

function sanitizeCode(raw: string | null | undefined, fallback: string): string {
  const cleaned = (raw || '').trim().replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 64);
  return cleaned || fallback;
}

/** Masks a Concordium DID or account address so urgent alerts never expose raw full identities. */
export function maskActorReference(didOrAccount: string | null | undefined): string {
  const raw = (didOrAccount || '').trim();
  if (!raw) return 'unattributed';
  const ccdMatch = raw.match(/^(did:ccd:(?:mainnet|testnet):)(.+)$/);
  if (ccdMatch) {
    const prefix = ccdMatch[1]!;
    const addr = ccdMatch[2]!;
    if (addr.length <= 10) return `${prefix}${addr.slice(0, 3)}…`;
    return `${prefix}${addr.slice(0, 4)}…${addr.slice(-4)}`;
  }
  if (raw.length <= 10) return `${raw.slice(0, 3)}…`;
  return `${raw.slice(0, 4)}…${raw.slice(-4)}`;
}

/**
 * Computes a keyed HMAC-SHA256 source bucket digest from the trusted source IP.
 * Untrusted `X-Forwarded-For` headers are strictly ignored unless `trustProxy === true`.
 */
export function computeKeyedSourceBucket(
  remoteIp: string | null | undefined,
  forwardedFor: string | null | undefined,
  trustProxy: boolean,
  hmacSecret: string,
): string {
  let effectiveIp = '';
  if (trustProxy && typeof forwardedFor === 'string' && forwardedFor.trim()) {
    effectiveIp = forwardedFor.split(',')[0]?.trim() || '';
  }
  if (!effectiveIp && typeof remoteIp === 'string' && remoteIp.trim()) {
    effectiveIp = remoteIp.trim();
  }
  if (!effectiveIp) effectiveIp = 'unknown-source';
  effectiveIp = effectiveIp.replace(/^::ffff:/i, '').slice(0, 64);
  return `src_${createHmac('sha256', hmacSecret).update(`source-bucket:v1:${effectiveIp}`, 'utf8').digest('hex').slice(0, 24)}`;
}

/** Validates an operator-configured notification destination URL (HTTPS or loopback for test mocks). */
export function validateAlertDestinationUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('INVALID_ALERT_DESTINATION_URL: Alert notification destination must be a valid URL.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('INVALID_ALERT_DESTINATION_URL: Alert destination URL must not embed credentials.');
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (parsed.protocol === 'https:') {
    return parsed.toString();
  }
  if (parsed.protocol === 'http:' && isLoopback) {
    return parsed.toString();
  }
  throw new Error('INVALID_ALERT_DESTINATION_URL: Alert destination must use HTTPS (or loopback HTTP for staging/tests).');
}

/** Builds a strictly allowlisted minimal notification payload — zero raw bodies, secrets, or tokens. */
export function buildAllowlistedNotificationPayload(
  input: UrgentAlertNotificationPayload,
): UrgentAlertNotificationPayload {
  return {
    schemaVersion: 1,
    alertId: String(input.alertId).slice(0, 80),
    caseId: String(input.caseId).slice(0, 80),
    ruleId: input.ruleId,
    severity: input.severity,
    eventCount: Math.max(1, Math.floor(Number(input.eventCount) || 1)),
    firstSeenAt: String(input.firstSeenAt).slice(0, 40),
    lastSeenAt: String(input.lastSeenAt).slice(0, 40),
    maskedActorRef: String(input.maskedActorRef || 'unattributed').slice(0, 64),
    affectedTargetCount: Math.max(0, Math.floor(Number(input.affectedTargetCount) || 0)),
    adminInboxUrl: String(input.adminInboxUrl).slice(0, 256),
  };
}

export function defaultPublicationAlertsDbPath(): string {
  const envPath = (process.env.AGENT_OS_ALERTS_DB_PATH || '').trim();
  if (envPath) return envPath;
  return join(homedir(), '.agent-os-lobby', 'publication-alerts.sqlite');
}

function tryRestrictFilePermissions(filePath: string): void {
  if (process.platform === 'win32') return;
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best-effort on POSIX
  }
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export class PublicationAlertsStore {
  readonly dbPath: string;
  readonly sentinelPath: string;
  readonly rules: Readonly<AlertRulesConfig>;
  readonly trustProxy: boolean;
  readonly destinationUrl: string | null;
  readonly adminInboxUrl: string;
  readonly flushIntervalMs: number;
  readonly retentionIntervalMs: number;
  readonly eventRetentionMs: number;
  readonly resolvedCaseRetentionMs: number;
  private readonly outboundSigningSecret: string | null;
  private readonly explicitSourceBucketKey: string | null;
  private sourceBucketKey: string | null = null;
  private readonly deliveryAdapter: AlertNotificationAdapter;
  private readonly nowMs: () => number;
  private db: SqliteAlertsDb | null = null;
  private storeId: string | null = null;
  private unavailableError: string | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private retentionTimer: ReturnType<typeof setInterval> | null = null;
  private activeFlushPromise: Promise<unknown> | null = null;
  private stopped = false;

  constructor(options: PublicationAlertsStoreOptions = {}) {
    this.dbPath = options.dbPath?.trim() || defaultPublicationAlertsDbPath();
    this.sentinelPath = `${this.dbPath}.initialized`;
    this.rules = Object.freeze({
      ...DEFAULT_ALERT_RULES_CONFIG,
      ...(options.rules ?? {}),
      version: ALERT_RULES_CONFIG_VERSION,
    });
    this.trustProxy = options.trustProxy ?? process.env.AGENT_OS_TRUST_PROXY === '1';
    this.destinationUrl = validateAlertDestinationUrl(
      options.destinationUrl !== undefined
        ? options.destinationUrl
        : (process.env.AGENT_OS_ALERT_DESTINATION_URL ?? null),
    );
    this.adminInboxUrl =
      options.adminInboxUrl?.trim() ||
      process.env.AGENT_OS_ADMIN_INBOX_URL?.trim() ||
      'https://agent-os-protocol.com/services/#admin-security-inbox';
    this.outboundSigningSecret =
      options.signingSecret?.trim() ||
      process.env.AGENT_OS_ALERT_SIGNING_SECRET?.trim() ||
      null;
    if (this.destinationUrl && !this.outboundSigningSecret) {
      throw new Error(
        'INVALID_ALERT_SIGNING_SECRET: Outbound alert delivery requires an explicit signingSecret (or AGENT_OS_ALERT_SIGNING_SECRET).',
      );
    }
    this.explicitSourceBucketKey =
      options.sourceBucketKey?.trim() ||
      process.env.AGENT_OS_ALERT_SOURCE_BUCKET_KEY?.trim() ||
      null;
    this.flushIntervalMs =
      options.flushIntervalMs !== undefined
        ? Math.max(0, Math.floor(options.flushIntervalMs))
        : parsePositiveIntEnv(process.env.AGENT_OS_ALERT_FLUSH_INTERVAL_MS, 5_000);
    this.retentionIntervalMs =
      options.retentionIntervalMs !== undefined
        ? Math.max(0, Math.floor(options.retentionIntervalMs))
        : parsePositiveIntEnv(process.env.AGENT_OS_ALERT_RETENTION_INTERVAL_MS, 60 * 60_000);
    this.eventRetentionMs =
      options.eventRetentionMs !== undefined
        ? Math.max(0, Math.floor(options.eventRetentionMs))
        : parsePositiveIntEnv(process.env.AGENT_OS_ALERT_EVENT_RETENTION_MS, 30 * 24 * 60 * 60_000);
    this.resolvedCaseRetentionMs =
      options.resolvedCaseRetentionMs !== undefined
        ? Math.max(0, Math.floor(options.resolvedCaseRetentionMs))
        : parsePositiveIntEnv(process.env.AGENT_OS_ALERT_CASE_RETENTION_MS, 90 * 24 * 60 * 60_000);
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.deliveryAdapter =
      options.deliveryAdapter ??
      (async ({ destinationUrl, payloadJson, signatureHeader, deliveryId, alertId }) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8_000);
        try {
          const resp = await fetch(destinationUrl, {
            method: 'POST',
            redirect: 'error',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-alert-signature': signatureHeader,
              'x-agent-os-delivery-id': deliveryId,
              'x-agent-os-alert-id': alertId,
            },
            body: payloadJson,
            signal: controller.signal,
          });
          if (resp.ok) return { ok: true, status: resp.status };
          return { ok: false, status: resp.status, errorCode: `HTTP_${resp.status}` };
        } catch (err: any) {
          return { ok: false, errorCode: sanitizeCode(err?.code || err?.name, 'DELIVERY_NETWORK_ERROR') };
        } finally {
          clearTimeout(timer);
        }
      });

    this.initializeOrVerify();
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  private ensureColumnExists(db: SqliteAlertsDb, table: string, column: string, definitionSql: string): void {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => String(c.name) === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definitionSql}`);
    }
  }

  private initializeOrVerify(): void {
    // Serialize first-time initialization across concurrent workers so a second worker
    // never mistakes an in-progress first boot for an incomplete markerless restore,
    // and keep directory preparation + lock acquisition inside the filesystem error boundary.
    const initLockPath = `${this.dbPath}.init-lock`;
    let acquiredInitLock = false;
    let opened: SqliteAlertsDb | null = null;

    try {
      let sentinelExists = existsSync(this.sentinelPath);
      let dbExists = existsSync(this.dbPath);

      if (!sentinelExists && !dbExists) {
        mkdirSync(dirname(this.dbPath), { recursive: true });
        const lockDeadline = performance.now() + 2_000;
        while (performance.now() < lockDeadline) {
          try {
            const fd = openSync(initLockPath, 'wx');
            acquiredInitLock = true;
            try {
              writeSync(fd, JSON.stringify({ pid: process.pid, ts: this.nowIso() }), null, 'utf8');
            } finally {
              closeSync(fd);
            }
            break;
          } catch (err: any) {
            if (err?.code !== 'EEXIST') {
              throw err;
            }
            if (existsSync(this.sentinelPath) || existsSync(this.dbPath)) break;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          }
        }
      }

      // Once a peer has opened SQLite under the lock, its schema transaction,
      // durable commit and atomic marker rename can outlast lock acquisition.
      // Give publication its own bounded wait. Never take over a peer's lock.
      if (!acquiredInitLock && !existsSync(this.sentinelPath) && existsSync(this.dbPath)) {
        const waitDeadline = performance.now() + 8_000;
        while (performance.now() < waitDeadline && existsSync(initLockPath) && !existsSync(this.sentinelPath)) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
      }

      // Re-read both files after lock/wait so a completed peer boot opens through validation.
      sentinelExists = existsSync(this.sentinelPath);
      dbExists = existsSync(this.dbPath);

      if (sentinelExists && !dbExists) {
        this.unavailableError = 'ALERTS_STORE_UNAVAILABLE: Previously initialized alerts database is missing.';
        this.db = null;
        return;
      }

      if (!sentinelExists && !acquiredInitLock && (!dbExists || existsSync(initLockPath))) {
        // Timeout or contention never confers first-boot ownership.
        this.unavailableError =
          'ALERTS_STORE_UNAVAILABLE: Alerts store first-boot initialization is owned by another worker; retry shortly.';
        this.db = null;
        return;
      }

      if (!sentinelExists && dbExists) {
        // CRITICAL (P1.2): Never certify a pre-existing markerless DB file (zero-byte or
        // partially restored) as a fresh first boot, and NEVER run DDL or write `.initialized`.
        this.unavailableError =
          'ALERTS_STORE_UNAVAILABLE: Pre-existing alerts database is missing its .initialized sentinel; require a matched restore or verified repair.';
        this.db = null;
        return;
      }

      let expectedStoreId: string | null = null;
      if (sentinelExists) {
        try {
          const parsed = JSON.parse(readFileSync(this.sentinelPath, 'utf8')) as Record<string, unknown>;
          if (
            parsed?.schemaVersion !== ALERT_SCHEMA_VERSION ||
            typeof parsed.storeId !== 'string' ||
            !parsed.storeId.trim()
          ) {
            this.unavailableError = 'ALERTS_STORE_UNAVAILABLE: Alerts initialization sentinel is corrupted.';
            this.db = null;
            return;
          }
          expectedStoreId = parsed.storeId.trim();
        } catch {
          this.unavailableError = 'ALERTS_STORE_UNAVAILABLE: Alerts initialization sentinel is unreadable.';
          this.db = null;
          return;
        }
      }

      const mod = requireNodeModule('node:sqlite') as { DatabaseSync: new (p: string) => SqliteAlertsDb };
      if (!sentinelExists) {
        mkdirSync(dirname(this.dbPath), { recursive: true });
      } else if (statSync(this.dbPath).size === 0) {
        throw new Error('ALERTS_STORE_UNAVAILABLE: Previously initialized alerts database file is empty.');
      }
      opened = new mod.DatabaseSync(this.dbPath);
      opened.exec('PRAGMA busy_timeout = 2000;');

        if (sentinelExists) {
          // CRITICAL (P1.6): Validate required tables, storeId, and supported schema_version
          // BEFORE running ANY DDL so damaged/incomplete restores fail closed without recreating tables!
          const existingTables = new Set(
            opened
              .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
              .all()
              .map((r) => String(r.name)),
          );
          const missingTables = REQUIRED_ALERTS_TABLES.filter((t) => !existingTables.has(t));
          if (missingTables.length > 0) {
            throw new Error(
              `ALERTS_STORE_UNAVAILABLE: Restored alerts database is missing required table(s): ${missingTables.join(', ')}.`,
            );
          }

          const meta = opened
            .prepare('SELECT schema_version, store_id FROM alerts_store_meta WHERE id = 1')
            .get();
          if (!meta) {
            throw new Error('ALERTS_STORE_UNAVAILABLE: Alerts database metadata missing after prior initialization.');
          }
          const dbSchemaVersion = Number(meta.schema_version);
          if (!Number.isInteger(dbSchemaVersion) || dbSchemaVersion !== ALERT_SCHEMA_VERSION) {
            throw new Error(
              `ALERTS_STORE_UNAVAILABLE: Unsupported alerts schema version (${String(meta.schema_version)}).`,
            );
          }
          const dbStoreId = typeof meta.store_id === 'string' ? meta.store_id.trim() : '';
          if (!dbStoreId || dbStoreId !== expectedStoreId) {
            throw new Error('ALERTS_STORE_UNAVAILABLE: Alerts database storeId does not match initialization sentinel.');
          }

          opened.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
          // Additive column migrations strictly on verified schema v1 stores
          opened.exec('BEGIN IMMEDIATE');
          try {
            this.ensureColumnExists(opened, 'alerts_store_meta', 'source_bucket_key', 'TEXT');
            this.ensureColumnExists(opened, 'alert_events', 'verified_actor_did', 'TEXT');
            this.ensureColumnExists(opened, 'alert_cases', 'verified_actor_did', 'TEXT');
            this.ensureColumnExists(opened, 'alert_cases', 'resolved_after_seq', 'INTEGER NOT NULL DEFAULT 0');
            this.ensureColumnExists(opened, 'alert_delivery_queue', 'claim_id', 'TEXT');
            this.ensureColumnExists(opened, 'alert_delivery_queue', 'claimed_at_ms', 'INTEGER');
            this.ensureColumnExists(opened, 'alert_delivery_queue', 'claim_expires_at_ms', 'INTEGER');

            const metaKeyRow = opened.prepare('SELECT source_bucket_key FROM alerts_store_meta WHERE id = 1').get();
            let persistedBucketKey =
              typeof metaKeyRow?.source_bucket_key === 'string' && metaKeyRow.source_bucket_key.trim()
                ? metaKeyRow.source_bucket_key.trim()
                : null;
            if (!persistedBucketKey) {
              persistedBucketKey = this.explicitSourceBucketKey || randomBytes(32).toString('hex');
              opened
                .prepare('UPDATE alerts_store_meta SET source_bucket_key = ? WHERE id = 1')
                .run(persistedBucketKey);
            }
            this.sourceBucketKey = this.explicitSourceBucketKey || persistedBucketKey;
            opened.exec('COMMIT');
          } catch (err) {
            try {
              opened.exec('ROLLBACK');
            } catch {
              // ignore
            }
            throw err;
          }
        } else {
          // Truly absent store: fresh first-time initialization
          opened.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            PRAGMA busy_timeout = 2000;
            CREATE TABLE IF NOT EXISTS alerts_store_meta (
              id INTEGER PRIMARY KEY CHECK (id = 1),
              schema_version INTEGER NOT NULL,
              store_id TEXT NOT NULL,
              source_bucket_key TEXT NOT NULL,
              created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS alert_events (
              seq INTEGER PRIMARY KEY AUTOINCREMENT,
              server_event_id TEXT NOT NULL UNIQUE,
              occurred_at TEXT NOT NULL,
              occurred_at_ms INTEGER NOT NULL,
              event_type TEXT NOT NULL,
              outcome TEXT NOT NULL,
              reason_code TEXT NOT NULL,
              verified_actor_key TEXT,
              verified_actor_did TEXT,
              verified_actor_masked TEXT NOT NULL,
              verified_network TEXT,
              claimed_publisher_ref TEXT,
              claimed_unverified INTEGER NOT NULL DEFAULT 0,
              target_publisher_ref TEXT,
              resource_kind TEXT NOT NULL,
              resource_id TEXT,
              revision INTEGER,
              route_group TEXT,
              operation_fingerprint TEXT NOT NULL,
              server_request_id TEXT,
              server_idempotency_key TEXT,
              case_id TEXT,
              decision_id TEXT,
              correlation_id TEXT,
              source_bucket_hash TEXT,
              evidence_confidence TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_alert_events_type_actor_time
              ON alert_events(event_type, verified_actor_key, occurred_at_ms);
            CREATE INDEX IF NOT EXISTS idx_alert_events_type_bucket_time
              ON alert_events(event_type, route_group, source_bucket_hash, occurred_at_ms);
            CREATE INDEX IF NOT EXISTS idx_alert_events_case_seq
              ON alert_events(case_id, seq);
            CREATE INDEX IF NOT EXISTS idx_alert_events_req
              ON alert_events(server_request_id);
            CREATE INDEX IF NOT EXISTS idx_alert_events_idem
              ON alert_events(event_type, server_idempotency_key, operation_fingerprint, occurred_at_ms);

            CREATE TABLE IF NOT EXISTS alert_cases (
              case_id TEXT PRIMARY KEY,
              rule_id TEXT NOT NULL,
              grouping_key TEXT NOT NULL UNIQUE,
              severity TEXT NOT NULL,
              status TEXT NOT NULL,
              verified_actor_key TEXT,
              verified_actor_did TEXT,
              verified_actor_masked TEXT NOT NULL,
              verified_network TEXT,
              source_bucket_hash TEXT,
              evidence_confidence TEXT NOT NULL,
              first_seen_at TEXT NOT NULL,
              last_seen_at TEXT NOT NULL,
              last_seen_at_ms INTEGER NOT NULL,
              event_count INTEGER NOT NULL DEFAULT 1,
              distinct_targets_json TEXT NOT NULL DEFAULT '[]',
              latest_reason_code TEXT NOT NULL,
              latest_event_type TEXT NOT NULL,
              last_notified_at TEXT,
              last_notified_at_ms INTEGER,
              last_notified_severity TEXT,
              notification_count INTEGER NOT NULL DEFAULT 0,
              reopen_count INTEGER NOT NULL DEFAULT 0,
              resolved_after_seq INTEGER NOT NULL DEFAULT 0,
              owner_did TEXT,
              resolution_code TEXT,
              preservation_hold INTEGER NOT NULL DEFAULT 0,
              hold_owner TEXT,
              hold_review_at TEXT,
              hold_release_criteria TEXT,
              hold_updated_at TEXT,
              updated_at TEXT NOT NULL,
              revision INTEGER NOT NULL DEFAULT 1
            );
            CREATE INDEX IF NOT EXISTS idx_alert_cases_status_seen
              ON alert_cases(status, last_seen_at_ms DESC, case_id DESC);

            CREATE TABLE IF NOT EXISTS alert_delivery_queue (
              delivery_id TEXT PRIMARY KEY,
              alert_id TEXT NOT NULL,
              case_id TEXT NOT NULL,
              dedup_key TEXT NOT NULL UNIQUE,
              rule_id TEXT NOT NULL,
              severity TEXT NOT NULL,
              payload_json TEXT NOT NULL,
              status TEXT NOT NULL,
              attempts INTEGER NOT NULL DEFAULT 0,
              max_attempts INTEGER NOT NULL,
              next_attempt_at TEXT NOT NULL,
              next_attempt_at_ms INTEGER NOT NULL,
              claim_id TEXT,
              claimed_at_ms INTEGER,
              claim_expires_at_ms INTEGER,
              last_error_code TEXT,
              created_at TEXT NOT NULL,
              created_at_ms INTEGER NOT NULL,
              updated_at TEXT NOT NULL,
              delivered_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_alert_delivery_status_next
              ON alert_delivery_queue(status, next_attempt_at_ms);

            CREATE TABLE IF NOT EXISTS alert_audit_log (
              seq INTEGER PRIMARY KEY AUTOINCREMENT,
              audit_id TEXT NOT NULL UNIQUE,
              occurred_at TEXT NOT NULL,
              actor_did TEXT NOT NULL,
              action TEXT NOT NULL,
              case_id TEXT,
              correlation_id TEXT,
              details_json TEXT NOT NULL
            );
          `);

          opened.exec('BEGIN IMMEDIATE');
          try {
            const newStoreId = `alerts_${randomUUID()}`;
            const newBucketKey = this.explicitSourceBucketKey || randomBytes(32).toString('hex');
            opened
              .prepare(
                'INSERT INTO alerts_store_meta (id, schema_version, store_id, source_bucket_key, created_at) VALUES (1, ?, ?, ?, ?)',
              )
              .run(ALERT_SCHEMA_VERSION, newStoreId, newBucketKey, this.nowIso());
            expectedStoreId = newStoreId;
            this.sourceBucketKey = newBucketKey;
            opened.exec('COMMIT');
          } catch (err) {
            try {
              opened.exec('ROLLBACK');
            } catch {
              // ignore
            }
            throw err;
          }

          const tmpSentinel = `${this.sentinelPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
          writeFileSync(
            tmpSentinel,
            JSON.stringify(
              { schemaVersion: ALERT_SCHEMA_VERSION, storeId: expectedStoreId, initializedAt: this.nowIso() },
              null,
              2,
            ),
            'utf8',
          );
          tryRestrictFilePermissions(tmpSentinel);
          renameSync(tmpSentinel, this.sentinelPath);
        }

      tryRestrictFilePermissions(this.dbPath);

      this.db = opened;
      this.storeId = expectedStoreId;
      this.unavailableError = null;
    } catch (err: any) {
      if (opened) {
        try {
          opened.close();
        } catch {
          // ignore
        }
      }
      this.db = null;
      this.unavailableError = `ALERTS_STORE_UNAVAILABLE: ${String(err?.message || 'Unable to open alerts SQLite store.')}`;
    } finally {
      if (acquiredInitLock) {
        try {
          if (existsSync(initLockPath)) unlinkSync(initLockPath);
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * Starts lifecycle-managed background delivery dispatcher (when `destinationUrl` is configured
   * and `flushIntervalMs > 0`) and scheduled retention sweep (when `retentionIntervalMs > 0`).
   * Timers are unref'd so standalone CLI processes never hang, and `stopBackgroundLoops()` waits
   * for any in-flight flush before closing SQLite.
   */
  startBackgroundLoops(): void {
    this.stopped = false;
    if (this.destinationUrl && this.flushIntervalMs > 0 && !this.flushTimer) {
      const tickFlush = () => {
        if (this.stopped || !this.isAvailable() || this.activeFlushPromise) return;
        const p = this.flushDeliveryQueue()
          .catch(() => undefined)
          .finally(() => {
            if (this.activeFlushPromise === p) this.activeFlushPromise = null;
          });
        this.activeFlushPromise = p;
      };
      this.flushTimer = setInterval(tickFlush, this.flushIntervalMs);
      this.flushTimer.unref?.();
    }
    if (this.retentionIntervalMs > 0 && !this.retentionTimer) {
      const tickRetention = () => {
        if (this.stopped || !this.isAvailable()) return;
        try {
          this.runRetentionSweep({
            eventRetentionMs: this.eventRetentionMs,
            resolvedCaseRetentionMs: this.resolvedCaseRetentionMs,
          });
        } catch {
          // Non-fatal scheduled sweep error
        }
      };
      this.retentionTimer = setInterval(tickRetention, this.retentionIntervalMs);
      this.retentionTimer.unref?.();
    }
  }

  async stopBackgroundLoops(): Promise<void> {
    this.stopped = true;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = null;
    }
    if (this.activeFlushPromise) {
      try {
        await this.activeFlushPromise;
      } catch {
        // ignore
      }
      this.activeFlushPromise = null;
    }
  }

  /** Triggers an asynchronous background flush immediately when the dispatcher loop is active. */
  private scheduleImmediateFlushIfRunning(): void {
    if (this.stopped || !this.flushTimer || !this.destinationUrl || this.activeFlushPromise) return;
    const p = this.flushDeliveryQueue()
      .catch(() => undefined)
      .finally(() => {
        if (this.activeFlushPromise === p) this.activeFlushPromise = null;
      });
    this.activeFlushPromise = p;
  }

  close(): void {
    this.stopped = true;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = null;
    }
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
  }

  isAvailable(): boolean {
    if (!this.db || this.unavailableError) return false;
    if (!existsSync(this.dbPath) || !existsSync(this.sentinelPath)) {
      this.unavailableError = 'ALERTS_STORE_UNAVAILABLE: Initialized alerts database files are missing.';
      this.close();
      return false;
    }
    return true;
  }

  getUnavailableError(): string | null {
    return this.unavailableError;
  }

  private requireDb(): SqliteAlertsDb {
    if (!this.isAvailable() || !this.db) {
      throw new Error(this.unavailableError || PUBLIC_ALERTS_UNAVAILABLE_MSG);
    }
    return this.db;
  }

  private withImmediateTx<T>(fn: (db: SqliteAlertsDb) => T): T {
    const db = this.requireDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  private rowToEvent(row: Record<string, unknown>): StoredPublicationAlertEvent {
    return {
      seq: Number(row.seq),
      serverEventId: String(row.server_event_id),
      occurredAt: String(row.occurred_at),
      eventType: String(row.event_type) as PublicationAlertEventType,
      outcome: String(row.outcome) as PublicationAlertOutcome,
      reasonCode: String(row.reason_code),
      verifiedActorKey: typeof row.verified_actor_key === 'string' ? row.verified_actor_key : null,
      verifiedActorDid: typeof row.verified_actor_did === 'string' ? row.verified_actor_did : null,
      verifiedActorMasked: String(row.verified_actor_masked || 'unattributed'),
      verifiedNetwork:
        row.verified_network === 'ccd:mainnet' || row.verified_network === 'ccd:testnet'
          ? row.verified_network
          : null,
      claimedPublisherRef: typeof row.claimed_publisher_ref === 'string' ? row.claimed_publisher_ref : null,
      claimedUnverified: Number(row.claimed_unverified) === 1,
      targetPublisherRef: typeof row.target_publisher_ref === 'string' ? row.target_publisher_ref : null,
      resourceKind: String(row.resource_kind) as PublicationAlertResourceKind,
      resourceId: typeof row.resource_id === 'string' ? row.resource_id : null,
      revision: typeof row.revision === 'number' ? row.revision : null,
      routeGroup: typeof row.route_group === 'string' ? row.route_group : null,
      caseId: typeof row.case_id === 'string' ? row.case_id : null,
      decisionId: typeof row.decision_id === 'string' ? row.decision_id : null,
      correlationId: typeof row.correlation_id === 'string' ? row.correlation_id : null,
      sourceBucketHash: typeof row.source_bucket_hash === 'string' ? row.source_bucket_hash : null,
      evidenceConfidence: String(row.evidence_confidence) as PublicationAlertConfidence,
    };
  }

  private rowToCase(row: Record<string, unknown>): PublicationAlertCaseRecord {
    let distinctTargets: string[] = [];
    try {
      const parsed = JSON.parse(String(row.distinct_targets_json || '[]'));
      if (Array.isArray(parsed)) {
        distinctTargets = parsed.filter((x): x is string => typeof x === 'string');
      }
    } catch {
      distinctTargets = [];
    }
    return {
      caseId: String(row.case_id),
      ruleId: String(row.rule_id) as PublicationAlertRuleId,
      groupingKey: String(row.grouping_key),
      severity: String(row.severity) as PublicationAlertSeverity,
      status: String(row.status) as PublicationAlertCaseStatus,
      verifiedActorKey: typeof row.verified_actor_key === 'string' ? row.verified_actor_key : null,
      verifiedActorDid: typeof row.verified_actor_did === 'string' ? row.verified_actor_did : null,
      verifiedActorMasked: String(row.verified_actor_masked || 'unattributed'),
      verifiedNetwork:
        row.verified_network === 'ccd:mainnet' || row.verified_network === 'ccd:testnet'
          ? row.verified_network
          : null,
      sourceBucketHash: typeof row.source_bucket_hash === 'string' ? row.source_bucket_hash : null,
      evidenceConfidence: String(row.evidence_confidence) as PublicationAlertConfidence,
      firstSeenAt: String(row.first_seen_at),
      lastSeenAt: String(row.last_seen_at),
      eventCount: Number(row.event_count),
      distinctTargets,
      affectedTargetCount: distinctTargets.length,
      latestReasonCode: String(row.latest_reason_code),
      latestEventType: String(row.latest_event_type) as PublicationAlertEventType,
      lastNotifiedAt: typeof row.last_notified_at === 'string' ? row.last_notified_at : null,
      lastNotifiedSeverity:
        row.last_notified_severity === 'medium' ||
        row.last_notified_severity === 'high' ||
        row.last_notified_severity === 'critical'
          ? row.last_notified_severity
          : null,
      notificationCount: Number(row.notification_count),
      reopenCount: Number(row.reopen_count),
      resolvedAfterSeq: Number(row.resolved_after_seq || 0),
      ownerDid: typeof row.owner_did === 'string' ? row.owner_did : null,
      resolutionCode: typeof row.resolution_code === 'string' ? row.resolution_code : null,
      preservationHold: Number(row.preservation_hold) === 1,
      holdOwner: typeof row.hold_owner === 'string' ? row.hold_owner : null,
      holdReviewAt: typeof row.hold_review_at === 'string' ? row.hold_review_at : null,
      holdReleaseCriteria: typeof row.hold_release_criteria === 'string' ? row.hold_release_criteria : null,
      holdUpdatedAt: typeof row.hold_updated_at === 'string' ? row.hold_updated_at : null,
      updatedAt: String(row.updated_at),
      revision: Number(row.revision),
    };
  }

  private rowToDelivery(row: Record<string, unknown>): AlertDeliveryRecord {
    const parsed = JSON.parse(String(row.payload_json)) as UrgentAlertNotificationPayload;
    const expMs = typeof row.claim_expires_at_ms === 'number' ? row.claim_expires_at_ms : null;
    return {
      deliveryId: String(row.delivery_id),
      alertId: String(row.alert_id),
      caseId: String(row.case_id),
      ruleId: String(row.rule_id) as PublicationAlertRuleId,
      severity: String(row.severity) as PublicationAlertSeverity,
      payload: buildAllowlistedNotificationPayload(parsed),
      status: String(row.status) as AlertDeliveryRecord['status'],
      attempts: Number(row.attempts),
      maxAttempts: Number(row.max_attempts),
      nextAttemptAt: String(row.next_attempt_at),
      claimId: typeof row.claim_id === 'string' ? row.claim_id : null,
      claimExpiresAt: expMs !== null ? new Date(expMs).toISOString() : null,
      lastErrorCode: typeof row.last_error_code === 'string' ? row.last_error_code : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      deliveredAt: typeof row.delivered_at === 'string' ? row.delivered_at : null,
    };
  }

  /**
   * Records a privacy-safe allowlisted security/publication event and evaluates detection rules
   * (`R1`..`R4`) transactionally inside SQLite `BEGIN IMMEDIATE`.
   *
   * Never mutates publisher moderation state and never throws out of caller containment paths
   * when invoked via `recordEventSafe()`.
   */
  recordEvent(input: RecordPublicationAlertEventInput): {
    deduplicated: boolean;
    event: StoredPublicationAlertEvent;
    alertCase: PublicationAlertCaseRecord | null;
    queuedDelivery: AlertDeliveryRecord | null;
  } {
    const now = this.nowMs();
    const nowIso = new Date(now).toISOString();
    const eventType = input.eventType;
    const reasonCode = sanitizeCode(input.reasonCode, 'UNKNOWN');
    const resourceKind = input.resourceKind;
    const resourceId = clampBoundedString(input.resourceId, 160);
    const revision =
      typeof input.revision === 'number' && Number.isInteger(input.revision) && input.revision >= 0
        ? input.revision
        : null;
    const httpMethod = clampBoundedString(input.httpMethod, 16)?.toUpperCase() || null;
    const routeGroup = clampBoundedString(input.routeGroup, 128) || 'unknown';
    const correlationId = clampBoundedString(input.correlationId, 128);
    const decisionId = clampBoundedString(input.decisionId, 128);
    const serverRequestId = clampBoundedString(input.serverRequestId, 128);
    const serverIdempotencyKey = clampBoundedString(input.serverIdempotencyKey, 160);

    // Attribution: ONLY verified authenticated principal may populate verifiedActorKey / verifiedActorDid.
    // Unauthenticated events (`pub.auth.unauthenticated_denied`) & infra faults (`pub.infra.store_unavailable`)
    // MUST NEVER be attributed to a claimed publisher DID.
    let verifiedActorKey: string | null = null;
    let verifiedActorDid: string | null = null;
    let verifiedNetwork: 'ccd:mainnet' | 'ccd:testnet' | null = null;
    let verifiedActorMasked = 'unattributed';
    if (
      eventType !== 'pub.auth.unauthenticated_denied' &&
      eventType !== 'pub.infra.store_unavailable' &&
      input.verifiedActorDid &&
      input.verifiedActorDid.trim()
    ) {
      const resolved = resolveCanonicalPublisherKey(input.verifiedActorDid);
      if (resolved) {
        const caipNet = `ccd:${resolved.network}` as 'ccd:mainnet' | 'ccd:testnet';
        verifiedActorKey = `${caipNet}:${resolved.accountKey}`;
        verifiedActorDid = resolved.canonicalDid;
        verifiedNetwork = caipNet;
        verifiedActorMasked = maskActorReference(resolved.canonicalDid);
      } else {
        verifiedActorKey = clampBoundedString(input.verifiedActorDid, 160);
        verifiedActorDid = verifiedActorKey;
        verifiedActorMasked = maskActorReference(verifiedActorKey);
      }
    }

    const claimedPublisherRef = clampBoundedString(input.claimedPublisherDid, 160);
    const claimedUnverified = Boolean(
      claimedPublisherRef &&
        (!input.verifiedActorDid || claimedPublisherRef !== input.verifiedActorDid.trim()),
    );
    const targetPublisherRef = clampBoundedString(input.targetPublisherDid, 160);

    // Use the stable persisted deployment `sourceBucketKey` (independent of outbound signingSecret rotation!)
    const bucketSecret = this.sourceBucketKey || this.explicitSourceBucketKey || 'unavailable';
    const sourceBucketHash =
      input.sourceIp || input.forwardedFor
        ? computeKeyedSourceBucket(input.sourceIp, input.forwardedFor, this.trustProxy, bucketSecret)
        : eventType === 'pub.auth.unauthenticated_denied'
          ? computeKeyedSourceBucket(null, null, false, bucketSecret)
          : null;

    const evidenceConfidence: PublicationAlertConfidence = R4_EVENT_TYPES.has(eventType)
      ? 'system_authoritative'
      : verifiedActorKey
        ? 'verified_actor'
        : 'unattributed_source';

    const serverEventId = `evt_${randomUUID()}`;
    const fingerprintSlot = serverIdempotencyKey || serverRequestId || serverEventId;
    const operationFingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          eventType,
          verifiedActorKey || sourceBucketHash || 'system',
          httpMethod || '',
          routeGroup,
          resourceKind,
          resourceId || '',
          targetPublisherRef || '',
          claimedPublisherRef || '',
          fingerprintSlot,
        ]),
        'utf8',
      )
      .digest('hex');

    const result = this.withImmediateTx((db) => {
      // 1. Single-request deduplication across route + store layers (`serverRequestId`)
      if (serverRequestId) {
        const existingByReq = db
          .prepare('SELECT * FROM alert_events WHERE server_request_id = ? LIMIT 1')
          .get(serverRequestId);
        if (existingByReq) {
          const ev = this.rowToEvent(existingByReq);
          const cRow = ev.caseId
            ? db.prepare('SELECT * FROM alert_cases WHERE case_id = ?').get(ev.caseId)
            : undefined;
          return {
            deduplicated: true,
            event: ev,
            alertCase: cRow ? this.rowToCase(cRow) : null,
            queuedDelivery: null,
          };
        }
      }

      // 2. Verified server-side idempotent retry deduplication within retry window
      if (serverIdempotencyKey) {
        const windowStart = now - this.rules.retryDedupWindowMs;
        const existingIdem = db
          .prepare(
            `SELECT * FROM alert_events
             WHERE event_type = ? AND server_idempotency_key = ? AND operation_fingerprint = ? AND occurred_at_ms >= ?
             ORDER BY seq DESC LIMIT 1`,
          )
          .get(eventType, serverIdempotencyKey, operationFingerprint, windowStart);
        if (existingIdem) {
          const ev = this.rowToEvent(existingIdem);
          const cRow = ev.caseId
            ? db.prepare('SELECT * FROM alert_cases WHERE case_id = ?').get(ev.caseId)
            : undefined;
          return {
            deduplicated: true,
            event: ev,
            alertCase: cRow ? this.rowToCase(cRow) : null,
            queuedDelivery: null,
          };
        }
      }

      // 3. Insert allowlisted event row
      db.prepare(
        `INSERT INTO alert_events (
          server_event_id, occurred_at, occurred_at_ms, event_type, outcome, reason_code,
          verified_actor_key, verified_actor_did, verified_actor_masked, verified_network,
          claimed_publisher_ref, claimed_unverified, target_publisher_ref,
          resource_kind, resource_id, revision, route_group,
          operation_fingerprint, server_request_id, server_idempotency_key,
          case_id, decision_id, correlation_id, source_bucket_hash, evidence_confidence
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      ).run(
        serverEventId,
        nowIso,
        now,
        eventType,
        input.outcome,
        reasonCode,
        verifiedActorKey,
        verifiedActorDid,
        verifiedActorMasked,
        verifiedNetwork,
        claimedPublisherRef,
        claimedUnverified ? 1 : 0,
        targetPublisherRef,
        resourceKind,
        resourceId,
        revision,
        routeGroup,
        operationFingerprint,
        serverRequestId,
        serverIdempotencyKey,
        decisionId,
        correlationId,
        sourceBucketHash,
        evidenceConfidence,
      );

      // 4. Evaluate rule thresholds using dedicated `resolved_after_seq` boundary (P1.4)
      let matchedRule: {
        ruleId: PublicationAlertRuleId;
        groupingKey: string;
        severity: PublicationAlertSeverity;
        windowEvents: Array<Record<string, unknown>>;
      } | null = null;

      if (R1_EVENT_TYPES.has(eventType) && verifiedActorKey) {
        const sinceMs = now - this.rules.r1WindowMs;
        const rows = db
          .prepare(
            `SELECT * FROM alert_events
             WHERE event_type IN ('pub.authz.foreign_publisher_claim', 'pub.authz.foreign_resource_edit', 'pub.authz.lobby_binding_denied')
               AND verified_actor_key = ? AND occurred_at_ms >= ?
             ORDER BY seq ASC`,
          )
          .all(verifiedActorKey, sinceMs);
        const groupingKey = `R1:${verifiedNetwork || 'unknown'}:${verifiedActorKey}`;
        const existingCase = db.prepare('SELECT * FROM alert_cases WHERE grouping_key = ?').get(groupingKey);
        const alreadyOpen = existingCase && String(existingCase.status) !== 'resolved';
        const resolvedAfterSeq = Number(existingCase?.resolved_after_seq || 0);
        const relevantRows =
          existingCase && String(existingCase.status) === 'resolved'
            ? rows.filter((r) => Number(r.seq) > resolvedAfterSeq)
            : rows;
        if (alreadyOpen || relevantRows.length >= this.rules.r1Threshold) {
          matchedRule = {
            ruleId: 'R1',
            groupingKey,
            severity: 'high',
            windowEvents: alreadyOpen ? [rows[rows.length - 1]!] : relevantRows,
          };
        }
      } else if (eventType === 'pub.authz.suspended_write_attempt' && verifiedActorKey) {
        const sinceMs = now - this.rules.r2WindowMs;
        const rows = db
          .prepare(
            `SELECT * FROM alert_events
             WHERE event_type = 'pub.authz.suspended_write_attempt'
               AND verified_actor_key = ? AND occurred_at_ms >= ?
             ORDER BY seq ASC`,
          )
          .all(verifiedActorKey, sinceMs);
        const groupingKey = `R2:${verifiedNetwork || 'unknown'}:${verifiedActorKey}`;
        const existingCase = db.prepare('SELECT * FROM alert_cases WHERE grouping_key = ?').get(groupingKey);
        const alreadyOpen = existingCase && String(existingCase.status) !== 'resolved';
        const resolvedAfterSeq = Number(existingCase?.resolved_after_seq || 0);
        const relevantRows =
          existingCase && String(existingCase.status) === 'resolved'
            ? rows.filter((r) => Number(r.seq) > resolvedAfterSeq)
            : rows;
        if (alreadyOpen || relevantRows.length >= this.rules.r2Threshold) {
          matchedRule = {
            ruleId: 'R2',
            groupingKey,
            severity: 'high',
            windowEvents: alreadyOpen ? [rows[rows.length - 1]!] : relevantRows,
          };
        }
      } else if (eventType === 'pub.auth.unauthenticated_denied' && sourceBucketHash) {
        const sinceMs = now - this.rules.r3WindowMs;
        const rows = db
          .prepare(
            `SELECT * FROM alert_events
             WHERE event_type = 'pub.auth.unauthenticated_denied'
               AND route_group = ? AND source_bucket_hash = ? AND occurred_at_ms >= ?
             ORDER BY seq ASC`,
          )
          .all(routeGroup, sourceBucketHash, sinceMs);
        const groupingKey = `R3:${routeGroup}:${sourceBucketHash}`;
        const existingCase = db.prepare('SELECT * FROM alert_cases WHERE grouping_key = ?').get(groupingKey);
        const alreadyOpen = existingCase && String(existingCase.status) !== 'resolved';
        const resolvedAfterSeq = Number(existingCase?.resolved_after_seq || 0);
        const relevantRows =
          existingCase && String(existingCase.status) === 'resolved'
            ? rows.filter((r) => Number(r.seq) > resolvedAfterSeq)
            : rows;
        if (alreadyOpen || relevantRows.length >= this.rules.r3Threshold) {
          matchedRule = {
            ruleId: 'R3',
            groupingKey,
            severity: 'medium',
            windowEvents: alreadyOpen ? [rows[rows.length - 1]!] : relevantRows,
          };
        }
      } else if (R4_EVENT_TYPES.has(eventType)) {
        const groupingKey = `R4:${eventType}:${resourceId || resourceKind}`;
        const latestRow = db.prepare('SELECT * FROM alert_events WHERE server_event_id = ?').get(serverEventId)!;
        matchedRule = {
          ruleId: 'R4',
          groupingKey,
          severity: 'critical',
          windowEvents: [latestRow],
        };
      }

      let alertCase: PublicationAlertCaseRecord | null = null;
      let queuedDelivery: AlertDeliveryRecord | null = null;

      if (matchedRule) {
        const collectTarget = (row: Record<string, unknown>): string | null => {
          const rk = String(row.resource_kind || '');
          const rid = typeof row.resource_id === 'string' ? row.resource_id : '';
          const tgt = typeof row.target_publisher_ref === 'string' ? row.target_publisher_ref : '';
          const clm = typeof row.claimed_publisher_ref === 'string' ? row.claimed_publisher_ref : '';
          if (rid) return `${rk}:${rid}`;
          if (tgt) return `target:${maskActorReference(tgt)}`;
          if (clm) return `claimed:${maskActorReference(clm)}`;
          return null;
        };

        const existingCaseRow = db
          .prepare('SELECT * FROM alert_cases WHERE grouping_key = ?')
          .get(matchedRule.groupingKey);

        if (!existingCaseRow) {
          const caseId = `case_${randomUUID().slice(0, 12)}`;
          const targets = new Set<string>();
          for (const wRow of matchedRule.windowEvents) {
            const t = collectTarget(wRow);
            if (t) targets.add(t);
          }
          const firstSeenAt = String(matchedRule.windowEvents[0]?.occurred_at || nowIso);
          const eventCount = matchedRule.windowEvents.length;
          const targetsArr = Array.from(targets).slice(0, 100);

          db.prepare(
            `INSERT INTO alert_cases (
              case_id, rule_id, grouping_key, severity, status,
              verified_actor_key, verified_actor_did, verified_actor_masked, verified_network,
              source_bucket_hash, evidence_confidence,
              first_seen_at, last_seen_at, last_seen_at_ms, event_count, distinct_targets_json,
              latest_reason_code, latest_event_type,
              last_notified_at, last_notified_at_ms, last_notified_severity, notification_count, reopen_count,
              resolved_after_seq, updated_at, revision
            ) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, ?, 1)`,
          ).run(
            caseId,
            matchedRule.ruleId,
            matchedRule.groupingKey,
            matchedRule.severity,
            verifiedActorKey,
            verifiedActorDid,
            verifiedActorMasked,
            verifiedNetwork,
            sourceBucketHash,
            evidenceConfidence,
            firstSeenAt,
            nowIso,
            now,
            eventCount,
            JSON.stringify(targetsArr),
            reasonCode,
            eventType,
            nowIso,
            now,
            matchedRule.severity,
            nowIso,
          );

          const linkStmt = db.prepare('UPDATE alert_events SET case_id = ? WHERE server_event_id = ?');
          for (const wRow of matchedRule.windowEvents) {
            linkStmt.run(caseId, String(wRow.server_event_id));
          }
          linkStmt.run(caseId, serverEventId);

          const freshRow = db.prepare('SELECT * FROM alert_cases WHERE case_id = ?').get(caseId)!;
          alertCase = this.rowToCase(freshRow);
          queuedDelivery = this.enqueueNotificationTx(db, alertCase, `open:${caseId}:rev1`, now, nowIso);
        } else {
          const prev = this.rowToCase(existingCaseRow);
          const wasResolved = prev.status === 'resolved';
          const nextStatus: PublicationAlertCaseStatus = wasResolved ? 'open' : prev.status;
          const nextSeverity: PublicationAlertSeverity =
            SEVERITY_RANK[matchedRule.severity] > SEVERITY_RANK[prev.severity]
              ? matchedRule.severity
              : prev.severity;
          const escalated = SEVERITY_RANK[nextSeverity] > SEVERITY_RANK[prev.severity];
          const nextReopenCount = wasResolved ? prev.reopenCount + 1 : prev.reopenCount;
          const addedCount = wasResolved ? matchedRule.windowEvents.length : 1;
          const nextEventCount = prev.eventCount + addedCount;

          const targets = new Set<string>(prev.distinctTargets);
          for (const wRow of matchedRule.windowEvents) {
            const t = collectTarget(wRow);
            if (t) targets.add(t);
          }
          const targetsArr = Array.from(targets).slice(0, 100);

          const lastNotifiedMs =
            typeof existingCaseRow.last_notified_at_ms === 'number'
              ? existingCaseRow.last_notified_at_ms
              : 0;
          const cooldownExpired = now - lastNotifiedMs >= this.rules.cooldownMs;
          const shouldNotify = wasResolved || escalated || cooldownExpired;
          const nextRevision = prev.revision + 1;
          const nextNotifCount = shouldNotify ? prev.notificationCount + 1 : prev.notificationCount;

          db.prepare(
            `UPDATE alert_cases SET
              severity = ?,
              status = ?,
              verified_actor_did = COALESCE(verified_actor_did, ?),
              last_seen_at = ?,
              last_seen_at_ms = ?,
              event_count = ?,
              distinct_targets_json = ?,
              latest_reason_code = ?,
              latest_event_type = ?,
              last_notified_at = ?,
              last_notified_at_ms = ?,
              last_notified_severity = ?,
              notification_count = ?,
              reopen_count = ?,
              resolution_code = CASE WHEN ? = 1 THEN NULL ELSE resolution_code END,
              updated_at = ?,
              revision = ?
             WHERE case_id = ?`,
          ).run(
            nextSeverity,
            nextStatus,
            verifiedActorDid,
            nowIso,
            now,
            nextEventCount,
            JSON.stringify(targetsArr),
            reasonCode,
            eventType,
            shouldNotify ? nowIso : prev.lastNotifiedAt,
            shouldNotify ? now : lastNotifiedMs || null,
            shouldNotify ? nextSeverity : prev.lastNotifiedSeverity,
            nextNotifCount,
            nextReopenCount,
            wasResolved ? 1 : 0,
            nowIso,
            nextRevision,
            prev.caseId,
          );

          const linkStmt = db.prepare('UPDATE alert_events SET case_id = ? WHERE server_event_id = ?');
          if (wasResolved) {
            for (const wRow of matchedRule.windowEvents) {
              linkStmt.run(prev.caseId, String(wRow.server_event_id));
            }
          }
          linkStmt.run(prev.caseId, serverEventId);

          const updatedRow = db.prepare('SELECT * FROM alert_cases WHERE case_id = ?').get(prev.caseId)!;
          alertCase = this.rowToCase(updatedRow);
          if (shouldNotify) {
            const triggerKind = wasResolved
              ? `reopen${nextReopenCount}`
              : escalated
                ? `esc_${nextSeverity}`
                : `cool_${Math.floor(now / Math.max(1, this.rules.cooldownMs))}`;
            queuedDelivery = this.enqueueNotificationTx(
              db,
              alertCase,
              `${triggerKind}:${prev.caseId}:n${nextNotifCount}`,
              now,
              nowIso,
            );
          }
        }
      }

      const storedEvRow = db.prepare('SELECT * FROM alert_events WHERE server_event_id = ?').get(serverEventId)!;
      return {
        deduplicated: false,
        event: this.rowToEvent(storedEvRow),
        alertCase,
        queuedDelivery,
      };
    });

    if (result.queuedDelivery) {
      this.scheduleImmediateFlushIfRunning();
    }
    return result;
  }

  /** Safe fire-and-forget wrapper used by HTTP routes so logging faults never block containment. */
  recordEventSafe(input: RecordPublicationAlertEventInput): {
    ok: boolean;
    caseId?: string | null;
    error?: string;
  } {
    try {
      const res = this.recordEvent(input);
      return { ok: true, caseId: res.alertCase?.caseId ?? null };
    } catch (err: any) {
      return { ok: false, error: String(err?.message || 'Alert event recording failed') };
    }
  }

  private enqueueNotificationTx(
    db: SqliteAlertsDb,
    alertCase: PublicationAlertCaseRecord,
    dedupKey: string,
    nowMs: number,
    nowIso: string,
  ): AlertDeliveryRecord | null {
    const existing = db.prepare('SELECT * FROM alert_delivery_queue WHERE dedup_key = ?').get(dedupKey);
    if (existing) return this.rowToDelivery(existing);

    const deliveryId = `dlv_${randomUUID().slice(0, 12)}`;
    const alertId = `alrt_${randomUUID().slice(0, 12)}`;
    const payload = buildAllowlistedNotificationPayload({
      schemaVersion: 1,
      alertId,
      caseId: alertCase.caseId,
      ruleId: alertCase.ruleId,
      severity: alertCase.severity,
      eventCount: alertCase.eventCount,
      firstSeenAt: alertCase.firstSeenAt,
      lastSeenAt: alertCase.lastSeenAt,
      maskedActorRef: alertCase.verifiedActorMasked,
      affectedTargetCount: alertCase.affectedTargetCount,
      adminInboxUrl: this.adminInboxUrl,
    });
    const payloadJson = JSON.stringify(payload);

    db.prepare(
      `INSERT INTO alert_delivery_queue (
        delivery_id, alert_id, case_id, dedup_key, rule_id, severity, payload_json,
        status, attempts, max_attempts, next_attempt_at, next_attempt_at_ms,
        claim_id, claimed_at_ms, claim_expires_at_ms,
        last_error_code, created_at, created_at_ms, updated_at, delivered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, NULL)`,
    ).run(
      deliveryId,
      alertId,
      alertCase.caseId,
      dedupKey,
      alertCase.ruleId,
      alertCase.severity,
      payloadJson,
      this.rules.maxDeliveryAttempts,
      nowIso,
      nowMs,
      nowIso,
      nowMs,
      nowIso,
    );

    const inserted = db.prepare('SELECT * FROM alert_delivery_queue WHERE delivery_id = ?').get(deliveryId)!;
    return this.rowToDelivery(inserted);
  }

  /** Computes the HMAC-SHA256 signature header for an outbound alert notification JSON payload. */
  signNotificationPayload(payloadJson: string): string {
    if (!this.outboundSigningSecret) {
      throw new Error('INVALID_ALERT_SIGNING_SECRET: Cannot sign outbound notification without signingSecret.');
    }
    return `sha256=${createHmac('sha256', this.outboundSigningSecret).update(payloadJson, 'utf8').digest('hex')}`;
  }

  /**
   * Asynchronously flushes up to `limit` due pending/retrying/expired-claim alert deliveries.
   * Claims ONE due row in a short SQLite `BEGIN IMMEDIATE` transaction immediately before
   * starting its network I/O (so later rows in a slow batch never lose their lease before
   * being sent) and commits completion conditionally bound to `claim_id`.
   */
  async flushDeliveryQueue(options?: {
    adapter?: AlertNotificationAdapter;
    destinationUrl?: string;
    limit?: number;
  }): Promise<{
    attempted: number;
    delivered: number;
    retrying: number;
    deadLettered: number;
    staleIgnored: number;
  }> {
    const destUrl = validateAlertDestinationUrl(
      options?.destinationUrl !== undefined ? options.destinationUrl : this.destinationUrl,
    );
    const adapter = options?.adapter ?? this.deliveryAdapter;
    if (!destUrl || !this.outboundSigningSecret) {
      return { attempted: 0, delivered: 0, retrying: 0, deadLettered: 0, staleIgnored: 0 };
    }

    const limit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 25)));
    const attemptedIds = new Set<string>();
    let attempted = 0;
    let delivered = 0;
    let retrying = 0;
    let deadLettered = 0;
    let staleIgnored = 0;

    for (let step = 0; step < limit; step += 1) {
      if (!this.isAvailable()) break;

      // Phase 1: Claim ONE due delivery immediately before starting its network I/O
      const claimed = this.withImmediateTx((db): { item: AlertDeliveryRecord; claimId: string } | null => {
        const now = this.nowMs();
        const nowIso = new Date(now).toISOString();
        const claimExpiresAtMs = now + this.rules.deliveryClaimLeaseMs;
        const dueRows = db
          .prepare(
            `SELECT * FROM alert_delivery_queue
             WHERE (status IN ('pending', 'retrying') AND next_attempt_at_ms <= ? AND (claim_id IS NULL OR claim_expires_at_ms <= ?))
                OR (status = 'in_flight' AND claim_expires_at_ms <= ?)
             ORDER BY created_at_ms ASC LIMIT ?`,
          )
          .all(now, now, now, attemptedIds.size + 1);

        const nextRow = dueRows.find((r) => !attemptedIds.has(String(r.delivery_id)));
        if (!nextRow) return null;

        const deliveryId = String(nextRow.delivery_id);
        const claimId = `clm_${randomUUID()}`;
        db.prepare(
          `UPDATE alert_delivery_queue
           SET status = 'in_flight', claim_id = ?, claimed_at_ms = ?, claim_expires_at_ms = ?, updated_at = ?
           WHERE delivery_id = ?`,
        ).run(claimId, now, claimExpiresAtMs, nowIso, deliveryId);
        const claimedRow = db.prepare('SELECT * FROM alert_delivery_queue WHERE delivery_id = ?').get(deliveryId)!;
        return { item: this.rowToDelivery(claimedRow), claimId };
      });

      if (!claimed) break;
      const { item, claimId } = claimed;
      attemptedIds.add(item.deliveryId);
      attempted += 1;

      // Phase 2: Perform network I/O outside any SQLite lock
      const payloadJson = JSON.stringify(buildAllowlistedNotificationPayload(item.payload));
      const signatureHeader = this.signNotificationPayload(payloadJson);
      let outcome: { ok: boolean; status?: number; errorCode?: string };
      try {
        outcome = await adapter({
          destinationUrl: destUrl,
          payload: item.payload,
          payloadJson,
          signatureHeader,
          deliveryId: item.deliveryId,
          alertId: item.alertId,
        });
      } catch (err: any) {
        outcome = { ok: false, errorCode: sanitizeCode(err?.code || err?.name, 'ADAPTER_ERROR') };
      }

      if (!this.isAvailable()) break;

      // Phase 3: Commit completion strictly bound to `claimId`
      const finishedAtMs = this.nowMs();
      const finishedAtIso = new Date(finishedAtMs).toISOString();

      this.withImmediateTx((db) => {
        const nextAttempts = item.attempts + 1;
        if (outcome.ok) {
          const res = db
            .prepare(
              `UPDATE alert_delivery_queue
               SET status = 'delivered', attempts = ?, claim_id = NULL, claimed_at_ms = NULL, claim_expires_at_ms = NULL,
                   last_error_code = NULL, updated_at = ?, delivered_at = ?
               WHERE delivery_id = ? AND claim_id = ? AND status = 'in_flight'`,
            )
            .run(nextAttempts, finishedAtIso, finishedAtIso, item.deliveryId, claimId);
          if (Number(res.changes || 0) === 1) delivered += 1;
          else staleIgnored += 1;
        } else if (nextAttempts >= item.maxAttempts) {
          const res = db
            .prepare(
              `UPDATE alert_delivery_queue
               SET status = 'dead_letter', attempts = ?, claim_id = NULL, claimed_at_ms = NULL, claim_expires_at_ms = NULL,
                   last_error_code = ?, updated_at = ?, delivered_at = NULL
               WHERE delivery_id = ? AND claim_id = ? AND status = 'in_flight'`,
            )
            .run(
              nextAttempts,
              sanitizeCode(outcome.errorCode || (outcome.status ? `HTTP_${outcome.status}` : ''), 'DELIVERY_FAILED'),
              finishedAtIso,
              item.deliveryId,
              claimId,
            );
          if (Number(res.changes || 0) === 1) deadLettered += 1;
          else staleIgnored += 1;
        } else {
          const backoffMs = Math.min(
            this.rules.maxBackoffMs,
            this.rules.baseBackoffMs * Math.pow(2, Math.max(0, nextAttempts - 1)),
          );
          const nextAtMs = finishedAtMs + backoffMs;
          const nextAtIso = new Date(nextAtMs).toISOString();
          const res = db
            .prepare(
              `UPDATE alert_delivery_queue
               SET status = 'retrying', attempts = ?, next_attempt_at = ?, next_attempt_at_ms = ?,
                   claim_id = NULL, claimed_at_ms = NULL, claim_expires_at_ms = NULL,
                   last_error_code = ?, updated_at = ?, delivered_at = NULL
               WHERE delivery_id = ? AND claim_id = ? AND status = 'in_flight'`,
            )
            .run(
              nextAttempts,
              nextAtIso,
              nextAtMs,
              sanitizeCode(outcome.errorCode || (outcome.status ? `HTTP_${outcome.status}` : ''), 'DELIVERY_FAILED'),
              finishedAtIso,
              item.deliveryId,
              claimId,
            );
          if (Number(res.changes || 0) === 1) retrying += 1;
          else staleIgnored += 1;
        }
      });
    }

    return { attempted, delivered, retrying, deadLettered, staleIgnored };
  }

  /**
   * Deliberate operator action to requeue a `dead_letter` notification for replay,
   * preserving the original `deliveryId` for receiver-side deduplication and recording an audit entry.
   */
  requeueDeadLetter(
    deliveryId: string,
    actorDid: string,
    correlationId?: string | null,
  ): { ok: true; delivery: AlertDeliveryRecord } | { ok: false; status: number; code: string; error: string } {
    const now = this.nowMs();
    const nowIso = new Date(now).toISOString();
    const res = this.withImmediateTx((db) => {
      const row = db.prepare('SELECT * FROM alert_delivery_queue WHERE delivery_id = ?').get(deliveryId.trim());
      if (!row) {
        return { ok: false as const, status: 404, code: 'DELIVERY_NOT_FOUND', error: 'Alert delivery record not found.' };
      }
      if (String(row.status) !== 'dead_letter') {
        return {
          ok: false as const,
          status: 409,
          code: 'DELIVERY_NOT_DEAD_LETTER',
          error: `Only dead_letter deliveries can be requeued (current status: ${String(row.status)}).`,
        };
      }
      db.prepare(
        `UPDATE alert_delivery_queue
         SET status = 'pending', attempts = 0, next_attempt_at = ?, next_attempt_at_ms = ?,
             claim_id = NULL, claimed_at_ms = NULL, claim_expires_at_ms = NULL,
             last_error_code = NULL, updated_at = ?, delivered_at = NULL
         WHERE delivery_id = ?`,
      ).run(nowIso, now, nowIso, deliveryId.trim());
      this.recordAuditTx(db, actorDid, 'delivery_requeued', String(row.case_id), correlationId ?? null, {
        deliveryId: deliveryId.trim(),
      });
      const updated = db.prepare('SELECT * FROM alert_delivery_queue WHERE delivery_id = ?').get(deliveryId.trim())!;
      return { ok: true as const, delivery: this.rowToDelivery(updated) };
    });
    if (res.ok) {
      this.scheduleImmediateFlushIfRunning();
    }
    return res;
  }

  getDeliveryHealth(): AlertDeliveryHealthSummary {
    const db = this.requireDb();
    const now = this.nowMs();
    const counts = db
      .prepare('SELECT status, COUNT(*) as cnt FROM alert_delivery_queue GROUP BY status')
      .all();
    let pendingCount = 0;
    let inFlightCount = 0;
    let retryingCount = 0;
    let deadLetterCount = 0;
    let deliveredCount = 0;
    for (const row of counts) {
      const st = String(row.status);
      const cnt = Number(row.cnt || 0);
      if (st === 'pending') pendingCount = cnt;
      else if (st === 'in_flight') inFlightCount = cnt;
      else if (st === 'retrying') retryingCount = cnt;
      else if (st === 'dead_letter') deadLetterCount = cnt;
      else if (st === 'delivered') deliveredCount = cnt;
    }
    const oldestRow = db
      .prepare(
        `SELECT MIN(created_at_ms) as oldest_ms FROM alert_delivery_queue WHERE status IN ('pending', 'retrying', 'in_flight')`,
      )
      .get();
    const oldestMs = typeof oldestRow?.oldest_ms === 'number' ? oldestRow.oldest_ms : null;
    const lastErrRow = db
      .prepare(
        `SELECT last_error_code FROM alert_delivery_queue
         WHERE last_error_code IS NOT NULL ORDER BY updated_at DESC LIMIT 1`,
      )
      .get();
    return {
      pendingCount,
      inFlightCount,
      retryingCount,
      deadLetterCount,
      deliveredCount,
      oldestPendingAgeMs: oldestMs !== null ? Math.max(0, now - oldestMs) : 0,
      lastErrorCode: typeof lastErrRow?.last_error_code === 'string' ? lastErrRow.last_error_code : null,
      destinationConfigured: Boolean(this.destinationUrl),
      dispatcherRunning: Boolean(this.flushTimer),
      retentionRunning: Boolean(this.retentionTimer),
    };
  }

  listDeliveryQueue(status?: AlertDeliveryRecord['status']): AlertDeliveryRecord[] {
    const db = this.requireDb();
    const rows = status
      ? db.prepare('SELECT * FROM alert_delivery_queue WHERE status = ? ORDER BY created_at_ms ASC').all(status)
      : db.prepare('SELECT * FROM alert_delivery_queue ORDER BY created_at_ms ASC').all();
    return rows.map((r) => this.rowToDelivery(r));
  }

  private recordAuditTx(
    db: SqliteAlertsDb,
    actorDid: string,
    action: string,
    caseId: string | null,
    correlationId: string | null,
    details: Record<string, unknown>,
  ): void {
    db.prepare(
      `INSERT INTO alert_audit_log (audit_id, occurred_at, actor_did, action, case_id, correlation_id, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `aud_${randomUUID().slice(0, 12)}`,
      this.nowIso(),
      clampBoundedString(actorDid, 160) || 'system',
      sanitizeCode(action, 'admin_action'),
      clampBoundedString(caseId, 80),
      clampBoundedString(correlationId, 128),
      JSON.stringify(details),
    );
  }

  listAlerts(options?: {
    status?: PublicationAlertCaseStatus;
    severity?: PublicationAlertSeverity;
    ruleId?: PublicationAlertRuleId;
    caseId?: string;
    actor?: string;
    cursor?: string;
    limit?: number;
    auditActorDid?: string;
    correlationId?: string;
  }): {
    alerts: PublicationAlertCaseRecord[];
    nextCursor: string | null;
    openCount: number;
    unresolvedCount: number;
    deliveryHealth: AlertDeliveryHealthSummary;
    rulesConfigVersion: typeof ALERT_RULES_CONFIG_VERSION;
  } {
    const db = this.requireDb();
    const limit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 50)));
    const where: string[] = [];
    const params: unknown[] = [];

    if (options?.status) {
      where.push('status = ?');
      params.push(options.status);
    }
    if (options?.severity) {
      where.push('severity = ?');
      params.push(options.severity);
    }
    if (options?.ruleId) {
      where.push('rule_id = ?');
      params.push(options.ruleId);
    }
    if (options?.caseId) {
      where.push('case_id = ?');
      params.push(options.caseId.trim());
    }
    if (options?.actor) {
      const resolved = resolveCanonicalPublisherKey(options.actor);
      const actorKey = resolved ? `ccd:${resolved.network}:${resolved.accountKey}` : options.actor.trim();
      where.push('(verified_actor_key = ? OR verified_actor_did = ? OR verified_actor_masked = ?)');
      params.push(actorKey, options.actor.trim(), options.actor.trim());
    }
    if (options?.cursor) {
      const parts = options.cursor.split(':');
      const cursorMs = Number(parts[0]);
      const cursorId = parts.slice(1).join(':');
      if (Number.isFinite(cursorMs) && cursorId) {
        where.push('(last_seen_at_ms < ? OR (last_seen_at_ms = ? AND case_id < ?))');
        params.push(cursorMs, cursorMs, cursorId);
      }
    }

    const sql = `SELECT * FROM alert_cases ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY last_seen_at_ms DESC, case_id DESC LIMIT ?`;
    params.push(limit + 1);
    const rows = db.prepare(sql).all(...params);
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const alerts = pageRows.map((r) => this.rowToCase(r));
    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && lastRow ? `${Number(lastRow.last_seen_at_ms)}:${String(lastRow.case_id)}` : null;

    const unresolvedRow = db
      .prepare(`SELECT COUNT(*) as cnt FROM alert_cases WHERE status IN ('open', 'acknowledged', 'investigating')`)
      .get();
    const unresolvedCount = Number(unresolvedRow?.cnt || 0);

    if (options?.auditActorDid) {
      this.withImmediateTx((txDb) => {
        this.recordAuditTx(txDb, options.auditActorDid!, 'inbox_read', options.caseId ?? null, options.correlationId ?? null, {
          statusFilter: options.status ?? null,
          severityFilter: options.severity ?? null,
          ruleIdFilter: options.ruleId ?? null,
          returned: alerts.length,
        });
      });
    }

    return {
      alerts,
      nextCursor,
      openCount: unresolvedCount,
      unresolvedCount,
      deliveryHealth: this.getDeliveryHealth(),
      rulesConfigVersion: ALERT_RULES_CONFIG_VERSION,
    };
  }

  getCase(caseId: string): PublicationAlertCaseRecord | null {
    const db = this.requireDb();
    const row = db.prepare('SELECT * FROM alert_cases WHERE case_id = ?').get(caseId.trim());
    return row ? this.rowToCase(row) : null;
  }

  listCaseEvents(
    caseId: string,
    options?: { limit?: number; auditActorDid?: string; correlationId?: string },
  ): StoredPublicationAlertEvent[] {
    const db = this.requireDb();
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 100)));
    const rows = db
      .prepare('SELECT * FROM alert_events WHERE case_id = ? ORDER BY seq DESC LIMIT ?')
      .all(caseId.trim(), limit);
    if (options?.auditActorDid) {
      this.withImmediateTx((txDb) => {
        this.recordAuditTx(txDb, options.auditActorDid!, 'events_read', caseId.trim(), options.correlationId ?? null, {
          returned: rows.length,
        });
      });
    }
    return rows.map((r) => this.rowToEvent(r));
  }

  acknowledgeAlert(
    caseId: string,
    actorDid: string,
    correlationId?: string | null,
  ): { ok: true; alert: PublicationAlertCaseRecord } | { ok: false; status: number; code: string; error: string } {
    return this.withImmediateTx((db) => {
      const row = db.prepare('SELECT * FROM alert_cases WHERE case_id = ?').get(caseId.trim());
      if (!row) return { ok: false, status: 404, code: 'ALERT_NOT_FOUND', error: 'Security alert case not found.' };
      const current = this.rowToCase(row);
      const nextStatus: PublicationAlertCaseStatus = current.status === 'open' ? 'acknowledged' : current.status;
      const nowIso = this.nowIso();
      db.prepare(
        `UPDATE alert_cases SET status = ?, owner_did = COALESCE(owner_did, ?), updated_at = ?, revision = revision + 1
         WHERE case_id = ?`,
      ).run(nextStatus, clampBoundedString(actorDid, 160), nowIso, current.caseId);
      this.recordAuditTx(db, actorDid, 'acknowledge', current.caseId, correlationId ?? null, {
        previousStatus: current.status,
        nextStatus,
      });
      const updated = db.prepare('SELECT * FROM alert_cases WHERE case_id = ?').get(current.caseId)!;
      return { ok: true, alert: this.rowToCase(updated) };
    });
  }

  investigateAlert(
    caseId: string,
    actorDid: string,
    opts?: {
      ownerDid?: string | null;
      preservationHold?: boolean;
      holdReviewAt?: string | null;
      holdReleaseCriteria?: string | null;
      correlationId?: string | null;
    },
  ): { ok: true; alert: PublicationAlertCaseRecord } | { ok: false; status: number; code: string; error: string } {
    if (opts?.preservationHold === true) {
      const reviewAt = clampBoundedString(opts.holdReviewAt, 40);
      const criteria = clampBoundedString(opts.holdReleaseCriteria, 240);
      if (!reviewAt || !Number.isFinite(Date.parse(reviewAt)) || !criteria) {
        return {
          ok: false,
          status: 400,
          code: 'PRESERVATION_HOLD_FIELDS_REQUIRED',
          error: 'Enabling a preservation hold requires a valid ISO reviewAt date and releaseCriteria.',
        };
      }
    }
    return this.withImmediateTx((db) => {
      const row = db.prepare('SELECT * FROM alert_cases WHERE case_id = ?').get(caseId.trim());
      if (!row) return { ok: false, status: 404, code: 'ALERT_NOT_FOUND', error: 'Security alert case not found.' };
      const current = this.rowToCase(row);
      const nowIso = this.nowIso();
      const ownerDid = clampBoundedString(opts?.ownerDid, 160) || clampBoundedString(actorDid, 160);
      const enableHold = opts?.preservationHold === true;
      db.prepare(
        `UPDATE alert_cases SET
          status = 'investigating',
          owner_did = ?,
          preservation_hold = CASE WHEN ? = 1 THEN 1 ELSE preservation_hold END,
          hold_owner = CASE WHEN ? = 1 THEN ? ELSE hold_owner END,
          hold_review_at = CASE WHEN ? = 1 THEN ? ELSE hold_review_at END,
          hold_release_criteria = CASE WHEN ? = 1 THEN ? ELSE hold_release_criteria END,
          hold_updated_at = CASE WHEN ? = 1 THEN ? ELSE hold_updated_at END,
          updated_at = ?,
          revision = revision + 1
         WHERE case_id = ?`,
      ).run(
        ownerDid,
        enableHold ? 1 : 0,
        enableHold ? 1 : 0,
        ownerDid,
        enableHold ? 1 : 0,
        enableHold ? clampBoundedString(opts?.holdReviewAt, 40) : null,
        enableHold ? 1 : 0,
        enableHold ? clampBoundedString(opts?.holdReleaseCriteria, 240) : null,
        enableHold ? 1 : 0,
        enableHold ? nowIso : null,
        nowIso,
        current.caseId,
      );
      this.recordAuditTx(db, actorDid, 'investigate', current.caseId, opts?.correlationId ?? null, {
        previousStatus: current.status,
        ownerDid,
        preservationHoldEnabled: enableHold,
      });
      const updated = db.prepare('SELECT * FROM alert_cases WHERE case_id = ?').get(current.caseId)!;
      return { ok: true, alert: this.rowToCase(updated) };
    });
  }

  /**
   * Resolves an alert case in the security inbox and records the dedicated monotonic
   * `resolved_after_seq` boundary (immune to same-ms clocks and subsequent preservation-hold edits).
   * Deliberately decoupled from publisher moderation: resolving a case NEVER lifts any publisher suspension.
   */
  resolveAlert(
    caseId: string,
    actorDid: string,
    opts?: { resolutionCode?: string | null; correlationId?: string | null },
  ):
    | { ok: true; alert: PublicationAlertCaseRecord; publisherStatusUnchanged: true }
    | { ok: false; status: number; code: string; error: string } {
    return this.withImmediateTx((db) => {
      const row = db.prepare('SELECT * FROM alert_cases WHERE case_id = ?').get(caseId.trim());
      if (!row) return { ok: false, status: 404, code: 'ALERT_NOT_FOUND', error: 'Security alert case not found.' };
      const current = this.rowToCase(row);
      const nowIso = this.nowIso();
      const resolutionCode = sanitizeCode(opts?.resolutionCode, 'ADMIN_RESOLVED');
      const maxSeqRow = db.prepare('SELECT COALESCE(MAX(seq), 0) as max_seq FROM alert_events').get();
      const resolvedAfterSeq = Number(maxSeqRow?.max_seq || 0);
      db.prepare(
        `UPDATE alert_cases SET
          status = 'resolved',
          resolved_after_seq = ?,
          owner_did = COALESCE(owner_did, ?),
          resolution_code = ?,
          updated_at = ?,
          revision = revision + 1
         WHERE case_id = ?`,
      ).run(resolvedAfterSeq, clampBoundedString(actorDid, 160), resolutionCode, nowIso, current.caseId);
      this.recordAuditTx(db, actorDid, 'resolve', current.caseId, opts?.correlationId ?? null, {
        previousStatus: current.status,
        resolutionCode,
        resolvedAfterSeq,
        publisherStatusUnchanged: true,
      });
      const updated = db.prepare('SELECT * FROM alert_cases WHERE case_id = ?').get(current.caseId)!;
      return { ok: true, alert: this.rowToCase(updated), publisherStatusUnchanged: true };
    });
  }

  setPreservationHold(
    caseId: string,
    actorDid: string,
    opts: {
      active: boolean;
      holdOwner?: string | null;
      reviewAt?: string | null;
      releaseCriteria?: string | null;
      correlationId?: string | null;
    },
  ): { ok: true; alert: PublicationAlertCaseRecord } | { ok: false; status: number; code: string; error: string } {
    if (opts.active) {
      const owner = clampBoundedString(opts.holdOwner, 160) || clampBoundedString(actorDid, 160);
      const reviewAt = clampBoundedString(opts.reviewAt, 40);
      const criteria = clampBoundedString(opts.releaseCriteria, 240);
      if (!owner || !reviewAt || !Number.isFinite(Date.parse(reviewAt)) || !criteria) {
        return {
          ok: false,
          status: 400,
          code: 'PRESERVATION_HOLD_FIELDS_REQUIRED',
          error: 'Enabling a preservation hold requires holdOwner, a valid ISO reviewAt timestamp, and releaseCriteria.',
        };
      }
    }
    return this.withImmediateTx((db) => {
      const row = db.prepare('SELECT * FROM alert_cases WHERE case_id = ?').get(caseId.trim());
      if (!row) return { ok: false, status: 404, code: 'ALERT_NOT_FOUND', error: 'Security alert case not found.' };
      const current = this.rowToCase(row);
      const nowIso = this.nowIso();
      if (opts.active) {
        const owner = clampBoundedString(opts.holdOwner, 160) || clampBoundedString(actorDid, 160);
        const reviewAt = clampBoundedString(opts.reviewAt, 40);
        const criteria = clampBoundedString(opts.releaseCriteria, 240);
        // NOTE: Never alters `resolved_after_seq` so post-resolution burst counters remain intact!
        db.prepare(
          `UPDATE alert_cases SET
            preservation_hold = 1,
            hold_owner = ?,
            hold_review_at = ?,
            hold_release_criteria = ?,
            hold_updated_at = ?,
            updated_at = ?,
            revision = revision + 1
           WHERE case_id = ?`,
        ).run(owner, reviewAt, criteria, nowIso, nowIso, current.caseId);
        this.recordAuditTx(db, actorDid, 'hold_set', current.caseId, opts.correlationId ?? null, {
          holdOwner: owner,
          reviewAt,
        });
      } else {
        db.prepare(
          `UPDATE alert_cases SET
            preservation_hold = 0,
            hold_updated_at = ?,
            updated_at = ?,
            revision = revision + 1
           WHERE case_id = ?`,
        ).run(nowIso, nowIso, current.caseId);
        this.recordAuditTx(db, actorDid, 'hold_release', current.caseId, opts.correlationId ?? null, {});
      }
      const updated = db.prepare('SELECT * FROM alert_cases WHERE case_id = ?').get(current.caseId)!;
      return { ok: true, alert: this.rowToCase(updated) };
    });
  }

  /**
   * Executes scheduled retention expiry across unheld events and unheld resolved cases
   * (anchored to each case's `last_seen_at_ms` latest activity timestamp), atomically retiring
   * all delivery queue entries for purged unheld cases so outbound delivery never sends an alert
   * referencing a deleted case, while strictly preserving all cases, events, and queue records
   * covered by an active preservation hold (`preservation_hold = 1`).
   */
  runRetentionSweep(options: {
    eventRetentionMs: number;
    resolvedCaseRetentionMs: number;
    actorDid?: string;
    correlationId?: string | null;
  }): {
    deletedEvents: number;
    deletedResolvedCases: number;
    retiredDeliveries: number;
    preservedHeldCases: number;
    preservedHeldEvents: number;
  } {
    const now = this.nowMs();
    const eventCutoffMs = now - Math.max(0, options.eventRetentionMs);
    const caseCutoffMs = now - Math.max(0, options.resolvedCaseRetentionMs);

    return this.withImmediateTx((db) => {
      const delEventsRes = db
        .prepare(
          `DELETE FROM alert_events
           WHERE occurred_at_ms < ?
             AND (case_id IS NULL OR case_id NOT IN (SELECT case_id FROM alert_cases WHERE preservation_hold = 1))`,
        )
        .run(eventCutoffMs);

      const expiredCases = db
        .prepare(
          `SELECT case_id FROM alert_cases
           WHERE status = 'resolved' AND preservation_hold = 0 AND last_seen_at_ms < ?`,
        )
        .all(caseCutoffMs)
        .map((r) => String(r.case_id));

      let retiredDeliveries = 0;
      for (const cid of expiredCases) {
        const delQ = db.prepare('DELETE FROM alert_delivery_queue WHERE case_id = ?').run(cid);
        retiredDeliveries += Number(delQ.changes || 0);
        db.prepare('DELETE FROM alert_cases WHERE case_id = ?').run(cid);
      }

      const heldCasesRow = db.prepare('SELECT COUNT(*) as cnt FROM alert_cases WHERE preservation_hold = 1').get();
      const heldEventsRow = db
        .prepare(
          `SELECT COUNT(*) as cnt FROM alert_events
           WHERE case_id IN (SELECT case_id FROM alert_cases WHERE preservation_hold = 1)`,
        )
        .get();

      const summary = {
        deletedEvents: Number(delEventsRes.changes || 0),
        deletedResolvedCases: expiredCases.length,
        retiredDeliveries,
        preservedHeldCases: Number(heldCasesRow?.cnt || 0),
        preservedHeldEvents: Number(heldEventsRow?.cnt || 0),
      };

      this.recordAuditTx(db, options.actorDid || 'system:retention', 'retention_sweep', null, options.correlationId ?? null, summary);
      return summary;
    });
  }

  listAuditLog(limit = 100): Array<{
    seq: number;
    auditId: string;
    occurredAt: string;
    actorDid: string;
    action: string;
    caseId: string | null;
    correlationId: string | null;
    details: Record<string, unknown>;
  }> {
    const db = this.requireDb();
    const rows = db
      .prepare('SELECT * FROM alert_audit_log ORDER BY seq DESC LIMIT ?')
      .all(Math.max(1, Math.min(500, Math.floor(limit))));
    return rows.map((r) => ({
      seq: Number(r.seq),
      auditId: String(r.audit_id),
      occurredAt: String(r.occurred_at),
      actorDid: String(r.actor_did),
      action: String(r.action),
      caseId: typeof r.case_id === 'string' ? r.case_id : null,
      correlationId: typeof r.correlation_id === 'string' ? r.correlation_id : null,
      details: (() => {
        try {
          return JSON.parse(String(r.details_json || '{}')) as Record<string, unknown>;
        } catch {
          return {};
        }
      })(),
    }));
  }

  countEvents(): number {
    const db = this.requireDb();
    const row = db.prepare('SELECT COUNT(*) as cnt FROM alert_events').get();
    return Number(row?.cnt || 0);
  }
}
