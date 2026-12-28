// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 51 (Sprint 51.0.3 / P22) — Desktop Unified Machines & Environments Routes
 * (`/api/workbench/machines-environments*`).
 *
 * Security invariants:
 * - Mounted inside `handleWorkbenchRoutes` (after loopback Host/Origin & `WORKBENCH_HOSTED_DENIED`).
 * - All reads require paired operator session (`requirePairedOperatorRead`); all operator mutations
 *   require full paired operator auth (`requirePairedOperator`).
 * - Actor/owner/revoker identity is bound strictly to `getOperatorIdentity()` (never body fields).
 * - Paired-node state persists strictly outside any Git checkout (`stateDir/paired-nodes.json`).
 * - Remote result callbacks verify Ed25519 signatures and fail closed with `409 WORK_UNIT_FENCED`.
 */

import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import {
  DesktopProjectStore,
  PairedExecutionNodeRegistry,
  PairedNodeError,
  type PairedNodeTransport,
  type SignedOffloadResultSubmission,
} from '@agent-os-protocol/protocol-core';
import {
  IncrementalRepoIndexer,
  runMicroSandboxExperiment,
  type IncrementalIndexUpdateStats,
  type MicroSandboxExperimentReport,
} from '@agent-os/local-sandbox';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export interface DesktopMachinesEnvironmentsDeps {
  stateDir: string;
  getActiveWorkspaceDir: () => string;
  projectStore?: DesktopProjectStore;
  operator?: OperatorRequestCheck;
  getOperatorIdentity?: () => string;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
}

const registryByStateDir = new Map<string, PairedExecutionNodeRegistry>();
const lastIndexStatsByWs = new Map<string, IncrementalIndexUpdateStats>();
let cachedMicroSandboxSummary: Pick<
  MicroSandboxExperimentReport,
  'experimentOnly' | 'blocking' | 'isolationParityStatus' | 'recommendation' | 'disclosure'
> | null = null;

function getRegistry(stateDir: string, workspaceDir: string): PairedExecutionNodeRegistry {
  let reg = registryByStateDir.get(stateDir);
  if (!reg) {
    reg = new PairedExecutionNodeRegistry({
      stateFile: join(stateDir, 'paired-nodes.json'),
      workspaceDir,
    });
    registryByStateDir.set(stateDir, reg);
  }
  return reg;
}

function sendPairedErr(ctx: PanelRouteContext, err: unknown): void {
  if (err instanceof PairedNodeError) {
    ctx.sendJson(
      ctx.res,
      { ok: false, error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) },
      err.status,
      ctx.req,
    );
    return;
  }
  ctx.sendJson(
    ctx.res,
    { ok: false, error: err instanceof Error ? err.message : String(err), code: 'MACHINES_ENV_ERROR' },
    500,
    ctx.req,
  );
}

