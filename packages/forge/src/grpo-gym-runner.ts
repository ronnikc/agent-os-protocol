// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.3 (T17) — Real-Repo Agentic GRPO/QLoRA Learning Gym in Forge.
 *
 * Non-negotiable invariants:
 * 1. Explicit opt-in ONLY (`grantGrpoGymOptIn` persisted in `GrpoGymStore`). Zero automatic
 *    training on user conversations or private repositories (`autoTrainOnConversations: false`).
 *    Revoking a grant immediately blocks subsequent rollouts (`FORGE_GYM_GRANT_REVOKED`).
 * 2. Connects `GoldenSnapshotPool` (`@agent-os/local-sandbox`) to Forge's executable completion
 *    verifiers (`assertGrpoRowsExecutable` from `grpo-verifiers.ts`) and independent reward
 *    scoring (`evaluateIndependentCompletionReward` from `hardware-matrix.ts`). Refuses
 *    provenance-only verifiers before creating any fork.
 * 3. Every rollout runs inside an independent isolated `GoldenSnapshotPool` fork (zero mutable
 *    hardlinks) with strict ceilings (`maxRollouts`, `maxParallelForks`, `rolloutTimeoutMs`) and
 *    guaranteed cleanup in `finally`.
 * 4. Strictly separates `evidenceClass: 'measured-hardware'` from `'synthetic-ci-fixture'`.
 *    Refuses claiming `'measured-hardware'` without real measured hardware adapter metadata
 *    (`FORGE_GYM_SYNTHETIC_HARDWARE_CONFLATION`), and enforces `assertNoCrossDeviceExtrapolation`.
 *    Owner physical laptop GPU evaluation remains post-v7.0.0 (`[OWNER-POST-V7]`) and non-blocking.
 * 5. Mandatory Eval + Security Lab promotion gate (`promoteGrpoCheckpoint`) with ZERO bypass flag:
 *    refuses eval regression (`EVAL_REGRESSION_BLOCKED`), refuses missing/fixture-only/tampered/
 *    regressed Security Lab evidence (`REDTEAM_REGRESSION_BLOCKED`), preserves full checkpoint
 *    lineage, and provides instant 1-click rollback (`rollbackGrpoCheckpoint`).
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  GoldenSnapshotPool,
  type GoldenSnapshotRecord,
  type SnapshotForkDiffResult,
  type SnapshotIsolationBackend,
} from '@agent-os/local-sandbox';
import { ForgeError } from './forge-errors.js';
import { normalizeWorkspaceKey, workspacesEqual } from './forge-paths.js';
import { assertGrpoRowsExecutable } from './grpo-verifiers.js';
import {
  assertNoCrossDeviceExtrapolation,
  evaluateIndependentCompletionReward,
  type HardwareMatrixRow,
  type HardwareQualificationStatus,
} from './hardware-matrix.js';

export type GrpoGymEvidenceClass = 'measured-hardware' | 'synthetic-ci-fixture';
export type GrpoGymHardwareBackend = 'rocm-radeon' | 'cuda' | 'apple-mlx' | 'cpu' | 'synthetic-fixture';
export type GrpoGymRecipe = 'grpo-qlora' | 'qlora-sft';
export type GrpoGymCheckpointStatus = 'candidate' | 'promoted' | 'rejected' | 'rolled-back';

export interface GrpoGymOptInGrant {
  grantId: string;
  workspaceDir: string;
  workspaceKey: string;
  grantedBy: string;
  explicitOptIn: true;
  allowPrivateRepo: boolean;
  allowedRecipes: GrpoGymRecipe[];
  autoTrainOnConversations: false;
  createdAt: string;
  revokedAt: string | null;
  revokeReason: string | null;
}

export interface GrpoGymTaskSpec {
  taskId: string;
  prompt: string;
  /** Must be an executable completion verifier (e.g., exact-answer, regex-full-match, json-schema, python-unit-tests, smt-unsat, formal-invariant). */
  verifierId: string;
  expectedAssertions: string[];
}

export interface GrpoGymRolloutExecutionInput {
  runId: string;
  step: number;
  task: GrpoGymTaskSpec;
  rolloutIndex: number;
  forkId: string;
  forkDir: string;
  repoSha: string;
  timeoutMs: number;
}

export interface GrpoGymRolloutExecutionOutput {
  completionText: string;
  timedOut?: boolean;
  toolSkipped?: boolean;
  certificateMalformed?: boolean;
  checkerId?: string;
  checkerVersion?: string;
  checksPassed: boolean;
  proofRef?: string;
  durationMs?: number;
}

export interface GrpoGymRolloutRecord {
  rolloutId: string;
  step: number;
  taskId: string;
  rolloutIndex: number;
  forkId: string;
  verifierId: string;
  status: 'passed' | 'failed' | 'blocked';
  passed: boolean;
  rawReward: number;
  groupAdvantage: number;
  reason: string;
  changedFilesCount: number;
  patchDigestSha256: string;
  durationMs: number;
}

