// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Admin HTTP Contract for Reversible Publisher Suspension (`/api/v1/marketplace/admin/*`).
 *
 * Security invariants:
 *  - Every route enforces verified fixed mainnet platform admin authority server-side,
 *    emits `Cache-Control: no-store`, keeps restricted case references out of URLs,
 *    and fails closed (`503 MODERATION_STORE_UNAVAILABLE`, sanitized) if the moderation DB is unavailable.
 *  - State-changing decisions (`suspend`, `reinstate`, `approve-offer`) require fresh wallet
 *    action authorization (`actionAuth`) cryptographically signed by the fixed mainnet admin account
 *    and bound to action, canonical target, network, expected revision, case, reason, review date,
 *    nonce, and expiry — while still permitting exact idempotent retries.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  computeX402ServiceTermsDigest,
  type AuthoritativeOrderEngine,
  type AuthoritativeOrderStatus,
  type X402ServiceMarketplaceStore,
} from '@agent-os-protocol/concordium-commerce';
import {
  FIXED_PLATFORM_ADMIN_MAINNET_DID,
  FIXED_PLATFORM_ADMIN_WALLET_ADDRESS,
  requireVerifiedSellerPrincipal,
} from '../auth/platform-admin.js';
import { verifyAccountSignatureFresh, type AccountInfoSource } from '../auth/concordium-verifier.js';
import type { LobbyStore } from '../store.js';
import {
  computeMarketplacePackageTermsDigest,
  type LiveMarketplaceRegistry,
} from '../routes/marketplace-registry-routes.js';
import {
  PUBLIC_MODERATION_UNAVAILABLE_MSG,
  PublisherModerationStore,
  buildModerationActionAuthMessage,
  resolveCanonicalPublisherKey,
  type ApprovedOfferRevisionSpec,
  type ModerationActionAuthPayload,
} from './publisher-moderation-store.js';
import type { PublicationAlertsStore } from './publication-alerts-store.js';

export interface PublisherModerationRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  path: string;
  readBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  json: (data: unknown, status?: number) => void;
  moderationStore: PublisherModerationStore;
  alertsStore?: PublicationAlertsStore;
  x402Store: X402ServiceMarketplaceStore;
  marketplaceRegistry: LiveMarketplaceRegistry;
  lobbyStore: LobbyStore;
  orderEngine?: AuthoritativeOrderEngine;
  accountInfoSource?: AccountInfoSource;
}

const MAX_ACTION_AUTH_TTL_MS = 15 * 60_000;
const OUTSTANDING_ORDER_STATUSES: readonly AuthoritativeOrderStatus[] = [
  'reserved',
  'approval_pending',
  'authorized',
  'submitted',
  'recovery_pending',
  'settled',
  'paid_delivery_pending',
];

function getCallerCorrelationId(req: IncomingMessage): string | undefined {
  const raw = req.headers['x-request-id'];
  if (typeof raw === 'string' && raw.trim()) return raw.trim().slice(0, 128);
  return undefined;
}

