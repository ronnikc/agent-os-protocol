// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Model Tuner, Dependency License Gate & Local `uv` Training Worker Supervisor
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * - Verifies the local-training grant bound to `(workspaceDir, datasetId, manifestDigest)`.
 * - Validates hyperparameters and refuses methods the worker does not implement on a backend.
 * - Runs the Python worker through `uv` in a pinned, isolated environment. The worker's own
 *   inventory of the RESOLVED environment (not a client-supplied list) passes the
 *   Apache-2.0/MIT/BSD/ISC/PSF-2.0 license gate and the backend device check before any
 *   training code runs. Missing `uv`, platform, license or device yields `unsupported` with
 *   the exact reason — never a silent cloud fallback.
 * - Streams validated telemetry into a capped ring, cancels the whole process group
 *   (SIGTERM → SIGKILL), classifies OOM with word boundaries, requires step + checkpoint +
 *   reload + inference evidence for completion, digests the adapter directory, and persists
 *   runs atomically (`interrupted` after a restart).
 */

import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  createReadStream,
  createWriteStream,
  cpSync,
  realpathSync,
  rmSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  computeSafeModelMemoryPlan,
  type HardwareProfile,
  type KvCacheQuantFormat,
  type QuantizationFormat,
  type SafeModelMemoryPlan,
  type TrainingBackend,
} from '@agent-os/providers';
import { canonicalJson } from './forge-paths.js';
import { ForgeError, type ForgePermissionStore } from './permissions-and-lineage.js';
import {
  collectFormalInvariantSpecs,
  startGrpoFormalRewardBridge,
  type ForgeGrpoFormalBridge,
  type ForgeGrpoFormalScorer,
} from './grpo-formal-bridge.js';
import {
  computeDirectoryDigest,
  computeFileDigest,
  containedPath,
  createUvWorkerRunner,
  isOutOfMemoryText,
  isProcessGroupAlive,
  parseForgeWorkerEvent,
  RedactedTail,
  boundedRedacted,
  type ForgeLocalTrainingBackend,
  type ForgePinnedDependencySet,
  type ForgeReviewedLicenseException,
  type ForgeTrainingMethod,
  type ForgeUvWorkerRunner,
  type ForgeUvWorkerRunnerOptions,
  type ForgeWorkerEvent,
  type ForgeWorkerInventory,
  type ForgeWorkerProcess,
} from './uv-worker-runner.js';

export const FORGE_DISALLOWED_DEPENDENCY_LICENSE_CODE = 'FORGE_DISALLOWED_DEPENDENCY_LICENSE' as const;
export const FORGE_UNSUPPORTED_BACKEND_CODE = 'FORGE_UNSUPPORTED_BACKEND' as const;
export const FORGE_TRAINING_GRANT_REQUIRED_CODE = 'FORGE_TRAINING_GRANT_REQUIRED' as const;
export const FORGE_INVALID_TRAINING_INPUT_CODE = 'FORGE_INVALID_TRAINING_INPUT' as const;
export const FORGE_UNSUPPORTED_TRAINING_METHOD_CODE = 'FORGE_UNSUPPORTED_TRAINING_METHOD' as const;
export const FORGE_TRAINING_BUSY_CODE = 'FORGE_TRAINING_BUSY' as const;
export const FORGE_RUN_NOT_FOUND_CODE = 'FORGE_RUN_NOT_FOUND' as const;
export const FORGE_MERGE_NOT_READY_CODE = 'FORGE_MERGE_NOT_READY' as const;

export const ALLOWED_TRAINING_LICENSES = new Set<string>([
  'Apache-2.0',
  'MIT',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'PSF-2.0',
]);

export interface DependencyLicenseEntry {
  name: string;
  version: string;
  license: string;
  licenseExpression?: string;
  licenseField?: string;
  licenseClassifiers?: readonly string[];
}

export interface DependencyLicenseCheckResult {
  ok: boolean;
  code?: typeof FORGE_DISALLOWED_DEPENDENCY_LICENSE_CODE;
  disallowed: DependencyLicenseEntry[];
  /** Packages accepted only through a reviewed exception of the pinned set. */
  excepted?: DependencyLicenseEntry[];
  reason?: string;
}

export interface InferenceTuneProfile {
  contextTokens: number;
  kvCacheQuant: 'f16' | 'q8_0' | 'q4_0';
  gpuLayers: number | 'auto';
  flashAttention: boolean;
  temperature: number;
  topP: number;
  minP: number;
  systemPrompt?: string;
  chatTemplateOverride?: string;
}

export interface TrainingHyperparams {
  method: ForgeTrainingMethod;
  rank: number;
  alpha: number;
  dropout: number;
  learningRate: number;
  epochs: number;
  targetModules: readonly string[];
  freezeRoutedExperts: boolean;
  maxSteps?: number;
  saveSteps?: number;
  seed?: number;
  batchSize?: number;
  gradientAccumulationSteps?: number;
  maxSeqLength?: number;
  warmupSteps?: number;
  /** GRPO only: completions sampled per prompt (>= 2; batchSize * gradientAccumulationSteps must be divisible by it). */
  numGenerations?: number;
}

export type ValidatedTrainingHyperparams = Required<Omit<TrainingHyperparams, 'targetModules' | 'learningRate' | 'numGenerations'>> & {
  targetModules: string[];
  learningRate: number;
  /** Present for GRPO runs. */
  numGenerations?: number;
};

/**
 * Method-aware default learning rates (used when `learningRate` is omitted). SFT LoRA uses the usual
 * 2e-4; preference and RL objectives are far more sensitive (trl's DPO/ORPO/GRPO defaults are in the
 * 1e-6 range for full fine-tuning; LoRA adapters tolerate roughly 5e-6..1e-5).
 */
export const FORGE_METHOD_DEFAULT_LEARNING_RATE: Readonly<Record<ForgeTrainingMethod, number>> = {
  LoRA: 2e-4,
  QLoRA: 2e-4,
  DPO: 5e-6,
  ORPO: 8e-6,
  GRPO: 5e-6,
};

/** Default GRPO group size. */
export const FORGE_GRPO_DEFAULT_NUM_GENERATIONS = 4;
/** GRPO stops with `no_learning_signal` after this many consecutive zero-spread reward batches. */
export const FORGE_GRPO_ZERO_SIGNAL_PATIENCE = 8;

/** GRPO completion budget derived from the sequence length (prompt gets the rest). */
export function grpoLengths(maxSeqLength: number): { maxCompletionLength: number; maxPromptLength: number } {
  const maxCompletionLength = Math.max(32, Math.min(1024, Math.floor(maxSeqLength / 2)));
  return { maxCompletionLength, maxPromptLength: maxSeqLength - maxCompletionLength };
}

export const FORGE_HYPERPARAM_DEFAULTS = {
  maxSteps: 200,
  saveSteps: 50,
  seed: 42,
  batchSize: 1,
  gradientAccumulationSteps: 8,
  maxSeqLength: 2048,
  warmupSteps: 10,
} as const;

export interface ForgeTelemetryEvent {
  runId: string;
  step: number;
  loss: number;
  learningRate?: number;
  tokensPerSec: number;
  memoryMb: number;
  timestamp: string;
}

export type ForgeLifecycleEventKind =
  | 'checkpoint'
  | 'reload_ok'
  | 'done'
  | 'error'
  | 'unsupported'
  | 'merged'
  | 'quantized';

export interface ForgeLifecycleEvent {
  kind: ForgeLifecycleEventKind;
  timestamp: string;
  step?: number;
  path?: string;
  sample?: string;
  code?: string;
  message?: string;
  format?: string;
}

export type ForgeTrainRunStatus =
  | 'queued'
  | 'checking'
  | 'running'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'memory_exhausted'
  | 'cancelled'
  | 'unsupported'
  | 'interrupted';

export const FORGE_TERMINAL_RUN_STATUSES: ReadonlySet<ForgeTrainRunStatus> = new Set([
  'completed',
  'failed',
  'memory_exhausted',
  'cancelled',
  'unsupported',
  'interrupted',
]);

export interface ForgeRecordedDependencySet {
  backend: ForgeLocalTrainingBackend;
  pythonVersion: string;
  index?: string;
  resolutionCutoff: string;
  packages: Array<{ name: string; version: string }>;
}

export interface ForgeTrainingEvidence {
  steps: number;
  lastStep?: number;
  checkpoints: number;
  reloadOk: boolean;
  reloadSample?: string;
  done: boolean;
}

interface ForgeJobCommon {
  workspaceDir: string;
  backend: ForgeLocalTrainingBackend;
  baseModel: string;
  status: ForgeTrainRunStatus;
  /** True only once no worker process for this job can still be alive. */
  workerTerminated: boolean;
  workerKind: 'uv' | 'in-process';
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  cancelRequestedAt?: string;
  error?: string;
  unsupportedReason?: string;
  dependencySet: ForgeRecordedDependencySet;
  uv?: { path: string; version: string };
  inventory?: ForgeWorkerInventory;
  licenseCheck?: DependencyLicenseCheckResult;
  events: ForgeLifecycleEvent[];
  eventsDropped: number;
  rejectedEvents: number;
  droppedLines: number;
  stderrTail?: string;
  pid?: number;
  exitCode?: number | null;
  exitSignal?: string | null;
}

export const FORGE_RESUME_SNAPSHOT_MISMATCH_CODE = 'FORGE_RESUME_SNAPSHOT_MISMATCH' as const;
export type ForgeComputeLocation = 'local-cpu' | 'local-gpu' | 'external-colab' | 'external-kaggle';

export interface ForgeTrainRun extends ForgeJobCommon {
  runId: string;
  datasetId: string;
  manifestDigest: string;
  hyperparams: ValidatedTrainingHyperparams;
  runDir: string;
  outputDir: string;
  dataset?: { rowCount: number; sha256: string; path: string };
  evidence: ForgeTrainingEvidence;
  telemetry: ForgeTelemetryEvent[];
  telemetryDropped: number;
  ignoredAfterCancel: number;
  artifactDigest?: string;
  adapterDir?: string;
  computeLocation?: ForgeComputeLocation;
  grantId?: string;
  resumedFromRunId?: string;
  checkpointPath?: string;
  /** Only supervisor-observed full trainer state from a local run may be restored. */
  checkpoint?: { step: number; digest: string };
  resumedAtStep?: number;
  /** GRPO `formal-invariant` bridge evidence: distinct specs, completions scored, passes. */
  formalBridge?: { specs: number; calls: number; passed: number };
  /** Worker error code of a failed run (e.g. `no_learning_signal` when GRPO rewards never varied). */
  failureCode?: string;
}

export interface ForgeMergeJob extends ForgeJobCommon {
  jobId: string;
  runId: string;
  quant?: QuantizationFormat;
  format: 'gguf' | 'mlx';
  outputDir: string;
  adapterDigest: string;
  mergedPath?: string;
  mergedArtifactDigest?: string;
  quantizedPath?: string;
  quantizedFormat?: string;
  quantizedArtifactDigest?: string;
}

/**
 * Recipe label a `local-training` grant may pin (`recipe`), derived from the training method.
 * Matches the notebook recipe names where they overlap (`sft-lora`, `sft-qlora`, `dpo-lora`, `grpo-lora`).
 */
export function trainingRecipeFor(method: unknown): string {
  switch (method) {
    case 'LoRA':
      return 'sft-lora';
    case 'QLoRA':
      return 'sft-qlora';
    case 'DPO':
      return 'dpo-lora';
    case 'ORPO':
      return 'orpo-lora';
    case 'GRPO':
      return 'grpo-lora';
    default:
      return '';
  }
}

export interface ForgeResolvedDataset {
  trainPath: string;
  rowCount: number;
  /** Content selected by the verified, grant-scoped resolver, before the asynchronous copy. */
  expectedSha256?: string;
}

export type ForgeDatasetResolver = (
  workspaceDir: string,
  datasetId: string,
  manifestDigest: string,
  method?: ForgeTrainingMethod,
  eligibleSources?: readonly string[],
) => ForgeResolvedDataset | Promise<ForgeResolvedDataset>;

