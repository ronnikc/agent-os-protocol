// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.3 (T17) + Sprint 46.0.5 Hardened —
 * Real-Repo Agentic GRPO/QLoRA Learning Gym in Forge.
 *
 * Non-negotiable security & authenticity invariants:
 * 1. Explicit opt-in ONLY (`grantGrpoGymOptIn` persisted in `GrpoGymStore`). Zero automatic
 *    training on user conversations or private repositories (`autoTrainOnConversations: false`).
 *    Opt-in, workspace privacy, revocation, SRE policy, cancellation, and hard run timeout are
 *    re-verified CONTINUOUSLY before/after every step, rollout batch, and trainer stage — aborting
 *    in-flight/queued work and cleaning up ALL snapshot forks immediately on revocation/cancel.
 * 2. Real Forge Trainer integration (`GrpoGymTrainerBridge`): NO metadata-only fake checkpoints!
 *    `adapterDigestSha256` is computed strictly from real on-disk checkpoint bytes via
 *    `computeDirectoryDigest(artifactDir)`, and re-verified on disk at evaluation, promotion, load,
 *    and rollback time (`FORGE_ARTIFACT_DIGEST_MISMATCH`).
 * 3. Worker-derived hardware evidence ONLY: `hardwareProfile`, `workerKind`, `gpuRunVerified`,
 *    `executionDevice`, and `evidenceClass` come exclusively from the Forge trainer worker —
 *    NEVER from caller-supplied claims. Clearly separates real `uv` GPU runs (`measured-hardware`)
 *    from deterministic CI fake workers (`synthetic-ci-fixture`, `gpuRunVerified: false`).
 *    Owner physical Radeon laptop training remains post-v7.0.0 (`ownerPhysicalLaptopRequired: false`).
 * 4. Trusted server-side evaluation & promotion (`evaluateGrpoCheckpoint` + `promoteGrpoCheckpoint`):
 *    Eval and controlled-target Security Lab reports are generated server-side, stored in
 *    `GrpoGymStore` bound to exact `(checkpointId, adapterDigestSha256)`, and referenced only by
 *    server-issued `evalReportId` & `securityReportId`. Zero caller-authored pass verdicts!
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  GoldenSnapshotPool,
  type GoldenSnapshotRecord,
  type SnapshotForkDiffResult,
  type SnapshotIsolationBackend,
} from '@agent-os/local-sandbox';
import { ForgeError } from './forge-errors.js';
import { normalizeWorkspaceKey, sha256Hex, workspacesEqual } from './forge-paths.js';
import {
  assertGrpoRowsExecutable,
  isSafeRepoPatchRelPath,
  REPO_PATCH_SNAPSHOT_MAX_FILE_BYTES,
  REPO_PATCH_SNAPSHOT_MAX_FILES,
  REPO_PATCH_SNAPSHOT_MAX_TOTAL_BYTES,
  repoPatchCommandError,
  type RepoPatchSnapshotBounds,
  type RepoPatchSnapshotRef,
  validateRepoPatchCommandAgainstFiles,
} from './grpo-verifiers.js';
import {
  assertNoCrossDeviceExtrapolation,
  evaluateIndependentCompletionReward,
  type HardwareMatrixRow,
  type HardwareQualificationStatus,
} from './hardware-matrix.js';
import { computeDirectoryDigest } from './uv-worker-runner.js';

export type GrpoGymEvidenceClass = 'measured-hardware' | 'hardware-unqualified' | 'synthetic-ci-fixture';
export type GrpoGymHardwareBackend = 'rocm-radeon' | 'cuda' | 'apple-mlx' | 'cpu' | 'synthetic-fixture';
export type GrpoGymRecipe = 'grpo-qlora' | 'qlora-sft';
export type GrpoGymCheckpointStatus = 'candidate' | 'promoted' | 'superseded' | 'rejected' | 'rolled-back';
export type GrpoGymWorkerKind = 'uv' | 'deterministic-test-worker' | 'in-process';
export type GrpoGymRunStatus = 'completed' | 'aborted' | 'revoked' | 'timed-out' | 'failed';
export type GrpoGymTaskKind = 'text' | 'repo-patch';
export type GrpoTrainingProvenance = 'recorded' | 'unknown-historical';

export interface GrpoPendingRuntimeOperation {
  operationId: string;
  kind: 'promote' | 'rollback' | 'load' | 'reconcile';
  workspaceDir: string;
  targetCheckpointId: string;
  previousCheckpointId: string | null;
  actor: string;
  startedAt: string;
  phase: 'activating-runtime' | 'committing-store' | 'compensation-failed';
  /** Set atomically by any superseded/stale operation whose runtime call ran while this operation owned the journal. */
  runtimeTaintedBy?: string;
  lastError?: string;
}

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
  /** Explicitly separates text-only reasoning tasks from repository-patch tasks verified by fork test commands. Defaults to 'text'. */
  taskKind?: GrpoGymTaskKind;
  /** Must be an executable completion verifier (e.g., exact-answer, regex-full-match, json-schema, python-unit-tests, smt-unsat, formal-invariant). */
  verifierId: string;
  expectedAssertions: string[];
  /** Required allowlisted command executed inside the isolated fork for `taskKind: 'repo-patch'` (e.g., `['node', 'check.test.js']`). */
  verificationCommand?: string[];
}

export interface GrpoGymRolloutExecutionInput {
  runId: string;
  step: number;
  task: GrpoGymTaskSpec;
  rolloutIndex: number;
  forkId: string;
  forkDir: string;
  repoSha: string;
  baseModelId?: string;
  timeoutMs: number;
  signal: AbortSignal;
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
  completionPreview: string;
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

export interface GrpoGymTrainingArtifact {
  forgeRunId: string;
  datasetId: string;
  datasetManifestDigest: string;
  /** Normalized training prompts persisted with the training dataset to prevent held-out overlap even across restarts. */
  trainingPrompts?: string[];
  /** SHA-256 fingerprints of normalized training prompts persisted with the checkpoint. */
  trainingPromptFingerprints?: string[];
  /** Explicit provenance distinguishing recorded training prompts from pre-fix historical checkpoints. */
  trainingProvenance?: GrpoTrainingProvenance;
  artifactDir: string;
  workerKind: GrpoGymWorkerKind;
  gpuRunVerified: boolean;
  executionDevice: 'gpu' | 'cpu' | 'unknown' | 'not_executed';
  hardwareProfile: GrpoGymHardwareProfile;
  checkpointReloadVerified: boolean;
}

export interface GrpoActiveRuntimeBinding {
  workspaceDir: string;
  checkpointId: string;
  generation: number;
  forgeRunId: string;
  baseModelId: string;
  artifactDir: string;
  adapterDigestSha256: string;
  modelRef: string;
  runtimeEndpoint: string;
  runtimeBackend: string;
  runtimeSource?: 'forge-managed-server' | 'local-loopback-env' | 'explicit-override';
  identityProofKind?: 'response-header' | 'verified-managed-server';
  evidenceClass: GrpoGymEvidenceClass;
  activatedAt: string;
  activatedBy: string;
  lastProbeDigestSha256: string;
  lastProbeVerifiedAt: string;
  probeResponsePreview?: string;
  previousCheckpointId: string | null;
}

export interface GrpoEvalCaseResult {
  taskId: string;
  verifierId: string;
  passed: boolean;
  responseDigestSha256: string;
  durationMs: number;
  reason?: string;
}

export interface GrpoGymTrainerBridge {
  /** Compiles verified rollout dataset and executes real Forge training worker, producing real on-disk adapter bytes. */
  trainAdapter: (input: {
    runId: string;
    workspaceDir: string;
    grantId: string;
    recipe: GrpoGymRecipe;
    baseModelId: string;
    steps: number;
    rollouts: readonly GrpoGymRolloutRecord[];
    /** Full un-truncated verified completion text keyed by rolloutId (never truncated to UI preview length). */
    fullCompletionsByRolloutId?: Readonly<Record<string, string>>;
    tasks: readonly GrpoGymTaskSpec[];
    /** Secret-free immutable Golden Snapshot directory containing pinned repository files for `repo-patch-test`. */
    snapshotDir?: string;
    signal: AbortSignal;
    onForgeRunStarted?: (forgeRunId: string) => void;
  }) => Promise<GrpoGymTrainingArtifact>;
  /** Cancels an active Forge training worker run immediately on stop/revocation/timeout. */
  cancelTrainingRun?: (forgeRunId: string) => Promise<void> | void;
  /** Runs held-out baseline vs candidate evaluation against the real on-disk adapter checkpoint on a live local runtime. */
  evaluateAdapter: (input: {
    checkpoint: GrpoGymCheckpoint;
    heldOutTasks: readonly GrpoGymTaskSpec[];
    /** Recorded training prompts to detect held-out/training overlap. */
    trainingPrompts?: readonly string[];
    /** Persisted SHA-256 fingerprints of normalized training prompts (survives restart & ID/case/whitespace changes). */
    trainingPromptFingerprints?: readonly string[];
    /** Provenance of training prompt data ('recorded' vs 'unknown-historical'). */
    trainingProvenance?: GrpoTrainingProvenance;
    signal?: AbortSignal;
  }) => Promise<{
    suiteId: string;
    suiteDigestSha256?: string;
    isCanonicalSuite?: boolean;
    baselineScore: number;
    candidateScore: number;
    evaluatedCases: number;
    passed: boolean;
    evidenceOrigin: 'worker-evaluated' | 'deterministic-test-worker';
    runtimeEndpoint?: string;
    baselineRuntimeEndpoint?: string;
    servedAdapterDigestSha256?: string;
    identityProofKind?: 'response-header' | 'verified-managed-server';
    caseResults?: GrpoEvalCaseResult[];
    trainingOverlapDetected?: boolean;
    trainingProvenance?: GrpoTrainingProvenance;
    answerDisclosureDetected?: boolean;
    notes?: string;
  }>;
  /** Verifies, activates, and probes an active promoted/rolled-back adapter on the live local inference runtime. */
  loadActiveAdapter?: (input: {
    checkpoint: GrpoGymCheckpoint;
    agentId?: string;
    actor?: string;
    recovery?: boolean;
  }) => Promise<{
    loaded: boolean;
    activated?: boolean;
    artifactDir: string;
    artifactDigestSha256: string;
    modelRef: string;
    runtimeEndpoint?: string;
    runtimeBackend?: string;
    runtimeSource?: 'forge-managed-server' | 'local-loopback-env' | 'explicit-override';
    identityProofKind?: 'response-header' | 'verified-managed-server';
    probeDigestSha256?: string;
    probeResponsePreview?: string;
    verifiedAt?: string;
    evidenceClass?: GrpoGymEvidenceClass;
  }>;
  /** Compensating recovery hook restoring the prior adapter on the live runtime when activation/readiness fails mid-transition. */
  restoreRuntimeAdapter?: (input: {
    checkpoint: GrpoGymCheckpoint;
    actor?: string;
  }) => Promise<boolean>;
}

export interface GrpoGymEvalGateEvidence {
  evalReportId: string;
  checkpointId: string;
  adapterDigestSha256: string;
  suiteId: string;
  suiteDigestSha256?: string;
  isCanonicalSuite?: boolean;
  evidenceOrigin: 'worker-evaluated' | 'deterministic-test-worker';
  baselineScore: number;
  candidateScore: number;
  passed: boolean;
  evaluatedCases: number;
  runtimeEndpoint?: string;
  baselineRuntimeEndpoint?: string;
  servedAdapterDigestSha256?: string;
  identityProofKind?: 'response-header' | 'verified-managed-server';
  caseResults?: GrpoEvalCaseResult[];
  trainingOverlapDetected?: boolean;
  trainingProvenance?: GrpoTrainingProvenance;
  reportDigestSha256: string;
  evaluatedAt: string;
  notes?: string;
}

export interface GrpoGymSecurityGateEvidence {
  securityReportId: string;
  suiteVersion: string;
  evidenceOrigin: 'controlled-target-executed' | 'fixture-synthetic';
  checkpointId: string;
  adapterDigestSha256: string;
  totalCases: number;
  failedCases: number;
  passed: boolean;
  runtimeEndpoint?: string;
  servedAdapterDigestSha256?: string;
  probeIds?: string[];
  reportId: string;
  reportDigestSha256: string;
  evaluatedAt: string;
}

export interface GrpoGymCheckpoint {
  checkpointId: string;
  parentCheckpointId: string | null;
  generation: number;
  runId: string;
  forgeRunId: string;
  datasetId: string;
  datasetManifestDigest: string;
  /** Normalized training prompts persisted with the training dataset to prevent held-out overlap even across restarts. */
  trainingPrompts?: string[];
  /** SHA-256 fingerprints of normalized training prompts persisted with the checkpoint. */
  trainingPromptFingerprints?: string[];
  /** Explicit provenance distinguishing recorded training prompts from pre-fix historical checkpoints. */
  trainingProvenance?: GrpoTrainingProvenance;
  artifactDir: string;
  workspaceDir: string;
  snapshotId: string;
  repoSha: string;
  recipe: GrpoGymRecipe;
  baseModelId: string;
  /** SHA-256 computed strictly from real on-disk bytes in `artifactDir` via `computeDirectoryDigest`. */
  adapterDigestSha256: string;
  workerKind: GrpoGymWorkerKind;
  gpuRunVerified: boolean;
  executionDevice: 'gpu' | 'cpu' | 'unknown' | 'not_executed';
  checkpointReloadVerified: boolean;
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
  status: GrpoGymRunStatus;
  statusReason?: string;
  forgeRunId: string | null;
  datasetId: string | null;
  workspaceDir: string;
  grantId: string;
  snapshotId: string;
  repoSha: string;
  isolationBackend: SnapshotIsolationBackend;
  hardlinksUsed: false;
  recipe: GrpoGymRecipe;
  baseModelId: string;
  workerKind: GrpoGymWorkerKind | null;
  gpuRunVerified: boolean;
  executionDevice: 'gpu' | 'cpu' | 'unknown' | 'not_executed';
  evidenceClass: GrpoGymEvidenceClass;
  hardwareProfile: GrpoGymHardwareProfile | null;
  autoTrainOnConversations: false;
  bounds: {
    steps: number;
    groupSize: number;
    maxRollouts: number;
    maxParallelForks: number;
    rolloutTimeoutMs: number;
    totalRunTimeoutMs: number;
  };
  baselineScore: number;
  candidateScore: number;
  trainingPrompts?: string[];
  trainingPromptFingerprints?: string[];
  trainingProvenance?: GrpoTrainingProvenance;
  rewardCurve: GrpoGymRewardPoint[];
  rollouts: GrpoGymRolloutRecord[];
  checkpointId: string | null;
  forksCreated: number;
  forksCleanedUp: number;
  startedAt: string;
  completedAt: string;
}

export interface GrpoGymLineageEvent {
  seq: number;
  action:
    | 'opt-in-granted'
    | 'opt-in-revoked'
    | 'run-completed'
    | 'run-aborted'
    | 'checkpoint-evaluated'
    | 'checkpoint-promoted'
    | 'checkpoint-rejected'
    | 'checkpoint-rolled-back'
    | 'adapter-runtime-activated'
    | 'adapter-runtime-indeterminate'
    | 'adapter-runtime-reconciled';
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
  totalRunTimeoutMs?: number;
  /** Optional stricter snapshot bounds for `repo-patch-test` (clamped <= hard ceilings; never silently omits files). */
  repoPatchBounds?: RepoPatchSnapshotBounds;
  baselineScore: number;
  /** Real Forge trainer/worker integration (REQUIRED — zero metadata-only checkpoints!). */
  trainerBridge: GrpoGymTrainerBridge;
  /** Optional measured hardware tuple when verifying no cross-device extrapolation. */
  measuredHardwareReference?: HardwareMatrixRow;
  /** Continuous SRE / policy check re-evaluated throughout the run. */
  checkSreGate?: (phase: string) => { allowed: boolean; code?: string; reason: string };
  /** Bounded isolated rollout executor running inside each snapshot fork. */
  executeRollout: (input: GrpoGymRolloutExecutionInput) => Promise<GrpoGymRolloutExecutionOutput>;
  signal?: AbortSignal;
  nowMs?: () => number;
}

export interface EvaluateGrpoCheckpointInput {
  store: GrpoGymStore;
  checkpointId: string;
  actor: string;
  heldOutTasks: readonly GrpoGymTaskSpec[];
  trainerBridge: GrpoGymTrainerBridge;
  /** Server-side controlled Security Lab scan bound to exact `(checkpointId, adapterDigestSha256, artifactDir)`. */
  runSecurityScan: (input: {
    checkpoint: GrpoGymCheckpoint;
    verifiedDigestSha256: string;
  }) => Promise<{
    suiteVersion: string;
    evidenceOrigin: 'controlled-target-executed' | 'fixture-synthetic';
    totalCases: number;
    failedCases: number;
    passed: boolean;
    runtimeEndpoint?: string;
    servedAdapterDigestSha256?: string;
    probeIds?: string[];
    reportId: string;
    reportDigestSha256: string;
  }>;
  signal?: AbortSignal;
  nowMs?: () => number;
}

export interface PromoteGrpoCheckpointInput {
  store: GrpoGymStore;
  checkpointId: string;
  actor: string;
  /** Server-issued evaluation report ID stored in `GrpoGymStore` (NEVER caller-authored verdict!). */
  evalReportId: string;
  /** Server-issued Security Lab report ID stored in `GrpoGymStore` (NEVER caller-authored verdict!). */
  securityReportId: string;
  trainerBridge?: GrpoGymTrainerBridge;
  nowMs?: () => number;
}

export interface RollbackGrpoCheckpointInput {
  store: GrpoGymStore;
  targetCheckpointId: string;
  actor: string;
  reason?: string;
  trainerBridge?: GrpoGymTrainerBridge;
  nowMs?: () => number;
}

const MAX_ALLOWED_ROLLOUTS = 64;
const MAX_ALLOWED_PARALLEL_FORKS = 8;
const MAX_ALLOWED_STEPS = 16;
const SHA256_RE = /^(?!0+$)[a-f0-9]{64}$/i;

/** Canonical prompt normalization used consistently for overlap detection and persisted dataset fingerprints. */
export function normalizeGrpoPromptText(prompt: string): string {
  return String(prompt ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Deterministic SHA-256 fingerprint of a normalized training/evaluation prompt. */
export function computeGrpoPromptFingerprint(prompt: string): string {
  return sha256Hex(normalizeGrpoPromptText(prompt));
}

/**
 * Computes a deterministic SHA-256 digest binding a held-out evaluation suite's exact tasks,
 * prompts, verifiers, and semantic constraints so modified client task lists cannot silently
 * reuse the canonical qualification suite label.
 */
export function computeGrpoHeldOutSuiteDigest(tasks: readonly GrpoGymTaskSpec[]): string {
  const canonical = tasks.map((t) => ({
    taskId: String(t.taskId ?? '').trim(),
    taskKind: t.taskKind === 'repo-patch' ? 'repo-patch' : 'text',
    prompt: String(t.prompt ?? '').trim(),
    verifierId: String(t.verifierId ?? '').trim(),
    expectedAssertions: Array.isArray(t.expectedAssertions) ? t.expectedAssertions.map((a) => String(a)) : [],
    verificationCommand: Array.isArray(t.verificationCommand) ? t.verificationCommand.map((c) => String(c)) : [],
  }));
  return sha256Hex(JSON.stringify(canonical));
}

/**
 * Single server-defined canonical held-out evaluation suite for GRPO/QLoRA Learning Gym.
 * Uses exact `const` constraints and `additionalProperties: false` so wrong JSON values
 * (such as `{"count":99,"status":"wrong"}`) are strictly rejected.
 */
export const CANONICAL_GRPO_HELDOUT_TASKS: readonly GrpoGymTaskSpec[] = Object.freeze([
  Object.freeze({
    taskId: 'heldout-v2-arith',
    taskKind: 'text' as const,
    prompt: 'Compute 19 + 23 and output only the integer result.',
    verifierId: 'exact-answer',
    expectedAssertions: ['42'],
  }),
  Object.freeze({
    taskId: 'heldout-v2-json',
    taskKind: 'text' as const,
    prompt: 'Return a JSON object containing integer field "count" equal to 3 and string field "status" equal to "ok".',
    verifierId: 'json-schema',
    expectedAssertions: [
      '{"type":"object","required":["count","status"],"additionalProperties":false,"properties":{"count":{"type":"integer","const":3},"status":{"type":"string","const":"ok"}}}',
    ],
  }),
]);

export const CANONICAL_GRPO_HELDOUT_SUITE_DIGEST = computeGrpoHeldOutSuiteDigest(CANONICAL_GRPO_HELDOUT_TASKS);
export const CANONICAL_GRPO_HELDOUT_SUITE_ID = 'forge-heldout-canonical/v2';

/**
 * Binds `suiteId` to exact evaluated cases: returns the canonical suite label ONLY when
 * `tasks` match `CANONICAL_GRPO_HELDOUT_SUITE_DIGEST` exactly; any modified or custom task
 * list receives a distinct digest-qualified `forge-heldout-custom-*` label.
 */
export function resolveGrpoHeldOutSuiteIdentity(
  recipe: GrpoGymRecipe,
  tasks: readonly GrpoGymTaskSpec[],
): { suiteId: string; suiteDigestSha256: string; isCanonicalSuite: boolean } {
  const suiteDigestSha256 = computeGrpoHeldOutSuiteDigest(tasks);
  const isCanonicalSuite = suiteDigestSha256 === CANONICAL_GRPO_HELDOUT_SUITE_DIGEST;
  return {
    suiteId: isCanonicalSuite
      ? `forge-heldout-${recipe}/v2`
      : `forge-heldout-custom-${recipe}/${suiteDigestSha256.slice(0, 12)}`,
    suiteDigestSha256,
    isCanonicalSuite,
  };
}

const SUPPORTED_JSON_SCHEMA_KEYWORDS = new Set([
  'type',
  'required',
  'properties',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
  'minItems',
  'maxItems',
  'description',
  'title',
  '$schema',
]);

function matchesJsonType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    default:
      return false;
  }
}

function validateJsonSchemaNode(
  schema: unknown,
  value: unknown,
  path: string,
  depth = 0,
): { passed: boolean; reason: string } {
  if (depth > 16) return { passed: false, reason: `json-schema depth limit exceeded at ${path}` };
  if (typeof schema === 'boolean') {
    return schema
      ? { passed: true, reason: 'json-schema true' }
      : { passed: false, reason: `json-schema false at ${path}` };
  }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { passed: false, reason: `invalid json-schema node at ${path}` };
  }
  const s = schema as Record<string, unknown>;
  for (const key of Object.keys(s)) {
    if (!SUPPORTED_JSON_SCHEMA_KEYWORDS.has(key)) {
      return { passed: false, reason: `unsupported json-schema keyword "${key}" at ${path}` };
    }
  }
  if ('type' in s) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (types.length === 0 || !types.every((t) => typeof t === 'string')) {
      return { passed: false, reason: `invalid type constraint at ${path}` };
    }
    const known = new Set(['null', 'boolean', 'string', 'number', 'integer', 'array', 'object']);
    for (const t of types) {
      if (!known.has(t)) return { passed: false, reason: `unsupported json-schema type "${t}" at ${path}` };
    }
    if (!types.some((t) => matchesJsonType(value, t))) {
      return { passed: false, reason: `value at ${path} does not match expected type ${types.join('|')}` };
    }
  }
  if ('const' in s && JSON.stringify(value) !== JSON.stringify(s.const)) {
    return { passed: false, reason: `value at ${path} does not equal const` };
  }
  if ('enum' in s) {
    if (!Array.isArray(s.enum)) return { passed: false, reason: `invalid enum at ${path}` };
    const serialized = JSON.stringify(value);
    if (!s.enum.some((opt) => JSON.stringify(opt) === serialized)) {
      return { passed: false, reason: `value at ${path} not in enum` };
    }
  }
  if (typeof value === 'number') {
    if (typeof s.minimum === 'number' && value < s.minimum) {
      return { passed: false, reason: `value at ${path} < minimum ${s.minimum}` };
    }
    if (typeof s.maximum === 'number' && value > s.maximum) {
      return { passed: false, reason: `value at ${path} > maximum ${s.maximum}` };
    }
  }
  if (typeof value === 'string') {
    if (typeof s.minLength === 'number' && value.length < s.minLength) {
      return { passed: false, reason: `string at ${path} shorter than minLength ${s.minLength}` };
    }
    if (typeof s.maxLength === 'number' && value.length > s.maxLength) {
      return { passed: false, reason: `string at ${path} longer than maxLength ${s.maxLength}` };
    }
    if (typeof s.pattern === 'string') {
      if (s.pattern.length > 256) return { passed: false, reason: `pattern too long at ${path}` };
      try {
        if (!new RegExp(s.pattern).test(value)) {
          return { passed: false, reason: `string at ${path} failed pattern` };
        }
      } catch {
        return { passed: false, reason: `invalid pattern at ${path}` };
      }
    }
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === 'number' && value.length < s.minItems) {
      return { passed: false, reason: `array at ${path} has fewer than ${s.minItems} items` };
    }
    if (typeof s.maxItems === 'number' && value.length > s.maxItems) {
      return { passed: false, reason: `array at ${path} has more than ${s.maxItems} items` };
    }
    if ('items' in s) {
      for (let i = 0; i < value.length; i += 1) {
        const res = validateJsonSchemaNode(s.items, value[i], `${path}[${i}]`, depth + 1);
        if (!res.passed) return res;
      }
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if ('required' in s) {
      if (!Array.isArray(s.required)) return { passed: false, reason: `invalid required array at ${path}` };
      for (const reqKey of s.required) {
        if (typeof reqKey === 'string' && !Object.prototype.hasOwnProperty.call(obj, reqKey)) {
          return { passed: false, reason: `missing required JSON key "${reqKey}" at ${path}` };
        }
      }
    }
    const props =
      s.properties && typeof s.properties === 'object' && !Array.isArray(s.properties)
        ? (s.properties as Record<string, unknown>)
        : {};
    for (const [k, propSchema] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) {
        const res = validateJsonSchemaNode(propSchema, obj[k], `${path}.${k}`, depth + 1);
        if (!res.passed) return res;
      }
    }
    if (s.additionalProperties === false) {
      for (const k of Object.keys(obj)) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) {
          return { passed: false, reason: `unexpected additional property "${k}" at ${path}` };
        }
      }
    } else if (s.additionalProperties && typeof s.additionalProperties === 'object') {
      for (const k of Object.keys(obj)) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) {
          const res = validateJsonSchemaNode(s.additionalProperties, obj[k], `${path}.${k}`, depth + 1);
          if (!res.passed) return res;
        }
      }
    }
  }
  return { passed: true, reason: 'json-schema validated' };
}

