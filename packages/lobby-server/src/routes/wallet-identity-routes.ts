// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Modular lobby HTTP routes for Origin Wallet capability discovery and
 * single-use OpenID4VP / Origin ID presentation verification:
 *
 *   GET  /api/v1/agent-lobby/wallet-capabilities
 *   POST /api/v1/agent-lobby/wallet-presentations
 *   POST /api/v1/agent-lobby/wallet-presentations/:id/verify
 *   GET  /api/v1/agent-lobby/wallet-presentations/:id
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  PresentationSessionManager,
  createConcordiumIdpAdapter,
  createEudiAgeAdapter,
  createEudiPidAdapter,
  createMdlWalletAdapter,
  type OriginWalletId,
} from '@agent-os/identity-derived';

const WALLET_CAPABILITIES_PATH = '/api/v1/agent-lobby/wallet-capabilities';
const WALLET_PRESENTATIONS_PREFIX = '/api/v1/agent-lobby/wallet-presentations';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readBoundedJson(req: IncomingMessage, maxBytes = 65_536): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > maxBytes) {
      const err = new Error('Request payload exceeds size limit') as Error & { statusCode?: number };
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('Expected JSON object body');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Creates a default PresentationSessionManager reflecting the live environment's
 * configured trust roots. Profiles without configured verifiers/issuers stay
 * explicitly capability-gated (`enabled: false`) with a truthful `gatedReason`.
 */
export function createDefaultPresentationManager(): PresentationSessionManager {
  return new PresentationSessionManager({
    adapters: [
      createConcordiumIdpAdapter({ enabled: false, environment: 'production' }),
      createEudiPidAdapter({ trustedIssuers: [], enabled: false, environment: 'sandbox' }),
      createEudiAgeAdapter({ trustedIssuers: [], enabled: false, environment: 'sandbox' }),
      createMdlWalletAdapter({ walletId: 'google-mdl', enabled: false, environment: 'sandbox' }),
      createMdlWalletAdapter({ walletId: 'apple-mdl', enabled: false, environment: 'sandbox' }),
    ],
  });
}

function resolveRequestOrigin(req: IncomingMessage): string {
  const originHeader = req.headers.origin;
  if (typeof originHeader === 'string' && originHeader.trim()) {
    return originHeader.trim();
  }
  const host = req.headers.host ?? 'localhost';
  const proto = host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https';
  return `${proto}://${host}`;
}

function resolveTenant(req: IncomingMessage, url: URL, body?: Record<string, unknown>): string {
  const fromBody = typeof body?.tenant === 'string' ? body.tenant.trim() : '';
  const fromQuery = url.searchParams.get('tenant')?.trim() ?? '';
  const fromHeader = typeof req.headers['x-lobby-id'] === 'string' ? req.headers['x-lobby-id'].trim() : '';
  return fromBody || fromQuery || fromHeader || 'default';
}

export async function handleWalletIdentityRoutes(params: {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  url: URL;
  manager: PresentationSessionManager;
}): Promise<boolean> {
  const { req, res, path, url, manager } = params;

  if (req.method === 'GET' && path === WALLET_CAPABILITIES_PATH) {
    sendJson(res, 200, {
      profiles: manager.listCapabilities(),
    });
    return true;
  }

  if (req.method === 'POST' && path === WALLET_PRESENTATIONS_PREFIX) {
    try {
      const body = await readBoundedJson(req);
      const walletId = typeof body.walletId === 'string' ? (body.walletId.trim() as OriginWalletId) : undefined;
      if (!walletId) {
        sendJson(res, 400, { error: 'walletId is required' });
        return true;
      }
      const origin = typeof body.origin === 'string' && body.origin.trim() ? body.origin.trim() : resolveRequestOrigin(req);
      const tenant = resolveTenant(req, url, body);
      const purpose = typeof body.purpose === 'string' && body.purpose.trim() ? body.purpose.trim() : 'derived_passkey_enrollment';
      const policyVersion = typeof body.policyVersion === 'string' && body.policyVersion.trim() ? body.policyVersion.trim() : '1.0';
      const requestedPredicates = Array.isArray(body.requestedPredicates)
        ? body.requestedPredicates.filter((p): p is string => typeof p === 'string')
        : [];

      const request = manager.createRequest({
        walletId,
        origin,
        tenant,
        purpose,
        policyVersion,
        requestedPredicates,
      });
      sendJson(res, 201, { request });
      return true;
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode ?? 400;
      sendJson(res, status, { error: (err as Error).message });
      return true;
    }
  }

  const verifyMatch = path.match(/^\/api\/v1\/agent-lobby\/wallet-presentations\/([^/]+)\/verify$/);
  if (req.method === 'POST' && verifyMatch) {
    try {
      const sessionId = decodeURIComponent(verifyMatch[1]);
      const body = await readBoundedJson(req);
      const origin = typeof body.origin === 'string' && body.origin.trim() ? body.origin.trim() : resolveRequestOrigin(req);
      const tenant = resolveTenant(req, url, body);
      const verdict = await manager.submitPresentation({
        sessionId,
        origin,
        tenant,
        presentation: body.presentation,
      });
      sendJson(res, verdict.status === 'verified' ? 200 : 422, { verdict });
      return true;
    } catch (err) {
      const msg = (err as Error).message;
      const status = (err as { statusCode?: number })?.statusCode
        ?? (msg.includes('not found') ? 404 : msg.includes('replay') ? 409 : 400);
      sendJson(res, status, { error: msg });
      return true;
    }
  }

  const statusMatch = path.match(/^\/api\/v1\/agent-lobby\/wallet-presentations\/([^/]+)$/);
  if (req.method === 'GET' && statusMatch) {
    const sessionId = decodeURIComponent(statusMatch[1]);
    const tenant = resolveTenant(req, url);
    const verdict = manager.getVerdict(sessionId, tenant);
    if (!verdict) {
      sendJson(res, 404, { error: 'Presentation session not found' });
      return true;
    }
    sendJson(res, 200, { verdict });
    return true;
  }

  return false;
}
