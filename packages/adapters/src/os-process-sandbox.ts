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
 *  - Git metadata the HOST executes stays read-only while commits keep working (bwrap, Seatbelt,
 *    container): `config`, `config.worktree`, `commondir`, `hooks/`, `info/` of every in-root git
 *    dir (nested repos, submodule and worktree git dirs included), gitfiles, `.husky`,
 *    `.githooks`, the configured `core.hooksPath`, in-root config-run programs and include files.
 *    Objects, refs, the index, `HEAD`, logs, `packed-refs`, `COMMIT_EDITMSG`, `ORIG_HEAD` stay
 *    writable. Credential-bearing configs are bound as a redacted copy (Seatbelt: unreadable):
 *    agent runtimes never push from inside the sandbox — publishing (`git push`) runs on the host
 *    through `@agent-os/relay` `workbench-publisher`, with the host's own credentials — and the
 *    sandbox has no HOME credential helpers and, by default, no network. New nested repositories
 *    (or a new `commondir`) that a mount namespace cannot stop are quarantined after the run
 *    (`afterRun`). See `@agent-os-protocol/protocol-core` `sandbox-git-protection`.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, normalize, posix, resolve, win32 } from 'node:path';
import {
  SANDBOX_GIT_PROTECTION_REFUSED_CODE,
  SANDBOX_PROXY_SOCKET_IN_SANDBOX,
  auditWorkspaceGitAfterRun,
  buildZeroCredentialChildEnv,
  describeSandboxNetworkMode,
  planWorkspaceGitProtection,
  redactSensitiveText,
  scanWorkspaceForSandbox,
  seatbeltGitMetadataDenyWriteRegexes,
  type WorkspaceGitAuditResult,
  type WorkspaceGitProtectionPlan,
  type CapabilityRefusalRecord,
  type SandboxCredentialBroker,
  type SandboxEnvVerificationRecord,
  type SandboxNetworkMode,
  type SandboxNetworkReport,
  type WorkspaceSecretPath,
} from '@agent-os-protocol/protocol-core';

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
  /**
   * Per-turn zero-credential proxy session. Only the scoped token + proxy address are injected
   * (`AGENT_OS_SESSION_TOKEN`, `AGENT_OS_PROXY_URL`, and `AGENT_OS_PROXY_SOCKET` when the proxy
   * socket is bind-mounted into a network-isolated bwrap sandbox) — never raw keys.
   */
  proxySession?: { proxyUrl: string; sessionToken: string; proxySocketPath?: string };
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
      /** What the plan actually enforces for networking (same vocabulary as the Rust host). */
      network: SandboxNetworkReport;
      /** Workspace secret files/dirs masked inside the sandbox (empty when the backend cannot mask). */
      maskedSecretPaths: string[];
      /** Verification of THIS env immediately after building it (always leakCount 0 on ok plans). */
      zeroCredentialVerification: SandboxEnvVerificationRecord;
      /** Git metadata protection the backend enforces (absent when it cannot confine files). */
      gitProtection?: AgentGitProtectionReport;
      /**
       * Call once the child has exited (idempotent, cached): removes the redacted-config temp files
       * and quarantines git metadata the run created that the backend could not refuse.
       */
      afterRun?: () => WorkspaceGitAuditResult;
    }
  | {
      ok: false;
      errorCode: 'OS_SANDBOX_BACKEND_UNAVAILABLE' | 'INVALID_WORKSPACE_ROOT' | 'SANDBOX_CREDENTIAL_LEAK_BLOCKED' | typeof SANDBOX_GIT_PROTECTION_REFUSED_CODE;
      error: string;
      effectiveTier: SandboxTier;
      installGuidance: string[];
      /** Number of offending env entries when `errorCode === 'SANDBOX_CREDENTIAL_LEAK_BLOCKED'`. */
      leakCount?: number;
    };

