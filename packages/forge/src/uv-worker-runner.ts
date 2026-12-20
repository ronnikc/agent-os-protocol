// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local `uv` GPU training worker runner (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * Launches `packages/forge/worker/forge_worker.py` through `uv run` in an isolated, pinned,
 * user-side Python environment. The Tauri/Node bundle never ships PyTorch, CUDA, ROCm or MLX.
 *
 * - Pinned dependency sets per backend (exact top-level versions, resolution cutoff for the
 *   transitive closure, explicit PyTorch wheel index) are recorded on every run.
 * - Spawns with an argv array (never a shell), a minimal scrubbed environment and its own
 *   POSIX process group so cancellation reaches every descendant.
 * - Parses the worker's JSON-lines protocol with a bounded line buffer and validates every event
 *   (finite numbers, known kinds, bounded and redacted strings).
 * - Never falls back to cloud compute: a missing `uv`, platform or device yields an explicit
 *   `unsupported` reason for the caller to surface.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, accessSync, constants as fsConstants, existsSync, readFileSync, readdirSync, statSync, lstatSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { redactSensitiveText } from '@agent-os-protocol/protocol-core';
import type { TrainingBackend } from '@agent-os/providers';

export type ForgeLocalTrainingBackend = Exclude<TrainingBackend, 'notebook-only'>;
export type ForgeTrainingMethod = 'LoRA' | 'QLoRA' | 'DPO' | 'ORPO' | 'GRPO';
export type ForgeWorkerCommand = 'inventory' | 'train' | 'merge';
export type ForgeWorkerPlatform = 'linux-x64' | 'linux-arm64' | 'win32-x64' | 'darwin-arm64';

/** Minimum `uv` release whose `uv run` accepts every flag in {@link buildUvRunArgv}. */
export const FORGE_MIN_UV_VERSION = '0.8.0' as const;
/** Python minor version the pinned sets were resolved against. */
export const FORGE_WORKER_PYTHON_VERSION = '3.11' as const;
/**
 * Upload-date cutoff for the transitive dependency closure (`uv --exclude-newer`). Top-level
 * packages are pinned exactly; this freezes everything they pull in to the reviewed snapshot.
 */
export const FORGE_DEPENDENCY_RESOLUTION_CUTOFF = '2026-02-01T00:00:00Z' as const;
/** Max bytes of a single worker stdout line before it is discarded. */
export const FORGE_WORKER_MAX_LINE_BYTES = 64 * 1024;

export interface ForgePinnedPackage {
  name: string;
  version: string;
}

/**
 * A reviewed exception for a resolved package whose reported license is not on the
 * Apache-2.0 / MIT / BSD / ISC / PSF-2.0 allowlist (or is ambiguous / missing in metadata).
 * Matches only when the package name (or `prefix*`) AND the exact normalized license match.
 * Copyleft licenses (GPL / LGPL / AGPL / SSPL / BUSL) can never be excepted.
 */
export interface ForgeReviewedLicenseException {
  name: string;
  license: string;
  rationale: string;
}

export interface ForgePinnedDependencySet {
  backend: ForgeLocalTrainingBackend;
  pythonVersion: string;
  platforms: readonly ForgeWorkerPlatform[];
  /** Extra wheel index (PyTorch ROCm / CUDA). Resolved with `--index-strategy unsafe-best-match`. */
  index?: string;
  resolutionCutoff: string;
  packages: readonly ForgePinnedPackage[];
  /** Training methods the worker implements on this backend. Others are refused. */
  methods: readonly ForgeTrainingMethod[];
  reviewedLicenseExceptions: readonly ForgeReviewedLicenseException[];
  notes: readonly string[];
}

const HF_TRAINING_STACK: readonly ForgePinnedPackage[] = [
  { name: 'transformers', version: '4.56.2' },
  { name: 'peft', version: '0.17.1' },
  { name: 'trl', version: '0.23.0' },
  { name: 'accelerate', version: '1.10.1' },
  { name: 'datasets', version: '4.1.1' },
  { name: 'safetensors', version: '0.6.2' },
  { name: 'huggingface-hub', version: '0.36.0' },
  { name: 'tokenizers', version: '0.22.2' },
  { name: 'pandas', version: '2.3.3' },
  { name: 'sentencepiece', version: '0.2.1' },
  { name: 'protobuf', version: '6.33.5' },
];

/**
 * Reviewed license exceptions for the transitive closure of the pinned sets (resolved with
 * `uv pip compile` at {@link FORGE_DEPENDENCY_RESOLUTION_CUTOFF} for linux-x64, linux-arm64,
 * win32-x64 and darwin-arm64). Each entry matches one exact normalized license string.
 */
