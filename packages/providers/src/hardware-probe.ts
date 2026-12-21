// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live Hardware Probe (`@agent-os/providers`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * Gathers the machine facts that the pure classifier `detectHardwareProfile()` needs:
 *
 * - **Linux:** `/sys/class/drm/card<N>/device/{vendor,device,revision,mem_info_vram_total,
 *   mem_info_gtt_total,product_name}`, `/proc/cpuinfo`, ROCm (`/dev/kfd` + `/opt/rocm` /
 *   `ROCM_PATH` / `rocminfo` / `rocm-smi`, gfx targets from `rocminfo`), Vulkan
 *   (`vulkaninfo --summary` devices or the loader library + vendor ICD files), NVIDIA via
 *   `nvidia-smi`.
 * - **Windows:** `nvidia-smi`; one `powershell.exe` call reading `Win32_VideoController`
 *   (name, PNP vendor/device id, driver) plus the display-class registry's 64-bit
 *   `HardwareInformation.qwMemorySize`. `AdapterRAM` is a 32-bit field capped at 4 GiB and is
 *   never used for budgets at or above the cap. ROCm = AMD HIP SDK (`HIP_PATH` / `hipInfo`).
 *   Vulkan = `vulkan-1.dll` in System32.
 * - **macOS:** `system_profiler SPDisplaysDataType -json`; Apple Silicon = arm64 + Apple
 *   chipset; unified memory = total RAM.
 * - **Runtimes on PATH:** `llama-server`, `ollama`, `lms` (LM Studio), `mlx_lm.*`, `uv`.
 *
 * Safety: every subprocess goes through `execFile` (never a shell) with an argv array, a
 * timeout (3 s; 5 s for PowerShell cold start; 8 s for `system_profiler`), a `maxBuffer`
 * cap, `windowsHide` and a minimal allowlisted environment. A missing binary (ENOENT) is
 * normal and not an error. Probes run concurrently. `probeHardware()` never throws: failures
 * are reported in `probeErrors` and the result degrades towards CPU-only.
 *
 * Results are cached in-process (default TTL 60 s); `{ refresh: true }` bypasses the cache and
 * concurrent callers share one in-flight probe. Probes with injected dependencies never read
 * or write the shared process cache unless an explicit `cache` is passed.
 */

import { execFile as nodeExecFile } from 'node:child_process';
import { promises as fsp, statfsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectHardwareProfile,
  type GpuVendor,
  type HardwareGpuProbe,
  type HardwareProbeInput,
  type HardwareProfile,
  type LocalRuntimeKind,
} from './hardware-profiler.js';

export interface ProbeExecOptions {
  timeout: number;
  maxBuffer: number;
  windowsHide: true;
  env: NodeJS.ProcessEnv;
  encoding: 'utf8';
  killSignal: NodeJS.Signals;
}

export interface ProbeExecResult {
  stdout: string;
  stderr: string;
}

/**
 * `execFile`-compatible seam. Must reject with an error carrying `code: 'ENOENT'` for a
 * missing binary and `killed: true` (or `code: 'ETIMEDOUT'`) for a timeout.
 */
export type ProbeExecFile = (file: string, args: readonly string[], options: ProbeExecOptions) => Promise<ProbeExecResult>;

/** Tools the probe looks for on PATH. */
export type ProbeToolName =
  | 'nvidia-smi'
  | 'rocminfo'
  | 'rocm-smi'
  | 'hipInfo'
  | 'vulkaninfo'
  | 'llama-server'
  | 'ollama'
  | 'lms'
  | 'mlx_lm'
  | 'uv';

export interface HardwareProbeEvidenceDetail {
  rocm: { kfdDevice: boolean; userspace: boolean; userspaceSources: string[]; gfxTargets: string[] };
  vulkan: { loaderPresent: boolean; devices: string[]; icdVendors: GpuVendor[] };
  cuda: { nvidiaSmi: boolean };
}

export interface HardwareProbeResult extends HardwareProbeInput {
  installedRuntimes: LocalRuntimeKind[];
  uvAvailable: boolean;
  evidence: HardwareProbeEvidenceDetail;
  /** Tools found on PATH (true) or not (false). */
  tools: Record<ProbeToolName, boolean>;
  /** Non-fatal probe problems (timeouts, unparseable output, permission errors). ENOENT is not listed. */
  probeErrors: string[];
  /** ISO-8601 time the probe finished. */
  probedAt: string;
}

export interface HardwareProbeCache {
  entry?: { result: HardwareProbeResult; storedAt: number };
  inFlight?: Promise<HardwareProbeResult>;
}

export interface HardwareProbeOptions {
  /** Bypass the cache (joins an already running probe, which is fresh by definition). */
  refresh?: boolean;
  /** Cache TTL in ms (default 60 000). `0` disables reuse of a finished result. */
  ttlMs?: number;
  /** Explicit cache. Default: the shared process cache (only for non-injected probes). */
  cache?: HardwareProbeCache;
  execFileImpl?: ProbeExecFile;
  readFileImpl?: (filePath: string) => Promise<string>;
  readdirImpl?: (dirPath: string) => Promise<string[]>;
  /** Existence check (files, directories, device nodes). */
  pathExistsImpl?: (filePath: string) => Promise<boolean>;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Override OS-reported total RAM (MB). */
  totalRamMb?: number;
  /** Override OS-reported CPU model (fallback when `/proc/cpuinfo` has none). */
  cpuModel?: string;
  /** Per-command timeout override (ms) for tests. */
  commandTimeoutMs?: number;
}

