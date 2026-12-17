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
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  doesClaimedDidMatchPrincipal,
  requireVerifiedSellerPrincipal,
} from '../auth/platform-admin.js';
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
  slug: string;
  manifest: SignedMarketplaceManifest;
  artifactContent: string;
  publishedAt: string;
  updatedAt: string;
  publisherDid: string;
  safetyScore: number;
  reputation: ProofBackedReputationSummary;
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
  private readonly proofsBySlug = new Map<string, VerifiedReputationProof[]>();
  private readonly revokedPublisherDids = new Set<string>();
  private readonly revokedArtifactSha256s = new Set<string>();
  private readonly activePublisherKeys = new Map<string, string>();
  private readonly verifyPublisherIdentity?: VerifyPublisherIdentityFn;
  private readonly minSafetyScore: number;
  private readonly revocationPrivateKey: KeyObject;
  private readonly revocationPublicKeyPem: string;
  private revocationsUpdatedAt: string = new Date().toISOString();

  constructor(options: LiveMarketplaceRegistryOptions = {}) {
    this.verifyPublisherIdentity = options.verifyPublisherIdentity;
    this.minSafetyScore = options.minSafetyScore ?? 70;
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
  }

  getRevocationList(): PublisherRevocationList {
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
    this.revokedPublisherDids.add(publisherDid.trim());
    this.revocationsUpdatedAt = new Date().toISOString();
  }

  revokeArtifactSha256(sha256: string): void {
    this.revokedArtifactSha256s.add(sha256.trim().toLowerCase());
    this.revocationsUpdatedAt = new Date().toISOString();
  }

  setActivePublisherKey(publisherDid: string, publicKeyPem: string): void {
    this.activePublisherKeys.set(publisherDid.trim(), publicKeyPem.trim());
    this.revocationsUpdatedAt = new Date().toISOString();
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

    // 2. Cryptographic signature, SHA-256 digest, revocation list & static safety verification
    const verifyRes = verifyMarketplacePackageWithRevocation(
      input.manifest,
      input.artifactContent,
      this.getRevocationList(),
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

    const existingProofs = this.proofsBySlug.get(slug) ?? [];
    const mergedProofs = input.reputationProofs?.length
      ? [...existingProofs, ...input.reputationProofs]
      : existingProofs;
    this.proofsBySlug.set(slug, mergedProofs);

    const reputation = await computeProofBackedReputation(slug, mergedProofs);
    const now = new Date().toISOString();
    const existing = this.listings.get(slug);
    const listing: HostedMarketplaceListing = {
      slug,
      manifest: input.manifest,
      artifactContent: input.artifactContent,
      publishedAt: existing?.publishedAt ?? now,
      updatedAt: now,
      publisherDid: effectiveDid,
      safetyScore: verifyRes.safetyReport.safetyScore,
      reputation,
    };
    this.listings.set(slug, listing);

    return {
      status: 201,
      ok: true,
      code: 'PACKAGE_PUBLISHED',
      listing,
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
    const listing = this.listings.get(slug);
    if (!listing) {
      return { status: 404, ok: false, error: `Package '${slug}' not found.` };
    }
    const existing = this.proofsBySlug.get(slug) ?? [];
    const next = [...existing, proof];
    const reputation = await computeProofBackedReputation(slug, next);
    this.proofsBySlug.set(slug, next);
    listing.reputation = reputation;
    listing.updatedAt = new Date().toISOString();
    return { status: 200, ok: true, reputation };
  }

  getPackage(slug: string): { listing: HostedMarketplaceListing; revoked: boolean } | undefined {
    const listing = this.listings.get(slug);
    if (!listing) return undefined;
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
    this.listings.delete(slug);
    let revokedSha: string | undefined;
    if (opts?.revokeArtifact && listing.manifest.artifactSha256) {
      revokedSha = listing.manifest.artifactSha256.toLowerCase();
      this.revokeArtifactSha256(revokedSha);
    }
    return {
      status: 200,
      ok: true,
      code: 'PACKAGE_UNPUBLISHED',
      deleted: slug,
      ...(revokedSha ? { revokedArtifactSha256: revokedSha } : {}),
    };
  }

  search(params: {
    q?: string;
    kind?: MarketplacePackageKind | string;
    publisher?: string;
    includeRevoked?: boolean;
  } = {}): Array<Omit<HostedMarketplaceListing, 'artifactContent'> & { revoked: boolean }> {
    const q = (params.q || '').trim().toLowerCase();
    const kind = (params.kind || '').trim().toLowerCase();
    const publisher = (params.publisher || '').trim().toLowerCase();
    const includeRevoked = Boolean(params.includeRevoked);

    const results: Array<Omit<HostedMarketplaceListing, 'artifactContent'> & { revoked: boolean }> = [];
    for (const listing of this.listings.values()) {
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
  const { path, url, req, registry, readBody, json } = ctx;
  if (!path.startsWith('/api/v1/marketplace')) return false;

  if (path === '/api/v1/marketplace/search' && req.method === 'GET') {
    const items = registry.search({
      q: url.searchParams.get('q') ?? undefined,
      kind: url.searchParams.get('kind') ?? undefined,
      publisher: url.searchParams.get('publisher') ?? undefined,
      includeRevoked: url.searchParams.get('includeRevoked') === '1',
    });
    json({ ok: true, count: items.length, packages: items });
    return true;
  }

  if (path === '/api/v1/marketplace/revocations' && req.method === 'GET') {
    json({ ok: true, ...registry.getSignedRevocationList() });
    return true;
  }

  const pkgMatch = path.match(/^\/api\/v1\/marketplace\/packages\/([^/]+)(?:\/(unpublish))?$/);
  if (pkgMatch && req.method === 'GET' && !pkgMatch[2]) {
    const slug = decodeURIComponent(pkgMatch[1]);
    const found = registry.getPackage(slug);
    if (!found) {
      json({ ok: false, code: 'PACKAGE_NOT_FOUND', error: `Package '${slug}' not found.` }, 404);
      return true;
    }
    json({ ok: true, package: found.listing, revoked: found.revoked });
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
    const body = await readBody(req);
    if (body.__body_too_large) {
      json({ ok: false, code: 'PAYLOAD_TOO_LARGE', error: 'Package payload exceeds size limit.' }, 413);
      return true;
    }
    const headerDid = typeof req.headers['x-agent-os-publisher-did'] === 'string'
      ? req.headers['x-agent-os-publisher-did'].trim()
      : '';
    const claimedDid = headerDid || (typeof body.publisherDid === 'string' ? body.publisherDid.trim() : '');
    const hasBearer = typeof req.headers.authorization === 'string' && /^Bearer\s+/i.test(req.headers.authorization.trim());
    let publisherDid = claimedDid;
    if (hasBearer || process.env.AGENT_OS_ENV === 'production') {
      const auth = requireVerifiedSellerPrincipal(req);
      if (!auth.ok) {
        json({ ok: false, code: auth.code, error: auth.error }, auth.status);
        return true;
      }
      if (claimedDid && !doesClaimedDidMatchPrincipal(claimedDid, auth.principal)) {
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
      publisherDid = auth.principal.canonicalDid;
    }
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