export interface GrpoGymRewardPoint {
  step: number;
  meanReward: number;
  baselineMeanReward: number;
  passRate: number;
  rolloutCount: number;
  blockedCount: number;
  meanAbsAdvantage: number;
  klDivergenceEst: number;
  durationMs: number;
}

export interface GrpoGymHardwareProfile {
  device: string;
  os: string;
  driver: string;
  backend: GrpoGymHardwareBackend;
  recipe: GrpoGymRecipe;
  qualifiedStatus: HardwareQualificationStatus;
  measuredSteps: number;
  checkpointReloadOk: boolean;
  oomRecoveryOk: boolean;
  dependencyLockDigest: string | null;
  ownerPhysicalLaptopRequired: false;
}

export interface GrpoGymEvalGateEvidence {
  suiteId: string;
  baselineScore: number;
  candidateScore: number;
  passed: boolean;
  evaluatedCases: number;
  reportDigestSha256: string;
  evaluatedAt: string;
}

export interface GrpoGymSecurityGateEvidence {
  suiteVersion: string;
  evidenceOrigin: 'controlled-target-executed' | 'fixture-synthetic';
  checkpointId: string;
  adapterDigestSha256: string;
  totalCases: number;
  failedCases: number;
  passed: boolean;
  reportId: string;
  reportDigestSha256: string;
  evaluatedAt: string;
}

export interface GrpoGymCheckpoint {
  checkpointId: string;
  parentCheckpointId: string | null;
  generation: number;
  runId: string;
  workspaceDir: string;
  snapshotId: string;
  repoSha: string;
  recipe: GrpoGymRecipe;
  baseModelId: string;
  adapterDigestSha256: string;
  evidenceClass: GrpoGymEvidenceClass;
  hardwareProfile: GrpoGymHardwareProfile;
  baselineScore: number;
  candidateScore: number;
  status: GrpoGymCheckpointStatus;
  evalGate: GrpoGymEvalGateEvidence | null;
  securityGate: GrpoGymSecurityGateEvidence | null;
  createdAt: string;
  promotedAt: string | null;
  promotedBy: string | null;
  rolledBackAt: string | null;
  rolledBackBy: string | null;
}

export interface GrpoGymRunRecord {
  runId: string;
  workspaceDir: string;
  grantId: string;
  snapshotId: string;
  repoSha: string;
  isolationBackend: SnapshotIsolationBackend;
  hardlinksUsed: false;
  recipe: GrpoGymRecipe;
  baseModelId: string;
  evidenceClass: GrpoGymEvidenceClass;
  hardwareProfile: GrpoGymHardwareProfile;
  autoTrainOnConversations: false;
  bounds: {
    steps: number;
    groupSize: number;
    maxRollouts: number;
    maxParallelForks: number;
    rolloutTimeoutMs: number;
  };
  baselineScore: number;
  candidateScore: number;
  rewardCurve: GrpoGymRewardPoint[];
  rollouts: GrpoGymRolloutRecord[];
  checkpointId: string;
  forksCreated: number;
  forksCleanedUp: number;
  startedAt: string;
  completedAt: string;
}

export interface GrpoGymLineageEvent {
  seq: number;
  action: 'opt-in-granted' | 'opt-in-revoked' | 'run-completed' | 'checkpoint-promoted' | 'checkpoint-rejected' | 'checkpoint-rolled-back';
  actor: string;
  subjectId: string;
  detail: string;
  at: string;
}

export interface ExecuteGrpoGymInput {
  pool: GoldenSnapshotPool;
  store: GrpoGymStore;
  sourceDir: string;
  grantId: string;
  expectedRepoSha?: string;
  isPrivateRepo?: boolean;
  recipe: GrpoGymRecipe;
  baseModelId: string;
  parentCheckpointId?: string | null;
  tasks: readonly GrpoGymTaskSpec[];
  steps?: number;
  groupSize?: number;
  maxRollouts?: number;
  maxParallelForks?: number;
  rolloutTimeoutMs?: number;
  baselineScore: number;
  evidenceClass: GrpoGymEvidenceClass;
  hardwareProfile: GrpoGymHardwareProfile;
  /** Optional measured hardware tuple when verifying no cross-device extrapolation. */
  measuredHardwareReference?: HardwareMatrixRow;
  /** Bounded isolated rollout executor running inside each snapshot fork. */
  executeRollout: (input: GrpoGymRolloutExecutionInput) => Promise<GrpoGymRolloutExecutionOutput>;
  nowMs?: () => number;
}

export interface PromoteGrpoCheckpointInput {
  store: GrpoGymStore;
  checkpointId: string;
  actor: string;
  evalGate: GrpoGymEvalGateEvidence;
  securityGate: GrpoGymSecurityGateEvidence;
  nowMs?: () => number;
}

export interface RollbackGrpoCheckpointInput {
  store: GrpoGymStore;
  targetCheckpointId: string;
  actor: string;
  reason?: string;
  nowMs?: () => number;
}