async function verifyFreshAdminActionAuth(
  rawActionAuth: unknown,
  expected: Omit<ModerationActionAuthPayload, 'nonce' | 'expiresAt'>,
  accountInfoSource: AccountInfoSource | undefined,
): Promise<{ ok: true; nonce: string } | { ok: false; status: number; code: string; error: string }> {
  if (!rawActionAuth || typeof rawActionAuth !== 'object' || Array.isArray(rawActionAuth)) {
    return {
      ok: false,
      status: 403,
      code: 'ADMIN_ACTION_AUTH_REQUIRED',
      error: 'Fresh wallet signature (`actionAuth: { nonce, expiresAt, signature }`) bound to this moderation action is required.',
    };
  }
  const authObj = rawActionAuth as Record<string, unknown>;
  const nonce = typeof authObj.nonce === 'string' ? authObj.nonce.trim() : '';
  const expiresAt = typeof authObj.expiresAt === 'string' ? authObj.expiresAt.trim() : '';
  const signature = authObj.signature;
  if (!nonce || nonce.length > 128 || !expiresAt || !signature) {
    return {
      ok: false,
      status: 403,
      code: 'ADMIN_ACTION_AUTH_REQUIRED',
      error: 'actionAuth requires non-empty nonce, expiresAt, and Concordium wallet signature.',
    };
  }
  const expMs = Date.parse(expiresAt);
  const nowMs = Date.now();
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    return {
      ok: false,
      status: 403,
      code: 'ADMIN_ACTION_AUTH_EXPIRED',
      error: 'actionAuth signature has expired; sign a fresh action authorization.',
    };
  }
  if (expMs - nowMs > MAX_ACTION_AUTH_TTL_MS) {
    return {
      ok: false,
      status: 403,
      code: 'ADMIN_ACTION_AUTH_INVALID',
      error: 'actionAuth expiresAt exceeds the maximum allowed 15-minute freshness window.',
    };
  }
  if (!accountInfoSource) {
    return {
      ok: false,
      status: 503,
      code: 'ADMIN_ACTION_VERIFIER_UNAVAILABLE',
      error: 'Concordium on-chain account verifier is unavailable; cannot verify fresh admin action signature.',
    };
  }
  const canonicalMessage = buildModerationActionAuthMessage({
    ...expected,
    nonce,
    expiresAt,
  });
  let verified = false;
  try {
    verified = await verifyAccountSignatureFresh(
      canonicalMessage,
      FIXED_PLATFORM_ADMIN_WALLET_ADDRESS,
      signature as any,
      'mainnet',
      accountInfoSource,
    );
  } catch {
    verified = false;
  }
  if (!verified) {
    return {
      ok: false,
      status: 403,
      code: 'ADMIN_ACTION_AUTH_INVALID',
      error: 'Fresh fixed-admin wallet signature verification failed for this moderation action and terms.',
    };
  }
  return { ok: true, nonce };
}

