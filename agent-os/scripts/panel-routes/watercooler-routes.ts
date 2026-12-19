// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel Watercooler routes (Sprint 37.4.0 / AO-37D).
 *
 *   GET  /api/watercooler/context                                 → { mode, lobbyId, memberId }
 *   GET  /api/v1/agent-lobby/lobbies/:id/watercooler              → R-23 page / top-K recall
 *   POST /api/v1/agent-lobby/lobbies/:id/watercooler              → { roomId, summary, tags[] }
 *   GET  /api/v1/agent-lobby/lobbies/:id/watercooler/rooms        → R-23 page of readable rooms
 *   POST /api/v1/agent-lobby/lobbies/:id/watercooler/members      → Local Mode agent grants
 *
 * - Every route enforces the loopback Host/Origin guard and is refused on hosted surfaces
 *   (`403 WATERCOOLER_HOSTED_DENIED`) before any body is read or any state is touched.
 * - Malformed JSON → `400 WATERCOOLER_INVALID_JSON`; oversize → `413 WATERCOOLER_BODY_TOO_LARGE`;
 *   unknown fields / query parameters / invalid values → `400 WATERCOOLER_INVALID_REQUEST`.
 * - Identity is resolved server-side and never read from the query or body: in Local Mode the
 *   actor is the loopback operator; registered local agents are members only through explicit
 *   operator grants on real rooms of the local lobby (room ACLs honoured).
 * - Swarm Mode (Panel started with `--lobby` / `AGENT_OS_LOBBY_URL`): the lobby routes are
 *   proxied to the remote lobby server, which authenticates a Bearer session and resolves
 *   membership from its member table. The local bus is never consulted.
 *   Credential precedence (one rule for every proxied Watercooler call):
 *     1. a `Authorization: Bearer …` header the CALLER sent is forwarded unchanged (an explicit,
 *        more specific identity, e.g. a wallet signed in inside the browser);
 *     2. otherwise the Panel's OWN lobby session is used — the wallet-linked Panel credential for
 *        that lobby, else `AGENT_OS_LOBBY_SESSION_TOKEN` (only for `AGENT_OS_LOBBY_ID` when set);
 *     3. otherwise nothing is sent and the lobby answers 401.
 *   The two are never combined, and the Panel's token is only sent to an https (or loopback)
 *   lobby (`409 WATERCOOLER_LOBBY_INSECURE_URL` otherwise). The browser never holds it.
 * - `GET /api/watercooler/agent-recall` (Local Mode): agent-scoped top-K recall for an agent's
 *   current turn (Lobby MCP `watercooler_recall`). The agent authenticates with the per-agent
 *   token the Panel derived for it (`Authorization: Bearer` + `X-Agent-OS-Agent-Id`); results come
 *   only from rooms that agent is granted AND admitted to by the room ACL. Legacy per-agent relays
 *   (`AGENT_OS_MULTIPLEX_AGENTS=0`) add `X-Agent-OS-Lobby-Agent-Id` (their lobby-assigned member id);
 *   the Panel honours it only for a member bound to that agent's running relay process.
 */

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { DEFAULT_ROOM_ID, type ExecutionSurface } from '@agent-os-protocol/protocol-core';
import {
  WATERCOOLER_ACL_ISOLATED_CODE,
  WATERCOOLER_INVALID_REQUEST_CODE,
  WatercoolerBus,
  WatercoolerError,
  parseWatercoolerInt,
  type WatercoolerAclQuery,
  type WatercoolerBusOptions,
} from '@agent-os/lobby-server';
import {
  buildWatercoolerTurnContext,
  clampWatercoolerTurnBudget,
  createBusWatercoolerTurnSource,
  watercoolerTurnBudgetFromEnv,
  type WatercoolerTurnBudget,
} from '../../../packages/relay/src/watercooler-turn-context.js';
import { isKeySafeBaseUrl } from './feast-topology.js';
import type { PanelRouteContext } from './types.js';