/** What an ok plan does to the workspace's git metadata (agent-runtime `metadata` mode). */
export interface AgentGitProtectionReport {
  mode: 'metadata';
  /** Re-bound read-only (Seatbelt: write-denied). */
  readOnlyPaths: string[];
  /** Re-bound read-write onto themselves so they cannot be renamed or replaced. */
  pinnedDirs: string[];
  /** Credential-bearing configs bound as a redacted copy. */
  redactedConfigPaths: string[];
  /** Credential-bearing configs made unreadable (Seatbelt cannot substitute a copy). */
  unreadableConfigPaths: string[];
  /** Git dirs bound read-only as a whole (symlinked metadata): commits there fail. */
  wholeGitDirs: string[];
  /** The backend refuses new git metadata itself (Seatbelt) instead of the post-run audit. */
  refusesNewMetadata: boolean;
}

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
 * Build the sandboxed child env with the shared zero-credential ALLOWLIST builder
 * (`buildZeroCredentialChildEnv`, protocol-core — the single source of truth, R-43): only base
 * keys (case-insensitive on Windows) and `AGENT_OS_SANDBOX_*` pass, every value is checked for
 * credential formats, and an optional per-turn proxy session token is the only credential-like
 * entry a child can ever receive.
 */
export function sanitizeSandboxEnvironment(
  inputEnv: Record<string, string | undefined>,
  workspaceRoot: string,
  tempDir: string,
  options: {
    platform?: OsSandboxPlatform;
    proxySession?: { proxyUrl: string; sessionToken: string; proxySocketPath?: string };
    sandboxOwned?: Record<string, string>;
  } = {},
): { env: Record<string, string>; strippedKeys: string[]; leaks: { name: string; reason: string }[] } {
  const built = buildZeroCredentialChildEnv(inputEnv, {
    platform: options.platform ?? normalizePlatform(),
    allowPrefixes: ['AGENT_OS_SANDBOX_'],
    overrides: {
      AGENT_OS_SANDBOX_ACTIVE: '1',
      AGENT_OS_SANDBOX_WORKSPACE: workspaceRoot,
      TMPDIR: tempDir,
      TEMP: tempDir,
      TMP: tempDir,
    },
    ...(options.sandboxOwned ? { sandboxOwned: options.sandboxOwned } : {}),
    ...(options.proxySession ? { proxySession: options.proxySession } : {}),
  });
  return { env: built.env, strippedKeys: built.droppedKeys, leaks: built.verification.leaks };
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
  /** Workspace secret files/dirs to deny (appended last so they override the workspace allow). */
  maskedSecretPaths?: readonly WorkspaceSecretPath[];
  /** With `allowNetwork: false`, only this loopback port (the credential proxy) is reachable. */
  proxyPort?: number;
  /** Git metadata protection (agent-runtime `metadata` mode); appended after the workspace allow. */
  gitProtection?: { readOnly: ReadonlyArray<{ path: string; kind: 'file' | 'dir' }>; pinnedDirs: readonly string[]; unreadableConfigs: readonly string[] };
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
    if (typeof options.proxyPort === 'number' && options.proxyPort > 0) {
      lines.push(`(allow network-outbound (remote ip "localhost:${Math.floor(options.proxyPort)}"))`);
    }
  }

  // Workspace secret files: later SBPL rules win, so these come after the workspace allow.
  lines.push('; Workspace secret files (.env, .env.* except templates) are never readable');
  lines.push('(deny file-read* file-write* (regex #"/\\.env(\\.[^/]*)?$"))');
  lines.push('(allow file-read* (regex #"/\\.env\\.(example|sample|template)$"))');
  for (const p of options.maskedSecretPaths ?? []) {
    const escaped = escapeSeatbeltString(p.path);
    lines.push(p.kind === 'dir' ? `(deny file-read* file-write* (subpath "${escaped}"))` : `(deny file-read* file-write* (literal "${escaped}"))`);
  }

  if (options.gitProtection) {
    // The host executes git metadata: no new `.git` anywhere, no writes to any git dir's config,
    // commondir, hooks/ or info/, nor to .husky / .githooks; pinned dirs cannot be renamed.
    const gp = options.gitProtection;
    lines.push('; Git metadata executed by the host (objects, refs, index, HEAD, logs stay writable)');
    for (const r of seatbeltGitMetadataDenyWriteRegexes(options.workspaceRoot)) lines.push(`(deny file-write* (regex #"${r}"))`);
    for (const d of gp.pinnedDirs) lines.push(`(deny file-write* (literal "${escapeSeatbeltString(d)}"))`);
    for (const r of gp.readOnly) {
      const e = escapeSeatbeltString(r.path);
      lines.push(r.kind === 'dir' ? `(deny file-write* (subpath "${e}"))` : `(deny file-write* (literal "${e}"))`);
    }
    for (const c of gp.unreadableConfigs) lines.push(`(deny file-read* file-write* (literal "${escapeSeatbeltString(c)}"))`);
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
  /** Workspace secret files (masked with /dev/null) and dirs (masked with an empty tmpfs). */
  maskedSecretPaths?: readonly WorkspaceSecretPath[];
  /** Host proxy unix socket, bound at `/run/agent-os/proxy.sock` when the network is isolated. */
  proxySocketPath?: string;
  /** Dirs re-bound read-write onto themselves (cannot be renamed / replaced), parents first. */
  pinnedDirs?: readonly string[];
  /** Paths re-bound read-only over the writable workspace, parents first. */
  readOnlyPaths?: readonly string[];
  /** Files bound read-only from `source` over `path` (redacted git configs). */
  fileOverlays?: ReadonlyArray<{ source: string; path: string }>;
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
  ];
  // Git metadata: pinned git dirs (rw), then read-only metadata, then redacted configs.
  const overlaid = new Set((options.fileOverlays ?? []).map((o) => o.path));
  for (const d of options.pinnedDirs ?? []) argv.push('--bind', d, d);
  for (const p of options.readOnlyPaths ?? []) if (!overlaid.has(p)) argv.push('--ro-bind', p, p);
  for (const o of options.fileOverlays ?? []) argv.push('--ro-bind', o.source, o.path);
  // Masks come AFTER the writable workspace bind so they win.
  for (const p of options.maskedSecretPaths ?? []) {
    if (p.kind === 'dir') argv.push('--tmpfs', p.path);
    else argv.push('--ro-bind', '/dev/null', p.path);
  }
  argv.push('--chdir', options.workspaceRoot);

  if (!options.allowNetwork) {
    argv.push('--unshare-net');
    if (options.proxySocketPath) {
      argv.push('--bind', options.proxySocketPath, SANDBOX_PROXY_SOCKET_IN_SANDBOX);
    }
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

interface PreparedAgentGitProtection {
  plan: WorkspaceGitProtectionPlan;
  overlays: Array<{ source: string; path: string }>;
  report: AgentGitProtectionReport;
  afterRun: () => WorkspaceGitAuditResult;
}

/**
 * Plans `metadata`-mode git protection for an agent-runtime sandbox. With `materialize`, redacted
 * configs are written (0600, in a private 0700 temp dir) for bind backends; Seatbelt makes them
 * unreadable instead. `afterRun` removes the temp dir and, unless the backend refuses new metadata
 * itself, audits the workspace and quarantines what the run created.
 */
function prepareAgentGitProtection(
  workspaceRoot: string,
  gitEntries: readonly string[],
  backend: 'bind' | 'seatbelt',
): { ok: true; value: PreparedAgentGitProtection } | { ok: false; error: string } {
  const plan = planWorkspaceGitProtection(workspaceRoot, gitEntries, { gitDirMode: 'metadata' });
  if (plan.refusal) return { ok: false, error: `Fail-closed: ${plan.refusal}` };
  const overlays: Array<{ source: string; path: string }> = [];
  let tempDir: string | null = null;
  if (backend === 'bind' && plan.redactedConfigs.length > 0) {
    tempDir = mkdtempSync(join(tmpdir(), 'aos-agent-git-'));
    plan.redactedConfigs.forEach((c, i) => {
      const source = join(tempDir!, `git-config-${i}`);
      writeFileSync(source, c.content, { encoding: 'utf8', mode: 0o600 });
      overlays.push({ source, path: c.path });
    });
  }
  let audit: WorkspaceGitAuditResult | null = null;
  const afterRun = (): WorkspaceGitAuditResult => {
    if (audit) return audit;
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    audit =
      backend === 'seatbelt'
        ? { quarantined: [], problems: [] }
        : auditWorkspaceGitAfterRun(plan, scanWorkspaceForSandbox(workspaceRoot).gitEntries);
    return audit;
  };
  const report: AgentGitProtectionReport = {
    mode: 'metadata',
    readOnlyPaths: plan.readOnly.map((r) => r.path),
    pinnedDirs: [...plan.pinnedDirs],
    redactedConfigPaths: backend === 'bind' ? plan.redactedConfigs.map((c) => c.path) : [],
    unreadableConfigPaths: backend === 'seatbelt' ? plan.redactedConfigs.map((c) => c.path) : [],
    wholeGitDirs: [...plan.wholeGitDirs],
    refusesNewMetadata: backend === 'seatbelt',
  };
  return { ok: true, value: { plan, overlays, report, afterRun } };
}

/**
 * Resolve a concrete cross-platform rootless execution plan for a child tool command.
 * Enforces fail-closed rejection when `tier === 'os-native-strict'` and native backend is absent,
 * and fails closed with `SANDBOX_CREDENTIAL_LEAK_BLOCKED` if the built child env is not clean.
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

  const caps = probeOsSandboxCapabilities({
    platform,
    configuredTier: requestedTier,
    probeOverride: req.probeOverride,
  });

  // Which backend will actually run decides how the proxy is reached from inside the sandbox.
  const nativeRuns = (requestedTier === 'os-native' || requestedTier === 'os-native-strict') && caps.nativeAvailable;
  const bwrapProxySocket =
    nativeRuns && platform === 'linux' && !allowNetwork && req.proxySession?.proxySocketPath
      ? req.proxySession.proxySocketPath
      : undefined;
  const proxySessionForEnv = req.proxySession
    ? bwrapProxySocket
      ? // Network namespace is unshared: the proxy is only reachable via the bind-mounted socket.
        { proxyUrl: 'http://localhost', sessionToken: req.proxySession.sessionToken, proxySocketPath: SANDBOX_PROXY_SOCKET_IN_SANDBOX }
      : { proxyUrl: req.proxySession.proxyUrl, sessionToken: req.proxySession.sessionToken }
    : undefined;

  const { env, strippedKeys, leaks } = sanitizeSandboxEnvironment(req.env ?? process.env, workspaceRoot, tempDir, {
    platform,
    ...(proxySessionForEnv ? { proxySession: proxySessionForEnv } : {}),
    ...(platform === 'win32' && nativeRuns ? { sandboxOwned: { AGENT_OS_WIN_RESTRICTED_TOKEN: '1' } } : {}),
  });
  const verification: SandboxEnvVerificationRecord = {
    verifiedAt: new Date().toISOString(),
    leakCount: leaks.length,
    source: `adapters:resolveOsSandboxExecution:${requestedTier}`,
  };
  if (leaks.length > 0) {
    return {
      ok: false,
      errorCode: 'SANDBOX_CREDENTIAL_LEAK_BLOCKED',
      error: `Fail-closed: sandbox child env contains prohibited credentials in keys: ${leaks.map((l) => l.name).join(', ')}.`,
      effectiveTier: requestedTier,
      installGuidance: [],
      leakCount: leaks.length,
    };
  }

  // Workspace files are only scanned when the plan targets the host platform.
  const scan = platform === process.platform && existsSync(workspaceRoot) ? scanWorkspaceForSandbox(workspaceRoot) : null;
  const secretPaths: WorkspaceSecretPath[] = scan?.secrets ?? [];
  const gitRefused = (error: string): OsSandboxExecutionPlan => ({
    ok: false,
    errorCode: SANDBOX_GIT_PROTECTION_REFUSED_CODE,
    error,
    effectiveTier: requestedTier,
    installGuidance: [],
  });
  const gitFor = (backend: 'bind' | 'seatbelt') => (scan ? prepareAgentGitProtection(workspaceRoot, scan.gitEntries, backend) : null);
  const unconfinedNetwork = describeSandboxNetworkMode('unrestricted');
  const common = { env, cwd: workspaceRoot, deniedPaths: [...DEFAULT_DENIED_SENSITIVE_PATHS], zeroCredentialVerification: verification };

  if (requestedTier === 'snapshot') {
    return {
      ok: true,
      effectiveTier: 'snapshot',
      backend: 'snapshot-fallback',
      rootless: true,
      executable: req.command,
      args: [...commandArgs],
      ...common,
      network: unconfinedNetwork,
      maskedSecretPaths: [],
      diagnostics: [
        `Running in LocalSnapshotSandbox tier (workspace=${workspaceRoot}, strippedEnvKeys=${strippedKeys.length}); network is NOT confined and workspace secret files are NOT masked.`,
      ],
    };
  }

  if (requestedTier === 'container') {
    const git = gitFor('bind');
    if (git && !git.ok) return gitRefused(git.error);
    const mounts: string[] = [];
    const toContainer = (p: string) => `/workspace/${(platform === 'win32' ? win32 : posix).relative(workspaceRoot, p).split(/[\\/]/).join('/')}`;
    if (git?.ok) {
      const overlaid = new Set(git.value.overlays.map((o) => o.path));
      for (const d of git.value.plan.pinnedDirs) mounts.push('-v', `${d}:${toContainer(d)}`);
      for (const r of git.value.plan.readOnly) if (!overlaid.has(r.path)) mounts.push('-v', `${r.path}:${toContainer(r.path)}:ro`);
      for (const o of git.value.overlays) mounts.push('-v', `${o.source}:${toContainer(o.path)}:ro`);
    }
    for (const p of secretPaths) {
      if (p.kind === 'dir') mounts.push('--tmpfs', toContainer(p.path));
      else mounts.push('-v', `/dev/null:${toContainer(p.path)}:ro`);
    }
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
        ...mounts,
        '-w',
        '/workspace',
        'node:22-alpine',
        req.command,
        ...commandArgs,
      ],
      ...common,
      network: describeSandboxNetworkMode(allowNetwork ? 'unrestricted' : 'isolated'),
      maskedSecretPaths: secretPaths.map((p) => p.path),
      ...(git?.ok ? { gitProtection: git.value.report, afterRun: git.value.afterRun } : {}),
      diagnostics: [`Container isolation tier selected (network=${allowNetwork ? 'allow' : 'none'}${git?.ok ? `, gitReadOnlyPaths=${git.value.report.readOnlyPaths.length}` : ''}).`],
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
      ...common,
      network: unconfinedNetwork,
      maskedSecretPaths: [],
      diagnostics: [
        `Rootless backend '${caps.nativeBackend}' unavailable on ${platform}; falling back to snapshot tier (set AGENT_OS_SANDBOX_TIER=os-native-strict to fail closed).`,
      ],
    };
  }

  if (platform === 'darwin') {
    const git = gitFor('seatbelt');
    if (git && !git.ok) return gitRefused(git.error);
    const proxyPort = req.proxySession ? Number(safeUrlPort(req.proxySession.proxyUrl)) : 0;
    const seatbeltProfile = buildMacOsSeatbeltProfile({
      workspaceRoot,
      tempDir,
      allowNetwork,
      maskedSecretPaths: secretPaths,
      ...(proxyPort > 0 ? { proxyPort } : {}),
      // Without a workspace scan (foreign-platform plan) the regex rules still refuse every write
      // to git metadata; only the per-path rules need the scan.
      gitProtection: git?.ok
        ? { readOnly: git.value.plan.readOnly, pinnedDirs: git.value.plan.pinnedDirs, unreadableConfigs: git.value.report.unreadableConfigPaths }
        : { readOnly: [], pinnedDirs: [], unreadableConfigs: [] },
    });
    const mode: SandboxNetworkMode = allowNetwork ? 'unrestricted' : proxyPort > 0 ? 'proxy-socket-only' : 'isolated';
    return {
      ok: true,
      effectiveTier: requestedTier,
      backend: 'macos-seatbelt',
      rootless: true,
      executable: caps.binaryPath || '/usr/bin/sandbox-exec',
      args: ['-p', seatbeltProfile, req.command, ...commandArgs],
      ...common,
      network: describeSandboxNetworkMode(mode),
      maskedSecretPaths: secretPaths.map((p) => p.path),
      seatbeltProfile,
      ...(git?.ok ? { gitProtection: git.value.report, afterRun: git.value.afterRun } : {}),
      diagnostics: [
        `macOS Seatbelt (sandbox-exec) rootless confinement active (network=${mode}, strippedEnvKeys=${strippedKeys.length}).`,
      ],
    };
  }

  if (platform === 'linux') {
    const git = gitFor('bind');
    if (git && !git.ok) return gitRefused(git.error);
    const bwrapArgs = buildLinuxBubblewrapArgs({
      workspaceRoot,
      command: req.command,
      args: commandArgs,
      allowNetwork,
      maskedSecretPaths: secretPaths,
      ...(bwrapProxySocket ? { proxySocketPath: bwrapProxySocket } : {}),
      ...(git?.ok
        ? { pinnedDirs: git.value.plan.pinnedDirs, readOnlyPaths: git.value.plan.readOnly.map((r) => r.path), fileOverlays: git.value.overlays }
        : {}),
    });
    const mode: SandboxNetworkMode = allowNetwork ? 'unrestricted' : bwrapProxySocket ? 'proxy-socket-only' : 'isolated';
    return {
      ok: true,
      effectiveTier: requestedTier,
      backend: 'linux-bubblewrap',
      rootless: true,
      executable: caps.binaryPath || 'bwrap',
      args: bwrapArgs,
      ...common,
      network: describeSandboxNetworkMode(mode),
      maskedSecretPaths: secretPaths.map((p) => p.path),
      ...(git?.ok ? { gitProtection: git.value.report, afterRun: git.value.afterRun } : {}),
      diagnostics: [
        `Linux rootless bubblewrap (bwrap) confinement active (network=${mode}, maskedSecretPaths=${secretPaths.length}, gitReadOnlyPaths=${git?.ok ? git.value.report.readOnlyPaths.length : 0}, strippedEnvKeys=${strippedKeys.length}).`,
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
    ...common,
    env: {
      ...env,
      AGENT_OS_WIN_JOB_KILL_ON_CLOSE: '1',
      AGENT_OS_WIN_JOB_MEMORY_BYTES: String(windowsJobSpec.memoryLimitBytes),
      AGENT_OS_WIN_JOB_MAX_PROCS: String(windowsJobSpec.activeProcessLimit),
      AGENT_OS_WIN_RESTRICTED_TOKEN: '1',
    },
    // The TS layer only emits the Job Object spec; it does not enforce network or file masks.
    network: unconfinedNetwork,
    maskedSecretPaths: [],
    windowsJobSpec,
    diagnostics: [
      `Windows Job Object (KILL_ON_JOB_CLOSE, mem=${windowsJobSpec.memoryLimitBytes}B, maxProcs=${windowsJobSpec.activeProcessLimit}) + Restricted Token confinement active (strippedEnvKeys=${strippedKeys.length}); network and workspace secret files are NOT confined by this TS spec.`,
    ],
  };
}

function safeUrlPort(url: string): string {
  try {
    return new URL(url).port;
  } catch {
    return '';
  }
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
  network?: SandboxNetworkReport;
  /** Per-turn proxy session id (never the token) when a credential broker was used. */
  proxySessionId?: string;
  /** Post-run git audit (new nested repos / commondir quarantined) when the backend protects git. */
  gitAudit?: WorkspaceGitAuditResult;
}

