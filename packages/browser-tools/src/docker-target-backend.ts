// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Opt-in Docker target backend for the terminal controller (Sprint 37.4.0 fix wave, B2).
 *
 * Every command runs in a fresh, hardened container:
 * - The host side is ONLY the session's validated terminal root (realpath, inside the active
 *   workspace, never `/` or the home directory — enforced by the manager and the Panel route),
 *   bound with `--mount type=bind,src=<host>,dst=/workspace`. Commands, cwd and policy use the
 *   container path (`/workspace/...`), never host paths.
 * - Workspace secret files are overlaid read-only with an empty file and secret dirs with an
 *   empty tmpfs (same list as the bwrap/Seatbelt masks: `scanWorkspaceForSandbox`). A secret-named
 *   symlink is masked at its in-root target; an out-of-root target is not in the container at all.
 * - Git metadata is re-mounted READ-ONLY over the writable workspace (`.git` dirs/gitfiles, hooks
 *   dirs, config-run programs: `planWorkspaceGitProtection`), and git configs carrying credentials
 *   are replaced by a redacted copy — otherwise a command could plant `core.fsmonitor` / a hook that
 *   the HOST runs on its next `git status`.
 * - Non-root `--user`, `--read-only` root fs + tmpfs `/tmp`, `--cap-drop ALL`,
 *   `--security-opt no-new-privileges`, `--init`, `--pids-limit`, `--memory`, `--cpus`,
 *   `--network none` (the credential proxy socket is the only way out when the session has
 *   proxy scopes). The docker socket is never mounted.
 * - Zero-credential env: only locale/terminal names and the per-action proxy token are forwarded,
 *   and values travel via the docker CLI's env (`-e NAME`), never argv.
 * - Every container is `--name`d, labelled with the controller session and `--cidfile`d. On
 *   timeout, abort (Take Over / Kill) and remote kill the container itself is stopped with
 *   `docker kill` + `docker rm -f`; killing the CLI alone would leave it running.
 * - The image must be digest-pinned (`@sha256:`) unless explicitly opted out, and may never
 *   start with `-` (argv injection).
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, parse as parsePath, posix as posixPath, relative } from 'node:path';
import { SANDBOX_PROXY_SOCKET_IN_SANDBOX, planWorkspaceGitProtection, scanWorkspaceForSandbox } from '@agent-os-protocol/protocol-core';
import type { TargetBackendDriver, TerminalExecRequest, TerminalExecResult, TerminalExecutorFn } from './target-controllers.js';

