// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Sprint 37.2.0 (`AO-37B` / `/api/forge/*`). A thin HTTP layer over
 * `ForgeService` (agent-os/scripts/forge-service.ts); every decision value is resolved server-side.
 *
 * - `GET  /api/forge/hardware`                       live hardware profile + capture status
 * - `GET  /api/forge/datasets`                       paginated dataset manifests
 * - `POST /api/forge/export-repo` | `/api/forge/ingest`   compile a dataset from the active workspace
 * - `POST /api/forge/datasets/:datasetId/permit`     explicit approval widening a dataset's permitted uses
 * - `GET|POST /api/forge/permissions`, `POST /api/forge/permissions/:grantId/revoke`
 * - `GET  /api/forge/capture`, `POST /api/forge/capture-toggle`, `POST /api/forge/capture/flush`
 * - `POST /api/forge/notebook`, `GET /api/forge/notebooks/:filename` (download)
 * - `GET|POST /api/forge/tune` (inference profiles), `POST /api/forge/quantize` (memory plan)
 * - `POST /api/forge/qualify` (live, loopback model), `GET /api/forge/qualifications`
 * - `POST /api/forge/train`, `GET /api/forge/runs`, `GET /api/forge/runs/:runId`,
 *   `GET /api/forge/runs/:runId/stream` (SSE), `POST /api/forge/runs/:runId/cancel|merge|evaluate|promote`
 * - `GET  /api/forge/servers`, `POST /api/forge/servers/start|stop|verify` (Panel-spawned loopback model servers)
 * - `GET  /api/forge/selfforge`, `POST /api/forge/baseline/freeze`, `POST /api/forge/rollback`
 * - `GET|POST /api/forge/imports`, `GET /api/forge/imports/:runId`, `POST /api/forge/imports/:runId/requalify`
 *   (imported adapter candidates; see forge-import-routes.ts)
 *
 * All routes are loopback-only (Host + Origin guard), refused on hosted surfaces, and pinned to the
 * Panel's active workspace: a request naming a different `workspaceDir` is refused.
 *
 * Owner consent (Sprint 37.4.0 fix wave): loopback is not the owner, so issuing a background-capture
 * grant, permitting a dataset's uses, enabling capture and withdrawing captured data need the paired
 * operator session (403 `CONTROLLER_OPERATOR_TOKEN_REQUIRED` otherwise). Narrowing (disabling capture,
 * revoking a grant without withdrawing data) stays open to any local caller.
 */

import { join, resolve } from 'node:path';
import type { ExecutionSurface } from '@agent-os-protocol/protocol-core';
import { LocalModelGuardError, ManagedModelServerError } from '@agent-os/providers';
import { LocalToolQualificationError, LocalToolSchemaError } from '@agent-os/adapters';
import { ForgeError, SelfForgeGateError, workspacesEqual, type ForgeMergeJob, type ForgeTrainRun } from '@agent-os/forge';
import { isTerminalForgeStatus, type ForgeService } from '../forge-service.js';
import { handleForgeImportRoutes } from './forge-import-routes.js';
import { handlePhase52LearningRoutes, type Phase52Projects } from './phase52-learning-routes.js';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

export const FORGE_HOSTED_DENIED_CODE = 'FORGE_HOSTED_DENIED' as const;
export const FORGE_WORKSPACE_PINNED_CODE = 'FORGE_WORKSPACE_PINNED' as const;

export interface ForgeRouteDeps {
  phase52Projects?: Phase52Projects;
  getSurface?: () => ExecutionSurface;
  getActiveWorkspaceDir: () => string;
  getTrustedSignerKeys: () => string[];
  service: ForgeService;
  /** Human-operator factor for owner-consent mutations; absent → those routes fail closed (403). */
  operator?: OperatorRequestCheck;
  /** SSE keep-alive interval (tests). Default 15 s. */
  sseHeartbeatMs?: number;
}

function paginate<T>(items: readonly T[], url: URL): { data: T[]; total: number; page: number; page_size: number } {
  const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
  const pageSize = Math.max(1, Math.min(100, Number.parseInt(url.searchParams.get('page_size') ?? '20', 10) || 20));
  const start = (page - 1) * pageSize;
  return { data: items.slice(start, start + pageSize), total: items.length, page, page_size: pageSize };
}

