// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Agentic Watercooler — Ambient Insight Bus with Live ACL Revocation
 * (Phase 37 / Sprint 37.4.0 / AO-37D).
 *
 * Isolation model
 * - Every piece of state (membership, subscriptions, beacons, recall cache, revocation epochs) is
 *   keyed on the `(lobbyId, roomId)` pair. Composite keys are JSON tuples, never string
 *   concatenation, so `("a", "b:c")` and `("a:b", "c")` can never collide.
 * - Reads never grant membership. Membership comes either from explicit grants (Local Mode) or
 *   from an injected {@link WatercoolerAclResolver} (the lobby server resolves it from the lobby
 *   member table: active, not expired, role, room ACL).
 * - Live membership is checked at publish/indexing, search/recall (including cached recall),
 *   subscribe/reconnect, and immediately before every single delivery. Each subscription captures
 *   revocation epochs; a revoke bumps them, so a later re-grant never revives an old subscription
 *   or an in-flight delivery addressed to it.
 *
 * Integrity model
 * - Beacons are signed with Ed25519. The signer's SPKI public key and key id travel inside the
 *   beacon, so any machine can verify it; the signed payload covers every field (incl.
 *   `informationalOnly`, `lobbyId`, `roomId`, `createdAt` and `authorId`). Remote beacons are
 *   only ingested when their key id is trusted. Stored beacons are deep-frozen and re-verified on
 *   recall/listing/delivery; subscribers receive frozen clones.
 * - Beacons are informational only — they never authorize an action.
 *
 * Budget
 * - Recall uses the shared `HybridRecall` scoring (`rankByHybridRelevance`), top-K <= 10 and a
 *   strict <= 400 tokens/turn budget. Non-finite / non-integer inputs are rejected.
 * - The recall cache is a bounded LRU with TTL; it is invalidated on publish and on revocation and
 *   cached rows are re-filtered against live state on every hit.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { rankByHybridRelevance } from '@agent-os/memory';

export const WATERCOOLER_ACL_ISOLATED_CODE = 'WATERCOOLER_ACL_ISOLATED' as const;
export const WATERCOOLER_INVALID_BEACON_CODE = 'WATERCOOLER_INVALID_BEACON' as const;
export const WATERCOOLER_INVALID_REQUEST_CODE = 'WATERCOOLER_INVALID_REQUEST' as const;
export const WATERCOOLER_SIGNATURE_INVALID_CODE = 'WATERCOOLER_SIGNATURE_INVALID' as const;
export const WATERCOOLER_UNTRUSTED_SIGNER_CODE = 'WATERCOOLER_UNTRUSTED_SIGNER' as const;

export const WATERCOOLER_MAX_SUMMARY_CHARS = 280;
export const WATERCOOLER_MAX_TOKENS_PER_TURN = 400;
export const WATERCOOLER_DEFAULT_TOP_K = 5;
export const WATERCOOLER_MAX_TOP_K = 10;
export const WATERCOOLER_MAX_TAGS = 12;
export const WATERCOOLER_MAX_TAG_CHARS = 48;
export const WATERCOOLER_MAX_PAGE_SIZE = 200;
export const WATERCOOLER_MAX_QUERY_CHARS = 280;
export const WATERCOOLER_SIGNATURE_DOMAIN = 'agent-os/watercooler-insight-beacon/v1' as const;

/** Lobby, room and member identifiers (DIDs, agent ids, slugs). No control characters. */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/+=-]{0,255}$/;

export interface InsightBeaconSigner {
  scheme: 'ed25519';
  /** `ed25519:<first 32 hex chars of sha256(SPKI DER)>` — must match `publicKey`. */
  keyId: string;
  /** SPKI DER public key, base64url. */
  publicKey: string;
}

export interface InsightBeacon {
  beaconId: string;
  lobbyId: string;
  roomId: string;
  authorId: string;
  summary: string;
  tags: string[];
  informationalOnly: true;
  createdAt: string;
  signer: InsightBeaconSigner;
  /** Ed25519 signature (base64url) over {@link canonicalInsightBeaconBytes}. */
  signature: string;
}

export type UnsignedInsightBeacon = Omit<InsightBeacon, 'signature'>;

export type WatercoolerAction = 'read' | 'publish' | 'subscribe' | 'deliver';

export interface WatercoolerAclQuery {
  lobbyId: string;
  roomId: string;
  memberId: string;
  action: WatercoolerAction;
}

/** Authoritative live membership check. Throwing is treated as a denial (fail closed). */
export type WatercoolerAclResolver = (query: WatercoolerAclQuery) => boolean | Promise<boolean>;

export interface WatercoolerSubscription {
  lobbyId: string;
  roomId: string;
  memberId: string;
  onBeacon: (beacon: Readonly<InsightBeacon>) => void | Promise<void>;
  onRevoked?: (info: { lobbyId: string; roomId: string; reason: string }) => void;
}

export interface WatercoolerPublishResult {
  beacon: InsightBeacon;
  deliveredTo: string[];
  droppedRevoked: string[];
  failed: Array<{ memberId: string; reason: string }>;
}

export interface WatercoolerRecallResult {
  data: InsightBeacon[];
  total: number;
  usedTokens: number;
  maxTokens: number;
  limit: number;
  cached: boolean;
}

export interface WatercoolerPage {
  data: InsightBeacon[];
  total: number;
  page: number;
  page_size: number;
}

