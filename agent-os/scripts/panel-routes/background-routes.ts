// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Always-On Background Agents & Kill Switch
 * (Sprint 14.3.0 / AO-14D):
 *
 *   GET  /api/background/jobs
 *   POST /api/background/jobs
 *   POST /api/background/jobs/:id/toggle
 *   POST /api/background/pause-all
 *   POST /api/background/resume-all
 */

import type { BackgroundAgentRunner } from '@agent-os/lobby-server';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export interface BackgroundRouteDeps {
  getRunner: () => BackgroundAgentRunner;
  /**
   * The paired human operator. Creating a job, re-enabling one and lifting the kill switch start
   * unattended, budget-spending agent runs: owner consent, not something any loopback process may do.
   * Pausing and disabling narrow and stay open. Absent = refused.
   */
  /** Optional policy hook refusing re-enable of revoked or stale delegated background jobs. */
  canEnableJob?: (jobId: string) => { ok: true } | { ok: false; code: string; error: string };
  operator?: OperatorRequestCheck;
}

export async function handleBackgroundRoutes(
  ctx: PanelRouteContext,
  deps: BackgroundRouteDeps,
): Promise<boolean> {
  const { method, url, req, res } = ctx;
  const pathname = url.pathname;
  if (!pathname.startsWith('/api/background')) return false;

  const runner = deps.getRunner();

  if (method === 'GET' && pathname === '/api/background/jobs') {
    const jobs = runner.listJobs();
    const runs = runner.listRuns(undefined, 30);
    ctx.sendJson(res, {
      ok: true,
      pausedAll: runner.isPausedAll(),
      pendingApprovals: runner.countPendingApprovals(),
      jobs,
      runs,
    });
    return true;
  }

  if (method !== 'GET' && !ctx.isAllowedLocalMutation(req)) {
    ctx.sendJson(res, { ok: false, error: 'Cross-origin or non-loopback mutations are blocked on background agent routes.' }, 403, req);
    return true;
  }

  if (method === 'POST' && pathname === '/api/background/jobs') {
    if (refuseWithoutOperator(ctx, deps.operator, 'Creating a background agent job')) return true;
    try {
      const body = (await ctx.parseBody(req)) as Record<string, any>;
      const triggerKind = String(body.triggerKind ?? body.trigger?.kind ?? 'cron');
      const trigger =
        body.trigger && typeof body.trigger === 'object'
          ? body.trigger
          : triggerKind === 'fs_watch'
            ? { kind: 'fs_watch' as const, pathPrefix: String(body.triggerValue ?? 'src/'), debounceMs: 500 }
            : triggerKind === 'webhook_event'
              ? { kind: 'webhook_event' as const, eventName: String(body.triggerValue ?? 'pr_opened') }
              : triggerKind === 'inbox_request'
                ? { kind: 'inbox_request' as const, category: String(body.triggerValue ?? 'general') }
                : { kind: 'cron' as const, expression: String(body.triggerValue ?? '0 * * * *') };

      const isDraftDelegation = body.outputKind === 'draft_report' || body.source === 'job_trial';
      if (isDraftDelegation) {
        if (typeof body.spendCapUsd !== 'number' || !Number.isFinite(body.spendCapUsd) || body.spendCapUsd < 0) {
          ctx.sendJson(res, { ok: false, code: 'EXPLICIT_BUDGET_REQUIRED', error: 'Delegated Job Trials require an explicit numeric spendCapUsd (no fallback dollar amount).' }, 400);
          return true;
        }
        if (typeof body.maxToolTurns !== 'number' || !Number.isFinite(body.maxToolTurns) || body.maxToolTurns < 1) {
          ctx.sendJson(res, { ok: false, code: 'EXPLICIT_TURNS_REQUIRED', error: 'Delegated Job Trials require an explicit maxToolTurns >= 1.' }, 400);
          return true;
        }
        if (
          !Array.isArray(body.allowedTools) ||
          body.allowedTools.length === 0 ||
          !body.allowedTools.every((t: unknown) => typeof t === 'string' && t.trim().length > 0)
        ) {
          ctx.sendJson(res, { ok: false, code: 'EXPLICIT_TOOLS_REQUIRED', error: 'Delegated Job Trials require explicit allowedTools.' }, 400);
          return true;
        }
      }

      const job = runner.createJob({
        name: String(body.name ?? ''),
        targetAgent: String(body.targetAgent ?? 'developer'),
        promptTemplate: String(body.promptTemplate ?? 'Inspect workspace changes and verify tests.'),
        trigger,
        // Respect explicit enabled=false (and ALWAYS start draft delegations paused).
        enabled: isDraftDelegation ? false : typeof body.enabled === 'boolean' ? body.enabled : undefined,
        maxToolTurns: Number(body.maxToolTurns ?? 12),
        spendCapUsd: isDraftDelegation ? Number(body.spendCapUsd) : Number(body.spendCapUsd ?? 1.0),
        allowedTools: Array.isArray(body.allowedTools) && body.allowedTools.length > 0
          ? body.allowedTools.map((t: unknown) => String(t))
          : ['read_file', 'list_files'],
        cooldownMs: typeof body.cooldownMs === 'number' ? body.cooldownMs : 30_000,
        verifierContract: body.verifierContract,
      });
      ctx.sendJson(res, { ok: true, job }, 201);
    } catch (err: any) {
      ctx.sendJson(res, { ok: false, error: err?.message ?? 'Invalid background job payload' }, 400);
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/background/pause-all') {
    runner.pauseAll();
    ctx.sendJson(res, { ok: true, pausedAll: true });
    return true;
  }

  if (method === 'POST' && pathname === '/api/background/resume-all') {
    if (refuseWithoutOperator(ctx, deps.operator, 'Lifting the background-agent kill switch')) return true;
    runner.resumeAll();
    ctx.sendJson(res, { ok: true, pausedAll: false });
    return true;
  }

  const toggleMatch = pathname.match(/^\/api\/background\/jobs\/([^/]+)\/toggle$/);
  if (method === 'POST' && toggleMatch) {
    const jobId = decodeURIComponent(toggleMatch[1]);
    const existing = runner.getJob(jobId);
    if (!existing) {
      ctx.sendJson(res, { ok: false, error: 'Background job not found' }, 404);
      return true;
    }
    if (!existing.enabled && refuseWithoutOperator(ctx, deps.operator, 'Re-enabling a background agent job')) return true;
    if (!existing.enabled && deps.canEnableJob) {
      const allowed = deps.canEnableJob(jobId);
      if (!allowed.ok) {
        ctx.sendJson(res, { ok: false, code: allowed.code, error: allowed.error }, 409);
        return true;
      }
    }
    if (jobId.startsWith('bg_jtd_')) {
      ctx.sendJson(res, { ok: false, code: 'MANAGED_DELEGATION', error: 'Use Job Trials to activate or revoke this report.' }, 409);
      return true;
    }
    const updated = runner.setJobEnabled(jobId, !existing.enabled);
    ctx.sendJson(res, { ok: true, job: updated });
    return true;
  }

  ctx.sendJson(res, { ok: false, error: 'Unknown background route' }, 404);
  return true;
}
