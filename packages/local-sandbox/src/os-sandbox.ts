// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Tier 1 OS-Native Process & Filesystem Confinement + Zero-Credential Environment.
 *
 * - Builds child envs with the shared ALLOWLIST builder (`buildZeroCredentialChildEnv`,
 *   protocol-core — single source of truth, R-43) and verifies them immediately before spawn
 *   (fail closed with `SANDBOX_CREDENTIAL_LEAK_BLOCKED`).
 * - When a `CredentialIsolatingProxy` (any `SandboxCredentialBroker`) is supplied, the child gets
 *   a per-turn session token + proxy address instead of any raw key; the token is revoked when the
 *   turn ends and redacted from captured stdout/stderr. The verification result is recorded in the
 *   proxy so its status reports `zeroSecretEnvVerified` honestly.
 * - Redirects HOME / USERPROFILE into a per-task sandbox home directory.
 * - Generates macOS Seatbelt (`sandbox-exec`) profiles and Linux `bubblewrap` (`bwrap`)
 *   invocations that block host `~/.ssh`, `~/.aws`, Keychains, `USER_DATA_DIR`, AND mask workspace
 *   secret files (`.env`, `.env.*`, `.npmrc`, …) inside the writable workspace.
 * - Enforces hard timeouts and clean process-tree teardown on Windows, macOS, and Linux.
 */

import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, platform, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, parse as parsePath, posix, relative, resolve, sep } from 'node:path';
import {
  SANDBOX_PROXY_SOCKET_IN_SANDBOX,
  SANDBOX_SECRET_ENV_NAME_RE,
  SANDBOX_SENSITIVE_ENV_PREFIX_RE,
  SANDBOX_WINDOWS_SECRET_PATH_BLOCKED_CODE,
  assertNoWindowsSecretFileAccess,
  buildZeroCredentialChildEnv,
  describeSandboxNetworkMode,
  isSandboxToolchainCredentialName,
  listWorkspaceSecretPaths,
  pathTouchesSandboxCredentialStore,
  planWorkspaceGitProtection,
  redactSensitiveText,
  scanWorkspaceForSandbox,
  type WorkspaceGitProtectionPlan,
  type SandboxCredentialBroker,
  type SandboxNetworkMode,
  type SandboxNetworkReport,
  type WorkspaceSecretPath,
} from '@agent-os-protocol/protocol-core';

/** Re-exported for callers that used the original local names (R-43: one definition, in protocol-core). */
export const SECRET_ENV_NAME_RE = SANDBOX_SECRET_ENV_NAME_RE;
export const SENSITIVE_ENV_PREFIX_RE = SANDBOX_SENSITIVE_ENV_PREFIX_RE;

export const SANDBOX_CREDENTIAL_LEAK_BLOCKED = 'SANDBOX_CREDENTIAL_LEAK_BLOCKED' as const;

/**
 * Build the sandboxed child env (allowlist + value checks + HOME/TMP redirect). Sensitive
 * `extraSafeEnv` entries are dropped (never passed). The legacy per-task egress token/URL are
 * sandbox-owned entries. Throws `SANDBOX_CREDENTIAL_LEAK_BLOCKED` if the final env is not clean.
 */
export function buildSanitizedChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  sandboxWorkDir: string,
  extraSafeEnv: Record<string, string> = {},
  options: { proxySession?: { proxyUrl: string; sessionToken: string; proxySocketPath?: string }; platform?: NodeJS.Platform } = {},
): Record<string, string> {
  return buildVerifiedSandboxEnv(baseEnv, sandboxWorkDir, extraSafeEnv, options).env;
}

function buildVerifiedSandboxEnv(
  baseEnv: NodeJS.ProcessEnv,
  sandboxWorkDir: string,
  extraSafeEnv: Record<string, string>,
  options: { proxySession?: { proxyUrl: string; sessionToken: string; proxySocketPath?: string }; platform?: NodeJS.Platform },
): { env: Record<string, string>; leakCount: number } {
  let sandboxHome = join(resolve(sandboxWorkDir), '.sandbox-home');
  let sandboxTmp = join(resolve(sandboxWorkDir), '.sandbox-tmp');
  try {
    mkdirSync(sandboxHome, { recursive: true, mode: 0o700 });
    mkdirSync(sandboxTmp, { recursive: true, mode: 0o700 });
  } catch {
    // Read-only workspace fallback: isolate sandbox HOME/TMP inside OS tmpdir without mutating workspace.
    const fallbackBase = mkdtempSync(join(tmpdir(), 'agent-os-sbx-'));
    sandboxHome = join(fallbackBase, 'home');
    sandboxTmp = join(fallbackBase, 'tmp');
    mkdirSync(sandboxHome, { recursive: true, mode: 0o700 });
    mkdirSync(sandboxTmp, { recursive: true, mode: 0o700 });
  }

  const sandboxOwned: Record<string, string> = {};
  const extras: Record<string, string> = {};
  for (const [k, v] of Object.entries(extraSafeEnv)) {
    if (k === 'AGENT_OS_EGRESS_TOKEN' || k === 'AGENT_OS_EGRESS_PROXY') sandboxOwned[k] = v;
    else extras[k] = v;
  }

  const built = buildZeroCredentialChildEnv(baseEnv, {
    platform: options.platform,
    // Redirect home and temp strictly inside the sandbox so tools never touch real ~/.ssh or ~/.config
    overrides: {
      HOME: sandboxHome,
      USERPROFILE: sandboxHome,
      XDG_CONFIG_HOME: join(sandboxHome, '.config'),
      XDG_DATA_HOME: join(sandboxHome, '.local', 'share'),
      TMP: sandboxTmp,
      TEMP: sandboxTmp,
      TMPDIR: sandboxTmp,
      AGENT_OS_SANDBOXED: '1',
    },
    sandboxOwned,
    extraSafeEnv: extras,
    ...(options.proxySession ? { proxySession: options.proxySession } : {}),
  });
  if (!built.verification.clean) {
    const err = new Error(
      `${SANDBOX_CREDENTIAL_LEAK_BLOCKED}: sandbox child env contains prohibited credentials in keys: ${built.verification.leaks.map((l) => l.name).join(', ')}`,
    ) as Error & { code: string; leakCount: number };
    err.code = SANDBOX_CREDENTIAL_LEAK_BLOCKED;
    err.leakCount = built.verification.leaks.length;
    throw err;
  }
  return { env: built.env, leakCount: 0 };
}

