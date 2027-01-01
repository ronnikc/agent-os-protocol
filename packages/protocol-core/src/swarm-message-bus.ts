// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 59 / Sprint 59.0.1 (`V9-16`) — Budgeted, Recipient-Checked Swarm Message Bus.
 *
 * Security, Integrity & Budget Invariants:
 * 1. Private inboxes (`dm`) and topical boards (`board`) backed by an authoritative server
 *    principal & channel ACL registry (`403 RECIPIENT_FORBIDDEN`, `403 CHANNEL_FORBIDDEN`,
 *    `403 SENDER_REVOKED`).
 * 2. Hard per-agent and per-run budgets across all 8 dimensions: message count, payload &
 *    cumulative bytes, fan-out width, rounds, per-recipient & total queue depth, wall time,
 *    bounded concurrent inference slots, and metered cost (Browse-Only `$0` default; positive
 *    spend requires explicit operator opt-in).
 * 3. Synchronous atomic reservation + hash-chained log append + durable delivery-intent commit
 *    so racing the last single allowance allows strictly 1 winner and fails the other with `429`.
 * 4. Stable `messageId` idempotency: identical canonical retry returns the original committed
 *    receipt without double-charging even across restart after commit before acknowledgement;
 *    conflicting payload fails closed with `409 MESSAGE_ID_CONFLICT`.
 * 5. Live ACL re-verification on delivery (`deliverInbox`), channel read (`readChannel`), and
 *    historical replay (`replayLogForAgent`): revoking a recipient immediately blocks access.
 * 6. Interrupted paid inference calls transition to `uncertain_fenced` on restart, keeping both
 *    their reserved cost and concurrency slot fenced (`409 RESERVATION_RECONCILIATION_REQUIRED`)
 *    until explicitly reconciled by an authorized operator.
 * 7. Out-of-checkout private atomic storage (`0o700`/`0o600`, refusing symlinks/hardlinks)
 *    authenticated with HMAC-SHA256 + SHA-256 hash chain (`409 BUS_LOG_TAMPERED` on tampering).
 * 8. Every bus message carries `authorityBoundary: 'informational-only'` — a delivery log alone
 *    NEVER confers voting, execution, merge, or spend authority.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { canonicalDecisionJson } from './decision-receipts.js';

export const SWARM_MESSAGE_BUS_SCHEMA = 'agent-os/swarm-message-bus-journal/v1' as const;
export const SWARM_BUS_GENESIS_HASH = '0'.repeat(64);

export type SwarmChannelKind = 'dm' | 'board';

export type SwarmMessageBusErrorCode =
  | 'BUS_INVALID_INPUT'
  | 'BUS_STORAGE_UNSAFE_PATH'
  | 'BUS_LOG_TAMPERED'
  | 'BUS_LOCK_CONTENTION'
  | 'SPEND_AUTHORIZATION_REQUIRED'
  | 'SENDER_REVOKED'
  | 'RECIPIENT_FORBIDDEN'
  | 'CHANNEL_FORBIDDEN'
  | 'CHANNEL_NOT_FOUND'
  | 'CHANNEL_ALREADY_EXISTS'
  | 'PRINCIPAL_CONFLICT'
  | 'MESSAGE_ID_CONFLICT'
  | 'AGENT_SEND_BUDGET_EXCEEDED'
  | 'RUN_BUDGET_EXCEEDED'
  | 'MESSAGE_SIZE_EXCEEDED'
  | 'FAN_OUT_LIMIT_EXCEEDED'
  | 'ROUND_LIMIT_EXCEEDED'
  | 'QUEUE_DEPTH_EXCEEDED'
  | 'WALL_TIME_EXCEEDED'
  | 'INFERENCE_CONCURRENCY_EXCEEDED'
  | 'COST_BUDGET_EXCEEDED'
  | 'RESERVATION_NOT_FOUND'
  | 'RESERVATION_RECONCILIATION_REQUIRED'
  | 'RESERVATION_ALREADY_CLOSED';

export class SwarmMessageBusError extends Error {
  constructor(
    public readonly code: SwarmMessageBusErrorCode,
    message: string,
    public readonly status: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(`${code}: ${message}`);
    this.name = 'SwarmMessageBusError';
  }
}

export interface SwarmBusBudgetLimits {
  maxMessagesPerAgent: number;
  maxRunMessages: number;
  maxBytesPerMessage: number;
  maxBytesPerAgent: number;
  maxRunBytes: number;
  maxFanOutPerMessage: number;
  maxRounds: number;
  maxQueueDepthPerRecipient: number;
  maxTotalQueueDepth: number;
  maxWallTimeMs: number;
  maxConcurrentInferenceSlots: number;
  maxMeteredCostMicroUsd: number;
}

export const DEFAULT_SWARM_BUS_BUDGETS: Readonly<SwarmBusBudgetLimits> = Object.freeze({
  maxMessagesPerAgent: 12,
  maxRunMessages: 64,
  maxBytesPerMessage: 4096,
  maxBytesPerAgent: 32768,
  maxRunBytes: 262144,
  maxFanOutPerMessage: 8,
  maxRounds: 6,
  maxQueueDepthPerRecipient: 32,
  maxTotalQueueDepth: 128,
  maxWallTimeMs: 300_000,
  maxConcurrentInferenceSlots: 4,
  maxMeteredCostMicroUsd: 0,
});

export interface SwarmBusPrincipal {
  agentId: string;
  principalId: string;
  role: string;
  active: boolean;
  revokedAt?: string;
  revokedReason?: string;
}

export interface SwarmBusChannel {
  channelId: string;
  kind: SwarmChannelKind;
  writers: string[];
  readers: string[];
  createdAt: string;
}

export interface SwarmBusDeliveryIntent {
  recipientAgentId: string;
  status: 'queued' | 'delivered' | 'revoked_blocked';
  committedAt: string;
  deliveredAt?: string;
}

export interface SwarmBusMessageRecord {
  seq: number;
  messageId: string;
  senderAgentId: string;
  senderPrincipalId: string;
  channelId: string;
  channelKind: SwarmChannelKind;
  recipientAgentIds: string[];
  roundNumber: number;
  content: string;
  byteLength: number;
  metadata?: Record<string, string | number | boolean>;
  costMicroUsd: number;
  payloadDigest: string;
  prevHash: string;
  entryHash: string;
  createdAt: string;
  authorityBoundary: 'informational-only';
  deliveryIntents: SwarmBusDeliveryIntent[];
}

export interface SwarmBusRefusalRecord {
  at: string;
  senderAgentId: string;
  channelId?: string;
  messageId?: string;
  code: SwarmMessageBusErrorCode;
  status: number;
  reason: string;
}

export type InferenceReservationStatus =
  | 'in_flight'
  | 'uncertain_fenced'
  | 'settled'
  | 'aborted'
  | 'reconciled_spent'
  | 'reconciled_not_charged';

export interface SwarmBusInferenceReservation {
  reservationId: string;
  callId: string;
  agentId: string;
  principalId: string;
  roundNumber: number;
  description: string;
  estimatedCostMicroUsd: number;
  actualCostMicroUsd?: number;
  status: InferenceReservationStatus;
  createdAt: string;
  updatedAt: string;
  fencedAt?: string;
  reconciledBy?: string;
  reconciledNote?: string;
}

export interface SwarmBusAgentUsage {
  messagesSent: number;
  bytesSent: number;
  costMicroUsd: number;
}

export interface SwarmBusSnapshot {
  busId: string;
  runStartedAtMs: number;
  budgets: SwarmBusBudgetLimits;
  logRootHash: string;
  messageCount: number;
  totalBytes: number;
  spentCostMicroUsd: number;
  inFlightCostMicroUsd: number;
  fencedCostMicroUsd: number;
  activeInferenceSlots: number;
  fencedInferenceSlots: number;
  pendingTotalQueueDepth: number;
  recentFlow: Array<{ seq: number; roundNumber: number; senderAgentId: string; channelId: string; recipientCount: number }>;
  refusalCount: number;
  hasUncertainReservations: boolean;
  principals: SwarmBusPrincipal[];
  channels: SwarmBusChannel[];
  agentUsage: Record<string, SwarmBusAgentUsage>;
  reservations: SwarmBusInferenceReservation[];
  authorityBoundary: 'informational-only';
}

export interface SwarmBusSendInput {
  messageId: string;
  senderAgentId: string;
  channelId: string;
  recipientAgentIds?: string[];
  roundNumber: number;
  content: string;
  metadata?: Record<string, string | number | boolean>;
  costMicroUsd?: number;
}

export interface SwarmBusSendResult {
  ok: true;
  deduplicated: boolean;
  message: SwarmBusMessageRecord;
  logRootHash: string;
  remainingAgentMessages: number;
  remainingRunMessages: number;
}

