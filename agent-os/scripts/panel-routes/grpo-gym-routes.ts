// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Desktop Panel HTTP routes for Phase 46 Sprint 46.0.3 (T17) — Real-Repo Agentic GRPO/QLoRA Learning Gym.
 *
 * Security & honesty invariants:
 * - Strictly Desktop/Local only (refuses Hosted surface with 403 `FORGE_HOSTED_DENIED`).
 * - Requires same-origin local mutation + paired operator session (`refuseWithoutOperator`) on all mutations.
 * - Enforces explicit workspace opt-in (`FORGE_GYM_OPT_IN_REQUIRED` / `FORGE_GYM_GRANT_REVOKED`) and
 *   zero automatic training on user conversations (`autoTrainOnConversations: false`).
 * - Enforces Desktop Agent SRE + monotonic policy gate on rollout/promotion mutations.
 * - Mandatory Eval + Security Lab promotion gate with zero bypass flag + 1-click rollback.
 */

import { join, resolve } from 'node:path';
import type { ExecutionSurface } from '@agent-os-protocol/protocol-core';
import { GoldenSnapshotPool, SnapshotPoolError } from '@agent-os/local-sandbox';
import {
  ForgeError,
  GrpoGymStore,
  executeGrpoGymRun,
  promoteGrpoCheckpoint,
  rollbackGrpoCheckpoint,
  type ExecuteGrpoGymInput,
  type GrpoGymEvalGateEvidence,
  type GrpoGymEvidenceClass,
  type GrpoGymHardwareProfile,
  type GrpoGymRecipe,
  type GrpoGymSecurityGateEvidence,
  type GrpoGymTaskSpec,
} from '@agent-os/forge';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export interface DesktopGrpoGymRouteDeps {
  stateDir: string;
  getSurface?: () => ExecutionSurface;
  getActiveWorkspaceDir: () => string;
  pool?: GoldenSnapshotPool;
  store?: GrpoGymStore;
  operator?: OperatorRequestCheck;
  enforceSreGate?: (input: {
    action: string;
    actionKind: 'dispatch' | 'mutate' | 'read';
    threadId?: string;
    requestedSpendUsd?: number;
    isExternalNetwork?: boolean;
    executionRef?: string;
  }) => { allowed: boolean; status: number; code?: string; reason: string };
  executeRollout?: ExecuteGrpoGymInput['executeRollout'];
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
  nowMs?: () => number;
}

const defaultUnconfiguredRolloutExecutor: ExecuteGrpoGymInput['executeRollout'] = async ({ task }) => ({
  completionText: '',
  toolSkipped: true,
  checksPassed: false,
  checkerId: task.verifierId,
  checkerVersion: '1.0.0',
  durationMs: 0,
});

