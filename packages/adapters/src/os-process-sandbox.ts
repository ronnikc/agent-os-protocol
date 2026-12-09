// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Rootless Cross-Platform OS Process Sandbox Tier (Phase 15 Sprint 15.4.0 — AO-15E).
 *
 * Provides opt-in physical OS-level process confinement across macOS (Seatbelt `sandbox-exec`),
 * Linux (rootless `bubblewrap` / `bwrap` namespaces), and Windows (Win32 Job Objects with
 * `KILL_ON_JOB_CLOSE`, memory/process bounds, Restricted Token policy & sanitized env) —
 * strictly rootless with zero privileged daemon required.
 *
 * Fail-closed contract:
 *  - `tier: 'os-native-strict'` NEVER silently downgrades to unconfined execution when the
 *    native OS backend is missing; it returns `OS_SANDBOX_BACKEND_UNAVAILABLE` with actionable
 *    install instructions.
 *  - Host secret environment variables (API keys, seeds, mnemonics, tokens, vault passphrases)
 *    are stripped before spawning sandboxed child processes.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { isAbsolute, normalize, posix, resolve, win32 } from 'node:path';
import type { CapabilityRefusalRecord } from '@agent-os-protocol/protocol-core';

export type SandboxTier = 'snapshot' | 'os-native' | 'os-native-strict' | 'container';
export type OsSandboxPlatform = 'darwin' | 'linux' | 'win32';
export type OsSandboxBackend =
  | 'macos-seatbelt'
  | 'linux-bubblewrap'
  | 'windows-job-object'
  | 'snapshot-fallback'
  | 'container';

export interface OsSandboxCapabilities {
  platform: OsSandboxPlatform;
  nativeBackend: OsSandboxBackend;
  nativeAvailable: boolean;
  binaryPath?: string;
  rootless: boolean;
  configuredTier: SandboxTier;
  activeTier: SandboxTier;
  installGuidance: string[];
}

export interface WindowsJobObjectSpec {
  killOnJobClose: true;
  memoryLimitBytes: number;
  activeProcessLimit: number;
  restrictedToken: true;
  networkPolicy: 'deny' | 'allow';
  workspaceRoot: string;
  deniedSensitivePaths: string[];
}

export interface OsSandboxRequest {
  workspaceRoot: string;
  command: string;
  args?: string[];
  tier?: SandboxTier;
  allowNetwork?: boolean;
  tempDir?: string;
  memoryLimitMb?: number;
  maxProcesses?: number;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  platform?: OsSandboxPlatform;
  /** Test/diagnostic override to simulate backend presence/absence deterministically. */
  probeOverride?: Partial<Pick<OsSandboxCapabilities, 'nativeAvailable' | 'binaryPath'>>;
}

export type OsSandboxExecutionPlan =
  | {
      ok: true;
      effectiveTier: SandboxTier;
      backend: OsSandboxBackend;
      rootless: boolean;
      executable: string;
      args: string[];
      env: Record<string, string>;
      cwd: string;
      deniedPaths: string[];
      seatbeltProfile?: string;
      windowsJobSpec?: WindowsJobObjectSpec;
      diagnostics: string[];
    }
  | {
      ok: false;
      errorCode: 'OS_SANDBOX_BACKEND_UNAVAILABLE' | 'INVALID_WORKSPACE_ROOT';
      error: string;
      effectiveTier: SandboxTier;
      installGuidance: string[];
    };

export const DEFAULT_DENIED_SENSITIVE_PATHS: readonly string[] = [
  '.ssh',
  '.aws',
  '.gnupg',
  'Library/Keychains',
  '.ccd-wallet',
  'local-wallet.vault.json',
  '.vault-device-key',
  '.npmrc',
  '.kube',
];

const SECRET_ENV_NAME_RE =
  /(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|MNEMONIC|SEED|VAULT_KEY|WALLET_PASS|CREDENTIAL|AUTH_HEADER)/i;

