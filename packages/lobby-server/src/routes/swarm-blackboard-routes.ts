// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.1 + 45.0.5 (T11) — Hosted Lobby HTTP routes for Dual Coordination Mode
 * (`boss-led` | `self-organizing`) & Shared Context Blackboard.
 *
 * Enforces:
 * - Shared Phase 44 room/thread access resolver (`canActorAccessRoom`) before EVERY read or mutation.
 * - Immediate refusal for revoked/invited members on both reads and mutations.
 * - Server-resolved roster identity binding (claim owner, lease holder, verifier MUST resolve to
 *   authenticated roster identities owned by the caller — NEVER arbitrary client-selected IDs).
 * - Distinct authenticated maker & checker sessions (`verifierActorId !== ownerActorId` AND
 *   `verifierAgentId !== ownerAgentId`).
 * - Actual execution/claim linkage to durable `LobbyTask` records.
 * - Monotonic fencing tokens rejecting stale leases/claims with HTTP 409.
 * - Agent SRE capability gate enforcement before mutating claim dispatch.
 */

import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  SwarmBlackboardError,
  acquireFileLeaseOnRecord,
  assertFileLeaseFencingOnRecord,
  claimWorkUnitOnRecord,
  createSwarmBlackboardRecord,
  evaluateDeadEndsForRevision,
  pruneExpiredBlackboardState,
  recordDeadEndOnRecord,
  recordVerifiedFindingOnRecord,
  redactBlackboardForPublic,
  releaseFileLeaseOnRecord,
  renewFileLeaseOnRecord,
  setBlackboardModeOnRecord,
  transitionClaimOnRecord,
  type LobbyAgent,
  type LobbyEventType,
  type LobbyRoom,
  type LobbySession,
  type LobbyTask,
  type SwarmBlackboardRecord,
  type SwarmBoardVisibility,
  type SwarmCoordinationMode,
  type SwarmFindingVerdict,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import { canActorAccessRoom, type RoomAccessActor } from './room-access.js';
import { canActorAccessRoomWithProjectScope } from './project-scope.js';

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
  /** Optional server-side execution run verifier binding linkedRunId to an authoritative Hosted run/dispatch record. */
  verifyLinkedRun?: (
    lobbyId: string,
    runId: string,
    expectedTaskId: string,
  ) =>
    | Promise<{ ok: true; status: string } | { ok: false; status: number; code: string; error: string }>
    | { ok: true; status: string }
    | { ok: false; status: number; code: string; error: string };
  /** Optional Agent SRE + monotonic policy gate executed before mutating blackboard claim dispatch. */
  enforceSreGate?: (lobbyId: string, ctx: { action: string; actionKind: 'dispatch' | 'mutate' | 'read'; toolName?: string; threadId?: string; sessionRevoked?: boolean }) => { allowed: boolean; status: number; code?: string; reason: string };
  nowMs?: () => number;
}

async function verifyAuthoritativeHostedRun(
  deps: SwarmBlackboardRouteDeps,
  lobbyId: string,
  runId: string,
  expectedTaskId: string,
): Promise<{ ok: true; status: string } | { ok: false; status: number; code: string; error: string }> {
  if (deps.verifyLinkedRun) {
    return await deps.verifyLinkedRun(lobbyId, runId, expectedTaskId);
  }
  const hs = deps.store.readHostedState(lobbyId);
  const run = hs.runs.find((r) => r.id === runId && r.taskId === expectedTaskId);
  if (run) {
    return { ok: true, status: String(run.state) };
  }
  const disp = (hs.workflowDispatches ?? []).find(
    (d) => (d.hostedRunId === runId || d.dispatchId === runId) && d.taskId === expectedTaskId,
  );
  if (disp) {
    return { ok: true, status: String(disp.executionState) };
  }
  return {
    ok: false,
    status: 403,
    code: 'UNVERIFIED_LINKED_RUN_ID',
    error: `Run "${runId}" is not an authoritative server-verified execution run for task "${expectedTaskId}".`,
  };
}

function hasAuthoritativeTaskCompletionEvidence(taskRec: LobbyTask): boolean {
  if (taskRec.status !== 'completed') return false;
  const trimmedResult = typeof taskRec.result === 'string' ? taskRec.result.trim() : '';
  const hasDeliverableText = trimmedResult.length > 0 && !/^(⚠|BLOCKED:)/i.test(trimmedResult);
  const hasPrUrl = typeof taskRec.result_pr_url === 'string' && taskRec.result_pr_url.trim().length > 0;
  const hasFiles = Array.isArray(taskRec.result_files) && taskRec.result_files.length > 0;
  return hasDeliverableText || hasPrUrl || hasFiles;
}