export async function handleDesktopGrpoGymRoutes(
  ctx: PanelRouteContext,
  deps: DesktopGrpoGymRouteDeps,
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  if (!path.startsWith('/api/forge/grpo-gym/')) return false;

  if (!isAllowedLocalMutation(req)) {
    sendJson(res, { ok: false, error: 'Cross-origin requests are blocked on the local Panel.' }, 403, req);
    return true;
  }

  const surface: ExecutionSurface = deps.getSurface?.() ?? 'local';
  if (surface === 'hosted') {
    sendJson(
      res,
      {
        ok: false,
        code: 'FORGE_HOSTED_DENIED',
        error: 'Real-repo GRPO/QLoRA Learning Gym runs locally on Desktop only.',
      },
      403,
      req,
    );
    return true;
  }

  const ws = resolve(deps.getActiveWorkspaceDir());
  const pool = deps.pool ?? new GoldenSnapshotPool({ poolDir: join(deps.stateDir, 'snapshot-pool'), nowMs: deps.nowMs });
  const store = deps.store ?? new GrpoGymStore(join(deps.stateDir, 'grpo-gym.json'));

  try {
    if (path === '/api/forge/grpo-gym/overview' && method === 'GET') {
      const grants = store.listGrants(ws);
      const activeGrants = grants.filter((g) => !g.revokedAt);
      sendJson(
        res,
        {
          ok: true,
          workspaceDir: ws,
          isolationBackend: pool.getIsolationBackend(),
          hardlinksUsed: false,
          autoTrainOnConversations: false,
          ownerPhysicalLaptopRequired: false,
          optInActive: activeGrants.length > 0,
          grants,
          activeCheckpointId: store.getActiveCheckpointId(ws),
          checkpoints: store.listCheckpoints(ws),
          runs: store.listRuns(ws, 30),
          lineage: store.listLineage(50),
        },
        200,
        req,
      );
      return true;
    }

    if (method !== 'POST') {
      sendJson(res, { ok: false, error: 'Method not allowed.' }, 405, req);
      return true;
    }
    if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Managing GRPO/QLoRA Learning Gym')) {
      return true;
    }
    const body = await parseBody(req);

    // POST /api/forge/grpo-gym/opt-in
    if (path === '/api/forge/grpo-gym/opt-in') {
      if (body.explicitOptIn !== true) {
        sendJson(
          res,
          {
            ok: false,
            code: 'FORGE_GYM_OPT_IN_REQUIRED',
            error: 'explicitOptIn=true is required to authorize GRPO/QLoRA Learning Gym for this workspace.',
          },
          400,
          req,
        );
        return true;
      }
      const allowedRecipes = Array.isArray(body.allowedRecipes)
        ? (body.allowedRecipes.filter((r) => r === 'grpo-qlora' || r === 'qlora-sft') as GrpoGymRecipe[])
        : (['grpo-qlora', 'qlora-sft'] as GrpoGymRecipe[]);
      const grant = store.grantOptIn({
        workspaceDir: ws,
        grantedBy: typeof body.grantedBy === 'string' && body.grantedBy.trim() ? body.grantedBy.trim() : 'desktop-operator',
        allowPrivateRepo: body.allowPrivateRepo === true,
        allowedRecipes,
        nowMs: deps.nowMs,
      });
      deps.onEvent?.('grpo_gym_opt_in_granted', { grantId: grant.grantId, allowPrivateRepo: grant.allowPrivateRepo });
      sendJson(res, { ok: true, grant }, 201, req);
      return true;
    }

    // POST /api/forge/grpo-gym/opt-in/:grantId/revoke
    const revokeMatch = matchRoute('/api/forge/grpo-gym/opt-in/:grantId/revoke', path);
    if (revokeMatch) {
      const grant = store.revokeOptIn(
        revokeMatch.grantId,
        typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'desktop-operator',
        typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'operator-revoked',
        deps.nowMs?.() ?? Date.now(),
      );
      deps.onEvent?.('grpo_gym_opt_in_revoked', { grantId: grant.grantId });
      sendJson(res, { ok: true, grant }, 200, req);
      return true;
    }

    // POST /api/forge/grpo-gym/runs
    if (path === '/api/forge/grpo-gym/runs') {
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: 'desktop.forge.grpo_gym.run',
          actionKind: 'dispatch',
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          requestedSpendUsd: 0,
          isExternalNetwork: false,
          executionRef: `desktop-grpo-gym:${Date.now()}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }

      const rawHw = (body.hardwareProfile && typeof body.hardwareProfile === 'object' ? body.hardwareProfile : {}) as Record<string, unknown>;
      const recipe: GrpoGymRecipe = body.recipe === 'qlora-sft' ? 'qlora-sft' : 'grpo-qlora';
      const evidenceClass: GrpoGymEvidenceClass =
        body.evidenceClass === 'measured-hardware' ? 'measured-hardware' : 'synthetic-ci-fixture';
      const hardwareProfile: GrpoGymHardwareProfile = {
        device: typeof rawHw.device === 'string' && rawHw.device.trim() ? rawHw.device.trim() : 'local-synthetic-ci',
        os: typeof rawHw.os === 'string' && rawHw.os.trim() ? rawHw.os.trim() : process.platform,
        driver: typeof rawHw.driver === 'string' && rawHw.driver.trim() ? rawHw.driver.trim() : 'none',
        backend:
          rawHw.backend === 'rocm-radeon' ||
          rawHw.backend === 'cuda' ||
          rawHw.backend === 'apple-mlx' ||
          rawHw.backend === 'cpu'
            ? rawHw.backend
            : 'synthetic-fixture',
        recipe,
        qualifiedStatus:
          rawHw.qualifiedStatus === 'measured' ||
          rawHw.qualifiedStatus === 'estimated' ||
          rawHw.qualifiedStatus === 'unsupported'
            ? rawHw.qualifiedStatus
            : 'unverified',
        measuredSteps: typeof rawHw.measuredSteps === 'number' ? rawHw.measuredSteps : 0,
        checkpointReloadOk: rawHw.checkpointReloadOk === true,
        oomRecoveryOk: rawHw.oomRecoveryOk === true,
        dependencyLockDigest: typeof rawHw.dependencyLockDigest === 'string' ? rawHw.dependencyLockDigest : null,
        ownerPhysicalLaptopRequired: false,
      };

      const result = await executeGrpoGymRun({
        pool,
        store,
        sourceDir: ws,
        grantId: String(body.grantId ?? ''),
        expectedRepoSha: typeof body.expectedRepoSha === 'string' ? body.expectedRepoSha : undefined,
        isPrivateRepo: body.isPrivateRepo !== false,
        recipe,
        baseModelId: String(body.baseModelId ?? 'local-qwen2.5-coder-7b'),
        tasks: Array.isArray(body.tasks) ? (body.tasks as GrpoGymTaskSpec[]) : [],
        steps: typeof body.steps === 'number' ? body.steps : undefined,
        groupSize: typeof body.groupSize === 'number' ? body.groupSize : undefined,
        maxRollouts: typeof body.maxRollouts === 'number' ? body.maxRollouts : undefined,
        maxParallelForks: typeof body.maxParallelForks === 'number' ? body.maxParallelForks : undefined,
        rolloutTimeoutMs: typeof body.rolloutTimeoutMs === 'number' ? body.rolloutTimeoutMs : undefined,
        baselineScore: typeof body.baselineScore === 'number' ? body.baselineScore : 0.5,
        evidenceClass,
        hardwareProfile,
        executeRollout: deps.executeRollout ?? defaultUnconfiguredRolloutExecutor,
        nowMs: deps.nowMs,
      });

      deps.onEvent?.('grpo_gym_run_completed', {
        runId: result.run.runId,
        checkpointId: result.checkpoint.checkpointId,
        evidenceClass: result.run.evidenceClass,
      });
      sendJson(res, { ok: true, ...result }, 201, req);
      return true;
    }

    // POST /api/forge/grpo-gym/checkpoints/:checkpointId/promote
    const promoteMatch = matchRoute('/api/forge/grpo-gym/checkpoints/:checkpointId/promote', path);
    if (promoteMatch) {
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: `desktop.forge.grpo_gym.promote:${promoteMatch.checkpointId}`,
          actionKind: 'mutate',
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          executionRef: `desktop-grpo-promote:${promoteMatch.checkpointId}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }
      const promoted = promoteGrpoCheckpoint({
        store,
        checkpointId: promoteMatch.checkpointId,
        actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'desktop-operator',
        evalGate: body.evalGate as GrpoGymEvalGateEvidence,
        securityGate: body.securityGate as GrpoGymSecurityGateEvidence,
        nowMs: deps.nowMs,
      });
      deps.onEvent?.('grpo_gym_checkpoint_promoted', { checkpointId: promoted.checkpointId });
      sendJson(res, { ok: true, checkpoint: promoted }, 200, req);
      return true;
    }

    // POST /api/forge/grpo-gym/checkpoints/:checkpointId/rollback
    const rollbackMatch = matchRoute('/api/forge/grpo-gym/checkpoints/:checkpointId/rollback', path);
    if (rollbackMatch) {
      const rolled = rollbackGrpoCheckpoint({
        store,
        targetCheckpointId: rollbackMatch.checkpointId,
        actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'desktop-operator',
        reason: typeof body.reason === 'string' ? body.reason : 'operator-rollback',
        nowMs: deps.nowMs,
      });
      deps.onEvent?.('grpo_gym_checkpoint_rolled_back', {
        activeCheckpointId: rolled.activeCheckpointId,
        previousCheckpointId: rolled.previousCheckpointId,
      });
      sendJson(res, { ok: true, ...rolled }, 200, req);
      return true;
    }

    sendJson(res, { ok: false, error: `Unknown GRPO Gym route: ${method} ${path}` }, 404, req);
    return true;
  } catch (err) {
    if (err instanceof ForgeError || err instanceof SnapshotPoolError) {
      sendJson(res, { ok: false, code: err.code, error: err.message }, err.status, req);
      return true;
    }
    sendJson(res, { ok: false, error: err instanceof Error ? err.message : String(err) }, 500, req);
    return true;
  }
}