/**
 * In-process worker seam (integration tests only). Its events go through the same validation
 * and evidence rules as the `uv` worker; the returned value is ignored.
 */
export type ForgeWorkerRunner = (ctx: {
  runId: string;
  runDir: string;
  outputDir: string;
  signal: AbortSignal;
  emit: (event: { step: number; loss: number; tokensPerSec: number; memoryMb: number; learningRate?: number }) => void;
  emitLine: (jsonLine: string) => void;
}) => Promise<unknown>;

// ---------------------------------------------------------------------------------------------
// Presets, hyperparameter validation
// ---------------------------------------------------------------------------------------------

/**
 * Returns a SelfForge MoE-safe preset that freezes sparse routed experts and
 * trains only shared backbone attention/projection modules.
 */
export function createMoESafeTrainingPreset(
  overrides: Partial<TrainingHyperparams> = {},
): TrainingHyperparams {
  return {
    method: 'QLoRA',
    rank: 16,
    alpha: 32,
    dropout: 0.05,
    learningRate: 1e-4,
    epochs: 1,
    targetModules: ['q_proj', 'k_proj', 'v_proj', 'o_proj', 'shared_expert_gate'],
    freezeRoutedExperts: true,
    ...overrides,
  };
}

export const FORGE_TRAINING_METHODS: readonly ForgeTrainingMethod[] = ['LoRA', 'QLoRA', 'DPO', 'ORPO', 'GRPO'];
const TRAINING_METHODS = FORGE_TRAINING_METHODS;
const TARGET_MODULE_RE = /^[A-Za-z0-9_.]{1,64}$/;
const HYPERPARAM_KEYS = new Set<string>([
  'method',
  'rank',
  'alpha',
  'dropout',
  'learningRate',
  'epochs',
  'targetModules',
  'freezeRoutedExperts',
  'maxSteps',
  'saveSteps',
  'seed',
  'batchSize',
  'gradientAccumulationSteps',
  'maxSeqLength',
  'warmupSteps',
  'numGenerations',
]);

/** Validates (and fills defaults for) training hyperparameters. */
export function validateTrainingHyperparams(
  input: unknown,
): { ok: true; value: ValidatedTrainingHyperparams } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['hyperparams must be an object'] };
  }
  const h = input as Record<string, unknown>;
  for (const key of Object.keys(h)) {
    if (!HYPERPARAM_KEYS.has(key)) errors.push(`unknown hyperparameter '${key}'`);
  }
  const num = (key: string, min: number, max: number, opts: { integer?: boolean; exclusiveMin?: boolean; fallback?: number } = {}): number => {
    const v = h[key] === undefined ? opts.fallback : h[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      errors.push(`${key} must be a finite number`);
      return NaN;
    }
    if (opts.integer && !Number.isInteger(v)) errors.push(`${key} must be an integer`);
    if ((opts.exclusiveMin ? v <= min : v < min) || v > max) {
      errors.push(`${key} must be ${opts.exclusiveMin ? '>' : '>='} ${min} and <= ${max}`);
    }
    return v;
  };
  const method = h.method;
  if (typeof method !== 'string' || !(TRAINING_METHODS as readonly string[]).includes(method)) {
    errors.push(`method must be one of ${TRAINING_METHODS.join(', ')}`);
  }
  const rank = num('rank', 1, 256, { integer: true });
  const alpha = num('alpha', 0, 1024, { exclusiveMin: true });
  const dropout = num('dropout', 0, 0.5);
  const methodOk = typeof method === 'string' && (TRAINING_METHODS as readonly string[]).includes(method);
  const learningRate = num('learningRate', 1e-7, 1e-2, {
    ...(methodOk ? { fallback: FORGE_METHOD_DEFAULT_LEARNING_RATE[method as ForgeTrainingMethod] } : {}),
  });
  const epochs = num('epochs', 1, 100, { integer: true });
  const maxSteps = num('maxSteps', 1, 100_000, { integer: true, fallback: FORGE_HYPERPARAM_DEFAULTS.maxSteps });
  const saveSteps = num('saveSteps', 1, 100_000, {
    integer: true,
    fallback: Math.min(FORGE_HYPERPARAM_DEFAULTS.saveSteps, Number.isFinite(maxSteps) ? maxSteps : FORGE_HYPERPARAM_DEFAULTS.saveSteps),
  });
  const seed = num('seed', 0, 2 ** 31 - 1, { integer: true, fallback: FORGE_HYPERPARAM_DEFAULTS.seed });
  const batchSize = num('batchSize', 1, 64, { integer: true, fallback: FORGE_HYPERPARAM_DEFAULTS.batchSize });
  const gradientAccumulationSteps = num('gradientAccumulationSteps', 1, 256, {
    integer: true,
    fallback: FORGE_HYPERPARAM_DEFAULTS.gradientAccumulationSteps,
  });
  const maxSeqLength = num('maxSeqLength', 64, 32_768, { integer: true, fallback: FORGE_HYPERPARAM_DEFAULTS.maxSeqLength });
  const warmupSteps = num('warmupSteps', 0, 10_000, { integer: true, fallback: FORGE_HYPERPARAM_DEFAULTS.warmupSteps });
  if (Number.isFinite(saveSteps) && Number.isFinite(maxSteps) && saveSteps > maxSteps) {
    errors.push('saveSteps must be <= maxSteps so at least one checkpoint is written');
  }
  let numGenerations: number | undefined;
  if (method === 'GRPO') {
    numGenerations = num('numGenerations', 2, 64, { integer: true, fallback: FORGE_GRPO_DEFAULT_NUM_GENERATIONS });
    if (Number.isFinite(numGenerations) && Number.isFinite(batchSize) && Number.isFinite(gradientAccumulationSteps)) {
      const effective = batchSize * gradientAccumulationSteps;
      if (effective % numGenerations !== 0) {
        errors.push(
          `GRPO needs batchSize * gradientAccumulationSteps (${effective}) divisible by numGenerations (${numGenerations}) so every prompt group is complete`,
        );
      }
    }
    if (Number.isFinite(maxSeqLength) && grpoLengths(maxSeqLength).maxPromptLength < 32) {
      errors.push('maxSeqLength leaves no room for the GRPO prompt (need >= 64)');
    }
  } else if (h.numGenerations !== undefined) {
    errors.push('numGenerations applies to GRPO only');
  }
  if (typeof h.freezeRoutedExperts !== 'boolean') errors.push('freezeRoutedExperts must be a boolean');
  const targets = h.targetModules;
  let targetModules: string[] = [];
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > 64) {
    errors.push('targetModules must be a non-empty array of at most 64 module names');
  } else {
    for (const t of targets) {
      if (typeof t !== 'string' || !TARGET_MODULE_RE.test(t)) {
        errors.push(`targetModules entry ${JSON.stringify(t)} must match ^[A-Za-z0-9_.]{1,64}$`);
      }
    }
    targetModules = targets.filter((t): t is string => typeof t === 'string');
    if (new Set(targetModules).size !== targetModules.length) errors.push('targetModules must be unique');
    if (h.freezeRoutedExperts === true) {
      const routed = targetModules.filter((t) => /(?:^|\.)experts(?:\.|$)|switch_mlp/.test(t));
      if (routed.length) {
        errors.push(`targetModules ${routed.join(', ')} target routed experts, which MoE-safe freezing keeps frozen`);
      }
    }
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      method: method as ForgeTrainingMethod,
      rank,
      alpha,
      dropout,
      learningRate,
      epochs,
      targetModules,
      freezeRoutedExperts: h.freezeRoutedExperts as boolean,
      maxSteps,
      saveSteps,
      seed,
      batchSize,
      gradientAccumulationSteps,
      maxSeqLength,
      warmupSteps,
      ...(numGenerations !== undefined ? { numGenerations } : {}),
    },
  };
}

/** Training methods the local worker implements for a backend (from its pinned set). */
export function supportedTrainingMethods(
  backend: ForgeLocalTrainingBackend,
  set: ForgePinnedDependencySet = createUvWorkerRunner().pinnedSet(backend),
): readonly ForgeTrainingMethod[] {
  return set.methods;
}

// ---------------------------------------------------------------------------------------------
// Dependency license gate
// ---------------------------------------------------------------------------------------------

const LICENSE_ALIASES: Record<string, string> = {
  apache: 'Apache-2.0',
  'apache 2': 'Apache-2.0',
  'apache 2.0': 'Apache-2.0',
  'apache-2': 'Apache-2.0',
  'apache-2.0': 'Apache-2.0',
  apache2: 'Apache-2.0',
  'apache license': 'Apache-2.0',
  'apache license 2.0': 'Apache-2.0',
  'apache license, version 2.0': 'Apache-2.0',
  'apache license version 2.0': 'Apache-2.0',
  'apache license (2.0)': 'Apache-2.0',
  'apache 2.0 license': 'Apache-2.0',
  'apache software license': 'Apache-2.0',
  'apache software license 2.0': 'Apache-2.0',
  'asl 2.0': 'Apache-2.0',
  mit: 'MIT',
  'mit license': 'MIT',
  'the mit license': 'MIT',
  'mit-license': 'MIT',
  expat: 'MIT',
  'bsd-3-clause': 'BSD-3-Clause',
  'bsd 3-clause': 'BSD-3-Clause',
  'bsd 3-clause license': 'BSD-3-Clause',
  '3-clause bsd license': 'BSD-3-Clause',
  '3-clause bsd': 'BSD-3-Clause',
  'new bsd': 'BSD-3-Clause',
  'new bsd license': 'BSD-3-Clause',
  'modified bsd': 'BSD-3-Clause',
  'revised bsd': 'BSD-3-Clause',
  'bsd-3': 'BSD-3-Clause',
  'bsd-2-clause': 'BSD-2-Clause',
  'bsd 2-clause': 'BSD-2-Clause',
  'bsd 2-clause license': 'BSD-2-Clause',
  '2-clause bsd license': 'BSD-2-Clause',
  'simplified bsd': 'BSD-2-Clause',
  bsd: 'BSD',
  'bsd license': 'BSD',
  isc: 'ISC',
  'isc license': 'ISC',
  'isc license (iscl)': 'ISC',
  'psf-2.0': 'PSF-2.0',
  psf: 'PSF-2.0',
  psfl: 'PSF-2.0',
  'psf license': 'PSF-2.0',
  'python software foundation license': 'PSF-2.0',
  'mpl-2.0': 'MPL-2.0',
  'mpl 2.0': 'MPL-2.0',
  'mozilla public license 2.0': 'MPL-2.0',
  'mozilla public license 2.0 (mpl 2.0)': 'MPL-2.0',
  unlicense: 'Unlicense',
  'the unlicense': 'Unlicense',
  'the unlicense (unlicense)': 'Unlicense',
  '0bsd': '0BSD',
  zlib: 'Zlib',
  'zlib license': 'Zlib',
  'cc0-1.0': 'CC0-1.0',
  'cc0 1.0 universal (cc0 1.0) public domain dedication': 'CC0-1.0',
  'cnri-python': 'CNRI-Python',
  'nvidia proprietary software': 'LicenseRef-NVIDIA-Proprietary',
  'nvidia proprietary software license': 'LicenseRef-NVIDIA-Proprietary',
  'licenseref-nvidia-proprietary': 'LicenseRef-NVIDIA-Proprietary',
  'licenseref-nvidia-software-license': 'LicenseRef-NVIDIA-Proprietary',
  'other/proprietary license': 'LicenseRef-Proprietary',
  'gnu general public license v2 (gplv2)': 'GPL-2.0',
  'gnu general public license v3 (gplv3)': 'GPL-3.0',
  'gnu lesser general public license v3 (lgplv3)': 'LGPL-3.0',
  'gnu lesser general public license v2 or later (lgplv2+)': 'LGPL-2.0-or-later',
  'gnu affero general public license v3': 'AGPL-3.0',
  'gnu affero general public license v3 or later (agplv3+)': 'AGPL-3.0-or-later',
  unknown: 'UNKNOWN',
  none: 'UNKNOWN',
};

