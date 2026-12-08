// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live EUDI Wallet OpenID4VP HTTP Routes (`@agent-os/lobby-server` — Phase 14 / AO-14C):
 *
 *   POST /api/eudi/oid4vp/request         — Create nonce-bound QR / deep-link OpenID4VP request
 *   POST /api/eudi/oid4vp/callback        — Receive & verify `dc+sd-jwt` + KB-JWT `vp_token` (discards raw PII)
 *   GET  /api/eudi/oid4vp/status/:id      — Poll session status & zero-PII predicate attestation
 *   POST /api/eudi/oid4vp/bridge-passkey  — 1-click bridge from verified EUDI attestation to Derived Passkey enrollment
 *   GET  /api/eudi/oid4vp/issuers         — List configured Trusted Issuer Registry entries (public metadata only)
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DerivedPasskeyRegistry,
  EudiOid4vpVerifier,
} from '@agent-os/identity-derived';

const EUDI_OID4VP_PREFIX = '/api/eudi/oid4vp';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJsonOrForm(req: IncomingMessage, maxBytes = 131_072): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error('Request body too large') as Error & { statusCode?: number };
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};

  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(raw);
    const out: Record<string, unknown> = {};
    for (const [k, v] of params.entries()) out[k] = v;
    return out;
  }

  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('Expected JSON object body');
  }
  return parsed as Record<string, unknown>;
}

function resolveOrigin(req: IncomingMessage, body?: Record<string, unknown>): string {
  if (typeof body?.origin === 'string' && body.origin.trim()) return body.origin.trim();
  const header = req.headers.origin;
  if (typeof header === 'string' && header.trim()) return header.trim();
  const host = req.headers.host ?? 'localhost';
  const proto = host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https';
  return `${proto}://${host}`;
}

export async function handleEudiOid4vpRoutes(params: {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  verifier: EudiOid4vpVerifier;
  passkeyRegistry: DerivedPasskeyRegistry;
}): Promise<boolean> {
  const { req, res, path, verifier, passkeyRegistry } = params;
  if (!path.startsWith(EUDI_OID4VP_PREFIX)) return false;

  try {
    // GET /api/eudi/oid4vp/issuers
    if (req.method === 'GET' && path === `${EUDI_OID4VP_PREFIX}/issuers`) {
      sendJson(res, 200, { ok: true, issuers: verifier.listTrustedIssuers() });
      return true;
    }

    // POST /api/eudi/oid4vp/request
    if (req.method === 'POST' && path === `${EUDI_OID4VP_PREFIX}/request`) {
      const body = await readJsonOrForm(req);
      const origin = resolveOrigin(req, body);
      const result = verifier.createPresentationRequest({
        origin,
        tenant: typeof body.tenant === 'string' ? body.tenant : undefined,
        purpose: typeof body.purpose === 'string' ? body.purpose : undefined,
        policyVersion: typeof body.policyVersion === 'string' ? body.policyVersion : undefined,
        requestedPredicates: Array.isArray(body.requestedPredicates)
          ? body.requestedPredicates.map((p) => String(p))
          : Array.isArray(body.requested_predicates)
            ? body.requested_predicates.map((p) => String(p))
            : undefined,
      });
      if (!result.ok) {
        sendJson(res, result.status, { ok: false, code: result.code, error: result.error });
        return true;
      }
      sendJson(res, 201, {
        ok: true,
        ...result.request,
        qrPayload: result.request.openid4vpUri,
      });
      return true;
    }

    // POST /api/eudi/oid4vp/callback
    if (req.method === 'POST' && path === `${EUDI_OID4VP_PREFIX}/callback`) {
      const body = await readJsonOrForm(req);
      const result = await verifier.verifyCallback({
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : typeof body.session_id === 'string' ? body.session_id : undefined,
        state: typeof body.state === 'string' ? body.state : undefined,
        vp_token: String(body.vp_token ?? body.vpToken ?? ''),
      });
      if (!result.ok) {
        sendJson(res, result.status, { ok: false, code: result.code, error: result.error });
        return true;
      }
      sendJson(res, 200, { ok: true, attestation: result.attestation });
      return true;
    }

    // GET /api/eudi/oid4vp/status/:id
    const statusMatch = path.match(/^\/api\/eudi\/oid4vp\/status\/([^/]+)$/);
    if (req.method === 'GET' && statusMatch) {
      const sessionId = decodeURIComponent(statusMatch[1]);
      const status = verifier.getSessionStatus(sessionId);
      if (!status.found) {
        sendJson(res, 404, { ok: false, error: 'OpenID4VP session not found' });
        return true;
      }
      sendJson(res, 200, { ok: true, ...status });
      return true;
    }

    // POST /api/eudi/oid4vp/bridge-passkey — 1-click bridge verified EUDI attestation -> Derived Passkey enrollment
    if (req.method === 'POST' && path === `${EUDI_OID4VP_PREFIX}/bridge-passkey`) {
      const body = await readJsonOrForm(req);
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      if (!sessionId) {
        sendJson(res, 400, { ok: false, error: 'sessionId is required' });
        return true;
      }
      const originVerdict = verifier.getVerifiedOriginVerdict(sessionId);
      if (!originVerdict) {
        sendJson(res, 404, { ok: false, error: 'Verified EUDI OID4VP session not found' });
        return true;
      }
      const origin = resolveOrigin(req, body);
      const rpId = typeof body.rpId === 'string' && body.rpId.trim()
        ? body.rpId.trim()
        : new URL(origin).hostname;
      const tenant = typeof body.tenant === 'string' && body.tenant.trim()
        ? body.tenant.trim()
        : originVerdict.tenant;
      const challenge = passkeyRegistry.beginEnrollment({
        originVerdict,
        origin,
        rpId,
        tenant,
        deviceLabel: typeof body.deviceLabel === 'string' ? body.deviceLabel : 'EUDI-Derived Passkey',
      });
      sendJson(res, 201, {
        ok: true,
        trustQuality: originVerdict.trustQuality,
        verifiedPredicates: originVerdict.verifiedPredicates,
        challenge,
      });
      return true;
    }

    sendJson(res, 404, { ok: false, error: 'Unknown EUDI OID4VP route' });
    return true;
  } catch (err: any) {
    const status = typeof err?.statusCode === 'number' ? err.statusCode : err instanceof SyntaxError ? 400 : 500;
    sendJson(res, status, { ok: false, error: err?.message ?? 'Internal EUDI OID4VP error' });
    return true;
  }
}
