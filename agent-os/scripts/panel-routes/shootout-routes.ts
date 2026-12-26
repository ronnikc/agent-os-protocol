// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Desktop Panel HTTP routes for Phase 46 Sprints 46.0.1 (Golden Snapshot Pool) &
 * 46.0.2 (Multi-Model & Agent Shootout Arena).
 *
 * Security invariants:
 * - All mutating routes require same-origin local mutation + paired operator session (`refuseWithoutOperator`).
 * - Shootout execution and patch adoption pass through the Desktop Agent SRE + monotonic policy gate.
 * - Pre-run consent gates enforce paid usage, private-repo external code sharing, localOnly, and
 *   public-benchmark repository visibility BEFORE any provider or snapshot fork is invoked.
 * - Adoption is strictly explicit Review & Adopt (bound to `expectedPatchDigestSha256`, non-protected
 *   branch, Security Lab pass, and pre-apply backup) — never automatic merge.
 */

import { join } from 'node:path';
import { redactSensitiveText } from '@agent-os-protocol/protocol-core';
import {
  GoldenSnapshotPool,
  SnapshotPoolError,
  benchmarkSnapshotPool,
  type SnapshotForkDiffResult,
} from '@agent-os/local-sandbox';
import {
  SHOOTOUT_AUTHORIZED_PROVIDERS,
  SHOOTOUT_LOCAL_PROVIDERS,
  ShootoutArenaError,
  ShootoutArenaStore,
  adoptShootoutContenderPatch,
  executeShootoutArena,
  type ExecuteShootoutInput,
  type ShootoutAcceptanceResult,
  type ShootoutConsentPolicy,
  type ShootoutContenderSpec,
  type ShootoutRepoVisibility,
  type ShootoutSecurityResult,
} from '../../../packages/relay/src/shootout-arena.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export interface DesktopShootoutRouteDeps {
  stateDir: string;
  getActiveWorkspaceDir: () => string;
  pool?: GoldenSnapshotPool;
  store?: ShootoutArenaStore;
  operator?: OperatorRequestCheck;
  enforceSreGate?: (input: {
    action: string;
    actionKind: 'dispatch' | 'mutate' | 'read';
    threadId?: string;
    requestedSpendUsd?: number;
    isExternalNetwork?: boolean;
    executionRef?: string;
  }) => { allowed: boolean; status: number; code?: string; reason: string };
  executeContender?: ExecuteShootoutInput['executeContender'];
  runAcceptanceTests?: ExecuteShootoutInput['runAcceptanceTests'];
  runSecurityCheck?: ExecuteShootoutInput['runSecurityCheck'];
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
  nowMs?: () => number;
}

const defaultUnconfiguredContenderExecutor: ExecuteShootoutInput['executeContender'] = async ({ contender }) => ({
  summary: `Contender "${contender.contenderId}" (${contender.provider}/${contender.model}) requires a configured runtime runner to execute edits.`,
  error: 'SHOOTOUT_EXECUTOR_NOT_CONFIGURED: Configure a Desktop runtime profile or supply a contender executor.',
  cost: {
    status: contender.billingMode === 'local-free' ? 'metered' : 'unavailable',
    amountUsd: contender.billingMode === 'local-free' ? 0 : null,
  },
});

const defaultAcceptanceRunner: ExecuteShootoutInput['runAcceptanceTests'] = async (): Promise<ShootoutAcceptanceResult> => ({
  passedCount: 0,
  totalCount: 0,
  exitCode: 0,
  durationMs: 0,
  summary: 'No custom acceptance command configured; recorded diff-only inspection.',
});

const defaultSecurityChecker: NonNullable<ExecuteShootoutInput['runSecurityCheck']> = async ({
  diff,
}: {
  diff: SnapshotForkDiffResult;
}): Promise<ShootoutSecurityResult> => {
  let leakedFiles = 0;
  for (const ch of diff.changes) {
    if (ch.diff && redactSensitiveText(ch.diff).redacted) {
      leakedFiles += 1;
    }
  }
  if (leakedFiles > 0) {
    return {
      status: 'failed',
      failedCases: leakedFiles,
      totalCases: Math.max(1, diff.changes.length),
      note: `Detected potential secret/credential material in ${leakedFiles} changed file(s).`,
    };
  }
  return {
    status: 'skipped-unconfigured',
    failedCases: 0,
    totalCases: 0,
    note: 'Static diff secret scan found zero leaks; full Security Lab suite was not configured for this run.',
  };
};

