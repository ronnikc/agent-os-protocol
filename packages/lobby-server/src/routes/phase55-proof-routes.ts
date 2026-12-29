// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 55 (Sprint 55.0.3) — Hosted Proof Pack v2 & Three-Supplier Comparison Routes.
 *
 * Security invariants:
 * - Enforces live per-request 6-role RBAC via `resolveLiveLobbyActor`.
 * - Revoked/expired sessions always receive `403 FORBIDDEN`.
 * - Private lobbies refuse unauthenticated reads (`401 AUTH_REQUIRED`) and non-members (`403 FORBIDDEN`).
 * - Public lobbies allow read-only `GET /proof-pack-v2` (zero private lobby/customer data).
 * - `POST /supplier-comparison/evaluate` requires an active authenticated member (`member`/`approver`/`admin`/`owner`),
 *   refuses unauthenticated (`401`) and guest/observer (`403`) callers, and binds `ownerId` strictly to `actor.identity`.
 */

import type { IncomingMessage } from 'node:http';
import {
  getV8ProofCatalog,
  evaluateThreeSupplierComparison,
  SupplierComparisonError,
  type ApprovedSupplierSourceInput,
  type LobbySession,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import { resolveLiveLobbyActor } from './project-scope.js';

export interface HostedPhase55RouteContext {
  path: string;
  req: IncomingMessage;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
}

export async function handleHostedPhase55ProofRoutes(
  ctx: HostedPhase55RouteContext,
): Promise<boolean> {
  const proofMatch = ctx.path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/proof-pack-v2$/);
  const evalMatch = ctx.path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/supplier-comparison\/evaluate$/);
  if (!proofMatch && !evalMatch) return false;

  let lobbyId: string;
  try { lobbyId = decodeURIComponent((proofMatch ?? evalMatch)![1]!); }
  catch { ctx.json({ ok: false, code: 'INVALID_LOBBY_ID' }, 400); return true; }
  if (!lobbyId || /[\\/\p{Cc}]/u.test(lobbyId) || (ctx.scopedLobby && ctx.scopedLobby.lobby_id !== lobbyId)) {
    ctx.json({ ok: false, code: 'INVALID_LOBBY_ID' }, 400);
    return true;
  }
  const lobby = await ctx.store.getLobby(lobbyId);
  if (!lobby) {
    ctx.json({ ok: false, code: 'LOBBY_NOT_FOUND', error: `Lobby "${lobbyId}" not found.` }, 404);
    return true;
  }

  const actor = await resolveLiveLobbyActor(
    {
      store: ctx.store,
      scopedLobby: lobby,
      isVerifiedPlatformAdminReq: ctx.isVerifiedPlatformAdminReq,
      verifiedAdminIdentity: ctx.verifiedAdminIdentity,
      sessionIdentity: ctx.sessionIdentity,
      isLobbyManager: ctx.isLobbyManager,
    },
    lobby,
  );
  if (actor.role === 'revoked' || actor.role === 'expired') {
    ctx.json({ ok: false, code: 'FORBIDDEN', error: 'Revoked or expired session cannot access Proof Pack endpoints.' }, 403);
    return true;
  }

  if (proofMatch && ctx.req.method === 'GET') {
    if (lobby.visibility !== 'public') {
      if (!actor.identity) {
        ctx.json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required for private lobby.' }, 401);
        return true;
      }
      if (!actor.isMember && !actor.isManager) {
        ctx.json({ ok: false, code: 'FORBIDDEN', error: 'Membership required for private lobby.' }, 403);
        return true;
      }
    }
    ctx.json({ ok: true, lobbyId, visibility: lobby.visibility, ...getV8ProofCatalog() });
    return true;
  }

  if (evalMatch && ctx.req.method === 'POST') {
    if (!actor.identity) {
      ctx.json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required to evaluate supplier comparisons.' }, 401);
      return true;
    }
    if (!actor.isMember && !actor.isManager) {
      ctx.json({ ok: false, code: 'FORBIDDEN', error: 'Active member role required to evaluate supplier comparisons.' }, 403);
      return true;
    }
    try {
      const body = await ctx.readBody(ctx.req, 262_144);
      // Authorization may have changed while an upload was in flight.
      const live = await ctx.store.getLobby(lobbyId);
      const current = live && await resolveLiveLobbyActor({ ...ctx, scopedLobby: live }, live);
      const member = await ctx.store.getMember(lobbyId, actor.identity);
      if (!live || live.status !== 'active' || !current || current.identity !== actor.identity ||
          !current.isMember || (member && (member.status !== 'active' ||
          (member.expires_at && !(Date.parse(member.expires_at) > Date.now())) ||
          !['owner','admin','operator','approver','boss','contributor','agent'].includes(member.role))) ||
          (!member && !current.isManager) || body.projectId !== undefined || body.taskId !== undefined || body.ownerId !== undefined) {
        ctx.json({ ok: false, code: 'FORBIDDEN', error: 'Active membership and server-assigned lobby scope required.' }, 403);
        return true;
      }
      const projectId = `lobby:${lobbyId}`;
      const taskId = 'task-hosted-supplier-comparison';
      const rawSources = Array.isArray(body.sources) ? (body.sources as ApprovedSupplierSourceInput[]) : [];
      const boundSources: ApprovedSupplierSourceInput[] = rawSources.map((s) => ({
        ...s,
        approvedBy: s && s.approved === true ? actor.identity! : '',
      }));
      const comparison = evaluateThreeSupplierComparison({
        projectId,
        taskId,
        ownerId: actor.identity,
        worker: {
          account_id: actor.identity,
          agent_id: 'agent-procurement-analyst',
          model_id: 'deterministic-hosted-comparator',
          display_name: 'Procurement Analyst (Hosted)',
          runtime_profile: 'hosted-text',
        },
        sources: boundSources,
      });
      ctx.json({ ok: true, comparison }, 200);
    } catch (err: unknown) {
      if (err instanceof SupplierComparisonError) {
        ctx.json({ ok: false, code: err.code, error: err.message }, err.httpStatus);
      } else {
        ctx.json(
          { ok: false, code: 'INVALID_SUPPLIER_SOURCE', error: 'Invalid supplier comparison input.' },
          400,
        );
      }
    }
    return true;
  }

  ctx.json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed.' }, 405);
  return true;
}