async function resolveBoardActor(deps: SwarmBlackboardRouteDeps, lobby: LobbySession, nowMs: number): Promise<RoomAccessActor> {
  if (deps.isVerifiedPlatformAdminReq) {
    return {
      role: 'admin',
      memberRole: 'admin',
      identity: deps.verifiedAdminIdentity ?? deps.sessionIdentity(lobby.lobby_id) ?? 'platform-admin',
      isManager: true,
      isMember: true,
    };
  }
  const identity = deps.sessionIdentity(lobby.lobby_id);
  if (!identity) return { role: 'visitor', memberRole: null, identity: null, isManager: false, isMember: false };
  const member = await deps.store.getMember(lobby.lobby_id, identity);
  const status = String(member?.status ?? '');
  if (status === 'revoked') return { role: 'revoked', memberRole: member?.role ?? null, identity, isManager: false, isMember: false };
  if (status === 'invited' || status === 'pending') return { role: 'invited', memberRole: member?.role ?? null, identity, isManager: false, isMember: false };
  const isExpired = Boolean(member?.expires_at && Date.parse(member.expires_at) <= nowMs);
  if (isExpired) {
    return { role: 'expired', memberRole: member?.role ?? null, identity, isManager: false, isMember: false };
  }
  const role = String(member?.role ?? '');
  const mgr = await deps.isLobbyManager(deps.store, lobby.lobby_id, identity);
  if (mgr || (status === 'active' && role === 'owner')) {
    return { role: 'owner', memberRole: role || 'owner', identity, isManager: true, isMember: true };
  }
  if (status === 'active' && !['viewer', 'guest', 'observer'].includes(role)) {
    return { role: 'member', memberRole: role || 'member', identity, isManager: false, isMember: true };
  }
  return { role: 'guest', memberRole: role || null, identity, isManager: false, isMember: false };
}

/**
 * Resolves the authenticated caller's authoritative server-side roster identity.
 * NEVER accepts an arbitrary unregistered or another principal's agent ID from the request body.
 */
async function resolveAuthenticatedRosterAgent(
  store: LobbyStore,
  lobbyId: string,
  actor: RoomAccessActor,
  room: LobbyRoom | undefined,
  requestedAgentId?: string,
): Promise<{ ok: true; agent: LobbyAgent; actorIdentity: string } | { ok: false; status: number; code: string; error: string }> {
  if (!actor.isMember || !actor.identity) {
    return { ok: false, status: actor.role === 'visitor' ? 401 : 403, code: 'AUTH_REQUIRED', error: 'Authenticated active member required.' };
  }
  const roster = await store.roster(lobbyId);
  const trimmedReq = typeof requestedAgentId === 'string' ? requestedAgentId.trim() : '';

  let chosen: LobbyAgent | undefined;
  if (trimmedReq) {
    chosen = roster.find((a) => a.agent_id === trimmedReq);
    if (!chosen) {
      return {
        ok: false,
        status: 403,
        code: 'ROSTER_IDENTITY_UNBOUND',
        error: `Agent "${trimmedReq}" is not a registered roster identity in lobby "${lobbyId}".`,
      };
    }
    // Verify the authenticated session is authorized to operate this roster agent!
    const boundIdentity = chosen.identity_ref?.trim();
    if (boundIdentity) {
      if (boundIdentity !== actor.identity) {
        return {
          ok: false,
          status: 403,
          code: 'AGENT_IDENTITY_MISMATCH',
          error: `Roster identity "${chosen.agent_id}" is bound to another authenticated principal and cannot be assumed by "${actor.identity}".`,
        };
      }
    } else if (!actor.isManager && chosen.agent_id !== actor.identity) {
      return {
        ok: false,
        status: 403,
        code: 'AGENT_IDENTITY_MISMATCH',
        error: `Roster identity "${chosen.agent_id}" is not bound to authenticated principal "${actor.identity}".`,
      };
    }
  } else {
    const owned = roster.filter((a) => a.identity_ref === actor.identity || a.agent_id === actor.identity);
    if (owned.length === 0) {
      return {
        ok: false,
        status: 403,
        code: 'ROSTER_IDENTITY_UNBOUND',
        error: `No registered roster identity is bound to authenticated principal "${actor.identity}".`,
      };
    }
    chosen = owned[0];
  }

  // Enforce private room / scoped thread agent ACL when configured
  if (room && Array.isArray(room.allowed_agents) && room.allowed_agents.length > 0 && !actor.isManager) {
    const permitted =
      room.allowed_agents.includes(actor.identity) ||
      room.allowed_agents.includes(chosen.agent_id);
    if (!permitted) {
      return {
        ok: false,
        status: 403,
        code: 'THREAD_AGENT_FORBIDDEN',
        error: `Agent "${chosen.agent_id}" is outside thread "${room.room_id}" allowed_agents ACL.`,
      };
    }
  }

  return { ok: true, agent: chosen, actorIdentity: actor.identity };
}

