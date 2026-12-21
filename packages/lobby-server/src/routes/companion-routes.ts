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
import { renderCompanionQr } from '../companion-qr.js';
import { validateSessionToken } from '../auth/identityProof.js';
import { isLobbyManager } from '../auth/lobbyAuthz.js';
import { computeRequestTermsDigest, type DecisionReceipt, type LobbyRequest, type OrgMemberRole } from '@agent-os-protocol/protocol-core';
import type { CompanionPairingManager, CompanionSession } from '../companion-pairing.js';
import type { LobbyStore } from '../store.js';

function matchesApproval(session: CompanionSession, request: LobbyRequest): boolean {
  const scope = session.approval;
  return !!scope && request.context?.lobby_id === session.lobbyId &&
    (request.status === 'pending' || request.status === 'quorum_pending') &&
    request.request_id === scope.requestId && request.agent_id === scope.agentId &&
    request.context?.thread_id === scope.threadId &&
    (request.terms_digest || computeRequestTermsDigest(request)) === scope.termsDigest;
}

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

const ROUTE_RE = /^\/api\/v1\/agent-lobby\/([^/]+)\/companion\/(pair|claim|approvals|cosign|sessions|revoke)$/;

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

  const sessionToken = String(params.req.headers['x-companion-session'] ?? '').trim();
  const current = params.manager.getSession(sessionToken);
  if (action === 'revoke' && method === 'POST' && sessionToken) {
    if (!current || current.lobbyId !== lobbyId) {
      sendJson(params.res, 401, { ok: false, code: 'INVALID_COMPANION_SESSION' });
      return true;
    }
    params.manager.revokeSession(sessionToken);
    sendJson(params.res, 200, { ok: true });
    return true;
  }
  if (action === 'pair' || action === 'sessions' || action === 'revoke') {
    const auth = params.req.headers.authorization;
    const actor = auth?.startsWith('Bearer ') ? validateSessionToken(auth.slice(7).trim(), lobbyId)?.identityRef : null;
    if (!actor || !(await isLobbyManager(params.store, lobbyId, actor))) {
      sendJson(params.res, actor ? 403 : 401, { ok: false, error: 'An active lobby manager is required.' });
      return true;
    }
    if (action === 'sessions' && method === 'GET') {
      sendJson(params.res, 200, { ok: true, sessions: params.manager.listSessions(lobbyId) });
      return true;
    }
    if (action === 'revoke' && method === 'POST') {
      const body = await readJsonBody(params.req).catch(() => ({} as Record<string, unknown>));
      const match = params.manager.listSessions(lobbyId).find(s => s.sessionId === body.sessionId);
      const ok = !!match && params.manager.revokeSession(match.sessionId);
      sendJson(params.res, ok ? 200 : 404, { ok });
      return true;
    }
  }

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
    const requestId = String(body.requestId ?? '').trim();
    const request = requestId ? await params.store.getLobbyRequest(lobbyId, requestId) : undefined;
    if (!request || request.context?.lobby_id !== lobbyId ||
        (request.status !== 'pending' && request.status !== 'quorum_pending')) {
      sendJson(params.res, 409, { ok: false, code: 'PENDING_APPROVAL_REQUIRED', error: 'Select one pending requestId for this lobby.' });
      return true;
    }
    const pair = params.manager.createPairingToken({
      approval: {
        requestId, agentId: request.agent_id, termsDigest: request.terms_digest || computeRequestTermsDigest(request),
        ...(typeof request.context.thread_id === 'string' && { threadId: request.context.thread_id }),
      },
      lobbyId,
      memberDid,
      memberRole,
      lobbyOrigin,
      ...(typeof body.ttlMs === 'number' ? { ttlMs: body.ttlMs } : {}),
    });
    sendJson(params.res, 201, { ok: true, pairing: pair, qrSvg: renderCompanionQr(pair.qrUrl) });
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
      params.manager.revokeSession(claimed.session.sessionToken);
      sendJson(params.res, 403, { ok: false, code: 'LOBBY_SCOPE_MISMATCH', error: 'Pairing token belongs to a different lobby.' });
      return true;
    }
    sendJson(params.res, 200, { ok: true, session: claimed.session });
    return true;
  }

  if (action === 'approvals' && method === 'GET') {
    const session = current;
    if (!session || session.lobbyId !== lobbyId) {
      sendJson(params.res, 401, { ok: false, code: 'INVALID_COMPANION_SESSION', error: 'Valid X-Companion-Session header required.' });
      return true;
    }
    const request = session.approval && await params.store.getLobbyRequest(lobbyId, session.approval.requestId);
    if (params.manager.getSession(sessionToken) !== session) {
      sendJson(params.res, 401, { ok: false, code: 'INVALID_COMPANION_SESSION' });
      return true;
    }
    const pending = request && matchesApproval(session, request) ? [request] : [];
    sendJson(params.res, 200, {
      ok: true,
      lobbyId,
      memberRole: session.memberRole,
      canSign: session.canSign,
      approvals: pending.map(r => ({ id: r.request_id, title: r.title, status: r.status,
        termsDigest: r.terms_digest || computeRequestTermsDigest(r) })),
    });
    return true;
  }

  if (action === 'cosign' && method === 'POST') {
    const body = await readJsonBody(params.req).catch(() => ({} as Record<string, unknown>));
    const token = sessionToken || String(body.sessionToken ?? '').trim();
    const session = params.manager.getSession(token);
    if (!session || session.lobbyId !== lobbyId) {
      sendJson(params.res, 401, { ok: false, code: 'INVALID_COMPANION_SESSION' });
      return true;
    }
    const requestId = String(body.requestId ?? '').trim();
    const expectedTermsDigest = String(body.expectedTermsDigest ?? '').trim();
    const decisionReceipt = body.decisionReceipt as DecisionReceipt | undefined;
    if (!requestId || !expectedTermsDigest || !decisionReceipt?.payload) {
      sendJson(params.res, 400, { ok: false, error: 'requestId, expectedTermsDigest, and decisionReceipt are required.' });
      return true;
    }
    const request = await params.store.getLobbyRequest(lobbyId, requestId);
    if (!request || !matchesApproval(session, request) ||
        decisionReceipt.payload.agent_id !== request.agent_id ||
        (request.terms_digest || computeRequestTermsDigest(request)) !== expectedTermsDigest) {
      sendJson(params.res, 409, { ok: false, code: 'TERMS_DIGEST_MISMATCH', error: 'Refresh the pending approval before confirming.' });
      return true;
    }
    const verified = await params.manager.verifyCoSignSubmission({
      sessionToken: token,
      requestId,
      expectedTermsDigest,
      decisionReceipt,
      voiceOriginated: body.voiceOriginated === true,
      executeImmediately: body.executeImmediately === true,
      headers: params.req.headers,
    }, digest => {
      if (!params.store.recordCompanionDecision) throw new Error('Durable confirmations unavailable');
      if (!matchesApproval(session, request)) return 'stale';
      return params.store.recordCompanionDecision(request, digest);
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