export class WatercoolerError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 403,
  ) {
    super(message);
    this.name = 'WatercoolerError';
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

function tupleKey(...parts: string[]): string {
  return JSON.stringify(parts);
}

function invalid(message: string): never {
  throw new WatercoolerError(WATERCOOLER_INVALID_REQUEST_CODE, message, 400);
}

function assertId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    invalid(`${field} must be a non-empty identifier (letters, digits, . _ : @ / + = -; max 256 chars).`);
  }
  return value;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function beaconTokenCost(b: Pick<InsightBeacon, 'summary' | 'tags'>): number {
  return estimateTokens(`${b.summary} ${b.tags.join(' ')}`);
}

/** Strict optional integer parse — `undefined` keeps the default; NaN / Infinity / fractions are rejected. */
export function parseWatercoolerInt(
  raw: unknown,
  field: string,
  bounds: { min: number; max: number; fallback: number; clampMax?: boolean },
): number {
  if (raw === undefined || raw === null || raw === '') return bounds.fallback;
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string' && /^-?\d{1,9}$/.test(raw.trim())) {
    n = Number(raw.trim());
  } else {
    invalid(`${field} must be an integer.`);
  }
  if (!Number.isFinite(n) || !Number.isInteger(n)) invalid(`${field} must be a finite integer.`);
  if (n < bounds.min) invalid(`${field} must be >= ${bounds.min}.`);
  if (n > bounds.max) {
    if (bounds.clampMax) return bounds.max;
    invalid(`${field} must be <= ${bounds.max}.`);
  }
  return n;
}

export function normalizeBeaconTags(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.every((t) => typeof t === 'string')) invalid('tags must be an array of strings.');
  const tags = [...new Set((raw as string[]).map((t) => t.trim().toLowerCase()).filter(Boolean))];
  if (tags.length > WATERCOOLER_MAX_TAGS) invalid(`At most ${WATERCOOLER_MAX_TAGS} tags are allowed.`);
  for (const t of tags) {
    if (t.length > WATERCOOLER_MAX_TAG_CHARS || !/^[a-z0-9][a-z0-9._:/-]*$/.test(t)) {
      invalid(`Each tag must be 1..${WATERCOOLER_MAX_TAG_CHARS} chars of a-z 0-9 . _ : / - (module/symbol/domain).`);
    }
  }
  return tags;
}

export function normalizeBeaconSummary(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new WatercoolerError(WATERCOOLER_INVALID_BEACON_CODE, 'summary must be a string.', 400);
  }
  const summary = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (!summary || [...summary].length > WATERCOOLER_MAX_SUMMARY_CHARS || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(summary)) {
    throw new WatercoolerError(
      WATERCOOLER_INVALID_BEACON_CODE,
      `Beacon summary must be 1..${WATERCOOLER_MAX_SUMMARY_CHARS} characters without control characters.`,
      400,
    );
  }
  return summary;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

/** A frozen, structurally independent copy of a beacon (safe to hand to untrusted code). */
export function cloneBeacon(b: InsightBeacon): InsightBeacon {
  return deepFreeze({
    beaconId: b.beaconId,
    lobbyId: b.lobbyId,
    roomId: b.roomId,
    authorId: b.authorId,
    summary: b.summary,
    tags: [...b.tags],
    informationalOnly: true as const,
    createdAt: b.createdAt,
    signer: { scheme: b.signer.scheme, keyId: b.signer.keyId, publicKey: b.signer.publicKey },
    signature: b.signature,
  });
}

// ── signing ─────────────────────────────────────────────────────────────────

/** Canonical signed bytes: a fixed-order JSON array covering every beacon field. */
export function canonicalInsightBeaconBytes(b: UnsignedInsightBeacon): Buffer {
  return Buffer.from(
    JSON.stringify([
      WATERCOOLER_SIGNATURE_DOMAIN,
      b.beaconId,
      b.lobbyId,
      b.roomId,
      b.authorId,
      b.summary,
      [...b.tags],
      b.informationalOnly,
      b.createdAt,
      b.signer.scheme,
      b.signer.keyId,
      b.signer.publicKey,
    ]),
    'utf8',
  );
}

export function watercoolerKeyIdForSpki(spkiDer: Buffer): string {
  return `ed25519:${createHash('sha256').update(spkiDer).digest('hex').slice(0, 32)}`;
}

/** Ed25519 node identity that signs beacons. The public half travels inside each beacon. */
export class WatercoolerSigner {
  readonly keyId: string;
  readonly publicKey: string;
  private constructor(private readonly privateKey: KeyObject) {
    const spki = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
    this.publicKey = spki.toString('base64url');
    this.keyId = watercoolerKeyIdForSpki(spki);
  }

  static generate(): WatercoolerSigner {
    return new WatercoolerSigner(generateKeyPairSync('ed25519').privateKey);
  }

  static fromPrivateKeyPem(pem: string): WatercoolerSigner {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Watercooler signing key must be an Ed25519 PKCS#8 key.');
    return new WatercoolerSigner(key);
  }