function defaultHostedBoard(
  lobby: LobbySession,
  threadId: string,
  room: LobbyRoom | undefined,
  nowMs: number,
  actorId: string,
): SwarmBlackboardRecord {
  const roomIsPrivate = Boolean(
    room && (room.visibility !== 'public' || (room.allowed_agents?.length ?? 0) > 0 || (room.allowed_roles?.length ?? 0) > 0),
  );
  const defaultVis: SwarmBoardVisibility =
    lobby.visibility === 'private' || roomIsPrivate ? 'private' : 'workspace';
  return createSwarmBlackboardRecord({
    workspaceId: lobby.lobby_id,
    threadId,
    visibility: defaultVis,
    mode: 'boss-led',
    repoRevision: 'HEAD',
    actor: actorId,
    nowMs,
  });
}

function readHostedBoardReadOnly(
  store: LobbyStore,
  lobby: LobbySession,
  threadId: string,
  room: LobbyRoom | undefined,
  nowMs: number,
  actorId: string,
): SwarmBlackboardRecord {
  const hs = store.readHostedState(lobby.lobby_id);
  const existing = hs.swarmBlackboards?.[threadId];
  if (!existing) return defaultHostedBoard(lobby, threadId, room, nowMs, actorId);
  const cloned = structuredClone(existing);
  if (!Number.isInteger(cloned.nextFencingToken) || cloned.nextFencingToken < 1) {
    cloned.nextFencingToken = 1;
  }
  pruneExpiredBlackboardState(cloned, nowMs);
  return cloned;
}

/**
 * Performs an atomic read-modify-write against the LIVE hosted blackboard inside
 * `store.mutateHostedState` so concurrent mutations never clobber updates, duplicate
 * fencing tokens, or race on claims/leases.
 */
function mutateHostedBoardAtomic<T>(
  store: LobbyStore,
  lobby: LobbySession,
  threadId: string,
  room: LobbyRoom | undefined,
  nowMs: number,
  actorId: string,
  mutator: (liveBoard: SwarmBlackboardRecord) => { board: SwarmBlackboardRecord; result: T },
): { board: SwarmBlackboardRecord; result: T } {
  let out!: { board: SwarmBlackboardRecord; result: T };
  store.mutateHostedState(lobby.lobby_id, (hs) => {
    const existing = hs.swarmBlackboards?.[threadId];
    const live = existing
      ? structuredClone(existing)
      : defaultHostedBoard(lobby, threadId, room, nowMs, actorId);
    if (!Number.isInteger(live.nextFencingToken) || live.nextFencingToken < 1) {
      live.nextFencingToken = 1;
    }
    pruneExpiredBlackboardState(live, nowMs);
    out = mutator(live);
    hs.swarmBlackboards = { ...(hs.swarmBlackboards ?? {}), [threadId]: out.board };
    hs.audit.push({
      at: nowMs,
      actor: out.board.updatedBy,
      action: `swarm_blackboard.rev_${out.board.revision}`,
      subject: `${threadId}:${out.board.mode}`,
    });
  });
  return out;
}