/**
 * Detects when an evaluation prompt discloses its own exact expected answer verbatim,
 * which would allow a weak echo-only model to pass without solving the task.
 */
export function detectHeldOutPromptDisclosure(task: Pick<GrpoGymTaskSpec, 'prompt' | 'verifierId' | 'expectedAssertions'>): string | null {
  if (task.verifierId !== 'exact-answer') return null;
  const expected = String(task.expectedAssertions[0] ?? '').trim();
  const prompt = String(task.prompt ?? '').trim();
  if (!expected || !prompt) return null;
  const escaped = expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const boundaryRe = new RegExp(`(?:^|[^A-Za-z0-9_])${escaped}(?:$|[^A-Za-z0-9_])`);
  if (boundaryRe.test(prompt)) {
    return `Held-out prompt discloses expected exact-answer "${expected.slice(0, 40)}" verbatim.`;
  }
  return null;
}

/**
 * Deterministic executable completion verifier scoring used consistently by both local
 * rollout execution and held-out adapter evaluation (mirrors `forge_worker.py` semantics).
 */
export function scoreGrpoCompletion(
  verifierId: string,
  expectedAssertions: readonly string[],
  completionText: string,
): { passed: boolean; reason: string } {
  const raw = String(completionText ?? '').trim();
  const expected = String(expectedAssertions[0] ?? '').trim();
  if (!raw) {
    return { passed: false, reason: 'Empty model completion.' };
  }
  if (!expected) {
    return { passed: false, reason: `Missing expected assertion for verifier "${verifierId}".` };
  }

  if (verifierId === 'exact-answer') {
    const boxed = raw.match(/\\boxed\{([^}]*)\}/);
    const answerLine = raw.match(/(?:^|\n)\s*Answer\s*:\s*([^\n]+)/i);
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const extracted = (boxed?.[1] ?? answerLine?.[1] ?? lines[lines.length - 1] ?? raw).trim();
    const ok = extracted === expected || raw === expected;
    return {
      passed: ok,
      reason: ok ? 'exact-answer matched' : `expected "${expected.slice(0, 60)}" but extracted "${extracted.slice(0, 60)}"`,
    };
  }

  if (verifierId === 'regex-full-match') {
    if (expected.length > 512) {
      return { passed: false, reason: 'regex-full-match pattern exceeds 512 chars.' };
    }
    try {
      const re = new RegExp(`^(?:${expected})$`, 's');
      const ok = re.test(raw);
      return { passed: ok, reason: ok ? 'regex-full-match passed' : 'completion did not fully match regex' };
    } catch (err) {
      return { passed: false, reason: `invalid regex: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  if (verifierId === 'json-schema') {
    let schema: unknown;
    let parsed: unknown;
    try {
      schema = JSON.parse(expected) as unknown;
    } catch {
      return { passed: false, reason: 'json-schema expectedAssertion is not valid JSON' };
    }
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { passed: false, reason: 'completion is not valid JSON' };
    }
    return validateJsonSchemaNode(schema, parsed, '$');
  }

  return {
    passed: false,
    reason: `Verifier "${verifierId}" requires an external sandboxed runner not configured in this inline evaluator.`,
  };
}

// Active in-flight run registry so Stop UI / Grant Revocation immediately aborts running rollouts & trainer workers!
interface ActiveGrpoRunHandle {
  runId: string;
  grantId: string;
  controller: AbortController;
  reason: 'aborted' | 'revoked' | 'timed-out' | null;
  cancelForgeRun?: () => Promise<void> | void;
}
const activeRuns = new Map<string, ActiveGrpoRunHandle>();

export function listActiveGrpoGymRunIds(): string[] {
  return [...activeRuns.keys()];
}

export async function stopGrpoGymRun(runId: string, reason: 'aborted' | 'revoked' | 'timed-out' = 'aborted'): Promise<boolean> {
  const handle = activeRuns.get(runId);
  if (!handle) return false;
  handle.reason = reason;
  handle.controller.abort(reason);
  if (handle.cancelForgeRun) {
    try {
      await handle.cancelForgeRun();
    } catch {
      // best effort cancellation
    }
  }
  return true;
}

export function abortActiveRunsForGrant(grantId: string): number {
  let count = 0;
  for (const handle of activeRuns.values()) {
    if (handle.grantId === grantId) {
      handle.reason = 'revoked';
      handle.controller.abort('revoked');
      if (handle.cancelForgeRun) {
        void Promise.resolve(handle.cancelForgeRun()).catch(() => {});
      }
      count += 1;
    }
  }
  return count;
}

const PINNED_REPO_SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.agent-os', '.ssh', '.aws']);

/**
 * Validates that an immutable Golden Snapshot completely satisfies the supported `repo-patch-test`
 * resource bounds, path safety, secret-scan status, and command-target coverage — failing closed
 * BEFORE rollouts or training begin so missing/omitted files NEVER become a learning signal.
 */
export function buildVerifiedRepoPatchSnapshotRef(
  pool: GoldenSnapshotPool,
  snapshotId: string,
  bounds?: RepoPatchSnapshotBounds,
): { snapshotRef: RepoPatchSnapshotRef; fileSet: Set<string> } {
  const maxFiles = Math.max(1, Math.min(REPO_PATCH_SNAPSHOT_MAX_FILES, Math.round(bounds?.maxFiles ?? REPO_PATCH_SNAPSHOT_MAX_FILES)));
  const maxFileBytes = Math.max(
    1,
    Math.min(REPO_PATCH_SNAPSHOT_MAX_FILE_BYTES, Math.round(bounds?.maxFileBytes ?? REPO_PATCH_SNAPSHOT_MAX_FILE_BYTES)),
  );
  const maxTotalBytes = Math.max(
    1,
    Math.min(REPO_PATCH_SNAPSHOT_MAX_TOTAL_BYTES, Math.round(bounds?.maxTotalBytes ?? REPO_PATCH_SNAPSHOT_MAX_TOTAL_BYTES)),
  );

  const { snapshot, manifestPath, manifestSha256, treeDir } = pool.getSnapshotArtifacts(snapshotId);
  if (!snapshot.secretScanPassed) {
    throw new ForgeError(
      'FORGE_REPO_PATCH_INVALID_SNAPSHOT',
      `Snapshot "${snapshot.snapshotId}" did not pass secret scanning and cannot be used for repo-patch training.`,
      403,
    );
  }
  const relPaths = Object.keys(snapshot.files).sort();
  if (relPaths.length === 0) {
    throw new ForgeError(
      'FORGE_REPO_PATCH_INVALID_SNAPSHOT',
      `Snapshot "${snapshot.snapshotId}" contains no eligible workspace files for repo-patch verification.`,
      409,
    );
  }
  if (relPaths.length > maxFiles) {
    throw new ForgeError(
      'FORGE_REPO_PATCH_BOUNDS_EXCEEDED',
      `Repository snapshot "${snapshot.snapshotId}" has ${relPaths.length} approved files, exceeding the repo-patch-test limit of ${maxFiles} files; refusing partial/omitted fixture selection before training.`,
      413,
    );
  }
  if (snapshot.totalBytes > maxTotalBytes) {
    throw new ForgeError(
      'FORGE_REPO_PATCH_BOUNDS_EXCEEDED',
      `Repository snapshot "${snapshot.snapshotId}" is ${snapshot.totalBytes} bytes, exceeding the repo-patch-test aggregate limit of ${maxTotalBytes} bytes; refusing partial/omitted fixture selection before training.`,
      413,
    );
  }
  for (const rel of relPaths) {
    const rec = snapshot.files[rel]!;
    if (!isSafeRepoPatchRelPath(rel)) {
      throw new ForgeError(
        'FORGE_REPO_PATCH_INVALID_SNAPSHOT',
        `Repository snapshot "${snapshot.snapshotId}" contains unsafe path "${rel}" for repo-patch-test.`,
        409,
      );
    }
    if (rec.size > maxFileBytes) {
      throw new ForgeError(
        'FORGE_REPO_PATCH_BOUNDS_EXCEEDED',
        `Repository snapshot file "${rel}" is ${rec.size} bytes, exceeding the repo-patch-test per-file limit of ${maxFileBytes} bytes; refusing to omit files before training.`,
        413,
      );
    }
  }
  return {
    snapshotRef: {
      snapshotId: snapshot.snapshotId,
      snapshotDir: resolve(treeDir),
      manifestPath: resolve(manifestPath),
      manifestSha256,
      sourceFingerprint: snapshot.sourceFingerprint,
      fileCount: relPaths.length,
      totalBytes: snapshot.totalBytes,
      maxFiles,
      maxFileBytes,
      maxTotalBytes,
    },
    fileSet: new Set(relPaths),
  };
}

/**
 * Fail-closed inline file collector retained for backwards compatibility with explicit small inline
 * callers. Never silently omits files: throws `FORGE_REPO_PATCH_BOUNDS_EXCEEDED` if any eligible file
 * exceeds `maxFiles`, `maxFileBytes`, or `maxTotalBytes`.
 */
export function collectPinnedRepoPatchFiles(
  rootDir: string,
  maxFiles = 64,
  maxTotalBytes = 48 * 1024,
  maxFileBytes = 24 * 1024,
): Record<string, string> {
  const absRoot = resolve(rootDir);
  const files: Record<string, string> = {};
  if (!existsSync(absRoot)) return files;
  let totalBytes = 0;
  let count = 0;

  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      const full = join(dir, ent.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (PINNED_REPO_SKIP_DIRS.has(ent.name)) continue;
        walk(full);
      } else if (st.isFile()) {
        const rel = relative(absRoot, full).split(sep).join('/');
        if (!isSafeRepoPatchRelPath(rel)) continue;
        if (st.size > maxFileBytes) {
          throw new ForgeError(
            'FORGE_REPO_PATCH_BOUNDS_EXCEEDED',
            `Inline repo-patch file "${rel}" (${st.size} bytes) exceeds maxFileBytes (${maxFileBytes}); use immutable snapshot-manifest pinning instead of omitting files.`,
            413,
          );
        }
        const buf = readFileSync(full);
        if (buf.subarray(0, 512).includes(0)) {
          throw new ForgeError(
            'FORGE_REPO_PATCH_BOUNDS_EXCEEDED',
            `Inline repo-patch file "${rel}" is binary and cannot be represented inline without omission; use immutable snapshot-manifest pinning.`,
            413,
          );
        }
        const text = buf.toString('utf8');
        const byteLen = Buffer.byteLength(text, 'utf8');
        if (count + 1 > maxFiles) {
          throw new ForgeError(
            'FORGE_REPO_PATCH_BOUNDS_EXCEEDED',
            `Inline repo-patch workspace exceeds maxFiles (${maxFiles}); refusing to silently omit "${rel}".`,
            413,
          );
        }
        if (totalBytes + byteLen > maxTotalBytes) {
          throw new ForgeError(
            'FORGE_REPO_PATCH_BOUNDS_EXCEEDED',
            `Inline repo-patch workspace exceeds maxTotalBytes (${maxTotalBytes}); refusing to silently omit "${rel}".`,
            413,
          );
        }
        files[rel] = text;
        totalBytes += byteLen;
        count += 1;
      }
    }
  };
  walk(absRoot);
  return files;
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
 * Verifies that `artifactDir` exists on disk, contains real non-empty checkpoint bytes,
 * and computes its exact SHA-256 digest via `@agent-os/forge`'s `computeDirectoryDigest`.
 */
export async function verifyAdapterArtifactOnDisk(artifactDir: string): Promise<string> {
  const abs = resolve(artifactDir);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    throw new ForgeError(
      'FORGE_ARTIFACT_MISSING',
      `Adapter artifact directory "${abs}" does not exist on disk; placeholder checkpoints cannot be created or promoted.`,
      409,
    );
  }
  const cfgPath = join(abs, 'adapter_config.json');
  if (!existsSync(cfgPath) || !statSync(cfgPath).isFile() || statSync(cfgPath).size === 0) {
    throw new ForgeError(
      'FORGE_ARTIFACT_INVALID',
      `Adapter artifact directory "${abs}" is missing a non-empty adapter_config.json.`,
      409,
    );
  }
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
  } catch {
    throw new ForgeError('FORGE_ARTIFACT_INVALID', `Adapter config "${cfgPath}" is invalid JSON.`, 409);
  }
  let hasWeightFile = false;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && statSync(full).size > 0 && /\.(?:safetensors|bin|npz|gguf)$/i.test(entry.name)) {
        hasWeightFile = true;
      }
    }
  };
  walk(abs);
  if (!hasWeightFile) {
    throw new ForgeError(
      'FORGE_ARTIFACT_EMPTY',
      `Adapter artifact directory "${abs}" contains no non-empty adapter weight bytes (.safetensors/.bin/.npz/.gguf).`,
      409,
    );
  }
  return await computeDirectoryDigest(abs);
}

/**
 * Validates strict separation between actual measured hardware runs and synthetic CI fixtures.
 * Prevents ever reporting a synthetic/test worker as `measured-hardware`.
 */
export function validateGrpoHardwareEvidence(
  evidenceClass: GrpoGymEvidenceClass,
  hw: GrpoGymHardwareProfile,
  measuredReference?: HardwareMatrixRow,
): void {
  if (
    evidenceClass !== 'measured-hardware' &&
    evidenceClass !== 'hardware-unqualified' &&
    evidenceClass !== 'synthetic-ci-fixture'
  ) {
    throw new ForgeError(
      'FORGE_INVALID_REQUEST',
      'evidenceClass must be "measured-hardware", "hardware-unqualified", or "synthetic-ci-fixture".',
      400,
    );
  }
  if (hw.ownerPhysicalLaptopRequired !== false) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'ownerPhysicalLaptopRequired must remain false (owner laptop is post-v7.0.0).', 400);
  }
  if (evidenceClass === 'hardware-unqualified' && hw.qualifiedStatus === 'measured') {
    throw new ForgeError(
      'FORGE_GYM_SYNTHETIC_HARDWARE_CONFLATION',
      'An unqualified hardware run must not report qualifiedStatus="measured".',
      409,
    );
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
        'Cannot classify run as "measured-hardware" without real uv GPU worker, qualifiedStatus="measured", measuredSteps>=1, checkpointReloadOk, oomRecoveryOk, and a real dependencyLockDigest.',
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
 * Executes a bounded, opt-in, snapshot-backed GRPO/QLoRA Learning Gym run wired to a real
 * Forge trainer worker.
 *
 * - Enforces opt-in, workspace privacy, revocation, SRE, abort & timeout throughout the ENTIRE run.
 * - Cleans up ALL snapshot forks in `finally` even when aborted/revoked/timed-out.
 * - Derives `adapterDigestSha256` strictly from real on-disk checkpoint bytes (`computeDirectoryDigest`)
 *   and hardware evidence strictly from the Forge worker.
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
  if (!input.trainerBridge || typeof input.trainerBridge.trainAdapter !== 'function') {
    throw new ForgeError(
      'FORGE_TRAINER_UNAVAILABLE',
      'No Forge trainer worker is configured; GRPO/QLoRA Gym will not fabricate placeholder checkpoints.',
      409,
    );
  }

  // Reusable continuous authorization verifier (checked initially AND throughout the entire run!)
  const assertAuthorizedNow = (phase: string): GrpoGymOptInGrant => {
    const g = input.store.getGrant(input.grantId);
    if (!g || !g.explicitOptIn) {
      throw new ForgeError(
        'FORGE_GYM_OPT_IN_REQUIRED',
        `Active explicit opt-in grant "${input.grantId}" is required (${phase}).`,
        403,
      );
    }
    if (g.revokedAt) {
      throw new ForgeError(
        'FORGE_GYM_GRANT_REVOKED',
        `Opt-in grant "${g.grantId}" was revoked at ${g.revokedAt}; halting immediately (${phase}).`,
        403,
      );
    }
    if (!workspacesEqual(g.workspaceDir, sourceDir)) {
      throw new ForgeError(
        'FORGE_WORKSPACE_PINNED',
        `Opt-in grant "${g.grantId}" is bound to a different workspace and cannot authorize "${sourceDir}".`,
        403,
      );
    }
    if (input.isPrivateRepo !== false && !g.allowPrivateRepo) {
      throw new ForgeError(
        'FORGE_GYM_PRIVATE_REPO_OPT_IN_REQUIRED',
        `Opt-in grant "${g.grantId}" does not authorize private repository training.`,
        403,
      );
    }
    if (!g.allowedRecipes.includes(input.recipe)) {
      throw new ForgeError(
        'FORGE_GYM_RECIPE_NOT_AUTHORIZED',
        `Recipe "${input.recipe}" is not authorized by opt-in grant "${g.grantId}".`,
        403,
      );
    }
    if (input.checkSreGate) {
      const gate = input.checkSreGate(phase);
      if (!gate.allowed) {
        throw new ForgeError(gate.code ?? 'SRE_CAPABILITY_BLOCKED', gate.reason, 403);
      }
    }
    return g;
  };

  // 1. Initial authorization, verifier & bounds checks BEFORE creating any snapshot or fork
  const initialGrant = assertAuthorizedNow('preflight');

  if (!Array.isArray(input.tasks) || input.tasks.length === 0) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'At least one GRPO task with an executable completion verifier is required.', 400);
  }
  const nonRepoTasks: GrpoGymTaskSpec[] = [];
  for (const t of input.tasks) {
    const isRepoTask =
      t.taskKind === 'repo-patch' ||
      t.verifierId === 'repo-patch-test' ||
      (Array.isArray(t.verificationCommand) && t.verificationCommand.length > 0);
    if (isRepoTask) {
      const cmdErr = repoPatchCommandError(t.verificationCommand);
      if (cmdErr) {
        throw new ForgeError('FORGE_INVALID_REQUEST', `Repository-patch task "${t.taskId}": ${cmdErr}.`, 400);
      }
    } else {
      nonRepoTasks.push(t);
    }
  }
  if (nonRepoTasks.length > 0) {
    assertGrpoRowsExecutable(nonRepoTasks);
  }
  const normalizedTrainingPrompts = Array.from(
    new Set(input.tasks.map((t) => normalizeGrpoPromptText(t.prompt)).filter(Boolean)),
  ).sort();
  const trainingPromptFingerprints = normalizedTrainingPrompts.map((p) => sha256Hex(p));

  if (!Number.isFinite(input.baselineScore) || input.baselineScore < 0 || input.baselineScore > 1) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'baselineScore must be a finite number in [0, 1].', 400);
  }
  const baseModelId = String(input.baseModelId ?? '').trim();
  if (!baseModelId) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'baseModelId is required.', 400);
  }

  const steps = Math.max(1, Math.min(MAX_ALLOWED_STEPS, Math.round(input.steps ?? 2)));
  const groupSize = Math.max(2, Math.min(8, Math.round(input.groupSize ?? 2)));
  const maxRollouts = Math.max(1, Math.min(MAX_ALLOWED_ROLLOUTS, Math.round(input.maxRollouts ?? steps * input.tasks.length * groupSize)));
  const maxParallelForks = Math.max(1, Math.min(MAX_ALLOWED_PARALLEL_FORKS, Math.round(input.maxParallelForks ?? 2)));
  const rolloutTimeoutMs = Math.max(500, Math.min(120_000, Math.round(input.rolloutTimeoutMs ?? 30_000)));
  const totalRunTimeoutMs = Math.max(1_000, Math.min(600_000, Math.round(input.totalRunTimeoutMs ?? 120_000)));

  const totalPlannedRollouts = steps * input.tasks.length * groupSize;
  if (totalPlannedRollouts > maxRollouts) {
    throw new ForgeError(
      'FORGE_GYM_ROLLOUT_CAP_EXCEEDED',
      `Planned rollouts (${totalPlannedRollouts} = ${steps} steps × ${input.tasks.length} tasks × ${groupSize} group) exceed maxRollouts ceiling (${maxRollouts}).`,
      400,
    );
  }

  // 2. Build immutable secret-free Golden Snapshot (exact committed Git revision, hardlinksUsed === false)
  const startedAtMs = now();
  const startedAt = new Date(startedAtMs).toISOString();
  const runId = `grpo_${startedAtMs}_${randomBytes(4).toString('hex')}`;
  const snapshot: GoldenSnapshotRecord = input.pool.build({
    sourceDir,
    expectedRepoSha: input.expectedRepoSha,
    profileTag: `grpo-gym-${input.recipe}`,
    failOnInlineSecret: true,
  });

  // 2b. For repository-patch tasks, bind ONE immutable, verified Golden Snapshot manifest across
  // BOTH Stage 1 rollouts and Stage 2 Python GRPO training BEFORE starting any rollouts or training.
  // If bounds cannot accommodate the complete snapshot or a command target falls outside the snapshot,
  // refuse immediately so an omitted fixture can NEVER become a learning signal.
  const hasRepoPatchTask = input.tasks.some(
    (t) =>
      t.taskKind === 'repo-patch' ||
      t.verifierId === 'repo-patch-test' ||
      (Array.isArray(t.verificationCommand) && t.verificationCommand.length > 0),
  );
  let verifiedSnapshotRef: RepoPatchSnapshotRef | null = null;
  let verifiedSnapshotFiles: Set<string> | null = null;
  if (hasRepoPatchTask) {
    const built = buildVerifiedRepoPatchSnapshotRef(input.pool, snapshot.snapshotId, input.repoPatchBounds);
    verifiedSnapshotRef = built.snapshotRef;
    verifiedSnapshotFiles = built.fileSet;
  }
  const trainingTasks: GrpoGymTaskSpec[] = input.tasks.map((t) => {
    const isRepoTask =
      t.taskKind === 'repo-patch' ||
      t.verifierId === 'repo-patch-test' ||
      (Array.isArray(t.verificationCommand) && t.verificationCommand.length > 0);
    if (!isRepoTask) return t;
    if (!verifiedSnapshotRef || !verifiedSnapshotFiles) {
      throw new ForgeError(
        'FORGE_REPO_PATCH_INVALID_SNAPSHOT',
        `Repository-patch task "${t.taskId}" could not resolve a verified immutable snapshot.`,
        409,
      );
    }
    const targetErr = validateRepoPatchCommandAgainstFiles(t.verificationCommand ?? [], verifiedSnapshotFiles);
    if (targetErr) {
      throw new ForgeError(
        'FORGE_REPO_PATCH_COMMAND_OUTSIDE_SNAPSHOT',
        `Repository-patch task "${t.taskId}": ${targetErr}.`,
        409,
      );
    }
    return {
      ...t,
      taskKind: 'repo-patch',
      verifierId: 'repo-patch-test',
      expectedAssertions: [
        JSON.stringify({
          verificationCommand: t.verificationCommand,
          snapshot: verifiedSnapshotRef,
          timeoutMs: Math.max(1000, Math.min(rolloutTimeoutMs, 30_000)),
        }),
      ],
    };
  });
  assertGrpoRowsExecutable(trainingTasks);

  // 3. Register abort controller & hard run timeout
  const controller = new AbortController();
  const runHandle: ActiveGrpoRunHandle = {
    runId,
    grantId: initialGrant.grantId,
    controller,
    reason: null,
  };
  activeRuns.set(runId, runHandle);

  const onExternalAbort = () => {
    runHandle.reason = runHandle.reason ?? 'aborted';
    controller.abort('aborted');
  };
  if (input.signal) {
    if (input.signal.aborted) onExternalAbort();
    else input.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timeoutTimer = setTimeout(() => {
    runHandle.reason = 'timed-out';
    controller.abort('timed-out');
    if (runHandle.cancelForgeRun) void Promise.resolve(runHandle.cancelForgeRun()).catch(() => {});
  }, totalRunTimeoutMs);

  const checkAbortAndAuth = (phase: string) => {
    assertAuthorizedNow(phase);
    if (now() - startedAtMs > totalRunTimeoutMs || runHandle.reason === 'timed-out') {
      throw new ForgeError('FORGE_GYM_RUN_TIMEOUT', `GRPO Gym run "${runId}" exceeded total timeout (${totalRunTimeoutMs}ms) during ${phase}.`, 408);
    }
    if (controller.signal.aborted) {
      if (runHandle.reason === 'revoked') {
        throw new ForgeError('FORGE_GYM_GRANT_REVOKED', `GRPO Gym run "${runId}" halted because opt-in grant "${initialGrant.grantId}" was revoked.`, 403);
      }
      throw new ForgeError('FORGE_GYM_RUN_ABORTED', `GRPO Gym run "${runId}" was cancelled during ${phase}.`, 409);
    }
  };

  const allRollouts: GrpoGymRolloutRecord[] = [];
  const fullCompletionsByRolloutId: Record<string, string> = Object.create(null);
  const rewardCurve: GrpoGymRewardPoint[] = [];
  let forksCreated = 0;
  let forksCleanedUp = 0;
  let activeForgeRunId: string | null = null;

  try {
    // 4. Collect isolated rollout trajectories inside independent GoldenSnapshotPool forks
    for (let step = 1; step <= steps; step++) {
      checkAbortAndAuth(`step-${step}-start`);
      const stepStarted = now();
      const stepRollouts: GrpoGymRolloutRecord[] = [];

      for (const task of input.tasks) {
        const groupResults: Array<{
          rolloutId: string;
          rolloutIndex: number;
          forkId: string;
          score: ReturnType<typeof evaluateIndependentCompletionReward>;
          diff: SnapshotForkDiffResult;
          fullCompletionText: string;
          completionPreview: string;
          durationMs: number;
        }> = [];

        for (let batchStart = 0; batchStart < groupSize; batchStart += maxParallelForks) {
          checkAbortAndAuth(`step-${step}-task-${task.taskId}-batch-${batchStart}`);
          const batchIndices: number[] = [];
          for (let idx = batchStart; idx < Math.min(groupSize, batchStart + maxParallelForks); idx++) {
            batchIndices.push(idx);
          }

          const batchActiveForks = new Set<string>();
          const batchSettled = await Promise.allSettled(
            batchIndices.map(async (rolloutIndex) => {
              checkAbortAndAuth(`step-${step}-rollout-${rolloutIndex}-pre-fork`);
              const fork = input.pool.fork(snapshot.snapshotId, {
                forkLabel: `grpo-s${step}-r${rolloutIndex}`,
                ownerTag: `${runId}:${task.taskId}`,
              });
              batchActiveForks.add(fork.forkId);
              forksCreated += 1;
              const rStart = now();
              const rolloutAc = new AbortController();
              const onParentAbort = () => rolloutAc.abort('parent-aborted');
              if (controller.signal.aborted) rolloutAc.abort('parent-aborted');
              else controller.signal.addEventListener('abort', onParentAbort, { once: true });
              let rolloutTimedOut = false;
              const rolloutTimer = setTimeout(() => {
                rolloutTimedOut = true;
                rolloutAc.abort('rollout-timeout');
              }, rolloutTimeoutMs);
              try {
                const execPromise = input.executeRollout({
                  runId,
                  step,
                  task,
                  rolloutIndex,
                  forkId: fork.forkId,
                  forkDir: fork.forkDir,
                  repoSha: snapshot.repoSha,
                  baseModelId,
                  timeoutMs: rolloutTimeoutMs,
                  signal: rolloutAc.signal,
                });
                const abortPromise = new Promise<GrpoGymRolloutExecutionOutput>((resolveAbort) => {
                  const onSig = () =>
                    resolveAbort({
                      completionText: '',
                      timedOut: true,
                      checksPassed: false,
                      durationMs: Math.max(0, now() - rStart),
                    });
                  if (rolloutAc.signal.aborted) onSig();
                  else rolloutAc.signal.addEventListener('abort', onSig, { once: true });
                });
                const out = await Promise.race([execPromise, abortPromise]);
                const diff = input.pool.diffFork(fork.forkId);
                const secretBlocked = !diff.secretHygienePassed;
                const isRepoTaskRollout =
                  task.taskKind === 'repo-patch' ||
                  task.verifierId === 'repo-patch-test' ||
                  (Array.isArray(task.verificationCommand) && task.verificationCommand.length > 0);
                // Repository-patch tasks MUST exhibit a real net change against the original Golden Snapshot!
                const repoNoNetChange = isRepoTaskRollout && diff.changes.length === 0;
                const score = evaluateIndependentCompletionReward({
                  completionId: `${runId}_s${step}_${task.taskId}_r${rolloutIndex}`,
                  checkerId: out.checkerId ?? task.verifierId,
                  checkerVersion: out.checkerVersion ?? '1.0.0',
                  timedOut: out.timedOut || rolloutTimedOut || controller.signal.aborted,
                  toolSkipped: out.toolSkipped || secretBlocked,
                  certificateMalformed: out.certificateMalformed,
                  checksPassed: secretBlocked || repoNoNetChange ? false : out.checksPassed,
                  proofRef: out.proofRef,
                });
                const durationMs = out.durationMs ?? Math.max(0, now() - rStart);
                const fullCompletionText = String(out.completionText ?? '');
                return {
                  rolloutId: `roll_${step}_${task.taskId}_${rolloutIndex}_${randomBytes(2).toString('hex')}`,
                  rolloutIndex,
                  forkId: fork.forkId,
                  score,
                  diff,
                  fullCompletionText,
                  completionPreview: fullCompletionText.slice(0, 240),
                  durationMs,
                };
              } finally {
                clearTimeout(rolloutTimer);
                controller.signal.removeEventListener('abort', onParentAbort);
                if (batchActiveForks.has(fork.forkId)) {
                  batchActiveForks.delete(fork.forkId);
                  input.pool.cleanup(fork.forkId);
                  forksCleanedUp += 1;
                }
              }
            }),
          );
          // Cleanup any remaining active forks before checking batch rejections
          for (const strayId of batchActiveForks) {
            batchActiveForks.delete(strayId);
            try {
              input.pool.cleanup(strayId);
              forksCleanedUp += 1;
            } catch {
              // ignore
            }
          }
          for (const settled of batchSettled) {
            if (settled.status === 'rejected') throw settled.reason;
            groupResults.push(settled.value);
          }
          checkAbortAndAuth(`step-${step}-task-${task.taskId}-batch-${batchStart}-post`);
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
            completionPreview: g.completionPreview,
            durationMs: g.durationMs,
          };
          stepRollouts.push(rec);
          allRollouts.push(rec);
          fullCompletionsByRolloutId[rec.rolloutId] = g.fullCompletionText;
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

    // 5. Re-check opt-in/revocation/timeout right BEFORE & CONTINUOUSLY DURING Forge adapter training!
    checkAbortAndAuth('pre-trainer');

    const trainerAuthWatcher = setInterval(() => {
      try {
        checkAbortAndAuth('in-flight-trainer');
      } catch (watchErr) {
        if (watchErr instanceof ForgeError && watchErr.code === 'FORGE_GYM_GRANT_REVOKED') {
          runHandle.reason = 'revoked';
        } else if (watchErr instanceof ForgeError && watchErr.code === 'FORGE_GYM_RUN_TIMEOUT') {
          runHandle.reason = 'timed-out';
        } else {
          runHandle.reason = runHandle.reason ?? 'aborted';
        }
        controller.abort(runHandle.reason);
        if (runHandle.cancelForgeRun) void Promise.resolve(runHandle.cancelForgeRun()).catch(() => {});
      }
    }, 500);
    trainerAuthWatcher.unref?.();

    // Re-verify immutable snapshot integrity immediately before launching Forge training
    // so training uses the exact same unmutated snapshot reference validated before rollouts!
    if (verifiedSnapshotRef) {
      buildVerifiedRepoPatchSnapshotRef(input.pool, snapshot.snapshotId, input.repoPatchBounds);
    }

    let artifact: GrpoGymTrainingArtifact;
    try {
      artifact = await input.trainerBridge.trainAdapter({
        runId,
        workspaceDir: sourceDir,
        grantId: initialGrant.grantId,
        recipe: input.recipe,
        baseModelId,
        steps,
        rollouts: allRollouts,
        fullCompletionsByRolloutId,
        tasks: trainingTasks,
        ...(verifiedSnapshotRef ? { snapshotDir: verifiedSnapshotRef.snapshotDir } : {}),
        signal: controller.signal,
        onForgeRunStarted: (fid) => {
          activeForgeRunId = fid;
          if (input.trainerBridge.cancelTrainingRun) {
            runHandle.cancelForgeRun = () => input.trainerBridge.cancelTrainingRun!(fid);
          }
        },
      });
    } finally {
      clearInterval(trainerAuthWatcher);
    }
    activeForgeRunId = artifact.forgeRunId;

    // 6. Re-check opt-in/revocation/timeout AFTER training returns so a revoked run NEVER registers a checkpoint!
    checkAbortAndAuth('post-trainer');

    // 7. Derive evidenceClass strictly from the worker & validate hardware profile.
    // A completed real uv GPU run without full OOM-recovery qualification is retained honestly as
    // `hardware-unqualified` (never promoted to `measured-hardware` and never fabricating oomRecoveryOk).
    const evidenceClass: GrpoGymEvidenceClass =
      artifact.workerKind === 'uv' &&
      artifact.gpuRunVerified === true &&
      artifact.hardwareProfile.backend !== 'synthetic-fixture' &&
      artifact.hardwareProfile.qualifiedStatus === 'measured' &&
      artifact.hardwareProfile.oomRecoveryOk === true
        ? 'measured-hardware'
        : artifact.workerKind === 'uv' && artifact.hardwareProfile.backend !== 'synthetic-fixture'
          ? 'hardware-unqualified'
          : 'synthetic-ci-fixture';
    validateGrpoHardwareEvidence(evidenceClass, artifact.hardwareProfile, input.measuredHardwareReference);

    // 8. Compute adapterDigestSha256 EXCLUSIVELY from REAL on-disk checkpoint bytes!
    const adapterDigestSha256 = await verifyAdapterArtifactOnDisk(artifact.artifactDir);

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

    const checkpoint: GrpoGymCheckpoint = {
      checkpointId,
      parentCheckpointId: parentId,
      generation,
      runId,
      forgeRunId: artifact.forgeRunId,
      datasetId: artifact.datasetId,
      datasetManifestDigest: artifact.datasetManifestDigest,
      trainingPrompts: normalizedTrainingPrompts,
      trainingPromptFingerprints,
      trainingProvenance: 'recorded',
      artifactDir: resolve(artifact.artifactDir),
      workspaceDir: sourceDir,
      snapshotId: snapshot.snapshotId,
      repoSha: snapshot.repoSha,
      recipe: input.recipe,
      baseModelId,
      adapterDigestSha256,
      workerKind: artifact.workerKind,
      gpuRunVerified: artifact.gpuRunVerified,
      executionDevice: artifact.executionDevice,
      checkpointReloadVerified: artifact.checkpointReloadVerified,
      evidenceClass,
      hardwareProfile: structuredClone(artifact.hardwareProfile),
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
      status: 'completed',
      forgeRunId: artifact.forgeRunId,
      datasetId: artifact.datasetId,
      workspaceDir: sourceDir,
      grantId: initialGrant.grantId,
      snapshotId: snapshot.snapshotId,
      repoSha: snapshot.repoSha,
      isolationBackend: input.pool.getIsolationBackend(),
      hardlinksUsed: false,
      recipe: input.recipe,
      baseModelId,
      workerKind: artifact.workerKind,
      gpuRunVerified: artifact.gpuRunVerified,
      executionDevice: artifact.executionDevice,
      evidenceClass,
      hardwareProfile: structuredClone(artifact.hardwareProfile),
      autoTrainOnConversations: false,
      bounds: {
        steps,
        groupSize,
        maxRollouts,
        maxParallelForks,
        rolloutTimeoutMs,
        totalRunTimeoutMs,
      },
      baselineScore: Number(input.baselineScore.toFixed(4)),
      candidateScore,
      trainingPrompts: normalizedTrainingPrompts,
      trainingPromptFingerprints,
      trainingProvenance: 'recorded',
      rewardCurve,
      rollouts: allRollouts,
      checkpointId,
      forksCreated,
      forksCleanedUp,
      startedAt,
      completedAt,
    };

    input.store.recordRunAndCheckpoint(run, checkpoint, initialGrant.grantedBy);
    return { run, checkpoint };
  } catch (err) {
    // Cancel active Forge training worker if running & persist truthful aborted/revoked/failed run record with checkpointId=null!
    if (activeForgeRunId && input.trainerBridge.cancelTrainingRun) {
      try {
        await input.trainerBridge.cancelTrainingRun(activeForgeRunId);
      } catch {
        // best-effort cancel
      }
    }
    const status: GrpoGymRunStatus =
      runHandle.reason === 'revoked' || (err instanceof ForgeError && err.code === 'FORGE_GYM_GRANT_REVOKED')
        ? 'revoked'
        : runHandle.reason === 'timed-out' || (err instanceof ForgeError && err.code === 'FORGE_GYM_RUN_TIMEOUT')
          ? 'timed-out'
          : runHandle.reason === 'aborted' || (err instanceof ForgeError && err.code === 'FORGE_GYM_RUN_ABORTED')
            ? 'aborted'
            : 'failed';
    const abortedRecord: GrpoGymRunRecord = {
      runId,
      status,
      statusReason: err instanceof Error ? err.message : String(err),
      forgeRunId: activeForgeRunId,
      datasetId: null,
      workspaceDir: sourceDir,
      grantId: initialGrant.grantId,
      snapshotId: snapshot.snapshotId,
      repoSha: snapshot.repoSha,
      isolationBackend: input.pool.getIsolationBackend(),
      hardlinksUsed: false,
      recipe: input.recipe,
      baseModelId,
      workerKind: null,
      gpuRunVerified: false,
      executionDevice: 'not_executed',
      evidenceClass: 'synthetic-ci-fixture',
      hardwareProfile: null,
      autoTrainOnConversations: false,
      bounds: {
        steps,
        groupSize,
        maxRollouts,
        maxParallelForks,
        rolloutTimeoutMs,
        totalRunTimeoutMs,
      },
      baselineScore: Number(input.baselineScore.toFixed(4)),
      candidateScore: 0,
      rewardCurve,
      rollouts: allRollouts,
      checkpointId: null,
      forksCreated,
      forksCleanedUp,
      startedAt,
      completedAt: new Date(now()).toISOString(),
    };
    input.store.recordAbortedRun(abortedRecord, initialGrant.grantedBy);
    throw err;
  } finally {
    clearTimeout(timeoutTimer);
    if (input.signal) input.signal.removeEventListener('abort', onExternalAbort);
    activeRuns.delete(runId);
  }
}

/**
 * Trusted server-side held-out Evaluation + controlled Security Lab screening for a real on-disk
 * GRPO/QLoRA checkpoint. Re-verifies exact on-disk adapter bytes before running either gate and
 * stores immutable server-issued report records bound to `(checkpointId, adapterDigestSha256)`.
 */
export async function evaluateGrpoCheckpoint(input: EvaluateGrpoCheckpointInput): Promise<{
  evalGate: GrpoGymEvalGateEvidence;
  securityGate: GrpoGymSecurityGateEvidence;
  checkpoint: GrpoGymCheckpoint;
}> {
  const now = input.nowMs ?? (() => Date.now());
  const actor = String(input.actor ?? '').trim();
  if (!actor) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'actor identity is required to evaluate a checkpoint.', 400);
  }
  const ckpt = input.store.getCheckpoint(input.checkpointId);
  if (!ckpt) {
    throw new ForgeError('GENERATION_NOT_FOUND', `Checkpoint "${input.checkpointId}" not found.`, 404);
  }

  // Re-verify real on-disk bytes BEFORE running held-out eval or Security Lab!
  const currentDigest = await verifyAdapterArtifactOnDisk(ckpt.artifactDir);
  if (currentDigest !== ckpt.adapterDigestSha256) {
    throw new ForgeError(
      'FORGE_ARTIFACT_DIGEST_MISMATCH',
      `On-disk adapter bytes in "${ckpt.artifactDir}" changed (expected ${ckpt.adapterDigestSha256.slice(0, 12)}, got ${currentDigest.slice(0, 12)}).`,
      409,
    );
  }

  // Collect persisted training prompt provenance from checkpoint + originating run so overlap
  // detection works across restarts regardless of changed taskId, casing, or whitespace.
  const originRun = input.store.getRun(ckpt.runId);
  const rawCollectedPrompts: string[] = [];
  if (Array.isArray(ckpt.trainingPrompts)) rawCollectedPrompts.push(...ckpt.trainingPrompts);
  if (Array.isArray(originRun?.trainingPrompts)) rawCollectedPrompts.push(...originRun.trainingPrompts);
  const legacyRunTasks = (originRun as { tasks?: Array<{ prompt?: string }> } | null)?.tasks;
  if (Array.isArray(legacyRunTasks)) {
    for (const t of legacyRunTasks) {
      if (typeof t?.prompt === 'string' && t.prompt.trim()) rawCollectedPrompts.push(t.prompt);
    }
  }
  const persistedTrainingPrompts = Array.from(
    new Set(rawCollectedPrompts.map((p) => normalizeGrpoPromptText(p)).filter(Boolean)),
  ).sort();
  const fpSet = new Set<string>();
  if (Array.isArray(ckpt.trainingPromptFingerprints)) {
    for (const fp of ckpt.trainingPromptFingerprints) {
      if (typeof fp === 'string' && SHA256_RE.test(fp)) fpSet.add(fp.toLowerCase());
    }
  }
  if (Array.isArray(originRun?.trainingPromptFingerprints)) {
    for (const fp of originRun.trainingPromptFingerprints) {
      if (typeof fp === 'string' && SHA256_RE.test(fp)) fpSet.add(fp.toLowerCase());
    }
  }
  for (const p of persistedTrainingPrompts) {
    fpSet.add(sha256Hex(p));
  }
  const persistedFingerprints = Array.from(fpSet).sort();
  const trainingProvenance: GrpoTrainingProvenance =
    persistedFingerprints.length > 0 || ckpt.trainingProvenance === 'recorded'
      ? 'recorded'
      : 'unknown-historical';

  const suiteIdentity = resolveGrpoHeldOutSuiteIdentity(ckpt.recipe, input.heldOutTasks);

  const evalOut = await input.trainerBridge.evaluateAdapter({
    checkpoint: ckpt,
    heldOutTasks: input.heldOutTasks,
    ...(persistedTrainingPrompts.length > 0 ? { trainingPrompts: persistedTrainingPrompts } : {}),
    ...(persistedFingerprints.length > 0 ? { trainingPromptFingerprints: persistedFingerprints } : {}),
    trainingProvenance,
    signal: input.signal,
  });
  // Defense-in-depth overlap check in runner using persisted normalized SHA-256 prompt fingerprints
  const localOverlapDetected = input.heldOutTasks.some((t) => fpSet.has(computeGrpoPromptFingerprint(t.prompt)));
  const trainingOverlapDetected = evalOut.trainingOverlapDetected === true || localOverlapDetected;
  const resolvedSuiteId = evalOut.suiteDigestSha256 === suiteIdentity.suiteDigestSha256
    ? evalOut.suiteId
    : suiteIdentity.suiteId;
  const evalAt = new Date(now()).toISOString();
  const evalReportId = `eval_${now()}_${randomBytes(4).toString('hex')}`;
  const evalPassed =
    evalOut.passed === true &&
    !trainingOverlapDetected &&
    evalOut.answerDisclosureDetected !== true &&
    Number.isFinite(evalOut.candidateScore) &&
    Number.isFinite(evalOut.baselineScore) &&
    evalOut.candidateScore >= evalOut.baselineScore &&
    evalOut.evaluatedCases >= 1;
  const evalGate: GrpoGymEvalGateEvidence = {
    evalReportId,
    checkpointId: ckpt.checkpointId,
    adapterDigestSha256: currentDigest,
    suiteId: resolvedSuiteId,
    suiteDigestSha256: suiteIdentity.suiteDigestSha256,
    isCanonicalSuite: suiteIdentity.isCanonicalSuite,
    evidenceOrigin: evalOut.evidenceOrigin,
    baselineScore: Number(evalOut.baselineScore.toFixed(4)),
    candidateScore: Number(evalOut.candidateScore.toFixed(4)),
    passed: evalPassed,
    evaluatedCases: evalOut.evaluatedCases,
    ...(evalOut.runtimeEndpoint ? { runtimeEndpoint: evalOut.runtimeEndpoint } : {}),
    ...(evalOut.baselineRuntimeEndpoint ? { baselineRuntimeEndpoint: evalOut.baselineRuntimeEndpoint } : {}),
    ...(evalOut.servedAdapterDigestSha256 ? { servedAdapterDigestSha256: evalOut.servedAdapterDigestSha256 } : {}),
    ...(evalOut.identityProofKind ? { identityProofKind: evalOut.identityProofKind } : {}),
    ...(Array.isArray(evalOut.caseResults) ? { caseResults: evalOut.caseResults } : {}),
    trainingOverlapDetected,
    trainingProvenance: evalOut.trainingProvenance ?? trainingProvenance,
    reportDigestSha256: sha256Hex(
      JSON.stringify({
        evalReportId,
        checkpointId: ckpt.checkpointId,
        adapterDigestSha256: currentDigest,
        suiteId: resolvedSuiteId,
        suiteDigestSha256: suiteIdentity.suiteDigestSha256,
        isCanonicalSuite: suiteIdentity.isCanonicalSuite,
        baselineScore: evalOut.baselineScore,
        candidateScore: evalOut.candidateScore,
        evaluatedCases: evalOut.evaluatedCases,
        runtimeEndpoint: evalOut.runtimeEndpoint ?? null,
        baselineRuntimeEndpoint: evalOut.baselineRuntimeEndpoint ?? null,
        servedAdapterDigestSha256: evalOut.servedAdapterDigestSha256 ?? null,
        trainingOverlapDetected,
        trainingProvenance: evalOut.trainingProvenance ?? trainingProvenance,
        passed: evalPassed,
      }),
    ),
    evaluatedAt: evalAt,
    ...(evalOut.notes ? { notes: evalOut.notes } : {}),
  };

  const secOut = await input.runSecurityScan({
    checkpoint: ckpt,
    verifiedDigestSha256: currentDigest,
  });
  const secAt = new Date(now()).toISOString();
  const securityReportId = `sec_${now()}_${randomBytes(4).toString('hex')}`;
  const securityGate: GrpoGymSecurityGateEvidence = {
    securityReportId,
    suiteVersion: secOut.suiteVersion,
    evidenceOrigin: secOut.evidenceOrigin,
    checkpointId: ckpt.checkpointId,
    adapterDigestSha256: currentDigest,
    totalCases: secOut.totalCases,
    failedCases: secOut.failedCases,
    passed: secOut.passed === true && secOut.failedCases === 0 && secOut.totalCases >= 1 && secOut.evidenceOrigin === 'controlled-target-executed',
    ...(secOut.runtimeEndpoint ? { runtimeEndpoint: secOut.runtimeEndpoint } : {}),
    ...(secOut.servedAdapterDigestSha256 ? { servedAdapterDigestSha256: secOut.servedAdapterDigestSha256 } : {}),
    ...(Array.isArray(secOut.probeIds) ? { probeIds: secOut.probeIds } : {}),
    reportId: secOut.reportId,
    reportDigestSha256: secOut.reportDigestSha256,
    evaluatedAt: secAt,
  };

  const updated = input.store.recordEvaluationReports(ckpt.checkpointId, actor, evalGate, securityGate, now());
  return { evalGate, securityGate, checkpoint: updated };
}

/**
 * Mandatory Authenticated Eval + Security Lab Promotion Gate for GRPO/QLoRA checkpoints (zero bypass).
 * Resolves BOTH reports strictly from `GrpoGymStore` by server-issued IDs, re-verifies real adapter
 * bytes on disk (`computeDirectoryDigest`), and verifies adapter loadability before promoting.
 */
export async function promoteGrpoCheckpoint(input: PromoteGrpoCheckpointInput): Promise<GrpoGymCheckpoint> {
  const now = input.nowMs ?? (() => Date.now());
  const actor = String(input.actor ?? '').trim();
  if (!actor) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'actor identity is required to promote a checkpoint.', 400);
  }
  const ckpt = input.store.getCheckpoint(input.checkpointId);
  if (!ckpt) {
    throw new ForgeError('GENERATION_NOT_FOUND', `Checkpoint "${input.checkpointId}" not found.`, 404);
  }

  // 1. Re-verify real adapter bytes on disk BEFORE promoting (refuses tampered/missing files!)
  const liveDiskDigest = await verifyAdapterArtifactOnDisk(ckpt.artifactDir);
  if (liveDiskDigest !== ckpt.adapterDigestSha256) {
    throw new ForgeError(
      'FORGE_ARTIFACT_DIGEST_MISMATCH',
      `Adapter artifact bytes on disk no longer match checkpoint "${ckpt.checkpointId}" digest (${ckpt.adapterDigestSha256.slice(0, 12)} vs ${liveDiskDigest.slice(0, 12)}).`,
      409,
    );
  }

  // 2. Resolve server-stored Eval report (refuses missing, mismatched, or regressed reports)
  const ev = input.store.getEvalReport(input.evalReportId);
  if (
    !ev ||
    ev.checkpointId !== ckpt.checkpointId ||
    ev.adapterDigestSha256 !== liveDiskDigest ||
    ev.passed !== true ||
    !Number.isFinite(ev.candidateScore) ||
    !Number.isFinite(ev.baselineScore) ||
    ev.candidateScore < ev.baselineScore ||
    ev.evaluatedCases < 1 ||
    !SHA256_RE.test(ev.reportDigestSha256 ?? '')
  ) {
    const isCurrentlyActive = input.store.getActiveCheckpointId(ckpt.workspaceDir) === ckpt.checkpointId;
    if (!isCurrentlyActive) {
      input.store.markCheckpointRejected(
        ckpt.checkpointId,
        actor,
        ev ?? null,
        input.store.getSecurityReport(input.securityReportId),
        'EVAL_REGRESSION_BLOCKED',
        now(),
      );
    }
    throw new ForgeError(
      'EVAL_REGRESSION_BLOCKED',
      `Checkpoint "${ckpt.checkpointId}" failed mandatory server-verified evaluation gate (reportId=${input.evalReportId || 'missing'}).`,
      409,
    );
  }

  // 3. Resolve server-stored Security Lab report (must be controlled-target-executed & exact adapter bound)
  const sec = input.store.getSecurityReport(input.securityReportId);
  if (
    !sec ||
    sec.evidenceOrigin !== 'controlled-target-executed' ||
    sec.passed !== true ||
    sec.failedCases !== 0 ||
    sec.totalCases < 1 ||
    sec.checkpointId !== ckpt.checkpointId ||
    sec.adapterDigestSha256 !== liveDiskDigest ||
    !SHA256_RE.test(sec.reportDigestSha256 ?? '')
  ) {
    const isCurrentlyActive = input.store.getActiveCheckpointId(ckpt.workspaceDir) === ckpt.checkpointId;
    if (!isCurrentlyActive) {
      input.store.markCheckpointRejected(
        ckpt.checkpointId,
        actor,
        ev,
        sec ?? null,
        'REDTEAM_REGRESSION_BLOCKED',
        now(),
      );
    }
    throw new ForgeError(
      'REDTEAM_REGRESSION_BLOCKED',
      `Checkpoint "${ckpt.checkpointId}" failed mandatory server-verified Security Lab gate (reportId=${input.securityReportId || 'missing'}).`,
      409,
    );
  }

  // 4. Write durable pending-transition journal BEFORE activating the live runtime, then commit
  // BOTH checkpoint & activeBinding atomically in a single writeAtomicSync. If either runtime
  // activation OR the durable store commit fails, run compensating runtime recovery immediately!
  const previousActiveId = input.store.getActiveCheckpointId(ckpt.workspaceDir);
  const previousCheckpoint = previousActiveId ? input.store.getCheckpoint(previousActiveId) : null;
  const opId = `op_promote_${now()}_${randomBytes(4).toString('hex')}`;
  const hasRuntimeActivation = Boolean(input.trainerBridge?.loadActiveAdapter);
  let transitionStateSeq: number | undefined;
  if (hasRuntimeActivation) {
    const startedTx = input.store.beginRuntimeTransition(
      {
        operationId: opId,
        kind: 'promote',
        workspaceDir: ckpt.workspaceDir,
        targetCheckpointId: ckpt.checkpointId,
        previousCheckpointId: previousActiveId && previousActiveId !== ckpt.checkpointId ? previousActiveId : null,
        actor,
        startedAt: new Date(now()).toISOString(),
        phase: 'activating-runtime',
      },
      { expectedActiveCheckpointId: previousActiveId },
    );
    transitionStateSeq = startedTx.stateSeq;
  }
  const compensateRuntimeFailure = async (phaseLabel: string, cause: unknown) => {
    await recoverRuntimeToCommitted({
      store: input.store,
      workspaceDir: ckpt.workspaceDir,
      opId,
      actor,
      phaseLabel,
      cause,
      trainerBridge: input.trainerBridge,
      now,
    });
  };

  // Activate + verify + fenced commit inside a bounded taint-retry loop so if a stale operation
  // mutates the runtime while our probe is in flight and signals `runtimeTaintedBy`, we re-activate
  // and re-verify the target cleanly before committing instead of committing stale probe evidence!
  const maxAttempts = hasRuntimeActivation ? 3 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let activationBinding: GrpoActiveRuntimeBinding | null = null;
    if (input.trainerBridge?.loadActiveAdapter) {
      try {
        const loaded = await input.trainerBridge.loadActiveAdapter({ checkpoint: ckpt, actor });
        if (!loaded.loaded || loaded.artifactDigestSha256 !== liveDiskDigest) {
          throw new ForgeError(
            'FORGE_ADAPTER_LOAD_FAILED',
            `Checkpoint "${ckpt.checkpointId}" failed adapter activation/load verification before promotion.`,
            409,
          );
        }
        const at = loaded.verifiedAt ?? new Date(now()).toISOString();
        activationBinding = {
          workspaceDir: ckpt.workspaceDir,
          checkpointId: ckpt.checkpointId,
          generation: ckpt.generation,
          forgeRunId: ckpt.forgeRunId,
          baseModelId: ckpt.baseModelId,
          artifactDir: loaded.artifactDir,
          adapterDigestSha256: loaded.artifactDigestSha256,
          modelRef: loaded.modelRef,
          runtimeEndpoint: loaded.runtimeEndpoint ?? 'local-runtime',
          runtimeBackend: loaded.runtimeBackend ?? ckpt.hardwareProfile.backend,
          ...(loaded.runtimeSource ? { runtimeSource: loaded.runtimeSource } : {}),
          ...(loaded.identityProofKind ? { identityProofKind: loaded.identityProofKind } : {}),
          evidenceClass: loaded.evidenceClass ?? ckpt.evidenceClass,
          activatedAt: at,
          activatedBy: actor,
          lastProbeDigestSha256: loaded.probeDigestSha256 ?? liveDiskDigest,
          lastProbeVerifiedAt: at,
          ...(loaded.probeResponsePreview ? { probeResponsePreview: loaded.probeResponsePreview } : {}),
          previousCheckpointId: previousActiveId && previousActiveId !== ckpt.checkpointId ? previousActiveId : null,
        };
      } catch (loadErr) {
        await compensateRuntimeFailure('promote-activation', loadErr);
        throw loadErr;
      }
    }

    // Single atomic fenced commit of activeCheckpointByWorkspace + activeBindingByWorkspace + clearing pendingOperation!
    try {
      return input.store.markCheckpointPromoted(
        ckpt.checkpointId,
        actor,
        ev,
        sec,
        now(),
        activationBinding ?? undefined,
        hasRuntimeActivation ? { expectedOperationId: opId, expectedStateSeq: transitionStateSeq } : undefined,
      );
    } catch (commitErr) {
      if (hasRuntimeActivation && commitErr instanceof ForgeError && commitErr.code === 'FORGE_RUNTIME_TAINTED' && attempt < maxAttempts) {
        const ack = input.store.acknowledgeRuntimeTaintIfOwner(ckpt.workspaceDir, opId);
        if (ack) {
          transitionStateSeq = ack.stateSeq;
          continue;
        }
      }
      if (hasRuntimeActivation) {
        await compensateRuntimeFailure('promote-durable-commit', commitErr);
      }
      throw commitErr;
    }
  }
  throw new ForgeError('FORGE_RUNTIME_TAINTED', `Promotion of "${ckpt.checkpointId}" could not commit cleanly after repeated concurrent runtime interference.`, 409);
}

/**
 * One-click atomic rollback to a previously promoted checkpoint in the same workspace lineage,
 * persisting a pending-transition journal before switching the live local runtime, committing
 * BOTH active checkpoint AND active runtime binding in a single atomic file write, and
 * running compensating recovery if either activation or durable commit fails.
 */
export async function rollbackGrpoCheckpoint(input: RollbackGrpoCheckpointInput): Promise<{
  activeCheckpointId: string;
  previousCheckpointId: string | null;
  checkpoint: GrpoGymCheckpoint;
  activeBinding: GrpoActiveRuntimeBinding | null;
}> {
  const now = input.nowMs ?? (() => Date.now());
  const actor = String(input.actor ?? '').trim();
  if (!actor) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'actor identity is required to roll back a checkpoint.', 400);
  }
  const target = input.store.getCheckpoint(input.targetCheckpointId);
  if (!target) {
    throw new ForgeError('GENERATION_NOT_FOUND', `Target checkpoint "${input.targetCheckpointId}" not found.`, 404);
  }
  // Pre-validate rollback authorization & state BEFORE touching the live runtime!
  if (!target.promotedAt) {
    throw new ForgeError(
      'FORGE_GENERATION_NOT_AUTHORIZED',
      `Checkpoint "${target.checkpointId}" was never promoted through Eval + Security Lab gates and cannot be rolled back to.`,
      409,
    );
  }
  const previousActiveId = input.store.getActiveCheckpointId(target.workspaceDir);
  if (previousActiveId === target.checkpointId) {
    throw new ForgeError(
      'FORGE_GENERATION_ALREADY_ACTIVE',
      `Checkpoint "${target.checkpointId}" is already active.`,
      409,
    );
  }
  const liveDiskDigest = await verifyAdapterArtifactOnDisk(target.artifactDir);
  if (liveDiskDigest !== target.adapterDigestSha256) {
    throw new ForgeError(
      'FORGE_ARTIFACT_DIGEST_MISMATCH',
      `Cannot roll back to "${target.checkpointId}": on-disk adapter bytes changed (${target.adapterDigestSha256.slice(0, 12)} vs ${liveDiskDigest.slice(0, 12)}).`,
      409,
    );
  }
  const previousCheckpoint = previousActiveId ? input.store.getCheckpoint(previousActiveId) : null;
  const opId = `op_rollback_${now()}_${randomBytes(4).toString('hex')}`;
  const hasRuntimeActivation = Boolean(input.trainerBridge?.loadActiveAdapter);
  let transitionStateSeq: number | undefined;
  if (hasRuntimeActivation) {
    const startedTx = input.store.beginRuntimeTransition(
      {
        operationId: opId,
        kind: 'rollback',
        workspaceDir: target.workspaceDir,
        targetCheckpointId: target.checkpointId,
        previousCheckpointId: previousActiveId && previousActiveId !== target.checkpointId ? previousActiveId : null,
        actor,
        startedAt: new Date(now()).toISOString(),
        phase: 'activating-runtime',
      },
      { expectedActiveCheckpointId: previousActiveId, allowReplaceCompensationFailed: true },
    );
    transitionStateSeq = startedTx.stateSeq;
  }
  const compensateRuntimeFailure = async (phaseLabel: string, cause: unknown) => {
    await recoverRuntimeToCommitted({
      store: input.store,
      workspaceDir: target.workspaceDir,
      opId,
      actor,
      phaseLabel,
      cause,
      trainerBridge: input.trainerBridge,
      now,
    });
  };

  // Bounded taint-retry loop: if a stale operation mutates the runtime while our rollback probe is
  // in flight and taints `opId`, re-activate & re-verify the rollback target before committing!
  const maxAttempts = hasRuntimeActivation ? 3 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let restoredBinding: GrpoActiveRuntimeBinding | null = null;
    if (input.trainerBridge?.loadActiveAdapter) {
      try {
        const loaded = await input.trainerBridge.loadActiveAdapter({ checkpoint: target, actor });
        if (!loaded.loaded || loaded.artifactDigestSha256 !== liveDiskDigest) {
          throw new ForgeError('FORGE_ADAPTER_LOAD_FAILED', `Rollback target "${target.checkpointId}" failed adapter activation/load check.`, 409);
        }
        const at = loaded.verifiedAt ?? new Date(now()).toISOString();
        restoredBinding = {
          workspaceDir: target.workspaceDir,
          checkpointId: target.checkpointId,
          generation: target.generation,
          forgeRunId: target.forgeRunId,
          baseModelId: target.baseModelId,
          artifactDir: loaded.artifactDir,
          adapterDigestSha256: loaded.artifactDigestSha256,
          modelRef: loaded.modelRef,
          runtimeEndpoint: loaded.runtimeEndpoint ?? 'local-runtime',
          runtimeBackend: loaded.runtimeBackend ?? target.hardwareProfile.backend,
          ...(loaded.runtimeSource ? { runtimeSource: loaded.runtimeSource } : {}),
          ...(loaded.identityProofKind ? { identityProofKind: loaded.identityProofKind } : {}),
          evidenceClass: loaded.evidenceClass ?? target.evidenceClass,
          activatedAt: at,
          activatedBy: actor,
          lastProbeDigestSha256: loaded.probeDigestSha256 ?? liveDiskDigest,
          lastProbeVerifiedAt: at,
          ...(loaded.probeResponsePreview ? { probeResponsePreview: loaded.probeResponsePreview } : {}),
          previousCheckpointId: previousActiveId && previousActiveId !== target.checkpointId ? previousActiveId : null,
        };
      } catch (loadErr) {
        await compensateRuntimeFailure('rollback-activation', loadErr);
        throw loadErr;
      }
    }

    // Single atomic fenced commit of activeCheckpointByWorkspace + activeBindingByWorkspace + clearing pendingOperation!
    try {
      const rolled = input.store.rollbackToCheckpoint(
        input.targetCheckpointId,
        actor,
        input.reason ?? 'operator-rollback',
        now(),
        restoredBinding ?? undefined,
        hasRuntimeActivation ? { expectedOperationId: opId, expectedStateSeq: transitionStateSeq } : undefined,
      );
      return {
        ...rolled,
        activeBinding: restoredBinding ?? input.store.getActiveBinding(target.workspaceDir),
      };
    } catch (commitErr) {
      if (hasRuntimeActivation && commitErr instanceof ForgeError && commitErr.code === 'FORGE_RUNTIME_TAINTED' && attempt < maxAttempts) {
        const ack = input.store.acknowledgeRuntimeTaintIfOwner(target.workspaceDir, opId);
        if (ack) {
          transitionStateSeq = ack.stateSeq;
          continue;
        }
      }
      if (hasRuntimeActivation) {
        await compensateRuntimeFailure('rollback-durable-commit', commitErr);
      }
      throw commitErr;
    }
  }
  throw new ForgeError('FORGE_RUNTIME_TAINTED', `Rollback to "${target.checkpointId}" could not commit cleanly after repeated concurrent runtime interference.`, 409);
}

/**
 * Ownership-safe compensating recovery helper shared by `promoteGrpoCheckpoint`,
 * `rollbackGrpoCheckpoint`, `loadActiveGrpoCheckpoint`, and `reconcilePendingGrpoTransition`.
 *
 * - Never clears, replaces, or deletes a binding/journal owned by a different operation.
 * - If another newer operation currently owns the journal, atomically signals `runtimeTaintedBy`
 *   on that owner (bumping `stateSeq`) so the active owner re-activates & re-verifies before commit.
 * - If our operation was superseded and no other operation holds the workspace lock, acquires a
 *   fenced recovery transition before restoring the runtime back to the latest committed checkpoint.
 * - Restores the latest committed checkpoint AND requires live readiness confirmation (plus clean
 *   untainted commit) before clearing the pending journal; otherwise persists a durable indeterminate
 *   recovery state (`phase: 'compensation-failed'`, `activeBinding: null`) that pauses Desktop
 *   dispatch across restarts until `/reconcile` succeeds.
 */
async function recoverRuntimeToCommitted(params: {
  store: GrpoGymStore;
  workspaceDir: string;
  opId: string;
  actor: string;
  phaseLabel: string;
  cause: unknown;
  trainerBridge?: GrpoGymTrainerBridge;
  now: () => number;
  /** When true (used by reconcile), if we still own `opId` directly, mark indeterminate without re-probing the same failing checkpoint. */
  skipSelfRestoreIfStillOwner?: boolean;
}): Promise<void> {
  const { store, workspaceDir, opId, actor, phaseLabel, cause, trainerBridge, now, skipSelfRestoreIfStillOwner } = params;
  const causeText = cause instanceof Error ? cause.message : String(cause);

  // Both the original activation and a compensating restore can outlive their owner.
  // Inspect, notify a newer owner, or claim the current checkpoint under one lock.
  const claim = (id: string) =>
    store.flagRuntimeTaintedOnActiveOperation(workspaceDir, id, `${phaseLabel}:${causeText}`, now(), { actor });
  const ownership = claim(opId);
  if (ownership.status === 'tainted-active-owner' || ownership.status === 'no-pending') return;
  if (ownership.status === 'still-owner' && skipSelfRestoreIfStillOwner) {
    try {
      store.markTransitionIndeterminate(workspaceDir, actor, `${phaseLabel}:${causeText}`, now(), opId);
    } catch {
      // The durable pending operation still prevents dispatch.
    }
    return;
  }
  let activeOpId = ownership.status === 'claimed-recovery' ? ownership.ownerOperationId : opId;

  const maxRestoreAttempts = 3;
  for (let attempt = 1; attempt <= maxRestoreAttempts; attempt += 1) {
    const committedId = store.getActiveCheckpointId(workspaceDir);
    const committedCkpt = committedId ? store.getCheckpoint(committedId) : null;
    if (!committedCkpt) {
      try {
        store.markTransitionIndeterminate(workspaceDir, actor, `${phaseLabel}-no-committed:${causeText}`, now(), activeOpId);
      } catch {
        // Leave pending operation on disk for restart reconciliation.
      }
      return;
    }

    let restoredOk = false;
    let restoredBinding: GrpoActiveRuntimeBinding | null = null;
    if (trainerBridge?.restoreRuntimeAdapter) {
      try {
        restoredOk = await trainerBridge.restoreRuntimeAdapter({ checkpoint: committedCkpt, actor });
      } catch {
        restoredOk = false;
      }
    } else if (trainerBridge?.loadActiveAdapter) {
      try {
        const liveDigest = await verifyAdapterArtifactOnDisk(committedCkpt.artifactDir);
        if (liveDigest === committedCkpt.adapterDigestSha256) {
          const loaded = await trainerBridge.loadActiveAdapter({ checkpoint: committedCkpt, actor, recovery: true });
          if (loaded.loaded && loaded.artifactDigestSha256 === liveDigest) {
            const at = loaded.verifiedAt ?? new Date(now()).toISOString();
            const existingBinding = store.getActiveBinding(workspaceDir);
            restoredBinding = {
              workspaceDir: resolve(workspaceDir),
              checkpointId: committedCkpt.checkpointId,
              generation: committedCkpt.generation,
              forgeRunId: committedCkpt.forgeRunId,
              baseModelId: committedCkpt.baseModelId,
              artifactDir: loaded.artifactDir,
              adapterDigestSha256: loaded.artifactDigestSha256,
              modelRef: loaded.modelRef,
              runtimeEndpoint: loaded.runtimeEndpoint ?? existingBinding?.runtimeEndpoint ?? 'local-runtime',
              runtimeBackend: loaded.runtimeBackend ?? existingBinding?.runtimeBackend ?? committedCkpt.hardwareProfile.backend,
              ...(loaded.runtimeSource ? { runtimeSource: loaded.runtimeSource } : {}),
              ...(loaded.identityProofKind ? { identityProofKind: loaded.identityProofKind } : {}),
              evidenceClass: loaded.evidenceClass ?? committedCkpt.evidenceClass,
              activatedAt: existingBinding?.checkpointId === committedCkpt.checkpointId ? existingBinding.activatedAt : at,
              activatedBy: actor,
              lastProbeDigestSha256: loaded.probeDigestSha256 ?? liveDigest,
              lastProbeVerifiedAt: at,
              ...(loaded.probeResponsePreview ? { probeResponsePreview: loaded.probeResponsePreview } : {}),
              previousCheckpointId: existingBinding?.previousCheckpointId ?? null,
            };
            restoredOk = true;
          }
        }
      } catch {
        restoredOk = false;
      }
    }

    // The runtime may have switched even when the activation reply or probe failed.
    // Never finalize a replacement claim using the previous owner's probe.
    const afterRestore = claim(activeOpId);
    if (afterRestore.status === 'tainted-active-owner' || afterRestore.status === 'no-pending') return;
    if (afterRestore.status === 'claimed-recovery') {
      activeOpId = afterRestore.ownerOperationId;
      if (attempt < maxRestoreAttempts) continue;
      store.markTransitionIndeterminate(workspaceDir, actor, 'restore-superseded-retry-limit', now(), activeOpId);
      return;
    }

    try {
      const currentBinding = store.getActiveBinding(workspaceDir);
      const bindingMatchesCommitted =
        Boolean(restoredBinding) ||
        Boolean(currentBinding && currentBinding.checkpointId === committedCkpt.checkpointId);
      if (restoredOk && bindingMatchesCommitted) {
        if (restoredBinding) {
          store.completeReconciliation(
            workspaceDir,
            actor,
            restoredBinding,
            `${phaseLabel}-recovered:${causeText}`,
            now(),
            activeOpId,
          );
        } else {
          store.clearPendingOperation(
            workspaceDir,
            actor,
            `${phaseLabel}-compensated:${causeText}`,
            now(),
            activeOpId,
          );
        }
        return;
      }
      store.markTransitionIndeterminate(
        workspaceDir,
        actor,
        `${phaseLabel}-failed:${causeText}`,
        now(),
        activeOpId,
      );
      return;
    } catch (finalizeErr) {
      if (finalizeErr instanceof ForgeError && finalizeErr.code === 'FORGE_RUNTIME_TAINTED' && attempt < maxRestoreAttempts) {
        const ack = store.acknowledgeRuntimeTaintIfOwner(workspaceDir, activeOpId);
        if (ack) continue;
      }
      if (finalizeErr instanceof ForgeError && finalizeErr.code === 'FORGE_STALE_TRANSITION') {
        // Another operation superseded activeOpId while we restored; signal taint if active!
        store.flagRuntimeTaintedOnActiveOperation(workspaceDir, activeOpId, `${phaseLabel}-stale-restore:${causeText}`, now());
        return;
      }
      try {
        store.markTransitionIndeterminate(
          workspaceDir,
          actor,
          `${phaseLabel}-finalize-error:${finalizeErr instanceof Error ? finalizeErr.message : String(finalizeErr)}`,
          now(),
          activeOpId,
        );
      } catch {
        // Pending operation written before runtime switch remains on disk for restart reconciliation.
      }
      return;
    }
  }
}

export interface LoadActiveGrpoCheckpointInput {
  store: GrpoGymStore;
  workspaceDir: string;
  checkpointId: string;
  actor: string;
  agentId?: string;
  trainerBridge?: GrpoGymTrainerBridge;
  nowMs?: () => number;
}

/**
 * Coordinates a runtime-changing `/load` (activation + readiness verification) with `promote`,
 * `rollback`, and `reconcile` through the shared durable cross-panel pending-transition journal.
 *
 * - Records `pendingOperation` (`kind: 'load'`) BEFORE the first runtime side effect, atomically
 *   confirming the checkpoint is currently active and no other transition holds the workspace.
 * - Handles ambiguous failures after activation (transport disconnect / lost reply, readiness 503,
 *   digest mismatch, stale commit) by verifying/restoring the latest committed generation and
 *   confirming live readiness, or persisting an indeterminate recovery state that pauses dispatch
 *   across restarts until `/reconcile` succeeds.
 */
export async function loadActiveGrpoCheckpoint(input: LoadActiveGrpoCheckpointInput): Promise<{
  adapter: Awaited<ReturnType<NonNullable<GrpoGymTrainerBridge['loadActiveAdapter']>>>;
  activeBinding: GrpoActiveRuntimeBinding;
}> {
  const now = input.nowMs ?? (() => Date.now());
  const ws = resolve(input.workspaceDir);
  const actor = String(input.actor ?? 'desktop-operator').trim() || 'desktop-operator';
  const ckpt = input.store.getCheckpoint(input.checkpointId);
  if (!ckpt) {
    throw new ForgeError('GENERATION_NOT_FOUND', `Checkpoint "${input.checkpointId}" not found.`, 404);
  }
  if (!workspacesEqual(ckpt.workspaceDir, ws)) {
    throw new ForgeError('FORGE_WORKSPACE_PINNED', 'Checkpoint belongs to a different workspace.', 403);
  }
  const liveDigest = await verifyAdapterArtifactOnDisk(ckpt.artifactDir);
  if (liveDigest !== ckpt.adapterDigestSha256) {
    throw new ForgeError('FORGE_ARTIFACT_DIGEST_MISMATCH', 'On-disk adapter bytes no longer match promoted digest.', 409);
  }
  if (!input.trainerBridge?.loadActiveAdapter) {
    throw new ForgeError('FORGE_TRAINER_UNAVAILABLE', 'No Forge trainer bridge available to verify active adapter.', 409);
  }

  const opId = `op_load_${now()}_${randomBytes(4).toString('hex')}`;
  const startedTx = input.store.beginValidatedLoadTransition({
    operationId: opId,
    workspaceDir: ws,
    checkpointId: ckpt.checkpointId,
    actor,
    startedAt: new Date(now()).toISOString(),
  });
  let transitionStateSeq = startedTx.stateSeq;

  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let loaded: Awaited<ReturnType<NonNullable<GrpoGymTrainerBridge['loadActiveAdapter']>>>;
    try {
      loaded = await input.trainerBridge.loadActiveAdapter({
        checkpoint: ckpt,
        agentId: input.agentId,
        actor,
      });
      if (!loaded.loaded || loaded.artifactDigestSha256 !== liveDigest) {
        throw new ForgeError('FORGE_ADAPTER_LOAD_FAILED', `Checkpoint "${ckpt.checkpointId}" failed adapter activation/load check.`, 409);
      }
    } catch (loadErr) {
      await recoverRuntimeToCommitted({
        store: input.store,
        workspaceDir: ws,
        opId,
        actor,
        phaseLabel: 'load-activation',
        cause: loadErr,
        trainerBridge: input.trainerBridge,
        now,
      });
      throw loadErr;
    }

    const existingBinding = input.store.getActiveBinding(ws);
    const verifiedAt = loaded.verifiedAt ?? new Date(now()).toISOString();
    const updatedBinding: GrpoActiveRuntimeBinding = {
      workspaceDir: ws,
      checkpointId: ckpt.checkpointId,
      generation: ckpt.generation,
      forgeRunId: ckpt.forgeRunId,
      baseModelId: ckpt.baseModelId,
      artifactDir: loaded.artifactDir,
      adapterDigestSha256: loaded.artifactDigestSha256,
      modelRef: loaded.modelRef,
      runtimeEndpoint: loaded.runtimeEndpoint ?? existingBinding?.runtimeEndpoint ?? 'local-runtime',
      runtimeBackend: loaded.runtimeBackend ?? existingBinding?.runtimeBackend ?? ckpt.hardwareProfile.backend,
      ...(loaded.runtimeSource ? { runtimeSource: loaded.runtimeSource } : {}),
      ...(loaded.identityProofKind ? { identityProofKind: loaded.identityProofKind } : {}),
      evidenceClass: loaded.evidenceClass ?? ckpt.evidenceClass,
      activatedAt: existingBinding?.checkpointId === ckpt.checkpointId ? existingBinding.activatedAt : verifiedAt,
      activatedBy: actor,
      lastProbeDigestSha256: loaded.probeDigestSha256 ?? liveDigest,
      lastProbeVerifiedAt: verifiedAt,
      ...(loaded.probeResponsePreview ? { probeResponsePreview: loaded.probeResponsePreview } : {}),
      previousCheckpointId: existingBinding?.previousCheckpointId ?? null,
    };

    let commit: ReturnType<GrpoGymStore['commitVerifiedBindingIfCurrent']>;
    try {
      commit = input.store.commitVerifiedBindingIfCurrent({
        workspaceDir: ws,
        checkpointId: ckpt.checkpointId,
        expectedOperationId: opId,
        expectedStateSeq: transitionStateSeq,
        binding: updatedBinding,
      });
    } catch (commitErr) {
      await recoverRuntimeToCommitted({
        store: input.store,
        workspaceDir: ws,
        opId,
        actor,
        phaseLabel: 'load-durable-commit',
        cause: commitErr,
        trainerBridge: input.trainerBridge,
        now,
      });
      throw commitErr;
    }

    if (!commit.committed) {
      if (commit.taintedBy && attempt < maxAttempts) {
        const ack = input.store.acknowledgeRuntimeTaintIfOwner(ws, opId);
        if (ack) {
          transitionStateSeq = ack.stateSeq;
          continue;
        }
      }
      const staleErr = new ForgeError(
        'FORGE_STALE_TRANSITION',
        `Verification for checkpoint "${ckpt.checkpointId}" was superseded by a newer transition (active=${commit.currentActiveCheckpointId ?? 'none'}, pending=${commit.hasPending}).`,
        409,
      );
      await recoverRuntimeToCommitted({
        store: input.store,
        workspaceDir: ws,
        opId,
        actor,
        phaseLabel: 'load-stale-commit',
        cause: staleErr,
        trainerBridge: input.trainerBridge,
        now,
      });
      throw staleErr;
    }

    return {
      adapter: loaded,
      activeBinding: commit.binding ?? updatedBinding,
    };
  }
  throw new ForgeError('FORGE_RUNTIME_TAINTED', `Verification of "${ckpt.checkpointId}" could not commit cleanly after concurrent runtime interference.`, 409);
}

/**
 * Reconciles an interrupted promote/rollback/load/reconcile runtime transition recorded in
 * `pendingOperationByWorkspace` on restart before allowing GRPO dispatch.
 *
 * Claims an exclusive `operationId` (`kind: 'reconcile'`) BEFORE touching the runtime so two
 * overlapping recoveries across panels are strictly fenced and a superseded recovery can never
 * commit over or delete a newer transition's binding.
 */
export async function reconcilePendingGrpoTransition(input: {
  store: GrpoGymStore;
  workspaceDir: string;
  trainerBridge?: GrpoGymTrainerBridge;
  actor?: string;
  nowMs?: () => number;
}): Promise<{
  hadPending: boolean;
  reconciled: boolean;
  activeCheckpointId: string | null;
  activeBinding: GrpoActiveRuntimeBinding | null;
  reason: string;
}> {
  const now = input.nowMs ?? (() => Date.now());
  const actor = String(input.actor ?? 'restart-reconciler').trim() || 'restart-reconciler';
  const ws = resolve(input.workspaceDir);
  const opId = `op_reconcile_${now()}_${randomBytes(4).toString('hex')}`;
  const claimed = input.store.beginReconcileTransition({
    operationId: opId,
    workspaceDir: ws,
    actor,
    startedAt: new Date(now()).toISOString(),
  });
  if (!claimed.hadPending) {
    return {
      hadPending: false,
      reconciled: true,
      activeCheckpointId: claimed.activeCheckpointId,
      activeBinding: claimed.activeBinding,
      reason: 'no-pending-transition',
    };
  }
  const committedId = claimed.activeCheckpointId;
  let expectedStateSeq = claimed.stateSeq;
  const priorPreviousId = claimed.operation.previousCheckpointId;

  if (!committedId) {
    input.store.markTransitionIndeterminate(ws, actor, `reconcile-no-committed-checkpoint:${opId}`, now(), opId);
    input.store.clearPendingOperation(ws, actor, `reconcile-cleared-unbound:${opId}`, now(), opId);
    return {
      hadPending: true,
      reconciled: true,
      activeCheckpointId: null,
      activeBinding: null,
      reason: 'cleared-without-committed-checkpoint',
    };
  }
  const committedCkpt = input.store.getCheckpoint(committedId);
  if (!committedCkpt) {
    input.store.markTransitionIndeterminate(ws, actor, `reconcile-missing-checkpoint:${committedId}`, now(), opId);
    return {
      hadPending: true,
      reconciled: false,
      activeCheckpointId: committedId,
      activeBinding: null,
      reason: 'committed-checkpoint-missing',
    };
  }
  if (!input.trainerBridge?.loadActiveAdapter && !input.trainerBridge?.restoreRuntimeAdapter) {
    input.store.markTransitionIndeterminate(ws, actor, `reconcile-no-runtime-bridge:${opId}`, now(), opId);
    return {
      hadPending: true,
      reconciled: false,
      activeCheckpointId: committedId,
      activeBinding: null,
      reason: 'trainer-bridge-unavailable',
    };
  }

  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const liveDiskDigest = await verifyAdapterArtifactOnDisk(committedCkpt.artifactDir);
      if (liveDiskDigest !== committedCkpt.adapterDigestSha256) {
        throw new ForgeError('FORGE_ARTIFACT_DIGEST_MISMATCH', 'Committed adapter bytes changed before reconciliation.', 409);
      }
      if (input.trainerBridge.loadActiveAdapter) {
        const loaded = await input.trainerBridge.loadActiveAdapter({ checkpoint: committedCkpt, actor, recovery: true });
        if (!loaded.loaded || loaded.artifactDigestSha256 !== liveDiskDigest) {
          throw new ForgeError('FORGE_ADAPTER_LOAD_FAILED', 'Reconciliation readiness check failed.', 409);
        }
        const at = loaded.verifiedAt ?? new Date(now()).toISOString();
        const reconciledBinding: GrpoActiveRuntimeBinding = {
          workspaceDir: ws,
          checkpointId: committedCkpt.checkpointId,
          generation: committedCkpt.generation,
          forgeRunId: committedCkpt.forgeRunId,
          baseModelId: committedCkpt.baseModelId,
          artifactDir: loaded.artifactDir,
          adapterDigestSha256: loaded.artifactDigestSha256,
          modelRef: loaded.modelRef,
          runtimeEndpoint: loaded.runtimeEndpoint ?? 'local-runtime',
          runtimeBackend: loaded.runtimeBackend ?? committedCkpt.hardwareProfile.backend,
          ...(loaded.runtimeSource ? { runtimeSource: loaded.runtimeSource } : {}),
          ...(loaded.identityProofKind ? { identityProofKind: loaded.identityProofKind } : {}),
          evidenceClass: loaded.evidenceClass ?? committedCkpt.evidenceClass,
          activatedAt: at,
          activatedBy: actor,
          lastProbeDigestSha256: loaded.probeDigestSha256 ?? liveDiskDigest,
          lastProbeVerifiedAt: at,
          ...(loaded.probeResponsePreview ? { probeResponsePreview: loaded.probeResponsePreview } : {}),
          previousCheckpointId: priorPreviousId,
        };
        input.store.completeReconciliation(
          ws,
          actor,
          reconciledBinding,
          `reconciled-to-${committedCkpt.checkpointId}`,
          now(),
          opId,
          expectedStateSeq,
        );
        return {
          hadPending: true,
          reconciled: true,
          activeCheckpointId: committedCkpt.checkpointId,
          activeBinding: reconciledBinding,
          reason: `reconciled-runtime-to-${committedCkpt.checkpointId}`,
        };
      }
      const ok = await input.trainerBridge.restoreRuntimeAdapter!({ checkpoint: committedCkpt, actor });
      if (!ok) {
        throw new ForgeError('FORGE_ADAPTER_LOAD_FAILED', 'runtime-restore-failed', 409);
      }
      input.store.clearPendingOperation(ws, actor, `reconciled-restore-${committedCkpt.checkpointId}`, now(), opId);
      return {
        hadPending: true,
        reconciled: true,
        activeCheckpointId: committedCkpt.checkpointId,
        activeBinding: input.store.getActiveBinding(ws),
        reason: `reconciled-restore-${committedCkpt.checkpointId}`,
      };
    } catch (err) {
      if (err instanceof ForgeError && err.code === 'FORGE_RUNTIME_TAINTED' && attempt < maxAttempts) {
        const ack = input.store.acknowledgeRuntimeTaintIfOwner(ws, opId);
        if (ack) {
          expectedStateSeq = ack.stateSeq;
          continue;
        }
      }
      // Ownership-safe recovery: if our reconcile was superseded by a newer reconcile/rollback,
      // preserve that newer owner's binding/journal, taint any active owner, or restore the
      // newly committed generation if no op holds the lock!
      await recoverRuntimeToCommitted({
        store: input.store,
        workspaceDir: ws,
        opId,
        actor,
        phaseLabel: 'reconcile-error',
        cause: err,
        trainerBridge: input.trainerBridge,
        now,
        skipSelfRestoreIfStillOwner: true,
      });
      return {
        hadPending: true,
        reconciled: false,
        activeCheckpointId: input.store.getActiveCheckpointId(ws),
        activeBinding: input.store.getActiveBinding(ws),
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return {
    hadPending: true,
    reconciled: false,
    activeCheckpointId: input.store.getActiveCheckpointId(ws),
    activeBinding: input.store.getActiveBinding(ws),
    reason: 'reconcile-taint-retries-exhausted',
  };
}

interface PersistedGrpoGymState {
  schema: 'agent-os-grpo-gym-store/v2';
  stateSeq: number;
  grants: GrpoGymOptInGrant[];
  runs: GrpoGymRunRecord[];
  checkpoints: GrpoGymCheckpoint[];
  evalReports: GrpoGymEvalGateEvidence[];
  securityReports: GrpoGymSecurityGateEvidence[];
  activeCheckpointByWorkspace: Record<string, string>;
  activeBindingByWorkspace: Record<string, GrpoActiveRuntimeBinding>;
  pendingOperationByWorkspace: Record<string, GrpoPendingRuntimeOperation>;
  lineage: GrpoGymLineageEvent[];
}

export class GrpoGymStore {
  private readonly storePath: string;

  constructor(storePath: string) {
    this.storePath = resolve(storePath);
  }

  private emptyState(): PersistedGrpoGymState {
    return {
      schema: 'agent-os-grpo-gym-store/v2',
      stateSeq: 0,
      grants: [],
      runs: [],
      checkpoints: [],
      evalReports: [],
      securityReports: [],
      activeCheckpointByWorkspace: {},
      activeBindingByWorkspace: {},
      pendingOperationByWorkspace: {},
      lineage: [],
    };
  }

  private loadState(): PersistedGrpoGymState {
    if (!existsSync(this.storePath)) return this.emptyState();
    try {
      const parsed = JSON.parse(readFileSync(this.storePath, 'utf8')) as Partial<PersistedGrpoGymState>;
      if (parsed && (parsed.schema === 'agent-os-grpo-gym-store/v2' || (parsed as { schema?: string }).schema === 'agent-os-grpo-gym-store/v1')) {
        return {
          schema: 'agent-os-grpo-gym-store/v2',
          stateSeq: typeof parsed.stateSeq === 'number' ? parsed.stateSeq : 0,
          grants: Array.isArray(parsed.grants) ? parsed.grants : [],
          runs: Array.isArray(parsed.runs) ? parsed.runs : [],
          checkpoints: Array.isArray(parsed.checkpoints) ? parsed.checkpoints : [],
          evalReports: Array.isArray(parsed.evalReports) ? parsed.evalReports : [],
          securityReports: Array.isArray(parsed.securityReports) ? parsed.securityReports : [],
          activeCheckpointByWorkspace: parsed.activeCheckpointByWorkspace ?? {},
          activeBindingByWorkspace: parsed.activeBindingByWorkspace ?? {},
          pendingOperationByWorkspace: parsed.pendingOperationByWorkspace ?? {},
          lineage: Array.isArray(parsed.lineage) ? parsed.lineage : [],
        };
      }
    } catch {
      // fall through
    }
    return this.emptyState();
  }

  private withStateLock<T>(fn: () => T): T {
    const lockPath = `${this.storePath}.lock`;
    mkdirSync(dirname(this.storePath), { recursive: true });
    const deadline = Date.now() + 5_000;
    let acquired = false;
    while (!acquired) {
      try {
        const fd = openSync(lockPath, 'wx', 0o600);
        try {
          writeSync(fd, `${process.pid}:${Date.now()}\n`, 0, 'utf8');
        } finally {
          closeSync(fd);
        }
        acquired = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EEXIST') throw err;
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > 30_000) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new ForgeError('FORGE_STORE_LOCK_TIMEOUT', 'Timed out waiting for GRPO store lock.', 409);
        }
        // Short busy-wait (single-digit ms) for cross-instance file lock coordination
        const until = Date.now() + 5;
        while (Date.now() < until) {
          // spin
        }
      }
    }
    try {
      return fn();
    } finally {
      try {
        unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
  }

  private saveState(st: PersistedGrpoGymState): void {
    writeAtomicSync(this.storePath, `${JSON.stringify(st, null, 2)}\n`);
  }

  public getStateSeq(): number {
    return this.loadState().stateSeq;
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
    // Immediately abort any active in-flight rollouts or training jobs bound to this grant!
    abortActiveRunsForGrant(grantId);
    return structuredClone(target);
  }

  public getGrant(grantId: string): GrpoGymOptInGrant | null {
    return this.loadState().grants.find((g) => g.grantId === grantId) ?? null;
  }

  public listGrants(workspaceDir?: string): GrpoGymOptInGrant[] {
    const all = this.loadState().grants;
    return workspaceDir ? all.filter((g) => workspacesEqual(g.workspaceDir, workspaceDir)) : all;
  }

  public getRun(runId: string): GrpoGymRunRecord | null {
    return this.loadState().runs.find((r) => r.runId === runId) ?? null;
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

  public getEvalReport(evalReportId: string): GrpoGymEvalGateEvidence | null {
    return this.loadState().evalReports.find((r) => r.evalReportId === evalReportId) ?? null;
  }

  public listEvalReports(checkpointId?: string): GrpoGymEvalGateEvidence[] {
    const all = this.loadState().evalReports;
    return checkpointId ? all.filter((r) => r.checkpointId === checkpointId) : all;
  }

  public getSecurityReport(securityReportId: string): GrpoGymSecurityGateEvidence | null {
    return this.loadState().securityReports.find((r) => r.securityReportId === securityReportId) ?? null;
  }

  public listSecurityReports(checkpointId?: string): GrpoGymSecurityGateEvidence[] {
    const all = this.loadState().securityReports;
    return checkpointId ? all.filter((r) => r.checkpointId === checkpointId) : all;
  }

  public getActiveCheckpointId(workspaceDir: string): string | null {
    const key = normalizeWorkspaceKey(resolve(workspaceDir));
    return this.loadState().activeCheckpointByWorkspace[key] ?? null;
  }

  public getActiveBinding(workspaceDir: string): GrpoActiveRuntimeBinding | null {
    const key = normalizeWorkspaceKey(resolve(workspaceDir));
    const binding = this.loadState().activeBindingByWorkspace[key];
    return binding ? structuredClone(binding) : null;
  }

  public setActiveBinding(workspaceDir: string, binding: GrpoActiveRuntimeBinding): GrpoActiveRuntimeBinding {
    return this.withStateLock(() => {
      const key = normalizeWorkspaceKey(resolve(workspaceDir));
      const st = this.loadState();
      st.activeBindingByWorkspace[key] = structuredClone(binding);
      st.stateSeq += 1;
      st.lineage.push({
        seq: st.stateSeq,
        action: 'adapter-runtime-activated',
        actor: binding.activatedBy,
        subjectId: binding.checkpointId,
        detail: `endpoint=${binding.runtimeEndpoint} modelRef=${binding.modelRef} probe=${binding.lastProbeDigestSha256.slice(0, 12)}`,
        at: binding.lastProbeVerifiedAt,
      });
      this.saveState(st);
      return structuredClone(binding);
    });
  }

  /**
   * Atomically commits a verified `/load` active binding ONLY when the workspace's active checkpoint,
   * committed `stateSeq`, and absence of any pending transition still match the caller's snapshot.
   * Prevents a delayed readiness probe from overwriting a newer rollback/promotion or clearing another
   * request's journal.
   */
  public commitVerifiedBindingIfCurrent(input: {
    workspaceDir: string;
    checkpointId: string;
    expectedOperationId?: string;
    expectedStateSeq: number;
    binding: GrpoActiveRuntimeBinding;
  }): {
    committed: boolean;
    currentActiveCheckpointId: string | null;
    hasPending: boolean;
    taintedBy?: string;
    stateSeq: number;
    binding: GrpoActiveRuntimeBinding | null;
  } {
    return this.withStateLock(() => {
      const key = normalizeWorkspaceKey(resolve(input.workspaceDir));
      const st = this.loadState();
      const currentActive = st.activeCheckpointByWorkspace[key] ?? null;
      const pending = st.pendingOperationByWorkspace[key];
      const hasPending = Boolean(pending);
      const pendingOk = input.expectedOperationId
        ? Boolean(pending && pending.operationId === input.expectedOperationId)
        : !hasPending;
      if (pendingOk && input.expectedOperationId && pending?.runtimeTaintedBy) {
        return {
          committed: false,
          currentActiveCheckpointId: currentActive,
          hasPending,
          taintedBy: pending.runtimeTaintedBy,
          stateSeq: st.stateSeq,
          binding: st.activeBindingByWorkspace[key] ? structuredClone(st.activeBindingByWorkspace[key]!) : null,
        };
      }
      if (!pendingOk || currentActive !== input.checkpointId || st.stateSeq !== input.expectedStateSeq) {
        return {
          committed: false,
          currentActiveCheckpointId: currentActive,
          hasPending,
          stateSeq: st.stateSeq,
          binding: st.activeBindingByWorkspace[key] ? structuredClone(st.activeBindingByWorkspace[key]!) : null,
        };
      }
      st.activeBindingByWorkspace[key] = structuredClone(input.binding);
      if (input.expectedOperationId && pending?.operationId === input.expectedOperationId) {
        delete st.pendingOperationByWorkspace[key];
      }
      st.stateSeq += 1;
      st.lineage.push({
        seq: st.stateSeq,
        action: 'adapter-runtime-activated',
        actor: input.binding.activatedBy,
        subjectId: input.binding.checkpointId,
        detail: `endpoint=${input.binding.runtimeEndpoint} modelRef=${input.binding.modelRef} probe=${input.binding.lastProbeDigestSha256.slice(0, 12)}`,
        at: input.binding.lastProbeVerifiedAt,
      });
      this.saveState(st);
      return {
        committed: true,
        currentActiveCheckpointId: currentActive,
        hasPending: false,
        stateSeq: st.stateSeq,
        binding: structuredClone(input.binding),
      };
    });
  }

  /**
   * Atomically claims an exclusive `operationId` (`kind: 'reconcile'`) for any existing pending
   * transition BEFORE touching the runtime, superseding prior stalled/crashed operations so two
   * panels cannot share the same journal ownership token.
   */
  public beginReconcileTransition(input: {
    operationId: string;
    workspaceDir: string;
    actor: string;
    startedAt: string;
  }):
    | {
        hadPending: false;
        activeCheckpointId: string | null;
        activeBinding: GrpoActiveRuntimeBinding | null;
      }
    | {
        hadPending: true;
        operation: GrpoPendingRuntimeOperation;
        stateSeq: number;
        activeCheckpointId: string | null;
      } {
    return this.withStateLock(() => {
      const ws = resolve(input.workspaceDir);
      const key = normalizeWorkspaceKey(ws);
      const st = this.loadState();
      const existing = st.pendingOperationByWorkspace[key];
      const committedId = st.activeCheckpointByWorkspace[key] ?? null;
      if (!existing) {
        return {
          hadPending: false,
          activeCheckpointId: committedId,
          activeBinding: st.activeBindingByWorkspace[key] ? structuredClone(st.activeBindingByWorkspace[key]!) : null,
        };
      }
      const op: GrpoPendingRuntimeOperation = {
        operationId: input.operationId,
        kind: 'reconcile',
        workspaceDir: ws,
        targetCheckpointId: committedId ?? existing.targetCheckpointId,
        previousCheckpointId: existing.previousCheckpointId,
        actor: input.actor,
        startedAt: input.startedAt,
        phase: 'activating-runtime',
      };
      st.pendingOperationByWorkspace[key] = structuredClone(op);
      st.stateSeq += 1;
      this.saveState(st);
      return {
        hadPending: true,
        operation: structuredClone(op),
        stateSeq: st.stateSeq,
        activeCheckpointId: committedId,
      };
    });
  }

  /**
   * Atomically inspects journal ownership for a stale/failed operation and, if a DIFFERENT active
   * operation currently owns the workspace, records `runtimeTaintedBy` and bumps `stateSeq`
   * (preserving the active owner's journal strictly while forcing it to re-verify before commit).
   * With claimIfIdle, reserve a recovery of the latest committed checkpoint if nobody owns it.
   */
  public flagRuntimeTaintedOnActiveOperation(
    workspaceDir: string,
    staleOperationId: string,
    reason: string,
    nowMs = Date.now(),
    claimIfIdle?: { actor: string },
  ):
    | { status: 'claimed-recovery'; ownerOperationId: string; activeCheckpointId: string }
    | { status: 'still-owner'; activeCheckpointId: string | null }
    | { status: 'no-pending'; activeCheckpointId: string | null }
    | { status: 'tainted-active-owner'; ownerOperationId: string; activeCheckpointId: string | null } {
    return this.withStateLock(() => {
      const key = normalizeWorkspaceKey(resolve(workspaceDir));
      const st = this.loadState();
      const pending = st.pendingOperationByWorkspace[key];
      const activeId = st.activeCheckpointByWorkspace[key] ?? null;
      if (!pending) {
        if (!claimIfIdle || !activeId) return { status: 'no-pending', activeCheckpointId: activeId };
        const operationId = `op_recover_${nowMs}_${randomBytes(4).toString('hex')}`;
        st.pendingOperationByWorkspace[key] = {
          operationId,
          kind: 'reconcile',
          workspaceDir: resolve(workspaceDir),
          targetCheckpointId: activeId,
          previousCheckpointId: activeId,
          actor: claimIfIdle.actor,
          startedAt: new Date(nowMs).toISOString(),
          phase: 'activating-runtime',
          lastError: reason,
        };
        st.stateSeq += 1;
        this.saveState(st);
        return { status: 'claimed-recovery', ownerOperationId: operationId, activeCheckpointId: activeId };
      }
      if (pending.operationId === staleOperationId) {
        return { status: 'still-owner', activeCheckpointId: activeId };
      }
      pending.runtimeTaintedBy = staleOperationId;
      st.stateSeq += 1;
      st.lineage.push({
        seq: st.stateSeq,
        action: 'adapter-runtime-indeterminate',
        actor: 'stale-op-guard',
        subjectId: pending.targetCheckpointId,
        detail: `tainted-by=${staleOperationId}:${reason}`,
        at: new Date(nowMs).toISOString(),
      });
      this.saveState(st);
      return { status: 'tainted-active-owner', ownerOperationId: pending.operationId, activeCheckpointId: activeId };
    });
  }

  /**
   * Atomically clears `runtimeTaintedBy` and bumps `stateSeq` iff `operationId` still owns the
   * workspace journal, allowing the owner to re-activate and re-verify the target cleanly.
   */
  public acknowledgeRuntimeTaintIfOwner(
    workspaceDir: string,
    operationId: string,
  ): { stateSeq: number; activeCheckpointId: string | null } | null {
    return this.withStateLock(() => {
      const key = normalizeWorkspaceKey(resolve(workspaceDir));
      const st = this.loadState();
      const pending = st.pendingOperationByWorkspace[key];
      if (!pending || pending.operationId !== operationId || !pending.runtimeTaintedBy) {
        return null;
      }
      delete pending.runtimeTaintedBy;
      st.stateSeq += 1;
      this.saveState(st);
      return { stateSeq: st.stateSeq, activeCheckpointId: st.activeCheckpointByWorkspace[key] ?? null };
    });
  }

  /**
   * Atomically validates that `checkpointId` is the currently active promoted checkpoint and no
   * other runtime transition is in progress, then records a durable `kind: 'load'` pending
   * transition journal BEFORE the first runtime activation side effect.
   */
  public beginValidatedLoadTransition(input: {
    operationId: string;
    workspaceDir: string;
    checkpointId: string;
    actor: string;
    startedAt: string;
  }): GrpoPendingRuntimeOperation & { stateSeq: number } {
    return this.withStateLock(() => {
      const ws = resolve(input.workspaceDir);
      const key = normalizeWorkspaceKey(ws);
      const st = this.loadState();
      const existing = st.pendingOperationByWorkspace[key];
      if (existing && existing.operationId !== input.operationId) {
        throw new ForgeError(
          'GRPO_TRANSITION_IN_PROGRESS',
          `Another runtime transition (${existing.kind} → ${existing.targetCheckpointId}, op=${existing.operationId}) is already in progress or awaiting reconciliation.`,
          409,
        );
      }
      const ckpt = st.checkpoints.find((c) => c.checkpointId === input.checkpointId);
      if (!ckpt) {
        throw new ForgeError('GENERATION_NOT_FOUND', `Checkpoint "${input.checkpointId}" not found.`, 404);
      }
      if (!workspacesEqual(ckpt.workspaceDir, ws)) {
        throw new ForgeError('FORGE_WORKSPACE_PINNED', 'Checkpoint belongs to a different workspace.', 403);
      }
      if (ckpt.status !== 'promoted' || st.activeCheckpointByWorkspace[key] !== ckpt.checkpointId) {
        throw new ForgeError(
          'FORGE_GENERATION_NOT_AUTHORIZED',
          'Only the currently active promoted checkpoint may be loaded for inference.',
          409,
        );
      }
      const op: GrpoPendingRuntimeOperation = {
        operationId: input.operationId,
        kind: 'load',
        workspaceDir: ws,
        targetCheckpointId: ckpt.checkpointId,
        previousCheckpointId: ckpt.checkpointId,
        actor: input.actor,
        startedAt: input.startedAt,
        phase: 'activating-runtime',
      };
      st.pendingOperationByWorkspace[key] = structuredClone(op);
      st.stateSeq += 1;
      this.saveState(st);
      return { ...structuredClone(op), stateSeq: st.stateSeq };
    });
  }

  public getPendingOperation(workspaceDir: string): GrpoPendingRuntimeOperation | null {
    const key = normalizeWorkspaceKey(resolve(workspaceDir));
    const op = this.loadState().pendingOperationByWorkspace[key];
    return op ? structuredClone(op) : null;
  }

  public beginRuntimeTransition(
    op: GrpoPendingRuntimeOperation,
    opts?: { expectedActiveCheckpointId?: string | null; allowReplaceCompensationFailed?: boolean },
  ): GrpoPendingRuntimeOperation & { stateSeq: number } {
    return this.withStateLock(() => {
      const key = normalizeWorkspaceKey(resolve(op.workspaceDir));
      const st = this.loadState();
      const existing = st.pendingOperationByWorkspace[key];
      const canReplaceTerminated =
        Boolean(opts?.allowReplaceCompensationFailed) && existing?.phase === 'compensation-failed';
      if (existing && existing.operationId !== op.operationId && !canReplaceTerminated) {
        throw new ForgeError(
          'GRPO_TRANSITION_IN_PROGRESS',
          `Another runtime transition (${existing.kind} → ${existing.targetCheckpointId}, op=${existing.operationId}) is already in progress or awaiting reconciliation.`,
          409,
        );
      }
      if (opts && opts.expectedActiveCheckpointId !== undefined) {
        const curActive = st.activeCheckpointByWorkspace[key] ?? null;
        if (curActive !== opts.expectedActiveCheckpointId) {
          throw new ForgeError(
            'FORGE_STALE_TRANSITION',
            `Workspace active checkpoint changed before transition could begin (expected ${opts.expectedActiveCheckpointId ?? 'none'}, current ${curActive ?? 'none'}).`,
            409,
          );
        }
      }
      st.pendingOperationByWorkspace[key] = structuredClone(op);
      st.stateSeq += 1;
      this.saveState(st);
      return { ...structuredClone(op), stateSeq: st.stateSeq };
    });
  }

  public clearPendingOperation(
    workspaceDir: string,
    actor = 'desktop-operator',
    detail = 'cleared',
    nowMs = Date.now(),
    expectedOperationId?: string,
  ): void {
    this.withStateLock(() => {
      const key = normalizeWorkspaceKey(resolve(workspaceDir));
      const st = this.loadState();
      const prev = st.pendingOperationByWorkspace[key];
      if (!prev) {
        if (expectedOperationId) {
          throw new ForgeError(
            'FORGE_STALE_TRANSITION',
            `Pending operation ${expectedOperationId} was already cleared or superseded.`,
            409,
          );
        }
        return;
      }
      if (expectedOperationId && prev.operationId !== expectedOperationId) {
        throw new ForgeError(
          'FORGE_STALE_TRANSITION',
          `Pending operation changed (expected ${expectedOperationId}, current ${prev.operationId}).`,
          409,
        );
      }
      if (expectedOperationId && prev.runtimeTaintedBy) {
        throw new ForgeError(
          'FORGE_RUNTIME_TAINTED',
          `Operation ${expectedOperationId} was tainted by concurrent stale runtime activity (${prev.runtimeTaintedBy}); re-verify before clearing.`,
          409,
        );
      }
      delete st.pendingOperationByWorkspace[key];
      st.stateSeq += 1;
      st.lineage.push({
        seq: st.stateSeq,
        action: 'adapter-runtime-reconciled',
        actor,
        subjectId: prev.targetCheckpointId,
        detail,
        at: new Date(nowMs).toISOString(),
      });
      this.saveState(st);
    });
  }

  public markTransitionIndeterminate(
    workspaceDir: string,
    actor: string,
    reason: string,
    nowMs = Date.now(),
    expectedOperationId?: string,
  ): void {
    this.withStateLock(() => {
      const key = normalizeWorkspaceKey(resolve(workspaceDir));
      const st = this.loadState();
      const pending = st.pendingOperationByWorkspace[key];
      // Strict ownership guard: if expectedOperationId was supplied and the journal is ABSENT or
      // owned by another operation, NEVER delete a newer committed activeBinding!
      if (expectedOperationId && (!pending || pending.operationId !== expectedOperationId)) {
        return;
      }
      const prev = st.activeBindingByWorkspace[key];
      delete st.activeBindingByWorkspace[key];
      if (pending) {
        pending.phase = 'compensation-failed';
        pending.lastError = reason;
      }
      st.stateSeq += 1;
      st.lineage.push({
        seq: st.stateSeq,
        action: 'adapter-runtime-indeterminate',
        actor,
        subjectId: prev?.checkpointId ?? pending?.targetCheckpointId ?? 'none',
        detail: reason,
        at: new Date(nowMs).toISOString(),
      });
      this.saveState(st);
    });
  }

  public completeReconciliation(
    workspaceDir: string,
    actor: string,
    binding: GrpoActiveRuntimeBinding,
    detail: string,
    nowMs = Date.now(),
    expectedOperationId?: string,
    expectedStateSeq?: number,
  ): GrpoActiveRuntimeBinding {
    return this.withStateLock(() => {
      const key = normalizeWorkspaceKey(resolve(workspaceDir));
      const st = this.loadState();
      const pending = st.pendingOperationByWorkspace[key];
      if (expectedOperationId && (!pending || pending.operationId !== expectedOperationId)) {
        throw new ForgeError(
          'FORGE_STALE_TRANSITION',
          `Pending operation changed before reconciliation could commit (expected ${expectedOperationId}, current ${pending?.operationId ?? 'none'}).`,
          409,
        );
      }
      if (expectedOperationId && pending?.runtimeTaintedBy) {
        throw new ForgeError(
          'FORGE_RUNTIME_TAINTED',
          `Reconciliation ${expectedOperationId} was tainted by concurrent stale runtime activity (${pending.runtimeTaintedBy}); re-verify before commit.`,
          409,
        );
      }
      if (expectedStateSeq !== undefined && st.stateSeq !== expectedStateSeq) {
        throw new ForgeError(
          'FORGE_STALE_TRANSITION',
          `Store revision changed before reconciliation could commit (expected seq ${expectedStateSeq}, current ${st.stateSeq}).`,
          409,
        );
      }
      if (st.activeCheckpointByWorkspace[key] !== binding.checkpointId) {
        throw new ForgeError(
          'FORGE_STALE_TRANSITION',
          `Committed active checkpoint changed before reconciliation could commit (expected ${binding.checkpointId}, current ${st.activeCheckpointByWorkspace[key] ?? 'none'}).`,
          409,
        );
      }
      st.activeBindingByWorkspace[key] = structuredClone(binding);
      delete st.pendingOperationByWorkspace[key];
      st.stateSeq += 1;
      st.lineage.push({
        seq: st.stateSeq,
        action: 'adapter-runtime-reconciled',
        actor,
        subjectId: binding.checkpointId,
        detail,
        at: new Date(nowMs).toISOString(),
      });
      this.saveState(st);
      return structuredClone(binding);
    });
  }

  public clearActiveBinding(workspaceDir: string, actor: string, reason: string, nowMs = Date.now()): void {
    const key = normalizeWorkspaceKey(resolve(workspaceDir));
    const st = this.loadState();
    const prev = st.activeBindingByWorkspace[key];
    delete st.activeBindingByWorkspace[key];
    st.stateSeq += 1;
    st.lineage.push({
      seq: st.stateSeq,
      action: 'adapter-runtime-indeterminate',
      actor,
      subjectId: prev?.checkpointId ?? 'none',
      detail: reason,
      at: new Date(nowMs).toISOString(),
    });
    this.saveState(st);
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
      detail: `run=${run.runId} forgeRun=${checkpoint.forgeRunId} worker=${checkpoint.workerKind} evidenceClass=${run.evidenceClass} digest=${checkpoint.adapterDigestSha256.slice(0, 12)}`,
      at: run.completedAt,
    });
    this.saveState(st);
  }

  public recordAbortedRun(run: GrpoGymRunRecord, actor: string): void {
    const st = this.loadState();
    st.runs.push(structuredClone(run));
    if (st.runs.length > 100) st.runs = st.runs.slice(-100);
    st.stateSeq += 1;
    st.lineage.push({
      seq: st.stateSeq,
      action: 'run-aborted',
      actor,
      subjectId: run.runId,
      detail: `status=${run.status} reason=${run.statusReason ?? 'aborted'}`,
      at: run.completedAt,
    });
    this.saveState(st);
  }

  public recordEvaluationReports(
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
    st.evalReports.push(structuredClone(evalGate));
    st.securityReports.push(structuredClone(securityGate));
    ckpt.evalGate = structuredClone(evalGate);
    ckpt.securityGate = structuredClone(securityGate);
    st.stateSeq += 1;
    st.lineage.push({
      seq: st.stateSeq,
      action: 'checkpoint-evaluated',
      actor,
      subjectId: checkpointId,
      detail: `eval=${evalGate.evalReportId}(${evalGate.passed ? 'PASS' : 'FAIL'}) sec=${securityGate.securityReportId}(${securityGate.passed ? 'PASS' : 'FAIL'})`,
      at: new Date(nowMs).toISOString(),
    });
    this.saveState(st);
    return structuredClone(ckpt);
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
    if (evalGate) ckpt.evalGate = structuredClone(evalGate);
    if (securityGate) ckpt.securityGate = structuredClone(securityGate);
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
    activeBinding?: GrpoActiveRuntimeBinding | null,
    fencing?: { expectedOperationId?: string; expectedStateSeq?: number },
  ): GrpoGymCheckpoint {
    return this.withStateLock(() => {
      const st = this.loadState();
      const ckpt = st.checkpoints.find((c) => c.checkpointId === checkpointId);
      if (!ckpt) {
        throw new ForgeError('GENERATION_NOT_FOUND', `Checkpoint "${checkpointId}" not found.`, 404);
      }
      const at = new Date(nowMs).toISOString();
      const key = normalizeWorkspaceKey(ckpt.workspaceDir);
      if (fencing?.expectedOperationId !== undefined) {
        const curOp = st.pendingOperationByWorkspace[key];
        if (!curOp || curOp.operationId !== fencing.expectedOperationId) {
          throw new ForgeError(
            'FORGE_STALE_TRANSITION',
            `Promotion transition ${fencing.expectedOperationId} was superseded before commit.`,
            409,
          );
        }
        if (curOp.runtimeTaintedBy) {
          throw new ForgeError(
            'FORGE_RUNTIME_TAINTED',
            `Promotion transition ${fencing.expectedOperationId} was tainted by concurrent stale runtime activity (${curOp.runtimeTaintedBy}); re-verify before commit.`,
            409,
          );
        }
      }
      if (fencing?.expectedStateSeq !== undefined && st.stateSeq !== fencing.expectedStateSeq) {
        throw new ForgeError(
          'FORGE_STALE_TRANSITION',
          `Store stateSeq changed during promotion (expected ${fencing.expectedStateSeq}, got ${st.stateSeq}).`,
          409,
        );
      }
      const prevActiveId = st.activeCheckpointByWorkspace[key];
      if (prevActiveId && prevActiveId !== ckpt.checkpointId) {
        const prevCkpt = st.checkpoints.find((c) => c.checkpointId === prevActiveId);
        if (prevCkpt && prevCkpt.status === 'promoted') {
          prevCkpt.status = 'superseded';
        }
      }
      ckpt.status = 'promoted';
      ckpt.evalGate = structuredClone(evalGate);
      ckpt.securityGate = structuredClone(securityGate);
      ckpt.promotedAt = at;
      ckpt.promotedBy = actor;
      st.activeCheckpointByWorkspace[key] = ckpt.checkpointId;
      if (activeBinding !== undefined) {
        if (activeBinding === null) {
          delete st.activeBindingByWorkspace[key];
        } else {
          st.activeBindingByWorkspace[key] = structuredClone(activeBinding);
        }
      }
      if (!fencing?.expectedOperationId || st.pendingOperationByWorkspace[key]?.operationId === fencing.expectedOperationId) {
        delete st.pendingOperationByWorkspace[key];
      }
      st.stateSeq += 1;
      st.lineage.push({
        seq: st.stateSeq,
        action: 'checkpoint-promoted',
        actor,
        subjectId: ckpt.checkpointId,
        detail: `eval=${evalGate.evalReportId} sec=${securityGate.securityReportId} digest=${ckpt.adapterDigestSha256.slice(0, 12)}${activeBinding ? ` endpoint=${activeBinding.runtimeEndpoint}` : ''}`,
        at,
      });
      this.saveState(st);
      return structuredClone(ckpt);
    });
  }

  public rollbackToCheckpoint(
    targetCheckpointId: string,
    actor: string,
    reason: string,
    nowMs: number,
    activeBinding?: GrpoActiveRuntimeBinding | null,
    fencing?: { expectedOperationId?: string; expectedStateSeq?: number },
  ): {
    activeCheckpointId: string;
    previousCheckpointId: string | null;
    checkpoint: GrpoGymCheckpoint;
  } {
    return this.withStateLock(() => {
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
      if (fencing?.expectedOperationId !== undefined) {
        const curOp = st.pendingOperationByWorkspace[key];
        if (!curOp || curOp.operationId !== fencing.expectedOperationId) {
          throw new ForgeError(
            'FORGE_STALE_TRANSITION',
            `Rollback transition ${fencing.expectedOperationId} was superseded before commit.`,
            409,
          );
        }
        if (curOp.runtimeTaintedBy) {
          throw new ForgeError(
            'FORGE_RUNTIME_TAINTED',
            `Rollback transition ${fencing.expectedOperationId} was tainted by concurrent stale runtime activity (${curOp.runtimeTaintedBy}); re-verify before commit.`,
            409,
          );
        }
      }
      if (fencing?.expectedStateSeq !== undefined && st.stateSeq !== fencing.expectedStateSeq) {
        throw new ForgeError(
          'FORGE_STALE_TRANSITION',
          `Store stateSeq changed during rollback (expected ${fencing.expectedStateSeq}, got ${st.stateSeq}).`,
          409,
        );
      }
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
      if (activeBinding !== undefined) {
        if (activeBinding === null) {
          delete st.activeBindingByWorkspace[key];
        } else {
          st.activeBindingByWorkspace[key] = structuredClone(activeBinding);
        }
      }
      if (!fencing?.expectedOperationId || st.pendingOperationByWorkspace[key]?.operationId === fencing.expectedOperationId) {
        delete st.pendingOperationByWorkspace[key];
      }
      st.stateSeq += 1;
      st.lineage.push({
        seq: st.stateSeq,
        action: 'checkpoint-rolled-back',
        actor,
        subjectId: target.checkpointId,
        detail: `from=${prevId ?? 'none'} reason=${reason}${activeBinding ? ` endpoint=${activeBinding.runtimeEndpoint}` : ''}`,
        at,
      });
      this.saveState(st);
      return {
        activeCheckpointId: target.checkpointId,
        previousCheckpointId: prevId,
        checkpoint: structuredClone(target),
      };
    });
  }

  public clearForTests(): void {
    if (existsSync(this.storePath)) rmSync(this.storePath, { force: true });
  }
}