async function computePublisherImpact(
  targetDid: string,
  deps: Pick<PublisherModerationRouteDeps, 'x402Store' | 'marketplaceRegistry' | 'lobbyStore' | 'orderEngine'>,
) {
  const targetKey = resolveCanonicalPublisherKey(targetDid);
  const matchesTarget = (candidateDid: string | undefined | null): boolean => {
    if (!targetKey || !candidateDid) return false;
    const ck = resolveCanonicalPublisherKey(candidateDid);
    return Boolean(ck && ck.network === targetKey.network && ck.accountKey === targetKey.accountKey);
  };
  const incompleteReads: string[] = [];

  try {
    deps.x402Store.syncFromDisk({ strict: true });
  } catch {
    incompleteReads.push('x402_services_sync');
  }

  // Filter across ALL services with zero 100-service pagination cap!
  let services: Array<{
    slug: string;
    listingId?: string;
    title: string;
    status: string;
    revision: number;
    termsDigest: string;
    lobbyId: string | null;
  }> = [];
  try {
    const matchedServices = deps.x402Store.listAllServicesForPublisher(matchesTarget);
    services = matchedServices.map((s) => ({
      slug: s.slug,
      listingId: s.listingId,
      title: s.title,
      status: s.status,
      revision: s.revision ?? 1,
      termsDigest: computeX402ServiceTermsDigest(s),
      lobbyId: s.lobbyId ?? null,
    }));
  } catch {
    incompleteReads.push('x402_services');
  }

  let packages: Array<{
    slug: string;
    listingId: string;
    title: string;
    version: string;
    revision: number;
    termsDigest: string;
    kind: string;
  }> = [];
  try {
    const allPackages = deps.marketplaceRegistry.search({ includeRevoked: true, includeSuspended: true });
    packages = allPackages
      .filter((p) => matchesTarget(p.publisherDid))
      .map((p) => ({
        slug: p.slug,
        listingId: p.listingId,
        title: p.manifest.title,
        version: p.manifest.version,
        revision: p.revision,
        termsDigest: computeMarketplacePackageTermsDigest(p),
        kind: p.manifest.kind,
      }));
  } catch {
    incompleteReads.push('marketplace_packages');
  }

  const sharedLobbies: Array<{ lobbyId: string; name: string; visibility: string; role: string }> = [];
  try {
    const allLobbies = await deps.lobbyStore.listLobbies();
    for (const lob of allLobbies) {
      const vis = lob.visibility ?? 'private';
      if (matchesTarget(lob.created_by)) {
        sharedLobbies.push({ lobbyId: lob.lobby_id, name: lob.name, visibility: vis, role: 'owner' });
        continue;
      }
      const members = await deps.lobbyStore.listMembers(lob.lobby_id);
      const hit = members.find((m) => m.status === 'active' && matchesTarget(m.identity_ref));
      if (hit) {
        sharedLobbies.push({ lobbyId: lob.lobby_id, name: lob.name, visibility: vis, role: hit.role });
      }
    }
  } catch {
    incompleteReads.push('shared_lobbies');
  }

  // Count ALL distinct outstanding orders (reservations, uncertain commitments, and undelivered payments)
  // including orders for already-removed/deleted offers, without exposing buyer PII.
  const serviceSlugs = new Set(services.map((s) => s.slug));
  const distinctKeys = new Set<string>();
  let reservations = 0;
  let submittedOrUncertain = 0;
  let paidUndelivered = 0;

  if (deps.orderEngine) {
    try {
      for (const st of OUTSTANDING_ORDER_STATUSES) {
        const orders = deps.orderEngine.listOrdersByStatus(st);
        for (const ord of orders) {
          if (!matchesTarget(ord.quote.sellerDid) && !serviceSlugs.has(ord.quote.serviceSlug)) continue;
          const dedupKey = `ord:${ord.orderId}`;
          if (distinctKeys.has(dedupKey)) continue;
          distinctKeys.add(dedupKey);
          if (st === 'reserved' || st === 'approval_pending' || st === 'authorized') {
            reservations += 1;
          } else if (st === 'submitted' || st === 'recovery_pending') {
            submittedOrUncertain += 1;
          } else {
            paidUndelivered += 1;
          }
        }
      }
    } catch {
      incompleteReads.push('order_engine');
    }
  }

  try {
    const allPending = deps.x402Store.listAllPendingDeliveries();
    for (const p of allPending) {
      const matchesBySlug = serviceSlugs.has(p.slug);
      const matchesByPayTo = Boolean(
        targetKey &&
          p.paidRail?.payTo &&
          resolveCanonicalPublisherKey(`did:ccd:${targetKey.network}:${p.paidRail.payTo.trim()}`)?.accountKey === targetKey.accountKey,
      );
      if (!matchesBySlug && !matchesByPayTo) continue;
      const dedupKey = p.orderId ? `ord:${p.orderId}` : `pend:${p.slug}:${p.paymentIdentifier || p.txHash}`;
      if (distinctKeys.has(dedupKey)) continue;
      distinctKeys.add(dedupKey);
      paidUndelivered += 1;
    }
  } catch {
    incompleteReads.push('x402_pending_deliveries');
  }

  const adminKey = resolveCanonicalPublisherKey(FIXED_PLATFORM_ADMIN_MAINNET_DID);
  const isSolePlatformAdmin = Boolean(
    targetKey && adminKey && targetKey.network === adminKey.network && targetKey.accountKey === adminKey.accountKey,
  );

  return {
    services,
    packages,
    outstandingOrders: distinctKeys.size,
    outstandingBreakdown: {
      reservations,
      submittedOrUncertain,
      paidUndelivered,
    },
    sharedLobbies,
    isSolePlatformAdmin,
    incompleteReads,
  };
}