const KNOWN_CANONICAL = new Set<string>(Object.values(LICENSE_ALIASES));
const COPYLEFT_RE = /\b(?:A?GPL|LGPL|SSPL|BUSL)(?:-|\b|v)|general public license|affero/i;

function normalizeLicenseAtom(atom: string): string {
  const t = atom.trim().replace(/\s+/g, ' ');
  if (!t) return 'UNKNOWN';
  const alias = LICENSE_ALIASES[t.toLowerCase()];
  if (alias) return alias;
  for (const c of KNOWN_CANONICAL) if (c.toLowerCase() === t.toLowerCase()) return c;
  return t.slice(0, 120);
}

/** Normalizes a raw license string or SPDX expression to canonical SPDX identifiers. */
export function normalizeDependencyLicense(raw: string): string {
  if (typeof raw !== 'string' || !raw.trim()) return 'UNKNOWN';
  const parts = raw.trim().split(/(\s+(?:AND|OR|WITH)\s+|\(|\))/i);
  const out = parts
    .map((p) => {
      if (/^\s+(?:AND|OR|WITH)\s+$/i.test(p)) return ` ${p.trim().toUpperCase()} `;
      if (p === '(' || p === ')') return p;
      return p.trim() ? normalizeLicenseAtom(p) : '';
    })
    .join('')
    .trim();
  return out || 'UNKNOWN';
}

function isKnownLicense(norm: string): boolean {
  const atoms = norm.replace(/[()]/g, ' ').split(/\s+(?:AND|OR|WITH)\s+/).map((a) => a.trim()).filter(Boolean);
  return atoms.length > 0 && atoms.every((a) => KNOWN_CANONICAL.has(a) && a !== 'UNKNOWN' && a !== 'LicenseRef-Proprietary');
}

/**
 * Picks the effective license of a resolved package: License-Expression, then a recognizable
 * License field, then license classifiers (joined with OR), then the raw field, else UNKNOWN.
 */
export function resolveInventoryLicense(entry: DependencyLicenseEntry): string {
  const hasDetail =
    entry.licenseExpression !== undefined || entry.licenseField !== undefined || entry.licenseClassifiers !== undefined;
  if (!hasDetail) return normalizeDependencyLicense(entry.license);
  if (entry.licenseExpression?.trim()) return normalizeDependencyLicense(entry.licenseExpression);
  const field = entry.licenseField?.trim();
  if (field) {
    const norm = normalizeDependencyLicense(field);
    if (isKnownLicense(norm)) return norm;
  }
  const cls = [...new Set((entry.licenseClassifiers ?? []).map((c) => normalizeLicenseAtom(c)))];
  if (cls.length) return cls.join(' OR ');
  if (field) return normalizeDependencyLicense(field);
  return 'UNKNOWN';
}

function isLicenseAllowed(norm: string): boolean {
  if (COPYLEFT_RE.test(norm)) return false;
  if (norm.includes('(') || norm.includes(')') || /\sWITH\s/.test(norm)) {
    const atoms = norm.replace(/[()]/g, ' ').split(/\s+(?:AND|OR|WITH)\s+/).map((a) => a.trim()).filter(Boolean);
    return atoms.length > 0 && atoms.every((a) => ALLOWED_TRAINING_LICENSES.has(a));
  }
  return norm
    .split(/\s+OR\s+/)
    .some((alt) => alt.split(/\s+AND\s+/).every((a) => ALLOWED_TRAINING_LICENSES.has(a.trim())));
}

function normalizePackageName(name: string): string {
  return name.trim().toLowerCase().replace(/[-_.]+/g, '-');
}

function exceptionMatches(ex: ForgeReviewedLicenseException, name: string, license: string): boolean {
  const exName = normalizePackageName(ex.name.replace(/\*$/, ''));
  const nameOk = ex.name.endsWith('*') ? name.startsWith(exName) : name === exName;
  return nameOk && ex.license === license;
}

/**
 * Validates resolved Python training environment licenses against the Apache-2.0/MIT/BSD allowlist.
 * Rejects AGPL-3.0, GPL-3.0, and unapproved LGPL-3.0 packages (including `unsloth-zoo`).
 * Packages whose license is missing or outside the allowlist pass only through an explicit
 * reviewed exception (exact name + exact license); copyleft can never be excepted.
 */
export function verifyResolvedDependencyLicenses(
  inventory: readonly DependencyLicenseEntry[],
  options: { reviewedExceptions?: readonly ForgeReviewedLicenseException[] } = {},
): DependencyLicenseCheckResult {
  const disallowed: DependencyLicenseEntry[] = [];
  const excepted: DependencyLicenseEntry[] = [];
  for (const dep of inventory) {
    const license = resolveInventoryLicense(dep);
    const resolvedEntry = { name: dep.name, version: dep.version, license };
    if (isLicenseAllowed(license)) continue;
    const name = normalizePackageName(dep.name);
    if (!COPYLEFT_RE.test(license) && (options.reviewedExceptions ?? []).some((ex) => exceptionMatches(ex, name, license))) {
      excepted.push(resolvedEntry);
      continue;
    }
    disallowed.push(resolvedEntry);
  }
  if (disallowed.length > 0) {
    const names = disallowed.map((d) => `${d.name}@${d.version} (${d.license})`).join(', ');
    return {
      ok: false,
      code: FORGE_DISALLOWED_DEPENDENCY_LICENSE_CODE,
      disallowed,
      excepted,
      reason: `Disallowed training dependency license(s): ${names}.`,
    };
  }
  return { ok: true, disallowed: [], excepted };
}

/**
 * Checks the worker's inventory of the resolved environment against the pinned set
 * (modules present, exact versions), the license gate and the backend's device requirements.
 */
export function checkWorkerInventory(
  backend: ForgeLocalTrainingBackend,
  set: ForgePinnedDependencySet,
  inventory: ForgeWorkerInventory,
): { ok: true; licenseCheck: DependencyLicenseCheckResult } | { ok: false; reason: string; licenseCheck?: DependencyLicenseCheckResult } {
  if (inventory.missing && inventory.missing.length) {
    return { ok: false, reason: `Worker environment is missing required Python modules for ${backend}: ${inventory.missing.join(', ')}.` };
  }
  const byName = new Map(inventory.packages.map((p) => [normalizePackageName(p.name), p]));
  const mismatched: string[] = [];
  for (const pin of set.packages) {
    const got = byName.get(normalizePackageName(pin.name));
    if (!got) mismatched.push(`${pin.name} (not installed; expected ${pin.version})`);
    else if (got.version !== pin.version) mismatched.push(`${pin.name} ${got.version} (expected ${pin.version})`);
  }
  if (mismatched.length) {
    return { ok: false, reason: `Resolved environment does not match the pinned ${backend} dependency set: ${mismatched.join(', ')}.` };
  }
  const licenseCheck = verifyResolvedDependencyLicenses(inventory.packages, { reviewedExceptions: set.reviewedLicenseExceptions });
  if (!licenseCheck.ok) return { ok: false, reason: licenseCheck.reason ?? 'Disallowed training dependency license.', licenseCheck };
  const d = inventory.device;
  const torchDesc = d.torchAvailable ? `torch ${d.torchVersion ?? '?'}` : `torch not importable${d.torchError ? ` (${d.torchError})` : ''}`;
  if (backend === 'rocm-peft') {
    if (!d.torchAvailable || !d.hipVersion) {
      return { ok: false, reason: `rocm-peft requires a PyTorch ROCm build with torch.version.hip set; found ${torchDesc}${d.cudaVersion ? `, CUDA ${d.cudaVersion}` : ''}.`, licenseCheck };
    }
    if (!d.cudaAvailable || d.deviceCount < 1) {
      return { ok: false, reason: `rocm-peft: PyTorch ROCm (HIP ${d.hipVersion}) sees no GPU (torch.cuda.is_available() is False). Check the ROCm driver / HSA_OVERRIDE_GFX_VERSION.`, licenseCheck };
    }
  } else if (backend === 'unsloth-cuda') {
    if (!d.torchAvailable || !d.cudaVersion || d.hipVersion) {
      return { ok: false, reason: `unsloth-cuda requires a PyTorch CUDA build with torch.version.cuda set; found ${torchDesc}.`, licenseCheck };
    }
    if (!d.cudaAvailable || d.deviceCount < 1) {
      return { ok: false, reason: `unsloth-cuda: PyTorch CUDA ${d.cudaVersion} sees no GPU (torch.cuda.is_available() is False). Check the NVIDIA driver.`, licenseCheck };
    }
  } else {
    if (d.platform !== 'darwin' || d.machine !== 'arm64') {
      return { ok: false, reason: `mlx-lora requires Apple Silicon (darwin arm64); worker reports ${d.platform}/${d.machine}.`, licenseCheck };
    }
    if (!d.mlxAvailable || !d.metalAvailable) {
      return { ok: false, reason: `mlx-lora requires mlx with Metal; ${d.mlxAvailable ? 'Metal is unavailable' : `mlx not importable${d.mlxError ? ` (${d.mlxError})` : ''}`}.`, licenseCheck };
    }
  }
  return { ok: true, licenseCheck };
}

/**
 * Computes a memory-checked merge + quantization plan against the profiled local budget.
 */
export function planAdapterMergeAndQuantize(
  profile: HardwareProfile,
  paramsBillions: number,
  quant: QuantizationFormat,
  contextTokens: number,
  kvCacheQuant: KvCacheQuantFormat = 'f16',
): SafeModelMemoryPlan & { quant: QuantizationFormat; kvCacheQuant: KvCacheQuantFormat; mergeFormat: 'gguf' | 'mlx' } {
  const plan = computeSafeModelMemoryPlan(profile, paramsBillions, quant, contextTokens, kvCacheQuant);
  return {
    ...plan,
    quant,
    kvCacheQuant,
    mergeFormat: profile.hardwareClass === 'apple-silicon-mlx' ? 'mlx' : 'gguf',
  };
}

// ---------------------------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------------------------

const RUN_ID_RE = /^ftr_[0-9a-f]{12}$/;
const JOB_ID_RE = /^fmj_[0-9a-f]{12}$/;
const STATUSES = new Set<string>([
  'queued',
  'checking',
  'running',
  'cancelling',
  'completed',
  'failed',
  'memory_exhausted',
  'cancelled',
  'unsupported',
  'interrupted',
]);
const BACKENDS = new Set<string>(['rocm-peft', 'unsloth-cuda', 'mlx-lora']);
const QUANTS = new Set<string>(['IQ4_XS', 'Q4_K_M', 'Q8_0', 'BF16']);

const isStr = (v: unknown, max = 8192): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function validCommon(o: Record<string, unknown>): boolean {
  return (
    isStr(o.workspaceDir) &&
    isAbsolute(o.workspaceDir) &&
    typeof o.backend === 'string' &&
    BACKENDS.has(o.backend) &&
    isStr(o.baseModel, 4096) &&
    typeof o.status === 'string' &&
    STATUSES.has(o.status) &&
    typeof o.workerTerminated === 'boolean' &&
    (o.workerKind === 'uv' || o.workerKind === 'in-process') &&
    isStr(o.startedAt, 64) &&
    isStr(o.updatedAt, 64) &&
    !!o.dependencySet &&
    typeof o.dependencySet === 'object' &&
    Array.isArray(o.events) &&
    (o.events as unknown[]).every((e) => !!e && typeof e === 'object' && typeof (e as { kind?: unknown }).kind === 'string') &&
    isFiniteNum(o.eventsDropped) &&
    isFiniteNum(o.rejectedEvents) &&
    isFiniteNum(o.droppedLines)
  );
}

/**
 * Read-only lookup of one run in a supervisor's `forge-runs.json` (no quarantine, no restore,
 * no write). For tools that must never mutate the Panel's run state, e.g. `forge gpu-evidence`
 * when the Panel is not running. Returns `null` when the file or run is missing or invalid.
 */
