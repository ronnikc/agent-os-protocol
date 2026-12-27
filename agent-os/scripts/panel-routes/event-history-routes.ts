// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 48 / Sprint 48.0.1 — Desktop Workbench Event History, Bundled Offline PR #827 Replay &
 * ETag-Cached Public PR Check Routes (`/api/workbench/event-history/*`).
 */

import {
  EventHistoryStore,
  buildPr827ReplayScenario,
  checkPublicGitHubPr,
  reconcileEventHistory,
  resolveDesktopGithubToken,
  validatePublicGithubPrUrl,
  type Pr827ReplayMode,
  type PrEtagCacheEntry,
} from '@agent-os-protocol/protocol-core';
import type { PanelRouteContext } from './types.js';

export interface DesktopEventHistoryRouteDeps {
  eventHistoryStore: EventHistoryStore;
  fetchImpl?: typeof fetch;
  githubApiBaseUrl?: string;
  getGithubToken?: () => Promise<string | null>;
  etagCache?: Map<string, PrEtagCacheEntry>;
  nowMs?: () => number;
}

const defaultDesktopEtagCache = new Map<string, PrEtagCacheEntry>();

export async function handleDesktopEventHistoryRoutes(
  ctx: PanelRouteContext,
  deps: DesktopEventHistoryRouteDeps,
): Promise<boolean> {
  const { method, path, req, res, sendJson, parseBody } = ctx;
  if (!path.startsWith('/api/workbench/event-history/')) return false;
  const url = new URL(req.url ?? path, 'http://127.0.0.1');

  if (path === '/api/workbench/event-history/replay-827' && method === 'GET') {
    const rawMode = (url.searchParams.get('mode') || 'forward').trim();
    const mode: Pr827ReplayMode =
      rawMode === 'out_of_order' || rawMode === 'reversed' ? rawMode : 'forward';
    const stepRaw = url.searchParams.get('step');
    const step = stepRaw && /^\d+$/.test(stepRaw) ? Number.parseInt(stepRaw, 10) : undefined;
    const includeProbes = url.searchParams.get('include_probes') === '1';
    const replay = buildPr827ReplayScenario(mode, step, { includeLiveHealthProbes: includeProbes });
    sendJson(res, { ok: true, ...replay }, 200, req);
    return true;
  }

  if (path === '/api/workbench/event-history/observations' && method === 'GET') {
    const subjectId = url.searchParams.get('subject_id')?.trim() || undefined;
    const observations = deps.eventHistoryStore.listObservations(subjectId);
    const reconciled = subjectId
      ? reconcileEventHistory({
          subject_kind: 'pr',
          subject_id: subjectId,
          observations,
          connectivity: url.searchParams.get('offline') === '1' ? 'offline' : 'online',
          now_ms: (deps.nowMs ?? Date.now)(),
        })
      : null;
    sendJson(
      res,
      {
        ok: true,
        subjects: deps.eventHistoryStore.listSubjectIds(),
        subject_id: subjectId ?? null,
        observations,
        reconciled,
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/workbench/event-history/check-pr' && method === 'POST') {
    const raw = (await parseBody(req)) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || raw.__invalid_json === true) {
      sendJson(res, { ok: false, code: 'INVALID_JSON', error: 'Request body must be valid JSON.' }, 400, req);
      return true;
    }
    const prUrl = String(raw.pr_url ?? raw.prUrl ?? '').trim();
    const valid = validatePublicGithubPrUrl(prUrl);
    if (!valid.ok) {
      sendJson(res, { ok: false, code: valid.code, error: valid.error }, 400, req);
      return true;
    }
    const result = await checkPublicGitHubPr({
      prUrl: valid.canonicalUrl,
      fetchImpl: deps.fetchImpl,
      apiBaseUrl: deps.githubApiBaseUrl,
      getToken: deps.getGithubToken ?? resolveDesktopGithubToken,
      cache: deps.etagCache ?? defaultDesktopEtagCache,
      now: deps.nowMs ? () => new Date(deps.nowMs!()) : undefined,
    });
    if (result.ok && result.observations.length > 0) {
      deps.eventHistoryStore.upsertObservations(result.observations);
    }
    const status = result.ok
      ? 200
      : result.code === 'GITHUB_RATE_LIMITED'
        ? 429
        : result.code === 'PR_NOT_FOUND'
          ? 404
          : 502;
    sendJson(res, result, status, req);
    return true;
  }

  return false;
}