export const WATERCOOLER_HOSTED_DENIED_CODE = 'WATERCOOLER_HOSTED_DENIED' as const;
export const WATERCOOLER_LOOPBACK_REQUIRED_CODE = 'WATERCOOLER_LOOPBACK_REQUIRED' as const;
export const WATERCOOLER_INVALID_JSON_CODE = 'WATERCOOLER_INVALID_JSON' as const;
export const WATERCOOLER_BODY_TOO_LARGE_CODE = 'WATERCOOLER_BODY_TOO_LARGE' as const;
export const WATERCOOLER_LOBBY_NOT_FOUND_CODE = 'WATERCOOLER_LOBBY_NOT_FOUND' as const;
export const WATERCOOLER_ROOM_NOT_FOUND_CODE = 'WATERCOOLER_ROOM_NOT_FOUND' as const;
export const WATERCOOLER_MEMBER_NOT_FOUND_CODE = 'WATERCOOLER_MEMBER_NOT_FOUND' as const;
export const WATERCOOLER_REMOTE_MEMBERSHIP_CODE = 'WATERCOOLER_REMOTE_MEMBERSHIP' as const;
export const WATERCOOLER_LOBBY_UNREACHABLE_CODE = 'WATERCOOLER_LOBBY_UNREACHABLE' as const;
export const WATERCOOLER_ROUTE_NOT_FOUND_CODE = 'WATERCOOLER_ROUTE_NOT_FOUND' as const;
export const WATERCOOLER_LOBBY_INSECURE_URL_CODE = 'WATERCOOLER_LOBBY_INSECURE_URL' as const;
export const WATERCOOLER_AGENT_AUTH_REQUIRED_CODE = 'WATERCOOLER_AGENT_AUTH_REQUIRED' as const;
export const WATERCOOLER_AGENT_RECALL_PATH = '/api/watercooler/agent-recall' as const;
/** A legacy agent asked to recall as a lobby member the Panel cannot bind to its running process. */
export const WATERCOOLER_AGENT_BINDING_DENIED_CODE = 'WATERCOOLER_AGENT_BINDING_DENIED' as const;

export const WATERCOOLER_LOCAL_OPERATOR_ID = 'local-operator' as const;

export interface LocalWatercoolerRoom {
  roomId: string;
  name: string;
  allowedAgents?: readonly string[];
  allowedRoles?: readonly string[];
}

export interface LocalWatercoolerAgent {
  agentId: string;
  agentRole?: string;
}

/** Local Mode wiring: the persisted bus plus read access to the real local lobby. */
export interface LocalWatercoolerRuntime {
  bus: WatercoolerBus;
  lobbyId: string;
  operatorId: string;
  /** Real rooms of the local lobby (`general` is always added). */
  listRooms: () => Promise<LocalWatercoolerRoom[]>;
  /** A registered local agent, or undefined. */
  getAgent: (agentId: string) => Promise<LocalWatercoolerAgent | undefined>;
}

export interface WatercoolerProxyResponse {
  status: number;
  body: unknown;
}

export type WatercoolerProxyFn = (input: {
  lobbyUrl: string;
  path: string;
  method: 'GET' | 'POST';
  body?: string;
  headers: Record<string, string>;
}) => Promise<WatercoolerProxyResponse>;

export interface WatercoolerRouteDeps {
  getSurface?: () => ExecutionSurface;
  /** Non-empty when the Panel is connected to a remote lobby (Swarm Mode). */
  getRemoteLobbyUrl: () => string;
  /** Remote lobby id for `/api/watercooler/context` in Swarm Mode. */
  getRemoteLobbyId?: () => Promise<string | null>;
  local: LocalWatercoolerRuntime;
  proxy?: WatercoolerProxyFn;
  /**
   * Swarm Mode: the Panel's own lobby session token for `lobbyId` (wallet-linked Panel credential
   * or `AGENT_OS_LOBBY_SESSION_TOKEN`). Used only when the caller sent no Bearer of its own.
   */
  getLobbySessionToken?: (lobbyId: string) => string | undefined;
  /** Local Mode agent-scoped recall (`/api/watercooler/agent-recall`). Absent → 501. */
  agentRecall?: {
    verifyAgentToken: (agentId: string, token: string) => boolean;
    budget?: () => WatercoolerTurnBudget;
    /**
     * Legacy per-agent relays (AGENT_OS_MULTIPLEX_AGENTS=0) register with a lobby-assigned member id
     * that differs from the agent principal their token was derived for. Return true only when that
     * member is bound to the principal's running agent process; without this hook such requests are
     * refused (403 WATERCOOLER_AGENT_BINDING_DENIED).
     */
    isBoundLobbyMember?: (principal: string, lobbyAgentId: string) => boolean;
  };
}

class WcHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function bad(message: string): never {
  throw new WcHttpError(400, WATERCOOLER_INVALID_REQUEST_CODE, message);
}

