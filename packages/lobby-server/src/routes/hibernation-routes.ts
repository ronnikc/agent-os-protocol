// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 58 / Sprint 58.0.2 (`V9-15`) — Hosted Elastic Actor Hibernation & Worker-Slot Multiplexer
 * Routes (`/api/v1/agent-lobby/lobbies/:lobbyId/hibernation/*`).
 *
 * Security invariants:
 * - Enforces live 6-role RBAC via `resolveLiveLobbyActor` across SQLite WAL v3 & v4 stores:
 *   - Unauthenticated / guest -> `401 AUTH_REQUIRED`.
 *   - Revoked / invited / expired / non-member -> `403 ACCESS_REVOKED`.
 *   - Active non-manager member (`viewer`, `contributor`, `approver`) -> redacted read-only
 *     `GET /status` (`canManage: false`, zero node fingerprints, zero `leaseToken`s); ANY mutation
 *     returns `403 ROLE_FORBIDDEN`.
 *   - Owner / Admin / Manager -> full public snapshot (`canManage: true`, zero `leaseToken`s,
 *     zero host paths) + node/actor/slot lifecycle mutations, with fresh live RBAC re-check AFTER
 *     reading request body.
 * - `Cache-Control: private, no-store` on every response.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ActorHibernationError,
  WorkerSlotMultiplexer,
  WorkerSlotMultiplexerError,
  type CoordinatorNodeTransport,
  type HibernationPendingGate,
  type HibernationUnresolvedExternalAttempt,
  type LobbySession,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import { resolveLiveLobbyActor } from './project-scope.js';

export interface HostedHibernationRouteContext {
  path: string;
  req: IncomingMessage;
  res: ServerResponse;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
  multiplexersByLobby: Map<string, WorkerSlotMultiplexer>;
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
  for (const part of relPath.split('/')) {
    if (!part || part === '.' || part === '..' || part.toLowerCase() === '.git') return false;
  }
  return true;
}

function getOrCreateLobbyMultiplexer(
  map: Map<string, WorkerSlotMultiplexer>,
  lobbyId: string,
  nowMs?: () => number,
): WorkerSlotMultiplexer {
  let mux = map.get(lobbyId);
  if (mux) return mux;

  const lobbyHash = createHash('sha256').update(`${lobbyId}:${process.pid}`).digest('hex').slice(0, 16);
  const root = process.env.AGENT_OS_PHASE58_STATE_DIR?.trim()
    ? resolve(process.env.AGENT_OS_PHASE58_STATE_DIR.trim(), `lobby-${lobbyHash}`)
    : join(tmpdir(), 'agent-os-lobby-phase58', `lobby-${lobbyHash}`);

  const maxActiveSlots = Math.min(
    16,
    Math.max(1, Number.parseInt(process.env.AGENT_OS_PHASE58_MAX_SLOTS ?? '4', 10) || 4),
  );
  mux = new WorkerSlotMultiplexer({
    hibernationStoreDir: join(root, 'bundles'),
    slotRootDir: join(root, 'slots'),
    maxActiveSlots,
    nowMs,
  });
  mux.registerNode({
    nodeId: 'hosted-pool-local',
    displayName: 'Hosted Pool (Primary)',
    transport: 'local_desktop',
    peerAuthenticated: true,
    slotCount: maxActiveSlots,
  });
  map.set(lobbyId, mux);
  return mux;
}

