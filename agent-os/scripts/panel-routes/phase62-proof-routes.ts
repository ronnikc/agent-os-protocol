// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 62 (Sprint 62.0.3 / V9-23) — Desktop Proof Pack v3 Read-Only Route
 * (`/api/workbench/phase62/proof-pack-v3`).
 *
 * Security invariants:
 * - Mounted behind loopback Host/Origin checks and paired operator auth (`refuseWithoutOperator`).
 * - Always returns `Cache-Control: private, no-store` and strictly public, hash-pinned Proof Pack v3
 *   catalog metadata (never reading user workspaces, credentials, or private keys).
 * - Rejects unpaired requests (`403`) and non-GET methods (`405`).
 */

import { getV9ProofCatalog } from '@agent-os-protocol/protocol-core';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export interface DesktopPhase62ProofDeps {
  operator?: OperatorRequestCheck;
  getActiveWorkspaceDir: () => string;
  getOperatorIdentity?: () => string;
}

export async function handleDesktopPhase62ProofRoutes(
  ctx: PanelRouteContext,
  deps: DesktopPhase62ProofDeps,
): Promise<boolean> {
  const { path, method } = ctx;
  if (!path.startsWith('/api/workbench/phase62/')) return false;

  ctx.res.setHeader('Cache-Control', 'private, no-store');

  if (refuseWithoutOperator(ctx, deps.operator, 'Phase 62 Proof Pack v3 endpoint')) {
    return true;
  }

  const operatorId = (deps.getOperatorIdentity?.() ?? 'desktop-operator').trim();
  const workspace = deps.getActiveWorkspaceDir();
  if (!operatorId || !workspace) {
    ctx.sendJson(ctx.res, { ok: false, code: 'FORBIDDEN', error: 'Paired operator and workspace required.' }, 403, ctx.req);
    return true;
  }

  if (path === '/api/workbench/phase62/proof-pack-v3') {
    if (method !== 'GET') {
      ctx.sendJson(ctx.res, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Only GET is permitted on Proof Pack v3.' }, 405, ctx.req);
      return true;
    }
    ctx.sendJson(ctx.res, { ok: true, operatorId, ...getV9ProofCatalog() }, 200, ctx.req);
    return true;
  }

  ctx.sendJson(ctx.res, { ok: false, code: 'NOT_FOUND', error: `Unknown Phase 62 endpoint: ${method} ${path}` }, 404, ctx.req);
  return true;
}