const LOBBY_ROUTE_RE = /^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/watercooler(?:\/(rooms|members|stream))?$/;

export function isWatercoolerPath(path: string): boolean {
  return path === '/api/watercooler/context' || path === WATERCOOLER_AGENT_RECALL_PATH || LOBBY_ROUTE_RE.test(path);
}

function roomAdmitsAgent(room: LocalWatercoolerRoom, agent: LocalWatercoolerAgent): boolean {
  const agents = room.allowedAgents ?? [];
  const roles = room.allowedRoles ?? [];
  if (agents.length === 0 && roles.length === 0) return true;
  return agents.includes(agent.agentId) || (agent.agentRole !== undefined && roles.includes(agent.agentRole));
}

async function findRoom(local: LocalWatercoolerRuntime, roomId: string): Promise<LocalWatercoolerRoom | undefined> {
  if (roomId === DEFAULT_ROOM_ID) return { roomId: DEFAULT_ROOM_ID, name: 'General' };
  return (await local.listRooms()).find((r) => r.roomId === roomId);
}

/**
 * Build the Local Mode runtime: a bus persisted next to the local lobby store whose ACL admits
 * only the local lobby and its real rooms. The operator owns every real room; registered agents
 * need an explicit operator grant AND must pass the room ACL.
 */
export function createLocalWatercoolerRuntime(input: {
  lobbyId: string;
  operatorId?: string;
  listRooms: LocalWatercoolerRuntime['listRooms'];
  getAgent: LocalWatercoolerRuntime['getAgent'];
  busOptions?: WatercoolerBusOptions;
}): LocalWatercoolerRuntime {
  const bus = new WatercoolerBus(input.busOptions ?? {});
  const runtime: LocalWatercoolerRuntime = {
    bus,
    lobbyId: input.lobbyId,
    operatorId: input.operatorId ?? WATERCOOLER_LOCAL_OPERATOR_ID,
    listRooms: input.listRooms,
    getAgent: input.getAgent,
  };
  bus.setAclResolver(async (q: WatercoolerAclQuery): Promise<boolean> => {
    if (q.lobbyId !== runtime.lobbyId) return false;
    const room = await findRoom(runtime, q.roomId);
    if (!room) return false;
    if (q.memberId === runtime.operatorId) return true;
    const agent = await runtime.getAgent(q.memberId);
    if (!agent) return false;
    if (!bus.hasExplicitMembership(q.lobbyId, q.roomId, q.memberId)) return false;
    return roomAdmitsAgent(room, agent);
  });
  return runtime;
}

async function readStrictBody(ctx: PanelRouteContext, allowed: readonly string[]): Promise<Record<string, unknown>> {
  const body = (await ctx.parseBody(ctx.req)) as unknown;
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('Request body must be a JSON object.');
  const rec = body as Record<string, unknown>;
  if (rec.__invalid_json === true || rec.__read_error === true) {
    throw new WcHttpError(400, WATERCOOLER_INVALID_JSON_CODE, 'Request body is not valid JSON.');
  }
  if (rec.__body_too_large === true) throw new WcHttpError(413, WATERCOOLER_BODY_TOO_LARGE_CODE, 'Request body is too large.');
  const unknown = Object.keys(rec).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) bad(`Unknown field(s): ${unknown.slice(0, 5).join(', ')}.`);
  return rec;
}

function assertQueryKeys(url: URL, allowed: readonly string[]): void {
  const unknown = [...new Set(url.searchParams.keys())].filter((k) => !allowed.includes(k));
  if (unknown.length > 0) bad(`Unknown query parameter(s): ${unknown.slice(0, 5).join(', ')}. Identity is never taken from the query.`);
}

