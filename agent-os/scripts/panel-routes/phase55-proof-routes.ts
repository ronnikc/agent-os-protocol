// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 55 (Sprint 55.0.3) — Desktop Proof Pack v2 & Three-Supplier Comparison Routes
 * (`/api/workbench/phase55/*`).
 *
 * Security invariants:
 * - Mounted behind loopback Host/Origin checks and paired operator auth (`refuseWithoutOperator`).
 * - `ownerId` and worker account are bound strictly to live operator identity (never caller-spoofed).
 * - Matched 20-trial report is evaluated strictly against the hash-pinned repository fixture.
 * - Supplier documents reject unapproved inputs (403), secret patterns (400), and mismatched digests (400).
 */

import { createHash } from 'node:crypto';
import {
  getV8ProofCatalog,
  evaluateThreeSupplierComparison,
  SupplierComparisonError,
  type ApprovedSupplierSourceInput,
} from '@agent-os-protocol/protocol-core';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export interface DesktopPhase55ProofDeps {
  operator?: OperatorRequestCheck;
  getActiveWorkspaceDir: () => string;
  getOperatorIdentity?: () => string;
}

export async function handleDesktopPhase55ProofRoutes(
  ctx: PanelRouteContext,
  deps: DesktopPhase55ProofDeps,
): Promise<boolean> {
  const { path, method } = ctx;
  if (!path.startsWith('/api/workbench/phase55/')) return false;

  if (refuseWithoutOperator(ctx, deps.operator, 'Phase 55 Proof Pack v2 and supplier comparison endpoints')) {
    return true;
  }

  const identity = () => (deps.getOperatorIdentity?.() ?? 'desktop-operator').trim();
  const operatorId = identity();
  const workspace = deps.getActiveWorkspaceDir();
  if (!operatorId || !workspace) {
    ctx.sendJson(ctx.res, { ok: false, code: 'FORBIDDEN', error: 'Paired operator and workspace required.' }, 403, ctx.req);
    return true;
  }

  if (path === '/api/workbench/phase55/proof-pack-v2' && method === 'GET') {
    ctx.sendJson(ctx.res, { ok: true, operatorId, ...getV8ProofCatalog() }, 200, ctx.req);
    return true;
  }

  if (path === '/api/workbench/phase55/supplier-comparison/evaluate' && method === 'POST') {
    if (!ctx.isAllowedLocalMutation(ctx.req)) {
      ctx.sendJson(ctx.res, { ok: false, code: 'FORBIDDEN', error: 'Cross-origin local mutation refused.' }, 403, ctx.req);
      return true;
    }
    try {
      const body = await ctx.parseBody(ctx.req);
      if (refuseWithoutOperator(ctx, deps.operator, 'Supplier comparison')) return true;
      if (identity() !== operatorId || workspace !== deps.getActiveWorkspaceDir() ||
          body.projectId !== undefined || body.taskId !== undefined || body.ownerId !== undefined) {
        ctx.sendJson(ctx.res, { ok: false, code: 'FORBIDDEN', error: 'Comparison scope is assigned by the paired workspace.' }, 403, ctx.req);
        return true;
      }
      const projectId = 'desktop:' + createHash('sha256').update(JSON.stringify([workspace, operatorId])).digest('hex');
      const taskId = 'task-supplier-comparison';
      const rawSources = Array.isArray(body.sources) ? (body.sources as ApprovedSupplierSourceInput[]) : [];
      // Bind approvedBy strictly to authenticated operator when approved === true
      const boundSources: ApprovedSupplierSourceInput[] = rawSources.map((s) => ({
        ...s,
        approvedBy: s && s.approved === true ? operatorId : '',
      }));
      const comparison = evaluateThreeSupplierComparison({
        projectId,
        taskId,
        ownerId: operatorId,
        worker: {
          account_id: operatorId,
          agent_id: 'agent-procurement-analyst',
          model_id: 'deterministic-local-comparator',
          display_name: 'Procurement Analyst (Desktop)',
          runtime_profile: 'desktop-local',
        },
        sources: boundSources,
      });
      ctx.sendJson(ctx.res, { ok: true, comparison }, 200, ctx.req);
    } catch (err: unknown) {
      if (err instanceof SupplierComparisonError) {
        ctx.sendJson(ctx.res, { ok: false, code: err.code, error: err.message }, err.httpStatus, ctx.req);
      } else {
        ctx.sendJson(
          ctx.res,
          {
            ok: false,
            code: 'INVALID_SUPPLIER_SOURCE',
            error: 'Invalid supplier comparison input.',
          },
          400,
          ctx.req,
        );
      }
    }
    return true;
  }

  ctx.sendJson(ctx.res, { ok: false, code: 'NOT_FOUND', error: `Unknown Phase 55 endpoint: ${method} ${path}` }, 404, ctx.req);
  return true;
}
