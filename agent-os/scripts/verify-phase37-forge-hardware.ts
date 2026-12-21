// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.2.0 Verification Gate (`AO-37B`) — Live Hardware Probe & Profiler hardening:
 * 1. Linux sysfs AMD Strix Halo (Radeon 8060S, gfx1151) with ROCm → measured VRAM + GTT budget, rocm-peft
 * 2. Same host without ROCm → Vulkan inference only, training refused with a precise reason
 * 3. Windows NVIDIA via nvidia-smi → CUDA with measured budget
 * 4. Windows Strix Halo via CIM JSON (AdapterRAM 0xFFFFFFFF) → budget never taken from AdapterRAM
 * 5. macOS arm64 via system_profiler JSON → MLX
 * 6. Timeouts / ENOENT / garbage output / throwing seams → never throws, probeErrors, CPU-only
 * 7. Cache TTL, refresh and single in-flight probe
 * 8. Memory plan whitelist + fail-closed validation (no NaN anywhere)
 * 9. Real `probeHardware()` on this machine resolves within 10 s
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOCAL_MODEL_DISK_INSUFFICIENT_CODE,
  LOCAL_MODEL_MEMORY_EXCEEDED_CODE,
  LOCAL_MODEL_PLAN_INVALID_CODE,
  SUPPORTED_QUANTIZATION_FORMATS,
  computeSafeModelMemoryPlan,
  createHardwareProbeCache,
  defaultHardwareProbeCache,
  detectHardwareProfile,
  detectHardwareProfileLive,
  detectModelArtifactFormat,
  isSupportedQuantizationFormat,
  parseNvidiaSmiCsv,
  probeHardware,
  type HardwareProbeOptions,
  type HardwareProfile,
  type ProbeExecFile,
  type ProbeExecOptions,
  type QuantizationFormat,
} from '@agent-os/providers';
import {
  FORGE_CROSS_DEVICE_EXTRAPOLATION_CODE,
  FORGE_DOWNLOAD_CHECKSUM_MISMATCH_CODE,
  assertNoCrossDeviceExtrapolation,
  evaluateIndependentCompletionReward,
  verifyAppliedTuningParameters,
  FORGE_DOWNLOAD_CONSENT_REQUIRED_CODE,
  FORGE_OFFLINE_NETWORK_DISABLED_CODE,
  FORGE_UNSUPPORTED_MODEL_FORMAT_CODE,
  ForgeError,
  LocalModelStore,
} from '@agent-os/forge';
import { planAdapterMergeAndQuantize } from '@agent-os/forge';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack : err);
  }
}

// ── Fakes ───────────────────────────────────────────────────────────────────

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

function errnoError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

interface FakeFs {
  files: Record<string, string>;
  dirs: Record<string, string[]>;
  /** Extra paths that exist (device nodes, directories, binaries). */
  paths?: string[];
  readErrors?: Record<string, string>;
  readdirErrors?: Record<string, string>;
}

function fsSeams(fs: FakeFs): Pick<HardwareProbeOptions, 'readFileImpl' | 'readdirImpl' | 'pathExistsImpl'> {
  const existing = new Set<string>([...Object.keys(fs.files), ...Object.keys(fs.dirs), ...(fs.paths ?? [])]);
  return {
    readFileImpl: async (p) => {
      const errCode = fs.readErrors?.[p];
      if (errCode) throw errnoError(errCode, `${errCode}: ${p}`);
      if (!(p in fs.files)) throw errnoError('ENOENT', `ENOENT: ${p}`);
      return fs.files[p]!;
    },
    readdirImpl: async (p) => {
      const errCode = fs.readdirErrors?.[p];
      if (errCode) throw errnoError(errCode, `${errCode}: ${p}`);
      if (!(p in fs.dirs)) throw errnoError('ENOENT', `ENOENT: ${p}`);
      return [...fs.dirs[p]!];
    },
    pathExistsImpl: async (p) => existing.has(p),
  };
}

interface ExecCall {
  file: string;
  args: readonly string[];
  options: ProbeExecOptions;
}

type ExecHandler = (args: readonly string[]) => Promise<string> | string;

function fakeExec(handlers: Record<string, ExecHandler>, calls: ExecCall[]): ProbeExecFile {
  return async (file, args, options) => {
    calls.push({ file, args: [...args], options });
    const base = file.split(/[\\/]/).pop()!.replace(/\.exe$/i, '');
    const handler = handlers[base];
    if (!handler) throw errnoError('ENOENT', `spawn ${file} ENOENT`);
    return { stdout: await handler(args), stderr: '' };
  };
}

function assertSafeExecCalls(calls: readonly ExecCall[]): void {
  for (const c of calls) {
    assert.ok(Array.isArray(c.args), 'argv must be an array');
    assert.ok(c.options.timeout > 0 && c.options.timeout <= 8_000, `timeout bounded for ${c.file}`);
    assert.ok(c.options.maxBuffer > 0 && c.options.maxBuffer <= 4 * MIB, `maxBuffer capped for ${c.file}`);
    assert.equal(c.options.windowsHide, true);
    assert.equal((c.options as unknown as { shell?: unknown }).shell, undefined, 'no shell option');
    assert.equal(c.options.env.OPENAI_API_KEY, undefined, 'secrets never reach probe subprocesses');
    assert.equal(c.options.env.GH_TOKEN, undefined, 'secrets never reach probe subprocesses');
    assert.equal(c.options.env.LC_ALL, 'C');
  }
}