function normalizeLobbyHttpUrl(lobbyUrl: string): string {
  return lobbyUrl.replace(/^ws(s)?:\/\//i, (_m, ssl) => (ssl ? 'https://' : 'http://'));
}

/** Default Swarm proxy: preserves the remote status code and JSON body (1 MiB cap, 10 s timeout). */
export const defaultWatercoolerProxy: WatercoolerProxyFn = ({ lobbyUrl, path, method, body, headers }) =>
  new Promise((resolveProxy) => {
    let target: URL;
    try {
      target = new URL(path, normalizeLobbyHttpUrl(lobbyUrl));
    } catch {
      resolveProxy({ status: 502, body: { ok: false, code: WATERCOOLER_LOBBY_UNREACHABLE_CODE, error: 'Remote lobby URL is invalid.' } });
      return;
    }
    const reqFn = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const out = reqFn(
      target,
      {
        method,
        timeout: 10_000,
        headers: {
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > 1_048_576) {
            res.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            resolveProxy({ status: 502, body: { ok: false, code: WATERCOOLER_LOBBY_UNREACHABLE_CODE, error: 'Remote lobby returned a non-JSON response.' } });
            return;
          }
          resolveProxy({ status: res.statusCode ?? 502, body: parsed });
        });
        res.on('error', () =>
          resolveProxy({ status: 502, body: { ok: false, code: WATERCOOLER_LOBBY_UNREACHABLE_CODE, error: 'Remote lobby response failed.' } }),
        );
      },
    );
    out.on('timeout', () => out.destroy(new Error('timeout')));
    out.on('error', () =>
      resolveProxy({ status: 502, body: { ok: false, code: WATERCOOLER_LOBBY_UNREACHABLE_CODE, error: 'Remote lobby is unreachable.' } }),
    );
    if (body !== undefined) out.write(body);
    out.end();
  });

/** Credential precedence for proxied calls — see the module header. */
function forwardHeaders(ctx: PanelRouteContext, deps: WatercoolerRouteDeps, lobbyUrl: string, lobbyId: string): Record<string, string> {
  const auth = ctx.req.headers.authorization;
  if (typeof auth === 'string' && /^Bearer \S{1,8192}$/.test(auth)) return { Authorization: auth };
  const token = deps.getLobbySessionToken?.(lobbyId)?.trim();
  if (!token) return {};
  if (!isKeySafeBaseUrl(normalizeLobbyHttpUrl(lobbyUrl))) {
    throw new WcHttpError(
      409,
      WATERCOOLER_LOBBY_INSECURE_URL_CODE,
      'The Panel only sends its lobby session to an https (or loopback) lobby URL.',
    );
  }
  return { Authorization: `Bearer ${token}` };
}

function readAgentCredential(ctx: PanelRouteContext): { agentId: string; token: string; lobbyAgentId?: string } | null {
  const auth = ctx.req.headers.authorization;
  const token = typeof auth === 'string' ? /^Bearer (\S{1,512})$/.exec(auth)?.[1] : undefined;
  const rawId = ctx.req.headers['x-agent-os-agent-id'];
  const agentId = typeof rawId === 'string' ? rawId.trim() : '';
  if (!token || !agentId || agentId.length > 256) return null;
  const rawMember = ctx.req.headers['x-agent-os-lobby-agent-id'];
  if (rawMember === undefined) return { agentId, token };
  const lobbyAgentId = typeof rawMember === 'string' ? rawMember.trim() : '';
  if (!lobbyAgentId || lobbyAgentId.length > 256) return null;
  return { agentId, token, lobbyAgentId };
}

