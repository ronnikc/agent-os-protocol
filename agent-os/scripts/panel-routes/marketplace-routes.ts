// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Cryptographically Signed Marketplace Browser &
 * 1-Click Verified Install (Sprint 15.1.0 / AO-15B):
 *
 *   GET  /api/marketplace/catalog
 *   POST /api/marketplace/verify
 *   POST /api/marketplace/install
 *   GET  /api/marketplace/lobby/services   (read-only lobby proxy, see marketplace-lobby-routes.ts)
 *
 * Registry fetches always go to the operator-configured registry (`getRegistryUrl`,
 * `AGENT_OS_MARKETPLACE_REGISTRY_URL`, `AGENT_OS_LOBBY_URL`, else the public lobby): a caller-supplied
 * registry URL is ignored, so these routes cannot be pointed at an arbitrary host.
 */

import {
  computeProofBackedReputation,
  verifyMarketplacePackageWithRevocation,
  type PublisherRevocationList,
  type SignedMarketplaceManifest,
  type VerifiedReputationProof,
} from '@agent-os-protocol/protocol-core';
import { BUILTIN_FACILITATOR_PRESETS } from '@agent-os-protocol/concordium-commerce';
import { assertNotVoiceSigned } from '@agent-os/adapters';
import type { PanelRouteContext } from './types.js';
import { handleMarketplaceLobbyRoutes, MARKETPLACE_LOBBY_ROUTE_PREFIX } from './marketplace-lobby-routes.js';

export interface MarketplaceCatalogListing {
  manifest: SignedMarketplaceManifest;
  artifactContent: string;
}

export interface MarketplaceRouteDeps {
  getCatalog?: () => MarketplaceCatalogListing[];
  onInstall?: (listing: MarketplaceCatalogListing) => Promise<void> | void;
  getRegistryUrl?: () => string;
  fetchImpl?: typeof fetch;
}

const installedPackages = new Map<string, { manifest: SignedMarketplaceManifest; installedAt: string }>();

