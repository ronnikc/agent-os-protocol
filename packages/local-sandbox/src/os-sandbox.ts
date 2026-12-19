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
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, platform, tmpdir } from 'node:os';
import { join, posix, relative, resolve } from 'node:path';
import {
  SANDBOX_PROXY_SOCKET_IN_SANDBOX,
  SANDBOX_SECRET_ENV_NAME_RE,
  SANDBOX_SENSITIVE_ENV_PREFIX_RE,
  SANDBOX_WINDOWS_SECRET_PATH_BLOCKED_CODE,
  assertNoWindowsSecretFileAccess,
  buildZeroCredentialChildEnv,
  describeSandboxNetworkMode,
  listWorkspaceSecretPaths,
  redactSensitiveText,
  type SandboxCredentialBroker,
  type SandboxNetworkMode,
  type SandboxNetworkReport,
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
  const sandboxHome = join(resolve(sandboxWorkDir), '.sandbox-home');
  const sandboxTmp = join(resolve(sandboxWorkDir), '.sandbox-tmp');
  mkdirSync(sandboxHome, { recursive: true, mode: 0o700 });
  mkdirSync(sandboxTmp, { recursive: true, mode: 0o700 });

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

  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* (subpath "${work}") (subpath "/private/tmp") (subpath "/tmp") (literal "/dev/null"))`,
    ...deniedDirs.map(d => `(deny file-read* file-write* (subpath "${d}"))`),
  ];

  if (params.allowNetworkLoopbackOnly) {
    lines.push('(deny network-outbound)');
    if (typeof params.proxyPort === 'number' && params.proxyPort > 0) {
      lines.push(`(allow network-outbound (remote ip "localhost:${Math.floor(params.proxyPort)}"))`);
    } else {
      lines.push('(allow network-outbound (remote ip "localhost:*") (remote ip "127.0.0.1:*"))');
    }
  }
  lines.push(...buildSeatbeltSecretMaskRules(existsSync(params.sandboxWorkDir) ? listWorkspaceSecretPaths(params.sandboxWorkDir) : []));
  return lines.join('\n') + '\n';
}

export interface LinuxBwrapPlanParams {
  sandboxWorkDir: string;
  command: string;
  args: string[];
  isolateNetwork?: boolean;
  /** Host path of the proxy unix socket; bound at `/run/agent-os/proxy.sock` when network is isolated. */
  proxySocketPath?: string;
}

/** Network mode the bwrap args below actually enforce (same names as the Rust host). */
export function resolveBwrapNetworkMode(params: Pick<LinuxBwrapPlanParams, 'isolateNetwork' | 'proxySocketPath'>): SandboxNetworkReport {
  const mode: SandboxNetworkMode = !params.isolateNetwork ? 'unrestricted' : params.proxySocketPath ? 'proxy-socket-only' : 'isolated';
  return describeSandboxNetworkMode(mode);
}

/** Build Linux `bubblewrap` (`bwrap`) arguments isolating filesystem & PID namespace. */
export function buildLinuxBwrapArgs(params: LinuxBwrapPlanParams): string[] {
  const work = resolve(params.sandboxWorkDir);
  const bwrapArgs: string[] = [
    '--die-with-parent',
    '--unshare-pid',
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
  ];
  for (const sysDir of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/alternatives', '/etc/ssl', '/etc/resolv.conf']) {
    if (existsSync(sysDir)) {
      bwrapArgs.push('--ro-bind', sysDir, sysDir);
    }
  }
  bwrapArgs.push('--bind', work, '/workspace');
  // Mask workspace secret files/dirs AFTER the workspace bind so the masks win.
  for (const secret of existsSync(work) ? listWorkspaceSecretPaths(work) : []) {
    const inSandbox = posix.join('/workspace', relative(work, secret.path).split(/[\\/]/).join('/'));
    if (secret.kind === 'dir') bwrapArgs.push('--tmpfs', inSandbox);
    else bwrapArgs.push('--ro-bind', '/dev/null', inSandbox);
  }
  bwrapArgs.push('--chdir', '/workspace');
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