async function handleAgentRecall(ctx: PanelRouteContext, deps: WatercoolerRouteDeps, remote: string): Promise<void> {
  const { url, method, req, res, sendJson } = ctx;
  if (method !== 'GET') throw new WcHttpError(405, WATERCOOLER_ROUTE_NOT_FOUND_CODE, 'Method not allowed.');
  assertQueryKeys(url, ['query', 'maxTokens', 'topK']);
  if (remote) {
    throw new WcHttpError(
      409,
      WATERCOOLER_REMOTE_MEMBERSHIP_CODE,
      'In Swarm Mode agents recall Watercooler beacons from the lobby with their own session token.',
    );
  }
  if (!deps.agentRecall) throw new WcHttpError(501, WATERCOOLER_ROUTE_NOT_FOUND_CODE, 'Agent-scoped recall is not enabled on this Panel.');
  const cred = readAgentCredential(ctx);
  if (!cred || !deps.agentRecall.verifyAgentToken(cred.agentId, cred.token)) {
    throw new WcHttpError(401, WATERCOOLER_AGENT_AUTH_REQUIRED_CODE, 'A valid per-agent Watercooler token is required.');
  }
  // Recall as the principal itself (multiplexed agents) or, for a legacy per-agent relay, as the
  // lobby member the Panel confirms is bound to that principal's running process.
  let memberId = cred.agentId;
  if (cred.lobbyAgentId !== undefined && cred.lobbyAgentId !== cred.agentId) {
    if (!deps.agentRecall.isBoundLobbyMember?.(cred.agentId, cred.lobbyAgentId)) {
      throw new WcHttpError(403, WATERCOOLER_AGENT_BINDING_DENIED_CODE, 'That lobby member is not bound to this agent.');
    }
    memberId = cred.lobbyAgentId;
  }
  const query = (url.searchParams.get('query') ?? '').trim();
  if (!query || query.length > 280) bad('query (the turn task text, 1..280 chars) is required.');
  const maxTokens = parseWatercoolerInt(url.searchParams.get('maxTokens') ?? undefined, 'maxTokens', { min: 0, max: 400, fallback: 400, clampMax: true });
  const topK = parseWatercoolerInt(url.searchParams.get('topK') ?? undefined, 'topK', { min: 1, max: 10, fallback: 10, clampMax: true });
  const budget = clampWatercoolerTurnBudget(deps.agentRecall.budget?.() ?? watercoolerTurnBudgetFromEnv(), { maxTokens, topK });
  const { local } = deps;
  const result = await buildWatercoolerTurnContext({
    source: createBusWatercoolerTurnSource({
      bus: local.bus,
      lobbyId: local.lobbyId,
      memberId,
      listRoomIds: async () => (await local.listRooms()).map((r) => r.roomId),
    }),
    taskText: query,
    budget,
  });
  res.setHeader?.('Cache-Control', 'no-store');
  sendJson(
    res,
    {
      ok: true,
      lobbyId: local.lobbyId,
      agentId: memberId,
      block: result.block,
      beacons: result.beacons.map((b) => ({ beaconId: b.beaconId, roomId: b.roomId, authorId: b.authorId, summary: b.summary, tags: [...b.tags], createdAt: b.createdAt })),
      usedTokens: result.usedTokens,
      rooms: result.rooms,
      maxTokens: result.budget.maxTokens,
      topK: result.budget.topK,
    },
    200,
    req,
  );
}

async function handleSwarm(ctx: PanelRouteContext, deps: WatercoolerRouteDeps, lobbyUrl: string, lobbyId: string, sub: string | undefined): Promise<void> {
  const { url, method, req, res, sendJson } = ctx;
  if (sub === 'members') {
    throw new WcHttpError(
      409,
      WATERCOOLER_REMOTE_MEMBERSHIP_CODE,
      'In Swarm Mode Watercooler membership is the remote lobby member table; manage members on the lobby.',
    );
  }
  if (sub === 'stream') throw new WcHttpError(404, WATERCOOLER_ROUTE_NOT_FOUND_CODE, 'Live streams connect to the lobby directly.');
  const remotePath = `/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/watercooler${sub ? `/${sub}` : ''}`;
  let body: string | undefined;
  if (method === 'POST') {
    const rec = await readStrictBody(ctx, ['roomId', 'summary', 'tags']);
    body = JSON.stringify(rec);
  } else {
    assertQueryKeys(url, sub === 'rooms' ? ['page', 'page_size'] : ['roomId', 'query', 'page', 'page_size', 'limit', 'maxTokens']);
  }
  const proxy = deps.proxy ?? defaultWatercoolerProxy;
  const result = await proxy({
    lobbyUrl,
    path: `${remotePath}${url.search}`,
    method: method as 'GET' | 'POST',
    ...(body !== undefined ? { body } : {}),
    headers: forwardHeaders(ctx, deps, lobbyUrl, lobbyId),
  });
  res.setHeader?.('Cache-Control', 'no-store');
  sendJson(res, result.body, result.status, req);
}

