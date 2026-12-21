// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hardware Auto-Profiler & Multi-Vendor Local Model Studio Guards
 * (`@agent-os/providers`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * `detectHardwareProfile(input)` is a **pure classifier**: it turns system facts into a
 * deterministic {@link HardwareProfile}. The facts come from the live machine probe in
 * `hardware-probe.ts` (`probeHardware()` / `detectHardwareProfileLive()`) or from injected
 * input for offline cross-platform testing.
 *
 * Classes: AMD Ryzen AI MAX / Strix Halo (Radeon 8060S/8050S, gfx1151, unified memory),
 * discrete AMD (ROCm), NVIDIA (CUDA), Apple Silicon (MLX) and CPU-only.
 *
 * Evidence rules:
 * - `inferenceBackends` only lists a backend when there is evidence for it (`rocm` needs a
 *   detected ROCm runtime, `vulkan` a detected Vulkan driver, `cuda` a working
 *   `nvidia-smi`, `mlx` Apple Silicon). `cpu` is always available.
 * - `trainingSupport.localSupported` requires capable hardware AND runtime evidence. The
 *   Python training environment itself (torch/peft/trl/mlx-lm) is verified later by the
 *   training worker's dependency check (`trainingSupport.pythonEnvironmentCheck`).
 * - Never falls back to cloud compute silently: unsupported hosts get an explicit reason and
 *   an explicit (user-initiated) notebook export path.
 *
 * Memory budgets (all values are MB = MiB = 1024 × 1024 bytes):
 * - AMD unified APU, measured: (VRAM carve-out + GPU-mappable shared memory) minus a safety
 *   headroom of max(2048 MB, 10 %), and never more than physical RAM minus an OS reserve of
 *   max(4096 MB, 10 % of OS-visible RAM). On Linux the shared part is the amdgpu GTT size
 *   (`mem_info_gtt_total`, often ~50 % of RAM by default); on Windows it is the WDDM shared
 *   GPU memory limit (half of OS-visible RAM) next to the registry-measured dedicated size.
 * - AMD unified APU, unmeasured: conservative 50 % of system RAM (`budgetSource: 'estimated'`).
 * - Discrete NVIDIA / AMD: measured dedicated VRAM minus 12 % headroom (clamped 512–2048 MB).
 *   Unmeasured dedicated VRAM yields a 0 MB budget and an explicit reason.
 * - Apple Silicon: a fraction of unified RAM approximating Metal's recommended working set
 *   (75 % at ≥ 32 GB, 66 % below).
 * - CPU-only: system RAM minus max(8 GB, 20 %) OS headroom.
 *
 * Also enforces strict loopback-only `http://` endpoints for local model runtimes.
 */

import { createHash, type Hash } from 'node:crypto';
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import {
  assertLoopbackModelUrl,
  LOCAL_MODEL_LOOPBACK_ONLY_CODE,
  LOCAL_MODEL_MEMORY_EXCEEDED_CODE,
  LocalModelGuardError,
} from './local-model-service-manager.js';

/** Bound peak memory even when weights exceed the Node single-buffer limit. */
export function updateModelFileHash(hash: Hash, path: string): Hash {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(path, 'r');
  try {
    let n: number;
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n));
    return hash;
  } finally {
    closeSync(fd);
  }
}

export function modelFileSha256(path: string): string {
  return updateModelFileHash(createHash('sha256'), path).digest('hex');
}

/** Refusal code for memory plans with invalid inputs (unknown quant, non-finite or ≤ 0 values). */
export const LOCAL_MODEL_PLAN_INVALID_CODE = 'LOCAL_MODEL_PLAN_INVALID' as const;
/** Refusal code when estimated local disk requirement exceeds probed free disk space. */
export const LOCAL_MODEL_DISK_INSUFFICIENT_CODE = 'LOCAL_MODEL_DISK_INSUFFICIENT' as const;

export type ModelArtifactFormat = 'gguf' | 'safetensors' | 'mlx' | 'unknown';

export interface DetectedModelFormat {
  format: ModelArtifactFormat;
  sizeBytes: number;
  reason?: string;
}

const SAFETENSORS_MAX_HEADER_BYTES = 64 * 1024 * 1024;