export const FORGE_REVIEWED_LICENSE_EXCEPTIONS: readonly ForgeReviewedLicenseException[] = [
  { name: 'certifi', license: 'MPL-2.0', rationale: 'Unmodified Mozilla CA bundle data; file-level copyleft only.' },
  { name: 'tqdm', license: 'MPL-2.0 AND MIT', rationale: 'Unmodified progress-bar library; file-level copyleft only.' },
  { name: 'filelock', license: 'Unlicense', rationale: 'Public-domain dedication.' },
  {
    name: 'numpy',
    license: 'BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0',
    rationale: 'All components are permissive (BSD family, MIT, Zlib, CC0).',
  },
  { name: 'regex', license: 'Apache-2.0 AND CNRI-Python', rationale: 'Apache-2.0 plus permissive CNRI Python terms.' },
  { name: 'mpmath', license: 'BSD', rationale: 'Metadata says "BSD"; upstream LICENSE is BSD-3-Clause.' },
  { name: 'sympy', license: 'BSD', rationale: 'Metadata says "BSD"; upstream LICENSE is BSD-3-Clause.' },
  { name: 'jinja2', license: 'BSD', rationale: 'Classifier says "BSD License"; upstream LICENSE is BSD-3-Clause.' },
  { name: 'colorama', license: 'BSD', rationale: 'Classifier says "BSD License"; upstream LICENSE is BSD-3-Clause.' },
  { name: 'xxhash', license: 'BSD', rationale: 'Metadata says "BSD"; upstream LICENSE is BSD-2-Clause.' },
  { name: 'trl', license: 'UNKNOWN', rationale: 'Metadata omits the license; bundled LICENSE file is Apache-2.0.' },
  { name: 'sentencepiece', license: 'UNKNOWN', rationale: 'Metadata omits the license; bundled LICENSE file is Apache-2.0.' },
  {
    name: 'nvidia-*',
    license: 'LicenseRef-NVIDIA-Proprietary',
    rationale: 'CUDA runtime wheels required by PyTorch CUDA builds; installed only in the user-side venv, never redistributed.',
  },
  {
    name: 'nvidia-*',
    license: 'UNKNOWN',
    rationale: 'CUDA runtime wheel with no license metadata (NVIDIA terms); user-side venv only, never redistributed.',
  },
  {
    name: 'cuda-bindings',
    license: 'LicenseRef-NVIDIA-Proprietary',
    rationale: 'CUDA Python bindings pulled by PyTorch CUDA builds; user-side venv only, never redistributed.',
  },
];

/**
 * Pinned, reviewed per-backend dependency sets. The worker is launched only with these.
 * `unsloth` itself is not installed: `unsloth-zoo` is LGPL-3.0 and outside the policy, so the
 * CUDA backend runs the Apache-2.0 `peft` + `trl` recipe.
 */
export const FORGE_PINNED_DEPENDENCY_SETS: Readonly<Record<ForgeLocalTrainingBackend, ForgePinnedDependencySet>> = {
  'rocm-peft': {
    backend: 'rocm-peft',
    pythonVersion: FORGE_WORKER_PYTHON_VERSION,
    platforms: ['linux-x64'],
    index: 'https://download.pytorch.org/whl/rocm7.1',
    resolutionCutoff: FORGE_DEPENDENCY_RESOLUTION_CUTOFF,
    packages: [{ name: 'torch', version: '2.10.0+rocm7.1' }, ...HF_TRAINING_STACK],
    methods: ['LoRA', 'DPO', 'ORPO', 'GRPO'],
    reviewedLicenseExceptions: FORGE_REVIEWED_LICENSE_EXCEPTIONS,
    notes: [
      'PyTorch ROCm wheels are published for Linux x86_64 only; Windows ROCm training is unsupported (use Vulkan inference or export a notebook).',
      'QLoRA is disabled: bitsandbytes ROCm builds are not part of the reviewed pin set. LoRA/DPO/ORPO/GRPO train in bf16 (fp16 when the device lacks bf16) using already-pinned Apache-2.0 trl.',
    ],
  },
  'unsloth-cuda': {
    backend: 'unsloth-cuda',
    pythonVersion: FORGE_WORKER_PYTHON_VERSION,
    platforms: ['linux-x64', 'linux-arm64', 'win32-x64'],
    index: 'https://download.pytorch.org/whl/cu128',
    resolutionCutoff: FORGE_DEPENDENCY_RESOLUTION_CUTOFF,
    packages: [
      { name: 'torch', version: '2.10.0+cu128' },
      { name: 'bitsandbytes', version: '0.47.0' },
      ...HF_TRAINING_STACK,
    ],
    methods: ['LoRA', 'QLoRA', 'DPO', 'ORPO', 'GRPO'],
    reviewedLicenseExceptions: FORGE_REVIEWED_LICENSE_EXCEPTIONS,
    notes: [
      'Runs the Apache-2.0 peft + trl recipe on CUDA; the unsloth package is not installed because unsloth-zoo is LGPL-3.0.',
      'QLoRA uses bitsandbytes 4-bit NF4 with bf16 compute. DPO, ORPO and GRPO run through already-pinned Apache-2.0 trl.',
    ],
  },
  'mlx-lora': {
    backend: 'mlx-lora',
    pythonVersion: FORGE_WORKER_PYTHON_VERSION,
    platforms: ['darwin-arm64'],
    resolutionCutoff: FORGE_DEPENDENCY_RESOLUTION_CUTOFF,
    packages: [
      { name: 'mlx', version: '0.29.2' },
      { name: 'mlx-lm', version: '0.28.2' },
      { name: 'transformers', version: '4.56.2' },
      { name: 'tokenizers', version: '0.22.2' },
      { name: 'huggingface-hub', version: '0.36.0' },
      { name: 'safetensors', version: '0.6.2' },
      { name: 'sentencepiece', version: '0.2.1' },
      { name: 'protobuf', version: '6.33.5' },
    ],
    methods: ['LoRA'],
    reviewedLicenseExceptions: FORGE_REVIEWED_LICENSE_EXCEPTIONS,
    notes: [
      'mlx-lm native LoRA on Apple Silicon (Metal).',
      'DPO, ORPO and GRPO run on the PyTorch ROCm/CUDA backends via Apache-2.0 trl; export a notebook on Apple Silicon.',
    ],
  },
};

