// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live Lobby HTTP Routes for Mobile Companion PWA Pairing & Remote M-of-N Co-Signing
 * (`@agent-os/lobby-server` — Phase 17 / AO-17A):
 *
 *   POST /api/v1/agent-lobby/:id/companion/pair
 *   POST /api/v1/agent-lobby/:id/companion/claim
 *   GET  /api/v1/agent-lobby/:id/companion/approvals
 *   POST /api/v1/agent-lobby/:id/companion/cosign
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DecisionReceipt, OrgMemberRole } from '@agent-os-protocol/protocol-core';
import type { CompanionPairingManager } from '../companion-pairing.js';
import type { LobbyStore } from '../store.js';

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

const ROUTE_RE = /^\/api\/v1\/agent-lobby\/([^/]+)\/companion\/(pair|claim|approvals|cosign)$/;

export async function handleCompanionRoutes(params: {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  manager: CompanionPairingManager;
  store: LobbyStore;
}): Promise<boolean> {
  const match = params.path.match(ROUTE_RE);
  if (!match) return false;

  const lobbyId = decodeURIComponent(match[1]);
  const action = match[2];
  const method = (params.req.method || 'GET').toUpperCase();

  if (action === 'pair' && method === 'POST') {
    const body = await readJsonBody(params.req).catch(() => ({} as Record<string, unknown>));
    const memberDid = String(body.memberDid ?? '').trim();
    const memberRole = (String(body.memberRole ?? 'approver').trim() || 'approver') as OrgMemberRole;
    const hostHeader = String(params.req.headers.host || '127.0.0.1:4730');
    const lobbyOrigin = String(body.lobbyOrigin ?? `http://${hostHeader}`).trim();
    if (!memberDid) {
      sendJson(params.res, 400, { ok: false, error: 'memberDid is required.' });
      return true;
    }
    const pair = params.manager.createPairingToken({
      lobbyId,
      memberDid,
      memberRole,
      lobbyOrigin,
      ...(typeof body.ttlMs === 'number' ? { ttlMs: body.ttlMs } : {}),
    });
    sendJson(params.res, 201, { ok: true, pairing: pair });
    return true;
  }

  if (action === 'claim' && method === 'POST') {
    const body = await readJsonBody(params.req).catch(() => ({} as Record<string, unknown>));
    const token = String(body.token ?? '').trim();
    const deviceLabel = String(body.deviceLabel ?? 'Mobile Companion').trim();
    const claimed = params.manager.claimPairingToken(token, deviceLabel);
    if (!claimed.ok) {
      sendJson(params.res, claimed.status, { ok: false, code: claimed.code, error: claimed.error });
      return true;
    }
    if (claimed.session.lobbyId !== lobbyId) {
      sendJson(params.res, 403, { ok: false, code: 'LOBBY_SCOPE_MISMATCH', error: 'Pairing token belongs to a different lobby.' });
      return true;
    }
    sendJson(params.res, 200, { ok: true, session: claimed.session });
    return true;
  }

  if (action === 'approvals' && method === 'GET') {
    const sessionToken = String(params.req.headers['x-companion-session'] ?? '').trim();
    const session = params.manager.getSession(sessionToken);
    if (!session || session.lobbyId !== lobbyId) {
      sendJson(params.res, 401, { ok: false, code: 'INVALID_COMPANION_SESSION', error: 'Valid X-Companion-Session header required.' });
      return true;
    }
    const requests = await params.store.listLobbyRequests(lobbyId);
    const pending = requests.filter((r) => r.status === 'pending' || r.status === 'quorum_pending');
    sendJson(params.res, 200, {
      ok: true,
      lobbyId,
      memberRole: session.memberRole,
      canSign: session.canSign,
      approvals: pending,
    });
    return true;
  }

  if (action === 'cosign' && method === 'POST') {
    const body = await readJsonBody(params.req).catch(() => ({} as Record<string, unknown>));
    const sessionToken =
      String(params.req.headers['x-companion-session'] ?? body.sessionToken ?? '').trim();
    const requestId = String(body.requestId ?? '').trim();
    const expectedTermsDigest = String(body.expectedTermsDigest ?? '').trim();
    const decisionReceipt = body.decisionReceipt as DecisionReceipt | undefined;
    if (!requestId || !expectedTermsDigest || !decisionReceipt) {
      sendJson(params.res, 400, { ok: false, error: 'requestId, expectedTermsDigest, and decisionReceipt are required.' });
      return true;
    }
    const verified = await params.manager.verifyCoSignSubmission({
      sessionToken,
      requestId,
      expectedTermsDigest,
      decisionReceipt,
      voiceOriginated: body.voiceOriginated === true,
      executeImmediately: body.executeImmediately === true,
      headers: params.req.headers,
    });
    if (!verified.ok) {
      sendJson(params.res, verified.status, { ok: false, code: verified.code, error: verified.error });
      return true;
    }
    sendJson(params.res, 200, {
      ok: true,
      lobbyId,
      requestId,
      signerDid: verified.signerDid,
      receiptDigest: verified.receiptDigest,
    });
    return true;
  }

  return false;
}