function escapeSeatbeltString(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Seatbelt rules masking workspace secret files (`.env`, `.env.*` except templates, `.npmrc`,
 * `.ssh`, …). Appended LAST so they override the workspace allow rule (later SBPL rules win).
 */
export function buildSeatbeltSecretMaskRules(workspaceSecretPaths: readonly { path: string; kind: 'file' | 'dir' }[] = []): string[] {
  const lines = [
    '; Workspace secret files are never readable inside the sandbox',
    '(deny file-read* file-write* (regex #"/\\.env(\\.[^/]*)?$"))',
    '(allow file-read* (regex #"/\\.env\\.(example|sample|template)$"))',
  ];
  for (const p of workspaceSecretPaths) {
    const escaped = escapeSeatbeltString(posix.resolve(p.path.replace(/\\/g, '/')));
    lines.push(p.kind === 'dir' ? `(deny file-read* file-write* (subpath "${escaped}"))` : `(deny file-read* file-write* (literal "${escaped}"))`);
  }
  return lines;
}

/** Generate a macOS Seatbelt (`sandbox-exec`) profile denying host secret paths & external writes. */
export function buildMacSeatbeltProfile(params: {
  sandboxWorkDir: string;
  userDataDir?: string;
  hostHomeDir?: string;
  allowNetworkLoopbackOnly?: boolean;
  /** When set with `allowNetworkLoopbackOnly`, only this loopback port (the proxy) is reachable. */
  proxyPort?: number;
  /** Deny ALL outbound network (terminal `isolated` mode). Wins over `allowNetworkLoopbackOnly`. */
  denyAllNetwork?: boolean;
  /** Subpaths whose reads are denied (e.g. the host home), applied before `allowReadSubpaths`. */
  denyReadSubpaths?: readonly string[];
  /** Subpaths re-allowed for reading after `denyReadSubpaths` (workspace, toolchain prefixes). */
  allowReadSubpaths?: readonly string[];
  /** Precomputed workspace secret paths (default: `listWorkspaceSecretPaths(sandboxWorkDir)`). */
  secretPaths?: readonly WorkspaceSecretPath[];
  /** Paths whose writes are denied even inside the writable workspace (git metadata, hooks). */
  denyWritePaths?: readonly { path: string; kind: 'file' | 'dir' }[];
  /** Explicit narrowed writable paths inside sandboxWorkDir (empty array => strictly read-only workspace). */
  writablePaths?: readonly string[];
  /** Regexes (Seatbelt syntax, already escaped) whose writes are denied (e.g. any `.git` under the root). */
  denyWriteRegexes?: readonly string[];
  /** Files whose reads are denied (git configs carrying credentials: Seatbelt cannot substitute a redacted copy). */
  denyReadLiterals?: readonly string[];
}): string {
  const work = escapeSeatbeltString(posix.resolve(params.sandboxWorkDir.replace(/\\/g, '/')));
  const home = escapeSeatbeltString(posix.resolve((params.hostHomeDir ?? homedir()).replace(/\\/g, '/')));
  const deniedDirs = [
    `${home}/.ssh`,
    `${home}/.aws`,
    `${home}/.gnupg`,
    `${home}/.kube`,
    `${home}/.config`,
    `${home}/Library/Keychains`,
    `${home}/Library/Application Support/Google/Chrome`,
    `${home}/Library/Application Support/BraveSoftware`,
  ];
  if (params.userDataDir) {
    deniedDirs.push(escapeSeatbeltString(posix.resolve(params.userDataDir.replace(/\\/g, '/'))));
  }

  const writeSubpaths = params.writablePaths !== undefined
    ? params.writablePaths.map((w) => `(subpath "${escapeSeatbeltString(posix.resolve(w.replace(/\\/g, '/')))}")`)
    : [`(subpath "${work}")`];
  const sbPath = (p: string) => escapeSeatbeltString(posix.resolve(p.replace(/\\/g, '/')));
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${writeSubpaths.join(' ')} (subpath "/private/tmp") (subpath "/tmp") (literal "/dev/null"))`,
  ];

  for (const d of params.denyReadSubpaths ?? []) lines.push(`(deny file-read* (subpath "${sbPath(d)}"))`);
  for (const a of params.allowReadSubpaths ?? []) lines.push(`(allow file-read* (subpath "${sbPath(a)}"))`);
  // Emit sensitive host deniedDirs AFTER allowReadSubpaths so SBPL last-match-wins ALWAYS denies ~/.ssh, ~/.aws, Keychains even when workspaceDir is $HOME!
  for (const d of deniedDirs) lines.push(`(deny file-read* file-write* (subpath "${d}"))`);
  // Git metadata stays read-only inside the writable workspace (the host executes it).
  for (const w of params.denyWritePaths ?? []) lines.push(`(deny file-write* (${w.kind === 'dir' ? 'subpath' : 'literal'} "${sbPath(w.path)}"))`);
  for (const r of params.denyWriteRegexes ?? []) lines.push(`(deny file-write* (regex #"${r}"))`);
  for (const f of params.denyReadLiterals ?? []) lines.push(`(deny file-read* (literal "${sbPath(f)}"))`);
  if (params.denyAllNetwork) {
    lines.push('(deny network*)');
  } else if (params.allowNetworkLoopbackOnly) {
    lines.push('(deny network-outbound)');
    lines.push('(deny network-inbound)');
    lines.push('(deny network-bind)');
    if (typeof params.proxyPort === 'number' && params.proxyPort > 0) {
      lines.push(`(allow network-outbound (remote ip "localhost:${Math.floor(params.proxyPort)}"))`);
    } else {
      lines.push('(allow network-outbound (remote ip "localhost:*") (remote ip "127.0.0.1:*"))');
    }
  }
  lines.push(...buildSeatbeltSecretMaskRules(params.secretPaths ?? (existsSync(params.sandboxWorkDir) ? listWorkspaceSecretPaths(params.sandboxWorkDir) : [])));
  return lines.join('\n') + '\n';
}

export interface LinuxBwrapPlanParams {
  sandboxWorkDir: string;
  command: string;
  args: string[];
  isolateNetwork?: boolean;
  /** Host path of the proxy unix socket; bound at `/run/agent-os/proxy.sock` when network is isolated. */
  proxySocketPath?: string;
  /** In-sandbox mount point of the workspace (default `/workspace`). */
  mountAt?: string;
  /** In-sandbox working directory (default: `mountAt`). */
  chdir?: string;
  /** Extra host paths bound read-only at the same path (toolchain prefixes, system files). */
  extraRoBinds?: readonly string[];
  /** Precomputed workspace secret paths (default: `listWorkspaceSecretPaths(sandboxWorkDir)`). */
  secretPaths?: readonly WorkspaceSecretPath[];
  /**
   * Terminal-grade hardening: unshare IPC/UTS/cgroup, drop every capability (bwrap run by root
   * otherwise keeps them) and create `homeDir` on the sandbox tmpfs.
   */
  hardened?: boolean;
  homeDir?: string;
  /**
   * Host paths INSIDE `sandboxWorkDir` re-bound read-only over the writable workspace bind (git
   * metadata and hooks: see `planWorkspaceGitProtection`).
   */
  readOnlyPaths?: readonly { path: string; kind: 'file' | 'dir' }[];
  /**
   * Optional explicit writable paths inside `sandboxWorkDir`. When defined:
   * - `[]` mounts the entire workspace `--ro-bind` (strictly read-only).
   * - Subset paths mount workspace `--ro-bind` first, then `--bind` ONLY those exact subpaths.
   */
  writablePaths?: readonly string[];
  /** Host files bound read-only over workspace paths (`source` → in-workspace `path`), e.g. redacted git configs. */
  fileOverlays?: readonly { source: string; path: string }[];
  /**
   * Absolute host paths to mask that live OUTSIDE the workspace (credential files inside toolchain
   * binds, out-of-root targets of secret-named workspace symlinks). Masked only when they are
   * actually reachable through one of the read-only binds; otherwise they do not exist inside.
   */
  outsideMasks?: readonly WorkspaceSecretPath[];
}

/** Network mode the bwrap args below actually enforce (same names as the Rust host). */
export function resolveBwrapNetworkMode(params: Pick<LinuxBwrapPlanParams, 'isolateNetwork' | 'proxySocketPath'>): SandboxNetworkReport {
  const mode: SandboxNetworkMode = !params.isolateNetwork ? 'unrestricted' : params.proxySocketPath ? 'proxy-socket-only' : 'isolated';
  return describeSandboxNetworkMode(mode);
}

/** Build Linux `bubblewrap` (`bwrap`) arguments isolating filesystem & PID namespace. */
export function buildLinuxBwrapArgs(params: LinuxBwrapPlanParams): string[] {
  const work = resolve(params.sandboxWorkDir);
  const mountAt = params.mountAt ?? '/workspace';
  const bwrapArgs: string[] = [
    '--die-with-parent',
    '--unshare-pid',
    ...(params.hardened ? ['--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try', '--cap-drop', 'ALL'] : []),
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
  ];
  if (params.hardened && params.homeDir) bwrapArgs.push('--dir', params.homeDir);
  /** Every read-only bind made below (system dirs + extras), at its own path. */
  const bound: string[] = [];
  for (const ro of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/alternatives', '/etc/ssl', '/etc/resolv.conf', ...(params.extraRoBinds ?? [])]) {
    if (existsSync(ro)) {
      bwrapArgs.push('--ro-bind', ro, ro);
      bound.push(ro);
    }
  }
  const mask = (inSandbox: string, kind: 'file' | 'dir') => {
    if (kind === 'dir') bwrapArgs.push('--tmpfs', inSandbox);
    else bwrapArgs.push('--ro-bind', '/dev/null', inSandbox);
  };
  // Credential files inside read-only toolchain binds (only where a bind makes them reachable).
  const reachable = (p: string) => bound.some((b) => pathInsideOrEqual(b, p));
  for (const m of params.outsideMasks ?? []) {
    if (isAbsolute(m.path) && reachable(m.path) && existsSync(m.path)) mask(m.path, m.kind);
  }
  /** In-sandbox path of a host path inside the workspace, or null when it is not inside. */
  const mapped = (hostPath: string): string | null => {
    const rel = relative(work, resolve(hostPath));
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    return posix.join(mountAt, rel.split(/[\\/]/).join('/'));
  };
  if (params.writablePaths !== undefined) {
    const normalizedWritable = params.writablePaths.map((p) => {
      const abs = resolve(p);
      try { return existsSync(abs) ? realpathSync.native(abs) : abs; } catch { return abs; }
    });
    const realWork = (() => { try { return existsSync(work) ? realpathSync.native(work) : work; } catch { return work; } })();
    const fullRootWritable = normalizedWritable.some((p) => p === work || p === realWork);
    if (fullRootWritable) {
      bwrapArgs.push('--bind', work, mountAt);
    } else {
      bwrapArgs.push('--ro-bind', work, mountAt);
      for (const wp of normalizedWritable) {
        const rel = relative(realWork, wp);
        const inside = rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
        const inSandbox = inside ? posix.join(mountAt, rel.split(/[\\/]/).join('/')) : null;
        if (inSandbox && existsSync(wp)) bwrapArgs.push('--bind', wp, inSandbox);
      }
    }
  } else {
    bwrapArgs.push('--bind', work, mountAt);
  }
  // Git metadata/hooks read-only over the writable workspace (parents first), then redacted
  // copies over credential-bearing configs, then secret masks (so masks win everywhere).
  for (const ro of params.readOnlyPaths ?? []) {
    const inSandbox = mapped(ro.path);
    if (inSandbox) bwrapArgs.push('--ro-bind', ro.path, inSandbox);
  }
  for (const ov of params.fileOverlays ?? []) {
    const inSandbox = mapped(ov.path);
    if (inSandbox) bwrapArgs.push('--ro-bind', ov.source, inSandbox);
  }
  const secrets = params.secretPaths ?? (existsSync(work) ? listWorkspaceSecretPaths(work) : []);
  for (const secret of secrets) {
    if (secret.external) {
      if (reachable(secret.path) && existsSync(secret.path)) mask(secret.path, secret.kind);
      continue;
    }
    const inSandbox = mapped(secret.path);
    if (inSandbox) mask(inSandbox, secret.kind);
  }
  bwrapArgs.push('--chdir', params.chdir ?? mountAt);
  if (params.isolateNetwork) {
    bwrapArgs.push('--unshare-net');
    if (params.proxySocketPath) {
      bwrapArgs.push('--bind', params.proxySocketPath, SANDBOX_PROXY_SOCKET_IN_SANDBOX);
    }
  }
  bwrapArgs.push('--', params.command, ...params.args);
  return bwrapArgs;
}

export interface LocalSandboxCapabilities {
  platform: NodeJS.Platform;
  tier1Driver: 'macos-seatbelt' | 'linux-bwrap' | 'linux-env-scrub' | 'windows-job-env-scrub';
  bwrapAvailable: boolean;
  seatbeltAvailable: boolean;
  containerRuntime: 'docker' | 'podman' | 'nerdctl' | null;
}

function commandExists(cmd: string): boolean {
  try {
    execFileSync(cmd, ['--version'], { stdio: 'pipe', windowsHide: true, timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export function detectLocalSandboxCapabilities(osPlatform: NodeJS.Platform = platform()): LocalSandboxCapabilities {
  const seatbeltAvailable = osPlatform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
  const bwrapAvailable = osPlatform === 'linux' && commandExists('bwrap');
  const containerRuntime: 'docker' | 'podman' | 'nerdctl' | null =
    commandExists('docker') ? 'docker'
      : commandExists('podman') ? 'podman'
        : commandExists('nerdctl') ? 'nerdctl'
          : null;

  let tier1Driver: LocalSandboxCapabilities['tier1Driver'] = 'windows-job-env-scrub';
  if (osPlatform === 'darwin') tier1Driver = 'macos-seatbelt';
  else if (osPlatform === 'linux') tier1Driver = bwrapAvailable ? 'linux-bwrap' : 'linux-env-scrub';

  return {
    platform: osPlatform,
    tier1Driver,
    bwrapAvailable,
    seatbeltAvailable,
    containerRuntime,
  };
}

/** Per-turn proxy session scope requested from the credential broker for one sandboxed run. */
export interface SandboxTurnCredentialScope {
  principalId: string;
  agentId: string;
  target: string;
  allowedHosts: string[];
  allowedActions: string[];
  ttlMs?: number;
  maxRequests?: number;
  injectedHeadersByHost?: Record<string, Record<string, string>>;
}

export interface SandboxedCommandOptions {
  command: string;
  args: string[];
  sandboxWorkDir: string;
  userDataDir?: string;
  timeoutMs?: number;
  egressProxyUrl?: string;
  egressToken?: string;
  useNativeConfinement?: boolean;
  allowNetworkLoopbackOnly?: boolean;
  /**
   * Zero-credential proxy (e.g. `CredentialIsolatingProxy`, started). A per-turn token is issued
   * for `credentialScope`, injected as `AGENT_OS_SESSION_TOKEN` + `AGENT_OS_PROXY_URL`, revoked
   * when the command finishes, and redacted from stdout/stderr.
   */
  credentialProxy?: SandboxCredentialBroker;
  credentialScope?: SandboxTurnCredentialScope;
}

export interface SandboxedCommandResult {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  driver: string;
  /** Present when the env check or Windows secret-path guard blocked the spawn. */
  errorCode?: typeof SANDBOX_CREDENTIAL_LEAK_BLOCKED | typeof SANDBOX_WINDOWS_SECRET_PATH_BLOCKED_CODE;
  /** Per-turn proxy session id (never the token) when a credential proxy was used. */
  proxySessionId?: string;
}

export async function runSandboxedCommand(opts: SandboxedCommandOptions): Promise<SandboxedCommandResult> {
  const workDir = resolve(opts.sandboxWorkDir);
  const os = platform();
  let driver = os === 'win32' ? 'windows-job-env-scrub' : 'env-scrub';
  const extraEnv: Record<string, string> = {};
  if (opts.egressProxyUrl) extraEnv.AGENT_OS_EGRESS_PROXY = opts.egressProxyUrl;
  if (opts.egressToken) extraEnv.AGENT_OS_EGRESS_TOKEN = opts.egressToken;

  const broker = opts.credentialProxy;
  let issued: ReturnType<SandboxCredentialBroker['issueSessionToken']> | null = null;
  if (broker) {
    if (!opts.credentialScope) {
      throw new Error('runSandboxedCommand: credentialScope is required when credentialProxy is supplied.');
    }
    issued = broker.issueSessionToken(opts.credentialScope);
  }
  const redact = (text: string): string => {
    const t = broker ? broker.redactSensitiveAndSessionTokens(text) : text;
    return redactSensitiveText(t).text;
  };
  const endTurn = () => {
    if (broker && issued) broker.revokeSessionToken(issued.sessionId, 'turn_ended');
  };

  let env: Record<string, string>;
  try {
    env = buildVerifiedSandboxEnv(process.env, workDir, extraEnv, {
      ...(issued ? { proxySession: { proxyUrl: issued.proxyUrl, sessionToken: issued.token } } : {}),
    }).env;
    broker?.recordSandboxEnvVerification({
      verifiedAt: new Date().toISOString(),
      leakCount: 0,
      source: 'local-sandbox:runSandboxedCommand',
    });
  } catch (err) {
    const leakCount = (err as { leakCount?: number }).leakCount ?? 1;
    broker?.recordSandboxEnvVerification({
      verifiedAt: new Date().toISOString(),
      leakCount,
      source: 'local-sandbox:runSandboxedCommand',
    });
    endTurn();
    return {
      exitCode: null,
      timedOut: false,
      stdout: '',
      stderr: redact(err instanceof Error ? err.message : String(err)),
      driver,
      errorCode: SANDBOX_CREDENTIAL_LEAK_BLOCKED,
      ...(issued ? { proxySessionId: issued.sessionId } : {}),
    };
  }

  let execCmd = opts.command;
  let execArgs = opts.args;
  let profilePath: string | null = null;

  if (os === 'win32') {
    try {
      assertNoWindowsSecretFileAccess([opts.command, ...opts.args], workDir);
    } catch (err) {
      endTurn();
      return {
        exitCode: null,
        timedOut: false,
        stdout: '',
        stderr: redact(err instanceof Error ? err.message : String(err)),
        driver,
        errorCode: SANDBOX_WINDOWS_SECRET_PATH_BLOCKED_CODE,
        ...(issued ? { proxySessionId: issued.sessionId } : {}),
      };
    }
  }

  if (opts.useNativeConfinement !== false) {
    if (os === 'darwin' && existsSync('/usr/bin/sandbox-exec')) {
      const proxyPort = issued ? Number(new URL(issued.proxyUrl).port) : undefined;
      const profile = buildMacSeatbeltProfile({
        sandboxWorkDir: workDir,
        userDataDir: opts.userDataDir,
        allowNetworkLoopbackOnly: opts.allowNetworkLoopbackOnly,
        ...(proxyPort ? { proxyPort } : {}),
      });
      profilePath = join(tmpdir(), `agent-os-sbx-${process.pid}-${Date.now()}.sb`);
      writeFileSync(profilePath, profile, { encoding: 'utf8', mode: 0o600 });
      execCmd = '/usr/bin/sandbox-exec';
      execArgs = ['-f', profilePath, opts.command, ...opts.args];
      driver = 'macos-seatbelt';
    }
  }

  return new Promise<SandboxedCommandResult>((resolveResult) => {
    let settled = false;
    const finish = (result: Omit<SandboxedCommandResult, 'driver'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      endTurn();
      if (profilePath) {
        try { unlinkSync(profilePath); } catch { /* ignore */ }
      }
      resolveResult({ ...result, driver, ...(issued ? { proxySessionId: issued.sessionId } : {}) });
    };

    const child = spawn(execCmd, execArgs, {
      cwd: workDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });

    const timeout = opts.timeoutMs ?? 30_000;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (os === 'win32' && child.pid) {
          execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        try { child.kill(); } catch { /* ignore */ }
      }
    }, timeout);

    child.on('close', (code) => {
      finish({ exitCode: code, timedOut, stdout: redact(stdout), stderr: redact(stderr) });
    });

    child.on('error', (err) => {
      finish({ exitCode: 1, timedOut, stdout: redact(stdout), stderr: redact(err.message) });
    });
  });
}

// ---------------------------------------------------------------------------
// OS-sandboxed terminal controller launches (Sprint 37.4.0 fix wave, B3)
// ---------------------------------------------------------------------------

export const TERMINAL_SANDBOX_UNAVAILABLE_CODE = 'SANDBOX_UNAVAILABLE' as const;
export const TERMINAL_SANDBOX_REFUSED_CODE = 'SANDBOX_LAUNCH_REFUSED' as const;

/** Honest description of what the terminal sandbox enforces (surfaced in the Panel status). */
export interface OsTerminalSandboxStatus {
  driver: 'linux-bwrap' | 'macos-seatbelt' | 'windows-argv-guard' | 'unavailable';
  available: boolean;
  /** Reads/writes outside the workspace (e.g. `~/.ssh`) are impossible inside the sandbox. */
  filesystemConfined: boolean;
  /** Workspace secret files (`.env`, `.npmrc`, `.ssh/`, …) are masked inside the sandbox. */
  secretMasking: boolean;
  /** Network is `isolated` / `proxy-socket-only` (never host network). */
  networkConfined: boolean;
  detail: string;
}

export interface OsTerminalSandboxRequest {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Session terminal root (host path); defaults to `cwd`. */
  root?: string;
  /** Optional explicit writable paths inside `root` (empty array => strictly read-only workspace). */
  writablePaths?: readonly string[];
  /** Optional additional denied read paths resolved to host paths/kinds to mask inside the sandbox. */
  extraDeniedReadPaths?: readonly WorkspaceSecretPath[];
  network?: { mode: 'isolated' | 'proxy-socket-only'; proxySocketPath?: string; proxyUrl?: string };
}

export interface OsTerminalSandboxLaunch {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  networkMode: SandboxNetworkMode;
  cleanup?: () => void;
}

/** Structurally compatible with `TerminalSandbox` in `@agent-os/browser-tools`. */
export interface OsTerminalSandbox {
  readonly status: OsTerminalSandboxStatus;
  prepare(req: OsTerminalSandboxRequest): OsTerminalSandboxLaunch;
}

class TerminalSandboxError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'TerminalSandboxError';
  }
}

/** In-sandbox HOME / TMPDIR for terminal children (on the sandbox's private tmpfs). */
export const TERMINAL_SANDBOX_HOME = '/tmp/.agent-os-home';
const TERMINAL_SECRET_SCAN = { maxDepth: 16, maxEntries: 1024 } as const;
/** Non-secret system files a dynamically linked toolchain needs (bound read-only when present). */
const LINUX_TERMINAL_SYSTEM_FILES = [
  '/etc/ld.so.cache', '/etc/ld.so.conf', '/etc/ld.so.conf.d', '/etc/passwd', '/etc/group', '/etc/hosts',
  '/etc/nsswitch.conf', '/etc/localtime', '/etc/host.conf', '/etc/pki', '/etc/ca-certificates',
];

function pathInsideOrEqual(root: string, p: string): boolean {
  if (p === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return p.startsWith(prefix);
}

function realOrSelf(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a bare command against the child PATH (absolute commands are used as given). */
export function resolveCommandOnPath(command: string, pathValue: string | undefined): string | null {
  if (isAbsolute(command)) return isExecutableFile(command) ? command : null;
  if (/[\\/]/.test(command)) return null;
  for (const dir of (pathValue ?? '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

const SYSTEM_RO_DIRS = ['/usr', '/bin', '/sbin', '/lib', '/lib64'];
/** Bounded credential scan of every toolchain bind (node_modules included: npm ships no credentials). */
const TOOLCHAIN_SCAN = { maxDepth: 12, maxEntries: 256, maxDirs: 4096 } as const;

/** `<…>/node_modules/<pkg>` (or `@scope/pkg`) containing `p`, if any. */
function nodePackageRoot(p: string): string | null {
  const segs = p.split(sep);
  const i = segs.lastIndexOf('node_modules');
  if (i < 0) return null;
  const n = segs[i + 1]?.startsWith('@') ? 3 : 2;
  if (i + n >= segs.length) return null;
  return segs.slice(0, i + n).join(sep) || null;
}

export interface ToolchainBindPlan {
  /** Directories bound read-only at their own path. */
  binds: string[];
  /** Credential files/dirs inside those binds (absolute host paths) that must be masked. */
  masks: WorkspaceSecretPath[];
}

/**
 * Read-only toolchain binds for the resolved command and the Panel's node (and their realpaths):
 * - Outside the home directory: the toolchain prefix (parent of `bin`, e.g. `/opt/node22`), or
 *   just the `bin` dir when the prefix is unsuitable.
 * - Inside the home directory NEVER a prefix wholesale (`~/.cargo` holds `credentials.toml`,
 *   `~/.nvm/…` an `etc/npmrc`, `~/.local` other tools' state): only the executable's own dir, the
 *   runtime dir beside it (`<prefix>/lib`: rust toolchain libs, node's `lib/node_modules`) and the
 *   npm package containing a script entry point.
 * Never `/`, the home dir or an ancestor of it, nor anything in or under a credential store
 * (`.ssh`, `.aws`, `.config/gh`, …). Every bind is scanned (bounded) for credential files
 * (`credentials*`, `etc/npmrc`, `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`, `.docker`, …)
 * which are returned as masks; a bind whose scan exceeds the budget is not bound at all.
 */
export function planToolchainBinds(executables: readonly string[], home: string): ToolchainBindPlan {
  const chains: string[][] = [];
  for (const exe of executables) {
    for (const p of new Set([exe, realOrSelf(exe)])) {
      const binDir = dirname(p);
      if (SYSTEM_RO_DIRS.some((cv) => pathInsideOrEqual(cv, binDir))) continue;
      if (pathInsideOrEqual(home, p)) {
        chains.push([binDir]);
        const prefix = dirname(binDir);
        if (prefix !== home && pathInsideOrEqual(home, prefix)) chains.push([join(prefix, 'lib')]);
        const pkg = nodePackageRoot(p);
        if (pkg) chains.push([pkg]);
      } else {
        chains.push([dirname(binDir), binDir]);
      }
    }
  }
  const scanned = new Map<string, WorkspaceSecretPath[] | null>();
  const scanOf = (d: string): WorkspaceSecretPath[] | null => {
    if (scanned.has(d)) return scanned.get(d)!;
    const res = scanWorkspaceForSandbox(d, {
      ...TOOLCHAIN_SCAN,
      isSecret: isSandboxToolchainCredentialName,
      skipDirs: ['.git'],
      includeExternalLinkTargets: true,
    });
    const ok = !res.truncated && res.secrets.length < TOOLCHAIN_SCAN.maxEntries ? res.secrets : null;
    scanned.set(d, ok);
    return ok;
  };
  const acceptable = (d: string): boolean => {
    if (!d || d === parsePath(d).root) return false;
    if (pathInsideOrEqual(d, home)) return false; // home itself or an ancestor of it
    if (SYSTEM_RO_DIRS.some((cv) => pathInsideOrEqual(cv, d))) return false;
    if (pathTouchesSandboxCredentialStore(d)) return false;
    try {
      if (!statSync(d).isDirectory()) return false;
    } catch {
      return false;
    }
    return scanOf(d) !== null;
  };
  const chosen = new Set<string>();
  for (const chain of chains) {
    const pick = chain.find((d) => acceptable(d));
    if (pick) chosen.add(pick);
  }
  // Drop binds already covered by a broader chosen bind.
  const binds = [...chosen].filter((d) => ![...chosen].some((o) => o !== d && pathInsideOrEqual(o, d)));
  const masks: WorkspaceSecretPath[] = [];
  const seen = new Set<string>();
  for (const d of chosen) {
    for (const m of scanOf(d) ?? []) {
      const key = `${m.kind}:${m.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      masks.push(m.external ? m : { path: m.path, kind: m.kind, external: true });
    }
  }
  return { binds, masks };
}

let bwrapProbeCache: Map<string, { ok: boolean; detail: string }> | null = null;

/** Really launches a trivial bwrap sandbox (pid + net namespaces): presence alone is not enough. */
export function probeBwrapSandbox(bwrapCommand = 'bwrap'): { ok: boolean; detail: string } {
  bwrapProbeCache ??= new Map();
  const cached = bwrapProbeCache.get(bwrapCommand);
  if (cached) return cached;
  let res: { ok: boolean; detail: string };
  try {
    execFileSync(
      bwrapCommand,
      ['--die-with-parent', '--unshare-pid', '--unshare-net', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', '--', process.execPath, '-e', '0'],
      { stdio: 'pipe', windowsHide: true, timeout: 10_000 },
    );
    res = { ok: true, detail: `bubblewrap (${bwrapCommand}) launched a pid+net namespace sandbox.` };
  } catch (err) {
    const e = err as { code?: string; stderr?: Buffer };
    const why = e.code === 'ENOENT' ? `'${bwrapCommand}' is not installed` : (e.stderr?.toString('utf8').trim() || (err instanceof Error ? err.message : String(err))).slice(0, 200);
    res = { ok: false, detail: `bubblewrap cannot create a sandbox on this host (${why}). Install bubblewrap and allow unprivileged user namespaces.` };
  }
  bwrapProbeCache.set(bwrapCommand, res);
  return res;
}

export interface OsTerminalSandboxOptions {
  platform?: NodeJS.Platform;
  /** bwrap binary (Linux). Default `bwrap` from PATH. */
  bwrapCommand?: string;
  /** sandbox-exec binary (macOS). Default `/usr/bin/sandbox-exec`. */
  sandboxExecPath?: string;
  /** Host home directory to deny (macOS) / never bind (Linux). Default `os.homedir()`. */
  hostHomeDir?: string;
}

function unavailable(detail: string): OsTerminalSandbox {
  const status: OsTerminalSandboxStatus = {
    driver: 'unavailable',
    available: false,
    filesystemConfined: false,
    secretMasking: false,
    networkConfined: false,
    detail,
  };
  return {
    status,
    prepare() {
      throw new TerminalSandboxError(TERMINAL_SANDBOX_UNAVAILABLE_CODE, detail);
    },
  };
}

function terminalRootAndCwd(req: OsTerminalSandboxRequest): { root: string; cwd: string } {
  const root = realOrSelf(resolve(req.root ?? req.cwd));
  const cwd = realOrSelf(resolve(req.cwd));
  if (root === parsePath(root).root) throw new TerminalSandboxError(TERMINAL_SANDBOX_REFUSED_CODE, 'the terminal root must not be a filesystem root.');
  if (!pathInsideOrEqual(root, cwd)) throw new TerminalSandboxError(TERMINAL_SANDBOX_REFUSED_CODE, 'cwd must be inside the terminal root.');
  return { root, cwd };
}

interface TerminalWorkspacePlan {
  secrets: WorkspaceSecretPath[];
  git: WorkspaceGitProtectionPlan;
}

function terminalWorkspacePlan(root: string, home: string): TerminalWorkspacePlan {
  const scan = scanWorkspaceForSandbox(root, { ...TERMINAL_SECRET_SCAN, includeExternalLinkTargets: true });
  if (scan.secrets.length >= TERMINAL_SECRET_SCAN.maxEntries) {
    throw new TerminalSandboxError(TERMINAL_SANDBOX_REFUSED_CODE, `more than ${TERMINAL_SECRET_SCAN.maxEntries - 1} secret files in the workspace; refusing rather than masking only some.`);
  }
  const git = planWorkspaceGitProtection(root, scan.gitEntries, { homeDir: home });
  if (git.refusal) throw new TerminalSandboxError(TERMINAL_SANDBOX_REFUSED_CODE, `git metadata cannot be protected: ${git.refusal}`);
  return { secrets: scan.secrets, git };
}

/** Writes redacted git config copies to a private temp dir (removed by the returned cleanup). */
function materializeRedactedConfigs(git: WorkspaceGitProtectionPlan): { overlays: { source: string; path: string }[]; cleanup: () => void } {
  if (git.redactedConfigs.length === 0) return { overlays: [], cleanup: () => undefined };
  const dir = mkdtempSync(join(tmpdir(), 'aos-git-redacted-'));
  const cleanup = () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  };
  try {
    const overlays = git.redactedConfigs.map((c, i) => {
      const source = join(dir, `config-${i}`);
      writeFileSync(source, c.content, { encoding: 'utf8', mode: 0o444 });
      return { source, path: c.path };
    });
    return { overlays, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** Seatbelt regex literal escaping (path → POSIX ERE). */
function seatbeltRegexEscape(p: string): string {
  return p.replace(/[.^$|()[\]{}*+?\\]/g, (c) => `\\${c}`).replace(/"/g, '\\"');
}

function stripProxyEnv(env: Record<string, string>): Record<string, string> {
  const out = { ...env };
  delete out.AGENT_OS_PROXY_URL;
  delete out.AGENT_OS_PROXY_SOCKET;
  delete out.AGENT_OS_SESSION_TOKEN;
  return out;
}

/**
 * The OS sandbox every LOCAL terminal-controller command runs in (no host fallback):
 * - Linux: bubblewrap. Only system dirs + the toolchain (read-only; under HOME only the
 *   executable's `bin` + `lib`, never the prefix; credential files in every toolchain bind masked)
 *   and the terminal root (read-write, at its own path) exist; the host home (`~/.ssh`, …) does
 *   not. Workspace secret files are masked (`/dev/null` bind → `EACCES`; secret dirs → empty
 *   tmpfs; secret-named symlinks at their in-root target). Git metadata the HOST executes
 *   (`.git`, gitfiles, hooks dirs, config-run programs) is re-bound read-only and credential-bearing
 *   git configs are replaced by a redacted copy. PID/IPC/UTS/net namespaces are unshared and every
 *   capability is dropped. Network: `isolated`, or `proxy-socket-only` (only the credential
 *   proxy's unix socket is bound in).
 * - macOS: Seatbelt. Home reads denied except the workspace/toolchain bin dirs, writes only to the
 *   workspace (never any `.git` / `.husky` / `.githooks`, existing or new) and the per-command temp
 *   home, credential-bearing git configs unreadable, secret masks last; network denied or
 *   loopback-proxy-port only.
 * - Windows: no filesystem sandbox is available to this TS layer. The argv/cwd secret-path guard,
 *   zero-credential env and process-tree kill apply; status reports `filesystemConfined: false`.
 * - Anything else, or bwrap/sandbox-exec missing or unusable: `available: false` and every
 *   launch throws `SANDBOX_UNAVAILABLE`.
 */
export function createOsTerminalSandbox(options: OsTerminalSandboxOptions = {}): OsTerminalSandbox {
  const os = options.platform ?? platform();
  const home = realOrSelf(resolve(options.hostHomeDir ?? homedir()));

  if (os === 'linux') {
    const bwrap = options.bwrapCommand ?? 'bwrap';
    const probe = probeBwrapSandbox(bwrap);
    if (!probe.ok) return unavailable(probe.detail);
    const status: OsTerminalSandboxStatus = {
      driver: 'linux-bwrap',
      available: true,
      filesystemConfined: true,
      secretMasking: true,
      networkConfined: true,
      detail: `${probe.detail} Terminal commands see only system dirs, the toolchain (bin/lib only under HOME; credential files masked) and the terminal root; workspace secrets are masked; git metadata (.git, hooks) is read-only and git credentials are redacted; network is isolated or proxy-socket-only.`,
    };
    return {
      status,
      prepare(req) {
        const { root, cwd } = terminalRootAndCwd(req);
        const exe = resolveCommandOnPath(req.command, req.env.PATH);
        if (!exe) throw new TerminalSandboxError(TERMINAL_SANDBOX_REFUSED_CODE, `command '${req.command.slice(0, 64)}' was not found on the sandbox PATH.`);
        const mode = req.network?.mode ?? 'isolated';
        let env: Record<string, string> = { ...req.env, HOME: TERMINAL_SANDBOX_HOME, TMPDIR: '/tmp', TMP: '/tmp', TEMP: '/tmp' };
        let proxySocketPath: string | undefined;
        if (mode === 'proxy-socket-only') {
          proxySocketPath = req.network?.proxySocketPath;
          if (!proxySocketPath || !existsSync(proxySocketPath)) {
            throw new TerminalSandboxError(TERMINAL_SANDBOX_REFUSED_CODE, 'proxy-socket-only network needs the credential proxy unix socket, which is not available.');
          }
          env = { ...env, AGENT_OS_PROXY_URL: 'http://localhost', AGENT_OS_PROXY_SOCKET: SANDBOX_PROXY_SOCKET_IN_SANDBOX };
        } else {
          env = stripProxyEnv(env);
        }
        const ws = terminalWorkspacePlan(root, home);
        const toolchain = planToolchainBinds([exe, process.execPath], home);
        const redacted = materializeRedactedConfigs(ws.git);
        try {
          const args = buildLinuxBwrapArgs({
            sandboxWorkDir: root,
            mountAt: root,
            chdir: cwd,
            command: exe,
            args: req.args,
            isolateNetwork: true,
            ...(proxySocketPath ? { proxySocketPath } : {}),
            extraRoBinds: [...LINUX_TERMINAL_SYSTEM_FILES, ...toolchain.binds],
            outsideMasks: toolchain.masks,
            secretPaths: [...ws.secrets, ...(req.extraDeniedReadPaths ?? [])],
            readOnlyPaths: ws.git.readOnly,
            ...(req.writablePaths !== undefined ? { writablePaths: req.writablePaths } : {}),
            fileOverlays: redacted.overlays,
            hardened: true,
            homeDir: TERMINAL_SANDBOX_HOME,
          });
          return { command: bwrap, args, cwd, env, networkMode: mode, cleanup: redacted.cleanup };
        } catch (err) {
          redacted.cleanup();
          throw err;
        }
      },
    };
  }

  if (os === 'darwin') {
    const sandboxExec = options.sandboxExecPath ?? '/usr/bin/sandbox-exec';
    if (!existsSync(sandboxExec)) return unavailable(`macOS Seatbelt (${sandboxExec}) is not available on this host.`);
    const status: OsTerminalSandboxStatus = {
      driver: 'macos-seatbelt',
      available: true,
      filesystemConfined: true,
      secretMasking: true,
      networkConfined: true,
      detail: 'macOS Seatbelt: home reads denied outside the workspace/toolchain bin dirs, writes only to the workspace (never .git/hooks) and a per-command temp home, secrets and credential-bearing git configs unreadable, network denied or proxy-port only.',
    };
    return {
      status,
      prepare(req) {
        const { root, cwd } = terminalRootAndCwd(req);
        const exe = resolveCommandOnPath(req.command, req.env.PATH);
        if (!exe) throw new TerminalSandboxError(TERMINAL_SANDBOX_REFUSED_CODE, `command '${req.command.slice(0, 64)}' was not found on the sandbox PATH.`);
        const mode = req.network?.mode ?? 'isolated';
        let proxyPort = 0;
        if (mode === 'proxy-socket-only') {
          try {
            proxyPort = Number(new URL(req.network?.proxyUrl ?? '').port);
          } catch {
            proxyPort = 0;
          }
          if (!proxyPort) throw new TerminalSandboxError(TERMINAL_SANDBOX_REFUSED_CODE, 'proxy-socket-only network needs the credential proxy loopback port.');
        }
        const ws = terminalWorkspacePlan(root, home);
        const toolchain = planToolchainBinds([exe, process.execPath], home);
        const tmpHome = join('/tmp', `agent-os-term-${randomBytes(8).toString('hex')}`);
        mkdirSync(tmpHome, { recursive: true, mode: 0o700 });
        const profile = buildMacSeatbeltProfile({
          sandboxWorkDir: root,
          hostHomeDir: home,
          ...(mode === 'proxy-socket-only' ? { allowNetworkLoopbackOnly: true, proxyPort } : { denyAllNetwork: true }),
          denyReadSubpaths: [home, '/Users', '/Volumes'],
          allowReadSubpaths: [root, tmpHome, ...toolchain.binds],
          // Seatbelt CAN refuse creation, so no `.git` (existing or new, at any depth) is writable;
          // plus the hooks dirs / config-run programs and git dirs outside the root.
          denyWritePaths: [...ws.git.readOnly, ...ws.git.externalGitDirs.map((path) => ({ path, kind: 'dir' as const }))],
          denyWriteRegexes: [`^${seatbeltRegexEscape(posix.resolve(root.replace(/\\/g, '/')))}(/.*)?/\\.(git|husky|githooks)(/.*)?$`],
          // Seatbelt cannot substitute a redacted copy: credential-bearing configs are unreadable.
          denyReadLiterals: ws.git.redactedConfigs.map((c) => c.path),
          ...(req.writablePaths !== undefined ? { writablePaths: req.writablePaths } : {}),
          secretPaths: [...ws.secrets, ...toolchain.masks, ...(req.extraDeniedReadPaths ?? [])],
        });
        const profilePath = join(tmpHome, 'profile.sb');
        writeFileSync(profilePath, profile, { encoding: 'utf8', mode: 0o600 });
        const env = mode === 'proxy-socket-only'
          ? { ...req.env, HOME: tmpHome, TMPDIR: tmpHome, TMP: tmpHome, TEMP: tmpHome }
          : stripProxyEnv({ ...req.env, HOME: tmpHome, TMPDIR: tmpHome, TMP: tmpHome, TEMP: tmpHome });
        return {
          command: sandboxExec,
          args: ['-f', profilePath, exe, ...req.args],
          cwd,
          env,
          networkMode: mode,
          cleanup: () => {
            try {
              rmSync(tmpHome, { recursive: true, force: true });
            } catch {
              // best effort
            }
          },
        };
      },
    };
  }

  if (os === 'win32') {
    const status: OsTerminalSandboxStatus = {
      driver: 'windows-argv-guard',
      // Fail closed: the argv/cwd secret-path guard is defence in depth, NOT confinement, so local
      // terminal sessions on Windows are refused (501) unless the operator explicitly opts into
      // unsandboxed host execution (AGENT_OS_CONTROLLER_ALLOW_UNSANDBOXED_TERMINAL=1), in which case
      // the host executor still applies this guard, the zero-credential env and process-tree kill.
      available: false,
      filesystemConfined: false,
      secretMasking: false,
      networkConfined: false,
      detail: 'Windows: no filesystem or network sandbox is available to the Panel (the argv/cwd secret-path guard is defence in depth only). Local terminal sessions need an explicit AGENT_OS_CONTROLLER_ALLOW_UNSANDBOXED_TERMINAL=1 opt-in.',
    };
    return {
      status,
      prepare(req) {
        const { cwd } = terminalRootAndCwd(req);
        try {
          assertNoWindowsSecretFileAccess([req.command, ...req.args], cwd);
        } catch (err) {
          throw new TerminalSandboxError(SANDBOX_WINDOWS_SECRET_PATH_BLOCKED_CODE, err instanceof Error ? err.message : String(err));
        }
        return { command: req.command, args: [...req.args], cwd, env: { ...req.env }, networkMode: 'unrestricted' };
      },
    };
  }

  return unavailable(`No terminal sandbox is implemented for platform '${os}'.`);
}
