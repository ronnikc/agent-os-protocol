// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Forge candidate import routes (notebook round trip), dispatched from `handleForgeRoutes` after
 * its loopback Host/Origin guard, hosted-surface refusal and workspace pinning:
 *
 * - `POST /api/forge/imports`                    import an adapter folder as a candidate (201)
 *     body `{ adapterDir, datasetId, baseModel, manifestDigest?, notebookExport?: { filename?, sha256? }, client? }`
 * - `GET  /api/forge/imports`                    paginated imported candidates of the active workspace
 * - `GET  /api/forge/imports/:runId`             one candidate + a live (read-only) integrity check
 * - `POST /api/forge/imports/:runId/requalify`   live 20-task requalification bound to the candidate
 *     body `{ baseUrl, backend, model, maxRepairAttempts? }`
 *
 * Evaluation and promotion use the existing `/api/forge/runs/:runId/evaluate|promote` routes with
 * the candidate's `imp_…` id. Unknown body fields are refused (400); errors are `{ error, code }`.
 */

import { ForgeError, verifyForgeImportedArtifact, workspacesEqual, type ForgeImportedCandidate } from '@agent-os/forge';
import { resolve } from 'node:path';
import type { ForgeService } from '../forge-service.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export interface ForgeImportRouteDeps {
  service: ForgeService;
  /** The Panel's active workspace (resolved). */
  workspaceDir: string;
  /** `handleForgeRoutes`' body reader: JSON sentinels (400 / 413) and workspace pinning. */
  readBody: () => Promise<Record<string, unknown>>;
  /** Paired human operator check (importing external candidate artifacts requires owner consent). */
  operator?: OperatorRequestCheck;
}

function inWorkspace(rec: ForgeImportedCandidate, ws: string): ForgeImportedCandidate {
  if (!workspacesEqual(resolve(rec.workspaceDir), resolve(ws))) {
    throw new ForgeError('FORGE_IMPORT_NOT_FOUND', `Imported candidate '${rec.runId}' not found in the active workspace.`, 404);
  }
  return rec;
}

/** Returns true when the request was an import route (handled or failed with a thrown error). */
export async function handleForgeImportRoutes(ctx: PanelRouteContext, deps: ForgeImportRouteDeps): Promise<boolean> {
  const { req, res, url, path, method, sendJson, matchRoute } = ctx;
  if (path !== '/api/forge/imports' && !path.startsWith('/api/forge/imports/')) return false;
  const svc = deps.service;
  const ws = deps.workspaceDir;

  if (path === '/api/forge/imports' && method === 'POST') {
    const body = await deps.readBody();
    if (refuseWithoutOperator(ctx, deps.operator, 'Importing an external Forge candidate')) return true;
    const { candidate, deduplicated } = await svc.importCandidateWithDedup(ws, body);
    sendJson(res, { ok: true, candidate, deduplicated }, deduplicated ? 200 : 201, req);
    return true;
  }

  if (path === '/api/forge/imports' && method === 'GET') {
    const items = svc.listImports(ws);
    const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
    const pageSize = Math.max(1, Math.min(100, Number.parseInt(url.searchParams.get('page_size') ?? '20', 10) || 20));
    const start = (page - 1) * pageSize;
    sendJson(res, { ok: true, data: items.slice(start, start + pageSize), total: items.length, page, page_size: pageSize }, 200, req);
    return true;
  }

  const requalify = matchRoute('/api/forge/imports/:runId/requalify', path);
  if (requalify && method === 'POST') {
    const body = await deps.readBody();
    inWorkspace(svc.getImport(requalify.runId), ws);
    const { candidate, qualification } = await svc.requalifyImport(requalify.runId, body);
    sendJson(
      res,
      { ok: true, candidate, reportId: qualification.reportId, endpoint: qualification.endpoint, report: qualification.report },
      200,
      req,
    );
    return true;
  }

  const one = matchRoute('/api/forge/imports/:runId', path);
  if (one && method === 'GET') {
    const candidate = inWorkspace(svc.getImport(one.runId), ws);
    const check = await verifyForgeImportedArtifact(candidate.artifactDir, candidate.files);
    sendJson(
      res,
      { ok: true, candidate, integrity: { ok: check.ok && check.artifactDigest === candidate.artifactDigest, problems: check.problems } },
      200,
      req,
    );
    return true;
  }

  sendJson(res, { ok: false, code: 'FORGE_ROUTE_NOT_FOUND', error: `Unknown Forge import route: ${method} ${path}` }, 404, req);
  return true;
}