export async function handleDesktopMachinesEnvironmentsRoutes(
  ctx: PanelRouteContext,
  deps: DesktopMachinesEnvironmentsDeps,
): Promise<boolean> {
  const { method, path, req, res, sendJson, parseBody } = ctx;
  if (path !== '/api/workbench/machines-environments' && !path.startsWith('/api/workbench/machines-environments/')) {
    return false;
  }

  const activeWs = deps.getActiveWorkspaceDir();
  const actorId = deps.getOperatorIdentity?.() || 'desktop-operator';

  const requirePairedOperator = (action: string): boolean => !refuseWithoutOperator(ctx, deps.operator, action);
  const requirePairedOperatorRead = (action: string): boolean => {
    if (deps.operator?.isOperatorBrowserRequest(req)) return true;
    if (deps.operator?.hasOperatorSession?.(req)) {
      const sfs = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
      if (!sfs || sfs === 'same-origin' || sfs === 'none') return true;
    }
    return !refuseWithoutOperator(ctx, deps.operator, action);
  };

  let registry: PairedExecutionNodeRegistry;
  try {
    registry = getRegistry(deps.stateDir, activeWs);
  } catch (err) {
    sendPairedErr(ctx, err);
    return true;
  }

  // GET /api/workbench/machines-environments — unified view of Machines, Environments & Sharing/Access
  if (path === '/api/workbench/machines-environments' && method === 'GET') {
    if (!requirePairedOperatorRead('workbench.machines_environments.read')) return true;
    const projects = deps.projectStore
      ? deps.projectStore.listProjects(activeWs, { limit: 50 }).projects.map((p) => ({
          projectId: p.project_id,
          name: p.name,
          status: p.status,
          visibility: p.visibility,
        }))
      : [];
    const microSummary = cachedMicroSandboxSummary ?? {
      experimentOnly: true as const,
      blocking: false as const,
      isolationParityStatus: 'pure_compute_only_not_general_os_parity' as const,
      recommendation: 'keep_as_experiment_only' as const,
      disclosure:
        'Time-boxed P12 experiment only: zero-import WASM isolates pure numeric/policy checks but does NOT replace Linux bwrap, macOS Seatbelt, or Windows AppContainer.',
    };
    sendJson(
      res,
      {
        ok: true,
        thisMachine: {
          platform: process.platform,
          arch: process.arch,
          cpuCores: cpus().length,
          totalRamGb: Math.round((totalmem() / (1024 ** 3)) * 10) / 10,
          executionBoundary: 'on_device_local_only',
          shipsWithModel: false,
          silentCloudFallback: false,
        },
        supportedTransports: [
          { id: 'direct_lan', label: 'Direct LAN (Private RFC1918 / Loopback)', firstClass: true, requiresCloudRelay: false },
          { id: 'wireguard_mesh', label: 'Private WireGuard Mesh VPN (Ed25519)', firstClass: true, requiresCloudRelay: false },
          { id: 'hosted_relay', label: 'Opt-In Hosted Relay (Workstation Bridge)', firstClass: false, requiresCloudRelay: true },
        ],
        pairedNodes: registry.listNodes(),
        projectOffloadPolicies: registry.listProjectOffloadPolicies(),
        projects,
        recentAttempts: registry.listAttempts().slice(-20).reverse(),
        indexing: {
          noUniversalFlatVramClaim: true,
          lastUpdate: lastIndexStatsByWs.get(activeWs) ?? null,
        },
        microSandboxExperiment: microSummary,
      },
      200,
      req,
    );
    return true;
  }

  // POST /api/workbench/machines-environments/pair-challenge — start guided 60-second Ed25519 pairing
  if (path === '/api/workbench/machines-environments/pair-challenge' && method === 'POST') {
    if (!requirePairedOperator('workbench.machines_environments.pair_challenge')) return true;
    const body = (await parseBody(req)) as Record<string, unknown> | null;
    try {
      const transport = String(body?.transport ?? 'direct_lan') as PairedNodeTransport;
      const challenge = registry.createPairingChallenge({
        authenticatedOwnerId: actorId,
        transport,
        displayNameHint: typeof body?.displayNameHint === 'string' ? body.displayNameHint : undefined,
        ttlMs: typeof body?.ttlMs === 'number' ? body.ttlMs : 60_000,
      });
      deps.onEvent?.('machines.pairing_challenge_created', { challengeId: challenge.challengeId, transport: challenge.transport });
      sendJson(res, { ok: true, challenge }, 201, req);
    } catch (err) {
      sendPairedErr(ctx, err);
    }
    return true;
  }

  // POST /api/workbench/machines-environments/pair-complete — verify node Ed25519 signature & pin runner digests
  if (path === '/api/workbench/machines-environments/pair-complete' && method === 'POST') {
    if (!requirePairedOperator('workbench.machines_environments.pair_complete')) return true;
    const body = (await parseBody(req)) as Record<string, unknown> | null;
    try {
      const node = registry.completePairingChallenge({
        challengeId: String(body?.challengeId ?? ''),
        authenticatedOwnerId: actorId,
        nodeId: String(body?.nodeId ?? ''),
        displayName: String(body?.displayName ?? ''),
        platform: (body?.platform === 'linux' ? 'linux' : String(body?.platform ?? '')) as 'linux',
        endpoint: String(body?.endpoint ?? ''),
        publicKeyPem: String(body?.publicKeyPem ?? ''),
        pinnedRunnerImages: Array.isArray(body?.pinnedRunnerImages) ? body.pinnedRunnerImages.map(String) : [],
        resourceCeilings: body?.resourceCeilings as any,
        signatureBase64: String(body?.signatureBase64 ?? ''),
        metadata: body?.metadata && typeof body.metadata === 'object' ? (body.metadata as Record<string, unknown>) : undefined,
      });
      deps.onEvent?.('machines.node_paired', { nodeId: node.nodeId, transport: node.transport, keyFingerprintSha256: node.keyFingerprintSha256 });
      sendJson(res, { ok: true, node }, 201, req);
    } catch (err) {
      sendPairedErr(ctx, err);
    }
    return true;
  }

  // POST /api/workbench/machines-environments/offload-policy — approve explicit project remote offload (refuses local_only)
  if (path === '/api/workbench/machines-environments/offload-policy' && method === 'POST') {
    if (!requirePairedOperator('workbench.machines_environments.offload_policy')) return true;
    const body = (await parseBody(req)) as Record<string, unknown> | null;
    try {
      const policy = registry.approveProjectOffloadPolicy({
        projectId: String(body?.projectId ?? ''),
        workspaceDir: activeWs,
        localOnly: Boolean(body?.localOnly),
        nodeId: String(body?.nodeId ?? ''),
        runnerImage: String(body?.runnerImage ?? ''),
        authenticatedOwnerId: actorId,
        maxDiffBytes: typeof body?.maxDiffBytes === 'number' ? body.maxDiffBytes : undefined,
      });
      sendJson(res, { ok: true, policy }, 200, req);
    } catch (err) {
      sendPairedErr(ctx, err);
    }
    return true;
  }

  // POST /api/workbench/machines-environments/index-benchmark — run incremental index update & P12 experiment probe
  if (path === '/api/workbench/machines-environments/index-benchmark' && method === 'POST') {
    if (!requirePairedOperator('workbench.machines_environments.index_benchmark')) return true;
    try {
      const indexer = new IncrementalRepoIndexer({
        workspaceDir: activeWs,
        indexFile: join(deps.stateDir, 'incremental-repo-index.json'),
      });
      const stats = indexer.update();
      lastIndexStatsByWs.set(activeWs, stats);
      const exp = runMicroSandboxExperiment({ wasmIterations: 20, osIterations: 3 });
      cachedMicroSandboxSummary = {
        experimentOnly: exp.experimentOnly,
        blocking: exp.blocking,
        isolationParityStatus: exp.isolationParityStatus,
        recommendation: exp.recommendation,
        disclosure: exp.disclosure,
      };
      sendJson(res, { ok: true, stats, experiment: exp }, 200, req);
    } catch (err) {
      sendPairedErr(ctx, err);
    }
    return true;
  }

  // POST /api/workbench/machines-environments/nodes/:nodeId/revoke
  const revokeMatch = path.match(/^\/api\/workbench\/machines-environments\/nodes\/([^/]+)\/revoke$/);
  if (revokeMatch && method === 'POST') {
    if (!requirePairedOperator('workbench.machines_environments.revoke')) return true;
    const nodeId = decodeURIComponent(revokeMatch[1]!);
    const body = (await parseBody(req)) as Record<string, unknown> | null;
    try {
      const result = registry.revokeNode({
        nodeId,
        authenticatedRevokerId: actorId,
        reason: typeof body?.reason === 'string' ? body.reason : 'operator_revoked',
      });
      deps.onEvent?.('machines.node_revoked', { nodeId, fencedAttemptIds: result.fencedAttemptIds });
      sendJson(res, { ok: true, ...result }, 200, req);
    } catch (err) {
      sendPairedErr(ctx, err);
    }
    return true;
  }

  // POST /api/workbench/machines-environments/nodes/:nodeId/submit-result (Ed25519-verified callback; enforces 409 WORK_UNIT_FENCED)
  const submitMatch = path.match(/^\/api\/workbench\/machines-environments\/nodes\/([^/]+)\/submit-result$/);
  if (submitMatch && method === 'POST') {
    const nodeId = decodeURIComponent(submitMatch[1]!);
    const body = (await parseBody(req)) as Record<string, unknown> | null;
    try {
      const submission = { ...(body as unknown as SignedOffloadResultSubmission), nodeId };
      const attempt = registry.submitSignedOffloadResult(submission);
      sendJson(res, { ok: true, attempt }, 200, req);
    } catch (err) {
      sendPairedErr(ctx, err);
    }
    return true;
  }

  return false;
}
