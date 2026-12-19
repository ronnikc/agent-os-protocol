// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Model Tuner, Dependency License Gate & Local `uv` Training Worker Supervisor
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * - Enforces Apache-2.0/MIT/BSD/ISC/PSF-2.0 dependency allowlist (rejects AGPL-3.0, GPL-3.0,
 *   and unapproved LGPL-3.0 packages such as `unsloth-zoo`).
 * - Verifies local training grant bound to `(workspaceDir, datasetId, manifestDigest)`.
 * - Refuses unsupported backends cleanly (`FORGE_UNSUPPORTED_BACKEND`) with zero silent cloud fallback.
 * - Supports MoE-safe expert freezing presets, streaming telemetry, idempotent cancellation,
 *   and explicit `memory_exhausted` error status.
 */

import { randomUUID } from 'node:crypto';
import {
  computeSafeModelMemoryPlan,
  type HardwareProfile,
  type QuantizationFormat,
  type SafeModelMemoryPlan,
  type TrainingBackend,
} from '@agent-os/providers';
import { ForgeError, type ForgePermissionStore } from './permissions-and-lineage.js';

export const FORGE_DISALLOWED_DEPENDENCY_LICENSE_CODE = 'FORGE_DISALLOWED_DEPENDENCY_LICENSE' as const;
export const FORGE_UNSUPPORTED_BACKEND_CODE = 'FORGE_UNSUPPORTED_BACKEND' as const;
export const FORGE_TRAINING_GRANT_REQUIRED_CODE = 'FORGE_TRAINING_GRANT_REQUIRED' as const;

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
}

export interface DependencyLicenseCheckResult {
  ok: boolean;
  code?: typeof FORGE_DISALLOWED_DEPENDENCY_LICENSE_CODE;
  disallowed: DependencyLicenseEntry[];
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
  method: 'LoRA' | 'QLoRA' | 'DPO' | 'ORPO' | 'GRPO';
  rank: number;
  alpha: number;
  dropout: number;
  learningRate: number;
  epochs: number;
  targetModules: readonly string[];
  freezeRoutedExperts: boolean;
}

export interface ForgeTelemetryEvent {
  runId: string;
  step: number;
  loss: number;
  tokensPerSec: number;
  memoryMb: number;
  timestamp: string;
}

export type ForgeTrainRunStatus =
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'memory_exhausted'
  | 'failed';

export interface ForgeTrainRun {
  runId: string;
  workspaceDir: string;
  datasetId: string;
  manifestDigest: string;
  baseModel: string;
  backend: Exclude<TrainingBackend, 'notebook-only'>;
  hyperparams: TrainingHyperparams;
  status: ForgeTrainRunStatus;
  workerTerminated: boolean;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  artifactDigest?: string;
  telemetry: ForgeTelemetryEvent[];
}

export type ForgeWorkerRunner = (ctx: {
  runId: string;
  signal: AbortSignal;
  emit: (event: Omit<ForgeTelemetryEvent, 'runId' | 'timestamp'>) => void;
}) => Promise<{ artifactDigest?: string }>;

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

/**
 * Validates resolved Python training environment licenses against the Apache-2.0/MIT/BSD allowlist.
 * Rejects AGPL-3.0, GPL-3.0, and unapproved LGPL-3.0 packages (including `unsloth-zoo`).
 */
export function verifyResolvedDependencyLicenses(
  inventory: readonly DependencyLicenseEntry[],
): DependencyLicenseCheckResult {
  const disallowed: DependencyLicenseEntry[] = [];
  for (const dep of inventory) {
    if (!ALLOWED_TRAINING_LICENSES.has(dep.license)) {
      disallowed.push(dep);
    }
  }
  if (disallowed.length > 0) {
    const names = disallowed.map((d) => `${d.name}@${d.version} (${d.license})`).join(', ');
    return {
      ok: false,
      code: FORGE_DISALLOWED_DEPENDENCY_LICENSE_CODE,
      disallowed,
      reason: `Disallowed training dependency license(s): ${names}.`,
    };
  }
  return { ok: true, disallowed: [] };
}

/**
 * Computes a memory-checked merge + quantization plan against the profiled local budget.
 */
export function planAdapterMergeAndQuantize(
  profile: HardwareProfile,
  paramsBillions: number,
  quant: QuantizationFormat,
  contextTokens: number,
): SafeModelMemoryPlan & { quant: QuantizationFormat; mergeFormat: 'gguf' | 'mlx' } {
  const plan = computeSafeModelMemoryPlan(profile, paramsBillions, quant, contextTokens);
  return {
    ...plan,
    quant,
    mergeFormat: profile.hardwareClass === 'apple-silicon-mlx' ? 'mlx' : 'gguf',
  };
}