  /** Load a PKCS#8 PEM key from `file`, creating it (mode 0600) on first use. */
  static loadOrCreate(file: string): WatercoolerSigner {
    if (existsSync(file)) return WatercoolerSigner.fromPrivateKeyPem(readFileSync(file, 'utf8'));
    mkdirSync(dirname(file), { recursive: true });
    const { privateKey } = generateKeyPairSync('ed25519');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    try {
      writeFileSync(file, pem, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } catch (err) {
      // Another process created it first: use that key (never overwrite an existing key).
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return WatercoolerSigner.fromPrivateKeyPem(readFileSync(file, 'utf8'));
      throw err;
    }
    try {
      chmodSync(file, 0o600);
    } catch {
      // Windows: POSIX modes are advisory.
    }
    return new WatercoolerSigner(privateKey);
  }

  /**
   * Resolve the node signing key: `AGENT_OS_WATERCOOLER_SIGNING_KEY` (PEM) →
   * `AGENT_OS_WATERCOOLER_SIGNING_KEY_FILE` → `fallbackFile` → ephemeral (per process).
   */
  static fromEnv(env: NodeJS.ProcessEnv = process.env, fallbackFile?: string): { signer: WatercoolerSigner; source: 'env' | 'file' | 'ephemeral' } {
    const pem = env.AGENT_OS_WATERCOOLER_SIGNING_KEY?.trim();
    if (pem) return { signer: WatercoolerSigner.fromPrivateKeyPem(pem.replace(/\\n/g, '\n')), source: 'env' };
    const file = env.AGENT_OS_WATERCOOLER_SIGNING_KEY_FILE?.trim() || fallbackFile;
    if (file) return { signer: WatercoolerSigner.loadOrCreate(file), source: 'file' };
    return { signer: WatercoolerSigner.generate(), source: 'ephemeral' };
  }

  get descriptor(): InsightBeaconSigner {
    return { scheme: 'ed25519', keyId: this.keyId, publicKey: this.publicKey };
  }

  sign(unsigned: UnsignedInsightBeacon): string {
    if (unsigned.signer.keyId !== this.keyId || unsigned.signer.publicKey !== this.publicKey) {
      throw new Error('Beacon signer descriptor does not match this signing key.');
    }
    return cryptoSign(null, canonicalInsightBeaconBytes(unsigned), this.privateKey).toString('base64url');
  }
}

/** Parse comma/whitespace-separated trusted key ids (`AGENT_OS_WATERCOOLER_TRUSTED_KEYS`). */
export function parseWatercoolerTrustedKeyIds(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => /^ed25519:[0-9a-f]{32}$/.test(s));
}

export type BeaconVerification = { valid: true } | { valid: false; reason: string };

/**
 * Verify a beacon's structure and Ed25519 signature using the public key it carries. When
 * `trustedKeyIds` is given, the signer must also be in that set.
 */
export function verifyInsightBeacon(beacon: unknown, options: { trustedKeyIds?: ReadonlySet<string> | readonly string[] } = {}): BeaconVerification {
  if (!beacon || typeof beacon !== 'object' || Array.isArray(beacon)) return { valid: false, reason: 'NOT_AN_OBJECT' };
  const b = beacon as Record<string, unknown>;
  const allowed = new Set(['beaconId', 'lobbyId', 'roomId', 'authorId', 'summary', 'tags', 'informationalOnly', 'createdAt', 'signer', 'signature']);
  if (Object.keys(b).some((k) => !allowed.has(k))) return { valid: false, reason: 'UNKNOWN_FIELD' };
  if (typeof b.beaconId !== 'string' || !/^wb_[A-Za-z0-9]{8,64}$/.test(b.beaconId)) return { valid: false, reason: 'INVALID_BEACON_ID' };
  for (const f of ['lobbyId', 'roomId', 'authorId'] as const) {
    if (typeof b[f] !== 'string' || !ID_RE.test(b[f] as string)) return { valid: false, reason: `INVALID_${f.toUpperCase()}` };
  }
  if (b.informationalOnly !== true) return { valid: false, reason: 'NOT_INFORMATIONAL_ONLY' };
  if (typeof b.summary !== 'string' || !b.summary.trim() || [...b.summary].length > WATERCOOLER_MAX_SUMMARY_CHARS) {
    return { valid: false, reason: 'INVALID_SUMMARY' };
  }
  if (!Array.isArray(b.tags) || b.tags.length > WATERCOOLER_MAX_TAGS || !b.tags.every((t) => typeof t === 'string' && t.length <= WATERCOOLER_MAX_TAG_CHARS)) {
    return { valid: false, reason: 'INVALID_TAGS' };
  }
  if (typeof b.createdAt !== 'string' || !Number.isFinite(Date.parse(b.createdAt))) return { valid: false, reason: 'INVALID_CREATED_AT' };
  const signer = b.signer as Record<string, unknown> | undefined;
  if (!signer || typeof signer !== 'object' || signer.scheme !== 'ed25519' || typeof signer.keyId !== 'string' || typeof signer.publicKey !== 'string') {
    return { valid: false, reason: 'INVALID_SIGNER' };
  }
  if (typeof b.signature !== 'string') return { valid: false, reason: 'MISSING_SIGNATURE' };
  const sig = Buffer.from(b.signature, 'base64url');
  if (sig.length !== 64 || sig.toString('base64url') !== b.signature) return { valid: false, reason: 'INVALID_SIGNATURE_FORMAT' };
  let pub: KeyObject;
  let spki: Buffer;
  try {
    spki = Buffer.from(signer.publicKey, 'base64url');
    pub = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    if (pub.asymmetricKeyType !== 'ed25519') return { valid: false, reason: 'NOT_ED25519' };
  } catch {
    return { valid: false, reason: 'INVALID_PUBLIC_KEY' };
  }
  if (watercoolerKeyIdForSpki(spki) !== signer.keyId) return { valid: false, reason: 'KEY_ID_MISMATCH' };
  if (options.trustedKeyIds) {
    const trusted = options.trustedKeyIds instanceof Set ? options.trustedKeyIds : new Set(options.trustedKeyIds as readonly string[]);
    if (!trusted.has(signer.keyId)) return { valid: false, reason: 'UNTRUSTED_SIGNER' };
  }
  const ok = cryptoVerify(null, canonicalInsightBeaconBytes(b as unknown as UnsignedInsightBeacon), pub, sig);
  return ok ? { valid: true } : { valid: false, reason: 'INVALID_SIGNATURE' };
}