async function handleLocal(ctx: PanelRouteContext, deps: WatercoolerRouteDeps, lobbyId: string, sub: string | undefined): Promise<void> {
  const { url, method, req, res, sendJson } = ctx;
  const { local } = deps;
  const { bus } = local;
  if (lobbyId !== local.lobbyId) {
    throw new WcHttpError(404, WATERCOOLER_LOBBY_NOT_FOUND_CODE, 'Unknown lobby. Use the lobby id from /api/watercooler/context.');
  }
  const actor = local.operatorId;

  if (sub === 'rooms') {
    if (method !== 'GET') throw new WcHttpError(405, WATERCOOLER_ROUTE_NOT_FOUND_CODE, 'Method not allowed.');
    assertQueryKeys(url, ['page', 'page_size']);
    const page = parseWatercoolerInt(url.searchParams.get('page') ?? undefined, 'page', { min: 1, max: 1_000_000, fallback: 1 });
    const pageSize = parseWatercoolerInt(url.searchParams.get('page_size') ?? undefined, 'page_size', { min: 1, max: 200, fallback: 50 });
    const rooms: Array<{ roomId: string; name: string; canPublish: boolean }> = [];
    const all = [{ roomId: DEFAULT_ROOM_ID, name: 'General' } as LocalWatercoolerRoom, ...(await local.listRooms()).filter((r) => r.roomId !== DEFAULT_ROOM_ID)];
    for (const r of all) {
      if (await bus.authorize({ lobbyId, roomId: r.roomId, memberId: actor, action: 'read' })) {
        rooms.push({ roomId: r.roomId, name: r.name, canPublish: await bus.authorize({ lobbyId, roomId: r.roomId, memberId: actor, action: 'publish' }) });
      }
    }
    const start = (page - 1) * pageSize;
    sendJson(res, { ok: true, data: rooms.slice(start, start + pageSize), total: rooms.length, page, page_size: pageSize, memberId: actor }, 200, req);
    return;
  }

  if (sub === 'members') {
    if (method !== 'POST') throw new WcHttpError(405, WATERCOOLER_ROUTE_NOT_FOUND_CODE, 'Method not allowed.');
    assertQueryKeys(url, []);
    const b = await readStrictBody(ctx, ['roomId', 'memberId', 'action']);
    if (typeof b.memberId !== 'string' || !b.memberId.trim()) bad('memberId (a registered local agent id) is required.');
    const memberId = b.memberId.trim();
    const action = b.action;
    if (action !== 'grant' && action !== 'revoke' && action !== 'revoke-all') bad('action must be "grant", "revoke" or "revoke-all".');
    if (memberId === local.operatorId) bad('The local operator owns every local room and cannot be granted or revoked.');
    if (action === 'revoke-all') {
      if (b.roomId !== undefined) bad('roomId is not allowed with "revoke-all".');
      bus.revokeMemberFromLobby(lobbyId, memberId, 'revoked by local operator');
      sendJson(res, { ok: true, lobbyId, memberId, action, rooms: [] }, 200, req);
      return;
    }
    if (typeof b.roomId !== 'string' || !b.roomId.trim()) bad('roomId is required.');
    const roomId = b.roomId.trim();
    // ACL / existence checks BEFORE any state changes (no phantom rooms, no unknown members).
    const room = await findRoom(local, roomId);
    if (!room) throw new WcHttpError(404, WATERCOOLER_ROOM_NOT_FOUND_CODE, `Room '${roomId}' does not exist in the local lobby.`);
    if (action === 'grant') {
      const agent = await local.getAgent(memberId);
      if (!agent) throw new WcHttpError(404, WATERCOOLER_MEMBER_NOT_FOUND_CODE, 'Only registered local agents can be granted Watercooler access.');
      if (!roomAdmitsAgent(room, agent)) {
        throw new WcHttpError(403, WATERCOOLER_ACL_ISOLATED_CODE, `Room '${roomId}' ACL does not admit this agent.`);
      }
      bus.grantMembership(lobbyId, roomId, memberId);
    } else {
      bus.revokeMembership(lobbyId, roomId, memberId, 'revoked by local operator');
    }
    const member = await bus.authorize({ lobbyId, roomId, memberId, action: 'read' });
    sendJson(res, { ok: true, lobbyId, roomId, memberId, action, member }, 200, req);
    return;
  }

  if (sub === 'stream') throw new WcHttpError(404, WATERCOOLER_ROUTE_NOT_FOUND_CODE, 'Live streams are served by the lobby server.');

  if (method === 'GET') {
    assertQueryKeys(url, ['roomId', 'query', 'page', 'page_size', 'limit', 'maxTokens']);
    const roomId = url.searchParams.get('roomId') ?? DEFAULT_ROOM_ID;
    const query = url.searchParams.get('query');
    if (query !== null && query.trim()) {
      const recalled = await bus.recallBeacons({
        lobbyId,
        roomId,
        memberId: actor,
        query,
        limit: url.searchParams.get('limit') ?? url.searchParams.get('page_size') ?? undefined,
        maxTokens: url.searchParams.get('maxTokens') ?? undefined,
      });
      sendJson(
        res,
        { ok: true, data: recalled.data, total: recalled.total, page: 1, page_size: recalled.limit, usedTokens: recalled.usedTokens, maxTokens: recalled.maxTokens },
        200,
        req,
      );
      return;
    }
    const listed = await bus.listBeacons({
      lobbyId,
      roomId,
      memberId: actor,
      page: url.searchParams.get('page') ?? undefined,
      pageSize: url.searchParams.get('page_size') ?? undefined,
    });
    sendJson(res, { ok: true, ...listed }, 200, req);
    return;
  }

  if (method === 'POST') {
    assertQueryKeys(url, []);
    const b = await readStrictBody(ctx, ['roomId', 'summary', 'tags']);
    if (typeof b.roomId !== 'string' || typeof b.summary !== 'string' || !Array.isArray(b.tags)) {
      bad('Required: roomId, summary (1..280 chars), tags[]. The author is always the local operator.');
    }
    const result = await bus.publishBeacon({ lobbyId, roomId: b.roomId, authorId: actor, summary: b.summary, tags: b.tags });
    sendJson(res, { ok: true, beacon: result.beacon, deliveredTo: result.deliveredTo.length, droppedRevoked: result.droppedRevoked.length }, 201, req);
    return;
  }

  throw new WcHttpError(405, WATERCOOLER_ROUTE_NOT_FOUND_CODE, 'Method not allowed.');
}

