// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live Hosted Signed Marketplace Registry Routes (`@agent-os/lobby-server` — Phase 19 / AO-19D).
 *
 * Endpoints:
 *   - `POST /api/v1/marketplace/publish`          — requires verified Concordium `did:ccd:` publisher
 *                                                    (`403 PUBLISHER_IDENTITY_REQUIRED`), verifies
 *                                                    `agent-os-package/v1` signature, SHA-256 digest,
 *                                                    revocation status & static safety analysis.
 *   - `GET  /api/v1/marketplace/search`           — open search ranked by proof-backed trustScore.
 *   - `GET  /api/v1/marketplace/packages/:slug`   — open package manifest + artifact + reputation.
 *   - `GET  /api/v1/marketplace/revocations`      — open signed revocation list (`PublisherRevocationList`).
 *   - `POST /api/v1/marketplace/reputation`       — attach proof-backed reputation proof (`DecisionReceipt` + `VerificationVerdict`).
 *
 * Node 20 compatible (in-memory store; zero eager `node:sqlite` dependency).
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
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { IncomingMessage } from 'node:http';
import {
  doesClaimedDidMatchPrincipal,
  requireVerifiedSellerPrincipal,
} from '../auth/platform-admin.js';
import type { PublisherModerationPolicy } from '@agent-os-protocol/concordium-commerce';
import type { PublisherModerationStore } from '../moderation/publisher-moderation-store.js';
import {
  canonicalDecisionJson,
  computeProofBackedReputation,
  verifyMarketplacePackageWithRevocation,
  type MarketplacePackageKind,
  type ProofBackedReputationSummary,
  type PublisherRevocationList,
  type SignedMarketplaceManifest,
  type VerifiedReputationProof,
} from '@agent-os-protocol/protocol-core';

export const PUBLISHER_IDENTITY_REQUIRED_CODE = 'PUBLISHER_IDENTITY_REQUIRED' as const;

const CONCORDIUM_DID_RE = /^did:ccd:(mainnet|testnet):[a-zA-Z0-9._:-]{6,}$/;

export function isVerifiedConcordiumDidFormat(did: string | undefined | null): boolean {
  if (!did) return false;
  return CONCORDIUM_DID_RE.test(did.trim());
}

export interface PublisherIdentityCheckInput {
  publisherDid: string;
  identityAttestation?: Record<string, unknown>;
}

export type VerifyPublisherIdentityFn = (
  input: PublisherIdentityCheckInput,
) => Promise<boolean> | boolean;

export interface HostedMarketplaceListing {
  /** Durable per-incarnation UUID allocated on create (prevents unpublish+recreate inheriting prior approval). */
  listingId: string;
  slug: string;
  revision: number;
  manifest: SignedMarketplaceManifest;
  artifactContent: string;
  publishedAt: string;
  updatedAt: string;
  publisherDid: string;
  safetyScore: number;
  reputation: ProofBackedReputationSummary;
}

/** Deterministic SHA-256 digest of a hosted marketplace package listing's reviewed identity & manifest terms. */
export function computeMarketplacePackageTermsDigest(listing: Pick<HostedMarketplaceListing, 'listingId' | 'slug' | 'revision' | 'publisherDid' | 'manifest'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        listingId: listing.listingId,
        slug: listing.slug,
        revision: listing.revision,
        publisherDid: listing.publisherDid,
        packageId: listing.manifest.packageId,
        kind: listing.manifest.kind,
        version: listing.manifest.version,
        title: listing.manifest.title,
        description: listing.manifest.description,
        artifactSha256: listing.manifest.artifactSha256,
      }),
      'utf8',
    )
    .digest('hex');
}

export interface SignedRevocationListEnvelope {
  revocationList: PublisherRevocationList;
  signature: string;
  signerPublicKeyPem: string;
  signedAt: string;
}

export interface LiveMarketplaceRegistryOptions {
  /** Optional custom verifier for Concordium `did:ccd:` publisher identities. */
  verifyPublisherIdentity?: VerifyPublisherIdentityFn;
  /** Optional Ed25519 keypair used to sign `/api/v1/marketplace/revocations`. */
  revocationSignerPrivateKeyPem?: string;
  revocationSignerPublicKeyPem?: string;
  /** Minimum static safety score required for publishing (default 70). */
  minSafetyScore?: number;
  /** Optional durable publisher moderation policy (reversibly hides suspended publishers without revoking keys). */
  moderationPolicy?: PublisherModerationPolicy;
  /** Optional durable JSON snapshot path so listings, listingIds, and slugGenerations persist across workers & restarts. */
  persistPath?: string;
}

interface PersistedMarketplaceRegistrySnapshot {
  schema: 'agent-os-marketplace-registry/v1';
  storeId?: string;
  listings: HostedMarketplaceListing[];
  slugGenerations: Record<string, number>;
  /** Active proofs scoped strictly by durable listingId (never reused across replacements!). */
  proofsByListingId?: Record<string, VerifiedReputationProof[]>;
  /** Archived historical proofs for deleted/superseded listings (retained separately, never inherited). */
  archivedProofsByListingId?: Record<string, VerifiedReputationProof[]>;
  /** Legacy compatibility map (never used to inherit proofs onto new listings). */
  proofsBySlug?: Record<string, VerifiedReputationProof[]>;
  revokedPublisherDids: string[];
  revokedArtifactSha256s: string[];
  activePublisherKeys: Record<string, string>;
  revocationsUpdatedAt: string;
}

interface RegistryInitSentinel {
  schemaVersion: 1;
  storeId: string;
  initializedAt: string;
}

interface SqliteLockDbLike {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): Record<string, unknown> | undefined;
  };
  close(): void;
}

const requireNodeModule = createRequire(import.meta.url);