export interface SwarmBusFaultHooks {
  /** Invoked strictly AFTER durable commit on disk and BEFORE returning ACK to caller. */
  afterCommitBeforeAck?: (message: SwarmBusMessageRecord) => void;
  /** Invoked BEFORE writing journal to simulate ENOSPC / disk write fault. */
  beforePersist?: () => void;
}

export interface SwarmMessageBusOptions {
  busId: string;
  storeDir: string;
  forbiddenCheckoutDirs?: string[];
  /** 32-byte key (Buffer or base64) for authenticating the journal across restarts. */
  journalHmacKey?: Buffer | string;
  /** A persisted run must open its original journal, never initialize an empty replacement. */
  journalMode?: 'open' | 'create';
  budgets?: Partial<SwarmBusBudgetLimits>;
  allowPositiveMeteredSpend?: boolean;
  spendAuthorizedBy?: string;
  nowMs?: () => number;
  faultHooks?: SwarmBusFaultHooks;
}

interface PersistedBusState {
  busId: string;
  runStartedAtMs: number;
  budgets: SwarmBusBudgetLimits;
  principals: Record<string, SwarmBusPrincipal>;
  channels: Record<string, SwarmBusChannel>;
  messages: SwarmBusMessageRecord[];
  refusalLog: SwarmBusRefusalRecord[];
  reservations: Record<string, SwarmBusInferenceReservation>;
  agentUsage: Record<string, SwarmBusAgentUsage>;
  runMessages: number;
  runBytes: number;
  spentCostMicroUsd: number;
}

interface PersistedJournalEnvelope {
  schemaVersion: typeof SWARM_MESSAGE_BUS_SCHEMA;
  busId: string;
  logRootHash: string;
  state: PersistedBusState;
  mac: string;
}

const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,80}$/;
const MAX_REFUSAL_LOG = 500;

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

function assertSafeId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value) || Object.hasOwn(Object.prototype, value)) {
    throw new SwarmMessageBusError(
      'BUS_INVALID_INPUT',
      `${label} must match ${SAFE_ID_RE.source}`,
      400,
    );
  }
  return value;
}

function normalizePathForCompare(p: string): string {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInsideOrEqual(candidate: string, parent: string): boolean {
  const c = normalizePathForCompare(candidate);
  const p = normalizePathForCompare(parent);
  if (c === p) return true;
  const rel = relative(p, c);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function resolveCanonicalOrAncestor(targetPath: string): string {
  const abs = resolve(targetPath);
  const suffix: string[] = [];
  let cursor = abs;
  while (true) {
    if (existsSync(cursor)) {
      const real = realpathSync(cursor);
      return suffix.length > 0 ? join(real, ...suffix.reverse()) : real;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return abs;
    suffix.push(cursor.slice(parent.length).replace(/^[/\\]+/, ''));
    cursor = parent;
  }
}

function assertNoLinksAlongPath(targetPath: string, stopDir?: string): void {
  const abs = resolve(targetPath);
  const stopNorm = stopDir ? normalizePathForCompare(resolve(stopDir)) : null;
  let cursor = abs;
  while (true) {
    if (existsSync(cursor)) {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) {
        throw new SwarmMessageBusError(
          'BUS_STORAGE_UNSAFE_PATH',
          `Symlink refused at storage path "${cursor}".`,
          403,
        );
      }
      if (st.isFile() && st.nlink > 1) {
        throw new SwarmMessageBusError(
          'BUS_STORAGE_UNSAFE_PATH',
          `Hardlink refused at storage path "${cursor}" (nlink=${st.nlink}).`,
          403,
        );
      }
    }
    if (stopNorm && normalizePathForCompare(cursor) === stopNorm) break;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

export function assertSafeSwarmBusStorageDir(
  storeDir: string,
  forbiddenCheckoutDirs: string[] = [],
): string {
  if (typeof storeDir !== 'string' || !storeDir.trim() || !isAbsolute(storeDir)) {
    throw new SwarmMessageBusError(
      'BUS_STORAGE_UNSAFE_PATH',
      'Swarm bus storeDir must be an absolute path outside all repository checkouts.',
      403,
    );
  }
  const normalizedRaw = resolve(storeDir);
  if (normalizedRaw.split(sep).includes('.git')) {
    throw new SwarmMessageBusError(
      'BUS_STORAGE_UNSAFE_PATH',
      'Swarm bus storeDir cannot reside inside a .git directory.',
      403,
    );
  }
  assertNoLinksAlongPath(normalizedRaw);
  const canonical = resolveCanonicalOrAncestor(normalizedRaw);
  if (canonical.split(sep).includes('.git')) {
    throw new SwarmMessageBusError(
      'BUS_STORAGE_UNSAFE_PATH',
      'Swarm bus canonical storeDir cannot reside inside a .git directory.',
      403,
    );
  }
  for (let dir = canonical; dirname(dir) !== dir; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) {
      throw new SwarmMessageBusError('BUS_STORAGE_UNSAFE_PATH', 'State must live outside all checkouts.', 403);
    }
  }
  for (const forbidden of forbiddenCheckoutDirs) {
    if (!forbidden) continue;
    const canonicalForbidden = resolveCanonicalOrAncestor(forbidden);
    if (isPathInsideOrEqual(canonical, canonicalForbidden)) {
      throw new SwarmMessageBusError(
        'BUS_STORAGE_UNSAFE_PATH',
        `Swarm bus storeDir "${canonical}" must live outside checkout "${canonicalForbidden}".`,
        403,
      );
    }
  }
  mkdirSync(normalizedRaw, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(normalizedRaw, 0o700);
    } catch {
      // ignore chmod failures on exotic filesystems
    }
  }
  assertNoLinksAlongPath(normalizedRaw);
  return realpathSync(normalizedRaw);
}

export interface SwarmRuntimePolicy {
  trustedPublicKeysByPrincipal: Record<string, string>;
  maxMeteredCostMicroUsd: number;
}

/** A configured restart must never fall back to temporary keys or a fresh ledger. */
export function resolveSwarmRuntimeStorage(scope: string, temporaryRoot: string, forbidden: string[], key?: string | Buffer) {
  const base = process.env.AGENT_OS_SWARM_BUS_STORE_DIR?.trim();
  const file = process.env.AGENT_OS_SWARM_BUS_KEYS_FILE?.trim();
  const runtimePolicy: SwarmRuntimePolicy = { trustedPublicKeysByPrincipal: {}, maxMeteredCostMicroUsd: 0 };
  if (!base && !file) {
    const suffix = key ? '' : '-' + randomBytes(12).toString('hex');
    const root = assertSafeSwarmBusStorageDir(join(temporaryRoot, scope + suffix), forbidden);
    return { root, journalHmacKey: key ?? randomBytes(32), runtimePolicy };
  }
  try {
    if (!base || !file || !isAbsolute(base) || !isAbsolute(file)) throw new Error();
    assertNoLinksAlongPath(file);
    const st = lstatSync(file);
    const path = realpathSync(file);
    if (!st.isFile() || st.nlink !== 1 || st.size > 65536 ||
        (process.platform !== 'win32' && (st.mode & 0o077) !== 0) ||
        [...forbidden, base].some(dir => isPathInsideOrEqual(path, resolveCanonicalOrAncestor(dir)))) throw new Error();
    for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
      if (existsSync(join(dir, '.git'))) throw new Error();
    }
    const cfg = JSON.parse(readFileSync(path, 'utf8'));
    const encoded = cfg.journalHmacKeyBase64;
    const journalHmacKey = Buffer.from(encoded, 'base64');
    if (journalHmacKey.length !== 32 || journalHmacKey.toString('base64') !== encoded) throw new Error();
    const keys = cfg.trustedPublicKeysByPrincipal ?? {};
    const cap = cfg.maxMeteredCostMicroUsd ?? 0;
    if (!Number.isSafeInteger(cap) || cap < 0 || cap > 100_000_000 || typeof keys !== 'object' ||
        Array.isArray(keys) || Object.values(keys).some(k => typeof k !== 'string' ||
          !k.startsWith('-----BEGIN PUBLIC KEY-----'))) throw new Error();
    runtimePolicy.trustedPublicKeysByPrincipal = keys;
    runtimePolicy.maxMeteredCostMicroUsd = cap;
    const root = assertSafeSwarmBusStorageDir(join(base, scope), forbidden);
    return { root, journalHmacKey, runtimePolicy };
  } catch {
    throw new SwarmMessageBusError('BUS_STORAGE_UNSAFE_PATH', 'Invalid private swarm store or operator key configuration.', 403);
  }
}

export function validateBudgetLimits(
  raw: Partial<SwarmBusBudgetLimits> | undefined,
  allowPositiveMeteredSpend: boolean,
  spendAuthorizedBy?: string,
): SwarmBusBudgetLimits {
  const merged: SwarmBusBudgetLimits = {
    ...DEFAULT_SWARM_BUS_BUDGETS,
    ...(raw ?? {}),
  };
  const intChecks: Array<[keyof SwarmBusBudgetLimits, number, number]> = [
    ['maxMessagesPerAgent', 1, 500],
    ['maxRunMessages', 1, 5000],
    ['maxBytesPerMessage', 64, 65536],
    ['maxBytesPerAgent', 64, 2_097_152],
    ['maxRunBytes', 64, 10_485_760],
    ['maxFanOutPerMessage', 1, 64],
    ['maxRounds', 1, 32],
    ['maxQueueDepthPerRecipient', 1, 500],
    ['maxTotalQueueDepth', 1, 2000],
    ['maxWallTimeMs', 1_000, 3_600_000],
    ['maxConcurrentInferenceSlots', 1, 32],
    ['maxMeteredCostMicroUsd', 0, 100_000_000],
  ];
  for (const [key, min, max] of intChecks) {
    const val = merged[key];
    if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
      throw new SwarmMessageBusError(
        'BUS_INVALID_INPUT',
        `Budget "${key}" must be an integer between ${min} and ${max}.`,
        400,
      );
    }
  }
  if (merged.maxMeteredCostMicroUsd > 0) {
    if (!allowPositiveMeteredSpend || !spendAuthorizedBy?.trim()) {
      throw new SwarmMessageBusError(
        'SPEND_AUTHORIZATION_REQUIRED',
        'Positive maxMeteredCostMicroUsd requires explicit operator spend authorization (Browse-Only $0 default).',
        403,
      );
    }
  }
  return merged;
}