function directorySizeBytes(dirPath: string): number {
  let total = 0;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) total += directorySizeBytes(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

/** Inspects a local model file or directory for GGUF, safetensors, or MLX format markers. */
export function detectModelArtifactFormat(artifactPath: string): DetectedModelFormat {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(artifactPath);
  } catch (err) {
    return { format: 'unknown', sizeBytes: 0, reason: `Artifact path not readable: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (st.isDirectory()) {
    const sizeBytes = directorySizeBytes(artifactPath);
    let entries: string[];
    try {
      entries = readdirSync(artifactPath);
    } catch (err) {
      return { format: 'unknown', sizeBytes, reason: `Directory not readable: ${err instanceof Error ? err.message : String(err)}` };
    }
    const hasConfig = entries.includes('config.json');
    const hasWeights = entries.some((n) => n.endsWith('.safetensors') || n.endsWith('.npz'));
    if (hasConfig && hasWeights) return { format: 'mlx', sizeBytes };
    if (entries.some((n) => n.endsWith('.safetensors'))) return { format: 'safetensors', sizeBytes };
    return { format: 'unknown', sizeBytes, reason: 'Directory lacks config.json and safetensors/npz weight files.' };
  }
  if (!st.isFile()) {
    return { format: 'unknown', sizeBytes: 0, reason: 'Artifact path is neither a regular file nor a directory.' };
  }
  const sizeBytes = st.size;
  if (sizeBytes < 4) {
    return { format: 'unknown', sizeBytes, reason: 'File is too small to contain a valid model header.' };
  }
  const fd = openSync(artifactPath, 'r');
  try {
    const magic = Buffer.alloc(4);
    readSync(fd, magic, 0, 4, 0);
    if (magic.toString('ascii') === 'GGUF') {
      return { format: 'gguf', sizeBytes };
    }
    if (sizeBytes >= 10) {
      const lenBuf = Buffer.alloc(8);
      readSync(fd, lenBuf, 0, 8, 0);
      const headerLenBig = lenBuf.readBigUInt64LE(0);
      if (headerLenBig >= 2n && headerLenBig <= BigInt(SAFETENSORS_MAX_HEADER_BYTES) && headerLenBig + 8n <= BigInt(sizeBytes)) {
        const headerLen = Number(headerLenBig);
        const headerBuf = Buffer.alloc(headerLen);
        readSync(fd, headerBuf, 0, headerLen, 8);
        try {
          const parsed = JSON.parse(headerBuf.toString('utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return { format: 'safetensors', sizeBytes };
          }
        } catch {
          // fall through to unknown
        }
      }
    }
  } finally {
    closeSync(fd);
  }
  return { format: 'unknown', sizeBytes, reason: 'File does not start with GGUF magic or a valid safetensors JSON header.' };
}

export type GpuVendor = 'amd' | 'nvidia' | 'apple' | 'intel' | 'none';

export type HardwareClass =
  | 'amd-strix-halo-unified'
  | 'amd-rocm-discrete'
  | 'nvidia-cuda'
  | 'apple-silicon-mlx'
  | 'cpu-only';

export type InferenceBackend = 'vulkan' | 'rocm' | 'cuda' | 'mlx' | 'cpu';

export type TrainingBackend = 'rocm-peft' | 'unsloth-cuda' | 'mlx-lora' | 'notebook-only';

export type LocalRuntimeKind =
  | 'llama-server'
  | 'ollama'
  | 'lmstudio'
  | 'mlx-lm'
  | 'unsloth-desktop';

/** Whitelisted quantization formats accepted by the memory planner. */
export const SUPPORTED_QUANTIZATION_FORMATS = ['IQ4_XS', 'Q4_K_M', 'Q8_0', 'BF16'] as const;

export type QuantizationFormat = (typeof SUPPORTED_QUANTIZATION_FORMATS)[number];

/** Runtime type guard for {@link SUPPORTED_QUANTIZATION_FORMATS}. */
export function isSupportedQuantizationFormat(value: unknown): value is QuantizationFormat {
  return typeof value === 'string' && (SUPPORTED_QUANTIZATION_FORMATS as readonly string[]).includes(value);
}

/**
 * Where a GPU memory figure came from. `wmi-adapterram` is only ever set below the 4 GiB
 * cap of the 32-bit `Win32_VideoController.AdapterRAM` field; `injected` marks caller input.
 */
export type GpuMemorySource =
  | 'sysfs'
  | 'nvidia-smi'
  | 'system_profiler'
  | 'wddm-registry'
  | 'wmi-adapterram'
  | 'injected';

/** Where a unified GPU's shared (system RAM) window came from. */
export type SharedMemorySource = 'amdgpu-gtt' | 'wddm-shared-policy';

export interface HardwareGpuProbe {
  vendor: GpuVendor;
  model: string;
  /** Dedicated VRAM (discrete) or VRAM carve-out (APU), MB. */
  vramMb?: number;
  unifiedMemory?: boolean;
  driverVersion?: string;
  rocmAvailable?: boolean;
  vulkanAvailable?: boolean;
  cudaAvailable?: boolean;
  metalAvailable?: boolean;
  /** PCI vendor id, lowercase hex (`0x1002` AMD, `0x10de` NVIDIA, `0x8086` Intel). */
  pciVendorId?: string;
  /** PCI device id, lowercase hex (e.g. `0x1586` = Strix Halo). */
  pciDeviceId?: string;
  pciRevision?: string;
  /** Source of `vramMb`. Absent on injected input (treated as caller-measured). */
  memorySource?: GpuMemorySource;
  /** GPU-mappable shared system memory for unified APUs (Linux GTT / Windows WDDM shared), MB. */
  sharedMemoryMb?: number;
  sharedMemorySource?: SharedMemorySource;
  /** ROCm / LLVM gfx target reported for this GPU (e.g. `gfx1151`). */
  gfxTarget?: string;
  /** True when `AdapterRAM` hit its 32-bit 4 GiB cap and was therefore discarded. */
  adapterRamCapped?: boolean;
}

/** Runtime evidence gathered by the live probe (all optional for injected input). */
export interface HardwareRuntimeEvidence {
  rocm?: {
    /** Linux `/dev/kfd` (amdgpu compute interface) exists. */
    kfdDevice?: boolean;
    /** ROCm / HIP user space found (`/opt/rocm`, `ROCM_PATH`, `HIP_PATH`, `rocminfo`, `rocm-smi`, `hipInfo`). */
    userspace?: boolean;
    gfxTargets?: readonly string[];
  };
  vulkan?: {
    /** Vulkan loader library present (`libvulkan.so.1` / `vulkan-1.dll`). */
    loaderPresent?: boolean;
    /** Device names from `vulkaninfo --summary` (software rasterizers excluded). */
    devices?: readonly string[];
  };
  cuda?: {
    /** `nvidia-smi` ran and reported at least one GPU. */
    nvidiaSmi?: boolean;
  };
}

export interface HardwareProbeInput {
  platform: NodeJS.Platform;
  arch: string;
  totalRamMb: number;
  cpuModel: string;
  gpus: readonly HardwareGpuProbe[];
  /** Local model runtimes found on the machine (live probe: on PATH). */
  installedRuntimes?: readonly LocalRuntimeKind[];
  /** `uv` (training worker environment manager) found on PATH. */
  uvAvailable?: boolean;
  /** Free disk space in MiB on the target model/user-data volume. */
  freeDiskMb?: number;
  /** Volume path probed for free disk space. */
  diskPath?: string;
  /** Source of `freeDiskMb`. */
  diskSource?: 'statfs' | 'injected' | 'unavailable';
  evidence?: HardwareRuntimeEvidence;
}

export interface TrainingSupportSummary {
  localSupported: boolean;
  preferredBackend: TrainingBackend;
  supportedBackends: readonly TrainingBackend[];
  unsupportedReason?: string;
  notebookExportAlwaysAvailable: true;
  neverSilentCloudFallback: true;
  /**
   * The profile only proves hardware + runtime evidence. The Python training environment
   * (torch build, peft/trl/mlx-lm versions) is verified later by the training worker's
   * dependency check before any run starts.
   */
  pythonEnvironmentCheck: 'deferred-to-training-worker';
  /** `uv` found on PATH (undefined when not probed). */
  uvDetected?: boolean;
}

export interface HardwareBackendEvidence {
  rocm: boolean;
  vulkan: boolean;
  cuda: boolean;
  mlx: boolean;
}

export interface HardwareProfile {
  hardwareClass: HardwareClass;
  gpuVendor: GpuVendor;
  gpuModel: string;
  driverVersion?: string;
  osPlatform: NodeJS.Platform;
  totalRamMb: number;
  dedicatedVramMb: number;
  /** GPU-mappable shared system memory counted into the unified budget (0 when none/unmeasured). */
  sharedGpuMemoryMb: number;
  /** Free disk space in MiB on the probed model volume (optional). */
  freeDiskMb?: number;
  /** Path probed for free disk space (optional). */
  diskPath?: string;
  /** Source of `freeDiskMb` (optional). */
  diskSource?: 'statfs' | 'injected' | 'unavailable';
  unifiedMemory: boolean;
  recommendedVramBudgetMb: number;
  /** Memory withheld from the budget (GPU safety headroom and/or OS reserve), MB. */
  reservedOsHeadroomMb: number;
  /** `measured` = derived from a measured GPU memory figure; `estimated` = conservative default. */
  budgetSource: 'measured' | 'estimated';
  /** Human-readable derivation of `recommendedVramBudgetMb`. */
  budgetBasis: string;
  backendEvidence: HardwareBackendEvidence;
  gfxTarget?: string;
  inferenceBackends: readonly InferenceBackend[];
  defaultInferenceBackend: InferenceBackend;
  trainingSupport: TrainingSupportSummary;
  recommendedQuantizations: readonly QuantizationFormat[];
  /** Runtimes the studio offers (detected ones, or the default supported list when none detected). */
  studioRuntimes: readonly LocalRuntimeKind[];
  /** Runtimes actually detected on the machine (empty when none found or not probed). */
  detectedRuntimes: readonly LocalRuntimeKind[];
}

export type StudioEndpointValidationResult =
  | { ok: true; normalizedUrl: string; runtime: LocalRuntimeKind }
  | { ok: false; code: typeof LOCAL_MODEL_LOOPBACK_ONLY_CODE; reason: string };

/** All `*Mb` fields are MB = MiB (1024 × 1024 bytes). */
export interface SafeModelMemoryPlan {
  fits: boolean;
  estimatedModelMb: number;
  estimatedKvCacheMb: number;
  totalEstimatedMb: number;
  budgetMb: number;
  /** Separate planning breakdown (Sprint 37.6.0). Planning data only — never runtime weight attestation. */
  weightsMb?: number;
  contextActivationMb?: number;
  kvCacheMb?: number;
  osHeadroomMb?: number;
  diskRequiredMb?: number;
  freeDiskMb?: number;
  diskFits?: boolean;
  planningDataOnly?: true;
  code?:
    | typeof LOCAL_MODEL_MEMORY_EXCEEDED_CODE
    | typeof LOCAL_MODEL_PLAN_INVALID_CODE
    | typeof LOCAL_MODEL_DISK_INSUFFICIENT_CODE;
  reason?: string;
}

const DEFAULT_STUDIO_RUNTIMES: readonly LocalRuntimeKind[] = [
  'llama-server',
  'ollama',
  'lmstudio',
  'unsloth-desktop',
];

const BYTES_PER_PARAM_BY_QUANT: Readonly<Record<QuantizationFormat, number>> = {
  IQ4_XS: 0.55,
  Q4_K_M: 0.62,
  Q8_0: 1.08,
  BF16: 2.0,
};

/** PCI device ids of AMD Strix Halo (Ryzen AI MAX, Radeon 8060S / 8050S / 8040S, gfx1151). */
export const AMD_STRIX_HALO_PCI_DEVICE_IDS: readonly string[] = ['0x1586'];

/** Minimum GPU budget (MB) for local LoRA/QLoRA training on any backend. */
const MIN_TRAINING_BUDGET_MB = 8192;
/** Unified APU safety headroom inside the measured GPU window. */
const UNIFIED_GPU_HEADROOM_FRACTION = 0.1;
const UNIFIED_GPU_HEADROOM_MIN_MB = 2048;
/** OS reserve kept out of a unified GPU window (GTT/shared memory comes from system RAM). */
const UNIFIED_OS_RESERVE_FRACTION = 0.1;
const UNIFIED_OS_RESERVE_MIN_MB = 4096;
/** Conservative unified-memory budget when the GPU window is not measured. */
const UNIFIED_UNMEASURED_FRACTION = 0.5;

function finitePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function floorMb(value: unknown): number {
  const v = finitePositive(value);
  return v === undefined ? 0 : Math.floor(v);
}

function normalizeHexId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const m = /^(?:0x)?([0-9a-f]{1,4})$/i.exec(value.trim());
  return m ? `0x${m[1]!.toLowerCase().padStart(4, '0')}` : undefined;
}

function hasStrongStrixHaloSignal(gpu: HardwareGpuProbe): boolean {
  const deviceId = normalizeHexId(gpu.pciDeviceId);
  if (deviceId && AMD_STRIX_HALO_PCI_DEVICE_IDS.includes(deviceId)) return true;
  if (gpu.gfxTarget?.toLowerCase() === 'gfx1151') return true;
  const model = String(gpu.model ?? '').toLowerCase();
  return (
    model.includes('8060s') ||
    model.includes('8050s') ||
    model.includes('8040s') ||
    model.includes('radeon 8060') ||
    model.includes('strix halo')
  );
}

function cpuIsRyzenAiMax(cpuModel: string): boolean {
  const cpu = cpuModel.toLowerCase();
  return cpu.includes('ryzen ai max') || cpu.includes('ai max+') || cpu.includes('8060s') || cpu.includes('strix halo');
}

/**
 * AMD Strix Halo: strong GPU signal (device id 0x1586, gfx1151, Radeon 8060S/8050S/8040S),
 * or a Ryzen AI MAX CPU paired with an AMD GPU that is unified or carries no PCI device id
 * (so a discrete Radeon in a Strix Halo board's PCIe slot is not mistaken for the iGPU).
 */
function isStrixHalo(gpu: HardwareGpuProbe, cpuModel: string): boolean {
  if (gpu.vendor !== 'amd') return false;
  if (hasStrongStrixHaloSignal(gpu)) return true;
  if (!cpuIsRyzenAiMax(cpuModel)) return false;
  return gpu.unifiedMemory === true || gpu.pciDeviceId === undefined;
}

function computeUnifiedHeadroomMb(totalRamMb: number): number {
  const safeTotal = Math.max(1024, Math.floor(totalRamMb));
  return Math.min(safeTotal - 512, Math.max(8192, Math.ceil(safeTotal * 0.2)));
}

function computeDiscreteHeadroomMb(vramMb: number): number {
  return Math.min(2048, Math.max(512, Math.ceil(vramMb * 0.12)));
}

function pickRecommendedQuantizations(budgetMb: number): readonly QuantizationFormat[] {
  if (budgetMb >= 40_000) return ['Q8_0', 'Q4_K_M', 'IQ4_XS', 'BF16'];
  if (budgetMb >= 20_000) return ['Q4_K_M', 'Q8_0', 'IQ4_XS'];
  if (budgetMb >= 10_000) return ['Q4_K_M', 'IQ4_XS'];
  return ['IQ4_XS', 'Q4_K_M'];
}

function pickPrimaryGpu(gpus: readonly HardwareGpuProbe[], cpuModel: string): HardwareGpuProbe | undefined {
  if (gpus.length === 0) return undefined;
  const rank = (g: HardwareGpuProbe): number => {
    if (isStrixHalo(g, cpuModel)) return 100;
    if (g.vendor === 'nvidia' && g.cudaAvailable === true) return 90;
    if (g.vendor === 'apple') return 85;
    if (g.vendor === 'amd') return 80;
    if (g.vendor === 'nvidia') return 70;
    if (g.vendor === 'intel') return 40;
    return 0;
  };
  // Stable: equal ranks keep probe order.
  return gpus
    .map((g, i) => ({ g, i, r: rank(g) }))
    .sort((a, b) => b.r - a.r || a.i - b.i)[0]!.g;
}

interface BudgetResult {
  recommendedVramBudgetMb: number;
  reservedOsHeadroomMb: number;
  sharedGpuMemoryMb: number;
  budgetSource: 'measured' | 'estimated';
  budgetBasis: string;
}

function isMeasuredDedicated(gpu: HardwareGpuProbe): boolean {
  if (finitePositive(gpu.vramMb) === undefined) return false;
  // AdapterRAM is only kept below its 4 GiB cap; everything else (incl. injected) is measured.
  return gpu.adapterRamCapped !== true;
}

function unifiedAmdBudget(gpu: HardwareGpuProbe, totalRamMb: number): BudgetResult {
  const carveOutMb = floorMb(gpu.vramMb);
  const sharedMb = floorMb(gpu.sharedMemoryMb);
  const carveOutMeasured = carveOutMb > 0 && (gpu.memorySource === 'sysfs' || gpu.memorySource === 'wddm-registry');
  if (sharedMb > 0 || carveOutMeasured) {
    const poolMb = carveOutMb + sharedMb;
    const gpuHeadroomMb = Math.max(UNIFIED_GPU_HEADROOM_MIN_MB, Math.ceil(poolMb * UNIFIED_GPU_HEADROOM_FRACTION));
    const osReserveMb = Math.max(UNIFIED_OS_RESERVE_MIN_MB, Math.ceil(totalRamMb * UNIFIED_OS_RESERVE_FRACTION));
    const systemCapMb = Math.max(0, carveOutMb + totalRamMb - osReserveMb);
    const budget = Math.max(0, Math.min(poolMb - gpuHeadroomMb, systemCapMb));
    const sharedLabel =
      gpu.sharedMemorySource === 'wddm-shared-policy'
        ? 'WDDM shared GPU memory (half of OS-visible RAM)'
        : gpu.sharedMemorySource === 'amdgpu-gtt'
          ? 'GTT (amdgpu sysfs)'
          : 'shared GPU memory';
    const carveLabel = gpu.memorySource === 'wddm-registry' ? 'dedicated (WDDM registry)' : 'VRAM carve-out (amdgpu sysfs)';
    return {
      recommendedVramBudgetMb: budget,
      reservedOsHeadroomMb: Math.max(0, poolMb - budget),
      sharedGpuMemoryMb: sharedMb,
      budgetSource: 'measured',
      budgetBasis:
        `Measured unified GPU window ${poolMb} MB (${carveLabel} ${carveOutMb} MB + ${sharedLabel} ${sharedMb} MB) ` +
        `minus max(2048 MB, 10%) safety headroom, capped at physical RAM minus a max(4096 MB, 10%) OS reserve.`,
    };
  }
  const budget = Math.floor(totalRamMb * UNIFIED_UNMEASURED_FRACTION);
  return {
    recommendedVramBudgetMb: budget,
    reservedOsHeadroomMb: Math.max(0, totalRamMb - budget),
    sharedGpuMemoryMb: 0,
    budgetSource: 'estimated',
    budgetBasis:
      'Unified GPU window not measured: conservative 50% of system RAM (typical default GTT / WDDM shared-memory limit). ' +
      'Run the live probe on Linux (amdgpu sysfs) or Windows (WDDM registry) for a measured budget.',
  };
}

function discreteBudget(gpu: HardwareGpuProbe, label: string): BudgetResult {
  if (!isMeasuredDedicated(gpu)) {
    return {
      recommendedVramBudgetMb: 0,
      reservedOsHeadroomMb: 0,
      sharedGpuMemoryMb: 0,
      budgetSource: 'estimated',
      budgetBasis: gpu.adapterRamCapped
        ? `${label} dedicated VRAM not measured (Win32_VideoController.AdapterRAM is capped at 4 GiB and is never trusted); budget 0 MB.`
        : `${label} dedicated VRAM not measured; budget 0 MB.`,
    };
  }
  const vram = floorMb(gpu.vramMb);
  const headroom = computeDiscreteHeadroomMb(vram);
  const budget = Math.max(0, vram - headroom);
  return {
    recommendedVramBudgetMb: budget,
    reservedOsHeadroomMb: vram - budget,
    sharedGpuMemoryMb: 0,
    budgetSource: 'measured',
    budgetBasis: `Measured ${label} dedicated VRAM ${vram} MB${gpu.memorySource && gpu.memorySource !== 'injected' ? ` (${gpu.memorySource})` : ''} minus 12% headroom (clamped 512–2048 MB).`,
  };
}

function appleBudget(totalRamMb: number): BudgetResult {
  const fraction = totalRamMb >= 32_768 ? 0.75 : 0.66;
  const budget = Math.floor(totalRamMb * fraction);
  return {
    recommendedVramBudgetMb: budget,
    reservedOsHeadroomMb: totalRamMb - budget,
    sharedGpuMemoryMb: 0,
    budgetSource: 'measured',
    budgetBasis: `Measured unified memory ${totalRamMb} MB × ${fraction} (approximates Metal's recommended GPU working set: 75% at ≥ 32 GB, 66% below).`,
  };
}

function cpuBudget(totalRamMb: number): BudgetResult {
  const headroom = computeUnifiedHeadroomMb(totalRamMb);
  return {
    recommendedVramBudgetMb: Math.max(0, totalRamMb - headroom),
    reservedOsHeadroomMb: headroom,
    sharedGpuMemoryMb: 0,
    budgetSource: 'measured',
    budgetBasis: `System RAM ${totalRamMb} MB minus max(8192 MB, 20%) OS headroom for CPU inference.`,
  };
}

function trainingSupported(backend: Exclude<TrainingBackend, 'notebook-only'>, uvDetected: boolean | undefined): TrainingSupportSummary {
  return {
    localSupported: true,
    preferredBackend: backend,
    supportedBackends: [backend, 'notebook-only'],
    notebookExportAlwaysAvailable: true,
    neverSilentCloudFallback: true,
    pythonEnvironmentCheck: 'deferred-to-training-worker',
    ...(uvDetected !== undefined ? { uvDetected } : {}),
  };
}

const NOTEBOOK_HINT = 'Export a Colab/Kaggle notebook explicitly if you want to train elsewhere (no silent cloud fallback).';

function trainingUnsupported(reason: string, uvDetected: boolean | undefined): TrainingSupportSummary {
  return {
    localSupported: false,
    preferredBackend: 'notebook-only',
    supportedBackends: ['notebook-only'],
    unsupportedReason: `${reason} ${NOTEBOOK_HINT}`,
    notebookExportAlwaysAvailable: true,
    neverSilentCloudFallback: true,
    pythonEnvironmentCheck: 'deferred-to-training-worker',
    ...(uvDetected !== undefined ? { uvDetected } : {}),
  };
}

function rocmMissingDetail(osPlatform: NodeJS.Platform, evidence: HardwareRuntimeEvidence | undefined): string {
  if (osPlatform === 'darwin') return 'ROCm is not available on macOS';
  const rocm = evidence?.rocm;
  if (!rocm) return 'ROCm runtime not detected';
  if (osPlatform === 'linux') {
    if (rocm.kfdDevice && !rocm.userspace) return 'ROCm runtime not detected (/dev/kfd present, but no ROCm user space: /opt/rocm, rocminfo or rocm-smi)';
    if (!rocm.kfdDevice && rocm.userspace) return 'ROCm runtime not detected (ROCm user space found, but /dev/kfd is missing: amdgpu compute interface unavailable)';
    return 'ROCm runtime not detected (no /dev/kfd and no /opt/rocm, rocminfo or rocm-smi)';
  }
  if (osPlatform === 'win32') return 'ROCm runtime not detected (no AMD HIP SDK: HIP_PATH / hipInfo)';
  return 'ROCm runtime not detected';
}

function gpuLabel(vendorName: string, model: string): string {
  return model.toLowerCase().startsWith(vendorName.toLowerCase()) ? model : `${vendorName} ${model}`;
}

function amdInferenceBackends(rocmOk: boolean, vulkanOk: boolean): InferenceBackend[] {
  const out: InferenceBackend[] = [];
  if (rocmOk) out.push('rocm');
  if (vulkanOk) out.push('vulkan');
  out.push('cpu');
  return out;
}

function inferenceOnlyLabel(backends: readonly InferenceBackend[]): string {
  const gpu = backends.filter((b) => b !== 'cpu');
  return gpu.length > 0 ? `${gpu.map((b) => (b === 'vulkan' ? 'Vulkan' : b.toUpperCase())).join(' + ')} inference only` : 'CPU inference only';
}

/**
 * Produces a deterministic hardware profile from system facts (live probe output from
 * `probeHardware()` or injected input for offline cross-platform testing). Pure: no I/O
 * besides `os` defaults for omitted fields. Never falls back to cloud compute silently.
 */
export function detectHardwareProfile(input: Partial<HardwareProbeInput> = {}): HardwareProfile {
  const osPlatform = input.platform ?? process.platform;
  const arch = input.arch ?? os.arch();
  const ramInput = finitePositive(input.totalRamMb) ?? os.totalmem() / (1024 * 1024);
  const totalRamMb = Math.max(1024, Math.floor(Number.isFinite(ramInput) ? ramInput : 1024));
  const cpuModel = (input.cpuModel && input.cpuModel.trim()) || os.cpus()[0]?.model || 'unknown-cpu';
  const gpus = input.gpus ?? [];
  const evidence = input.evidence;
  const gfxTargets = evidence?.rocm?.gfxTargets ?? [];
  const uvDetected = input.uvAvailable;
  const detectedRuntimes: readonly LocalRuntimeKind[] = input.installedRuntimes ? [...input.installedRuntimes] : [];
  const studioRuntimes: readonly LocalRuntimeKind[] =
    detectedRuntimes.length > 0 ? [...detectedRuntimes] : DEFAULT_STUDIO_RUNTIMES;

  const primary = pickPrimaryGpu(gpus, cpuModel);
  // Per-GPU gfx target wins; otherwise attribute a system-wide rocminfo target only when unambiguous.
  const gfxTarget =
    primary?.gfxTarget ??
    (primary?.vendor === 'amd'
      ? primary && isStrixHalo(primary, cpuModel) && gfxTargets.includes('gfx1151')
        ? 'gfx1151'
        : gfxTargets.length === 1
          ? gfxTargets[0]
          : undefined
      : undefined);
  const common = (gpu: HardwareGpuProbe | undefined) => ({
    ...(gpu?.driverVersion ? { driverVersion: gpu.driverVersion } : {}),
    ...(gfxTarget ? { gfxTarget } : {}),
    ...(typeof input.freeDiskMb === 'number' && Number.isFinite(input.freeDiskMb) && input.freeDiskMb >= 0
      ? { freeDiskMb: Math.floor(input.freeDiskMb) }
      : {}),
    ...(input.diskPath ? { diskPath: input.diskPath } : {}),
    ...(input.diskSource ? { diskSource: input.diskSource } : {}),
    osPlatform,
    totalRamMb,
    detectedRuntimes,
  });

  // 1. AMD Ryzen AI MAX / Strix Halo (Radeon 8060S unified memory)
  if (primary && isStrixHalo(primary, cpuModel)) {
    const budget = unifiedAmdBudget(primary, totalRamMb);
    const rocmOk = primary.rocmAvailable === true && osPlatform !== 'darwin';
    const vulkanOk = primary.vulkanAvailable === true;
    const inferenceBackends = amdInferenceBackends(rocmOk, vulkanOk);
    let trainingSupport: TrainingSupportSummary;
    if (!rocmOk) {
      trainingSupport = trainingUnsupported(
        `${gpuLabel('AMD', primary.model)} found but ${rocmMissingDetail(osPlatform, evidence)}; ${inferenceOnlyLabel(inferenceBackends)}. Local rocm-peft training needs ROCm.`,
        uvDetected,
      );
    } else if (budget.recommendedVramBudgetMb < MIN_TRAINING_BUDGET_MB) {
      trainingSupport = trainingUnsupported(
        `${gpuLabel('AMD', primary.model)} with ROCm found, but the safe unified GPU budget (${budget.recommendedVramBudgetMb} MB, ${budget.budgetSource}) is below the ${MIN_TRAINING_BUDGET_MB} MB minimum for local ROCm PEFT training.`,
        uvDetected,
      );
    } else {
      trainingSupport = trainingSupported('rocm-peft', uvDetected);
    }
    return {
      hardwareClass: 'amd-strix-halo-unified',
      gpuVendor: 'amd',
      gpuModel: primary.model,
      ...common(primary),
      dedicatedVramMb: floorMb(primary.vramMb),
      unifiedMemory: true,
      ...budget,
      backendEvidence: { rocm: rocmOk, vulkan: vulkanOk, cuda: false, mlx: false },
      inferenceBackends,
      defaultInferenceBackend: inferenceBackends[0]!,
      trainingSupport,
      recommendedQuantizations: pickRecommendedQuantizations(budget.recommendedVramBudgetMb),
      studioRuntimes,
    };
  }

  // 2. NVIDIA discrete GPU (CUDA evidence = working nvidia-smi)
  if (primary && primary.vendor === 'nvidia') {
    const budget = discreteBudget(primary, 'NVIDIA');
    const dedicatedVramMb = isMeasuredDedicated(primary) ? floorMb(primary.vramMb) : 0;
    const cudaOk = primary.cudaAvailable === true;
    const vulkanOk = primary.vulkanAvailable === true;
    const inferenceBackends: InferenceBackend[] = [
      ...(cudaOk ? (['cuda'] as const) : []),
      ...(vulkanOk ? (['vulkan'] as const) : []),
      'cpu',
    ];
    let trainingSupport: TrainingSupportSummary;
    if (!cudaOk) {
      trainingSupport = trainingUnsupported(
        `${gpuLabel('NVIDIA', primary.model)} found but the CUDA driver was not detected (nvidia-smi missing or failing); ${inferenceOnlyLabel(inferenceBackends)}.`,
        uvDetected,
      );
    } else if (budget.budgetSource !== 'measured') {
      trainingSupport = trainingUnsupported(`${gpuLabel('NVIDIA', primary.model)} dedicated VRAM could not be measured; local CUDA training disabled.`, uvDetected);
    } else if (dedicatedVramMb < MIN_TRAINING_BUDGET_MB) {
      trainingSupport = trainingUnsupported(
        `Dedicated VRAM (${dedicatedVramMb} MB) is below the ${MIN_TRAINING_BUDGET_MB} MB minimum for local CUDA QLoRA/LoRA training.`,
        uvDetected,
      );
    } else {
      trainingSupport = trainingSupported('unsloth-cuda', uvDetected);
    }
    return {
      hardwareClass: 'nvidia-cuda',
      gpuVendor: 'nvidia',
      gpuModel: primary.model,
      ...common(primary),
      dedicatedVramMb,
      unifiedMemory: false,
      ...budget,
      backendEvidence: { rocm: false, vulkan: vulkanOk, cuda: cudaOk, mlx: false },
      inferenceBackends,
      defaultInferenceBackend: inferenceBackends[0]!,
      trainingSupport,
      recommendedQuantizations: pickRecommendedQuantizations(budget.recommendedVramBudgetMb),
      studioRuntimes,
    };
  }

  // 3. Apple Silicon (M-series unified memory / MLX)
  const appleSilicon = osPlatform === 'darwin' && arch === 'arm64';
  if ((primary && primary.vendor === 'apple') || (appleSilicon && !primary)) {
    const gpuModel = primary?.model ?? 'Apple Silicon GPU';
    const metalOk = primary ? primary.metalAvailable !== false : true;
    const budget = appleBudget(totalRamMb);
    let trainingSupport: TrainingSupportSummary;
    if (!metalOk) {
      trainingSupport = trainingUnsupported('Metal acceleration not available for MLX local training.', uvDetected);
    } else if (totalRamMb < 16_384) {
      trainingSupport = trainingUnsupported(
        `Unified memory (${totalRamMb} MB) is below the 16384 MB minimum for local MLX LoRA training.`,
        uvDetected,
      );
    } else {
      trainingSupport = trainingSupported('mlx-lora', uvDetected);
    }
    const appleRuntimes: readonly LocalRuntimeKind[] =
      detectedRuntimes.length > 0 ? [...detectedRuntimes] : ['mlx-lm', 'llama-server', 'ollama', 'lmstudio'];
    return {
      hardwareClass: 'apple-silicon-mlx',
      gpuVendor: 'apple',
      gpuModel,
      ...common(primary),
      dedicatedVramMb: 0,
      unifiedMemory: true,
      ...budget,
      backendEvidence: { rocm: false, vulkan: false, cuda: false, mlx: metalOk },
      inferenceBackends: metalOk ? ['mlx', 'cpu'] : ['cpu'],
      defaultInferenceBackend: metalOk ? 'mlx' : 'cpu',
      trainingSupport,
      recommendedQuantizations: pickRecommendedQuantizations(budget.recommendedVramBudgetMb),
      studioRuntimes: appleRuntimes,
    };
  }

  // 4. Discrete AMD GPU (non-Strix Halo)
  if (primary && primary.vendor === 'amd') {
    const budget = discreteBudget(primary, 'AMD');
    const dedicatedVramMb = isMeasuredDedicated(primary) ? floorMb(primary.vramMb) : 0;
    const rocmOk = primary.rocmAvailable === true && osPlatform !== 'darwin';
    const vulkanOk = primary.vulkanAvailable === true;
    const inferenceBackends = amdInferenceBackends(rocmOk, vulkanOk);
    let trainingSupport: TrainingSupportSummary;
    if (!rocmOk) {
      trainingSupport = trainingUnsupported(
        `${gpuLabel('AMD', primary.model)} found but ${rocmMissingDetail(osPlatform, evidence)}; ${inferenceOnlyLabel(inferenceBackends)}.`,
        uvDetected,
      );
    } else if (budget.budgetSource !== 'measured') {
      trainingSupport = trainingUnsupported(`${gpuLabel('AMD', primary.model)} dedicated VRAM could not be measured; local ROCm training disabled.`, uvDetected);
    } else if (dedicatedVramMb < MIN_TRAINING_BUDGET_MB) {
      trainingSupport = trainingUnsupported(
        `Dedicated VRAM (${dedicatedVramMb} MB) is below the ${MIN_TRAINING_BUDGET_MB} MB minimum for local ROCm PEFT training.`,
        uvDetected,
      );
    } else {
      trainingSupport = trainingSupported('rocm-peft', uvDetected);
    }
    return {
      hardwareClass: 'amd-rocm-discrete',
      gpuVendor: 'amd',
      gpuModel: primary.model,
      ...common(primary),
      dedicatedVramMb,
      unifiedMemory: false,
      ...budget,
      backendEvidence: { rocm: rocmOk, vulkan: vulkanOk, cuda: false, mlx: false },
      inferenceBackends,
      defaultInferenceBackend: inferenceBackends[0]!,
      trainingSupport,
      recommendedQuantizations: pickRecommendedQuantizations(budget.recommendedVramBudgetMb),
      studioRuntimes,
    };
  }

  // 5. CPU-only fallback (never silently switches to cloud)
  const budget = cpuBudget(totalRamMb);
  const vulkanOk = primary?.vulkanAvailable === true;
  const cpuReason = primary
    ? `Only an unsupported GPU (${primary.model}) was detected; no CUDA, ROCm or Apple Silicon Metal GPU for local fine-tuning.`
    : 'No supported CUDA, ROCm, or Apple Silicon Metal GPU detected for local fine-tuning.';
  return {
    hardwareClass: 'cpu-only',
    gpuVendor: primary?.vendor ?? 'none',
    gpuModel: primary?.model ?? 'CPU-only',
    ...common(primary),
    dedicatedVramMb: 0,
    unifiedMemory: false,
    ...budget,
    backendEvidence: { rocm: false, vulkan: vulkanOk, cuda: false, mlx: false },
    inferenceBackends: vulkanOk ? ['cpu', 'vulkan'] : ['cpu'],
    defaultInferenceBackend: 'cpu',
    trainingSupport: trainingUnsupported(cpuReason, uvDetected),
    recommendedQuantizations: ['IQ4_XS', 'Q4_K_M'],
    studioRuntimes,
  };
}

/**
 * Strictly validates that a local model studio runtime URL uses plain `http://`
 * against loopback (`127.0.0.1`, `localhost`, `[::1]`) with no credentials,
 * rejecting LAN/public/metadata hosts and DNS rebinding names.
 */
export function validateLocalStudioEndpoint(
  url: string,
  runtime: LocalRuntimeKind,
): StudioEndpointValidationResult {
  try {
    const parsed = assertLoopbackModelUrl(url);
    if (parsed.protocol !== 'http:') {
      return {
        ok: false,
        code: LOCAL_MODEL_LOOPBACK_ONLY_CODE,
        reason: `Local studio runtime '${runtime}' requires plain http:// loopback URL (got '${parsed.protocol}').`,
      };
    }
    return {
      ok: true,
      normalizedUrl: parsed.origin + parsed.pathname.replace(/\/+$/, ''),
      runtime,
    };
  } catch (err: unknown) {
    if (err instanceof LocalModelGuardError) {
      return { ok: false, code: LOCAL_MODEL_LOOPBACK_ONLY_CODE, reason: err.message };
    }
    return {
      ok: false,
      code: LOCAL_MODEL_LOOPBACK_ONLY_CODE,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Estimates model weights + KV-cache memory against the profiled safe budget.
 *
 * Units: every `*Mb` value is MB = MiB (1024 × 1024 bytes); `paramsBillions` is 1e9
 * parameters; `contextTokens` is tokens. Weights = params × bytes/param × (1e9 / 2^20)
 * × 1.1 runtime overhead.
 *
 * Fails closed: an unknown quantization (not in {@link SUPPORTED_QUANTIZATION_FORMATS}),
 * non-finite or ≤ 0 params/context, or a non-finite/≤ 0 RAM or budget returns
 * `fits: false` with `LOCAL_MODEL_PLAN_INVALID` — never `NaN` and never a silent pass.
 * A plan that would starve the GPU/OS returns `LOCAL_MODEL_MEMORY_EXCEEDED`.
 */
export type KvCacheQuantFormat = 'f16' | 'q8_0' | 'q4_0';

/** Effective bits per KV-cache element including llama.cpp per-block scales (32 elems + fp16 scale). */
export const KV_CACHE_BITS_PER_ELEMENT: Readonly<Record<KvCacheQuantFormat, number>> = {
  f16: 16,
  q8_0: 8.5,
  q4_0: 4.5,
};

/**
 * llama.cpp only supports a quantized V cache with flash attention enabled; a q8_0/q4_0
 * KV cache with flash attention off fails at load time (or silently falls back). Returns an
 * error message for an invalid combination, otherwise `null`.
 */
export function validateKvCacheFlashAttentionCombo(kvCacheQuant: KvCacheQuantFormat, flashAttention: boolean): string | null {
  if (kvCacheQuant !== 'f16' && !flashAttention) {
    return `kvCacheQuant '${kvCacheQuant}' requires flashAttention: true (llama.cpp needs flash attention for a quantized V cache).`;
  }
  return null;
}

export function computeSafeModelMemoryPlan(
  profile: HardwareProfile,
  paramsBillions: number,
  quant: QuantizationFormat,
  contextTokens: number,
  kvCacheQuant: KvCacheQuantFormat = 'f16',
): SafeModelMemoryPlan {
  const budgetRaw = profile?.recommendedVramBudgetMb;
  const budgetMb = typeof budgetRaw === 'number' && Number.isFinite(budgetRaw) && budgetRaw > 0 ? Math.floor(budgetRaw) : 0;
  const invalid = (reason: string): SafeModelMemoryPlan => ({
    fits: false,
    estimatedModelMb: 0,
    estimatedKvCacheMb: 0,
    totalEstimatedMb: 0,
    budgetMb,
    weightsMb: 0,
    contextActivationMb: 0,
    kvCacheMb: 0,
    osHeadroomMb: Math.max(0, Math.floor(profile?.reservedOsHeadroomMb ?? 0)),
    diskRequiredMb: 0,
    ...(typeof profile?.freeDiskMb === 'number' ? { freeDiskMb: profile.freeDiskMb } : {}),
    diskFits: false,
    planningDataOnly: true,
    code: LOCAL_MODEL_PLAN_INVALID_CODE,
    reason,
  });

  if (!isSupportedQuantizationFormat(quant)) {
    return invalid(
      `Unsupported quantization '${String(quant)}'. Supported: ${SUPPORTED_QUANTIZATION_FORMATS.join(', ')}.`,
    );
  }
  if (kvCacheQuant !== 'f16' && kvCacheQuant !== 'q8_0' && kvCacheQuant !== 'q4_0') {
    return invalid(`Unsupported KV-cache quantization '${String(kvCacheQuant)}'. Supported: f16, q8_0, q4_0.`);
  }
  if (typeof paramsBillions !== 'number' || !Number.isFinite(paramsBillions) || paramsBillions <= 0) {
    return invalid(`Model size must be a finite number of billions of parameters > 0 (got ${String(paramsBillions)}).`);
  }
  if (typeof contextTokens !== 'number' || !Number.isFinite(contextTokens) || contextTokens <= 0) {
    return invalid(`Context length must be a finite number of tokens > 0 (got ${String(contextTokens)}).`);
  }
  const ramRaw = profile?.totalRamMb;
  if (typeof ramRaw !== 'number' || !Number.isFinite(ramRaw) || ramRaw <= 0) {
    return invalid(`Hardware profile total RAM must be a finite number of MB > 0 (got ${String(ramRaw)}).`);
  }
  if (budgetMb <= 0) {
    return invalid(
      `No usable local GPU/RAM budget on ${String(profile?.hardwareClass)} (got ${String(budgetRaw)} MB); refusing to plan.`,
    );
  }

  const params = paramsBillions;
  const ctx = Math.max(256, Math.floor(contextTokens));
  const bytesPerParam = BYTES_PER_PARAM_BY_QUANT[quant];

  // 1e9 * bytes / (1024*1024) = ~953.674 MB per billion bytes, plus ~10% runtime overhead.
  const weightsMb = Math.ceil(params * bytesPerParam * 953.674);
  const contextActivationMb = Math.ceil(weightsMb * 0.1);
  const estimatedModelMb = Math.ceil(params * bytesPerParam * 953.674 * 1.1);
  // Conservative KV-cache estimate (~0.06–0.28 MB/token scaled by parameter size and KV quant).
  // llama.cpp block quants carry a per-block fp16 scale: q8_0 = 8.5 bits/elem, q4_0 = 4.5 bits/elem
  // (vs 16 bits for f16), so the KV multipliers are 8.5/16 and 4.5/16 — not 0.5 / 0.25.
  const kvMultiplier = KV_CACHE_BITS_PER_ELEMENT[kvCacheQuant] / 16;
  const kvMbPer1kTokens = Math.max(24, Math.ceil(params * 4.5));
  const estimatedKvCacheMb = Math.ceil((ctx / 1024) * kvMbPer1kTokens * kvMultiplier);
  const totalEstimatedMb = estimatedModelMb + estimatedKvCacheMb;
  const osHeadroomMb = Math.max(0, Math.floor(profile.reservedOsHeadroomMb ?? 0));
  // Disk space: model weights plus 20% headroom for temp staging / metadata.
  const diskRequiredMb = Math.ceil(weightsMb * 1.2);
  const freeDiskMb = typeof profile.freeDiskMb === 'number' && Number.isFinite(profile.freeDiskMb) && profile.freeDiskMb >= 0
    ? Math.floor(profile.freeDiskMb)
    : undefined;
  const diskFits = freeDiskMb === undefined ? true : diskRequiredMb <= freeDiskMb;

  if (!Number.isFinite(totalEstimatedMb)) {
    return invalid('Memory estimate overflowed; refusing to plan.');
  }

  const breakdown = {
    weightsMb,
    contextActivationMb,
    kvCacheMb: estimatedKvCacheMb,
    osHeadroomMb,
    diskRequiredMb,
    ...(freeDiskMb !== undefined ? { freeDiskMb } : {}),
    diskFits,
    planningDataOnly: true as const,
  };

  if (totalEstimatedMb > budgetMb) {
    return {
      fits: false,
      estimatedModelMb,
      estimatedKvCacheMb,
      totalEstimatedMb,
      budgetMb,
      ...breakdown,
      code: LOCAL_MODEL_MEMORY_EXCEEDED_CODE,
      reason: `Estimated ${totalEstimatedMb} MB (${weightsMb} MB weights + ${contextActivationMb} MB context/runtime + ${estimatedKvCacheMb} MB KV cache for ${ctx} ctx) exceeds safe budget of ${budgetMb} MB on ${profile.hardwareClass}.`,
    };
  }

  if (!diskFits) {
    return {
      fits: false,
      estimatedModelMb,
      estimatedKvCacheMb,
      totalEstimatedMb,
      budgetMb,
      ...breakdown,
      code: LOCAL_MODEL_DISK_INSUFFICIENT_CODE,
      reason: `Estimated ${diskRequiredMb} MB disk required (weights + staging headroom) exceeds available free disk space of ${freeDiskMb} MB.`,
    };
  }

  return {
    fits: true,
    estimatedModelMb,
    estimatedKvCacheMb,
    totalEstimatedMb,
    budgetMb,
    ...breakdown,
  };
}