function openKernelLockSqlite(dbPath: string, busyTimeoutMs: number): SqliteLockDbLike | null {
  try {
    const mod = requireNodeModule('node:sqlite') as { DatabaseSync: new (p: string) => SqliteLockDbLike };
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new mod.DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = ${Math.max(100, Math.min(30_000, Math.floor(busyTimeoutMs)))};
      CREATE TABLE IF NOT EXISTS registry_lock_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        store_id TEXT NOT NULL,
        commit_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
    `);
    return db;
  } catch (err: any) {
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    if (
      code === 'ERR_UNKNOWN_BUILTIN_MODULE' ||
      code === 'MODULE_NOT_FOUND' ||
      msg.includes('No such built-in module: node:sqlite')
    ) {
      return null;
    }
    throw err;
  }
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

export function verifySignedRevocationList(envelope: SignedRevocationListEnvelope): boolean {
  try {
    const payload = Buffer.from(
      `agent-os-revocations-v1:${canonicalDecisionJson(envelope.revocationList)}`,
      'utf8',
    );
    const pubKey = createPublicKey(envelope.signerPublicKeyPem);
    const sig = Buffer.from(envelope.signature, 'base64url');
    return cryptoVerify(null, payload, pubKey, sig);
  } catch {
    return false;
  }
}

export class LiveMarketplaceRegistry {
  private readonly listings = new Map<string, HostedMarketplaceListing>();
  /** Monotonic high-water revision per slug so unpublish + recreate NEVER reuses a previously approved revision. */
  private readonly slugGenerations = new Map<string, number>();
  /** Active reputation proofs strictly scoped by durable `listingId` (never by slug alone). */
  private readonly proofsByListingId = new Map<string, VerifiedReputationProof[]>();
  /** Historical reputation proofs retained separately for deleted/superseded listings. */
  private readonly archivedProofsByListingId = new Map<string, VerifiedReputationProof[]>();
  private readonly revokedPublisherDids = new Set<string>();
  private readonly revokedArtifactSha256s = new Set<string>();
  private readonly activePublisherKeys = new Map<string, string>();
  private readonly verifyPublisherIdentity?: VerifyPublisherIdentityFn;
  private readonly minSafetyScore: number;
  private readonly revocationPrivateKey: KeyObject;
  private readonly revocationPublicKeyPem: string;
  private revocationsUpdatedAt: string = new Date().toISOString();
  private moderationPolicy: PublisherModerationPolicy | null = null;
  private readonly persistPath?: string;
  private readonly sentinelPath?: string;
  private readonly lockDbPath?: string;
  private lockDb: SqliteLockDbLike | null = null;
  private lockDepth = 0;
  private storeId: string | null = null;

  constructor(options: LiveMarketplaceRegistryOptions = {}) {
    this.verifyPublisherIdentity = options.verifyPublisherIdentity;
    this.minSafetyScore = options.minSafetyScore ?? 70;
    this.moderationPolicy = options.moderationPolicy ?? null;
    this.persistPath = options.persistPath?.trim() || undefined;
    this.sentinelPath = this.persistPath ? `${this.persistPath}.initialized` : undefined;
    this.lockDbPath = this.persistPath ? `${this.persistPath}.lock.sqlite` : undefined;
    if (options.revocationSignerPrivateKeyPem) {
      this.revocationPrivateKey = createPrivateKey(options.revocationSignerPrivateKeyPem);
      const pub = options.revocationSignerPublicKeyPem
        ? createPublicKey(options.revocationSignerPublicKeyPem)
        : createPublicKey(this.revocationPrivateKey);
      this.revocationPublicKeyPem = pub.export({ type: 'spki', format: 'pem' }).toString();
    } else {
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      this.revocationPrivateKey = privateKey;
      this.revocationPublicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    }
    if (this.persistPath && (existsSync(this.persistPath) || (this.sentinelPath && existsSync(this.sentinelPath)))) {
      try {
        this.syncFromDisk({ strict: true });
      } catch {
        // Preserve damaged/missing state on disk; subsequent reads/writes fail closed via strict syncFromDisk().
      }
    }
  }

  close(): void {
    if (this.lockDb) {
      try {
        this.lockDb.close();
      } catch {
        // ignore
      }
      this.lockDb = null;
    }
  }

  private ensureLockDb(): SqliteLockDbLike {
    if (!this.lockDbPath) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Registry persistence path not configured.');
    }
    if (!this.lockDb) {
      const opened = openKernelLockSqlite(this.lockDbPath, 1_500);
      if (!opened) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Kernel SQLite locking is unavailable in this runtime.');
      }
      this.lockDb = opened;
    }
    return this.lockDb;
  }

  /**
   * Acquires a kernel-enforced SQLite `BEGIN IMMEDIATE` write lock on `${persistPath}.lock.sqlite`.
   * Unlike age-based `.lock` files, the OS kernel holds lock ownership for the ENTIRE lifetime of
   * a live writer (even across arbitrarily long pauses) and releases it immediately upon process exit.
   */
  private withKernelLock<T>(fn: () => T): T {
    if (!this.persistPath) return fn();
    const isOuter = this.lockDepth === 0;
    const db = isOuter ? this.ensureLockDb() : this.lockDb!;
    if (isOuter) {
      try {
        db.exec('BEGIN IMMEDIATE');
      } catch {
        this.close();
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry is busy or locked; retry shortly.');
      }
    }
    this.lockDepth += 1;
    try {
      const res = fn();
      if (isOuter) {
        db.exec('COMMIT');
      }
      return res;
    } catch (err) {
      if (isOuter) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore rollback error
        }
      }
      throw err;
    } finally {
      this.lockDepth -= 1;
      if (isOuter) {
        this.close();
      }
    }
  }

  private readValidatedSentinel(): RegistryInitSentinel | null {
    if (!this.sentinelPath || !existsSync(this.sentinelPath)) return null;
    let raw: string;
    try {
      raw = readFileSync(this.sentinelPath, 'utf8').trim();
    } catch {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Registry initialization sentinel is unreadable.');
    }
    if (!raw) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Registry initialization sentinel is empty.');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Registry initialization sentinel is corrupted.');
    }
    if (
      !isPlainRecord(parsed) ||
      parsed.schemaVersion !== 1 ||
      typeof parsed.storeId !== 'string' ||
      !parsed.storeId.trim() ||
      typeof parsed.initializedAt !== 'string' ||
      !parsed.initializedAt.trim()
    ) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Registry initialization sentinel is malformed.');
    }
    return {
      schemaVersion: 1,
      storeId: parsed.storeId.trim(),
      initializedAt: parsed.initializedAt.trim(),
    };
  }

  private writeSentinelAtomic(sentinel: RegistryInitSentinel): void {
    if (!this.sentinelPath) return;
    mkdirSync(dirname(this.sentinelPath), { recursive: true });
    const tmp = `${this.sentinelPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(sentinel, null, 2), 'utf8');
    let renamed = false;
    for (let i = 0; i < 5; i += 1) {
      try {
        renameSync(tmp, this.sentinelPath);
        renamed = true;
        break;
      } catch {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    if (!renamed) {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore
      }
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Atomic registry sentinel commit failed.');
    }
  }

  /**
   * Strictly validates the ENTIRE persisted snapshot (including durable initialization sentinel,
   * schema version, storeId match, revocations arrays, generations, listings, and proofs) into
   * temporary local collections BEFORE replacing any live in-memory state.
   * Any missing-after-init, truncated, or malformed snapshot throws `MARKETPLACE_REGISTRY_UNAVAILABLE`
   * without leaking filesystem paths and NEVER overwrites disk evidence.
   */
  syncFromDisk(_opts?: { strict?: boolean }): void {
    if (!this.persistPath) return;
    const sentinel = this.readValidatedSentinel();
    const fileExists = existsSync(this.persistPath);
    if (!fileExists) {
      if (sentinel || this.storeId) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Initialized marketplace package registry snapshot is missing.');
      }
      return;
    }
    let raw: string;
    try {
      raw = readFileSync(this.persistPath, 'utf8').trim();
    } catch {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storage is unreadable.');
    }
    if (!raw) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted marketplace package registry snapshot is empty.');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted marketplace package registry snapshot is corrupted.');
    }
    if (!isPlainRecord(parsed)) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted marketplace package registry snapshot is malformed.');
    }
    if (parsed.schema !== 'agent-os-marketplace-registry/v1') {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Unsupported marketplace package registry snapshot schema.');
    }
    const snapStoreId = typeof parsed.storeId === 'string' && parsed.storeId.trim() ? parsed.storeId.trim() : null;
    if (sentinel && snapStoreId && snapStoreId !== sentinel.storeId) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storeId does not match initialization sentinel.');
    }
    if (!Array.isArray(parsed.listings)) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted listings collection is invalid.');
    }
    if (!isPlainRecord(parsed.slugGenerations)) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted slugGenerations collection is invalid.');
    }
    if (!Array.isArray(parsed.revokedPublisherDids)) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted revokedPublisherDids collection is invalid.');
    }
    if (!Array.isArray(parsed.revokedArtifactSha256s)) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted revokedArtifactSha256s collection is invalid.');
    }
    if (!isPlainRecord(parsed.activePublisherKeys)) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted activePublisherKeys collection is invalid.');
    }
    if (typeof parsed.revocationsUpdatedAt !== 'string' || !parsed.revocationsUpdatedAt.trim()) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted revocationsUpdatedAt timestamp is invalid.');
    }
    if (parsed.proofsByListingId !== undefined && !isPlainRecord(parsed.proofsByListingId)) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted proofsByListingId collection is invalid.');
    }
    if (parsed.archivedProofsByListingId !== undefined && !isPlainRecord(parsed.archivedProofsByListingId)) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted archivedProofsByListingId collection is invalid.');
    }
    if (parsed.proofsBySlug !== undefined && !isPlainRecord(parsed.proofsBySlug)) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted proofsBySlug collection is invalid.');
    }

    const nextListings = new Map<string, HostedMarketplaceListing>();
    for (const item of parsed.listings) {
      if (
        !isPlainRecord(item) ||
        typeof item.slug !== 'string' ||
        !item.slug.trim() ||
        typeof item.listingId !== 'string' ||
        !item.listingId.trim() ||
        typeof item.publisherDid !== 'string' ||
        !item.publisherDid.trim() ||
        !Number.isInteger(item.revision) ||
        (item.revision as number) < 1 ||
        !isPlainRecord(item.manifest) ||
        typeof item.manifest.artifactSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/i.test(item.manifest.artifactSha256)
      ) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted listing entry is malformed.');
      }
      nextListings.set(item.slug, item as unknown as HostedMarketplaceListing);
    }

    const nextSlugGenerations = new Map<string, number>();
    for (const [slug, gen] of Object.entries(parsed.slugGenerations)) {
      if (typeof gen !== 'number' || !Number.isInteger(gen) || gen < 0) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted slugGenerations entry is invalid.');
      }
      nextSlugGenerations.set(slug, gen);
    }
    for (const [slug, item] of nextListings.entries()) {
      nextSlugGenerations.set(slug, Math.max(nextSlugGenerations.get(slug) ?? 0, item.revision));
    }

    const nextRevokedDids = new Set<string>();
    for (const did of parsed.revokedPublisherDids) {
      if (typeof did !== 'string' || !did.trim()) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted revokedPublisherDids entry is invalid.');
      }
      nextRevokedDids.add(did.trim());
    }

    const nextRevokedShas = new Set<string>();
    for (const sha of parsed.revokedArtifactSha256s) {
      if (typeof sha !== 'string' || !/^[a-f0-9]{64}$/i.test(sha.trim())) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted revokedArtifactSha256s entry is invalid.');
      }
      nextRevokedShas.add(sha.trim().toLowerCase());
    }

    const nextActiveKeys = new Map<string, string>();
    for (const [did, pem] of Object.entries(parsed.activePublisherKeys)) {
      if (typeof pem !== 'string' || !pem.trim()) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted activePublisherKeys entry is invalid.');
      }
      nextActiveKeys.set(did, pem);
    }

    const nextProofsByListingId = new Map<string, VerifiedReputationProof[]>();
    if (isPlainRecord(parsed.proofsByListingId)) {
      for (const [lid, proofs] of Object.entries(parsed.proofsByListingId)) {
        if (!Array.isArray(proofs)) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted proofsByListingId entry is invalid.');
        }
        nextProofsByListingId.set(lid, proofs as VerifiedReputationProof[]);
      }
    } else if (isPlainRecord(parsed.proofsBySlug)) {
      // One-time safe migration of legacy slug-keyed proofs: attach ONLY to a currently live listing
      // whose artifactSha256 matches the proof's artifactSha256 (never inheriting onto a different artifact!).
      for (const [slug, proofs] of Object.entries(parsed.proofsBySlug)) {
        if (!Array.isArray(proofs)) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted proofsBySlug entry is invalid.');
        }
        const live = nextListings.get(slug);
        if (live) {
          const liveSha = live.manifest.artifactSha256.toLowerCase();
          const matching = (proofs as VerifiedReputationProof[]).filter(
            (p) => typeof p?.artifactSha256 === 'string' && p.artifactSha256.trim().toLowerCase() === liveSha,
          );
          if (matching.length > 0) nextProofsByListingId.set(live.listingId, matching);
        }
      }
    }

    const nextArchivedProofs = new Map<string, VerifiedReputationProof[]>();
    if (isPlainRecord(parsed.archivedProofsByListingId)) {
      for (const [lid, proofs] of Object.entries(parsed.archivedProofsByListingId)) {
        if (!Array.isArray(proofs)) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted archivedProofsByListingId entry is invalid.');
        }
        nextArchivedProofs.set(lid, proofs as VerifiedReputationProof[]);
      }
    }

    // All checks passed -> atomically swap live in-memory collections!
    this.listings.clear();
    for (const [k, v] of nextListings.entries()) this.listings.set(k, v);
    this.slugGenerations.clear();
    for (const [k, v] of nextSlugGenerations.entries()) this.slugGenerations.set(k, v);
    this.revokedPublisherDids.clear();
    for (const v of nextRevokedDids) this.revokedPublisherDids.add(v);
    this.revokedArtifactSha256s.clear();
    for (const v of nextRevokedShas) this.revokedArtifactSha256s.add(v);
    this.activePublisherKeys.clear();
    for (const [k, v] of nextActiveKeys.entries()) this.activePublisherKeys.set(k, v);
    this.proofsByListingId.clear();
    for (const [k, v] of nextProofsByListingId.entries()) this.proofsByListingId.set(k, v);
    this.archivedProofsByListingId.clear();
    for (const [k, v] of nextArchivedProofs.entries()) this.archivedProofsByListingId.set(k, v);
    this.revocationsUpdatedAt = parsed.revocationsUpdatedAt;
    this.storeId = sentinel?.storeId ?? snapStoreId ?? this.storeId;
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    mkdirSync(dirname(this.persistPath), { recursive: true });
    const existingSentinel = this.readValidatedSentinel();
    const effectiveStoreId = existingSentinel?.storeId ?? this.storeId ?? `mktreg_${randomUUID()}`;
    this.storeId = effectiveStoreId;
    const nowIso = new Date().toISOString();
    const snapshot: PersistedMarketplaceRegistrySnapshot = {
      schema: 'agent-os-marketplace-registry/v1',
      storeId: effectiveStoreId,
      listings: [...this.listings.values()],
      slugGenerations: Object.fromEntries(this.slugGenerations.entries()),
      proofsByListingId: Object.fromEntries(this.proofsByListingId.entries()),
      archivedProofsByListingId: Object.fromEntries(this.archivedProofsByListingId.entries()),
      revokedPublisherDids: [...this.revokedPublisherDids].sort(),
      revokedArtifactSha256s: [...this.revokedArtifactSha256s].sort(),
      activePublisherKeys: Object.fromEntries(this.activePublisherKeys.entries()),
      revocationsUpdatedAt: this.revocationsUpdatedAt,
    };
    const tmpPath = `${this.persistPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), 'utf8');
    let renamed = false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        renameSync(tmpPath, this.persistPath);
        renamed = true;
        break;
      } catch {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    if (!renamed) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Atomic marketplace package registry commit failed.');
    }
    if (!existingSentinel) {
      this.writeSentinelAtomic({
        schemaVersion: 1,
        storeId: effectiveStoreId,
        initializedAt: nowIso,
      });
    }
    if (this.lockDb) {
      this.lockDb
        .prepare(
          `INSERT INTO registry_lock_meta(id, store_id, commit_seq, updated_at)
           VALUES (1, ?, 1, ?)
           ON CONFLICT(id) DO UPDATE SET store_id = excluded.store_id, commit_seq = commit_seq + 1, updated_at = excluded.updated_at`,
        )
        .run(effectiveStoreId, nowIso);
    }
  }

  private buildInMemoryRevocationList(): PublisherRevocationList {
    return {
      revokedPublisherDids: [...this.revokedPublisherDids].sort(),
      revokedArtifactSha256s: [...this.revokedArtifactSha256s].sort(),
      activePublisherKeys: Object.fromEntries(this.activePublisherKeys.entries()),
      updatedAt: this.revocationsUpdatedAt,
    };
  }

  getRevocationList(): PublisherRevocationList {
    this.syncFromDisk();
    return this.buildInMemoryRevocationList();
  }

  getSignedRevocationList(): SignedRevocationListEnvelope {
    const revocationList = this.getRevocationList();
    const payload = Buffer.from(
      `agent-os-revocations-v1:${canonicalDecisionJson(revocationList)}`,
      'utf8',
    );
    const signature = cryptoSign(null, payload, this.revocationPrivateKey).toString('base64url');
    return {
      revocationList,
      signature,
      signerPublicKeyPem: this.revocationPublicKeyPem,
      signedAt: this.revocationsUpdatedAt,
    };
  }

  revokePublisher(publisherDid: string): void {
    this.withKernelLock(() => {
      this.syncFromDisk();
      this.revokedPublisherDids.add(publisherDid.trim());
      this.revocationsUpdatedAt = new Date().toISOString();
      this.saveToDisk();
    });
  }

  revokeArtifactSha256(sha256: string): void {
    this.withKernelLock(() => {
      this.syncFromDisk();
      this.revokedArtifactSha256s.add(sha256.trim().toLowerCase());
      this.revocationsUpdatedAt = new Date().toISOString();
      this.saveToDisk();
    });
  }

  setActivePublisherKey(publisherDid: string, publicKeyPem: string): void {
    this.withKernelLock(() => {
      this.syncFromDisk();
      this.activePublisherKeys.set(publisherDid.trim(), publicKeyPem.trim());
      this.revocationsUpdatedAt = new Date().toISOString();
      this.saveToDisk();
    });
  }

  setModerationPolicy(policy: PublisherModerationPolicy | null): void {
    this.moderationPolicy = policy;
  }

  getModerationPolicy(): PublisherModerationPolicy | null {
    return this.moderationPolicy;
  }

  private checkPublisherModeration(publisherDid: string): {
    suspended: boolean;
    unavailable?: boolean;
    appealRef?: string;
    error?: string;
  } {
    if (!this.moderationPolicy) return { suspended: false };
    try {
      return this.moderationPolicy.checkPublisher(publisherDid);
    } catch (err) {
      return {
        suspended: false,
        unavailable: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async publish(input: {
    publisherDid?: string;
    identityAttestation?: Record<string, unknown>;
    manifest: SignedMarketplaceManifest;
    artifactContent: string;
    reputationProofs?: VerifiedReputationProof[];
  }): Promise<{
    status: number;
    ok: boolean;
    code: string;
    listing?: HostedMarketplaceListing;
    appealRef?: string;
    errors?: string[];
    error?: string;
  }> {
    const headerOrBodyDid = (input.publisherDid || '').trim();
    const manifestDid = (input.manifest?.publisherDid || '').trim();
    const effectiveDid = headerOrBodyDid || manifestDid;

    // 1. Fail-closed Concordium `did:ccd:` verified publisher gate
    if (!effectiveDid || !isVerifiedConcordiumDidFormat(effectiveDid)) {
      return {
        status: 403,
        ok: false,
        code: PUBLISHER_IDENTITY_REQUIRED_CODE,
        error:
          'Publishing to the hosted Agent OS Marketplace requires a verified Concordium did:ccd: publisher identity.',
      };
    }

    if (input.identityAttestation && input.identityAttestation.verified === false) {
      return {
        status: 403,
        ok: false,
        code: PUBLISHER_IDENTITY_REQUIRED_CODE,
        error: 'Publisher Concordium identity attestation is not verified.',
      };
    }

    if (this.verifyPublisherIdentity) {
      const verified = await this.verifyPublisherIdentity({
        publisherDid: effectiveDid,
        identityAttestation: input.identityAttestation,
      });
      if (!verified) {
        return {
          status: 403,
          ok: false,
          code: PUBLISHER_IDENTITY_REQUIRED_CODE,
          error: `Concordium publisher identity '${effectiveDid}' is not verified.`,
        };
      }
    }

    if (manifestDid !== effectiveDid) {
      return {
        status: 403,
        ok: false,
        code: PUBLISHER_IDENTITY_REQUIRED_CODE,
        error: `Manifest publisherDid ('${manifestDid}') does not match authenticated publisher ('${effectiveDid}').`,
      };
    }

    // 1b. Live publisher moderation check before expensive verification work
    const preMod = this.checkPublisherModeration(effectiveDid);
    if (preMod.unavailable) {
      return {
        status: 503,
        ok: false,
        code: 'MODERATION_STORE_UNAVAILABLE',
        error: preMod.error || 'MODERATION_STORE_UNAVAILABLE: Publisher moderation store is unavailable.',
      };
    }
    if (preMod.suspended) {
      return {
        status: 403,
        ok: false,
        code: 'PUBLISHER_SUSPENDED',
        appealRef: preMod.appealRef,
        error: 'PUBLISHER_SUSPENDED: Publisher account is currently suspended from publishing or updating packages.',
      };
    }

    // 2. Cryptographic signature, SHA-256 digest, revocation list & static safety verification
    let preRevocationList: PublisherRevocationList;
    try {
      preRevocationList = this.getRevocationList();
    } catch {
      return {
        status: 503,
        ok: false,
        code: 'MARKETPLACE_REGISTRY_UNAVAILABLE',
        error: 'MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storage is currently unavailable.',
      };
    }
    const verifyRes = verifyMarketplacePackageWithRevocation(
      input.manifest,
      input.artifactContent,
      preRevocationList,
      { minSafetyScore: this.minSafetyScore },
    );

    if (!verifyRes.valid) {
      return {
        status: 403,
        ok: false,
        code: verifyRes.code ?? 'MARKETPLACE_VERIFICATION_FAILED',
        errors: verifyRes.errors,
        error: verifyRes.errors.join('; '),
      };
    }

    const slug = input.manifest.packageId.trim();
    if (!slug || !/^[a-z0-9][a-z0-9._-]{1,80}$/i.test(slug)) {
      return {
        status: 400,
        ok: false,
        code: 'INVALID_PACKAGE_SLUG',
        error: 'packageId must be a valid slug (alphanumeric, dot, dash, underscore).',
      };
    }

    // Scope candidate reputation proofs strictly to this exact artifact SHA-256 & publisher DID
    // (and ONLY existing proofs for the SAME live listing incarnation + same artifact, NEVER inheriting from deleted listings!).
    const targetSha = input.manifest.artifactSha256.trim().toLowerCase();
    const existingPre = this.listings.get(slug);
    const sameIncarnationProofs =
      existingPre &&
      existingPre.publisherDid === effectiveDid &&
      existingPre.manifest.artifactSha256.trim().toLowerCase() === targetSha
        ? (this.proofsByListingId.get(existingPre.listingId) ?? [])
        : [];
    const incomingMatchingProofs: VerifiedReputationProof[] = [];
    if (Array.isArray(input.reputationProofs) && input.reputationProofs.length > 0) {
      for (const p of input.reputationProofs) {
        const singleCheck = await computeProofBackedReputation(slug, [p], {
          artifactSha256: targetSha,
          publisherDid: effectiveDid,
          listingId: existingPre && existingPre.publisherDid === effectiveDid ? existingPre.listingId : undefined,
        });
        if (singleCheck.rejectedProofs.length === 0 && singleCheck.verifiedBuyerCount === 1) {
          incomingMatchingProofs.push(p);
        }
      }
    }
    const candidateProofs = [...sameIncarnationProofs, ...incomingMatchingProofs];
    const reputation = await computeProofBackedReputation(slug, candidateProofs, {
      artifactSha256: targetSha,
      publisherDid: effectiveDid,
      listingId: existingPre && existingPre.publisherDid === effectiveDid ? existingPre.listingId : undefined,
    });

    // Serialize live moderation revalidation, kernel SQLite lock, strict disk reload,
    // FULL revocation + active signing key re-verification, ownership check, & atomic commit!
    const commitListing = (postMod: { suspended: boolean; unavailable?: boolean; appealRef?: string; error?: string }) => {
      if (postMod.unavailable) {
        return {
          status: 503,
          ok: false,
          code: 'MODERATION_STORE_UNAVAILABLE',
          error: 'MODERATION_STORE_UNAVAILABLE: Publisher moderation store is unavailable.',
        };
      }
      if (postMod.suspended) {
        return {
          status: 403,
          ok: false,
          code: 'PUBLISHER_SUSPENDED',
          appealRef: postMod.appealRef,
          error: 'PUBLISHER_SUSPENDED: Publisher account is currently suspended from publishing or updating packages.',
        };
      }
      try {
        return this.withKernelLock(() => {
          this.syncFromDisk();
          // Re-run FULL manifest + revocation + activePublisherKeys verification inside the serialized commit lock!
          const commitVerify = verifyMarketplacePackageWithRevocation(
            input.manifest,
            input.artifactContent,
            this.buildInMemoryRevocationList(),
            { minSafetyScore: this.minSafetyScore },
          );
          if (!commitVerify.valid) {
            return {
              status: 403,
              ok: false,
              code: commitVerify.code ?? 'MARKETPLACE_VERIFICATION_FAILED',
              errors: commitVerify.errors,
              error: commitVerify.errors.join('; '),
            };
          }
          const now = new Date().toISOString();
          const existing = this.listings.get(slug);
          // P0 Ownership check: a different publisher MUST NEVER overwrite an existing package under the same slug!
          if (existing && existing.publisherDid !== effectiveDid) {
            return {
              status: 403,
              ok: false,
              code: 'PACKAGE_OWNERSHIP_CONFLICT',
              error: `Package '${slug}' is already owned by another verified publisher.`,
            };
          }
          const prevHigh = Math.max(existing?.revision ?? 0, this.slugGenerations.get(slug) ?? 0);
          const nextRevision = prevHigh + 1;
          const listingId = existing?.listingId || `pkg_${randomUUID()}`;
          this.slugGenerations.set(slug, nextRevision);
          // If the same publisher replaced the artifact digest, archive prior artifact proofs cleanly so new artifact starts clean!
          let scopedProofs: VerifiedReputationProof[];
          if (existing && existing.manifest.artifactSha256.trim().toLowerCase() !== targetSha) {
            const oldProofs = this.proofsByListingId.get(existing.listingId) ?? [];
            if (oldProofs.length > 0) {
              const prevArch = this.archivedProofsByListingId.get(existing.listingId) ?? [];
              this.archivedProofsByListingId.set(existing.listingId, [...prevArch, ...oldProofs]);
            }
            scopedProofs = [...incomingMatchingProofs];
          } else if (existing) {
            scopedProofs = [...(this.proofsByListingId.get(existing.listingId) ?? []), ...incomingMatchingProofs];
          } else {
            // Brand new listing incarnation NEVER inherits proofs from any prior deleted listing!
            scopedProofs = [...incomingMatchingProofs];
          }
          this.proofsByListingId.set(listingId, scopedProofs);
          const listing: HostedMarketplaceListing = {
            listingId,
            slug,
            revision: nextRevision,
            manifest: input.manifest,
            artifactContent: input.artifactContent,
            publishedAt: existing?.publishedAt ?? now,
            updatedAt: now,
            publisherDid: effectiveDid,
            safetyScore: commitVerify.safetyReport.safetyScore,
            reputation,
          };
          this.listings.set(slug, listing);
          this.saveToDisk();
          return {
            status: 201,
            ok: true,
            code: 'PACKAGE_PUBLISHED',
            listing,
          };
        });
      } catch {
        return {
          status: 503,
          ok: false,
          code: 'MARKETPLACE_REGISTRY_UNAVAILABLE',
          error: 'MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storage is currently unavailable.',
        };
      }
    };
    if (this.moderationPolicy && typeof this.moderationPolicy.withSerializedCheck === 'function') {
      return this.moderationPolicy.withSerializedCheck(
        effectiveDid,
        (postMod) => commitListing(postMod),
        { operation: 'marketplace.package.publish', resourceId: slug },
      );
    }
    return commitListing(this.checkPublisherModeration(effectiveDid));
  }

  async addReputationProof(
    slug: string,
    proof: VerifiedReputationProof,
  ): Promise<{
    status: number;
    ok: boolean;
    reputation?: ProofBackedReputationSummary;
    error?: string;
  }> {
    let targetSnapshot: {
      listingId: string;
      revision: number;
      publisherDid: string;
      artifactSha256: string;
      baseProofs: VerifiedReputationProof[];
    };
    try {
      this.syncFromDisk();
      const listing = this.listings.get(slug);
      if (!listing) {
        return { status: 404, ok: false, error: `Package '${slug}' not found.` };
      }
      targetSnapshot = {
        listingId: listing.listingId,
        revision: listing.revision,
        publisherDid: listing.publisherDid,
        artifactSha256: listing.manifest.artifactSha256.trim().toLowerCase(),
        baseProofs: [...(this.proofsByListingId.get(listing.listingId) ?? [])],
      };
    } catch {
      return {
        status: 503,
        ok: false,
        error: 'MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storage is currently unavailable.',
      };
    }

    // Verify the incoming proof strictly against THIS listing's `(listingId, publisherDid, artifactSha256)`
    // before touching any kernel lock or disk snapshot!
    const proofBinding = {
      artifactSha256: targetSnapshot.artifactSha256,
      publisherDid: targetSnapshot.publisherDid,
      listingId: targetSnapshot.listingId,
    };
    const singleVerdict = await computeProofBackedReputation(slug, [proof], proofBinding);
    if (singleVerdict.rejectedProofs.length > 0 || singleVerdict.verifiedBuyerCount === 0) {
      return {
        status: 400,
        ok: false,
        error: `Reputation proof rejected (${singleVerdict.rejectedProofs[0]?.reason ?? 'INVALID_PROOF'}).`,
      };
    }

    const boundProof: VerifiedReputationProof = {
      ...proof,
      listingId: targetSnapshot.listingId,
      publisherDid: targetSnapshot.publisherDid,
    };

    let baseProofs = targetSnapshot.baseProofs;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const candidateProofs = [...baseProofs, boundProof];
      const reputation = await computeProofBackedReputation(slug, candidateProofs, proofBinding);
      try {
        const outcome = this.withKernelLock<
          | { kind: 'done'; result: { status: number; ok: boolean; reputation?: ProofBackedReputationSummary; error?: string } }
          | { kind: 'retry'; freshProofs: VerifiedReputationProof[] }
        >(() => {
          this.syncFromDisk();
          const liveListing = this.listings.get(slug);
          if (
            !liveListing ||
            liveListing.listingId !== targetSnapshot.listingId ||
            liveListing.revision !== targetSnapshot.revision ||
            liveListing.publisherDid !== targetSnapshot.publisherDid ||
            liveListing.manifest.artifactSha256.trim().toLowerCase() !== targetSnapshot.artifactSha256
          ) {
            return {
              kind: 'done',
              result: {
                status: 409,
                ok: false,
                error: `Package '${slug}' was removed or updated before reputation proof committed; stale update discarded.`,
              },
            };
          }
          if (
            this.revokedPublisherDids.has(liveListing.publisherDid) ||
            this.revokedArtifactSha256s.has(targetSnapshot.artifactSha256)
          ) {
            return {
              kind: 'done',
              result: {
                status: 409,
                ok: false,
                error: `Package '${slug}' or its publisher was revoked before reputation proof committed; stale update discarded.`,
              },
            };
          }
          const liveProofs = this.proofsByListingId.get(liveListing.listingId) ?? [];
          if (liveProofs.length !== baseProofs.length) {
            return { kind: 'retry', freshProofs: [...liveProofs] };
          }
          if (reputation.rejectedProofs.some((r) => r.proofId === boundProof.proofId)) {
            return {
              kind: 'done',
              result: {
                status: 400,
                ok: false,
                error: `Reputation proof rejected (${reputation.rejectedProofs.find((r) => r.proofId === boundProof.proofId)?.reason ?? 'INVALID_PROOF'}).`,
              },
            };
          }
          this.proofsByListingId.set(liveListing.listingId, candidateProofs);
          liveListing.reputation = reputation;
          liveListing.updatedAt = new Date().toISOString();
          this.saveToDisk();
          return { kind: 'done', result: { status: 200, ok: true, reputation } };
        });
        if (outcome.kind === 'done') return outcome.result;
        baseProofs = outcome.freshProofs;
      } catch {
        return {
          status: 503,
          ok: false,
          error: 'MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storage is currently unavailable.',
        };
      }
    }
    return { status: 409, ok: false, error: `Concurrent reputation updates conflicted on '${slug}'; please retry.` };
  }

  getPackage(
    slug: string,
    opts?: { includeSuspended?: boolean },
  ): { listing: HostedMarketplaceListing; revoked: boolean } | undefined {
    this.syncFromDisk();
    const listing = this.listings.get(slug);
    if (!listing) return undefined;
    if (!opts?.includeSuspended) {
      const mod = this.checkPublisherModeration(listing.publisherDid);
      if (mod.unavailable) {
        throw new Error('MODERATION_STORE_UNAVAILABLE: Publisher moderation store is unavailable.');
      }
      if (mod.suspended) return undefined;
      if (
        this.moderationPolicy &&
        typeof this.moderationPolicy.isOfferApprovedForListing === 'function'
      ) {
        const offerCheck = this.moderationPolicy.isOfferApprovedForListing(
          listing.publisherDid,
          'package',
          listing.slug,
          listing.revision,
          listing.listingId,
          computeMarketplacePackageTermsDigest(listing),
        );
        if (offerCheck.unavailable) {
          throw new Error('MODERATION_STORE_UNAVAILABLE: Publisher moderation store is unavailable.');
        }
        if (!offerCheck.allowed) return undefined;
      }
    }
    const revoked =
      this.revokedPublisherDids.has(listing.publisherDid) ||
      this.revokedArtifactSha256s.has(listing.manifest.artifactSha256.toLowerCase());
    return { listing, revoked };
  }

  /**
   * Unpublishes / deletes a hosted marketplace package entry.
   * Authorized strictly for the verified publisher DID OR a verified fixed platform admin.
   * Optionally adds the artifact's SHA-256 to the signed revocation list.
   */
  unpublishPackage(
    slug: string,
    actorDid: string,
    opts?: { isAdmin?: boolean; revokeArtifact?: boolean },
  ): { status: number; ok: boolean; code: string; deleted?: string; revokedArtifactSha256?: string; error?: string } {
    try {
      return this.withKernelLock(() => {
        this.syncFromDisk();
        const listing = this.listings.get(slug);
        if (!listing) {
          return { status: 404, ok: false, code: 'PACKAGE_NOT_FOUND', error: `Package '${slug}' not found.` };
        }
        const cleanActor = String(actorDid || '').trim();
        const isOwner = listing.publisherDid === cleanActor;
        const isAdmin = Boolean(opts?.isAdmin);
        if (!isOwner && !isAdmin) {
          return {
            status: 403,
            ok: false,
            code: PUBLISHER_IDENTITY_REQUIRED_CODE,
            error: `Only publisher '${listing.publisherDid}' or a verified platform admin can unpublish/delete '${slug}'.`,
          };
        }
        this.slugGenerations.set(slug, Math.max(this.slugGenerations.get(slug) ?? 0, listing.revision));
        // Archive historical proofs under the deleted listingId so a future replacement NEVER inherits them!
        const existingProofs = this.proofsByListingId.get(listing.listingId);
        if (existingProofs && existingProofs.length > 0) {
          const prevArch = this.archivedProofsByListingId.get(listing.listingId) ?? [];
          this.archivedProofsByListingId.set(listing.listingId, [...prevArch, ...existingProofs]);
          this.proofsByListingId.delete(listing.listingId);
        }
        this.listings.delete(slug);
        let revokedSha: string | undefined;
        if (opts?.revokeArtifact && listing.manifest.artifactSha256) {
          revokedSha = listing.manifest.artifactSha256.toLowerCase();
          this.revokedArtifactSha256s.add(revokedSha);
          this.revocationsUpdatedAt = new Date().toISOString();
        }
        this.saveToDisk();
        return {
          status: 200,
          ok: true,
          code: 'PACKAGE_UNPUBLISHED',
          deleted: slug,
          ...(revokedSha ? { revokedArtifactSha256: revokedSha } : {}),
        };
      });
    } catch {
      return {
        status: 503,
        ok: false,
        code: 'MARKETPLACE_REGISTRY_UNAVAILABLE',
        error: 'MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storage is currently unavailable.',
      };
    }
  }

  search(params: {
    q?: string;
    kind?: MarketplacePackageKind | string;
    publisher?: string;
    includeRevoked?: boolean;
    includeSuspended?: boolean;
  } = {}): Array<Omit<HostedMarketplaceListing, 'artifactContent'> & { revoked: boolean }> {
    this.syncFromDisk();
    const q = (params.q || '').trim().toLowerCase();
    const kind = (params.kind || '').trim().toLowerCase();
    const publisher = (params.publisher || '').trim().toLowerCase();
    const includeRevoked = Boolean(params.includeRevoked);
    const includeSuspended = Boolean(params.includeSuspended);

    const results: Array<Omit<HostedMarketplaceListing, 'artifactContent'> & { revoked: boolean }> = [];
    for (const listing of this.listings.values()) {
      if (!includeSuspended) {
        const mod = this.checkPublisherModeration(listing.publisherDid);
        if (mod.unavailable) {
          throw new Error('MODERATION_STORE_UNAVAILABLE: Publisher moderation store is unavailable.');
        }
        if (mod.suspended) continue;
        if (
          this.moderationPolicy &&
          typeof this.moderationPolicy.isOfferApprovedForListing === 'function'
        ) {
          const offerCheck = this.moderationPolicy.isOfferApprovedForListing(
            listing.publisherDid,
            'package',
            listing.slug,
            listing.revision,
            listing.listingId,
            computeMarketplacePackageTermsDigest(listing),
          );
          if (offerCheck.unavailable) {
            throw new Error('MODERATION_STORE_UNAVAILABLE: Publisher moderation store is unavailable.');
          }
          if (!offerCheck.allowed) continue;
        }
      }
      const revoked =
        this.revokedPublisherDids.has(listing.publisherDid) ||
        this.revokedArtifactSha256s.has(listing.manifest.artifactSha256.toLowerCase());
      if (revoked && !includeRevoked) continue;
      if (kind && listing.manifest.kind.toLowerCase() !== kind) continue;
      if (publisher && !listing.publisherDid.toLowerCase().includes(publisher)) continue;
      if (q) {
        const hay = `${listing.slug} ${listing.manifest.title} ${listing.manifest.description} ${listing.publisherDid}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const { artifactContent: _omitted, ...summary } = listing;
      results.push({ ...summary, revoked });
    }

    // Rank by proof-backed Bayesian trustScore desc, then safetyScore desc, then slug asc
    return results.sort((a, b) => {
      if (b.reputation.trustScore !== a.reputation.trustScore) {
        return b.reputation.trustScore - a.reputation.trustScore;
      }
      if (b.safetyScore !== a.safetyScore) {
        return b.safetyScore - a.safetyScore;
      }
      return a.slug.localeCompare(b.slug);
    });
  }
}

