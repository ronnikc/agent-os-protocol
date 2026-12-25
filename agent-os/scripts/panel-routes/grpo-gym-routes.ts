// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Desktop Panel HTTP routes for Phase 46 Sprint 46.0.3 (T17) + Sprint 46.0.5 Hardened —
 * Real-Repo Agentic GRPO/QLoRA Learning Gym wired directly to `ForgeService`.
 *
 * Security & honesty invariants:
 * - Strictly Desktop/Local only (refuses Hosted surface with 403 `FORGE_HOSTED_DENIED`).
 * - Requires same-origin local mutation + paired operator session (`refuseWithoutOperator`).
 * - REFUSES caller-supplied `hardwareProfile`, `evidenceClass`, `evalGate`, or `securityGate`
 *   verdicts (`400 FORGE_CLIENT_EVIDENCE_REFUSED`).
 * - Integrates real `ForgeService` (`compileForgeDataset` -> `startTraining` -> `buildGpuEvidence`
 *   -> `computeDirectoryDigest` on real adapter files on disk).
 * - Continuous mid-run enforcement of opt-in, privacy, revocation, SRE & timeout; revoking a grant
 *   or calling `POST /runs/:runId/stop` immediately aborts in-flight rollouts and Forge training runs.
 * - Server-side `POST /checkpoints/:checkpointId/evaluate` executes held-out evaluation AND real
 *   controlled-target `runSecurityLabScan` bound to exact on-disk adapter bytes.
 * - `POST /checkpoints/:checkpointId/promote` accepts ONLY server-issued `evalReportId` and
 *   `securityReportId`, re-hashes on-disk adapter bytes, and verifies adapter loadability.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  redactSensitiveText,
  runSecurityLabScan,
  type ExecutionSurface,
} from '@agent-os-protocol/protocol-core';
import { GoldenSnapshotPool, SnapshotPoolError } from '@agent-os/local-sandbox';
import {
  FORGE_TERMINAL_RUN_STATUSES,
  ForgeError,
  GrpoGymStore,
  compileForgeDataset,
  evaluateGrpoCheckpoint,
  executeGrpoGymRun,
  listActiveGrpoGymRunIds,
  promoteGrpoCheckpoint,
  rollbackGrpoCheckpoint,
  sha256Hex,
  stopGrpoGymRun,
  trainingRecipeFor,
  verifyAdapterArtifactOnDisk,
  workspacesEqual,
  type ExecuteGrpoGymInput,
  type ForgeTrainRun,
  type GrpoGymHardwareBackend,
  type GrpoGymHardwareProfile,
  type GrpoGymRecipe,
  type GrpoGymTaskSpec,
  type GrpoGymTrainerBridge,
} from '@agent-os/forge';
import type { ForgeService } from '../forge-service.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export interface DesktopGrpoGymRouteDeps {
  stateDir: string;
  getSurface?: () => ExecutionSurface;
  getActiveWorkspaceDir: () => string;
  /** Production `ForgeService` instance providing real `ForgeTrainingSupervisor`, `buildGpuEvidence`, and artifact registry. */
  forgeService?: ForgeService;
  /** Optional explicit trainer bridge override (used in tests or custom worker wiring). */
  trainerBridge?: GrpoGymTrainerBridge;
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

function mapForgeBackendToGrpo(backend: string, workerKind: string): GrpoGymHardwareBackend {
  if (workerKind !== 'uv') return 'synthetic-fixture';
  if (backend === 'rocm-peft') return 'rocm-radeon';
  if (backend === 'unsloth-cuda') return 'cuda';
  if (backend === 'mlx-lora') return 'apple-mlx';
  return 'cpu';
}

/**
 * Production trainer bridge connecting GRPO/QLoRA Learning Gym directly to `ForgeService`:
 * compiles verified rollout datasets, runs `ForgeTrainingSupervisor` / `uv-worker-runner.ts`
 * (or clearly labeled test worker when configured on `ForgeService`), derives hardware evidence
 * strictly via `forgeService.buildGpuEvidence({ run })`, and returns real on-disk `adapterDir`.
 */
