// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 62 (Sprint 62.0.3 / V9-23) — Hosted Proof Pack v3 Read-Only Routes.
 *
 * Exposes:
 * - `GET /api/v1/agent-lobby/proof-pack-v3` (public read-only, `Cache-Control: no-store`,
 *   zero tenant/lobby/private state — strictly hash-pinned public Proof Pack v3 catalog).
 * - `GET /api/v1/agent-lobby/lobbies/:lobbyId/proof-pack-v3` (lobby-scoped live 6-role RBAC
 *   via `resolveLiveLobbyActor`, `Cache-Control: private, no-store`: refuses revoked/expired
 *   sessions `403`, private unauth `401`, private non-members `403`, allows public read-only `200`).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { getV9ProofCatalog, type LobbySession } from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import { resolveLiveLobbyActor } from './project-scope.js';

export interface HostedPhase62RouteContext {
  path: string;
  req: IncomingMessage;
  res: ServerResponse;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  json: (data: unknown, status?: number) => void;
}

export async function handleHostedPhase62ProofRoutes(
  ctx: HostedPhase62RouteContext,
): Promise<boolean> {
  // 1. Public unauthenticated read-only catalog endpoint (zero tenant/lobby state)
  if (ctx.path === '/api/v1/agent-lobby/proof-pack-v3') {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.req.method !== 'GET') {
      ctx.json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Only GET is permitted on Proof Pack v3.' }, 405);
      return true;
    }
    ctx.json({ ok: true, scope: 'public_readonly', ...getV9ProofCatalog() }, 200);
    return true;
  }

  // 2. Lobby-scoped Proof Pack v3 endpoint enforcing live 6-role RBAC
  const lobbyMatch = ctx.path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/proof-pack-v3$/);
  if (!lobbyMatch) return false;

  ctx.res.setHeader('Cache-Control', 'private, no-store');

  let lobbyId: string;
  try {
    lobbyId = decodeURIComponent(lobbyMatch[1]!);
  } catch {
    ctx.json({ ok: false, code: 'INVALID_LOBBY_ID' }, 400);
    return true;
  }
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
    ctx.json({ ok: false, code: 'FORBIDDEN', error: 'Revoked or expired session cannot access Proof Pack v3.' }, 403);
    return true;
  }

  if (ctx.req.method !== 'GET') {
    ctx.json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed.' }, 405);
    return true;
  }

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

  ctx.json({ ok: true, lobbyId, visibility: lobby.visibility, ...getV9ProofCatalog() }, 200);
  return true;
}
