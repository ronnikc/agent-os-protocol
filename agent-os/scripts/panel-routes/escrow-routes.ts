// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Verifier-Gated x402 Escrow & Pluggable Facilitator Presets
 * (Phase 17 Sprint 17.0.0 / AO-17A):
 *
 *   GET  /api/escrow/facilitators
 *   GET  /api/escrow/list
 *   POST /api/escrow/create
 *   POST /api/escrow/lock
 *   POST /api/escrow/verify-release
 */

import {
  BUILTIN_FACILITATOR_PRESETS,
  VerifierGatedEscrowEngine,
  resolveFacilitatorSelection,
  type CreateEscrowDraftInput,
} from '@agent-os-protocol/concordium-commerce';
import { assertNotVoiceSigned } from '@agent-os/adapters';
import type { DecisionReceipt } from '@agent-os-protocol/protocol-core';
import type { PanelRouteContext } from './types.js';

export interface EscrowRouteDeps {
  getEngine?: () => VerifierGatedEscrowEngine;
  getActiveWorkspaceDir?: () => string;
  onEvent?: (type: 'escrow_updated', payload: Record<string, unknown>) => void;
}

const defaultEscrowEngine = new VerifierGatedEscrowEngine();

export async function handleEscrowRoutes(
  ctx: PanelRouteContext,
  deps: EscrowRouteDeps = {},
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson, isAllowedLocalMutation } = ctx;
  if (!path.startsWith('/api/escrow/')) return false;

  const engine = deps.getEngine?.() ?? defaultEscrowEngine;

  if (path === '/api/escrow/facilitators' && method === 'GET') {
    const selected = resolveFacilitatorSelection(process.env.AGENT_OS_X402_FACILITATOR || 'self-hosted');
    sendJson(
      res,
      {
        ok: true,
        defaultPresetId: 'self-hosted',
        activeSelection: selected.ok ? selected : { ok: true, presetId: 'self-hosted', trustTier: 'first-party' },
        presets: BUILTIN_FACILITATOR_PRESETS,
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/escrow/list' && method === 'GET') {
    sendJson(res, { ok: true, escrows: engine.listEscrows() }, 200, req);
    return true;
  }

  if (path === '/api/escrow/create' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Cross-origin escrow mutation blocked.' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as unknown as CreateEscrowDraftInput;
    try {
      const escrow = engine.createDraft(body);
      deps.onEvent?.('escrow_updated', {
        action: 'created',
        escrowId: escrow.escrowId,
        state: escrow.state,
        network: escrow.network,
      });
      sendJson(res, { ok: true, escrow }, 201, req);
    } catch (err) {
      sendJson(res, { ok: false, error: (err as Error).message }, 400, req);
    }
    return true;
  }

  if (path === '/api/escrow/lock' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Cross-origin escrow lock blocked.' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as Record<string, unknown>;
    const voiceGuard = assertNotVoiceSigned({
      body,
      headers: req.headers,
      actionDescription: 'Verifier-gated escrow lock',
    });
    if (!voiceGuard.allowed) {
      sendJson(res, { ok: false, code: voiceGuard.code, error: voiceGuard.error }, voiceGuard.status, req);
      return true;
    }
    const escrowId = String(body.escrowId ?? '').trim();
    const receipts = Array.isArray(body.buyerDecisionReceipts)
      ? (body.buyerDecisionReceipts as DecisionReceipt[])
      : [];
    const result = engine.lockEscrow(escrowId, { buyerDecisionReceipts: receipts });
    if (!result.ok) {
      sendJson(res, { ok: false, code: result.code, error: result.error }, 400, req);
      return true;
    }
    deps.onEvent?.('escrow_updated', {
      action: 'locked',
      escrowId: result.escrow.escrowId,
      state: result.escrow.state,
    });
    sendJson(res, { ok: true, escrow: result.escrow }, 200, req);
    return true;
  }

  if (path === '/api/escrow/verify-release' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Cross-origin escrow release blocked.' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as Record<string, unknown>;
    const escrowId = String(body.escrowId ?? '').trim();
    const result = await engine.submitDeliveryAndVerify(escrowId, {
      artifactSha256: String(body.artifactSha256 ?? ''),
      verifierContractSha256: String(body.verifierContractSha256 ?? ''),
      workspaceDir: typeof body.workspaceDir === 'string' ? body.workspaceDir : deps.getActiveWorkspaceDir?.(),
      verdict: body.verdict as any,
    });
    if (!result.ok) {
      const status = result.code === 'VERIFIER_CONTRACT_MISMATCH' ? 409 : result.code === 'FORGED_VERDICT' ? 403 : 400;
      sendJson(res, { ok: false, code: result.code, error: result.error }, status, req);
      return true;
    }
    deps.onEvent?.('escrow_updated', {
      action: 'verified_release',
      escrowId: result.escrow.escrowId,
      state: result.escrow.state,
    });
    sendJson(res, { ok: true, escrow: result.escrow }, 200, req);
    return true;
  }

  return false;
}
