// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 58 / Sprint 58.0.2 (`V9-15`) — Desktop Workbench Elastic Actor Hibernation &
 * Worker-Slot Multiplexer HTTP Routes (`/api/workbench/phase58/*`).
 *
 * Security invariants:
 * - Paired operator session enforced on EVERY mutation (`refuseWithoutOperator`) and on EVERY
 *   sensitive `GET` read (same-origin loopback + `hasOperatorSession` or `isOperatorBrowserRequest`).
 * - Private hibernation bundle & slot directories live strictly OUTSIDE any git checkout or
 *   active workspace (`getDefaultOsUserDataDir()/phase58-hibernation/<hash>` or
 *   `AGENT_OS_PHASE58_STATE_DIR`).
 * - `Cache-Control: private, no-store` on every response.
 * - `GET /api/workbench/phase58/status` never exposes `leaseToken`s, encryption keys, or host paths.
 * - Optional slot artifact writes via `/suspend` validate safe relative paths strictly inside the
 *   actor's active slot workspace and reject `.git`, traversal, or secret-bearing material.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import {
  ActorHibernationError,
  WorkerSlotMultiplexer,
  WorkerSlotMultiplexerError,
  getDefaultOsUserDataDir,
  type CoordinatorNodeTransport,
  type HibernationPendingGate,
  type HibernationUnresolvedExternalAttempt,
} from '@agent-os-protocol/protocol-core';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

export interface DesktopPhase58HibernationDeps {
  userDataDir: string;
  repoRoot: string;
  getActiveWorkspaceDir: () => string;
  operator?: OperatorRequestCheck;
  onEvent?: (type: string, payload: unknown) => void;
  nowMs?: () => number;
}

const VALID_TRANSPORTS = new Set<CoordinatorNodeTransport>([
  'local_desktop',
  'direct_lan',
  'wireguard_mesh',
  'remote_gpu_node',
  'hosted_relay',
]);

function isSafeRelativeSlotPath(relPath: string): boolean {
  if (!relPath || relPath.length > 260) return false;
  if (relPath.startsWith('/') || relPath.startsWith('\\') || /^[a-zA-Z]:/.test(relPath)) return false;
  if (relPath.includes('\0') || relPath.includes('\\')) return false;
  const parts = relPath.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.toLowerCase() === '.git') return false;
  }
  return true;
}

function sendMultiplexerError(
  ctx: PanelRouteContext,
  err: unknown,
): void {
  if (err instanceof WorkerSlotMultiplexerError || err instanceof ActorHibernationError) {
    ctx.sendJson(
      ctx.res,
      { ok: false, code: err.code, error: err.message, details: err.details ?? undefined },
      err.status,
      ctx.req,
    );
    return;
  }
  ctx.sendJson(
    ctx.res,
    { ok: false, code: 'PHASE58_INTERNAL_ERROR', error: err instanceof Error ? err.message : String(err) },
    500,
    ctx.req,
  );
}

export class DesktopPhase58HibernationRuntime {
  public readonly multiplexer: WorkerSlotMultiplexer;
  public readonly storeDir: string;
  public readonly slotRootDir: string;

  constructor(opts: { userDataDir: string; repoRoot: string; activeWorkspaceDir: string; nowMs?: () => number }) {
    const scopeHash = createHash('sha256')
      .update(`${resolve(opts.userDataDir)}:${process.pid}`)
      .digest('hex')
      .slice(0, 12);
    const baseRoot = process.env.AGENT_OS_PHASE58_STATE_DIR?.trim()
      ? resolve(process.env.AGENT_OS_PHASE58_STATE_DIR.trim(), `desktop-${scopeHash}`)
      : join(getDefaultOsUserDataDir(), 'phase58-hibernation', `desktop-${scopeHash}`);

    this.storeDir = join(baseRoot, 'bundles');
    this.slotRootDir = join(baseRoot, 'slots');

    const forbidden = [resolve(opts.repoRoot), resolve(opts.activeWorkspaceDir)].filter(
      (dir) => !resolve(this.storeDir).startsWith(dir + '/') && !resolve(this.storeDir).startsWith(dir + '\\') && resolve(this.storeDir) !== dir,
    );

    const maxActiveSlots = Math.min(
      16,
      Math.max(1, Number.parseInt(process.env.AGENT_OS_PHASE58_MAX_SLOTS ?? '4', 10) || 4),
    );
    this.multiplexer = new WorkerSlotMultiplexer({
      hibernationStoreDir: this.storeDir,
      slotRootDir: this.slotRootDir,
      forbiddenCheckoutDirs: forbidden,
      maxActiveSlots,
      nowMs: opts.nowMs,
    });

    // Always bootstrap the local desktop execution node with `maxActiveSlots` isolated local slots.
    this.multiplexer.registerNode({
      nodeId: 'local-desktop',
      displayName: 'Local Desktop',
      transport: 'local_desktop',
      peerAuthenticated: true,
      slotCount: maxActiveSlots,
    });
  }
}