/** Environment variables (besides HF_TOKEN) that may reach the worker. Values are never secrets. */
export const FORGE_WORKER_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TMP',
  'TEMP',
  // Windows needs these for Python sockets/DLL loading.
  'SYSTEMROOT',
  'WINDIR',
  // Hugging Face cache location (model weights).
  'HF_HOME',
  // Device selection and ROCm architecture override (non-secret).
  'CUDA_VISIBLE_DEVICES',
  'HIP_VISIBLE_DEVICES',
  'ROCR_VISIBLE_DEVICES',
  'HSA_OVERRIDE_GFX_VERSION',
  // Network configuration so uv / HF can reach package indexes and the model hub.
  // Proxy URLs that embed credentials are dropped (see buildForgeWorkerEnv).
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'UV_NATIVE_TLS',
  'UV_SYSTEM_CERTS',
  'UV_CACHE_DIR',
  'UV_PYTHON_INSTALL_DIR',
];

const PROXY_KEYS = new Set(['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']);
const SECRET_NAME_RE = /(?:_KEY|_TOKEN|_SECRET|_PASSWORD|CREDENTIAL|PRIVATE)/i;

/**
 * Builds the worker's environment from an explicit allowlist. API keys, tokens and all other
 * variables are dropped. `HF_TOKEN` is passed only when `AGENT_OS_FORGE_HF_TOKEN` is set.
 */
export function buildForgeWorkerEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allow = new Set(FORGE_WORKER_ENV_ALLOWLIST);
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 8192) continue;
    const upper = key.toUpperCase();
    if (!allow.has(upper) || SECRET_NAME_RE.test(key)) continue;
    if (PROXY_KEYS.has(upper) && upper !== 'NO_PROXY' && /:\/\/[^/]*@/.test(value)) continue;
    out[key] = value;
  }
  const hfToken = baseEnv.AGENT_OS_FORGE_HF_TOKEN;
  if (typeof hfToken === 'string' && hfToken.trim()) out.HF_TOKEN = hfToken.trim();
  out.PYTHONUNBUFFERED = '1';
  out.PYTHONIOENCODING = 'utf-8';
  out.PYTHONNOUSERSITE = '1';
  out.HF_HUB_DISABLE_TELEMETRY = '1';
  out.DO_NOT_TRACK = '1';
  out.TQDM_DISABLE = '1';
  out.TOKENIZERS_PARALLELISM = 'false';
  return out;
}

export function currentWorkerPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  return `${platform}-${arch}`;
}

export function checkPinnedSetPlatform(
  set: ForgePinnedDependencySet,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): { ok: true } | { ok: false; reason: string } {
  const current = currentWorkerPlatform(platform, arch);
  if ((set.platforms as readonly string[]).includes(current)) return { ok: true };
  return {
    ok: false,
    reason: `Backend '${set.backend}' has no reviewed dependency set for ${current} (supported: ${set.platforms.join(', ')}). ${set.notes[0] ?? ''} Export a notebook instead; no cloud fallback is attempted.`.trim(),
  };
}

/** Exact `uv run` argv (without the uv binary) for a worker command. Never passed to a shell. */
export function buildUvRunArgv(
  set: ForgePinnedDependencySet,
  workerScriptPath: string,
  command: ForgeWorkerCommand,
  commandArgs: readonly string[],
  opts: { pythonVersion?: string } = {},
): string[] {
  const argv = [
    'run',
    '--no-project',
    '--isolated',
    '--no-config',
    '--no-env-file',
    '--managed-python',
    '--python',
    opts.pythonVersion ?? set.pythonVersion,
    '--exclude-newer',
    set.resolutionCutoff,
  ];
  if (set.index) {
    argv.push('--index', set.index, '--index-strategy', 'unsafe-best-match');
  }
  for (const pkg of set.packages) {
    argv.push('--with', `${pkg.name}==${pkg.version}`);
  }
  argv.push('python', '-I', workerScriptPath, command, ...commandArgs);
  return argv;
}

/**
 * Candidate locations of `forge_worker.py`, in order, for a module at `moduleDir`:
 * 1. `<moduleDir>/../worker/forge_worker.py` — the package layout (`src/` under tsx, `dist/` compiled);
 * 2. `<moduleDir>/forge-worker/forge_worker.py` — the desktop sidecar bundle layout, where this module
 *    is inlined into `dist/sidecar/agent-os-panel-server.mjs` and `scripts/build-desktop-sidecar.mjs`
 *    copies the worker to `dist/sidecar/forge-worker/`.
 */
export function forgeWorkerScriptCandidates(moduleDir: string = dirname(fileURLToPath(import.meta.url))): string[] {
  return [resolve(moduleDir, '..', 'worker', 'forge_worker.py'), resolve(moduleDir, 'forge-worker', 'forge_worker.py')];
}

/**
 * Default worker script path: the first existing candidate of {@link forgeWorkerScriptCandidates}
 * (package source/dist, then the bundled desktop sidecar); the package path when none exists, so the
 * caller's read fails with that path in the message.
 */