export async function handlePublisherModerationAdminRoutes(
  deps: PublisherModerationRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, readBody, json, moderationStore, alertsStore } = deps;
  const isModerationAdminRoute =
    path === '/api/v1/marketplace/admin/publishers/impact' ||
    path === '/api/v1/marketplace/admin/publishers/suspend' ||
    path === '/api/v1/marketplace/admin/publishers/reinstate' ||
    path === '/api/v1/marketplace/admin/publishers/approve-offer' ||
    path === '/api/v1/marketplace/admin/publisher-events' ||
    path === '/api/v1/marketplace/admin/publisher-events/query';

  if (!isModerationAdminRoute) return false;

  res.setHeader('Cache-Control', 'no-store');
  const correlationId = getCallerCorrelationId(req);
  const sourceIp = typeof req.socket?.remoteAddress === 'string' ? req.socket.remoteAddress : null;
  const xff = req.headers['x-forwarded-for'];
  const forwardedFor = typeof xff === 'string' ? xff : Array.isArray(xff) ? xff.join(',') : null;

  const auth = requireVerifiedSellerPrincipal(req);
  if (!auth.ok) {
    if (auth.status === 401) {
      alertsStore?.recordEventSafe({
        eventType: 'pub.auth.unauthenticated_denied',
        outcome: 'denied',
        reasonCode: auth.code,
        resourceKind: 'admin',
        resourceId: path,
        httpMethod: req.method || 'POST',
        routeGroup: 'admin.moderation',
        correlationId,
        sourceIp,
        forwardedFor,
      });
    }
    json({ ok: false, code: auth.code, error: auth.error }, auth.status);
    return true;
  }
  if (!auth.principal.isPlatformAdmin) {
    moderationStore.recordDeniedAttempt({
      operation: `admin:${req.method}:${path}`,
      reasonCode: 'ADMIN_REQUIRED',
      actorDid: auth.principal.canonicalDid,
      resourceId: path,
      correlationId,
    });
    json(
      {
        ok: false,
        code: 'ADMIN_REQUIRED',
        error: 'Verified fixed mainnet platform admin session required.',
      },
      403,
    );
    return true;
  }

  if (!moderationStore.isAvailable()) {
    alertsStore?.recordEventSafe({
      eventType: 'pub.infra.store_unavailable',
      outcome: 'unavailable',
      reasonCode: 'MODERATION_STORE_UNAVAILABLE',
      resourceKind: 'store',
      resourceId: 'publisher-moderation',
      httpMethod: req.method || 'POST',
      routeGroup: 'admin.moderation',
      correlationId,
    });
    json(
      {
        ok: false,
        code: 'MODERATION_STORE_UNAVAILABLE',
        error: PUBLIC_MODERATION_UNAVAILABLE_MSG,
      },
      503,
    );
    return true;
  }

  // POST /api/v1/marketplace/admin/publishers/impact
  if (path === '/api/v1/marketplace/admin/publishers/impact' && req.method === 'POST') {
    const body = await readBody(req);
    const targetDid = String(body.targetDid || '').trim();
    const resolved = resolveCanonicalPublisherKey(targetDid);
    if (!resolved) {
      json(
        {
          ok: false,
          code: 'INVALID_TARGET_DID',
          error: 'targetDid must be a valid network-bound did:ccd:(mainnet|testnet):<address>.',
        },
        400,
      );
      return true;
    }
    const current = moderationStore.checkPublisher(resolved.canonicalDid);
    if (current.unavailable) {
      json({ ok: false, code: 'MODERATION_STORE_UNAVAILABLE', error: PUBLIC_MODERATION_UNAVAILABLE_MSG }, 503);
      return true;
    }
    const impact = await computePublisherImpact(resolved.canonicalDid, deps);
    json(
      {
        ok: true,
        targetDid: resolved.canonicalDid,
        network: resolved.network,
        accountKey: resolved.accountKey,
        status: current.status ?? 'active',
        revision: current.revision ?? 0,
        requiresOfferReview: current.requiresOfferReview ?? false,
        reasonCode: current.reasonCode ?? null,
        caseRef: current.caseRef ?? null,
        appealRef: current.appealRef ?? null,
        effectiveAt: current.effectiveAt ?? null,
        nextReviewAt: current.nextReviewAt ?? null,
        impact,
      },
      200,
    );
    return true;
  }

  // POST /api/v1/marketplace/admin/publishers/suspend & /reinstate
  if (
    (path === '/api/v1/marketplace/admin/publishers/suspend' ||
      path === '/api/v1/marketplace/admin/publishers/reinstate') &&
    req.method === 'POST'
  ) {
    const action = path.endsWith('/suspend') ? 'suspend' : 'reinstate';
    const body = await readBody(req);
    const rawTarget = String(body.targetDid || '').trim();
    const resolved = resolveCanonicalPublisherKey(rawTarget);
    if (!resolved) {
      json(
        {
          ok: false,
          code: 'INVALID_TARGET_DID',
          error: 'targetDid must be a valid network-bound did:ccd:(mainnet|testnet):<address>.',
        },
        400,
      );
      return true;
    }
    const expectedRevision = Number(body.expectedRevision);
    const idempotencyKey = String(body.idempotencyKey || '').trim();
    const reasonCode = String(body.reasonCode || '').trim();
    const caseRef = String(body.caseRef || '').trim();
    const nextReviewAt = typeof body.nextReviewAt === 'string' && body.nextReviewAt.trim() ? body.nextReviewAt.trim() : undefined;

    if (Array.isArray(body.approvedOffers) && body.approvedOffers.length > 0) {
      json(
        {
          ok: false,
          code: 'INVALID_INPUT',
          error:
            'Bulk approvedOffers on reinstatement is forbidden; approve each reviewed offer separately via POST /api/v1/marketplace/admin/publishers/approve-offer with its own signed actionAuth.',
        },
        400,
      );
      return true;
    }

    // 1. Permit exact idempotent retry cleanly (and reject conflicting key reuse with 409)
    const idemCheck = moderationStore.lookupIdempotentDecision({
      actorDid: auth.principal.canonicalDid,
      targetDid: resolved.canonicalDid,
      action,
      expectedRevision,
      idempotencyKey,
      reasonCode,
      caseRef,
      nextReviewAt,
    });
    if (idemCheck.status === 'hit') {
      const impact = await computePublisherImpact(resolved.canonicalDid, deps);
      json({ ...idemCheck.response, impact }, 200);
      return true;
    }
    if (idemCheck.status === 'conflict') {
      json(
        {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          error: 'IDEMPOTENCY_CONFLICT: idempotencyKey was already used for a different actor, target, action, or terms.',
        },
        409,
      );
      return true;
    }

    // 2. Require fresh wallet authorization bound to the exact action, canonical target, network,
    //    revision, case, reason, review date, nonce, and expiry!
    const freshAuth = await verifyFreshAdminActionAuth(
      body.actionAuth,
      {
        action,
        targetDid: resolved.canonicalDid,
        network: resolved.network,
        expectedRevision,
        caseRef,
        reasonCode,
        nextReviewAt: nextReviewAt ?? null,
      },
      deps.accountInfoSource,
    );
    if (!freshAuth.ok) {
      json({ ok: false, code: freshAuth.code, error: freshAuth.error }, freshAuth.status);
      return true;
    }

    const decisionInput = {
      actorDid: auth.principal.canonicalDid,
      targetDid: resolved.canonicalDid,
      expectedRevision,
      idempotencyKey,
      reasonCode,
      caseRef,
      confirmTargetDid: String(body.confirmTargetDid || ''),
      nextReviewAt,
      actionNonce: freshAuth.nonce,
      correlationId,
    };
    const decision =
      action === 'suspend'
        ? moderationStore.suspendPublisher(decisionInput)
        : moderationStore.reinstatePublisher(decisionInput);
    if (!decision.ok) {
      json(decision, decision.status);
      return true;
    }
    alertsStore?.recordEventSafe({
      eventType: action === 'suspend' ? 'mod.decision.suspended' : 'mod.decision.reinstated',
      outcome: 'committed',
      reasonCode: decision.reasonCode || (action === 'suspend' ? 'PUBLISHER_SUSPENDED' : 'PUBLISHER_REINSTATED'),
      verifiedActorDid: auth.principal.canonicalDid,
      targetPublisherDid: decision.targetDid,
      resourceKind: 'admin',
      resourceId: decision.targetDid,
      revision: decision.revision,
      decisionId: decision.decisionId,
      httpMethod: 'POST',
      routeGroup: `admin.publishers.${action}`,
      correlationId,
    });
    const impact = await computePublisherImpact(decision.targetDid, deps);
    json({ ...decision, impact }, 200);
    return true;
  }

  // POST /api/v1/marketplace/admin/publishers/approve-offer
  if (path === '/api/v1/marketplace/admin/publishers/approve-offer' && req.method === 'POST') {
    const body = await readBody(req);
    const resolved = resolveCanonicalPublisherKey(String(body.targetDid || '').trim());
    if (!resolved) {
      json(
        {
          ok: false,
          code: 'INVALID_TARGET_DID',
          error: 'targetDid must be a valid network-bound did:ccd:(mainnet|testnet):<address>.',
        },
        400,
      );
      return true;
    }
    const kind = body.kind === 'service' || body.kind === 'package' ? body.kind : undefined;
    const slug = String(body.slug || '').trim();
    const offerRevision = Number(body.offerRevision);
    const expectedPublisherRevision = Number(body.expectedPublisherRevision);
    const idempotencyKey = String(body.idempotencyKey || '').trim();
    const reasonCode = String(body.reasonCode || '').trim();
    const caseRef = String(body.caseRef || '').trim();
    if (!kind || !slug || !Number.isInteger(offerRevision) || offerRevision < 1) {
      json({ ok: false, code: 'INVALID_INPUT', error: 'kind ("service"|"package"), slug, and offerRevision (>=1) are required.' }, 400);
      return true;
    }

    const requestedInstanceId = typeof body.offerInstanceId === 'string' ? body.offerInstanceId.trim() : '';
    const requestedTermsDigest = typeof body.offerTermsDigest === 'string' ? body.offerTermsDigest.trim().toLowerCase() : '';
    if (!requestedInstanceId || !/^[a-f0-9]{64}$/.test(requestedTermsDigest)) {
      json(
        {
          ok: false,
          code: 'INVALID_INPUT',
          error:
            'offerInstanceId (non-empty listing incarnation ID) and offerTermsDigest (64-hex SHA-256) are required and must be bound into the signed actionAuth.',
        },
        400,
      );
      return true;
    }

    // Verify the target offer CURRENTLY EXISTS, belongs to the canonical target publisher,
    // and matches `offerRevision`, `offerInstanceId`, AND `offerTermsDigest`!
    let liveOfferInstanceId: string | undefined;
    let liveOfferTermsDigest: string | undefined;
    if (kind === 'service') {
      try {
        deps.x402Store.syncFromDisk({ strict: true });
      } catch {
        json({ ok: false, code: 'X402_MARKETPLACE_UNAVAILABLE', error: 'Marketplace store is currently unavailable.' }, 503);
        return true;
      }
      const liveSvc = deps.x402Store.getService(slug);
      if (!liveSvc) {
        json({ ok: false, code: 'OFFER_NOT_FOUND', error: `Service "${slug}" does not currently exist.` }, 404);
        return true;
      }
      const svcPubKey = resolveCanonicalPublisherKey(liveSvc.publisherDid);
      if (!svcPubKey || svcPubKey.network !== resolved.network || svcPubKey.accountKey !== resolved.accountKey) {
        json({ ok: false, code: 'OFFER_OWNERSHIP_MISMATCH', error: `Service "${slug}" does not belong to target publisher ${resolved.canonicalDid}.` }, 403);
        return true;
      }
      if ((liveSvc.revision ?? 1) !== offerRevision) {
        json(
          {
            ok: false,
            code: 'OFFER_REVISION_MISMATCH',
            error: `Service "${slug}" is currently at revision ${liveSvc.revision ?? 1}, not ${offerRevision}. Refresh impact preview before approving.`,
          },
          409,
        );
        return true;
      }
      liveOfferInstanceId = liveSvc.listingId;
      liveOfferTermsDigest = computeX402ServiceTermsDigest(liveSvc);
    } else {
      try {
        deps.marketplaceRegistry.syncFromDisk({ strict: true });
      } catch {
        json({ ok: false, code: 'MARKETPLACE_REGISTRY_UNAVAILABLE', error: 'Marketplace package registry store is currently unavailable.' }, 503);
        return true;
      }
      const livePkg = deps.marketplaceRegistry.getPackage(slug, { includeSuspended: true });
      if (!livePkg) {
        json({ ok: false, code: 'OFFER_NOT_FOUND', error: `Package "${slug}" does not currently exist.` }, 404);
        return true;
      }
      const pkgPubKey = resolveCanonicalPublisherKey(livePkg.listing.publisherDid);
      if (!pkgPubKey || pkgPubKey.network !== resolved.network || pkgPubKey.accountKey !== resolved.accountKey) {
        json({ ok: false, code: 'OFFER_OWNERSHIP_MISMATCH', error: `Package "${slug}" does not belong to target publisher ${resolved.canonicalDid}.` }, 403);
        return true;
      }
      if (livePkg.listing.revision !== offerRevision) {
        json(
          {
            ok: false,
            code: 'OFFER_REVISION_MISMATCH',
            error: `Package "${slug}" is currently at revision ${livePkg.listing.revision}, not ${offerRevision}. Refresh impact preview before approving.`,
          },
          409,
        );
        return true;
      }
      liveOfferInstanceId = livePkg.listing.listingId;
      liveOfferTermsDigest = computeMarketplacePackageTermsDigest(livePkg.listing);
    }
    if (!liveOfferInstanceId || requestedInstanceId !== liveOfferInstanceId) {
      json({ ok: false, code: 'OFFER_REVISION_MISMATCH', error: 'offerInstanceId does not match the current live listing incarnation.' }, 409);
      return true;
    }
    if (!liveOfferTermsDigest || requestedTermsDigest !== liveOfferTermsDigest) {
      json({ ok: false, code: 'OFFER_REVISION_MISMATCH', error: 'offerTermsDigest does not match the current live listing terms.' }, 409);
      return true;
    }

    const idemCheck = moderationStore.lookupIdempotentDecision({
      actorDid: auth.principal.canonicalDid,
      targetDid: resolved.canonicalDid,
      action: 'approve_offer',
      expectedRevision: expectedPublisherRevision,
      idempotencyKey,
      reasonCode,
      caseRef,
      offerKind: kind,
      offerSlug: slug,
      offerRevision,
      offerInstanceId: liveOfferInstanceId,
      offerTermsDigest: liveOfferTermsDigest,
    });
    if (idemCheck.status === 'hit') {
      json(idemCheck.response, 200);
      return true;
    }
    if (idemCheck.status === 'conflict') {
      json(
        {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          error: 'IDEMPOTENCY_CONFLICT: idempotencyKey was already used for a different approval or terms.',
        },
        409,
      );
      return true;
    }

    const freshAuth = await verifyFreshAdminActionAuth(
      body.actionAuth,
      {
        action: 'approve_offer',
        targetDid: resolved.canonicalDid,
        network: resolved.network,
        expectedRevision: expectedPublisherRevision,
        caseRef,
        reasonCode,
        nextReviewAt: null,
        offerKind: kind,
        offerSlug: slug,
        offerRevision,
        offerInstanceId: requestedInstanceId,
        offerTermsDigest: requestedTermsDigest,
      },
      deps.accountInfoSource,
    );
    if (!freshAuth.ok) {
      json({ ok: false, code: freshAuth.code, error: freshAuth.error }, freshAuth.status);
      return true;
    }

    const approved = moderationStore.approveOfferForRelist({
      actorDid: auth.principal.canonicalDid,
      targetDid: resolved.canonicalDid,
      kind,
      slug,
      offerRevision,
      offerInstanceId: liveOfferInstanceId,
      offerTermsDigest: liveOfferTermsDigest,
      expectedPublisherRevision,
      idempotencyKey,
      reasonCode,
      caseRef,
      confirmTargetDid: String(body.confirmTargetDid || ''),
      actionNonce: freshAuth.nonce,
      correlationId,
    });
    if (!approved.ok) {
      json(approved, approved.status);
      return true;
    }
    alertsStore?.recordEventSafe({
      eventType: 'mod.decision.offer_approved',
      outcome: 'committed',
      reasonCode: reasonCode || 'OFFER_APPROVED',
      verifiedActorDid: auth.principal.canonicalDid,
      targetPublisherDid: resolved.canonicalDid,
      resourceKind: kind === 'service' ? 'service' : 'package',
      resourceId: slug,
      revision: offerRevision,
      decisionId: approved.decisionId,
      httpMethod: 'POST',
      routeGroup: 'admin.publishers.approve_offer',
      correlationId,
    });
    json(approved, 200);
    return true;
  }

  // POST /api/v1/marketplace/admin/publisher-events/query (body-based private search — keeps caseRef out of URLs/logs)
  if (path === '/api/v1/marketplace/admin/publisher-events/query' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const result = moderationStore.listPublisherEvents({
        caseRef: typeof body.caseRef === 'string' ? body.caseRef : undefined,
        publisherDid: typeof body.publisher === 'string' ? body.publisher : undefined,
        eventType: typeof body.eventType === 'string' ? body.eventType : undefined,
        since: typeof body.since === 'string' ? body.since : undefined,
        until: typeof body.until === 'string' ? body.until : undefined,
        cursor: typeof body.cursor === 'string' ? body.cursor : undefined,
        limit: body.limit !== undefined ? Number(body.limit) : undefined,
      });
      json({ ok: true, ...result }, 200);
    } catch {
      json({ ok: false, code: 'MODERATION_STORE_UNAVAILABLE', error: PUBLIC_MODERATION_UNAVAILABLE_MSG }, 503);
    }
    return true;
  }

  // GET /api/v1/marketplace/admin/publisher-events (rejects sensitive caseRef/reason in URL query string!)
  if (path === '/api/v1/marketplace/admin/publisher-events' && req.method === 'GET') {
    if (url.searchParams.has('caseRef') || url.searchParams.has('reason')) {
      json(
        {
          ok: false,
          code: 'SENSITIVE_QUERY_PARAM_FORBIDDEN',
          error: 'Restricted case references and reasons are forbidden in URL query strings. Use POST /api/v1/marketplace/admin/publisher-events/query instead.',
        },
        400,
      );
      return true;
    }
    try {
      const result = moderationStore.listPublisherEvents({
        publisherDid: url.searchParams.get('publisher') ?? undefined,
        eventType: url.searchParams.get('eventType') ?? undefined,
        since: url.searchParams.get('since') ?? undefined,
        until: url.searchParams.get('until') ?? undefined,
        cursor: url.searchParams.get('cursor') ?? undefined,
        limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
      });
      json({ ok: true, ...result }, 200);
    } catch {
      json({ ok: false, code: 'MODERATION_STORE_UNAVAILABLE', error: PUBLIC_MODERATION_UNAVAILABLE_MSG }, 503);
    }
    return true;
  }

  return false;
}