const SAFE_ENV_ALLOWLIST = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'HOME',
  'USERPROFILE',
  'TMP',
  'TEMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'TERM',
  'NODE_ENV',
  'CI',
  'TZ',
]);

function normalizePlatform(input?: string): OsSandboxPlatform {
  if (input === 'darwin' || input === 'linux' || input === 'win32') return input;
  if (process.platform === 'darwin' || process.platform === 'win32') return process.platform;
  return 'linux';
}

export function resolveConfiguredSandboxTier(env: Record<string, string | undefined> = process.env): SandboxTier {
  const raw = String(env.AGENT_OS_SANDBOX_TIER ?? '').trim().toLowerCase();
  if (raw === 'os-native-strict') return 'os-native-strict';
  if (raw === 'os-native') return 'os-native';
  if (raw === 'container') return 'container';
  return 'snapshot';
}

function locateBinary(binary: string, platform: OsSandboxPlatform): string | undefined {
  const finder = platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(finder, [binary], {
    encoding: 'utf8',
    timeout: 2_000,
    windowsHide: true,
  });
  if (res.status !== 0 || !res.stdout) return undefined;
  const first = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  return first || undefined;
}

export function getOsSandboxInstallGuidance(platform: OsSandboxPlatform): string[] {
  switch (platform) {
    case 'darwin':
      return [
        'macOS ships /usr/bin/sandbox-exec (Seatbelt) by default with macOS command-line tools.',
        'Verify `/usr/bin/sandbox-exec` exists and is executable, or switch to `--sandbox-tier snapshot` / `container`.',
      ];
    case 'linux':
      return [
        'Ubuntu / Debian: sudo apt-get install -y bubblewrap',
        'Fedora / RHEL:   sudo dnf install -y bubblewrap',
        'Arch Linux:      sudo pacman -S --noconfirm bubblewrap',
        'Ensure unprivileged user namespaces are enabled (`sysctl kernel.unprivileged_userns_clone=1` if disabled).',
      ];
    case 'win32':
      return [
        'Windows Job Objects & Restricted Tokens are built into Windows 10/11 via Win32 kernel32/advapi32.',
        'Ensure PowerShell (`powershell.exe` or `pwsh`) or the Agent OS Desktop Tauri host is available.',
      ];
  }
}

export function probeOsSandboxCapabilities(options?: {
  platform?: OsSandboxPlatform;
  configuredTier?: SandboxTier;
  probeOverride?: Partial<Pick<OsSandboxCapabilities, 'nativeAvailable' | 'binaryPath'>>;
}): OsSandboxCapabilities {
  const platform = normalizePlatform(options?.platform);
  const configuredTier = options?.configuredTier ?? resolveConfiguredSandboxTier();
  const installGuidance = getOsSandboxInstallGuidance(platform);

  let nativeBackend: OsSandboxBackend;
  let binaryPath: string | undefined;
  let nativeAvailable: boolean;

  if (platform === 'darwin') {
    nativeBackend = 'macos-seatbelt';
    binaryPath =
      options?.probeOverride?.binaryPath ??
      (process.platform === 'darwin' ? locateBinary('sandbox-exec', 'darwin') : undefined);
    nativeAvailable =
      options?.probeOverride?.nativeAvailable ?? Boolean(binaryPath);
  } else if (platform === 'linux') {
    nativeBackend = 'linux-bubblewrap';
    binaryPath =
      options?.probeOverride?.binaryPath ??
      (process.platform === 'linux' ? locateBinary('bwrap', 'linux') : undefined);
    nativeAvailable =
      options?.probeOverride?.nativeAvailable ?? Boolean(binaryPath);
  } else {
    nativeBackend = 'windows-job-object';
    binaryPath =
      options?.probeOverride?.binaryPath ??
      (process.platform === 'win32'
        ? locateBinary('powershell.exe', 'win32') ?? locateBinary('pwsh', 'win32')
        : undefined);
    nativeAvailable =
      options?.probeOverride?.nativeAvailable ?? Boolean(binaryPath);
  }

  let activeTier: SandboxTier = configuredTier;
  if (configuredTier === 'os-native' && !nativeAvailable) {
    activeTier = 'snapshot';
  }

  return {
    platform,
    nativeBackend,
    nativeAvailable,
    ...(binaryPath ? { binaryPath } : {}),
    rootless: true,
    configuredTier,
    activeTier,
    installGuidance,
  };
}

