// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 48 / Sprint 48.0.1 — Hosted Revision-Pinned Event History, Offline PR #827 Replay &
 * Authenticated Rate-Limited Public PR Check Routes (`/api/v1/agent-lobby/event-history/*`).
 *
 * Security invariants:
 * - Bundled offline PR #827 replay (`GET .../replay-827`) requires zero auth, zero credentials,
 *   and zero outbound network calls.
 * - Live PR inspection (`POST .../check-pr`) NEVER acts as an unauthenticated outbound proxy:
 *   anonymous callers receive `401 AUTH_REQUIRED_FOR_LIVE_PR_CHECK` and are directed to the
 *   offline PR #827 replay. Authenticated callers are rate-limited and restricted strictly to
 *   exact `https://github.com/<owner>/<repo>/pull/<number>` URLs with `redirect: 'error'`.
 */

import type { IncomingMessage } from 'node:http';
import {
  buildPr827ReplayScenario,
  checkPublicGitHubPr,
  reconcileEventHistory,
  validatePublicGithubPrUrl,
  type Pr827ReplayMode,
  type PrEtagCacheEntry,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';

export interface HostedEventHistoryRouteContext {
  path: string;
  url: URL;
  req: IncomingMessage;
  store: LobbyStore;
  authenticatedIdentity: string | null;
  authorizedLobbyId?: string | null;
  readBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  json: (data: unknown, status?: number) => void;
  fetchImpl?: typeof fetch;
  githubApiBaseUrl?: string;
  etagCache?: Map<string, PrEtagCacheEntry>;
  rateLimitState?: Map<string, number[]>;
  nowMs?: () => number;
}

const MAX_HOSTED_PR_CHECKS_PER_MINUTE = 15;
const RATE_WINDOW_MS = 60_000;

function checkHostedPrRateLimit(
  rateMap: Map<string, number[]>,
  actorKey: string,
  now: number,
): { allowed: boolean; retryAfterSec: number } {
  for (const [key, times] of rateMap) {
    if (!times.length || now - times[times.length - 1]! >= RATE_WINDOW_MS) rateMap.delete(key);
  }
  const prev = (rateMap.get(actorKey) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (prev.length >= MAX_HOSTED_PR_CHECKS_PER_MINUTE) {
    const oldest = prev[0]!;
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - oldest)) / 1000)) };
  }
  prev.push(now);
  rateMap.set(actorKey, prev);
  return { allowed: true, retryAfterSec: 0 };
}

export async function handleEventHistoryRoutes(ctx: HostedEventHistoryRouteContext): Promise<boolean> {
  const { path, url, req, store, authenticatedIdentity, readBody, json } = ctx;

  if (path === '/api/v1/agent-lobby/event-history/replay-827' && req.method === 'GET') {
    const rawMode = (url.searchParams.get('mode') || 'forward').trim();
    const mode: Pr827ReplayMode =
      rawMode === 'out_of_order' || rawMode === 'reversed' ? rawMode : 'forward';
    const stepRaw = url.searchParams.get('step');
    const step = stepRaw && /^\d+$/.test(stepRaw) ? Number.parseInt(stepRaw, 10) : undefined;
    const includeProbes = url.searchParams.get('include_probes') === '1';
    const replay = buildPr827ReplayScenario(mode, step, { includeLiveHealthProbes: includeProbes });
    json({ ok: true, ...replay }, 200);
    return true;
  }

  if (path === '/api/v1/agent-lobby/event-history/observations' && req.method === 'GET') {
    const lobbyId = ctx.authorizedLobbyId;
    const subjectId = url.searchParams.get('subject_id')?.trim() || undefined;
    if (!authenticatedIdentity) {
      json(
        {
          ok: false,
          code: 'AUTH_REQUIRED_FOR_OBSERVATIONS',
          error: 'Sign in to read workspace event observations, or inspect the bundled offline PR #827 replay.',
        },
        401,
      );
      return true;
    }
    if (!lobbyId) {
      json({ ok: false, code: 'LOBBY_MEMBERSHIP_REQUIRED', error: 'Active lobby membership required.' }, 403);
      return true;
    }
    const observations = await store.listEventObservations(lobbyId, subjectId);
    const reconciled = subjectId
      ? reconcileEventHistory({
          subject_kind: 'pr',
          subject_id: subjectId,
          observations,
          connectivity: url.searchParams.get('offline') === '1' ? 'offline' : 'online',
          now_ms: (ctx.nowMs ?? Date.now)(),
        })
      : null;
    json({ ok: true, lobby_id: lobbyId, subject_id: subjectId ?? null, observations, reconciled }, 200);
    return true;
  }

  if (path === '/api/v1/agent-lobby/event-history/check-pr' && req.method === 'POST') {
    if (!authenticatedIdentity) {
      json(
        {
          ok: false,
          code: 'AUTH_REQUIRED_FOR_LIVE_PR_CHECK',
          error:
            'Live GitHub PR checks on Hosted require an authenticated session. Open the bundled offline PR #827 replay with zero setup or sign in first.',
        },
        401,
      );
      return true;
    }
    const rateMap = ctx.rateLimitState ?? new Map<string, number[]>();
    const rl = checkHostedPrRateLimit(rateMap, authenticatedIdentity, (ctx.nowMs ?? Date.now)());
    if (!rl.allowed) {
      json(
        {
          ok: false,
          code: 'HOSTED_PR_CHECK_RATE_LIMITED',
          error: `Rate limit exceeded. Retry in ${rl.retryAfterSec}s or use the offline PR #827 replay.`,
          retry_after_sec: rl.retryAfterSec,
        },
        429,
      );
      return true;
    }

    const body = await readBody(req);
    const prUrl = String(body.pr_url ?? body.prUrl ?? '').trim();
    const valid = validatePublicGithubPrUrl(prUrl);
    if (!valid.ok) {
      json({ ok: false, code: valid.code, error: valid.error }, 400);
      return true;
    }
    const lobbyId = ctx.authorizedLobbyId;
    if (!lobbyId || [body.lobby_id, body.lobbyId].some(id => id !== undefined && id !== lobbyId)) {
      json({ ok: false, code: 'LOBBY_MEMBERSHIP_REQUIRED', error: 'Select your active lobby before requesting a check.' }, 403);
      return true;
    }
    const result = await checkPublicGitHubPr({
      prUrl: valid.canonicalUrl,
      fetchImpl: ctx.fetchImpl,
      apiBaseUrl: ctx.githubApiBaseUrl,
      cache: ctx.etagCache,
      now: ctx.nowMs ? () => new Date(ctx.nowMs!()) : undefined,
    });
    if (result.ok && result.observations.length > 0) {
      for (const obs of result.observations) {
        await store.upsertEventObservation(lobbyId, obs);
      }
    }
    const status = result.ok ? 200 : result.code === 'GITHUB_RATE_LIMITED' ? 429 : result.code === 'PR_NOT_FOUND' ? 404 : 502;
    json(result, status);
    return true;
  }

  return false;
}