/** Per-turn credential scope requested from a {@link SandboxCredentialBroker}. */
export interface ConfinedCredentialScope {
  principalId: string;
  agentId: string;
  target: string;
  allowedHosts: string[];
  allowedActions: string[];
  ttlMs?: number;
  maxRequests?: number;
}

export type ConfinedProcessRequest = OsSandboxRequest & {
  agentId?: string;
  mandateGrantId?: string;
  /**
   * Zero-credential proxy (e.g. a started `CredentialIsolatingProxy`). A per-turn token is issued
   * for `credentialScope`, injected instead of any raw key, the env verification is recorded in the
   * broker, and the token is revoked when the child exits.
   */
  credentialBroker?: SandboxCredentialBroker;
  credentialScope?: ConfinedCredentialScope;
};

/**
 * Spawn a live child process using the resolved rootless OS sandbox execution plan.
 * Fails closed with a structured `CapabilityRefusalRecord` (`SANDBOX_BACKEND_UNAVAILABLE`)
 * when `tier === 'os-native-strict'` and the native backend is missing, and with
 * `SANDBOX_CREDENTIAL_LEAK_BLOCKED` when the child env is not verifiably credential-free.
 */
export function spawnConfinedProcess(
  req: ConfinedProcessRequest,
):
  | { ok: true; child: ChildProcess; plan: Extract<OsSandboxExecutionPlan, { ok: true }>; proxySessionId?: string; endTurn: () => void }
  | { ok: false; plan: Extract<OsSandboxExecutionPlan, { ok: false }>; refusal: CapabilityRefusalRecord } {
  const broker = req.credentialBroker;
  let issued: ReturnType<SandboxCredentialBroker['issueSessionToken']> | null = null;
  if (broker) {
    if (!req.credentialScope) {
      throw new Error('spawnConfinedProcess: credentialScope is required when credentialBroker is supplied.');
    }
    issued = broker.issueSessionToken(req.credentialScope);
  }
  let turnEnded = false;
  let afterRun: (() => WorkspaceGitAuditResult) | undefined;
  const endTurn = () => {
    if (turnEnded) return;
    turnEnded = true;
    if (broker && issued) broker.revokeSessionToken(issued.sessionId, 'turn_ended');
    afterRun?.();
  };

  const plan = resolveOsSandboxExecution({
    ...req,
    ...(issued
      ? { proxySession: { proxyUrl: issued.proxyUrl, sessionToken: issued.token, ...(issued.proxySocketPath ? { proxySocketPath: issued.proxySocketPath } : {}) } }
      : {}),
  });
  if (!plan.ok) {
    if (broker && plan.errorCode === 'SANDBOX_CREDENTIAL_LEAK_BLOCKED') {
      broker.recordSandboxEnvVerification({
        verifiedAt: new Date().toISOString(),
        leakCount: Math.max(1, plan.leakCount ?? 1),
        source: 'adapters:spawnConfinedProcess',
      });
    }
    endTurn();
    const refusal: CapabilityRefusalRecord = {
      refusalId: `ref_sbx_${randomUUID().slice(0, 8)}`,
      agentId: req.agentId ?? 'local-agent',
      action: 'run_shell',
      resource: req.command,
      reasonCode: plan.errorCode === 'SANDBOX_CREDENTIAL_LEAK_BLOCKED' || plan.errorCode === SANDBOX_GIT_PROTECTION_REFUSED_CODE ? 'POLICY_DENIED' : 'SANDBOX_BACKEND_UNAVAILABLE',
      reason: plan.error,
      ...(req.mandateGrantId ? { mandateGrantId: req.mandateGrantId } : {}),
      recordedAt: new Date().toISOString(),
    };
    return { ok: false, plan, refusal };
  }

  broker?.recordSandboxEnvVerification({ ...plan.zeroCredentialVerification, source: 'adapters:spawnConfinedProcess' });
  afterRun = plan.afterRun;
  const child = spawn(plan.executable, plan.args, {
    cwd: plan.cwd,
    env: plan.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.once('close', endTurn);
  child.once('error', endTurn);
  return { ok: true, child, plan, ...(issued ? { proxySessionId: issued.sessionId } : {}), endTurn };
}

/**
 * Execute a short-lived command inside the resolved rootless OS sandbox and capture
 * bounded stdout/stderr with hard timeout enforcement. Session tokens and injected secrets are
 * redacted from captured output.
 */
export async function execConfinedProcess(
  req: ConfinedProcessRequest & { maxOutputBytes?: number },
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
  const broker = req.credentialBroker;
  const redact = (text: string): string => (broker ? redactSensitiveText(broker.redactSensitiveAndSessionTokens(text)).text : text);
  const extra = { network: plan.network, ...(spawned.proxySessionId ? { proxySessionId: spawned.proxySessionId } : {}) };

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
      spawned.endTurn();
      const gitAudit = plan.afterRun?.();
      resolvePromise({
        ok: false,
        exitCode: null,
        stdout: redact(stdout),
        stderr: redact(stderr || err.message),
        timedOut,
        effectiveTier: plan.effectiveTier,
        backend: plan.backend,
        error: redact(err.message),
        ...extra,
        ...(gitAudit ? { gitAudit } : {}),
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      spawned.endTurn();
      const gitAudit = plan.afterRun?.();
      resolvePromise({
        ok: !timedOut && code === 0,
        exitCode: code,
        stdout: redact(stdout),
        stderr: redact(stderr),
        timedOut,
        effectiveTier: plan.effectiveTier,
        backend: plan.backend,
        ...extra,
        ...(gitAudit ? { gitAudit } : {}),
      });
    });
  });
}