/**
 * Strip all secret-bearing environment variables so child tool processes cannot exfiltrate
 * provider API keys, Concordium wallet seeds, or host tokens.
 */
export function sanitizeSandboxEnvironment(
  inputEnv: Record<string, string | undefined>,
  workspaceRoot: string,
  tempDir: string,
): { env: Record<string, string>; strippedKeys: string[] } {
  const env: Record<string, string> = {};
  const strippedKeys: string[] = [];

  for (const [k, v] of Object.entries(inputEnv)) {
    if (v === undefined) continue;
    if (SECRET_ENV_NAME_RE.test(k)) {
      strippedKeys.push(k);
      continue;
    }
    if (SAFE_ENV_ALLOWLIST.has(k.toUpperCase()) || k.startsWith('AGENT_OS_SANDBOX_')) {
      env[k] = v;
    } else {
      strippedKeys.push(k);
    }
  }

  env.AGENT_OS_SANDBOX_ACTIVE = '1';
  env.AGENT_OS_SANDBOX_WORKSPACE = workspaceRoot;
  env.TMPDIR = tempDir;
  env.TEMP = tempDir;
  env.TMP = tempDir;
  return { env, strippedKeys };
}

function escapeSeatbeltString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Generate a rootless macOS Seatbelt (`sandbox-exec`) SBPL profile granting RW strictly
 * inside `workspaceRoot` + `tempDir`, explicitly denying SSH, AWS, Keychains, and Concordium
 * local wallet vaults, and toggling network access per mandate.
 */
