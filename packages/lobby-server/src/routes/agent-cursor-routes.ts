// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 57 / Sprint 57.0.1 (`V9-08`, `V9-12`) — Human-Owner Accountability,
 * Single-Use Owner-Claim Invitations, Self-Documenting `/agents` Guide,
 * Opaque Cursor Long-Poll API, and Atomic `request_id` Message Writes.
 *
 * Security & correctness invariants:
 * - Every external agent carries an auditable `owned_by_human_id` accountability chain.
 * - Legacy migration assigns ownership ONLY from verified human ownership; agents without
 *   a unique verified human owner are marked `unclaimed` or `ambiguous` with privileged
 *   actions disabled (`403 AGENT_OWNERSHIP_UNVERIFIED`).
 * - Owner-claim links are single-use, expiring, revocable, bound to `(lobby_id, agent_id, intended_human_id)`,
 *   stored ONLY as SHA-256 verifiers (`invite_token_sha256`), never mutate on `GET`/preview,
 *   require authenticated eligible human + explicit `confirm_claim: true` via `POST`,
 *   serialize concurrent claims atomically (`BEGIN IMMEDIATE`), and never elevate lobby roles.
 * - Owner removal, ownership transfer, token revocation, or lobby member revocation
 *   immediately invalidates affected agent tokens and wakes/terminates active long-polls.
 * - `/agents` and `/api/v1/agent-lobby/agents/guide` emit `Cache-Control: no-store` and
 *   ZERO private tenant/lobby/member/token data.
 * - Opaque cursors are HMAC-SHA256 authenticated and strictly bound to
 *   `(lobby_id, token_id, agent_id, scope_digest, ownership_epoch, last_seq)`.
 * - Long-poll re-validates live token, ownership, owner membership, and room/project ACLs
 *   BOTH at request entry AND immediately after wakeup before delivering any event.
 * - `POST .../agents/messages` enforces live auth/ownership/ACL BEFORE checking idempotency,
 *   commits `(message, cursor_event, idempotency_row)` in one atomic transaction keyed by
 *   `(lobby_id, agent_id, target_id, operation, request_id)` + canonical payload SHA-256,
 *   and refuses payload mismatches (`409 REQUEST_ID_CONFLICT`) or revoked retries (`401`/`403`).
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DEFAULT_ROOM_ID,
  isLobbyMessageType,
  LOBBY_MESSAGE_TYPES,
  type AgentCursorEventRecord,
  type AgentCursorTokenRecord,
  type AgentHumanOwnershipRecord,
  type AgentOwnerClaimInviteRecord,
  type LobbyEventType,
  type LobbyMessage,
  type LobbyRoom,
  type LobbySession,
} from '@agent-os-protocol/protocol-core';
import { ProjectStoreError, type LobbyStore } from '../store.js';
import {
  evaluateProjectVisibilityForActor,
  resolveLiveLobbyActor,
  type ProjectScopeActor,
  type ProjectScopeResolverContext,
} from './project-scope.js';
import { canActorAccessRoom } from './room-access.js';

export const AGENT_POLL_MAX_WAIT_MS = 25_000;
export const AGENT_POLL_DEFAULT_LIMIT = 50;
export const AGENT_POLL_MAX_LIMIT = 100;
export const AGENT_CLAIM_MIN_TTL_SECONDS = 1;
export const AGENT_CLAIM_DEFAULT_TTL_SECONDS = 900;
export const AGENT_CLAIM_MAX_TTL_SECONDS = 86_400;
export const AGENT_TOKEN_MIN_TTL_SECONDS = 60;
export const AGENT_TOKEN_DEFAULT_TTL_SECONDS = 86_400;
export const AGENT_TOKEN_MAX_TTL_SECONDS = 2_592_000;

export type AgentLongPollWakeReason =
  | { kind: 'event'; roomId?: string }
  | { kind: 'revoked'; reason: string }
  | { kind: 'shutdown' }
  | { kind: 'aborted' }
  | { kind: 'timeout' };

interface ActiveLongPollWaiter {
  lobbyId: string;
  tokenId: string;
  agentId: string;
  ownedByHumanId: string;
  roomFilter: string | null;
  resolve: (reason: AgentLongPollWakeReason) => void;
  cleanup: () => void;
}

/**
 * Tracks active bounded long-poll waiters so new messages wake readers immediately
 * and token/ownership/member revocations terminate waiting connections immediately.
 */
export class AgentCursorLongPollHub {
  private readonly waiters = new Set<ActiveLongPollWaiter>();

  get activeCount(): number {
    return this.waiters.size;
  }

  waitForActivity(input: {
    lobbyId: string;
    tokenId: string;
    agentId: string;
    ownedByHumanId: string;
    roomFilter: string | null;
    waitMs: number;
    req: IncomingMessage;
  }): Promise<AgentLongPollWakeReason> {
    if (input.waitMs <= 0) {
      return Promise.resolve({ kind: 'timeout' });
    }
    return new Promise<AgentLongPollWakeReason>((resolve) => {
      let settled = false;
      const finish = (reason: AgentLongPollWakeReason) => {
        if (settled) return;
        settled = true;
        waiter.cleanup();
        this.waiters.delete(waiter);
        resolve(reason);
      };
      const timer = setTimeout(() => finish({ kind: 'timeout' }), input.waitMs);
      if (typeof timer.unref === 'function') timer.unref();
      const onClose = () => finish({ kind: 'aborted' });
      input.req.on('close', onClose);
      const waiter: ActiveLongPollWaiter = {
        lobbyId: input.lobbyId,
        tokenId: input.tokenId,
        agentId: input.agentId,
        ownedByHumanId: input.ownedByHumanId,
        roomFilter: input.roomFilter,
        resolve: finish,
        cleanup: () => {
          clearTimeout(timer);
          input.req.off('close', onClose);
        },
      };
      this.waiters.add(waiter);
    });
  }

  notifyEvent(lobbyId: string, roomId?: string): void {
    for (const w of [...this.waiters]) {
      if (w.lobbyId !== lobbyId) continue;
      if (w.roomFilter && roomId && w.roomFilter !== roomId) continue;
      w.resolve({ kind: 'event', roomId });
    }
  }

  revokeByTokenId(tokenId: string, reason = 'token_revoked'): void {
    for (const w of [...this.waiters]) {
      if (w.tokenId === tokenId) {
        w.resolve({ kind: 'revoked', reason });
      }
    }
  }

  revokeByAgent(lobbyId: string, agentId: string, reason = 'ownership_changed'): void {
    for (const w of [...this.waiters]) {
      if (w.lobbyId === lobbyId && w.agentId === agentId) {
        w.resolve({ kind: 'revoked', reason });
      }
    }
  }

  revokeByHumanOwner(lobbyId: string, ownerHumanId: string, reason = 'owner_revoked'): void {
    for (const w of [...this.waiters]) {
      if (w.lobbyId === lobbyId && w.ownedByHumanId === ownerHumanId) {
        w.resolve({ kind: 'revoked', reason });
      }
    }
  }

  revokeLobby(lobbyId: string, reason = 'lobby_restored'): void {
    for (const w of [...this.waiters]) {
      if (w.lobbyId === lobbyId) {
        w.resolve({ kind: 'revoked', reason });
      }
    }
  }

  closeAll(): void {
    for (const w of [...this.waiters]) {
      w.resolve({ kind: 'shutdown' });
    }
    this.waiters.clear();
  }
}