// ── persistence ─────────────────────────────────────────────────────────────

export interface WatercoolerPersistedState {
  version: 1;
  beacons: InsightBeacon[];
  grants: Array<{ lobbyId: string; roomId: string; memberId: string }>;
}

export interface WatercoolerPersistence {
  load(): WatercoolerPersistedState | null;
  save(state: WatercoolerPersistedState): void;
}

/** Atomic JSON file persistence (write to temp + rename). */
export class WatercoolerFileStore implements WatercoolerPersistence {
  constructor(private readonly file: string) {}

  load(): WatercoolerPersistedState | null {
    if (!existsSync(this.file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<WatercoolerPersistedState>;
      if (parsed?.version !== 1) return null;
      return {
        version: 1,
        beacons: Array.isArray(parsed.beacons) ? parsed.beacons : [],
        grants: Array.isArray(parsed.grants) ? parsed.grants : [],
      };
    } catch {
      return null;
    }
  }

  save(state: WatercoolerPersistedState): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

// ── bus ─────────────────────────────────────────────────────────────────────

interface SubscriptionRecord {
  readonly id: string;
  readonly sub: WatercoolerSubscription;
  readonly epochs: string;
  active: boolean;
}

interface CacheEntry {
  lobbyId: string;
  roomId: string;
  memberId: string;
  epochs: string;
  beaconIds: string[];
  usedTokens: number;
  expiresAt: number;
}

export interface WatercoolerBusOptions {
  signer?: WatercoolerSigner;
  /** Key ids (besides this node's own key) whose beacons may be ingested from remote machines. */
  trustedKeyIds?: readonly string[];
  /** Authoritative live membership; when absent, explicit grants are used. */
  aclResolver?: WatercoolerAclResolver;
  persistence?: WatercoolerPersistence;
  maxBeacons?: number;
  cacheMaxEntries?: number;
  cacheTtlMs?: number;
  /** Per-subscriber delivery timeout; a slow subscriber never blocks others. */
  deliveryTimeoutMs?: number;
  /** Test seam: runs after the subscription liveness pre-check and before the final ACL check. */
  beforeDeliverHook?: (beacon: Readonly<InsightBeacon>, memberId: string) => Promise<void> | void;
  now?: () => number;
}

export class WatercoolerBus {
  readonly signer: WatercoolerSigner;
  private readonly trustedKeyIds: Set<string>;
  private aclResolver?: WatercoolerAclResolver;
  private readonly persistence?: WatercoolerPersistence;
  private readonly maxBeacons: number;
  private readonly cacheMaxEntries: number;
  private readonly cacheTtlMs: number;
  private readonly deliveryTimeoutMs: number;
  private readonly beforeDeliverHook?: WatercoolerBusOptions['beforeDeliverHook'];
  private readonly now: () => number;

  /** lobbyId → roomId → Set<memberId> (explicit grants). */
  private readonly grants = new Map<string, Map<string, Set<string>>>();
  /** tuple(lobbyId, roomId) → newest-first frozen beacons. */
  private readonly rooms = new Map<string, InsightBeacon[]>();
  private readonly byId = new Map<string, InsightBeacon>();
  private readonly verified = new WeakSet<object>();
  /** tuple(lobbyId, roomId) → subscriptions. */
  private readonly subscriptions = new Map<string, Set<SubscriptionRecord>>();
  /** Revocation epochs: tuple(lobby,member) / tuple(lobby,room,member) / tuple(lobby,room). */
  private readonly epochs = new Map<string, number>();
  /** LRU recall cache: JSON tuple key → entry (Map insertion order = recency). */
  private readonly recallCache = new Map<string, CacheEntry>();
  readonly loadReport: { loaded: number; rejected: number } = { loaded: 0, rejected: 0 };

  constructor(options: WatercoolerBusOptions = {}) {
    this.signer = options.signer ?? WatercoolerSigner.generate();
    this.trustedKeyIds = new Set([this.signer.keyId, ...(options.trustedKeyIds ?? [])]);
    this.aclResolver = options.aclResolver;
    this.persistence = options.persistence;
    this.maxBeacons = Math.max(1, Math.floor(options.maxBeacons ?? 5_000));
    this.cacheMaxEntries = Math.max(1, Math.floor(options.cacheMaxEntries ?? 500));
    this.cacheTtlMs = Math.max(1, Math.floor(options.cacheTtlMs ?? 30_000));
    this.deliveryTimeoutMs = Math.max(1, Math.floor(options.deliveryTimeoutMs ?? 5_000));
    this.beforeDeliverHook = options.beforeDeliverHook;
    this.now = options.now ?? Date.now;
    this.restore();
  }

  /** Install / replace the authoritative membership resolver (e.g. the lobby member table). */
  setAclResolver(resolver: WatercoolerAclResolver | undefined): void {
    this.aclResolver = resolver;
    this.recallCache.clear();
  }

  get usesAclResolver(): boolean {
    return Boolean(this.aclResolver);
  }

  isTrustedKeyId(keyId: string): boolean {
    return this.trustedKeyIds.has(keyId);
  }

  verifyBeaconSignature(beacon: unknown): boolean {
    return verifyInsightBeacon(beacon, { trustedKeyIds: this.trustedKeyIds }).valid;
  }

  // ── membership ────────────────────────────────────────────────────────────

  grantMembership(lobbyId: string, roomId: string, memberId: string): void {
    assertId(lobbyId, 'lobbyId');
    assertId(roomId, 'roomId');
    assertId(memberId, 'memberId');
    let byRoom = this.grants.get(lobbyId);
    if (!byRoom) this.grants.set(lobbyId, (byRoom = new Map()));
    let set = byRoom.get(roomId);
    if (!set) byRoom.set(roomId, (set = new Set()));
    if (!set.has(memberId)) {
      set.add(memberId);
      this.persist();
    }
  }

  hasExplicitMembership(lobbyId: string, roomId: string, memberId: string): boolean {
    return this.grants.get(lobbyId)?.get(roomId)?.has(memberId) === true;
  }

  explicitMembers(lobbyId: string, roomId: string): string[] {
    return [...(this.grants.get(lobbyId)?.get(roomId) ?? [])];
  }

  /** Revoke one member from one room: drops grants, live subscriptions, in-flight deliveries and cache. */
  revokeMembership(lobbyId: string, roomId: string, memberId: string, reason = 'membership revoked'): void {
    const set = this.grants.get(lobbyId)?.get(roomId);
    if (set?.delete(memberId)) this.persist();
    this.bump(tupleKey('rm', lobbyId, roomId, memberId));
    this.dropSubscriptions((r) => r.sub.lobbyId === lobbyId && r.sub.roomId === roomId && r.sub.memberId === memberId, reason);
    this.invalidateCache((e) => e.lobbyId === lobbyId && e.roomId === roomId && e.memberId === memberId);
  }

  /** Kick: revoke a member from EVERY room of a lobby. */
  revokeMemberFromLobby(lobbyId: string, memberId: string, reason = 'removed from lobby'): void {
    let changed = false;
    for (const set of this.grants.get(lobbyId)?.values() ?? []) changed = set.delete(memberId) || changed;
    if (changed) this.persist();
    this.bump(tupleKey('lm', lobbyId, memberId));
    this.dropSubscriptions((r) => r.sub.lobbyId === lobbyId && r.sub.memberId === memberId, reason);
    this.invalidateCache((e) => e.lobbyId === lobbyId && e.memberId === memberId);
  }

  /** Room deleted / closed: every subscription and cached recall for it ends. */
  revokeRoom(lobbyId: string, roomId: string, reason = 'room closed'): void {
    if (this.grants.get(lobbyId)?.delete(roomId)) this.persist();
    this.bump(tupleKey('r', lobbyId, roomId));
    this.dropSubscriptions((r) => r.sub.lobbyId === lobbyId && r.sub.roomId === roomId, reason);
    this.invalidateCache((e) => e.lobbyId === lobbyId && e.roomId === roomId);
  }

  /** Lobby deleted: drop everything scoped to it. */
  revokeLobby(lobbyId: string, reason = 'lobby closed'): void {
    for (const key of [...this.rooms.keys()]) {
      const [l, r] = JSON.parse(key) as [string, string];
      if (l === lobbyId) this.revokeRoom(lobbyId, r, reason);
    }
    if (this.grants.delete(lobbyId)) this.persist();
    this.dropSubscriptions((r) => r.sub.lobbyId === lobbyId, reason);
    this.invalidateCache((e) => e.lobbyId === lobbyId);
  }

  /**
   * Room ACL / role change: invalidate cached access and re-authorize every live subscription in
   * the lobby (optionally one room). Subscriptions that no longer pass are revoked immediately.
   */
  async reevaluate(lobbyId: string, roomId?: string): Promise<{ revoked: Array<{ roomId: string; memberId: string }> }> {
    this.invalidateCache((e) => e.lobbyId === lobbyId && (!roomId || e.roomId === roomId));
    const revoked: Array<{ roomId: string; memberId: string }> = [];
    const records: SubscriptionRecord[] = [];
    for (const set of this.subscriptions.values()) {
      for (const rec of set) if (rec.sub.lobbyId === lobbyId && (!roomId || rec.sub.roomId === roomId)) records.push(rec);
    }
    const seen = new Set<string>();
    for (const rec of records) {
      const key = tupleKey(rec.sub.roomId, rec.sub.memberId);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!(await this.authorize({ lobbyId, roomId: rec.sub.roomId, memberId: rec.sub.memberId, action: 'subscribe' }))) {
        this.revokeMembership(lobbyId, rec.sub.roomId, rec.sub.memberId, 'room ACL changed');
        revoked.push({ roomId: rec.sub.roomId, memberId: rec.sub.memberId });
      }
    }
    return { revoked };
  }

  /** Live authorization (resolver when configured, explicit grants otherwise). Fails closed. */
  async authorize(query: WatercoolerAclQuery): Promise<boolean> {
    if (!this.aclResolver) return this.hasExplicitMembership(query.lobbyId, query.roomId, query.memberId);
    try {
      return (await this.aclResolver(query)) === true;
    } catch {
      return false;
    }
  }

  private async assertAuthorized(query: WatercoolerAclQuery): Promise<void> {
    if (!(await this.authorize(query))) {
      throw new WatercoolerError(
        WATERCOOLER_ACL_ISOLATED_CODE,
        `Member is not authorized to ${query.action} in this Watercooler room.`,
        403,
      );
    }
  }

  // ── subscriptions ────────────────────────────────────────────────────────

  /** Subscribe (or reconnect): always re-authorizes against live membership. */
  async subscribe(sub: WatercoolerSubscription): Promise<() => void> {
    assertId(sub.lobbyId, 'lobbyId');
    assertId(sub.roomId, 'roomId');
    assertId(sub.memberId, 'memberId');
    if (typeof sub.onBeacon !== 'function') invalid('onBeacon must be a function.');
    const epochs = this.epochSnapshot(sub.lobbyId, sub.roomId, sub.memberId);
    await this.assertAuthorized({ lobbyId: sub.lobbyId, roomId: sub.roomId, memberId: sub.memberId, action: 'subscribe' });
    // A revoke that raced the async authorization invalidates this attempt.
    if (epochs !== this.epochSnapshot(sub.lobbyId, sub.roomId, sub.memberId)) {
      throw new WatercoolerError(WATERCOOLER_ACL_ISOLATED_CODE, 'Membership changed while subscribing; reconnect.', 403);
    }
    const rec: SubscriptionRecord = { id: randomUUID(), sub: { ...sub }, epochs, active: true };
    const key = tupleKey(sub.lobbyId, sub.roomId);
    let set = this.subscriptions.get(key);
    if (!set) this.subscriptions.set(key, (set = new Set()));
    set.add(rec);
    return () => {
      rec.active = false;
      const s = this.subscriptions.get(key);
      s?.delete(rec);
      if (s && s.size === 0) this.subscriptions.delete(key);
    };
  }

  /** Reconnect after a drop — identical to {@link subscribe}: full live re-authorization. */
  reconnect(sub: WatercoolerSubscription): Promise<() => void> {
    return this.subscribe(sub);
  }

  subscriptionCount(lobbyId: string, roomId: string): number {
    return this.subscriptions.get(tupleKey(lobbyId, roomId))?.size ?? 0;
  }

  private isLive(rec: SubscriptionRecord): boolean {
    return rec.active && rec.epochs === this.epochSnapshot(rec.sub.lobbyId, rec.sub.roomId, rec.sub.memberId);
  }

  private dropSubscriptions(match: (rec: SubscriptionRecord) => boolean, reason: string): void {
    for (const [key, set] of [...this.subscriptions]) {
      for (const rec of [...set]) {
        if (!match(rec)) continue;
        rec.active = false;
        set.delete(rec);
        try {
          rec.sub.onRevoked?.({ lobbyId: rec.sub.lobbyId, roomId: rec.sub.roomId, reason });
        } catch {
          // best-effort notification; never blocks revocation
        }
      }
      if (set.size === 0) this.subscriptions.delete(key);
    }
  }

  // ── publish / ingest ─────────────────────────────────────────────────────

  /** Publish a locally authored beacon (author must be a current member with publish rights). */
  async publishBeacon(input: {
    lobbyId: string;
    roomId: string;
    authorId: string;
    summary: unknown;
    tags: unknown;
  }): Promise<WatercoolerPublishResult> {
    const lobbyId = assertId(input.lobbyId, 'lobbyId');
    const roomId = assertId(input.roomId, 'roomId');
    const authorId = assertId(input.authorId, 'authorId');
    const summary = normalizeBeaconSummary(input.summary);
    const tags = normalizeBeaconTags(input.tags);
    await this.assertAuthorized({ lobbyId, roomId, memberId: authorId, action: 'publish' });
    const unsigned: UnsignedInsightBeacon = {
      beaconId: `wb_${randomUUID().replace(/-/g, '')}`,
      lobbyId,
      roomId,
      authorId,
      summary,
      tags,
      informationalOnly: true,
      createdAt: new Date(this.now()).toISOString(),
      signer: this.signer.descriptor,
    };
    const beacon = deepFreeze({ ...unsigned, signature: this.signer.sign(unsigned) }) as InsightBeacon;
    this.verified.add(beacon);
    this.store(beacon);
    return this.fanOut(beacon);
  }

  /**
   * Ingest a beacon signed on another machine. The signature must verify, the signer must be
   * trusted, and the author must currently be authorized to publish in the target room.
   */
  async ingestBeacon(raw: unknown): Promise<WatercoolerPublishResult & { duplicate: boolean }> {
    const check = verifyInsightBeacon(raw);
    if (!check.valid) {
      throw new WatercoolerError(WATERCOOLER_SIGNATURE_INVALID_CODE, `Beacon rejected: ${check.reason}.`, 400);
    }
    const candidate = raw as InsightBeacon;
    if (!this.trustedKeyIds.has(candidate.signer.keyId)) {
      throw new WatercoolerError(WATERCOOLER_UNTRUSTED_SIGNER_CODE, 'Beacon signer is not trusted by this node.', 403);
    }
    const beacon = cloneBeacon(candidate);
    this.verified.add(beacon);
    await this.assertAuthorized({ lobbyId: beacon.lobbyId, roomId: beacon.roomId, memberId: beacon.authorId, action: 'publish' });
    if (this.byId.has(beacon.beaconId)) {
      return { beacon: cloneBeacon(this.byId.get(beacon.beaconId)!), deliveredTo: [], droppedRevoked: [], failed: [], duplicate: true };
    }
    this.store(beacon);
    return { ...(await this.fanOut(beacon)), duplicate: false };
  }

  private store(beacon: InsightBeacon): void {
    const key = tupleKey(beacon.lobbyId, beacon.roomId);
    let list = this.rooms.get(key);
    if (!list) this.rooms.set(key, (list = []));
    list.unshift(beacon);
    this.byId.set(beacon.beaconId, beacon);
    this.evictOverflow();
    this.invalidateCache((e) => e.lobbyId === beacon.lobbyId && e.roomId === beacon.roomId);
    this.persist();
  }

  private evictOverflow(): void {
    let excess = this.byId.size - this.maxBeacons;
    if (excess <= 0) return;
    const all = [...this.byId.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    for (const old of all) {
      if (excess-- <= 0) break;
      this.byId.delete(old.beaconId);
      const key = tupleKey(old.lobbyId, old.roomId);
      const list = this.rooms.get(key);
      if (list) {
        const idx = list.indexOf(old);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) this.rooms.delete(key);
      }
    }
  }

  private async fanOut(beacon: InsightBeacon): Promise<WatercoolerPublishResult> {
    const records = [...(this.subscriptions.get(tupleKey(beacon.lobbyId, beacon.roomId)) ?? [])];
    const deliveredTo: string[] = [];
    const droppedRevoked: string[] = [];
    const failed: Array<{ memberId: string; reason: string }> = [];
    const outcomes = await Promise.allSettled(records.map((rec) => this.deliverOne(rec, beacon)));
    outcomes.forEach((o, i) => {
      const memberId = records[i].sub.memberId;
      if (o.status === 'fulfilled') {
        if (o.value === 'delivered') deliveredTo.push(memberId);
        else droppedRevoked.push(memberId);
      } else {
        failed.push({ memberId, reason: o.reason instanceof Error ? o.reason.message : String(o.reason) });
      }
    });
    return { beacon: cloneBeacon(beacon), deliveredTo, droppedRevoked, failed };
  }

  private async deliverOne(rec: SubscriptionRecord, beacon: InsightBeacon): Promise<'delivered' | 'dropped'> {
    if (!this.isLive(rec)) return 'dropped';
    if (this.beforeDeliverHook) await this.beforeDeliverHook(beacon, rec.sub.memberId);
    if (!this.isLive(rec)) return 'dropped';
    const allowed = await this.authorize({
      lobbyId: rec.sub.lobbyId,
      roomId: rec.sub.roomId,
      memberId: rec.sub.memberId,
      action: 'deliver',
    });
    // Final in-flight check: liveness, revocation epochs and integrity — synchronously, right
    // before the callback runs (no await in between).
    if (!allowed) {
      if (this.isLive(rec)) this.revokeMembership(rec.sub.lobbyId, rec.sub.roomId, rec.sub.memberId, 'membership no longer active');
      return 'dropped';
    }
    if (!this.isLive(rec) || !this.isIntact(beacon)) return 'dropped';
    const copy = cloneBeacon(beacon);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => rec.sub.onBeacon(copy)),
        new Promise<never>((_, reject) => {
          // Not unref'd: the publisher awaits this race; it is always cleared in `finally`.
          timer = setTimeout(() => reject(new Error(`subscriber timed out after ${this.deliveryTimeoutMs}ms`)), this.deliveryTimeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return 'delivered';
  }

  private isIntact(beacon: InsightBeacon): boolean {
    if (this.verified.has(beacon) && Object.isFrozen(beacon)) return true;
    const ok = verifyInsightBeacon(beacon, { trustedKeyIds: this.trustedKeyIds }).valid;
    if (ok) this.verified.add(beacon);
    return ok;
  }

  // ── recall / listing ─────────────────────────────────────────────────────

  /**
   * Budget-capped hybrid top-K recall (`<= 400 tokens/turn`, `<= 10` beacons). Live membership is
   * checked on every call, before the cache is consulted.
   */
  async recallBeacons(input: {
    lobbyId: string;
    roomId: string;
    memberId: string;
    query?: unknown;
    maxTokens?: unknown;
    limit?: unknown;
  }): Promise<WatercoolerRecallResult> {
    const lobbyId = assertId(input.lobbyId, 'lobbyId');
    const roomId = assertId(input.roomId, 'roomId');
    const memberId = assertId(input.memberId, 'memberId');
    if (input.query !== undefined && typeof input.query !== 'string') invalid('query must be a string.');
    const query = ((input.query as string | undefined) ?? '').trim().slice(0, WATERCOOLER_MAX_QUERY_CHARS);
    const maxTokens = parseWatercoolerInt(input.maxTokens, 'maxTokens', {
      min: 1,
      max: WATERCOOLER_MAX_TOKENS_PER_TURN,
      fallback: WATERCOOLER_MAX_TOKENS_PER_TURN,
      clampMax: true,
    });
    const limit = parseWatercoolerInt(input.limit, 'limit', {
      min: 1,
      max: WATERCOOLER_MAX_TOP_K,
      fallback: WATERCOOLER_DEFAULT_TOP_K,
      clampMax: true,
    });
    const epochs = this.epochSnapshot(lobbyId, roomId, memberId);
    await this.assertAuthorized({ lobbyId, roomId, memberId, action: 'read' });
    if (epochs !== this.epochSnapshot(lobbyId, roomId, memberId)) {
      throw new WatercoolerError(WATERCOOLER_ACL_ISOLATED_CODE, 'Membership changed during recall.', 403);
    }

    const cacheKey = tupleKey(lobbyId, roomId, memberId, query.toLowerCase(), String(maxTokens), String(limit));
    const hit = this.recallCache.get(cacheKey);
    if (hit && hit.expiresAt > this.now() && hit.epochs === epochs) {
      // LRU touch + re-filter cached rows against live state.
      this.recallCache.delete(cacheKey);
      this.recallCache.set(cacheKey, hit);
      const rows = hit.beaconIds
        .map((id) => this.byId.get(id))
        .filter((b): b is InsightBeacon => Boolean(b) && b!.lobbyId === lobbyId && b!.roomId === roomId && this.isIntact(b!));
      const data = rows.map(cloneBeacon);
      return { data, total: data.length, usedTokens: data.reduce((n, b) => n + beaconTokenCost(b), 0), maxTokens, limit, cached: true };
    }
    if (hit) this.recallCache.delete(cacheKey);

    const pool = (this.rooms.get(tupleKey(lobbyId, roomId)) ?? []).filter((b) => this.isIntact(b));
    const ranked = rankByHybridRelevance(
      pool.map((b) => ({ item: b, text: `${b.summary} ${b.tags.join(' ')}`, timestamp: b.createdAt })),
      query,
      { now: new Date(this.now()) },
    );
    const out: InsightBeacon[] = [];
    let usedTokens = 0;
    for (const { item } of ranked) {
      if (out.length >= limit) break;
      const cost = beaconTokenCost(item);
      if (usedTokens + cost > maxTokens) continue;
      usedTokens += cost;
      out.push(item);
    }
    this.recallCache.set(cacheKey, {
      lobbyId,
      roomId,
      memberId,
      epochs,
      beaconIds: out.map((b) => b.beaconId),
      usedTokens,
      expiresAt: this.now() + this.cacheTtlMs,
    });
    while (this.recallCache.size > this.cacheMaxEntries) {
      const oldest = this.recallCache.keys().next().value;
      if (oldest === undefined) break;
      this.recallCache.delete(oldest);
    }
    const data = out.map(cloneBeacon);
    return { data, total: data.length, usedTokens, maxTokens, limit, cached: false };
  }

  get recallCacheSize(): number {
    return this.recallCache.size;
  }

  /** R-23 paginated, newest-first listing of one room (live membership required). */
  async listBeacons(input: { lobbyId: string; roomId: string; memberId: string; page?: unknown; pageSize?: unknown }): Promise<WatercoolerPage> {
    const lobbyId = assertId(input.lobbyId, 'lobbyId');
    const roomId = assertId(input.roomId, 'roomId');
    const memberId = assertId(input.memberId, 'memberId');
    const page = parseWatercoolerInt(input.page, 'page', { min: 1, max: 1_000_000, fallback: 1 });
    const pageSize = parseWatercoolerInt(input.pageSize, 'page_size', { min: 1, max: WATERCOOLER_MAX_PAGE_SIZE, fallback: 20 });
    await this.assertAuthorized({ lobbyId, roomId, memberId, action: 'read' });
    const visible = (this.rooms.get(tupleKey(lobbyId, roomId)) ?? []).filter((b) => this.isIntact(b));
    const start = (page - 1) * pageSize;
    return { data: visible.slice(start, start + pageSize).map(cloneBeacon), total: visible.length, page, page_size: pageSize };
  }

  /** Room ids of a lobby that currently hold beacons or explicit grants (for room pickers). */
  knownRooms(lobbyId: string): string[] {
    const out = new Set<string>(this.grants.get(lobbyId)?.keys() ?? []);
    for (const key of this.rooms.keys()) {
      const [l, r] = JSON.parse(key) as [string, string];
      if (l === lobbyId) out.add(r);
    }
    return [...out];
  }

  // ── internals ────────────────────────────────────────────────────────────

  private bump(key: string): void {
    this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1);
  }

  private epochSnapshot(lobbyId: string, roomId: string, memberId: string): string {
    return [
      this.epochs.get(tupleKey('lm', lobbyId, memberId)) ?? 0,
      this.epochs.get(tupleKey('rm', lobbyId, roomId, memberId)) ?? 0,
      this.epochs.get(tupleKey('r', lobbyId, roomId)) ?? 0,
    ].join('.');
  }

  private invalidateCache(match: (entry: CacheEntry) => boolean): void {
    for (const [key, entry] of [...this.recallCache]) if (match(entry)) this.recallCache.delete(key);
  }

  private persist(): void {
    if (!this.persistence) return;
    const grants: WatercoolerPersistedState['grants'] = [];
    for (const [lobbyId, byRoom] of this.grants) {
      for (const [roomId, set] of byRoom) for (const memberId of set) grants.push({ lobbyId, roomId, memberId });
    }
    const beacons = [...this.byId.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    this.persistence.save({ version: 1, beacons, grants });
  }

  private restore(): void {
    const state = this.persistence?.load();
    if (!state) return;
    for (const g of state.grants) {
      if (g && ID_RE.test(String(g.lobbyId)) && ID_RE.test(String(g.roomId)) && ID_RE.test(String(g.memberId))) {
        let byRoom = this.grants.get(g.lobbyId);
        if (!byRoom) this.grants.set(g.lobbyId, (byRoom = new Map()));
        let set = byRoom.get(g.roomId);
        if (!set) byRoom.set(g.roomId, (set = new Set()));
        set.add(g.memberId);
      }
    }
    // Oldest first so `unshift` leaves rooms newest-first. Tampered / untrusted rows are dropped.
    const rows = [...state.beacons].sort((a, b) => Date.parse(String(a?.createdAt)) - Date.parse(String(b?.createdAt)));
    for (const raw of rows) {
      if (!verifyInsightBeacon(raw, { trustedKeyIds: this.trustedKeyIds }).valid || this.byId.has((raw as InsightBeacon).beaconId)) {
        this.loadReport.rejected += 1;
        continue;
      }
      const beacon = cloneBeacon(raw);
      this.verified.add(beacon);
      const key = tupleKey(beacon.lobbyId, beacon.roomId);
      let list = this.rooms.get(key);
      if (!list) this.rooms.set(key, (list = []));
      list.unshift(beacon);
      this.byId.set(beacon.beaconId, beacon);
      this.loadReport.loaded += 1;
    }
    this.evictOverflow();
  }
}