function normalizeHmacKey(raw?: Buffer | string): Buffer {
  if (!raw) return randomBytes(32);
  const buf = typeof raw === 'string' ? Buffer.from(raw, 'base64') : raw;
  if (buf.length < 32) {
    throw new SwarmMessageBusError(
      'BUS_INVALID_INPUT',
      'journalHmacKey must decode to at least 32 bytes.',
      400,
    );
  }
  return Buffer.from(buf);
}

function computePayloadDigest(input: {
  senderAgentId: string;
  channelId: string;
  recipientAgentIds: string[];
  roundNumber: number;
  content: string;
  metadata?: Record<string, string | number | boolean>;
  costMicroUsd: number;
}): string {
  const sortedMetadata = input.metadata
    ? Object.fromEntries(Object.keys(input.metadata).sort().map((k) => [k, input.metadata![k]]))
    : null;
  return sha256Hex(
    canonicalDecisionJson({
      senderAgentId: input.senderAgentId,
      channelId: input.channelId,
      recipientAgentIds: [...input.recipientAgentIds].sort(),
      roundNumber: input.roundNumber,
      content: input.content,
      metadata: sortedMetadata,
      costMicroUsd: input.costMicroUsd,
    }),
  );
}

function computeEntryHash(rec: Omit<SwarmBusMessageRecord, 'entryHash' | 'deliveryIntents'>): string {
  return sha256Hex(
    canonicalDecisionJson({
      seq: rec.seq,
      prevHash: rec.prevHash,
      messageId: rec.messageId,
      senderAgentId: rec.senderAgentId,
      senderPrincipalId: rec.senderPrincipalId,
      channelId: rec.channelId,
      channelKind: rec.channelKind,
      recipientAgentIds: rec.recipientAgentIds,
      roundNumber: rec.roundNumber,
      content: rec.content,
      byteLength: rec.byteLength,
      metadata: rec.metadata ?? null,
      costMicroUsd: rec.costMicroUsd,
      payloadDigest: rec.payloadDigest,
      createdAt: rec.createdAt,
      authorityBoundary: rec.authorityBoundary,
    }),
  );
}

function computeJournalMac(
  hmacKey: Buffer,
  busId: string,
  logRootHash: string,
  state: PersistedBusState,
): string {
  const canonical = canonicalDecisionJson({
    schemaVersion: SWARM_MESSAGE_BUS_SCHEMA,
    busId,
    logRootHash,
    state,
  });
  return createHmac('sha256', hmacKey).update(canonical).digest('hex');
}

