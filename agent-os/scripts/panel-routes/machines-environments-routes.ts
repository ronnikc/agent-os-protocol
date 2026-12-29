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

import { realpathSync, readFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import {
  DesktopProjectStore, MultiMachineQueueError,
  PairedExecutionNodeRegistry,
  PairedNodeError,
  type PairedNodeTransport,
  pairedNodeSha256Hex as hash, assertStatePathOutsideWorkspace, validateNodeTransportEndpoint,
  type RemoteOffloadAttemptRecord,
} from '@agent-os-protocol/protocol-core';
import {
  IncrementalRepoIndexer,
  operatorSigningKey, prepareReviewedNodeInput, describeNodeInput,
  PairedLinuxNodeSnapshotRunner, measurePairedBaseline,
  runMicroSandboxExperiment,
  type IncrementalIndexUpdateStats,
  type MicroSandboxExperimentReport,
} from '@agent-os/local-sandbox';
import { WorkstationBridgeClient } from '../../../packages/lobby-client/src/workstation-bridge-client.js';
import { WorkstationBridgeExecutor } from '../../../packages/relay/src/workstation-bridge-executor.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import { reservationForRun } from './phase54-flow-routes.js';
import type { PanelRouteContext } from './types.js';

export interface DesktopMachinesEnvironmentsDeps {
  stateDir: string;
  getActiveWorkspaceDir: () => string;
  projectStore?: DesktopProjectStore;
  operator?: OperatorRequestCheck;
  getOperatorIdentity?: () => string;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
}

const running = new Map<string, AbortController>();
const logs = new Map<string, string[]>();
const baselines = new Map<string, Awaited<ReturnType<typeof measurePairedBaseline>>>();

function present(a: RemoteOffloadAttemptRecord) {
  return { attemptId: a.attemptId, status: a.status, executionTarget: a.executionTarget,
    projectId: a.projectId, operationId: a.operationId, nodeId: a.nodeId, workUnitId: a.workUnitId,
    assignmentRevision: a.assignmentRevision, orphanedWorkspaceCleaned: a.orphanedWorkspaceCleaned,
    outboundBytes: a.outboundBytes, telemetry: a.telemetry, passed: a.verdict?.passed,
    outputDigest: a.verdict?.outputDigest, lines: logs.get(a.attemptId) ?? [] };
}

const lastIndexStatsByWs = new Map<string, IncrementalIndexUpdateStats>();
let cachedMicroSandboxSummary: Pick<
  MicroSandboxExperimentReport,
  'experimentOnly' | 'blocking' | 'isolationParityStatus' | 'recommendation' | 'disclosure'
> | null = null;

function sendPairedErr(ctx: PanelRouteContext, err: unknown): void {
  if (err instanceof MultiMachineQueueError || err instanceof PairedNodeError) {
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
    { ok: false, error: 'Machine request failed. Check pairing, private state and the Linux container runtime.', code: 'MACHINES_ENV_ERROR' },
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

  if (method === 'GET' ? !requirePairedOperatorRead('workbench.machines_environments.read')
    : !requirePairedOperator('workbench.machines_environments.write')) return true;
  const stateDir = join(deps.stateDir, 'paired-execution', hash(JSON.stringify([realpathSync(activeWs), actorId])));
  let registry: PairedExecutionNodeRegistry;
  try {
    registry = new PairedExecutionNodeRegistry({ workspaceDir: activeWs, stateFile: join(stateDir, 'nodes.json') });
  } catch (err) {
    sendPairedErr(ctx, err);
    return true;
  }

  // GET /api/workbench/machines-environments — unified view of Machines, Environments & Sharing/Access
  const operations = () => deps.projectStore?.pairedOperations(activeWs, actorId) ?? [];
  function eligible(project: unknown, operation: unknown) {
    const op = operations().find(o => o.project_id === project && o.operation_id === operation);
    if (!op || activeWs !== deps.getActiveWorkspaceDir() || (deps.getOperatorIdentity?.() || 'desktop-operator') !== actorId) {
      throw new PairedNodeError('LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED',
        'An active non-local assignment owned by this operator is required.', 403, { outboundBytes: 0 });
    }
    return op;
  }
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
        operatorPublicKeyPem: operatorSigningKey(stateDir, activeWs).publicKeyPem,
        operations: operations().map(o => ({ projectId: o.project_id, operationId: o.operation_id,
          workUnitId: o.work_unit_id, revision: o.assignment_revision, repoSha: o.repo_sha })),
        pairedNodes: registry.listNodes(),
        projectOffloadPolicies: registry.listProjectOffloadPolicies(),
        projects,
        recentAttempts: registry.listAttempts().slice(-20).reverse().map(present),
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
      if (body?.disable === true) {
        registry.disableProjectOffload(String(body.projectId));
        for (const a of registry.listAttempts({ projectId: String(body.projectId) })) running.get(a.attemptId)?.abort();
        sendJson(res, { ok: true }, 200, req);
        return true;
      }
      const op = eligible(body?.projectId, body?.operationId);
      const policy = registry.approveProjectOffloadPolicy({
        projectId: String(body?.projectId ?? ''),
        workspaceDir: activeWs,
        localOnly: op.local_only || body?.localOnly === true,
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
        indexFile: join(stateDir, 'incremental-repo-index.json'),
      });
      const stats = indexer.update();
      lastIndexStatsByWs.set(activeWs, stats);
      const exp = await runMicroSandboxExperiment({ wasmIterations: 20, osIterations: 3 }).catch(() => null);
      if (!exp) {
        sendJson(res, { ok: true, stats, experiment: null }, 200, req);
        return true;
      }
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
      for (const id of result.fencedAttemptIds) running.get(id)?.abort();
      deps.onEvent?.('machines.node_revoked', { nodeId, fencedAttemptIds: result.fencedAttemptIds });
      sendJson(res, { ok: true, ...result }, 200, req);
    } catch (err) {
      sendPairedErr(ctx, err);
    }
    return true;
  }

  // POST /api/workbench/machines-environments/nodes/:nodeId/submit-result (Ed25519-verified callback; enforces 409 WORK_UNIT_FENCED)
  const action = path.split('/').at(-1)!;
  if (method === 'POST' && ['review', 'run', 'baseline', 'recover', 'heartbeat', 'share', 'stop'].includes(action)
      && path === '/api/workbench/machines-environments/' + action) {
    try {
      const b = (await parseBody(req)) as Record<string, unknown>;
      if (action === 'share') {
        const proposalId = String(b.proposalId ?? '');
        if (!/^[a-zA-Z0-9_-]{3,128}$/.test(proposalId)) throw new PairedNodeError('INVALID_NODE_INPUT', 'Select an approved proposal.', 400);
        const current = () => {
          const a = registry.getAttempt(String(b.attemptId));
          if (!a?.nodeId || !a.verdict || a.status === 'fenced') throw new PairedNodeError('WORK_UNIT_FENCED', 'No verified run.', 409);
          const live = eligible(a.projectId, a.operationId);
          const policy = registry.getProjectOffloadPolicy(a.projectId);
          const n = registry.getNode(a.nodeId);
          if (live.assignment_revision !== a.assignmentRevision || hash(live.lease_token) !== a.leaseToken
              || !policy?.remoteOffloadApproved || policy.approvedBy !== actorId || policy.approvedNodeId !== a.nodeId
              || policy.approvedRunnerImage !== a.runnerImage || n?.status !== 'paired' || n.nodeEpoch !== a.nodeEpoch
              || n.transport !== 'hosted_relay' || n.ownerId !== actorId) {
            throw new PairedNodeError('WORK_UNIT_FENCED', 'Relay approval or assignment changed.', 409);
          }
          return a;
        };
        current();
        const config = join(stateDir, 'bridge.json');
        assertStatePathOutsideWorkspace(config, activeWs);
        const c = JSON.parse(readFileSync(config, 'utf8')) as Record<string, string>;
        const baseUrl = validateNodeTransportEndpoint('hosted_relay', c.baseUrl);
        if (!baseUrl.startsWith('https://') || !c.bearerToken || !c.lobbyId || !c.workstationId || !c.ownerRef) throw new Error();
        const client = new WorkstationBridgeClient({ baseUrl, lobbyId: c.lobbyId, bearerToken: c.bearerToken,
          fetchFn: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) }) });
        await WorkstationBridgeExecutor.deliverPairedResult(client, c.workstationId, proposalId, c.ownerRef, current);
        sendJson(res, { ok: true }, 200, req);
        return true;
      }
      if (action === 'stop') {
        const a = registry.getAttempt(String(b.attemptId));
        if (!a?.nodeId || a.status !== 'dispatched') throw new PairedNodeError('WORK_UNIT_FENCED', 'Inactive assignment.', 409);
        registry.fenceAttempt(a.attemptId, 'operator_cancelled');
        running.get(a.attemptId)?.abort();
        const node = registry.getNode(a.nodeId);
        if (node && node.nodeEpoch === a.nodeEpoch && node.status !== 'revoked') {
          const client = new PairedLinuxNodeSnapshotRunner(node, operatorSigningKey(stateDir, activeWs).privateKeyPem);
          if (await client.confirmedCleanup(a.attemptId, true).catch(() => false)) registry.markOrphanWorkspaceCleaned(a.attemptId);
        }
        sendJson(res, { ok: true }, 200, req);
        return true;
      }
      if (action === 'recover') {
        const a = registry.getAttempt(String(b.attemptId));
        if (!a || a.executionTarget !== 'paired_node' || !['fenced', 'failed'].includes(a.status)) {
          throw new PairedNodeError('WORK_UNIT_FENCED', 'Select a fenced or failed attempt.', 409);
        }
        const op = eligible(a.projectId, a.operationId);
        if (a.assignmentRevision !== op.assignment_revision || a.leaseToken !== hash(op.lease_token)) {
          throw new PairedNodeError('WORK_UNIT_FENCED', 'The assignment has changed.', 409);
        }
        const next = deps.projectStore!.controlOutboxUnit(activeWs, a.projectId, {
          operationId: op.operation_id, action: 'reassign', expectedAssignmentRevision: op.assignment_revision,
          nextAssigneeAgentId: op.assignee_agent_id, reason: 'Operator returned paired work to Desktop',
        });
        const recovered = registry.reassignAttempt({ previousAttemptId: a.attemptId, target: 'local_desktop',
          newAssignmentRevision: next.assignment_revision, newLeaseToken: hash(next.lease_token) });
        sendJson(res, { ok: true, attempt: present(recovered) }, 200, req);
        return true;
      }
      const node = registry.getNode(String(b.nodeId));
      if (!node || node.ownerId !== actorId || node.status === 'revoked') {
        throw new PairedNodeError('NODE_REVOKED', 'An active owner pairing is required.', 403, { outboundBytes: 0 });
      }
      const runner = new PairedLinuxNodeSnapshotRunner(node, operatorSigningKey(stateDir, activeWs).privateKeyPem);
      const heartbeat = async () => {
        try {
          const ticket = await runner.heartbeat();
          if (registry.getNode(node.nodeId)?.nodeEpoch !== node.nodeEpoch) throw new Error('Pairing changed');
          registry.recordHeartbeat(node.nodeId);
          return ticket;
        } catch (error) {
          if (registry.getNode(node.nodeId)?.nodeEpoch === node.nodeEpoch) registry.recordHeartbeat(node.nodeId, false);
          throw error;
        }
      };
      if (action === 'heartbeat') {
        await heartbeat();
        sendJson(res, { ok: true }, 200, req);
        return true;
      }
      const op = eligible(b.projectId, b.operationId);
      const policy = registry.getProjectOffloadPolicy(op.project_id);
      if (!policy?.remoteOffloadApproved || policy.localOnly || policy.approvedBy !== actorId
          || policy.workspaceDir !== realpathSync(activeWs) || policy.approvedNodeId !== node.nodeId
          || policy.approvedEpoch !== node.nodeEpoch || policy.approvedKey !== node.keyFingerprintSha256
          || !policy.approvedRunnerImage || b.localOnly === true) {
        throw new PairedNodeError('REMOTE_OFFLOAD_POLICY_REQUIRED', 'Approve this project and runner first.', 403, { outboundBytes: 0 });
      }
      const input = prepareReviewedNodeInput(op.worktree_path ?? activeWs, op.repo_sha!, policy.approvedRunnerImage,
        String(b.entry), Array.isArray(b.paths) ? b.paths.map(String) : []);
      const review = describeNodeInput(input);
      if (Buffer.byteLength(review.diffText) > policy.maxDiffBytes) {
        throw new PairedNodeError('UNREVIEWED_OR_SECRET_DIFF_BLOCKED', 'Review exceeds approved limit.', 403, { outboundBytes: 0 });
      }
      const approval = hash(JSON.stringify([review.reviewedDiffDigest, op.operation_id, op.assignment_revision,
        op.lease_token, policy.approvedAt, node.nodeEpoch, node.keyFingerprintSha256]));
      if (action === 'review') {
        sendJson(res, { ok: true, approval, input, reviewedDiffDigest: review.reviewedDiffDigest }, 200, req);
        return true;
      }
      if (b.approval !== approval || b.reviewedDiffDigest !== review.reviewedDiffDigest) {
        throw new PairedNodeError('UNREVIEWED_OR_SECRET_DIFF_BLOCKED', 'Review the current files and assignment again.', 403, { outboundBytes: 0 });
      }
      const controller = new AbortController();
      res.once('close', () => { if (!res.writableEnded) controller.abort(); });
      if (action === 'baseline') {
        const baseline = await measurePairedBaseline(input, node.resourceCeilings, controller.signal);
        if (baselines.size > 100) baselines.clear();
        baselines.set(approval, baseline);
        sendJson(res, { ok: true, baseline }, 200, req);
        return true;
      }
      const ticket = await heartbeat();
      const reservation = () => reservationForRun(deps, activeWs, actorId, op.project_id, op.operation_id, node.nodeId);
      const reservedAttempt = reservation();
      const attempt = registry.prepareAndDispatchOffload({ ...review, localOnly: op.local_only,
        workspaceDir: activeWs, projectId: op.project_id, operationId: op.operation_id, workUnitId: op.work_unit_id,
        assignmentRevision: op.assignment_revision, leaseToken: hash(op.lease_token), nodeId: node.nodeId });
      const current = () => {
        const live = eligible(op.project_id, op.operation_id);
        if (reservation() !== reservedAttempt || live.lease_token !== op.lease_token || live.assignment_revision !== op.assignment_revision
            || live.worktree_path !== op.worktree_path || live.repo_sha !== op.repo_sha
            || registry.getProjectOffloadPolicy(op.project_id)?.approvedAt !== policy.approvedAt
            || registry.getAttempt(attempt.attemptId)?.status !== 'dispatched') {
          throw new PairedNodeError('WORK_UNIT_FENCED', 'Assignment, policy or pairing changed.', 409);
        }
      };
      running.set(attempt.attemptId, controller);
      const lines: string[] = [];
      if (logs.size >= 50) logs.delete(logs.keys().next().value!);
      logs.set(attempt.attemptId, lines);
      const monitor = setInterval(() => { try { current(); } catch { controller.abort(); } }, 1000);
      try {
        const result = await runner.executeOffload(attempt, input, ticket, current, line => {
          if (lines.length === 100) lines.shift();
          lines.push(line.slice(0, 1024));
        }, controller.signal);
        current();
        const complete = registry.submitSignedOffloadResult(result.submission, { ...result, ...baselines.get(approval) });
        sendJson(res, { ok: true, attempt: present(complete) }, 200, req);
      } catch {
        registry.fenceAttempt(attempt.attemptId, 'disconnect_or_invalid_result');
        if (await runner.confirmedCleanup(attempt.attemptId, true).catch(() => false)) registry.markOrphanWorkspaceCleaned(attempt.attemptId);
        throw new PairedNodeError('WORK_UNIT_FENCED', 'Result unavailable or stale. Check cleanup and recover the assignment.', 409);
      } finally {
        clearInterval(monitor);
        running.delete(attempt.attemptId);
      }
    } catch (error) { sendPairedErr(ctx, error); }
    return true;
  }
  return false;
}
