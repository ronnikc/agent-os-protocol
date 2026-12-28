// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 52 (Sprint 52.0.2 / P18) — Per-Tuple Qualified GPU Training Recipe Ledger
 * (`multi_turn_grpo`, `qlora`, `moe`, plus local `cpu_sft_classifier`).
 *
 * Strictly enforces:
 * - Separate qualification per exact `(device, os, driver, runtime, modelId, memoryGb,
 *   memoryTopology, backend, recipe, dependencyLockDigest)` tuple.
 * - Zero cross-device, cross-OS, cross-driver, or cross-recipe extrapolation (reusing
 *   `assertNoCrossDeviceExtrapolation` from `hardware-matrix.ts`).
 * - Physical GPU rows (AMD Radeon 8060S with 64 GB unified RAM counted once, NVIDIA CUDA,
 *   Apple MLX) remain honestly `'unverified'` until real physical hardware runs execute and
 *   record verified step, checkpoint-reload, and OOM-recovery evidence.
 */

import { cpus, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { ForgeError } from './forge-errors.js';
import { canonicalJson, sha256Hex } from './forge-paths.js';
import {
  FORGE_CROSS_DEVICE_EXTRAPOLATION_CODE,
  assertNoCrossDeviceExtrapolation,
  type HardwareMatrixRow,
  type HardwareQualificationStatus,
} from './hardware-matrix.js';
import { CPU_MODEL_DIGEST, CPU_MODEL_ID, cpuAdapterDigest, fitProjectCpuSft, type CpuSftAdapter } from './project-cpu-sft.js';
import type { ProjectForgeCompiledRow } from './project-dataset-compiler.js';

export type GpuTrainingRecipeKind = 'multi_turn_grpo' | 'qlora' | 'moe' | 'cpu_sft_classifier';
export type MemoryTopologyKind = 'unified_shared_counted_once' | 'discrete_vram' | 'system_ram';
export type RecipeEvidenceClass = 'OWNER-HARDWARE' | 'NATIVE-CANDIDATE' | 'CI-FIXTURE';

export interface GpuRecipeTuple {
  device: string;
  os: string;
  driver: string;
  runtime: string;
  modelId: string;
  memoryGb: number;
  memoryTopology: MemoryTopologyKind;
  backend: string;
  recipe: GpuTrainingRecipeKind;
}

export interface GpuRecipeQualificationRecord extends GpuRecipeTuple {
  recordId: string;
  status: HardwareQualificationStatus;
  evidenceClass: RecipeEvidenceClass;
  ownerHardwarePending: boolean;
  measuredSteps: number;
  checkpointReloadOk: boolean;
  oomRecoveryOk: boolean;
  dependencyLockDigest: string | null;
  measuredWallTimeMs: number | null;
  peakMemoryGb: number | null;
  measuredAt: string | null;
  notes: string;
}

export function gpuRecipeTupleKey(t: GpuRecipeTuple): string {
  return JSON.stringify([t.device, t.os, t.driver, t.runtime, t.modelId,
    t.memoryGb, t.memoryTopology, t.backend, t.recipe]);
}

function validateMeasurement(r: GpuRecipeQualificationRecord): void {
  const cpu = r.recipe === 'cpu_sft_classifier';
  const fixture = r.evidenceClass === 'CI-FIXTURE';
  if (![r.device, r.os, r.driver, r.runtime, r.modelId, r.backend].every(s => typeof s === 'string' && !!s.trim())
    || !['cpu_sft_classifier', 'moe', 'qlora', 'multi_turn_grpo'].includes(r.recipe)
    || !['system_ram', 'discrete_vram', 'unified_shared_counted_once'].includes(r.memoryTopology)
    || !(Number.isFinite(r.memoryGb) && r.memoryGb > 0)
    || r.measuredWallTimeMs === null || !Number.isFinite(r.measuredWallTimeMs) || r.measuredWallTimeMs <= 0
    || r.peakMemoryGb === null || !Number.isFinite(r.peakMemoryGb) || r.peakMemoryGb <= 0 || r.peakMemoryGb > r.memoryGb
    || !r.measuredAt || !Number.isFinite(Date.parse(r.measuredAt))
    || !Number.isSafeInteger(r.measuredSteps) || r.measuredSteps < 1 || r.checkpointReloadOk !== true
    || !/^(?!0+$)[a-f0-9]{64}$/i.test(r.dependencyLockDigest ?? '')
    || (!fixture && r.evidenceClass !== (cpu ? 'NATIVE-CANDIDATE' : 'OWNER-HARDWARE'))
    || (!cpu && r.oomRecoveryOk !== true)
    || (cpu && (r.backend !== 'cpu_sft' || r.modelId !== CPU_MODEL_ID || r.memoryTopology !== 'system_ram'))) {
    throw new ForgeError(FORGE_CROSS_DEVICE_EXTRAPOLATION_CODE, 'Missing or inconsistent recipe evidence.', 409);
  }
}

function toHardwareMatrixRow(r: GpuRecipeQualificationRecord): HardwareMatrixRow {
  return {
    device: `${r.device}|${r.modelId}|${r.memoryGb}gb|${r.memoryTopology}`,
    os: r.os,
    driver: `${r.driver}|${r.runtime}`,
    backend: r.backend,
    recipe: r.recipe,
    status: r.status,
    measuredSteps: r.measuredSteps,
    checkpointReloadOk: r.checkpointReloadOk,
    oomRecoveryOk: r.oomRecoveryOk,
    dependencyLockDigest: r.dependencyLockDigest,
    reason: r.notes,
  };
}

function buildDefaultUnverifiedCatalog(): GpuRecipeQualificationRecord[] {
  const recipes: GpuTrainingRecipeKind[] = ['multi_turn_grpo', 'qlora', 'moe'];
  const templates: Array<Omit<GpuRecipeTuple, 'recipe'> & { idPrefix: string; notes: string }> = [
    {
      idPrefix: 'radeon-8060s-win11',
      device: 'AMD Radeon 8060S (Ryzen AI Max+ 392)',
      os: 'windows-11-x64',
      driver: 'rocm-7.14.0-hip',
      runtime: 'pytorch-2.11.0+rocm7.14.0',
      modelId: 'qwen2.5-coder-7b-instruct',
      memoryGb: 64,
      memoryTopology: 'unified_shared_counted_once',
      backend: 'rocm-peft',
      notes: 'Pending physical owner hardware qualification (O6). 64 GB unified memory counted once; local inference never qualifies training.',
    },
    {
      idPrefix: 'nvidia-cuda-linux',
      device: 'NVIDIA CUDA GPU (24 GB VRAM)',
      os: 'linux-x64',
      driver: 'cuda-12.4',
      runtime: 'unsloth-pytorch-2.5',
      modelId: 'qwen2.5-coder-7b-instruct',
      memoryGb: 24,
      memoryTopology: 'discrete_vram',
      backend: 'unsloth-cuda',
      notes: 'Pending real NVIDIA CUDA hardware qualification run; zero cross-device extrapolation permitted.',
    },
    {
      idPrefix: 'apple-mlx-arm64',
      device: 'Apple Silicon Unified Memory (36 GB)',
      os: 'macos-arm64',
      driver: 'metal-3',
      runtime: 'mlx-lm',
      modelId: 'qwen2.5-coder-7b-instruct',
      memoryGb: 36,
      memoryTopology: 'unified_shared_counted_once',
      backend: 'mlx-lora',
      notes: 'Pending real Apple Silicon MLX hardware qualification run; unified memory counted once.',
    },
  ];

  const out: GpuRecipeQualificationRecord[] = [];
  for (const tpl of templates) {
    for (const recipe of recipes) {
      out.push({
        recordId: `${tpl.idPrefix}:${recipe}`,
        device: tpl.device,
        os: tpl.os,
        driver: tpl.driver,
        runtime: tpl.runtime,
        modelId: tpl.modelId,
        memoryGb: tpl.memoryGb,
        memoryTopology: tpl.memoryTopology,
        backend: tpl.backend,
        recipe,
        status: 'unverified',
        evidenceClass: 'OWNER-HARDWARE',
        ownerHardwarePending: true,
        measuredSteps: 0,
        checkpointReloadOk: false,
        oomRecoveryOk: false,
        dependencyLockDigest: null,
        measuredWallTimeMs: null,
        peakMemoryGb: null,
        measuredAt: null,
        notes: tpl.notes,
      });
    }
  }
  return out;
}

export class GpuRecipeQualificationLedger {
  private readonly records = new Map<string, GpuRecipeQualificationRecord>();

  constructor(initialRecords?: readonly GpuRecipeQualificationRecord[]) {
    const seed = initialRecords ?? buildDefaultUnverifiedCatalog();
    for (const r of seed) {
      if (r.status === 'measured') {
        validateMeasurement(r);
        if (r.evidenceClass === 'CI-FIXTURE') throw new ForgeError(FORGE_CROSS_DEVICE_EXTRAPOLATION_CODE, 'Fixture cannot qualify hardware.', 409);
      }
      this.records.set(r.recordId, structuredClone(r));
    }
  }

  public listRecords(): GpuRecipeQualificationRecord[] {
    return [...this.records.values()].map((r) => structuredClone(r));
  }

  public getRecord(recordId: string): GpuRecipeQualificationRecord | null {
    const r = this.records.get(recordId);
    return r ? structuredClone(r) : null;
  }

  /**
   * Records a real measured qualification for one exact 9-field tuple.
   * Rejects incomplete evidence (0 steps, failed reload, failed OOM recovery, invalid lock digest).
   */
  public recordMeasuredQualification(input: {
    recordId?: string;
    tuple: GpuRecipeTuple;
    evidenceClass: RecipeEvidenceClass;
    measuredSteps: number;
    checkpointReloadOk: boolean;
    oomRecoveryOk: boolean;
    dependencyLockDigest: string;
    measuredWallTimeMs: number;
    peakMemoryGb: number | null;
    notes: string;
  }): GpuRecipeQualificationRecord {
    const rec: GpuRecipeQualificationRecord = {
      ...structuredClone(input.tuple),
      recordId: input.recordId?.trim() || `qrec_${sha256Hex(gpuRecipeTupleKey(input.tuple) + input.dependencyLockDigest).slice(0, 14)}`,
      status: input.evidenceClass === 'CI-FIXTURE' ? 'unverified' : 'measured',
      evidenceClass: input.evidenceClass,
      ownerHardwarePending: input.evidenceClass === 'CI-FIXTURE',
      measuredSteps: input.measuredSteps,
      checkpointReloadOk: input.checkpointReloadOk,
      oomRecoveryOk: input.oomRecoveryOk,
      dependencyLockDigest: input.dependencyLockDigest,
      measuredWallTimeMs: Number(Math.max(0, input.measuredWallTimeMs).toFixed(2)),
      peakMemoryGb: input.peakMemoryGb === null ? null : Number(input.peakMemoryGb.toFixed(3)),
      measuredAt: new Date().toISOString(),
      notes: input.notes,
    };
    validateMeasurement(rec);
    const previous = this.records.get(rec.recordId);
    if (previous && (gpuRecipeTupleKey(previous) !== gpuRecipeTupleKey(rec)
      || previous.evidenceClass !== rec.evidenceClass
      || (previous.dependencyLockDigest && previous.dependencyLockDigest !== rec.dependencyLockDigest))) {
      throw new ForgeError(FORGE_CROSS_DEVICE_EXTRAPOLATION_CODE, 'Recipe identifier belongs to another measurement.', 409);
    }
    this.records.set(rec.recordId, rec);
    return structuredClone(rec);
  }

  /**
   * Verifies that `recordId` actually measured and qualified `targetTuple`.
   * Throws `409 FORGE_CROSS_DEVICE_EXTRAPOLATION` on any mismatch across device, OS,
   * driver, runtime, model, memory, topology, backend, or recipe!
   */
  public assertQualifiedForTarget(recordId: string, targetTuple: GpuRecipeTuple & { dependencyLockDigest: string }): GpuRecipeQualificationRecord {
    const rec = this.records.get(recordId);
    if (!rec) {
      throw new ForgeError(
        FORGE_CROSS_DEVICE_EXTRAPOLATION_CODE,
        `Qualification record "${recordId}" not found.`,
        409,
      );
    }
    validateMeasurement(rec);
    if (rec.status !== 'measured' || rec.evidenceClass === 'CI-FIXTURE' || rec.ownerHardwarePending
      || gpuRecipeTupleKey(rec) !== gpuRecipeTupleKey(targetTuple)
      || rec.dependencyLockDigest !== targetTuple.dependencyLockDigest) {
      throw new ForgeError(FORGE_CROSS_DEVICE_EXTRAPOLATION_CODE, 'Only this exact measured tuple and lock are eligible.', 409);
    }
    if (rec.recipe !== 'cpu_sft_classifier') {
      assertNoCrossDeviceExtrapolation(toHardwareMatrixRow(rec), toHardwareMatrixRow({ ...rec, ...targetTuple }));
    }
    return structuredClone(rec);
  }

  /**
   * Executes a real, deterministic native CPU baseline qualification on the current host using
   * `fitProjectCpuSft` (verifying real fitting, serialization reload, and bounded memory).
   * Explicitly labeled `cpu_sft_classifier` (`NATIVE-CANDIDATE`) — never substitutes for GPU recipes!
   */
  public qualifyNativeCpuBaseline(): GpuRecipeQualificationRecord {
    const t0 = performance.now();
    const makeRow = (id: string, split: 'train' | 'held_out', prompt: string, response: string): ProjectForgeCompiledRow => ({
      row_id: id,
      source_id: id,
      source_revision: 1,
      project_id: 'cpu-qual',
      format: 'sft',
      split,
      group_key: id,
      source_provider_id: null,
      rights_status: 'owned_permitted',
      payload: { prompt, response },
      content_sha256: sha256Hex(canonicalJson({ prompt, response })),
      normalized_sha256: sha256Hex(`${prompt}|${response}`.toLowerCase()),
    });
    const rows: ProjectForgeCompiledRow[] = [
      makeRow('r1', 'train', 'run deterministic lockfile install', 'Execute npm ci against package-lock.json'),
      makeRow('r2', 'train', 'enforce strict csp header', 'Use script-src self with zero inline scripts'),
      makeRow('r3', 'held_out', 'deterministic lockfile install command', 'Execute npm ci against package-lock.json'),
      makeRow('r4', 'held_out', 'strict csp header script policy', 'Use script-src self with zero inline scripts'),
    ];
    const datasetDigest = sha256Hex(canonicalJson(rows));
    const fitted = fitProjectCpuSft(rows, datasetDigest);
    // Real JSON round-trip reload check on fitted adapter digest
    const reloaded = JSON.parse(JSON.stringify(fitted.adapter)) as CpuSftAdapter;
    const reloadOk =
      reloaded.dataset === datasetDigest
      && reloaded.rowIds.length === fitted.adapter.rowIds.length
      && cpuAdapterDigest(reloaded) === cpuAdapterDigest(fitted.adapter);
    if (!fitted.evaluation.safety_passed || fitted.evaluation.held_out_rows < 1
      || fitted.evaluation.held_out_score < fitted.evaluation.baseline_score) {
      throw new ForgeError('EVAL_REGRESSION_BLOCKED', 'CPU qualification failed held-out checks.', 409);
    }
    const wallMs = performance.now() - t0;
    const totalRamGb = Math.round((totalmem() / (1024 ** 3)) * 10) / 10;
    const lockDigest = sha256Hex(canonicalJson({ node: process.version, platform: process.platform, arch: process.arch, model: CPU_MODEL_DIGEST, versions: process.versions, fit: sha256Hex(fitProjectCpuSft.toString()) }));

    return this.recordMeasuredQualification({
      recordId: `host-cpu-${process.platform}-${process.arch}:cpu_sft_classifier`,
      tuple: {
        device: `${cpus()[0]?.model ?? 'Host CPU'} (${cpus().length} cores, ${process.arch})`,
        os: `${process.platform}-${process.arch}`,
        driver: 'none-cpu-only',
        runtime: `node-${process.version}`,
        modelId: CPU_MODEL_ID,
        memoryGb: totalRamGb,
        memoryTopology: 'system_ram',
        backend: 'cpu_sft',
        recipe: 'cpu_sft_classifier',
      },
      evidenceClass: 'NATIVE-CANDIDATE',
      measuredSteps: fitted.evaluation.training_rows * 12,
      checkpointReloadOk: reloadOk,
      oomRecoveryOk: false,
      dependencyLockDigest: lockDigest,
      measuredWallTimeMs: wallMs,
      peakMemoryGb: process.resourceUsage().maxRSS / (1024 ** 2),
      notes: 'CPU classifier only. Process peak RSS, runtime fingerprint and JSON reload measured. GPU and OOM recovery untested.',
    });
  }
}