export const DEFAULT_HARDWARE_PROBE_TTL_MS = 60_000;
const COMMAND_TIMEOUT_MS = 3_000;
const POWERSHELL_TIMEOUT_MS = 5_000;
const SYSTEM_PROFILER_TIMEOUT_MS = 8_000;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MIB = 1024 * 1024;
/** `Win32_VideoController.AdapterRAM` is uint32: anything ≥ 4 GiB − 1 MiB is treated as capped. */
const ADAPTER_RAM_CAP_BYTES = 4 * 1024 * MIB - MIB;

const PCI_VENDOR: Record<string, GpuVendor> = {
  '0x1002': 'amd',
  '0x10de': 'nvidia',
  '0x8086': 'intel',
  '0x106b': 'apple',
};

/** Known AMD device ids → marketing names (only where sysfs lacks `product_name`). */
const AMD_DEVICE_NAMES: Record<string, string> = {
  '0x1586': 'AMD Radeon 8060S / 8050S Graphics (Strix Halo)',
};

const ENV_ALLOWLIST = [
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'WINDIR',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'LD_LIBRARY_PATH',
  'ROCM_PATH',
  'HIP_PATH',
];

export const defaultHardwareProbeCache: HardwareProbeCache = {};

/** Creates an isolated probe cache (e.g. per test or per server instance). */
export function createHardwareProbeCache(): HardwareProbeCache {
  return {};
}

function defaultExecFile(file: string, args: readonly string[], options: ProbeExecOptions): Promise<ProbeExecResult> {
  return new Promise((resolve, reject) => {
    try {
      nodeExecFile(file, [...args], { ...options, shell: false }, (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      });
    } catch (err) {
      reject(err);
    }
  });
}

async function defaultPathExists(filePath: string): Promise<boolean> {
  try {
    await fsp.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function errCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const c = (err as { code?: unknown }).code;
    return typeof c === 'string' ? c : typeof c === 'number' ? String(c) : undefined;
  }
  return undefined;
}

function isMissing(err: unknown): boolean {
  const c = errCode(err);
  return c === 'ENOENT' || c === 'ENOTDIR';
}

function describeError(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { killed?: boolean; signal?: unknown; code?: unknown; message?: unknown };
    if (e.killed || errCode(err) === 'ETIMEDOUT') return 'timed out';
    if (errCode(err) === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'output exceeded buffer cap';
    const code = errCode(err);
    const msg = typeof e.message === 'string' ? e.message.split('\n')[0]!.slice(0, 200) : String(err);
    return code ? `${code}: ${msg}` : msg;
  }
  return String(err).slice(0, 200);
}

function buildMinimalEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of ENV_ALLOWLIST) {
    const v = env[key];
    if (typeof v === 'string' && v.length > 0) out[key] = v;
  }
  out.LC_ALL = 'C';
  out.LANG = 'C';
  return out;
}

function toMb(bytes: number): number | undefined {
  return Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes / MIB) : undefined;
}

function normalizeHex(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const m = /^(?:0x)?([0-9a-f]{1,4})$/i.exec(raw.trim());
  return m ? `0x${m[1]!.toLowerCase().padStart(4, '0')}` : undefined;
}

function vendorFromName(name: string): GpuVendor {
  const n = name.toLowerCase();
  if (/\b(nvidia|geforce|quadro|tesla|rtx|gtx)\b/.test(n)) return 'nvidia';
  if (/\b(amd|radeon|ati)\b/.test(n)) return 'amd';
  if (/\bintel\b|\barc\b|\biris\b|uhd graphics/.test(n)) return 'intel';
  if (/\bapple\b/.test(n)) return 'apple';
  return 'none';
}

function isSoftwareRenderer(name: string): boolean {
  return /llvmpipe|lavapipe|softpipe|swiftshader|microsoft basic render/i.test(name);
}

interface ProbeContext {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  childEnv: NodeJS.ProcessEnv;
  exec: ProbeExecFile;
  readFile: (p: string) => Promise<string>;
  readdir: (p: string) => Promise<string[]>;
  exists: (p: string) => Promise<boolean>;
  errors: string[];
  timeoutOverride?: number;
}

function pathApi(platform: NodeJS.Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** Resolves a binary on PATH via existence checks only (no `which`, no shell). */
async function findOnPath(ctx: ProbeContext, name: string): Promise<string | undefined> {
  const p = pathApi(ctx.platform);
  const rawPath = ctx.env.PATH ?? ctx.env.Path ?? '';
  const dirs = rawPath.split(ctx.platform === 'win32' ? ';' : ':').filter((d) => d.trim().length > 0);
  const exts =
    ctx.platform === 'win32'
      ? (ctx.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase())
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = p.join(dir.trim().replace(/^"|"$/g, ''), name + ext);
      try {
        if (await ctx.exists(candidate)) return candidate;
      } catch {
        /* ignore */
      }
    }
  }
  return undefined;
}

