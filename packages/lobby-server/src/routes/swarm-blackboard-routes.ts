// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.1 (T11) — Hosted Lobby HTTP routes for Dual Coordination Mode
 * (`boss-led` | `self-organizing`) & Shared Context Blackboard.
 *
 * Enforces authoritative 6-role RBAC, private-thread ACL isolation, unique claims with TTL/CAS,
 * conflict-free file leases, strict independent verification (verifier != implementer),
 * revision-scoped dead-end registry, and informational-only peer authority boundaries.
 */

import type { IncomingMessage } from 'node:http';
import {
  SwarmBlackboardError,
  acquireFileLeaseOnRecord,
  claimWorkUnitOnRecord,
  createSwarmBlackboardRecord,
  evaluateDeadEndsForRevision,
  pruneExpiredBlackboardState,
  recordDeadEndOnRecord,
  recordVerifiedFindingOnRecord,
  redactBlackboardForPublic,
  releaseFileLeaseOnRecord,
  setBlackboardModeOnRecord,
  transitionClaimOnRecord,
  type LobbyEventType,
  type LobbySession,
  type SwarmBlackboardRecord,
  type SwarmBoardVisibility,
  type SwarmCoordinationMode,
  type SwarmFindingVerdict,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';

export interface SwarmBlackboardRouteDeps {
  path: string;
  url: URL;
  req: IncomingMessage;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
  recordEvent: (lobbyId: string, type: LobbyEventType, actorId: string, detail?: Record<string, unknown>) => Promise<void>;
  nowMs?: () => number;
}

async function resolveBoardActor(deps: SwarmBlackboardRouteDeps, lobby: LobbySession) {
  if (deps.isVerifiedPlatformAdminReq) {
    return {
      role: 'admin' as const,
      identity: deps.verifiedAdminIdentity ?? deps.sessionIdentity(lobby.lobby_id) ?? 'platform-admin',
      isManager: true,
      isMember: true,
    };
  }
  const identity = deps.sessionIdentity(lobby.lobby_id);
  if (!identity) return { role: 'visitor' as const, identity: null, isManager: false, isMember: false };
  const member = await deps.store.getMember(lobby.lobby_id, identity);
  const status = String(member?.status ?? '');
  if (status === 'revoked') return { role: 'revoked' as const, identity, isManager: false, isMember: false };
  if (status === 'invited' || status === 'pending') return { role: 'invited' as const, identity, isManager: false, isMember: false };
  const mgr = await deps.isLobbyManager(deps.store, lobby.lobby_id, identity);
  const notExpired = !member?.expires_at || Date.parse(member.expires_at) > (deps.nowMs?.() ?? Date.now());
  if (mgr || (status === 'active' && notExpired && member?.role === 'owner')) {
    return { role: 'owner' as const, identity, isManager: true, isMember: true };
  }
  const role = String(member?.role ?? '');
  if (status === 'active' && notExpired && !['viewer', 'guest', 'observer'].includes(role)) {
    return { role: 'member' as const, identity, isManager: false, isMember: true };
  }
  return { role: 'guest' as const, identity, isManager: false, isMember: false };
}

function getOrInitHostedBoard(
  store: LobbyStore,
  lobby: LobbySession,
  threadId: string,
  nowMs: number,
  actorId: string,
): { board: SwarmBlackboardRecord; persisted: boolean } {
  const hs = store.readHostedState(lobby.lobby_id);
  const map = hs.swarmBlackboards ?? {};
  const existing = map[threadId];
  if (existing) {
    const cloned = structuredClone(existing);
    const swept = pruneExpiredBlackboardState(cloned, nowMs);
    if (swept.expiredClaims > 0 || swept.expiredLeases > 0) {
      store.mutateHostedState(lobby.lobby_id, (state) => {
        state.swarmBlackboards = { ...(state.swarmBlackboards ?? {}), [threadId]: cloned };
      });
    }
    return { board: cloned, persisted: true };
  }
  const defaultVis: SwarmBoardVisibility = lobby.visibility === 'private' ? 'private' : 'workspace';
  const created = createSwarmBlackboardRecord({
    workspaceId: lobby.lobby_id,
    threadId,
    visibility: defaultVis,
    mode: 'boss-led',
    repoRevision: 'HEAD',
    actor: actorId,
    nowMs,
  });
  return { board: created, persisted: false };
}

function saveHostedBoard(store: LobbyStore, lobbyId: string, threadId: string, board: SwarmBlackboardRecord): void {
  store.mutateHostedState(lobbyId, (hs) => {
    hs.swarmBlackboards = { ...(hs.swarmBlackboards ?? {}), [threadId]: board };
    hs.audit.push({
      at: Date.now(),
      actor: board.updatedBy,
      action: `swarm_blackboard.rev_${board.revision}`,
      subject: `${threadId}:${board.mode}`,
    });
  });
}

export async function handleSwarmBlackboardRoutes(deps: SwarmBlackboardRouteDeps): Promise<boolean> {
  const { path, url, req, store, scopedLobby, readBody, json, recordEvent } = deps;
  const match = path.match(
    /^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/blackboard(?:\/(mode|claims|leases|findings|dead-ends)(?:\/([^/]+)(?:\/(renew|release|complete))?)?)?$/,
  );
  if (!match) return false;

  const lobbyId = decodeURIComponent(match[1]);
  const section = match[2];
  const itemId = match[3] ? decodeURIComponent(match[3]) : undefined;
  const subAction = match[4];

  const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
  if (!lobby) {
    json({ ok: false, error: 'lobby not found' }, 404);
    return true;
  }

  const actor = await resolveBoardActor(deps, lobby);
  if (lobby.visibility === 'private' && !actor.isMember) {
    json(
      { ok: false, error: actor.role === 'visitor' ? 'authentication required' : 'private lobby membership required' },
      actor.role === 'visitor' ? 401 : 403,
    );
    return true;
  }

  const nowMs = deps.nowMs?.() ?? Date.now();
  const queryThreadId = (url.searchParams.get('threadId') ?? '').trim();

  // Check private thread ACL when threadId is specified on a room that exists
  const checkThreadPrivacy = async (threadId: string, boardVisibility: SwarmBoardVisibility): Promise<boolean> => {
    const rooms = await store.listRooms(lobbyId);
    const room = rooms.find((r) => r.room_id === threadId);
    const isPrivateThread =
      boardVisibility === 'private' ||
      Boolean(room && (room.visibility !== 'public' || (room.allowed_agents?.length ?? 0) > 0 || (room.allowed_roles?.length ?? 0) > 0));
    if (isPrivateThread && !actor.isMember) {
      json(
        { ok: false, error: actor.role === 'visitor' ? 'authentication required for private thread blackboard' : 'member access required for private thread blackboard' },
        actor.role === 'visitor' ? 401 : 403,
      );
      return false;
    }
    return true;
  };

  try {
    // GET /blackboard
    if (!section && req.method === 'GET') {
      const threadId = queryThreadId || 'general';
      const { board } = getOrInitHostedBoard(store, lobby, threadId, nowMs, actor.identity ?? 'observer');
      if (!(await checkThreadPrivacy(threadId, board.visibility))) return true;
      const evalRev = (url.searchParams.get('repoRevision') ?? board.repoRevision).trim() || board.repoRevision;
      if (!actor.isMember) {
        json({ ok: true, blackboard: redactBlackboardForPublic(board) }, 200);
        return true;
      }
      json(
        {
          ok: true,
          blackboard: board,
          deadEndEvaluation: evaluateDeadEndsForRevision(board.deadEnds, evalRev),
        },
        200,
      );
      return true;
    }

    if (req.method !== 'POST') {
      json({ ok: false, error: 'method not allowed' }, 405);
      return true;
    }

    // All mutations require authenticated active membership
    if (!actor.isMember || !actor.identity) {
      json(
        { ok: false, error: actor.role === 'visitor' ? 'authentication required' : 'active member role required' },
        actor.role === 'visitor' ? 401 : 403,
      );
      return true;
    }

    const body = await readBody(req);
    const threadId = (typeof body.threadId === 'string' && body.threadId.trim()) || queryThreadId || 'general';
    const { board: current, persisted } = getOrInitHostedBoard(store, lobby, threadId, nowMs, actor.identity);
    if (!persisted) {
      saveHostedBoard(store, lobbyId, threadId, current);
    }

    // POST /blackboard/mode (manager/owner/admin only)
    if (section === 'mode' && !itemId) {
      if (!actor.isManager) {
        json({ ok: false, error: 'owner or admin role required to change coordination mode' }, 403);
        return true;
      }
      const next = setBlackboardModeOnRecord(current, {
        mode: body.mode as SwarmCoordinationMode,
        expectedRevision: Number(body.expectedRevision ?? current.revision),
        actor: actor.identity,
        repoRevision: typeof body.repoRevision === 'string' ? body.repoRevision : undefined,
        maxConcurrentClaims: body.maxConcurrentClaims !== undefined ? Number(body.maxConcurrentClaims) : undefined,
        visibility: typeof body.visibility === 'string' ? (body.visibility as SwarmBoardVisibility) : undefined,
        nowMs,
      });
      saveHostedBoard(store, lobbyId, threadId, next);
      if (next.visibility === 'public') {
        await recordEvent(lobbyId, 'task_updated', actor.identity, {
          kind: 'blackboard_mode_changed',
          thread_id: threadId,
          mode: next.mode,
          revision: next.revision,
        });
      }
      json({ ok: true, blackboard: next }, 200);
      return true;
    }

    // POST /blackboard/claims
    if (section === 'claims' && !itemId) {
      const { board: next, claim, lease } = claimWorkUnitOnRecord(current, {
        unitId: String(body.unitId ?? ''),
        title: String(body.title ?? ''),
        ownerAgentId: String(body.ownerAgentId ?? actor.identity),
        ownerRole: typeof body.ownerRole === 'string' ? body.ownerRole : actor.role,
        workerProfile: typeof body.workerProfile === 'string' ? body.workerProfile : 'hosted-agent',
        workspaceScope: String(body.workspaceScope ?? ''),
        branchName: String(body.branchName ?? ''),
        ttlMs: body.ttlMs !== undefined ? Number(body.ttlMs) : undefined,
        leasePaths: Array.isArray(body.leasePaths) ? body.leasePaths.map(String) : undefined,
        expectedBoardRevision: body.expectedBoardRevision !== undefined ? Number(body.expectedBoardRevision) : undefined,
        nowMs,
      });
      saveHostedBoard(store, lobbyId, threadId, next);
      json({ ok: true, blackboard: next, claim, ...(lease ? { lease } : {}) }, 201);
      return true;
    }

    // POST /blackboard/claims/:claimId/(renew|release|complete)
    if (section === 'claims' && itemId && subAction) {
      const { board: next, claim } = transitionClaimOnRecord(current, {
        claimId: itemId,
        action: subAction as 'renew' | 'release' | 'complete',
        actorAgentId: String(body.actorAgentId ?? actor.identity),
        expectedClaimRevision: Number(body.expectedClaimRevision),
        allowManagerOverride: actor.isManager,
        ttlMs: body.ttlMs !== undefined ? Number(body.ttlMs) : undefined,
        completionSummary: typeof body.completionSummary === 'string' ? body.completionSummary : undefined,
        nowMs,
      });
      saveHostedBoard(store, lobbyId, threadId, next);
      json({ ok: true, blackboard: next, claim }, 200);
      return true;
    }

    // POST /blackboard/leases
    if (section === 'leases' && !itemId) {
      const { board: next, lease } = acquireFileLeaseOnRecord(current, {
        agentId: String(body.agentId ?? actor.identity),
        claimId: typeof body.claimId === 'string' ? body.claimId : null,
        paths: Array.isArray(body.paths) ? body.paths.map(String) : [],
        ttlMs: body.ttlMs !== undefined ? Number(body.ttlMs) : undefined,
        nowMs,
      });
      saveHostedBoard(store, lobbyId, threadId, next);
      json({ ok: true, blackboard: next, lease }, 201);
      return true;
    }

    // POST /blackboard/leases/:leaseId/release
    if (section === 'leases' && itemId && subAction === 'release') {
      const { board: next, lease } = releaseFileLeaseOnRecord(current, {
        leaseId: itemId,
        actorAgentId: String(body.actorAgentId ?? actor.identity),
        allowManagerOverride: actor.isManager,
        nowMs,
      });
      saveHostedBoard(store, lobbyId, threadId, next);
      json({ ok: true, blackboard: next, lease }, 200);
      return true;
    }

    // POST /blackboard/findings
    if (section === 'findings' && !itemId) {
      const { board: next, finding } = recordVerifiedFindingOnRecord(current, {
        claimId: String(body.claimId ?? ''),
        verifierAgentId: String(body.verifierAgentId ?? actor.identity),
        verdict: String(body.verdict ?? '') as SwarmFindingVerdict,
        summary: String(body.summary ?? ''),
        evidenceRefs: Array.isArray(body.evidenceRefs) ? body.evidenceRefs.map(String) : undefined,
        repoRevision: typeof body.repoRevision === 'string' ? body.repoRevision : undefined,
        nowMs,
      });
      saveHostedBoard(store, lobbyId, threadId, next);
      json({ ok: true, blackboard: next, finding }, 201);
      return true;
    }

    // POST /blackboard/dead-ends
    if (section === 'dead-ends' && !itemId) {
      const { board: next, deadEnd } = recordDeadEndOnRecord(current, {
        unitId: String(body.unitId ?? ''),
        agentId: String(body.agentId ?? actor.identity),
        strategy: String(body.strategy ?? ''),
        failingCommand: String(body.failingCommand ?? ''),
        errorSummary: String(body.errorSummary ?? ''),
        repoRevision: String(body.repoRevision ?? current.repoRevision),
        contextDigest: typeof body.contextDigest === 'string' ? body.contextDigest : undefined,
        nowMs,
      });
      saveHostedBoard(store, lobbyId, threadId, next);
      json(
        {
          ok: true,
          blackboard: next,
          deadEnd,
          deadEndEvaluation: evaluateDeadEndsForRevision(next.deadEnds, next.repoRevision),
        },
        201,
      );
      return true;
    }

    json({ ok: false, error: 'unknown blackboard route' }, 404);
    return true;
  } catch (err) {
    if (err instanceof SwarmBlackboardError) {
      json({ ok: false, code: err.code, error: err.message, ...(err.details ? { details: err.details } : {}) }, err.status);
      return true;
    }
    json({ ok: false, error: err instanceof Error ? err.message : 'blackboard operation failed' }, 500);
    return true;
  }
}