// Both the ledger and the round index use the same compare-and-replace discipline.
// The byte comparison is inside the exclusive lock so a second process cannot lose a commit.
export function commitSwarmState(path: string, lock: string, previous: string | undefined, next: string): void {
  assertNoLinksAlongPath(path);
  let fd: number;
  try {
    fd = openSync(lock, 'wx', 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    throw new SwarmMessageBusError('BUS_LOCK_CONTENTION', 'A swarm commit is in progress. Retry after refresh.', 409);
  }
  const tmp = `${path}.${randomBytes(12).toString('hex')}.tmp`;
  let staged = false;
  try {
    const current = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
    if (current !== previous) {
      throw new SwarmMessageBusError('BUS_LOCK_CONTENTION', 'State changed before commit. Reload before retrying.', 409);
    }
    const out = openSync(tmp, 'wx', 0o600);
    staged = true;
    try {
      writeFileSync(out, next, 'utf8');
      fsyncSync(out);
    } finally { closeSync(out); }
    renameSync(tmp, path);
    staged = false;
    if (process.platform !== 'win32') {
      const parent = openSync(dirname(path), 'r');
      try { fsyncSync(parent); } finally { closeSync(parent); }
    }
  } finally {
    try { if (staged) unlinkSync(tmp); }
    finally { closeSync(fd); unlinkSync(lock); }
  }
}

export class SwarmMessageBus {
  public readonly busId: string;
  public readonly storeDir: string;
  public readonly journalPath: string;
  private readonly lockPath: string;
  private readonly hmacKey: Buffer;
  private readonly nowMs: () => number;
  private readonly faultHooks?: SwarmBusFaultHooks;
  private state: PersistedBusState;
  private committed?: string;

  constructor(opts: SwarmMessageBusOptions) {
    this.busId = assertSafeId(opts.busId, 'busId');
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.faultHooks = opts.faultHooks;
    this.hmacKey = normalizeHmacKey(opts.journalHmacKey);
    this.storeDir = assertSafeSwarmBusStorageDir(opts.storeDir, opts.forbiddenCheckoutDirs ?? []);
    const fileStem = sha256Hex(this.busId).slice(0, 24);
    this.journalPath = join(this.storeDir, `bus-${fileStem}.journal.json`);
    this.lockPath = join(this.storeDir, `bus-${fileStem}.lock`);

    const found = existsSync(this.journalPath);
    if ((opts.journalMode === 'open' && !found) || (opts.journalMode === 'create' && found)) {
      throw new SwarmMessageBusError('BUS_LOG_TAMPERED', 'Protocol index and bus journal disagree. Reconcile the store.', 409);
    }
    if (found) {
      this.state = this.loadAndAuthenticateJournal();
      // On restart, any in-flight metered reservation becomes `uncertain_fenced` until reconciled.
      const fenced = this.fenceInterruptedReservationsOnStartup();
      if (fenced > 0) {
        this.persistState();
      }
    } else {
      const budgets = validateBudgetLimits(
        opts.budgets,
        Boolean(opts.allowPositiveMeteredSpend),
        opts.spendAuthorizedBy,
      );
      this.state = {
        busId: this.busId,
        runStartedAtMs: this.nowMs(),
        budgets,
        principals: {},
        channels: {},
        messages: [],
        refusalLog: [],
        reservations: {},
        agentUsage: {},
        runMessages: 0,
        runBytes: 0,
        spentCostMicroUsd: 0,
      };
      this.persistState();
    }
  }

  private refresh(): void {
    assertNoLinksAlongPath(this.journalPath);
    if (!existsSync(this.journalPath)) {
      throw new SwarmMessageBusError('BUS_LOG_TAMPERED', 'Committed bus journal is missing.', 409);
    }
    const raw = readFileSync(this.journalPath, 'utf8');
    if (this.committed !== raw) this.state = this.loadAndAuthenticateJournal(raw);
  }

  private loadAndAuthenticateJournal(raw?: string): PersistedBusState {
    assertNoLinksAlongPath(this.journalPath, this.storeDir);
    let parsed: PersistedJournalEnvelope;
    try {
      raw ??= readFileSync(this.journalPath, 'utf8');
      parsed = JSON.parse(raw) as PersistedJournalEnvelope;
    } catch (err) {
      throw new SwarmMessageBusError(
        'BUS_LOG_TAMPERED',
        `Failed to parse bus journal: ${err instanceof Error ? err.message : String(err)}`,
        409,
      );
    }
    if (
      !parsed ||
      parsed.schemaVersion !== SWARM_MESSAGE_BUS_SCHEMA ||
      parsed.busId !== this.busId ||
      typeof parsed.mac !== 'string' ||
      typeof parsed.logRootHash !== 'string' ||
      !parsed.state
    ) {
      throw new SwarmMessageBusError(
        'BUS_LOG_TAMPERED',
        'Swarm bus journal header or busId mismatch.',
        409,
      );
    }
    const expectedMac = computeJournalMac(
      this.hmacKey,
      parsed.busId,
      parsed.logRootHash,
      parsed.state,
    );
    const actualBuf = Buffer.from(parsed.mac, 'hex');
    const expectedBuf = Buffer.from(expectedMac, 'hex');
    if (
      actualBuf.length !== expectedBuf.length ||
      !timingSafeEqual(actualBuf, expectedBuf)
    ) {
      throw new SwarmMessageBusError(
        'BUS_LOG_TAMPERED',
        'Swarm bus journal HMAC authentication failed (disk tampering or wrong key).',
        409,
      );
    }

    // Independently verify hash chain AND budget ledger totals against message log & reservations.
    const chainCheck = this.verifyStateIntegrity(parsed.state, parsed.logRootHash);
    if (!chainCheck.ok) {
      throw new SwarmMessageBusError('BUS_LOG_TAMPERED', chainCheck.reason, 409);
    }
    this.committed = raw;
    return parsed.state;
  }

  private verifyStateIntegrity(
    state: PersistedBusState,
    expectedRootHash: string,
  ): { ok: true; logRootHash: string } | { ok: false; reason: string } {
    let prevHash = SWARM_BUS_GENESIS_HASH;
    let totalBytes = 0;
    let msgCost = 0;
    const perAgentCount = new Map<string, number>();
    const perAgentBytes = new Map<string, number>();
    const seenIds = new Set<string>();

    for (let i = 0; i < state.messages.length; i++) {
      const m = state.messages[i]!;
      if (m.seq !== i + 1) {
        return { ok: false, reason: `Non-monotonic message sequence at index ${i} (seq=${m.seq}).` };
      }
      if (m.prevHash !== prevHash) {
        return { ok: false, reason: `Broken hash chain at seq=${m.seq}.` };
      }
      if (seenIds.has(m.messageId)) {
        return { ok: false, reason: `Duplicate messageId "${m.messageId}" in journal.` };
      }
      seenIds.add(m.messageId);
      const { entryHash, deliveryIntents: _di, ...hashable } = m;
      const recomputed = computeEntryHash(hashable);
      if (recomputed !== entryHash) {
        return { ok: false, reason: `Entry hash mismatch at seq=${m.seq}.` };
      }
      prevHash = entryHash;
      totalBytes += m.byteLength;
      msgCost += m.costMicroUsd;
      perAgentCount.set(m.senderAgentId, (perAgentCount.get(m.senderAgentId) ?? 0) + 1);
      perAgentBytes.set(m.senderAgentId, (perAgentBytes.get(m.senderAgentId) ?? 0) + m.byteLength);
    }

    if (prevHash !== expectedRootHash) {
      return { ok: false, reason: 'Journal logRootHash does not match hash chain tip.' };
    }
    if (state.runMessages !== state.messages.length || state.runBytes !== totalBytes) {
      return { ok: false, reason: 'Journal run usage totals disagree with committed message log.' };
    }
    for (const [agentId, count] of perAgentCount.entries()) {
      const usage = state.agentUsage[agentId];
      if (!usage || usage.messagesSent !== count || usage.bytesSent !== (perAgentBytes.get(agentId) ?? 0)) {
        return { ok: false, reason: `Agent usage mismatch for "${agentId}".` };
      }
    }
    let settledResCost = 0;
    for (const res of Object.values(state.reservations)) {
      if (res.status === 'settled' || res.status === 'reconciled_spent') {
        settledResCost += res.actualCostMicroUsd ?? res.estimatedCostMicroUsd;
      }
    }
    if (state.spentCostMicroUsd !== msgCost + settledResCost) {
      return { ok: false, reason: 'Journal spentCostMicroUsd disagrees with message + reservation totals.' };
    }
    return { ok: true, logRootHash: prevHash };
  }

  private fenceInterruptedReservationsOnStartup(): number {
    let count = 0;
    const nowIso = new Date(this.nowMs()).toISOString();
    for (const res of Object.values(this.state.reservations)) {
      if (res.status === 'in_flight') {
        res.status = 'uncertain_fenced';
        res.fencedAt = nowIso;
        res.updatedAt = nowIso;
        count++;
      }
    }
    return count;
  }

  private getLogRootHash(): string {
    if (this.state.messages.length === 0) return SWARM_BUS_GENESIS_HASH;
    return this.state.messages[this.state.messages.length - 1]!.entryHash;
  }

  private persistState(): void {
    try {
      this.faultHooks?.beforePersist?.();
      const logRootHash = this.getLogRootHash();
      const envelope: PersistedJournalEnvelope = {
        schemaVersion: SWARM_MESSAGE_BUS_SCHEMA,
        busId: this.busId,
        logRootHash,
        state: this.state,
        mac: computeJournalMac(this.hmacKey, this.busId, logRootHash, this.state),
      };
      const next = JSON.stringify(envelope);
      commitSwarmState(this.journalPath, this.lockPath, this.committed, next);
      this.committed = next;
    } catch (err) {
      // This also rolls back delivery intents, ACL changes, refusals and paid-call transitions.
      if (this.committed) this.state = (JSON.parse(this.committed) as PersistedJournalEnvelope).state;
      throw err;
    }
  }

  private recordRefusal(
    senderAgentId: string,
    code: SwarmMessageBusErrorCode,
    status: number,
    reason: string,
    channelId?: string,
    messageId?: string,
  ): void {
    this.state.refusalLog.push({
      at: new Date(this.nowMs()).toISOString(),
      senderAgentId,
      channelId,
      messageId,
      code,
      status,
      reason,
    });
    if (this.state.refusalLog.length > MAX_REFUSAL_LOG) {
      this.state.refusalLog.splice(0, this.state.refusalLog.length - MAX_REFUSAL_LOG);
    }
    this.persistState();
  }

  private computeReservationStats(): {
    inFlightCost: number;
    fencedCost: number;
    activeSlots: number;
    fencedSlots: number;
  } {
    let inFlightCost = 0;
    let fencedCost = 0;
    let activeSlots = 0;
    let fencedSlots = 0;
    for (const res of Object.values(this.state.reservations)) {
      if (res.status === 'in_flight') {
        inFlightCost += res.estimatedCostMicroUsd;
        activeSlots += 1;
      } else if (res.status === 'uncertain_fenced') {
        fencedCost += res.estimatedCostMicroUsd;
        fencedSlots += 1;
      }
    }
    return { inFlightCost, fencedCost, activeSlots, fencedSlots };
  }

  private computePendingQueueDepths(): { byRecipient: Map<string, number>; total: number } {
    const byRecipient = new Map<string, number>();
    let total = 0;
    for (const m of this.state.messages) {
      for (const intent of m.deliveryIntents) {
        if (intent.status === 'queued') {
          byRecipient.set(intent.recipientAgentId, (byRecipient.get(intent.recipientAgentId) ?? 0) + 1);
          total += 1;
        }
      }
    }
    return { byRecipient, total };
  }

  public registerPrincipal(input: {
    agentId: string;
    principalId: string;
    role: string;
    active?: boolean;
  }): SwarmBusPrincipal {
    this.refresh();
    const agentId = assertSafeId(input.agentId, 'agentId');
    const principalId = assertSafeId(input.principalId, 'principalId');
    const role = assertSafeId(input.role, 'role');
    const existing = this.state.principals[agentId];
    if (existing && existing.principalId !== principalId) {
      throw new SwarmMessageBusError(
        'PRINCIPAL_CONFLICT',
        `Agent "${agentId}" is already bound to principal "${existing.principalId}".`,
        409,
      );
    }
    const rec: SwarmBusPrincipal = {
      agentId,
      principalId,
      role,
      active: input.active !== false,
    };
    this.state.principals[agentId] = rec;
    if (!this.state.agentUsage[agentId]) {
      this.state.agentUsage[agentId] = { messagesSent: 0, bytesSent: 0, costMicroUsd: 0 };
    }
    this.persistState();
    return { ...rec };
  }

  public revokePrincipal(targetAgentOrPrincipalId: string, reason = 'operator_revoked'): string[] {
    this.refresh();
    const target = assertSafeId(targetAgentOrPrincipalId, 'targetAgentOrPrincipalId');
    const revoked: string[] = [];
    const nowIso = new Date(this.nowMs()).toISOString();
    for (const p of Object.values(this.state.principals)) {
      if (p.agentId === target || p.principalId === target) {
        p.active = false;
        p.revokedAt = nowIso;
        p.revokedReason = reason;
        revoked.push(p.agentId);
      }
    }
    // Block any queued delivery intents targeting revoked agents immediately.
    if (revoked.length > 0) {
      const revokedSet = new Set(revoked);
      for (const m of this.state.messages) {
        for (const intent of m.deliveryIntents) {
          if (intent.status === 'queued' && (revokedSet.has(intent.recipientAgentId) || revokedSet.has(m.senderAgentId))) {
            intent.status = 'revoked_blocked';
          }
        }
      }
      this.persistState();
    }
    return revoked;
  }

  public createChannel(input: {
    channelId: string;
    kind: SwarmChannelKind;
    writers: string[];
    readers: string[];
  }): SwarmBusChannel {
    this.refresh();
    const channelId = assertSafeId(input.channelId, 'channelId');
    if (this.state.channels[channelId]) {
      throw new SwarmMessageBusError(
        'CHANNEL_ALREADY_EXISTS',
        `Channel "${channelId}" already exists.`,
        409,
      );
    }
    if (input.kind !== 'dm' && input.kind !== 'board') {
      throw new SwarmMessageBusError('BUS_INVALID_INPUT', 'Channel kind must be "dm" or "board".', 400);
    }
    const writers = [...new Set(input.writers.map((w) => assertSafeId(w, 'writer')))];
    const readers = [...new Set(input.readers.map((r) => assertSafeId(r, 'reader')))];
    if (writers.length === 0 || readers.length === 0) {
      throw new SwarmMessageBusError('BUS_INVALID_INPUT', 'Channel requires at least 1 writer and 1 reader.', 400);
    }
    const channel: SwarmBusChannel = {
      channelId,
      kind: input.kind,
      writers,
      readers,
      createdAt: new Date(this.nowMs()).toISOString(),
    };
    this.state.channels[channelId] = channel;
    this.persistState();
    return { ...channel, writers: [...channel.writers], readers: [...channel.readers] };
  }

  public updateChannelAcl(
    channelId: string,
    next: { writers?: string[]; readers?: string[] },
  ): SwarmBusChannel {
    this.refresh();
    const ch = this.state.channels[channelId];
    if (!ch) {
      throw new SwarmMessageBusError('CHANNEL_NOT_FOUND', `Channel "${channelId}" not found.`, 404);
    }
    const writers = [...new Set((next.writers ?? ch.writers).map(w => assertSafeId(w, 'writer')))];
    const readers = [...new Set((next.readers ?? ch.readers).map(r => assertSafeId(r, 'reader')))];
    this.applyChannelAcl(ch, writers, readers);
    this.persistState();
    return { ...ch, writers: [...ch.writers], readers: [...ch.readers] };
  }

  private applyChannelAcl(ch: SwarmBusChannel, writers: string[], readers: string[]): void {
    ch.writers = writers;
    ch.readers = readers;
    for (const m of this.state.messages) {
      if (m.channelId !== ch.channelId) continue;
      for (const intent of m.deliveryIntents) {
        if (intent.status === 'queued' && (!writers.includes(m.senderAgentId) || !readers.includes(intent.recipientAgentId))) {
          intent.status = 'revoked_blocked';
        }
      }
    }
  }

  /** Commit a topology's restrictions in one ledger write after validating the entire proposed set. */
  public restrictPolicy(changes: Pick<SwarmBusChannel, 'channelId' | 'kind' | 'writers' | 'readers'>[], cap?: number): void {
    this.refresh();
    const ceiling = cap ?? this.state.budgets.maxMeteredCostMicroUsd;
    const stats = this.computeReservationStats();
    if (!Number.isSafeInteger(ceiling) || ceiling > this.state.budgets.maxMeteredCostMicroUsd ||
        ceiling < this.state.spentCostMicroUsd + stats.inFlightCost + stats.fencedCost) {
      throw new SwarmMessageBusError('COST_BUDGET_EXCEEDED', 'New ceiling must cover existing commitments without increasing authority.', 409);
    }
    const seen = new Set<string>();
    const staged = changes.map(next => {
      const channel = this.state.channels[assertSafeId(next.channelId, 'channelId')];
      if (!channel || seen.has(next.channelId) || channel.kind !== next.kind ||
          !Array.isArray(next.writers) || !Array.isArray(next.readers) ||
          next.writers.some(id => !channel.writers.includes(id)) || next.readers.some(id => !channel.readers.includes(id))) {
        throw new SwarmMessageBusError('CHANNEL_FORBIDDEN', 'Policy cannot widen or replace a channel.', 403);
      }
      seen.add(next.channelId);
      return { channel, writers: [...new Set(next.writers)], readers: [...new Set(next.readers)] };
    });
    for (const c of staged) this.applyChannelAcl(c.channel, c.writers, c.readers);
    this.state.budgets.maxMeteredCostMicroUsd = ceiling;
    this.persistState();
  }

  public revokeRecipientFromChannel(channelId: string, recipientAgentId: string): SwarmBusChannel {
    this.refresh();
    const ch = this.state.channels[channelId];
    if (!ch) {
      throw new SwarmMessageBusError('CHANNEL_NOT_FOUND', `Channel "${channelId}" not found.`, 404);
    }
    return this.updateChannelAcl(channelId, {
      readers: ch.readers.filter((r) => r !== recipientAgentId),
      writers: ch.writers.filter((w) => w !== recipientAgentId),
    });
  }

  /**
   * Synchronous atomic send: checks live ACLs, handles idempotent `messageId`, reserves all
   * 8 budget dimensions, appends hash-chained message + delivery intents, and commits to disk
   * BEFORE returning.
   */
  public sendMessage(input: SwarmBusSendInput): SwarmBusSendResult {
    this.refresh();
    const messageId = assertSafeId(input.messageId, 'messageId');
    const senderAgentId = assertSafeId(input.senderAgentId, 'senderAgentId');
    const channelId = assertSafeId(input.channelId, 'channelId');
    if (typeof input.content !== 'string' || input.content.length === 0) {
      throw new SwarmMessageBusError('BUS_INVALID_INPUT', 'Message content must be a non-empty string.', 400);
    }
    if (input.metadata !== undefined && (!input.metadata || typeof input.metadata !== 'object' ||
        Array.isArray(input.metadata) || Object.values(input.metadata).some(v =>
          typeof v !== 'string' && typeof v !== 'boolean' && !Number.isFinite(v)))) {
      throw new SwarmMessageBusError('BUS_INVALID_INPUT', 'Metadata must contain scalar values.', 400);
    }
    const costMicroUsd = input.costMicroUsd ?? 0;
    if (!Number.isInteger(costMicroUsd) || costMicroUsd < 0) {
      throw new SwarmMessageBusError('BUS_INVALID_INPUT', 'costMicroUsd must be a non-negative integer.', 400);
    }

    // 1. Live sender authorization
    const sender = this.state.principals[senderAgentId];
    if (!sender || !sender.active) {
      const reason = `Sender "${senderAgentId}" is unregistered or revoked.`;
      this.recordRefusal(senderAgentId, 'SENDER_REVOKED', 403, reason, channelId, messageId);
      throw new SwarmMessageBusError('SENDER_REVOKED', reason, 403);
    }

    // 2. Live channel & writer ACL
    const channel = this.state.channels[channelId];
    if (!channel) {
      const reason = `Channel "${channelId}" does not exist.`;
      this.recordRefusal(senderAgentId, 'CHANNEL_NOT_FOUND', 404, reason, channelId, messageId);
      throw new SwarmMessageBusError('CHANNEL_NOT_FOUND', reason, 404);
    }
    if (!channel.writers.includes(senderAgentId)) {
      const reason = `Sender "${senderAgentId}" is not authorized to write to channel "${channelId}".`;
      this.recordRefusal(senderAgentId, 'CHANNEL_FORBIDDEN', 403, reason, channelId, messageId);
      throw new SwarmMessageBusError('CHANNEL_FORBIDDEN', reason, 403);
    }

    // 3. Resolve & validate recipients against live channel reader ACL + active status
    let recipients: string[];
    if (input.recipientAgentIds && input.recipientAgentIds.length > 0) {
      recipients = [...new Set(input.recipientAgentIds.map((r) => assertSafeId(r, 'recipientAgentId')))].sort();
      for (const recId of recipients) {
        const recPrincipal = this.state.principals[recId];
        if (!recPrincipal || !recPrincipal.active || !channel.readers.includes(recId)) {
          const reason = `Recipient "${recId}" is forbidden or revoked on channel "${channelId}".`;
          this.recordRefusal(senderAgentId, 'RECIPIENT_FORBIDDEN', 403, reason, channelId, messageId);
          throw new SwarmMessageBusError('RECIPIENT_FORBIDDEN', reason, 403, { recipientAgentId: recId, channelId });
        }
      }
    } else if (channel.kind === 'board') {
      recipients = channel.readers
        .filter((r) => r !== senderAgentId && this.state.principals[r]?.active)
        .sort();
      if (recipients.length === 0) {
        const reason = `No active authorized recipients on board "${channelId}".`;
        this.recordRefusal(senderAgentId, 'RECIPIENT_FORBIDDEN', 403, reason, channelId, messageId);
        throw new SwarmMessageBusError('RECIPIENT_FORBIDDEN', reason, 403);
      }
    } else {
      const reason = `DM channel "${channelId}" requires explicit authorized recipientAgentIds.`;
      this.recordRefusal(senderAgentId, 'RECIPIENT_FORBIDDEN', 403, reason, channelId, messageId);
      throw new SwarmMessageBusError('RECIPIENT_FORBIDDEN', reason, 403);
    }

    // 4. Stable messageId idempotency check (with conflict rejection)
    const payloadDigest = computePayloadDigest({
      senderAgentId,
      channelId,
      recipientAgentIds: recipients,
      roundNumber: input.roundNumber,
      content: input.content,
      metadata: input.metadata,
      costMicroUsd,
    });
    const existing = this.state.messages.find((m) => m.messageId === messageId);
    if (existing) {
      if (existing.senderAgentId === senderAgentId && existing.payloadDigest === payloadDigest) {
        // Return the commit-time acknowledgement, even after a delivery or later messages.
        // Its original queued intents are a receipt only. Never re-enqueue the message.
        const message = structuredClone(existing);
        message.deliveryIntents = message.recipientAgentIds.map(recipientAgentId => ({
          recipientAgentId, status: 'queued', committedAt: message.createdAt,
        }));
        const sent = this.state.messages.slice(0, message.seq).filter(m => m.senderAgentId === senderAgentId).length;
        return {
          ok: true,
          deduplicated: true,
          message,
          logRootHash: message.entryHash,
          remainingAgentMessages: this.state.budgets.maxMessagesPerAgent - sent,
          remainingRunMessages: this.state.budgets.maxRunMessages - message.seq,
        };
      }
      const reason = `messageId "${messageId}" already committed with conflicting content or sender.`;
      this.recordRefusal(senderAgentId, 'MESSAGE_ID_CONFLICT', 409, reason, channelId, messageId);
      throw new SwarmMessageBusError('MESSAGE_ID_CONFLICT', reason, 409);
    }

    // 5. Enforce all budget dimensions strictly BEFORE committing
    const b = this.state.budgets;
    const elapsedMs = this.nowMs() - this.state.runStartedAtMs;
    if (elapsedMs >= b.maxWallTimeMs) {
      const reason = `Run wall-time limit exceeded (${elapsedMs}ms >= ${b.maxWallTimeMs}ms).`;
      this.recordRefusal(senderAgentId, 'WALL_TIME_EXCEEDED', 429, reason, channelId, messageId);
      throw new SwarmMessageBusError('WALL_TIME_EXCEEDED', reason, 429);
    }
    if (!Number.isInteger(input.roundNumber) || input.roundNumber < 1 || input.roundNumber > b.maxRounds) {
      const reason = `Round ${input.roundNumber} exceeds maxRounds (${b.maxRounds}).`;
      this.recordRefusal(senderAgentId, 'ROUND_LIMIT_EXCEEDED', 429, reason, channelId, messageId);
      throw new SwarmMessageBusError('ROUND_LIMIT_EXCEEDED', reason, 429);
    }
    if (recipients.length > b.maxFanOutPerMessage) {
      const reason = `Fan-out ${recipients.length} exceeds maxFanOutPerMessage (${b.maxFanOutPerMessage}).`;
      this.recordRefusal(senderAgentId, 'FAN_OUT_LIMIT_EXCEEDED', 429, reason, channelId, messageId);
      throw new SwarmMessageBusError('FAN_OUT_LIMIT_EXCEEDED', reason, 429);
    }
    const byteLength = Buffer.byteLength(input.content, 'utf8') +
      (input.metadata ? Buffer.byteLength(canonicalDecisionJson(input.metadata), 'utf8') : 0);
    if (byteLength > b.maxBytesPerMessage) {
      const reason = `Message size ${byteLength}B exceeds maxBytesPerMessage (${b.maxBytesPerMessage}B).`;
      this.recordRefusal(senderAgentId, 'MESSAGE_SIZE_EXCEEDED', 429, reason, channelId, messageId);
      throw new SwarmMessageBusError('MESSAGE_SIZE_EXCEEDED', reason, 429);
    }

    const usage = this.state.agentUsage[senderAgentId] ?? { messagesSent: 0, bytesSent: 0, costMicroUsd: 0 };
    if (usage.messagesSent + 1 > b.maxMessagesPerAgent) {
      const reason = `Agent "${senderAgentId}" exceeded maxMessagesPerAgent (${b.maxMessagesPerAgent}).`;
      this.recordRefusal(senderAgentId, 'AGENT_SEND_BUDGET_EXCEEDED', 429, reason, channelId, messageId);
      throw new SwarmMessageBusError('AGENT_SEND_BUDGET_EXCEEDED', reason, 429);
    }
    if (usage.bytesSent + byteLength > b.maxBytesPerAgent) {
      const reason = `Agent "${senderAgentId}" exceeded maxBytesPerAgent (${b.maxBytesPerAgent}B).`;
      this.recordRefusal(senderAgentId, 'AGENT_SEND_BUDGET_EXCEEDED', 429, reason, channelId, messageId);
      throw new SwarmMessageBusError('AGENT_SEND_BUDGET_EXCEEDED', reason, 429);
    }
    if (this.state.runMessages + 1 > b.maxRunMessages || this.state.runBytes + byteLength > b.maxRunBytes) {
      const reason = `Run message/byte ceiling exceeded (${this.state.runMessages}/${b.maxRunMessages} msgs, ${this.state.runBytes}/${b.maxRunBytes}B).`;
      this.recordRefusal(senderAgentId, 'RUN_BUDGET_EXCEEDED', 429, reason, channelId, messageId);
      throw new SwarmMessageBusError('RUN_BUDGET_EXCEEDED', reason, 429);
    }

    const queues = this.computePendingQueueDepths();
    for (const recId of recipients) {
      const depth = queues.byRecipient.get(recId) ?? 0;
      if (depth + 1 > b.maxQueueDepthPerRecipient) {
        const reason = `Recipient "${recId}" queue depth exceeded (${depth}/${b.maxQueueDepthPerRecipient}).`;
        this.recordRefusal(senderAgentId, 'QUEUE_DEPTH_EXCEEDED', 429, reason, channelId, messageId);
        throw new SwarmMessageBusError('QUEUE_DEPTH_EXCEEDED', reason, 429);
      }
    }
    if (queues.total + recipients.length > b.maxTotalQueueDepth) {
      const reason = `Total bus queue depth exceeded (${queues.total + recipients.length} > ${b.maxTotalQueueDepth}).`;
      this.recordRefusal(senderAgentId, 'QUEUE_DEPTH_EXCEEDED', 429, reason, channelId, messageId);
      throw new SwarmMessageBusError('QUEUE_DEPTH_EXCEEDED', reason, 429);
    }

    const resStats = this.computeReservationStats();
    const projectedCost = this.state.spentCostMicroUsd + resStats.inFlightCost + resStats.fencedCost + costMicroUsd;
    if (projectedCost > b.maxMeteredCostMicroUsd) {
      const reason = `Metered cost cap exceeded (${projectedCost} > ${b.maxMeteredCostMicroUsd} microUSD).`;
      this.recordRefusal(senderAgentId, 'COST_BUDGET_EXCEEDED', 429, reason, channelId, messageId);
      throw new SwarmMessageBusError('COST_BUDGET_EXCEEDED', reason, 429);
    }

    // 6. Atomically reserve budget + record hash-chained message + commit delivery intents
    const nowIso = new Date(this.nowMs()).toISOString();
    const seq = this.state.messages.length + 1;
    const prevHash = this.getLogRootHash();
    const hashable: Omit<SwarmBusMessageRecord, 'entryHash' | 'deliveryIntents'> = {
      seq,
      messageId,
      senderAgentId,
      senderPrincipalId: sender.principalId,
      channelId,
      channelKind: channel.kind,
      recipientAgentIds: recipients,
      roundNumber: input.roundNumber,
      content: input.content,
      byteLength,
      ...(input.metadata ? { metadata: { ...input.metadata } } : {}),
      costMicroUsd,
      payloadDigest,
      prevHash,
      createdAt: nowIso,
      authorityBoundary: 'informational-only',
    };
    const entryHash = computeEntryHash(hashable);
    const record: SwarmBusMessageRecord = {
      ...hashable,
      entryHash,
      deliveryIntents: recipients.map((recipientAgentId) => ({
        recipientAgentId,
        status: 'queued',
        committedAt: nowIso,
      })),
    };

    const prevUsage = { ...usage };
    const prevRunMessages = this.state.runMessages;
    this.state.agentUsage[senderAgentId] = {
      messagesSent: usage.messagesSent + 1,
      bytesSent: usage.bytesSent + byteLength,
      costMicroUsd: usage.costMicroUsd + costMicroUsd,
    };
    this.state.runMessages += 1;
    this.state.runBytes += byteLength;
    this.state.spentCostMicroUsd += costMicroUsd;
    this.state.messages.push(record);

    this.persistState();

    if (this.faultHooks?.afterCommitBeforeAck) {
      this.faultHooks.afterCommitBeforeAck(structuredClone(record));
    }

    return {
      ok: true,
      deduplicated: false,
      message: structuredClone(record),
      logRootHash: entryHash,
      remainingAgentMessages: Math.max(0, b.maxMessagesPerAgent - (prevUsage.messagesSent + 1)),
      remainingRunMessages: Math.max(0, b.maxRunMessages - (prevRunMessages + 1)),
    };
  }

  /**
   * Async wrapper ensuring synchronous atomic reservation happens before any microtask yield,
   * so concurrent callers racing the last allowance see strictly 1 winner and 1 `429`.
   */
  public async sendMessageAsync(input: SwarmBusSendInput): Promise<SwarmBusSendResult> {
    const result = this.sendMessage(input);
    await Promise.resolve();
    return result;
  }

  /**
   * Deliver queued inbox messages for `recipientAgentId`, rechecking LIVE principal status
   * and LIVE channel reader ACL before delivering a single message.
   */
  public deliverInbox(
    recipientAgentId: string,
    opts?: { channelId?: string; markDelivered?: boolean },
  ): SwarmBusMessageRecord[] {
    this.refresh();
    const recId = assertSafeId(recipientAgentId, 'recipientAgentId');
    const principal = this.state.principals[recId];
    if (!principal || !principal.active) {
      throw new SwarmMessageBusError(
        'RECIPIENT_FORBIDDEN',
        `Recipient "${recId}" is unregistered or revoked and cannot receive deliveries.`,
        403,
      );
    }
    if (opts?.channelId) {
      const ch = this.state.channels[opts.channelId];
      if (!ch || !ch.readers.includes(recId)) {
        throw new SwarmMessageBusError(
          'RECIPIENT_FORBIDDEN',
          `Recipient "${recId}" lacks live read access to channel "${opts.channelId}".`,
          403,
        );
      }
    }

    const markDelivered = opts?.markDelivered !== false;
    const nowIso = new Date(this.nowMs()).toISOString();
    const delivered: SwarmBusMessageRecord[] = [];
    let mutated = false;

    for (const m of this.state.messages) {
      if (opts?.channelId && m.channelId !== opts.channelId) continue;
      const ch = this.state.channels[m.channelId];
      const hasLiveChannelAccess = Boolean(ch?.readers.includes(recId) && ch.writers.includes(m.senderAgentId) &&
        this.state.principals[m.senderAgentId]?.active);
      const intent = m.deliveryIntents.find((di) => di.recipientAgentId === recId);
      if (!intent || intent.status !== 'queued') continue;
      if (!hasLiveChannelAccess) {
        intent.status = 'revoked_blocked';
        mutated = true;
        continue;
      }
      if (markDelivered) {
        intent.status = 'delivered';
        intent.deliveredAt = nowIso;
        mutated = true;
      }
      delivered.push(structuredClone(m));
    }

    if (mutated) {
      this.persistState();
    }
    return delivered;
  }

  /**
   * Read historical messages on a channel or replay log for an agent, ALWAYS rechecking live
   * principal active status and live channel reader ACL on every call.
   */
  public replayLogForAgent(
    readerAgentId: string,
    opts?: { channelId?: string; afterSeq?: number },
  ): SwarmBusMessageRecord[] {
    this.refresh();
    const readerId = assertSafeId(readerAgentId, 'readerAgentId');
    const principal = this.state.principals[readerId];
    if (!principal || !principal.active) {
      throw new SwarmMessageBusError(
        'RECIPIENT_FORBIDDEN',
        `Principal "${readerId}" is unregistered or revoked and cannot replay bus history.`,
        403,
      );
    }
    if (opts?.channelId) {
      const ch = this.state.channels[opts.channelId];
      if (!ch || !ch.readers.includes(readerId)) {
        throw new SwarmMessageBusError(
          'RECIPIENT_FORBIDDEN',
          `Principal "${readerId}" is not authorized to replay channel "${opts.channelId}".`,
          403,
        );
      }
    }
    const afterSeq = opts?.afterSeq ?? 0;
    const out: SwarmBusMessageRecord[] = [];
    for (const m of this.state.messages) {
      if (m.seq <= afterSeq) continue;
      if (opts?.channelId && m.channelId !== opts.channelId) continue;
      const ch = this.state.channels[m.channelId];
      if (!ch?.readers.includes(readerId) || !ch.writers.includes(m.senderAgentId) ||
          !this.state.principals[m.senderAgentId]?.active) continue;
      if (m.channelKind === 'dm' && m.senderAgentId !== readerId && !m.recipientAgentIds.includes(readerId)) {
        continue;
      }
      out.push(structuredClone(m));
    }
    return out;
  }

  /**
   * Reserve a bounded concurrent inference slot + metered cost BEFORE making a paid call.
   * Persisted durably so a crash before settlement fences both slot & cost across restart.
   */
  public beginMeteredInferenceCall(input: {
    callId: string;
    agentId: string;
    roundNumber: number;
    estimatedCostMicroUsd: number;
    description: string;
  }): SwarmBusInferenceReservation {
    this.refresh();
    const callId = assertSafeId(input.callId, 'callId');
    const agentId = assertSafeId(input.agentId, 'agentId');
    if (!Number.isInteger(input.estimatedCostMicroUsd) || input.estimatedCostMicroUsd < 0) {
      throw new SwarmMessageBusError('BUS_INVALID_INPUT', 'estimatedCostMicroUsd must be a non-negative integer.', 400);
    }
    const principal = this.state.principals[agentId];
    if (!principal || !principal.active) {
      throw new SwarmMessageBusError('SENDER_REVOKED', `Agent "${agentId}" is unregistered or revoked.`, 403);
    }
    // Check if an existing reservation for this callId is uncertain_fenced
    const existingByCall = Object.values(this.state.reservations).find((r) => r.callId === callId);
    if (existingByCall) {
      if (existingByCall.status === 'uncertain_fenced') {
        throw new SwarmMessageBusError(
          'RESERVATION_RECONCILIATION_REQUIRED',
          `Interrupted call "${callId}" (reservation "${existingByCall.reservationId}") is fenced pending operator reconciliation.`,
          409,
          { reservationId: existingByCall.reservationId },
        );
      }
      if (existingByCall.status === 'in_flight') {
        if (existingByCall.agentId !== agentId || existingByCall.roundNumber !== input.roundNumber ||
            existingByCall.estimatedCostMicroUsd !== input.estimatedCostMicroUsd ||
            existingByCall.description !== String(input.description || 'metered_inference').slice(0, 200)) {
          throw new SwarmMessageBusError('BUS_INVALID_INPUT', 'Call ID is bound to another reservation.', 409);
        }
        return { ...existingByCall };
      }
      throw new SwarmMessageBusError(
        'RESERVATION_ALREADY_CLOSED',
        `Call "${callId}" already terminated with status "${existingByCall.status}".`,
        409,
      );
    }

    const b = this.state.budgets;
    const elapsedMs = this.nowMs() - this.state.runStartedAtMs;
    if (elapsedMs >= b.maxWallTimeMs) {
      throw new SwarmMessageBusError('WALL_TIME_EXCEEDED', `Wall-time cap exceeded (${elapsedMs}ms >= ${b.maxWallTimeMs}ms).`, 429);
    }
    if (!Number.isInteger(input.roundNumber) || input.roundNumber < 1 || input.roundNumber > b.maxRounds) {
      throw new SwarmMessageBusError('ROUND_LIMIT_EXCEEDED', `Round ${input.roundNumber} exceeds maxRounds (${b.maxRounds}).`, 429);
    }

    const stats = this.computeReservationStats();
    if (stats.activeSlots + stats.fencedSlots + 1 > b.maxConcurrentInferenceSlots) {
      this.recordRefusal(
        agentId,
        'INFERENCE_CONCURRENCY_EXCEEDED',
        429,
        `Inference concurrency limit reached (${stats.activeSlots} active + ${stats.fencedSlots} fenced / ${b.maxConcurrentInferenceSlots}).`,
      );
      throw new SwarmMessageBusError(
        'INFERENCE_CONCURRENCY_EXCEEDED',
        `Bounded inference concurrency limit (${b.maxConcurrentInferenceSlots}) reached.`,
        429,
        { activeSlots: stats.activeSlots, fencedSlots: stats.fencedSlots },
      );
    }
    const projectedCost = this.state.spentCostMicroUsd + stats.inFlightCost + stats.fencedCost + input.estimatedCostMicroUsd;
    if (projectedCost > b.maxMeteredCostMicroUsd) {
      this.recordRefusal(
        agentId,
        'COST_BUDGET_EXCEEDED',
        429,
        `Metered cost cap exceeded (${projectedCost} > ${b.maxMeteredCostMicroUsd} microUSD).`,
      );
      throw new SwarmMessageBusError(
        'COST_BUDGET_EXCEEDED',
        `Metered cost budget exceeded (${projectedCost} > ${b.maxMeteredCostMicroUsd} microUSD).`,
        429,
      );
    }

    const nowIso = new Date(this.nowMs()).toISOString();
    const reservationId = `res-${sha256Hex(`${this.busId}:${callId}:${nowIso}`).slice(0, 16)}`;
    const reservation: SwarmBusInferenceReservation = {
      reservationId,
      callId,
      agentId,
      principalId: principal.principalId,
      roundNumber: input.roundNumber,
      description: String(input.description || 'metered_inference').slice(0, 200),
      estimatedCostMicroUsd: input.estimatedCostMicroUsd,
      status: 'in_flight',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.state.reservations[reservationId] = reservation;
    this.persistState();
    return { ...reservation };
  }

  public settleMeteredInferenceCall(input: {
    reservationId: string;
    actualCostMicroUsd: number;
  }): SwarmBusInferenceReservation {
    this.refresh();
    const res = this.state.reservations[input.reservationId];
    if (!res) {
      throw new SwarmMessageBusError('RESERVATION_NOT_FOUND', `Reservation "${input.reservationId}" not found.`, 404);
    }
    if (res.status === 'uncertain_fenced') {
      throw new SwarmMessageBusError(
        'RESERVATION_RECONCILIATION_REQUIRED',
        `Reservation "${res.reservationId}" was interrupted across restart and requires explicit operator reconciliation.`,
        409,
      );
    }
    if (res.status !== 'in_flight') {
      throw new SwarmMessageBusError('RESERVATION_ALREADY_CLOSED', `Reservation "${res.reservationId}" is already ${res.status}.`, 409);
    }
    if (!Number.isInteger(input.actualCostMicroUsd) || input.actualCostMicroUsd < 0) {
      throw new SwarmMessageBusError('BUS_INVALID_INPUT', 'actualCostMicroUsd must be a non-negative integer.', 400);
    }
    const stats = this.computeReservationStats();
    const otherReserved = stats.inFlightCost - res.estimatedCostMicroUsd + stats.fencedCost;
    if (this.state.spentCostMicroUsd + otherReserved + input.actualCostMicroUsd > this.state.budgets.maxMeteredCostMicroUsd) {
      throw new SwarmMessageBusError('COST_BUDGET_EXCEEDED', 'Actual cost exceeds configured metered cost cap.', 429);
    }

    res.status = 'settled';
    res.actualCostMicroUsd = input.actualCostMicroUsd;
    res.updatedAt = new Date(this.nowMs()).toISOString();
    this.state.spentCostMicroUsd += input.actualCostMicroUsd;
    const usage = this.state.agentUsage[res.agentId] ?? { messagesSent: 0, bytesSent: 0, costMicroUsd: 0 };
    usage.costMicroUsd += input.actualCostMicroUsd;
    this.state.agentUsage[res.agentId] = usage;
    this.persistState();
    return { ...res };
  }

  public abortMeteredInferenceCall(input: { reservationId: string; reason?: string }): SwarmBusInferenceReservation {
    this.refresh();
    const res = this.state.reservations[input.reservationId];
    if (!res) {
      throw new SwarmMessageBusError('RESERVATION_NOT_FOUND', `Reservation "${input.reservationId}" not found.`, 404);
    }
    if (res.status === 'uncertain_fenced') {
      throw new SwarmMessageBusError(
        'RESERVATION_RECONCILIATION_REQUIRED',
        `Reservation "${res.reservationId}" is fenced across restart; use reconcileReservation() with explicit operator confirmation.`,
        409,
      );
    }
    if (res.status !== 'in_flight') {
      throw new SwarmMessageBusError('RESERVATION_ALREADY_CLOSED', `Reservation "${res.reservationId}" is already ${res.status}.`, 409);
    }
    res.status = 'aborted';
    res.actualCostMicroUsd = 0;
    res.reconciledNote = input.reason ?? 'aborted_before_external_call';
    res.updatedAt = new Date(this.nowMs()).toISOString();
    this.persistState();
    return { ...res };
  }

  /**
   * Explicitly reconcile an `uncertain_fenced` reservation after inspecting authoritative billing
   * records. Never runs automatically on restart.
   */
  public reconcileReservation(input: {
    reservationId: string;
    outcome: 'confirmed_spent' | 'confirmed_not_charged';
    actualCostMicroUsd?: number;
    operatorId: string;
    note: string;
  }): SwarmBusInferenceReservation {
    this.refresh();
    const operatorId = assertSafeId(input.operatorId, 'operatorId');
    const res = this.state.reservations[input.reservationId];
    if (!res) {
      throw new SwarmMessageBusError('RESERVATION_NOT_FOUND', `Reservation "${input.reservationId}" not found.`, 404);
    }
    if (res.status !== 'uncertain_fenced') {
      throw new SwarmMessageBusError(
        'RESERVATION_ALREADY_CLOSED',
        `Reservation "${res.reservationId}" is not uncertain_fenced (status=${res.status}).`,
        409,
      );
    }
    const nowIso = new Date(this.nowMs()).toISOString();
    if (input.outcome === 'confirmed_spent') {
      const charged = input.actualCostMicroUsd ?? res.estimatedCostMicroUsd;
      if (!Number.isInteger(charged) || charged < 0) {
        throw new SwarmMessageBusError('BUS_INVALID_INPUT', 'actualCostMicroUsd must be a non-negative integer.', 400);
      }
      res.status = 'reconciled_spent';
      res.actualCostMicroUsd = charged;
      this.state.spentCostMicroUsd += charged;
      const usage = this.state.agentUsage[res.agentId] ?? { messagesSent: 0, bytesSent: 0, costMicroUsd: 0 };
      usage.costMicroUsd += charged;
      this.state.agentUsage[res.agentId] = usage;
    } else {
      res.status = 'reconciled_not_charged';
      res.actualCostMicroUsd = 0;
    }
    res.reconciledBy = operatorId;
    res.reconciledNote = String(input.note || input.outcome).slice(0, 240);
    res.updatedAt = nowIso;
    this.persistState();
    return { ...res };
  }

  public verifyLogIntegrity(): { ok: true; logRootHash: string; messageCount: number } | { ok: false; reason: string } {
    this.refresh();
    const res = this.verifyStateIntegrity(this.state, this.getLogRootHash());
    if (!res.ok) return res;
    return { ok: true, logRootHash: res.logRootHash, messageCount: this.state.messages.length };
  }

  public getAllMessagesAuditOnly(): SwarmBusMessageRecord[] {
    this.refresh();
    return structuredClone(this.state.messages);
  }

  public getRefusalLog(): SwarmBusRefusalRecord[] {
    this.refresh();
    return structuredClone(this.state.refusalLog);
  }

  public getSnapshot(): SwarmBusSnapshot {
    this.refresh();
    const stats = this.computeReservationStats();
    const queues = this.computePendingQueueDepths();
    return {
      busId: this.busId,
      runStartedAtMs: this.state.runStartedAtMs,
      budgets: { ...this.state.budgets },
      logRootHash: this.getLogRootHash(),
      messageCount: this.state.runMessages,
      totalBytes: this.state.runBytes,
      spentCostMicroUsd: this.state.spentCostMicroUsd,
      inFlightCostMicroUsd: stats.inFlightCost,
      fencedCostMicroUsd: stats.fencedCost,
      activeInferenceSlots: stats.activeSlots,
      fencedInferenceSlots: stats.fencedSlots,
      pendingTotalQueueDepth: queues.total,
      recentFlow: this.state.messages.slice(-6).map(m => ({
        seq: m.seq, roundNumber: m.roundNumber, senderAgentId: m.senderAgentId,
        channelId: m.channelId, recipientCount: m.recipientAgentIds.length,
      })),
      refusalCount: this.state.refusalLog.length,
      hasUncertainReservations: stats.fencedSlots > 0,
      principals: Object.values(this.state.principals).map((p) => ({ ...p })),
      channels: Object.values(this.state.channels).map((c) => ({
        ...c,
        writers: [...c.writers],
        readers: [...c.readers],
      })),
      agentUsage: structuredClone(this.state.agentUsage),
      reservations: Object.values(this.state.reservations).map((r) => ({ ...r })),
      authorityBoundary: 'informational-only',
    };
  }
}
