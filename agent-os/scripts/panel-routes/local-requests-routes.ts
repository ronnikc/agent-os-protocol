// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Lobby Requests & Verifiable Decision Receipt HTTP Routes.
 */

import {
  computeRequestTermsDigest,
  extractRequestMandateRef,
  extractRequestTerms,
  type DecisionOutcome,
  type DecisionReceipt,
  type LobbyRequest,
} from '@agent-os-protocol/protocol-core';
import { assertNotVoiceSigned } from '@agent-os/adapters';
import type { LobbyStore } from '@agent-os/lobby-server';
import type { PanelRouteContext, RecordLocalRequestDecisionFn } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

export interface LocalRequestsRouteDeps {
  localLobbyId: string;
  localLobbyStore: LobbyStore;
  localLobbyRequestsMirror: Array<Record<string, unknown>>;
  recordLocalRequestDecision: RecordLocalRequestDecisionFn;
  /**
   * Human-operator factor (Sprint 37.4.0 fix wave): a request decision is owner consent (and the Panel
   * signs a DecisionReceipt for it), so it needs the paired operator session; absent → fails closed.
   */
  operator?: OperatorRequestCheck;
}

export async function handleLocalRequestsRoutes(
  ctx: PanelRouteContext,
  deps: LocalRequestsRouteDeps,
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson, isAllowedLocalMutation, broadcastWs } = ctx;
  const { localLobbyId, localLobbyStore, localLobbyRequestsMirror, recordLocalRequestDecision } = deps;

  if (path === '/api/v1/agent-lobby/lobbies/local/requests' && method === 'GET') {
    const stored = await localLobbyStore.listLobbyRequests(localLobbyId);
    const sorted = stored.slice().sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));
    sendJson(res, { requests: sorted }, 200, req);
    return true;
  }

  if (path === '/api/v1/agent-lobby/lobbies/local/requests' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin request creation is blocked on the local Panel.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) {
      sendJson(res, { error: 'title is required' }, 400, req);
      return true;
    }
    const agentId = typeof body.agent_id === 'string' && body.agent_id.trim() ? body.agent_id.trim() : 'local-agent';
    const agentDisplayName =
      typeof body.agent_display_name === 'string' && body.agent_display_name.trim()
        ? body.agent_display_name.trim()
        : agentId;
    const category = (typeof body.category === 'string' && body.category.trim() ? body.category.trim() : 'general') as LobbyRequest['category'];
    const description = typeof body.description === 'string' ? body.description : '';
    const context =
      body.context && typeof body.context === 'object' && !Array.isArray(body.context)
        ? (body.context as Record<string, unknown>)
        : undefined;
    const mandateRef = extractRequestMandateRef({
      mandate_ref: typeof body.mandate_ref === 'string' ? body.mandate_ref : undefined,
      context,
    });
    const terms = extractRequestTerms({
      terms:
        body.terms && typeof body.terms === 'object' && !Array.isArray(body.terms)
          ? (body.terms as Record<string, unknown>)
          : undefined,
      context,
    });
    const termsDigest = computeRequestTermsDigest({
      title,
      category,
      description,
      context,
      mandate_ref: mandateRef,
      terms,
    });
    const nowIso = new Date().toISOString();
    const created = await localLobbyStore.createLobbyRequest({
      request_id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      agent_id: agentId,
      agent_display_name: agentDisplayName,
      category,
      title,
      description,
      status: 'pending',
      context: { ...(context ?? {}), lobby_id: localLobbyId },
      ...(mandateRef ? { mandate_ref: mandateRef } : {}),
      ...(terms ? { terms } : {}),
      terms_digest: termsDigest,
      created_at: nowIso,
      updated_at: nowIso,
    });
    localLobbyRequestsMirror.push(created as unknown as Record<string, unknown>);
    broadcastWs('lobby-request', created);
    sendJson(res, { ok: true, request: created }, 201, req);
    return true;
  }

  if (path.match(/^\/api\/v1\/agent-lobby\/lobbies\/[^/]+\/requests\/pending$/) && method === 'GET') {
    const stored = await localLobbyStore.listLobbyRequests(localLobbyId);
    const pending = stored.filter((r) => r.status === 'pending');
    sendJson(res, { requests: pending }, 200, req);
    return true;
  }

  const receiptParams = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/[^/]+\/requests\/([^/]+)\/receipt$/);
  if (receiptParams && method === 'GET') {
    const reqId = decodeURIComponent(receiptParams[1]);
    const request = await localLobbyStore.getLobbyRequest(localLobbyId, reqId);
    if (!request) {
      sendJson(res, { error: 'Request not found' }, 404, req);
      return true;
    }
    sendJson(
      res,
      {
        ok: true,
        request_id: request.request_id,
        status: request.status,
        agent_id: request.agent_id,
        ...(request.mandate_ref ? { mandate_ref: request.mandate_ref } : {}),
        ...(request.terms_digest ? { terms_digest: request.terms_digest } : {}),
        decision_receipt: request.decision_receipt ?? null,
      },
      200,
      req,
    );
    return true;
  }

  const reqParams = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/[^/]+\/requests\/([^/]+)\/decide$/);
  if (reqParams && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin approval decisions are blocked on the local Panel.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    if (body.__invalid_json === true) {
      sendJson(res, { error: 'Request body is not valid JSON.', code: 'APPROVAL_INVALID_JSON' }, 400, req);
      return true;
    }
    if (body.__body_too_large === true) {
      sendJson(res, { error: 'Request body is too large.', code: 'APPROVAL_BODY_TOO_LARGE' }, 413, req);
      return true;
    }
    const voiceGuard = assertNotVoiceSigned({
      body,
      headers: req.headers,
      actionDescription: 'local approval decision commit',
    });
    if (!voiceGuard.allowed) {
      sendJson(res, { ok: false, code: voiceGuard.code, error: voiceGuard.error }, voiceGuard.status, req);
      return true;
    }
    // Voice can never sign (checked first, whoever asks); beyond that,
    // loopback is not the owner: an agent must never decide (and get a signed receipt for) a request.
    if (refuseWithoutOperator(ctx, deps.operator, 'An approval decision')) return true;
    const reqId = decodeURIComponent(reqParams[1]);
    const decision = (typeof body.decision === 'string' ? body.decision : 'approved') as DecisionOutcome;
    if (!['approved', 'rejected', 'deferred'].includes(decision)) {
      sendJson(res, { error: 'decision must be approved, rejected, or deferred' }, 400, req);
      return true;
    }
    const outcome = await recordLocalRequestDecision({
      requestId: reqId,
      decision,
      decidedBy: typeof body.decided_by === 'string' && body.decided_by.trim() ? body.decided_by.trim() : 'panel',
      decisionNotes: typeof body.decision_notes === 'string' ? body.decision_notes : '',
      expectedTermsDigest: typeof body.expected_terms_digest === 'string' ? body.expected_terms_digest : undefined,
      clientReceipt: body.decision_receipt as DecisionReceipt | undefined,
    });
    if (!outcome.ok) {
      sendJson(
        res,
        {
          error: outcome.error,
          ...(outcome.terms_digest ? { terms_digest: outcome.terms_digest } : {}),
        },
        outcome.status,
        req,
      );
      return true;
    }
    sendJson(res, { ok: true, request: outcome.request }, 200, req);
    return true;
  }

  return false;
}
