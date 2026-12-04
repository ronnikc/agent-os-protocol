// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Modular lobby HTTP routes for Trust-Inherited Derived Passkey IDs & Multi-Device Lifecycle:
 *
 *   POST /api/v1/agent-lobby/derived-passkeys/enroll/begin
 *   POST /api/v1/agent-lobby/derived-passkeys/enroll/complete
 *   POST /api/v1/agent-lobby/derived-passkeys/assert/begin
 *   POST /api/v1/agent-lobby/derived-passkeys/assert/complete
 *   GET  /api/v1/agent-lobby/derived-passkeys/devices?subject=<subjectKey>&tenant=<tenant>
 *   POST /api/v1/agent-lobby/derived-passkeys/:credentialId/revoke
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { JsonWebKey } from 'node:crypto';
import {
  DerivedPasskeyRegistry,
  PresentationSessionManager,
  type PasskeyAlgorithm,
} from '@agent-os/identity-derived';

const DERIVED_PASSKEYS_PREFIX = '/api/v1/agent-lobby/derived-passkeys';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage, maxBytes = 65_536): Promise<Record<string, unknown>> {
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
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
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

function resolveRpId(origin: string, body?: Record<string, unknown>): string {
  if (typeof body?.rpId === 'string' && body.rpId.trim()) return body.rpId.trim();
  try {
    return new URL(origin).hostname;
  } catch {
    return 'localhost';
  }
}

function resolveTenant(req: IncomingMessage, url: URL, body?: Record<string, unknown>): string {
  const fromBody = typeof body?.tenant === 'string' ? body.tenant.trim() : '';
  const fromQuery = url.searchParams.get('tenant')?.trim() ?? '';
  const fromHeader = typeof req.headers['x-lobby-id'] === 'string' ? req.headers['x-lobby-id'].trim() : '';
  return fromBody || fromQuery || fromHeader || 'default';
}

export async function handleDerivedPasskeyRoutes(params: {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  url: URL;
  registry: DerivedPasskeyRegistry;
  presentationManager: PresentationSessionManager;
}): Promise<boolean> {
  const { req, res, path, url, registry, presentationManager } = params;
  if (!path.startsWith(DERIVED_PASSKEYS_PREFIX)) return false;

  try {
    if (req.method === 'POST' && path === `${DERIVED_PASSKEYS_PREFIX}/enroll/begin`) {
      const body = await readJson(req);
      const origin = resolveOrigin(req, body);
      const rpId = resolveRpId(origin, body);
      const tenant = resolveTenant(req, url, body);
      const originSessionId = typeof body.originSessionId === 'string' ? body.originSessionId.trim() : '';
      const originVerdict = originSessionId ? presentationManager.getVerdict(originSessionId, tenant) : undefined;
      if (originSessionId && !originVerdict) {
        sendJson(res, 404, { error: 'Origin wallet verification session not found for this tenant' });
        return true;
      }

      const challenge = registry.beginEnrollment({
        originVerdict,
        origin,
        rpId,
        tenant,
        deviceLabel: typeof body.deviceLabel === 'string' ? body.deviceLabel : undefined,
        allowSelfAsserted: body.allowSelfAsserted === true,
      });
      sendJson(res, 201, { challenge });
      return true;
    }

    if (req.method === 'POST' && path === `${DERIVED_PASSKEYS_PREFIX}/enroll/complete`) {
      const body = await readJson(req);
      const origin = resolveOrigin(req, body);
      const tenant = resolveTenant(req, url, body);
      const alg: PasskeyAlgorithm = body.alg === 'EdDSA' ? 'EdDSA' : 'ES256';
      const result = registry.completeEnrollment({
        challengeId: String(body.challengeId ?? ''),
        origin,
        tenant,
        credentialId: String(body.credentialId ?? ''),
        publicKeyJwk: body.publicKeyJwk as JsonWebKey,
        alg,
        clientDataJSON: String(body.clientDataJSON ?? ''),
        authenticatorData: String(body.authenticatorData ?? ''),
        signature: String(body.signature ?? ''),
        prfSupported: body.prfSupported === true,
        revokeCredentialIds: Array.isArray(body.revokeCredentialIds)
          ? body.revokeCredentialIds.filter((id): id is string => typeof id === 'string')
          : undefined,
      });
      sendJson(res, 201, result);
      return true;
    }

    if (req.method === 'POST' && path === `${DERIVED_PASSKEYS_PREFIX}/assert/begin`) {
      const body = await readJson(req);
      const origin = resolveOrigin(req, body);
      const rpId = resolveRpId(origin, body);
      const tenant = resolveTenant(req, url, body);
      const challenge = registry.beginAssertion({
        origin,
        rpId,
        tenant,
        credentialId: typeof body.credentialId === 'string' ? body.credentialId.trim() : undefined,
        subjectKey: typeof body.subjectKey === 'string' ? body.subjectKey.trim() : undefined,
      });
      sendJson(res, 201, { challenge });
      return true;
    }

    if (req.method === 'POST' && path === `${DERIVED_PASSKEYS_PREFIX}/assert/complete`) {
      const body = await readJson(req);
      const origin = resolveOrigin(req, body);
      const tenant = resolveTenant(req, url, body);
      const outcome = registry.completeAssertion({
        challengeId: String(body.challengeId ?? ''),
        origin,
        tenant,
        credentialId: String(body.credentialId ?? ''),
        clientDataJSON: String(body.clientDataJSON ?? ''),
        authenticatorData: String(body.authenticatorData ?? ''),
        signature: String(body.signature ?? ''),
      });
      sendJson(res, outcome.verified ? 200 : 401, outcome);
      return true;
    }

    if (req.method === 'GET' && path === `${DERIVED_PASSKEYS_PREFIX}/devices`) {
      const subjectKey = url.searchParams.get('subject')?.trim() ?? '';
      if (!subjectKey) {
        sendJson(res, 400, { error: 'subject query parameter is required' });
        return true;
      }
      const tenant = resolveTenant(req, url);
      sendJson(res, 200, registry.listDevices(subjectKey, tenant));
      return true;
    }

    const revokeMatch = path.match(/^\/api\/v1\/agent-lobby\/derived-passkeys\/([^/]+)\/revoke$/);
    if (req.method === 'POST' && revokeMatch) {
      const credentialId = decodeURIComponent(revokeMatch[1]);
      const body = await readJson(req).catch(() => ({} as Record<string, unknown>));
      const tenant = resolveTenant(req, url, body);
      const result = registry.revokeDevice({
        credentialId,
        tenant,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      });
      sendJson(res, result.revoked ? 200 : 404, result);
      return true;
    }

    return false;
  } catch (err) {
    const msg = (err as Error).message;
    const status = (err as { statusCode?: number })?.statusCode
      ?? (msg.includes('not found') ? 404 : msg.includes('replay') || msg.includes('already') ? 409 : 400);
    sendJson(res, status, { error: msg });
    return true;
  }
}