export function readForgeRunRecordReadOnly(stateDir: string, runId: string): ForgeTrainRun | null {
  const file = join(resolve(stateDir), 'forge-runs.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  const runs = (parsed as { version?: unknown; runs?: unknown } | null)?.runs;
  if (!parsed || (parsed as { version?: unknown }).version !== 1 || !Array.isArray(runs)) return null;
  const hit = runs.find((r) => r && typeof r === 'object' && (r as { runId?: unknown }).runId === runId);
  return hit && validRun(hit) ? structuredClone(hit) : null;
}

function validRun(v: unknown): v is ForgeTrainRun {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  if (!validCommon(o)) return false;
  if (!(typeof o.runId === 'string' && RUN_ID_RE.test(o.runId))) return false;
  if (!isStr(o.datasetId, 512) || !isStr(o.manifestDigest, 512) || !isStr(o.runDir) || !isStr(o.outputDir)) return false;
  if (!validateTrainingHyperparams(o.hyperparams).ok) return false;
  const ev = o.evidence as Record<string, unknown> | undefined;
  if (!ev || !isFiniteNum(ev.steps) || !isFiniteNum(ev.checkpoints) || typeof ev.reloadOk !== 'boolean' || typeof ev.done !== 'boolean') return false;
  if (!Array.isArray(o.telemetry)) return false;
  for (const t of o.telemetry as unknown[]) {
    const r = t as Record<string, unknown>;
    if (!r || !isFiniteNum(r.step) || !isFiniteNum(r.loss) || !isFiniteNum(r.tokensPerSec) || !isFiniteNum(r.memoryMb) || !isStr(r.timestamp, 64)) return false;
    if (r.learningRate !== undefined && !isFiniteNum(r.learningRate)) return false;
  }
  return isFiniteNum(o.telemetryDropped) && isFiniteNum(o.ignoredAfterCancel);
}

function validMergeJob(v: unknown): v is ForgeMergeJob {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  if (!validCommon(o)) return false;
  if (!(typeof o.jobId === 'string' && JOB_ID_RE.test(o.jobId))) return false;
  if (!(typeof o.runId === 'string' && RUN_ID_RE.test(o.runId))) return false;
  if (o.quant !== undefined && !(typeof o.quant === 'string' && QUANTS.has(o.quant))) return false;
  return (o.format === 'gguf' || o.format === 'mlx') && isStr(o.outputDir) && isStr(o.adapterDigest, 64);
}

// ---------------------------------------------------------------------------------------------
// Supervisor
// ---------------------------------------------------------------------------------------------

export interface ForgeTrainingSupervisorOptions {
  /** Directory for `forge-runs.json`. When absent runs stay in memory (tests). */
  stateDir?: string;
  /** Pre-built runner (tests); otherwise built from `runnerOptions`. */
  runner?: ForgeUvWorkerRunner;
  runnerOptions?: ForgeUvWorkerRunnerOptions;
  /** Default dataset resolver (the route wires the verified dataset loader). */
  resolveDataset?: ForgeDatasetResolver;
  /** Max simultaneously active training + merge jobs. Default 1 (one GPU). */
  maxConcurrentJobs?: number;
  /** Max step events retained per run. Default 2000. */
  telemetryCap?: number;
  /** Max lifecycle events retained per job. Default 500. */
  lifecycleCap?: number;
  /** Max time for preparing the environment + inventory. Default 60 min. */
  inventoryTimeoutMs?: number;
  /** Max dataset file size copied into a run. Default 4 GiB. */
  maxDatasetBytes?: number;
  /** GRPO verifier policy (defaults from `AGENT_OS_FORGE_CODE_VERIFIER_SANDBOX` / `AGENT_OS_FORGE_Z3_BIN`, else `AGENT_OS_Z3_BIN`). */
  grpoVerifierPolicy?: ForgeGrpoVerifierPolicy;
  /**
   * Scores `formal-invariant` GRPO completions (the Panel wires `scoreFormalInvariantCompletion`
   * from `@agent-os/loop`). Without it, a GRPO run whose dataset uses `formal-invariant` is
   * refused as `unsupported` (never scored some other way).
   */
  grpoFormalScorer?: ForgeGrpoFormalScorer;
  warn?: (message: string) => void;
}

export interface ForgeGrpoVerifierPolicy {
  /** `bwrap` (default): code-executing verifiers need a bubblewrap jail; `rlimits`: operator opt-in to process limits only. */
  codeSandbox?: 'bwrap' | 'rlimits';
  /** Absolute path of the z3 binary for `smt-unsat` (else z3 on PATH; absent = verifier unavailable). */
  z3Path?: string;
  unitTestTimeoutS?: number;
  smtTimeoutS?: number;
}

/** Worker `verifier_policy` from explicit options, else the operator environment. */
export function resolveGrpoVerifierPolicy(
  policy: ForgeGrpoVerifierPolicy | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { code_sandbox: 'bwrap' | 'rlimits'; z3_path?: string; unit_test_timeout_s: number; smt_timeout_s: number } {
  const envSandbox = env.AGENT_OS_FORGE_CODE_VERIFIER_SANDBOX?.trim().toLowerCase();
  const codeSandbox = policy?.codeSandbox ?? (envSandbox === 'rlimits' ? 'rlimits' : 'bwrap');
  // `AGENT_OS_FORGE_Z3_BIN` wins; the shared `AGENT_OS_Z3_BIN` (FormalInvariantVerifier) is the fallback.
  const z3 = policy?.z3Path ?? (env.AGENT_OS_FORGE_Z3_BIN?.trim() || env.AGENT_OS_Z3_BIN?.trim() || undefined);
  const clampS = (v: number | undefined, d: number): number => (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 600 ? v : d);
  return {
    code_sandbox: codeSandbox,
    ...(z3 ? { z3_path: z3 } : {}),
    unit_test_timeout_s: clampS(policy?.unitTestTimeoutS, 10),
    smt_timeout_s: clampS(policy?.smtTimeoutS, 10),
  };
}

export interface ForgeTrainingMemoryPlan {
  fits: boolean;
  method: ForgeTrainingMethod;
  budgetMb: number;
  totalEstimatedMb: number;
  components: {
    weightsMb: number;
    adapterAndOptimizerMb: number;
    activationsMb: number;
    /** DPO reference-model forward pass (adapter disabled) over chosen + rejected. */
    referenceForwardMb: number;
    /** GRPO rollouts: KV cache for every sampled completion plus their logits. */
    rolloutMb: number;
  };
  code?: 'FORGE_TRAINING_MEMORY_EXCEEDED' | 'FORGE_TRAINING_PLAN_INVALID';
  reason?: string;
}

/**
 * Method-aware training memory estimate (MiB) against the profiled budget. Rough but conservative:
 * weights (bf16, or 4-bit for QLoRA) + LoRA params with Adam state + checkpointed activations, plus
 * DPO/ORPO's doubled (chosen + rejected) sequences, DPO's reference forward pass, and GRPO's
 * `numGenerations` rollouts (KV cache + logits) per prompt.
 */
export function planTrainingMemory(input: {
  budgetMb: number;
  paramsBillions: number;
  hyperparams: Pick<ValidatedTrainingHyperparams, 'method' | 'rank' | 'batchSize' | 'maxSeqLength'> & { numGenerations?: number };
}): ForgeTrainingMemoryPlan {
  const hp = input.hyperparams;
  const zero = { weightsMb: 0, adapterAndOptimizerMb: 0, activationsMb: 0, referenceForwardMb: 0, rolloutMb: 0 };
  const budgetMb = Number.isFinite(input.budgetMb) && input.budgetMb > 0 ? Math.floor(input.budgetMb) : 0;
  const p = input.paramsBillions;
  if (!(typeof p === 'number' && Number.isFinite(p) && p > 0 && p <= 2000) || budgetMb <= 0) {
    return { fits: false, method: hp.method, budgetMb, totalEstimatedMb: 0, components: zero, code: 'FORGE_TRAINING_PLAN_INVALID', reason: 'paramsBillions and a positive memory budget are required.' };
  }
  const MB_PER_BILLION_BYTES = 953.674;
  const bytesPerParam = hp.method === 'QLoRA' ? 0.56 : 2;
  const weightsMb = Math.ceil(p * bytesPerParam * MB_PER_BILLION_BYTES * 1.05);
  // Hidden size grows ~sqrt(params); approximate layers * hidden from params (7B ≈ 32 × 4096).
  const hidden = Math.max(1024, Math.round(4096 * Math.sqrt(p / 7)));
  const layers = Math.max(12, Math.round(32 * Math.cbrt(p / 7)));
  const loraParams = 2 * hp.rank * hidden * 4 * layers; // q/k/v/o adapters
  const adapterAndOptimizerMb = Math.ceil((loraParams * (2 + 4 + 8)) / 2 ** 20); // bf16 weights + fp32 grads + Adam m/v
  const seqFactor = hp.method === 'DPO' || hp.method === 'ORPO' ? 2 : 1; // chosen + rejected
  const tokens = hp.batchSize * hp.maxSeqLength * seqFactor;
  // Gradient checkpointing keeps one hidden state per layer + one layer's full activations.
  const activationsMb = Math.ceil((tokens * hidden * 2 * (layers + 16)) / 2 ** 20);
  const vocab = 152_000;
  const logitsMb = Math.ceil((tokens * vocab * 4) / 2 ** 20);
  const referenceForwardMb = hp.method === 'DPO' ? Math.ceil((tokens * hidden * 2 * 4) / 2 ** 20) + logitsMb : 0;
  let rolloutMb = 0;
  if (hp.method === 'GRPO') {
    const gens = hp.numGenerations ?? FORGE_GRPO_DEFAULT_NUM_GENERATIONS;
    const rolloutTokens = hp.batchSize * gens * hp.maxSeqLength;
    const kvMb = Math.ceil((rolloutTokens * layers * hidden * 2 * 2) / 2 ** 20); // K and V, bf16
    const rolloutLogitsMb = Math.ceil((hp.batchSize * gens * grpoLengths(hp.maxSeqLength).maxCompletionLength * vocab * 4) / 2 ** 20);
    rolloutMb = kvMb + rolloutLogitsMb;
  }
  const totalEstimatedMb = weightsMb + adapterAndOptimizerMb + activationsMb + logitsMb + referenceForwardMb + rolloutMb;
  const components = { weightsMb, adapterAndOptimizerMb, activationsMb: activationsMb + logitsMb, referenceForwardMb, rolloutMb };
  if (!Number.isFinite(totalEstimatedMb)) {
    return { fits: false, method: hp.method, budgetMb, totalEstimatedMb: 0, components: zero, code: 'FORGE_TRAINING_PLAN_INVALID', reason: 'Memory estimate overflowed.' };
  }
  if (totalEstimatedMb > budgetMb) {
    return {
      fits: false,
      method: hp.method,
      budgetMb,
      totalEstimatedMb,
      components,
      code: 'FORGE_TRAINING_MEMORY_EXCEEDED',
      reason: `${hp.method} on a ${p}B model needs ~${totalEstimatedMb} MiB (weights ${weightsMb}, activations ${components.activationsMb}, reference ${referenceForwardMb}, rollouts ${rolloutMb}) > budget ${budgetMb} MiB.`,
    };
  }
  return { fits: true, method: hp.method, budgetMb, totalEstimatedMb, components };
}

interface ActiveJob {
  cancelRequested: boolean;
  abort: AbortController;
  proc?: ForgeWorkerProcess;
  done: Promise<void>;
}

type InventoryOutcome =
  | { kind: 'ok'; inventory: ForgeWorkerInventory; licenseCheck: DependencyLicenseCheckResult }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'cancelled' };

function recordSet(set: ForgePinnedDependencySet): ForgeRecordedDependencySet {
  return {
    backend: set.backend,
    pythonVersion: set.pythonVersion,
    ...(set.index ? { index: set.index } : {}),
    resolutionCutoff: set.resolutionCutoff,
    packages: set.packages.map((p) => ({ name: p.name, version: p.version })),
  };
}

const HF_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,95})?$/;