export async function handleHostedHibernationRoutes(
  ctx: HostedHibernationRouteContext,
): Promise<boolean> {
  const match = ctx.path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/hibernation(\/.*)$/);
  if (!match) return false;

  ctx.res.setHeader('Cache-Control', 'private, no-store');

  const lobbyId = decodeURIComponent(match[1]!);
  const subPath = match[2]!;
  const method = ctx.req.method ?? 'GET';

  const lobby = ctx.scopedLobby?.lobby_id === lobbyId ? ctx.scopedLobby : await ctx.store.getLobby(lobbyId);
  if (!lobby) {
    ctx.json({ ok: false, code: 'LOBBY_NOT_FOUND', error: `Lobby "${lobbyId}" not found.` }, 404);
    return true;
  }

  const resolveActor = async () =>
    resolveLiveLobbyActor(
      {
        store: ctx.store,
        scopedLobby: await ctx.store.getLobby(lobbyId),
        isVerifiedPlatformAdminReq: ctx.isVerifiedPlatformAdminReq,
        verifiedAdminIdentity: ctx.verifiedAdminIdentity,
        sessionIdentity: ctx.sessionIdentity,
        isLobbyManager: ctx.isLobbyManager,
      },
      lobby,
    );

  const actor = await resolveActor();
  if (!actor.identity) {
    ctx.json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required for elastic hibernation routes.' }, 401);
    return true;
  }
  if (
    actor.role === 'revoked' ||
    actor.role === 'invited' ||
    actor.role === 'expired' ||
    (!actor.isMember && !actor.isManager)
  ) {
    ctx.json({ ok: false, code: 'ACCESS_REVOKED', error: 'Active lobby membership required.' }, 403);
    return true;
  }

  const mux = getOrCreateLobbyMultiplexer(ctx.multiplexersByLobby, lobbyId, ctx.nowMs);

  try {
    // GET .../hibernation/status
    if (subPath === '/status' && method === 'GET') {
      const snap = mux.getPublicSnapshot();
      if (!actor.isManager) {
        // Redacted read-only summary for active non-manager members (no fingerprints, no actor cursor details)
        ctx.json(
          {
            ok: true,
            surface: 'hosted',
            lobbyId,
            canManage: false,
            role: actor.role,
            schemaVersion: snap.schemaVersion,
            replayKind: snap.replayKind,
            capacitySharingOnly: snap.capacitySharingOnly,
            evaluatedAt: snap.evaluatedAt,
            maxActiveSlots: snap.maxActiveSlots,
            activeLeaseCount: snap.activeLeaseCount,
            peakSimultaneousLeases: snap.peakSimultaneousLeases,
            totalActors: snap.totalActors,
            runningActors: snap.runningActors,
            hibernatedActors: snap.hibernatedActors,
            queuedActors: snap.queuedActors,
            completedActors: snap.completedActors,
            actorToSlotRatio: snap.actorToSlotRatio,
            cleanupFailures: snap.cleanupFailures,
            quarantinedSlotCount: snap.quarantinedSlotCount,
            fencedLeaseCount: snap.fencedLeaseCount,
            nodeCount: snap.nodes.length,
            recentMigrationCount: snap.recentMigrations.length,
          },
          200,
        );
        return true;
      }

      ctx.json(
        {
          ok: true,
          surface: 'hosted',
          lobbyId,
          canManage: true,
          role: actor.role,
          ...snap,
        },
        200,
      );
      return true;
    }

    // All remaining endpoints are manager-only mutations
    if (method !== 'POST') {
      ctx.json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: `Method ${method} not allowed.` }, 405);
      return true;
    }
    if (!actor.isManager) {
      ctx.json(
        { ok: false, code: 'ROLE_FORBIDDEN', error: 'Only an active lobby manager/owner/admin may mutate elastic worker slots.' },
        403,
      );
      return true;
    }

    const body = await ctx.readBody(ctx.req);

    // Re-evaluate live 6-role RBAC AFTER async body read before committing any mutation
    const freshActor = await resolveActor();
    if (
      !freshActor.isManager ||
      freshActor.identity !== actor.identity ||
      freshActor.role === 'revoked' ||
      freshActor.role === 'expired'
    ) {
      ctx.json({ ok: false, code: 'ACCESS_REVOKED', error: 'Live manager authorization changed.' }, 403);
      return true;
    }

    // POST .../hibernation/nodes
    if (subPath === '/nodes') {
      const transport = String(body.transport ?? 'local_desktop') as CoordinatorNodeTransport;
      if (!VALID_TRANSPORTS.has(transport)) {
        ctx.json({ ok: false, code: 'MULTIPLEXER_INVALID_INPUT', error: `Unsupported transport "${transport}".` }, 400);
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
      ctx.json({ ok: true, ...created }, 201);
      return true;
    }

    // POST .../hibernation/nodes/:nodeId/revoke
    const revokeMatch = subPath.match(/^\/nodes\/([^/]+)\/revoke$/);
    if (revokeMatch) {
      const nodeId = decodeURIComponent(revokeMatch[1]!);
      const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'manager_revoked';
      const out = mux.revokeNode(nodeId, reason);
      ctx.json({ ok: true, nodeId, ...out }, 200);
      return true;
    }

    // POST .../hibernation/actors
    if (subPath === '/actors') {
      const rec = mux.registerActor({
        actorId: String(body.actorId ?? '').trim(),
        tenantId: lobbyId,
        projectId: String(body.projectId ?? 'default-project').trim(),
        baseRevision: String(body.baseRevision ?? 'rev-1').trim(),
        policyDigest: String(body.policyDigest ?? createHash('sha256').update('hosted-browse-only-v1').digest('hex')).trim(),
        localOnly: body.localOnly !== false,
        allowedTransports: Array.isArray(body.allowedTransports)
          ? (body.allowedTransports.map(String) as CoordinatorNodeTransport[])
          : undefined,
        allowedNodeIds: Array.isArray(body.allowedNodeIds) ? body.allowedNodeIds.map(String) : undefined,
        threadCursor: String(body.threadCursor ?? 'turn-0').trim(),
        pinnedContextDigest: String(
          body.pinnedContextDigest ?? createHash('sha256').update('hosted-ctx-v1').digest('hex'),
        ).trim(),
        requiredBudgetUsd: typeof body.requiredBudgetUsd === 'number' ? body.requiredBudgetUsd : 0,
      });
      ctx.json({ ok: true, actor: rec }, 201);
      return true;
    }

    // POST .../hibernation/actors/:actorId/start
    const startMatch = subPath.match(/^\/actors\/([^/]+)\/start$/);
    if (startMatch) {
      const actorId = decodeURIComponent(startMatch[1]!);
      const lease = mux.startActor(actorId, {
        preferredNodeId: typeof body.preferredNodeId === 'string' ? body.preferredNodeId.trim() : undefined,
      });
      ctx.json(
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
      );
      return true;
    }

    // POST .../hibernation/actors/:actorId/suspend
    const suspendMatch = subPath.match(/^\/actors\/([^/]+)\/suspend$/);
    if (suspendMatch) {
      const actorId = decodeURIComponent(suspendMatch[1]!);
      const active = mux.getActiveLease(actorId);
      if (active && Array.isArray(body.writeArtifacts)) {
        const wsRoot = resolve(active.workspaceDir);
        for (const item of body.writeArtifacts as Array<Record<string, unknown>>) {
          const relPath = typeof item?.relPath === 'string' ? item.relPath.trim() : '';
          const content = typeof item?.content === 'string' ? item.content : '';
          if (!isSafeRelativeSlotPath(relPath)) {
            ctx.json({ ok: false, code: 'HIBERNATION_UNSAFE_PATH', error: `Unsafe artifact path "${relPath}".` }, 400);
            return true;
          }
          const target = resolve(wsRoot, normalize(relPath));
          if (!target.startsWith(wsRoot + '/') && !target.startsWith(wsRoot + '\\')) {
            ctx.json({ ok: false, code: 'HIBERNATION_UNSAFE_PATH', error: 'Path escapes slot workspace.' }, 400);
            return true;
          }
          mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
          writeFileSync(target, content, 'utf8');
        }
      }
      const out = mux.suspendActorOnSlot({
        actorId,
        leaseEpoch: Number(body.leaseEpoch ?? 0),
        leaseToken: String(body.leaseToken ?? ''),
        reason: body.reason === 'waiting_gate' ? 'waiting_gate' : 'preempted',
        threadCursor: String(body.threadCursor ?? 'turn-suspended').trim(),
        pinnedContextDigest: typeof body.pinnedContextDigest === 'string' ? body.pinnedContextDigest : undefined,
        deletions: Array.isArray(body.deletions) ? body.deletions.map(String) : undefined,
        pendingGate: (body.pendingGate as HibernationPendingGate | null | undefined) ?? undefined,
        unresolvedExternalAttempts: Array.isArray(body.unresolvedExternalAttempts)
          ? (body.unresolvedExternalAttempts as HibernationUnresolvedExternalAttempt[])
          : undefined,
      });
      ctx.json(
        {
          ok: true,
          bundleId: out.bundle.bundleId,
          checkpointGeneration: out.bundle.checkpointGeneration,
          slotStatusAfter: out.slotStatusAfter,
          checkpointMs: out.checkpointMs,
        },
        200,
      );
      return true;
    }

    // POST .../hibernation/actors/:actorId/gates/:gateId/clear
    const gateClearMatch = subPath.match(/^\/actors\/([^/]+)\/gates\/([^/]+)\/clear$/);
    if (gateClearMatch) {
      const actorId = decodeURIComponent(gateClearMatch[1]!);
      const gateId = decodeURIComponent(gateClearMatch[2]!);
      const updated = mux.clearActorGate(actorId, gateId);
      ctx.json({ ok: true, actor: updated }, 200);
      return true;
    }

    // POST .../hibernation/actors/:actorId/reconcile
    const reconcileMatch = subPath.match(/^\/actors\/([^/]+)\/reconcile$/);
    if (reconcileMatch) {
      const actorId = decodeURIComponent(reconcileMatch[1]!);
      const updated = mux.reconcileActorExternalAttempts(actorId);
      ctx.json({ ok: true, actor: updated }, 200);
      return true;
    }

    // POST .../hibernation/actors/:actorId/resume
    const resumeMatch = subPath.match(/^\/actors\/([^/]+)\/resume$/);
    if (resumeMatch) {
      const actorId = decodeURIComponent(resumeMatch[1]!);
      const resumed = await mux.resumeHibernatedActor({
        actorId,
        expectedCheckpointGeneration:
          typeof body.expectedCheckpointGeneration === 'number' ? body.expectedCheckpointGeneration : undefined,
        preferredNodeId: typeof body.preferredNodeId === 'string' ? body.preferredNodeId.trim() : undefined,
        excludePreviousNode: body.excludePreviousNode === true,
      });
      ctx.json(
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
      );
      return true;
    }

    // POST .../hibernation/actors/:actorId/complete
    const completeMatch = subPath.match(/^\/actors\/([^/]+)\/complete$/);
    if (completeMatch) {
      const actorId = decodeURIComponent(completeMatch[1]!);
      const out = mux.completeActorOnSlot({
        actorId,
        leaseEpoch: Number(body.leaseEpoch ?? 0),
        leaseToken: String(body.leaseToken ?? ''),
        resultDigestSha256: String(body.resultDigestSha256 ?? createHash('sha256').update(actorId).digest('hex')),
      });
      ctx.json({ ok: true, ...out }, 200);
      return true;
    }

    // POST .../hibernation/slots/:slotId/release-quarantine
    const releaseMatch = subPath.match(/^\/slots\/([^/]+)\/release-quarantine$/);
    if (releaseMatch) {
      const slotId = decodeURIComponent(releaseMatch[1]!);
      const slot = mux.releaseQuarantinedSlot(slotId);
      ctx.json(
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
      );
      return true;
    }

    ctx.json({ ok: false, code: 'NOT_FOUND', error: `Unknown Hosted Hibernation route: ${method} ${subPath}` }, 404);
    return true;
  } catch (err) {
    if (err instanceof WorkerSlotMultiplexerError || err instanceof ActorHibernationError) {
      ctx.json({ ok: false, code: err.code, error: err.message, details: err.details ?? undefined }, err.status);
      return true;
    }
    ctx.json(
      { ok: false, code: 'PHASE58_INTERNAL_ERROR', error: err instanceof Error ? err.message : String(err) },
      500,
    );
    return true;
  }
}