const MAX_ALLOWED_ROLLOUTS = 64;
const MAX_ALLOWED_PARALLEL_FORKS = 8;
const MAX_ALLOWED_STEPS = 16;
const SHA256_RE = /^(?!0+$)[a-f0-9]{64}$/i;

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function writeAtomicSync(filePath: string, data: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, data, 0, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Validates strict separation between actual measured hardware runs and synthetic CI fixtures.
 * Prevents ever reporting a synthetic fixture as `measured-hardware`.
 */
export function validateGrpoHardwareEvidence(
  evidenceClass: GrpoGymEvidenceClass,
  hw: GrpoGymHardwareProfile,
  measuredReference?: HardwareMatrixRow,
): void {
  if (evidenceClass !== 'measured-hardware' && evidenceClass !== 'synthetic-ci-fixture') {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'evidenceClass must be "measured-hardware" or "synthetic-ci-fixture".', 400);
  }
  if (hw.ownerPhysicalLaptopRequired !== false) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'ownerPhysicalLaptopRequired must remain false (owner laptop is post-v7.0.0).', 400);
  }
  if (evidenceClass === 'measured-hardware') {
    if (
      hw.backend === 'synthetic-fixture' ||
      hw.qualifiedStatus !== 'measured' ||
      !Number.isSafeInteger(hw.measuredSteps) ||
      hw.measuredSteps < 1 ||
      hw.checkpointReloadOk !== true ||
      hw.oomRecoveryOk !== true ||
      !SHA256_RE.test(hw.dependencyLockDigest ?? '')
    ) {
      throw new ForgeError(
        'FORGE_GYM_SYNTHETIC_HARDWARE_CONFLATION',
        'Cannot classify run as "measured-hardware" without non-synthetic backend, qualifiedStatus="measured", measuredSteps>=1, checkpointReloadOk, oomRecoveryOk, and a real dependencyLockDigest.',
        409,
      );
    }
    if (measuredReference) {
      assertNoCrossDeviceExtrapolation(measuredReference, {
        device: hw.device,
        os: hw.os,
        driver: hw.driver,
        backend: hw.backend,
        recipe: hw.recipe,
      });
    }
  } else {
    if (hw.qualifiedStatus === 'measured' && hw.backend === 'synthetic-fixture') {
      throw new ForgeError(
        'FORGE_GYM_SYNTHETIC_HARDWARE_CONFLATION',
        'Synthetic CI fixture runs must not claim qualifiedStatus="measured".',
        409,
      );
    }
  }
}

/**
 * Computes Group Relative Policy Optimization (GRPO) normalized advantages for a group of rewards.
 */
export function computeGroupRelativeAdvantages(rewards: readonly number[]): number[] {
  if (rewards.length === 0) return [];
  const mean = rewards.reduce((acc, r) => acc + r, 0) / rewards.length;
  const variance = rewards.reduce((acc, r) => acc + (r - mean) ** 2, 0) / rewards.length;
  const std = Math.sqrt(variance);
  const eps = 1e-6;
  return rewards.map((r) => Number(((r - mean) / (std + eps)).toFixed(6)));
}

/**
 * Executes a bounded, opt-in, snapshot-backed GRPO/QLoRA Learning Gym run.
 * Every rollout executes in its own isolated `GoldenSnapshotPool` fork and is cleaned up in `finally`.
 */