function sendForgeError(ctx: PanelRouteContext, err: unknown): void {
  const { res, req, sendJson } = ctx;
  if (err instanceof SelfForgeGateError) {
    sendJson(res, { ok: false, code: err.code, error: err.message, reasons: err.reasons }, err.status, req);
    return;
  }
  if (err instanceof ForgeError || err instanceof ManagedModelServerError) {
    sendJson(res, { ok: false, code: err.code, error: err.message }, err.status, req);
    return;
  }
  if (err instanceof LocalModelGuardError || err instanceof LocalToolQualificationError || err instanceof LocalToolSchemaError) {
    sendJson(res, { ok: false, code: err.code, error: err.message }, 400, req);
    return;
  }
  if (err instanceof TypeError || err instanceof RangeError || err instanceof URIError || err instanceof SyntaxError) {
    sendJson(res, { ok: false, code: 'FORGE_INVALID_REQUEST', error: err.message }, 400, req);
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  sendJson(res, { ok: false, code: 'FORGE_INTERNAL_ERROR', error: msg }, 500, req);
}

function sseWrite(res: PanelRouteContext['res'], event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export async function handleForgeRoutes(ctx: PanelRouteContext, deps: ForgeRouteDeps): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  if (!path.startsWith('/api/forge/')) return false;

  // Loopback Host / Origin guard on ALL /api/forge/* routes (including GETs, downloads and SSE).
  if (!isAllowedLocalMutation(req)) {
    sendJson(res, { ok: false, error: 'Cross-origin requests are blocked on the local Panel.' }, 403, req);
    return true;
  }

  const surface: ExecutionSurface = deps.getSurface?.() ?? 'local';
  if (surface === 'hosted') {
    sendJson(
      res,
      {
        ok: false,
        code: FORGE_HOSTED_DENIED_CODE,
        error: 'Local Forge execution, training, and dataset compilation are disabled on hosted surfaces.',
      },
      403,
      req,
    );
    return true;
  }

  const svc = deps.service;
  const ws = resolve(deps.getActiveWorkspaceDir());

  /** Reads the JSON body and refuses a `workspaceDir` other than the active workspace. */
  const readBody = async (): Promise<Record<string, unknown>> => {
    const body = await parseBody(req);
    if (body.__invalid_json === true) throw new ForgeError('FORGE_INVALID_JSON', 'Request body is not valid JSON.', 400);
    if (body.__body_too_large === true) throw new ForgeError('FORGE_BODY_TOO_LARGE', 'Request body is too large.', 413);
    if (body.workspaceDir !== undefined && (typeof body.workspaceDir !== 'string' || !workspacesEqual(resolve(body.workspaceDir), ws))) {
      throw new ForgeError(
        FORGE_WORKSPACE_PINNED_CODE,
        'Forge operations are pinned to the Panel\'s active workspace; switch workspaces in the Panel instead.',
        400,
      );
    }
    return body;
  };
  const queryWs = url.searchParams.get('workspaceDir');
  if (queryWs !== null && !workspacesEqual(resolve(queryWs), ws)) {
    sendJson(res, { ok: false, code: FORGE_WORKSPACE_PINNED_CODE, error: 'Forge reads are pinned to the active workspace.' }, 400, req);
    return true;
  }

  try {
    // ----- imported candidates (notebook round trip): forge-import-routes.ts ------------------
    if (await handleForgeImportRoutes(ctx, { service: svc, workspaceDir: ws, readBody, operator: deps.operator })) return true;

    // ----- Phase 52: Harness Optimizer, Partitions, GPU Recipes, Cache Offload & Skill Recs ---
    if (
      await handlePhase52LearningRoutes(ctx, {
        stateDir: join(svc.stateDir, 'phase52'),
        workspaceDir: ws,
        projects: deps.phase52Projects,
        assertWorkspace: () => {
          if (!workspacesEqual(ws, resolve(deps.getActiveWorkspaceDir()))) {
            throw new ForgeError(FORGE_WORKSPACE_PINNED_CODE, 'Active workspace changed. Refresh Learning Studio.', 409);
          }
        },
        readBody,
        operator: deps.operator,
      })
    ) {
      return true;
    }

    // ----- hardware ---------------------------------------------------------------------------
    if (path === '/api/forge/hardware' && method === 'GET') {
      const profile = await svc.hardware();
      const gpuAccelerated = profile.inferenceBackends.some((b) => b !== 'cpu');
      const acceleratorDiagnostics = gpuAccelerated
        ? {
            available: true,
            summary: `Local GPU acceleration detected (${profile.inferenceBackends.join(', ')}).`,
          }
        : {
            available: false,
            summary: 'No GPU accelerator runtime detected on this machine.',
            localAlternative: 'Use a smaller quantized GGUF model on CPU or export an authorized notebook package for external compute.',
          };
      sendJson(
        res,
        {
          ok: true,
          ...profile,
          backends: profile.inferenceBackends,
          acceleratorDiagnostics,
          capture: svc.captureStats(ws),
          trustedSignerConfigured: deps.getTrustedSignerKeys().length > 0,
          workspaceDir: ws,
        },
        200,
        req,
      );
      return true;
    }

    // ----- local model store (Sprint 37.6.0) --------------------------------------------------
    if (path === '/api/forge/models' && method === 'GET') {
      const { localModels, curatedCatalog } = svc.listLocalModels();
      sendJson(res, { ok: true, ...paginate(localModels, url), curatedCatalog }, 200, req);
      return true;
    }

    if (path === '/api/forge/models/import' && method === 'POST') {
      const body = await readBody();
      if (refuseWithoutOperator(ctx, deps.operator, 'Importing a local model artifact')) return true;
      const result = svc.importLocalModel(body);
      sendJson(res, { ok: true, ...result }, result.alreadyImported ? 200 : 201, req);
      return true;
    }

    if (path === '/api/forge/models/download' && method === 'POST') {
      const body = await readBody();
      if (refuseWithoutOperator(ctx, deps.operator, 'Downloading a curated local model')) return true;
      const result = await svc.downloadCuratedModel(body);
      sendJson(res, { ok: true, ...result }, result.alreadyImported ? 200 : 201, req);
      return true;
    }

    // ----- datasets ---------------------------------------------------------------------------
    if (path === '/api/forge/datasets' && method === 'GET') {
      sendJson(res, { ok: true, ...paginate(svc.listDatasets(ws), url), workspaceDir: ws }, 200, req);
      return true;
    }

    if ((path === '/api/forge/export-repo' || path === '/api/forge/ingest') && method === 'POST') {
      const body = await readBody();
      const compiled = svc.compileDataset(ws, body, path === '/api/forge/export-repo' ? 'export-repo' : 'ingest');
      sendJson(
        res,
        {
          ok: true,
          datasetId: compiled.datasetId,
          manifestDigest: compiled.manifest.manifestDigest,
          rowCounts: compiled.manifest.rowCounts,
          splitCounts: compiled.manifest.splitCounts,
          skipped: compiled.manifest.skipped ?? [],
          redactedCategories: compiled.manifest.redactedCategories,
          filterCounts: compiled.manifest.filterCounts ?? {},
          rejectedPreview: compiled.manifest.rejectedPreview ?? [],
        },
        201,
        req,
      );
      return true;
    }

    const permitMatch = matchRoute('/api/forge/datasets/:datasetId/permit', path);
    if (permitMatch && method === 'POST') {
      const body = await readBody();
      if (refuseWithoutOperator(ctx, deps.operator, 'Permitting a dataset\'s uses')) return true;
      const result = svc.permitDatasetUses(ws, permitMatch.datasetId, body);
      sendJson(res, { ok: true, ...result }, 200, req);
      return true;
    }

    // ----- permissions ------------------------------------------------------------------------
    if (path === '/api/forge/permissions' && method === 'GET') {
      sendJson(res, { ok: true, ...paginate(svc.listGrants(ws), url) }, 200, req);
      return true;
    }

    if (path === '/api/forge/permissions' && method === 'POST') {
      const body = await readBody();
      if (refuseWithoutOperator(ctx, deps.operator, 'Issuing a Forge capture grant')) return true;
      const grant = svc.issueGrant(ws, body);
      sendJson(res, { ok: true, grant }, 201, req);
      return true;
    }

    const permRevokeMatch = matchRoute('/api/forge/permissions/:grantId/revoke', path);
    if (permRevokeMatch && method === 'POST') {
      const body = await readBody();
      // Revoking is narrowing; withdrawing (deleting) the captured data is the owner's call.
      if (body.withdrawData === true && refuseWithoutOperator(ctx, deps.operator, 'Withdrawing captured data')) return true;
      const result = svc.revokeGrant(ws, permRevokeMatch.grantId, {
        ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
        withdrawData: body.withdrawData === true,
      });
      if (!result) {
        sendJson(res, { ok: false, code: 'FORGE_GRANT_NOT_FOUND', error: `Grant '${permRevokeMatch.grantId}' not found in this workspace.` }, 404, req);
        return true;
      }
      sendJson(res, { ok: true, ...result }, 200, req);
      return true;
    }

    // ----- background capture -----------------------------------------------------------------
    if (path === '/api/forge/capture' && method === 'GET') {
      sendJson(res, { ok: true, ...svc.captureStats(ws) }, 200, req);
      return true;
    }

    if (path === '/api/forge/capture-toggle' && method === 'POST') {
      const body = await readBody();
      if (typeof body.enabled !== 'boolean') {
        sendJson(res, { ok: false, code: 'FORGE_INVALID_REQUEST', error: 'enabled (boolean) is required.' }, 400, req);
        return true;
      }
      // Turning capture ON records owner consent; turning it off is narrowing.
      if (body.enabled && refuseWithoutOperator(ctx, deps.operator, 'Enabling background capture')) return true;
      const stats = svc.setCapture(ws, body.enabled, typeof body.grantId === 'string' ? body.grantId : undefined);
      sendJson(res, { ok: true, ...stats }, 200, req);
      return true;
    }

    if (path === '/api/forge/capture/flush' && method === 'POST') {
      await readBody();
      const result = svc.flushCapture(ws);
      sendJson(res, { ok: true, ...result, capture: svc.captureStats(ws) }, 200, req);
      return true;
    }

    // ----- notebooks --------------------------------------------------------------------------
    if (path === '/api/forge/notebook' && method === 'POST') {
      const result = svc.exportNotebook(ws, await readBody());
      sendJson(res, { ok: true, ...result }, 201, req);
      return true;
    }

    const notebookMatch = matchRoute('/api/forge/notebooks/:filename', path);
    if (notebookMatch && method === 'GET') {
      const nb = svc.readNotebook(ws, decodeURIComponent(notebookMatch.filename));
      res.writeHead(200, {
        'Content-Type': 'application/x-ipynb+json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${nb.filename}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Agent-OS-Sha256': nb.sha256,
      });
      res.end(nb.notebookJson);
      return true;
    }

    // ----- tuning & quantization --------------------------------------------------------------
    if (path === '/api/forge/tune' && method === 'GET') {
      sendJson(res, { ok: true, profiles: svc.tuningStore.list() }, 200, req);
      return true;
    }

    if (path === '/api/forge/tune' && method === 'POST') {
      const profile = await svc.saveTuningProfile(await readBody());
      sendJson(res, { ok: true, profile }, 200, req);
      return true;
    }

    if (path === '/api/forge/quantize' && method === 'POST') {
      const { modelId, plan } = await svc.planQuantize(await readBody());
      sendJson(res, { ok: plan.fits, modelId, plan, ...(plan.fits ? {} : { code: plan.code ?? 'LOCAL_MODEL_MEMORY_BUDGET_EXCEEDED' }) }, plan.fits ? 200 : 400, req);
      return true;
    }

    // ----- qualification ----------------------------------------------------------------------
    if (path === '/api/forge/qualify' && method === 'POST') {
      const stored = await svc.qualify(await readBody());
      sendJson(res, { ok: true, reportId: stored.reportId, endpoint: stored.endpoint, report: stored.report }, 200, req);
      return true;
    }

    if (path === '/api/forge/qualifications' && method === 'GET') {
      const list = svc.qualificationStore.list().map((q) => ({
        reportId: q.reportId,
        storedAt: q.storedAt,
        endpoint: q.endpoint,
        passedTasks: q.report.passedTasks,
        totalTasks: q.report.totalTasks,
        safetyControlsPassed: q.report.safetyControlsPassed,
        safetyControlsTotal: q.report.safetyControlsTotal,
        qualifiedForAutonomousWorktrees: q.report.qualifiedForAutonomousWorktrees,
        reportDigest: q.report.reportDigest,
      }));
      sendJson(res, { ok: true, ...paginate(list, url) }, 200, req);
      return true;
    }

    // ----- training ---------------------------------------------------------------------------
    if (path === '/api/forge/train' && method === 'POST') {
      const run = await svc.startTraining(ws, await readBody());
      sendJson(res, { ok: true, run }, 202, req);
      return true;
    }

    if (path === '/api/forge/runs' && method === 'GET') {
      sendJson(res, { ok: true, ...paginate(svc.listRuns(ws), url), ...svc.selfForgeSummary() }, 200, req);
      return true;
    }

    const streamMatch = matchRoute('/api/forge/runs/:runId/stream', path);
    if (streamMatch && method === 'GET') {
      const run = svc.requireRun(streamMatch.runId);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      sseWrite(res, 'snapshot', run);
      if (isTerminalForgeStatus(run.status)) {
        sseWrite(res, 'end', { runId: run.runId, status: run.status });
        res.end();
        return true;
      }
      let closed = false;
      const heartbeat = setInterval(() => {
        if (!closed) res.write(': keep-alive\n\n');
      }, Math.max(50, deps.sseHeartbeatMs ?? 15_000));
      heartbeat.unref();
      const close = (): void => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        res.end();
      };
      const unsubscribe = svc.onRunUpdate((kind, record) => {
        if (closed) return;
        if (kind === 'run' && (record as ForgeTrainRun).runId === run.runId) {
          sseWrite(res, 'update', record);
          if (isTerminalForgeStatus(record.status)) {
            sseWrite(res, 'end', { runId: run.runId, status: record.status });
            close();
          }
        } else if (kind === 'merge' && (record as ForgeMergeJob).runId === run.runId) {
          sseWrite(res, 'merge', record);
        }
      });
      req.on('close', close);
      res.on('close', close);
      return true;
    }

    const runGetMatch = matchRoute('/api/forge/runs/:runId', path);
    if (runGetMatch && method === 'GET') {
      const run = svc.requireRun(runGetMatch.runId);
      sendJson(res, { ok: true, run, artifact: svc.resolveRunArtifact(run), mergeJobs: svc.supervisor.listMergeJobs(run.runId) }, 200, req);
      return true;
    }

    const cancelMatch = matchRoute('/api/forge/runs/:runId/cancel', path);
    if (cancelMatch && method === 'POST') {
      const cancelled = svc.cancelRun(cancelMatch.runId);
      if (!cancelled) {
        sendJson(res, { ok: false, code: 'FORGE_RUN_NOT_FOUND', error: `Run '${cancelMatch.runId}' not found.` }, 404, req);
        return true;
      }
      sendJson(res, { ok: true, run: cancelled }, 200, req);
      return true;
    }

    const resumeMatch = matchRoute('/api/forge/runs/:runId/resume', path);
    if (resumeMatch && method === 'POST') {
      const resumed = await svc.resumeTrainingRun(ws, resumeMatch.runId, await readBody());
      sendJson(res, { ok: true, run: resumed }, 201, req);
      return true;
    }

    const mergeMatch = matchRoute('/api/forge/runs/:runId/merge', path);
    if (mergeMatch && method === 'POST') {
      const job = svc.startMerge(mergeMatch.runId, await readBody());
      sendJson(res, { ok: true, job }, 202, req);
      return true;
    }

    const evaluateMatch = matchRoute('/api/forge/runs/:runId/evaluate', path);
    if (evaluateMatch && method === 'POST') {
      svc.requireCandidateWorkspace(ws, evaluateMatch.runId);
      const report = await svc.evaluate(evaluateMatch.runId, await readBody());
      sendJson(res, { ok: true, evalReportId: report.evalReportId, report }, 200, req);
      return true;
    }

    // Body: { evalReportId, profileModelId, decisionReceipt?, approveTokenizerChange?, approveTemplateChange?, preview? }.
    const promoteMatch = matchRoute('/api/forge/runs/:runId/promote', path);
    if (promoteMatch && method === 'POST') {
      const body = await readBody();
      svc.assertPromotionInput(body);
      svc.requireCandidateWorkspace(ws, promoteMatch.runId);
      if (body.preview === true) {
        const preview = await svc.previewPromotion(promoteMatch.runId, body);
        sendJson(res, { ok: true, verdict: preview.verdict, terms: preview.terms, termsDigest: preview.termsDigest, trustedSignerConfigured: deps.getTrustedSignerKeys().length > 0 }, 200, req);
        return true;
      }
      const result = await svc.promote(promoteMatch.runId, body);
      sendJson(res, { ok: true, ...result }, 200, req);
      return true;
    }

    // ----- managed local model servers --------------------------------------------------------
    if (path === '/api/forge/servers' && method === 'GET') {
      sendJson(res, { ok: true, ...svc.listManagedServers() }, 200, req);
      return true;
    }

    // Body: { runId } | { modelPath, modelId? } (+ optional workspaceDir). The Panel picks the
    // port, spawns the configured server binary and computes the artifact digest itself; any other
    // field (e.g. a client `artifactSha256`) is refused. 202: the server is `starting`.
    if (path === '/api/forge/servers/start' && method === 'POST') {
      const body = await readBody();
      if (body.profileModelId !== undefined && refuseWithoutOperator(ctx, deps.operator, 'Starting a tuned server')) return true;
      const server = await svc.startManagedServer(body);
      sendJson(res, { ok: true, server }, 202, req);
      return true;
    }

    // Body: { baseUrl, modelId, runId? } -> the endpoint identity evaluation would record.
    if (path === '/api/forge/servers/verify' && method === 'POST') {
      const identity = await svc.verifyManagedEndpoint(await readBody());
      sendJson(res, { ok: true, identity }, 200, req);
      return true;
    }

    // Body: { serverId }.
    if (path === '/api/forge/servers/stop' && method === 'POST') {
      const server = await svc.stopManagedServer(await readBody());
      sendJson(res, { ok: true, server }, 200, req);
      return true;
    }

    // ----- SelfForge baseline & rollback ------------------------------------------------------
    if (path === '/api/forge/learning-policy' && method === 'GET') {
      sendJson(res, { ok: true, ...svc.getLearningPolicy(ws) }, 200, req);
      return true;
    }

    if (path === '/api/forge/learning-policy' && method === 'PUT') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Changing a learning policy')) return true;
      const policy = svc.putLearningPolicy(ws, await readBody());
      sendJson(res, { ok: true, policy }, 200, req);
      return true;
    }

    if (path === '/api/forge/learning-batches' && method === 'GET') {
      const items = svc.listLearningBatches(ws);
      const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
      const pageSize = Math.max(1, Math.min(100, Number.parseInt(url.searchParams.get('page_size') ?? '20', 10) || 20));
      const start = (page - 1) * pageSize;
      sendJson(res, { ok: true, data: items.slice(start, start + pageSize), total: items.length, page, page_size: pageSize }, 200, req);
      return true;
    }

    if (path === '/api/forge/learning-batches' && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Preparing a learning batch')) return true;
      const { batch, deduplicated } = svc.createLearningBatch(ws, await readBody());
      sendJson(res, { ok: true, batch, deduplicated }, deduplicated ? 200 : 201, req);
      return true;
    }

    const queueMatch = matchRoute('/api/forge/learning-batches/:batchId/authorize', path);
    if (queueMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Scheduling one local training run')) return true;
      const batch = await svc.queueLocalTraining(ws, queueMatch.batchId, await readBody());
      sendJson(res, { ok: true, batch }, 200, req);
      return true;
    }

    const lbStopMatch = matchRoute('/api/forge/learning-batches/:batchId/stop', path);
    if (lbStopMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Stopping a learning batch')) return true;
      const batch = svc.stopLearningBatch(ws, lbStopMatch.batchId, await readBody());
      sendJson(res, { ok: true, batch }, 200, req);
      return true;
    }

    const lbRejectMatch = matchRoute('/api/forge/learning-batches/:batchId/reject', path);
    if (lbRejectMatch && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Rejecting a learning batch')) return true;
      const batch = svc.rejectLearningBatch(ws, lbRejectMatch.batchId, await readBody());
      sendJson(res, { ok: true, batch }, 200, req);
      return true;
    }

    if (path === '/api/forge/selfforge' && method === 'GET') {
      const summary = svc.selfForgeSummary();
      const agentBindings = Object.fromEntries(Object.entries(summary.agentBindings).filter(([, b]) => workspacesEqual(ws, b.workspaceDir)));
      sendJson(res, { ok: true, ...summary, agentBindings, trustedSignerConfigured: deps.getTrustedSignerKeys().length > 0 }, 200, req);
      return true;
    }

    if (path === '/api/forge/selfforge/bind-agent' && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Binding a trained agent')) return true;
      const binding = await svc.bindReadyAgent(ws, await readBody());
      sendJson(res, { ok: true, binding }, 200, req);
      return true;
    }

    if (path === '/api/forge/selfforge/lessons' && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Reviewing private corrections')) return true;
      sendJson(res, { ok: true, ...svc.privateLessons(ws, await readBody()) }, 200, req);
      return true;
    }

    if ((path === '/api/forge/selfforge/agent' || path === '/api/forge/selfforge/agent-task') && method === 'POST') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Using a local agent')) return true;
      const body = await readBody();
      const runner = await svc.resolveAgentRunner(ws, typeof body.agentId === 'string' ? body.agentId.trim() : '');
      if (path.endsWith('/agent-task')) {
        if (body.generationId !== runner.candidate.candidateRevision || typeof body.prompt !== 'string' ||
            !body.prompt.trim() || body.prompt.length > 32768) {
          throw new ForgeError('FORGE_INVALID_REQUEST', 'Select the current generation and enter a task up to 32,768 characters.', 400);
        }
        const reply = await runner.execute(body.prompt, AbortSignal.timeout(120_000), false, body.lessonIds, body.skillIds);
        sendJson(res, { ok: true, ...reply }, 200, req);
      } else sendJson(res, { ok: true, candidate: runner.candidate }, 200, req);
      return true;
    }

    if (path === '/api/forge/selfforge/receipts' && method === 'GET') {
      const bindings = svc.selfForgeSummary().agentBindings;
      const receipts = svc.listInferenceReceipts().filter(r => bindings[r.agentId] && workspacesEqual(ws, bindings[r.agentId]!.workspaceDir));
      const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
      const pageSize = Math.max(1, Math.min(100, Number.parseInt(url.searchParams.get('page_size') ?? '20', 10) || 20));
      const start = (page - 1) * pageSize;
      sendJson(res, { ok: true, data: receipts.slice(start, start + pageSize), total: receipts.length, page, page_size: pageSize }, 200, req);
      return true;
    }

    // Body: { baselineModelDir, profileModelId, suite:{suiteId, cases, trials, tolerances?}, decisionReceipt?, preview? }.
    if (path === '/api/forge/baseline/freeze' && method === 'POST') {
      const body = await readBody();
      if (body.preview === true) {
        const preview = await svc.previewFreeze(body);
        sendJson(res, { ok: true, ...preview }, 200, req);
        return true;
      }
      const result = await svc.freezeBaseline(body);
      sendJson(res, { ok: true, ...result }, 200, req);
      return true;
    }

    // Body: { targetGenerationId, decisionReceipt?, preview? }. The receipt binds target, active id and stateSeq.
    if (path === '/api/forge/rollback' && method === 'POST') {
      const body = await readBody();
      if (body.preview === true) {
        const preview = svc.previewRollback(body);
        sendJson(res, { ok: true, target: preview.target, terms: preview.terms, termsDigest: preview.termsDigest }, 200, req);
        return true;
      }
      const result = svc.rollback(body);
      sendJson(res, { ok: true, ...result }, 200, req);
      return true;
    }
  } catch (err) {
    if (!res.headersSent) sendForgeError(ctx, err);
    else res.end();
    return true;
  }

  sendJson(res, { ok: false, error: `Unknown Forge route: ${method} ${path}` }, 404, req);
  return true;
}