function validateBaseModel(baseModel: unknown): string {
  if (typeof baseModel !== 'string' || !baseModel.trim()) {
    throw new ForgeError(FORGE_INVALID_TRAINING_INPUT_CODE, 'baseModel is required.', 400);
  }
  const b = baseModel.trim();
  if (HF_ID_RE.test(b) && !b.includes('..')) return b;
  if (isAbsolute(b) && b.length <= 4096) {
    try {
      if (statSync(b).isDirectory()) return resolve(b);
    } catch {
      // fall through
    }
  }
  throw new ForgeError(
    FORGE_INVALID_TRAINING_INPUT_CODE,
    'baseModel must be a Hugging Face repo id (org/name) or an absolute path to a local model directory.',
    400,
  );
}

function sha256Copy(src: string, dest: string): Promise<{ sha256: string; rows: number }> {
  return new Promise((resolveCopy, reject) => {
    const h = createHash('sha256');
    let rows = 0;
    let lineHasContent = false;
    const input = createReadStream(src);
    const output = createWriteStream(dest, { mode: 0o600 });
    input.on('data', (chunk: string | Buffer) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      h.update(buf);
      for (const byte of buf) {
        if (byte === 0x0a) {
          if (lineHasContent) rows++;
          lineHasContent = false;
        } else if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d) {
          lineHasContent = true;
        }
      }
    });
    input.on('error', reject);
    output.on('error', reject);
    output.on('finish', () => resolveCopy({ sha256: h.digest('hex'), rows: rows + (lineHasContent ? 1 : 0) }));
    input.pipe(output);
  });
}

/**
 * Supervises local GPU training and merge/quantize jobs with grant verification, a license +
 * device gate on the resolved `uv` environment, validated streaming telemetry, process-group
 * cancellation and persistent run records. Never falls back to cloud compute.
 */
export class ForgeTrainingSupervisor {
  private readonly runs = new Map<string, ForgeTrainRun>();
  private readonly mergeJobs = new Map<string, ForgeMergeJob>();
  private readonly active = new Map<string, ActiveJob>();
  private readonly emitter = new EventEmitter();
  private readonly runner: ForgeUvWorkerRunner;
  private readonly stateFile?: string;
  private readonly resolveDataset?: ForgeDatasetResolver;
  private readonly maxConcurrentJobs: number;
  private readonly telemetryCap: number;
  private readonly lifecycleCap: number;
  private readonly inventoryTimeoutMs: number;
  private readonly maxDatasetBytes: number;
  private readonly warn: (message: string) => void;
  private persistTimer: NodeJS.Timeout | null = null;

  private readonly grpoVerifierPolicy?: ForgeGrpoVerifierPolicy;
  private readonly grpoFormalScorer?: ForgeGrpoFormalScorer;

  constructor(options: ForgeTrainingSupervisorOptions = {}) {
    this.runner = options.runner ?? createUvWorkerRunner(options.runnerOptions);
    this.resolveDataset = options.resolveDataset;
    this.maxConcurrentJobs = Math.max(1, options.maxConcurrentJobs ?? 1);
    this.telemetryCap = Math.max(1, options.telemetryCap ?? 2000);
    this.lifecycleCap = Math.max(10, options.lifecycleCap ?? 500);
    this.inventoryTimeoutMs = options.inventoryTimeoutMs ?? 60 * 60 * 1000;
    this.maxDatasetBytes = options.maxDatasetBytes ?? 4 * 1024 * 1024 * 1024;
    this.warn = options.warn ?? ((m) => console.warn(m));
    this.grpoVerifierPolicy = options.grpoVerifierPolicy;
    this.grpoFormalScorer = options.grpoFormalScorer;
    this.emitter.setMaxListeners(100);
    if (options.stateDir) {
      this.stateFile = join(resolve(options.stateDir), 'forge-runs.json');
      this.load();
    }
  }

  // ----- public API ----------------------------------------------------------------------------

  /**
   * Starts a local training run. Throws `ForgeError` for a missing grant (403), invalid input or a
   * method the worker does not implement (400), a profiler-unsupported backend (400) or a busy GPU
   * (409). Environment problems found by the worker (no `uv`, platform, license, device) end the
   * run with status `unsupported` and the exact reason.
   */
  startRun(params: {
    workspaceDir: string;
    datasetId: string;
    manifestDigest: string;
    baseModel: string;
    backend: Exclude<TrainingBackend, 'notebook-only'>;
    hyperparams: TrainingHyperparams;
    hardwareProfile: HardwareProfile;
    permissionStore: ForgePermissionStore;
    grantId?: string;
    resumedFromRunId?: string;
    resolveDataset?: ForgeDatasetResolver;
    /** @deprecated Ignored. The license gate inspects the worker's resolved environment. */
    dependencyInventory?: readonly DependencyLicenseEntry[];
    /** Optional host-owned one-shot admission and live guard. Never deserialized from a request. */
    scheduled?: { reserve: (run: ForgeTrainRun) => void; allowed: () => boolean };
    /** In-process worker seam for integration tests (skips the uv inventory phase). */
    runner?: ForgeWorkerRunner;
  }): ForgeTrainRun {
    const datasetId = typeof params.datasetId === 'string' ? params.datasetId.trim() : '';
    const manifestDigest = typeof params.manifestDigest === 'string' ? params.manifestDigest.trim() : '';
    if (!datasetId || datasetId.length > 512) {
      throw new ForgeError(FORGE_INVALID_TRAINING_INPUT_CODE, 'datasetId is required.', 400);
    }
    if (!manifestDigest || manifestDigest.length > 512) {
      throw new ForgeError(FORGE_INVALID_TRAINING_INPUT_CODE, 'manifestDigest is required.', 400);
    }
    if (typeof params.workspaceDir !== 'string' || !isAbsolute(params.workspaceDir)) {
      throw new ForgeError(FORGE_INVALID_TRAINING_INPUT_CODE, 'workspaceDir must be an absolute path.', 400);
    }
    const workspaceDir = resolve(params.workspaceDir);

    // 1. Verify active local-training grant tied to workspace, dataset & manifest digest
    // `baseModel` and `recipe` are always sent so a grant that pins either is enforced exactly.
    const grantRequest = {
      grantId: params.grantId,
      workspaceDir: params.workspaceDir,
      purpose: 'local-training' as const,
      datasetId,
      manifestDigest,
      baseModel: typeof params.baseModel === 'string' ? params.baseModel.trim() : '',
      recipe: trainingRecipeFor(params.hyperparams?.method),
    };
    const grantCheck = params.permissionStore.checkGrant(grantRequest);
    if (!grantCheck.allowed || !grantCheck.grant) {
      throw new ForgeError(
        FORGE_TRAINING_GRANT_REQUIRED_CODE,
        grantCheck.reason ?? 'Valid local-training grant required.',
        403,
      );
    }

    // 2. Known local backend
    if (!BACKENDS.has(params.backend)) {
      throw new ForgeError(FORGE_UNSUPPORTED_BACKEND_CODE, `Unknown local training backend '${String(params.backend)}'.`, 400);
    }
    // 3. Verify profiled hardware backend support — never silently switch to cloud compute
    if (
      !params.hardwareProfile.trainingSupport.localSupported ||
      !params.hardwareProfile.trainingSupport.supportedBackends.includes(params.backend)
    ) {
      throw new ForgeError(
        FORGE_UNSUPPORTED_BACKEND_CODE,
        params.hardwareProfile.trainingSupport.unsupportedReason ??
          `Local backend '${params.backend}' is not supported on ${params.hardwareProfile.hardwareClass}. Export a notebook explicitly instead.`,
        400,
      );
    }

    // 4. Validate model, hyperparameters, worker method support and dataset resolution
    const backend = params.backend as ForgeLocalTrainingBackend;
    const baseModel = validateBaseModel(params.baseModel);
    const hp = validateTrainingHyperparams(params.hyperparams);
    if (!hp.ok) {
      throw new ForgeError(FORGE_INVALID_TRAINING_INPUT_CODE, `Invalid hyperparameters: ${hp.errors.join('; ')}.`, 400);
    }
    const set = this.runner.pinnedSet(backend);
    if (!set.methods.includes(hp.value.method)) {
      throw new ForgeError(
        FORGE_UNSUPPORTED_TRAINING_METHOD_CODE,
        `Method ${hp.value.method} is not implemented by the local ${backend} worker (available: ${set.methods.join(', ')}). ${set.notes.find((n) => n.includes(hp.value.method)) ?? ''}`.trim(),
        400,
      );
    }
    const resolveRows = params.resolveDataset ?? this.resolveDataset;
    if (!resolveRows) {
      throw new ForgeError(FORGE_INVALID_TRAINING_INPUT_CODE, 'No dataset resolver is configured for local training.', 400);
    }

    const eligibleSources = [...grantCheck.grant.eligibleSources];
    const resolver: ForgeDatasetResolver = (ws, id, digest, method) => resolveRows(ws, id, digest, method, eligibleSources);
    this.assertCapacity();

    const runId = `ftr_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const runDir = join(workspaceDir, '.agent-os', 'forge', 'runs', runId);
    const now = new Date().toISOString();
    const run: ForgeTrainRun = {
      runId,
      workspaceDir,
      datasetId,
      manifestDigest,
      baseModel,
      backend,
      hyperparams: hp.value,
      status: 'queued',
      workerTerminated: true,
      workerKind: params.runner ? 'in-process' : 'uv',
      startedAt: now,
      updatedAt: now,
      runDir,
      outputDir: join(runDir, 'output'),
      dependencySet: recordSet(set),
      evidence: { steps: 0, checkpoints: 0, reloadOk: false, done: false },
      telemetry: [],
      telemetryDropped: 0,
      ignoredAfterCancel: 0,
      events: [],
      eventsDropped: 0,
      rejectedEvents: 0,
      droppedLines: 0,
      computeLocation: (params.backend as string) === 'cpu' ? 'local-cpu' : 'local-gpu',
      ...(params.grantId ? { grantId: params.grantId } : {}),
      ...(params.resumedFromRunId ? { resumedFromRunId: params.resumedFromRunId } : {}),
    };
    if (params.resumedFromRunId) {
      const prior = this.runs.get(params.resumedFromRunId);
      if (!prior || !['failed', 'interrupted', 'memory_exhausted', 'cancelled'].includes(prior.status) ||
          prior.workspaceDir !== run.workspaceDir || prior.datasetId !== run.datasetId ||
          prior.manifestDigest !== run.manifestDigest || prior.baseModel !== run.baseModel || prior.backend !== run.backend ||
          canonicalJson(prior.hyperparams) !== canonicalJson(run.hyperparams) ||
          canonicalJson(prior.dependencySet) !== canonicalJson(run.dependencySet)) {
        throw new ForgeError(FORGE_RESUME_SNAPSHOT_MISMATCH_CODE, 'Original training snapshot is unavailable or changed.', 409);
      }
      if (prior.checkpoint && !params.runner) run.resumedAtStep = prior.checkpoint.step;
    }
    params.scheduled?.reserve(run);
    this.runs.set(runId, run);
    const active: ActiveJob = { cancelRequested: false, abort: new AbortController(), done: Promise.resolve() };
    this.active.set(runId, active);
    // The original grant must still be current at dispatch and before publishing output.
    // Poll during long worker steps as a second Panel can withdraw it without notifying us.
    const authorized = () => {
      if (active.cancelRequested) return false;
      try {
        if (params.scheduled && !params.scheduled.allowed()) {
          run.failureCode = 'FORGE_SCHEDULE_SUSPENDED';
          this.requestCancel(runId, run);
          return false;
        }
        const current = params.permissionStore.checkGrant(grantRequest);
        if (current.allowed && current.grant && canonicalJson(current.grant.eligibleSources) === canonicalJson(eligibleSources)) return true;
      } catch { /* A missing or unreadable grant cannot authorize further work. */ }
      run.failureCode = FORGE_TRAINING_GRANT_REQUIRED_CODE;
      this.requestCancel(runId, run);
      return false;
    };
    const unsubscribeGrant = params.permissionStore.onRevoke(grant => {
      if (grant.grantId === grantRequest.grantId) this.requestCancel(runId, run);
    });
    const grantTimer = setInterval(authorized, 1000);
    grantTimer.unref();
    active.done = new Promise<void>((r) => setImmediate(r))
      .then(() => this.executeTrain(run, active, resolver, authorized, params.runner))
      .catch(async (err: unknown) => {
        await active.proc?.terminate();
        this.finish(run, 'failed', { error: `Internal supervisor error: ${err instanceof Error ? err.message : String(err)}` });
      })
      .finally(() => {
        clearInterval(grantTimer);
        unsubscribeGrant();
        this.active.delete(runId);
      });
    this.persistNow();
    this.notify('run', run);
    return run;
  }

  /**
   * Idempotently requests cancellation. The run moves to `cancelling`; the worker's process group
   * gets SIGTERM and SIGKILL after the grace period. `workerTerminated` becomes true and the status
   * `cancelled` only after the worker has actually exited. Telemetry after the request is ignored.
   */
  cancelRun(runId: string): ForgeTrainRun | null {
    const run = this.runs.get(runId);
    if (!run) return null;
    this.requestCancel(runId, run);
    return run;
  }

  getRun(runId: string): ForgeTrainRun | undefined {
    return this.runs.get(runId);
  }

  listRuns(workspaceDir?: string): ForgeTrainRun[] {
    const all = [...this.runs.values()];
    return workspaceDir ? all.filter((r) => r.workspaceDir === resolve(workspaceDir)) : all;
  }

  /** Resolves once the run (or merge job) reaches a terminal state. */
  async waitForRun(id: string, timeoutMs = 0): Promise<ForgeTrainRun | ForgeMergeJob | undefined> {
    const active = this.active.get(id);
    if (active) {
      if (timeoutMs > 0) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([active.done, new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)))]);
        if (timer) clearTimeout(timer);
      } else {
        await active.done;
      }
    }
    return this.runs.get(id) ?? this.mergeJobs.get(id);
  }

  /** Subscribes to run / merge-job updates (status changes, telemetry). Returns an unsubscribe. */
  onUpdate(listener: (kind: 'run' | 'merge', record: ForgeTrainRun | ForgeMergeJob) => void): () => void {
    this.emitter.on('update', listener);
    return () => this.emitter.off('update', listener);
  }

  /**
   * Merges a completed run's adapter into the base weights and optionally quantizes
   * (GGUF via llama.cpp, or MLX). A missing quantization tool ends the job as `unsupported`.
   */
  startMergeJob(params: { runId: string; quant?: QuantizationFormat; llamaCppDir?: string }): ForgeMergeJob {
    const run = this.runs.get(params.runId);
    if (!run) throw new ForgeError(FORGE_RUN_NOT_FOUND_CODE, `Run '${params.runId}' not found.`, 404);
    if (run.status !== 'completed' || !run.adapterDir || !run.artifactDigest) {
      throw new ForgeError(FORGE_MERGE_NOT_READY_CODE, `Run '${params.runId}' has no completed adapter to merge.`, 409);
    }
    if (params.quant !== undefined && !QUANTS.has(params.quant)) {
      throw new ForgeError(FORGE_INVALID_TRAINING_INPUT_CODE, `Unknown quantization '${String(params.quant)}'.`, 400);
    }
    this.assertCapacity();
    const jobId = `fmj_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = new Date().toISOString();
    const set = this.runner.pinnedSet(run.backend);
    const job: ForgeMergeJob = {
      jobId,
      runId: run.runId,
      workspaceDir: run.workspaceDir,
      backend: run.backend,
      baseModel: run.baseModel,
      ...(params.quant ? { quant: params.quant } : {}),
      format: run.backend === 'mlx-lora' ? 'mlx' : 'gguf',
      outputDir: join(run.runDir, `merge-${jobId}`),
      adapterDigest: run.artifactDigest,
      status: 'queued',
      workerTerminated: true,
      workerKind: 'uv',
      startedAt: now,
      updatedAt: now,
      dependencySet: recordSet(set),
      events: [],
      eventsDropped: 0,
      rejectedEvents: 0,
      droppedLines: 0,
    };
    this.mergeJobs.set(jobId, job);
    const active: ActiveJob = { cancelRequested: false, abort: new AbortController(), done: Promise.resolve() };
    this.active.set(jobId, active);
    const llamaCppDir = params.llamaCppDir ?? process.env.AGENT_OS_LLAMA_CPP_DIR;
    active.done = new Promise<void>((r) => setImmediate(r))
      .then(() => this.executeMerge(job, run, active, llamaCppDir))
      .catch(async (err: unknown) => {
        await active.proc?.terminate();
        this.finish(job, 'failed', { error: `Internal supervisor error: ${err instanceof Error ? err.message : String(err)}` });
      })
      .finally(() => {
        this.active.delete(jobId);
      });
    this.persistNow();
    this.notify('merge', job);
    return job;
  }

