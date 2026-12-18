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
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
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
  listings: HostedMarketplaceListing[];
  slugGenerations: Record<string, number>;
  proofsBySlug: Record<string, VerifiedReputationProof[]>;
  revokedPublisherDids: string[];
  revokedArtifactSha256s: string[];
  activePublisherKeys: Record<string, string>;
  revocationsUpdatedAt: string;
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
  private readonly proofsBySlug = new Map<string, VerifiedReputationProof[]>();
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

  constructor(options: LiveMarketplaceRegistryOptions = {}) {
    this.verifyPublisherIdentity = options.verifyPublisherIdentity;
    this.minSafetyScore = options.minSafetyScore ?? 70;
    this.moderationPolicy = options.moderationPolicy ?? null;
    this.persistPath = options.persistPath?.trim() || undefined;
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
    if (this.persistPath && existsSync(this.persistPath)) {
      try {
        this.syncFromDisk({ strict: true });
      } catch {
        // Preserve damaged file on disk; subsequent reads/writes fail closed via strict syncFromDisk().
      }
    }
  }

  /**
   * Acquires a cross-process exclusive OS lockfile (`O_CREAT | O_EXCL`) around registry disk reads/writes
   * so concurrent workers cannot clobber ownership, deletions, revocations, or reputation updates.
   */
  private withFileLock<T>(fn: () => T): T {
    if (!this.persistPath) return fn();
    mkdirSync(dirname(this.persistPath), { recursive: true });
    const lockPath = `${this.persistPath}.lock`;
    const deadline = Date.now() + 5_000;
    let lockFd: number | null = null;
    while (lockFd === null) {
      try {
        lockFd = openSync(lockPath, 'wx');
      } catch (err: any) {
        if (err?.code !== 'EEXIST') {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry lock could not be acquired.');
        }
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > 15_000) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {
          // Lock disappeared concurrently; retry immediately.
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry lock timed out.');
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    try {
      return fn();
    } finally {
      try {
        closeSync(lockFd);
      } catch {
        // ignore
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Strictly reloads listings, listingIds, monotonic slugGenerations, proofs, and revocations
   * from `persistPath`. If the persisted file exists and is empty, truncated, or malformed,
   * ALWAYS fails closed (`MARKETPLACE_REGISTRY_UNAVAILABLE`) without leaking filesystem paths
   * and NEVER overwrites the damaged file.
   */
  syncFromDisk(_opts?: { strict?: boolean }): void {
    if (!this.persistPath) return;
    if (!existsSync(this.persistPath)) {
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
    let parsed: Partial<PersistedMarketplaceRegistrySnapshot>;
    try {
      parsed = JSON.parse(raw) as Partial<PersistedMarketplaceRegistrySnapshot>;
    } catch {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted marketplace package registry snapshot is corrupted.');
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.listings)) {
      throw new Error('MARKETPLACE_REGISTRY_UNAVAILABLE: Persisted marketplace package registry snapshot is malformed.');
    }
    this.listings.clear();
    for (const item of parsed.listings) {
      if (item && typeof item.slug === 'string' && item.slug.trim()) {
        const rev = Number.isInteger(item.revision) && item.revision >= 1 ? item.revision : 1;
        const listingId =
          typeof item.listingId === 'string' && item.listingId.trim() ? item.listingId.trim() : `pkg_${randomUUID()}`;
        this.listings.set(item.slug, { ...item, revision: rev, listingId });
      }
    }
    this.slugGenerations.clear();
    if (parsed.slugGenerations && typeof parsed.slugGenerations === 'object') {
      for (const [slug, gen] of Object.entries(parsed.slugGenerations)) {
        if (typeof gen === 'number' && Number.isInteger(gen) && gen >= 0) {
          this.slugGenerations.set(slug, gen);
        }
      }
    }
    for (const [slug, item] of this.listings.entries()) {
      this.slugGenerations.set(slug, Math.max(this.slugGenerations.get(slug) ?? 0, item.revision));
    }
    this.proofsBySlug.clear();
    if (parsed.proofsBySlug && typeof parsed.proofsBySlug === 'object') {
      for (const [slug, proofs] of Object.entries(parsed.proofsBySlug)) {
        if (Array.isArray(proofs)) {
          this.proofsBySlug.set(slug, proofs);
        }
      }
    }
    this.revokedPublisherDids.clear();
    if (Array.isArray(parsed.revokedPublisherDids)) {
      for (const did of parsed.revokedPublisherDids) {
        if (typeof did === 'string' && did.trim()) this.revokedPublisherDids.add(did.trim());
      }
    }
    this.revokedArtifactSha256s.clear();
    if (Array.isArray(parsed.revokedArtifactSha256s)) {
      for (const sha of parsed.revokedArtifactSha256s) {
        if (typeof sha === 'string' && sha.trim()) this.revokedArtifactSha256s.add(sha.trim().toLowerCase());
      }
    }
    this.activePublisherKeys.clear();
    if (parsed.activePublisherKeys && typeof parsed.activePublisherKeys === 'object') {
      for (const [did, pem] of Object.entries(parsed.activePublisherKeys)) {
        if (typeof pem === 'string') this.activePublisherKeys.set(did, pem);
      }
    }
    if (typeof parsed.revocationsUpdatedAt === 'string' && parsed.revocationsUpdatedAt.trim()) {
      this.revocationsUpdatedAt = parsed.revocationsUpdatedAt;
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    mkdirSync(dirname(this.persistPath), { recursive: true });
    const snapshot: PersistedMarketplaceRegistrySnapshot = {
      schema: 'agent-os-marketplace-registry/v1',
      listings: [...this.listings.values()],
      slugGenerations: Object.fromEntries(this.slugGenerations.entries()),
      proofsBySlug: Object.fromEntries(this.proofsBySlug.entries()),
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
  }

  getRevocationList(): PublisherRevocationList {
    this.syncFromDisk();
    return {
      revokedPublisherDids: [...this.revokedPublisherDids].sort(),
      revokedArtifactSha256s: [...this.revokedArtifactSha256s].sort(),
      activePublisherKeys: Object.fromEntries(this.activePublisherKeys.entries()),
      updatedAt: this.revocationsUpdatedAt,
    };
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
    this.withFileLock(() => {
      this.syncFromDisk();
      this.revokedPublisherDids.add(publisherDid.trim());
      this.revocationsUpdatedAt = new Date().toISOString();
      this.saveToDisk();
    });
  }

  revokeArtifactSha256(sha256: string): void {
    this.withFileLock(() => {
      this.syncFromDisk();
      this.revokedArtifactSha256s.add(sha256.trim().toLowerCase());
      this.revocationsUpdatedAt = new Date().toISOString();
      this.saveToDisk();
    });
  }

  setActivePublisherKey(publisherDid: string, publicKeyPem: string): void {
    this.withFileLock(() => {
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

    // Do NOT mutate `this.proofsBySlug` before ownership, moderation, and revocation checks succeed inside the lock!
    const existingProofsPre = this.proofsBySlug.get(slug) ?? [];
    const candidateProofs = input.reputationProofs?.length
      ? [...existingProofsPre, ...input.reputationProofs]
      : existingProofsPre;
    const reputation = await computeProofBackedReputation(slug, candidateProofs);

    // Serialize live moderation revalidation, strict disk reload, ownership check, revocation check, & atomic commit!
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
        return this.withFileLock(() => {
          this.syncFromDisk();
          // Re-verify revocations against freshest persisted state inside lock!
          const liveSha = input.manifest.artifactSha256.toLowerCase();
          if (this.revokedPublisherDids.has(effectiveDid)) {
            return {
              status: 403,
              ok: false,
              code: 'PUBLISHER_REVOKED',
              error: 'PUBLISHER_REVOKED: Publisher DID is revoked.',
            };
          }
          if (this.revokedArtifactSha256s.has(liveSha)) {
            return {
              status: 403,
              ok: false,
              code: 'ARTIFACT_REVOKED',
              error: 'ARTIFACT_REVOKED: Package artifact SHA-256 is revoked.',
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
          const mergedProofsLive = input.reputationProofs?.length
            ? [...(this.proofsBySlug.get(slug) ?? []), ...input.reputationProofs]
            : (this.proofsBySlug.get(slug) ?? []);
          this.proofsBySlug.set(slug, mergedProofsLive);
          const listing: HostedMarketplaceListing = {
            listingId,
            slug,
            revision: nextRevision,
            manifest: input.manifest,
            artifactContent: input.artifactContent,
            publishedAt: existing?.publishedAt ?? now,
            updatedAt: now,
            publisherDid: effectiveDid,
            safetyScore: verifyRes.safetyReport.safetyScore,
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
        artifactSha256: listing.manifest.artifactSha256.toLowerCase(),
        baseProofs: [...(this.proofsBySlug.get(slug) ?? [])],
      };
    } catch {
      return {
        status: 503,
        ok: false,
        error: 'MARKETPLACE_REGISTRY_UNAVAILABLE: Marketplace package registry storage is currently unavailable.',
      };
    }

    // Verify the incoming proof itself before touching any lock or disk snapshot!
    const singleVerdict = await computeProofBackedReputation(slug, [proof]);
    if (singleVerdict.rejectedProofs.length > 0 || singleVerdict.verifiedBuyerCount === 0) {
      return {
        status: 400,
        ok: false,
        error: `Reputation proof rejected (${singleVerdict.rejectedProofs[0]?.reason ?? 'INVALID_PROOF'}).`,
      };
    }

    let baseProofs = targetSnapshot.baseProofs;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const candidateProofs = [...baseProofs, proof];
      const reputation = await computeProofBackedReputation(slug, candidateProofs);
      try {
        const outcome = this.withFileLock<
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
            liveListing.manifest.artifactSha256.toLowerCase() !== targetSnapshot.artifactSha256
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
          const liveProofs = this.proofsBySlug.get(slug) ?? [];
          if (liveProofs.length !== baseProofs.length) {
            return { kind: 'retry', freshProofs: [...liveProofs] };
          }
          this.proofsBySlug.set(slug, candidateProofs);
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
      return this.withFileLock(() => {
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