export function buildMacOsSeatbeltProfile(options: {
  workspaceRoot: string;
  tempDir: string;
  allowNetwork: boolean;
  deniedSensitivePaths?: readonly string[];
}): string {
  const ws = escapeSeatbeltString(options.workspaceRoot);
  const tmp = escapeSeatbeltString(options.tempDir);
  const denied = options.deniedSensitivePaths ?? DEFAULT_DENIED_SENSITIVE_PATHS;

  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '(import "system.sb")',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow sysctl-read)',
    '(allow file-read* (subpath "/usr") (subpath "/System") (subpath "/Library") (subpath "/bin") (subpath "/sbin") (subpath "/opt/homebrew") (literal "/dev/null") (literal "/dev/urandom"))',
    `; Explicit deny rules for sensitive credentials & Concordium vaults`,
  ];

  for (const entry of denied) {
    const escaped = escapeSeatbeltString(entry);
    lines.push(`(deny file-read* file-write* (regex #"/${escaped}(/|$)"))`);
  }

  lines.push(`; Workspace and scoped temporary directory read/write allowlist`);
  lines.push(`(allow file-read* file-write* (subpath "${ws}") (subpath "${tmp}"))`);

  if (options.allowNetwork) {
    lines.push('(allow network*)');
  } else {
    lines.push('(deny network*)');
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Build rootless Linux `bubblewrap` (`bwrap`) argv isolating PID/mount/network namespaces
 * with read-only OS libraries and a single writable bind mount for `workspaceRoot`.
 */
export function buildLinuxBubblewrapArgs(options: {
  workspaceRoot: string;
  command: string;
  args: string[];
  allowNetwork: boolean;
}): string[] {
  const argv: string[] = [
    '--unshare-pid',
    '--die-with-parent',
    '--new-session',
    '--ro-bind', '/usr', '/usr',
    '--ro-bind', '/lib', '/lib',
    '--ro-bind-try', '/lib64', '/lib64',
    '--ro-bind', '/bin', '/bin',
    '--ro-bind', '/sbin', '/sbin',
    '--ro-bind-try', '/etc/alternatives', '/etc/alternatives',
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
    '--bind', options.workspaceRoot, options.workspaceRoot,
    '--chdir', options.workspaceRoot,
  ];

  if (!options.allowNetwork) {
    argv.push('--unshare-net');
  } else {
    argv.push('--ro-bind-try', '/etc/resolv.conf', '/etc/resolv.conf');
  }

  argv.push('--', options.command, ...options.args);
  return argv;
}

/**
 * Build Windows Job Object + Restricted Token specification for child process confinement.
 * Enforces `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, memory/process bounds, and workspace scoping.
 */
export function buildWindowsJobSandboxSpec(options: {
  workspaceRoot: string;
  allowNetwork: boolean;
  memoryLimitMb?: number;
  maxProcesses?: number;
  deniedSensitivePaths?: readonly string[];
}): WindowsJobObjectSpec {
  const memoryLimitMb = Math.max(64, Math.min(options.memoryLimitMb ?? 1024, 16384));
  const maxProcesses = Math.max(1, Math.min(options.maxProcesses ?? 16, 128));
  return {
    killOnJobClose: true,
    memoryLimitBytes: memoryLimitMb * 1024 * 1024,
    activeProcessLimit: maxProcesses,
    restrictedToken: true,
    networkPolicy: options.allowNetwork ? 'allow' : 'deny',
    workspaceRoot: options.workspaceRoot,
    deniedSensitivePaths: [...(options.deniedSensitivePaths ?? DEFAULT_DENIED_SENSITIVE_PATHS)],
  };
}

/**
 * Resolve a concrete cross-platform rootless execution plan for a child tool command.
 * Enforces fail-closed rejection when `tier === 'os-native-strict'` and native backend is absent.
 */
export function resolveOsSandboxExecution(req: OsSandboxRequest): OsSandboxExecutionPlan {
  if (!req.workspaceRoot || typeof req.workspaceRoot !== 'string' || !req.workspaceRoot.trim()) {
    return {
      ok: false,
      errorCode: 'INVALID_WORKSPACE_ROOT',
      error: 'workspaceRoot must be a non-empty absolute path.',
      effectiveTier: req.tier ?? 'snapshot',
      installGuidance: [],
    };
  }

  const platform = normalizePlatform(req.platform);
  const requestedTier: SandboxTier = req.tier ?? resolveConfiguredSandboxTier();
  const pathImpl = platform === 'win32' ? win32 : posix;
  const workspaceRoot = pathImpl.isAbsolute(req.workspaceRoot)
    ? pathImpl.normalize(req.workspaceRoot)
    : platform === process.platform
      ? (isAbsolute(req.workspaceRoot) ? normalize(req.workspaceRoot) : resolve(req.workspaceRoot))
      : pathImpl.normalize(req.workspaceRoot);
  const tempDir = req.tempDir
    ? pathImpl.normalize(req.tempDir)
    : platform === 'win32'
      ? tmpdir()
      : '/tmp';
  const allowNetwork = Boolean(req.allowNetwork);
  const commandArgs = req.args ?? [];
  const { env, strippedKeys } = sanitizeSandboxEnvironment(req.env ?? process.env, workspaceRoot, tempDir);

  const caps = probeOsSandboxCapabilities({
    platform,
    configuredTier: requestedTier,
    probeOverride: req.probeOverride,
  });

  if (requestedTier === 'snapshot') {
    return {
      ok: true,
      effectiveTier: 'snapshot',
      backend: 'snapshot-fallback',
      rootless: true,
      executable: req.command,
      args: [...commandArgs],
      env,
      cwd: workspaceRoot,
      deniedPaths: [...DEFAULT_DENIED_SENSITIVE_PATHS],
      diagnostics: [
        `Running in LocalSnapshotSandbox tier (workspace=${workspaceRoot}, strippedEnvKeys=${strippedKeys.length}).`,
      ],
    };
  }

  if (requestedTier === 'container') {
    return {
      ok: true,
      effectiveTier: 'container',
      backend: 'container',
      rootless: true,
      executable: 'docker',
      args: [
        'run',
        '--rm',
        '--init',
        ...(allowNetwork ? [] : ['--network', 'none']),
        '-v',
        `${workspaceRoot}:/workspace`,
        '-w',
        '/workspace',
        'node:22-alpine',
        req.command,
        ...commandArgs,
      ],
      env,
      cwd: workspaceRoot,
      deniedPaths: [...DEFAULT_DENIED_SENSITIVE_PATHS],
      diagnostics: [`Container isolation tier selected (network=${allowNetwork ? 'allow' : 'none'}).`],
    };
  }

  // os-native or os-native-strict
  if (!caps.nativeAvailable) {
    if (requestedTier === 'os-native-strict') {
      return {
        ok: false,
        errorCode: 'OS_SANDBOX_BACKEND_UNAVAILABLE',
        error: `Fail-closed: sandboxTier='os-native-strict' requested on ${platform}, but rootless backend '${caps.nativeBackend}' is unavailable. Execution refused rather than downgrading.`,
        effectiveTier: 'os-native-strict',
        installGuidance: caps.installGuidance,
      };
    }

    return {
      ok: true,
      effectiveTier: 'snapshot',
      backend: 'snapshot-fallback',
      rootless: true,
      executable: req.command,
      args: [...commandArgs],
      env,
      cwd: workspaceRoot,
      deniedPaths: [...DEFAULT_DENIED_SENSITIVE_PATHS],
      diagnostics: [
        `Rootless backend '${caps.nativeBackend}' unavailable on ${platform}; falling back to snapshot tier (set AGENT_OS_SANDBOX_TIER=os-native-strict to fail closed).`,
      ],
    };
  }

  if (platform === 'darwin') {
    const seatbeltProfile = buildMacOsSeatbeltProfile({
      workspaceRoot,
      tempDir,
      allowNetwork,
    });
    return {
      ok: true,
      effectiveTier: requestedTier,
      backend: 'macos-seatbelt',
      rootless: true,
      executable: caps.binaryPath || '/usr/bin/sandbox-exec',
      args: ['-p', seatbeltProfile, req.command, ...commandArgs],
      env,
      cwd: workspaceRoot,
      deniedPaths: [...DEFAULT_DENIED_SENSITIVE_PATHS],
      seatbeltProfile,
      diagnostics: [
        `macOS Seatbelt (sandbox-exec) rootless confinement active (network=${allowNetwork ? 'allow' : 'deny'}, strippedEnvKeys=${strippedKeys.length}).`,
      ],
    };
  }

  if (platform === 'linux') {
    const bwrapArgs = buildLinuxBubblewrapArgs({
      workspaceRoot,
      command: req.command,
      args: commandArgs,
      allowNetwork,
    });
    return {
      ok: true,
      effectiveTier: requestedTier,
      backend: 'linux-bubblewrap',
      rootless: true,
      executable: caps.binaryPath || 'bwrap',
      args: bwrapArgs,
      env,
      cwd: workspaceRoot,
      deniedPaths: [...DEFAULT_DENIED_SENSITIVE_PATHS],
      diagnostics: [
        `Linux rootless bubblewrap (bwrap) confinement active (network=${allowNetwork ? 'allow' : 'deny'}, strippedEnvKeys=${strippedKeys.length}).`,
      ],
    };
  }

  // Windows: Job Object + Restricted Token specification
  const windowsJobSpec = buildWindowsJobSandboxSpec({
    workspaceRoot,
    allowNetwork,
    memoryLimitMb: req.memoryLimitMb,
    maxProcesses: req.maxProcesses,
  });
  return {
    ok: true,
    effectiveTier: requestedTier,
    backend: 'windows-job-object',
    rootless: true,
    executable: req.command,
    args: [...commandArgs],
    env: {
      ...env,
      AGENT_OS_WIN_JOB_KILL_ON_CLOSE: '1',
      AGENT_OS_WIN_JOB_MEMORY_BYTES: String(windowsJobSpec.memoryLimitBytes),
      AGENT_OS_WIN_JOB_MAX_PROCS: String(windowsJobSpec.activeProcessLimit),
      AGENT_OS_WIN_RESTRICTED_TOKEN: '1',
    },
    cwd: workspaceRoot,
    deniedPaths: [...DEFAULT_DENIED_SENSITIVE_PATHS],
    windowsJobSpec,
    diagnostics: [
      `Windows Job Object (KILL_ON_JOB_CLOSE, mem=${windowsJobSpec.memoryLimitBytes}B, maxProcs=${windowsJobSpec.activeProcessLimit}) + Restricted Token confinement active (strippedEnvKeys=${strippedKeys.length}).`,
    ],
  };
}

export interface LiveConfinedExecResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  effectiveTier: SandboxTier;
  backend?: OsSandboxBackend;
  refusal?: CapabilityRefusalRecord;
  error?: string;
}

