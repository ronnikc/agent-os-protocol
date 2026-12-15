// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 35 (`AO-35A`–`AO-35C`): Hosted Concordium & Multi-Chain x402 Paid Services Marketplace Routes.
 *
 * Endpoints:
 *  - GET  /api/v1/marketplace/services                — public searchable catalog + templates + supported chains
 *  - POST /api/v1/marketplace/services                — publish/update x402 paid service (verified did:ccd: required)
 *  - GET  /api/v1/marketplace/services/:slug          — single service details + recent verifiable receipts
 *  - GET  /api/v1/marketplace/services/:slug/receipts — public SHA-256 delivery receipts
 *  - GET  /.well-known/x402.json                      — standard x402 discovery directory feed
 *  - GET  /x402/services/:slug                        — HTTP 402 Payment Required quote (or 200 if ?format=quote)
 *  - POST /x402/services/:slug/invoke                 — x402-gated execution (402 if unpaid, 409 on replay, 200 with receipt)
 *  - GET  /x402/artifacts/:id                         — serves generated PNG/SVG deliverable artifacts
 */

import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  SUPPORTED_X402_MERCHANT_CHAINS,
  X402_MERCHANT_ERROR_CODES,
  X402_SERVICE_TEMPLATES,
  executeX402Service,
  parseX402PaymentHeader,
  type PublishX402ServiceInput,
  type X402DeliveryReceipt,
  type X402ServiceMarketplaceStore,
} from '@agent-os-protocol/concordium-commerce';
import { resolveProviderKey } from '../providers/key-custody.js';
import type { LobbyStore } from '../store.js';

export interface X402ServicesRouteContext {
  path: string;
  url: URL;
  req: IncomingMessage;
  res: ServerResponse;
  store: LobbyStore;
  x402Store: X402ServiceMarketplaceStore;
  publicOrigin: string;
  readBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  json: (data: unknown, status?: number) => void;
}

