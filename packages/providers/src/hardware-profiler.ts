// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hardware Auto-Profiler & Multi-Vendor Local Model Studio Guards
 * (`@agent-os/providers`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * Detects AMD Ryzen AI MAX+ / Strix Halo (Radeon 8060S, unified RAM), discrete AMD ROCm,
 * NVIDIA CUDA, Apple Silicon MLX, and CPU-only hosts; computes safe OS-preserving memory
 * budgets; reports explicit unsupported training states without silent cloud fallback; and
 * enforces strict loopback-only `http://` endpoints for local model runtimes.
 */

import os from 'node:os';
import {
  assertLoopbackModelUrl,
  LOCAL_MODEL_LOOPBACK_ONLY_CODE,
  LOCAL_MODEL_MEMORY_EXCEEDED_CODE,
  LocalModelGuardError,
} from './local-model-service-manager.js';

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

export type QuantizationFormat = 'IQ4_XS' | 'Q4_K_M' | 'Q8_0' | 'BF16';

export interface HardwareGpuProbe {
  vendor: GpuVendor;
  model: string;
  vramMb?: number;
  unifiedMemory?: boolean;
  driverVersion?: string;
  rocmAvailable?: boolean;
  vulkanAvailable?: boolean;
  cudaAvailable?: boolean;
  metalAvailable?: boolean;
}

export interface HardwareProbeInput {
  platform: NodeJS.Platform;
  arch: string;
  totalRamMb: number;
  cpuModel: string;
  gpus: readonly HardwareGpuProbe[];
  installedRuntimes?: readonly LocalRuntimeKind[];
}

export interface TrainingSupportSummary {
  localSupported: boolean;
  preferredBackend: TrainingBackend;
  supportedBackends: readonly TrainingBackend[];
  unsupportedReason?: string;
  notebookExportAlwaysAvailable: true;
  neverSilentCloudFallback: true;
}

export interface HardwareProfile {
  hardwareClass: HardwareClass;
  gpuVendor: GpuVendor;
  gpuModel: string;
  driverVersion?: string;
  osPlatform: NodeJS.Platform;
  totalRamMb: number;
  dedicatedVramMb: number;
  unifiedMemory: boolean;
  recommendedVramBudgetMb: number;
  reservedOsHeadroomMb: number;
  inferenceBackends: readonly InferenceBackend[];
  defaultInferenceBackend: InferenceBackend;
  trainingSupport: TrainingSupportSummary;
  recommendedQuantizations: readonly QuantizationFormat[];
  studioRuntimes: readonly LocalRuntimeKind[];
}

export type StudioEndpointValidationResult =
  | { ok: true; normalizedUrl: string; runtime: LocalRuntimeKind }
  | { ok: false; code: typeof LOCAL_MODEL_LOOPBACK_ONLY_CODE; reason: string };

export interface SafeModelMemoryPlan {
  fits: boolean;
  estimatedModelMb: number;
  estimatedKvCacheMb: number;
  totalEstimatedMb: number;
  budgetMb: number;
  code?: typeof LOCAL_MODEL_MEMORY_EXCEEDED_CODE;
  reason?: string;
}

const DEFAULT_STUDIO_RUNTIMES: readonly LocalRuntimeKind[] = [
  'llama-server',
  'ollama',
  'lmstudio',
  'unsloth-desktop',
];

const BYTES_PER_PARAM_BY_QUANT: Record<QuantizationFormat, number> = {
  IQ4_XS: 0.55,
  Q4_K_M: 0.62,
  Q8_0: 1.08,
  BF16: 2.0,
};

function isStrixHaloOrAiMax(gpu: HardwareGpuProbe, cpuModel: string): boolean {
  if (gpu.vendor !== 'amd') return false;
  const hay = `${gpu.model} ${cpuModel}`.toLowerCase();
  return (
    hay.includes('8060s') ||
    hay.includes('radeon 8060') ||
    hay.includes('strix halo') ||
    hay.includes('ai max')
  );
}

function computeUnifiedHeadroomMb(totalRamMb: number): number {
  const safeTotal = Math.max(1024, Math.floor(totalRamMb));
  return Math.min(safeTotal - 512, Math.max(8192, Math.ceil(safeTotal * 0.2)));
}

function pickRecommendedQuantizations(budgetMb: number): readonly QuantizationFormat[] {
  if (budgetMb >= 40_000) return ['Q8_0', 'Q4_K_M', 'IQ4_XS', 'BF16'];
  if (budgetMb >= 20_000) return ['Q4_K_M', 'Q8_0', 'IQ4_XS'];
  if (budgetMb >= 10_000) return ['Q4_K_M', 'IQ4_XS'];
  return ['IQ4_XS', 'Q4_K_M'];
}

function pickPrimaryGpu(gpus: readonly HardwareGpuProbe[]): HardwareGpuProbe | undefined {
  if (gpus.length === 0) return undefined;
  const rank = (g: HardwareGpuProbe): number => {
    if (g.vendor === 'amd' && (g.model.toLowerCase().includes('8060s') || g.unifiedMemory)) return 100;
    if (g.vendor === 'nvidia' && g.cudaAvailable !== false) return 90;
    if (g.vendor === 'apple') return 85;
    if (g.vendor === 'amd') return 80;
    if (g.vendor === 'intel') return 40;
    return 0;
  };
  return [...gpus].sort((a, b) => rank(b) - rank(a))[0];
}

/**
 * Produces a deterministic hardware profile from system facts (or injectable probe input
 * for offline cross-platform testing). Never falls back to cloud compute silently.
 */
export function detectHardwareProfile(input: Partial<HardwareProbeInput> = {}): HardwareProfile {
  const osPlatform = input.platform ?? process.platform;
  const arch = input.arch ?? os.arch();
  const totalRamMb = Math.max(
    1024,
    Math.floor(input.totalRamMb ?? Math.floor(os.totalmem() / (1024 * 1024))),
  );
  const cpuModel = input.cpuModel ?? os.cpus()[0]?.model ?? 'unknown-cpu';
  const gpus = input.gpus ?? [];
  const studioRuntimes: readonly LocalRuntimeKind[] =
    input.installedRuntimes && input.installedRuntimes.length > 0
      ? [...input.installedRuntimes]
      : DEFAULT_STUDIO_RUNTIMES;

  const primary = pickPrimaryGpu(gpus);

  // 1. AMD Ryzen AI MAX+ / Strix Halo (Radeon 8060S unified memory)
  if (primary && isStrixHaloOrAiMax(primary, cpuModel)) {
    const reservedOsHeadroomMb = computeUnifiedHeadroomMb(totalRamMb);
    const recommendedVramBudgetMb = Math.max(0, totalRamMb - reservedOsHeadroomMb);
    const rocmOk = primary.rocmAvailable === true;
    const vulkanOk = primary.vulkanAvailable !== false;
    const inferenceBackends: InferenceBackend[] = rocmOk
      ? vulkanOk
        ? ['rocm', 'vulkan', 'cpu']
        : ['rocm', 'cpu']
      : vulkanOk
        ? ['vulkan', 'cpu']
        : ['cpu'];
    const defaultInferenceBackend: InferenceBackend = inferenceBackends[0]!;
    return {
      hardwareClass: 'amd-strix-halo-unified',
      gpuVendor: 'amd',
      gpuModel: primary.model,
      ...(primary.driverVersion ? { driverVersion: primary.driverVersion } : {}),
      osPlatform,
      totalRamMb,
      dedicatedVramMb: Math.max(0, Math.floor(primary.vramMb ?? 0)),
      unifiedMemory: true,
      recommendedVramBudgetMb,
      reservedOsHeadroomMb,
      inferenceBackends,
      defaultInferenceBackend,
      trainingSupport: rocmOk
        ? {
            localSupported: true,
            preferredBackend: 'rocm-peft',
            supportedBackends: ['rocm-peft', 'notebook-only'],
            notebookExportAlwaysAvailable: true,
            neverSilentCloudFallback: true,
          }
        : {
            localSupported: false,
            preferredBackend: 'notebook-only',
            supportedBackends: ['notebook-only'],
            unsupportedReason:
              'ROCm training runtime not detected on AMD Strix Halo host; Vulkan inference remains available, or export a local Colab/Kaggle notebook.',
            notebookExportAlwaysAvailable: true,
            neverSilentCloudFallback: true,
          },
      recommendedQuantizations: pickRecommendedQuantizations(recommendedVramBudgetMb),
      studioRuntimes,
    };
  }

  // 2. NVIDIA CUDA discrete GPU
  if (primary && primary.vendor === 'nvidia') {
    const dedicatedVramMb = Math.max(0, Math.floor(primary.vramMb ?? 0));
    const reservedOsHeadroomMb = Math.min(2048, Math.max(512, Math.ceil(dedicatedVramMb * 0.12)));
    const recommendedVramBudgetMb = Math.max(0, dedicatedVramMb - reservedOsHeadroomMb);
    const cudaOk = primary.cudaAvailable !== false;
    const canTrain = cudaOk && dedicatedVramMb >= 8192;
    const inferenceBackends: InferenceBackend[] = cudaOk ? ['cuda', 'vulkan', 'cpu'] : ['vulkan', 'cpu'];
    return {
      hardwareClass: 'nvidia-cuda',
      gpuVendor: 'nvidia',
      gpuModel: primary.model,
      ...(primary.driverVersion ? { driverVersion: primary.driverVersion } : {}),
      osPlatform,
      totalRamMb,
      dedicatedVramMb,
      unifiedMemory: false,
      recommendedVramBudgetMb,
      reservedOsHeadroomMb,
      inferenceBackends,
      defaultInferenceBackend: inferenceBackends[0]!,
      trainingSupport: canTrain
        ? {
            localSupported: true,
            preferredBackend: 'unsloth-cuda',
            supportedBackends: ['unsloth-cuda', 'notebook-only'],
            notebookExportAlwaysAvailable: true,
            neverSilentCloudFallback: true,
          }
        : {
            localSupported: false,
            preferredBackend: 'notebook-only',
            supportedBackends: ['notebook-only'],
            unsupportedReason: !cudaOk
              ? 'CUDA toolkit/runtime not detected on NVIDIA host; local training disabled.'
              : `Dedicated VRAM (${dedicatedVramMb} MB) is below the 8192 MB minimum for local CUDA QLoRA/LoRA training.`,
            notebookExportAlwaysAvailable: true,
            neverSilentCloudFallback: true,
          },
      recommendedQuantizations: pickRecommendedQuantizations(recommendedVramBudgetMb),
      studioRuntimes,
    };
  }

  // 3. Apple Silicon (M-series unified memory / MLX)
  if ((primary && primary.vendor === 'apple') || (osPlatform === 'darwin' && arch === 'arm64' && !primary)) {
    const gpuModel = primary?.model ?? 'Apple Silicon GPU';
    const metalOk = primary ? primary.metalAvailable !== false : true;
    const reservedOsHeadroomMb = computeUnifiedHeadroomMb(totalRamMb);
    const recommendedVramBudgetMb = Math.max(0, totalRamMb - reservedOsHeadroomMb);
    const canTrain = metalOk && totalRamMb >= 16_384;
    const appleRuntimes: readonly LocalRuntimeKind[] =
      input.installedRuntimes && input.installedRuntimes.length > 0
        ? [...input.installedRuntimes]
        : ['mlx-lm', 'llama-server', 'ollama', 'lmstudio'];
    return {
      hardwareClass: 'apple-silicon-mlx',
      gpuVendor: 'apple',
      gpuModel,
      ...(primary?.driverVersion ? { driverVersion: primary.driverVersion } : {}),
      osPlatform,
      totalRamMb,
      dedicatedVramMb: 0,
      unifiedMemory: true,
      recommendedVramBudgetMb,
      reservedOsHeadroomMb,
      inferenceBackends: metalOk ? ['mlx', 'cpu'] : ['cpu'],
      defaultInferenceBackend: metalOk ? 'mlx' : 'cpu',
      trainingSupport: canTrain
        ? {
            localSupported: true,
            preferredBackend: 'mlx-lora',
            supportedBackends: ['mlx-lora', 'notebook-only'],
            notebookExportAlwaysAvailable: true,
            neverSilentCloudFallback: true,
          }
        : {
            localSupported: false,
            preferredBackend: 'notebook-only',
            supportedBackends: ['notebook-only'],
            unsupportedReason: !metalOk
              ? 'Metal acceleration not available for MLX local training.'
              : `Unified memory (${totalRamMb} MB) is below the 16384 MB minimum for local MLX LoRA training.`,
            notebookExportAlwaysAvailable: true,
            neverSilentCloudFallback: true,
          },
      recommendedQuantizations: pickRecommendedQuantizations(recommendedVramBudgetMb),
      studioRuntimes: appleRuntimes,
    };
  }

  // 4. Discrete AMD GPU (non-Strix Halo)
  if (primary && primary.vendor === 'amd') {
    const dedicatedVramMb = Math.max(0, Math.floor(primary.vramMb ?? 0));
    const reservedOsHeadroomMb = Math.min(2048, Math.max(512, Math.ceil(dedicatedVramMb * 0.12)));
    const recommendedVramBudgetMb = Math.max(0, dedicatedVramMb - reservedOsHeadroomMb);
    const rocmOk = primary.rocmAvailable === true;
    const vulkanOk = primary.vulkanAvailable !== false;
    const canTrain = rocmOk && dedicatedVramMb >= 8192;
    const inferenceBackends: InferenceBackend[] = rocmOk
      ? vulkanOk
        ? ['rocm', 'vulkan', 'cpu']
        : ['rocm', 'cpu']
      : vulkanOk
        ? ['vulkan', 'cpu']
        : ['cpu'];
    return {
      hardwareClass: 'amd-rocm-discrete',
      gpuVendor: 'amd',
      gpuModel: primary.model,
      ...(primary.driverVersion ? { driverVersion: primary.driverVersion } : {}),
      osPlatform,
      totalRamMb,
      dedicatedVramMb,
      unifiedMemory: false,
      recommendedVramBudgetMb,
      reservedOsHeadroomMb,
      inferenceBackends,
      defaultInferenceBackend: inferenceBackends[0]!,
      trainingSupport: canTrain
        ? {
            localSupported: true,
            preferredBackend: 'rocm-peft',
            supportedBackends: ['rocm-peft', 'notebook-only'],
            notebookExportAlwaysAvailable: true,
            neverSilentCloudFallback: true,
          }
        : {
            localSupported: false,
            preferredBackend: 'notebook-only',
            supportedBackends: ['notebook-only'],
            unsupportedReason: !rocmOk
              ? 'ROCm runtime not detected on discrete AMD GPU; local training disabled.'
              : `Dedicated VRAM (${dedicatedVramMb} MB) is below the 8192 MB minimum for local ROCm PEFT training.`,
            notebookExportAlwaysAvailable: true,
            neverSilentCloudFallback: true,
          },
      recommendedQuantizations: pickRecommendedQuantizations(recommendedVramBudgetMb),
      studioRuntimes,
    };
  }

  // 5. CPU-only fallback (never silently switches to cloud)
  const reservedOsHeadroomMb = computeUnifiedHeadroomMb(totalRamMb);
  const recommendedVramBudgetMb = Math.max(0, totalRamMb - reservedOsHeadroomMb);
  return {
    hardwareClass: 'cpu-only',
    gpuVendor: primary?.vendor ?? 'none',
    gpuModel: primary?.model ?? 'CPU-only',
    osPlatform,
    totalRamMb,
    dedicatedVramMb: 0,
    unifiedMemory: false,
    recommendedVramBudgetMb,
    reservedOsHeadroomMb,
    inferenceBackends: ['cpu'],
    defaultInferenceBackend: 'cpu',
    trainingSupport: {
      localSupported: false,
      preferredBackend: 'notebook-only',
      supportedBackends: ['notebook-only'],
      unsupportedReason:
        'No supported CUDA, ROCm, or Apple Silicon Metal GPU detected for local fine-tuning. Export a Colab/Kaggle notebook explicitly when ready.',
      notebookExportAlwaysAvailable: true,
      neverSilentCloudFallback: true,
    },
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
 * Estimates model weights + KV-cache memory against the profiled safe budget and
 * returns `LOCAL_MODEL_MEMORY_EXCEEDED` when the plan would starve the GPU/OS.
 */
export function computeSafeModelMemoryPlan(
  profile: HardwareProfile,
  paramsBillions: number,
  quant: QuantizationFormat,
  contextTokens: number,
): SafeModelMemoryPlan {
  const params = Math.max(0.1, Number.isFinite(paramsBillions) ? paramsBillions : 0.1);
  const ctx = Math.max(256, Math.floor(Number.isFinite(contextTokens) ? contextTokens : 4096));
  const bytesPerParam = BYTES_PER_PARAM_BY_QUANT[quant];

  // 1e9 * bytes / (1024*1024) = ~953.674 MB per billion bytes, plus ~10% runtime overhead.
  const estimatedModelMb = Math.ceil(params * bytesPerParam * 953.674 * 1.1);
  // Conservative KV-cache estimate (~0.06–0.28 MB/token scaled by parameter size).
  const kvMbPer1kTokens = Math.max(24, Math.ceil(params * 4.5));
  const estimatedKvCacheMb = Math.ceil((ctx / 1024) * kvMbPer1kTokens);
  const totalEstimatedMb = estimatedModelMb + estimatedKvCacheMb;
  const budgetMb = profile.recommendedVramBudgetMb;

  if (totalEstimatedMb > budgetMb) {
    return {
      fits: false,
      estimatedModelMb,
      estimatedKvCacheMb,
      totalEstimatedMb,
      budgetMb,
      code: LOCAL_MODEL_MEMORY_EXCEEDED_CODE,
      reason: `Estimated ${totalEstimatedMb} MB (${estimatedModelMb} MB weights + ${estimatedKvCacheMb} MB KV cache for ${ctx} ctx) exceeds safe budget of ${budgetMb} MB on ${profile.hardwareClass}.`,
    };
  }

  return {
    fits: true,
    estimatedModelMb,
    estimatedKvCacheMb,
    totalEstimatedMb,
    budgetMb,
  };
}