interface DecodedOpaqueCursor {
  v: 1;
  l: string;
  t: string;
  a: string;
  s: string;
  e: number;
  q: number;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function computeScopeDigest(roomFilter: string | null, allowedRoomIds?: string[] | null): string {
  const normalizedAllowed = Array.isArray(allowedRoomIds)
    ? [...new Set(allowedRoomIds.map((r) => String(r).trim()).filter(Boolean))].sort()
    : [];
  return sha256Hex(
    JSON.stringify({
      room: roomFilter ?? '*',
      allowed: normalizedAllowed,
    }),
  ).slice(0, 32);
}

export function encodeOpaqueCursor(
  macKey: string,
  payload: Omit<DecodedOpaqueCursor, 'v'>,
): string {
  const body: DecodedOpaqueCursor = { v: 1, ...payload };
  const payloadB64 = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  const macB64 = createHmac('sha256', macKey).update(payloadB64, 'utf8').digest('base64url');
  return `aoc1.${payloadB64}.${macB64}`;
}

export function decodeOpaqueCursor(
  macKey: string,
  rawCursor: string,
): { ok: true; cursor: DecodedOpaqueCursor } | { ok: false; code: string; error: string } {
  if (typeof rawCursor !== 'string' || !rawCursor.startsWith('aoc1.')) {
    return { ok: false, code: 'INVALID_CURSOR', error: 'Cursor must be an opaque aoc1 token issued by /agents/poll.' };
  }
  const parts = rawCursor.split('.');
  if (parts.length !== 3 || !parts[1] || !parts[2]) {
    return { ok: false, code: 'INVALID_CURSOR', error: 'Malformed opaque cursor.' };
  }
  const [, payloadB64, macB64] = parts;
  const expectedMac = createHmac('sha256', macKey).update(payloadB64, 'utf8').digest();
  let providedMac: Buffer;
  try {
    providedMac = Buffer.from(macB64, 'base64url');
  } catch {
    return { ok: false, code: 'INVALID_CURSOR', error: 'Malformed opaque cursor MAC.' };
  }
  if (providedMac.length !== expectedMac.length || !timingSafeEqual(providedMac, expectedMac)) {
    return { ok: false, code: 'INVALID_CURSOR', error: 'Opaque cursor MAC verification failed (tampered or rotated key).' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, code: 'INVALID_CURSOR', error: 'Malformed opaque cursor payload.' };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, code: 'INVALID_CURSOR', error: 'Invalid opaque cursor payload.' };
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.v !== 1 ||
    typeof obj.l !== 'string' ||
    typeof obj.t !== 'string' ||
    typeof obj.a !== 'string' ||
    typeof obj.s !== 'string' ||
    typeof obj.e !== 'number' ||
    !Number.isInteger(obj.e) ||
    obj.e < 1 ||
    typeof obj.q !== 'number' ||
    !Number.isInteger(obj.q) ||
    obj.q < 0
  ) {
    return { ok: false, code: 'INVALID_CURSOR', error: 'Opaque cursor payload fields failed validation.' };
  }
  return {
    ok: true,
    cursor: {
      v: 1,
      l: obj.l,
      t: obj.t,
      a: obj.a,
      s: obj.s,
      e: obj.e,
      q: obj.q,
    },
  };
}

async function resolveLiveHumanActorById(
  store: LobbyStore,
  lobby: LobbySession,
  humanId: string,
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>,
  nowMs: number,
): Promise<ProjectScopeActor> {
  const member = await store.getMember(lobby.lobby_id, humanId);
  const status = String(member?.status ?? '');
  if (status === 'revoked') {
    return { role: 'revoked', memberRole: member?.role ?? null, lobbyRole: member?.role ?? null, identity: humanId, isManager: false, isMember: false };
  }
  if (status === 'invited' || status === 'pending') {
    return { role: 'invited', memberRole: member?.role ?? null, lobbyRole: member?.role ?? null, identity: humanId, isManager: false, isMember: false };
  }
  if (member?.expires_at && Date.parse(member.expires_at) <= nowMs) {
    return { role: 'expired', memberRole: member.role ?? null, lobbyRole: member.role ?? null, identity: humanId, isManager: false, isMember: false };
  }
  const mgr = await isLobbyManager(store, lobby.lobby_id, humanId);
  if (mgr || (status === 'active' && member?.role === 'owner')) {
    return {
      role: 'owner',
      memberRole: member?.role ?? 'owner',
      lobbyRole: member?.role ?? 'owner',
      identity: humanId,
      isManager: true,
      isMember: true,
    };
  }
  const rawRole = String(member?.role ?? '');
  if (status === 'active' && !['viewer', 'guest', 'observer'].includes(rawRole)) {
    return {
      role: 'member',
      memberRole: rawRole || 'member',
      lobbyRole: rawRole || 'member',
      identity: humanId,
      isManager: false,
      isMember: true,
    };
  }
  return {
    role: 'guest',
    memberRole: rawRole || null,
    lobbyRole: rawRole || null,
    identity: humanId,
    isManager: false,
    isMember: false,
  };
}

function isEligibleHumanOwnerActor(actor: ProjectScopeActor): boolean {
  return Boolean(actor.identity && (actor.isMember || actor.isManager) && actor.role !== 'revoked' && actor.role !== 'expired' && actor.role !== 'invited');
}

function buildPublicAgentsGuideJson(): Record<string, unknown> {
  return {
    service: 'Agent OS Protocol — External Agent Cursor API',
    version: 'v1',
    public_guide: true,
    authentication: {
      scheme: 'Bearer',
      header: 'Authorization: Bearer <agent_token>',
      token_storage: 'SHA-256 verifier only; raw tokens are returned once on minting and never stored.',
      query_tokens_forbidden: true,
    },
    accountability: {
      required_chain: 'owned_by_human_id',
      statuses: ['verified', 'unclaimed', 'ambiguous'],
      unverified_policy: 'Privileged actions and token minting are disabled (403 AGENT_OWNERSHIP_UNVERIFIED) until a unique verified human owner claims the agent.',
      claim_flow: {
        method: 'POST',
        endpoint: '/api/v1/agent-lobby/lobbies/{lobbyId}/agents/claim-invites/claim',
        body: { claim_token: '<single-use-secret>', confirm_claim: true },
        guarantees: [
          'Bound to (lobby_id, agent_id, intended_human_id)',
          'GET and link previews never mutate ownership or consume invites',
          'Single-use atomic serialization (409 CLAIM_ALREADY_CONSUMED on races)',
          'Never elevates the human claimant lobby role',
        ],
      },
    },
    endpoints: {
      guide: 'GET /agents (or GET /api/v1/agent-lobby/agents/guide)',
      ownership: 'GET /api/v1/agent-lobby/lobbies/{lobbyId}/agents/ownership',
      create_claim_invite: 'POST /api/v1/agent-lobby/lobbies/{lobbyId}/agents/{agentId}/claim-invites',
      preview_claim_invite: 'GET /api/v1/agent-lobby/lobbies/{lobbyId}/agents/claim-invites/{inviteId}',
      claim_ownership: 'POST /api/v1/agent-lobby/lobbies/{lobbyId}/agents/claim-invites/claim',
      revoke_claim_invite: 'POST /api/v1/agent-lobby/lobbies/{lobbyId}/agents/claim-invites/{inviteId}/revoke',
      transfer_owner: 'POST /api/v1/agent-lobby/lobbies/{lobbyId}/agents/{agentId}/owner/transfer',
      remove_owner: 'POST /api/v1/agent-lobby/lobbies/{lobbyId}/agents/{agentId}/owner/remove',
      mint_agent_token: 'POST /api/v1/agent-lobby/lobbies/{lobbyId}/agents/{agentId}/tokens',
      list_agent_tokens: 'GET /api/v1/agent-lobby/lobbies/{lobbyId}/agents/{agentId}/tokens',
      revoke_agent_token: 'POST /api/v1/agent-lobby/lobbies/{lobbyId}/agents/tokens/{tokenId}/revoke',
      poll: 'GET /api/v1/agent-lobby/lobbies/{lobbyId}/agents/poll?cursor=<opaque>&wait_ms=0..25000&limit=1..100&room_id=<optional>',
      post_message: 'POST /api/v1/agent-lobby/lobbies/{lobbyId}/agents/messages',
    },
    polling_contract: {
      cursor_format: 'Opaque HMAC-authenticated cursor bound to (lobby_id, token_id, agent_id, subscription_scope, ownership_epoch).',
      wait_ms_bounds: { min: 0, max: AGENT_POLL_MAX_WAIT_MS },
      limit_bounds: { min: 1, max: AGENT_POLL_MAX_LIMIT, default: AGENT_POLL_DEFAULT_LIMIT },
      expired_cursor_status: 410,
      expired_cursor_code: 'CURSOR_EXPIRED_RESYNC_REQUIRED',
      live_recheck: 'Auth, ownership, and room/project ACLs are re-checked both at request entry and immediately after long-poll wakeup.',
    },
    idempotent_writes: {
      required_field: 'request_id',
      key_tuple: '(lobby_id, agent_id, target_id, operation, request_id) + canonical SHA-256 payload digest',
      conflict_status: 409,
      conflict_code: 'REQUEST_ID_CONFLICT',
      revoked_retry_policy: 'Revoked tokens or revoked room/owner access always fail closed (401/403) even for previously committed request_ids.',
    },
  };
}