export interface MarketplaceRegistryRouteContext {
  path: string;
  url: URL;
  req: IncomingMessage;
  registry: LiveMarketplaceRegistry;
  moderationStore?: PublisherModerationStore;
  readBody: (req: IncomingMessage) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
}

/**
 * Handles `/api/v1/marketplace/{publish,search,packages/:slug,revocations,reputation}`.
 * Returns `true` if handled.
 */
export async function handleMarketplaceRegistryRoutes(
  ctx: MarketplaceRegistryRouteContext,
): Promise<boolean> {
  const { path, url, req, registry, moderationStore, readBody, json } = ctx;
  if (!path.startsWith('/api/v1/marketplace')) return false;
  const correlationId =
    typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()
      ? req.headers['x-request-id'].trim().slice(0, 128)
      : undefined;

  if (path === '/api/v1/marketplace/search' && req.method === 'GET') {
    if (moderationStore && !moderationStore.isAvailable()) {
      json(
        {
          ok: false,
          code: 'MODERATION_STORE_UNAVAILABLE',
          error: moderationStore.getUnavailableError() || 'MODERATION_STORE_UNAVAILABLE: Publisher moderation store is unavailable.',
        },
        503,
      );
      return true;
    }
    try {
      const items = registry.search({
        q: url.searchParams.get('q') ?? undefined,
        kind: url.searchParams.get('kind') ?? undefined,
        publisher: url.searchParams.get('publisher') ?? undefined,
        includeRevoked: url.searchParams.get('includeRevoked') === '1',
      });
      json({ ok: true, count: items.length, packages: items });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isRegUnavailable = msg.includes('MARKETPLACE_REGISTRY_UNAVAILABLE');
      const isModUnavailable = msg.includes('MODERATION_STORE_UNAVAILABLE');
      json(
        {
          ok: false,
          code: isRegUnavailable ? 'MARKETPLACE_REGISTRY_UNAVAILABLE' : 'MODERATION_STORE_UNAVAILABLE',
          error: isRegUnavailable
            ? 'MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storage is currently unavailable.'
            : msg,
        },
        isRegUnavailable || isModUnavailable ? 503 : 500,
      );
    }
    return true;
  }

  if (path === '/api/v1/marketplace/revocations' && req.method === 'GET') {
    try {
      json({ ok: true, ...registry.getSignedRevocationList() });
    } catch {
      json(
        {
          ok: false,
          code: 'MARKETPLACE_REGISTRY_UNAVAILABLE',
          error: 'MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storage is currently unavailable.',
        },
        503,
      );
    }
    return true;
  }

  const pkgMatch = path.match(/^\/api\/v1\/marketplace\/packages\/([^/]+)(?:\/(unpublish))?$/);
  if (pkgMatch && req.method === 'GET' && !pkgMatch[2]) {
    if (moderationStore && !moderationStore.isAvailable()) {
      json(
        {
          ok: false,
          code: 'MODERATION_STORE_UNAVAILABLE',
          error: moderationStore.getUnavailableError() || 'MODERATION_STORE_UNAVAILABLE: Publisher moderation store is unavailable.',
        },
        503,
      );
      return true;
    }
    const slug = decodeURIComponent(pkgMatch[1]);
    try {
      const found = registry.getPackage(slug);
      if (!found) {
        json({ ok: false, code: 'PACKAGE_NOT_FOUND', error: `Package '${slug}' not found.` }, 404);
        return true;
      }
      json({ ok: true, package: found.listing, revoked: found.revoked });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isRegUnavailable = msg.includes('MARKETPLACE_REGISTRY_UNAVAILABLE');
      const isModUnavailable = msg.includes('MODERATION_STORE_UNAVAILABLE');
      json(
        {
          ok: false,
          code: isRegUnavailable ? 'MARKETPLACE_REGISTRY_UNAVAILABLE' : 'MODERATION_STORE_UNAVAILABLE',
          error: isRegUnavailable
            ? 'MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storage is currently unavailable.'
            : msg,
        },
        isRegUnavailable || isModUnavailable ? 503 : 500,
      );
    }
    return true;
  }

  if (pkgMatch && ((req.method === 'DELETE' && !pkgMatch[2]) || (req.method === 'POST' && pkgMatch[2] === 'unpublish'))) {
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const slug = decodeURIComponent(pkgMatch[1]);
    const body = await readBody(req).catch(() => ({} as Record<string, unknown>));
    const revokeArtifact =
      body.revokeArtifact === true || url.searchParams.get('revokeArtifact') === '1';
    const result = registry.unpublishPackage(slug, auth.principal.canonicalDid, {
      isAdmin: auth.principal.isPlatformAdmin,
      revokeArtifact,
    });
    json(
      {
        ...result,
        actedAsAdmin: auth.principal.isPlatformAdmin,
      },
      result.status,
    );
    return true;
  }

  if (path === '/api/v1/marketplace/publish' && req.method === 'POST') {
    // Public package publication ALWAYS requires verified seller authentication regardless of NODE_ENV / AGENT_OS_ENV.
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const body = await readBody(req);
    if (body.__body_too_large) {
      json({ ok: false, code: 'PAYLOAD_TOO_LARGE', error: 'Package payload exceeds size limit.' }, 413);
      return true;
    }
    const headerDid = typeof req.headers['x-agent-os-publisher-did'] === 'string'
      ? req.headers['x-agent-os-publisher-did'].trim()
      : '';
    const bodyDid = typeof body.publisherDid === 'string' ? body.publisherDid.trim() : '';
    const manifestDid =
      body.manifest && typeof body.manifest === 'object' && typeof body.manifest.publisherDid === 'string'
        ? body.manifest.publisherDid.trim()
        : '';
    const pkgSlug =
      body.manifest && typeof body.manifest === 'object' && typeof body.manifest.packageId === 'string'
        ? body.manifest.packageId.trim()
        : undefined;
    const claimedDid = headerDid || bodyDid || manifestDid;
    if (
      (headerDid && !doesClaimedDidMatchPrincipal(headerDid, auth.principal)) ||
      (bodyDid && !doesClaimedDidMatchPrincipal(bodyDid, auth.principal)) ||
      (manifestDid && !doesClaimedDidMatchPrincipal(manifestDid, auth.principal))
    ) {
      moderationStore?.recordDeniedAttempt({
        operation: 'marketplace.package.publish',
        reasonCode: 'SELLER_AUTH_MISMATCH',
        actorDid: auth.principal.canonicalDid,
        targetDid: claimedDid || undefined,
        claimedDid: claimedDid || undefined,
        resourceId: pkgSlug,
        correlationId,
      });
      json(
        {
          ok: false,
          code: 'SELLER_AUTH_MISMATCH',
          error: 'Signed wallet session does not match the requested package publisherDid or network.',
        },
        403,
      );
      return true;
    }
    if (moderationStore) {
      const mod = moderationStore.checkPublisher(auth.principal.canonicalDid);
      if (mod.unavailable) {
        json(
          {
            ok: false,
            code: 'MODERATION_STORE_UNAVAILABLE',
            error: mod.error || 'MODERATION_STORE_UNAVAILABLE: Publisher moderation store is unavailable.',
          },
          503,
        );
        return true;
      }
      if (mod.suspended) {
        moderationStore.recordDeniedAttempt({
          operation: 'marketplace.package.publish',
          reasonCode: 'PUBLISHER_SUSPENDED',
          actorDid: auth.principal.canonicalDid,
          targetDid: auth.principal.canonicalDid,
          resourceId: pkgSlug,
          correlationId,
        });
        json(
          {
            ok: false,
            code: 'PUBLISHER_SUSPENDED',
            appealRef: mod.appealRef,
            error: 'PUBLISHER_SUSPENDED: Your publisher account is currently suspended from publishing or updating marketplace packages.',
          },
          403,
        );
        return true;
      }
    }
    const publisherDid = auth.principal.canonicalDid;
    const result = await registry.publish({
      publisherDid,
      identityAttestation:
        body.identityAttestation && typeof body.identityAttestation === 'object'
          ? (body.identityAttestation as Record<string, unknown>)
          : undefined,
      manifest: body.manifest as SignedMarketplaceManifest,
      artifactContent: String(body.artifactContent ?? ''),
      reputationProofs: Array.isArray(body.reputationProofs)
        ? (body.reputationProofs as VerifiedReputationProof[])
        : undefined,
    });
    if (!result.ok && result.code === 'PUBLISHER_SUSPENDED') {
      moderationStore?.recordDeniedAttempt({
        operation: 'marketplace.package.publish',
        reasonCode: 'PUBLISHER_SUSPENDED',
        actorDid: auth.principal.canonicalDid,
        targetDid: auth.principal.canonicalDid,
        resourceId: pkgSlug,
        correlationId,
      });
    }
    json(result, result.status);
    return true;
  }

  if (path === '/api/v1/marketplace/reputation' && req.method === 'POST') {
    const body = await readBody(req);
    const slug = typeof body.slug === 'string' ? body.slug.trim() : typeof body.packageId === 'string' ? body.packageId.trim() : '';
    const proof = body.proof as VerifiedReputationProof | undefined;
    if (!slug || !proof) {
      json({ ok: false, error: 'slug and proof are required.' }, 400);
      return true;
    }
    const result = await registry.addReputationProof(slug, proof);
    json(result, result.status);
    return true;
  }

  return false;
}