export async function handleSwarmBlackboardRoutes(deps: SwarmBlackboardRouteDeps): Promise<boolean> {
  const { path, url, req, store, scopedLobby, readBody, json, recordEvent } = deps;
  const match = path.match(
    /^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/blackboard(?:\/(mode|claims|leases|findings|dead-ends)(?:\/([^/]+)(?:\/(renew|release|complete|fence-check))?)?)?$/,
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

  const nowMs = deps.nowMs?.() ?? Date.now();
  const actor = await resolveBoardActor(deps, lobby, nowMs);
  // Revoked, expired, or pending-invite accounts NEVER receive read or write access to any blackboard!
  if (actor.role === 'revoked' || actor.role === 'invited' || actor.role === 'expired') {
    json(
      {
        ok: false,
        code: actor.role === 'expired' ? 'MEMBERSHIP_EXPIRED' : 'MEMBERSHIP_REVOKED',
        error: actor.role === 'expired' ? 'Workspace membership has expired.' : 'Workspace membership is revoked or pending.',
      },
      403,
    );
    return true;
  }
  if (lobby.visibility === 'private' && !actor.isMember) {
    json(
      { ok: false, error: actor.role === 'visitor' ? 'authentication required' : 'private lobby membership required' },
      actor.role === 'visitor' ? 401 : 403,
    );
    return true;
  }

  const queryThreadId = (url.searchParams.get('threadId') ?? '').trim();

  // Authoritative Phase 44 + Phase 47 project/room/thread access resolver enforced BEFORE every read or mutation!
  const assertThreadAccess = async (
    threadId: string,
    boardVisibility?: SwarmBoardVisibility,
  ): Promise<{ ok: true; room: LobbyRoom | undefined } | { ok: false }> => {
    const room = await store.getRoom(lobbyId, threadId);
    const allowed = await canActorAccessRoomWithProjectScope(store, lobbyId, room, { ...actor, lobbyRole: actor.memberRole ?? null });
    if (!allowed) {
      json(
        {
          ok: false,
          code: 'THREAD_ACCESS_DENIED',
          error:
            actor.role === 'visitor'
              ? 'authentication required for private thread blackboard'
              : 'not authorized to access this thread blackboard',
        },
        actor.role === 'visitor' ? 401 : 403,
      );
      return { ok: false };
    }
    if (boardVisibility === 'private' && !actor.isMember) {
      json(
        {
          ok: false,
          code: 'THREAD_ACCESS_DENIED',
          error: actor.role === 'visitor' ? 'authentication required for private blackboard' : 'member access required for private blackboard',
        },
        actor.role === 'visitor' ? 401 : 403,
      );
      return { ok: false };
    }
    return { ok: true, room };
  };

  try {
    // GET /blackboard (strictly read-only; never mutates state on GET)
    if (!section && req.method === 'GET') {
      const threadId = queryThreadId || 'general';
      const access = await assertThreadAccess(threadId);
      if (!access.ok) return true;
      const board = readHostedBoardReadOnly(store, lobby, threadId, access.room, nowMs, actor.identity ?? 'observer');
      if (board.visibility === 'private' && !actor.isMember) {
        json({ ok: false, code: 'THREAD_ACCESS_DENIED', error: 'member access required for private blackboard' }, actor.role === 'visitor' ? 401 : 403);
        return true;
      }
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
    const access = await assertThreadAccess(threadId);
    if (!access.ok) return true;
    const room = access.room;

    // POST /blackboard/mode (manager/owner/admin only) — atomic RMW inside store.mutateHostedState
    if (section === 'mode' && !itemId) {
      if (!actor.isManager) {
        json({ ok: false, error: 'owner or admin role required to change coordination mode' }, 403);
        return true;
      }
      const { board: next } = mutateHostedBoardAtomic(store, lobby, threadId, room, nowMs, actor.identity, (live) => ({
        board: setBlackboardModeOnRecord(live, {
          mode: body.mode as SwarmCoordinationMode,
          expectedRevision: body.expectedRevision !== undefined ? Number(body.expectedRevision) : live.revision,
          actor: actor.identity!,
          repoRevision: typeof body.repoRevision === 'string' ? body.repoRevision : undefined,
          maxConcurrentClaims: body.maxConcurrentClaims !== undefined ? Number(body.maxConcurrentClaims) : undefined,
          visibility: typeof body.visibility === 'string' ? (body.visibility as SwarmBoardVisibility) : undefined,
          nowMs,
        }),
        result: null,
      }));
      if (next.visibility === 'public' && (!room || room.visibility === 'public')) {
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

    // POST /blackboard/claims — atomic RMW + authenticated server-resolved roster identity + real LobbyTask linkage
    if (section === 'claims' && !itemId) {
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate(lobbyId, {
          action: 'blackboard.claim_work_unit',
          actionKind: 'dispatch',
          threadId,
        });
        if (!gate.allowed) {
          json({ ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status);
          return true;
        }
      }

      const resolved = await resolveAuthenticatedRosterAgent(
        store,
        lobbyId,
        actor,
        room,
        typeof body.ownerAgentId === 'string' ? body.ownerAgentId : undefined,
      );
      if (!resolved.ok) {
        json({ ok: false, code: resolved.code, error: resolved.error }, resolved.status);
        return true;
      }

      // Bind claim to a genuine LobbyTask execution record (verify supplied ID or prepare authoritative task)
      let linkedTask: LobbyTask;
      const requestedTaskId = typeof body.linkedTaskId === 'string' && body.linkedTaskId.trim() ? body.linkedTaskId.trim() : null;
      if (requestedTaskId) {
        const existingTask = await store.getTask(lobbyId, requestedTaskId);
        if (!existingTask) {
          json({ ok: false, code: 'TASK_NOT_FOUND', error: `Linked task "${requestedTaskId}" does not exist in lobby "${lobbyId}".` }, 404);
          return true;
        }
        const taskThread = existingTask.room_id;
        if (taskThread && taskThread !== threadId) {
          json({ ok: false, code: 'TASK_THREAD_MISMATCH', error: `Linked task "${requestedTaskId}" belongs to thread "${taskThread}", not "${threadId}".` }, 409);
          return true;
        }
        if (['completed', 'failed', 'cancelled'].includes(existingTask.status)) {
          json({ ok: false, code: 'TASK_NOT_ACTIVE', error: `Linked task "${requestedTaskId}" is "${existingTask.status}" and cannot be claimed.` }, 409);
          return true;
        }
        if (
          ((existingTask as unknown as { proposed_budget_ccd?: number }).proposed_budget_ccd ?? 0) > 0 ||
          Boolean((existingTask.context as Record<string, unknown> | undefined)?.marketplace_engagement_id)
        ) {
          json({ ok: false, code: 'TASK_MARKETPLACE_UNCLAIMABLE', error: `Marketplace bounty task "${requestedTaskId}" cannot be claimed via peer blackboard.` }, 403);
          return true;
        }
        if (!existingTask.assigned_to || existingTask.assigned_to !== resolved.agent.agent_id) {
          json({ ok: false, code: 'TASK_ASSIGNEE_MISMATCH', error: `Linked task "${requestedTaskId}" is not assigned to "${resolved.agent.agent_id}".` }, 403);
          return true;
        }
        linkedTask = { ...existingTask, assigned_to: resolved.agent.agent_id, status: 'in_progress' };
      } else {
        const seq = await store.nextSeq(lobbyId);
        linkedTask = {
          task_id: randomUUID(),
          lobby_id: lobbyId,
          org_id: lobby.org_id,
          room_id: threadId,
          assigned_by: resolved.actorIdentity,
          assigned_to: resolved.agent.agent_id,
          assigned_at: new Date(nowMs).toISOString(),
          title: String(body.title ?? '').trim().slice(0, 200) || `Swarm unit ${String(body.unitId ?? '')}`,
          description: `Self-organizing blackboard claim for unit ${String(body.unitId ?? '')} (${String(body.branchName ?? '')})`,
          priority: 'normal',
          category: 'general',
          branch: typeof body.branchName === 'string' && body.branchName.trim() ? body.branchName.trim() : undefined,
          status: 'in_progress',
          seq,
        };
      }

      // Refuse unverified caller-supplied linkedRunId fail-closed — a claim may ONLY reference a
      // server-verified Hosted execution run belonging to linkedTask.task_id.
      const requestedRunId = typeof body.linkedRunId === 'string' && body.linkedRunId.trim() ? body.linkedRunId.trim() : null;
      let verifiedLinkedRunId: string | null = null;
      if (requestedRunId) {
        if (!requestedTaskId) {
          json(
            {
              ok: false,
              code: 'UNVERIFIED_LINKED_RUN_ID',
              error: 'Caller-supplied linkedRunId cannot be attached to a newly created task without an authoritative server run record.',
            },
            403,
          );
          return true;
        }
        const runCheck = await verifyAuthoritativeHostedRun(deps, lobbyId, requestedRunId, linkedTask.task_id);
        if (!runCheck.ok) {
          json({ ok: false, code: runCheck.code, error: runCheck.error }, runCheck.status);
          return true;
        }
        if (['failed', 'cancelled'].includes(runCheck.status)) {
          json(
            {
              ok: false,
              code: 'LINKED_RUN_NOT_ACTIVE',
              error: `Linked run "${requestedRunId}" is "${runCheck.status}" and cannot be claimed.`,
            },
            409,
          );
          return true;
        }
        verifiedLinkedRunId = requestedRunId;
      }

      // Atomic commit of the claim against LIVE hosted state (eliminates async TOCTOU / duplicate tokens!)
      const { board: next, result: claimOut } = mutateHostedBoardAtomic(
        store,
        lobby,
        threadId,
        room,
        nowMs,
        resolved.actorIdentity,
        (live) => {
          const res = claimWorkUnitOnRecord(live, {
            unitId: String(body.unitId ?? ''),
            title: String(body.title ?? ''),
            ownerAgentId: resolved.agent.agent_id,
            ownerActorId: resolved.actorIdentity,
            ownerRole: resolved.agent.agent_role || actor.memberRole || actor.role,
            workerProfile: typeof body.workerProfile === 'string' ? body.workerProfile : resolved.agent.runtime || 'hosted-agent',
            workspaceScope: String(body.workspaceScope ?? ''),
            branchName: String(body.branchName ?? ''),
            linkedTaskId: linkedTask.task_id,
            linkedRunId: verifiedLinkedRunId,
            ttlMs: body.ttlMs !== undefined ? Number(body.ttlMs) : undefined,
            leasePaths: Array.isArray(body.leasePaths) ? body.leasePaths.map(String) : undefined,
            expectedBoardRevision: body.expectedBoardRevision !== undefined ? Number(body.expectedBoardRevision) : undefined,
            nowMs,
          });
          return { board: res.board, result: { claim: res.claim, lease: res.lease } };
        },
      );

      // Persist linked task after atomic board commit; roll back claim if task write fails!
      try {
        await store.upsertTask(linkedTask);
      } catch (taskErr) {
        mutateHostedBoardAtomic(store, lobby, threadId, room, nowMs, resolved.actorIdentity, (live) => {
          const rolled = transitionClaimOnRecord(live, {
            claimId: claimOut.claim.claimId,
            action: 'release',
            actorAgentId: resolved.agent.agent_id,
            actorIdentity: resolved.actorIdentity,
            expectedClaimRevision: claimOut.claim.revision,
            expectedFencingToken: claimOut.claim.fencingToken,
            allowManagerOverride: true,
            nowMs,
          });
          return { board: rolled.board, result: null };
        });
        throw taskErr;
      }

      json({ ok: true, blackboard: next, claim: claimOut.claim, linkedTask, ...(claimOut.lease ? { lease: claimOut.lease } : {}) }, 201);
      return true;
    }

    // POST /blackboard/claims/:claimId/(renew|release|complete)
    if (section === 'claims' && itemId && subAction && ['renew', 'release', 'complete'].includes(subAction)) {
      const resolved = await resolveAuthenticatedRosterAgent(
        store,
        lobbyId,
        actor,
        room,
        typeof body.actorAgentId === 'string' ? body.actorAgentId : undefined,
      );
      if (!resolved.ok && !(subAction === 'release' && actor.isManager)) {
        json({ ok: false, code: resolved.code, error: resolved.error }, resolved.status);
        return true;
      }

      // Pre-check authoritative server-side execution completion BEFORE mutating the blackboard claim.
      // Blackboard claim summaries are coordination metadata ONLY and MUST NEVER promote an
      // in_progress/assigned/pending/failed task into "completed".
      if (subAction === 'complete') {
        const snapshot = readHostedBoardReadOnly(store, lobby, threadId, room, nowMs, actor.identity);
        const targetClaim = snapshot.claims.find((c) => c.claimId === itemId);
        if (targetClaim) {
          if (!targetClaim.linkedTaskId) {
            json({ ok: false, code: 'CLAIM_EXECUTION_LINK_REQUIRED', error: 'Claim has no linked execution task record and cannot be completed.' }, 409);
            return true;
          }
          const taskRec = await store.getTask(lobbyId, targetClaim.linkedTaskId);
          if (!taskRec) {
            json({ ok: false, code: 'CLAIM_EXECUTION_LINK_REQUIRED', error: `Linked task "${targetClaim.linkedTaskId}" is missing.` }, 409);
            return true;
          }
          if (body.executionStatus === 'failed' || !hasAuthoritativeTaskCompletionEvidence(taskRec)) {
            json(
              {
                ok: false,
                code: 'CLAIM_EXECUTION_INCOMPLETE',
                error: `Linked execution task "${taskRec.task_id}" is "${taskRec.status}" without verified completed execution output; blackboard claims cannot complete an unfinished task.`,
              },
              409,
            );
            return true;
          }
          if (targetClaim.linkedRunId) {
            const runCheck = await verifyAuthoritativeHostedRun(deps, lobbyId, targetClaim.linkedRunId, taskRec.task_id);
            if (!runCheck.ok || runCheck.status !== 'succeeded') {
              json(
                {
                  ok: false,
                  code: 'CLAIM_EXECUTION_INCOMPLETE',
                  error: `Linked execution run "${targetClaim.linkedRunId}" has not reached terminal succeeded state (${runCheck.ok ? runCheck.status : runCheck.code}).`,
                },
                409,
              );
              return true;
            }
          }
        }
      }

      const actorAgentId = resolved.ok ? resolved.agent.agent_id : actor.identity;
      const { board: next, result: claim } = mutateHostedBoardAtomic(store, lobby, threadId, room, nowMs, actor.identity, (live) => {
        const out = transitionClaimOnRecord(live, {
          claimId: itemId,
          action: subAction as 'renew' | 'release' | 'complete',
          actorAgentId,
          actorIdentity: actor.identity!,
          expectedClaimRevision: Number(body.expectedClaimRevision),
          expectedFencingToken: body.expectedFencingToken !== undefined ? Number(body.expectedFencingToken) : undefined,
          allowManagerOverride: actor.isManager,
          ttlMs: body.ttlMs !== undefined ? Number(body.ttlMs) : undefined,
          completionSummary: typeof body.completionSummary === 'string' ? body.completionSummary : undefined,
          nowMs,
        });
        return { board: out.board, result: out.claim };
      });

      if (subAction === 'release' && claim.linkedTaskId) {
        const taskRec = await store.getTask(lobbyId, claim.linkedTaskId);
        if (taskRec && taskRec.status === 'in_progress') {
          await store.upsertTask({ ...taskRec, status: 'assigned' });
        }
      }

      json({ ok: true, blackboard: next, claim }, 200);
      return true;
    }

    // POST /blackboard/leases
    if (section === 'leases' && !itemId) {
      const resolved = await resolveAuthenticatedRosterAgent(
        store,
        lobbyId,
        actor,
        room,
        typeof body.agentId === 'string' ? body.agentId : undefined,
      );
      if (!resolved.ok) {
        json({ ok: false, code: resolved.code, error: resolved.error }, resolved.status);
        return true;
      }
      const { board: next, result: lease } = mutateHostedBoardAtomic(store, lobby, threadId, room, nowMs, resolved.actorIdentity, (live) => {
        const out = acquireFileLeaseOnRecord(live, {
          agentId: resolved.agent.agent_id,
          holderActorId: resolved.actorIdentity,
          claimId: typeof body.claimId === 'string' ? body.claimId : null,
          paths: Array.isArray(body.paths) ? body.paths.map(String) : [],
          ttlMs: body.ttlMs !== undefined ? Number(body.ttlMs) : undefined,
          nowMs,
        });
        return { board: out.board, result: out.lease };
      });
      json({ ok: true, blackboard: next, lease }, 201);
      return true;
    }

    // POST /blackboard/leases/:leaseId/(renew|release|fence-check)
    if (section === 'leases' && itemId && subAction) {
      const resolved = await resolveAuthenticatedRosterAgent(
        store,
        lobbyId,
        actor,
        room,
        typeof body.actorAgentId === 'string' ? body.actorAgentId : undefined,
      );
      if (!resolved.ok && !(subAction === 'release' && actor.isManager)) {
        json({ ok: false, code: resolved.code, error: resolved.error }, resolved.status);
        return true;
      }
      const actorAgentId = resolved.ok ? resolved.agent.agent_id : actor.identity;

      if (subAction === 'fence-check') {
        const live = readHostedBoardReadOnly(store, lobby, threadId, room, nowMs, actor.identity);
        const verifiedLease = assertFileLeaseFencingOnRecord(live, {
          leaseId: itemId,
          actorAgentId,
          actorIdentity: actor.identity,
          expectedFencingToken: Number(body.expectedFencingToken),
          path: String(body.path ?? ''),
          nowMs,
        });
        json({ ok: true, fenced: true, lease: verifiedLease }, 200);
        return true;
      }

      if (subAction === 'renew') {
        const { board: next, result: lease } = mutateHostedBoardAtomic(store, lobby, threadId, room, nowMs, actor.identity, (live) => {
          const out = renewFileLeaseOnRecord(live, {
            leaseId: itemId,
            actorAgentId,
            actorIdentity: actor.identity!,
            expectedFencingToken: Number(body.expectedFencingToken),
            ttlMs: body.ttlMs !== undefined ? Number(body.ttlMs) : undefined,
            nowMs,
          });
          return { board: out.board, result: out.lease };
        });
        json({ ok: true, blackboard: next, lease }, 200);
        return true;
      }

      if (subAction === 'release') {
        const { board: next, result: lease } = mutateHostedBoardAtomic(store, lobby, threadId, room, nowMs, actor.identity, (live) => {
          const out = releaseFileLeaseOnRecord(live, {
            leaseId: itemId,
            actorAgentId,
            actorIdentity: actor.identity!,
            expectedFencingToken: body.expectedFencingToken !== undefined ? Number(body.expectedFencingToken) : undefined,
            allowManagerOverride: actor.isManager,
            nowMs,
          });
          return { board: out.board, result: out.lease };
        });
        json({ ok: true, blackboard: next, lease }, 200);
        return true;
      }
    }

    // POST /blackboard/findings — requires distinct authenticated checker session + server-resolved roster identity
    if (section === 'findings' && !itemId) {
      const resolved = await resolveAuthenticatedRosterAgent(
        store,
        lobbyId,
        actor,
        room,
        typeof body.verifierAgentId === 'string' ? body.verifierAgentId : undefined,
      );
      if (!resolved.ok) {
        json({ ok: false, code: resolved.code, error: resolved.error }, resolved.status);
        return true;
      }
      const claimId = String(body.claimId ?? '');
      const snapshot = readHostedBoardReadOnly(store, lobby, threadId, room, nowMs, resolved.actorIdentity);
      const claimRec = snapshot.claims.find((c) => c.claimId === claimId);
      if (claimRec && claimRec.linkedTaskId) {
        const linkedTask = await store.getTask(lobbyId, claimRec.linkedTaskId);
        if (!linkedTask) {
          json({ ok: false, code: 'CLAIM_EXECUTION_LINK_REQUIRED', error: `Linked execution task "${claimRec.linkedTaskId}" no longer exists.` }, 409);
          return true;
        }
      }
      const { board: next, result: finding } = mutateHostedBoardAtomic(store, lobby, threadId, room, nowMs, resolved.actorIdentity, (live) => {
        const out = recordVerifiedFindingOnRecord(live, {
          claimId,
          verifierAgentId: resolved.agent.agent_id,
          verifierActorId: resolved.actorIdentity,
          verdict: String(body.verdict ?? '') as SwarmFindingVerdict,
          summary: String(body.summary ?? ''),
          evidenceRefs: Array.isArray(body.evidenceRefs) ? body.evidenceRefs.map(String) : undefined,
          repoRevision: typeof body.repoRevision === 'string' ? body.repoRevision : undefined,
          nowMs,
        });
        return { board: out.board, result: out.finding };
      });
      json({ ok: true, blackboard: next, finding }, 201);
      return true;
    }

    // POST /blackboard/dead-ends
    if (section === 'dead-ends' && !itemId) {
      const resolved = await resolveAuthenticatedRosterAgent(
        store,
        lobbyId,
        actor,
        room,
        typeof body.agentId === 'string' ? body.agentId : undefined,
      );
      if (!resolved.ok) {
        json({ ok: false, code: resolved.code, error: resolved.error }, resolved.status);
        return true;
      }
      const { board: next, result: deadEnd } = mutateHostedBoardAtomic(store, lobby, threadId, room, nowMs, resolved.actorIdentity, (live) => {
        const out = recordDeadEndOnRecord(live, {
          unitId: String(body.unitId ?? ''),
          agentId: resolved.agent.agent_id,
          strategy: String(body.strategy ?? ''),
          failingCommand: String(body.failingCommand ?? ''),
          errorSummary: String(body.errorSummary ?? ''),
          repoRevision: String(body.repoRevision ?? live.repoRevision),
          contextDigest: typeof body.contextDigest === 'string' ? body.contextDigest : undefined,
          nowMs,
        });
        return { board: out.board, result: out.deadEnd };
      });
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