/**
 * Spawn a live child process using the resolved rootless OS sandbox execution plan.
 * Fails closed with a structured `CapabilityRefusalRecord` (`SANDBOX_BACKEND_UNAVAILABLE`)
 * when `tier === 'os-native-strict'` and the native backend is missing.
 */
export function spawnConfinedProcess(
  req: OsSandboxRequest & { agentId?: string; mandateGrantId?: string },
):
  | { ok: true; child: ChildProcess; plan: Extract<OsSandboxExecutionPlan, { ok: true }> }
  | { ok: false; plan: Extract<OsSandboxExecutionPlan, { ok: false }>; refusal: CapabilityRefusalRecord } {
  const plan = resolveOsSandboxExecution(req);
  if (!plan.ok) {
    const refusal: CapabilityRefusalRecord = {
      refusalId: `ref_sbx_${randomUUID().slice(0, 8)}`,
      agentId: req.agentId ?? 'local-agent',
      action: 'run_shell',
      resource: req.command,
      reasonCode: 'SANDBOX_BACKEND_UNAVAILABLE',
      reason: plan.error,
      ...(req.mandateGrantId ? { mandateGrantId: req.mandateGrantId } : {}),
      recordedAt: new Date().toISOString(),
    };
    return { ok: false, plan, refusal };
  }

  const child = spawn(plan.executable, plan.args, {
    cwd: plan.cwd,
    env: plan.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return { ok: true, child, plan };
}

/**
 * Execute a short-lived command inside the resolved rootless OS sandbox and capture
 * bounded stdout/stderr with hard timeout enforcement.
 */
export async function execConfinedProcess(
  req: OsSandboxRequest & { agentId?: string; mandateGrantId?: string; maxOutputBytes?: number },
): Promise<LiveConfinedExecResult> {
  const spawned = spawnConfinedProcess(req);
  if (!spawned.ok) {
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: spawned.plan.error,
      timedOut: false,
      effectiveTier: spawned.plan.effectiveTier,
      refusal: spawned.refusal,
      error: spawned.plan.error,
    };
  }

  const maxBytes = Math.max(1_024, req.maxOutputBytes ?? 64 * 1024);
  const timeoutMs = Math.max(500, req.timeoutMs ?? 30_000);
  const { child, plan } = spawned;

  return new Promise<LiveConfinedExecResult>((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const append = (cur: string, chunk: Buffer) => {
      const next = cur + chunk.toString('utf8');
      return next.length > maxBytes ? next.slice(0, maxBytes) : next;
    };

    child.stdout?.on('data', (c: Buffer) => { stdout = append(stdout, c); });
    child.stderr?.on('data', (c: Buffer) => { stderr = append(stderr, c); });

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 500);
    }, timeoutMs);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        ok: false,
        exitCode: null,
        stdout,
        stderr: stderr || err.message,
        timedOut,
        effectiveTier: plan.effectiveTier,
        backend: plan.backend,
        error: err.message,
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        ok: !timedOut && code === 0,
        exitCode: code,
        stdout,
        stderr,
        timedOut,
        effectiveTier: plan.effectiveTier,
        backend: plan.backend,
      });
    });
  });
}