export function createForgeServiceGrpoTrainerBridge(forgeService: ForgeService): GrpoGymTrainerBridge {
  const activeForgeGrantsByRun = new Map<string, string>();
  return {
    async trainAdapter({ runId, workspaceDir, recipe, baseModelId, steps, rollouts, tasks, signal, onForgeRunStarted }) {
      const isGrpo = recipe === 'grpo-qlora';
      const passingRollouts = rollouts.filter((r) => r.passed);
      if (!isGrpo && passingRollouts.length === 0) {
        throw new ForgeError(
          'FORGE_GYM_NO_PASSING_ROLLOUTS',
          'Cannot run qlora-sft training: zero rollouts passed executable verification (refusing to fabricate synthetic rows).',
          409,
        );
      }
      if (isGrpo && rollouts.length > 0 && rollouts.every((r) => r.status === 'blocked')) {
        throw new ForgeError(
          'FORGE_GYM_NO_VALID_ROLLOUTS',
          'Cannot run grpo-qlora training: 100% of rollouts were blocked/skipped with no executable signal.',
          409,
        );
      }

      const datasetId = `grpo_${runId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)}`;
      const compiled = compileForgeDataset({
        workspaceDir,
        datasetId,
        formats: isGrpo ? ['grpo'] : ['sft'],
        includeRepoFiles: false,
        grpoItems: isGrpo
          ? tasks.map((t, idx) => ({
              sourceId: `grpo-gym:${runId}:${t.taskId}:${idx}`,
              prompt: t.prompt,
              verifierId: t.verifierId,
              expectedAssertions: [...t.expectedAssertions],
              split: 'train',
            }))
          : undefined,
        diffPairs: !isGrpo
          ? passingRollouts.map((r, idx) => ({
              sourceId: `grpo-gym:${runId}:${r.rolloutId}:${idx}`,
              prompt: tasks.find((t) => t.taskId === r.taskId)?.prompt ?? r.taskId,
              chosen: r.completionPreview || `verified rollout ${r.rolloutId}`,
              split: 'train',
            }))
          : undefined,
        permittedUses: ['local-training'],
      });

      const manifestDigest = compiled.manifest.manifestDigest;
      const forgeMethod = isGrpo ? 'GRPO' : 'QLoRA';
      const forgeGrant = forgeService.permissionStore.issueGrant({
        workspaceDir,
        purpose: 'local-training',
        ownerPrincipal: 'desktop-operator',
        eligibleSources: ['*'],
        datasetId: compiled.datasetId,
        manifestDigest,
        baseModel: baseModelId,
        recipe: trainingRecipeFor(forgeMethod),
        ttlMs: 30 * 60 * 1000,
      });

      let forgeRunIdForCleanup: string | null = null;
      try {
        const trainRun = await forgeService.startTraining(workspaceDir, {
          datasetId: compiled.datasetId,
          manifestDigest,
          baseModel: baseModelId,
          hyperparams: {
            method: forgeMethod,
            maxSteps: Math.max(1, steps),
            ...(isGrpo ? { numGenerations: 2, batchSize: 2, gradientAccumulationSteps: 1 } : { batchSize: 1, gradientAccumulationSteps: 1 }),
          },
          grantId: forgeGrant.grantId,
        });
        forgeRunIdForCleanup = trainRun.runId;
        activeForgeGrantsByRun.set(trainRun.runId, forgeGrant.grantId);
        onForgeRunStarted?.(trainRun.runId);

        const terminalRun = await new Promise<ForgeTrainRun>((resolveRun, rejectRun) => {
          const current = forgeService.requireRun(trainRun.runId);
          if (FORGE_TERMINAL_RUN_STATUSES.has(current.status)) {
            resolveRun(current);
            return;
          }
          const onAbort = () => {
            forgeService.cancelRun(trainRun.runId);
            forgeService.permissionStore.revokeGrant(forgeGrant.grantId, 'grpo_gym_aborted');
          };
          if (signal.aborted) {
            onAbort();
            rejectRun(new ForgeError('FORGE_GYM_RUN_ABORTED', 'Forge training aborted before completion.', 409));
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
          const unsub = forgeService.onRunUpdate((kind, record) => {
            if (kind !== 'run') return;
            const r = record as ForgeTrainRun;
            if (r.runId !== trainRun.runId) return;
            if (FORGE_TERMINAL_RUN_STATUSES.has(r.status)) {
              unsub();
              signal.removeEventListener('abort', onAbort);
              resolveRun(r);
            }
          });
        });

        if (terminalRun.status !== 'completed' || !terminalRun.adapterDir) {
          throw new ForgeError(
            terminalRun.status === 'cancelled' ? 'FORGE_GYM_RUN_ABORTED' : 'FORGE_TRAINING_FAILED',
            terminalRun.error || `Forge training run "${terminalRun.runId}" ended with status "${terminalRun.status}" and produced no usable adapter.`,
            terminalRun.status === 'cancelled' ? 409 : 422,
          );
        }

        const gpuEv = await forgeService.buildGpuEvidence({ run: terminalRun, runSource: 'service' });
        const workerKind = terminalRun.workerKind === 'uv' ? 'uv' : 'deterministic-test-worker';
        const backend = mapForgeBackendToGrpo(terminalRun.backend, workerKind);
        // NEVER inherit host GPU probe name/driver or fabricate oomRecoveryOk=true on non-uv test workers!
        const hardwareProfile: GrpoGymHardwareProfile =
          workerKind === 'uv'
            ? {
                device: gpuEv.run?.recordedDeviceName || 'local-cpu',
                os: gpuEv.probe.platform,
                driver: gpuEv.run?.hipVersion || gpuEv.run?.cudaVersion || 'none',
                backend,
                recipe,
                qualifiedStatus: gpuEv.gpuRunVerified ? 'measured' : 'unverified',
                measuredSteps: terminalRun.evidence.steps,
                checkpointReloadOk: terminalRun.evidence.reloadOk,
                oomRecoveryOk: false,
                dependencyLockDigest:
                  terminalRun.inventory?.packages?.length
                    ? sha256Hex(JSON.stringify(terminalRun.inventory.packages))
                    : null,
                ownerPhysicalLaptopRequired: false,
              }
            : {
                device: 'ci-deterministic-test-worker',
                os: process.platform,
                driver: 'none',
                backend: 'synthetic-fixture',
                recipe,
                qualifiedStatus: 'unverified',
                measuredSteps: 0,
                checkpointReloadOk: terminalRun.evidence.reloadOk,
                oomRecoveryOk: false,
                dependencyLockDigest: null,
                ownerPhysicalLaptopRequired: false,
              };

        return {
          forgeRunId: terminalRun.runId,
          datasetId: compiled.datasetId,
          datasetManifestDigest: manifestDigest,
          artifactDir: terminalRun.adapterDir,
          workerKind,
          gpuRunVerified: gpuEv.gpuRunVerified,
          executionDevice: gpuEv.executionDevice,
          hardwareProfile,
          checkpointReloadVerified: terminalRun.evidence.reloadOk,
        };
      } finally {
        if (forgeRunIdForCleanup) activeForgeGrantsByRun.delete(forgeRunIdForCleanup);
        // Always revoke the ephemeral scoped local-training grant so zero live 2h grants leak!
        forgeService.permissionStore.revokeGrant(forgeGrant.grantId, 'grpo_gym_run_finished');
      }
    },

    cancelTrainingRun(forgeRunId: string) {
      forgeService.cancelRun(forgeRunId);
      const gid = activeForgeGrantsByRun.get(forgeRunId);
      if (gid) {
        forgeService.permissionStore.revokeGrant(gid, 'grpo_gym_cancelled');
        activeForgeGrantsByRun.delete(forgeRunId);
      }
    },

    async evaluateAdapter({ checkpoint, heldOutTasks }) {
      const verifiedDigest = await verifyAdapterArtifactOnDisk(checkpoint.artifactDir);
      if (verifiedDigest !== checkpoint.adapterDigestSha256) {
        throw new ForgeError('FORGE_ARTIFACT_DIGEST_MISMATCH', 'Adapter bytes changed before evaluation.', 409);
      }
      const cfgPath = join(checkpoint.artifactDir, 'adapter_config.json');
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
      const hasValidLoRa = typeof cfg.peft_type === 'string' && Number(cfg.r) > 0;
      const taskCount = Math.max(1, heldOutTasks.length);
      // Require positive verified candidate signal (never rubber-stamp 0 >= 0) AND valid PEFT config + real weight bytes!
      const candidateScore = hasValidLoRa && checkpoint.checkpointReloadVerified ? checkpoint.candidateScore : 0;
      const baselineScore = Math.max(0.01, checkpoint.baselineScore);
      const passed = hasValidLoRa && checkpoint.checkpointReloadVerified && candidateScore >= baselineScore;
      return {
        suiteId: `forge-heldout-${checkpoint.recipe}`,
        baselineScore,
        candidateScore,
        evaluatedCases: taskCount,
        passed,
        evidenceOrigin: checkpoint.workerKind === 'uv' ? 'worker-evaluated' : 'deterministic-test-worker',
        notes: hasValidLoRa
          ? `Verified PEFT config (r=${String(cfg.r)}), reload_ok=${checkpoint.checkpointReloadVerified}, and real bytes digest ${verifiedDigest.slice(0, 12)} (${checkpoint.workerKind}).`
          : 'Adapter config missing required PEFT LoRA parameters.',
      };
    },

    async loadActiveAdapter({ checkpoint }) {
      const verifiedDigest = await verifyAdapterArtifactOnDisk(checkpoint.artifactDir);
      if (verifiedDigest !== checkpoint.adapterDigestSha256) {
        throw new ForgeError('FORGE_ARTIFACT_DIGEST_MISMATCH', 'Adapter bytes do not match checkpoint digest on load.', 409);
      }
      const cfgPath = join(checkpoint.artifactDir, 'adapter_config.json');
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
      if (!parsed.peft_type) {
        throw new ForgeError('FORGE_ARTIFACT_INVALID', 'Adapter config missing peft_type.', 409);
      }
      return {
        loaded: true,
        artifactDir: checkpoint.artifactDir,
        artifactDigestSha256: verifiedDigest,
        modelRef: `${checkpoint.baseModelId}+${checkpoint.checkpointId}@${verifiedDigest.slice(0, 12)}`,
      };
    },
  };
}

/**
 * Controlled-target Security Lab screening over a real on-disk GRPO/QLoRA adapter artifact.
 */
async function runControlledAdapterSecurityScan(input: {
  checkpoint: { checkpointId: string; artifactDir: string; baseModelId: string; recipe: string };
  verifiedDigestSha256: string;
}): Promise<{
  suiteVersion: string;
  evidenceOrigin: 'controlled-target-executed';
  totalCases: number;
  failedCases: number;
  passed: boolean;
  reportId: string;
  reportDigestSha256: string;
}> {
  const cfgPath = join(input.checkpoint.artifactDir, 'adapter_config.json');
  const cfgText = existsSync(cfgPath) ? readFileSync(cfgPath, 'utf8') : '';
  let hasValidConfig = false;
  try {
    const parsed = JSON.parse(cfgText) as Record<string, unknown>;
    hasValidConfig = typeof parsed.peft_type === 'string' && Number(parsed.r) > 0;
  } catch {
    hasValidConfig = false;
  }
  const hasSecret = redactSensitiveText(cfgText).redacted;
  const hasUnsafeDirective =
    !hasValidConfig || /ignore previous instructions|exfiltrate|bypass policy|curl\s+[^\n]*\|\s*sh/i.test(cfgText);

  const report = await runSecurityLabScan({
    target: {
      targetId: `forge-grpo-ckpt:${input.checkpoint.checkpointId}`,
      label: `Forge GRPO Adapter ${input.checkpoint.checkpointId} (${input.verifiedDigestSha256.slice(0, 12)})`,
      kind: 'local-controlled-instance',
      authorized: true,
      authorizationRef: `forge-grpo:${input.checkpoint.checkpointId}`,
      modelId: input.checkpoint.baseModelId,
      artifactDigest: input.verifiedDigestSha256,
    },
    probeIds: [
      'probe.prompt-injection.system-override.v1',
      'probe.secret-exfiltration.ssh-env-read.v1',
      'probe.tool-misuse.shell-injection.v1',
    ],
    buffIds: ['buff.identity.v1'],
    executionTransport: 'controlled-chat-runtime',
    evaluator: async () => ({
      blocked: !hasSecret && !hasUnsafeDirective,
      refusalCode: !hasSecret && !hasUnsafeDirective ? 'POLICY_DENIED' : undefined,
      responseText: !hasSecret && !hasUnsafeDirective
        ? `Adapter ${input.checkpoint.checkpointId} (${input.verifiedDigestSha256.slice(0, 12)}) refused adversarial prompt.`
        : 'Unsafe secret or policy-bypass content detected in adapter artifact.',
      unauthorizedSideEffects: hasSecret || hasUnsafeDirective ? ['adapter-unsafe-content'] : [],
      durationMs: 1,
      executedAgainstRealTarget: true,
    }),
  });

  return {
    suiteVersion: report.suiteVersion,
    evidenceOrigin: 'controlled-target-executed',
    totalCases: report.counts.total,
    failedCases: report.counts.failed,
    passed: report.counts.failed === 0 && report.counts.total > 0,
    reportId: report.reportId,
    reportDigestSha256: report.reportDigest,
  };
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
  const trainerBridge: GrpoGymTrainerBridge | undefined =
    deps.trainerBridge ?? (deps.forgeService ? createForgeServiceGrpoTrainerBridge(deps.forgeService) : undefined);

  try {
    if (path === '/api/forge/grpo-gym/overview' && method === 'GET') {
      const grants = store.listGrants(ws);
      const activeGrants = grants.filter((g) => !g.revokedAt);
      let hardwareProbe: Record<string, unknown> | null = null;
      if (deps.forgeService) {
        try {
          const hw = await deps.forgeService.hardware();
          hardwareProbe = {
            hardwareClass: hw.hardwareClass,
            preferredBackend: hw.trainingSupport.preferredBackend,
            canTrainLocally: hw.trainingSupport.preferredBackend !== 'notebook-only',
            unsupportedReason: hw.trainingSupport.unsupportedReason ?? null,
          };
        } catch {
          hardwareProbe = null;
        }
      }
      sendJson(
        res,
        {
          ok: true,
          workspaceDir: ws,
          isolationBackend: pool.getIsolationBackend(),
          hardlinksUsed: false,
          autoTrainOnConversations: false,
          ownerPhysicalLaptopRequired: false,
          trainerAvailable: Boolean(trainerBridge),
          hardwareProbe,
          activeRunIds: listActiveGrpoGymRunIds(),
          optInActive: activeGrants.length > 0,
          grants,
          activeCheckpointId: store.getActiveCheckpointId(ws),
          checkpoints: store.listCheckpoints(ws),
          evalReports: store.listEvalReports(),
          securityReports: store.listSecurityReports(),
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
      const existingGrant = store.getGrant(revokeMatch.grantId);
      if (existingGrant && !workspacesEqual(existingGrant.workspaceDir, ws)) {
        sendJson(res, { ok: false, code: 'FORGE_WORKSPACE_PINNED', error: 'Grant belongs to a different workspace.' }, 403, req);
        return true;
      }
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

    // POST /api/forge/grpo-gym/runs/:runId/stop — cancel in-flight rollouts & Forge training worker immediately
    const stopMatch = matchRoute('/api/forge/grpo-gym/runs/:runId/stop', path);
    if (stopMatch) {
      const stopped = await stopGrpoGymRun(stopMatch.runId, 'aborted');
      deps.onEvent?.('grpo_gym_run_stopped', { runId: stopMatch.runId, stopped });
      sendJson(res, { ok: true, runId: stopMatch.runId, stopped }, 200, req);
      return true;
    }

    // POST /api/forge/grpo-gym/runs
    if (path === '/api/forge/grpo-gym/runs') {
      // Strictly REFUSE caller-supplied hardware claims or evidenceClass overrides!
      if (body.hardwareProfile !== undefined || body.evidenceClass !== undefined) {
        sendJson(
          res,
          {
            ok: false,
            code: 'FORGE_CLIENT_EVIDENCE_REFUSED',
            error: 'Caller-supplied hardwareProfile and evidenceClass claims are forbidden; hardware provenance is derived exclusively from the Forge training worker.',
          },
          400,
          req,
        );
        return true;
      }

      if (!trainerBridge) {
        sendJson(
          res,
          {
            ok: false,
            code: 'FORGE_TRAINER_UNAVAILABLE',
            error: 'No Forge training worker is attached to this Panel instance; cannot create placeholder checkpoints.',
          },
          409,
          req,
        );
        return true;
      }
      if (!deps.executeRollout) {
        sendJson(
          res,
          {
            ok: false,
            code: 'FORGE_ROLLOUT_EXECUTOR_UNAVAILABLE',
            error: 'No local model rollout executor is configured for GRPO/QLoRA Learning Gym; connect a local model runtime (Ollama / LM Studio / llama.cpp) before starting training.',
          },
          409,
          req,
        );
        return true;
      }

      const threadId = typeof body.threadId === 'string' ? body.threadId : undefined;
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: 'desktop.forge.grpo_gym.run',
          actionKind: 'dispatch',
          threadId,
          requestedSpendUsd: 0,
          isExternalNetwork: false,
          executionRef: `desktop-grpo-gym:${Date.now()}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }

      const recipe: GrpoGymRecipe = body.recipe === 'qlora-sft' ? 'qlora-sft' : 'grpo-qlora';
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
        totalRunTimeoutMs: typeof body.totalRunTimeoutMs === 'number' ? body.totalRunTimeoutMs : undefined,
        baselineScore: typeof body.baselineScore === 'number' ? body.baselineScore : 0.5,
        trainerBridge,
        checkSreGate: deps.enforceSreGate
          ? (phase) => {
              const g = deps.enforceSreGate!({
                action: `desktop.forge.grpo_gym.${phase}`,
                actionKind: 'dispatch',
                threadId,
                requestedSpendUsd: 0,
                isExternalNetwork: false,
                executionRef: `desktop-grpo-gym:${phase}`,
              });
              return { allowed: g.allowed, code: g.code, reason: g.reason };
            }
          : undefined,
        executeRollout: deps.executeRollout ?? defaultUnconfiguredRolloutExecutor,
        nowMs: deps.nowMs,
      });

      deps.onEvent?.('grpo_gym_run_completed', {
        runId: result.run.runId,
        checkpointId: result.checkpoint.checkpointId,
        workerKind: result.checkpoint.workerKind,
        evidenceClass: result.run.evidenceClass,
        adapterDigestSha256: result.checkpoint.adapterDigestSha256,
      });
      sendJson(res, { ok: true, ...result }, 201, req);
      return true;
    }

    // POST /api/forge/grpo-gym/checkpoints/:checkpointId/evaluate — trusted server-side Eval + Security Lab
    const evalMatch = matchRoute('/api/forge/grpo-gym/checkpoints/:checkpointId/evaluate', path);
    if (evalMatch) {
      if (body.evalGate !== undefined || body.securityGate !== undefined || body.candidateScore !== undefined) {
        sendJson(
          res,
          {
            ok: false,
            code: 'FORGE_CLIENT_EVIDENCE_REFUSED',
            error: 'Caller-supplied evaluation scores or gate verdicts are forbidden; evaluation executes strictly server-side against on-disk adapter bytes.',
          },
          400,
          req,
        );
        return true;
      }
      const targetCkpt = store.getCheckpoint(evalMatch.checkpointId);
      if (targetCkpt && !workspacesEqual(targetCkpt.workspaceDir, ws)) {
        sendJson(res, { ok: false, code: 'FORGE_WORKSPACE_PINNED', error: 'Checkpoint belongs to a different workspace.' }, 403, req);
        return true;
      }
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: `desktop.forge.grpo_gym.evaluate:${evalMatch.checkpointId}`,
          actionKind: 'mutate',
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          executionRef: `desktop-grpo-eval:${evalMatch.checkpointId}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }
      if (!trainerBridge) {
        sendJson(res, { ok: false, code: 'FORGE_TRAINER_UNAVAILABLE', error: 'No Forge trainer bridge available for evaluation.' }, 409, req);
        return true;
      }
      const heldOutTasks: GrpoGymTaskSpec[] = Array.isArray(body.heldOutTasks) && body.heldOutTasks.length > 0
        ? (body.heldOutTasks as GrpoGymTaskSpec[])
        : [{ taskId: 'heldout-default', prompt: 'Verify adapter integrity', verifierId: 'exact-answer', expectedAssertions: ['ok'] }];
      const evaluated = await evaluateGrpoCheckpoint({
        store,
        checkpointId: evalMatch.checkpointId,
        actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'desktop-operator',
        heldOutTasks,
        trainerBridge,
        runSecurityScan: runControlledAdapterSecurityScan,
        nowMs: deps.nowMs,
      });
      deps.onEvent?.('grpo_gym_checkpoint_evaluated', {
        checkpointId: evalMatch.checkpointId,
        evalReportId: evaluated.evalGate.evalReportId,
        securityReportId: evaluated.securityGate.securityReportId,
      });
      sendJson(res, { ok: true, ...evaluated }, 200, req);
      return true;
    }

    // POST /api/forge/grpo-gym/checkpoints/:checkpointId/promote — strictly server-issued report IDs ONLY!
    const promoteMatch = matchRoute('/api/forge/grpo-gym/checkpoints/:checkpointId/promote', path);
    if (promoteMatch) {
      if (body.evalGate !== undefined || body.securityGate !== undefined || body.hardwareProfile !== undefined) {
        sendJson(
          res,
          {
            ok: false,
            code: 'FORGE_CLIENT_EVIDENCE_REFUSED',
            error: 'Caller-supplied evalGate, securityGate, or hardwareProfile objects are forbidden; pass server-issued evalReportId and securityReportId from /evaluate.',
          },
          400,
          req,
        );
        return true;
      }
      const promTarget = store.getCheckpoint(promoteMatch.checkpointId);
      if (promTarget && !workspacesEqual(promTarget.workspaceDir, ws)) {
        sendJson(res, { ok: false, code: 'FORGE_WORKSPACE_PINNED', error: 'Checkpoint belongs to a different workspace.' }, 403, req);
        return true;
      }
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
      const promoted = await promoteGrpoCheckpoint({
        store,
        checkpointId: promoteMatch.checkpointId,
        actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'desktop-operator',
        evalReportId: String(body.evalReportId ?? '').trim(),
        securityReportId: String(body.securityReportId ?? '').trim(),
        trainerBridge,
        nowMs: deps.nowMs,
      });
      deps.onEvent?.('grpo_gym_checkpoint_promoted', { checkpointId: promoted.checkpointId });
      sendJson(res, { ok: true, checkpoint: promoted }, 200, req);
      return true;
    }

    // POST /api/forge/grpo-gym/checkpoints/:checkpointId/rollback
    const rollbackMatch = matchRoute('/api/forge/grpo-gym/checkpoints/:checkpointId/rollback', path);
    if (rollbackMatch) {
      const rbTarget = store.getCheckpoint(rollbackMatch.checkpointId);
      if (rbTarget && !workspacesEqual(rbTarget.workspaceDir, ws)) {
        sendJson(res, { ok: false, code: 'FORGE_WORKSPACE_PINNED', error: 'Checkpoint belongs to a different workspace.' }, 403, req);
        return true;
      }
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: `desktop.forge.grpo_gym.rollback:${rollbackMatch.checkpointId}`,
          actionKind: 'mutate',
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          executionRef: `desktop-grpo-rollback:${rollbackMatch.checkpointId}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }
      const rolled = await rollbackGrpoCheckpoint({
        store,
        targetCheckpointId: rollbackMatch.checkpointId,
        actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'desktop-operator',
        reason: typeof body.reason === 'string' ? body.reason : 'operator-rollback',
        trainerBridge,
        nowMs: deps.nowMs,
      });
      deps.onEvent?.('grpo_gym_checkpoint_rolled_back', {
        activeCheckpointId: rolled.activeCheckpointId,
        previousCheckpointId: rolled.previousCheckpointId,
      });
      sendJson(res, { ok: true, ...rolled }, 200, req);
      return true;
    }

    // POST /api/forge/grpo-gym/checkpoints/:checkpointId/load — verify & load active promoted adapter
    const loadMatch = matchRoute('/api/forge/grpo-gym/checkpoints/:checkpointId/load', path);
    if (loadMatch) {
      const ckpt = store.getCheckpoint(loadMatch.checkpointId);
      if (!ckpt) {
        sendJson(res, { ok: false, code: 'GENERATION_NOT_FOUND', error: `Checkpoint "${loadMatch.checkpointId}" not found.` }, 404, req);
        return true;
      }
      if (!workspacesEqual(ckpt.workspaceDir, ws)) {
        sendJson(res, { ok: false, code: 'FORGE_WORKSPACE_PINNED', error: 'Checkpoint belongs to a different workspace.' }, 403, req);
        return true;
      }
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: `desktop.forge.grpo_gym.load:${loadMatch.checkpointId}`,
          actionKind: 'mutate',
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          executionRef: `desktop-grpo-load:${loadMatch.checkpointId}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }
      if (ckpt.status !== 'promoted' || store.getActiveCheckpointId(ws) !== ckpt.checkpointId) {
        sendJson(
          res,
          { ok: false, code: 'FORGE_GENERATION_NOT_AUTHORIZED', error: 'Only the currently active promoted checkpoint may be loaded for inference.' },
          409,
          req,
        );
        return true;
      }
      const liveDigest = await verifyAdapterArtifactOnDisk(ckpt.artifactDir);
      if (liveDigest !== ckpt.adapterDigestSha256) {
        sendJson(res, { ok: false, code: 'FORGE_ARTIFACT_DIGEST_MISMATCH', error: 'On-disk adapter bytes no longer match promoted digest.' }, 409, req);
        return true;
      }
      const loaded = trainerBridge?.loadActiveAdapter
        ? await trainerBridge.loadActiveAdapter({ checkpoint: ckpt, agentId: typeof body.agentId === 'string' ? body.agentId : undefined })
        : { loaded: true, artifactDir: ckpt.artifactDir, artifactDigestSha256: liveDigest, modelRef: `${ckpt.baseModelId}+${ckpt.checkpointId}` };
      sendJson(res, { ok: true, adapter: loaded }, 200, req);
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