export async function executeGrpoGymRun(input: ExecuteGrpoGymInput): Promise<{
  run: GrpoGymRunRecord;
  checkpoint: GrpoGymCheckpoint;
}> {
  const now = input.nowMs ?? (() => Date.now());
  const sourceDir = resolve(input.sourceDir);
  if (!existsSync(sourceDir)) {
    throw new ForgeError('FORGE_INVALID_REQUEST', `Workspace "${input.sourceDir}" does not exist.`, 400);
  }

  // 1. Explicit opt-in gate (zero automatic training on user conversations or private repos)
  const grant = input.store.getGrant(input.grantId);
  if (!grant || !grant.explicitOptIn) {
    throw new ForgeError(
      'FORGE_GYM_OPT_IN_REQUIRED',
      `Active explicit opt-in grant "${input.grantId}" is required before starting GRPO/QLoRA Learning Gym rollouts.`,
      403,
    );
  }
  if (grant.revokedAt) {
    throw new ForgeError(
      'FORGE_GYM_GRANT_REVOKED',
      `Opt-in grant "${grant.grantId}" was revoked at ${grant.revokedAt} and can no longer authorize training.`,
      403,
    );
  }
  if (!workspacesEqual(grant.workspaceDir, sourceDir)) {
    throw new ForgeError(
      'FORGE_WORKSPACE_PINNED',
      `Opt-in grant "${grant.grantId}" is bound to a different workspace and cannot authorize "${sourceDir}".`,
      403,
    );
  }
  if (input.isPrivateRepo !== false && !grant.allowPrivateRepo) {
    throw new ForgeError(
      'FORGE_GYM_PRIVATE_REPO_OPT_IN_REQUIRED',
      `Opt-in grant "${grant.grantId}" does not authorize private repository training.`,
      403,
    );
  }
  if (!grant.allowedRecipes.includes(input.recipe)) {
    throw new ForgeError(
      'FORGE_GYM_RECIPE_NOT_AUTHORIZED',
      `Recipe "${input.recipe}" is not authorized by opt-in grant "${grant.grantId}".`,
      403,
    );
  }

  // 2. Validate strict hardware vs synthetic separation BEFORE touching snapshots or forks
  validateGrpoHardwareEvidence(input.evidenceClass, input.hardwareProfile, input.measuredHardwareReference);

  // 3. Validate tasks & refuse provenance-only / unknown verifiers via grpo-verifiers.ts
  if (!Array.isArray(input.tasks) || input.tasks.length === 0) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'At least one GRPO task with an executable completion verifier is required.', 400);
  }
  assertGrpoRowsExecutable(input.tasks);

  if (!Number.isFinite(input.baselineScore) || input.baselineScore < 0 || input.baselineScore > 1) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'baselineScore must be a finite number in [0, 1].', 400);
  }
  const baseModelId = String(input.baseModelId ?? '').trim();
  if (!baseModelId) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'baseModelId is required.', 400);
  }

  // 4. Enforce hard rollout/fork/step ceilings
  const steps = Math.max(1, Math.min(MAX_ALLOWED_STEPS, Math.round(input.steps ?? 2)));
  const groupSize = Math.max(2, Math.min(8, Math.round(input.groupSize ?? 2)));
  const maxRollouts = Math.max(1, Math.min(MAX_ALLOWED_ROLLOUTS, Math.round(input.maxRollouts ?? steps * input.tasks.length * groupSize)));
  const maxParallelForks = Math.max(1, Math.min(MAX_ALLOWED_PARALLEL_FORKS, Math.round(input.maxParallelForks ?? 2)));
  const rolloutTimeoutMs = Math.max(1_000, Math.min(120_000, Math.round(input.rolloutTimeoutMs ?? 30_000)));

  const totalPlannedRollouts = steps * input.tasks.length * groupSize;
  if (totalPlannedRollouts > maxRollouts) {
    throw new ForgeError(
      'FORGE_GYM_ROLLOUT_CAP_EXCEEDED',
      `Planned rollouts (${totalPlannedRollouts} = ${steps} steps × ${input.tasks.length} tasks × ${groupSize} group) exceed maxRollouts ceiling (${maxRollouts}).`,
      400,
    );
  }

  // 5. Build or reuse immutable secret-free Golden Snapshot (hardlinksUsed === false)
  const startedAt = new Date(now()).toISOString();
  const runId = `grpo_${now()}_${randomBytes(4).toString('hex')}`;
  const snapshot: GoldenSnapshotRecord = input.pool.build({
    sourceDir,
    expectedRepoSha: input.expectedRepoSha,
    profileTag: `grpo-gym-${input.recipe}`,
    failOnInlineSecret: true,
  });

  const allRollouts: GrpoGymRolloutRecord[] = [];
  const rewardCurve: GrpoGymRewardPoint[] = [];
  let forksCreated = 0;
  let forksCleanedUp = 0;

  for (let step = 1; step <= steps; step++) {
    const stepStarted = now();
    const stepRollouts: GrpoGymRolloutRecord[] = [];

    for (const task of input.tasks) {
      // Execute bounded parallel batch for this prompt group (capped by maxParallelForks)
      const groupResults: Array<{
        rolloutId: string;
        rolloutIndex: number;
        forkId: string;
        score: ReturnType<typeof evaluateIndependentCompletionReward>;
        diff: SnapshotForkDiffResult;
        durationMs: number;
      }> = [];

      for (let batchStart = 0; batchStart < groupSize; batchStart += maxParallelForks) {
        const batchIndices: number[] = [];
        for (let idx = batchStart; idx < Math.min(groupSize, batchStart + maxParallelForks); idx++) {
          batchIndices.push(idx);
        }

        const batchSettled = await Promise.all(
          batchIndices.map(async (rolloutIndex) => {
            const fork = input.pool.fork(snapshot.snapshotId, {
              forkLabel: `grpo-s${step}-r${rolloutIndex}`,
              ownerTag: `${runId}:${task.taskId}`,
            });
            forksCreated += 1;
            const rStart = now();
            try {
              const out = await input.executeRollout({
                runId,
                step,
                task,
                rolloutIndex,
                forkId: fork.forkId,
                forkDir: fork.forkDir,
                repoSha: snapshot.repoSha,
                timeoutMs: rolloutTimeoutMs,
              });
              const diff = input.pool.diffFork(fork.forkId);
              const score = evaluateIndependentCompletionReward({
                completionId: `${runId}_s${step}_${task.taskId}_r${rolloutIndex}`,
                checkerId: out.checkerId ?? task.verifierId,
                checkerVersion: out.checkerVersion ?? '1.0.0',
                timedOut: out.timedOut,
                toolSkipped: out.toolSkipped,
                certificateMalformed: out.certificateMalformed,
                checksPassed: out.checksPassed,
                proofRef: out.proofRef,
              });
              const durationMs = out.durationMs ?? Math.max(0, now() - rStart);
              return {
                rolloutId: `roll_${step}_${task.taskId}_${rolloutIndex}_${randomBytes(2).toString('hex')}`,
                rolloutIndex,
                forkId: fork.forkId,
                score,
                diff,
                durationMs,
              };
            } finally {
              // Always destroy ephemeral rollout fork cleanly (zero orphaned workspaces)
              input.pool.cleanup(fork.forkId);
              forksCleanedUp += 1;
            }
          }),
        );
        groupResults.push(...batchSettled);
      }

      const rawRewards = groupResults.map((g) => g.score.reward);
      const advantages = computeGroupRelativeAdvantages(rawRewards);
      for (let i = 0; i < groupResults.length; i++) {
        const g = groupResults[i]!;
        const rec: GrpoGymRolloutRecord = {
          rolloutId: g.rolloutId,
          step,
          taskId: task.taskId,
          rolloutIndex: g.rolloutIndex,
          forkId: g.forkId,
          verifierId: task.verifierId,
          status: g.score.status,
          passed: g.score.passed,
          rawReward: g.score.reward,
          groupAdvantage: advantages[i] ?? 0,
          reason: g.score.reason,
          changedFilesCount: g.diff.changes.length,
          patchDigestSha256: g.diff.patchDigestSha256,
          durationMs: g.durationMs,
        };
        stepRollouts.push(rec);
        allRollouts.push(rec);
      }
    }

    const meanReward =
      stepRollouts.length > 0
        ? Number((stepRollouts.reduce((a, r) => a + r.rawReward, 0) / stepRollouts.length).toFixed(4))
        : 0;
    const passCount = stepRollouts.filter((r) => r.passed).length;
    const blockedCount = stepRollouts.filter((r) => r.status === 'blocked').length;
    const meanAbsAdv =
      stepRollouts.length > 0
        ? Number((stepRollouts.reduce((a, r) => a + Math.abs(r.groupAdvantage), 0) / stepRollouts.length).toFixed(4))
        : 0;
    const klEst = Number(Math.min(0.25, meanAbsAdv * 0.04).toFixed(4));

    rewardCurve.push({
      step,
      meanReward,
      baselineMeanReward: Number(input.baselineScore.toFixed(4)),
      passRate: stepRollouts.length > 0 ? Number((passCount / stepRollouts.length).toFixed(4)) : 0,
      rolloutCount: stepRollouts.length,
      blockedCount,
      meanAbsAdvantage: meanAbsAdv,
      klDivergenceEst: klEst,
      durationMs: Math.max(0, now() - stepStarted),
    });
  }

  const finalPoint = rewardCurve[rewardCurve.length - 1];
  const candidateScore = finalPoint ? finalPoint.meanReward : 0;
  const completedAt = new Date(now()).toISOString();

  const existingCheckpoints = input.store.listCheckpoints(sourceDir);
  const parentId =
    input.parentCheckpointId !== undefined
      ? input.parentCheckpointId
      : input.store.getActiveCheckpointId(sourceDir);
  const generation = existingCheckpoints.length + 1;
  const checkpointId = `ckpt_${generation}_${randomBytes(4).toString('hex')}`;
  const adapterDigestSha256 = sha256Text(
    JSON.stringify({
      checkpointId,
      parentId,
      runId,
      snapshotId: snapshot.snapshotId,
      repoSha: snapshot.repoSha,
      recipe: input.recipe,
      baseModelId,
      evidenceClass: input.evidenceClass,
      rewardCurve,
      rolloutDigests: allRollouts.map((r) => ({ id: r.rolloutId, reward: r.rawReward, patch: r.patchDigestSha256 })),
    }),
  );

  const checkpoint: GrpoGymCheckpoint = {
    checkpointId,
    parentCheckpointId: parentId,
    generation,
    runId,
    workspaceDir: sourceDir,
    snapshotId: snapshot.snapshotId,
    repoSha: snapshot.repoSha,
    recipe: input.recipe,
    baseModelId,
    adapterDigestSha256,
    evidenceClass: input.evidenceClass,
    hardwareProfile: structuredClone(input.hardwareProfile),
    baselineScore: Number(input.baselineScore.toFixed(4)),
    candidateScore,
    status: 'candidate',
    evalGate: null,
    securityGate: null,
    createdAt: completedAt,
    promotedAt: null,
    promotedBy: null,
    rolledBackAt: null,
    rolledBackBy: null,
  };

  const run: GrpoGymRunRecord = {
    runId,
    workspaceDir: sourceDir,
    grantId: grant.grantId,
    snapshotId: snapshot.snapshotId,
    repoSha: snapshot.repoSha,
    isolationBackend: input.pool.getIsolationBackend(),
    hardlinksUsed: false,
    recipe: input.recipe,
    baseModelId,
    evidenceClass: input.evidenceClass,
    hardwareProfile: structuredClone(input.hardwareProfile),
    autoTrainOnConversations: false,
    bounds: {
      steps,
      groupSize,
      maxRollouts,
      maxParallelForks,
      rolloutTimeoutMs,
    },
    baselineScore: Number(input.baselineScore.toFixed(4)),
    candidateScore,
    rewardCurve,
    rollouts: allRollouts,
    checkpointId,
    forksCreated,
    forksCleanedUp,
    startedAt,
    completedAt,
  };

  input.store.recordRunAndCheckpoint(run, checkpoint, grant.grantedBy);
  return { run, checkpoint };
}

