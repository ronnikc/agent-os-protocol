// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Cryptographically Signed Marketplace Browser &
 * 1-Click Verified Install (Sprint 15.1.0 / AO-15B):
 *
 *   GET  /api/marketplace/catalog
 *   POST /api/marketplace/verify
 *   POST /api/marketplace/install
 */

import {
  computeProofBackedReputation,
  verifyMarketplacePackage,
  type SignedMarketplaceManifest,
  type VerifiedReputationProof,
} from '@agent-os-protocol/protocol-core';
import { BUILTIN_FACILITATOR_PRESETS } from '@agent-os-protocol/concordium-commerce';
import { assertNotVoiceSigned } from '@agent-os/adapters';
import type { PanelRouteContext } from './types.js';

export interface MarketplaceCatalogListing {
  manifest: SignedMarketplaceManifest;
  artifactContent: string;
}

export interface MarketplaceRouteDeps {
  getCatalog?: () => MarketplaceCatalogListing[];
  onInstall?: (listing: MarketplaceCatalogListing) => Promise<void> | void;
}

const installedPackages = new Map<string, { manifest: SignedMarketplaceManifest; installedAt: string }>();

export async function handleMarketplaceRoutes(
  ctx: PanelRouteContext,
  deps: MarketplaceRouteDeps = {},
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson, isAllowedLocalMutation } = ctx;
  if (!path.startsWith('/api/marketplace/')) return false;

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
    const result = verifyMarketplacePackage(manifest, artifactContent);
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
    const verified = verifyMarketplacePackage(manifest, artifactContent);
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