export async function handleX402ServicesRoutes(ctx: X402ServicesRouteContext): Promise<boolean> {
  const { path, url, req, res, store, x402Store, publicOrigin, readBody, json } = ctx;

  // 1. Standard /.well-known/x402.json discovery feed for x402-list.com & external agents
  if (path === '/.well-known/x402.json' && req.method === 'GET') {
    json(x402Store.buildWellKnownX402Manifest(publicOrigin), 200);
    return true;
  }

  // 1b. Public Agent ID Avatar upload (PNG / JPEG / WebP / SVG, <= 512 KB, SHA-256 content-addressed)
  if (path === '/api/v1/agent-lobby/agent-avatars' && req.method === 'POST') {
    const body = await readBody(req);
    const dataUrl = typeof body.dataUrl === 'string' ? body.dataUrl.trim() : '';
    const match = dataUrl.match(/^data:(image\/(?:png|jpeg|webp|svg\+xml));base64,([A-Za-z0-9+/=\s]+)$/);
    if (!match) {
      json({ ok: false, error: 'Avatar must be a base64 data URL of type image/png, image/jpeg, image/webp, or image/svg+xml.' }, 400);
      return true;
    }
    const contentType = match[1];
    const base64Data = match[2].replace(/\s+/g, '');
    const rawBytes = Buffer.from(base64Data, 'base64');
    if (rawBytes.byteLength === 0 || rawBytes.byteLength > 512 * 1024) {
      json({ ok: false, error: 'Avatar image must be between 1 byte and 512 KB.' }, 413);
      return true;
    }
    const stored = x402Store.storeArtifact('agent-id-avatar', contentType, base64Data);
    json(
      {
        ok: true,
        url: `${publicOrigin}/x402/artifacts/${stored.id}`,
        sha256: stored.sha256,
        contentType: stored.contentType,
        bytes: rawBytes.byteLength,
      },
      201,
    );
    return true;
  }

  // 2. Public artifact download (/x402/artifacts/:id)
  const artMatch = path.match(/^\/x402\/artifacts\/([a-zA-Z0-9._-]+)$/);
  if (artMatch && req.method === 'GET') {
    const artifact = x402Store.getArtifact(artMatch[1]);
    if (!artifact) {
      json({ error: 'Artifact not found or expired' }, 404);
      return true;
    }
    const buf = Buffer.from(artifact.base64Data, 'base64');
    res.writeHead(200, {
      'content-type': artifact.contentType,
      'content-length': String(buf.byteLength),
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
      'cache-control': 'public, max-age=86400',
      'x-agent-os-artifact-sha256': artifact.sha256,
    });
    res.end(buf);
    return true;
  }

  // 3. Catalog list & publish (/api/v1/marketplace/services)
  if (path === '/api/v1/marketplace/services' && req.method === 'GET') {
    const maxPriceRaw = url.searchParams.get('maxPriceUsd');
    const maxPriceUsd = maxPriceRaw !== null && maxPriceRaw !== '' ? Number(maxPriceRaw) : undefined;
    const chainsParam = url.searchParams.get('chains');
    const services = x402Store.listServices({
      query: url.searchParams.get('q') ?? url.searchParams.get('query') ?? undefined,
      category: url.searchParams.get('category') ?? undefined,
      chain: url.searchParams.get('chain') ?? undefined,
      chains: chainsParam ? chainsParam.split(',').map((c) => c.trim()).filter(Boolean) : undefined,
      maxPriceUsd: Number.isFinite(maxPriceUsd) ? maxPriceUsd : undefined,
      publisherDid: url.searchParams.get('publisherDid') ?? undefined,
      activeOnly: url.searchParams.get('includePaused') !== '1',
      limit: Number(url.searchParams.get('limit') ?? 50),
    });
    const allActive = x402Store.listServices({ activeOnly: true, limit: 100 });
    const concordiumCount = allActive.filter((s) => s.paymentRails.some((r) => r.chain.startsWith('ccd:'))).length;
    json({
      ok: true,
      count: services.length,
      stats: {
        totalActiveServices: allActive.length,
        concordiumServices: concordiumCount,
        supportedChainsCount: Object.keys(SUPPORTED_X402_MERCHANT_CHAINS).length,
      },
      services: services.map((s) => ({
        ...s,
        quoteUrl: `${publicOrigin}/x402/services/${encodeURIComponent(s.slug)}`,
        invokeUrl: `${publicOrigin}/x402/services/${encodeURIComponent(s.slug)}/invoke`,
      })),
      templates: X402_SERVICE_TEMPLATES,
      supportedChains: SUPPORTED_X402_MERCHANT_CHAINS,
    });
    return true;
  }

  if (path === '/api/v1/marketplace/services' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const published = x402Store.publishService(body as unknown as PublishX402ServiceInput);
      json(
        {
          ok: true,
          service: {
            ...published,
            quoteUrl: `${publicOrigin}/x402/services/${encodeURIComponent(published.slug)}`,
            invokeUrl: `${publicOrigin}/x402/services/${encodeURIComponent(published.slug)}/invoke`,
          },
        },
        201,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes(X402_MERCHANT_ERROR_CODES.PUBLISHER_DID_REQUIRED) ? 403 : 400;
      json({ ok: false, error: msg }, status);
    }
    return true;
  }

  // 4. Service details & receipts (/api/v1/marketplace/services/:slug[/receipts])
  const detailMatch = path.match(/^\/api\/v1\/marketplace\/services\/([^/]+)(?:\/(receipts))?$/);
  if (detailMatch && req.method === 'GET') {
    const slug = decodeURIComponent(detailMatch[1]);
    const sub = detailMatch[2];
    const svc = x402Store.getService(slug);
    if (!svc) {
      json({ ok: false, error: `${X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND}: Unknown service "${slug}".` }, 404);
      return true;
    }
    if (sub === 'receipts') {
      json({ ok: true, slug: svc.slug, receipts: x402Store.listReceipts(svc.slug, 50) }, 200);
      return true;
    }
    json(
      {
        ok: true,
        service: {
          ...svc,
          quoteUrl: `${publicOrigin}/x402/services/${encodeURIComponent(svc.slug)}`,
          invokeUrl: `${publicOrigin}/x402/services/${encodeURIComponent(svc.slug)}/invoke`,
        },
        recentReceipts: x402Store.listReceipts(svc.slug, 10),
      },
      200,
    );
    return true;
  }

  // 5. Standard x402 HTTP 402 quote & invocation (/x402/services/:slug[/invoke])
  const x402Match = path.match(/^\/x402\/services\/([^/]+)(?:\/(invoke))?$/);
  if (x402Match) {
    const slug = decodeURIComponent(x402Match[1]);
    const action = x402Match[2];

    if (req.method === 'GET' && !action) {
      try {
        const quote = x402Store.buildHttp402Quote(slug, publicOrigin);
        const status = url.searchParams.get('format') === 'quote' ? 200 : 402;
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'access-control-allow-origin': '*',
          'x-payment-protocol': 'x402/v2',
        });
        res.end(JSON.stringify(quote));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        json({ ok: false, error: msg }, msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND) ? 404 : 400);
      }
      return true;
    }

    if (req.method === 'POST' && action === 'invoke') {
      const svc = x402Store.getService(slug);
      if (!svc) {
        json({ ok: false, error: `${X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND}: Unknown x402 service "${slug}".` }, 404);
        return true;
      }
      const body = await readBody(req);
      const isDryRun = url.searchParams.get('dryRun') === '1' || body.dryRun === true;
      const input = (body.input && typeof body.input === 'object' ? body.input : body) as Record<string, unknown>;

      if (isDryRun) {
        const quote = x402Store.buildHttp402Quote(svc.slug, publicOrigin);
        const execResult = await executeX402Service({
          service: svc,
          input,
          resolvedKey: null,
          dryRun: true,
        });
        let artifactUrl: string | undefined;
        let outputSha256: string;
        if (execResult.base64Data) {
          const stored = x402Store.storeArtifact(svc.slug, execResult.contentType, execResult.base64Data);
          artifactUrl = `${publicOrigin}/x402/artifacts/${stored.id}`;
          outputSha256 = stored.sha256;
        } else {
          outputSha256 = createHash('sha256').update(execResult.text || '').digest('hex');
        }
        const firstRail = svc.paymentRails[0];
        const previewReceipt: X402DeliveryReceipt = {
          schema: 'agent-os-x402-delivery-receipt/v1',
          receiptId: `rcpt_dry_${randomBytes(6).toString('hex')}`,
          serviceSlug: svc.slug,
          agentDid: svc.agentDid,
          publisherDid: svc.publisherDid,
          paymentId: quote.paymentId,
          network: firstRail.chain,
          asset: firstRail.asset,
          amountDisplay: firstRail.amountDisplay,
          payTo: firstRail.payTo,
          payer: 'dry-run-preview',
          txHash: 'dry-run-no-settlement',
          settlementMode: svc.settlementMode,
          dryRun: true,
          outputContentType: execResult.contentType,
          outputSha256,
          artifactUrl,
          deliveredAt: new Date().toISOString(),
        };
        json({
          ok: true,
          dryRun: true,
          quote,
          output: {
            contentType: execResult.contentType,
            text: execResult.contentType.startsWith('image/') ? undefined : execResult.text,
            artifactUrl,
            sha256: outputSha256,
            providerUsed: execResult.providerUsed,
            modelUsed: execResult.modelUsed,
            liveModelExecuted: execResult.liveModelExecuted,
          },
          deliveryReceipt: previewReceipt,
        });
        return true;
      }

      // Live x402-gated invocation: require PAYMENT-SIGNATURE or X-PAYMENT header
      const rawPaymentHeader =
        (typeof req.headers['payment-signature'] === 'string' ? req.headers['payment-signature'] : '') ||
        (typeof req.headers['x-payment'] === 'string' ? req.headers['x-payment'] : '');
      if (!rawPaymentHeader) {
        const quote = x402Store.buildHttp402Quote(svc.slug, publicOrigin);
        res.writeHead(402, {
          'content-type': 'application/json; charset=utf-8',
          'access-control-allow-origin': '*',
          'x-payment-protocol': 'x402/v2',
        });
        res.end(
          JSON.stringify({
            ok: false,
            code: X402_MERCHANT_ERROR_CODES.PAYMENT_REQUIRED,
            message: 'HTTP 402 Payment Required. Submit a signed PAYMENT-SIGNATURE or X-PAYMENT header matching one of accepts[], or pass ?dryRun=1 for a free preview.',
            ...quote,
          }),
        );
        return true;
      }

      const parsedPayment = parseX402PaymentHeader(rawPaymentHeader);
      if (!parsedPayment) {
        json(
          {
            ok: false,
            code: X402_MERCHANT_ERROR_CODES.PAYMENT_INVALID,
            error: 'Could not parse PAYMENT-SIGNATURE / X-PAYMENT JSON or base64 payload.',
          },
          402,
        );
        return true;
      }

      let consumed: { rail: (typeof svc.paymentRails)[number]; paymentId: string; txHash: string; payer: string };
      try {
        consumed = x402Store.verifyAndConsumePayment(svc.slug, parsedPayment);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg.includes(X402_MERCHANT_ERROR_CODES.PAYMENT_REPLAY_DETECTED) ? 409 : 402;
        json({ ok: false, error: msg }, status);
        return true;
      }

      // Resolve seller's encrypted Lobby API key in-process (never returned or logged!)
      const resolvedKey = svc.lobbyId
        ? await resolveProviderKey(store, svc.lobbyId, svc.provider, svc.agentRoleId).catch(() => null)
        : null;

      try {
        const execResult = await executeX402Service({
          service: svc,
          input,
          resolvedKey,
          dryRun: false,
        });
        let artifactUrl: string | undefined;
        let outputSha256: string;
        if (execResult.base64Data) {
          const stored = x402Store.storeArtifact(svc.slug, execResult.contentType, execResult.base64Data);
          artifactUrl = `${publicOrigin}/x402/artifacts/${stored.id}`;
          outputSha256 = stored.sha256;
        } else {
          outputSha256 = createHash('sha256').update(execResult.text || '').digest('hex');
        }
        const receipt: X402DeliveryReceipt = {
          schema: 'agent-os-x402-delivery-receipt/v1',
          receiptId: `rcpt_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`,
          serviceSlug: svc.slug,
          agentDid: svc.agentDid,
          publisherDid: svc.publisherDid,
          paymentId: consumed.paymentId,
          network: consumed.rail.chain,
          asset: consumed.rail.asset,
          amountDisplay: consumed.rail.amountDisplay,
          payTo: consumed.rail.payTo,
          payer: consumed.payer,
          txHash: consumed.txHash,
          settlementMode: svc.settlementMode,
          dryRun: false,
          outputContentType: execResult.contentType,
          outputSha256,
          artifactUrl,
          deliveredAt: new Date().toISOString(),
        };
        x402Store.recordReceipt(receipt);
        json(
          {
            ok: true,
            dryRun: false,
            output: {
              contentType: execResult.contentType,
              text: execResult.contentType.startsWith('image/') ? undefined : execResult.text,
              artifactUrl,
              sha256: outputSha256,
              providerUsed: execResult.providerUsed,
              modelUsed: execResult.modelUsed,
              liveModelExecuted: execResult.liveModelExecuted,
            },
            deliveryReceipt: receipt,
          },
          200,
        );
      } catch (err) {
        json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 502);
      }
      return true;
    }
  }

  return false;
}