export async function handleMarketplaceRoutes(
  ctx: PanelRouteContext,
  deps: MarketplaceRouteDeps = {},
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation } = ctx;
  if (!path.startsWith('/api/marketplace/')) return false;
  if (path.startsWith(MARKETPLACE_LOBBY_ROUTE_PREFIX)) {
    return handleMarketplaceLobbyRoutes(ctx, deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {});
  }
  const fetchFn = deps.fetchImpl ?? fetch;
  // Operator configuration only: a caller-supplied registry (query/body) is never fetched.
  const resolveRegistryUrl = (): string =>
    (deps.getRegistryUrl?.() || process.env.AGENT_OS_MARKETPLACE_REGISTRY_URL || process.env.AGENT_OS_LOBBY_URL || 'https://lobby.agent-os-protocol.com').replace(/\/+$/, '');

  if (path === '/api/marketplace/live-search' && method === 'GET') {
    const registryUrl = resolveRegistryUrl();
    const qs = new URLSearchParams();
    if (url.searchParams.get('q')) qs.set('q', url.searchParams.get('q')!);
    if (url.searchParams.get('kind')) qs.set('kind', url.searchParams.get('kind')!);
    try {
      const [searchResp, revResp] = await Promise.all([
        fetchFn(`${registryUrl}/api/v1/marketplace/search${qs.toString() ? `?${qs.toString()}` : ''}`),
        fetchFn(`${registryUrl}/api/v1/marketplace/revocations`),
      ]);
      const searchJson = (await searchResp.json()) as Record<string, any>;
      const revJson = revResp.ok ? ((await revResp.json()) as Record<string, any>) : {};
      sendJson(
        res,
        {
          ok: searchResp.ok,
          registryUrl,
          packages: Array.isArray(searchJson.packages) ? searchJson.packages : [],
          revocationList: revJson.revocationList ?? null,
        },
        searchResp.ok ? 200 : 502,
        req,
      );
    } catch (err) {
      sendJson(
        res,
        { ok: false, registryUrl, packages: [], error: err instanceof Error ? err.message : String(err) },
        502,
        req,
      );
    }
    return true;
  }

  if (path === '/api/marketplace/install-from-registry' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Cross-origin marketplace install blocked.' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as Record<string, any>;
    const voiceGuard = assertNotVoiceSigned({
      body,
      headers: req.headers,
      actionDescription: 'Marketplace live registry installation',
    });
    if (!voiceGuard.allowed) {
      sendJson(res, { ok: false, code: voiceGuard.code, error: voiceGuard.error }, voiceGuard.status, req);
      return true;
    }
    if (body.humanConfirmed !== true) {
      sendJson(
        res,
        {
          ok: false,
          code: 'HUMAN_CONFIRMATION_REQUIRED',
          error: 'Explicit human confirmation reviewing publisher DID, safety score, and permissions is required before install.',
        },
        409,
        req,
      );
      return true;
    }
    const slug = String(body.slug ?? '').trim();
    if (!slug) {
      sendJson(res, { ok: false, error: 'slug is required.' }, 400, req);
      return true;
    }
    const registryUrl = resolveRegistryUrl();
    try {
      const [pkgResp, revResp] = await Promise.all([
        fetchFn(`${registryUrl}/api/v1/marketplace/packages/${encodeURIComponent(slug)}`),
        fetchFn(`${registryUrl}/api/v1/marketplace/revocations`),
      ]);
      if (!pkgResp.ok) {
        sendJson(res, { ok: false, code: 'PACKAGE_NOT_FOUND', error: `Package '${slug}' not found in registry.` }, 404, req);
        return true;
      }
      const pkgJson = (await pkgResp.json()) as { package?: { manifest: SignedMarketplaceManifest; artifactContent: string } };
      const revJson = revResp.ok ? ((await revResp.json()) as { revocationList?: PublisherRevocationList }) : {};
      const manifest = pkgJson.package?.manifest;
      const artifactContent = String(pkgJson.package?.artifactContent ?? '');
      if (!manifest) {
        sendJson(res, { ok: false, code: 'INVALID_REGISTRY_RESPONSE', error: 'Registry response missing signed manifest.' }, 502, req);
        return true;
      }

      // Offline client-side signature + SHA-256 + revocation + static safety re-verification (fail-closed)
      const verified = verifyMarketplacePackageWithRevocation(manifest, artifactContent, revJson.revocationList);
      if (!verified.valid) {
        sendJson(
          res,
          {
            ok: false,
            code: verified.code ?? 'MARKETPLACE_VERIFICATION_FAILED',
            errors: verified.errors,
            safetyReport: verified.safetyReport,
          },
          403,
          req,
        );
        return true;
      }

      if (deps.onInstall) {
        await deps.onInstall({ manifest, artifactContent });
      }
      const record = { manifest, installedAt: new Date().toISOString() };
      installedPackages.set(manifest.packageId, record);
      sendJson(res, { ok: true, installed: record, safetyReport: verified.safetyReport }, 200, req);
    } catch (err) {
      sendJson(res, { ok: false, code: 'REGISTRY_FETCH_FAILED', error: err instanceof Error ? err.message : String(err) }, 502, req);
    }
    return true;
  }

  if (path === '/api/marketplace/facilitators' && method === 'GET') {
    sendJson(
      res,
      {
        ok: true,
        defaultPresetId: 'self-hosted',
        presets: BUILTIN_FACILITATOR_PRESETS,
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/marketplace/reputation' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, any>;
    const packageId = String(body.packageId ?? '').trim();
    const proofs = Array.isArray(body.proofs) ? (body.proofs as VerifiedReputationProof[]) : [];
    if (!packageId) {
      sendJson(res, { ok: false, error: 'packageId is required.' }, 400, req);
      return true;
    }
    const summary = await computeProofBackedReputation(packageId, proofs);
    sendJson(res, { ok: true, reputation: summary }, 200, req);
    return true;
  }

  if (path === '/api/marketplace/catalog' && method === 'GET') {
    const listings = (deps.getCatalog?.() ?? []).map((item) => ({
      manifest: item.manifest,
      installed: installedPackages.has(item.manifest.packageId),
    }));
    sendJson(
      res,
      {
        ok: true,
        listings,
        installedCount: installedPackages.size,
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/marketplace/verify' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, any>;
    const manifest = body.manifest as SignedMarketplaceManifest;
    const artifactContent = String(body.artifactContent ?? '');
    const revocationList = body.revocationList as PublisherRevocationList | undefined;
    const result = verifyMarketplacePackageWithRevocation(manifest, artifactContent, revocationList);
    sendJson(res, { ok: result.valid, ...result }, result.valid ? 200 : 400, req);
    return true;
  }

  if (path === '/api/marketplace/install' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Cross-origin marketplace install blocked.' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as Record<string, any>;
    const voiceGuard = assertNotVoiceSigned({
      body,
      headers: req.headers,
      actionDescription: 'Marketplace package installation',
    });
    if (!voiceGuard.allowed) {
      sendJson(res, { ok: false, code: voiceGuard.code, error: voiceGuard.error }, voiceGuard.status, req);
      return true;
    }
    if (body.humanConfirmed !== true) {
      sendJson(
        res,
        {
          ok: false,
          code: 'HUMAN_CONFIRMATION_REQUIRED',
          error: 'Explicit human confirmation reviewing publisher DID, safety score, and permissions is required before install.',
        },
        409,
        req,
      );
      return true;
    }

    const manifest = body.manifest as SignedMarketplaceManifest;
    const artifactContent = String(body.artifactContent ?? '');
    const revocationList = body.revocationList as PublisherRevocationList | undefined;
    const verified = verifyMarketplacePackageWithRevocation(manifest, artifactContent, revocationList);
    if (!verified.valid) {
      sendJson(
        res,
        {
          ok: false,
          code: verified.code ?? 'MARKETPLACE_VERIFICATION_FAILED',
          errors: verified.errors,
          safetyReport: verified.safetyReport,
        },
        403,
        req,
      );
      return true;
    }

    if (deps.onInstall) {
      await deps.onInstall({ manifest, artifactContent });
    }
    const record = { manifest, installedAt: new Date().toISOString() };
    installedPackages.set(manifest.packageId, record);
    sendJson(res, { ok: true, installed: record, safetyReport: verified.safetyReport }, 200, req);
    return true;
  }

  sendJson(res, { ok: false, error: 'Unknown marketplace route' }, 404, req);
  return true;
}