function buildPublicAgentsGuideText(): string {
  return [
    '# Agent OS Protocol — External Agent Cursor API (/agents)',
    '',
    'Zero private tenant data is exposed by this endpoint.',
    '',
    '## 1. Human-Owner Accountability (`owned_by_human_id`)',
    '- Every external agent must have a verified human owner (`ownership_status = verified`).',
    '- Unclaimed or ambiguous agents have privileged actions disabled (`403 AGENT_OWNERSHIP_UNVERIFIED`).',
    '- Single-use owner-claim invites are bound to `(lobby_id, agent_id, intended_human_id)` and require:',
    '  `POST /api/v1/agent-lobby/lobbies/{lobbyId}/agents/claim-invites/claim` with `{ "claim_token": "...", "confirm_claim": true }`.',
    '- `GET` requests and link previews never mutate ownership and never elevate lobby roles.',
    '',
    '## 2. Authentication',
    '- Pass `Authorization: Bearer <agent_token>` on poll and message endpoints.',
    '- Query-string tokens are forbidden (`400 TOKEN_IN_QUERY_FORBIDDEN`).',
    '- Removing or transferring the human owner immediately revokes tokens and terminates active long-polls.',
    '',
    '## 3. Opaque Cursor Long-Poll',
    '- `GET /api/v1/agent-lobby/lobbies/{lobbyId}/agents/poll?cursor=<opaque>&wait_ms=0..25000&limit=1..100&room_id=<optional>`',
    '- Cursors are opaque, HMAC-authenticated, and bound to `(lobby_id, token_id, agent_id, subscription_scope, ownership_epoch)`.',
    '- Expired cursors outside retention return `410 CURSOR_EXPIRED_RESYNC_REQUIRED`; omit `cursor` to resync.',
    '',
    '## 4. Idempotent Message Writes (`request_id`)',
    '- `POST /api/v1/agent-lobby/lobbies/{lobbyId}/agents/messages`',
    '- Required JSON fields: `request_id`, `content`, optional `room_id` / `thread_id`, `to_agent_id`, `message_type`.',
    '- Identical retries by a still-authorized token return the exact original message without duplicates.',
    '- Reusing a `request_id` with different payload returns `409 REQUEST_ID_CONFLICT`.',
    '- Retrying after token/owner/ACL revocation fails closed with `401`/`403`.',
    '',
  ].join('\n');
}

function sanitizeInviteForResponse(inv: AgentOwnerClaimInviteRecord, nowMs: number): Record<string, unknown> {
  const expired = !inv.consumed_at && !inv.revoked_at && Date.parse(inv.expires_at) <= nowMs;
  const status = inv.consumed_at
    ? 'consumed'
    : inv.revoked_at
      ? 'revoked'
      : expired
        ? 'expired'
        : 'pending';
  return {
    invite_id: inv.invite_id,
    lobby_id: inv.lobby_id,
    agent_id: inv.agent_id,
    intended_human_id: inv.intended_human_id,
    created_by: inv.created_by,
    created_at: inv.created_at,
    expires_at: inv.expires_at,
    status,
    consumed_at: inv.consumed_at,
    consumed_by: inv.consumed_by,
    revoked_at: inv.revoked_at,
    revoked_by: inv.revoked_by,
    claim_requires_post_confirmation: true,
  };
}

function sanitizeTokenForResponse(tok: AgentCursorTokenRecord, nowMs: number): Record<string, unknown> {
  const expired = !tok.revoked_at && tok.expires_at !== null && Date.parse(tok.expires_at) <= nowMs;
  return {
    token_id: tok.token_id,
    lobby_id: tok.lobby_id,
    agent_id: tok.agent_id,
    owned_by_human_id: tok.owned_by_human_id,
    ownership_epoch: tok.ownership_epoch,
    label: tok.label,
    scopes: tok.scopes,
    allowed_rooms: tok.allowed_rooms ?? null,
    created_by: tok.created_by,
    created_at: tok.created_at,
    expires_at: tok.expires_at,
    revoked_at: tok.revoked_at,
    revoked_by: tok.revoked_by,
    revoked_reason: tok.revoked_reason,
    active: !tok.revoked_at && !expired,
  };
}

async function canAgentTokenAccessRoom(input: {
  store: LobbyStore;
  lobbyId: string;
  token: AgentCursorTokenRecord;
  ownerActor: ProjectScopeActor;
  room: LobbyRoom;
  action: 'read' | 'write';
}): Promise<{ ok: true } | { ok: false; status: number; code: string; error: string }> {
  const { store, lobbyId, token, ownerActor, room, action } = input;
  if (!isEligibleHumanOwnerActor(ownerActor)) {
    return { ok: false, status: 403, code: 'AGENT_OWNER_REVOKED', error: 'Agent human owner is no longer an active member of this lobby.' };
  }
  if (Array.isArray(token.allowed_rooms) && token.allowed_rooms.length > 0 && !token.allowed_rooms.includes(room.room_id)) {
    return { ok: false, status: 403, code: 'TOKEN_ROOM_SCOPE_DENIED', error: `Agent token is not scoped to room "${room.room_id}".` };
  }
  if (room.project_id) {
    const project = await store.getProject(lobbyId, room.project_id);
    if (!project) {
      return { ok: false, status: 403, code: 'PROJECT_ACCESS_DENIED', error: 'Room belongs to an unavailable project.' };
    }
    const vis = evaluateProjectVisibilityForActor(project, ownerActor);
    if (!vis.visible || vis.redacted) {
      return { ok: false, status: 403, code: 'PROJECT_ACCESS_DENIED', error: 'Agent owner does not have access to this project.' };
    }
    if (action === 'write') {
      if (project.status === 'archived') {
        return { ok: false, status: 409, code: 'PROJECT_ARCHIVED', error: `Project "${project.project_id}" is archived and read-only.` };
      }
      if (!vis.isProjectManager && vis.projectMember?.role === 'viewer') {
        return { ok: false, status: 403, code: 'PROJECT_READ_ONLY', error: 'Viewer role cannot write to project threads.' };
      }
    }
    if (Array.isArray(project.selected_roster_ids) && project.selected_roster_ids.length > 0) {
      if (!project.selected_roster_ids.includes(token.agent_id)) {
        return { ok: false, status: 403, code: 'AGENT_NOT_IN_PROJECT_ROSTER', error: `Agent "${token.agent_id}" is not assigned to project "${project.project_id}".` };
      }
    }
  }
  // Enforce explicit room allowed_agents strictly for the agent token (never bypassing with owner isManager).
  if (Array.isArray(room.allowed_agents) && room.allowed_agents.length > 0) {
    const agentAllowed = room.allowed_agents.includes(token.agent_id);
    const ownerAllowed = Boolean(ownerActor.identity && room.allowed_agents.includes(ownerActor.identity));
    if (!agentAllowed && !ownerAllowed) {
      return { ok: false, status: 403, code: 'ROOM_ACCESS_DENIED', error: `Agent "${token.agent_id}" does not have access to room "${room.room_id}".` };
    }
  }
  if (Array.isArray(room.allowed_roles) && room.allowed_roles.length > 0) {
    if (!canActorAccessRoom(room, ownerActor)) {
      return { ok: false, status: 403, code: 'ROOM_ACCESS_DENIED', error: `Agent owner role is not permitted in room "${room.room_id}".` };
    }
  } else if (room.visibility !== 'public' && !ownerActor.isMember && !ownerActor.isManager) {
    return { ok: false, status: 403, code: 'ROOM_ACCESS_DENIED', error: `Room "${room.room_id}" is private.` };
  }
  if (action === 'write' && room.status === 'archived') {
    return { ok: false, status: 409, code: 'THREAD_ARCHIVED', error: `Thread "${room.room_id}" is archived and read-only.` };
  }
  return { ok: true };
}

export interface AgentCursorRouteDeps {
  path: string;
  url: URL;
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
  recordEvent: (lobbyId: string, type: LobbyEventType, actorId: string, detail?: Record<string, unknown>) => Promise<void>;
  validateLobbyMessageContent: (content: string) => { ok: true; content: string; redacted?: boolean; categories?: string[] } | { ok: false; error: string };
  agentCursorHub: AgentCursorLongPollHub;
  onMessageCommitted?: (lobbyId: string, room: LobbyRoom, message: LobbyMessage) => Promise<void>;
  nowMs?: () => number;
  maxCursorEventsPerLobby?: number;
}

type AgentTokenAuthResult =
  | {
      ok: true;
      lobby: LobbySession;
      token: AgentCursorTokenRecord;
      ownership: AgentHumanOwnershipRecord;
      ownerActor: ProjectScopeActor;
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
    };

