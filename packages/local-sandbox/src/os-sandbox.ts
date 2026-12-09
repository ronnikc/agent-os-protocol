// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Tier 1 OS-Native Process & Filesystem Confinement + Credential-Scrubbed Environment.
 *
 * - Strips all API keys, cloud tokens, and owner secrets from child process environments.
 * - Redirects HOME / USERPROFILE into a per-task sandbox home directory.
 * - Generates macOS Seatbelt (`sandbox-exec`) profiles and Linux `bubblewrap` (`bwrap`)
 *   invocations to block access to host `~/.ssh`, `~/.aws`, Keychains, and `USER_DATA_DIR`.
 * - Enforces hard timeouts and clean process-tree teardown on Windows, macOS, and Linux.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir, platform, tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { redactSensitiveText } from '@agent-os-protocol/protocol-core';

const SECRET_ENV_NAME_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|PRIVATE|SEED|MNEMONIC|APIKEY|SIGNING)/i;
const SENSITIVE_ENV_PREFIX_RE = /^(?:ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_API|AWS_|AZURE_|GCP_|GH_|GITHUB_|SLACK_|DISCORD_|TELEGRAM_|SUPABASE_|DREAMBASE_|CONCORDIUM_|VERCEL_|DAYTONA_|E2B_|MODAL_|UPSTASH_|AGENT37_|NPM_TOKEN)/i;

const SAFE_PASSTHROUGH_KEYS = new Set([
  'PATH',
  'Path',
  'PATHEXT',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'WINDIR',
  'LANG',
  'LC_ALL',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'TZ',
]);

export function buildSanitizedChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  sandboxWorkDir: string,
  extraSafeEnv: Record<string, string> = {},
): Record<string, string> {
  const sandboxHome = join(resolve(sandboxWorkDir), '.sandbox-home');
  const sandboxTmp = join(resolve(sandboxWorkDir), '.sandbox-tmp');
  mkdirSync(sandboxHome, { recursive: true, mode: 0o700 });
  mkdirSync(sandboxTmp, { recursive: true, mode: 0o700 });

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SECRET_ENV_NAME_RE.test(key) || SENSITIVE_ENV_PREFIX_RE.test(key)) continue;
    if (SAFE_PASSTHROUGH_KEYS.has(key)) {
      env[key] = value;
    }
  }

  // Redirect home and temp strictly inside the sandbox so tools never touch real ~/.ssh or ~/.config
  env.HOME = sandboxHome;
  env.USERPROFILE = sandboxHome;
  env.XDG_CONFIG_HOME = join(sandboxHome, '.config');
  env.XDG_DATA_HOME = join(sandboxHome, '.local', 'share');
  env.TMP = sandboxTmp;
  env.TEMP = sandboxTmp;
  env.TMPDIR = sandboxTmp;
  env.AGENT_OS_SANDBOXED = '1';

  for (const [k, v] of Object.entries(extraSafeEnv)) {
    if (SECRET_ENV_NAME_RE.test(k) && k !== 'AGENT_OS_EGRESS_TOKEN') continue;
    env[k] = v;
  }
  return env;
}

function escapeSeatbeltString(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** Generate a macOS Seatbelt (`sandbox-exec`) profile denying host secret paths & external writes. */
export function buildMacSeatbeltProfile(params: {
  sandboxWorkDir: string;
  userDataDir?: string;
  hostHomeDir?: string;
  allowNetworkLoopbackOnly?: boolean;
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
    lines.push('(allow network-outbound (remote ip "localhost:*") (remote ip "127.0.0.1:*"))');
  }
  return lines.join('\n') + '\n';
}

/** Build Linux `bubblewrap` (`bwrap`) arguments isolating filesystem & PID namespace. */
export function buildLinuxBwrapArgs(params: {
  sandboxWorkDir: string;
  command: string;
  args: string[];
  isolateNetwork?: boolean;
}): string[] {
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
  bwrapArgs.push('--bind', work, '/workspace', '--chdir', '/workspace');
  if (params.isolateNetwork) {
    bwrapArgs.push('--unshare-net');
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
}

export interface SandboxedCommandResult {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  driver: string;
}

export async function runSandboxedCommand(opts: SandboxedCommandOptions): Promise<SandboxedCommandResult> {
  const workDir = resolve(opts.sandboxWorkDir);
  const extraEnv: Record<string, string> = {};
  if (opts.egressProxyUrl) extraEnv.AGENT_OS_EGRESS_PROXY = opts.egressProxyUrl;
  if (opts.egressToken) extraEnv.AGENT_OS_EGRESS_TOKEN = opts.egressToken;
  const env = buildSanitizedChildEnv(process.env, workDir, extraEnv);

  const os = platform();
  let execCmd = opts.command;
  let execArgs = opts.args;
  let driver = os === 'win32' ? 'windows-job-env-scrub' : 'env-scrub';

  if (opts.useNativeConfinement !== false) {
    if (os === 'darwin' && existsSync('/usr/bin/sandbox-exec')) {
      const profile = buildMacSeatbeltProfile({
        sandboxWorkDir: workDir,
        userDataDir: opts.userDataDir,
        allowNetworkLoopbackOnly: opts.allowNetworkLoopbackOnly,
      });
      const profilePath = join(tmpdir(), `agent-os-sbx-${Date.now()}.sb`);
      writeFileSync(profilePath, profile, { encoding: 'utf8', mode: 0o600 });
      execCmd = '/usr/bin/sandbox-exec';
      execArgs = ['-f', profilePath, opts.command, ...opts.args];
      driver = 'macos-seatbelt';
    }
  }

  return new Promise<SandboxedCommandResult>((resolveResult) => {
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
      clearTimeout(timer);
      resolveResult({
        exitCode: code,
        timedOut,
        stdout: redactSensitiveText(stdout).text,
        stderr: redactSensitiveText(stderr).text,
        driver,
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolveResult({
        exitCode: 1,
        timedOut,
        stdout: redactSensitiveText(stdout).text,
        stderr: redactSensitiveText(err.message).text,
        driver,
      });
    });
  });
}