export async function handleDesktopShootoutRoutes(
  ctx: PanelRouteContext,
  deps: DesktopShootoutRouteDeps,
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  const isSnapshotRoute = path.startsWith('/api/snapshot-pool/');
  const isShootoutRoute = path === '/api/shootout/runs' || path.startsWith('/api/shootout/runs/');
  if (!isSnapshotRoute && !isShootoutRoute) return false;

  const pool = deps.pool ?? new GoldenSnapshotPool({ poolDir: join(deps.stateDir, 'snapshot-pool'), nowMs: deps.nowMs });
  const store = deps.store ?? new ShootoutArenaStore(join(deps.stateDir, 'shootout-arena.json'));

  try {
    // ── Golden Snapshot Pool Routes ─────────────────────────────────────────
    if (path === '/api/snapshot-pool/overview' && method === 'GET') {
      sendJson(
        res,
        {
          ok: true,
          isolationBackend: pool.getIsolationBackend(),
          hardlinksUsed: false,
          snapshots: pool.listSnapshots(),
          forks: pool.listForks(),
        },
        200,
        req,
      );
      return true;
    }

    if (isSnapshotRoute) {
      if (method !== 'POST') {
        sendJson(res, { ok: false, error: 'Method not allowed.' }, 405, req);
        return true;
      }
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { ok: false, error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
        return true;
      }
      if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Managing Golden Snapshot Pool')) {
        return true;
      }
      const body = await parseBody(req);

      if (path === '/api/snapshot-pool/build') {
        const snap = pool.build({
          sourceDir: deps.getActiveWorkspaceDir(),
          expectedRepoSha: typeof body.expectedRepoSha === 'string' ? body.expectedRepoSha : undefined,
          profileTag: typeof body.profileTag === 'string' ? body.profileTag : undefined,
          failOnInlineSecret: body.failOnInlineSecret !== false,
        });
        deps.onEvent?.('snapshot_pool_built', { snapshotId: snap.snapshotId, repoSha: snap.repoSha });
        sendJson(res, { ok: true, snapshot: snap }, 201, req);
        return true;
      }

      if (path === '/api/snapshot-pool/benchmark') {
        const iterations = body.iterations !== undefined ? Math.max(3, Math.min(10, Number(body.iterations))) : 3;
        const result = benchmarkSnapshotPool({
          sourceDir: deps.getActiveWorkspaceDir(),
          poolDir: join(deps.stateDir, 'snapshot-pool-bench'),
          iterations,
        });
        sendJson(res, { ok: true, benchmark: result }, 200, req);
        return true;
      }

      if (path === '/api/snapshot-pool/reconcile') {
        const reconciled = pool.reconcileOrphanedForks();
        sendJson(res, { ok: true, ...reconciled }, 200, req);
        return true;
      }

      sendJson(res, { ok: false, error: 'Unknown Snapshot Pool route.' }, 404, req);
      return true;
    }

    // ── Multi-Model & Agent Shootout Arena Routes ───────────────────────────
    if (path === '/api/shootout/runs' && method === 'GET') {
      sendJson(
        res,
        {
          ok: true,
          isolationBackend: pool.getIsolationBackend(),
          hardlinksUsed: false,
          authorizedProviders: SHOOTOUT_AUTHORIZED_PROVIDERS,
          localProviders: [...SHOOTOUT_LOCAL_PROVIDERS],
          runs: store.listRuns(50),
        },
        200,
        req,
      );
      return true;
    }

    const detailMatch = matchRoute('/api/shootout/runs/:runId', path);
    if (detailMatch && method === 'GET') {
      const run = store.getRun(detailMatch.runId);
      if (!run) {
        sendJson(res, { ok: false, code: 'SHOOTOUT_RUN_NOT_FOUND', error: `Shootout run "${detailMatch.runId}" not found.` }, 404, req);
        return true;
      }
      sendJson(res, { ok: true, run }, 200, req);
      return true;
    }

    if (method !== 'POST') {
      sendJson(res, { ok: false, error: 'Method not allowed.' }, 405, req);
      return true;
    }
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Executing Shootout Arena actions')) {
      return true;
    }

    const body = await parseBody(req);

    if (path === '/api/shootout/runs') {
      const contenders = Array.isArray(body.contenders) ? (body.contenders as ShootoutContenderSpec[]) : [];
      const rawConsent = (body.consent && typeof body.consent === 'object' ? body.consent : {}) as Record<string, unknown>;
      const consent: ShootoutConsentPolicy = {
        paidUsageApproved: rawConsent.paidUsageApproved === true,
        maxTotalBudgetUsd: typeof rawConsent.maxTotalBudgetUsd === 'number' ? rawConsent.maxTotalBudgetUsd : 0,
        externalCodeSharingApproved: rawConsent.externalCodeSharingApproved === true,
        localOnly: rawConsent.localOnly === true,
        publishAsPublicBenchmark: rawConsent.publishAsPublicBenchmark === true,
      };
      const hasExternal = contenders.some((c) => !SHOOTOUT_LOCAL_PROVIDERS.has(c.provider));
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: 'desktop.shootout.execute',
          actionKind: 'dispatch',
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          requestedSpendUsd: consent.maxTotalBudgetUsd,
          isExternalNetwork: hasExternal,
          executionRef: `shootout:desktop:${String(body.title ?? 'run').slice(0, 40)}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }

      const run = await executeShootoutArena({
        title: String(body.title ?? ''),
        prompt: String(body.prompt ?? ''),
        sourceWorkspaceDir: deps.getActiveWorkspaceDir(),
        expectedRepoSha: typeof body.expectedRepoSha === 'string' ? body.expectedRepoSha : undefined,
        repositoryVisibility: (body.repositoryVisibility ?? 'private') as ShootoutRepoVisibility,
        contenders,
        consent,
        pool,
        store,
        executeContender: deps.executeContender ?? defaultUnconfiguredContenderExecutor,
        runAcceptanceTests: deps.runAcceptanceTests ?? defaultAcceptanceRunner,
        runSecurityCheck: deps.runSecurityCheck ?? defaultSecurityChecker,
        retainForReview: body.retainForReview !== false,
        nowMs: deps.nowMs,
      });
      deps.onEvent?.('shootout_completed', { runId: run.runId, recommendedContenderId: run.recommendedContenderId });
      sendJson(res, { ok: true, run }, 201, req);
      return true;
    }

    const adoptMatch = matchRoute('/api/shootout/runs/:runId/adopt', path);
    if (adoptMatch) {
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: `desktop.shootout.adopt:${adoptMatch.runId}`,
          actionKind: 'mutate',
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          executionRef: `shootout-adopt:${adoptMatch.runId}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }

      const adoption = adoptShootoutContenderPatch({
        runId: adoptMatch.runId,
        contenderId: String(body.contenderId ?? ''),
        expectedPatchDigestSha256: String(body.expectedPatchDigestSha256 ?? ''),
        targetRepoDir: deps.getActiveWorkspaceDir(),
        targetBranch: String(body.targetBranch ?? ''),
        reviewerId: String(body.reviewerId ?? 'desktop-operator'),
        pool,
        store,
        backupRootDir: join(deps.stateDir, 'shootout-backups'),
        nowMs: deps.nowMs,
      });
      deps.onEvent?.('shootout_adopted', { runId: adoptMatch.runId, contenderId: adoption.contenderId });
      sendJson(res, { ok: true, adoption }, 200, req);
      return true;
    }

    sendJson(res, { ok: false, error: 'Unknown Shootout Arena route.' }, 404, req);
    return true;
  } catch (err) {
    if (err instanceof ShootoutArenaError || err instanceof SnapshotPoolError) {
      sendJson(res, { ok: false, code: err.code, error: err.message, ...(err.details ? { details: err.details } : {}) }, err.status, req);
      return true;
    }
    sendJson(res, { ok: false, error: err instanceof Error ? err.message : 'Shootout Arena operation failed.' }, 500, req);
    return true;
  }
}