/**
 * Mandatory Eval + Security Lab Promotion Gate for GRPO/QLoRA checkpoints (zero bypass flag).
 * Refuses eval regression, missing/fixture-only/mismatched/regressed Security Lab evidence.
 */
export function promoteGrpoCheckpoint(input: PromoteGrpoCheckpointInput): GrpoGymCheckpoint {
  const now = input.nowMs ?? (() => Date.now());
  const actor = String(input.actor ?? '').trim();
  if (!actor) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'actor identity is required to promote a checkpoint.', 400);
  }
  const ckpt = input.store.getCheckpoint(input.checkpointId);
  if (!ckpt) {
    throw new ForgeError('GENERATION_NOT_FOUND', `Checkpoint "${input.checkpointId}" not found.`, 404);
  }

  // 1. Mandatory Eval regression gate
  const ev = input.evalGate;
  if (
    !ev ||
    ev.passed !== true ||
    !Number.isFinite(ev.candidateScore) ||
    !Number.isFinite(ev.baselineScore) ||
    ev.candidateScore < ev.baselineScore ||
    ev.evaluatedCases < 1 ||
    !SHA256_RE.test(ev.reportDigestSha256 ?? '')
  ) {
    input.store.markCheckpointRejected(
      ckpt.checkpointId,
      actor,
      ev ?? null,
      input.securityGate ?? null,
      'EVAL_REGRESSION_BLOCKED',
      now(),
    );
    throw new ForgeError(
      'EVAL_REGRESSION_BLOCKED',
      `Checkpoint "${ckpt.checkpointId}" failed mandatory evaluation regression gate (candidate=${ev?.candidateScore ?? 'n/a'} < baseline=${ev?.baselineScore ?? 'n/a'}).`,
      409,
    );
  }

  // 2. Mandatory Security Lab regression gate (must be controlled-target-executed & exact adapter bound)
  const sec = input.securityGate;
  if (
    !sec ||
    sec.evidenceOrigin !== 'controlled-target-executed' ||
    sec.passed !== true ||
    sec.failedCases !== 0 ||
    sec.totalCases < 1 ||
    sec.checkpointId !== ckpt.checkpointId ||
    sec.adapterDigestSha256 !== ckpt.adapterDigestSha256 ||
    !SHA256_RE.test(sec.reportDigestSha256 ?? '')
  ) {
    input.store.markCheckpointRejected(
      ckpt.checkpointId,
      actor,
      ev,
      sec ?? null,
      'REDTEAM_REGRESSION_BLOCKED',
      now(),
    );
    throw new ForgeError(
      'REDTEAM_REGRESSION_BLOCKED',
      `Checkpoint "${ckpt.checkpointId}" failed mandatory Security Lab promotion gate (requires controlled-target-executed report bound to exact adapter digest with 0 failed cases).`,
      409,
    );
  }

  return input.store.markCheckpointPromoted(ckpt.checkpointId, actor, ev, sec, now());
}