async function runCommand(
  ctx: ProbeContext,
  label: string,
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string | undefined> {
  const timeout = ctx.timeoutOverride ?? timeoutMs;
  let timer: NodeJS.Timeout | undefined;
  try {
    const guard = new Promise<never>((_, reject) => {
      // Not unref'd: a hung seam must still settle (the timer is cleared as soon as the command ends).
      timer = setTimeout(() => reject(Object.assign(new Error('probe guard timeout'), { killed: true })), timeout + 1_000);
    });
    const result = await Promise.race([
      ctx.exec(file, args, {
        timeout,
        maxBuffer: MAX_BUFFER_BYTES,
        windowsHide: true,
        env: ctx.childEnv,
        encoding: 'utf8',
        killSignal: 'SIGKILL',
      }),
      guard,
    ]);
    return typeof result?.stdout === 'string' ? result.stdout : undefined;
  } catch (err) {
    if (!isMissing(err)) ctx.errors.push(`${label}: ${describeError(err)}`);
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readOptional(ctx: ProbeContext, filePath: string): Promise<string | undefined> {
  try {
    const text = await ctx.readFile(filePath);
    return typeof text === 'string' ? text.trim() : undefined;
  } catch (err) {
    if (!isMissing(err) && errCode(err) !== 'EINVAL' && errCode(err) !== 'ENODEV') {
      ctx.errors.push(`read ${filePath}: ${describeError(err)}`);
    }
    return undefined;
  }
}

async function safeExists(ctx: ProbeContext, filePath: string): Promise<boolean> {
  try {
    return await ctx.exists(filePath);
  } catch {
    return false;
  }
}

// ── NVIDIA ──────────────────────────────────────────────────────────────────

/** Parses `nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader,nounits`. */
export function parseNvidiaSmiCsv(stdout: string): HardwareGpuProbe[] {
  const gpus: HardwareGpuProbe[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(',').map((s) => s.trim());
    if (parts.length < 3) continue;
    const driverVersion = parts.pop()!;
    const memStr = parts.pop()!;
    const name = parts.join(',').trim();
    const mem = Number(memStr);
    if (!name || !/^\d+(\.\d+)?$/.test(memStr) || !Number.isFinite(mem) || mem <= 0) continue;
    gpus.push({
      vendor: 'nvidia',
      model: name,
      vramMb: Math.floor(mem), // nounits → MiB
      memorySource: 'nvidia-smi',
      cudaAvailable: true,
      ...(driverVersion && /^[0-9][0-9.]*$/.test(driverVersion) ? { driverVersion } : {}),
      pciVendorId: '0x10de',
    });
  }
  return gpus;
}

async function resolveNvidiaSmi(ctx: ProbeContext, tools: Record<ProbeToolName, string | undefined>): Promise<string | undefined> {
  if (tools['nvidia-smi']) return tools['nvidia-smi'];
  if (ctx.platform === 'win32') {
    // Older Windows drivers install nvidia-smi outside PATH.
    const programFiles = ctx.env.ProgramW6432 ?? ctx.env.ProgramFiles;
    if (programFiles) {
      const candidate = path.win32.join(programFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe');
      if (await safeExists(ctx, candidate)) return candidate;
    }
  }
  return undefined;
}

async function probeNvidia(ctx: ProbeContext, tools: Record<ProbeToolName, string | undefined>): Promise<HardwareGpuProbe[]> {
  const bin = await resolveNvidiaSmi(ctx, tools);
  if (!bin) return [];
  const stdout = await runCommand(
    ctx,
    'nvidia-smi',
    bin,
    ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader,nounits'],
    COMMAND_TIMEOUT_MS,
  );
  if (stdout === undefined) return [];
  const gpus = parseNvidiaSmiCsv(stdout);
  if (gpus.length === 0 && stdout.trim().length > 0) ctx.errors.push('nvidia-smi: unparseable output');
  return gpus;
}

// ── Linux ───────────────────────────────────────────────────────────────────

async function probeLinuxCpuModel(ctx: ProbeContext): Promise<string | undefined> {
  const text = await readOptional(ctx, '/proc/cpuinfo');
  if (!text) return undefined;
  const m = /^(?:model name|Model|Hardware)\s*:\s*(.+)$/m.exec(text);
  return m?.[1]?.trim() || undefined;
}

async function probeLinuxDrm(ctx: ProbeContext): Promise<HardwareGpuProbe[]> {
  let entries: string[];
  try {
    entries = await ctx.readdir('/sys/class/drm');
  } catch (err) {
    if (!isMissing(err)) ctx.errors.push(`read /sys/class/drm: ${describeError(err)}`);
    return [];
  }
  const cards = (Array.isArray(entries) ? entries : []).filter((e) => /^card\d+$/.test(e)).sort();
  const gpus = await Promise.all(
    cards.map(async (card): Promise<HardwareGpuProbe | undefined> => {
      const base = `/sys/class/drm/${card}/device`;
      const [vendorRaw, deviceRaw, revisionRaw, vramRaw, gttRaw, productName] = await Promise.all([
        readOptional(ctx, `${base}/vendor`),
        readOptional(ctx, `${base}/device`),
        readOptional(ctx, `${base}/revision`),
        readOptional(ctx, `${base}/mem_info_vram_total`),
        readOptional(ctx, `${base}/mem_info_gtt_total`),
        readOptional(ctx, `${base}/product_name`),
      ]);
      const pciVendorId = normalizeHex(vendorRaw);
      if (!pciVendorId) return undefined;
      const vendor = PCI_VENDOR[pciVendorId] ?? 'none';
      if (vendor === 'none') return undefined;
      const pciDeviceId = normalizeHex(deviceRaw);
      const pciRevision = normalizeHex(revisionRaw);
      const vramMb = vramRaw && /^\d+$/.test(vramRaw) ? toMb(Number(vramRaw)) : undefined;
      const gttMb = gttRaw && /^\d+$/.test(gttRaw) ? toMb(Number(gttRaw)) : undefined;
      const known = pciDeviceId && vendor === 'amd' ? AMD_DEVICE_NAMES[pciDeviceId] : undefined;
      const vendorLabel = vendor === 'amd' ? 'AMD' : vendor === 'nvidia' ? 'NVIDIA' : vendor === 'intel' ? 'Intel' : 'GPU';
      const model =
        (productName && productName.length > 0 ? productName : undefined) ??
        known ??
        `${vendorLabel} GPU [${pciVendorId.slice(2)}:${pciDeviceId?.slice(2) ?? '????'}]`;
      return {
        vendor,
        model,
        pciVendorId,
        ...(pciDeviceId ? { pciDeviceId } : {}),
        ...(pciRevision ? { pciRevision } : {}),
        ...(vramMb !== undefined ? { vramMb, memorySource: 'sysfs' as const } : {}),
        ...(gttMb !== undefined ? { sharedMemoryMb: gttMb, sharedMemorySource: 'amdgpu-gtt' as const } : {}),
      };
    }),
  );
  return gpus.filter((g): g is HardwareGpuProbe => g !== undefined);
}

interface RocmEvidence {
  kfdDevice: boolean;
  userspace: boolean;
  userspaceSources: string[];
  gfxTargets: string[];
}

export function parseRocminfoGfxTargets(stdout: string): string[] {
  const set = new Set<string>();
  for (const m of stdout.matchAll(/\b(gfx[0-9a-f]{3,4})\b/gi)) set.add(m[1]!.toLowerCase());
  return [...set].sort();
}

async function probeLinuxRocm(ctx: ProbeContext, tools: Record<ProbeToolName, string | undefined>): Promise<RocmEvidence> {
  const sources: string[] = [];
  const [kfd, optRocm, rocmPathOk] = await Promise.all([
    safeExists(ctx, '/dev/kfd'),
    safeExists(ctx, '/opt/rocm'),
    ctx.env.ROCM_PATH ? safeExists(ctx, ctx.env.ROCM_PATH) : Promise.resolve(false),
  ]);
  if (optRocm) sources.push('/opt/rocm');
  if (rocmPathOk) sources.push('ROCM_PATH');
  if (tools.rocminfo) sources.push('rocminfo');
  if (tools['rocm-smi']) sources.push('rocm-smi');
  let gfxTargets: string[] = [];
  if (tools.rocminfo && kfd) {
    const out = await runCommand(ctx, 'rocminfo', tools.rocminfo, [], COMMAND_TIMEOUT_MS);
    if (out !== undefined) gfxTargets = parseRocminfoGfxTargets(out);
  }
  return { kfdDevice: kfd, userspace: sources.length > 0, userspaceSources: sources, gfxTargets };
}

interface VulkanEvidence {
  loaderPresent: boolean;
  devices: string[];
  icdVendors: GpuVendor[];
}

export function parseVulkaninfoSummary(stdout: string): string[] {
  const names: string[] = [];
  for (const m of stdout.matchAll(/^\s*deviceName\s*=\s*(.+?)\s*$/gm)) {
    const name = m[1]!;
    if (!isSoftwareRenderer(name) && !names.includes(name)) names.push(name);
  }
  return names;
}

const LINUX_VULKAN_LOADERS = [
  '/usr/lib/x86_64-linux-gnu/libvulkan.so.1',
  '/usr/lib/aarch64-linux-gnu/libvulkan.so.1',
  '/usr/lib64/libvulkan.so.1',
  '/usr/lib/libvulkan.so.1',
  '/usr/local/lib/libvulkan.so.1',
];
const LINUX_ICD_DIRS = ['/usr/share/vulkan/icd.d', '/etc/vulkan/icd.d', '/usr/local/share/vulkan/icd.d'];

async function probeLinuxVulkan(ctx: ProbeContext, tools: Record<ProbeToolName, string | undefined>): Promise<VulkanEvidence> {
  const loaderChecks = await Promise.all(LINUX_VULKAN_LOADERS.map((p) => safeExists(ctx, p)));
  const loaderPresent = loaderChecks.some(Boolean);
  const icdVendors = new Set<GpuVendor>();
  await Promise.all(
    LINUX_ICD_DIRS.map(async (dir) => {
      try {
        const files = await ctx.readdir(dir);
        for (const f of Array.isArray(files) ? files : []) {
          const n = f.toLowerCase();
          if (!n.endsWith('.json') || /lvp|lavapipe|swiftshader/.test(n)) continue;
          if (/radeon|amd/.test(n)) icdVendors.add('amd');
          else if (/nvidia/.test(n)) icdVendors.add('nvidia');
          else if (/intel/.test(n)) icdVendors.add('intel');
        }
      } catch {
        /* missing ICD dir is normal */
      }
    }),
  );
  let devices: string[] = [];
  if (tools.vulkaninfo) {
    const out = await runCommand(ctx, 'vulkaninfo', tools.vulkaninfo, ['--summary'], COMMAND_TIMEOUT_MS);
    if (out !== undefined) devices = parseVulkaninfoSummary(out);
  }
  return { loaderPresent, devices, icdVendors: [...icdVendors] };
}

// ── Windows ─────────────────────────────────────────────────────────────────

const WINDOWS_DISPLAY_CLASS_KEY = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*';

/** The single read-only PowerShell query (CIM video controllers + display-class registry sizes). */
export const WINDOWS_GPU_POWERSHELL_COMMAND =
  "$ErrorActionPreference='SilentlyContinue';" +
  '$v=@(Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM,DriverVersion,PNPDeviceID);' +
  `$r=@(Get-ItemProperty -Path '${WINDOWS_DISPLAY_CLASS_KEY}' | Select-Object DriverDesc,MatchingDeviceId,'HardwareInformation.qwMemorySize');` +
  '[pscustomobject]@{controllers=$v;registry=$r} | ConvertTo-Json -Compress -Depth 4';

function asArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') return [v];
  return [];
}

function pnpIds(pnp: string): { vendor?: string; device?: string } {
  const ven = /VEN_([0-9A-F]{4})/i.exec(pnp)?.[1];
  const dev = /DEV_([0-9A-F]{4})/i.exec(pnp)?.[1];
  return { ...(ven ? { vendor: `0x${ven.toLowerCase()}` } : {}), ...(dev ? { device: `0x${dev.toLowerCase()}` } : {}) };
}

function finiteNumber(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Parses the PowerShell JSON: either `{controllers, registry}` (our query) or a bare
 * `Win32_VideoController` object/array. Returns `undefined` for invalid JSON.
 */
export function parseWindowsVideoControllers(stdout: string): HardwareGpuProbe[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object') return undefined;
  const obj = parsed as Record<string, unknown>;
  const isWrapped = !Array.isArray(parsed) && ('controllers' in obj || 'registry' in obj);
  const controllers = asArray(isWrapped ? obj.controllers : parsed);
  const registry = asArray(isWrapped ? obj.registry : undefined);

  const registrySizes = registry
    .map((r) => {
      const rec = (r ?? {}) as Record<string, unknown>;
      const ids = pnpIds(String(rec.MatchingDeviceId ?? ''));
      const bytes = finiteNumber(rec['HardwareInformation.qwMemorySize']);
      return { ...ids, desc: String(rec.DriverDesc ?? ''), mb: bytes !== undefined ? toMb(bytes) : undefined };
    })
    .filter((r) => r.mb !== undefined);

  const gpus: HardwareGpuProbe[] = [];
  for (const c of controllers) {
    if (!c || typeof c !== 'object') continue;
    const rec = c as Record<string, unknown>;
    const name = typeof rec.Name === 'string' ? rec.Name.trim() : '';
    const pnp = typeof rec.PNPDeviceID === 'string' ? rec.PNPDeviceID : '';
    const ids = pnpIds(pnp);
    const vendor = (ids.vendor ? PCI_VENDOR[ids.vendor] : undefined) ?? vendorFromName(name);
    if (!name || vendor === 'none' || isSoftwareRenderer(name)) continue;
    const driverVersion = typeof rec.DriverVersion === 'string' && rec.DriverVersion.trim() ? rec.DriverVersion.trim() : undefined;
    const adapterBytes = finiteNumber(rec.AdapterRAM);
    const reg = registrySizes.find(
      (r) => (ids.vendor && ids.device && r.vendor === ids.vendor && r.device === ids.device) || (!ids.device && r.desc === name),
    );
    const gpu: HardwareGpuProbe = {
      vendor,
      model: name,
      ...(driverVersion ? { driverVersion } : {}),
      ...(ids.vendor ? { pciVendorId: ids.vendor } : {}),
      ...(ids.device ? { pciDeviceId: ids.device } : {}),
    };
    if (reg?.mb !== undefined) {
      gpu.vramMb = reg.mb;
      gpu.memorySource = 'wddm-registry';
    } else if (adapterBytes !== undefined && adapterBytes > 0) {
      if (adapterBytes >= ADAPTER_RAM_CAP_BYTES) {
        gpu.adapterRamCapped = true;
      } else {
        gpu.vramMb = Math.floor(adapterBytes / MIB);
        gpu.memorySource = 'wmi-adapterram';
      }
    }
    gpus.push(gpu);
  }
  return gpus;
}

async function probeWindowsControllers(ctx: ProbeContext): Promise<HardwareGpuProbe[]> {
  const systemRoot = ctx.env.SystemRoot ?? ctx.env.SYSTEMROOT ?? ctx.env.windir ?? ctx.env.WINDIR;
  const ps = systemRoot
    ? path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
  const stdout = await runCommand(
    ctx,
    'powershell Win32_VideoController',
    ps,
    ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_GPU_POWERSHELL_COMMAND],
    POWERSHELL_TIMEOUT_MS,
  );
  if (stdout === undefined) return [];
  if (stdout.trim().length === 0) return [];
  const gpus = parseWindowsVideoControllers(stdout);
  if (gpus === undefined) {
    ctx.errors.push('powershell Win32_VideoController: invalid JSON output');
    return [];
  }
  return gpus;
}

async function probeWindowsRocm(ctx: ProbeContext, tools: Record<ProbeToolName, string | undefined>): Promise<RocmEvidence> {
  const sources: string[] = [];
  if (ctx.env.HIP_PATH && (await safeExists(ctx, ctx.env.HIP_PATH))) sources.push('HIP_PATH');
  if (tools.hipInfo) sources.push('hipInfo');
  return { kfdDevice: false, userspace: sources.length > 0, userspaceSources: sources, gfxTargets: [] };
}

async function probeWindowsVulkan(ctx: ProbeContext, tools: Record<ProbeToolName, string | undefined>): Promise<VulkanEvidence> {
  const systemRoot = ctx.env.SystemRoot ?? ctx.env.SYSTEMROOT ?? ctx.env.windir ?? ctx.env.WINDIR;
  const loaderPresent = systemRoot ? await safeExists(ctx, path.win32.join(systemRoot, 'System32', 'vulkan-1.dll')) : false;
  let devices: string[] = [];
  if (tools.vulkaninfo) {
    const out = await runCommand(ctx, 'vulkaninfo', tools.vulkaninfo, ['--summary'], COMMAND_TIMEOUT_MS);
    if (out !== undefined) devices = parseVulkaninfoSummary(out);
  }
  return { loaderPresent, devices, icdVendors: [] };
}

// ── macOS ───────────────────────────────────────────────────────────────────

function parseMacMemoryToMb(v: unknown): number | undefined {
  if (typeof v !== 'string') return undefined;
  const m = /^\s*([\d.]+)\s*(GB|MB)\s*$/i.exec(v);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(m[2]!.toUpperCase() === 'GB' ? n * 1024 : n);
}

/** Parses `system_profiler SPDisplaysDataType -json`. Returns `undefined` for invalid JSON. */
export function parseSystemProfilerDisplays(stdout: string, arch: string): HardwareGpuProbe[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const list = asArray((parsed as Record<string, unknown>).SPDisplaysDataType);
  const gpus: HardwareGpuProbe[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const model = String(rec.sppci_model ?? rec._name ?? '').trim();
    if (!model) continue;
    const vendorStr = String(rec.spdisplays_vendor ?? '').toLowerCase();
    const isApple = arch === 'arm64' && (vendorStr.includes('apple') || /^apple\b/i.test(model));
    const vendor: GpuVendor = isApple
      ? 'apple'
      : vendorStr.includes('amd') || vendorStr.includes('ati') || vendorStr.includes('0x1002')
        ? 'amd'
        : vendorStr.includes('nvidia') || vendorStr.includes('0x10de')
          ? 'nvidia'
          : vendorStr.includes('intel') || vendorStr.includes('0x8086')
            ? 'intel'
            : vendorFromName(model);
    if (vendor === 'none') continue;
    const metal = Object.keys(rec).some((k) => k.startsWith('spdisplays_mtlgpufamilysupport') || k === 'spdisplays_metal');
    const vramMb = isApple ? undefined : parseMacMemoryToMb(rec.spdisplays_vram ?? rec.spdisplays_vram_shared);
    gpus.push({
      vendor,
      model,
      ...(isApple ? { unifiedMemory: true, metalAvailable: true } : metal ? { metalAvailable: true } : {}),
      ...(vramMb !== undefined ? { vramMb, memorySource: 'system_profiler' as const } : {}),
    });
  }
  return gpus;
}

async function probeMacDisplays(ctx: ProbeContext, arch: string): Promise<HardwareGpuProbe[]> {
  const stdout = await runCommand(
    ctx,
    'system_profiler',
    '/usr/sbin/system_profiler',
    ['SPDisplaysDataType', '-json'],
    SYSTEM_PROFILER_TIMEOUT_MS,
  );
  if (stdout === undefined) return [];
  const gpus = parseSystemProfilerDisplays(stdout, arch);
  if (gpus === undefined) {
    ctx.errors.push('system_profiler: invalid JSON output');
    return [];
  }
  return gpus;
}

// ── Orchestration ──────────────────────────────────────────────────────────

const TOOL_NAMES: readonly ProbeToolName[] = [
  'nvidia-smi',
  'rocminfo',
  'rocm-smi',
  'hipInfo',
  'vulkaninfo',
  'llama-server',
  'ollama',
  'lms',
  'mlx_lm',
  'uv',
];

async function locateTools(ctx: ProbeContext): Promise<Record<ProbeToolName, string | undefined>> {
  const entries = await Promise.all(
    TOOL_NAMES.map(async (name): Promise<[ProbeToolName, string | undefined]> => {
      if (name === 'mlx_lm') {
        // mlx-lm installs `mlx_lm.<cmd>` console scripts, not a bare `mlx_lm`.
        for (const script of ['mlx_lm.server', 'mlx_lm.generate', 'mlx_lm.lora']) {
          const found = await findOnPath(ctx, script);
          if (found) return [name, found];
        }
        return [name, undefined];
      }
      const found = await findOnPath(ctx, name);
      if (found) return [name, found];
      if (name === 'lms' && ctx.platform !== 'win32') {
        const home = ctx.env.HOME;
        if (home) {
          const candidate = path.posix.join(home, '.lmstudio', 'bin', 'lms');
          if (await safeExists(ctx, candidate)) return [name, candidate];
        }
      }
      return [name, undefined];
    }),
  );
  return Object.fromEntries(entries) as Record<ProbeToolName, string | undefined>;
}

function deviceMatchesVendor(device: string, vendor: GpuVendor): boolean {
  return vendorFromName(device) === vendor;
}

async function runProbe(options: HardwareProbeOptions): Promise<HardwareProbeResult> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? os.arch();
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const errors: string[] = [];
  const ctx: ProbeContext = {
    platform,
    env,
    childEnv: buildMinimalEnv(env),
    exec: options.execFileImpl ?? defaultExecFile,
    readFile: options.readFileImpl ?? ((p) => fsp.readFile(p, 'utf8')),
    readdir: options.readdirImpl ?? ((p) => fsp.readdir(p)),
    exists: options.pathExistsImpl ?? defaultPathExists,
    errors,
    ...(options.commandTimeoutMs !== undefined ? { timeoutOverride: options.commandTimeoutMs } : {}),
  };

  let osTotalMb = 0;
  try {
    osTotalMb = Math.floor(os.totalmem() / MIB);
  } catch {
    /* ignore */
  }
  const totalRamMb =
    typeof options.totalRamMb === 'number' && Number.isFinite(options.totalRamMb) && options.totalRamMb > 0
      ? Math.floor(options.totalRamMb)
      : osTotalMb > 0
        ? osTotalMb
        : 1024;
  let osCpu = 'unknown-cpu';
  try {
    osCpu = os.cpus()[0]?.model?.trim() || osCpu;
  } catch {
    /* ignore */
  }
  const cpuFallback = options.cpuModel?.trim() || osCpu;

  const tools = await locateTools(ctx);
  let cpuModel = cpuFallback;
  let gpus: HardwareGpuProbe[] = [];
  let rocm: RocmEvidence = { kfdDevice: false, userspace: false, userspaceSources: [], gfxTargets: [] };
  let vulkan: VulkanEvidence = { loaderPresent: false, devices: [], icdVendors: [] };
  let nvidia: HardwareGpuProbe[] = [];

  if (platform === 'linux') {
    const [cpu, drm, rocmEv, vulkanEv, nv] = await Promise.all([
      probeLinuxCpuModel(ctx),
      probeLinuxDrm(ctx),
      probeLinuxRocm(ctx, tools),
      probeLinuxVulkan(ctx, tools),
      probeNvidia(ctx, tools),
    ]);
    if (cpu) cpuModel = cpu;
    gpus = drm;
    rocm = rocmEv;
    vulkan = vulkanEv;
    nvidia = nv;
  } else if (platform === 'win32') {
    const [ctrl, rocmEv, vulkanEv, nv] = await Promise.all([
      probeWindowsControllers(ctx),
      probeWindowsRocm(ctx, tools),
      probeWindowsVulkan(ctx, tools),
      probeNvidia(ctx, tools),
    ]);
    gpus = ctrl;
    rocm = rocmEv;
    vulkan = vulkanEv;
    nvidia = nv;
  } else if (platform === 'darwin') {
    gpus = await probeMacDisplays(ctx, arch);
  }

  // nvidia-smi is authoritative for NVIDIA GPUs (measured memory + CUDA driver evidence).
  if (nvidia.length > 0) {
    gpus = [...gpus.filter((g) => g.vendor !== 'nvidia'), ...nvidia];
  }

  const rocmAvailable = platform === 'linux' ? rocm.kfdDevice && rocm.userspace : platform === 'win32' ? rocm.userspace : false;
  const vulkanFor = (vendor: GpuVendor): boolean => {
    if (vulkan.devices.length > 0) return vulkan.devices.some((d) => deviceMatchesVendor(d, vendor));
    if (!vulkan.loaderPresent) return false;
    if (platform === 'win32') return vendor === 'amd' || vendor === 'nvidia' || vendor === 'intel';
    return vulkan.icdVendors.includes(vendor);
  };

  const cpuIsAiMax = /ryzen ai max/i.test(cpuModel);
  gpus = gpus.map((g) => {
    const out: HardwareGpuProbe = { ...g };
    if (g.vendor === 'amd') {
      out.rocmAvailable = rocmAvailable;
      out.vulkanAvailable = vulkanFor('amd');
      const strix =
        g.pciDeviceId === '0x1586' ||
        /8060s|8050s|8040s|strix halo/i.test(g.model) ||
        (rocm.gfxTargets.includes('gfx1151') && (cpuIsAiMax || g.pciDeviceId === undefined));
      if (strix || (cpuIsAiMax && g.pciDeviceId === undefined)) {
        out.unifiedMemory = true;
        if (rocm.gfxTargets.includes('gfx1151')) out.gfxTarget = 'gfx1151';
        if (platform === 'win32' && g.memorySource === 'wddm-registry') {
          // WDDM lets an iGPU map up to half of OS-visible RAM as shared GPU memory.
          out.sharedMemoryMb = Math.floor(totalRamMb / 2);
          out.sharedMemorySource = 'wddm-shared-policy';
        }
      } else if (rocm.gfxTargets.length === 1) {
        out.gfxTarget = rocm.gfxTargets[0]!;
      }
    } else if (g.vendor === 'nvidia') {
      out.cudaAvailable = g.cudaAvailable === true;
      out.vulkanAvailable = vulkanFor('nvidia');
    } else if (g.vendor === 'intel') {
      out.vulkanAvailable = vulkanFor('intel');
    }
    return out;
  });

  const installedRuntimes: LocalRuntimeKind[] = [];
  if (tools['llama-server']) installedRuntimes.push('llama-server');
  if (tools.ollama) installedRuntimes.push('ollama');
  if (tools.lms) installedRuntimes.push('lmstudio');
  if (tools.mlx_lm) installedRuntimes.push('mlx-lm');

  const toolFlags = Object.fromEntries(TOOL_NAMES.map((n) => [n, tools[n] !== undefined])) as Record<ProbeToolName, boolean>;

  const diskPath = process.cwd();
  let freeDiskMb: number | undefined;
  let diskSource: 'statfs' | 'unavailable' = 'unavailable';
  try {
    const sf = statfsSync(diskPath);
    const bytes = Number(sf.bavail) * Number(sf.bsize);
    if (Number.isFinite(bytes) && bytes >= 0) {
      freeDiskMb = Math.floor(bytes / MIB);
      diskSource = 'statfs';
    }
  } catch {
    diskSource = 'unavailable';
  }

  return {
    platform,
    arch,
    totalRamMb,
    cpuModel,
    gpus,
    installedRuntimes,
    uvAvailable: tools.uv !== undefined,
    ...(freeDiskMb !== undefined ? { freeDiskMb } : {}),
    diskPath,
    diskSource,
    evidence: {
      rocm: { ...rocm },
      vulkan: { ...vulkan },
      cuda: { nvidiaSmi: nvidia.length > 0 },
    },
    tools: toolFlags,
    probeErrors: errors,
    probedAt: new Date(now()).toISOString(),
  };
}

function fallbackResult(options: HardwareProbeOptions, err: unknown): HardwareProbeResult {
  const now = options.now ?? Date.now;
  let totalRamMb = 1024;
  try {
    totalRamMb = Math.max(1024, Math.floor(os.totalmem() / MIB));
  } catch {
    /* ignore */
  }
  return {
    platform: options.platform ?? process.platform,
    arch: options.arch ?? os.arch(),
    totalRamMb:
      typeof options.totalRamMb === 'number' && Number.isFinite(options.totalRamMb) && options.totalRamMb > 0
        ? Math.floor(options.totalRamMb)
        : totalRamMb,
    cpuModel: options.cpuModel ?? 'unknown-cpu',
    gpus: [],
    installedRuntimes: [],
    uvAvailable: false,
    evidence: {
      rocm: { kfdDevice: false, userspace: false, userspaceSources: [], gfxTargets: [] },
      vulkan: { loaderPresent: false, devices: [], icdVendors: [] },
      cuda: { nvidiaSmi: false },
    },
    tools: Object.fromEntries(TOOL_NAMES.map((n) => [n, false])) as Record<ProbeToolName, boolean>,
    probeErrors: [`probe failed: ${describeError(err)}`],
    probedAt: new Date((() => {
      try {
        return now();
      } catch {
        return Date.now();
      }
    })()).toISOString(),
  };
}

function hasInjectedDependencies(o: HardwareProbeOptions): boolean {
  return (
    o.execFileImpl !== undefined ||
    o.readFileImpl !== undefined ||
    o.readdirImpl !== undefined ||
    o.pathExistsImpl !== undefined ||
    o.platform !== undefined ||
    o.arch !== undefined ||
    o.env !== undefined ||
    o.totalRamMb !== undefined ||
    o.cpuModel !== undefined ||
    o.commandTimeoutMs !== undefined
  );
}

async function safeRunProbe(options: HardwareProbeOptions): Promise<HardwareProbeResult> {
  try {
    return await runProbe(options);
  } catch (err) {
    return fallbackResult(options, err);
  }
}

/**
 * Probes the local machine for GPUs, GPU memory, runtime evidence and local model runtimes.
 * Async, never throws. Cached in-process for `ttlMs` (default 60 s); `refresh: true` bypasses
 * the cache; concurrent callers share one in-flight probe.
 */
export async function probeHardware(options: HardwareProbeOptions = {}): Promise<HardwareProbeResult> {
  try {
    const cache = options.cache ?? (hasInjectedDependencies(options) ? undefined : defaultHardwareProbeCache);
    if (!cache) return await safeRunProbe(options);
    const now = options.now ?? Date.now;
    const ttl =
      typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
        ? options.ttlMs
        : DEFAULT_HARDWARE_PROBE_TTL_MS;
    if (!options.refresh && cache.entry && now() - cache.entry.storedAt < ttl) {
      return structuredClone(cache.entry.result);
    }
    if (!cache.inFlight) {
      const p = safeRunProbe(options).then((result) => {
        cache.entry = { result, storedAt: now() };
        return result;
      });
      cache.inFlight = p;
      p.finally(() => {
        if (cache.inFlight === p) delete cache.inFlight;
      }).catch(() => undefined);
    }
    return structuredClone(await cache.inFlight);
  } catch (err) {
    return fallbackResult(options, err);
  }
}

export interface LiveHardwareProfile extends HardwareProfile {
  probe: Pick<HardwareProbeResult, 'probeErrors' | 'probedAt' | 'tools' | 'evidence' | 'uvAvailable'>;
}

/** Live probe + pure classification. Async, never throws. */
export async function detectHardwareProfileLive(options: HardwareProbeOptions = {}): Promise<LiveHardwareProfile> {
  const result = await probeHardware(options);
  const profile = detectHardwareProfile(result);
  return {
    ...profile,
    probe: {
      probeErrors: [...result.probeErrors],
      probedAt: result.probedAt,
      tools: { ...result.tools },
      evidence: result.evidence,
      uvAvailable: result.uvAvailable,
    },
  };
}