export const DOCKER_CONTAINER_WORKSPACE = '/workspace' as const;
const MAX_CAPTURE_BYTES = 128 * 1024;
const DOCKER_CLEANUP_TIMEOUT_MS = 10_000;
const SECRET_SCAN = { maxDepth: 16, maxEntries: 1024 } as const;
/** Env names forwarded into the container (values via the CLI env, never argv). */
const FORWARDED_ENV = ['LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'NO_COLOR', 'CI', 'NODE_ENV'];
/** Docker CLI connection settings taken from the Panel env (never DOCKER_AUTH_CONFIG). */
const DOCKER_CLI_ENV = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY'];
/** Fixed non-root identity used when the host uid is root or unknown (Windows). */
const FALLBACK_CONTAINER_USER = '65534:65534';

const IMAGE_REF_RE =
  /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;

/** Throws with a reason unless `ref` is a safe, (by default) digest-pinned image reference. */
export function validateDockerImageRef(ref: string, options: { allowUnpinned?: boolean } = {}): string {
  const r = String(ref ?? '').trim();
  if (!r) throw new Error('AGENT_OS_CONTROLLER_DOCKER_IMAGE is empty.');
  if (r.length > 512) throw new Error('Docker image reference is too long.');
  if (r.startsWith('-')) throw new Error('Docker image reference must not start with "-" (argv injection).');
  if (!IMAGE_REF_RE.test(r)) throw new Error('Docker image reference is not a valid [registry/]name[:tag][@sha256:digest].');
  if (!options.allowUnpinned && !/@sha256:[a-f0-9]{64}$/.test(r)) {
    throw new Error('Docker image must be digest-pinned (name@sha256:<64 hex>); set AGENT_OS_CONTROLLER_DOCKER_ALLOW_UNPINNED_IMAGE=1 to opt out.');
  }
  return r;
}

function mountSafe(p: string): boolean {
  return !/[,"\r\n\0]/.test(p);
}

function containerName(sessionId: string): string {
  const sid = sessionId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'session';
  return `agent-os-tc-${sid}-${randomBytes(6).toString('hex')}`;
}

interface DockerRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface DockerBackendOptions {
  /** Docker CLI argv prefix (default `['docker']`). Test seam: `[process.execPath, fakeDocker.cjs]`. */
  dockerCommand?: readonly string[];
  /** Receives a human-readable reason when the env opts in but the configuration is refused. */
  onConfigError?: (message: string) => void;
  /** Host uid/gid for `--user` (default: this process; root and Windows map to 65534:65534). */
  hostIds?: { uid: number; gid: number } | null;
}

/**
 * Opt-in Docker target backend from `AGENT_OS_CONTROLLER_DOCKER_ENABLED=1` and
 * `AGENT_OS_CONTROLLER_DOCKER_IMAGE`. Returns `undefined` when disabled or misconfigured, so
 * `docker` sessions refuse with `501 CONTROLLER_BACKEND_UNAVAILABLE` (zero host fallback).
 */
export function createDockerBackendFromEnv(env: NodeJS.ProcessEnv = process.env, options: DockerBackendOptions = {}): TargetBackendDriver | undefined {
  if (env.AGENT_OS_CONTROLLER_DOCKER_ENABLED?.trim() !== '1') return undefined;
  const refuse = (msg: string): undefined => {
    options.onConfigError?.(msg);
    return undefined;
  };
  let image: string;
  try {
    image = validateDockerImageRef(env.AGENT_OS_CONTROLLER_DOCKER_IMAGE ?? '', {
      allowUnpinned: env.AGENT_OS_CONTROLLER_DOCKER_ALLOW_UNPINNED_IMAGE?.trim() === '1',
    });
  } catch (err) {
    return refuse(err instanceof Error ? err.message : String(err));
  }
  const memory = env.AGENT_OS_CONTROLLER_DOCKER_MEMORY?.trim() || '512m';
  if (!/^[1-9][0-9]{0,6}[kmg]?$/i.test(memory)) return refuse('AGENT_OS_CONTROLLER_DOCKER_MEMORY must look like 512m / 2g.');
  const cpus = env.AGENT_OS_CONTROLLER_DOCKER_CPUS?.trim() || '1';
  if (!/^[0-9]{1,3}(?:\.[0-9]{1,2})?$/.test(cpus) || Number(cpus) <= 0) return refuse('AGENT_OS_CONTROLLER_DOCKER_CPUS must be a positive number.');
  const pids = env.AGENT_OS_CONTROLLER_DOCKER_PIDS?.trim() || '256';
  if (!/^[0-9]{1,5}$/.test(pids) || Number(pids) < 8 || Number(pids) > 32768) return refuse('AGENT_OS_CONTROLLER_DOCKER_PIDS must be an integer between 8 and 32768.');
  let user = env.AGENT_OS_CONTROLLER_DOCKER_USER?.trim() ?? '';
  if (user) {
    const m = /^([0-9]{1,10}):([0-9]{1,10})$/.exec(user);
    if (!m || Number(m[1]) === 0 || Number(m[2]) === 0) return refuse('AGENT_OS_CONTROLLER_DOCKER_USER must be a non-root numeric uid:gid.');
  } else {
    const ids =
      options.hostIds !== undefined
        ? options.hostIds
        : process.platform !== 'win32' && typeof process.getuid === 'function' && typeof process.getgid === 'function'
          ? { uid: process.getuid(), gid: process.getgid() }
          : null;
    user = ids && ids.uid > 0 && ids.gid > 0 ? `${ids.uid}:${ids.gid}` : FALLBACK_CONTAINER_USER;
  }
  const dockerCmd = [...(options.dockerCommand ?? ['docker'])];
  if (dockerCmd.length === 0) return refuse('dockerCommand must not be empty.');
  const running = new Map<string, Set<string>>();

  const cliEnv = (base: Record<string, string>): Record<string, string> => {
    const out: Record<string, string> = { ...base };
    for (const k of DOCKER_CLI_ENV) {
      const v = process.env[k];
      if (v) out[k] = v;
    }
    if (process.platform === 'win32' && process.env.SYSTEMROOT && !out.SYSTEMROOT) out.SYSTEMROOT = process.env.SYSTEMROOT;
    return out;
  };

  const docker = (args: string[], timeoutMs: number): Promise<DockerRunResult> =>
    new Promise((resolveRun) => {
      let stdout = '';
      let stderr = '';
      let done = false;
      const finish = (code: number | null) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolveRun({ code, stdout, stderr });
      };
      const child = spawn(dockerCmd[0], [...dockerCmd.slice(1), ...args], {
        env: cliEnv({ PATH: process.env.PATH ?? '' }),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const t = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // gone
        }
        finish(null);
      }, timeoutMs);
      child.stdout?.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
      child.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
      child.on('error', (e) => {
        stderr += e.message;
        finish(null);
      });
      child.on('close', (code) => finish(code));
    });

  /** `docker kill` then `docker rm -f`; true when the container is confirmed gone. */
  const stopContainer = async (nameOrId: string): Promise<boolean> => {
    await docker(['kill', nameOrId], DOCKER_CLEANUP_TIMEOUT_MS);
    const rm = await docker(['rm', '-f', nameOrId], DOCKER_CLEANUP_TIMEOUT_MS);
    return rm.code === 0 || /no such container/i.test(rm.stderr);
  };

  /** Stops every container labelled with the controller session and verifies none remain. */
  const stopSession = async (sessionId: string): Promise<boolean> => {
    const filter = ['ps', '-aq', '--filter', `label=agent-os.controller-session=${sessionId}`];
    const list = await docker(filter, DOCKER_CLEANUP_TIMEOUT_MS);
    if (list.code !== 0) return false;
    const ids = list.stdout.split(/\s+/).filter(Boolean);
    const results = await Promise.all(ids.map((id) => stopContainer(id)));
    const after = await docker(filter, DOCKER_CLEANUP_TIMEOUT_MS);
    return results.every(Boolean) && after.code === 0 && after.stdout.trim() === '';
  };

  const terminalExecutor: TerminalExecutorFn = (req: TerminalExecRequest) =>
    new Promise<TerminalExecResult>((resolveExec) => {
      const fail = (message: string) =>
        resolveExec({ exitCode: null, signal: null, exitStatus: 'spawn_error', timedOut: false, stdout: '', stderr: message });
      const hostRoot = req.hostRoot;
      if (!hostRoot || !isAbsolute(hostRoot) || hostRoot === parsePath(hostRoot).root || !existsSync(hostRoot) || !statSync(hostRoot).isDirectory()) {
        fail('Docker backend: the session has no validated host terminal root; nothing was started.');
        return;
      }
      if (!mountSafe(hostRoot)) {
        fail('Docker backend: the host terminal root contains characters that cannot be bind-mounted safely (, " or control).');
        return;
      }
      const cwd = posixPath.normalize(req.cwd);
      if (!(cwd === DOCKER_CONTAINER_WORKSPACE || cwd.startsWith(`${DOCKER_CONTAINER_WORKSPACE}/`)) || !mountSafe(cwd)) {
        fail('Docker backend: cwd must be inside /workspace.');
        return;
      }
      const scan = scanWorkspaceForSandbox(hostRoot, SECRET_SCAN);
      if (scan.secrets.length >= SECRET_SCAN.maxEntries) {
        fail('Docker backend: too many secret files to mask; refusing rather than masking only some.');
        return;
      }
      const git = planWorkspaceGitProtection(hostRoot, scan.gitEntries);
      if (git.refusal) {
        fail(`Docker backend: git metadata cannot be protected (${git.refusal}); nothing was started.`);
        return;
      }
      const work = mkdtempSync(join(tmpdir(), 'aos-docker-'));
      const cleanupWork = () => rmSync(work, { recursive: true, force: true });
      const emptyFile = join(work, 'empty');
      writeFileSync(emptyFile, '', { mode: 0o444 });
      const cidFile = join(work, 'cid');
      const name = containerName(req.sessionId);
      const mounts: string[] = ['--mount', `type=bind,src=${hostRoot},dst=${DOCKER_CONTAINER_WORKSPACE}`];
      /** `/workspace/<rel>` for a host path inside the root, or null (outside / unsafe). */
      const containerPath = (hostPath: string): string | null => {
        const rel = relative(hostRoot, hostPath).split(/[\\/]/).join('/');
        if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return null;
        const dst = posixPath.join(DOCKER_CONTAINER_WORKSPACE, rel);
        return mountSafe(dst) ? dst : null;
      };
      // Git metadata read-only (docker applies mounts parent-first by destination).
      for (const ro of git.readOnly) {
        const dst = containerPath(ro.path);
        if (!dst || !mountSafe(ro.path)) {
          cleanupWork();
          fail(`Docker backend: git path '${ro.path.slice(-64)}' cannot be protected safely; nothing was started.`);
          return;
        }
        mounts.push('--mount', `type=bind,src=${ro.path},dst=${dst},readonly`);
      }
      for (const [i, cfg] of git.redactedConfigs.entries()) {
        const dst = containerPath(cfg.path);
        if (!dst) {
          cleanupWork();
          fail(`Docker backend: git config '${cfg.path.slice(-64)}' cannot be redacted safely; nothing was started.`);
          return;
        }
        const src = join(work, `git-config-${i}`);
        writeFileSync(src, cfg.content, { mode: 0o444 });
        mounts.push('--mount', `type=bind,src=${src},dst=${dst},readonly`);
      }
      for (const sp of scan.secrets) {
        const dst = containerPath(sp.path);
        if (!dst) {
          cleanupWork();
          fail(`Docker backend: secret path '${sp.path.slice(-64)}' cannot be masked safely; nothing was started.`);
          return;
        }
        if (sp.kind === 'dir') mounts.push('--mount', `type=tmpfs,dst=${dst},tmpfs-size=65536`);
        else mounts.push('--mount', `type=bind,src=${emptyFile},dst=${dst},readonly`);
      }
      const forwarded: Record<string, string> = {};
      for (const k of FORWARDED_ENV) if (req.env[k]) forwarded[k] = req.env[k];
      const envArgs: string[] = ['-e', 'HOME=/tmp', '-e', 'TMPDIR=/tmp'];
      if ((req.network?.mode ?? 'isolated') === 'proxy-socket-only') {
        const sock = req.network?.proxySocketPath;
        if (!sock || !existsSync(sock) || !mountSafe(sock)) {
          cleanupWork();
          fail('Docker backend: proxy-socket-only network needs the credential proxy unix socket, which is not available.');
          return;
        }
        mounts.push('--mount', `type=bind,src=${sock},dst=${SANDBOX_PROXY_SOCKET_IN_SANDBOX}`);
        if (req.env.AGENT_OS_SESSION_TOKEN) forwarded.AGENT_OS_SESSION_TOKEN = req.env.AGENT_OS_SESSION_TOKEN;
        envArgs.push('-e', 'AGENT_OS_PROXY_URL=http://localhost', '-e', `AGENT_OS_PROXY_SOCKET=${SANDBOX_PROXY_SOCKET_IN_SANDBOX}`);
      }
      for (const k of Object.keys(forwarded)) envArgs.push('-e', k);
      const runArgs = [
        'run', '--rm', '--init',
        '--name', name,
        '--cidfile', cidFile,
        '--label', `agent-os.controller-session=${req.sessionId}`,
        '--network', 'none',
        '--read-only',
        '--tmpfs', '/tmp:rw,nosuid,nodev,size=67108864',
        '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges',
        '--user', user,
        '--pids-limit', pids,
        '--memory', memory,
        '--memory-swap', memory,
        '--cpus', cpus,
        ...mounts,
        ...envArgs,
        '--workdir', cwd,
        image,
        req.command,
        ...req.args,
      ];
      const sessionSet = running.get(req.sessionId) ?? new Set<string>();
      running.set(req.sessionId, sessionSet);
      sessionSet.add(name);

      let stdout = '';
      let stderr = '';
      let settled = false;
      let interrupted: 'timeout' | 'abort' | null = null;
      const finish = (r: Omit<TerminalExecResult, 'stdout' | 'stderr'>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.signal.removeEventListener('abort', onAbort);
        sessionSet.delete(name);
        if (sessionSet.size === 0) running.delete(req.sessionId);
        cleanupWork();
        resolveExec({ ...r, stdout, stderr });
      };
      const child = spawn(dockerCmd[0], [...dockerCmd.slice(1), ...runArgs], {
        env: cliEnv({
          ...(req.env.PATH ? { PATH: req.env.PATH } : {}),
          ...(req.env.HOME ? { HOME: req.env.HOME } : {}),
          ...(req.env.USERPROFILE ? { USERPROFILE: req.env.USERPROFILE } : {}),
          ...forwarded,
        }),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const interrupt = (why: 'timeout' | 'abort') => {
        if (settled || interrupted) return;
        interrupted = why;
        // Stop the CONTAINER (the CLI exiting alone leaves it running), then the CLI.
        void stopContainer(name).then((gone) => {
          try {
            child.kill('SIGKILL');
          } catch {
            // gone
          }
          if (!gone) stderr += `\n[docker backend] container ${name} could not be confirmed removed.`;
          finish({ exitCode: null, signal: 'SIGKILL', exitStatus: why === 'timeout' ? 'timed_out' : 'aborted', timedOut: why === 'timeout' });
        });
      };
      const onAbort = () => interrupt('abort');
      const timer = setTimeout(() => interrupt('timeout'), req.timeoutMs);
      if (req.signal.aborted) interrupt('abort');
      else req.signal.addEventListener('abort', onAbort, { once: true });
      child.stdout?.on('data', (c: Buffer) => {
        if (stdout.length < MAX_CAPTURE_BYTES) stdout += c.toString('utf8');
      });
      child.stderr?.on('data', (c: Buffer) => {
        if (stderr.length < MAX_CAPTURE_BYTES) stderr += c.toString('utf8');
      });
      child.on('error', (e) => {
        if (interrupted) return;
        stderr = stderr || e.message;
        finish({ exitCode: null, signal: null, exitStatus: 'spawn_error', timedOut: false });
      });
      child.on('close', (code, signal) => {
        if (interrupted) return;
        // 125 = the docker daemon refused to start the container (nothing ran).
        if (code === 125) {
          finish({ exitCode: code, signal: null, exitStatus: 'spawn_error', timedOut: false });
          return;
        }
        finish({ exitCode: code, signal: signal ?? null, exitStatus: signal ? 'signalled' : 'exited', timedOut: false });
      });
    });

  return {
    terminalExecutor,
    hostWorkspaceMount: { containerRoot: DOCKER_CONTAINER_WORKSPACE },
    runsLocalProcess: true,
    // A unix socket cannot be bind-mounted into Docker Desktop from a Windows host.
    supportsProxyScopes: process.platform !== 'win32',
    remoteKill: (sessionId) => stopSession(sessionId),
    remoteTakeover: (sessionId) => stopSession(sessionId),
  };
}