async function authenticateAgentBearerToken(
  deps: AgentCursorRouteDeps,
  lobbyId: string,
  nowMs: number,
): Promise<AgentTokenAuthResult> {
  if (deps.url.searchParams.has('token') || deps.url.searchParams.has('access_token')) {
    return {
      ok: false,
      status: 400,
      code: 'TOKEN_IN_QUERY_FORBIDDEN',
      error: 'Agent bearer tokens must be passed in the Authorization header, never in URL query parameters.',
    };
  }
  const authHeader = String(deps.req.headers.authorization ?? '').trim();
  if (!authHeader.toLowerCase().startsWith('bearer ')) {
    return {
      ok: false,
      status: 401,
      code: 'AGENT_TOKEN_REQUIRED',
      error: 'Authorization: Bearer <agent_token> is required.',
    };
  }
  const rawToken = authHeader.slice(7).trim();
  if (!rawToken || rawToken.length < 16) {
    return { ok: false, status: 401, code: 'AGENT_TOKEN_INVALID', error: 'Invalid agent bearer token.' };
  }
  const token = await deps.store.getAgentCursorTokenByHash(sha256Hex(rawToken));
  if (!token || token.lobby_id !== lobbyId) {
    return { ok: false, status: 401, code: 'AGENT_TOKEN_INVALID', error: 'Unknown or invalid agent bearer token.' };
  }
  if (token.revoked_at) {
    return {
      ok: false,
      status: 401,
      code: 'AGENT_TOKEN_REVOKED',
      error: `Agent bearer token has been revoked (${token.revoked_reason ?? 'revoked'}).`,
    };
  }
  const requiredScope = deps.req.method === 'GET' ? 'poll' : 'messages:write';
  if (!Array.isArray(token.scopes) || !token.scopes.includes(requiredScope)) {
    return { ok: false, status: 403, code: 'AGENT_SCOPE_DENIED', error: `Agent token requires ${requiredScope} scope.` };
  }
  if (token.expires_at && !(Date.parse(token.expires_at) > nowMs)) {
    return { ok: false, status: 401, code: 'AGENT_TOKEN_EXPIRED', error: 'Agent bearer token has expired.' };
  }
  const lobby = await deps.store.getLobby(lobbyId);
  if (!lobby) {
    return { ok: false, status: 404, code: 'LOBBY_NOT_FOUND', error: 'Lobby not found.' };
  }
  if (lobby.status === 'quarantined') {
    return { ok: false, status: 403, code: 'LOBBY_QUARANTINED', error: 'Lobby is quarantined.' };
  }
  const ownership = await deps.store.getAgentHumanOwnership(lobbyId, token.agent_id);
  if (
    !ownership ||
    ownership.ownership_status !== 'verified' ||
    !ownership.owned_by_human_id ||
    ownership.owned_by_human_id !== token.owned_by_human_id ||
    ownership.ownership_epoch !== token.ownership_epoch
  ) {
    return {
      ok: false,
      status: 403,
      code: 'AGENT_OWNERSHIP_REVOKED',
      error: 'Agent human-owner accountability chain is no longer valid for this token.',
    };
  }
  const ownerActor = await resolveLiveHumanActorById(
    deps.store,
    lobby,
    ownership.owned_by_human_id,
    deps.isLobbyManager,
    nowMs,
  );
  if (!isEligibleHumanOwnerActor(ownerActor)) {
    return {
      ok: false,
      status: 403,
      code: 'AGENT_OWNER_REVOKED',
      error: 'Verified human owner is no longer an active member of this lobby.',
    };
  }
  return { ok: true, lobby, token, ownership, ownerActor };
}

async function collectAuthorizedCursorEvents(input: {
  store: LobbyStore;
  lobbyId: string;
  token: AgentCursorTokenRecord;
  ownerActor: ProjectScopeActor;
  afterSeq: number;
  limit: number;
  roomFilter: string | null;
}): Promise<{ events: AgentCursorEventRecord[]; nextSeq: number; hasMore: boolean }> {
  const rooms = await input.store.listRooms(input.lobbyId);
  const roomMap = new Map(rooms.map((r) => [r.room_id, r]));
  const authorized: AgentCursorEventRecord[] = [];
  let scanSeq = input.afterSeq;
  let lastAcceptedSeq = input.afterSeq;
  let hasMore = false;
  const pageSize = Math.min(200, Math.max(50, input.limit * 2));

  for (let rounds = 0; rounds < 20; rounds++) {
    const batch = await input.store.listAgentCursorEventsAfter(input.lobbyId, scanSeq, pageSize);
    if (batch.length === 0) break;
    for (let i = 0; i < batch.length; i++) {
      const ev = batch[i]!;
      scanSeq = ev.event_seq;
      if (input.roomFilter && ev.room_id !== input.roomFilter) {
        if (authorized.length === 0) lastAcceptedSeq = ev.event_seq;
        continue;
      }
      const room = roomMap.get(ev.room_id);
      if (!room) {
        if (authorized.length === 0) lastAcceptedSeq = ev.event_seq;
        continue;
      }
      const acl = await canAgentTokenAccessRoom({
        store: input.store,
        lobbyId: input.lobbyId,
        token: input.token,
        ownerActor: input.ownerActor,
        room,
        action: 'read',
      });
      if (!acl.ok) {
        if (authorized.length === 0) lastAcceptedSeq = ev.event_seq;
        continue;
      }
      if (authorized.length >= input.limit) {
        hasMore = true;
        return { events: authorized, nextSeq: lastAcceptedSeq, hasMore };
      }
      authorized.push(ev);
      lastAcceptedSeq = ev.event_seq;
    }
    if (batch.length < pageSize) break;
  }

  return {
    events: authorized,
    nextSeq: authorized.length > 0 ? lastAcceptedSeq : scanSeq,
    hasMore,
  };
}

/**
 * Handles public `/agents` guide routes AND lobby-scoped agent ownership, claim invite,
 * token, opaque cursor long-poll, and atomic idempotent message routes.
 */