export function defaultForgeWorkerScriptPath(moduleDir?: string): string {
  const candidates = forgeWorkerScriptCandidates(moduleDir);
  return candidates.find((c) => existsSync(c)) ?? candidates[0]!;
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function isExecutableFile(p: string): boolean {
  try {
    const st = statSync(p);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const pathValue = env.PATH ?? env.Path ?? '';
  const exts = platform === 'win32' ? ['.exe'] : [''];
  for (const dir of pathValue.split(platform === 'win32' ? ';' : delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

export type ForgeUvResolution =
  | { ok: true; path: string; version: string }
  | { ok: false; reason: string };

const UV_MISSING_HINT =
  'Install uv (https://docs.astral.sh/uv/) or set AGENT_OS_FORGE_UV_BIN, or export a Colab/Kaggle notebook instead. No cloud fallback is attempted.';

/** Resolves and version-checks the `uv` binary. Never throws. */
export function resolveUvBinary(opts: {
  uvBin?: string;
  uvPrefixArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): ForgeUvResolution {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const explicit = opts.uvBin ?? (env.AGENT_OS_FORGE_UV_BIN?.trim() || undefined);
  let path: string | null;
  if (explicit) {
    if (!isAbsolute(explicit)) {
      return { ok: false, reason: `uv path '${explicit}' must be absolute. ${UV_MISSING_HINT}` };
    }
    if (/\.(?:cmd|bat)$/i.test(explicit)) {
      return { ok: false, reason: `uv path '${explicit}' is a batch script; point to uv.exe instead. ${UV_MISSING_HINT}` };
    }
    path = isExecutableFile(explicit) ? explicit : null;
    if (!path) return { ok: false, reason: `uv binary '${explicit}' does not exist or is not executable. ${UV_MISSING_HINT}` };
  } else {
    path = findOnPath('uv', env, platform);
    if (!path) return { ok: false, reason: `uv was not found on PATH. ${UV_MISSING_HINT}` };
  }
  const probe = spawnSync(path, [...(opts.uvPrefixArgs ?? []), '--version'], {
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
    env: buildForgeWorkerEnv(env),
    shell: false,
  });
  const out = `${probe.stdout ?? ''}`.trim();
  const m = /^uv\s+(\d+\.\d+\.\d+)/m.exec(out);
  if (probe.error || probe.status !== 0 || !m) {
    return {
      ok: false,
      reason: `uv at '${path}' did not report a version (${probe.error?.message ?? `exit ${probe.status}`}). ${UV_MISSING_HINT}`,
    };
  }
  const version = m[1]!;
  if (compareVersions(version, FORGE_MIN_UV_VERSION) < 0) {
    return {
      ok: false,
      reason: `uv ${version} at '${path}' is older than the required ${FORGE_MIN_UV_VERSION} (needed for --managed-python / --exclude-newer / --index). Run 'uv self update'.`,
    };
  }
  return { ok: true, path, version };
}

// ---------------------------------------------------------------------------------------------
// Worker event protocol
// ---------------------------------------------------------------------------------------------

export interface ForgeInventoryPackage {
  name: string;
  version: string;
  /** Worker's best-effort display license (expression > field > classifiers > UNKNOWN). */
  license: string;
  licenseExpression?: string;
  licenseField?: string;
  licenseClassifiers?: string[];
}

export interface ForgeDeviceFacts {
  platform: string;
  machine: string;
  torchAvailable: boolean;
  torchVersion?: string;
  torchError?: string;
  cudaAvailable: boolean;
  cudaVersion?: string;
  hipVersion?: string;
  deviceCount: number;
  deviceName?: string;
  totalMemoryMb?: number;
  bf16Supported?: boolean;
  mlxAvailable: boolean;
  mlxVersion?: string;
  mlxError?: string;
  metalAvailable: boolean;
}

export interface ForgeWorkerInventory {
  python: string;
  packages: ForgeInventoryPackage[];
  /** Python modules the backend needs that are not importable in the environment. */
  missing?: string[];
  device: ForgeDeviceFacts;
}

export type ForgeWorkerEvent =
  | ({ event: 'inventory' } & ForgeWorkerInventory)
  | { event: 'step'; step: number; loss: number; learningRate?: number; tokensPerSec: number; memoryMb: number }
  | { event: 'checkpoint'; step: number; path: string }
  | { event: 'reload_ok'; sample: string }
  | { event: 'done'; adapterDir: string }
  | { event: 'error'; code: string; message: string }
  | { event: 'unsupported'; reason: string }
  | { event: 'merged'; path: string }
  | { event: 'quantized'; path: string; format: string }
  | { event: 'log'; message: string };

export const FORGE_WORKER_ERROR_CODES = new Set([
  'memory_exhausted',
  'unsupported',
  'config_error',
  'dataset_error',
  'dependency_error',
  'training_error',
  'reload_error',
  'merge_error',
  'quantize_error',
  'internal_error',
  /** GRPO: every completion of every prompt got the same reward for too long (zero policy gradient). */
  'no_learning_signal',
  /** GRPO: a verifier needed mid-run became unreachable (e.g. the formal reward bridge). */
  'verifier_unavailable',
]);

const MAX_STEP = 1_000_000_000;
const MAX_LOSS = 1_000_000;
const MAX_TOKENS_PER_SEC = 100_000_000;
const MAX_MEMORY_MB = 16 * 1024 * 1024; // 16 TiB
const MAX_PACKAGES = 4000;

/** Redacts secrets/PII and bounds the length of worker-supplied text. */
export function boundedRedacted(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  // Strip control characters except tab/newline before redaction.
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
  const red = redactSensitiveText(cleaned.length > max * 2 ? cleaned.slice(0, max * 2) : cleaned).text;
  return red.length > max ? `${red.slice(0, max)}…` : red;
}

function finiteInRange(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
}

function boundedPlain(v: unknown, max: number, re?: RegExp): string | undefined {
  if (typeof v !== 'string' || v.length === 0 || v.length > max) return undefined;
  if (re && !re.test(v)) return undefined;
  return v;
}

function parseInventory(o: Record<string, unknown>): ForgeWorkerInventory | string {
  const python = boundedPlain(o.python, 64, /^[0-9A-Za-z.+ -]+$/);
  if (!python) return 'inventory.python invalid';
  if (!Array.isArray(o.packages) || o.packages.length > MAX_PACKAGES) return 'inventory.packages invalid';
  const packages: ForgeInventoryPackage[] = [];
  for (const raw of o.packages) {
    if (!raw || typeof raw !== 'object') return 'inventory package invalid';
    const p = raw as Record<string, unknown>;
    const name = boundedPlain(p.name, 128, /^[A-Za-z0-9][A-Za-z0-9._-]*$/);
    const version = boundedPlain(p.version, 64, /^[A-Za-z0-9.+!_-]+$/);
    const license = boundedPlain(p.license, 256) ?? 'UNKNOWN';
    if (!name || !version) return 'inventory package name/version invalid';
    const entry: ForgeInventoryPackage = { name, version, license };
    const expr = boundedPlain(p.license_expression, 256);
    if (expr) entry.licenseExpression = expr;
    const field = boundedPlain(p.license_field, 256);
    if (field) entry.licenseField = field;
    if (Array.isArray(p.license_classifiers)) {
      const cls = p.license_classifiers
        .slice(0, 16)
        .map((c) => boundedPlain(c, 128))
        .filter((c): c is string => typeof c === 'string');
      if (cls.length) entry.licenseClassifiers = cls;
    }
    packages.push(entry);
  }
  const d = (o.device && typeof o.device === 'object' ? o.device : null) as Record<string, unknown> | null;
  if (!d) return 'inventory.device invalid';
  const str = (v: unknown, max = 128): string | undefined => {
    const s = boundedRedacted(v, max);
    return s ? s : undefined;
  };
  const device: ForgeDeviceFacts = {
    platform: boundedPlain(d.platform, 32) ?? 'unknown',
    machine: boundedPlain(d.machine, 32) ?? 'unknown',
    torchAvailable: d.torch_available === true,
    cudaAvailable: d.cuda_available === true,
    deviceCount: finiteInRange(d.device_count, 0, 1024) ? Math.floor(d.device_count) : 0,
    mlxAvailable: d.mlx_available === true,
    metalAvailable: d.metal_available === true,
  };
  const optional: Array<[keyof ForgeDeviceFacts, string | undefined]> = [
    ['torchVersion', str(d.torch_version, 64)],
    ['torchError', str(d.torch_error, 300)],
    ['cudaVersion', str(d.cuda_version, 32)],
    ['hipVersion', str(d.hip_version, 64)],
    ['deviceName', str(d.device_name, 128)],
    ['mlxVersion', str(d.mlx_version, 32)],
    ['mlxError', str(d.mlx_error, 300)],
  ];
  for (const [k, v] of optional) if (v) (device as unknown as Record<string, unknown>)[k] = v;
  if (finiteInRange(d.total_memory_mb, 0, MAX_MEMORY_MB)) device.totalMemoryMb = Math.round(d.total_memory_mb);
  if (typeof d.bf16_supported === 'boolean') device.bf16Supported = d.bf16_supported;
  const inv: ForgeWorkerInventory = { python, packages, device };
  if (o.missing !== undefined) {
    if (!Array.isArray(o.missing) || o.missing.length > 64) return 'inventory.missing invalid';
    const missing = o.missing.map((m) => boundedPlain(m, 64, /^[A-Za-z0-9_.]+$/));
    if (missing.some((m) => m === undefined)) return 'inventory.missing invalid';
    inv.missing = missing as string[];
  }
  return inv;
}

/**
 * Parses and validates one JSON line from the worker. Returns the typed event or a rejection
 * reason (unknown kind, non-finite / out-of-range numbers, oversized strings).
 */
export function parseForgeWorkerEvent(line: string): { ok: true; event: ForgeWorkerEvent } | { ok: false; reason: string } {
  if (line.length > FORGE_WORKER_MAX_LINE_BYTES) return { ok: false, reason: 'line too long' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ok: false, reason: 'not JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'not an object' };
  const o = parsed as Record<string, unknown>;
  switch (o.event) {
    case 'inventory': {
      const inv = parseInventory(o);
      return typeof inv === 'string' ? { ok: false, reason: inv } : { ok: true, event: { event: 'inventory', ...inv } };
    }
    case 'step': {
      if (!finiteInRange(o.step, 0, MAX_STEP) || !Number.isInteger(o.step)) return { ok: false, reason: 'step.step invalid' };
      if (!finiteInRange(o.loss, 0, MAX_LOSS)) return { ok: false, reason: 'step.loss invalid' };
      if (!finiteInRange(o.tokens_per_sec, 0, MAX_TOKENS_PER_SEC)) return { ok: false, reason: 'step.tokens_per_sec invalid' };
      if (!finiteInRange(o.memory_mb, 0, MAX_MEMORY_MB)) return { ok: false, reason: 'step.memory_mb invalid' };
      const ev: ForgeWorkerEvent = {
        event: 'step',
        step: o.step,
        loss: o.loss,
        tokensPerSec: o.tokens_per_sec,
        memoryMb: o.memory_mb,
      };
      if (o.learning_rate !== undefined && o.learning_rate !== null) {
        if (!finiteInRange(o.learning_rate, 0, 1)) return { ok: false, reason: 'step.learning_rate invalid' };
        ev.learningRate = o.learning_rate;
      }
      return { ok: true, event: ev };
    }
    case 'checkpoint': {
      if (!finiteInRange(o.step, 0, MAX_STEP) || !Number.isInteger(o.step)) return { ok: false, reason: 'checkpoint.step invalid' };
      const path = boundedPlain(o.path, 4096);
      if (!path) return { ok: false, reason: 'checkpoint.path invalid' };
      return { ok: true, event: { event: 'checkpoint', step: o.step, path } };
    }
    case 'reload_ok': {
      const sample = boundedRedacted(o.sample, 200);
      if (sample === null) return { ok: false, reason: 'reload_ok.sample invalid' };
      return { ok: true, event: { event: 'reload_ok', sample } };
    }
    case 'done': {
      const adapterDir = boundedPlain(o.adapter_dir, 4096);
      if (!adapterDir) return { ok: false, reason: 'done.adapter_dir invalid' };
      return { ok: true, event: { event: 'done', adapterDir } };
    }
    case 'error': {
      const code = typeof o.code === 'string' && FORGE_WORKER_ERROR_CODES.has(o.code) ? o.code : 'internal_error';
      const message = boundedRedacted(o.message, 2000) ?? '';
      return { ok: true, event: { event: 'error', code, message } };
    }
    case 'unsupported': {
      const reason = boundedRedacted(o.reason, 2000);
      if (!reason) return { ok: false, reason: 'unsupported.reason invalid' };
      return { ok: true, event: { event: 'unsupported', reason } };
    }
    case 'merged': {
      const path = boundedPlain(o.path, 4096);
      if (!path) return { ok: false, reason: 'merged.path invalid' };
      return { ok: true, event: { event: 'merged', path } };
    }
    case 'quantized': {
      const path = boundedPlain(o.path, 4096);
      const format = boundedPlain(o.format, 32, /^[A-Za-z0-9_-]+$/);
      if (!path || !format) return { ok: false, reason: 'quantized fields invalid' };
      return { ok: true, event: { event: 'quantized', path, format } };
    }
    case 'log': {
      const message = boundedRedacted(o.message, 500);
      if (message === null) return { ok: false, reason: 'log.message invalid' };
      return { ok: true, event: { event: 'log', message } };
    }
    default:
      return { ok: false, reason: `unknown event kind` };
  }
}

/** Line-buffered splitter with a hard per-line byte cap (oversized lines are dropped whole). */
export class BoundedLineSplitter {
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private discarding = false;
  droppedLines = 0;

  constructor(
    private readonly onLine: (line: string) => void,
    private readonly maxLineBytes: number = FORGE_WORKER_MAX_LINE_BYTES,
  ) {}

  push(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    let start = 0;
    for (;;) {
      const nl = text.indexOf('\n', start);
      if (nl === -1) break;
      const piece = text.slice(start, nl);
      start = nl + 1;
      if (this.discarding) {
        this.discarding = false;
        this.buffer = '';
        continue;
      }
      const line = (this.buffer + piece).replace(/\r$/, '');
      this.buffer = '';
      if (Buffer.byteLength(line, 'utf8') > this.maxLineBytes) {
        this.droppedLines++;
        continue;
      }
      if (line.trim()) this.onLine(line);
    }
    if (this.discarding) return;
    this.buffer += text.slice(start);
    if (Buffer.byteLength(this.buffer, 'utf8') > this.maxLineBytes) {
      this.buffer = '';
      this.discarding = true;
      this.droppedLines++;
    }
  }

  end(): void {
    const rest = this.decoder.end();
    if (rest) this.push(rest);
    if (!this.discarding && this.buffer.trim() && Buffer.byteLength(this.buffer, 'utf8') <= this.maxLineBytes) {
      this.onLine(this.buffer.replace(/\r$/, ''));
    }
    this.buffer = '';
    this.discarding = false;
  }
}

/** Capped, redacted tail of worker stderr. */
export class RedactedTail {
  private readonly lines: string[] = [];
  constructor(
    private readonly maxLines = 60,
    private readonly maxLineChars = 500,
  ) {}
  push(line: string): void {
    const red = boundedRedacted(line, this.maxLineChars);
    if (!red) return;
    this.lines.push(red);
    if (this.lines.length > this.maxLines) this.lines.splice(0, this.lines.length - this.maxLines);
  }
  text(): string {
    return this.lines.join('\n');
  }
}

/**
 * OOM classifier with word boundaries: "CUDA/HIP out of memory", torch `OutOfMemoryError`,
 * HIP/CUDA/Metal allocation error identifiers, or a standalone upper-case `OOM` token.
 * Words that merely contain "oom" (e.g. "bloom", "room") never match.
 */
export function isOutOfMemoryText(text: string): boolean {
  if (!text) return false;
  return (
    /\bout of memory\b/i.test(text) ||
    /\bOOM\b/.test(text) ||
    /\b(?:torch\.(?:cuda\.)?)?OutOfMemoryError\b/.test(text) ||
    /\b(?:hipErrorOutOfMemory|cudaErrorMemoryAllocation|kIOGPUCommandBufferCallbackErrorOutOfMemory)\b/.test(text) ||
    /\binsufficient memory\b/i.test(text)
  );
}

// ---------------------------------------------------------------------------------------------
// Process supervision
// ---------------------------------------------------------------------------------------------

export interface ForgeWorkerExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: string;
}

export interface ForgeWorkerProcess {
  readonly pid: number | undefined;
  readonly exited: Promise<ForgeWorkerExit>;
  hasExited(): boolean;
  /**
   * SIGTERM to the process group (Windows: `taskkill /T`), SIGKILL (`taskkill /T /F`) after the
   * grace period, then waits until the direct child has exited and no group member is alive.
   */
  terminate(): Promise<void>;
  /** Kills any surviving group member after a normal exit. */
  reap(): Promise<void>;
  readonly droppedLines: () => number;
}

function readProcState(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    return stat.slice(close + 2, close + 3);
  } catch {
    return null;
  }
}

/** True if the process exists and is not a zombie. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'linux') {
    const state = readProcState(pid);
    if (state === null) return false;
    return state !== 'Z' && state !== 'X';
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** True if any non-zombie member of POSIX process group `pgid` is alive. */
export function isProcessGroupAlive(pgid: number): boolean {
  if (process.platform === 'win32' || !Number.isInteger(pgid) || pgid <= 0) return false;
  if (process.platform === 'linux') {
    let entries: string[];
    try {
      entries = readdirSync('/proc');
    } catch {
      entries = [];
    }
    if (entries.length) {
      for (const e of entries) {
        if (!/^\d+$/.test(e)) continue;
        try {
          const stat = readFileSync(`/proc/${e}/stat`, 'utf8');
          const close = stat.lastIndexOf(')');
          const fields = stat.slice(close + 2).split(' ');
          // fields[0]=state, [1]=ppid, [2]=pgrp
          if (Number(fields[2]) === pgid && fields[0] !== 'Z' && fields[0] !== 'X') return true;
        } catch {
          // process vanished
        }
      }
      return false;
    }
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // group already gone
  }
}

function taskkill(pid: number, force: boolean): Promise<void> {
  return new Promise((resolveKill) => {
    const sysRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows';
    const exe = existsSync(join(sysRoot, 'System32', 'taskkill.exe')) ? join(sysRoot, 'System32', 'taskkill.exe') : 'taskkill';
    const args = ['/PID', String(pid), '/T'];
    if (force) args.push('/F');
    try {
      const tk = spawn(exe, args, { stdio: 'ignore', windowsHide: true, shell: false });
      tk.once('error', () => resolveKill());
      tk.once('exit', () => resolveKill());
    } catch {
      resolveKill();
    }
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface LaunchWorkerOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  killGraceMs: number;
  maxLineBytes?: number;
  onLine: (line: string) => void;
  onStderrLine: (line: string) => void;
}

/** Spawns a worker detached in its own process group with piped stdio. */
export function launchWorkerProcess(opts: LaunchWorkerOptions): ForgeWorkerProcess {
  const isWin = process.platform === 'win32';
  let child: ChildProcess | null = null;
  let exitedFlag = false;
  let resolveExit!: (e: ForgeWorkerExit) => void;
  const exited = new Promise<ForgeWorkerExit>((r) => {
    resolveExit = r;
  });
  const stdoutSplit = new BoundedLineSplitter(opts.onLine, opts.maxLineBytes);
  const stderrSplit = new BoundedLineSplitter(opts.onStderrLine, 16 * 1024);

  try {
    child = spawn(opts.command, [...opts.args], {
      cwd: opts.cwd,
      env: opts.env,
      detached: !isWin,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
  } catch (err) {
    exitedFlag = true;
    resolveExit({ code: null, signal: null, spawnError: err instanceof Error ? err.message : String(err) });
  }

  if (child) {
    const c = child;
    c.stdout?.on('data', (d: Buffer) => stdoutSplit.push(d));
    c.stderr?.on('data', (d: Buffer) => stderrSplit.push(d));
    c.once('error', (err) => {
      if (exitedFlag) return;
      // 'error' without a pid means the spawn itself failed.
      if (c.pid === undefined) {
        exitedFlag = true;
        resolveExit({ code: null, signal: null, spawnError: err.message });
      }
    });
    let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    let closeTimer: NodeJS.Timeout | undefined;
    const finalize = (info: { code: number | null; signal: NodeJS.Signals | null }): void => {
      if (closeTimer) clearTimeout(closeTimer);
      stdoutSplit.end();
      stderrSplit.end();
      if (exitedFlag) return;
      exitedFlag = true;
      resolveExit(info);
    };
    c.once('exit', (code, signal) => {
      exitInfo = { code, signal };
      // A descendant that outlives the worker can hold stdout/stderr open; reap it so 'close'
      // fires, and never wait on it indefinitely.
      closeTimer = setTimeout(() => {
        if (!isWin && c.pid !== undefined) signalGroup(c.pid, 'SIGKILL');
        closeTimer = setTimeout(() => finalize(exitInfo!), 1000);
      }, 2000);
    });
    c.once('close', (code, signal) => finalize(exitInfo ?? { code, signal }));
  }

  const pid = child?.pid;
  let terminating: Promise<void> | null = null;

  const waitGroupGone = async (): Promise<void> => {
    if (isWin || pid === undefined) return;
    for (let i = 0; i < 100 && isProcessGroupAlive(pid); i++) {
      signalGroup(pid, 'SIGKILL');
      await sleep(30);
    }
  };

  const reap = async (): Promise<void> => {
    if (pid === undefined) return;
    if (isWin) return;
    if (isProcessGroupAlive(pid)) {
      signalGroup(pid, 'SIGKILL');
      await waitGroupGone();
    }
  };

  const terminate = (): Promise<void> => {
    if (terminating) return terminating;
    terminating = (async () => {
      if (pid === undefined) {
        await exited;
        return;
      }
      if (!exitedFlag) {
        if (isWin) void taskkill(pid, false);
        else signalGroup(pid, 'SIGTERM');
        const timer = setTimeout(() => {
          if (isWin) void taskkill(pid, true);
          else signalGroup(pid, 'SIGKILL');
        }, opts.killGraceMs);
        await exited;
        clearTimeout(timer);
      }
      if (!isWin) {
        // Descendants that ignored SIGTERM get SIGKILL once the grace period has elapsed.
        if (isProcessGroupAlive(pid)) {
          const deadline = Date.now() + opts.killGraceMs;
          while (Date.now() < deadline && isProcessGroupAlive(pid)) await sleep(25);
          signalGroup(pid, 'SIGKILL');
        }
        await waitGroupGone();
      }
    })();
    return terminating;
  };

  return {
    pid,
    exited,
    hasExited: () => exitedFlag,
    terminate,
    reap,
    droppedLines: () => stdoutSplit.droppedLines,
  };
}

// ---------------------------------------------------------------------------------------------
// uv runner facade
// ---------------------------------------------------------------------------------------------

export interface ForgeUvWorkerRunnerOptions {
  /** Absolute path to `uv`. Defaults to `AGENT_OS_FORGE_UV_BIN`, then PATH lookup. */
  uvBin?: string;
  /** Arguments inserted before `run` (e.g. a launcher script when `uvBin` is an interpreter). */
  uvPrefixArgs?: readonly string[];
  /** Worker script path. Defaults to `packages/forge/worker/forge_worker.py`. */
  workerScriptPath?: string;
  /** Base environment the minimal child env is derived from (default `process.env`). */
  baseEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Override pinned sets (tests / reviewed alternative indexes). */
  pinnedSets?: Partial<Record<ForgeLocalTrainingBackend, ForgePinnedDependencySet>>;
  pythonVersion?: string;
  /** Grace period between SIGTERM and SIGKILL. Default 10 s. */
  killGraceMs?: number;
  maxLineBytes?: number;
}

export interface ForgeUvWorkerRunner {
  readonly workerScriptPath: string;
  readonly killGraceMs: number;
  pinnedSet(backend: ForgeLocalTrainingBackend): ForgePinnedDependencySet;
  checkPlatform(backend: ForgeLocalTrainingBackend): { ok: true } | { ok: false; reason: string };
  resolveUv(): ForgeUvResolution;
  buildArgv(backend: ForgeLocalTrainingBackend, command: ForgeWorkerCommand, args: readonly string[]): string[];
  childEnv(): NodeJS.ProcessEnv;
  launch(params: {
    uvPath: string;
    backend: ForgeLocalTrainingBackend;
    command: ForgeWorkerCommand;
    args: readonly string[];
    cwd: string;
    onLine: (line: string) => void;
    onStderrLine: (line: string) => void;
  }): ForgeWorkerProcess;
}

export function createUvWorkerRunner(options: ForgeUvWorkerRunnerOptions = {}): ForgeUvWorkerRunner {
  const baseEnv = options.baseEnv ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const workerScriptPath = resolve(options.workerScriptPath ?? defaultForgeWorkerScriptPath());
  const killGraceMs = options.killGraceMs ?? 10_000;
  const sets = { ...FORGE_PINNED_DEPENDENCY_SETS, ...(options.pinnedSets ?? {}) };
  return {
    workerScriptPath,
    killGraceMs,
    pinnedSet: (backend) => sets[backend],
    checkPlatform: (backend) => checkPinnedSetPlatform(sets[backend], platform, arch),
    resolveUv: () =>
      resolveUvBinary({ uvBin: options.uvBin, uvPrefixArgs: options.uvPrefixArgs, env: baseEnv, platform }),
    buildArgv: (backend, command, args) =>
      buildUvRunArgv(sets[backend], workerScriptPath, command, args, { pythonVersion: options.pythonVersion }),
    childEnv: () => buildForgeWorkerEnv(baseEnv),
    launch: (p) =>
      launchWorkerProcess({
        command: p.uvPath,
        args: [...(options.uvPrefixArgs ?? []), ...buildUvRunArgv(sets[p.backend], workerScriptPath, p.command, p.args, { pythonVersion: options.pythonVersion })],
        cwd: p.cwd,
        env: buildForgeWorkerEnv(baseEnv),
        killGraceMs,
        maxLineBytes: options.maxLineBytes,
        onLine: p.onLine,
        onStderrLine: p.onStderrLine,
      }),
  };
}

// ---------------------------------------------------------------------------------------------
// Artifact digests
// ---------------------------------------------------------------------------------------------

function hashFile(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const h = createHash('sha256');
    const s = createReadStream(path);
    s.on('data', (d) => h.update(d));
    s.on('error', reject);
    s.on('end', () => resolveHash(h.digest('hex')));
  });
}

/**
 * sha256 over a directory: sorted POSIX relative paths, each with its file sha256
 * (`<relpath>\0<sha256>\n`). Symlinks and special files are refused.
 */
export async function computeDirectoryDigest(dir: string, maxFiles = 20_000): Promise<string> {
  const root = resolve(dir);
  const st = lstatSync(root);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Artifact path is not a directory: ${dir}`);
  const files: string[] = [];
  const walk = (abs: string): void => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const p = join(abs, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Artifact directory contains a symlink: ${relative(root, p)}`);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile()) {
        files.push(p);
        if (files.length > maxFiles) throw new Error('Artifact directory has too many files.');
      } else throw new Error(`Artifact directory contains a special file: ${relative(root, p)}`);
    }
  };
  walk(root);
  if (files.length === 0) throw new Error('Artifact directory is empty.');
  const rels = files.map((f) => ({ abs: f, rel: relative(root, f).split(sep).join('/') }));
  rels.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const outer = createHash('sha256');
  for (const f of rels) {
    outer.update(`${f.rel}\0${await hashFile(f.abs)}\n`);
  }
  return outer.digest('hex');
}

export async function computeFileDigest(path: string): Promise<string> {
  const st = lstatSync(path);
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Artifact path is not a regular file: ${path}`);
  return hashFile(path);
}

/** Resolves a worker-reported path and returns it only if it stays inside `root`. */
export function containedPath(root: string, reported: string): string | null {
  const rootAbs = resolve(root);
  const abs = resolve(rootAbs, reported);
  const rel = relative(rootAbs, abs);
  if (rel === '') return abs;
  if (rel.startsWith('..') || isAbsolute(rel)) return null;
  return abs;
}
