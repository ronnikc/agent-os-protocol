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
  InlineMarkupError,
  MultiMachineCoordinatorQueue,
  buildCanonicalDecisionSummary,
  validateInlineImageMarkup,
  type LobbySession,
  type ProviderQuotaInput,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import { resolveLiveLobbyActor } from './project-scope.js';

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

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const pendingApprovals = (await ctx.store.listLobbyRequests(lobbyId)).filter((r) => r.status === 'pending');
    const showDetailed = actor.isMember || actor.isManager;

    const providerQuotas: ProviderQuotaInput[] = showDetailed
      ? [
          {
            provider_id: 'hosted-gateway',
            label: 'Hosted Model Policy',
            limit_status: {
              value: 'Browse-Only $0 default (explicit spend approval required)',
              freshness: 'reported',
              source: 'hosted-lobby-policy',
              observed_at: now,
            },
            remaining: {
              value: null,
              freshness: 'unavailable',
              source: 'provider-header-absent',
              observed_at: null,
              note: 'Provider remaining quota header not reported on this lobby.',
            },
            reset_at: {
              value: null,
              freshness: 'unavailable',
              source: 'provider-header-absent',
              observed_at: null,
              note: 'Reset window omitted when provider exposes no reset header.',
            },
          },
        ]
      : [];

    const summary = buildCanonicalDecisionSummary({
      surface: 'hosted',
      nowMs,
      pendingDecisions: showDetailed
        ? pendingApprovals.slice(0, 10).map((ap) => ({
            decision_id: ap.request_id,
            kind: 'approval',
            title: ap.title || 'Pending Approval',
            summary: ap.description || 'Human approval required',
            request_id: ap.request_id,
            target_view: 'approvals',
            action_label: 'Review approval',
            action_path: `/panel/?lobby=${encodeURIComponent(lobbyId)}#approvals`,
            requested_at: ap.created_at || now,
          }))
        : [],
      activeRuns: [],
      confirmedSpendUsd: {
        value: showDetailed ? 0 : null,
        freshness: showDetailed ? 'reported' : 'unavailable',
        source: showDetailed ? 'hosted-ledger' : 'redacted-guest',
        observed_at: showDetailed ? now : null,
      },
      reservedSpendUsd: {
        value: showDetailed ? 0 : null,
        freshness: showDetailed ? 'reported' : 'unavailable',
        source: showDetailed ? 'hosted-ledger' : 'redacted-guest',
        observed_at: showDetailed ? now : null,
      },
      providerQuotas,
      gpuThermal: {
        value: null,
        freshness: 'unavailable',
        source: 'hosted-server',
        observed_at: null,
        note: 'Hosted server has no local laptop GPU thermal sensor.',
      },
      backgroundPaused: false,
      walletMode: 'browse_only_zero',
      walletAutomaticSpendUsd: 0,
    });

    ctx.json(
      {
        ok: true,
        lobbyId,
        mobileParitySchema: 'agent-os/mobile-quota-parity/v1',
        redactedForGuest: !showDetailed,
        summary,
      },
      200,
    );
    return true;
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
    try {
      const body = await ctx.readBody(ctx.req, 10 * 1024 * 1024);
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
        ctx.json({ ok: false, code: 'INVALID_MARKUP_INPUT', error: String(err) }, 400);
      }
    }
    return true;
  }

  return false;
}