/** Recursively asserts that every number in a JSON-able value is finite. */
function assertAllFinite(value: unknown, where = 'value'): void {
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${where} must be finite (got ${value})`);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => assertAllFinite(v, `${where}[${i}]`));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) assertAllFinite(v, `${where}.${k}`);
  }
}

const SECRET_ENV = { OPENAI_API_KEY: 'sk-test-not-real', GH_TOKEN: 'ghp_test_not_real' };

const STRIX_CPUINFO =
  'processor\t: 0\nvendor_id\t: AuthenticAMD\ncpu family\t: 26\nmodel name\t: AMD RYZEN AI MAX+ 395 w/ Radeon 8060S\nflags\t\t: fpu\n';

const ROCMINFO_GFX1151 = `ROCk module is loaded
*******
Agent 2
*******
  Name:                    gfx1151
  Marketing Name:          AMD Radeon Graphics
  Device Type:             GPU
`;

const VULKANINFO_STRIX = `Devices:
========
GPU0:
\tapiVersion         = 1.4.305
\tdeviceName         = AMD Radeon Graphics (RADV GFX1151)
GPU1:
\tdeviceName         = llvmpipe (LLVM 19.1.7, 256 bits)
`;

function linuxStrixFs(withRocm: boolean, opts: { kfdOnly?: boolean; vulkaninfo?: boolean } = {}): FakeFs {
  const base = '/sys/class/drm/card1/device';
  const paths = ['/usr/lib/x86_64-linux-gnu/libvulkan.so.1', '/usr/bin/llama-server', '/home/dev/.local/bin/uv'];
  if (opts.vulkaninfo !== false) paths.push('/usr/bin/vulkaninfo');
  if (withRocm || opts.kfdOnly) paths.push('/dev/kfd');
  if (withRocm) paths.push('/opt/rocm', '/opt/rocm/bin/rocminfo');
  return {
    files: {
      '/proc/cpuinfo': STRIX_CPUINFO,
      [`${base}/vendor`]: '0x1002\n',
      [`${base}/device`]: '0x1586\n',
      [`${base}/revision`]: '0xc1\n',
      [`${base}/mem_info_vram_total`]: `${512 * MIB}\n`,
      [`${base}/mem_info_gtt_total`]: `${32 * GIB}\n`,
    },
    dirs: {
      '/sys/class/drm': ['card1', 'card1-DP-1', 'renderD128', 'version'],
      '/usr/share/vulkan/icd.d': ['radeon_icd.x86_64.json', 'lvp_icd.x86_64.json'],
    },
    paths,
  };
}

const LINUX_ENV = { PATH: '/usr/bin:/opt/rocm/bin:/home/dev/.local/bin', HOME: '/home/dev', ...SECRET_ENV };

function linuxStrixExec(calls: ExecCall[]): ProbeExecFile {
  return fakeExec({ rocminfo: () => ROCMINFO_GFX1151, vulkaninfo: () => VULKANINFO_STRIX }, calls);
}

const WIN_ENV = {
  PATH: 'C:\\Windows\\System32;C:\\Windows',
  PATHEXT: '.COM;.EXE;.BAT;.CMD',
  SystemRoot: 'C:\\Windows',
  ...SECRET_ENV,
};
const WIN_PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

function expectedUnifiedBudget(vramMb: number, sharedMb: number, totalRamMb: number): number {
  const pool = vramMb + sharedMb;
  const headroom = Math.max(2048, Math.ceil(pool * 0.1));
  const osReserve = Math.max(4096, Math.ceil(totalRamMb * 0.1));
  return Math.min(pool - headroom, vramMb + totalRamMb - osReserve);
}

async function main(): Promise<void> {
  console.log('verify-phase37-forge-hardware — live hardware probe & profiler hardening\n');

  await check('Linux Strix Halo (sysfs 0x1002:0x1586, 512 MB VRAM + 32 GB GTT, /dev/kfd + ROCm) → strix-halo, measured budget, rocm-peft', async () => {
    const calls: ExecCall[] = [];
    const probe = await probeHardware({
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 65_024,
      env: LINUX_ENV,
      execFileImpl: linuxStrixExec(calls),
      ...fsSeams(linuxStrixFs(true)),
    });
    assert.deepEqual(probe.probeErrors, []);
    assert.equal(probe.cpuModel, 'AMD RYZEN AI MAX+ 395 w/ Radeon 8060S');
    assert.equal(probe.gpus.length, 1);
    const gpu = probe.gpus[0]!;
    assert.equal(gpu.vendor, 'amd');
    assert.equal(gpu.pciDeviceId, '0x1586');
    assert.equal(gpu.vramMb, 512);
    assert.equal(gpu.sharedMemoryMb, 32_768);
    assert.equal(gpu.sharedMemorySource, 'amdgpu-gtt');
    assert.equal(gpu.memorySource, 'sysfs');
    assert.equal(gpu.rocmAvailable, true);
    assert.equal(gpu.vulkanAvailable, true);
    assert.equal(gpu.gfxTarget, 'gfx1151');
    assert.deepEqual(probe.evidence.rocm.gfxTargets, ['gfx1151']);
    assert.deepEqual(probe.evidence.vulkan.devices, ['AMD Radeon Graphics (RADV GFX1151)'], 'llvmpipe excluded');
    assert.deepEqual(probe.installedRuntimes, ['llama-server']);
    assert.equal(probe.uvAvailable, true);
    assert.ok(!Number.isNaN(Date.parse(probe.probedAt)));
    assertSafeExecCalls(calls);
    assert.ok(calls.some((c) => c.file === '/opt/rocm/bin/rocminfo'));
    assert.ok(calls.some((c) => c.file === '/usr/bin/vulkaninfo' && c.args.join(' ') === '--summary'));

    const profile = detectHardwareProfile(probe);
    assert.equal(profile.hardwareClass, 'amd-strix-halo-unified');
    assert.equal(profile.unifiedMemory, true);
    assert.equal(profile.budgetSource, 'measured');
    assert.equal(profile.dedicatedVramMb, 512);
    assert.equal(profile.sharedGpuMemoryMb, 32_768);
    assert.equal(profile.recommendedVramBudgetMb, expectedUnifiedBudget(512, 32_768, 65_024));
    assert.equal(profile.recommendedVramBudgetMb, 29_952);
    assert.equal(profile.reservedOsHeadroomMb, 512 + 32_768 - 29_952);
    assert.ok(profile.recommendedVramBudgetMb < 65_024 * 0.8, 'never the old blind 80% of RAM');
    assert.deepEqual(profile.inferenceBackends, ['rocm', 'vulkan', 'cpu']);
    assert.equal(profile.defaultInferenceBackend, 'rocm');
    assert.deepEqual(profile.backendEvidence, { rocm: true, vulkan: true, cuda: false, mlx: false });
    assert.equal(profile.gfxTarget, 'gfx1151');
    assert.equal(profile.trainingSupport.localSupported, true);
    assert.equal(profile.trainingSupport.preferredBackend, 'rocm-peft');
    assert.equal(profile.trainingSupport.pythonEnvironmentCheck, 'deferred-to-training-worker');
    assert.equal(profile.trainingSupport.uvDetected, true);
    assert.equal(profile.trainingSupport.neverSilentCloudFallback, true);
    assert.deepEqual(profile.detectedRuntimes, ['llama-server']);
    assertAllFinite(profile, 'profile');
  });

  await check('Linux Strix Halo without ROCm → Vulkan inference only, training refused with a precise reason (incl. /dev/kfd-only and ICD-only Vulkan)', async () => {
    const calls: ExecCall[] = [];
    const probe = await probeHardware({
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 65_024,
      env: LINUX_ENV,
      execFileImpl: linuxStrixExec(calls),
      ...fsSeams(linuxStrixFs(false)),
    });
    assert.deepEqual(probe.probeErrors, []);
    assert.equal(probe.gpus[0]!.rocmAvailable, false);
    assert.ok(!calls.some((c) => c.file.endsWith('rocminfo')), 'rocminfo not run when absent');
    const profile = detectHardwareProfile(probe);
    assert.equal(profile.hardwareClass, 'amd-strix-halo-unified');
    assert.equal(profile.budgetSource, 'measured');
    assert.deepEqual(profile.inferenceBackends, ['vulkan', 'cpu']);
    assert.equal(profile.defaultInferenceBackend, 'vulkan');
    assert.equal(profile.backendEvidence.rocm, false);
    assert.equal(profile.trainingSupport.localSupported, false);
    assert.equal(profile.trainingSupport.preferredBackend, 'notebook-only');
    const reason = profile.trainingSupport.unsupportedReason ?? '';
    assert.ok(reason.startsWith('AMD Radeon 8060S / 8050S Graphics (Strix Halo) found but ROCm runtime not detected'), reason);
    assert.ok(reason.includes('Vulkan inference only'), reason);
    assert.ok(!/cloud fallback\)/.test(reason) || reason.includes('no silent cloud fallback'), reason);

    // /dev/kfd present but no ROCm user space; Vulkan evidence only from loader + radeon ICD.
    const kfdOnly = detectHardwareProfile(
      await probeHardware({
        platform: 'linux',
        arch: 'x64',
        totalRamMb: 65_024,
        env: LINUX_ENV,
        execFileImpl: linuxStrixExec([]),
        ...fsSeams(linuxStrixFs(false, { kfdOnly: true, vulkaninfo: false })),
      }),
    );
    assert.deepEqual(kfdOnly.inferenceBackends, ['vulkan', 'cpu']);
    assert.ok(kfdOnly.trainingSupport.unsupportedReason?.includes('/dev/kfd present, but no ROCm user space'));

    // No Vulkan evidence at all → no 'vulkan' backend is claimed.
    const noVulkanFs = linuxStrixFs(false, { vulkaninfo: false });
    noVulkanFs.paths = noVulkanFs.paths!.filter((p) => !p.includes('libvulkan'));
    const noVulkan = detectHardwareProfile(
      await probeHardware({ platform: 'linux', arch: 'x64', totalRamMb: 65_024, env: LINUX_ENV, execFileImpl: linuxStrixExec([]), ...fsSeams(noVulkanFs) }),
    );
    assert.deepEqual(noVulkan.inferenceBackends, ['cpu']);
    assert.ok(noVulkan.trainingSupport.unsupportedReason?.includes('CPU inference only'));
  });

  await check('Windows NVIDIA via nvidia-smi → CUDA with measured budget (CIM AdapterRAM ignored)', async () => {
    const calls: ExecCall[] = [];
    const exec = fakeExec(
      {
        'nvidia-smi': () => 'NVIDIA GeForce RTX 4090, 24564, 560.94\r\n',
        powershell: () =>
          JSON.stringify({
            controllers: {
              Name: 'NVIDIA GeForce RTX 4090',
              AdapterRAM: 4293918720,
              DriverVersion: '32.0.15.6094',
              PNPDeviceID: 'PCI\\VEN_10DE&DEV_2684&SUBSYS_16F310DE&REV_A1\\4&1234',
            },
            registry: [],
          }),
      },
      calls,
    );
    const probe = await probeHardware({
      platform: 'win32',
      arch: 'x64',
      totalRamMb: 65_536,
      cpuModel: 'AMD Ryzen 9 7950X 16-Core Processor',
      env: WIN_ENV,
      execFileImpl: exec,
      ...fsSeams({
        files: {},
        dirs: {},
        paths: ['C:\\Windows\\System32\\nvidia-smi.exe', WIN_PS, 'C:\\Windows\\System32\\vulkan-1.dll'],
      }),
    });
    assert.deepEqual(probe.probeErrors, []);
    assertSafeExecCalls(calls);
    const ps = calls.find((c) => c.file === WIN_PS);
    assert.ok(ps, 'powershell invoked by absolute System32 path');
    assert.deepEqual(ps!.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
    assert.ok(ps!.args[3]!.includes('Win32_VideoController'));
    const smi = calls.find((c) => c.file.endsWith('nvidia-smi.exe'));
    assert.deepEqual(smi!.args, ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader,nounits']);
    assert.equal(probe.gpus.length, 1, 'nvidia-smi entry replaces the CIM NVIDIA entry');

    const profile = detectHardwareProfile(probe);
    assert.equal(profile.hardwareClass, 'nvidia-cuda');
    assert.equal(profile.budgetSource, 'measured');
    assert.equal(profile.dedicatedVramMb, 24_564);
    assert.equal(profile.recommendedVramBudgetMb, 24_564 - 2048);
    assert.equal(profile.driverVersion, '560.94');
    assert.deepEqual(profile.inferenceBackends, ['cuda', 'vulkan', 'cpu']);
    assert.equal(profile.trainingSupport.localSupported, true);
    assert.equal(profile.trainingSupport.preferredBackend, 'unsloth-cuda');

    // NVIDIA seen only via CIM (no nvidia-smi) → no CUDA claim, no budget from capped AdapterRAM.
    const noSmi = detectHardwareProfile(
      await probeHardware({
        platform: 'win32',
        arch: 'x64',
        totalRamMb: 65_536,
        cpuModel: 'x',
        env: WIN_ENV,
        execFileImpl: exec,
        ...fsSeams({ files: {}, dirs: {}, paths: [WIN_PS] }),
      }),
    );
    assert.equal(noSmi.hardwareClass, 'nvidia-cuda');
    assert.equal(noSmi.backendEvidence.cuda, false);
    assert.deepEqual(noSmi.inferenceBackends, ['cpu']);
    assert.equal(noSmi.recommendedVramBudgetMb, 0);
    assert.equal(noSmi.budgetSource, 'estimated');
    assert.ok(noSmi.trainingSupport.unsupportedReason?.includes('CUDA driver was not detected'));
  });

  await check('Windows Strix Halo via CIM JSON (AdapterRAM 4294967295) → strix-halo, budget never taken from AdapterRAM', async () => {
    const controller = {
      Name: 'AMD Radeon(TM) 8060S Graphics',
      AdapterRAM: 4294967295,
      DriverVersion: '32.0.13031.3015',
      PNPDeviceID: 'PCI\\VEN_1002&DEV_1586&SUBSYS_00000000&REV_C1\\3&11583659&0&41',
    };
    const base = {
      platform: 'win32' as const,
      arch: 'x64',
      totalRamMb: 65_536,
      cpuModel: 'AMD RYZEN AI MAX+ 395 w/ Radeon 8060S',
      env: WIN_ENV,
      ...fsSeams({ files: {}, dirs: {}, paths: [WIN_PS, 'C:\\Windows\\System32\\vulkan-1.dll'] }),
    };
    // Bare Win32_VideoController object (the documented CIM command shape).
    const probe = await probeHardware({ ...base, execFileImpl: fakeExec({ powershell: () => JSON.stringify(controller) }, []) });
    assert.deepEqual(probe.probeErrors, []);
    const gpu = probe.gpus[0]!;
    assert.equal(gpu.adapterRamCapped, true);
    assert.equal(gpu.vramMb, undefined, 'capped AdapterRAM is discarded');
    assert.equal(gpu.unifiedMemory, true);
    const profile = detectHardwareProfile(probe);
    assert.equal(profile.hardwareClass, 'amd-strix-halo-unified');
    assert.equal(profile.budgetSource, 'estimated');
    assert.equal(profile.recommendedVramBudgetMb, 32_768, 'conservative 50% of RAM when unmeasured');
    assert.notEqual(profile.recommendedVramBudgetMb, 4095);
    assert.equal(profile.dedicatedVramMb, 0);
    assert.deepEqual(profile.inferenceBackends, ['vulkan', 'cpu']);
    assert.equal(profile.trainingSupport.localSupported, false);
    assert.ok(profile.trainingSupport.unsupportedReason?.includes('HIP SDK'));

    // Wrapped shape with registry qwMemorySize (16 GB VGM) → measured dedicated + WDDM shared.
    const measured = detectHardwareProfile(
      await probeHardware({
        ...base,
        totalRamMb: 49_152,
        execFileImpl: fakeExec(
          {
            powershell: () =>
              JSON.stringify({
                controllers: [controller],
                registry: [
                  {
                    DriverDesc: 'AMD Radeon(TM) 8060S Graphics',
                    MatchingDeviceId: 'pci\\ven_1002&dev_1586&rev_c1',
                    'HardwareInformation.qwMemorySize': 16 * GIB,
                  },
                ],
              }),
          },
          [],
        ),
      }),
    );
    assert.equal(measured.budgetSource, 'measured');
    assert.equal(measured.dedicatedVramMb, 16_384);
    assert.equal(measured.sharedGpuMemoryMb, 24_576);
    assert.equal(measured.recommendedVramBudgetMb, expectedUnifiedBudget(16_384, 24_576, 49_152));

    // Small (uncapped) AdapterRAM on the APU is still never used for the unified budget.
    const small = detectHardwareProfile(
      await probeHardware({ ...base, execFileImpl: fakeExec({ powershell: () => JSON.stringify([{ ...controller, AdapterRAM: 536870912 }]) }, []) }),
    );
    assert.equal(small.budgetSource, 'estimated');
    assert.equal(small.recommendedVramBudgetMb, 32_768);
  });

  await check('macOS arm64 via system_profiler JSON → apple-silicon-mlx with Metal working-set budget', async () => {
    const calls: ExecCall[] = [];
    const probe = await probeHardware({
      platform: 'darwin',
      arch: 'arm64',
      totalRamMb: 36_864,
      cpuModel: 'Apple M3 Max',
      env: { PATH: '/usr/bin:/opt/homebrew/bin', HOME: '/Users/dev', ...SECRET_ENV },
      execFileImpl: fakeExec(
        {
          system_profiler: () =>
            JSON.stringify({
              SPDisplaysDataType: [
                {
                  _name: 'Apple M3 Max',
                  sppci_model: 'Apple M3 Max',
                  spdisplays_vendor: 'sppci_vendor_Apple',
                  sppci_cores: '40',
                  spdisplays_mtlgpufamilysupport: 'spdisplays_metal3',
                },
              ],
            }),
        },
        calls,
      ),
      ...fsSeams({ files: {}, dirs: {}, paths: ['/opt/homebrew/bin/ollama', '/opt/homebrew/bin/mlx_lm.server', '/Users/dev/.lmstudio/bin/lms'] }),
    });
    assert.deepEqual(probe.probeErrors, []);
    assertSafeExecCalls(calls);
    assert.equal(calls[0]!.file, '/usr/sbin/system_profiler');
    assert.equal(calls[0]!.options.timeout, 8_000);
    assert.deepEqual(probe.installedRuntimes, ['ollama', 'lmstudio', 'mlx-lm']);
    const profile = detectHardwareProfile(probe);
    assert.equal(profile.hardwareClass, 'apple-silicon-mlx');
    assert.equal(profile.defaultInferenceBackend, 'mlx');
    assert.equal(profile.recommendedVramBudgetMb, Math.floor(36_864 * 0.75));
    assert.equal(profile.budgetSource, 'measured');
    assert.equal(profile.trainingSupport.preferredBackend, 'mlx-lora');
    assert.deepEqual(profile.studioRuntimes, ['ollama', 'lmstudio', 'mlx-lm']);
  });

  await check('Timeouts, ENOENT, garbage output and throwing seams → never throws, probeErrors populated, cpu-only', async () => {
    // Linux: nvidia-smi times out, vulkaninfo vanished (ENOENT), DRM unreadable, cpuinfo garbage.
    const linux = await probeHardware({
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 16_384,
      cpuModel: 'Fallback CPU',
      env: LINUX_ENV,
      execFileImpl: async (file) => {
        if (file.endsWith('nvidia-smi')) throw Object.assign(new Error('spawnSync nvidia-smi ETIMEDOUT'), { killed: true, signal: 'SIGKILL' });
        throw errnoError('ENOENT', `spawn ${file} ENOENT`);
      },
      ...fsSeams({
        files: { '/proc/cpuinfo': '\u0000\u0001garbage' },
        dirs: {},
        paths: ['/usr/bin/nvidia-smi', '/usr/bin/vulkaninfo'],
        readdirErrors: { '/sys/class/drm': 'EACCES' },
      }),
    });
    assert.ok(linux.probeErrors.some((e) => e === 'nvidia-smi: timed out'), JSON.stringify(linux.probeErrors));
    assert.ok(linux.probeErrors.some((e) => e.startsWith('read /sys/class/drm: EACCES')), JSON.stringify(linux.probeErrors));
    assert.ok(!linux.probeErrors.some((e) => e.includes('ENOENT')), 'ENOENT is normal, not an error');
    assert.equal(linux.cpuModel, 'Fallback CPU');
    assert.equal(detectHardwareProfile(linux).hardwareClass, 'cpu-only');

    // Windows: garbage PowerShell JSON + unparseable nvidia-smi output.
    const win = await probeHardware({
      platform: 'win32',
      arch: 'x64',
      totalRamMb: 16_384,
      cpuModel: 'x',
      env: WIN_ENV,
      execFileImpl: fakeExec({ powershell: () => '<<< not json', 'nvidia-smi': () => 'NVIDIA-SMI has failed\n' }, []),
      ...fsSeams({ files: {}, dirs: {}, paths: [WIN_PS, 'C:\\Windows\\System32\\nvidia-smi.exe'] }),
    });
    assert.ok(win.probeErrors.includes('powershell Win32_VideoController: invalid JSON output'));
    assert.ok(win.probeErrors.includes('nvidia-smi: unparseable output'));
    assert.equal(win.gpus.length, 0);
    assert.equal(detectHardwareProfile(win).hardwareClass, 'cpu-only');

    // Hanging subprocess seam → bounded by the guard timer.
    const started = Date.now();
    const hung = await probeHardware({
      platform: 'win32',
      arch: 'x64',
      totalRamMb: 8192,
      cpuModel: 'x',
      env: WIN_ENV,
      commandTimeoutMs: 50,
      execFileImpl: () => new Promise(() => undefined),
      ...fsSeams({ files: {}, dirs: {}, paths: [WIN_PS] }),
    });
    assert.ok(Date.now() - started < 3_000, 'hung subprocess bounded');
    assert.ok(hung.probeErrors.includes('powershell Win32_VideoController: timed out'));

    // Seams that throw synchronously, and a throwing clock → still resolves with an error entry.
    const exploding = await probeHardware({
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 8192,
      env: LINUX_ENV,
      execFileImpl: () => {
        throw new Error('boom-exec');
      },
      readFileImpl: () => {
        throw new Error('boom-read');
      },
      readdirImpl: () => {
        throw new Error('boom-readdir');
      },
      pathExistsImpl: () => {
        throw new Error('boom-exists');
      },
      now: () => {
        throw new Error('boom-clock');
      },
    });
    assert.ok(exploding.probeErrors.length > 0);
    assert.equal(exploding.gpus.length, 0);
    assert.equal(detectHardwareProfile(exploding).hardwareClass, 'cpu-only');

    assert.deepEqual(parseNvidiaSmiCsv('garbage\n, , \nNVIDIA X, NaN, 1\n'), []);
  });

  await check('Cache: TTL reuse, refresh bypass, single in-flight probe, no shared-cache pollution by injected probes', async () => {
    let clock = 1_000_000;
    let smiRuns = 0;
    const cache = createHardwareProbeCache();
    const opts: HardwareProbeOptions = {
      cache,
      now: () => clock,
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 32_768,
      env: LINUX_ENV,
      execFileImpl: async () => {
        smiRuns++;
        await new Promise((r) => setTimeout(r, 30));
        return { stdout: 'NVIDIA RTX A4000, 16376, 550.54.14\n', stderr: '' };
      },
      ...fsSeams({ files: {}, dirs: {}, paths: ['/usr/bin/nvidia-smi'] }),
    };
    const [a, b, c] = await Promise.all([probeHardware(opts), probeHardware(opts), probeHardware(opts)]);
    assert.equal(smiRuns, 1, 'concurrent callers share one in-flight probe');
    assert.deepEqual(a, b);
    assert.deepEqual(b, c);
    (a.gpus as unknown[]).length = 0; // mutating a returned result must not corrupt the cache
    clock += 30_000;
    const d = await probeHardware(opts);
    assert.equal(smiRuns, 1, 'within TTL → cached');
    assert.equal(d.gpus.length, 1);
    clock += 31_000;
    await probeHardware(opts);
    assert.equal(smiRuns, 2, 'TTL (60 s) expired → re-probe');
    await probeHardware({ ...opts, refresh: true });
    assert.equal(smiRuns, 3, 'refresh bypasses the cache');
    await probeHardware({ ...opts, ttlMs: 0 });
    assert.equal(smiRuns, 4, 'ttlMs 0 → no reuse');

    const before = defaultHardwareProbeCache.entry;
    const { cache: _omit, ...noCache } = opts;
    await probeHardware(noCache);
    await probeHardware(noCache);
    assert.equal(smiRuns, 6, 'injected probes without an explicit cache are never cached');
    assert.equal(defaultHardwareProbeCache.entry, before, 'shared process cache untouched by injected probes');
  });

  await check('Memory plan: quant whitelist + fail-closed on unknown quant / NaN RAM / bad params, never NaN', () => {
    assert.deepEqual([...SUPPORTED_QUANTIZATION_FORMATS], ['IQ4_XS', 'Q4_K_M', 'Q8_0', 'BF16']);
    assert.equal(isSupportedQuantizationFormat('Q4_K_M'), true);
    assert.equal(isSupportedQuantizationFormat('Q3_K_S'), false);
    assert.equal(isSupportedQuantizationFormat(undefined), false);

    const strix = detectHardwareProfile({
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 65_536,
      cpuModel: 'AMD Ryzen AI MAX+ 395',
      gpus: [{ vendor: 'amd', model: 'Radeon 8060S', unifiedMemory: true, vulkanAvailable: true, rocmAvailable: true }],
    });
    const good = planAdapterMergeAndQuantize(strix, 32, 'Q4_K_M', 8192);
    assert.equal(good.fits, true);
    assertAllFinite(good, 'good');

    const nanRam: HardwareProfile = { ...strix, totalRamMb: Number.NaN };
    const cases: Array<[string, ReturnType<typeof computeSafeModelMemoryPlan>]> = [
      ['unknown quant', planAdapterMergeAndQuantize(strix, 8, 'Q3_FAKE' as QuantizationFormat, 4096)],
      ['NaN RAM', planAdapterMergeAndQuantize(nanRam, 8, 'Q4_K_M', 4096)],
      ['NaN budget', computeSafeModelMemoryPlan({ ...strix, recommendedVramBudgetMb: Number.NaN }, 8, 'Q4_K_M', 4096)],
      ['zero budget', computeSafeModelMemoryPlan({ ...strix, recommendedVramBudgetMb: 0 }, 1, 'IQ4_XS', 512)],
      ['negative params', planAdapterMergeAndQuantize(strix, -7, 'Q4_K_M', 4096)],
      ['zero params', computeSafeModelMemoryPlan(strix, 0, 'Q4_K_M', 4096)],
      ['NaN params', computeSafeModelMemoryPlan(strix, Number.NaN, 'Q4_K_M', 4096)],
      ['Infinity params', computeSafeModelMemoryPlan(strix, Number.POSITIVE_INFINITY, 'Q4_K_M', 4096)],
      ['NaN ctx', computeSafeModelMemoryPlan(strix, 8, 'Q4_K_M', Number.NaN)],
      ['negative ctx', computeSafeModelMemoryPlan(strix, 8, 'Q4_K_M', -1)],
    ];
    for (const [label, plan] of cases) {
      assert.equal(plan.fits, false, `${label} must not fit`);
      assert.equal(plan.code, LOCAL_MODEL_PLAN_INVALID_CODE, `${label} code`);
      assert.ok(plan.reason && plan.reason.length > 0, `${label} reason`);
      assertAllFinite(plan, label);
      const { reason: _reason, ...numeric } = plan;
      const json = JSON.stringify(numeric);
      assert.ok(!json.includes('NaN') && !json.includes('null'), `${label} JSON has no NaN/null: ${json}`);
    }

    const over = computeSafeModelMemoryPlan(strix, 70, 'BF16', 32_768);
    assert.equal(over.fits, false);
    assert.equal(over.code, LOCAL_MODEL_MEMORY_EXCEEDED_CODE);

    // Classifier sanitises NaN input instead of propagating it.
    const nanProfile = detectHardwareProfile({
      platform: 'linux',
      arch: 'x64',
      totalRamMb: Number.NaN,
      cpuModel: 'x',
      gpus: [{ vendor: 'nvidia', model: 'GPU', vramMb: Number.NaN, cudaAvailable: true }],
    });
    assertAllFinite(nanProfile, 'nanProfile');
    assert.equal(nanProfile.budgetSource, 'estimated');
    assert.equal(nanProfile.trainingSupport.localSupported, false);
  });

  await check('Pure classifier keeps injected-input behavior and claims only evidenced backends', () => {
    const strixNoFlags = detectHardwareProfile({
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 65_536,
      cpuModel: 'AMD Ryzen AI MAX+ 395',
      gpus: [{ vendor: 'amd', model: 'Radeon 8060S', unifiedMemory: true }],
    });
    assert.equal(strixNoFlags.hardwareClass, 'amd-strix-halo-unified');
    assert.deepEqual(strixNoFlags.inferenceBackends, ['cpu'], 'no Vulkan/ROCm claimed without evidence');
    assert.equal(strixNoFlags.budgetSource, 'estimated');
    assert.equal(strixNoFlags.recommendedVramBudgetMb, 32_768);

    const cudaNoEvidence = detectHardwareProfile({
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 32_768,
      cpuModel: 'x',
      gpus: [{ vendor: 'nvidia', model: 'RTX 4090', vramMb: 24_576 }],
    });
    assert.ok(!cudaNoEvidence.inferenceBackends.includes('cuda'));
    assert.equal(cudaNoEvidence.trainingSupport.localSupported, false);

    // A discrete Radeon (with its own PCI id) in a Ryzen AI MAX box is not the Strix Halo iGPU.
    const dgpu = detectHardwareProfile({
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 65_536,
      cpuModel: 'AMD RYZEN AI MAX+ 395 w/ Radeon 8060S',
      gpus: [{ vendor: 'amd', model: 'AMD Radeon RX 7900 XTX', pciDeviceId: '0x744c', vramMb: 24_560, memorySource: 'sysfs', rocmAvailable: true, vulkanAvailable: true }],
    });
    assert.equal(dgpu.hardwareClass, 'amd-rocm-discrete');
    assert.equal(dgpu.trainingSupport.preferredBackend, 'rocm-peft');

    const darwinNoProbe = detectHardwareProfile({ platform: 'darwin', arch: 'arm64', totalRamMb: 16_384, cpuModel: 'Apple M2', gpus: [] });
    assert.equal(darwinNoProbe.hardwareClass, 'apple-silicon-mlx');
  });

  await check('Real probeHardware() / detectHardwareProfileLive() on this machine resolve without throwing within 10 s', async () => {
    const started = Date.now();
    const result = await Promise.race([
      probeHardware({ refresh: true }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('probeHardware exceeded 10 s')), 10_000).unref()),
    ]);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 10_000);
    assert.ok(Array.isArray(result.probeErrors));
    assert.ok(!Number.isNaN(Date.parse(result.probedAt)));
    assert.ok(result.totalRamMb > 0);
    const live = await detectHardwareProfileLive();
    assertAllFinite(live, 'live');
    assert.equal(live.trainingSupport.neverSilentCloudFallback, true);
    assert.equal(live.probe.probedAt, result.probedAt, 'second call served from the process cache');
    console.log(
      `    (this host: ${live.hardwareClass}, ${live.gpuModel}, budget ${live.recommendedVramBudgetMb} MB ${live.budgetSource}, ` +
        `backends ${live.inferenceBackends.join('+')}, probe ${elapsed} ms, errors ${result.probeErrors.length})`,
    );
  });

  await check('37.6.0-2: freeDiskMb plan breakdown, low-disk refusal, format detection & LocalModelStore import/download guards', async () => {
    const lowDiskProfile = detectHardwareProfile({
      platform: 'win32',
      arch: 'x64',
      totalRamMb: 65_536,
      cpuModel: 'AMD RYZEN AI MAX+ 395',
      freeDiskMb: 512,
      diskSource: 'injected',
      gpus: [{ vendor: 'amd', model: 'Radeon 8060S', unifiedMemory: true, vramMb: 4096, sharedMemoryMb: 32_768, memorySource: 'wddm-registry', sharedMemorySource: 'wddm-shared-policy', vulkanAvailable: true }],
    });
    assert.equal(lowDiskProfile.freeDiskMb, 512);
    assert.equal(lowDiskProfile.diskSource, 'injected');
    const diskFail = computeSafeModelMemoryPlan(lowDiskProfile, 7, 'Q4_K_M', 4096);
    assert.equal(diskFail.fits, false);
    assert.equal(diskFail.diskFits, false);
    assert.equal(diskFail.code, LOCAL_MODEL_DISK_INSUFFICIENT_CODE);
    assert.equal(diskFail.planningDataOnly, true);
    assert.ok((diskFail.weightsMb ?? 0) > 0 && (diskFail.contextActivationMb ?? 0) > 0 && (diskFail.diskRequiredMb ?? 0) > 512);

    const tmp = mkdtempSync(join(tmpdir(), 'aos-3760-models-'));
    try {
      // Format detection: GGUF, safetensors, MLX, unknown
      const ggufBuf = Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(32, 1)]);
      const ggufFile = join(tmp, 'tiny.gguf');
      writeFileSync(ggufFile, ggufBuf);
      assert.equal(detectModelArtifactFormat(ggufFile).format, 'gguf');

      const stHeader = Buffer.from(JSON.stringify({ tensor: { dtype: 'F16', shape: [1], data_offsets: [0, 2] } }), 'utf8');
      const stLen = Buffer.alloc(8);
      stLen.writeBigUInt64LE(BigInt(stHeader.length), 0);
      const stFile = join(tmp, 'tiny.safetensors');
      writeFileSync(stFile, Buffer.concat([stLen, stHeader, Buffer.from([0, 0])]));
      assert.equal(detectModelArtifactFormat(stFile).format, 'safetensors');

      const mlxDir = join(tmp, 'mlx-model');
      mkdirSync(mlxDir, { recursive: true });
      writeFileSync(join(mlxDir, 'config.json'), '{}');
      writeFileSync(join(mlxDir, 'weights.npz'), 'npz');
      assert.equal(detectModelArtifactFormat(mlxDir).format, 'mlx');

      const badFile = join(tmp, 'bad.bin');
      writeFileSync(badFile, 'NOT_A_MODEL');
      assert.equal(detectModelArtifactFormat(badFile).format, 'unknown');

      // LocalModelStore import (idempotent + unknown rejected)
      const store = new LocalModelStore(join(tmp, 'store'));
      assert.throws(
        () => store.importLocalModel({ sourcePath: badFile }),
        (e: unknown) => e instanceof ForgeError && e.code === FORGE_UNSUPPORTED_MODEL_FORMAT_CODE,
      );
      const first = store.importLocalModel({ sourcePath: ggufFile, modelId: 'tiny-gguf' });
      assert.equal(first.alreadyImported, false);
      assert.equal(first.model.format, 'gguf');
      const second = store.importLocalModel({ sourcePath: ggufFile, modelId: 'tiny-gguf' });
      assert.equal(second.alreadyImported, true);
      assert.equal(second.model.sha256, first.model.sha256);

      for (const entry of store.listModels().curatedCatalog) {
        assert.match(entry.expectedSha256, /^(?!0+$)[a-f0-9]{64}$/);
        assert.match(entry.downloadUrl, /\/resolve\/[a-f0-9]{40}\//);
        assert.equal(entry.license, 'Apache-2.0');
      }
      assert.throws(() => store.importLocalModel({ sourcePath: stFile, modelId: 'tiny-gguf' }), /already in use/);
      assert.equal(store.importLocalModel({ sourcePath: ggufFile }).alreadyImported, true);

      // Curated download: offline, consent, checksum mismatch, and verified download
      const ggufSha = createHash('sha256').update(ggufBuf).digest('hex');
      const catalog = [
        {
          catalogId: 'test-tiny-gguf',
          displayName: 'Test Tiny GGUF',
          modelFamily: 'test',
          source: 'loopback-fixture',
          license: 'Apache-2.0',
          sizeBytes: ggufBuf.length,
          expectedSha256: ggufSha,
          format: 'gguf' as const,
          paramsBillions: 0.1,
          tokenizerRef: 'tok-test',
          chatTemplateRef: 'tpl-test',
          downloadUrl: 'https://models.example.invalid/tiny.gguf',
        },
      ];
      let fetchCalls = 0;
      const fakeFetch: typeof fetch = async () => {
        fetchCalls += 1;
        return new Response(ggufBuf, { status: 200 });
      };
      await assert.rejects(
        store.downloadCuratedModel({
          catalogId: 'test-tiny-gguf',
          expectedSha256: ggufSha,
          consentAccepted: true,
          licenseAccepted: true,
          offline: true,
          overrideCatalog: catalog,
          fetchImpl: fakeFetch,
        }),
        (e: unknown) => e instanceof ForgeError && e.code === FORGE_OFFLINE_NETWORK_DISABLED_CODE,
      );
      assert.equal(fetchCalls, 0, 'offline refusal must perform zero fetches');
      await assert.rejects(
        store.downloadCuratedModel({
          catalogId: 'test-tiny-gguf',
          expectedSha256: ggufSha,
          consentAccepted: false,
          licenseAccepted: true,
          overrideCatalog: catalog,
          fetchImpl: fakeFetch,
        }),
        (e: unknown) => e instanceof ForgeError && e.code === FORGE_DOWNLOAD_CONSENT_REQUIRED_CODE,
      );
      await assert.rejects(
        store.downloadCuratedModel({
          catalogId: 'test-tiny-gguf',
          expectedSha256: 'f'.repeat(64),
          consentAccepted: true,
          licenseAccepted: true,
          overrideCatalog: catalog,
          fetchImpl: fakeFetch,
        }),
        (e: unknown) => e instanceof ForgeError && e.code === FORGE_DOWNLOAD_CHECKSUM_MISMATCH_CODE,
      );
      const dlStore = new LocalModelStore(join(tmp, 'store-dl'));
      const dl = await dlStore.downloadCuratedModel({
        catalogId: 'test-tiny-gguf',
        expectedSha256: ggufSha,
        consentAccepted: true,
        licenseAccepted: true,
        overrideCatalog: catalog,
        fetchImpl: fakeFetch,
      });
      assert.equal(dl.model.source, 'curated-download');
      assert.equal(dl.model.sha256, ggufSha);
      assert.equal(fetchCalls, 1);
      const opts = { catalogId: catalog[0]!.catalogId, expectedSha256: ggufSha, consentAccepted: true, licenseAccepted: true,
        overrideCatalog: [{ ...catalog[0]!, downloadUrl: 'https://huggingface.co/test/model' }] };
      const streamed = new LocalModelStore(join(tmp, 'store-stream'));
      await assert.rejects(streamed.downloadCuratedModel({ ...opts, fetchImpl: async () =>
        Response.redirect('https://other.example.invalid/file') }), /redirect/);
      await assert.rejects(streamed.downloadCuratedModel({ ...opts, fetchImpl: async () =>
        new Response(ggufBuf.subarray(1)) }), /size/);
      await assert.rejects(streamed.downloadCuratedModel({ ...opts, fetchImpl: async () =>
        new Response(Buffer.concat([ggufBuf, ggufBuf])) }), /size/);
      assert.deepEqual(streamed.listModels().localModels, []);
      let hops = 0;
      const installed = await streamed.downloadCuratedModel({ ...opts, fetchImpl: async (_, init) => {
        assert.equal(init?.redirect, 'manual');
        if (++hops === 1) return Response.redirect('https://cas-bridge.xethub.hf.co/weights');
        const response = new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(ggufBuf.subarray(0, 2));
            controller.enqueue(ggufBuf.subarray(2));
            controller.close();
          },
        }));
        response.arrayBuffer = async () => { throw new Error('must stream model weights'); };
        return response;
      } });
      assert.equal(hops, 2);
      assert.equal(installed.model.sha256, ggufSha);
      writeFileSync(installed.model.modelPath, 'changed');
      await assert.rejects(streamed.downloadCuratedModel({ ...opts, fetchImpl: fakeFetch }), /on disk/);

    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  await check('37.6.9-1/-2/-3/-4: hardware matrix non-extrapolation, independent completion reward blocking & applied-tuning check', () => {
    const linuxRow = {
      device: 'Radeon 8060S',
      os: 'linux',
      driver: 'rocm-6.3',
      backend: 'rocm-peft',
      recipe: 'sft-qlora',
      status: 'measured' as const,
      measuredSteps: 20,
      checkpointReloadOk: true,
      oomRecoveryOk: true,
      dependencyLockDigest: 'a'.repeat(64),
    };
    for (const partial of [{ measuredSteps: 0 }, { checkpointReloadOk: false }, { oomRecoveryOk: false }, { dependencyLockDigest: null }]) {
      assert.throws(() => assertNoCrossDeviceExtrapolation({ ...linuxRow, ...partial }, linuxRow), /Incomplete/);
    }
    assert.equal(evaluateIndependentCompletionReward({ completionId: 'c', checkerId: 'z3', checkerVersion: '4.13', checksPassed: true }).reward, 0);
    // Same exact tuple passes
    assert.doesNotThrow(() =>
      assertNoCrossDeviceExtrapolation(linuxRow, {
        device: 'Radeon 8060S',
        os: 'linux',
        driver: 'rocm-6.3',
        backend: 'rocm-peft',
        recipe: 'sft-qlora',
      }),
    );
    // Extrapolating Linux ROCm to Windows Vulkan/ROCm is refused
    assert.throws(
      () =>
        assertNoCrossDeviceExtrapolation(linuxRow, {
          device: 'Radeon 8060S',
          os: 'win32',
          driver: 'adrenalin',
          backend: 'rocm-peft',
          recipe: 'sft-qlora',
        }),
      (e: unknown) => e instanceof ForgeError && e.code === FORGE_CROSS_DEVICE_EXTRAPOLATION_CODE,
    );
    // Estimated row cannot be treated as measured
    assert.throws(
      () =>
        assertNoCrossDeviceExtrapolation(
          { ...linuxRow, status: 'estimated' },
          { device: linuxRow.device, os: linuxRow.os, driver: linuxRow.driver, backend: linuxRow.backend, recipe: linuxRow.recipe },
        ),
      (e: unknown) => e instanceof ForgeError && e.code === FORGE_CROSS_DEVICE_EXTRAPOLATION_CODE,
    );

    // 37.6.9-2: Two completions scored independently; timeout/skipped/malformed cert -> blocked, reward 0
    const good = evaluateIndependentCompletionReward({ completionId: 'c1', checkerId: 'z3', checkerVersion: '4.13', checksPassed: true, proofRef: 'proof-1' });
    const timedOut = evaluateIndependentCompletionReward({ completionId: 'c2', checkerId: 'z3', checkerVersion: '4.13', checksPassed: true, timedOut: true });
    const skipped = evaluateIndependentCompletionReward({ completionId: 'c3', checkerId: 'lean', checkerVersion: '4.12', checksPassed: true, toolSkipped: true });
    const badCert = evaluateIndependentCompletionReward({ completionId: 'c4', checkerId: 'lean', checkerVersion: '4.12', checksPassed: true, certificateMalformed: true });
    assert.equal(good.status, 'passed');
    assert.equal(good.reward, 1);
    for (const blocked of [timedOut, skipped, badCert]) {
      assert.equal(blocked.status, 'blocked');
      assert.equal(blocked.passed, false);
      assert.equal(blocked.reward, 0);
    }

    // 37.6.9-3: Applied tuning parameter verification
    assert.equal(verifyAppliedTuningParameters({ contextTokens: 8192, kvCacheQuant: 'q8_0' }, { contextTokens: 8192, kvCacheQuant: 'q8_0' }).ok, true);
    const drift = verifyAppliedTuningParameters({ contextTokens: 8192, kvCacheQuant: 'q8_0' }, { contextTokens: 4096, kvCacheQuant: 'q8_0' });
    assert.equal(drift.ok, false);
    assert.equal(drift.mismatches.length, 1);
    assert.equal(drift.mismatches[0]!.parameter, 'contextTokens');
  });

  console.log(`\nverify-phase37-forge-hardware: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
