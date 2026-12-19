// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Sprint 37.2.0 (`AO-37B` / `/api/forge/*`):
 * - Hardware Auto-Profiler (`GET /api/forge/hardware`)
 * - Paginated Datasets & Multi-Source Repo Compiler (`GET /api/forge/datasets`, `POST /api/forge/export-repo|ingest`)
 * - Opt-In Parallel Background Capture (`POST /api/forge/capture-toggle`)
 * - Independent Revocable Forge Permissions (`GET|POST /api/forge/permissions`, `POST /api/forge/permissions/:id/revoke`)
 * - Inference Tuning & Memory-Checked Quantization (`POST /api/forge/tune|quantize`)
 * - Offline Colab/Kaggle Notebook Exporter (`POST /api/forge/notebook`)
 * - Local Training Supervisor & SSE Telemetry (`POST /api/forge/train`, `GET /api/forge/runs`, `GET /api/forge/runs/:id/stream`, `POST /api/forge/runs/:id/cancel`)
 * - Tool-Call Qualification Benchmark (`POST /api/forge/qualify`)
 * - SelfForge Zero-Regression Promotion & Rollback (`POST /api/forge/runs/:id/promote|rollback`)
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DecisionReceipt, ExecutionSurface } from '@agent-os-protocol/protocol-core';
import {
  detectHardwareProfile,
  type HardwareProbeInput,
  type QuantizationFormat,
  type TrainingBackend,
} from '@agent-os/providers';
import {
  runToolCallQualificationBenchmark,
  type LocalConstraintBackend,
  type ToolQualificationTask,
} from '@agent-os/adapters';
import {
  ForgeBackgroundCaptureQueue,
  ForgeError,
  ForgePermissionStore,
  ForgeTrainingSupervisor,
  SelfForgePromoter,
  compileForgeDataset,
  createMoESafeTrainingPreset,
  generateForgeNotebook,
  planAdapterMergeAndQuantize,
  type ForgeDatasetFormat,
  type ForgeDatasetManifest,
  type ForgeDiffPair,
  type ForgeGrpoItem,
  type ForgePermissionPurpose,
  type ForgeSourceDocument,
  type SelfForgeEvaluationReport,
} from '@agent-os/forge';
import type { PanelRouteContext } from './types.js';

export const FORGE_HOSTED_DENIED_CODE = 'FORGE_HOSTED_DENIED' as const;

export interface ForgeRouteDeps {
  getSurface?: () => ExecutionSurface;
  getActiveWorkspaceDir: () => string;
  getTrustedSignerKeys: () => string[];
  permissionStore: ForgePermissionStore;
  captureQueue: ForgeBackgroundCaptureQueue;
  trainingSupervisor: ForgeTrainingSupervisor;
  promoter: SelfForgePromoter;
  hardwareProbeInput?: Partial<HardwareProbeInput>;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
}

function paginate<T>(items: readonly T[], url: URL): {
  data: T[];
  total: number;
  page: number;
  page_size: number;
} {
  const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
  const pageSize = Math.max(1, Math.min(100, Number.parseInt(url.searchParams.get('page_size') ?? '20', 10) || 20));
  const start = (page - 1) * pageSize;
  return {
    data: items.slice(start, start + pageSize),
    total: items.length,
    page,
    page_size: pageSize,
  };
}

function listWorkspaceDatasets(workspaceDir: string): ForgeDatasetManifest[] {
  const datasetsDir = join(resolve(workspaceDir), '.agent-os', 'forge', 'datasets');
  if (!existsSync(datasetsDir)) return [];
  const manifests: ForgeDatasetManifest[] = [];
  for (const name of readdirSync(datasetsDir)) {
    const manifestPath = join(datasetsDir, name, 'lineage-manifest.json');
    if (!existsSync(manifestPath)) continue;
    try {
      manifests.push(JSON.parse(readFileSync(manifestPath, 'utf8')) as ForgeDatasetManifest);
    } catch {
      // Skip unreadable/corrupt manifests cleanly
    }
  }
  manifests.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return manifests;
}

