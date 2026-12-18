// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Admin HTTP Contract for Reversible Publisher Suspension (`/api/v1/marketplace/admin/*`).
 *
 * All endpoints enforce verified fixed mainnet platform admin authority server-side,
 * emit `Cache-Control: no-store`, keep sensitive fields out of URLs, and fail closed
 * (`503 MODERATION_STORE_UNAVAILABLE`) if the moderation database is unavailable.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { X402ServiceMarketplaceStore } from '@agent-os-protocol/concordium-commerce';
import {
  FIXED_PLATFORM_ADMIN_MAINNET_DID,
  requireVerifiedSellerPrincipal,
} from '../auth/platform-admin.js';
import type { LobbyStore } from '../store.js';
import type { LiveMarketplaceRegistry } from '../routes/marketplace-registry-routes.js';
import {
  PublisherModerationStore,
  resolveCanonicalPublisherKey,
} from './publisher-moderation-store.js';

export interface PublisherModerationRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  path: string;
  readBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  json: (data: unknown, status?: number) => void;
  moderationStore: PublisherModerationStore;
  x402Store: X402ServiceMarketplaceStore;
  marketplaceRegistry: LiveMarketplaceRegistry;
  lobbyStore: LobbyStore;
}

function getCallerCorrelationId(req: IncomingMessage): string | undefined {
  const raw = req.headers['x-request-id'];
  if (typeof raw === 'string' && raw.trim()) return raw.trim().slice(0, 128);
  return undefined;
}

async function computePublisherImpact(
  targetDid: string,
  deps: Pick<PublisherModerationRouteDeps, 'x402Store' | 'marketplaceRegistry' | 'lobbyStore'>,
) {
  const targetKey = resolveCanonicalPublisherKey(targetDid);
  const matchesTarget = (candidateDid: string | undefined | null): boolean => {
    if (!targetKey || !candidateDid) return false;
    const ck = resolveCanonicalPublisherKey(candidateDid);
    return Boolean(ck && ck.network === targetKey.network && ck.accountKey === targetKey.accountKey);
  };

  try {
    deps.x402Store.syncFromDisk();
  } catch {
    // non-fatal for read-only impact preview
  }
  const allServices = deps.x402Store.listServices({ activeOnly: false, limit: 1000 });
  const services = allServices
    .filter((s) => matchesTarget(s.publisherDid))
    .map((s) => ({
      slug: s.slug,
      title: s.title,
      status: s.status,
      revision: s.revision ?? 1,
      lobbyId: s.lobbyId ?? null,
    }));

  const allPackages = deps.marketplaceRegistry.search({ includeRevoked: true, includeSuspended: true });
  const packages = allPackages
    .filter((p) => matchesTarget(p.publisherDid))
    .map((p) => ({
      slug: p.slug,
      title: p.manifest.title,
      version: p.manifest.version,
      kind: p.manifest.kind,
    }));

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
    // ignore lobby listing errors in impact preview
  }

  // Count outstanding orders for affected services without exposing buyer PII
  const serviceSlugs = new Set(services.map((s) => s.slug));
  let outstandingOrders = 0;
  try {
    for (const slug of serviceSlugs) {
      outstandingOrders += deps.x402Store.countPendingDeliveriesForSlug(slug);
    }
  } catch {
    // optional method
  }

  const adminKey = resolveCanonicalPublisherKey(FIXED_PLATFORM_ADMIN_MAINNET_DID);
  const isSolePlatformAdmin = Boolean(
    targetKey && adminKey && targetKey.network === adminKey.network && targetKey.accountKey === adminKey.accountKey,
  );

  return {
    services,
    packages,
    outstandingOrders,
    sharedLobbies,
    isSolePlatformAdmin,
  };
}

export async function handlePublisherModerationAdminRoutes(
  deps: PublisherModerationRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, readBody, json, moderationStore } = deps;
  const isModerationAdminRoute =
    path === '/api/v1/marketplace/admin/publishers/impact' ||
    path === '/api/v1/marketplace/admin/publishers/suspend' ||
    path === '/api/v1/marketplace/admin/publishers/reinstate' ||
    path === '/api/v1/marketplace/admin/publisher-events';

  if (!isModerationAdminRoute) return false;

  res.setHeader('Cache-Control', 'no-store');
  const correlationId = getCallerCorrelationId(req);

  const auth = requireVerifiedSellerPrincipal(req);
  if (!auth.ok) {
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
    json(
      {
        ok: false,
        code: 'MODERATION_STORE_UNAVAILABLE',
        error: moderationStore.getUnavailableError() || 'MODERATION_STORE_UNAVAILABLE: Moderation store is unavailable.',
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
      json({ ok: false, code: 'MODERATION_STORE_UNAVAILABLE', error: current.error }, 503);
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
    const isSuspend = path.endsWith('/suspend');
    const body = await readBody(req);
    const decision = isSuspend
      ? moderationStore.suspendPublisher({
          actorDid: auth.principal.canonicalDid,
          targetDid: String(body.targetDid || ''),
          expectedRevision: Number(body.expectedRevision),
          idempotencyKey: String(body.idempotencyKey || ''),
          reasonCode: String(body.reasonCode || ''),
          caseRef: String(body.caseRef || ''),
          confirmTargetDid: String(body.confirmTargetDid || ''),
          nextReviewAt: typeof body.nextReviewAt === 'string' ? body.nextReviewAt : undefined,
          correlationId,
        })
      : moderationStore.reinstatePublisher({
          actorDid: auth.principal.canonicalDid,
          targetDid: String(body.targetDid || ''),
          expectedRevision: Number(body.expectedRevision),
          idempotencyKey: String(body.idempotencyKey || ''),
          reasonCode: String(body.reasonCode || ''),
          caseRef: String(body.caseRef || ''),
          confirmTargetDid: String(body.confirmTargetDid || ''),
          nextReviewAt: typeof body.nextReviewAt === 'string' ? body.nextReviewAt : undefined,
          correlationId,
        });
    if (!decision.ok) {
      json(decision, decision.status);
      return true;
    }
    const impact = await computePublisherImpact(decision.targetDid, deps);
    json({ ...decision, impact }, 200);
    return true;
  }

  // GET /api/v1/marketplace/admin/publisher-events
  if (path === '/api/v1/marketplace/admin/publisher-events' && req.method === 'GET') {
    try {
      const result = moderationStore.listPublisherEvents({
        caseRef: url.searchParams.get('caseRef') ?? undefined,
        publisherDid: url.searchParams.get('publisher') ?? undefined,
        eventType: url.searchParams.get('eventType') ?? undefined,
        since: url.searchParams.get('since') ?? undefined,
        until: url.searchParams.get('until') ?? undefined,
        cursor: url.searchParams.get('cursor') ?? undefined,
        limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
      });
      json({ ok: true, ...result }, 200);
    } catch (err) {
      json(
        {
          ok: false,
          code: 'MODERATION_STORE_UNAVAILABLE',
          error: err instanceof Error ? err.message : String(err),
        },
        503,
      );
    }
    return true;
  }

  return false;
}