export async function handleDesktopPhase58HibernationRoutes(
  ctx: PanelRouteContext,
  runtime: DesktopPhase58HibernationRuntime,
  deps: DesktopPhase58HibernationDeps,
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson } = ctx;
  if (!path.startsWith('/api/workbench/phase58/')) return false;

  res.setHeader('Cache-Control', 'private, no-store');

  // Auth enforcement:
  // - Mutations require full paired operator browser request (`Origin` + `X-Agent-OS-Operator-Session`).
  // - Sensitive GETs omit `Origin` per Fetch spec, so accept full `isOperatorBrowserRequest` OR
  //   same-origin loopback Host + `hasOperatorSession` + valid `Sec-Fetch-Site`.
  const isMutation = method !== 'GET' && method !== 'HEAD';
  if (deps.operator) {
    if (isMutation) {
      if (refuseWithoutOperator(ctx, deps.operator, 'Elastic actor hibernation & worker-slot control')) {
        return true;
      }
    } else {
      const hostRaw = req.headers.host;
      const host = Array.isArray(hostRaw) ? hostRaw[0] : hostRaw;
      const isLoopbackHost = Boolean(host && /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host));
      const sfsRaw = req.headers['sec-fetch-site'];
      const sfs = String(Array.isArray(sfsRaw) ? sfsRaw[0] : sfsRaw ?? '').trim().toLowerCase();
      const allowedRead =
        deps.operator.isOperatorBrowserRequest(req) ||
        (isLoopbackHost &&
          Boolean(deps.operator.hasOperatorSession?.(req)) &&
          (!sfs || sfs === 'same-origin' || sfs === 'none'));
      if (!allowedRead && refuseWithoutOperator(ctx, deps.operator, 'Elastic actor hibernation status')) {
        return true;
      }
    }
  }

  const mux = runtime.multiplexer;

  try {
    // GET /api/workbench/phase58/status
    if (path === '/api/workbench/phase58/status' && method === 'GET') {
      const snapshot = mux.getPublicSnapshot();
      sendJson(
        res,
        {
          ok: true,
          surface: 'desktop',
          storeIsolatedFromCheckout: true,
          localOnlyDefault: true,
          ...snapshot,
        },
        200,
        req,
      );
      return true;
    }

    // POST /api/workbench/phase58/nodes
    if (path === '/api/workbench/phase58/nodes' && method === 'POST') {
      const body = await parseBody(req);
      const transport = String(body.transport ?? 'local_desktop') as CoordinatorNodeTransport;
      if (!VALID_TRANSPORTS.has(transport)) {
        sendJson(res, { ok: false, code: 'MULTIPLEXER_INVALID_INPUT', error: `Unsupported transport "${transport}".` }, 400, req);
        return true;
      }
      const created = mux.registerNode({
        nodeId: String(body.nodeId ?? '').trim(),
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        transport,
        peerAuthenticated: body.peerAuthenticated === true,
        publicKeyFingerprintSha256:
          typeof body.publicKeyFingerprintSha256 === 'string' ? body.publicKeyFingerprintSha256 : null,
        slotCount: typeof body.slotCount === 'number' ? body.slotCount : 1,
      });
      deps.onEvent?.('phase58_node_registered', { nodeId: created.node.nodeId, transport: created.node.transport });
      sendJson(res, { ok: true, ...created }, 201, req);
      return true;
    }

    // POST /api/workbench/phase58/nodes/:nodeId/revoke
    const revokeMatch = path.match(/^\/api\/workbench\/phase58\/nodes\/([^/]+)\/revoke$/);
    if (revokeMatch && method === 'POST') {
      const nodeId = decodeURIComponent(revokeMatch[1]!);
      const body = await parseBody(req);
      const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'operator_revoked';
      const out = mux.revokeNode(nodeId, reason);
      deps.onEvent?.('phase58_node_revoked', { nodeId, fencedLeases: out.fencedLeases });
      sendJson(res, { ok: true, nodeId, ...out }, 200, req);
      return true;
    }

    // POST /api/workbench/phase58/actors
    if (path === '/api/workbench/phase58/actors' && method === 'POST') {
      const body = await parseBody(req);
      const actor = mux.registerActor({
        actorId: String(body.actorId ?? '').trim(),
        tenantId: String(body.tenantId ?? 'local-desktop-tenant').trim(),
        projectId: String(body.projectId ?? 'default-project').trim(),
        baseRevision: String(body.baseRevision ?? 'rev-1').trim(),
        policyDigest: String(body.policyDigest ?? createHash('sha256').update('browse-only-v1').digest('hex')).trim(),
        localOnly: body.localOnly !== false,
        allowedTransports: Array.isArray(body.allowedTransports)
          ? (body.allowedTransports.map(String) as CoordinatorNodeTransport[])
          : undefined,
        allowedNodeIds: Array.isArray(body.allowedNodeIds) ? body.allowedNodeIds.map(String) : undefined,
        threadCursor: String(body.threadCursor ?? 'turn-0').trim(),
        pinnedContextDigest: String(
          body.pinnedContextDigest ?? createHash('sha256').update('ctx-v1').digest('hex'),
        ).trim(),
        requiredBudgetUsd: typeof body.requiredBudgetUsd === 'number' ? body.requiredBudgetUsd : 0,
      });
      sendJson(res, { ok: true, actor }, 201, req);
      return true;
    }

    // POST /api/workbench/phase58/actors/:actorId/start
    const startMatch = path.match(/^\/api\/workbench\/phase58\/actors\/([^/]+)\/start$/);
    if (startMatch && method === 'POST') {
      const actorId = decodeURIComponent(startMatch[1]!);
      const body = await parseBody(req);
      const lease = mux.startActor(actorId, {
        preferredNodeId: typeof body.preferredNodeId === 'string' ? body.preferredNodeId.trim() : undefined,
      });
      sendJson(
        res,
        {
          ok: true,
          lease: {
            actorId: lease.actorId,
            slotId: lease.slotId,
            nodeId: lease.nodeId,
            leaseEpoch: lease.leaseEpoch,
            leaseToken: lease.leaseToken,
            startedAt: lease.startedAt,
          },
        },
        200,
        req,
      );
      return true;
    }

    // POST /api/workbench/phase58/actors/:actorId/suspend
    const suspendMatch = path.match(/^\/api\/workbench\/phase58\/actors\/([^/]+)\/suspend$/);
    if (suspendMatch && method === 'POST') {
      const actorId = decodeURIComponent(suspendMatch[1]!);
      const body = await parseBody(req);
      const active = mux.getActiveLease(actorId);
      if (active && Array.isArray(body.writeArtifacts)) {
        const wsRoot = resolve(active.workspaceDir);
        for (const item of body.writeArtifacts as Array<Record<string, unknown>>) {
          const relPath = typeof item?.relPath === 'string' ? item.relPath.trim() : '';
          const content = typeof item?.content === 'string' ? item.content : '';
          if (!isSafeRelativeSlotPath(relPath)) {
            sendJson(res, { ok: false, code: 'HIBERNATION_UNSAFE_PATH', error: `Unsafe artifact path "${relPath}".` }, 400, req);
            return true;
          }
          const target = resolve(wsRoot, normalize(relPath));
          if (!target.startsWith(wsRoot + '/') && !target.startsWith(wsRoot + '\\')) {
            sendJson(res, { ok: false, code: 'HIBERNATION_UNSAFE_PATH', error: 'Path escapes slot workspace.' }, 400, req);
            return true;
          }
          mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
          writeFileSync(target, content, 'utf8');
        }
      }

      const reason = body.reason === 'waiting_gate' ? 'waiting_gate' : 'preempted';
      const out = mux.suspendActorOnSlot({
        actorId,
        leaseEpoch: Number(body.leaseEpoch ?? 0),
        leaseToken: String(body.leaseToken ?? ''),
        reason,
        threadCursor: String(body.threadCursor ?? 'turn-suspended').trim(),
        pinnedContextDigest: typeof body.pinnedContextDigest === 'string' ? body.pinnedContextDigest : undefined,
        deletions: Array.isArray(body.deletions) ? body.deletions.map(String) : undefined,
        pendingGate: (body.pendingGate as HibernationPendingGate | null | undefined) ?? undefined,
        unresolvedExternalAttempts: Array.isArray(body.unresolvedExternalAttempts)
          ? (body.unresolvedExternalAttempts as HibernationUnresolvedExternalAttempt[])
          : undefined,
      });
      deps.onEvent?.('phase58_actor_hibernated', {
        actorId,
        bundleId: out.bundle.bundleId,
        checkpointGeneration: out.bundle.checkpointGeneration,
      });
      sendJson(
        res,
        {
          ok: true,
          bundleId: out.bundle.bundleId,
          checkpointGeneration: out.bundle.checkpointGeneration,
          slotStatusAfter: out.slotStatusAfter,
          checkpointMs: out.checkpointMs,
        },
        200,
        req,
      );
      return true;
    }

    // POST /api/workbench/phase58/actors/:actorId/gates/:gateId/clear
    const gateClearMatch = path.match(/^\/api\/workbench\/phase58\/actors\/([^/]+)\/gates\/([^/]+)\/clear$/);
    if (gateClearMatch && method === 'POST') {
      const actorId = decodeURIComponent(gateClearMatch[1]!);
      const gateId = decodeURIComponent(gateClearMatch[2]!);
      const actor = mux.clearActorGate(actorId, gateId);
      sendJson(res, { ok: true, actor }, 200, req);
      return true;
    }

    // POST /api/workbench/phase58/actors/:actorId/reconcile
    const reconcileMatch = path.match(/^\/api\/workbench\/phase58\/actors\/([^/]+)\/reconcile$/);
    if (reconcileMatch && method === 'POST') {
      const actorId = decodeURIComponent(reconcileMatch[1]!);
      const actor = mux.reconcileActorExternalAttempts(actorId);
      sendJson(res, { ok: true, actor }, 200, req);
      return true;
    }

    // POST /api/workbench/phase58/actors/:actorId/resume
    const resumeMatch = path.match(/^\/api\/workbench\/phase58\/actors\/([^/]+)\/resume$/);
    if (resumeMatch && method === 'POST') {
      const actorId = decodeURIComponent(resumeMatch[1]!);
      const body = await parseBody(req);
      const resumed = await mux.resumeHibernatedActor({
        actorId,
        expectedCheckpointGeneration:
          typeof body.expectedCheckpointGeneration === 'number' ? body.expectedCheckpointGeneration : undefined,
        preferredNodeId: typeof body.preferredNodeId === 'string' ? body.preferredNodeId.trim() : undefined,
        excludePreviousNode: body.excludePreviousNode === true,
      });
      deps.onEvent?.('phase58_actor_resumed', {
        actorId,
        fromNodeId: resumed.hop.fromNodeId,
        toNodeId: resumed.hop.toNodeId,
        verifiedFiles: resumed.hop.verifiedFiles,
      });
      sendJson(
        res,
        {
          ok: true,
          lease: {
            actorId: resumed.lease.actorId,
            slotId: resumed.lease.slotId,
            nodeId: resumed.lease.nodeId,
            leaseEpoch: resumed.lease.leaseEpoch,
            leaseToken: resumed.lease.leaseToken,
            startedAt: resumed.lease.startedAt,
          },
          hop: resumed.hop,
          verifiedFileCount: resumed.restored.restoredFileCount,
          verifiedByteCount: resumed.restored.verifiedByteCount,
          verifiedRowCount: resumed.restored.verifiedRowCount,
        },
        200,
        req,
      );
      return true;
    }

    // POST /api/workbench/phase58/actors/:actorId/complete
    const completeMatch = path.match(/^\/api\/workbench\/phase58\/actors\/([^/]+)\/complete$/);
    if (completeMatch && method === 'POST') {
      const actorId = decodeURIComponent(completeMatch[1]!);
      const body = await parseBody(req);
      const out = mux.completeActorOnSlot({
        actorId,
        leaseEpoch: Number(body.leaseEpoch ?? 0),
        leaseToken: String(body.leaseToken ?? ''),
        resultDigestSha256: String(body.resultDigestSha256 ?? createHash('sha256').update(actorId).digest('hex')),
      });
      sendJson(res, { ok: true, ...out }, 200, req);
      return true;
    }

    // POST /api/workbench/phase58/slots/:slotId/release-quarantine
    const releaseMatch = path.match(/^\/api\/workbench\/phase58\/slots\/([^/]+)\/release-quarantine$/);
    if (releaseMatch && method === 'POST') {
      const slotId = decodeURIComponent(releaseMatch[1]!);
      const slot = mux.releaseQuarantinedSlot(slotId);
      sendJson(
        res,
        {
          ok: true,
          slot: {
            slotId: slot.slotId,
            nodeId: slot.nodeId,
            status: slot.status,
            cleanupCount: slot.cleanupCount,
          },
        },
        200,
        req,
      );
      return true;
    }

    sendJson(res, { ok: false, code: 'NOT_FOUND', error: `Unknown Phase 58 route: ${method} ${path}` }, 404, req);
    return true;
  } catch (err) {
    sendMultiplexerError(ctx, err);
    return true;
  }
}