  cancelMergeJob(jobId: string): ForgeMergeJob | null {
    const job = this.mergeJobs.get(jobId);
    if (!job) return null;
    this.requestCancel(jobId, job);
    return job;
  }

  getMergeJob(jobId: string): ForgeMergeJob | undefined {
    return this.mergeJobs.get(jobId);
  }

  listMergeJobs(runId?: string): ForgeMergeJob[] {
    const all = [...this.mergeJobs.values()];
    return runId ? all.filter((j) => j.runId === runId) : all;
  }

  /** Cancels every active job and waits for their workers to exit (call on panel shutdown). */
  async shutdown(): Promise<void> {
    for (const id of [...this.active.keys()]) {
      const rec = this.runs.get(id) ?? this.mergeJobs.get(id);
      if (rec) this.requestCancel(id, rec);
    }
    await Promise.all([...this.active.values()].map((a) => a.done));
    this.persistNow();
  }

  // ----- internals: lifecycle -----------------------------------------------------------------

  private assertCapacity(): void {
    if (this.active.size >= this.maxConcurrentJobs) {
      throw new ForgeError(
        FORGE_TRAINING_BUSY_CODE,
        `A local training or merge job is already running (limit ${this.maxConcurrentJobs}). Cancel it or wait for it to finish.`,
        409,
      );
    }
  }

  private requestCancel(id: string, rec: ForgeTrainRun | ForgeMergeJob): void {
    if (FORGE_TERMINAL_RUN_STATUSES.has(rec.status)) return;
    const active = this.active.get(id);
    if (!active || active.cancelRequested) return;
    active.cancelRequested = true;
    rec.status = 'cancelling';
    rec.cancelRequestedAt = new Date().toISOString();
    rec.updatedAt = rec.cancelRequestedAt;
    active.abort.abort();
    if (active.proc) void active.proc.terminate();
    this.persistNow();
    this.notify('jobId' in rec ? 'merge' : 'run', rec);
  }

  private setStatus(rec: ForgeTrainRun | ForgeMergeJob, status: ForgeTrainRunStatus): void {
    if (rec.status === 'cancelling' || FORGE_TERMINAL_RUN_STATUSES.has(rec.status)) return;
    rec.status = status;
    rec.updatedAt = new Date().toISOString();
    this.persistNow();
    this.notify('jobId' in rec ? 'merge' : 'run', rec);
  }

  private finish(
    rec: ForgeTrainRun | ForgeMergeJob,
    status: ForgeTrainRunStatus,
    detail: { error?: string; unsupportedReason?: string } = {},
  ): void {
    if (FORGE_TERMINAL_RUN_STATUSES.has(rec.status)) return;
    rec.status = status;
    if (detail.error) rec.error = boundedRedacted(detail.error, 4000) ?? detail.error.slice(0, 4000);
    if (detail.unsupportedReason) {
      rec.unsupportedReason = boundedRedacted(detail.unsupportedReason, 4000) ?? detail.unsupportedReason.slice(0, 4000);
      rec.error = rec.error ?? rec.unsupportedReason;
    }
    rec.finishedAt = new Date().toISOString();
    rec.updatedAt = rec.finishedAt;
    // Every caller awaits the worker's exit (and process-group reap) before finishing.
    rec.workerTerminated = true;
    this.persistNow();
    this.notify('jobId' in rec ? 'merge' : 'run', rec);
  }

  private notify(kind: 'run' | 'merge', rec: ForgeTrainRun | ForgeMergeJob): void {
    try {
      this.emitter.emit('update', kind, rec);
    } catch {
      // listener failures never break supervision
    }
  }

  private pushLifecycle(rec: ForgeJobCommon, ev: Omit<ForgeLifecycleEvent, 'timestamp'>): void {
    rec.events.push({ ...ev, timestamp: new Date().toISOString() });
    if (rec.events.length > this.lifecycleCap) {
      const drop = rec.events.length - this.lifecycleCap;
      rec.events.splice(0, drop);
      rec.eventsDropped += drop;
    }
  }

  // ----- internals: worker phases -------------------------------------------------------------

