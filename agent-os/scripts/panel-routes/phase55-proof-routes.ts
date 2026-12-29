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

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  buildSupplierComparisonPublicTemplate,
  evaluateThreeSupplierComparison,
  evaluateV8MatchedTrialsSuite,
  SupplierComparisonError,
  type ApprovedSupplierSourceInput,
  type V8MatchedTrialsFixture,
} from '@agent-os-protocol/protocol-core';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export interface DesktopPhase55ProofDeps {
  operator?: OperatorRequestCheck;
  getOperatorIdentity?: () => string;
}

const REPO_ROOT = resolve(process.cwd());
const PROOF_PACK_V2_FILES = [
  'v8-proof-pack-witness-key.pub.pem',
  'v8-software-delivery-record-v1.json',
  'v8-supplier-comparison-delivery-record-v1.json',
  'v8-supplier-redacted-delivery-record-v1.json',
  'v8-supplier-comparison-template-v1.json',
  'v8-matched-trials-report-v1.json',
] as const;

export async function handleDesktopPhase55ProofRoutes(
  ctx: PanelRouteContext,
  deps: DesktopPhase55ProofDeps,
): Promise<boolean> {
  const { path, method } = ctx;
  if (!path.startsWith('/api/workbench/phase55/')) return false;

  if (refuseWithoutOperator(ctx, deps.operator, 'Phase 55 Proof Pack v2 and supplier comparison endpoints')) {
    return true;
  }

  const operatorId = (deps.getOperatorIdentity?.() || 'desktop-operator').trim() || 'desktop-operator';

  if (path === '/api/workbench/phase55/proof-pack-v2' && method === 'GET') {
    const trialsPath = join(REPO_ROOT, 'spec', 'conformance', 'v8-matched-trials-20.json');
    const fixture = JSON.parse(readFileSync(trialsPath, 'utf8')) as V8MatchedTrialsFixture;
    const matchedTrials = evaluateV8MatchedTrialsSuite(fixture);
    const publicTemplate = buildSupplierComparisonPublicTemplate({ revision: '8.0.0' });
    const proofDir = join(REPO_ROOT, 'apps', 'website', 'proof-pack');
    const witnessFiles = PROOF_PACK_V2_FILES.map((name) => ({
      name,
      href: `/proof-pack/${name}`,
      present: existsSync(join(proofDir, name)),
    }));
    ctx.sendJson(
      ctx.res,
      {
        ok: true,
        schemaVersion: 'agent-os/proof-pack-v2/v1',
        operatorId,
        matchedTrials,
        publicTemplate,
        witnessFiles,
      },
      200,
      ctx.req,
    );
    return true;
  }

  if (path === '/api/workbench/phase55/supplier-comparison/evaluate' && method === 'POST') {
    if (!ctx.isAllowedLocalMutation(ctx.req)) {
      ctx.sendJson(ctx.res, { ok: false, code: 'FORBIDDEN', error: 'Cross-origin local mutation refused.' }, 403, ctx.req);
      return true;
    }
    try {
      const body = await ctx.parseBody(ctx.req);
      const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : 'proj-desktop-noncode';
      const taskId = typeof body.taskId === 'string' && body.taskId.trim() ? body.taskId.trim() : 'task-supplier-comparison';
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
            error: err instanceof Error ? err.message : String(err),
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