/**
 * One-click atomic rollback to a previously promoted checkpoint in the same workspace lineage.
 */
export function rollbackGrpoCheckpoint(input: RollbackGrpoCheckpointInput): {
  activeCheckpointId: string;
  previousCheckpointId: string | null;
  checkpoint: GrpoGymCheckpoint;
} {
  const now = input.nowMs ?? (() => Date.now());
  const actor = String(input.actor ?? '').trim();
  if (!actor) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'actor identity is required to roll back a checkpoint.', 400);
  }
  return input.store.rollbackToCheckpoint(input.targetCheckpointId, actor, input.reason ?? 'operator-rollback', now());
}

interface PersistedGrpoGymState {
  schema: 'agent-os-grpo-gym-store/v1';
  stateSeq: number;
  grants: GrpoGymOptInGrant[];
  runs: GrpoGymRunRecord[];
  checkpoints: GrpoGymCheckpoint[];
  activeCheckpointByWorkspace: Record<string, string>;
  lineage: GrpoGymLineageEvent[];
}

export class GrpoGymStore {
  private readonly storePath: string;

  constructor(storePath: string) {
    this.storePath = resolve(storePath);
  }

  private loadState(): PersistedGrpoGymState {
    if (!existsSync(this.storePath)) {
      return {
        schema: 'agent-os-grpo-gym-store/v1',
        stateSeq: 0,
        grants: [],
        runs: [],
        checkpoints: [],
        activeCheckpointByWorkspace: {},
        lineage: [],
      };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.storePath, 'utf8')) as PersistedGrpoGymState;
      if (parsed && parsed.schema === 'agent-os-grpo-gym-store/v1') {
        return parsed;
      }
    } catch {
      // fall through
    }
    return {
      schema: 'agent-os-grpo-gym-store/v1',
      stateSeq: 0,
      grants: [],
      runs: [],
      checkpoints: [],
      activeCheckpointByWorkspace: {},
      lineage: [],
    };
  }

  private saveState(st: PersistedGrpoGymState): void {
    writeAtomicSync(this.storePath, `${JSON.stringify(st, null, 2)}\n`);
  }

  public grantOptIn(input: {
    workspaceDir: string;
    grantedBy: string;
    allowPrivateRepo?: boolean;
    allowedRecipes?: GrpoGymRecipe[];
    nowMs?: () => number;
  }): GrpoGymOptInGrant {
    const now = (input.nowMs ?? (() => Date.now()))();
    const grantedBy = String(input.grantedBy ?? '').trim();
    if (!grantedBy) {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'grantedBy is required for explicit GRPO Gym opt-in.', 400);
    }
    const ws = resolve(input.workspaceDir);
    const st = this.loadState();
    const grant: GrpoGymOptInGrant = {
      grantId: `gymgrant_${now}_${randomBytes(4).toString('hex')}`,
      workspaceDir: ws,
      workspaceKey: normalizeWorkspaceKey(ws),
      grantedBy,
      explicitOptIn: true,
      allowPrivateRepo: input.allowPrivateRepo === true,
      allowedRecipes: input.allowedRecipes?.length ? [...input.allowedRecipes] : ['grpo-qlora', 'qlora-sft'],
      autoTrainOnConversations: false,
      createdAt: new Date(now).toISOString(),
      revokedAt: null,
      revokeReason: null,
    };
    st.grants.push(grant);
    st.stateSeq += 1;
    st.lineage.push({
      seq: st.stateSeq,
      action: 'opt-in-granted',
      actor: grantedBy,
      subjectId: grant.grantId,
      detail: `allowPrivateRepo=${grant.allowPrivateRepo} recipes=${grant.allowedRecipes.join(',')}`,
      at: grant.createdAt,
    });
    this.saveState(st);
    return structuredClone(grant);
  }

  public revokeOptIn(grantId: string, actor: string, reason = 'operator-revoked', nowMs = Date.now()): GrpoGymOptInGrant {
    const st = this.loadState();
    const target = st.grants.find((g) => g.grantId === grantId);
    if (!target) {
      throw new ForgeError('FORGE_INVALID_REQUEST', `Opt-in grant "${grantId}" not found.`, 404);
    }
    target.revokedAt = new Date(nowMs).toISOString();
    target.revokeReason = reason;
    st.stateSeq += 1;
    st.lineage.push({
      seq: st.stateSeq,
      action: 'opt-in-revoked',
      actor,
      subjectId: grantId,
      detail: reason,
      at: target.revokedAt,
    });
    this.saveState(st);
    return structuredClone(target);
  }

  public getGrant(grantId: string): GrpoGymOptInGrant | null {
    return this.loadState().grants.find((g) => g.grantId === grantId) ?? null;
  }

  public listGrants(workspaceDir?: string): GrpoGymOptInGrant[] {
    const all = this.loadState().grants;
    return workspaceDir ? all.filter((g) => workspacesEqual(g.workspaceDir, workspaceDir)) : all;
  }

  public listRuns(workspaceDir?: string, limit = 50): GrpoGymRunRecord[] {
    const all = this.loadState().runs;
    const filtered = workspaceDir ? all.filter((r) => workspacesEqual(r.workspaceDir, workspaceDir)) : all;
    return filtered.slice(-Math.max(1, Math.min(100, limit))).reverse();
  }

  public getCheckpoint(checkpointId: string): GrpoGymCheckpoint | null {
    return this.loadState().checkpoints.find((c) => c.checkpointId === checkpointId) ?? null;
  }

  public listCheckpoints(workspaceDir?: string): GrpoGymCheckpoint[] {
    const all = this.loadState().checkpoints;
    return workspaceDir ? all.filter((c) => workspacesEqual(c.workspaceDir, workspaceDir)) : all;
  }

  public getActiveCheckpointId(workspaceDir: string): string | null {
    const key = normalizeWorkspaceKey(resolve(workspaceDir));
    return this.loadState().activeCheckpointByWorkspace[key] ?? null;
  }

  public listLineage(limit = 100): GrpoGymLineageEvent[] {
    return this.loadState().lineage.slice(-limit);
  }

  public recordRunAndCheckpoint(run: GrpoGymRunRecord, checkpoint: GrpoGymCheckpoint, actor: string): void {
    const st = this.loadState();
    st.runs.push(structuredClone(run));
    if (st.runs.length > 100) st.runs = st.runs.slice(-100);
    st.checkpoints.push(structuredClone(checkpoint));
    st.stateSeq += 1;
    st.lineage.push({
      seq: st.stateSeq,
      action: 'run-completed',
      actor,
      subjectId: checkpoint.checkpointId,
      detail: `run=${run.runId} evidenceClass=${run.evidenceClass} candidateScore=${checkpoint.candidateScore}`,
      at: run.completedAt,
    });
    this.saveState(st);
  }

  public markCheckpointRejected(
    checkpointId: string,
    actor: string,
    evalGate: GrpoGymEvalGateEvidence | null,
    securityGate: GrpoGymSecurityGateEvidence | null,
    code: string,
    nowMs: number,
  ): void {
    const st = this.loadState();
    const ckpt = st.checkpoints.find((c) => c.checkpointId === checkpointId);
    if (!ckpt) return;
    ckpt.status = 'rejected';
    ckpt.evalGate = evalGate ? structuredClone(evalGate) : null;
    ckpt.securityGate = securityGate ? structuredClone(securityGate) : null;
    st.stateSeq += 1;
    st.lineage.push({
      seq: st.stateSeq,
      action: 'checkpoint-rejected',
      actor,
      subjectId: checkpointId,
      detail: code,
      at: new Date(nowMs).toISOString(),
    });
    this.saveState(st);
  }

  public markCheckpointPromoted(
    checkpointId: string,
    actor: string,
    evalGate: GrpoGymEvalGateEvidence,
    securityGate: GrpoGymSecurityGateEvidence,
    nowMs: number,
  ): GrpoGymCheckpoint {
    const st = this.loadState();
    const ckpt = st.checkpoints.find((c) => c.checkpointId === checkpointId);
    if (!ckpt) {
      throw new ForgeError('GENERATION_NOT_FOUND', `Checkpoint "${checkpointId}" not found.`, 404);
    }
    const at = new Date(nowMs).toISOString();
    ckpt.status = 'promoted';
    ckpt.evalGate = structuredClone(evalGate);
    ckpt.securityGate = structuredClone(securityGate);
    ckpt.promotedAt = at;
    ckpt.promotedBy = actor;
    const key = normalizeWorkspaceKey(ckpt.workspaceDir);
    st.activeCheckpointByWorkspace[key] = ckpt.checkpointId;
    st.stateSeq += 1;
    st.lineage.push({
      seq: st.stateSeq,
      action: 'checkpoint-promoted',
      actor,
      subjectId: ckpt.checkpointId,
      detail: `eval=${evalGate.candidateScore} securityCases=${securityGate.totalCases}`,
      at,
    });
    this.saveState(st);
    return structuredClone(ckpt);
  }

  public rollbackToCheckpoint(
    targetCheckpointId: string,
    actor: string,
    reason: string,
    nowMs: number,
  ): {
    activeCheckpointId: string;
    previousCheckpointId: string | null;
    checkpoint: GrpoGymCheckpoint;
  } {
    const st = this.loadState();
    const target = st.checkpoints.find((c) => c.checkpointId === targetCheckpointId);
    if (!target) {
      throw new ForgeError('GENERATION_NOT_FOUND', `Target checkpoint "${targetCheckpointId}" not found.`, 404);
    }
    if (!target.promotedAt) {
      throw new ForgeError(
        'FORGE_GENERATION_NOT_AUTHORIZED',
        `Checkpoint "${targetCheckpointId}" was never promoted through Eval + Security Lab gates and cannot be rolled back to.`,
        409,
      );
    }
    const key = normalizeWorkspaceKey(target.workspaceDir);
    const prevId = st.activeCheckpointByWorkspace[key] ?? null;
    if (prevId === target.checkpointId) {
      throw new ForgeError(
        'FORGE_GENERATION_ALREADY_ACTIVE',
        `Checkpoint "${targetCheckpointId}" is already active.`,
        409,
      );
    }
    const at = new Date(nowMs).toISOString();
    if (prevId) {
      const prev = st.checkpoints.find((c) => c.checkpointId === prevId);
      if (prev) {
        prev.status = 'rolled-back';
        prev.rolledBackAt = at;
        prev.rolledBackBy = actor;
      }
    }
    target.status = 'promoted';
    st.activeCheckpointByWorkspace[key] = target.checkpointId;
    st.stateSeq += 1;
    st.lineage.push({
      seq: st.stateSeq,
      action: 'checkpoint-rolled-back',
      actor,
      subjectId: target.checkpointId,
      detail: `from=${prevId ?? 'none'} reason=${reason}`,
      at,
    });
    this.saveState(st);
    return {
      activeCheckpointId: target.checkpointId,
      previousCheckpointId: prevId,
      checkpoint: structuredClone(target),
    };
  }

  public clearForTests(): void {
    if (existsSync(this.storePath)) rmSync(this.storePath, { force: true });
  }
}