export async function handleAgentCursorRoutes(deps: AgentCursorRouteDeps): Promise<boolean> {
  const { path, url, req, res, store, readBody, json } = deps;
  const nowMs = () => (deps.nowMs ? deps.nowMs() : Date.now());
  const nowIso = () => new Date(nowMs()).toISOString();

  // ── 1. Public Self-Documenting `/agents` Guide (zero private tenant data) ──
  if (path === '/agents' || path === '/api/v1/agent-lobby/agents/guide') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Cache-Control', 'no-store');
      json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Only GET is supported on /agents.' }, 405);
      return true;
    }
    const format = (url.searchParams.get('format') ?? '').toLowerCase();
    const accept = String(req.headers.accept ?? '').toLowerCase();
    const wantsJson = format === 'json' || (!format && accept.includes('application/json') && !accept.includes('text/plain'));
    if (wantsJson) {
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }
      json(buildPublicAgentsGuideJson(), 200);
      return true;
    }
    const body = buildPublicAgentsGuideText();
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? '' : body);
    return true;
  }

  // Only match `/api/v1/agent-lobby/lobbies/:lobbyId/agents/...` below.
  const baseMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/agents(\/.*)?$/);
  if (!baseMatch) return false;

  const lobbyId = decodeURIComponent(baseMatch[1]!);
  const subPath = baseMatch[2] ?? '';

  // Do NOT intercept legacy `/agents/:slug/identity` route owned by server.ts.
  if (/^\/[^/]+\/identity$/.test(subPath)) return false;

  res.setHeader('Cache-Control', 'no-store');

  const scopeCtx: ProjectScopeResolverContext = {
    store,
    scopedLobby: deps.scopedLobby,
    isVerifiedPlatformAdminReq: deps.isVerifiedPlatformAdminReq,
    verifiedAdminIdentity: deps.verifiedAdminIdentity,
    sessionIdentity: deps.sessionIdentity,
    isLobbyManager: deps.isLobbyManager,
  };

  // ── 2. Opaque Cursor Long-Poll (`GET .../agents/poll`) ──
  if (subPath === '/poll') {
    if (req.method !== 'GET') {
      json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'GET required for /agents/poll.' }, 405);
      return true;
    }
    const entryNow = nowMs();
    const auth = await authenticateAgentBearerToken(deps, lobbyId, entryNow);
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const rawWait = url.searchParams.get('wait_ms');
    const waitMs = rawWait === null || rawWait === '' ? 0 : Number(rawWait);
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > AGENT_POLL_MAX_WAIT_MS) {
      json(
        {
          ok: false,
          code: 'INVALID_WAIT_MS',
          error: `wait_ms must be an integer between 0 and ${AGENT_POLL_MAX_WAIT_MS}.`,
        },
        400,
      );
      return true;
    }
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit === null || rawLimit === '' ? AGENT_POLL_DEFAULT_LIMIT : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > AGENT_POLL_MAX_LIMIT) {
      json(
        {
          ok: false,
          code: 'INVALID_LIMIT',
          error: `limit must be an integer between 1 and ${AGENT_POLL_MAX_LIMIT}.`,
        },
        400,
      );
      return true;
    }
    const rawRoom = url.searchParams.get('room_id') ?? url.searchParams.get('thread_id');
    const roomFilter = rawRoom && rawRoom.trim() ? rawRoom.trim() : null;
    if (roomFilter) {
      const targetRoom = await store.getRoom(lobbyId, roomFilter);
      if (!targetRoom) {
        json({ ok: false, code: 'ROOM_NOT_FOUND', error: `Room "${roomFilter}" not found.` }, 404);
        return true;
      }
      const acl = await canAgentTokenAccessRoom({
        store,
        lobbyId,
        token: auth.token,
        ownerActor: auth.ownerActor,
        room: targetRoom,
        action: 'read',
      });
      if (!acl.ok) {
        json({ ok: false, code: acl.code, error: acl.error }, acl.status);
        return true;
      }
    }

    const scopeDigest = computeScopeDigest(roomFilter, auth.token.allowed_rooms);
    const macKey = store.getOrCreateCursorMacKey();
    const rawCursor = url.searchParams.get('cursor');
    let bounds = await store.getAgentCursorEventBounds(lobbyId);
    let afterSeq = 0;

    if (rawCursor !== null && rawCursor !== '') {
      const decoded = decodeOpaqueCursor(macKey, rawCursor);
      if (!decoded.ok) {
        json({ ok: false, code: decoded.code, error: decoded.error }, 400);
        return true;
      }
      const c = decoded.cursor;
      if (
        c.l !== lobbyId ||
        c.t !== auth.token.token_id ||
        c.a !== auth.token.agent_id ||
        c.s !== scopeDigest ||
        c.e !== auth.ownership.ownership_epoch
      ) {
        json(
          {
            ok: false,
            code: 'CURSOR_SCOPE_MISMATCH',
            error: 'Opaque cursor is bound to a different principal, token, ownership epoch, or subscription scope.',
          },
          403,
        );
        return true;
      }
      if ((bounds.count > 0 && c.q < bounds.minAvailableSeq - 1) || c.q > bounds.latestSeq) {
        json(
          {
            ok: false,
            code: 'CURSOR_EXPIRED_RESYNC_REQUIRED',
            error: 'Opaque cursor fell outside the retained event window; omit cursor to resync.',
            min_available_seq: bounds.minAvailableSeq,
            latest_seq: bounds.latestSeq,
          },
          410,
        );
        return true;
      }
      afterSeq = c.q;
    } else if (bounds.count > 0 && bounds.minAvailableSeq > 1) {
      afterSeq = bounds.minAvailableSeq - 1;
    }

    let collected = await collectAuthorizedCursorEvents({
      store,
      lobbyId,
      token: auth.token,
      ownerActor: auth.ownerActor,
      afterSeq,
      limit,
      roomFilter,
    });

    if (collected.events.length === 0 && waitMs > 0) {
      const wake = await deps.agentCursorHub.waitForActivity({
        lobbyId,
        tokenId: auth.token.token_id,
        agentId: auth.token.agent_id,
        ownedByHumanId: auth.token.owned_by_human_id,
        roomFilter,
        waitMs,
        req,
      });
      if (wake.kind === 'aborted') {
        return true;
      }
      if (wake.kind === 'shutdown') {
        json({ ok: false, code: 'SERVER_SHUTTING_DOWN', error: 'Server is shutting down.' }, 503);
        return true;
      }
      // Mandatory post-wakeup LIVE re-validation of token, ownership, owner membership & room ACLs!
      const postAuth = await authenticateAgentBearerToken(deps, lobbyId, nowMs());
      if (!postAuth.ok) {
        json({ ok: false, code: postAuth.code, error: postAuth.error }, postAuth.status);
        return true;
      }
      if (postAuth.ownership.ownership_epoch !== auth.ownership.ownership_epoch) {
        json({ ok: false, code: 'AGENT_OWNERSHIP_REVOKED', error: 'Agent ownership changed while long-polling.' }, 403);
        return true;
      }
      if (roomFilter) {
        const freshRoom = await store.getRoom(lobbyId, roomFilter);
        if (!freshRoom) {
          json({ ok: false, code: 'ROOM_NOT_FOUND', error: `Room "${roomFilter}" no longer exists.` }, 404);
          return true;
        }
        const postAcl = await canAgentTokenAccessRoom({
          store,
          lobbyId,
          token: postAuth.token,
          ownerActor: postAuth.ownerActor,
          room: freshRoom,
          action: 'read',
        });
        if (!postAcl.ok) {
          json({ ok: false, code: postAcl.code, error: postAcl.error }, postAcl.status);
          return true;
        }
      }
      bounds = await store.getAgentCursorEventBounds(lobbyId);
      if ((bounds.count > 0 && afterSeq < bounds.minAvailableSeq - 1) || afterSeq > bounds.latestSeq) {
        json(
          {
            ok: false,
            code: 'CURSOR_EXPIRED_RESYNC_REQUIRED',
            error: 'Opaque cursor expired during long-poll wait; omit cursor to resync.',
            min_available_seq: bounds.minAvailableSeq,
            latest_seq: bounds.latestSeq,
          },
          410,
        );
        return true;
      }
      collected = await collectAuthorizedCursorEvents({
        store,
        lobbyId,
        token: postAuth.token,
        ownerActor: postAuth.ownerActor,
        afterSeq,
        limit,
        roomFilter,
      });
    }

    bounds = await store.getAgentCursorEventBounds(lobbyId);
    const finalAuth = await authenticateAgentBearerToken(deps, lobbyId, nowMs());
    if (!finalAuth.ok) {
      json({ ok: false, code: finalAuth.code, error: finalAuth.error }, finalAuth.status);
      return true;
    }
    for (const roomId of new Set([...collected.events.map((event) => event.room_id), ...(roomFilter ? [roomFilter] : [])])) {
      const room = await store.getRoom(lobbyId, roomId);
      if (!room || !(await canAgentTokenAccessRoom({ store, lobbyId, room, token: finalAuth.token,
          ownerActor: finalAuth.ownerActor, action: 'read' })).ok) {
        json({ ok: false, code: 'ROOM_ACCESS_DENIED', error: 'Room access changed during delivery.' }, 403);
        return true;
      }
    }
    const nextCursor = encodeOpaqueCursor(store.getOrCreateCursorMacKey(), {
      l: lobbyId,
      t: auth.token.token_id,
      a: auth.token.agent_id,
      s: scopeDigest,
      e: auth.ownership.ownership_epoch,
      q: collected.nextSeq,
    });
    json(
      {
        ok: true,
        lobby_id: lobbyId,
        agent_id: auth.token.agent_id,
        owned_by_human_id: auth.ownership.owned_by_human_id,
        events: collected.events,
        next_cursor: nextCursor,
        has_more: collected.hasMore,
        wait_ms: waitMs,
        limit,
        retention: {
          min_available_seq: bounds.minAvailableSeq,
          latest_seq: bounds.latestSeq,
        },
      },
      200,
    );
    return true;
  }

  // ── 3. Atomic Idempotent Message Write (`POST .../agents/messages`) ──
  if (subPath === '/messages') {
    if (req.method !== 'POST') {
      json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'POST required for /agents/messages.' }, 405);
      return true;
    }
    const auth = await authenticateAgentBearerToken(deps, lobbyId, nowMs());
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const reconState = store.getRestoreReconciliationState(lobbyId);
    if (reconState?.reconciliation_required) {
      json(
        {
          ok: false,
          code: 'RECONCILIATION_REQUIRED',
          error: 'Lobby restored from periodic bucket snapshot; reconcile restored state before posting or retrying writes.',
          execution_epoch: reconState.execution_epoch,
          unresolved_count: reconState.unresolved_items.filter((i) => !i.resolvedAt).length,
          dbRestoreDoesNotReverseExternalActions: true,
        },
        409,
      );
      return true;
    }
    const body = await readBody(req);
    // An upload can pause for longer than the validity of the credentials.
    const current = await authenticateAgentBearerToken(deps, lobbyId, nowMs());
    if (!current.ok) {
      json({ ok: false, code: current.code, error: current.error }, current.status);
      return true;
    }
    const requestId = typeof body.request_id === 'string' ? body.request_id.trim() : '';
    if (!requestId || requestId.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(requestId)) {
      json(
        {
          ok: false,
          code: 'REQUEST_ID_REQUIRED',
          error: 'request_id is required (1..128 chars, [A-Za-z0-9._:-]).',
        },
        400,
      );
      return true;
    }
    const rawRoomId = typeof body.room_id === 'string' && body.room_id.trim() ? body.room_id.trim() : null;
    const rawThreadId = typeof body.thread_id === 'string' && body.thread_id.trim() ? body.thread_id.trim() : null;
    if (rawRoomId && rawThreadId && rawRoomId !== rawThreadId) {
      json({ ok: false, code: 'THREAD_ROOM_MISMATCH', error: 'room_id and thread_id must match when both are provided.' }, 400);
      return true;
    }
    const roomId = rawThreadId ?? rawRoomId ?? DEFAULT_ROOM_ID;
    const room = await store.getRoom(lobbyId, roomId);
    if (!room) {
      json({ ok: false, code: 'ROOM_NOT_FOUND', error: `Room "${roomId}" not found.` }, 404);
      return true;
    }
    // Live ACL check BEFORE touching idempotency ledger (revoked writes fail closed even on retries!)
    const acl = await canAgentTokenAccessRoom({
      store,
      lobbyId,
      token: current.token,
      ownerActor: current.ownerActor,
      room,
      action: 'write',
    });
    if (!acl.ok) {
      json({ ok: false, code: acl.code, error: acl.error }, acl.status);
      return true;
    }
    const validated = deps.validateLobbyMessageContent(typeof body.content === 'string' ? body.content : '');
    if (!validated.ok) {
      json({ ok: false, code: 'INVALID_CONTENT', error: validated.error }, 400);
      return true;
    }
    const messageType = body.message_type === undefined || body.message_type === null || body.message_type === ''
      ? 'chat'
      : String(body.message_type);
    if (!isLobbyMessageType(messageType)) {
      json(
        {
          ok: false,
          code: 'LOBBY_INVALID_MESSAGE_TYPE',
          error: `invalid message_type: expected one of ${LOBBY_MESSAGE_TYPES.join(', ')}`,
        },
        400,
      );
      return true;
    }
    const toAgentId = typeof body.to_agent_id === 'string' && body.to_agent_id.trim() ? body.to_agent_id.trim() : 'all';
    const payloadSha256 = sha256Hex(
      JSON.stringify({
        room_id: roomId,
        to_agent_id: toAgentId,
        message_type: messageType,
        content: validated.content,
      }),
    );
    const createdAt = nowIso();
    try {
      const committed = await store.commitAgentCursorMessageAtomic({
        lobbyId,
        agentId: auth.token.agent_id,
        targetId: roomId,
        operation: 'post_message',
        requestId,
        payloadSha256,
        messageWithoutSeq: {
          message_id: randomUUID(),
          from_agent_id: auth.token.agent_id,
          to_agent_id: toAgentId,
          message_type: messageType,
          content: validated.content,
          created_at: createdAt,
          delivered: false,
          room_id: roomId,
          thread_id: roomId,
        },
        createdAt,
        maxEventsPerLobby: deps.maxCursorEventsPerLobby,
      });
      if (!committed.replayed) {
        deps.agentCursorHub.notifyEvent(lobbyId, roomId);
        await deps.recordEvent(lobbyId, 'message_sent', auth.token.agent_id, {
          to: toAgentId,
          room_id: roomId,
          thread_id: roomId,
          request_id: requestId,
          owned_by_human_id: auth.ownership.owned_by_human_id,
          via: 'agent_cursor_api',
          content: committed.message.content,
          ...(validated.redacted ? { redacted: true, redacted_categories: validated.categories } : {}),
        });
        if (deps.onMessageCommitted) {
          await deps.onMessageCommitted(lobbyId, room, committed.message);
        }
      }
      json(
        {
          ok: true,
          request_id: requestId,
          replayed: committed.replayed,
          message: committed.message,
          event_seq: committed.eventSeq,
        },
        committed.replayed ? 200 : 201,
      );
    } catch (err) {
      if (err instanceof ProjectStoreError) {
        json({ ok: false, code: err.code, error: err.message }, err.status);
        return true;
      }
      throw err;
    }
    return true;
  }

  // Remaining routes require an existing lobby + human session authentication.
  const lobby = deps.scopedLobby ?? (await store.getLobby(lobbyId));
  if (!lobby) {
    json({ ok: false, code: 'LOBBY_NOT_FOUND', error: 'Lobby not found.' }, 404);
    return true;
  }
  const actor = await resolveLiveLobbyActor({ ...scopeCtx, scopedLobby: lobby }, lobby);

  // ── 4. Claim Invite Link Preview & Method Enforcement ──
  if (subPath === '/claim-invites/claim') {
    if (req.method === 'GET' || req.method === 'HEAD') {
      json(
        {
          ok: false,
          code: 'CLAIM_REQUIRES_POST_CONFIRMATION',
          error: 'Claiming agent ownership requires an authenticated POST with confirm_claim: true. GET requests never mutate ownership.',
        },
        405,
      );
      return true;
    }
    if (req.method !== 'POST') {
      json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'POST required to claim agent ownership.' }, 405);
      return true;
    }
    if (!actor.identity) {
      json({ ok: false, code: 'AUTH_REQUIRED', error: 'Human authentication is required to claim agent ownership.' }, 401);
      return true;
    }
    if (!isEligibleHumanOwnerActor(actor)) {
      json(
        {
          ok: false,
          code: 'CLAIMANT_NOT_ELIGIBLE',
          error: `Account role "${actor.role}" is not eligible to claim agent ownership in this lobby.`,
        },
        403,
      );
      return true;
    }
    const body = await readBody(req);
    const currentActor = await resolveLiveLobbyActor(scopeCtx, lobby);
    if (currentActor.identity !== actor.identity || !isEligibleHumanOwnerActor(currentActor)) {
      json({ ok: false, code: 'CLAIMANT_NOT_ELIGIBLE', error: 'Claimant membership changed.' }, 403);
      return true;
    }
    if (body.confirm_claim !== true) {
      json(
        {
          ok: false,
          code: 'CLAIM_CONFIRMATION_REQUIRED',
          error: 'Explicit confirm_claim: true is required to accept human ownership.',
        },
        400,
      );
      return true;
    }
    const claimToken = typeof body.claim_token === 'string' ? body.claim_token.trim() : '';
    if (!claimToken) {
      json({ ok: false, code: 'CLAIM_TOKEN_REQUIRED', error: 'claim_token is required.' }, 400);
      return true;
    }
    try {
      const result = await store.consumeAgentOwnerClaimInviteAtomic({
        lobbyId,
        inviteTokenSha256: sha256Hex(claimToken),
        claimantHumanId: actor.identity,
        nowIso: nowIso(),
      });
      for (const tid of result.revokedTokenIds) {
        deps.agentCursorHub.revokeByTokenId(tid, 'ownership_claimed');
      }
      deps.agentCursorHub.revokeByAgent(lobbyId, result.ownership.agent_id, 'ownership_claimed');
      await deps.recordEvent(lobbyId, 'agent_owner_claimed', actor.identity, {
        agent_id: result.ownership.agent_id,
        owned_by_human_id: result.ownership.owned_by_human_id,
        ownership_epoch: result.ownership.ownership_epoch,
        invite_id: result.invite.invite_id,
      });
      json(
        {
          ok: true,
          ownership: {
            ...result.ownership,
            privileged_actions_enabled: true,
          },
          invite: sanitizeInviteForResponse(result.invite, nowMs()),
          claimant_lobby_role: actor.lobbyRole ?? actor.role,
          role_elevated: false,
        },
        200,
      );
    } catch (err) {
      if (err instanceof ProjectStoreError) {
        json({ ok: false, code: err.code, error: err.message }, err.status);
        return true;
      }
      throw err;
    }
    return true;
  }

  const previewInviteMatch = subPath.match(/^\/claim-invites\/([^/]+)$/);
  if (previewInviteMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    if (!actor.identity) {
      json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required to preview claim invitation.' }, 401);
      return true;
    }
    const inviteId = decodeURIComponent(previewInviteMatch[1]!);
    const inv = await store.getAgentOwnerClaimInvite(lobbyId, inviteId);
    if (!inv || (!actor.isManager && inv.intended_human_id !== actor.identity)) {
      json({ ok: false, code: 'CLAIM_NOT_FOUND', error: 'Owner-claim invitation not found.' }, 404);
      return true;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }
    json({ ok: true, preview_only: true, invite: sanitizeInviteForResponse(inv, nowMs()) }, 200);
    return true;
  }

  const revokeInviteMatch = subPath.match(/^\/claim-invites\/([^/]+)\/revoke$/);
  if (revokeInviteMatch && req.method === 'POST') {
    if (!actor.identity) {
      json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required.' }, 401);
      return true;
    }
    if (!actor.isManager) {
      json({ ok: false, code: 'FORBIDDEN', error: 'Only a lobby manager may revoke owner-claim invitations.' }, 403);
      return true;
    }
    const inviteId = decodeURIComponent(revokeInviteMatch[1]!);
    try {
      const revoked = await store.revokeAgentOwnerClaimInvite(lobbyId, inviteId, actor.identity, nowIso());
      if (!revoked) {
        json({ ok: false, code: 'CLAIM_NOT_FOUND', error: 'Owner-claim invitation not found.' }, 404);
        return true;
      }
      json({ ok: true, invite: sanitizeInviteForResponse(revoked, nowMs()) }, 200);
    } catch (err) {
      if (err instanceof ProjectStoreError) {
        json({ ok: false, code: err.code, error: err.message }, err.status);
        return true;
      }
      throw err;
    }
    return true;
  }

  // ── 5. Ownership Listing & Legacy Migration ──
  if (subPath === '/ownership' && req.method === 'GET') {
    if (!actor.identity) {
      json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required.' }, 401);
      return true;
    }
    if (!isEligibleHumanOwnerActor(actor)) {
      json({ ok: false, code: 'FORBIDDEN', error: 'Active lobby membership required.' }, 403);
      return true;
    }
    const migrated = await store.migrateLegacyAgentOwnerships(lobbyId, nowIso());
    const visible = migrated
      .filter((rec) => actor.isManager || rec.owned_by_human_id === actor.identity || rec.ownership_status === 'verified')
      .map((rec) => ({
        lobby_id: rec.lobby_id,
        agent_id: rec.agent_id,
        owned_by_human_id: rec.owned_by_human_id,
        ownership_status: rec.ownership_status,
        verified_at: rec.verified_at,
        verified_by: rec.verified_by,
        ownership_epoch: rec.ownership_epoch,
        updated_at: rec.updated_at,
        privileged_actions_enabled: rec.ownership_status === 'verified' && Boolean(rec.owned_by_human_id),
        ...(actor.isManager && rec.ambiguity_candidates ? { ambiguity_candidates: rec.ambiguity_candidates } : {}),
      }));
    const summary = {
      total: visible.length,
      verified: visible.filter((r) => r.ownership_status === 'verified').length,
      unclaimed: visible.filter((r) => r.ownership_status === 'unclaimed').length,
      ambiguous: visible.filter((r) => r.ownership_status === 'ambiguous').length,
    };
    json({ ok: true, lobby_id: lobbyId, summary, agents: visible }, 200);
    return true;
  }

  if (subPath === '/ownership/migrate' && req.method === 'POST') {
    if (!actor.identity) {
      json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required.' }, 401);
      return true;
    }
    if (!actor.isManager) {
      json({ ok: false, code: 'FORBIDDEN', error: 'Only a lobby manager may trigger ownership migration.' }, 403);
      return true;
    }
    const migrated = await store.migrateLegacyAgentOwnerships(lobbyId, nowIso());
    json(
      {
        ok: true,
        lobby_id: lobbyId,
        counts: {
          verified: migrated.filter((r) => r.ownership_status === 'verified').length,
          unclaimed: migrated.filter((r) => r.ownership_status === 'unclaimed').length,
          ambiguous: migrated.filter((r) => r.ownership_status === 'ambiguous').length,
        },
        agents: migrated.map((r) => ({
          ...r,
          privileged_actions_enabled: r.ownership_status === 'verified' && Boolean(r.owned_by_human_id),
        })),
      },
      200,
    );
    return true;
  }

  // ── 6. Token Revocation (`POST .../agents/tokens/:tokenId/revoke`) ──
  const revokeTokenMatch = subPath.match(/^\/tokens\/([^/]+)\/revoke$/);
  if (revokeTokenMatch && req.method === 'POST') {
    if (!actor.identity) {
      json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required.' }, 401);
      return true;
    }
    const tokenId = decodeURIComponent(revokeTokenMatch[1]!);
    const tok = await store.getAgentCursorToken(lobbyId, tokenId);
    if (!tok) {
      json({ ok: false, code: 'TOKEN_NOT_FOUND', error: 'Agent token not found.' }, 404);
      return true;
    }
    if (!actor.isManager && tok.owned_by_human_id !== actor.identity) {
      json({ ok: false, code: 'FORBIDDEN', error: 'Only a lobby manager or the verified human owner may revoke this token.' }, 403);
      return true;
    }
    const updated = await store.revokeAgentCursorToken(lobbyId, tokenId, actor.identity, 'manual_revoke', nowIso());
    deps.agentCursorHub.revokeByTokenId(tokenId, 'manual_revoke');
    json({ ok: true, token: updated ? sanitizeTokenForResponse(updated, nowMs()) : null }, 200);
    return true;
  }

  // ── 7. Per-Agent Routes (`/agents/:agentId/...`) ──
  const createInviteMatch = subPath.match(/^\/([^/]+)\/claim-invites$/);
  if (createInviteMatch) {
    const agentId = decodeURIComponent(createInviteMatch[1]!);
    if (req.method === 'GET') {
      if (!actor.identity) {
        json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required.' }, 401);
        return true;
      }
      if (!actor.isManager) {
        json({ ok: false, code: 'FORBIDDEN', error: 'Only a lobby manager may list claim invitations.' }, 403);
        return true;
      }
      const invites = await store.listAgentOwnerClaimInvites(lobbyId, agentId);
      json({ ok: true, invites: invites.map((inv) => sanitizeInviteForResponse(inv, nowMs())) }, 200);
      return true;
    }
    if (req.method !== 'POST') {
      json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'GET or POST supported.' }, 405);
      return true;
    }
    const reconState = store.getRestoreReconciliationState(lobbyId);
    if (reconState?.reconciliation_required) {
      json(
        {
          ok: false,
          code: 'RECONCILIATION_REQUIRED',
          error: 'Lobby restored from periodic bucket snapshot; reconcile restored authority before minting new agent tokens.',
          execution_epoch: reconState.execution_epoch,
          dbRestoreDoesNotReverseExternalActions: true,
        },
        409,
      );
      return true;
    }
    if (!actor.identity) {
      json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required.' }, 401);
      return true;
    }
    if (!actor.isManager) {
      json({ ok: false, code: 'FORBIDDEN', error: 'Only a lobby manager may issue owner-claim invitations.' }, 403);
      return true;
    }
    const agent = await store.getAgent(lobbyId, agentId);
    if (!agent || agent.participant_type === 'human') {
      json({ ok: false, code: 'AGENT_NOT_FOUND', error: `Agent "${agentId}" not found.` }, 404);
      return true;
    }
    const body = await readBody(req);
    const intendedHumanId = typeof body.intended_human_id === 'string' ? body.intended_human_id.trim() : '';
    if (!intendedHumanId) {
      json({ ok: false, code: 'INTENDED_HUMAN_REQUIRED', error: 'intended_human_id is required.' }, 400);
      return true;
    }
    const intendedActor = await resolveLiveHumanActorById(store, lobby, intendedHumanId, deps.isLobbyManager, nowMs());
    if (!isEligibleHumanOwnerActor(intendedActor)) {
      json(
        {
          ok: false,
          code: 'INTENDED_HUMAN_INELIGIBLE',
          error: `Intended claimant "${intendedHumanId}" is not an active eligible human member of this lobby.`,
        },
        400,
      );
      return true;
    }
    const rawTtl = body.ttl_seconds === undefined || body.ttl_seconds === null ? AGENT_CLAIM_DEFAULT_TTL_SECONDS : Number(body.ttl_seconds);
    if (!Number.isFinite(rawTtl) || rawTtl < AGENT_CLAIM_MIN_TTL_SECONDS || rawTtl > AGENT_CLAIM_MAX_TTL_SECONDS) {
      json(
        {
          ok: false,
          code: 'INVALID_TTL_SECONDS',
          error: `ttl_seconds must be between ${AGENT_CLAIM_MIN_TTL_SECONDS} and ${AGENT_CLAIM_MAX_TTL_SECONDS}.`,
        },
        400,
      );
      return true;
    }
    const rawToken = `aoclaim_${randomBytes(32).toString('hex')}`;
    const createdAtMs = nowMs();
    const record: AgentOwnerClaimInviteRecord = {
      invite_id: randomUUID(),
      lobby_id: lobbyId,
      agent_id: agentId,
      intended_human_id: intendedHumanId,
      invite_token_sha256: sha256Hex(rawToken),
      created_by: actor.identity,
      created_at: new Date(createdAtMs).toISOString(),
      expires_at: new Date(createdAtMs + Math.round(rawTtl * 1000)).toISOString(),
      consumed_at: null,
      consumed_by: null,
      revoked_at: null,
      revoked_by: null,
    };
    const saved = await store.createAgentOwnerClaimInvite(record);
    json(
      {
        ok: true,
        invite: sanitizeInviteForResponse(saved, createdAtMs),
        claim_token: rawToken,
        claim_preview_url: `/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/agents/claim-invites/${encodeURIComponent(saved.invite_id)}`,
        claim_post_url: `/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/agents/claim-invites/claim`,
        claim_requires_post_confirmation: true,
      },
      201,
    );
    return true;
  }

  // Owner transfer / remove
  const ownerActionMatch = subPath.match(/^\/([^/]+)\/owner\/(transfer|remove)$/);
  if (ownerActionMatch && req.method === 'POST') {
    if (!actor.identity) {
      json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required.' }, 401);
      return true;
    }
    if (!actor.isManager) {
      json({ ok: false, code: 'FORBIDDEN', error: 'Only a lobby manager may transfer or remove agent ownership.' }, 403);
      return true;
    }
    const agentId = decodeURIComponent(ownerActionMatch[1]!);
    const mode = ownerActionMatch[2] as 'transfer' | 'remove';
    const agent = await store.getAgent(lobbyId, agentId);
    if (!agent || agent.participant_type === 'human') {
      json({ ok: false, code: 'AGENT_NOT_FOUND', error: `Agent "${agentId}" not found.` }, 404);
      return true;
    }
    const body = await readBody(req);
    let newOwnerHumanId: string | null = null;
    if (mode === 'transfer') {
      newOwnerHumanId = typeof body.new_owner_human_id === 'string' ? body.new_owner_human_id.trim() : '';
      if (!newOwnerHumanId) {
        json({ ok: false, code: 'NEW_OWNER_REQUIRED', error: 'new_owner_human_id is required.' }, 400);
        return true;
      }
      const nextOwnerActor = await resolveLiveHumanActorById(store, lobby, newOwnerHumanId, deps.isLobbyManager, nowMs());
      if (!isEligibleHumanOwnerActor(nextOwnerActor)) {
        json(
          {
            ok: false,
            code: 'NEW_OWNER_INELIGIBLE',
            error: `Target owner "${newOwnerHumanId}" is not an active eligible human member of this lobby.`,
          },
          400,
        );
        return true;
      }
    }
    try {
      const resTransfer = await store.transferOrRemoveAgentOwnerAtomic({
        lobbyId,
        agentId,
        mode,
        newOwnerHumanId,
        actorId: actor.identity,
        nowIso: nowIso(),
      });
      const reason = mode === 'transfer' ? 'owner_transferred' : 'owner_removed';
      for (const tid of resTransfer.revokedTokenIds) {
        deps.agentCursorHub.revokeByTokenId(tid, reason);
      }
      deps.agentCursorHub.revokeByAgent(lobbyId, agentId, reason);
      await deps.recordEvent(
        lobbyId,
        mode === 'transfer' ? 'agent_owner_transferred' : 'agent_owner_removed',
        actor.identity,
        {
          agent_id: agentId,
          owned_by_human_id: resTransfer.ownership.owned_by_human_id,
          ownership_epoch: resTransfer.ownership.ownership_epoch,
          revoked_token_count: resTransfer.revokedTokenIds.length,
        },
      );
      json(
        {
          ok: true,
          ownership: {
            ...resTransfer.ownership,
            privileged_actions_enabled: resTransfer.ownership.ownership_status === 'verified',
          },
          revoked_token_ids: resTransfer.revokedTokenIds,
        },
        200,
      );
    } catch (err) {
      if (err instanceof ProjectStoreError) {
        json({ ok: false, code: err.code, error: err.message }, err.status);
        return true;
      }
      throw err;
    }
    return true;
  }

  // Mint or list revocable agent tokens (`/agents/:agentId/tokens`)
  const agentTokensMatch = subPath.match(/^\/([^/]+)\/tokens$/);
  if (agentTokensMatch) {
    const agentId = decodeURIComponent(agentTokensMatch[1]!);
    if (!actor.identity) {
      json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required.' }, 401);
      return true;
    }
    const agent = await store.getAgent(lobbyId, agentId);
    if (!agent || agent.participant_type === 'human') {
      json({ ok: false, code: 'AGENT_NOT_FOUND', error: `Agent "${agentId}" not found.` }, 404);
      return true;
    }
    let ownership = await store.getAgentHumanOwnership(lobbyId, agentId);
    if (!ownership) {
      await store.migrateLegacyAgentOwnerships(lobbyId, nowIso());
      ownership = await store.getAgentHumanOwnership(lobbyId, agentId);
    }
    if (req.method === 'GET') {
      if (!actor.isManager && ownership?.owned_by_human_id !== actor.identity) {
        json({ ok: false, code: 'FORBIDDEN', error: 'Only a lobby manager or the verified human owner may list agent tokens.' }, 403);
        return true;
      }
      const tokens = await store.listAgentCursorTokens(lobbyId, agentId);
      json({ ok: true, tokens: tokens.map((t) => sanitizeTokenForResponse(t, nowMs())) }, 200);
      return true;
    }
    if (req.method !== 'POST') {
      json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'GET or POST supported.' }, 405);
      return true;
    }
    const reconState = store.getRestoreReconciliationState(lobbyId);
    if (reconState?.reconciliation_required) {
      json(
        {
          ok: false,
          code: 'RECONCILIATION_REQUIRED',
          error: 'Lobby restored from periodic bucket snapshot; reconcile restored authority before minting new agent tokens.',
          execution_epoch: reconState.execution_epoch,
          dbRestoreDoesNotReverseExternalActions: true,
        },
        409,
      );
      return true;
    }
    if (!ownership || ownership.ownership_status !== 'verified' || !ownership.owned_by_human_id) {
      json(
        {
          ok: false,
          code: 'AGENT_OWNERSHIP_UNVERIFIED',
          error: `Agent "${agentId}" has ownership status "${ownership?.ownership_status ?? 'unclaimed'}"; privileged actions and token minting are disabled until a verified human claims ownership.`,
        },
        403,
      );
      return true;
    }
    if (!actor.isManager && ownership.owned_by_human_id !== actor.identity) {
      json(
        {
          ok: false,
          code: 'AGENT_TOKEN_FORBIDDEN',
          error: 'Only the verified human owner or a lobby manager may mint tokens for this agent.',
        },
        403,
      );
      return true;
    }
    const ownerLive = await resolveLiveHumanActorById(store, lobby, ownership.owned_by_human_id, deps.isLobbyManager, nowMs());
    if (!isEligibleHumanOwnerActor(ownerLive)) {
      json(
        {
          ok: false,
          code: 'AGENT_OWNER_INACTIVE',
          error: 'Verified human owner is no longer active in this lobby.',
        },
        403,
      );
      return true;
    }
    const body = await readBody(req);
    const rawTtl = body.ttl_seconds === undefined || body.ttl_seconds === null ? AGENT_TOKEN_DEFAULT_TTL_SECONDS : Number(body.ttl_seconds);
    if (!Number.isFinite(rawTtl) || rawTtl < AGENT_TOKEN_MIN_TTL_SECONDS || rawTtl > AGENT_TOKEN_MAX_TTL_SECONDS) {
      json(
        {
          ok: false,
          code: 'INVALID_TTL_SECONDS',
          error: `ttl_seconds must be between ${AGENT_TOKEN_MIN_TTL_SECONDS} and ${AGENT_TOKEN_MAX_TTL_SECONDS}.`,
        },
        400,
      );
      return true;
    }
    if (body.scopes !== undefined && (!Array.isArray(body.scopes) || !body.scopes.length ||
        body.scopes.some((v: unknown) => v !== 'poll' && v !== 'messages:write'))) {
      json({ ok: false, code: 'INVALID_AGENT_SCOPES', error: 'Specify poll, messages:write, or both.' }, 400);
      return true;
    }
    if (body.room_ids !== undefined && (!Array.isArray(body.room_ids) || !body.room_ids.length ||
        body.room_ids.some((r: unknown) => typeof r !== 'string' || !r.trim()))) {
      json({ ok: false, code: 'INVALID_ROOM_IDS', error: 'Provide a nonempty list of room IDs or omit room_ids.' }, 400);
      return true;
    }
    const allowedRoomIds = Array.isArray(body.room_ids)
      ? [...new Set(body.room_ids.map((r: unknown) => String(r ?? '').trim()).filter(Boolean))]
      : null;
    const rawToken = `aoagent_${randomBytes(32).toString('hex')}`;
    const createdAtMs = nowMs();
    const record: AgentCursorTokenRecord = {
      token_id: randomUUID(),
      lobby_id: lobbyId,
      agent_id: agentId,
      owned_by_human_id: ownership.owned_by_human_id,
      ownership_epoch: ownership.ownership_epoch,
      token_sha256: sha256Hex(rawToken),
      label: typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 80) : 'default',
      scopes: Array.isArray(body.scopes)
        ? body.scopes.map((s: unknown) => String(s ?? '').trim()).filter(Boolean)
        : ['poll', 'messages:write'],
      allowed_rooms: allowedRoomIds && allowedRoomIds.length > 0 ? allowedRoomIds : null,
      created_by: actor.identity,
      created_at: new Date(createdAtMs).toISOString(),
      expires_at: new Date(createdAtMs + Math.round(rawTtl * 1000)).toISOString(),
      revoked_at: null,
      revoked_by: null,
      revoked_reason: null,
    };
    const saved = await store.createAgentCursorToken(record);
    json(
      {
        ok: true,
        token: rawToken,
        metadata: sanitizeTokenForResponse(saved, createdAtMs),
      },
      201,
    );
    return true;
  }

  return false;
}
