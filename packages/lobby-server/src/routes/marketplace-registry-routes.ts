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
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import type { IncomingMessage } from 'node:http';
import {
  doesClaimedDidMatchPrincipal,
  requireVerifiedSellerPrincipal,
} from '../auth/platform-admin.js';
import type { PublisherModerationPolicy } from '@agent-os-protocol/concordium-commerce';
import type { PublisherModerationStore } from '../moderation/publisher-moderation-store.js';
import type { PublicationAlertsStore } from '../moderation/publication-alerts-store.js';
import {
  canonicalDecisionJson,
  computeProofBackedReputation,
  computeReputationProofReceiptDigest,
  verifyMarketplacePackageWithRevocation,
  type ClaimedProofOwner,
  type MarketplacePackageKind,
  type ProofBackedReputationSummary,
  type PublisherRevocationList,
  type ReputationProofBinding,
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

export interface ProofAttributionRecord {
  listingId: string;
  publisherDid: string;
  packageId: string;
  artifactSha256: string;
  buyerDid: string;
  escrowId: string;
  proofId?: string;
  receiptDigest?: string;
  /** True when established via an authoritative `recordVerifiedPurchase` ledger entry. */
  verifiedPurchase?: boolean;
  recordedAt: string;
}

interface PersistedMarketplaceRegistrySnapshot {
  schema: 'agent-os-marketplace-registry/v1';
  storeId?: string;
  /** Authoritative SQLite generation (`commit_seq`) exported into this JSON snapshot. */
  commitSeq?: number;
  listings: HostedMarketplaceListing[];
  slugGenerations: Record<string, number>;
  /** Active proofs scoped strictly by durable listingId (never reused across replacements!). */
  proofsByListingId?: Record<string, VerifiedReputationProof[]>;
  /** Archived historical proofs for deleted/superseded listings (retained separately, never inherited). */
  archivedProofsByListingId?: Record<string, VerifiedReputationProof[]>;
  /** Immutable attribution index binding escrows, proof IDs, and signed receipts to their original listing. */
  proofAttributions?: Record<string, ProofAttributionRecord>;
  /** Retired listing incarnation IDs per slug (prevents unattributed reviews from attaching to replacements). */
  retiredListingsBySlug?: Record<string, string[]>;
  /** Legacy compatibility map (unattributable entries are archived, never attached to active listings). */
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
  /** Latest exported generation written to the companion JSON snapshot (for JSON-only restore freshness checks). */
  exportedSeq?: number;
}

export interface CompletedBackupCandidateMetadata {
  persistPath: string;
  storeId: string;
  commitSeq: number;
  pendingExportSeq: number;
  snapshotSha256: string;
  completedAt: string;
}

export interface SkippedBackupCandidate {
  persistPath: string;
  reason: string;
  manifestStoreId?: string;
  manifestCommitSeq?: number;
}

export interface SelectedCompletedBackup extends CompletedBackupCandidateMetadata {
  skippedCandidates: SkippedBackupCandidate[];
  skippedHigherGenerations: SkippedBackupCandidate[];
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

function openKernelLockSqlite(
  dbPath: string,
  busyTimeoutMs: number,
  options?: { skipSchemaInit?: boolean; readOnly?: boolean },
): SqliteLockDbLike | null {
  let db: SqliteLockDbLike | null = null;
  try {
    const mod = requireNodeModule('node:sqlite') as {
      DatabaseSync: new (p: string, opts?: { readOnly?: boolean }) => SqliteLockDbLike;
    };
    if (options?.readOnly) {
      if (!existsSync(dbPath)) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: SQLite database does not exist.');
      }
      db = new mod.DatabaseSync(dbPath, { readOnly: true });
      db.exec(`PRAGMA busy_timeout = ${Math.max(100, Math.min(30_000, Math.floor(busyTimeoutMs)))};`);
      return db;
    }
    mkdirSync(dirname(dbPath), { recursive: true });
    db = new mod.DatabaseSync(dbPath);
    if (options?.skipSchemaInit) {
      db.exec(`PRAGMA busy_timeout = ${Math.max(100, Math.min(30_000, Math.floor(busyTimeoutMs)))};`);
    } else {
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
        CREATE TABLE IF NOT EXISTS registry_snapshot (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          store_id TEXT NOT NULL,
          commit_seq INTEGER NOT NULL,
          snapshot_sha256 TEXT NOT NULL,
          snapshot_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS registry_export_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          store_id TEXT NOT NULL,
          pending_export_seq INTEGER NOT NULL DEFAULT 0,
          exported_seq INTEGER NOT NULL DEFAULT 0,
          last_export_error TEXT,
          updated_at TEXT NOT NULL
        );
      `);
    }
    return db;
  } catch (err: any) {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    if (
      code === 'ERR_UNKNOWN_BUILTIN_MODULE' ||
      code === 'MODULE_NOT_FOUND' ||
      msg.includes('No such built-in module: node:sqlite')
    ) {
      return null;
    }
    throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry is busy or locked; retry shortly.');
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

function computeProofSetFingerprint(proofs: ReadonlyArray<VerifiedReputationProof>): string {
  const parts = proofs.map((p) => {
    const sig = typeof p?.buyerDecisionReceipt?.signature === 'string' ? p.buyerDecisionReceipt.signature : '';
    return `${String(p?.proofId ?? '')}|${String(p?.escrowId ?? '')}|${String(p?.buyerDid ?? '')}|${String(p?.artifactSha256 ?? '').toLowerCase()}|${sig}`;
  });
  return createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex');
}

function validatePersistedListingReputation(
  listing: HostedMarketplaceListing,
  storedProofs: VerifiedReputationProof[],
): void {
  const rep = listing.reputation as unknown;
  if (
    !isPlainRecord(rep) ||
    rep.packageId !== listing.slug ||
    typeof rep.verifiedBuyerCount !== 'number' ||
    !Number.isInteger(rep.verifiedBuyerCount) ||
    rep.verifiedBuyerCount < 0 ||
    typeof rep.passedVerdicts !== 'number' ||
    !Number.isInteger(rep.passedVerdicts) ||
    rep.passedVerdicts < 0 ||
    typeof rep.failedVerdicts !== 'number' ||
    !Number.isInteger(rep.failedVerdicts) ||
    rep.failedVerdicts < 0 ||
    rep.verifiedBuyerCount !== rep.passedVerdicts + rep.failedVerdicts ||
    typeof rep.passRate !== 'number' ||
    !Number.isFinite(rep.passRate) ||
    typeof rep.trustScore !== 'number' ||
    !Number.isFinite(rep.trustScore)
  ) {
    throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted listing reputation summary is malformed.');
  }

  const listingSha = listing.manifest.artifactSha256.trim().toLowerCase();
  const seenBuyers = new Set<string>();
  const seenEscrows = new Set<string>();
  let expectedPassed = 0;
  let expectedFailed = 0;

  for (const proof of storedProofs) {
    if (
      !isPlainRecord(proof) ||
      proof.packageId !== listing.slug ||
      typeof proof.buyerDid !== 'string' ||
      !proof.buyerDid.trim() ||
      typeof proof.escrowId !== 'string' ||
      !proof.escrowId.trim() ||
      typeof proof.artifactSha256 !== 'string' ||
      proof.artifactSha256.trim().toLowerCase() !== listingSha ||
      !isPlainRecord(proof.verdict) ||
      typeof proof.verdict.passed !== 'boolean' ||
      !isPlainRecord(proof.buyerDecisionReceipt) ||
      !isPlainRecord(proof.buyerDecisionReceipt.payload) ||
      proof.buyerDecisionReceipt.payload.decided_by !== proof.buyerDid ||
      (proof.buyerDecisionReceipt.payload.agent_id && proof.buyerDecisionReceipt.payload.agent_id !== listing.slug) ||
      (proof.buyerDecisionReceipt.payload.request_id && proof.buyerDecisionReceipt.payload.request_id !== proof.escrowId)
    ) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted reputation proof is inconsistent with its listing.');
    }
    if (typeof proof.listingId === 'string' && proof.listingId.trim() && proof.listingId.trim() !== listing.listingId) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted reputation proof listingId mismatch.');
    }
    if (
      typeof proof.publisherDid === 'string' &&
      proof.publisherDid.trim() &&
      proof.publisherDid.trim() !== listing.publisherDid
    ) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted reputation proof publisherDid mismatch.');
    }
    if (seenEscrows.has(proof.escrowId) || seenBuyers.has(proof.buyerDid)) {
      continue;
    }
    seenBuyers.add(proof.buyerDid);
    seenEscrows.add(proof.escrowId);
    if (proof.verdict.passed && proof.escrowState !== 'refunded') {
      expectedPassed += 1;
    } else {
      expectedFailed += 1;
    }
  }

  const expectedVerified = expectedPassed + expectedFailed;
  const expectedPassRate = expectedVerified > 0 ? Number((expectedPassed / expectedVerified).toFixed(4)) : 0;
  const expectedTrustScore =
    expectedVerified > 0 ? Math.round(((expectedPassed + 1) / (expectedVerified + 2)) * 100) : 0;

  if (
    rep.verifiedBuyerCount !== expectedVerified ||
    rep.passedVerdicts !== expectedPassed ||
    rep.failedVerdicts !== expectedFailed ||
    rep.passRate !== expectedPassRate ||
    rep.trustScore !== expectedTrustScore
  ) {
    throw new Error(
      'MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted listing reputation does not match committed proof evidence.',
    );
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
  /** Immutable attribution index mapping `escrow:<id>`, `proof:<id>`, and `receipt:<digest>` to original listing. */
  private readonly proofAttributions = new Map<string, ProofAttributionRecord>();
  /** Retired listing IDs per slug so replacement incarnations require explicit listing-bound reviews. */
  private readonly retiredListingsBySlug = new Map<string, Set<string>>();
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
  private loadedCommitSeq = 0;
  private lastExportError: string | null = null;
  private pendingJsonExport: {
    serialized: string;
    effectiveStoreId: string;
    commitSeq: number;
    initializedAt: string;
    createdNewSentinel: boolean;
  } | null = null;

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
    if (
      this.persistPath &&
      (existsSync(this.persistPath) ||
        (this.sentinelPath && existsSync(this.sentinelPath)) ||
        (this.lockDbPath && existsSync(this.lockDbPath)))
    ) {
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

  private writeJsonExportAtomic(serialized: string): void {
    if (!this.persistPath) return;
    mkdirSync(dirname(this.persistPath), { recursive: true });
    const tmpPath = `${this.persistPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      writeFileSync(tmpPath, serialized, 'utf8');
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
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Atomic marketplace package registry export failed.');
      }
    } catch (err) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  }

  /**
   * Acquires a kernel-enforced SQLite `BEGIN IMMEDIATE` write lock on `${persistPath}.lock.sqlite`.
   * SQLite `COMMIT` is the single authoritative commit point: the snapshot, store identity,
   * generation, and pending export marker commit atomically inside SQLite first. Once `COMMIT`
   * succeeds, the committed result is preserved even if the derived JSON export fails; export
   * failures are reported separately via `getExportHealth()` and automatically repaired on the
   * next read or write without losing the committed generation.
   */
  private withKernelLock<T>(fn: () => T): T {
    if (!this.persistPath) return fn();
    const isOuter = this.lockDepth === 0;
    const db = isOuter ? this.ensureLockDb() : this.lockDb!;
    if (isOuter) {
      this.pendingJsonExport = null;
      try {
        db.exec('BEGIN IMMEDIATE');
      } catch {
        this.close();
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry is busy or locked; retry shortly.');
      }
    }
    this.lockDepth += 1;
    let committed = false;
    let pendingAfterCommit: {
      serialized: string;
      effectiveStoreId: string;
      commitSeq: number;
      initializedAt: string;
      createdNewSentinel: boolean;
    } | null = null;
    try {
      const res = fn();
      if (isOuter) {
        db.exec('COMMIT');
        committed = true;
        pendingAfterCommit = this.pendingJsonExport;
        this.pendingJsonExport = null;
        if (pendingAfterCommit) {
          this.storeId = pendingAfterCommit.effectiveStoreId;
          this.loadedCommitSeq = Math.max(this.loadedCommitSeq, pendingAfterCommit.commitSeq);
        }
      }
      if (isOuter && pendingAfterCommit) {
        this.finalizePendingExportAfterCommit(pendingAfterCommit);
      }
      return res;
    } catch (err) {
      if (isOuter && !committed) {
        const pending = this.pendingJsonExport;
        this.pendingJsonExport = null;
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore rollback error
        }
        // If an initial commit rolled back before any snapshot file existed, remove the newly
        // created sentinel so a failed initial commit leaves zero visible state on cold restart.
        if (
          pending?.createdNewSentinel &&
          this.sentinelPath &&
          existsSync(this.sentinelPath) &&
          !existsSync(this.persistPath)
        ) {
          try {
            unlinkSync(this.sentinelPath);
          } catch {
            // ignore cleanup error
          }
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

  /**
   * Single serialized routine shared by normal post-commit export AND pending-export repair.
   * Acquires `BEGIN IMMEDIATE` FIRST before touching JSON or sentinel files, reads the LATEST
   * committed SQLite snapshot and `pending_export_seq`, skips if already exported or superseded,
   * validates digest and storeId, atomically publishes both files, and conditionally clears only
   * that generation's pending marker. Never throws back into an already-committed mutation.
   */
  private executeSerializedPendingExport(options?: {
    minCommitSeq?: number;
    useOpenLockDb?: boolean;
  }): boolean {
    if (!this.persistPath || !this.lockDbPath) return false;
    const reuseOpenDb = Boolean(options?.useOpenLockDb && this.lockDb);
    let db: SqliteLockDbLike | null = reuseOpenDb ? this.lockDb : null;
    try {
      if (!db) {
        db = openKernelLockSqlite(this.lockDbPath, 1_500);
        if (!db) return false;
      }
      db.exec('BEGIN IMMEDIATE');
      let targetCommitSeq = 0;
      try {
        const snapRow = db
          .prepare('SELECT store_id, commit_seq, snapshot_sha256, snapshot_json FROM registry_snapshot WHERE id = 1')
          .get();
        const expRow = db
          .prepare('SELECT pending_export_seq, exported_seq FROM registry_export_state WHERE id = 1')
          .get();
        const pendingSeq = typeof expRow?.pending_export_seq === 'number' ? expRow.pending_export_seq : 0;
        const exportedSeq = typeof expRow?.exported_seq === 'number' ? expRow.exported_seq : 0;
        if (
          !snapRow ||
          typeof snapRow.store_id !== 'string' ||
          typeof snapRow.commit_seq !== 'number' ||
          typeof snapRow.snapshot_sha256 !== 'string' ||
          typeof snapRow.snapshot_json !== 'string' ||
          pendingSeq <= 0 ||
          pendingSeq !== snapRow.commit_seq ||
          exportedSeq >= snapRow.commit_seq
        ) {
          db.exec('COMMIT');
          return false;
        }
        targetCommitSeq = snapRow.commit_seq;
        // If a caller was delayed behind a newer generation that already committed and exported,
        // `pendingSeq === 0` above already exited; if a newer generation is still pending, we
        // export ONLY the latest committed generation (`snapRow.snapshot_json`), NEVER stale data.
        const computedSha = createHash('sha256').update(snapRow.snapshot_json, 'utf8').digest('hex');
        if (computedSha !== snapRow.snapshot_sha256.trim().toLowerCase()) {
          db.exec('ROLLBACK');
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Committed SQLite snapshot digest mismatch.');
        }
        const sentinel = this.readValidatedSentinel();
        if (!sentinel || sentinel.storeId !== snapRow.store_id.trim()) {
          db.exec('ROLLBACK');
          throw new Error(
            'MARKETPLACE_REGISTRY_UNAVAILABLE: Registry initialization sentinel does not match committed SQLite storeId.',
          );
        }
        this.writeJsonExportAtomic(snapRow.snapshot_json);
        this.writeSentinelAtomic({
          schemaVersion: 1,
          storeId: sentinel.storeId,
          initializedAt: sentinel.initializedAt,
          exportedSeq: targetCommitSeq,
        });
        db.prepare(
          `UPDATE registry_export_state
           SET pending_export_seq = CASE WHEN pending_export_seq = ? THEN 0 ELSE pending_export_seq END,
               exported_seq = CASE WHEN ? > exported_seq THEN ? ELSE exported_seq END,
               last_export_error = CASE WHEN pending_export_seq = ? THEN NULL ELSE last_export_error END,
               updated_at = ?
           WHERE id = 1`,
        ).run(targetCommitSeq, targetCommitSeq, targetCommitSeq, targetCommitSeq, new Date().toISOString());
        db.exec('COMMIT');
        this.lastExportError = null;
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastExportError = msg;
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        if (targetCommitSeq > 0) {
          try {
            db.exec('BEGIN IMMEDIATE');
            try {
              db.prepare(
                `UPDATE registry_export_state
                 SET last_export_error = ?, updated_at = ?
                 WHERE id = 1 AND pending_export_seq = ?`,
              ).run(msg.slice(0, 400), new Date().toISOString(), targetCommitSeq);
              db.exec('COMMIT');
            } catch {
              try {
                db.exec('ROLLBACK');
              } catch {
                // ignore
              }
            }
          } catch {
            // Best-effort diagnostics only; authoritative SQLite snapshot remains committed.
          }
        }
        return false;
      }
    } catch {
      return false;
    } finally {
      if (!reuseOpenDb && db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * Executes the derived JSON export AFTER SQLite `COMMIT` has already succeeded via the unified
   * serialized export routine. Never overwrites a newer generation and never throws back into
   * an already-committed mutation.
   */
  private finalizePendingExportAfterCommit(pending: {
    serialized: string;
    effectiveStoreId: string;
    commitSeq: number;
    initializedAt: string;
  }): void {
    this.executeSerializedPendingExport({ minCommitSeq: pending.commitSeq, useOpenLockDb: true });
  }

  /**
   * Serializes repair of a pending SQLite export with concurrent writers, exporting ONLY the
   * latest committed SQLite generation and clearing `pending_export_seq` conditionally.
   */
  private repairPendingExportSerialized(): boolean {
    if (this.lockDepth > 0) return false;
    return this.executeSerializedPendingExport({ useOpenLockDb: false });
  }

  /** Reports derived JSON export health without mutating registry state. */
  getExportHealth(): {
    commitSeq: number;
    exportedSeq: number;
    pendingExportSeq: number;
    lastExportError: string | null;
  } {
    const meta = this.readLockDbMeta();
    return {
      commitSeq: meta?.commitSeq ?? 0,
      exportedSeq: meta?.exportedSeq ?? 0,
      pendingExportSeq: meta?.pendingExportSeq ?? 0,
      lastExportError: meta?.lastExportError ?? this.lastExportError,
    };
  }

  private assertBackupPathsDisjoint(srcBase: string, destBase: string): void {
    const variants = [
      '',
      '.initialized',
      '.lock.sqlite',
      '.lock.sqlite-wal',
      '.lock.sqlite-shm',
      '.backup-reservation',
      '.backup-complete',
    ];
    const canonicalizePath = (p: string): string => {
      const abs = resolve(p);
      let resolved = abs;
      try {
        if (existsSync(abs)) {
          resolved = realpathSync(abs);
        } else {
          const parent = dirname(abs);
          if (existsSync(parent)) {
            resolved = join(realpathSync(parent), basename(abs));
          }
        }
      } catch {
        // fall back to resolve(p)
      }
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const fileIdentity = (p: string): string | null => {
      try {
        if (!existsSync(p)) return null;
        const st = statSync(p);
        return st.ino ? `${st.dev}:${st.ino}` : null;
      } catch {
        return null;
      }
    };

    const srcPaths = variants.map((ext) => `${srcBase}${ext}`);
    const dstPaths = variants.map((ext) => `${destBase}${ext}`);
    const srcCanon = new Set(srcPaths.map(canonicalizePath));
    const srcInodes = new Set(srcPaths.map(fileIdentity).filter((v): v is string => Boolean(v)));

    for (const dp of dstPaths) {
      if (srcCanon.has(canonicalizePath(dp))) {
        throw new Error(
          'BACKUP_DESTINATION_CONFLICT: Backup destination aliases or overlaps the source registry path.',
        );
      }
      const ino = fileIdentity(dp);
      if (ino && srcInodes.has(ino)) {
        throw new Error(
          'BACKUP_DESTINATION_CONFLICT: Backup destination resolves to the same file as the source registry.',
        );
      }
    }
  }

  /**
   * Read-only integrity validator shared by `isCompletedBackup()` and `selectLatestCompletedBackup()`.
   * Cross-checks reservation absence, completion manifest, sentinel, SQLite metadata/snapshot/export-state,
   * recomputed snapshot SHA-256, listing artifact digests, reputation backing proofs, and exported JSON
   * (when `pendingExportSeq === 0`), while preserving valid pending SQLite exports without requiring JSON.
   */
  private static validateCompletedBackupCandidate(
    destPersistPath: string,
    expectedStoreId?: string,
  ):
    | { ok: true; entry: CompletedBackupCandidateMetadata }
    | { ok: false; reason: string; manifestStoreId?: string; manifestCommitSeq?: number } {
    if (!destPersistPath || !destPersistPath.trim()) {
      return { ok: false, reason: 'invalid_path' };
    }
    const reservePath = `${destPersistPath}.backup-reservation`;
    const completePath = `${destPersistPath}.backup-complete`;
    if (existsSync(reservePath)) {
      return { ok: false, reason: 'reservation_present' };
    }
    if (!existsSync(completePath)) {
      return { ok: false, reason: 'completion_marker_missing' };
    }

    let manifestStoreId: string | undefined;
    let manifestCommitSeq: number | undefined;
    try {
      const rawMarker = readFileSync(completePath, 'utf8').trim();
      const parsedMarker = JSON.parse(rawMarker) as Record<string, unknown>;
      if (
        !isPlainRecord(parsedMarker) ||
        parsedMarker.schemaVersion !== 1 ||
        typeof parsedMarker.storeId !== 'string' ||
        !parsedMarker.storeId.trim() ||
        typeof parsedMarker.commitSeq !== 'number' ||
        !Number.isInteger(parsedMarker.commitSeq) ||
        parsedMarker.commitSeq <= 0 ||
        typeof parsedMarker.pendingExportSeq !== 'number' ||
        !Number.isInteger(parsedMarker.pendingExportSeq) ||
        parsedMarker.pendingExportSeq < 0 ||
        typeof parsedMarker.snapshotSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/i.test(parsedMarker.snapshotSha256) ||
        typeof parsedMarker.completedAt !== 'string' ||
        !parsedMarker.completedAt.trim()
      ) {
        return { ok: false, reason: 'completion_marker_malformed' };
      }

      const storeId = parsedMarker.storeId.trim();
      const commitSeq = parsedMarker.commitSeq;
      const pendingExportSeq = parsedMarker.pendingExportSeq;
      const snapshotSha256 = parsedMarker.snapshotSha256.trim().toLowerCase();
      const completedAt = parsedMarker.completedAt.trim();
      manifestStoreId = storeId;
      manifestCommitSeq = commitSeq;

      if (expectedStoreId && storeId !== expectedStoreId.trim()) {
        return { ok: false, reason: 'store_id_mismatch', manifestStoreId, manifestCommitSeq };
      }
      if (pendingExportSeq !== 0 && pendingExportSeq !== commitSeq) {
        return { ok: false, reason: 'pending_export_seq_invalid', manifestStoreId, manifestCommitSeq };
      }

      const lockDbPath = `${destPersistPath}.lock.sqlite`;
      const sentinelPath = `${destPersistPath}.initialized`;
      if (!existsSync(lockDbPath)) {
        return { ok: false, reason: 'sqlite_missing', manifestStoreId, manifestCommitSeq };
      }
      if (!existsSync(sentinelPath)) {
        return { ok: false, reason: 'sentinel_missing', manifestStoreId, manifestCommitSeq };
      }
      if (pendingExportSeq === 0 && !existsSync(destPersistPath)) {
        return { ok: false, reason: 'json_missing', manifestStoreId, manifestCommitSeq };
      }

      // 1. Validate initialization sentinel strictly read-only
      let sentinelParsed: unknown;
      try {
        sentinelParsed = JSON.parse(readFileSync(sentinelPath, 'utf8').trim());
      } catch {
        return { ok: false, reason: 'sentinel_corrupted', manifestStoreId, manifestCommitSeq };
      }
      if (
        !isPlainRecord(sentinelParsed) ||
        sentinelParsed.schemaVersion !== 1 ||
        typeof sentinelParsed.storeId !== 'string' ||
        sentinelParsed.storeId.trim() !== storeId ||
        typeof sentinelParsed.initializedAt !== 'string' ||
        !sentinelParsed.initializedAt.trim()
      ) {
        return { ok: false, reason: 'sentinel_mismatch', manifestStoreId, manifestCommitSeq };
      }
      if (pendingExportSeq === 0) {
        if (sentinelParsed.exportedSeq !== commitSeq) {
          return { ok: false, reason: 'sentinel_generation_mismatch', manifestStoreId, manifestCommitSeq };
        }
      } else if (
        sentinelParsed.exportedSeq !== undefined &&
        (typeof sentinelParsed.exportedSeq !== 'number' ||
          !Number.isInteger(sentinelParsed.exportedSeq) ||
          sentinelParsed.exportedSeq < 0 ||
          sentinelParsed.exportedSeq >= commitSeq)
      ) {
        return { ok: false, reason: 'sentinel_pending_generation_invalid', manifestStoreId, manifestCommitSeq };
      }

      // 2. Validate SQLite snapshot strictly read-only (zero writes / WAL sidecars)
      let db: SqliteLockDbLike | null = null;
      let snapshotJson: string;
      try {
        db = openKernelLockSqlite(lockDbPath, 500, { skipSchemaInit: true, readOnly: true });
        if (!db) {
          return { ok: false, reason: 'sqlite_unavailable', manifestStoreId, manifestCommitSeq };
        }
        const metaRow = db.prepare('SELECT store_id, commit_seq FROM registry_lock_meta WHERE id = 1').get();
        const snapRow = db
          .prepare('SELECT store_id, commit_seq, snapshot_sha256, snapshot_json FROM registry_snapshot WHERE id = 1')
          .get();
        const expRow = db
          .prepare('SELECT store_id, pending_export_seq FROM registry_export_state WHERE id = 1')
          .get();
        const dbPendingSeq =
          expRow && typeof expRow.pending_export_seq === 'number' ? expRow.pending_export_seq : 0;
        if (
          !metaRow ||
          typeof metaRow.store_id !== 'string' ||
          metaRow.store_id.trim() !== storeId ||
          metaRow.commit_seq !== commitSeq ||
          !snapRow ||
          typeof snapRow.store_id !== 'string' ||
          snapRow.store_id.trim() !== storeId ||
          snapRow.commit_seq !== commitSeq ||
          typeof snapRow.snapshot_sha256 !== 'string' ||
          snapRow.snapshot_sha256.trim().toLowerCase() !== snapshotSha256 ||
          typeof snapRow.snapshot_json !== 'string' ||
          (expRow && typeof expRow.store_id === 'string' && expRow.store_id.trim() !== storeId) ||
          dbPendingSeq !== pendingExportSeq
        ) {
          return { ok: false, reason: 'sqlite_metadata_mismatch', manifestStoreId, manifestCommitSeq };
        }
        snapshotJson = snapRow.snapshot_json;
      } catch {
        return { ok: false, reason: 'sqlite_corrupted', manifestStoreId, manifestCommitSeq };
      } finally {
        if (db) {
          try {
            db.close();
          } catch {
            // ignore
          }
        }
      }

      // 3. Recompute snapshot digest and validate snapshot payload structure, artifacts, and reputation
      const actualSnapSha = createHash('sha256').update(snapshotJson, 'utf8').digest('hex');
      if (actualSnapSha !== snapshotSha256) {
        return { ok: false, reason: 'snapshot_digest_mismatch', manifestStoreId, manifestCommitSeq };
      }
      let parsedSnap: PersistedMarketplaceRegistrySnapshot;
      try {
        parsedSnap = JSON.parse(snapshotJson) as PersistedMarketplaceRegistrySnapshot;
      } catch {
        return { ok: false, reason: 'snapshot_json_corrupted', manifestStoreId, manifestCommitSeq };
      }
      if (
        !isPlainRecord(parsedSnap) ||
        parsedSnap.schema !== 'agent-os-marketplace-registry/v1' ||
        parsedSnap.storeId !== storeId ||
        parsedSnap.commitSeq !== commitSeq ||
        !Array.isArray(parsedSnap.listings) ||
        !isPlainRecord(parsedSnap.slugGenerations) ||
        !Array.isArray(parsedSnap.revokedPublisherDids) ||
        !Array.isArray(parsedSnap.revokedArtifactSha256s) ||
        !isPlainRecord(parsedSnap.activePublisherKeys) ||
        typeof parsedSnap.revocationsUpdatedAt !== 'string' ||
        !parsedSnap.revocationsUpdatedAt.trim()
      ) {
        return { ok: false, reason: 'snapshot_payload_invalid', manifestStoreId, manifestCommitSeq };
      }
      for (const listing of parsedSnap.listings) {
        if (
          !isPlainRecord(listing) ||
          typeof listing.artifactContent !== 'string' ||
          !isPlainRecord(listing.manifest) ||
          typeof listing.manifest.artifactSha256 !== 'string'
        ) {
          return { ok: false, reason: 'snapshot_listing_invalid', manifestStoreId, manifestCommitSeq };
        }
        const artSha = createHash('sha256').update(listing.artifactContent, 'utf8').digest('hex');
        if (artSha !== listing.manifest.artifactSha256.trim().toLowerCase()) {
          return { ok: false, reason: 'snapshot_artifact_digest_mismatch', manifestStoreId, manifestCommitSeq };
        }
        const proofs = parsedSnap.proofsByListingId?.[listing.listingId] ?? [];
        validatePersistedListingReputation(listing, proofs);
      }

      // 4. When clean (`pendingExportSeq === 0`), verify exported JSON matches SQLite snapshot & digest
      if (pendingExportSeq === 0) {
        let rawJson: string;
        try {
          rawJson = readFileSync(destPersistPath, 'utf8');
        } catch {
          return { ok: false, reason: 'json_unreadable', manifestStoreId, manifestCommitSeq };
        }
        const jsonSha = createHash('sha256').update(rawJson, 'utf8').digest('hex');
        if (jsonSha !== snapshotSha256 || rawJson !== snapshotJson) {
          return { ok: false, reason: 'json_digest_mismatch', manifestStoreId, manifestCommitSeq };
        }
      }

      return {
        ok: true,
        entry: {
          persistPath: destPersistPath,
          storeId,
          commitSeq,
          pendingExportSeq,
          snapshotSha256,
          completedAt,
        },
      };
    } catch {
      return { ok: false, reason: 'validation_error', manifestStoreId, manifestCommitSeq };
    }
  }

  /**
   * Returns true only when `destPersistPath` passes full read-only integrity validation
   * across its completion manifest, sentinel, SQLite metadata/snapshot/export-state,
   * recomputed snapshot digest, and exported JSON (when `pendingExportSeq === 0`),
   * with no lingering `.backup-reservation` marker.
   */
  static isCompletedBackup(destPersistPath: string, options?: { expectedStoreId?: string }): boolean {
    return LiveMarketplaceRegistry.validateCompletedBackupCandidate(destPersistPath, options?.expectedStoreId).ok;
  }

  /**
   * Selects the highest-generation verified completed backup from `candidates`, ignoring any
   * incomplete, reserved, damaged, or wrong-store destinations. Surfaces all skipped candidates
   * and any skipped equal/higher generations on the returned object so operators can inspect
   * degraded newer generations before restoring an older copy. Returns `null` if none qualify,
   * if verified candidates span multiple distinct stores without `expectedStoreId`, or if two
   * verified candidates at the highest generation have divergent snapshot digests.
   */
  static selectLatestCompletedBackup(
    candidates: string[],
    options?: { expectedStoreId?: string },
  ): SelectedCompletedBackup | null {
    const valid: CompletedBackupCandidateMetadata[] = [];
    const skippedCandidates: SkippedBackupCandidate[] = [];

    for (const candidate of candidates) {
      const check = LiveMarketplaceRegistry.validateCompletedBackupCandidate(candidate, options?.expectedStoreId);
      if (check.ok) {
        valid.push(check.entry);
      } else {
        skippedCandidates.push({
          persistPath: candidate,
          reason: check.reason,
          ...(check.manifestStoreId ? { manifestStoreId: check.manifestStoreId } : {}),
          ...(check.manifestCommitSeq !== undefined ? { manifestCommitSeq: check.manifestCommitSeq } : {}),
        });
      }
    }

    if (valid.length === 0) return null;

    const distinctStores = new Set(valid.map((v) => v.storeId));
    if (!options?.expectedStoreId && distinctStores.size > 1) {
      return null;
    }

    let best = valid[0]!;
    for (const entry of valid.slice(1)) {
      if (entry.commitSeq > best.commitSeq) {
        best = entry;
      }
    }

    if (valid.some((v) => v.commitSeq === best.commitSeq && v.snapshotSha256 !== best.snapshotSha256)) {
      return null;
    }

    const skippedHigherGenerations = skippedCandidates.filter(
      (s) =>
        (!s.manifestStoreId || s.manifestStoreId === best.storeId) &&
        (s.manifestCommitSeq === undefined || s.manifestCommitSeq >= best.commitSeq),
    );

    return {
      ...best,
      skippedCandidates,
      skippedHigherGenerations,
    };
  }

  /**
   * Creates a self-consistent, WAL-consistent online SQLite backup (`VACUUM INTO`) into a fresh,
   * immutable destination protected by an atomic cross-process reservation (`O_CREAT | O_EXCL`).
   *
   * Refuses any destination aliasing the source or reusing an existing backup/registry path before
   * mutating any files (preserving all earlier backups intact). Derives sentinel, derived JSON
   * export, and completion manifest strictly from the completed staged SQLite snapshot, validates
   * the staged copy, publishes under the exclusive reservation, verifies the reopened final
   * destination against the staged snapshot, writes `.backup-complete` last, and releases the
   * reservation only on clean completion (leaving interrupted reservations distinguishable from
   * completed backups).
   */
  createConsistentBackup(destPersistPath: string): {
    storeId: string;
    commitSeq: number;
    pendingExportSeq: number;
  } {
    if (!this.persistPath || !this.lockDbPath || !this.sentinelPath) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Registry persistence path not configured.');
    }
    if (!destPersistPath || !destPersistPath.trim()) {
      throw new Error('BACKUP_DESTINATION_CONFLICT: Backup destination path is required.');
    }
    // Reject source/destination alias or overlap BEFORE touching any filesystem path!
    this.assertBackupPathsDisjoint(this.persistPath, destPersistPath);

    const pathExistsOrSymlink = (p: string): boolean => {
      try {
        lstatSync(p);
        return true;
      } catch (err: any) {
        if (err?.code === 'ENOENT') return false;
        return true;
      }
    };

    const destLockDb = `${destPersistPath}.lock.sqlite`;
    const destSentinel = `${destPersistPath}.initialized`;
    const destReservePath = `${destPersistPath}.backup-reservation`;
    const destCompletePath = `${destPersistPath}.backup-complete`;
    const destComponents = [
      destPersistPath,
      destSentinel,
      destLockDb,
      `${destLockDb}-wal`,
      `${destLockDb}-shm`,
      destCompletePath,
    ];

    // Pre-check destination freshness before writing even a reservation file so existing
    // backups or live registries are never touched.
    if (pathExistsOrSymlink(destReservePath)) {
      throw new Error(
        'BACKUP_DESTINATION_CONFLICT: Backup destination is already reserved or incomplete. Choose a fresh destination path.',
      );
    }
    for (const component of destComponents) {
      if (pathExistsOrSymlink(component)) {
        throw new Error(
          'BACKUP_DESTINATION_EXISTS: Backup destination already exists. Use a fresh immutable destination path to preserve prior backups.',
        );
      }
    }

    const sourceSentinel = this.readValidatedSentinel();
    const sourceMeta = this.readLockDbMeta();
    if (!sourceSentinel || !sourceMeta || sourceMeta.commitSeq <= 0 || sourceMeta.storeId !== sourceSentinel.storeId) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Cannot back up an uninitialized or inconsistent registry.');
    }

    const destDir = dirname(resolve(destPersistPath));
    mkdirSync(destDir, { recursive: true });

    // Atomically reserve the fresh destination across processes (`O_CREAT | O_EXCL`).
    let reservedByUs = false;
    try {
      const fd = openSync(destReservePath, 'wx');
      try {
        const meta = JSON.stringify({
          schemaVersion: 1,
          pid: process.pid,
          reservedAt: new Date().toISOString(),
        });
        writeSync(fd, meta, null, 'utf8');
      } finally {
        closeSync(fd);
      }
      reservedByUs = true;
    } catch (err: any) {
      if (err?.code === 'EEXIST') {
        throw new Error(
          'BACKUP_DESTINATION_CONFLICT: Backup destination is already reserved by another backup operation.',
        );
      }
      throw new Error(
        `MARKETPLACE_REGISTRY_UNAVAILABLE: Unable to reserve backup destination (${err?.code || 'IO_ERROR'}).`,
      );
    }

    let stageDir: string | null = null;
    let publicationStarted = false;
    let publicationCompleted = false;

    try {
      // Re-verify every destination component under the exclusive reservation.
      for (const component of destComponents) {
        if (pathExistsOrSymlink(component)) {
          throw new Error(
            'BACKUP_DESTINATION_EXISTS: Backup destination already exists. Use a fresh immutable destination path to preserve prior backups.',
          );
        }
      }

      stageDir = mkdtempSync(join(destDir, '.aos-mkt-backup-stage-'));
      const stageBase = join(stageDir, 'staged.json');
      const stageDb = `${stageBase}.lock.sqlite`;
      const stageSentinel = `${stageBase}.initialized`;

      // 1. Atomic WAL-consistent SQLite online backup into isolated staging directory
      let srcDb: SqliteLockDbLike | null = null;
      try {
        srcDb = openKernelLockSqlite(this.lockDbPath, 1_500, { skipSchemaInit: true });
        if (!srcDb) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: SQLite online backup is unavailable.');
        }
        const escapedStageDb = stageDb.replace(/'/g, "''");
        srcDb.exec(`VACUUM INTO '${escapedStageDb}'`);
      } finally {
        if (srcDb) {
          try {
            srcDb.close();
          } catch {
            // ignore
          }
        }
      }

      // 2. Derive ALL metadata, sentinel, and derived JSON strictly from the completed `stageDb`!
      let copiedDb: SqliteLockDbLike | null = null;
      let copiedStoreId: string;
      let copiedCommitSeq: number;
      let copiedSnapshotSha: string;
      let copiedSnapshotJson: string;
      let copiedPendingSeq: number;
      try {
        copiedDb = openKernelLockSqlite(stageDb, 500, { skipSchemaInit: true });
        if (!copiedDb) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Staged backup SQLite snapshot cannot be opened.');
        }
        const metaRow = copiedDb.prepare('SELECT store_id, commit_seq FROM registry_lock_meta WHERE id = 1').get();
        const snapRow = copiedDb
          .prepare('SELECT store_id, commit_seq, snapshot_sha256, snapshot_json FROM registry_snapshot WHERE id = 1')
          .get();
        const expRow = copiedDb
          .prepare('SELECT store_id, pending_export_seq FROM registry_export_state WHERE id = 1')
          .get();
        if (
          !metaRow ||
          typeof metaRow.store_id !== 'string' ||
          typeof metaRow.commit_seq !== 'number' ||
          metaRow.commit_seq <= 0 ||
          !snapRow ||
          typeof snapRow.store_id !== 'string' ||
          snapRow.store_id.trim() !== metaRow.store_id.trim() ||
          typeof snapRow.commit_seq !== 'number' ||
          snapRow.commit_seq !== metaRow.commit_seq ||
          typeof snapRow.snapshot_sha256 !== 'string' ||
          typeof snapRow.snapshot_json !== 'string'
        ) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Staged backup SQLite snapshot is incomplete or inconsistent.');
        }
        copiedStoreId = metaRow.store_id.trim();
        copiedCommitSeq = metaRow.commit_seq;
        copiedSnapshotSha = snapRow.snapshot_sha256.trim().toLowerCase();
        copiedSnapshotJson = snapRow.snapshot_json;
        copiedPendingSeq =
          expRow && typeof expRow.pending_export_seq === 'number' ? expRow.pending_export_seq : 0;
        if (expRow && typeof expRow.store_id === 'string' && expRow.store_id.trim() !== copiedStoreId) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Staged backup export state storeId mismatch.');
        }
      } finally {
        if (copiedDb) {
          try {
            copiedDb.close();
          } catch {
            // ignore
          }
        }
      }

      if (copiedStoreId !== sourceSentinel.storeId) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Staged backup storeId does not match source sentinel.');
      }
      const actualSha = createHash('sha256').update(copiedSnapshotJson, 'utf8').digest('hex');
      if (actualSha !== copiedSnapshotSha) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Staged backup snapshot digest verification failed.');
      }
      const parsedCopied = JSON.parse(copiedSnapshotJson) as PersistedMarketplaceRegistrySnapshot;
      if (
        !isPlainRecord(parsedCopied) ||
        parsedCopied.storeId !== copiedStoreId ||
        parsedCopied.commitSeq !== copiedCommitSeq
      ) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Staged backup payload does not match committed metadata.');
      }

      // 3. Write matched sentinel and derived JSON (when clean) strictly from `stageDb`
      const stagedSentinelObj: RegistryInitSentinel = {
        schemaVersion: 1,
        storeId: copiedStoreId,
        initializedAt: sourceSentinel.initializedAt,
        ...(copiedPendingSeq === 0 ? { exportedSeq: copiedCommitSeq } : {}),
      };
      writeFileSync(stageSentinel, JSON.stringify(stagedSentinelObj, null, 2), 'utf8');
      if (copiedPendingSeq === 0) {
        writeFileSync(stageBase, copiedSnapshotJson, 'utf8');
      }
      const completeManifest = {
        schemaVersion: 1,
        storeId: copiedStoreId,
        commitSeq: copiedCommitSeq,
        pendingExportSeq: copiedPendingSeq,
        snapshotSha256: copiedSnapshotSha,
        completedAt: new Date().toISOString(),
      };

      // 4. Verify the staged backup opens & passes full integrity validation before touching destination!
      if (copiedPendingSeq === 0) {
        const verifyStage = new LiveMarketplaceRegistry({ persistPath: stageBase });
        try {
          verifyStage.syncFromDisk({ strict: true });
        } finally {
          verifyStage.close();
        }
      } else {
        if (parsedCopied.schema !== 'agent-os-marketplace-registry/v1' || !Array.isArray(parsedCopied.listings)) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Staged backup snapshot schema is invalid.');
        }
        for (const listing of parsedCopied.listings) {
          const artSha = createHash('sha256').update(listing.artifactContent, 'utf8').digest('hex');
          if (artSha !== listing.manifest.artifactSha256.trim().toLowerCase()) {
            throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Staged backup artifact digest mismatch.');
          }
          const proofs = parsedCopied.proofsByListingId?.[listing.listingId] ?? [];
          validatePersistedListingReputation(listing, proofs);
        }
      }

      // 5. Publish validated staged backup into the reserved fresh destination (never touching prior backups).
      publicationStarted = true;
      renameSync(stageDb, destLockDb);
      renameSync(stageSentinel, destSentinel);
      if (copiedPendingSeq === 0) {
        renameSync(stageBase, destPersistPath);
      }

      // 6. Keep the destination private (reservation still held) while verifying published files
      //    and performing full internal cold-restore validation BEFORE the single atomic commit point.
      let publishedDb: SqliteLockDbLike | null = null;
      try {
        publishedDb = openKernelLockSqlite(destLockDb, 500, { skipSchemaInit: true, readOnly: true });
        if (!publishedDb) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Published backup SQLite snapshot cannot be reopened.');
        }
        const pubMeta = publishedDb.prepare('SELECT store_id, commit_seq FROM registry_lock_meta WHERE id = 1').get();
        const pubSnap = publishedDb
          .prepare('SELECT store_id, commit_seq, snapshot_sha256, snapshot_json FROM registry_snapshot WHERE id = 1')
          .get();
        if (
          !pubMeta ||
          typeof pubMeta.store_id !== 'string' ||
          pubMeta.store_id.trim() !== copiedStoreId ||
          pubMeta.commit_seq !== copiedCommitSeq ||
          !pubSnap ||
          typeof pubSnap.store_id !== 'string' ||
          pubSnap.store_id.trim() !== copiedStoreId ||
          pubSnap.commit_seq !== copiedCommitSeq ||
          typeof pubSnap.snapshot_sha256 !== 'string' ||
          pubSnap.snapshot_sha256.trim().toLowerCase() !== copiedSnapshotSha ||
          pubSnap.snapshot_json !== copiedSnapshotJson
        ) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Published backup SQLite contents do not match staged snapshot.');
        }
      } finally {
        if (publishedDb) {
          try {
            publishedDb.close();
          } catch {
            // ignore
          }
        }
      }
      const pubSentinelParsed = JSON.parse(readFileSync(destSentinel, 'utf8')) as Record<string, unknown>;
      if (
        !isPlainRecord(pubSentinelParsed) ||
        pubSentinelParsed.storeId !== copiedStoreId ||
        (copiedPendingSeq === 0 && pubSentinelParsed.exportedSeq !== copiedCommitSeq)
      ) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Published backup sentinel does not match staged snapshot.');
      }
      if (copiedPendingSeq === 0) {
        const pubJsonRaw = readFileSync(destPersistPath, 'utf8');
        const pubJsonSha = createHash('sha256').update(pubJsonRaw, 'utf8').digest('hex');
        if (pubJsonSha !== copiedSnapshotSha || pubJsonRaw !== copiedSnapshotJson) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Published backup JSON does not match staged snapshot.');
        }
        const verifyFinal = new LiveMarketplaceRegistry({ persistPath: destPersistPath });
        try {
          verifyFinal.syncFromDiskInternal(true);
          const finalHealth = verifyFinal.getExportHealth();
          const expectedArtRev = [...(parsedCopied.revokedArtifactSha256s || [])].sort();
          const actualArtRev = Array.from(verifyFinal.revokedArtifactSha256s).sort();
          const expectedPubRev = [...(parsedCopied.revokedPublisherDids || [])].sort();
          const actualPubRev = Array.from(verifyFinal.revokedPublisherDids).sort();
          const expectedSlugs = (parsedCopied.listings || []).map((l) => `${l.slug}:${l.listingId}:${l.revision}`).sort();
          const actualSlugs = Array.from(verifyFinal.listings.values())
            .map((l) => `${l.slug}:${l.listingId}:${l.revision}`)
            .sort();
          if (
            verifyFinal.storeId !== copiedStoreId ||
            finalHealth.commitSeq !== copiedCommitSeq ||
            JSON.stringify(actualArtRev) !== JSON.stringify(expectedArtRev) ||
            JSON.stringify(actualPubRev) !== JSON.stringify(expectedPubRev) ||
            JSON.stringify(actualSlugs) !== JSON.stringify(expectedSlugs)
          ) {
            throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Final backup cold-restore verification failed.');
          }
        } finally {
          verifyFinal.close();
        }
      }

      // 7. Single atomic commit point: write validated completion manifest into our owned reservation
      //    file and atomically rename `.backup-reservation` -> `.backup-complete` on the same filesystem.
      //    Before this rename all normal readers and selectors refuse the destination; immediately after
      //    this rename the reservation is gone and every reader and selector accepts the backup with
      //    zero post-commit cleanup step that could invalidate reported success.
      writeFileSync(destReservePath, JSON.stringify(completeManifest, null, 2), 'utf8');
      renameSync(destReservePath, destCompletePath);
      publicationCompleted = true;

      return {
        storeId: copiedStoreId,
        commitSeq: copiedCommitSeq,
        pendingExportSeq: copiedPendingSeq,
      };
    } finally {
      if (stageDir) {
        try {
          rmSync(stageDir, { recursive: true, force: true });
        } catch {
          // ignore staging cleanup error
        }
      }
      // Remove our reservation ONLY when publication never mutated the destination.
      // When publication succeeded, `renameSync(destReservePath, destCompletePath)` already
      // consumed the reservation atomically. When publication failed mid-flight, the reservation
      // intentionally remains on disk so readers, selectors, and future writers reject reuse.
      if (reservedByUs && !publicationStarted && !publicationCompleted) {
        try {
          if (existsSync(destReservePath)) unlinkSync(destReservePath);
        } catch {
          // ignore reservation cleanup error
        }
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
    const exportedSeq =
      typeof parsed.exportedSeq === 'number' && Number.isInteger(parsed.exportedSeq) && parsed.exportedSeq >= 0
        ? parsed.exportedSeq
        : undefined;
    if (parsed.exportedSeq !== undefined && exportedSeq === undefined) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Registry initialization sentinel exportedSeq is malformed.');
    }
    return {
      schemaVersion: 1,
      storeId: parsed.storeId.trim(),
      initializedAt: parsed.initializedAt.trim(),
      ...(exportedSeq !== undefined ? { exportedSeq } : {}),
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

  private readLockDbMeta(): {
    storeId: string;
    commitSeq: number;
    snapshotSha256?: string;
    snapshotJson?: string;
    pendingExportSeq: number;
    exportedSeq: number;
    lastExportError: string | null;
  } | null {
    if (!this.lockDbPath) return null;
    const queryDb = (db: SqliteLockDbLike) => {
      const row = db
        .prepare('SELECT store_id, commit_seq FROM registry_lock_meta WHERE id = 1')
        .get();
      if (!row || typeof row.store_id !== 'string' || typeof row.commit_seq !== 'number') {
        return null;
      }
      let snapshotSha256: string | undefined;
      let snapshotJson: string | undefined;
      try {
        const snapRow = db
          .prepare('SELECT store_id, commit_seq, snapshot_sha256, snapshot_json FROM registry_snapshot WHERE id = 1')
          .get();
        if (snapRow) {
          if (
            typeof snapRow.store_id !== 'string' ||
            snapRow.store_id.trim() !== row.store_id.trim() ||
            typeof snapRow.commit_seq !== 'number' ||
            snapRow.commit_seq !== row.commit_seq ||
            typeof snapRow.snapshot_sha256 !== 'string' ||
            typeof snapRow.snapshot_json !== 'string'
          ) {
            throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Committed SQLite snapshot metadata is inconsistent.');
          }
          snapshotSha256 = snapRow.snapshot_sha256.trim().toLowerCase();
          snapshotJson = snapRow.snapshot_json;
        }
      } catch (err: any) {
        if (String(err?.message || '').includes('MARKETPLACE_REGISTRY_UNAVAILABLE')) {
          throw err;
        }
        // Older lock DB without registry_snapshot table
      }
      let pendingExportSeq = 0;
      let exportedSeq = 0;
      let lastExportError: string | null = null;
      try {
        const expRow = db
          .prepare('SELECT store_id, pending_export_seq, exported_seq, last_export_error FROM registry_export_state WHERE id = 1')
          .get();
        if (expRow) {
          if (typeof expRow.store_id === 'string' && expRow.store_id.trim() !== row.store_id.trim()) {
            throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Export state storeId does not match lock metadata.');
          }
          pendingExportSeq = typeof expRow.pending_export_seq === 'number' ? expRow.pending_export_seq : 0;
          exportedSeq = typeof expRow.exported_seq === 'number' ? expRow.exported_seq : 0;
          lastExportError = typeof expRow.last_export_error === 'string' ? expRow.last_export_error : null;
        }
      } catch (err: any) {
        if (String(err?.message || '').includes('MARKETPLACE_REGISTRY_UNAVAILABLE')) {
          throw err;
        }
        // Older lock DB without registry_export_state table
      }
      return {
        storeId: row.store_id.trim(),
        commitSeq: row.commit_seq,
        ...(snapshotSha256 ? { snapshotSha256 } : {}),
        ...(snapshotJson !== undefined ? { snapshotJson } : {}),
        pendingExportSeq,
        exportedSeq,
        lastExportError,
      };
    };
    if (this.lockDb) {
      try {
        return queryDb(this.lockDb);
      } catch (err: any) {
        if (String(err?.message || '').includes('MARKETPLACE_REGISTRY_UNAVAILABLE')) throw err;
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Registry lock metadata is unreadable.');
      }
    }
    if (!existsSync(this.lockDbPath)) return null;
    let tempDb: SqliteLockDbLike | null = null;
    try {
      tempDb = openKernelLockSqlite(this.lockDbPath, 500, { skipSchemaInit: true });
      if (!tempDb) return null;
      return queryDb(tempDb);
    } catch (err: any) {
      if (String(err?.message || '').includes('MARKETPLACE_REGISTRY_UNAVAILABLE')) throw err;
      if (String(err?.message || '').includes('no such table')) {
        return null;
      }
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Registry lock metadata is unreadable.');
    } finally {
      if (tempDb) {
        try {
          tempDb.close();
        } catch {
          // ignore
        }
      }
    }
  }

  private clearInMemoryState(): void {
    this.listings.clear();
    this.slugGenerations.clear();
    this.proofsByListingId.clear();
    this.archivedProofsByListingId.clear();
    this.proofAttributions.clear();
    this.retiredListingsBySlug.clear();
    this.revokedPublisherDids.clear();
    this.revokedArtifactSha256s.clear();
    this.activePublisherKeys.clear();
    this.loadedCommitSeq = 0;
  }

  private hasRetiredPriorIncarnation(slug: string, currentListingId?: string): boolean {
    const retired = this.retiredListingsBySlug.get(slug);
    if (retired) {
      for (const lid of retired) {
        if (!currentListingId || lid !== currentListingId) return true;
      }
    }
    for (const [lid, proofs] of this.archivedProofsByListingId.entries()) {
      if (lid === currentListingId) continue;
      if (proofs.some((p) => p?.packageId === slug)) return true;
    }
    return false;
  }

  private buildClaimedProofOwners(): Map<string, ClaimedProofOwner> {
    const owners = new Map<string, ClaimedProofOwner>();
    const addOwner = (key: string, owner: ClaimedProofOwner) => {
      if (!key || owners.has(key)) return;
      owners.set(key, owner);
    };
    for (const [key, rec] of this.proofAttributions.entries()) {
      const owner: ClaimedProofOwner = {
        listingId: rec.listingId,
        publisherDid: rec.publisherDid,
        artifactSha256: rec.artifactSha256.trim().toLowerCase(),
        packageId: rec.packageId,
        buyerDid: rec.buyerDid,
        ...(rec.verifiedPurchase === true ? { verifiedPurchase: true } : {}),
      };
      addOwner(key, owner);
      if (rec.escrowId) addOwner(`escrow:${rec.escrowId.trim()}`, owner);
      if (rec.proofId) addOwner(`proof:${rec.proofId.trim()}`, owner);
      if (rec.receiptDigest) addOwner(`receipt:${rec.receiptDigest.trim()}`, owner);
    }
    const listingById = new Map<string, HostedMarketplaceListing>();
    for (const listing of this.listings.values()) {
      listingById.set(listing.listingId, listing);
    }
    const indexProofMap = (map: Map<string, VerifiedReputationProof[]>) => {
      for (const [lid, proofs] of map.entries()) {
        const live = listingById.get(lid);
        for (const p of proofs) {
          if (!p || typeof p !== 'object') continue;
          const owner: ClaimedProofOwner = {
            listingId: p.listingId?.trim() || lid,
            publisherDid: p.publisherDid?.trim() || live?.publisherDid || '',
            artifactSha256: (p.artifactSha256 || live?.manifest.artifactSha256 || '').trim().toLowerCase(),
            ...(p.packageId?.trim() ? { packageId: p.packageId.trim() } : {}),
            ...(p.buyerDid?.trim() ? { buyerDid: p.buyerDid.trim() } : {}),
          };
          if (p.escrowId?.trim()) addOwner(`escrow:${p.escrowId.trim()}`, owner);
          if (p.proofId?.trim()) addOwner(`proof:${p.proofId.trim()}`, owner);
          if (p.buyerDecisionReceipt?.payload) {
            const rd = computeReputationProofReceiptDigest(p.buyerDecisionReceipt);
            addOwner(`receipt:${rd}`, owner);
          }
        }
      }
    };
    indexProofMap(this.proofsByListingId);
    indexProofMap(this.archivedProofsByListingId);
    return owners;
  }

  private recordProofAttributionInMemory(
    listing: Pick<HostedMarketplaceListing, 'listingId' | 'publisherDid' | 'slug' | 'manifest'>,
    proof: VerifiedReputationProof,
  ): void {
    const escrowId = proof.escrowId.trim();
    const escrowKey = `escrow:${escrowId}`;
    const prior = this.proofAttributions.get(escrowKey);
    const receiptDigest = computeReputationProofReceiptDigest(proof.buyerDecisionReceipt);
    const rec: ProofAttributionRecord = {
      listingId: listing.listingId,
      publisherDid: listing.publisherDid,
      packageId: listing.slug,
      artifactSha256: listing.manifest.artifactSha256.trim().toLowerCase(),
      buyerDid: proof.buyerDid.trim(),
      escrowId,
      proofId: proof.proofId.trim(),
      receiptDigest,
      ...(prior?.verifiedPurchase === true ? { verifiedPurchase: true } : {}),
      recordedAt: prior?.recordedAt || proof.recordedAt || new Date().toISOString(),
    };
    this.proofAttributions.set(escrowKey, rec);
    if (rec.proofId) this.proofAttributions.set(`proof:${rec.proofId}`, rec);
    this.proofAttributions.set(`receipt:${receiptDigest}`, rec);
  }

  /**
   * Durably records an authoritative settled purchase for a listing incarnation so later
   * reputation proofs for `escrowId` are cryptographically anchored to that exact listing,
   * publisher, package, buyer, and artifact SHA-256.
   *
   * Strictly idempotent for identical 6-tuples (preserving the original timestamp and any
   * attached review `proofId` / `receiptDigest` links across all three indexes) and fail-closed
   * (`ESCROW_ATTRIBUTION_CONFLICT`) on any mismatch in buyer, package, listing, publisher, or artifact.
   */
  recordVerifiedPurchase(record: {
    listingId: string;
    publisherDid: string;
    packageId: string;
    artifactSha256: string;
    buyerDid: string;
    escrowId: string;
    recordedAt?: string;
  }): void {
    const listingId = record.listingId.trim();
    const publisherDid = record.publisherDid.trim();
    const packageId = record.packageId.trim();
    const artifactSha256 = record.artifactSha256.trim().toLowerCase();
    const buyerDid = record.buyerDid.trim();
    const escrowId = record.escrowId.trim();
    if (!listingId || !publisherDid || !packageId || !buyerDid || !escrowId || !/^[a-f0-9]{64}$/.test(artifactSha256)) {
      throw new Error('INVALID_PURCHASE_RECORD: All purchase attribution fields and 64-hex artifactSha256 are required.');
    }
    this.withKernelLock(() => {
      this.syncFromDisk();
      const escrowKey = `escrow:${escrowId}`;
      const existing = this.proofAttributions.get(escrowKey);
      if (existing) {
        const matchesTuple =
          existing.listingId === listingId &&
          existing.publisherDid === publisherDid &&
          existing.packageId === packageId &&
          existing.artifactSha256.trim().toLowerCase() === artifactSha256 &&
          existing.buyerDid === buyerDid &&
          existing.escrowId === escrowId;
        if (!matchesTuple) {
          throw new Error(
            `ESCROW_ATTRIBUTION_CONFLICT: Escrow '${escrowId}' is already bound to a different purchase tuple.`,
          );
        }
        // Identical retry is a strict no-op when already marked as a verified purchase,
        // preserving recordedAt, proofId, receiptDigest, and all three indexes intact.
        if (existing.verifiedPurchase === true) {
          return;
        }
        const upgraded: ProofAttributionRecord = {
          ...existing,
          verifiedPurchase: true,
        };
        this.proofAttributions.set(escrowKey, upgraded);
        if (upgraded.proofId) this.proofAttributions.set(`proof:${upgraded.proofId}`, upgraded);
        if (upgraded.receiptDigest) this.proofAttributions.set(`receipt:${upgraded.receiptDigest}`, upgraded);
        this.saveToDisk();
        return;
      }
      this.proofAttributions.set(escrowKey, {
        listingId,
        publisherDid,
        packageId,
        artifactSha256,
        buyerDid,
        escrowId,
        verifiedPurchase: true,
        recordedAt: record.recordedAt || new Date().toISOString(),
      });
      this.saveToDisk();
    });
  }

  /**
   * Strictly validates the ENTIRE persisted snapshot (including durable initialization sentinel,
   * lock metadata, schema version, storeId match, revocations arrays, generations, listings,
   * artifact SHA-256 digests, reputation backing proofs, and attribution tables) into temporary
   * local collections BEFORE replacing any live in-memory state.
   * Any missing-after-init, truncated, tampered, or inconsistent snapshot throws
   * `MARKETPLACE_REGISTRY_UNAVAILABLE` without leaking filesystem paths and NEVER overwrites disk evidence.
   */
  syncFromDisk(_opts?: { strict?: boolean }): void {
    this.syncFromDiskInternal(false);
  }

  private syncFromDiskInternal(allowReservedBackup: boolean): void {
    if (!this.persistPath) return;
    if (!allowReservedBackup && existsSync(`${this.persistPath}.backup-reservation`)) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Incomplete backup destination cannot be opened.');
    }
    const sentinel = this.readValidatedSentinel();
    const dbMeta = this.readLockDbMeta();
    const fileExists = existsSync(this.persistPath);

    const hasPendingSqlExport = Boolean(
      dbMeta &&
        dbMeta.commitSeq > 0 &&
        dbMeta.pendingExportSeq === dbMeta.commitSeq &&
        typeof dbMeta.snapshotJson === 'string' &&
        typeof dbMeta.snapshotSha256 === 'string',
    );

    let rawExact: string;
    let loadedFromPendingSqlite = false;
    if (hasPendingSqlExport && dbMeta) {
      if (!sentinel) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Initialized marketplace package registry sentinel is missing.');
      }
      if (dbMeta.storeId !== sentinel.storeId) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Committed SQLite storeId does not match initialization sentinel.');
      }
      const sqlSha = createHash('sha256').update(dbMeta.snapshotJson!, 'utf8').digest('hex');
      if (sqlSha !== dbMeta.snapshotSha256) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Committed SQLite snapshot digest mismatch.');
      }
      rawExact = dbMeta.snapshotJson!;
      loadedFromPendingSqlite = true;
    } else {
      if (!fileExists) {
        if (sentinel || this.storeId || (dbMeta && dbMeta.commitSeq > 0)) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Initialized marketplace package registry snapshot is missing.');
        }
        this.clearInMemoryState();
        return;
      }
      try {
        rawExact = readFileSync(this.persistPath, 'utf8');
      } catch {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storage is unreadable.');
      }
    }

    const raw = rawExact.trim();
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
    if (!sentinel) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Initialized marketplace package registry sentinel is missing.');
    }
    if (!snapStoreId) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted marketplace package registry snapshot is missing storeId.');
    }
    if (snapStoreId !== sentinel.storeId) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storeId does not match initialization sentinel.');
    }
    const snapCommitSeq =
      typeof parsed.commitSeq === 'number' && Number.isInteger(parsed.commitSeq) && parsed.commitSeq >= 1
        ? parsed.commitSeq
        : undefined;
    if (parsed.commitSeq !== undefined && snapCommitSeq === undefined) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted snapshot commitSeq is malformed.');
    }
    if (dbMeta && dbMeta.commitSeq > 0) {
      if (dbMeta.storeId !== snapStoreId) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storeId does not match lock metadata.');
      }
      if (snapCommitSeq !== undefined && snapCommitSeq !== dbMeta.commitSeq) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted snapshot generation does not match committed SQLite generation.');
      }
      if (!loadedFromPendingSqlite && dbMeta.snapshotSha256) {
        const diskSha = createHash('sha256').update(rawExact, 'utf8').digest('hex');
        if (diskSha !== dbMeta.snapshotSha256) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted JSON snapshot digest does not match committed SQLite generation.');
        }
      }
    } else if (sentinel.exportedSeq !== undefined) {
      // JSON-only restore (no SQLite lock DB): require exported generation agreement, not storeId alone!
      if (snapCommitSeq === undefined || snapCommitSeq !== sentinel.exportedSeq) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: JSON snapshot generation does not match sentinel exportedSeq.');
      }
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
    if (parsed.proofAttributions !== undefined && !isPlainRecord(parsed.proofAttributions)) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted proofAttributions collection is invalid.');
    }
    if (parsed.retiredListingsBySlug !== undefined && !isPlainRecord(parsed.retiredListingsBySlug)) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted retiredListingsBySlug collection is invalid.');
    }
    if (parsed.proofsBySlug !== undefined && !isPlainRecord(parsed.proofsBySlug)) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted proofsBySlug collection is invalid.');
    }
    if (parsed.proofsByListingId === undefined && parsed.proofsBySlug === undefined) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted proofsByListingId collection is missing.');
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
        typeof item.artifactContent !== 'string' ||
        !Number.isInteger(item.revision) ||
        (item.revision as number) < 1 ||
        !isPlainRecord(item.manifest) ||
        item.manifest.packageId !== item.slug ||
        item.manifest.publisherDid !== item.publisherDid ||
        typeof item.manifest.artifactSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/i.test(item.manifest.artifactSha256)
      ) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted listing entry is malformed.');
      }
      const actualArtifactSha = createHash('sha256').update(item.artifactContent, 'utf8').digest('hex');
      if (actualArtifactSha !== item.manifest.artifactSha256.trim().toLowerCase()) {
        throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted package artifact digest mismatch.');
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

    const nextArchivedProofs = new Map<string, VerifiedReputationProof[]>();
    if (isPlainRecord(parsed.archivedProofsByListingId)) {
      for (const [lid, proofs] of Object.entries(parsed.archivedProofsByListingId)) {
        if (!Array.isArray(proofs)) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted archivedProofsByListingId entry is invalid.');
        }
        nextArchivedProofs.set(lid, proofs as VerifiedReputationProof[]);
      }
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
      // Safe migration of legacy slug-keyed proofs: attach ONLY proofs explicitly attributed to the
      // live listingId + publisherDid + artifactSha256; archive all unattributable legacy proofs!
      for (const [slug, proofs] of Object.entries(parsed.proofsBySlug)) {
        if (!Array.isArray(proofs)) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted proofsBySlug entry is invalid.');
        }
        const live = nextListings.get(slug);
        const liveSha = live?.manifest.artifactSha256.trim().toLowerCase();
        const matching: VerifiedReputationProof[] = [];
        const unattributed: VerifiedReputationProof[] = [];
        for (const p of proofs as VerifiedReputationProof[]) {
          if (
            live &&
            typeof p?.artifactSha256 === 'string' &&
            p.artifactSha256.trim().toLowerCase() === liveSha &&
            p.listingId?.trim() === live.listingId &&
            p.publisherDid?.trim() === live.publisherDid
          ) {
            matching.push(p);
          } else {
            unattributed.push(p);
          }
        }
        if (live && matching.length > 0) {
          nextProofsByListingId.set(live.listingId, matching);
        }
        if (unattributed.length > 0) {
          const legacyKey = `legacy:${slug}`;
          const prev = nextArchivedProofs.get(legacyKey) ?? [];
          nextArchivedProofs.set(legacyKey, [...prev, ...unattributed]);
        }
      }
    }

    // Verify EVERY persisted listing's displayed reputation exactly matches its committed proofs!
    for (const listing of nextListings.values()) {
      const committedProofs = nextProofsByListingId.get(listing.listingId) ?? [];
      validatePersistedListingReputation(listing, committedProofs);
    }

    const nextProofAttributions = new Map<string, ProofAttributionRecord>();
    if (isPlainRecord(parsed.proofAttributions)) {
      for (const [key, rec] of Object.entries(parsed.proofAttributions)) {
        if (
          !isPlainRecord(rec) ||
          typeof rec.listingId !== 'string' ||
          !rec.listingId.trim() ||
          typeof rec.publisherDid !== 'string' ||
          !rec.publisherDid.trim() ||
          typeof rec.packageId !== 'string' ||
          !rec.packageId.trim() ||
          typeof rec.artifactSha256 !== 'string' ||
          !/^[a-f0-9]{64}$/i.test(rec.artifactSha256.trim()) ||
          typeof rec.buyerDid !== 'string' ||
          !rec.buyerDid.trim() ||
          typeof rec.escrowId !== 'string' ||
          !rec.escrowId.trim() ||
          typeof rec.recordedAt !== 'string'
        ) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted proofAttributions entry is invalid.');
        }
        nextProofAttributions.set(key, rec as unknown as ProofAttributionRecord);
      }
    }

    const nextRetiredBySlug = new Map<string, Set<string>>();
    if (isPlainRecord(parsed.retiredListingsBySlug)) {
      for (const [slug, ids] of Object.entries(parsed.retiredListingsBySlug)) {
        if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && id.trim().length > 0)) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted retiredListingsBySlug entry is invalid.');
        }
        nextRetiredBySlug.set(slug, new Set(ids.map((id) => id.trim())));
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
    this.proofAttributions.clear();
    for (const [k, v] of nextProofAttributions.entries()) this.proofAttributions.set(k, v);
    this.retiredListingsBySlug.clear();
    for (const [k, v] of nextRetiredBySlug.entries()) this.retiredListingsBySlug.set(k, v);
    this.revocationsUpdatedAt = parsed.revocationsUpdatedAt;
    this.storeId = sentinel.storeId;
    this.loadedCommitSeq = Math.max(
      this.loadedCommitSeq,
      dbMeta?.commitSeq ?? 0,
      snapCommitSeq ?? 0,
      sentinel.exportedSeq ?? 0,
    );
    if (loadedFromPendingSqlite && this.lockDepth === 0) {
      // Repair the pending JSON export from the latest committed SQLite generation under serialized lock.
      this.repairPendingExportSerialized();
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    mkdirSync(dirname(this.persistPath), { recursive: true });
    const existingSentinel = this.readValidatedSentinel();
    const effectiveStoreId = existingSentinel?.storeId ?? this.storeId ?? `mktreg_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const initializedAt = existingSentinel?.initializedAt ?? nowIso;

    // Establish durable initialization sentinel BEFORE SQLite COMMIT so any initialization
    // write failure rolls back cleanly and leaves zero readable package state on disk.
    if (!existingSentinel) {
      this.writeSentinelAtomic({
        schemaVersion: 1,
        storeId: effectiveStoreId,
        initializedAt,
      });
    }

    const baseSeq = Math.max(this.loadedCommitSeq, existingSentinel?.exportedSeq ?? 0);
    let nextCommitSeq = baseSeq + 1;
    if (this.lockDb) {
      this.lockDb
        .prepare(
          `INSERT INTO registry_lock_meta(id, store_id, commit_seq, updated_at)
           VALUES (1, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             store_id = excluded.store_id,
             commit_seq = CASE WHEN commit_seq >= ? THEN commit_seq + 1 ELSE ? + 1 END,
             updated_at = excluded.updated_at`,
        )
        .run(effectiveStoreId, baseSeq + 1, nowIso, baseSeq, baseSeq);
      const seqRow = this.lockDb
        .prepare('SELECT commit_seq FROM registry_lock_meta WHERE id = 1')
        .get();
      nextCommitSeq = typeof seqRow?.commit_seq === 'number' ? seqRow.commit_seq : baseSeq + 1;
    }

    const snapshot: PersistedMarketplaceRegistrySnapshot = {
      schema: 'agent-os-marketplace-registry/v1',
      storeId: effectiveStoreId,
      commitSeq: nextCommitSeq,
      listings: [...this.listings.values()],
      slugGenerations: Object.fromEntries(this.slugGenerations.entries()),
      proofsByListingId: Object.fromEntries(this.proofsByListingId.entries()),
      archivedProofsByListingId: Object.fromEntries(this.archivedProofsByListingId.entries()),
      proofAttributions: Object.fromEntries(this.proofAttributions.entries()),
      retiredListingsBySlug: Object.fromEntries(
        [...this.retiredListingsBySlug.entries()].map(([k, v]) => [k, [...v]]),
      ),
      revokedPublisherDids: [...this.revokedPublisherDids].sort(),
      revokedArtifactSha256s: [...this.revokedArtifactSha256s].sort(),
      activePublisherKeys: Object.fromEntries(this.activePublisherKeys.entries()),
      revocationsUpdatedAt: this.revocationsUpdatedAt,
    };
    const serialized = JSON.stringify(snapshot, null, 2);
    const snapshotSha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');

    if (this.lockDb) {
      this.lockDb
        .prepare(
          `INSERT INTO registry_snapshot(id, store_id, commit_seq, snapshot_sha256, snapshot_json, updated_at)
           VALUES (1, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             store_id = excluded.store_id,
             commit_seq = excluded.commit_seq,
             snapshot_sha256 = excluded.snapshot_sha256,
             snapshot_json = excluded.snapshot_json,
             updated_at = excluded.updated_at`,
        )
        .run(effectiveStoreId, nextCommitSeq, snapshotSha256, serialized, nowIso);
      this.lockDb
        .prepare(
          `INSERT INTO registry_export_state(id, store_id, pending_export_seq, exported_seq, last_export_error, updated_at)
           VALUES (1, ?, ?, 0, NULL, ?)
           ON CONFLICT(id) DO UPDATE SET
             store_id = excluded.store_id,
             pending_export_seq = excluded.pending_export_seq,
             last_export_error = NULL,
             updated_at = excluded.updated_at`,
        )
        .run(effectiveStoreId, nextCommitSeq, nowIso);
      // Defer atomic JSON export until AFTER SQLite COMMIT succeeds inside withKernelLock()!
      this.pendingJsonExport = {
        serialized,
        effectiveStoreId,
        commitSeq: nextCommitSeq,
        initializedAt,
        createdNewSentinel: !existingSentinel,
      };
      return;
    }
    // Fallback when invoked without an active SQLite lockDb (non-persisted / direct unit seam):
    this.writeJsonExportAtomic(serialized);
    this.writeSentinelAtomic({
      schemaVersion: 1,
      storeId: effectiveStoreId,
      initializedAt,
      exportedSeq: nextCommitSeq,
    });
    this.storeId = effectiveStoreId;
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

    const targetSha = input.manifest.artifactSha256.trim().toLowerCase();
    const rawIncomingProofs = Array.isArray(input.reputationProofs) ? input.reputationProofs : [];
    const existingPre = this.listings.get(slug);
    if (existingPre && existingPre.publisherDid !== effectiveDid) {
      return {
        status: 403,
        ok: false,
        code: 'PACKAGE_OWNERSHIP_CONFLICT',
        error: `Package '${slug}' is already owned by another verified publisher.`,
      };
    }

    type PublishBaseState = {
      listingId: string;
      revision: number;
      publisherDid: string;
      artifactSha256: string;
      proofs: VerifiedReputationProof[];
      proofFingerprint: string;
    };

    const startedAsEdit = existingPre
      ? {
          listingId: existingPre.listingId,
          publisherDid: existingPre.publisherDid,
          artifactSha256: existingPre.manifest.artifactSha256.trim().toLowerCase(),
        }
      : null;

    let baseState: PublishBaseState | null = existingPre
      ? {
          listingId: existingPre.listingId,
          revision: existingPre.revision,
          publisherDid: existingPre.publisherDid,
          artifactSha256: existingPre.manifest.artifactSha256.trim().toLowerCase(),
          proofs: [...(this.proofsByListingId.get(existingPre.listingId) ?? [])],
          proofFingerprint: computeProofSetFingerprint(this.proofsByListingId.get(existingPre.listingId) ?? []),
        }
      : null;

    type PublishResult = {
      status: number;
      ok: boolean;
      code: string;
      listing?: HostedMarketplaceListing;
      appealRef?: string;
      errors?: string[];
      error?: string;
    };
    type PublishAttemptOutcome =
      | { kind: 'done'; result: PublishResult }
      | { kind: 'retry'; freshBase: PublishBaseState };

    for (let attempt = 0; attempt < 6; attempt += 1) {
      // Require the exact same attribution evidence on publish({ reputationProofs }) as on addReputationProof:
      // a brand-new listing incarnation has no prior listingId and cannot inherit pre-existing buyer reviews.
      if (rawIncomingProofs.length > 0 && !baseState) {
        return {
          status: 400,
          ok: false,
          code: 'REPUTATION_PROOF_REJECTED',
          error: 'Cannot attach buyer reputation proofs while creating a new listing incarnation.',
        };
      }

      const preClaimedOwners = this.buildClaimedProofOwners();
      const proofBinding: ReputationProofBinding = {
        artifactSha256: targetSha,
        publisherDid: effectiveDid,
        listingId: baseState?.listingId,
        requireExplicitListingBinding: rawIncomingProofs.length > 0,
        requireVerifiedAttribution: rawIncomingProofs.length > 0,
        claimedProofOwners: preClaimedOwners,
      };

      const validatedIncomingProofs: VerifiedReputationProof[] = [];
      for (const p of rawIncomingProofs) {
        const singleCheck = await computeProofBackedReputation(slug, [p], proofBinding);
        if (singleCheck.rejectedProofs.length > 0 || singleCheck.verifiedBuyerCount !== 1) {
          return {
            status: 400,
            ok: false,
            code: 'REPUTATION_PROOF_REJECTED',
            error: `Reputation proof rejected (${singleCheck.rejectedProofs[0]?.reason ?? 'INVALID_PROOF'}).`,
          };
        }
        validatedIncomingProofs.push({
          ...p,
          listingId: baseState!.listingId,
          publisherDid: effectiveDid,
        });
      }

      const preservedBaseProofs =
        baseState && baseState.artifactSha256 === targetSha ? baseState.proofs : [];
      const candidateProofs = [...preservedBaseProofs, ...validatedIncomingProofs];
      const reputation = await computeProofBackedReputation(slug, candidateProofs, {
        artifactSha256: targetSha,
        publisherDid: effectiveDid,
        listingId: baseState?.listingId,
        claimedProofOwners: preClaimedOwners,
      });
      if (
        validatedIncomingProofs.some((p) =>
          reputation.rejectedProofs.some((r) => r.proofId === p.proofId),
        )
      ) {
        const firstBad = validatedIncomingProofs
          .map((p) => reputation.rejectedProofs.find((r) => r.proofId === p.proofId))
          .find(Boolean);
        return {
          status: 400,
          ok: false,
          code: 'REPUTATION_PROOF_REJECTED',
          error: `Reputation proof rejected (${firstBad?.reason ?? 'INVALID_PROOF'}).`,
        };
      }

      // Serialize live moderation revalidation, kernel SQLite lock, strict disk reload,
      // FULL revocation + active signing key re-verification, ownership check, version check, & atomic commit!
      const commitListing = (
        postMod: { suspended: boolean; unavailable?: boolean; appealRef?: string; error?: string },
      ): PublishAttemptOutcome => {
        if (postMod.unavailable) {
          return {
            kind: 'done',
            result: {
              status: 503,
              ok: false,
              code: 'MODERATION_STORE_UNAVAILABLE',
              error: 'MODERATION_STORE_UNAVAILABLE: Publisher moderation store is unavailable.',
            },
          };
        }
        if (postMod.suspended) {
          return {
            kind: 'done',
            result: {
              status: 403,
              ok: false,
              code: 'PUBLISHER_SUSPENDED',
              appealRef: postMod.appealRef,
              error:
                'PUBLISHER_SUSPENDED: Publisher account is currently suspended from publishing or updating packages.',
            },
          };
        }
        try {
          return this.withKernelLock<PublishAttemptOutcome>(() => {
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
                kind: 'done',
                result: {
                  status: 403,
                  ok: false,
                  code: commitVerify.code ?? 'MARKETPLACE_VERIFICATION_FAILED',
                  errors: commitVerify.errors,
                  error: commitVerify.errors.join('; '),
                },
              };
            }
            const now = new Date().toISOString();
            const existing = this.listings.get(slug);
            // P0 Ownership check: a different publisher MUST NEVER overwrite an existing package under the same slug!
            if (existing && existing.publisherDid !== effectiveDid) {
              return {
                kind: 'done',
                result: {
                  status: 403,
                  ok: false,
                  code: 'PACKAGE_OWNERSHIP_CONFLICT',
                  error: `Package '${slug}' is already owned by another verified publisher.`,
                },
              };
            }

            // P1 Concurrency & stale-edit checks:
            if (startedAsEdit) {
              if (!existing || existing.listingId !== startedAsEdit.listingId) {
                return {
                  kind: 'done',
                  result: {
                    status: 409,
                    ok: false,
                    code: 'STALE_LISTING_UPDATE',
                    error: `Package '${slug}' was removed or replaced while this update was in flight; stale update discarded.`,
                  },
                };
              }
              const liveSha = existing.manifest.artifactSha256.trim().toLowerCase();
              const liveProofs = this.proofsByListingId.get(existing.listingId) ?? [];
              const liveProofFingerprint = computeProofSetFingerprint(liveProofs);
              if (liveSha !== baseState!.artifactSha256) {
                return {
                  kind: 'done',
                  result: {
                    status: 409,
                    ok: false,
                    code: 'STALE_LISTING_UPDATE',
                    error: `Package '${slug}' artifact changed concurrently; stale update discarded.`,
                  },
                };
              }
              if (
                existing.revision !== baseState!.revision ||
                liveProofFingerprint !== baseState!.proofFingerprint
              ) {
                return {
                  kind: 'retry',
                  freshBase: {
                    listingId: existing.listingId,
                    revision: existing.revision,
                    publisherDid: existing.publisherDid,
                    artifactSha256: liveSha,
                    proofs: [...liveProofs],
                    proofFingerprint: liveProofFingerprint,
                  },
                };
              }
            } else if (existing) {
              return {
                kind: 'done',
                result: {
                  status: 409,
                  ok: false,
                  code: 'STALE_LISTING_UPDATE',
                  error: `Package '${slug}' was concurrently created by another writer; please retry.`,
                },
              };
            }

            // Re-verify inside the lock that EVERY incoming proof satisfies the full attribution tuple
            // (listingId, publisherDid, packageId, artifactSha256, buyerDid, escrowId) and was not
            // concurrently claimed by another listing!
            const liveClaimedOwners = this.buildClaimedProofOwners();
            const listingId = existing?.listingId || `pkg_${randomUUID()}`;
            for (const p of validatedIncomingProofs) {
              const receiptDigest = computeReputationProofReceiptDigest(p.buyerDecisionReceipt);
              const escrowOwner = liveClaimedOwners.get(`escrow:${p.escrowId.trim()}`);
              const conflicting = [
                escrowOwner,
                liveClaimedOwners.get(`proof:${p.proofId.trim()}`),
                liveClaimedOwners.get(`receipt:${receiptDigest}`),
              ].find(
                (owner) =>
                  owner &&
                  (owner.listingId !== listingId ||
                    owner.publisherDid !== effectiveDid ||
                    owner.artifactSha256.toLowerCase() !== targetSha ||
                    (owner.packageId && owner.packageId !== slug) ||
                    (owner.buyerDid && owner.buyerDid !== p.buyerDid.trim())),
              );
              if (conflicting) {
                return {
                  kind: 'done',
                  result: {
                    status: 400,
                    ok: false,
                    code: 'REPUTATION_PROOF_REJECTED',
                    error: 'Reputation proof rejected (PROOF_BOUND_TO_OTHER_LISTING).',
                  },
                };
              }
              const hasLiveRecordedPurchase = Boolean(
                escrowOwner &&
                  escrowOwner.verifiedPurchase === true &&
                  escrowOwner.listingId === listingId &&
                  escrowOwner.publisherDid === effectiveDid &&
                  escrowOwner.artifactSha256.toLowerCase() === targetSha &&
                  (!escrowOwner.packageId || escrowOwner.packageId === slug) &&
                  (!escrowOwner.buyerDid || escrowOwner.buyerDid === p.buyerDid.trim()),
              );
              if (!hasLiveRecordedPurchase && !p.signedTerms) {
                return {
                  kind: 'done',
                  result: {
                    status: 400,
                    ok: false,
                    code: 'REPUTATION_PROOF_REJECTED',
                    error: 'Reputation proof rejected (MISSING_VERIFIED_PURCHASE_OR_SIGNED_TERMS).',
                  },
                };
              }
            }

            const prevHigh = Math.max(existing?.revision ?? 0, this.slugGenerations.get(slug) ?? 0);
            const nextRevision = prevHigh + 1;
            this.slugGenerations.set(slug, nextRevision);
            // If the same publisher replaced the artifact digest, archive prior artifact proofs cleanly so new artifact starts clean!
            if (existing && existing.manifest.artifactSha256.trim().toLowerCase() !== targetSha) {
              const oldProofs = this.proofsByListingId.get(existing.listingId) ?? [];
              if (oldProofs.length > 0) {
                for (const op of oldProofs) {
                  this.recordProofAttributionInMemory(existing, op);
                }
                const prevArch = this.archivedProofsByListingId.get(existing.listingId) ?? [];
                this.archivedProofsByListingId.set(existing.listingId, [...prevArch, ...oldProofs]);
              }
            }
            this.proofsByListingId.set(listingId, candidateProofs);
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
            for (const p of validatedIncomingProofs) {
              this.recordProofAttributionInMemory(listing, p);
            }
            this.listings.set(slug, listing);
            this.saveToDisk();
            return {
              kind: 'done',
              result: {
                status: 201,
                ok: true,
                code: 'PACKAGE_PUBLISHED',
                listing,
              },
            };
          });
        } catch {
          return {
            kind: 'done',
            result: {
              status: 503,
              ok: false,
              code: 'MARKETPLACE_REGISTRY_UNAVAILABLE',
              error: 'MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storage is currently unavailable.',
            },
          };
        }
      };

      const outcome =
        this.moderationPolicy && typeof this.moderationPolicy.withSerializedCheck === 'function'
          ? this.moderationPolicy.withSerializedCheck(
              effectiveDid,
              (postMod) => commitListing(postMod),
              { operation: 'marketplace.package.publish', resourceId: slug },
            )
          : commitListing(this.checkPublisherModeration(effectiveDid));

      if (outcome.kind === 'done') return outcome.result;
      baseState = outcome.freshBase;
    }

    return {
      status: 409,
      ok: false,
      code: 'CONCURRENT_PUBLISH_CONFLICT',
      error: `Concurrent publish updates conflicted on '${slug}'; please retry.`,
    };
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
      baseProofFingerprint: string;
      requireExplicitBinding: boolean;
      claimedProofOwners: Map<string, ClaimedProofOwner>;
    };
    try {
      this.syncFromDisk();
      const listing = this.listings.get(slug);
      if (!listing) {
        return { status: 404, ok: false, error: `Package '${slug}' not found.` };
      }
      const existingProofs = [...(this.proofsByListingId.get(listing.listingId) ?? [])];
      targetSnapshot = {
        listingId: listing.listingId,
        revision: listing.revision,
        publisherDid: listing.publisherDid,
        artifactSha256: listing.manifest.artifactSha256.trim().toLowerCase(),
        baseProofs: existingProofs,
        baseProofFingerprint: computeProofSetFingerprint(existingProofs),
        requireExplicitBinding: this.hasRetiredPriorIncarnation(slug, listing.listingId),
        claimedProofOwners: this.buildClaimedProofOwners(),
      };
    } catch {
      return {
        status: 503,
        ok: false,
        error: 'MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storage is currently unavailable.',
      };
    }

    // Verify the incoming proof strictly against THIS listing's `(listingId, publisherDid, artifactSha256)`
    // AND require authoritative purchase attribution (recorded purchase or verified signedTerms)
    // before touching any kernel lock or disk snapshot!
    const singleBinding: ReputationProofBinding = {
      artifactSha256: targetSnapshot.artifactSha256,
      publisherDid: targetSnapshot.publisherDid,
      listingId: targetSnapshot.listingId,
      requireExplicitListingBinding: targetSnapshot.requireExplicitBinding,
      requireVerifiedAttribution: true,
      claimedProofOwners: targetSnapshot.claimedProofOwners,
    };
    const singleVerdict = await computeProofBackedReputation(slug, [proof], singleBinding);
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

    const aggregateBinding: ReputationProofBinding = {
      artifactSha256: targetSnapshot.artifactSha256,
      publisherDid: targetSnapshot.publisherDid,
      listingId: targetSnapshot.listingId,
      claimedProofOwners: targetSnapshot.claimedProofOwners,
    };

    let baseProofs = targetSnapshot.baseProofs;
    let baseProofFingerprint = targetSnapshot.baseProofFingerprint;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidateProofs = [...baseProofs, boundProof];
      const reputation = await computeProofBackedReputation(slug, candidateProofs, aggregateBinding);
      try {
        const outcome = this.withKernelLock<
          | { kind: 'done'; result: { status: number; ok: boolean; reputation?: ProofBackedReputationSummary; error?: string } }
          | { kind: 'retry'; freshProofs: VerifiedReputationProof[]; freshFingerprint: string }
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
          // Re-verify inside the lock that this escrow/proof/receipt satisfies the full attribution tuple
          // and was not concurrently claimed by another listing!
          const liveClaimedOwners = this.buildClaimedProofOwners();
          const receiptDigest = computeReputationProofReceiptDigest(boundProof.buyerDecisionReceipt);
          const escrowOwner = liveClaimedOwners.get(`escrow:${boundProof.escrowId.trim()}`);
          const conflicting = [
            escrowOwner,
            liveClaimedOwners.get(`proof:${boundProof.proofId.trim()}`),
            liveClaimedOwners.get(`receipt:${receiptDigest}`),
          ].find(
            (owner) =>
              owner &&
              (owner.listingId !== liveListing.listingId ||
                owner.publisherDid !== liveListing.publisherDid ||
                owner.artifactSha256.toLowerCase() !== targetSnapshot.artifactSha256 ||
                (owner.packageId && owner.packageId !== slug) ||
                (owner.buyerDid && owner.buyerDid !== boundProof.buyerDid.trim())),
          );
          if (conflicting) {
            return {
              kind: 'done',
              result: {
                status: 400,
                ok: false,
                error: 'Reputation proof rejected (PROOF_BOUND_TO_OTHER_LISTING).',
              },
            };
          }
          const hasLiveRecordedPurchase = Boolean(
            escrowOwner &&
              escrowOwner.verifiedPurchase === true &&
              escrowOwner.listingId === liveListing.listingId &&
              escrowOwner.publisherDid === liveListing.publisherDid &&
              escrowOwner.artifactSha256.toLowerCase() === targetSnapshot.artifactSha256 &&
              (!escrowOwner.packageId || escrowOwner.packageId === slug) &&
              (!escrowOwner.buyerDid || escrowOwner.buyerDid === boundProof.buyerDid.trim()),
          );
          if (!hasLiveRecordedPurchase && !boundProof.signedTerms) {
            return {
              kind: 'done',
              result: {
                status: 400,
                ok: false,
                error: 'Reputation proof rejected (MISSING_VERIFIED_PURCHASE_OR_SIGNED_TERMS).',
              },
            };
          }
          const liveProofs = this.proofsByListingId.get(liveListing.listingId) ?? [];
          const liveFp = computeProofSetFingerprint(liveProofs);
          if (liveFp !== baseProofFingerprint) {
            return { kind: 'retry', freshProofs: [...liveProofs], freshFingerprint: liveFp };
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
          this.recordProofAttributionInMemory(liveListing, boundProof);
          liveListing.reputation = reputation;
          liveListing.updatedAt = new Date().toISOString();
          this.saveToDisk();
          return { kind: 'done', result: { status: 200, ok: true, reputation } };
        });
        if (outcome.kind === 'done') return outcome.result;
        baseProofs = outcome.freshProofs;
        baseProofFingerprint = outcome.freshFingerprint;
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
        let retiredSet = this.retiredListingsBySlug.get(slug);
        if (!retiredSet) {
          retiredSet = new Set<string>();
          this.retiredListingsBySlug.set(slug, retiredSet);
        }
        retiredSet.add(listing.listingId);
        // Archive historical proofs under the deleted listingId AND anchor their attribution so
        // no replacement listing (even with identical artifact bytes) can ever inherit or replay them!
        const existingProofs = this.proofsByListingId.get(listing.listingId);
        if (existingProofs && existingProofs.length > 0) {
          for (const p of existingProofs) {
            this.recordProofAttributionInMemory(listing, p);
          }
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
  alertsStore?: PublicationAlertsStore;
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
  const { path, url, req, registry, moderationStore, alertsStore, readBody, json } = ctx;
  if (!path.startsWith('/api/v1/marketplace')) return false;
  const serverRequestId = randomUUID();
  const correlationId =
    typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()
      ? req.headers['x-request-id'].trim().slice(0, 128)
      : undefined;
  const sourceIp = typeof req.socket?.remoteAddress === 'string' ? req.socket.remoteAddress : null;
  const rawXff = req.headers['x-forwarded-for'];
  const forwardedFor = typeof rawXff === 'string' ? rawXff : Array.isArray(rawXff) ? rawXff.join(',') : null;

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
      if (auth.status === 401) {
        alertsStore?.recordEventSafe({
          eventType: 'pub.auth.unauthenticated_denied',
          outcome: 'denied',
          reasonCode: auth.code,
          resourceKind: 'package',
          resourceId: 'publish',
          httpMethod: 'POST',
          routeGroup: 'marketplace.package.publish',
          serverRequestId,
          correlationId,
          sourceIp,
          forwardedFor,
        });
      }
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
      if (auth.status === 401) {
        alertsStore?.recordEventSafe({
          eventType: 'pub.auth.unauthenticated_denied',
          outcome: 'denied',
          reasonCode: auth.code,
          resourceKind: 'package',
          resourceId: 'publish',
          httpMethod: 'POST',
          routeGroup: 'marketplace.package.publish',
          serverRequestId,
          correlationId,
          sourceIp,
          forwardedFor,
        });
      }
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
      alertsStore?.recordEventSafe({
        eventType: 'pub.authz.foreign_publisher_claim',
        outcome: 'denied',
        reasonCode: 'SELLER_AUTH_MISMATCH',
        verifiedActorDid: auth.principal.canonicalDid,
        claimedPublisherDid: claimedDid || undefined,
        targetPublisherDid: claimedDid || undefined,
        resourceKind: 'package',
        resourceId: pkgSlug,
        httpMethod: 'POST',
        routeGroup: 'marketplace.package.publish',
        serverRequestId,
        correlationId,
        sourceIp,
        forwardedFor,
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
        alertsStore?.recordEventSafe({
          eventType: 'pub.infra.store_unavailable',
          outcome: 'unavailable',
          reasonCode: 'MODERATION_STORE_UNAVAILABLE',
          resourceKind: 'store',
          resourceId: 'publisher-moderation',
          httpMethod: 'POST',
          routeGroup: 'marketplace.package.publish',
          serverRequestId,
          correlationId,
        });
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
        alertsStore?.recordEventSafe({
          eventType: 'pub.authz.suspended_write_attempt',
          outcome: 'denied',
          reasonCode: 'PUBLISHER_SUSPENDED',
          verifiedActorDid: auth.principal.canonicalDid,
          targetPublisherDid: auth.principal.canonicalDid,
          resourceKind: 'package',
          resourceId: pkgSlug,
          httpMethod: 'POST',
          routeGroup: 'marketplace.package.publish',
          serverRequestId,
          correlationId,
          sourceIp,
          forwardedFor,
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
      alertsStore?.recordEventSafe({
        eventType: 'pub.authz.suspended_write_attempt',
        outcome: 'denied',
        reasonCode: 'PUBLISHER_SUSPENDED',
        verifiedActorDid: auth.principal.canonicalDid,
        targetPublisherDid: auth.principal.canonicalDid,
        resourceKind: 'package',
        resourceId: pkgSlug,
        httpMethod: 'POST',
        routeGroup: 'marketplace.package.publish',
        serverRequestId,
        correlationId,
        sourceIp,
        forwardedFor,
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