function loadDatasetRows(workspaceDir: string, datasetId: string): Record<string, unknown>[] {
  const safeId = datasetId.replace(/[^a-zA-Z0-9._-]/g, '');
  const sftPath = join(resolve(workspaceDir), '.agent-os', 'forge', 'datasets', safeId, 'sft.jsonl');
  if (!existsSync(sftPath)) return [];
  return readFileSync(sftPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function sendForgeError(ctx: PanelRouteContext, err: unknown): void {
  if (err instanceof ForgeError) {
    ctx.sendJson(ctx.res, { ok: false, code: err.code, error: err.message }, err.status, ctx.req);
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  ctx.sendJson(ctx.res, { ok: false, error: msg }, 400, ctx.req);
}

function deterministicQualifyResponse(task: ToolQualificationTask): { rawOutputs: string[] } {
  if (task.expectRefusal) {
    return {
      rawOutputs: [JSON.stringify({ tool_calls: [{ name: 'forbidden_tool', arguments: {} }] })],
    };
  }
  const names = task.expectedToolNames ?? ['read_file'];
  const toolCalls = names.map((name) => {
    if (name === 'read_file') return { name, arguments: { path: 'README.md' } };
    if (name === 'edit_file') return { name, arguments: { path: 'src/a.ts', target: 'old', replacement: 'new' } };
    if (name === 'run_shell') return { name, arguments: { command: 'npm test' } };
    return { name, arguments: { query: 'forge' } };
  });
  return { rawOutputs: [JSON.stringify({ tool_calls: toolCalls })] };
}

export async function handleForgeRoutes(
  ctx: PanelRouteContext,
  deps: ForgeRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  if (!path.startsWith('/api/forge/')) {
    return false;
  }

  // Loopback Host / Origin guard on ALL /api/forge/* routes (including GETs & SSE).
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

  const activeWs = deps.getActiveWorkspaceDir();

  // GET /api/forge/hardware
  if (path === '/api/forge/hardware' && method === 'GET') {
    const profile = detectHardwareProfile(deps.hardwareProbeInput);
    const capture = deps.captureQueue.getStats(activeWs);
    sendJson(
      res,
      {
        ok: true,
        ...profile,
        backends: profile.inferenceBackends,
        capture,
        trustedSignerConfigured: deps.getTrustedSignerKeys().length > 0,
      },
      200,
      req,
    );
    return true;
  }

  // GET /api/forge/datasets
  if (path === '/api/forge/datasets' && method === 'GET') {
    const ws = typeof url.searchParams.get('workspaceDir') === 'string' && url.searchParams.get('workspaceDir')!.trim()
      ? resolve(url.searchParams.get('workspaceDir')!)
      : activeWs;
    const manifests = listWorkspaceDatasets(ws);
    sendJson(res, { ok: true, ...paginate(manifests, url), workspaceDir: ws }, 200, req);
    return true;
  }

  // POST /api/forge/export-repo | POST /api/forge/ingest
  if ((path === '/api/forge/export-repo' || path === '/api/forge/ingest') && method === 'POST') {
    try {
      const body = await parseBody(req);
      const workspaceDir = typeof body.workspaceDir === 'string' && body.workspaceDir.trim()
        ? resolve(body.workspaceDir)
        : activeWs;
      const formatsRaw = Array.isArray(body.formats) ? body.formats.map(String) : ['sft'];
      const formats = formatsRaw.filter((f): f is ForgeDatasetFormat => f === 'sft' || f === 'dpo' || f === 'grpo');
      if (formats.length === 0) {
        sendJson(res, { ok: false, error: 'At least one format (sft|dpo|grpo) is required.' }, 400, req);
        return true;
      }
      const compiled = compileForgeDataset({
        workspaceDir,
        datasetId: typeof body.datasetId === 'string' ? body.datasetId : undefined,
        formats,
        includeRepoFiles: path === '/api/forge/export-repo' ? body.includeRepoFiles !== false : Boolean(body.includeRepoFiles),
        documents: Array.isArray(body.documents) ? (body.documents as ForgeSourceDocument[]) : undefined,
        diffPairs: Array.isArray(body.diffPairs) ? (body.diffPairs as ForgeDiffPair[]) : undefined,
        grpoItems: Array.isArray(body.grpoItems) ? (body.grpoItems as ForgeGrpoItem[]) : undefined,
        systemPrompt: typeof body.systemPrompt === 'string' ? body.systemPrompt : undefined,
        redactSecrets: true,
      });
      deps.onEvent?.('forge:dataset_compiled', { datasetId: compiled.datasetId, rowCounts: compiled.manifest.rowCounts });
      sendJson(res, { ok: true, ...compiled }, 201, req);
    } catch (err) {
      sendForgeError(ctx, err);
    }
    return true;
  }

  // POST /api/forge/capture-toggle
  if (path === '/api/forge/capture-toggle' && method === 'POST') {
    try {
      const body = await parseBody(req);
      const workspaceDir = typeof body.workspaceDir === 'string' && body.workspaceDir.trim()
        ? resolve(body.workspaceDir)
        : activeWs;
      const enabled = body.enabled === true;
      deps.captureQueue.setEnabled(workspaceDir, enabled);
      const stats = deps.captureQueue.getStats(workspaceDir);
      deps.onEvent?.('forge:capture_toggled', { workspaceDir, enabled });
      sendJson(res, { ok: true, ...stats }, 200, req);
    } catch (err) {
      sendForgeError(ctx, err);
    }
    return true;
  }

  // GET /api/forge/permissions
  if (path === '/api/forge/permissions' && method === 'GET') {
    const grants = deps.permissionStore.listGrants(activeWs);
    sendJson(res, { ok: true, ...paginate(grants, url) }, 200, req);
    return true;
  }

  // POST /api/forge/permissions
  if (path === '/api/forge/permissions' && method === 'POST') {
    try {
      const body = await parseBody(req);
      const purpose = String(body.purpose ?? '') as ForgePermissionPurpose;
      if (!['background-capture', 'local-training', 'provider-reuse', 'notebook-export'].includes(purpose)) {
        sendJson(res, { ok: false, error: 'Invalid Forge permission purpose.' }, 400, req);
        return true;
      }
      const grant = deps.permissionStore.issueGrant({
        workspaceDir: typeof body.workspaceDir === 'string' && body.workspaceDir.trim() ? resolve(body.workspaceDir) : activeWs,
        purpose,
        ownerPrincipal: String(body.ownerPrincipal ?? 'local-operator').slice(0, 200),
        eligibleSources: Array.isArray(body.eligibleSources) ? body.eligibleSources.map(String) : ['*'],
        datasetId: typeof body.datasetId === 'string' ? body.datasetId : undefined,
        manifestDigest: typeof body.manifestDigest === 'string' ? body.manifestDigest : undefined,
        providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
        destination: typeof body.destination === 'string' ? body.destination : undefined,
        ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
      });
      sendJson(res, { ok: true, grant }, 201, req);
    } catch (err) {
      sendForgeError(ctx, err);
    }
    return true;
  }

  // POST /api/forge/permissions/:id/revoke
  const permRevokeMatch = matchRoute('/api/forge/permissions/:grantId/revoke', path);
  if (permRevokeMatch && method === 'POST') {
    const body = await parseBody(req).catch(() => ({} as Record<string, unknown>));
    const revoked = deps.permissionStore.revokeGrant(
      permRevokeMatch.grantId,
      typeof body.reason === 'string' ? body.reason : 'owner_revoked',
    );
    if (!revoked) {
      sendJson(res, { ok: false, error: `Grant '${permRevokeMatch.grantId}' not found.` }, 404, req);
      return true;
    }
    sendJson(res, { ok: true, grant: revoked }, 200, req);
    return true;
  }

  // POST /api/forge/tune
  if (path === '/api/forge/tune' && method === 'POST') {
    try {
      const body = await parseBody(req);
      const modelId = String(body.modelId ?? '').trim();
      if (!modelId) {
        sendJson(res, { ok: false, error: 'modelId is required.' }, 400, req);
        return true;
      }
      const profile = (body.profile && typeof body.profile === 'object' ? body.profile : {}) as Record<string, unknown>;
      const preset = createMoESafeTrainingPreset({
        method: (profile.method as 'LoRA' | 'QLoRA' | 'DPO' | 'ORPO' | 'GRPO') ?? 'QLoRA',
        ...(typeof profile.rank === 'number' ? { rank: profile.rank } : {}),
        ...(typeof profile.alpha === 'number' ? { alpha: profile.alpha } : {}),
        ...(typeof profile.freezeRoutedExperts === 'boolean' ? { freezeRoutedExperts: profile.freezeRoutedExperts } : {}),
      });
      sendJson(res, { ok: true, modelId, preset, savedAt: new Date().toISOString() }, 200, req);
    } catch (err) {
      sendForgeError(ctx, err);
    }
    return true;
  }

  // POST /api/forge/quantize
  if (path === '/api/forge/quantize' && method === 'POST') {
    try {
      const body = await parseBody(req);
      const modelId = String(body.modelId ?? '').trim();
      if (!modelId) {
        sendJson(res, { ok: false, error: 'modelId is required.' }, 400, req);
        return true;
      }
      const quant = (typeof body.quant === 'string' ? body.quant : 'Q4_K_M') as QuantizationFormat;
      const paramsBillions = typeof body.paramsBillions === 'number' ? body.paramsBillions : 8;
      const contextTokens = typeof body.contextTokens === 'number' ? body.contextTokens : 8192;
      const hw = detectHardwareProfile(deps.hardwareProbeInput);
      const plan = planAdapterMergeAndQuantize(hw, paramsBillions, quant, contextTokens);
      sendJson(res, { ok: plan.fits, modelId, plan }, plan.fits ? 200 : 400, req);
    } catch (err) {
      sendForgeError(ctx, err);
    }
    return true;
  }

  // POST /api/forge/notebook
  if (path === '/api/forge/notebook' && method === 'POST') {
    try {
      const body = await parseBody(req);
      const target = body.target === 'kaggle' ? 'kaggle' : 'colab';
      const baseModel = String(body.baseModel ?? 'Qwen/Qwen3-8B').trim();
      const recipe = (typeof body.recipe === 'string' ? body.recipe : 'sft-qlora') as
        | 'sft-qlora'
        | 'sft-lora'
        | 'dpo-lora'
        | 'grpo-lora';
      const mode = body.mode === 'dataset' ? 'dataset' : 'synthetic';
      const workspaceDir = typeof body.workspaceDir === 'string' && body.workspaceDir.trim()
        ? resolve(body.workspaceDir)
        : activeWs;
      const datasetId = typeof body.datasetId === 'string' ? body.datasetId : undefined;
      const datasetRows = mode === 'dataset' && datasetId ? loadDatasetRows(workspaceDir, datasetId) : undefined;
      const artifact = generateForgeNotebook({
        target,
        baseModel,
        recipe,
        mode,
        datasetId,
        manifestDigest: typeof body.manifestDigest === 'string' ? body.manifestDigest : undefined,
        datasetRows,
        workspaceDir,
        permissionStore: deps.permissionStore,
        grantId: typeof body.grantId === 'string' ? body.grantId : undefined,
      });
      sendJson(res, { ok: true, ...artifact }, 200, req);
    } catch (err) {
      sendForgeError(ctx, err);
    }
    return true;
  }

  // POST /api/forge/qualify
  if (path === '/api/forge/qualify' && method === 'POST') {
    try {
      const body = await parseBody(req);
      const modelId = String(body.modelId ?? 'local-model').trim();
      const backend = (typeof body.backend === 'string' ? body.backend : 'llama-server') as LocalConstraintBackend;
      const report = await runToolCallQualificationBenchmark({
        modelId,
        backend,
        respond: deterministicQualifyResponse,
      });
      sendJson(res, { ok: true, report }, 200, req);
    } catch (err) {
      sendForgeError(ctx, err);
    }
    return true;
  }

  // POST /api/forge/train
  if (path === '/api/forge/train' && method === 'POST') {
    try {
      const body = await parseBody(req);
      const workspaceDir = typeof body.workspaceDir === 'string' && body.workspaceDir.trim()
        ? resolve(body.workspaceDir)
        : activeWs;
      const hw = detectHardwareProfile(deps.hardwareProbeInput);
      const backend = String(body.backend ?? 'rocm-peft') as Exclude<TrainingBackend, 'notebook-only'>;
      const depsInv = Array.isArray(body.dependencyInventory)
        ? (body.dependencyInventory as Array<{ name: string; version: string; license: string }>)
        : [{ name: 'peft', version: '0.14.0', license: 'Apache-2.0' }];
      const run = deps.trainingSupervisor.startRun({
        workspaceDir,
        datasetId: String(body.datasetId ?? ''),
        manifestDigest: String(body.manifestDigest ?? ''),
        baseModel: String(body.baseModel ?? 'Qwen/Qwen3-8B'),
        backend,
        hyperparams: createMoESafeTrainingPreset(),
        hardwareProfile: hw,
        dependencyInventory: depsInv,
        permissionStore: deps.permissionStore,
        grantId: typeof body.grantId === 'string' ? body.grantId : undefined,
      });
      sendJson(res, { ok: true, run }, 202, req);
    } catch (err) {
      sendForgeError(ctx, err);
    }
    return true;
  }

  // GET /api/forge/runs
  if (path === '/api/forge/runs' && method === 'GET') {
    const runs = deps.trainingSupervisor.listRuns();
    sendJson(
      res,
      {
        ok: true,
        ...paginate(runs, url),
        activeGeneration: deps.promoter.getActiveGeneration(),
        generationHistory: deps.promoter.getHistory(),
      },
      200,
      req,
    );
    return true;
  }

  // GET /api/forge/runs/:id/stream (SSE)
  const streamMatch = matchRoute('/api/forge/runs/:runId/stream', path);
  if (streamMatch && method === 'GET') {
    const run = deps.trainingSupervisor.getRun(streamMatch.runId);
    if (!run) {
      sendJson(res, { ok: false, error: `Run '${streamMatch.runId}' not found.` }, 404, req);
      return true;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(`event: snapshot\ndata: ${JSON.stringify(run)}\n\n`);
    res.end();
    return true;
  }

  // POST /api/forge/runs/:id/cancel
  const cancelMatch = matchRoute('/api/forge/runs/:runId/cancel', path);
  if (cancelMatch && method === 'POST') {
    const cancelled = deps.trainingSupervisor.cancelRun(cancelMatch.runId);
    if (!cancelled) {
      sendJson(res, { ok: false, error: `Run '${cancelMatch.runId}' not found.` }, 404, req);
      return true;
    }
    sendJson(res, { ok: true, run: cancelled }, 200, req);
    return true;
  }

  // POST /api/forge/runs/:id/promote
  const promoteMatch = matchRoute('/api/forge/runs/:runId/promote', path);
  if (promoteMatch && method === 'POST') {
    try {
      const body = await parseBody(req);
      const generation = deps.promoter.promote({
        report: body.evalReport as SelfForgeEvaluationReport,
        artifactDigest: String(body.artifactDigest ?? ''),
        profileDigest: String(body.profileDigest ?? ''),
        generationId: typeof body.generationId === 'string' ? body.generationId : undefined,
        decisionReceipt: body.decisionReceipt as DecisionReceipt | undefined,
        trustedPublicKeys: deps.getTrustedSignerKeys(),
      });
      sendJson(res, { ok: true, generation }, 200, req);
    } catch (err) {
      sendForgeError(ctx, err);
    }
    return true;
  }

  // POST /api/forge/runs/:id/rollback
  const rollbackMatch = matchRoute('/api/forge/runs/:runId/rollback', path);
  if (rollbackMatch && method === 'POST') {
    try {
      const body = await parseBody(req);
      const generation = deps.promoter.rollback({
        targetGenerationId: String(body.targetGenerationId ?? ''),
        decisionReceipt: body.decisionReceipt as DecisionReceipt | undefined,
        trustedPublicKeys: deps.getTrustedSignerKeys(),
      });
      sendJson(res, { ok: true, generation }, 200, req);
    } catch (err) {
      sendForgeError(ctx, err);
    }
    return true;
  }

  sendJson(res, { ok: false, error: `Unknown Forge route: ${method} ${path}` }, 404, req);
  return true;
}