/**
 * Supervises local GPU training runs with strict grant verification, dependency license gating,
 * explicit unsupported-backend refusal (zero silent cloud fallback), streaming telemetry,
 * and idempotent cancellation.
 */
export class ForgeTrainingSupervisor {
  private readonly runs = new Map<string, ForgeTrainRun>();
  private readonly controllers = new Map<string, AbortController>();

  startRun(params: {
    workspaceDir: string;
    datasetId: string;
    manifestDigest: string;
    baseModel: string;
    backend: Exclude<TrainingBackend, 'notebook-only'>;
    hyperparams: TrainingHyperparams;
    hardwareProfile: HardwareProfile;
    dependencyInventory: readonly DependencyLicenseEntry[];
    permissionStore: ForgePermissionStore;
    grantId?: string;
    runner?: ForgeWorkerRunner;
  }): ForgeTrainRun {
    // 1. Verify active local-training grant tied to workspace, dataset & manifest digest
    const grantCheck = params.permissionStore.checkGrant({
      grantId: params.grantId,
      workspaceDir: params.workspaceDir,
      purpose: 'local-training',
      datasetId: params.datasetId,
      manifestDigest: params.manifestDigest,
    });
    if (!grantCheck.allowed) {
      throw new ForgeError(
        FORGE_TRAINING_GRANT_REQUIRED_CODE,
        grantCheck.reason ?? 'Valid local-training grant required.',
        403,
      );
    }

    // 2. Verify dependency license allowlist
    const licenseCheck = verifyResolvedDependencyLicenses(params.dependencyInventory);
    if (!licenseCheck.ok) {
      throw new ForgeError(
        FORGE_DISALLOWED_DEPENDENCY_LICENSE_CODE,
        licenseCheck.reason ?? 'Disallowed training dependency license.',
        403,
      );
    }

    // 3. Verify hardware backend support — never silently switch to cloud compute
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

    const runId = `ftr_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const controller = new AbortController();
    const run: ForgeTrainRun = {
      runId,
      workspaceDir: params.workspaceDir,
      datasetId: params.datasetId,
      manifestDigest: params.manifestDigest,
      baseModel: params.baseModel,
      backend: params.backend,
      hyperparams: params.hyperparams,
      status: 'running',
      workerTerminated: false,
      startedAt: new Date().toISOString(),
      telemetry: [],
    };
    this.runs.set(runId, run);
    this.controllers.set(runId, controller);

    const emit = (ev: Omit<ForgeTelemetryEvent, 'runId' | 'timestamp'>): void => {
      run.telemetry.push({
        runId,
        ...ev,
        timestamp: new Date().toISOString(),
      });
    };

    const runner: ForgeWorkerRunner =
      params.runner ??
      (async ({ signal }) => {
        if (signal.aborted) return {};
        throw new Error(
          `No local uv training worker binary attached for backend '${params.backend}'. Install the optional uv environment or export a notebook.`,
        );
      });

    void runner({ runId, signal: controller.signal, emit })
      .then((res) => {
        if (run.status === 'cancelled') {
          run.workerTerminated = true;
          return;
        }
        run.status = 'completed';
        run.workerTerminated = true;
        run.finishedAt = new Date().toISOString();
        if (res.artifactDigest) run.artifactDigest = res.artifactDigest;
      })
      .catch((err: unknown) => {
        if (run.status === 'cancelled' || controller.signal.aborted) {
          run.status = 'cancelled';
          run.workerTerminated = true;
          run.finishedAt = run.finishedAt ?? new Date().toISOString();
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        run.status = /out of memory|oom|memory_exhausted/i.test(msg) ? 'memory_exhausted' : 'failed';
        run.workerTerminated = true;
        run.error = msg;
        run.finishedAt = new Date().toISOString();
      });

    return run;
  }

  /** Idempotently cancels a training run and signals worker termination. */
  cancelRun(runId: string): ForgeTrainRun | null {
    const run = this.runs.get(runId);
    if (!run) return null;
    if (run.status === 'running') {
      run.status = 'cancelled';
      run.finishedAt = new Date().toISOString();
      this.controllers.get(runId)?.abort();
    }
    run.workerTerminated = true;
    return run;
  }

  getRun(runId: string): ForgeTrainRun | undefined {
    return this.runs.get(runId);
  }

  listRuns(workspaceDir?: string): ForgeTrainRun[] {
    const all = [...this.runs.values()];
    return workspaceDir ? all.filter((r) => r.workspaceDir === workspaceDir) : all;
  }
}