  private async launchAndCollect(
    rec: ForgeTrainRun | ForgeMergeJob,
    active: ActiveJob,
    uvPath: string,
    command: 'inventory' | 'train' | 'merge',
    args: string[],
    cwd: string,
    onEvent: (ev: ForgeWorkerEvent) => void,
    timeoutMs = 0,
  ): Promise<{ exit: { code: number | null; signal: NodeJS.Signals | null; spawnError?: string }; stderr: RedactedTail; timedOut: boolean }> {
    const stderr = new RedactedTail();
    const proc = this.runner.launch({
      uvPath,
      backend: rec.backend,
      command,
      args,
      cwd,
      onLine: (line) => {
        const parsed = parseForgeWorkerEvent(line);
        if (!parsed.ok) {
          rec.rejectedEvents++;
          return;
        }
        onEvent(parsed.event);
      },
      onStderrLine: (line) => stderr.push(line),
    });
    active.proc = proc;
    rec.pid = proc.pid;
    rec.workerTerminated = proc.pid === undefined;
    this.persistNow();
    if (active.cancelRequested) void proc.terminate();
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void proc.terminate();
      }, timeoutMs);
    }
    const exit = await proc.exited;
    if (timer) clearTimeout(timer);
    if (active.cancelRequested || timedOut) await proc.terminate();
    else await proc.reap();
    rec.droppedLines += proc.droppedLines();
    rec.exitCode = exit.code;
    rec.exitSignal = exit.signal;
    rec.workerTerminated = true;
    active.proc = undefined;
    const tail = stderr.text();
    if (tail) rec.stderrTail = tail;
    return { exit, stderr, timedOut };
  }

  private async runInventory(
    rec: ForgeTrainRun | ForgeMergeJob,
    active: ActiveJob,
    uvPath: string,
    cwd: string,
  ): Promise<InventoryOutcome> {
    let inventory: ForgeWorkerInventory | undefined;
    let workerError: string | undefined;
    const { exit, stderr, timedOut } = await this.launchAndCollect(
      rec,
      active,
      uvPath,
      'inventory',
      ['--backend', rec.backend],
      cwd,
      (ev) => {
        if (ev.event === 'inventory' && !inventory) {
          const { event: _e, ...inv } = ev;
          inventory = inv;
        } else if (ev.event === 'error') workerError = `${ev.code}: ${ev.message}`;
        else rec.rejectedEvents++;
      },
      this.inventoryTimeoutMs,
    );
    if (active.cancelRequested) return { kind: 'cancelled' };
    if (exit.spawnError) return { kind: 'unsupported', reason: `uv could not be executed: ${exit.spawnError}` };
    if (timedOut) return { kind: 'failed', reason: `Preparing the worker environment timed out after ${Math.round(this.inventoryTimeoutMs / 1000)} s.` };
    if (!inventory || exit.code !== 0) {
      const tail = stderr.text().split('\n').slice(-12).join('\n');
      return {
        kind: 'failed',
        reason: `Could not prepare or inventory the pinned ${rec.backend} environment (uv exit ${exit.code ?? exit.signal}).${workerError ? ` ${workerError}` : ''}${tail ? `\n${tail}` : ''}`,
      };
    }
    rec.inventory = inventory;
    const check = checkWorkerInventory(rec.backend, this.runner.pinnedSet(rec.backend), inventory);
    if (check.licenseCheck) rec.licenseCheck = check.licenseCheck;
    if (!check.ok) return { kind: 'unsupported', reason: check.reason };
    return { kind: 'ok', inventory, licenseCheck: check.licenseCheck };
  }

  private preflight(rec: ForgeTrainRun | ForgeMergeJob): { ok: true; uvPath: string } | { ok: false; reason: string } {
    const platform = this.runner.checkPlatform(rec.backend);
    if (!platform.ok) return platform;
    const uv = this.runner.resolveUv();
    if (!uv.ok) return uv;
    rec.uv = { path: uv.path, version: uv.version };
    return { ok: true, uvPath: uv.path };
  }

  private async prepareDataset(run: ForgeTrainRun, resolver: ForgeDatasetResolver): Promise<string | null> {
    let ds: ForgeResolvedDataset;
    try {
      ds = await resolver(run.workspaceDir, run.datasetId, run.manifestDigest, run.hyperparams.method);
    } catch (err) {
      return `Dataset '${run.datasetId}' could not be resolved: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (!ds || typeof ds.trainPath !== 'string' || !isAbsolute(ds.trainPath)) return 'Dataset resolver returned no absolute trainPath.';
    if (!Number.isInteger(ds.rowCount) || ds.rowCount < 1) return 'Dataset resolver returned an invalid rowCount (need >= 1 train row).';
    let st;
    try {
      st = lstatSync(ds.trainPath);
    } catch {
      return `Dataset train split not found: ${ds.trainPath}`;
    }
    if (!st.isFile()) return 'Dataset train split must be a regular file (symlinks are refused).';
    if (st.size > this.maxDatasetBytes) return `Dataset train split exceeds ${this.maxDatasetBytes} bytes.`;
    mkdirSync(run.runDir, { recursive: true, mode: 0o700 });
    const dest = join(run.runDir, 'train.jsonl');
    const { sha256, rows } = await sha256Copy(ds.trainPath, dest);
    if (ds.expectedSha256 && sha256 !== ds.expectedSha256) return 'The staged training split changed. Recheck the dataset.';
    if (rows !== ds.rowCount) {
      return `Dataset row count mismatch: resolver reported ${ds.rowCount}, train split has ${rows} rows.`;
    }
    run.dataset = { rowCount: rows, sha256, path: 'train.jsonl' };
    return null;
  }

  private async stageCheckpoint(run: ForgeTrainRun): Promise<string | undefined> {
    if (!run.resumedFromRunId) return undefined;
    const prior = this.runs.get(run.resumedFromRunId);
    if (!prior || (prior.dataset && prior.dataset.sha256 !== run.dataset?.sha256)) {
      throw new Error('Training split changed since the original run.');
    }
    if (!prior.checkpoint || run.resumedAtStep === undefined) return undefined;
    const { step, digest } = prior.checkpoint;
    if (!Number.isSafeInteger(step) || step < 1 || !/^ftr_[a-f0-9]{12}$/.test(prior.runId)) throw new Error('Invalid checkpoint record.');
    const name = 'checkpoint-' + step;
    const source = join(run.workspaceDir, '.agent-os', 'forge', 'runs', prior.runId, 'output', 'checkpoints', name);
    if (prior.checkpointPath !== source || realpathSync(source) !== join(realpathSync(run.workspaceDir), '.agent-os', 'forge', 'runs', prior.runId, 'output', 'checkpoints', name) ||
        await computeDirectoryDigest(source) !== digest) throw new Error('Original checkpoint has changed.');
    // Do not let rotation in the new run remove the last known-good state.
    const dest = join(run.runDir, 'resume', name);
    try {
      cpSync(source, dest, { recursive: true, force: false, errorOnExist: true });
      if (await computeDirectoryDigest(dest) !== digest) throw new Error('Staged checkpoint has changed.');
      return dest;
    } catch (error) {
      rmSync(dest, { recursive: true, force: true });
      throw error;
    }
  }

  private async executeTrain(
    run: ForgeTrainRun,
    active: ActiveJob,
    resolver: ForgeDatasetResolver,
    authorized: () => boolean,
    custom?: ForgeWorkerRunner,
  ): Promise<void> {
    if (!authorized()) return this.finish(run, 'cancelled');
    this.setStatus(run, 'checking');
    const dsError = await this.prepareDataset(run, resolver);
    if (!authorized()) return this.finish(run, 'cancelled');
    if (dsError) return this.finish(run, 'failed', { error: dsError });

    const resumePath = await this.stageCheckpoint(run);
    if (!authorized()) return this.finish(run, 'cancelled');
    let saving = Promise.resolve();
    let errorEvent: { code: string; message: string } | undefined;
    let unsupportedReason: string | undefined;
    let adapterCandidate: string | undefined;
    const onEvent = (ev: ForgeWorkerEvent): void => {
      if (active.cancelRequested || run.status === 'cancelling' || (ev.event !== 'step' && !authorized())) {
        if (ev.event === 'step') run.ignoredAfterCancel++;
        return;
      }
      switch (ev.event) {
        case 'step': {
          run.telemetry.push({
            runId: run.runId,
            step: ev.step,
            loss: ev.loss,
            ...(ev.learningRate !== undefined ? { learningRate: ev.learningRate } : {}),
            tokensPerSec: ev.tokensPerSec,
            memoryMb: ev.memoryMb,
            timestamp: new Date().toISOString(),
          });
          if (run.telemetry.length > this.telemetryCap) {
            const drop = run.telemetry.length - this.telemetryCap;
            run.telemetry.splice(0, drop);
            run.telemetryDropped += drop;
          }
          run.evidence.steps++;
          run.evidence.lastStep = ev.step;
          run.updatedAt = new Date().toISOString();
          this.schedulePersist();
          this.notify('run', run);
          return;
        }
        case 'checkpoint': {
          const p = containedPath(run.outputDir, ev.path);
          if (!p) {
            run.rejectedEvents++;
            return;
          }
          run.evidence.checkpoints++;
          if (!custom && run.backend !== 'mlx-lora' && ev.step > 0 &&
              p === join(run.outputDir, 'checkpoints', 'checkpoint-' + ev.step)) {
            // Sealing is ordered and non-blocking. Keep the last complete checkpoint if
            // a later save was interrupted, rotated away or lacks optimizer state.
            saving = saving.then(async () => {
              const files = ['adapter_model.safetensors', 'adapter_config.json', 'trainer_state.json',
                'optimizer.pt', 'scheduler.pt', 'rng_state.pth'];
              if (!files.every(file => existsSync(join(p, file)) && lstatSync(join(p, file)).isFile())) return;
              if (JSON.parse(readFileSync(join(p, 'trainer_state.json'), 'utf8')).global_step !== ev.step) return;
              const digest = await computeDirectoryDigest(p);
              if (!authorized()) return;
              run.checkpoint = { step: ev.step, digest };
              run.checkpointPath = p;
              this.persistNow();
            }).catch(() => { run.rejectedEvents++; });
          }
          this.pushLifecycle(run, { kind: 'checkpoint', step: ev.step, path: p });
          break;
        }
        case 'reload_ok':
          run.evidence.reloadOk = true;
          run.evidence.reloadSample = ev.sample;
          this.pushLifecycle(run, { kind: 'reload_ok', sample: ev.sample });
          break;
        case 'done': {
          const p = containedPath(run.outputDir, ev.adapterDir);
          if (!p) {
            run.rejectedEvents++;
            return;
          }
          adapterCandidate = p;
          run.evidence.done = true;
          this.pushLifecycle(run, { kind: 'done', path: p });
          break;
        }
        case 'error':
          errorEvent = { code: ev.code, message: ev.message };
          this.pushLifecycle(run, { kind: 'error', code: ev.code, message: ev.message });
          break;
        case 'unsupported':
          unsupportedReason = ev.reason;
          this.pushLifecycle(run, { kind: 'unsupported', message: ev.reason });
          break;
        case 'log':
          return;
        default:
          run.rejectedEvents++;
          return;
      }
      run.updatedAt = new Date().toISOString();
      this.persistNow();
      this.notify('run', run);
    };

    let exit: { code: number | null; signal: NodeJS.Signals | null; spawnError?: string };
    let stderrText = '';
    mkdirSync(run.outputDir, { recursive: true, mode: 0o700 });

    if (custom) {
      this.setStatus(run, 'running');
      run.workerTerminated = false;
      try {
        if (!authorized()) return this.finish(run, 'cancelled');
        await custom({
          runId: run.runId,
          runDir: run.runDir,
          outputDir: run.outputDir,
          signal: active.abort.signal,
          emit: (e) =>
            onEvent({ event: 'step', step: e.step, loss: e.loss, tokensPerSec: e.tokensPerSec, memoryMb: e.memoryMb, ...(e.learningRate !== undefined ? { learningRate: e.learningRate } : {}) }),
          emitLine: (line) => {
            const parsed = parseForgeWorkerEvent(line);
            if (parsed.ok) onEvent(parsed.event);
            else run.rejectedEvents++;
          },
        });
        exit = { code: 0, signal: null };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        stderrText = boundedRedacted(msg, 2000) ?? '';
        exit = { code: 1, signal: null };
      }
      run.workerTerminated = true;
    } else {
      const pre = this.preflight(run);
      if (!pre.ok) return this.finish(run, 'unsupported', { unsupportedReason: pre.reason });
      if (!authorized()) return this.finish(run, 'cancelled');

      const inv = await this.runInventory(run, active, pre.uvPath, run.runDir);
      if (inv.kind === 'cancelled') return this.finish(run, 'cancelled');
      if (inv.kind === 'unsupported') return this.finish(run, 'unsupported', { unsupportedReason: inv.reason });
      if (inv.kind === 'failed') return this.finish(run, 'failed', { error: inv.reason });
      if (!authorized()) return this.finish(run, 'cancelled');

      const hp = run.hyperparams;
      // GRPO `formal-invariant` rows are scored by the Panel's FormalInvariantVerifier over a
      // per-run loopback bridge that only accepts this run's specs and closes with the run.
      let formalBridge: ForgeGrpoFormalBridge | undefined;
      if (hp.method === 'GRPO') {
        let formalSpecs: string[] = [];
        try {
          formalSpecs = collectFormalInvariantSpecs(readFileSync(join(run.runDir, 'train.jsonl'), 'utf8'));
        } catch (err) {
          return this.finish(run, 'failed', { error: `Staged GRPO dataset could not be read: ${err instanceof Error ? err.message : String(err)}` });
        }
        if (formalSpecs.length > 0) {
          if (!this.grpoFormalScorer) {
            return this.finish(run, 'unsupported', {
              unsupportedReason:
                'GRPO rows use the formal-invariant verifier, but no formal reward scorer is configured for this supervisor (the Panel wires the FormalInvariantVerifier).',
            });
          }
          try {
            formalBridge = await startGrpoFormalRewardBridge(this.grpoFormalScorer, { allowedSpecs: formalSpecs });
          } catch (err) {
            return this.finish(run, 'unsupported', { unsupportedReason: `The formal reward bridge could not start: ${err instanceof Error ? err.message : String(err)}` });
          }
          run.formalBridge = { specs: formalSpecs.length, calls: 0, passed: 0 };
        }
      }
      const configPath = join(run.runDir, 'config.json');
      const config = {
        schema: 'agent-os-forge-train/1',
        run_id: run.runId,
        backend: run.backend,
        base_model: run.baseModel,
        ...(resumePath ? { resume_from_checkpoint: resumePath, resume_step: run.resumedAtStep } : {}),
        dataset_train_path: join(run.runDir, 'train.jsonl'),
        output_dir: run.outputDir,
        method: hp.method,
        lora: {
          rank: hp.rank,
          alpha: hp.alpha,
          dropout: hp.dropout,
          target_modules: hp.targetModules,
          freeze_routed_experts: hp.freezeRoutedExperts,
        },
        learning_rate: hp.learningRate,
        epochs: hp.epochs,
        max_steps: hp.maxSteps,
        save_steps: hp.saveSteps,
        seed: hp.seed,
        batch_size: hp.batchSize,
        gradient_accumulation_steps: hp.gradientAccumulationSteps,
        max_seq_length: hp.maxSeqLength,
        warmup_steps: hp.warmupSteps,
        ...(hp.method === 'GRPO'
          ? {
              num_generations: hp.numGenerations ?? FORGE_GRPO_DEFAULT_NUM_GENERATIONS,
              grpo_zero_signal_patience: FORGE_GRPO_ZERO_SIGNAL_PATIENCE,
              verifier_policy: {
                ...resolveGrpoVerifierPolicy(this.grpoVerifierPolicy),
                ...(formalBridge ? { formal_bridge: { url: formalBridge.url, token: formalBridge.token, timeout_s: 180 } } : {}),
              },
            }
          : {}),
        parent_pid: process.pid,
      };
      try {
        writeFileSync(configPath, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
        this.setStatus(run, 'running');
        if (!authorized()) return this.finish(run, 'cancelled');
        const res = await this.launchAndCollect(run, active, pre.uvPath, 'train', ['--config', configPath], run.runDir, onEvent);
        exit = res.exit;
        stderrText = res.stderr.text();
      } finally {
        if (formalBridge) {
          const st = formalBridge.stats();
          run.formalBridge = { specs: run.formalBridge?.specs ?? 0, calls: st.calls, passed: st.passed };
          await formalBridge.close();
        }
      }
    }

    await saving;
    // ----- classify the outcome -----
    if (!authorized()) return this.finish(run, 'cancelled');
    if (exit.spawnError) return this.finish(run, 'failed', { error: `Worker could not be started: ${exit.spawnError}` });
    if (errorEvent?.code === 'memory_exhausted') {
      return this.finish(run, 'memory_exhausted', { error: `Out of memory: ${errorEvent.message}` });
    }
    if (unsupportedReason) return this.finish(run, 'unsupported', { unsupportedReason });
    const tailLines = stderrText.split('\n').slice(-12).join('\n');
    if (exit.code !== 0 || errorEvent) {
      const text = `${errorEvent?.message ?? ''}\n${stderrText}`;
      if (isOutOfMemoryText(text)) {
        return this.finish(run, 'memory_exhausted', { error: `Out of memory: ${(errorEvent?.message || tailLines).slice(0, 2000)}` });
      }
      if (!run.cancelRequestedAt && (exit.signal === 'SIGKILL' || exit.code === 137)) {
        return this.finish(run, 'memory_exhausted', {
          error: 'Worker was killed by SIGKILL without a cancel request (most likely the operating system out-of-memory killer).',
        });
      }
      const head = errorEvent ? `${errorEvent.code}: ${errorEvent.message}` : `Worker exited with ${exit.code ?? exit.signal}.`;
      if (errorEvent?.code) run.failureCode = errorEvent.code;
      return this.finish(run, 'failed', { error: tailLines && !errorEvent ? `${head}\n${tailLines}` : head });
    }
    const missing: string[] = [];
    if (run.evidence.steps < 1) missing.push('step');
    if (run.evidence.checkpoints < 1) missing.push('checkpoint');
    if (!run.evidence.reloadOk) missing.push('reload_ok');
    if (!run.evidence.done || !adapterCandidate) missing.push('done');
    if (missing.length) {
      return this.finish(run, 'failed', { error: `incomplete training evidence (missing: ${missing.join(', ')})` });
    }
    try {
      const digest = await computeDirectoryDigest(adapterCandidate!);
      if (!authorized()) return this.finish(run, 'cancelled');
      run.artifactDigest = digest;
      run.adapterDir = adapterCandidate;
    } catch (err) {
      return this.finish(run, 'failed', { error: `incomplete training evidence (adapter unreadable: ${err instanceof Error ? err.message : String(err)})` });
    }
    return this.finish(run, 'completed');
  }

  private async executeMerge(job: ForgeMergeJob, run: ForgeTrainRun, active: ActiveJob, llamaCppDir?: string): Promise<void> {
    this.setStatus(job, 'checking');
    try {
      const digest = await computeDirectoryDigest(run.adapterDir!);
      if (digest !== job.adapterDigest) {
        return this.finish(job, 'failed', { error: 'Adapter directory changed after training (artifact digest mismatch); refusing to merge.' });
      }
    } catch (err) {
      return this.finish(job, 'failed', { error: `Adapter unreadable: ${err instanceof Error ? err.message : String(err)}` });
    }
    const pre = this.preflight(job);
    if (!pre.ok) return this.finish(job, 'unsupported', { unsupportedReason: pre.reason });
    if (active.cancelRequested) return this.finish(job, 'cancelled');
    mkdirSync(job.outputDir, { recursive: true, mode: 0o700 });
    const inv = await this.runInventory(job, active, pre.uvPath, job.outputDir);
    if (inv.kind === 'cancelled') return this.finish(job, 'cancelled');
    if (inv.kind === 'unsupported') return this.finish(job, 'unsupported', { unsupportedReason: inv.reason });
    if (inv.kind === 'failed') return this.finish(job, 'failed', { error: inv.reason });
    if (active.cancelRequested) return this.finish(job, 'cancelled');

    const configPath = join(job.outputDir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          schema: 'agent-os-forge-merge/1',
          job_id: job.jobId,
          backend: job.backend,
          base_model: job.baseModel,
          adapter_dir: run.adapterDir,
          output_dir: job.outputDir,
          quant: job.quant ?? null,
          llama_cpp_dir: llamaCppDir && isAbsolute(llamaCppDir) ? llamaCppDir : null,
          parent_pid: process.pid,
        },
        null,
        2,
      ),
      { encoding: 'utf8', mode: 0o600 },
    );
    let errorEvent: { code: string; message: string } | undefined;
    let unsupportedReason: string | undefined;
    let merged: string | undefined;
    let quantized: { path: string; format: string } | undefined;
    this.setStatus(job, 'running');
    const { exit, stderr } = await this.launchAndCollect(job, active, pre.uvPath, 'merge', ['--config', configPath], job.outputDir, (ev) => {
      if (active.cancelRequested) return;
      switch (ev.event) {
        case 'merged': {
          const p = containedPath(job.outputDir, ev.path);
          if (!p) {
            job.rejectedEvents++;
            return;
          }
          merged = p;
          this.pushLifecycle(job, { kind: 'merged', path: p });
          break;
        }
        case 'quantized': {
          const p = containedPath(job.outputDir, ev.path);
          if (!p) {
            job.rejectedEvents++;
            return;
          }
          quantized = { path: p, format: ev.format };
          this.pushLifecycle(job, { kind: 'quantized', path: p, format: ev.format });
          break;
        }
        case 'error':
          errorEvent = { code: ev.code, message: ev.message };
          this.pushLifecycle(job, { kind: 'error', code: ev.code, message: ev.message });
          break;
        case 'unsupported':
          unsupportedReason = ev.reason;
          this.pushLifecycle(job, { kind: 'unsupported', message: ev.reason });
          break;
        case 'log':
          return;
        default:
          job.rejectedEvents++;
          return;
      }
      job.updatedAt = new Date().toISOString();
      this.persistNow();
      this.notify('merge', job);
    });
    if (active.cancelRequested) return this.finish(job, 'cancelled');
    if (merged) {
      try {
        job.mergedArtifactDigest = await computeDirectoryDigest(merged);
        job.mergedPath = merged;
      } catch (err) {
        return this.finish(job, 'failed', { error: `Merged model unreadable: ${err instanceof Error ? err.message : String(err)}` });
      }
    }
    if (errorEvent?.code === 'memory_exhausted') return this.finish(job, 'memory_exhausted', { error: `Out of memory: ${errorEvent.message}` });
    if (unsupportedReason) return this.finish(job, 'unsupported', { unsupportedReason });
    const stderrText = stderr.text();
    if (exit.spawnError) return this.finish(job, 'failed', { error: `Worker could not be started: ${exit.spawnError}` });
    if (exit.code !== 0 || errorEvent) {
      if (isOutOfMemoryText(`${errorEvent?.message ?? ''}\n${stderrText}`)) {
        return this.finish(job, 'memory_exhausted', { error: 'Out of memory while merging or quantizing.' });
      }
      const tail = stderrText.split('\n').slice(-12).join('\n');
      return this.finish(job, 'failed', { error: errorEvent ? `${errorEvent.code}: ${errorEvent.message}` : `Worker exited with ${exit.code ?? exit.signal}.\n${tail}` });
    }
    if (!merged) return this.finish(job, 'failed', { error: 'incomplete merge evidence (missing: merged)' });
    if (job.quant) {
      if (!quantized) return this.finish(job, 'failed', { error: 'incomplete merge evidence (missing: quantized)' });
      try {
        const st = lstatSync(quantized.path);
        job.quantizedArtifactDigest = st.isDirectory() ? await computeDirectoryDigest(quantized.path) : await computeFileDigest(quantized.path);
        job.quantizedPath = quantized.path;
        job.quantizedFormat = quantized.format;
      } catch (err) {
        return this.finish(job, 'failed', { error: `Quantized artifact unreadable: ${err instanceof Error ? err.message : String(err)}` });
      }
    }
    return this.finish(job, 'completed');
  }

  // ----- internals: persistence ---------------------------------------------------------------

  private schedulePersist(): void {
    if (!this.stateFile || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistNow();
    }, 1000);
    this.persistTimer.unref?.();
  }

  private persistNow(): void {
    if (!this.stateFile) return;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    try {
      mkdirSync(resolve(this.stateFile, '..'), { recursive: true, mode: 0o700 });
      const body = JSON.stringify({ version: 1, runs: [...this.runs.values()], mergeJobs: [...this.mergeJobs.values()] });
      const tmp = `${this.stateFile}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this.stateFile);
    } catch (err) {
      this.warn(`[forge] could not persist training runs: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private load(): void {
    const file = this.stateFile!;
    if (!existsSync(file)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      parsed = undefined;
    }
    const obj = parsed as { version?: unknown; runs?: unknown; mergeJobs?: unknown } | undefined;
    const ok =
      !!obj &&
      typeof obj === 'object' &&
      obj.version === 1 &&
      Array.isArray(obj.runs) &&
      Array.isArray(obj.mergeJobs) &&
      obj.runs.every(validRun) &&
      obj.mergeJobs.every(validMergeJob);
    if (!ok) {
      const quarantine = `${file}.corrupt-${Date.now()}`;
      try {
        renameSync(file, quarantine);
      } catch {
        // leave as is
      }
      this.warn(`[forge] training run state at ${file} is invalid; quarantined to ${quarantine} and starting empty.`);
      return;
    }
    const now = new Date().toISOString();
    const restore = (rec: ForgeTrainRun | ForgeMergeJob): void => {
      if (FORGE_TERMINAL_RUN_STATUSES.has(rec.status)) return;
      const alive = rec.pid !== undefined && !rec.workerTerminated && isProcessGroupAlive(rec.pid);
      rec.status = 'interrupted';
      rec.workerTerminated = !alive;
      rec.error = alive
        ? `The supervisor restarted while this job was active; the detached worker (pid ${rec.pid}) is still running and will stop when it notices the supervisor is gone.`
        : 'The supervisor restarted while this job was active; the job was interrupted.';
      rec.finishedAt = now;
      rec.updatedAt = now;
    };
    for (const r of obj!.runs as ForgeTrainRun[]) {
      restore(r);
      this.runs.set(r.runId, r);
    }
    for (const j of obj!.mergeJobs as ForgeMergeJob[]) {
      restore(j);
      this.mergeJobs.set(j.jobId, j);
    }
    this.persistNow();
  }
}