export async function handleWatercoolerRoutes(ctx: PanelRouteContext, deps: WatercoolerRouteDeps): Promise<boolean> {
  const { req, res, path, method, sendJson, isAllowedLocalMutation } = ctx;
  if (!isWatercoolerPath(path)) return false;

  // Loopback + hosted refusal strictly BEFORE reading the body or touching bus state.
  if (!isAllowedLocalMutation(req)) {
    sendJson(res, { ok: false, code: WATERCOOLER_LOOPBACK_REQUIRED_CODE, error: 'Cross-origin or non-loopback requests are blocked on local Watercooler routes.' }, 403, req);
    return true;
  }
  if ((deps.getSurface?.() ?? 'local') === 'hosted') {
    sendJson(res, { ok: false, code: WATERCOOLER_HOSTED_DENIED_CODE, error: 'Local Watercooler routes are disabled on hosted surfaces; use the lobby server.' }, 403, req);
    return true;
  }

  try {
    const remote = deps.getRemoteLobbyUrl().trim();
    if (path === '/api/watercooler/context') {
      if (method !== 'GET') throw new WcHttpError(405, WATERCOOLER_ROUTE_NOT_FOUND_CODE, 'Method not allowed.');
      assertQueryKeys(ctx.url, []);
      if (remote) {
        const lobbyId = (await deps.getRemoteLobbyId?.()) ?? null;
        // `panelSession`: whether the Panel holds its own lobby session for this lobby (the UI then
        // needs no token of its own). The token itself is never returned.
        const panelSession = Boolean(lobbyId && deps.getLobbySessionToken?.(lobbyId)?.trim());
        sendJson(res, { ok: true, mode: 'swarm', lobbyId, memberId: null, panelSession }, 200, req);
      } else {
        sendJson(res, { ok: true, mode: 'local', lobbyId: deps.local.lobbyId, memberId: deps.local.operatorId, panelSession: true }, 200, req);
      }
      return true;
    }
    if (path === WATERCOOLER_AGENT_RECALL_PATH) {
      await handleAgentRecall(ctx, deps, remote);
      return true;
    }
    const m = path.match(LOBBY_ROUTE_RE)!;
    let lobbyId: string;
    try {
      lobbyId = decodeURIComponent(m[1]);
    } catch {
      bad('Malformed lobby id.');
    }
    const sub = m[2];
    if (remote) await handleSwarm(ctx, deps, remote, lobbyId, sub);
    else await handleLocal(ctx, deps, lobbyId, sub);
    return true;
  } catch (err) {
    if (err instanceof WcHttpError) {
      sendJson(res, { ok: false, error: err.message, code: err.code }, err.status, req);
      return true;
    }
    if (err instanceof WatercoolerError) {
      sendJson(res, { ok: false, error: err.message, code: err.code }, err.statusCode, req);
      return true;
    }
    console.error('[watercooler] internal error:', err instanceof Error ? err.message : String(err));
    sendJson(res, { ok: false, error: 'Internal Watercooler error.', code: 'WATERCOOLER_INTERNAL_ERROR' }, 500, req);
    return true;
  }
}
