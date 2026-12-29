// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 54 (Sprint 54.0.3 / P22 + P24 + P26) — Hosted Mobile Quota Parity,
 * Coordinator Queue Summary & Inline Markup Validation Routes.
 *
 * Security invariants:
 * - Enforces live per-request 6-role RBAC via `resolveLiveLobbyActor`.
 * - Private lobbies require authentication (`401 AUTH_REQUIRED`) and active membership (`403 FORBIDDEN`).
 * - Public lobbies allow unauthenticated read-only redacted quota/spend summaries (`Browse only · $0`).
 * - Coordinator queue snapshots NEVER expose `leaseToken`s; non-managers receive summary counts only.
 * - Inline image markup validation enforces strict PNG/JPEG/WebP allowlist (415 on SVG), PNG magic
 *   bytes, and secret/prompt-injection scrubbing.
 */

import type { IncomingMessage } from 'node:http';
import {
  sanitizeInlineCallout, InlineMarkupError,
  MultiMachineCoordinatorQueue,
  normalizeLobbyThread,
  validateInlineImageMarkup,
  type LobbySession,
  type CanonicalDecisionSummary,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import { handleObservabilityRoutes } from './observability-routes.js';
import { canActorAccessRoom } from './room-access.js';
import { resolveAndAuthorizeProjectScope, resolveLiveLobbyActor } from './project-scope.js';

export type HostedPhase54QueueMap = Map<string, MultiMachineCoordinatorQueue>;

export function createHostedPhase54QueueMap(): HostedPhase54QueueMap {
  return new Map<string, MultiMachineCoordinatorQueue>();
}

export interface HostedPhase54RouteContext {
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
  queuesByLobby: Map<string, MultiMachineCoordinatorQueue>;
}

function getLobbyQueue(map: Map<string, MultiMachineCoordinatorQueue>, lobbyId: string): MultiMachineCoordinatorQueue {
  let q = map.get(lobbyId);
  if (!q) {
    q = new MultiMachineCoordinatorQueue();
    map.set(lobbyId, q);
  }
  return q;
}

export async function handleHostedPhase54FlowRoutes(
  ctx: HostedPhase54RouteContext,
): Promise<boolean> {
  const quotaMatch = ctx.path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/mobile-quota-summary$/);
  const queueMatch = ctx.path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/coordinator-queue$/);
  const markupMatch = ctx.path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/threads\/([^/]+)\/markup-validate$/);

  if (!quotaMatch && !queueMatch && !markupMatch) return false;

  const lobbyId = decodeURIComponent((quotaMatch ?? queueMatch ?? markupMatch)![1]!);
  const lobby = ctx.scopedLobby?.lobby_id === lobbyId ? ctx.scopedLobby : await ctx.store.getLobby(lobbyId);
  if (!lobby) {
    ctx.json({ ok: false, code: 'LOBBY_NOT_FOUND', error: `Lobby "${lobbyId}" not found.` }, 404);
    return true;
  }

  const scope = {
    store: ctx.store, scopedLobby: lobby,
    isVerifiedPlatformAdminReq: ctx.isVerifiedPlatformAdminReq,
    verifiedAdminIdentity: ctx.verifiedAdminIdentity, sessionIdentity: ctx.sessionIdentity,
    isLobbyManager: ctx.isLobbyManager,
  };
  const actor = await resolveLiveLobbyActor(scope, lobby);
  if (actor.role === 'revoked' || actor.role === 'expired') {
    ctx.json({ ok: false, code: 'FORBIDDEN' }, 403);
    return true;
  }

  // 1. GET /mobile-quota-summary (P26 — Mobile 390px & Companion canonical quota/usage parity)
  if (quotaMatch) {
    if (ctx.req.method !== 'GET') {
      ctx.json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'GET required.' }, 405);
      return true;
    }
    const isPublic = lobby.visibility === 'public';
    if (!isPublic && !actor.identity) {
      ctx.json({ ok: false, code: 'AUTH_REQUIRED', error: 'Sign in required to view private lobby quota summary.' }, 401);
      return true;
    }
    if (!isPublic && !actor.isMember && !actor.isManager) {
      ctx.json({ ok: false, code: 'FORBIDDEN', error: 'Lobby membership required.' }, 403);
      return true;
    }

    // Project the canonical, scoped summary. Never return request text or unrelated
    // task data merely because the mobile view needs spend totals.
    return handleObservabilityRoutes({
      req: ctx.req, scopedLobby: lobby, store: ctx.store, scopeCtx: scope,
      path: '/api/v1/agent-lobby/lobbies/' + encodeURIComponent(lobbyId) + '/decision-summary',
      json(data, status) {
        const { summary } = data as { summary?: CanonicalDecisionSummary };
        if (!summary) return ctx.json(data, status);
        ctx.json({ ok: true, lobbyId, mobileParitySchema: 'agent-os/mobile-quota-parity/v1',
          redactedForGuest: !actor.isMember && !actor.isManager,
          summary: { spend_and_quota: summary.spend_and_quota, safety_controls: summary.safety_controls } }, 200);
      },
    });
  }

  // 2. GET /coordinator-queue (P22 — Multi-machine queue summary; never exposes leaseToken)
  if (queueMatch) {
    if (ctx.req.method !== 'GET') {
      ctx.json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'GET required.' }, 405);
      return true;
    }
    if (!actor.identity) {
      ctx.json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required.' }, 401);
      return true;
    }
    if (!actor.isMember && !actor.isManager) {
      ctx.json({ ok: false, code: 'FORBIDDEN', error: 'Lobby membership required.' }, 403);
      return true;
    }
    const queue = getLobbyQueue(ctx.queuesByLobby, lobbyId);
    const snap = queue.getPublicSnapshot();
    if (!actor.isManager) {
      ctx.json(
        {
          ok: true,
          lobbyId,
          canManageQueue: false,
          summary: snap.summary,
        },
        200,
      );
      return true;
    }
    ctx.json({ ok: true, lobbyId, canManageQueue: true, queue: snap }, 200);
    return true;
  }

  // 3. POST /threads/:threadId/markup-validate (P24 — Hosted inline image markup validator)
  if (markupMatch) {
    if (ctx.req.method !== 'POST') {
      ctx.json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'POST required.' }, 405);
      return true;
    }
    if (!actor.identity) {
      ctx.json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required.' }, 401);
      return true;
    }
    if (!actor.isMember && !actor.isManager) {
      ctx.json({ ok: false, code: 'FORBIDDEN', error: 'Active lobby membership required.' }, 403);
      return true;
    }
    const threadId = decodeURIComponent(markupMatch[2]!);
    const room = await ctx.store.getRoom(lobbyId, threadId);
    if (!room || room.lobby_id !== lobbyId || !canActorAccessRoom(room, actor)) {
      ctx.json({ ok: false, code: 'THREAD_SCOPE_DENIED' }, 403);
      return true;
    }
    const thread = normalizeLobbyThread(room, lobby.visibility);
    if (thread.thread_id !== threadId || thread.status === 'archived' || lobby.status !== 'active') {
      ctx.json({ ok: false, code: 'THREAD_READ_ONLY' }, 409);
      return true;
    }
    if (thread.project_id) {
      const auth = await resolveAndAuthorizeProjectScope(scope, {
        lobbyId, projectId: thread.project_id, threadId, action: 'write',
      });
      if (!auth.ok || auth.redacted || auth.project.status !== 'active') {
        ctx.json({ ok: false, code: 'PROJECT_WRITE_DENIED' }, 403);
        return true;
      }
    }
    try {
      const body = await ctx.readBody(ctx.req, 12 * 1024 * 1024);
      if (typeof body.callout === 'string') {
        ctx.json({ ok: true, text: sanitizeInlineCallout(body.callout) }, 200);
        return true;
      }
      const artifact = validateInlineImageMarkup({
        threadId,
        sourceArtifactId: String(body.sourceArtifactId || ''),
        sourceMimeType: String(body.sourceMimeType || ''),
        sourceSha256: String(body.sourceSha256 || ''),
        imageWidth: Number(body.imageWidth),
        imageHeight: Number(body.imageHeight),
        operations: Array.isArray(body.operations) ? body.operations : [],
        annotatedPngBase64: String(body.annotatedPngBase64 || ''),
        followUpNote: body.followUpNote ? String(body.followUpNote) : undefined,
      });
      ctx.json({ ok: true, artifact }, 200);
    } catch (err) {
      if (err instanceof InlineMarkupError) {
        ctx.json({ ok: false, code: err.code, error: err.message }, err.status);
      } else {
        ctx.json({ ok: false, code: 'INVALID_MARKUP_INPUT', error: 'Invalid markup.' }, 400);
      }
    }
    return true;
  }

  return false;
}
