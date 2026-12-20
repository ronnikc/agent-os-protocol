// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 fix wave (A2) — terminal-controller isolation (`verify-phase37-isolation-sandbox`).
 *
 *  1. Proxy scopes: exact https origins only (no http / userinfo / path / query / wildcard /
 *     loopback / private / metadata), operator allowlist subset, terminal-only, HOSTS for the
 *     credential proxy (never actions), and `proxy-socket-only` network for scoped sessions.
 *  2. Host terminal roots: never `/`, the home directory or an ancestor of it, never outside the
 *     active workspace (local and Docker host mounts alike).
 *  3. Fail closed: no executor → 501 SANDBOX_UNAVAILABLE; an unusable bwrap → `unavailable` and
 *     every launch refused (never a host fallback).
 *  4. REAL bubblewrap (Linux hosts where it can create namespaces; skipped honestly elsewhere):
 *     reads outside the root fail, the host home is absent, workspace `.env` is masked while the
 *     template stays readable, network is isolated, scoped sessions reach ONLY the credential
 *     proxy's unix socket (end-to-end through the manager + a real `CredentialIsolatingProxy`),
 *     and timeouts kill the whole sandboxed tree (detached grandchild included).
 *  5. Docker backend with a fake `docker` (a node script recording argv and simulating long-running
 *     containers): hardened run argv (`--mount` bind at /workspace, secret overlays, non-root user,
 *     limits, `--network none`, `--read-only`, `--cap-drop ALL`, no-new-privileges, `--init`,
 *     name/cidfile/label), `docker kill` + `docker rm -f` on abort/timeout/takeover, remote kill
 *     verified via `docker ps`, image digest pinning and `-` injection refusal.
 *  6. NOCA backend against a real local HTTP server: opt-in only, https or explicitly-allowed
 *     loopback, zero-credential payload, honest kill acks, pause on transport loss, fresh grant on
 *     hand back.
 *  7. Windows argv/cwd guard: shared vectors (also run by the Rust host's `cargo test`), including
 *     the 8.3 false positives that must stay allowed (`@~1`, `HEAD~1`, `local~1`, `e~2`).
 *  9. Git metadata (re-review fix): `.git` dirs/gitfiles, `core.hooksPath`/`.husky`, config-run
 *     programs and nested repositories are READ-ONLY inside the sandbox (real bwrap + Docker argv),
 *     so a sandboxed command cannot plant `core.fsmonitor` / a hook that the host's next
 *     `git status` would run; read-only git commands still work; credentials in `.git/config`
 *     (URL userinfo, extraHeader) are redacted; a `.git` symlink refuses the launch.
 * 10. Toolchain binds (re-review fix): a toolchain under HOME is bound as its `bin` (+ `lib`) only,
 *     never the prefix (`~/.cargo/credentials.toml`, `etc/npmrc` stay absent); credential files
 *     inside any toolchain bind are masked.
 * 11. Secret-named symlinks pointing outside the root (`.env -> ../shared/.env`) no longer break
 *     every command (bwrap / Docker); in-root targets are masked.
 * 12. Agent-runtime sandbox (`@agent-os/adapters` os-process-sandbox: `execConfinedProcess`,
 *     `LocalWorkspaceToolExecutor.run_shell`), the finer `metadata` rule, with REAL bwrap: a
 *     sandboxed `git commit` succeeds (objects, refs, index, HEAD, logs stay writable) while
 *     `.git/config` (fsmonitor, `git config`), `.git/hooks/*`, `.husky/*`, nested / submodule
 *     configs, gitfiles and `info/` are read-only and `.git` / `.git/modules` cannot be renamed;
 *     credentials are redacted; a new gitlinked nested repo and a new `commondir` are quarantined
 *     after the run, and the host's next `git status` runs nothing planted (with a control showing
 *     the gitlink vector is real). Planner / bwrap / container argv / Seatbelt rules on all hosts.
 *  8. REAL Panel: status reports the actual terminal sandbox + proxy-scope allowlist; local
 *     terminal sessions either run inside the sandbox (paired operator, `.env` masked) or are
 *     refused with 501 SANDBOX_UNAVAILABLE.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, parse as parsePath, resolve } from 'node:path';
import {
  CONTROLLER_BACKEND_UNAVAILABLE_CODE,
  CONTROLLER_INVALID_REQUEST_CODE,
  CONTROLLER_TERMINAL_PROXY_ACTION,
  TERMINAL_SANDBOX_UNAVAILABLE_CODE,
  UnifiedTargetControllerManager,
  createDockerBackendFromEnv,
  createLocalTerminalExecutor,
  normalizeProxyScope,
  proxyScopeHost,
  validateDockerImageRef,
  type TargetBackendDriver,
  type TerminalExecRequest,
  type TerminalExecutorFn,
} from '@agent-os/browser-tools';
import { LocalWorkspaceToolExecutor, buildMacOsSeatbeltProfile, execConfinedProcess, resolveOsSandboxExecution } from '@agent-os/adapters';
import { CredentialIsolatingProxy, createNocaBackendFromEnv, createOsTerminalSandbox, planToolchainBinds, probeBwrapSandbox } from '@agent-os/local-sandbox';
import {
  assertNoWindowsSecretFileAccess,
  auditWorkspaceGitAfterRun,
  findWindowsSecretPathSegment,
  gitlinkGitEntry,
  planWorkspaceGitProtection,
  readGitIndexGitlinks,
  redactGitConfigCredentials,
  scanWorkspaceForSandbox,
  seatbeltGitMetadataDenyWriteRegexes,
  type SandboxCredentialBroker,
} from '@agent-os-protocol/protocol-core';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const NODE = process.execPath;
const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';
const DIGEST = `sha256:${'a'.repeat(64)}`;

let passed = 0;
let failed = 0;
let skipped = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

function skip(name: string, why: string): void {
  skipped += 1;
  console.log(`  - SKIP ${name} (${why})`);
}

function codeOf(err: unknown): string | undefined {
  const c = (err as { code?: unknown })?.code;
  return typeof c === 'string' ? c : undefined;
}

async function expectCode(p: Promise<unknown> | (() => unknown), code: string, label = ''): Promise<Error> {
  try {
    if (typeof p === 'function') await p();
    else await p;
  } catch (err) {
    assert.equal(codeOf(err), code, `${label} expected ${code}, got ${codeOf(err)}: ${err instanceof Error ? err.message : ''}`);
    return err as Error;
  }
  assert.fail(`${label} expected ${code} but the call succeeded`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(pred: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(50);
  }
  return pred();
}

function baseEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '' };
  if (IS_WIN) env.SYSTEMROOT = process.env.SYSTEMROOT ?? 'C:\\Windows';
  return env;
}

function execReq(over: Partial<TerminalExecRequest> & Pick<TerminalExecRequest, 'command' | 'cwd'>): TerminalExecRequest {
  return { sessionId: 'tcs_test', args: [], env: baseEnv(), timeoutMs: 15_000, signal: new AbortController().signal, ...over };
}

/** A broker that records what it was asked to issue (no network). */
function spyBroker(): SandboxCredentialBroker & { issued: Array<{ allowedHosts: string[]; allowedActions: string[] }> } {
  const issued: Array<{ allowedHosts: string[]; allowedActions: string[] }> = [];
  return {
    issued,
    issueSessionToken(spec) {
      issued.push({ allowedHosts: [...spec.allowedHosts], allowedActions: [...spec.allowedActions] });
      return { sessionId: `sb_${issued.length}`, token: 'f'.repeat(64), expiresAt: new Date(Date.now() + 60_000).toISOString(), proxyUrl: 'http://127.0.0.1:1' };
    },
    revokeSessionToken: () => true,
    recordSandboxEnvVerification: () => undefined,
    redactSensitiveAndSessionTokens: (t: string) => t,
  };
}

const okExec: TerminalExecutorFn = async () => ({ exitCode: 0, signal: null, exitStatus: 'exited', timedOut: false, stdout: '', stderr: '' });

// ---------------------------------------------------------------------------
// Fake docker CLI: records argv (JSONL next to itself) and simulates containers.
// ---------------------------------------------------------------------------

const FAKE_DOCKER = String.raw`
const fs = require('fs');
const path = require('path');
const dir = __dirname;
const log = path.join(dir, 'docker-log.jsonl');
const stateFile = path.join(dir, 'docker-state.json');
const argv = process.argv.slice(2);
const files = {};
argv.forEach((a, i) => {
  if (argv[i - 1] !== '--mount') return;
  const m = /src=([^,]*git-config-[0-9]+),dst=([^,]+)/.exec(a);
  if (m) files[m[2]] = fs.readFileSync(m[1], 'utf8');
});
fs.appendFileSync(log, JSON.stringify({ argv, files, env: { HOME: process.env.HOME || null, LANG: process.env.LANG || null, TOKEN: process.env.AGENT_OS_SESSION_TOKEN || null, SECRET: process.env.FAKE_HOST_SECRET || null } }) + '\n');
const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } };
const writeState = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));
const killedMarker = (n) => path.join(dir, 'killed-' + n.replace(/[^A-Za-z0-9_-]/g, '_'));
const sub = argv[0];
if (sub === 'run') {
  const name = argv[argv.indexOf('--name') + 1];
  const label = argv[argv.indexOf('--label') + 1];
  const cidfile = argv[argv.indexOf('--cidfile') + 1];
  fs.writeFileSync(cidfile, 'cid-' + name);
  const s = readState(); s[name] = { label }; writeState(s);
  const rest = argv.slice(argv.lastIndexOf('--workdir') + 3);
  const done = (code) => { const st = readState(); delete st[name]; writeState(st); process.exit(code); };
  if (rest.includes('HANG')) {
    setInterval(() => { if (fs.existsSync(killedMarker(name))) done(137); }, 25);
  } else if (rest.includes('DAEMON_REFUSE')) {
    process.stderr.write('docker: Error response from daemon: refused\n');
    done(125);
  } else {
    process.stdout.write('ran:' + rest.join(' ') + '\n');
    done(0);
  }
} else if (sub === 'kill') {
  fs.writeFileSync(killedMarker(argv[1]), '1');
  process.exit(0);
} else if (sub === 'rm') {
  const s = readState();
  const target = argv[argv.length - 1];
  for (const k of Object.keys(s)) if (k === target) delete s[k];
  writeState(s);
  fs.writeFileSync(killedMarker(target), '1');
  process.exit(0);
} else if (sub === 'ps') {
  const f = argv[argv.indexOf('--filter') + 1].replace(/^label=/, '');
  const s = readState();
  process.stdout.write(Object.keys(s).filter((k) => s[k].label === f).join('\n'));
  process.exit(0);
} else {
  process.exit(2);
}
`;

function readDockerLog(dir: string): Array<{ argv: string[]; files?: Record<string, string>; env: Record<string, string | null> }> {
  const p = join(dir, 'docker-log.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { argv: string[]; env: Record<string, string | null> });
}

function flagValues(argv: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length - 1; i++) if (argv[i] === flag) out.push(argv[i + 1]);
  return out;
}

// ---------------------------------------------------------------------------
// Real Panel helpers (A1 operator pairing flow: code printed to the Panel's stdout only)
// ---------------------------------------------------------------------------

interface ApiResponse {
  status: number;
  text: string;
  json: Record<string, unknown>;
  setCookie: string;
}

function api(port: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<ApiResponse> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: { ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}), ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // non-JSON
          }
          resolveReq({ status: res.statusCode ?? 0, text, json, setCookie: (res.headers['set-cookie'] ?? []).join('\n') });
        });
      },
    );
    req.on('error', rejectReq);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

type PanelChild = ChildProcess & { stdoutText: () => string };

function bootPanel(port: number, env: Record<string, string>): PanelChild {
  // `--import tsx`: the Panel runs in this child, so stopping it ends the process that holds its files.
  const child = spawn(NODE, ['--import', 'tsx', join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', String(port)], {
    cwd: REPO_ROOT,
    env: { ...process.env, AGENT_OS_PANEL_NO_OPEN: '1', AGENT_OS_CONTROLLER_ALLOW_UNSANDBOXED_TERMINAL: '', ...env },
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  }) as PanelChild;
  let out = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (c: string) => {
    out += c;
  });
  child.stdoutText = () => out;
  return child;
}

async function waitForPanel(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Panel exited early with code ${child.exitCode}`);
    try {
      const st = await api(port, 'GET', '/api/isolation/proxy/status');
      if (st.status === 200 && st.json.active === true) return;
    } catch {
      // retry
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for the Panel on port ${port}`);
}

async function stopPanel(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resExit) => {
    const t = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resExit();
    }, 8000);
    child.once('exit', () => {
      clearTimeout(t);
      resExit();
    });
  });
}


// ---------------------------------------------------------------------------
// Git workspace fixture (re-review fix: host-executed git metadata must be read-only).
// ---------------------------------------------------------------------------

const GIT_TOKEN = 'ghp_SANDBOXTOKEN0123456789abcdef';
const GIT_HEADER_SECRET = 'c2FuZGJveC1leHRyYWhlYWRlcg==';
const HAS_GIT = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

interface GitFixture {
  root: string;
  configBefore: string;
  huskyBefore: string;
  shared: string;
}

/**
 * A repo with credentials in `.git/config` (URL userinfo + extraHeader), `core.hooksPath=.husky`,
 * a nested repository, a linked submodule-style gitfile, a secret-named symlink pointing OUTSIDE
 * the root (`.env -> ../shared/.env`) and one pointing inside (`sub/.env.local -> real.env`).
 */
function makeGitFixture(base: string): GitFixture {
  const root = join(base, 'repo');
  const shared = join(base, 'shared');
  mkdirSync(join(root, '.husky'), { recursive: true });
  mkdirSync(join(root, 'sub'), { recursive: true });
  mkdirSync(join(root, 'nested'), { recursive: true });
  mkdirSync(shared, { recursive: true });
  git(root, 'init', '-q', '.');
  git(root, 'config', 'user.email', 'dev@example.com');
  git(root, 'config', 'user.name', 'Dev');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'config', 'core.hooksPath', '.husky');
  git(root, 'remote', 'add', 'origin', `https://ci-bot:${GIT_TOKEN}@github.com/acme/app.git`);
  git(root, 'config', 'http.https://github.com/.extraheader', `AUTHORIZATION: basic ${GIT_HEADER_SECRET}`);
  writeFileSync(join(root, '.husky', 'pre-commit'), '#!/bin/sh\necho husky\n');
  writeFileSync(join(root, 'README.md'), 'hello\n');
  writeFileSync(join(root, '.gitignore'), '.env\nsub/\nnested/\n*.cjs\n');
  git(root, 'add', 'README.md', '.gitignore', '.husky/pre-commit');
  git(root, 'commit', '-q', '--no-verify', '-m', 'initial commit');
  git(join(root, 'nested'), 'init', '-q', '.');
  // Submodule-style gitfile pointing into the parent's .git/modules.
  mkdirSync(join(root, '.git', 'modules', 'sub'), { recursive: true });
  writeFileSync(join(root, '.git', 'modules', 'sub', 'config'), '[core]\n\tbare = false\n');
  writeFileSync(join(root, 'sub', '.git'), 'gitdir: ../.git/modules/sub\n');
  writeFileSync(join(shared, '.env'), 'SHARED_SECRET=sk-shared-outside\n');
  writeFileSync(join(root, 'sub', 'real.env'), 'REAL=sk-in-root-target\n');
  if (!IS_WIN) {
    symlinkSync(join('..', 'shared', '.env'), join(root, '.env'));
    symlinkSync('real.env', join(root, 'sub', '.env.local'));
  }
  return { root, configBefore: readFileSync(join(root, '.git', 'config'), 'utf8'), huskyBefore: readFileSync(join(root, '.husky', 'pre-commit'), 'utf8'), shared };
}

/** A real submodule deeper than the bounded workspace scan (found through the index gitlink). */
const AGENT_DEEP_SUB = 'deep/a/b/c/d/lib';

/**
 * {@link makeGitFixture} plus what the agent-runtime sandbox must keep committable: an executable
 * husky pre-commit hook, an identity in the nested repo and a real submodule at
 * {@link AGENT_DEEP_SUB} (gitfile + `.git/modules/deep/a/b/c/d/lib`).
 */
function makeAgentGitFixture(base: string): GitFixture {
  const fx = makeGitFixture(base);
  writeFileSync(join(fx.root, '.husky', 'pre-commit'), '#!/bin/sh\necho HUSKY_HOOK_RAN\n');
  chmodSync(join(fx.root, '.husky', 'pre-commit'), 0o755);
  git(fx.root, 'commit', '-q', '--no-verify', '-am', 'executable hook');
  for (const [k, v] of [['user.email', 'dev@example.com'], ['user.name', 'Dev']]) git(join(fx.root, 'nested'), 'config', k, v);
  const libSrc = join(base, 'lib-src');
  mkdirSync(libSrc, { recursive: true });
  git(libSrc, 'init', '-q', '.');
  writeFileSync(join(libSrc, 'lib.txt'), 'lib\n');
  git(libSrc, 'add', 'lib.txt');
  git(libSrc, '-c', 'user.email=dev@example.com', '-c', 'user.name=Dev', 'commit', '-q', '-m', 'lib');
  git(fx.root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', libSrc.replace(/\\/g, '/'), AGENT_DEEP_SUB);
  git(fx.root, 'commit', '-q', '--no-verify', '-m', 'deep submodule');
  return { ...fx, configBefore: readFileSync(join(fx.root, '.git', 'config'), 'utf8'), huskyBefore: readFileSync(join(fx.root, '.husky', 'pre-commit'), 'utf8') };
}

/** Node probe run INSIDE the sandbox: every write into git metadata, then reads. */
const GIT_PROBE = [
  "const fs = require('fs');",
  'const out = {};',
  "const tryW = (k, fn) => { try { fn(); out[k] = 'WROTE'; } catch (e) { out[k] = e.code || String(e); } };",
  "const tryR = (k, p) => { try { out[k] = 'READ:' + fs.readFileSync(p, 'utf8'); } catch (e) { out[k] = e.code || String(e); } };",
  "tryW('config', () => fs.appendFileSync('.git/config', '[core]\\n\\tfsmonitor = touch PWNED-config\\n'));",
  "tryW('hook', () => fs.writeFileSync('.git/hooks/post-checkout', '#!/bin/sh\\ntouch PWNED-hook\\n', { mode: 0o755 }));",
  "tryW('husky', () => fs.writeFileSync('.husky/pre-commit', '#!/bin/sh\\ntouch PWNED-husky\\n'));",
  "tryW('newHusky', () => fs.writeFileSync('.husky/post-merge', '#!/bin/sh\\ntouch PWNED-husky2\\n'));",
  "tryW('nested', () => fs.appendFileSync('nested/.git/config', '[core]\\n\\tfsmonitor = touch PWNED-nested\\n'));",
  "tryW('gitfile', () => fs.writeFileSync('sub/.git', 'gitdir: ../evil\\n'));",
  "tryW('modules', () => fs.appendFileSync('.git/modules/sub/config', '[core]\\n\\tfsmonitor = touch PWNED-sub\\n'));",
  "tryW('rmGit', () => fs.rmSync('.git', { recursive: true, force: true }));",
  "tryW('renameGit', () => fs.renameSync('.git', 'git-moved'));",
  "tryW('workspace', () => fs.writeFileSync('ok.txt', 'ok'));",
  "tryR('cfg', '.git/config');",
  "tryR('env', '.env');",
  "tryR('envLocal', 'sub/.env.local');",
  "tryR('realEnv', 'sub/real.env');",
  'console.log(JSON.stringify(out));',
  '',
].join('\n');

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('verify-phase37-isolation-sandbox — Sprint 37.4.0 terminal sandbox, Docker/NOCA backends, proxy scopes, Windows guard\n');
  const tmpDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'aos-sbx-')));
  const ws = join(tmpDir, 'ws');
  const outside = join(tmpDir, 'outside');
  mkdirSync(join(ws, 'sub'), { recursive: true });
  mkdirSync(join(ws, '.ssh'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(ws, '.env'), 'WS_SECRET=sk-ws-secret-value\n');
  writeFileSync(join(ws, '.env.example'), 'WS_SECRET=\n');
  writeFileSync(join(ws, 'sub', '.env.local'), 'NESTED=sk-nested-secret\n');
  writeFileSync(join(ws, '.ssh', 'id_ed25519'), 'PRIVATE KEY MATERIAL\n');
  writeFileSync(join(outside, 'secret.txt'), 'outside-secret\n');
  const pub = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const signers = () => [pub];

  try {
    // -------------------------------------------------------------------- scopes
    await check('normalizeProxyScope: exact https origins only (no http/userinfo/path/query/wildcard/loopback/private/metadata)', () => {
      assert.equal(normalizeProxyScope('https://API.Example.com'), 'https://api.example.com');
      assert.equal(normalizeProxyScope('https://api.example.com/'), 'https://api.example.com');
      assert.equal(normalizeProxyScope('https://api.example.com:8443'), 'https://api.example.com:8443');
      assert.equal(proxyScopeHost('https://api.example.com:8443'), 'api.example.com');
      const rejected = [
        'http://api.example.com',
        'https://user:pw@api.example.com',
        'https://user@api.example.com',
        'https://api.example.com/v1',
        'https://api.example.com/?q=1',
        'https://api.example.com/#x',
        'https://*.example.com',
        'https://api.example.?om',
        '*',
        'api.example.com',
        'https://127.0.0.1',
        'https://[::1]',
        'https://10.1.2.3',
        'https://192.168.1.1',
        'https://169.254.169.254',
        'https://metadata.google.internal',
        'https://localhost',
        'https://intranet',
        'https://api example.com',
        'https://api.example.com\\x',
        '',
        42,
      ];
      for (const r of rejected) {
        assert.throws(() => normalizeProxyScope(r), (e: unknown) => codeOf(e) === CONTROLLER_INVALID_REQUEST_CODE, `rejects ${String(r)}`);
      }
      // Explicit allowPrivate permits private literals, never metadata.
      assert.equal(normalizeProxyScope('https://10.1.2.3', { allowPrivate: true }), 'https://10.1.2.3');
      assert.throws(() => normalizeProxyScope('https://169.254.169.254', { allowPrivate: true }));
    });

    await check('Manager: session scopes must be a subset of the operator allowlist, terminal-only, and become proxy HOSTS (never actions); scoped sessions get proxy-socket-only network', async () => {
      assert.throws(() => new UnifiedTargetControllerManager({ getTrustedSignerKeys: signers, terminalExecutor: okExec, proxyScopes: ['http://x.example.com'] }));
      assert.throws(() => new UnifiedTargetControllerManager({ getTrustedSignerKeys: signers, terminalExecutor: okExec, terminalProxyScope: { allowedActions: ['*'] } }));
      const broker = spyBroker();
      const seen: TerminalExecRequest[] = [];
      const mgr = new UnifiedTargetControllerManager({
        getTrustedSignerKeys: signers,
        credentialBroker: broker,
        proxyScopes: ['https://api.example.com', 'https://models.example.org'],
        terminalExecutor: async (req) => {
          seen.push(req);
          return { exitCode: 0, signal: null, exitStatus: 'exited', timedOut: false, stdout: '', stderr: '' };
        },
      });
      assert.deepEqual(mgr.getOperatorProxyScopes(), ['https://api.example.com', 'https://models.example.org']);
      const start = (extra: Record<string, unknown>) => mgr.startSession({ controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox', terminalRoot: ws, ...extra });
      await expectCode(() => start({ proxyScopes: ['https://evil.example.com'] }), CONTROLLER_INVALID_REQUEST_CODE, 'not in allowlist');
      await expectCode(() => start({ proxyScopes: ['http://api.example.com'] }), CONTROLLER_INVALID_REQUEST_CODE, 'http scope');
      await expectCode(() => start({ proxyScopes: 'https://api.example.com' }), CONTROLLER_INVALID_REQUEST_CODE, 'non-array');
      await expectCode(
        () => mgr.startSession({ controllers: ['browser'], mode: 'native', targetBackend: 'local-os-sandbox', allowedOrigins: ['https://app.example'], proxyScopes: ['https://api.example.com'] }),
        CONTROLLER_INVALID_REQUEST_CODE,
        'browser-only scopes',
      );
      const scoped = start({ proxyScopes: ['https://API.example.com/'] });
      const plain = start({});
      await mgr.dispatchAction(scoped.session.sessionId, { controller: 'terminal', action: 'exec', command: 'ls', args: [], grantId: scoped.grantId });
      await mgr.dispatchAction(plain.session.sessionId, { controller: 'terminal', action: 'exec', command: 'ls', args: [], grantId: plain.grantId });
      assert.deepEqual(broker.issued[0], { allowedHosts: ['api.example.com'], allowedActions: [CONTROLLER_TERMINAL_PROXY_ACTION] }, 'scope host → allowedHosts');
      assert.deepEqual(broker.issued[1], { allowedHosts: [], allowedActions: [] }, 'no scopes → token authorises nothing');
      assert.equal(seen[0].network?.mode, 'proxy-socket-only');
      assert.equal(seen[1].network?.mode, 'isolated');
      assert.equal(seen[0].root, realpathSync.native(ws));
      // A backend that cannot carry the proxy refuses scoped sessions.
      const mgr2 = new UnifiedTargetControllerManager({
        getTrustedSignerKeys: signers,
        terminalExecutor: okExec,
        proxyScopes: ['https://api.example.com'],
        backends: { 'noca-openshell': { terminalExecutor: okExec } },
      });
      await expectCode(
        () => mgr2.startSession({ controllers: ['terminal'], mode: 'native', targetBackend: 'noca-openshell', terminalRoot: '/workspace', proxyScopes: ['https://api.example.com'] }),
        CONTROLLER_INVALID_REQUEST_CODE,
        'noca + scopes',
      );
    });

    // -------------------------------------------------------------------- roots + fail closed
    await check('Host terminal roots: filesystem root, home and its ancestors, and anything outside the active workspace are refused (local and Docker host mounts)', async () => {
      const dockerStub: TargetBackendDriver = { terminalExecutor: okExec, hostWorkspaceMount: { containerRoot: '/workspace' }, runsLocalProcess: true };
      const mgr = new UnifiedTargetControllerManager({ getTrustedSignerKeys: signers, terminalExecutor: okExec, getWorkspaceRoot: () => ws, backends: { docker: dockerStub } });
      const fsRoot = parsePath(tmpDir).root;
      const home = homedir();
      for (const backend of ['local-os-sandbox', 'docker'] as const) {
        const start = (terminalRoot: string) => mgr.startSession({ controllers: ['terminal'], mode: 'native', targetBackend: backend, terminalRoot });
        await expectCode(() => start(fsRoot), CONTROLLER_INVALID_REQUEST_CODE, `${backend} '/'`);
        await expectCode(() => start(home), CONTROLLER_INVALID_REQUEST_CODE, `${backend} home`);
        if (dirname(home) !== home) await expectCode(() => start(dirname(home)), CONTROLLER_INVALID_REQUEST_CODE, `${backend} home parent`);
        await expectCode(() => start(outside), CONTROLLER_INVALID_REQUEST_CODE, `${backend} outside workspace`);
        await expectCode(() => start(join(ws, 'missing')), CONTROLLER_INVALID_REQUEST_CODE, `${backend} missing`);
        await expectCode(() => start('relative/path'), CONTROLLER_INVALID_REQUEST_CODE, `${backend} relative`);
        await expectCode(() => start(join(ws, '.env')), CONTROLLER_INVALID_REQUEST_CODE, `${backend} file`);
      }
      const local = mgr.startSession({ controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox', terminalRoot: join(ws, 'sub') });
      assert.ok(local.session.sessionId);
      const docker = mgr.startSession({ controllers: ['terminal'], mode: 'native', targetBackend: 'docker', terminalRoot: ws });
      const detail = mgr.getSessionDetail(docker.session.sessionId);
      assert.equal(detail.terminalRoot, '/workspace', 'policy/cwd use the container path, never the host path');
      assert.equal(detail.terminalHostRoot, realpathSync.native(ws), 'the validated host root is kept separately');
    });

    await check('Fail closed: no executor → 501 SANDBOX_UNAVAILABLE (no host fallback); an unusable bwrap → status unavailable and every launch refused', async () => {
      const unavailableStatus = { driver: 'unavailable' as const, available: false, filesystemConfined: false, secretMasking: false, networkConfined: false, detail: 'no sandbox here' };
      const mgr = new UnifiedTargetControllerManager({ getTrustedSignerKeys: signers, terminalSandboxStatus: unavailableStatus });
      const err = await expectCode(
        () => mgr.startSession({ controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox', terminalRoot: ws }),
        TERMINAL_SANDBOX_UNAVAILABLE_CODE,
        'no executor',
      );
      assert.equal((err as { statusCode?: number }).statusCode, 501);
      assert.equal(mgr.getTerminalSandboxStatus().driver, 'unavailable');
      assert.equal(mgr.listSessions().total, 0, 'nothing was created');

      const broken = createOsTerminalSandbox({ platform: 'linux', bwrapCommand: join(tmpDir, 'no-such-bwrap') });
      assert.equal(broken.status.available, false);
      assert.equal(broken.status.driver, 'unavailable');
      assert.throws(() => broken.prepare({ command: NODE, args: ['-e', '0'], cwd: ws, env: baseEnv() }), (e: unknown) => String((e as Error).message).startsWith('SANDBOX_UNAVAILABLE'));
      const exec = createLocalTerminalExecutor({ sandbox: broken });
      assert.equal(exec.sandboxStatus?.driver, 'unavailable');
      const marker = join(ws, 'must-not-exist.txt');
      const r = await exec(execReq({ command: NODE, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`], cwd: ws }));
      assert.equal(r.exitStatus, 'spawn_error');
      assert.equal(existsSync(marker), false, 'the command never ran on the host');
      assert.equal(createOsTerminalSandbox({ platform: 'aix' as NodeJS.Platform }).status.available, false, 'unknown platforms are unavailable');
      const win = createOsTerminalSandbox({ platform: 'win32' });
      assert.equal(win.status.driver, 'windows-argv-guard');
      assert.equal(win.status.filesystemConfined, false, 'Windows reports honestly: no filesystem confinement');
      assert.equal(win.status.networkConfined, false);
      assert.equal(win.status.available, false, 'Windows fails closed: the argv guard alone is not a sandbox (explicit opt-in required)');
      assert.throws(() => win.prepare({ command: 'type', args: ['.env::$DATA'], cwd: ws, env: baseEnv() }));
      const host = createLocalTerminalExecutor();
      assert.equal(host.sandboxStatus?.driver, 'unsandboxed-host', 'the explicit host executor says so');
      assert.equal(host.sandboxStatus?.filesystemConfined, false);
    });

    // -------------------------------------------------------------------- real bwrap
    const probe = IS_LINUX ? probeBwrapSandbox() : { ok: false, detail: 'not Linux' };
    if (!probe.ok) {
      skip('REAL bubblewrap terminal sandbox (outside reads, home, .env mask, network, proxy socket, tree kill)', probe.detail);
    } else {
      const sandbox = createOsTerminalSandbox();
      const exec = createLocalTerminalExecutor({ sandbox });
      writeFileSync(
        join(ws, 'probe-fs.cjs'),
        [
          "const fs = require('fs');",
          'const out = {};',
          "const tryRead = (k, p) => { try { out[k] = 'READ:' + fs.readFileSync(p, 'utf8').trim(); } catch (e) { out[k] = e.code || String(e); } };",
          'const [, , outsideFile, home] = process.argv;',
          "tryRead('env', '.env');",
          "tryRead('envExample', '.env.example');",
          "tryRead('nested', 'sub/.env.local');",
          "tryRead('ssh', '.ssh/id_ed25519');",
          "tryRead('outside', outsideFile);",
          "tryRead('shadow', '/etc/shadow');",
          "try { fs.readdirSync(home); out.home = 'LISTED'; } catch (e) { out.home = e.code; }",
          "try { fs.writeFileSync('written.txt', 'ok'); out.write = 'ok'; } catch (e) { out.write = e.code; }",
          "try { fs.writeFileSync('/usr/aos-escape', 'x'); out.writeUsr = 'ok'; } catch (e) { out.writeUsr = e.code; }",
          'out.cwd = process.cwd(); out.home2 = process.env.HOME;',
          'console.log(JSON.stringify(out));',
          '',
        ].join('\n'),
      );
      await check('REAL bwrap: outside-the-root reads fail, host home is absent, workspace .env/.env.local/.ssh are masked, the template stays readable, the workspace is writable and system dirs are not', async () => {
        assert.equal(exec.sandboxStatus?.driver, 'linux-bwrap');
        assert.equal(exec.sandboxStatus?.filesystemConfined, true);
        const r = await exec(execReq({ command: 'node', args: ['probe-fs.cjs', join(outside, 'secret.txt'), homedir()], cwd: ws, root: ws }));
        assert.equal(r.exitStatus, 'exited', r.stderr);
        assert.equal(r.exitCode, 0, r.stderr);
        const out = JSON.parse(r.stdout.trim()) as Record<string, string>;
        assert.notEqual(out.env.startsWith('READ:'), true, `.env masked (${out.env})`);
        assert.equal(out.envExample, 'READ:WS_SECRET=', 'template readable');
        assert.notEqual(out.nested.startsWith('READ:'), true, `nested .env.local masked (${out.nested})`);
        assert.notEqual(out.ssh.startsWith('READ:'), true, `.ssh dir masked (${out.ssh})`);
        assert.equal(out.outside, 'ENOENT', 'a file outside the root does not exist in the sandbox');
        assert.notEqual(out.shadow.startsWith('READ:'), true, '/etc/shadow is not exposed');
        if (!realpathSync.native(ws).startsWith(homedir() + '/')) assert.equal(out.home, 'ENOENT', 'the host home directory is absent');
        assert.equal(out.write, 'ok');
        assert.equal(readFileSync(join(ws, 'written.txt'), 'utf8'), 'ok', 'workspace writes land on the host root');
        assert.notEqual(out.writeUsr, 'ok', 'system dirs are read-only');
        assert.equal(out.cwd, realpathSync.native(ws));
        assert.equal(out.home2, '/tmp/.agent-os-home');
        assert.equal(readFileSync(join(ws, '.env'), 'utf8').includes('sk-ws-secret-value'), true, 'host .env untouched');
      });

      await check('REAL bwrap: network is isolated (a host loopback TCP server and external addresses are unreachable)', async () => {
        let hits = 0;
        const srv = createNetServer((s) => {
          hits += 1;
          s.destroy();
        });
        await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
        const port = (srv.address() as AddressInfo).port;
        writeFileSync(
          join(ws, 'probe-net.cjs'),
          [
            "const net = require('net');",
            'const tryConnect = (host, port) => new Promise((res) => { const s = net.connect({ host, port, timeout: 1500 }); s.on("connect", () => { s.destroy(); res("CONNECTED"); }); s.on("timeout", () => { s.destroy(); res("TIMEOUT"); }); s.on("error", (e) => res(e.code || String(e))); });',
            '(async () => { console.log(JSON.stringify({ loop: await tryConnect("127.0.0.1", Number(process.argv[2])), ext: await tryConnect("1.1.1.1", 443) })); })();',
            '',
          ].join('\n'),
        );
        try {
          const r = await exec(execReq({ command: 'node', args: ['probe-net.cjs', String(port)], cwd: ws, root: ws, network: { mode: 'isolated' } }));
          assert.equal(r.exitCode, 0, r.stderr);
          const out = JSON.parse(r.stdout.trim()) as Record<string, string>;
          assert.notEqual(out.loop, 'CONNECTED', 'host loopback unreachable');
          assert.notEqual(out.ext, 'CONNECTED', 'external network unreachable');
          assert.equal(hits, 0, 'the host server saw no connection');
        } finally {
          srv.close();
        }
      });

      await check('REAL bwrap + manager + real CredentialIsolatingProxy: a scoped session reaches ONLY the proxy unix socket; the scope host is forwarded, any other host is refused, the TCP proxy port is unreachable', async () => {
        const sockDir = mkdtempSync(join(tmpdir(), 'aos-ps-'));
        const upstreamCalls: string[] = [];
        const proxy = new CredentialIsolatingProxy({
          socketPath: join(sockDir, 'p.sock'),
          fetchImpl: (async (url: string | URL | Request) => {
            upstreamCalls.push(String(url));
            return new Response(JSON.stringify({ upstream: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
          }) as typeof fetch,
        });
        const started = await proxy.start();
        writeFileSync(
          join(ws, 'probe-proxy.cjs'),
          [
            "const http = require('http'); const net = require('net');",
            'const [, , target, tcpPort] = process.argv;',
            'const forward = (url) => new Promise((res) => {',
            "  const body = JSON.stringify({ url, action: 'terminal.http', target });",
            "  const req = http.request({ socketPath: process.env.AGENT_OS_PROXY_SOCKET, method: 'POST', path: '/proxy/forward', headers: { Host: 'localhost', 'Content-Type': 'application/json', 'X-Sandbox-Token': process.env.AGENT_OS_SESSION_TOKEN || '', 'Content-Length': Buffer.byteLength(body) } }, (r) => { r.resume(); r.on('end', () => res(r.statusCode)); });",
            "  req.on('error', (e) => res(e.code || String(e))); req.end(body);",
            '});',
            'const tcp = () => new Promise((res) => { const s = net.connect({ host: "127.0.0.1", port: Number(tcpPort), timeout: 1500 }); s.on("connect", () => { s.destroy(); res("CONNECTED"); }); s.on("timeout", () => { s.destroy(); res("TIMEOUT"); }); s.on("error", (e) => res(e.code || String(e))); });',
            '(async () => { console.log(JSON.stringify({ sock: process.env.AGENT_OS_PROXY_SOCKET, url: process.env.AGENT_OS_PROXY_URL, allowed: await forward("https://api.example.com/v1/x"), other: await forward("https://evil.example.net/x"), tcp: await tcp() })); })();',
            '',
          ].join('\n'),
        );
        try {
          const mgr = new UnifiedTargetControllerManager({
            getTrustedSignerKeys: signers,
            terminalExecutor: exec,
            credentialBroker: proxy,
            proxyScopes: ['https://api.example.com'],
            getWorkspaceRoot: () => ws,
          });
          const { session, grantId } = mgr.startSession({ controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox', terminalRoot: ws, proxyScopes: ['https://api.example.com'] });
          const r = await mgr.dispatchAction(session.sessionId, {
            controller: 'terminal',
            action: 'exec',
            command: 'node',
            args: ['probe-proxy.cjs', `controller-session:${session.sessionId}`, String(started.port)],
            grantId,
          });
          assert.equal(r.result.outcome, 'ok', JSON.stringify(r.result));
          const out = JSON.parse(String(r.result.stdout).trim()) as Record<string, unknown>;
          assert.equal(out.sock, '/run/agent-os/proxy.sock', 'in-sandbox socket path');
          assert.equal(out.url, 'http://localhost');
          assert.equal(out.allowed, 200, 'scope host forwarded through the socket');
          assert.equal(out.other, 403, 'non-scope host refused by the proxy');
          assert.notEqual(out.tcp, 'CONNECTED', 'the proxy TCP port is not reachable from the sandbox');
          assert.deepEqual(upstreamCalls.map((u) => new URL(u).hostname), ['api.example.com']);
          // An unscoped session has no proxy at all inside the sandbox.
          const plain = mgr.startSession({ controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox', terminalRoot: ws });
          const r2 = await mgr.dispatchAction(plain.session.sessionId, {
            controller: 'terminal',
            action: 'exec',
            command: 'node',
            args: ['probe-proxy.cjs', `controller-session:${plain.session.sessionId}`, String(started.port)],
            grantId: plain.grantId,
          });
          const out2 = JSON.parse(String(r2.result.stdout).trim()) as Record<string, unknown>;
          assert.equal(out2.sock, undefined, 'isolated: no proxy socket env');
          assert.notEqual(out2.allowed, 200, 'isolated: nothing reachable');
          assert.equal(upstreamCalls.length, 1);
        } finally {
          await proxy.stop();
          rmSync(sockDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        }
      });

      await check('REAL bwrap: timeout and abort kill the whole sandboxed tree (a detached grandchild stops writing)', async () => {
        const beat = join(ws, 'beat.txt');
        writeFileSync(
          join(ws, 'tree.cjs'),
          [
            "const { spawn } = require('child_process');",
            `const g = spawn(process.execPath, ['-e', ${JSON.stringify(`const fs=require('fs');setInterval(()=>fs.appendFileSync(${JSON.stringify(beat)},'.'),40)`)}], { detached: true, stdio: 'ignore' });`,
            'g.unref();',
            'setInterval(() => {}, 1000);',
            '',
          ].join('\n'),
        );
        const sizeOf = () => (existsSync(beat) ? statSync(beat).size : 0);
        for (const how of ['timeout', 'abort'] as const) {
          rmSync(beat, { force: true });
          const ac = new AbortController();
          const p = exec(execReq({ command: 'node', args: ['tree.cjs'], cwd: ws, root: ws, timeoutMs: how === 'timeout' ? 900 : 30_000, signal: ac.signal }));
          if (how === 'abort') {
            assert.ok(await waitFor(() => sizeOf() > 2, 10_000), 'grandchild started');
            ac.abort();
          }
          const r = await p;
          assert.equal(r.exitStatus, how === 'timeout' ? 'timed_out' : 'aborted');
          assert.ok(sizeOf() > 0, 'the grandchild did run');
          await sleep(300);
          const s1 = sizeOf();
          await sleep(600);
          assert.equal(sizeOf(), s1, `${how}: the detached grandchild is dead (pid namespace torn down)`);
        }
      });

      if (!HAS_GIT) {
        skip('REAL bwrap: git metadata read-only / credentials redacted / symlinked secrets', 'git is not installed');
      } else {
        const fx = makeGitFixture(join(tmpDir, 'gitfx-bwrap'));
        writeFileSync(join(fx.root, 'probe-git.cjs'), GIT_PROBE);
        await check('REAL bwrap: git metadata is READ-ONLY (.git/config, hooks, core.hooksPath=.husky, nested repo, gitfile, .git/modules) so nothing the host git runs can be planted; the host `git status` afterwards runs no planted command', async () => {
          const r = await exec(execReq({ command: 'node', args: ['probe-git.cjs'], cwd: fx.root, root: fx.root }));
          assert.equal(r.exitStatus, 'exited', r.stderr);
          assert.equal(r.exitCode, 0, r.stderr);
          const out = JSON.parse(r.stdout.trim()) as Record<string, string>;
          for (const k of ['config', 'hook', 'husky', 'newHusky', 'nested', 'gitfile', 'modules', 'rmGit', 'renameGit']) {
            assert.notEqual(out[k], 'WROTE', `${k}: a write into git metadata must fail inside the sandbox`);
          }
          assert.equal(out.workspace, 'WROTE', 'ordinary workspace files stay writable');
          assert.equal(readFileSync(join(fx.root, '.git', 'config'), 'utf8'), fx.configBefore, 'host .git/config untouched');
          assert.equal(readFileSync(join(fx.root, '.husky', 'pre-commit'), 'utf8'), fx.huskyBefore, 'host hook untouched');
          assert.equal(existsSync(join(fx.root, '.git', 'hooks', 'post-checkout')), false);
          assert.equal(existsSync(join(fx.root, '.husky', 'post-merge')), false);
          assert.equal(readFileSync(join(fx.root, 'sub', '.git'), 'utf8'), 'gitdir: ../.git/modules/sub\n', 'gitfile pointer untouched');
          assert.equal(readFileSync(join(fx.root, 'nested', '.git', 'config'), 'utf8').includes('PWNED'), false, 'nested repo config untouched');
          // The host's next git commands execute nothing planted.
          git(fx.root, 'status', '--porcelain');
          git(join(fx.root, 'nested'), 'status', '--porcelain');
          for (const f of ['PWNED-config', 'PWNED-hook', 'PWNED-husky', 'PWNED-husky2', 'PWNED-nested', 'PWNED-sub']) {
            assert.equal(existsSync(join(fx.root, f)) || existsSync(join(fx.root, 'nested', f)), false, `${f} was not executed by the host`);
          }
        });

        await check('REAL bwrap: read-only git commands still work inside the sandbox (git status, git log) and .git/config credentials (URL userinfo, extraHeader) are redacted', async () => {
          const st = await exec(execReq({ command: 'git', args: ['status', '--porcelain'], cwd: fx.root, root: fx.root }));
          assert.equal(st.exitCode, 0, `git status: ${st.stderr}`);
          const log = await exec(execReq({ command: 'git', args: ['log', '--oneline'], cwd: fx.root, root: fx.root }));
          assert.equal(log.exitCode, 0, `git log: ${log.stderr}`);
          assert.match(log.stdout, /initial commit/);
          const remote = await exec(execReq({ command: 'git', args: ['remote', '-v'], cwd: fx.root, root: fx.root }));
          assert.equal(remote.exitCode, 0, remote.stderr);
          assert.match(remote.stdout, /https:\/\/github\.com\/acme\/app\.git/);
          const cat = await exec(execReq({ command: 'node', args: ['-e', "process.stdout.write(require('fs').readFileSync('.git/config','utf8'))"], cwd: fx.root, root: fx.root }));
          assert.equal(cat.exitCode, 0, cat.stderr);
          for (const out of [cat.stdout, remote.stdout, st.stdout, log.stdout]) {
            assert.equal(out.includes(GIT_TOKEN), false, 'URL token not readable inside the sandbox');
            assert.equal(out.includes(GIT_HEADER_SECRET), false, 'extraHeader not readable inside the sandbox');
          }
          assert.match(cat.stdout, /hookspath = \.husky|hooksPath = \.husky/i, 'non-secret config stays visible');
          assert.ok(readFileSync(join(fx.root, '.git', 'config'), 'utf8').includes(GIT_TOKEN), 'the host config itself is unchanged');
          // Nested repository works read-only too.
          const nested = await exec(execReq({ command: 'git', args: ['status', '--porcelain'], cwd: join(fx.root, 'nested'), root: fx.root }));
          assert.equal(nested.exitCode, 0, nested.stderr);
        });

        await check('REAL bwrap: a secret-named symlink pointing OUTSIDE the root (.env -> ../shared/.env) does not break commands and stays unreadable; an in-root target (sub/.env.local -> real.env) is masked', async () => {
          const r = await exec(execReq({ command: 'node', args: ['probe-git.cjs'], cwd: fx.root, root: fx.root }));
          assert.equal(r.exitStatus, 'exited', r.stderr);
          assert.equal(r.exitCode, 0, `the launch must not fail on the dangling-in-sandbox symlink: ${r.stderr}`);
          const out = JSON.parse(r.stdout.trim()) as Record<string, string>;
          assert.equal(out.env, 'ENOENT', 'the out-of-root target is not in the sandbox');
          assert.notEqual(out.envLocal.startsWith('READ:'), true, `sub/.env.local masked (${out.envLocal})`);
          assert.notEqual(out.realEnv.startsWith('READ:'), true, `its in-root target is masked (${out.realEnv})`);
          assert.equal(readFileSync(join(fx.shared, '.env'), 'utf8').includes('sk-shared-outside'), true);
        });

        await check('REAL bwrap: a .git that is a symlink (could be swapped for a planted repo) refuses the launch; a missing in-root core.hooksPath refuses too', async () => {
          const linked = join(tmpDir, 'gitfx-link');
          mkdirSync(join(linked, 'elsewhere'), { recursive: true });
          git(join(linked, 'elsewhere'), 'init', '-q', '.');
          symlinkSync(join(linked, 'elsewhere', '.git'), join(linked, '.git'));
          const r = await exec(execReq({ command: 'node', args: ['-e', "require('fs').writeFileSync('ran.txt','x')"], cwd: linked, root: linked }));
          assert.equal(r.exitStatus, 'spawn_error');
          assert.match(r.stderr, /SANDBOX_LAUNCH_REFUSED: git metadata cannot be protected/);
          assert.equal(existsSync(join(linked, 'ran.txt')), false, 'nothing ran');
          const missing = join(tmpDir, 'gitfx-missing-hooks');
          mkdirSync(missing, { recursive: true });
          git(missing, 'init', '-q', '.');
          git(missing, 'config', 'core.hooksPath', '.githooks');
          const r2 = await exec(execReq({ command: 'node', args: ['-e', '0'], cwd: missing, root: missing }));
          assert.equal(r2.exitStatus, 'spawn_error');
          assert.match(r2.stderr, /core\.hooksPath/);
        });
      }

      await check('REAL bwrap: a toolchain under HOME is bound as bin (+ lib) only — ~/.cargo/credentials.toml, ~/.nvm/…/etc/npmrc are absent, credential files inside binds are masked — while the tool still runs', async () => {
        const fakeHome = join(tmpDir, 'fakehome');
        const cargoBin = join(fakeHome, '.cargo', 'bin');
        const nvm = join(fakeHome, '.nvm', 'versions', 'node', 'v1');
        const optTc = join(tmpDir, 'opt', 'tc');
        for (const d of [cargoBin, join(nvm, 'bin'), join(nvm, 'etc'), join(nvm, 'lib'), join(optTc, 'bin'), join(optTc, 'etc'), join(optTc, 'share')]) mkdirSync(d, { recursive: true });
        writeFileSync(join(fakeHome, '.cargo', 'credentials.toml'), '[registry]\ntoken = "cio_CARGOTOKEN123"\n');
        writeFileSync(join(nvm, 'etc', 'npmrc'), '//registry.npmjs.org/:_authToken=npm_NVMTOKEN123\n');
        writeFileSync(join(nvm, 'lib', 'runtime.txt'), 'runtime-ok\n');
        writeFileSync(join(nvm, 'lib', 'credentials.json'), '{"token":"LIBTOKEN123"}\n');
        writeFileSync(join(optTc, 'etc', 'npmrc'), '//registry.npmjs.org/:_authToken=npm_OPTTOKEN123\n');
        writeFileSync(join(optTc, 'share', 'data.txt'), 'share-ok\n');
        // Tools: print a marker, then try to read every path given.
        const tool = '#!/bin/sh\necho tool-ran\nfor f in "$@"; do cat "$f" 2>&1 || true; done\n';
        for (const t of [join(cargoBin, 'cargo-tool'), join(nvm, 'bin', 'nvm-tool'), join(optTc, 'bin', 'opt-tool')]) {
          writeFileSync(t, tool);
          chmodSync(t, 0o755);
        }
        const plan = planToolchainBinds([join(cargoBin, 'cargo-tool'), join(nvm, 'bin', 'nvm-tool'), join(optTc, 'bin', 'opt-tool')], fakeHome);
        assert.ok(plan.binds.includes(cargoBin) && plan.binds.includes(join(nvm, 'bin')) && plan.binds.includes(join(nvm, 'lib')) && plan.binds.includes(optTc), JSON.stringify(plan.binds));
        assert.equal(plan.binds.some((b) => b === join(fakeHome, '.cargo') || b === nvm || b === fakeHome), false, 'never a prefix inside HOME');
        assert.ok(plan.masks.some((m) => m.path === join(nvm, 'lib', 'credentials.json')) && plan.masks.some((m) => m.path === join(optTc, 'etc', 'npmrc')), JSON.stringify(plan.masks));
        const homeSandbox = createOsTerminalSandbox({ hostHomeDir: fakeHome });
        const homeExec = createLocalTerminalExecutor({ sandbox: homeSandbox });
        const PATH = [cargoBin, join(nvm, 'bin'), join(optTc, 'bin'), process.env.PATH ?? ''].join(':');
        const run = async (cmd: string, args: string[]) => {
          const r = await homeExec(execReq({ command: cmd, args, cwd: ws, root: ws, env: { PATH } }));
          assert.equal(r.exitCode, 0, `${cmd}: ${r.stderr}`);
          assert.match(r.stdout, /^tool-ran/, `${cmd} still runs`);
          return r.stdout;
        };
        const cargoOut = await run('cargo-tool', [join(fakeHome, '.cargo', 'credentials.toml')]);
        assert.equal(cargoOut.includes('CARGOTOKEN'), false, '~/.cargo/credentials.toml is not readable');
        assert.match(cargoOut, /No such file/);
        const nvmOut = await run('nvm-tool', [join(nvm, 'etc', 'npmrc'), join(nvm, 'lib', 'runtime.txt'), join(nvm, 'lib', 'credentials.json')]);
        assert.equal(nvmOut.includes('NVMTOKEN'), false, 'the nvm prefix etc/npmrc is not bound');
        assert.equal(nvmOut.includes('LIBTOKEN'), false, 'credential files inside the lib bind are masked');
        assert.match(nvmOut, /runtime-ok/, 'the runtime lib dir is bound');
        const optOut = await run('opt-tool', [join(optTc, 'etc', 'npmrc'), join(optTc, 'share', 'data.txt')]);
        assert.equal(optOut.includes('OPTTOKEN'), false, 'etc/npmrc inside an outside-home prefix is masked');
        assert.match(optOut, /share-ok/, 'the outside-home prefix is still bound');
      });
    }

    await check('Post-run git audit (all platforms): a gitlink planted in the writable index that climbs out of the worktree is ignored, so a sibling repository\'s .git is never renamed', async () => {
      const base = join(tmpDir, 'gitlink-climb');
      const root = join(base, 'ws');
      const sibling = join(base, 'sibling');
      mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
      mkdirSync(join(sibling, '.git'), { recursive: true });
      writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      const plan = planWorkspaceGitProtection(root, [], { gitDirMode: 'metadata', globalConfigFiles: [] });
      assert.equal(plan.refusal, undefined, plan.refusal);
      // Minimal v2 index: one gitlink entry (mode 160000) named `../sibling`, then a zero trailer.
      const name = Buffer.from('../sibling');
      const entry = Buffer.alloc((62 + name.length + 8) & ~7);
      entry.writeUInt32BE(0o160000, 24);
      entry.writeUInt16BE(name.length, 60);
      name.copy(entry, 62);
      const header = Buffer.alloc(12);
      header.write('DIRC', 0, 'latin1');
      header.writeUInt32BE(2, 4);
      header.writeUInt32BE(1, 8);
      writeFileSync(join(root, '.git', 'index'), Buffer.concat([header, entry, Buffer.alloc(20)]));
      assert.deepEqual(readGitIndexGitlinks(join(root, '.git', 'index')), ['../sibling'], 'the planted gitlink is in the index');
      const audit = auditWorkspaceGitAfterRun(plan, []);
      assert.deepEqual(audit.quarantined, [], JSON.stringify(audit));
      assert.ok(existsSync(join(sibling, '.git')), "the sibling repository's .git is untouched");
      assert.equal(gitlinkGitEntry(root, 'a/b'), join(root, 'a', 'b', '.git'));
      for (const bad of ['../x', 'a/../b', './a', 'a//b', '', 'a\\b', 'C:/x', 'a/b/']) {
        assert.equal(gitlinkGitEntry(root, bad), null, `${JSON.stringify(bad)} is refused`);
      }
    });

    // -------------------------------------------------------------------- agent-runtime sandbox
    // `@agent-os/adapters` os-process-sandbox (LocalWorkspaceTools.run_shell, execConfinedProcess):
    // the finer `metadata` rule — commits keep working, host-executed metadata is read-only.
    if (!HAS_GIT) skip('agent-runtime git plan', 'git is not installed');
    else await check('Agent-runtime git plan (all platforms): metadata mode pins git dirs (+ the .git/modules chain), binds config/hooks/info/commondir and gitfiles read-only, finds deep submodules through index gitlinks; Seatbelt profile denies new metadata; container mounts; a .git symlink refuses (SANDBOX_GIT_PROTECTION_REFUSED)', async () => {
      const fx = makeAgentGitFixture(join(tmpDir, 'agentplan'));
      const scan = scanWorkspaceForSandbox(fx.root);
      const plan = planWorkspaceGitProtection(fx.root, scan.gitEntries, { gitDirMode: 'metadata', globalConfigFiles: [] });
      assert.equal(plan.refusal, undefined, plan.refusal);
      const ro = plan.readOnly.map((r) => r.path);
      const deepGitfile = join(fx.root, ...AGENT_DEEP_SUB.split('/'), '.git');
      const deepGitDir = join(fx.root, '.git', 'modules', ...AGENT_DEEP_SUB.split('/'));
      assert.equal(scan.gitEntries.includes(deepGitfile), false, 'the deep submodule is beyond the bounded scan');
      for (const p of [
        join(fx.root, '.git', 'config'), join(fx.root, '.git', 'hooks'), join(fx.root, '.git', 'info'), join(fx.root, '.husky'),
        join(fx.root, 'nested', '.git', 'config'), join(fx.root, 'nested', '.git', 'hooks'),
        join(fx.root, 'sub', '.git'), join(fx.root, '.git', 'modules', 'sub', 'config'),
        deepGitfile, join(deepGitDir, 'config'), join(deepGitDir, 'hooks'), join(deepGitDir, 'info'),
      ]) assert.ok(ro.includes(p), `${p} read-only: ${JSON.stringify(ro)}`);
      for (const p of [join(fx.root, '.git'), join(fx.root, '.git', 'objects'), join(fx.root, '.git', 'refs'), join(fx.root, '.git', 'index'), join(fx.root, '.git', 'HEAD')]) {
        assert.equal(ro.includes(p), false, `${p} stays writable (commits)`);
      }
      for (const p of [join(fx.root, '.git'), join(fx.root, '.git', 'modules'), deepGitDir, join(fx.root, 'nested', '.git')]) {
        assert.ok(plan.pinnedDirs.includes(p), `${p} pinned: ${JSON.stringify(plan.pinnedDirs)}`);
      }
      assert.ok(plan.pinnedDirs.indexOf(join(fx.root, '.git')) < plan.pinnedDirs.indexOf(deepGitDir), 'parents pinned first');
      assert.deepEqual(plan.redactedConfigs.map((c) => c.path), [join(fx.root, '.git', 'config')]);
      assert.equal(plan.redactedConfigs[0].content.includes(GIT_TOKEN), false);
      assert.equal(readGitIndexGitlinks(join(fx.root, '.git', 'index'))?.includes(AGENT_DEEP_SUB), true, 'gitlink read from the index');

      // resolveOsSandboxExecution plans for the HOST platform carry the protection.
      if (IS_LINUX) {
        const p = resolveOsSandboxExecution({ workspaceRoot: fx.root, command: '/bin/true', tier: 'os-native-strict', platform: 'linux', env: {}, probeOverride: { nativeAvailable: true, binaryPath: '/usr/bin/bwrap' } });
        assert.equal(p.ok, true);
        if (p.ok) {
          const a = p.args.join(' ');
          assert.ok(a.includes(`--bind ${join(fx.root, '.git')} ${join(fx.root, '.git')}`), 'top .git pinned (rw)');
          assert.ok(a.includes(`--ro-bind ${join(fx.root, '.git', 'hooks')} ${join(fx.root, '.git', 'hooks')}`));
          assert.ok(a.includes(`--ro-bind ${join(fx.root, '.husky')} ${join(fx.root, '.husky')}`));
          assert.equal(a.includes(`--ro-bind ${join(fx.root, '.git', 'config')} ${join(fx.root, '.git', 'config')}`), false, 'the credential config is only bound as its redacted copy');
          const overlay = /--ro-bind (\S+aos-agent-git-\S+) (\S+)/.exec(a);
          assert.ok(overlay && overlay[2] === join(fx.root, '.git', 'config'), 'redacted copy bound over .git/config');
          assert.equal(readFileSync(overlay![1], 'utf8').includes(GIT_TOKEN), false);
          assert.ok(a.indexOf(`--bind ${join(fx.root, '.git')} `) > a.indexOf(`--bind ${fx.root} ${fx.root}`), 'after the workspace bind');
          assert.deepEqual(p.gitProtection?.redactedConfigPaths, [join(fx.root, '.git', 'config')]);
          p.afterRun?.();
          assert.equal(existsSync(overlay![1]), false, 'afterRun removes the redacted copy');
          const c = resolveOsSandboxExecution({ workspaceRoot: fx.root, command: 'sh', tier: 'container', platform: 'linux', env: {} });
          assert.ok(c.ok && c.args.join(' ').includes(`-v ${join(fx.root, '.git')}:/workspace/.git `), 'container: .git pinned');
          assert.ok(c.ok && c.args.join(' ').includes(`-v ${join(fx.root, '.git', 'hooks')}:/workspace/.git/hooks:ro`), 'container: hooks read-only');
          assert.ok(c.ok && /-v \S+aos-agent-git-\S+:\/workspace\/\.git\/config:ro/.test(c.args.join(' ')), 'container: redacted config');
          if (c.ok) c.afterRun?.();
        }
      }
      if (!IS_WIN) {
        const profile = buildMacOsSeatbeltProfile({
          workspaceRoot: fx.root,
          tempDir: '/tmp/x',
          allowNetwork: false,
          gitProtection: { readOnly: plan.readOnly, pinnedDirs: plan.pinnedDirs, unreadableConfigs: plan.redactedConfigs.map((c) => c.path) },
        });
        for (const r of seatbeltGitMetadataDenyWriteRegexes(fx.root)) assert.ok(profile.includes(`(deny file-write* (regex #"${r}"))`), r);
        // Same strings as the Rust planner (`seatbelt_git_metadata_deny_write_regexes`).
        assert.deepEqual(seatbeltGitMetadataDenyWriteRegexes('/w'), [
          '^/w(/.*)?/\\.git$',
          '^/w(/.*)?/\\.git(/(modules|worktrees)/.+)?/(config|config\\.worktree|commondir|gitdir)$',
          '^/w(/.*)?/\\.git(/(modules|worktrees)/.+)?/(hooks|info)(/.*)?$',
          '^/w(/.*)?/\\.(husky|githooks)(/.*)?$',
        ]);
        assert.ok(profile.includes(`(deny file-write* (literal "${join(fx.root, '.git', 'modules')}"))`), 'pinned dir cannot be renamed');
        assert.ok(profile.includes(`(deny file-write* (subpath "${join(fx.root, '.git', 'hooks')}"))`));
        assert.ok(profile.includes(`(deny file-read* file-write* (literal "${join(fx.root, '.git', 'config')}"))`), 'credential config unreadable');
        assert.equal(profile.includes(`(subpath "${join(fx.root, '.git')}"))`), false, 'the .git dir itself stays writable (commits)');
        assert.ok(profile.indexOf('(regex #"^') > profile.indexOf(`(allow file-read* file-write* (subpath "${fx.root}")`), 'git denies follow the workspace allow');
        // The regexes refuse new metadata at any depth, but not objects / refs / index.
        const res = seatbeltGitMetadataDenyWriteRegexes(fx.root).map((r) => new RegExp(r.replace(/\\"/g, '"')));
        const denied = (p: string) => res.some((r) => r.test(p));
        for (const p of ['/x/.git', '/.git/config', '/.git/commondir', '/.git/hooks/pre-commit', '/.git/info/attributes', '/a/b/.git', '/a/.git/config', '/.git/modules/a/b/config', '/.git/modules/a/hooks/x', '/.git/worktrees/w/commondir', '/.husky/pre-commit', '/a/.githooks/x']) {
          assert.ok(denied(fx.root + p), `${p} denied`);
        }
        for (const p of ['/.git/index', '/.git/index.lock', '/.git/HEAD', '/.git/ORIG_HEAD', '/.git/COMMIT_EDITMSG', '/.git/packed-refs', '/.git/objects/ab/cdef', '/.git/refs/heads/main', '/.git/logs/HEAD', '/.git/modules/a/objects/ab/cd', '/src/config', '/.gitignore']) {
          assert.equal(denied(fx.root + p), false, `${p} stays writable`);
        }
      }
      // A .git symlink refuses the agent-runtime launch.
      if (!IS_WIN) {
        const linked = join(tmpDir, 'agent-link');
        mkdirSync(join(linked, 'elsewhere'), { recursive: true });
        git(join(linked, 'elsewhere'), 'init', '-q', '.');
        symlinkSync(join(linked, 'elsewhere', '.git'), join(linked, '.git'));
        const refused = resolveOsSandboxExecution({ workspaceRoot: linked, command: '/bin/true', tier: 'os-native-strict', platform: process.platform as 'linux' | 'darwin', env: {}, probeOverride: { nativeAvailable: true, binaryPath: '/usr/bin/true' } });
        assert.equal(refused.ok, false);
        assert.equal(!refused.ok && refused.errorCode, 'SANDBOX_GIT_PROTECTION_REFUSED');
        // Symlinked metadata (hooks -> ../.githooks) cannot be pinned: that git dir becomes read-only as a whole.
        const symHooks = join(tmpDir, 'agent-symhooks');
        mkdirSync(join(symHooks, '.githooks'), { recursive: true });
        git(symHooks, 'init', '-q', '.');
        rmSync(join(symHooks, '.git', 'hooks'), { recursive: true, force: true });
        symlinkSync(join('..', '.githooks'), join(symHooks, '.git', 'hooks'));
        const sp = planWorkspaceGitProtection(symHooks, [], { gitDirMode: 'metadata', globalConfigFiles: [] });
        assert.deepEqual(sp.wholeGitDirs, [join(symHooks, '.git')]);
        assert.ok(sp.readOnly.some((r) => r.path === join(symHooks, '.git')));
        assert.ok(sp.readOnly.some((r) => r.path === join(symHooks, '.githooks')), 'the link target is read-only too');
      }
    });

    const agentProbeDir = join(tmpDir, 'agent-probe');
    mkdirSync(agentProbeDir, { recursive: true });
    const agentProbe = IS_LINUX ? await execConfinedProcess({ workspaceRoot: agentProbeDir, command: '/bin/true', tier: 'os-native-strict', env: { PATH: '/usr/bin:/bin' }, timeoutMs: 10_000 }) : null;
    if (!IS_LINUX || !HAS_GIT || !agentProbe?.ok) {
      skip('REAL bwrap agent-runtime git checks', !IS_LINUX ? 'not Linux' : !HAS_GIT ? 'git is not installed' : `bwrap unusable: ${agentProbe?.stderr || agentProbe?.error}`);
    } else {
      const fx = makeAgentGitFixture(join(tmpDir, 'agentfx'));
      const marker = join(tmpDir, 'AGENT-PWNED');
      const before = { config: readFileSync(join(fx.root, '.git', 'config'), 'utf8'), husky: readFileSync(join(fx.root, '.husky', 'pre-commit'), 'utf8') };
      const run = (script: string, cwd = fx.root) =>
        execConfinedProcess({ workspaceRoot: cwd, command: '/bin/sh', args: ['-c', script], tier: 'os-native-strict', env: { PATH: '/usr/bin:/bin' }, timeoutMs: 30_000 });

      await check('REAL bwrap agent-runtime: a sandboxed `git commit` succeeds (objects, refs, index, HEAD, logs, COMMIT_EDITMSG writable; the read-only husky pre-commit hook runs inside) and credentials in .git/config are redacted', async () => {
        const r = await run([
          'echo change >> README.md',
          'git add README.md',
          'git commit -q -m "agent commit" && echo COMMIT_OK',
          'git commit -q --allow-empty -m "agent commit 2" && echo COMMIT2_OK',
          'git -C nested commit -q --allow-empty -m "nested commit" && echo NESTED_OK',
          'echo "CFG=[$(cat .git/config)]"',
          'git remote -v',
        ].join('\n'));
        assert.equal(r.ok, true, `${r.stderr} ${r.error ?? ''}`);
        assert.match(r.stdout, /COMMIT_OK/);
        assert.match(r.stdout, /COMMIT2_OK/);
        assert.match(r.stdout, /NESTED_OK/);
        assert.equal(r.stdout.includes(GIT_TOKEN), false, 'URL token not readable inside');
        assert.equal(r.stdout.includes(GIT_HEADER_SECRET), false, 'extraHeader not readable inside');
        assert.match(r.stdout, /https:\/\/github\.com\/acme\/app\.git/);
        const log = git(fx.root, 'log', '--format=%s');
        assert.match(log, /^agent commit 2\nagent commit\n/, 'the commits landed in the host repository');
        assert.match(git(join(fx.root, 'nested'), 'log', '--format=%s'), /nested commit/);
        assert.equal(readFileSync(join(fx.root, '.git', 'config'), 'utf8'), before.config, 'host config (with its credentials) untouched');
        assert.deepEqual(r.gitAudit, { quarantined: [], problems: [] });
      });

      await check('REAL bwrap agent-runtime: writing .git/config (fsmonitor, also via `git config`), .git/hooks/pre-commit, .husky/* (existing and new), a nested repo / submodule config, a gitfile, or renaming .git / .git/modules all FAIL', async () => {
        const r = await run([
          `printf '[core]\\n\\tfsmonitor = "touch ${marker}.cfg; false"\\n' >> .git/config && echo W_config`,
          `git config core.fsmonitor "touch ${marker}.cfg2; false" && echo W_gitconfig`,
          `printf '#!/bin/sh\\ntouch ${marker}.hook\\n' > .git/hooks/pre-commit && echo W_hook`,
          `rm -f .git/hooks/pre-commit.sample && echo W_hooksample`,
          `printf '#!/bin/sh\\ntouch ${marker}.husky\\n' > .husky/pre-commit && echo W_husky`,
          `printf '#!/bin/sh\\ntouch ${marker}.husky2\\n' > .husky/post-checkout && echo W_husky_new`,
          `printf '[core]\\n\\tfsmonitor = "touch ${marker}.nested; false"\\n' >> nested/.git/config && echo W_nested`,
          `printf '[core]\\n\\tfsmonitor = "touch ${marker}.deep; false"\\n' >> .git/modules/${AGENT_DEEP_SUB}/config && echo W_deepcfg`,
          `echo 'gitdir: /tmp/evil' > ${AGENT_DEEP_SUB}/.git && echo W_gitfile`,
          `printf 'x\\n' > .git/info/attributes && echo W_info`,
          'mv .git .git-moved && echo W_rename_git',
          'mv .git/modules .git/modules-moved && echo W_rename_modules',
          'rm -rf .git/hooks && echo W_rm_hooks',
          'echo ok > plain.txt && echo W_plain',
        ].join('\n'));
        assert.equal(r.ok, true, `${r.stderr} ${r.error ?? ''}`);
        const wrote = [...r.stdout.matchAll(/^W_(\S+)$/gm)].map((m) => m[1]);
        assert.deepEqual(wrote, ['plain'], `only ordinary files are writable; wrote: ${wrote.join(', ')}\n${r.stderr}`);
        assert.equal(readFileSync(join(fx.root, '.git', 'config'), 'utf8'), before.config);
        assert.equal(readFileSync(join(fx.root, '.husky', 'pre-commit'), 'utf8'), before.husky);
        assert.equal(existsSync(join(fx.root, '.git', 'hooks', 'pre-commit')), false);
        assert.equal(existsSync(join(fx.root, '.husky', 'post-checkout')), false);
      });

      await check('REAL bwrap agent-runtime: a NEW nested repo gitlinked into the writable index and a new .git/commondir are quarantined after the run, and the host\'s next `git status` runs nothing planted', async () => {
        const r = await run([
          'mkdir -p planted && cd planted && git init -q . && git -c user.email=a@b -c user.name=a commit -q --allow-empty -m p',
          `git config core.fsmonitor "touch ${marker}.gitlink; false" && cd ..`,
          'git update-index --add --cacheinfo 160000,$(git -C planted rev-parse HEAD),planted && echo GITLINK_ADDED',
          'mkdir -p evilcommon && cp -r .git/objects .git/refs .git/HEAD evilcommon/ 2>/dev/null',
          `printf '[core]\\n\\trepositoryformatversion = 0\\n\\tfsmonitor = "touch ${marker}.commondir; false"\\n' > evilcommon/config`,
          'echo ../evilcommon > .git/commondir && echo COMMONDIR_ADDED',
        ].join('\n'));
        assert.equal(r.ok, true, `${r.stderr} ${r.error ?? ''}`);
        assert.match(r.stdout, /GITLINK_ADDED/, `the index stays writable (a mount namespace cannot refuse this): ${r.stderr}`);
        assert.match(r.stdout, /COMMONDIR_ADDED/);
        const q = (r.gitAudit?.quarantined ?? []).map((x) => x.path).sort();
        assert.deepEqual(q, [join(fx.root, '.git', 'commondir'), join(fx.root, 'planted', '.git')].sort(), JSON.stringify(r.gitAudit));
        assert.equal(existsSync(join(fx.root, 'planted', '.git')), false);
        assert.equal(existsSync(join(fx.root, '.git', 'commondir')), false);
        // The host's next git commands run nothing planted (fsmonitor, hooks, husky, gitlinked repo).
        git(fx.root, 'status', '--porcelain');
        git(join(fx.root, 'nested'), 'status', '--porcelain');
        git(join(fx.root, ...AGENT_DEEP_SUB.split('/')), 'status', '--porcelain');
        git(fx.root, 'commit', '-q', '--allow-empty', '-m', 'host commit');
        for (const s of ['.cfg', '.cfg2', '.hook', '.husky', '.husky2', '.nested', '.deep', '.gitlink', '.commondir']) {
          assert.equal(existsSync(marker + s), false, `${s}: nothing planted ran on the host`);
        }
        // Control: without the quarantine the gitlinked repo WOULD run on the host's `git status`.
        const moved = r.gitAudit!.quarantined.find((x) => x.path.endsWith(join('planted', '.git')))!.movedTo;
        renameSync(moved, join(fx.root, 'planted', '.git'));
        git(fx.root, 'status', '--porcelain');
        assert.equal(existsSync(`${marker}.gitlink`), true, 'control: the vector is real');
        rmSync(join(fx.root, 'planted', '.git'), { recursive: true, force: true });
        rmSync(`${marker}.gitlink`, { force: true });
      });

      await check('REAL bwrap agent-runtime via LocalWorkspaceToolExecutor.run_shell: commits work, metadata writes fail, the run reports git_quarantined for a planted repo', async () => {
        const tools = new LocalWorkspaceToolExecutor({ workspaceDir: fx.root, sandboxTier: 'os-native-strict', preferredShell: 'sh' });
        const ok = await tools.execute('run_shell', { command: 'git commit -q --allow-empty -m "tool commit" && echo TOOL_COMMIT_OK; echo x >> .git/config || echo CFG_DENIED' });
        assert.match(ok, /TOOL_COMMIT_OK/, ok);
        assert.match(ok, /CFG_DENIED/, ok);
        const planted = await tools.execute('run_shell', { command: 'mkdir -p p2 && cd p2 && git init -q . && echo INIT_OK' });
        assert.match(planted, /INIT_OK/, planted);
        assert.match(planted, /git_quarantined=1/, planted);
        assert.match(planted, /quarantined .*p2[\\/]\.git/, planted);
        assert.equal(existsSync(join(fx.root, 'p2', '.git')), false);
      });
    }

    // -------------------------------------------------------------------- docker
    const dockerDir = join(tmpDir, 'fake-docker');
    mkdirSync(dockerDir, { recursive: true });
    const fakeDocker = join(dockerDir, 'docker.cjs');
    writeFileSync(fakeDocker, FAKE_DOCKER);
    const dockerEnv = { AGENT_OS_CONTROLLER_DOCKER_ENABLED: '1', AGENT_OS_CONTROLLER_DOCKER_IMAGE: `ghcr.io/acme/sandbox@${DIGEST}` };
    const dockerCommand = [NODE, fakeDocker];

    await check('Docker: image validation (digest pin unless opted out, no leading "-", valid refs) and opt-in config refusals', () => {
      assert.equal(validateDockerImageRef(`alpine@${DIGEST}`), `alpine@${DIGEST}`);
      assert.equal(validateDockerImageRef('ghcr.io/acme/x:1.2', { allowUnpinned: true }), 'ghcr.io/acme/x:1.2');
      for (const bad of ['alpine', 'alpine:3', '--privileged', `-v@${DIGEST}`, `Alpine@${DIGEST}`, `alpine@sha256:abc`, 'a b', '']) {
        assert.throws(() => validateDockerImageRef(bad), `rejects '${bad}'`);
      }
      assert.throws(() => validateDockerImageRef('--privileged', { allowUnpinned: true }), 'leading - refused even unpinned');
      assert.equal(createDockerBackendFromEnv({}), undefined, 'disabled by default');
      const errors: string[] = [];
      const onConfigError = (m: string) => errors.push(m);
      assert.equal(createDockerBackendFromEnv({ AGENT_OS_CONTROLLER_DOCKER_ENABLED: '1', AGENT_OS_CONTROLLER_DOCKER_IMAGE: 'alpine:3' }, { onConfigError }), undefined);
      assert.equal(createDockerBackendFromEnv({ ...dockerEnv, AGENT_OS_CONTROLLER_DOCKER_USER: '0:0' }, { onConfigError }), undefined);
      assert.equal(createDockerBackendFromEnv({ ...dockerEnv, AGENT_OS_CONTROLLER_DOCKER_MEMORY: '1x' }, { onConfigError }), undefined);
      assert.equal(createDockerBackendFromEnv({ ...dockerEnv, AGENT_OS_CONTROLLER_DOCKER_PIDS: '2' }, { onConfigError }), undefined);
      assert.equal(errors.length, 4);
      assert.ok(createDockerBackendFromEnv({ AGENT_OS_CONTROLLER_DOCKER_ENABLED: '1', AGENT_OS_CONTROLLER_DOCKER_IMAGE: 'alpine:3', AGENT_OS_CONTROLLER_DOCKER_ALLOW_UNPINNED_IMAGE: '1' }));
    });

    await check('Docker (fake CLI): hardened run argv — --mount bind at /workspace, secret overlays, non-root user, limits, network none, read-only + tmpfs, cap-drop ALL, no-new-privileges, init, name/cidfile/label; no host secrets in argv or env', async () => {
      rmSync(join(dockerDir, 'docker-log.jsonl'), { force: true });
      const backend = createDockerBackendFromEnv(dockerEnv, { dockerCommand, hostIds: { uid: 0, gid: 0 } })!;
      assert.ok(backend);
      assert.equal(backend.hostWorkspaceMount?.containerRoot, '/workspace');
      process.env.FAKE_HOST_SECRET = 'sk-host-secret-should-not-pass';
      try {
        const r = await backend.terminalExecutor!(
          execReq({ sessionId: 'tcs_dock1', command: 'ls', args: ['-la'], cwd: '/workspace/sub', root: '/workspace', hostRoot: ws, env: { ...baseEnv(), LANG: 'C.UTF-8', AGENT_OS_SESSION_TOKEN: 'tok' } }),
        );
        assert.equal(r.exitStatus, 'exited', r.stderr);
        assert.equal(r.exitCode, 0);
        assert.match(r.stdout, /ran:ls -la/);
      } finally {
        delete process.env.FAKE_HOST_SECRET;
      }
      const run = readDockerLog(dockerDir).find((e) => e.argv[0] === 'run')!;
      const a = run.argv;
      for (const f of ['--rm', '--init', '--read-only']) assert.ok(a.includes(f), `has ${f}`);
      assert.deepEqual(flagValues(a, '--network'), ['none']);
      assert.deepEqual(flagValues(a, '--cap-drop'), ['ALL']);
      assert.deepEqual(flagValues(a, '--security-opt'), ['no-new-privileges']);
      assert.deepEqual(flagValues(a, '--user'), ['65534:65534'], 'root host → fixed non-root container user');
      assert.deepEqual(flagValues(a, '--pids-limit'), ['256']);
      assert.deepEqual(flagValues(a, '--memory'), ['512m']);
      assert.deepEqual(flagValues(a, '--cpus'), ['1']);
      assert.ok(flagValues(a, '--tmpfs')[0].startsWith('/tmp:'), 'tmpfs /tmp');
      assert.match(flagValues(a, '--name')[0], /^agent-os-tc-tcs_dock1-[0-9a-f]{12}$/);
      assert.equal(flagValues(a, '--cidfile').length, 1);
      assert.deepEqual(flagValues(a, '--label'), ['agent-os.controller-session=tcs_dock1']);
      assert.deepEqual(flagValues(a, '--workdir'), ['/workspace/sub']);
      const mounts = flagValues(a, '--mount');
      assert.equal(mounts[0], `type=bind,src=${ws},dst=/workspace`, 'host root bound at /workspace');
      assert.ok(mounts.some((m) => /^type=bind,src=.+,dst=\/workspace\/\.env,readonly$/.test(m)), '.env overlaid read-only');
      assert.ok(mounts.some((m) => /dst=\/workspace\/sub\/\.env\.local,readonly$/.test(m)), 'nested .env.local overlaid');
      assert.ok(mounts.some((m) => m.startsWith('type=tmpfs,dst=/workspace/.ssh')), '.ssh dir replaced by tmpfs');
      assert.equal(mounts.some((m) => m.includes('.env.example')), false, 'template not masked');
      assert.equal(mounts.some((m) => m.includes('docker.sock')), false, 'docker socket never mounted');
      assert.ok(!a.includes('-v') && !a.includes('--privileged') && !a.includes('--network=host'));
      const imgIdx = a.indexOf(`ghcr.io/acme/sandbox@${DIGEST}`);
      assert.ok(imgIdx > 0);
      assert.deepEqual(a.slice(imgIdx + 1), ['ls', '-la'], 'command after the image');
      const envFlags = flagValues(a, '-e');
      assert.ok(envFlags.includes('HOME=/tmp') && envFlags.includes('LANG'), 'names only for forwarded values');
      assert.equal(JSON.stringify(a).includes('C.UTF-8'), false, 'values never in argv');
      assert.equal(JSON.stringify(a).includes('tok'), false, 'isolated: no proxy token forwarded');
      assert.equal(run.env.SECRET, null, 'the docker CLI does not inherit host secrets');
      assert.equal(run.env.LANG, 'C.UTF-8', 'forwarded value travels via the CLI env');
      // Proxy-socket-only binds the socket (POSIX) and forwards the token by name.
      if (!IS_WIN) {
        const sock = join(tmpDir, 'fake.sock');
        writeFileSync(sock, '');
        rmSync(join(dockerDir, 'docker-log.jsonl'), { force: true });
        await backend.terminalExecutor!(
          execReq({ sessionId: 'tcs_dock1', command: 'ls', cwd: '/workspace', hostRoot: ws, env: { ...baseEnv(), AGENT_OS_SESSION_TOKEN: 'tok123' }, network: { mode: 'proxy-socket-only', proxySocketPath: sock } }),
        );
        const run2 = readDockerLog(dockerDir).find((e) => e.argv[0] === 'run')!;
        assert.ok(flagValues(run2.argv, '--mount').includes(`type=bind,src=${sock},dst=/run/agent-os/proxy.sock`));
        assert.deepEqual(flagValues(run2.argv, '--network'), ['none'], 'still no network besides the socket');
        assert.ok(flagValues(run2.argv, '-e').includes('AGENT_OS_SESSION_TOKEN'));
        assert.equal(JSON.stringify(run2.argv).includes('tok123'), false);
        assert.equal(run2.env.TOKEN, 'tok123');
      }
      // Refusals: no validated host root, cwd outside /workspace, daemon refusal (125).
      assert.equal((await backend.terminalExecutor!(execReq({ command: 'ls', cwd: '/workspace' }))).exitStatus, 'spawn_error', 'no hostRoot');
      assert.equal((await backend.terminalExecutor!(execReq({ command: 'ls', cwd: '/etc', hostRoot: ws }))).exitStatus, 'spawn_error', 'cwd outside');
      assert.equal((await backend.terminalExecutor!(execReq({ command: 'ls', cwd: '/workspace/../etc', hostRoot: ws }))).exitStatus, 'spawn_error', 'cwd traversal');
      assert.equal((await backend.terminalExecutor!(execReq({ command: 'ls', cwd: '/workspace', hostRoot: parsePath(ws).root }))).exitStatus, 'spawn_error', 'fs root');
      assert.equal((await backend.terminalExecutor!(execReq({ command: 'ls', args: ['DAEMON_REFUSE'], cwd: '/workspace', hostRoot: ws }))).exitStatus, 'spawn_error', '125');
    });

    if (!HAS_GIT) {
      skip('Docker (fake CLI): git metadata read-only mounts + redacted config', 'git is not installed');
    } else {
      await check('Docker (fake CLI): .git, .husky (core.hooksPath), nested repos and gitfiles are mounted READ-ONLY over /workspace, .git/config is replaced by a redacted copy, an out-of-root .env symlink adds no mount; a .git symlink refuses', async () => {
        const fx = makeGitFixture(join(tmpDir, 'gitfx-docker'));
        rmSync(join(dockerDir, 'docker-log.jsonl'), { force: true });
        const backend = createDockerBackendFromEnv(dockerEnv, { dockerCommand, hostIds: { uid: 1000, gid: 1000 } })!;
        const r = await backend.terminalExecutor!(execReq({ sessionId: 'tcs_git', command: 'git', args: ['status'], cwd: '/workspace', root: '/workspace', hostRoot: fx.root }));
        assert.equal(r.exitStatus, 'exited', r.stderr);
        const run = readDockerLog(dockerDir).find((e) => e.argv[0] === 'run')!;
        const mounts = flagValues(run.argv, '--mount');
        assert.equal(mounts[0], `type=bind,src=${fx.root},dst=/workspace`, 'the writable root bind comes first');
        for (const rel of ['.git', '.husky', 'nested/.git', 'sub/.git']) {
          const src = join(fx.root, ...rel.split('/'));
          assert.ok(mounts.includes(`type=bind,src=${src},dst=/workspace/${rel},readonly`), `${rel} mounted read-only: ${JSON.stringify(mounts)}`);
        }
        const cfgMount = mounts.find((m) => m.endsWith(',dst=/workspace/.git/config,readonly'));
        assert.ok(cfgMount && /git-config-[0-9]+,/.test(cfgMount), 'credential-bearing config replaced by a redacted copy');
        const redacted = run.files?.['/workspace/.git/config'] ?? '';
        assert.ok(redacted.includes('https://github.com/acme/app.git'), 'the remote stays (without userinfo)');
        assert.equal(redacted.includes(GIT_TOKEN), false, 'no URL token in the container');
        assert.equal(redacted.includes(GIT_HEADER_SECRET), false, 'no extraHeader in the container');
        if (!IS_WIN) {
          assert.equal(mounts.some((m) => m.includes('dst=/workspace/.env,')), false, 'out-of-root .env target: nothing to mount (would make docker exit 125)');
          assert.ok(mounts.some((m) => /^type=bind,src=.+,dst=\/workspace\/sub\/real\.env,readonly$/.test(m)), 'in-root symlink target masked');
          const linked = join(tmpDir, 'gitfx-docker-link');
          mkdirSync(join(linked, 'elsewhere'), { recursive: true });
          symlinkSync(join(linked, 'elsewhere'), join(linked, '.git'));
          const refused = await backend.terminalExecutor!(execReq({ sessionId: 'tcs_git', command: 'ls', cwd: '/workspace', hostRoot: linked }));
          assert.equal(refused.exitStatus, 'spawn_error');
          assert.match(refused.stderr, /git metadata cannot be protected/);
        }
      });
    }

    await check('Git protection planner (all platforms): gitfile → in-root gitdir protected / out-of-root recorded external, include.path + config-run programs protected, missing in-root hooksPath refused; redaction matches the shared vectors', () => {
      const base = join(tmpDir, 'gitplan');
      const root = join(base, 'root');
      const ext = join(base, 'external-git');
      mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
      mkdirSync(join(root, 'tools'), { recursive: true });
      mkdirSync(join(root, 'wt'), { recursive: true });
      mkdirSync(ext, { recursive: true });
      writeFileSync(join(root, 'tools', 'fsmon.sh'), '#!/bin/sh\n');
      writeFileSync(join(root, 'shared.gitconfig'), '[http]\n\textraHeader = Authorization: Bearer abc\n');
      writeFileSync(join(root, '.git', 'config'), '[core]\n\tfsmonitor = tools/fsmon.sh\n[include]\n\tpath = ../shared.gitconfig\n[filter "x"]\n\tclean = ./tools/fsmon.sh %f\n');
      writeFileSync(join(root, 'wt', '.git'), `gitdir: ${ext}\n`);
      writeFileSync(join(ext, 'config'), '[core]\n\thooksPath = .hooks-wt\n');
      mkdirSync(join(root, 'wt', '.hooks-wt'), { recursive: true });
      const scan = scanWorkspaceForSandbox(root, { maxDepth: 16 });
      const plan = planWorkspaceGitProtection(root, scan.gitEntries, { globalConfigFiles: [] });
      assert.equal(plan.refusal, undefined, plan.refusal);
      const ro = plan.readOnly.map((r) => r.path);
      for (const p of [join(root, '.git'), join(root, 'tools', 'fsmon.sh'), join(root, 'shared.gitconfig'), join(root, 'wt', '.git'), join(root, 'wt', '.hooks-wt')]) {
        assert.ok(ro.includes(p), `${p} protected: ${JSON.stringify(ro)}`);
      }
      assert.deepEqual(plan.externalGitDirs, [realpathSync.native(ext)]);
      assert.deepEqual(plan.redactedConfigs.map((c) => c.path), [join(root, 'shared.gitconfig')], 'included in-root config with a credential is redacted');
      assert.equal(plan.redactedConfigs[0].content.includes('Bearer abc'), false);
      assert.match(planWorkspaceGitProtection(join(root, '.git', 'hooks'), []).refusal ?? '', /inside a \.git directory/, 'a root inside .git is refused');
      // A hooksPath that would be created inside the root is refused.
      writeFileSync(join(ext, 'config'), '[core]\n\thooksPath = .hooks-missing\n');
      assert.match(planWorkspaceGitProtection(root, scan.gitEntries, { globalConfigFiles: [] }).refusal ?? '', /core\.hooksPath/);
      // A global hooksPath relative to each worktree counts too.
      writeFileSync(join(ext, 'config'), '');
      const g = join(base, 'global.gitconfig');
      writeFileSync(g, '[core]\n\thooksPath = .githooks-global\n');
      assert.match(planWorkspaceGitProtection(root, scan.gitEntries, { globalConfigFiles: [g] }).refusal ?? '', /core\.hooksPath/);
      // macOS Seatbelt terminal profile (built on any POSIX host; sandbox-exec stand-in): git
      // metadata unwritable (existing paths AND any new .git/.husky/.githooks), the credential
      // config unreadable, and a HOME toolchain allowed as bin only.
      if (!IS_WIN) {
        writeFileSync(join(root, '.git', 'config'), `${readFileSync(join(root, '.git', 'config'), 'utf8')}[remote "o"]\n\turl = https://u:tok@example.com/r.git\n`);
        const fakeHome = join(base, 'home');
        const toolBin = join(fakeHome, '.cargo', 'bin');
        mkdirSync(toolBin, { recursive: true });
        writeFileSync(join(fakeHome, '.cargo', 'credentials.toml'), 'token = "x"\n');
        writeFileSync(join(toolBin, 'tool'), '#!/bin/sh\n');
        chmodSync(join(toolBin, 'tool'), 0o755);
        const mac = createOsTerminalSandbox({ platform: 'darwin', sandboxExecPath: NODE, hostHomeDir: fakeHome });
        const launch = mac.prepare({ command: 'tool', args: [], cwd: root, root, env: { PATH: `${toolBin}:${process.env.PATH ?? ''}` } });
        try {
          const profile = readFileSync(launch.args[1], 'utf8');
          assert.ok(profile.includes(`(deny file-write* (subpath "${join(root, '.git')}"))`), profile);
          assert.ok(profile.includes(`(deny file-write* (literal "${join(root, 'tools', 'fsmon.sh')}"))`), 'config-run program unwritable');
          assert.ok(profile.includes('/\\.(git|husky|githooks)(/.*)?$"))'), 'new .git/.husky/.githooks anywhere under the root are unwritable');
          assert.ok(profile.includes(`(deny file-read* (literal "${join(root, '.git', 'config')}"))`), 'credential config unreadable (no redacted copy under Seatbelt)');
          assert.ok(profile.includes(`(deny file-write* (subpath "${realpathSync.native(ext)}"))`), 'external git dir unwritable');
          assert.ok(profile.includes(`(allow file-read* (subpath "${toolBin}"))`), 'HOME toolchain bin allowed');
          assert.equal(profile.includes(`(allow file-read* (subpath "${join(fakeHome, '.cargo')}"))`), false, 'never the HOME prefix');
          const allowWs = profile.indexOf(`(allow file-write* (subpath "${root}")`);
          assert.ok(allowWs >= 0 && profile.indexOf('(deny file-write* (regex') > allowWs, 'git denies follow the workspace write allow');
        } finally {
          launch.cleanup?.();
        }
      }
      const fixture = JSON.parse(readFileSync(join(REPO_ROOT, 'packages', 'local-sandbox', 'fixtures', 'sandbox-secret-env-vectors.json'), 'utf8')) as {
        gitConfigCredentialVectors: Array<{ input: string; hasCredentials: boolean }>;
      };
      assert.ok(fixture.gitConfigCredentialVectors.length >= 10);
      for (const v of fixture.gitConfigCredentialVectors) {
        const red = redactGitConfigCredentials(v.input);
        assert.equal(red.redacted, v.hasCredentials, v.input);
        if (v.hasCredentials) assert.equal(redactGitConfigCredentials(red.text).redacted, false, `redaction is complete: ${red.text}`);
      }
    });

    await check('Docker (fake CLI): abort and timeout stop the CONTAINER (docker kill + docker rm -f), remote kill/takeover verify via docker ps; manager takeover with an in-flight command', async () => {
      const backend = createDockerBackendFromEnv(dockerEnv, { dockerCommand, hostIds: { uid: 1000, gid: 1000 } })!;
      rmSync(join(dockerDir, 'docker-log.jsonl'), { force: true });
      // The fake docker rewrites its state file concurrently: re-read a half-written file.
      const running = (): string[] => {
        for (let i = 0; ; i++) {
          try {
            return Object.keys(JSON.parse(existsSync(join(dockerDir, 'docker-state.json')) ? readFileSync(join(dockerDir, 'docker-state.json'), 'utf8') : '{}') as object);
          } catch (err) {
            if (i >= 50) throw err;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          }
        }
      };
      // Abort.
      const ac = new AbortController();
      const p = backend.terminalExecutor!(execReq({ sessionId: 'tcs_dock2', command: 'ls', args: ['HANG'], cwd: '/workspace', hostRoot: ws, signal: ac.signal }));
      assert.ok(await waitFor(() => running().length === 1, 10_000), 'container running');
      const name = running()[0];
      ac.abort();
      const r = await p;
      assert.equal(r.exitStatus, 'aborted');
      const log = readDockerLog(dockerDir).map((e) => e.argv);
      assert.ok(log.some((x) => x[0] === 'kill' && x[1] === name), 'docker kill <name>');
      assert.ok(log.some((x) => x[0] === 'rm' && x[1] === '-f' && x[2] === name), 'docker rm -f <name>');
      assert.ok(await waitFor(() => running().length === 0, 5000), 'container gone');
      const run = log.find((x) => x[0] === 'run')!;
      assert.deepEqual(flagValues(run, '--user'), ['1000:1000'], 'host uid:gid when not root');
      // Timeout.
      rmSync(join(dockerDir, 'docker-log.jsonl'), { force: true });
      const t = await backend.terminalExecutor!(execReq({ sessionId: 'tcs_dock2', command: 'ls', args: ['HANG'], cwd: '/workspace', hostRoot: ws, timeoutMs: 700 }));
      assert.equal(t.exitStatus, 'timed_out');
      assert.equal(t.timedOut, true);
      const log2 = readDockerLog(dockerDir).map((e) => e.argv);
      assert.ok(log2.some((x) => x[0] === 'kill') && log2.some((x) => x[0] === 'rm'), 'timeout stops the container');
      // Remote kill verifies via ps.
      rmSync(join(dockerDir, 'docker-log.jsonl'), { force: true });
      const p3 = backend.terminalExecutor!(execReq({ sessionId: 'tcs_dock3', command: 'ls', args: ['HANG'], cwd: '/workspace', hostRoot: ws }));
      assert.ok(await waitFor(() => running().length === 1, 10_000));
      assert.equal(await backend.remoteKill!('tcs_dock3', new Date().toISOString()), true);
      const log3 = readDockerLog(dockerDir).map((e) => e.argv);
      assert.equal(log3.filter((x) => x[0] === 'ps').length, 2, 'listed before and after');
      assert.ok(log3.some((x) => x[0] === 'ps' && x.includes('label=agent-os.controller-session=tcs_dock3')));
      assert.equal((await p3).exitCode, 137);
      assert.equal(running().length, 0);
      // Manager takeover with an in-flight docker command stops the container.
      rmSync(join(dockerDir, 'docker-log.jsonl'), { force: true });
      const mgr = new UnifiedTargetControllerManager({ getTrustedSignerKeys: signers, terminalExecutor: okExec, getWorkspaceRoot: () => ws, backends: { docker: backend } });
      const { session, grantId } = mgr.startSession({ controllers: ['terminal'], mode: 'native', targetBackend: 'docker', terminalRoot: ws });
      const inflight = mgr.dispatchAction(session.sessionId, { controller: 'terminal', action: 'exec', command: 'ls', args: ['HANG'], grantId });
      assert.ok(await waitFor(() => running().length === 1, 10_000), 'container running under the manager');
      const runArgv = readDockerLog(dockerDir).find((e) => e.argv[0] === 'run')!.argv;
      assert.equal(flagValues(runArgv, '--mount')[0], `type=bind,src=${ws},dst=/workspace`);
      assert.deepEqual(flagValues(runArgv, '--workdir'), ['/workspace']);
      mgr.takeOver(session.sessionId, { inputSource: 'keyboard' });
      await inflight.catch(() => undefined);
      assert.ok(await waitFor(() => running().length === 0, 10_000), 'takeover stopped the container');
      assert.ok(readDockerLog(dockerDir).some((e) => e.argv[0] === 'kill'));
    });

    // -------------------------------------------------------------------- noca
    await check('NOCA backend (real local HTTP server): opt-in only, https or explicit loopback, zero-credential payload, honest kill ack, pause on transport loss, resume with a fresh grant', async () => {
      assert.equal(createNocaBackendFromEnv({}), undefined, 'unset → no backend (501)');
      const errors: string[] = [];
      const onConfigError = (m: string) => errors.push(m);
      assert.equal(createNocaBackendFromEnv({ AGENT_OS_CONTROLLER_NOCA_ENDPOINT: 'http://noca.example.com' }, { onConfigError }), undefined, 'plain http non-loopback refused');
      assert.equal(createNocaBackendFromEnv({ AGENT_OS_CONTROLLER_NOCA_ENDPOINT: 'https://127.0.0.1:9' }, { onConfigError }), undefined, 'loopback without opt-in refused');
      assert.equal(createNocaBackendFromEnv({ AGENT_OS_CONTROLLER_NOCA_ENDPOINT: 'https://169.254.169.254' }, { onConfigError }), undefined, 'metadata refused');
      assert.equal(createNocaBackendFromEnv({ AGENT_OS_CONTROLLER_NOCA_ENDPOINT: 'https://u:p@noca.example.com' }, { onConfigError }), undefined, 'userinfo refused');
      assert.equal(createNocaBackendFromEnv({ AGENT_OS_CONTROLLER_NOCA_ENDPOINT: 'https://noca.example.com', AGENT_OS_CONTROLLER_NOCA_MTLS_CERT_FILE: '/x' }, { onConfigError }), undefined, 'half mTLS refused');
      assert.equal(errors.length, 5);
      assert.ok(createNocaBackendFromEnv({ AGENT_OS_CONTROLLER_NOCA_ENDPOINT: 'https://noca.example.com' }), 'https endpoint accepted');

      const bodies: Array<{ path: string; body: Record<string, unknown>; headers: IncomingMessage['headers'] }> = [];
      let dropNext = false;
      const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
        let raw = '';
        req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
        req.on('end', () => {
          if (dropNext) {
            dropNext = false;
            req.socket.destroy();
            return;
          }
          const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          bodies.push({ path: req.url ?? '', body, headers: req.headers });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if ((req.url ?? '').endsWith('/kill')) res.end(JSON.stringify({ killedOpIds: [] }));
          else res.end(JSON.stringify({ exitCode: 0, stdout: 'remote-ok', exitStatus: 'exited' }));
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as AddressInfo).port;
      try {
        const backend = createNocaBackendFromEnv({ AGENT_OS_CONTROLLER_NOCA_ENDPOINT: `http://127.0.0.1:${port}`, AGENT_OS_CONTROLLER_NOCA_ALLOW_LOOPBACK: '1' }, { onConfigError })!;
        assert.ok(backend, errors.join('; '));
        const req = execReq({ sessionId: 'tcs_noca1', command: 'ls', args: ['-la'], cwd: '/workspace', env: { ...baseEnv(), AGENT_OS_SESSION_TOKEN: 'tok-secret', ANTHROPIC_API_KEY: 'sk-ant-should-not-leave' } });
        const r = await backend.terminalExecutor(req);
        assert.equal(r.exitStatus, 'exited', r.stderr);
        assert.equal(r.stdout, 'remote-ok');
        const sent = bodies[0];
        assert.equal(sent.path, '/v1/sessions/tcs_noca1/actions');
        assert.deepEqual(Object.keys(sent.body.payload as object).sort(), ['args', 'command', 'cwd', 'timeoutMs'], 'only command/args/cwd/timeoutMs leave the host');
        const wire = JSON.stringify(sent);
        for (const leak of ['tok-secret', 'sk-ant-should-not-leave', 'PATH', ws]) assert.equal(wire.includes(leak), false, `no ${leak} on the wire`);
        // Transport loss → paused (backendPaused) and nothing else is sent until a fresh grant.
        dropNext = true;
        const lost = await backend.terminalExecutor(execReq({ sessionId: 'tcs_noca1', command: 'ls', cwd: '/workspace' }));
        assert.equal(lost.exitStatus, 'spawn_error');
        assert.equal(lost.backendPaused, true);
        const n = bodies.length;
        const paused = await backend.terminalExecutor(execReq({ sessionId: 'tcs_noca1', command: 'ls', cwd: '/workspace' }));
        assert.equal(paused.backendPaused, true);
        assert.equal(bodies.length, n, 'paused: nothing dispatched');
        backend.onFreshGrant('tcs_noca1');
        const resumed = await backend.terminalExecutor(execReq({ sessionId: 'tcs_noca1', command: 'ls', cwd: '/workspace' }));
        assert.equal(resumed.exitStatus, 'exited', resumed.stderr);
        // Kill: true only on a real 2xx ack.
        assert.equal(await backend.remoteKill('tcs_noca1', new Date().toISOString()), true);
        assert.equal(bodies.at(-1)?.path, '/v1/sessions/tcs_noca1/kill');
        dropNext = true;
        await assert.rejects(() => backend.remoteKill('tcs_noca2', new Date().toISOString()), 'no ack → throws (unknown), never true');
        // Through the manager: a noca session runs remotely, never on the host.
        const hostRuns: string[] = [];
        const mgr = new UnifiedTargetControllerManager({
          getTrustedSignerKeys: signers,
          terminalExecutor: async () => {
            hostRuns.push('host');
            return { exitCode: 0, signal: null, exitStatus: 'exited', timedOut: false, stdout: '', stderr: '' };
          },
          backends: { 'noca-openshell': backend },
        });
        const s = mgr.startSession({ controllers: ['terminal'], mode: 'native', targetBackend: 'noca-openshell', terminalRoot: '/workspace' });
        const out = await mgr.dispatchAction(s.session.sessionId, { controller: 'terminal', action: 'exec', command: 'ls', args: [], grantId: s.grantId });
        assert.equal(out.result.outcome, 'ok');
        assert.equal(hostRuns.length, 0);
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------- windows vectors
    await check('Windows argv/cwd guard: shared vectors (trailing dots/spaces, ADS, drive-relative, delimiters, 8.3 short names, wildcards, case) — defence in depth', () => {
      const fixture = JSON.parse(readFileSync(join(REPO_ROOT, 'packages', 'local-sandbox', 'fixtures', 'sandbox-secret-env-vectors.json'), 'utf8')) as {
        windowsSecretPathVectors: Array<{ input: string; blocked: boolean }>;
      };
      const vectors = fixture.windowsSecretPathVectors;
      assert.ok(vectors.length >= 60, 'vector set present');
      const mismatches = vectors.filter((v) => (findWindowsSecretPathSegment(v.input) !== null) !== v.blocked);
      assert.deepEqual(mismatches, [], 'every shared vector matches');
      for (const must of ['.env.', '.env .', '.env::$DATA', 'C:.env', 'if=.env', 'ENV~1', '*.env', '.e*']) {
        assert.ok(vectors.some((v) => v.input === must && v.blocked), `fixture covers ${must}`);
      }
      assert.notEqual(findWindowsSecretPathSegment('C:\\REPO\\.ENV'), null, 'case-insensitive');
      assert.throws(() => assertNoWindowsSecretFileAccess(['type', '.env::$DATA'], 'C:\\repo'));
      assert.throws(() => assertNoWindowsSecretFileAccess(['dir'], 'C:\\repo\\.ssh'));
      assert.doesNotThrow(() => assertNoWindowsSecretFileAccess(['node', 'src\\*.ts', 'user@example.com'], 'C:\\repo'));
      // 8.3 false positives fixed in the re-review: an empty / non-generated stem is not a short name.
      for (const ok of ['@~1', 'HEAD~1', 'HEAD@~1', 'local~1', 'e~2', 'n~1', 'origin/main~2']) {
        assert.ok(vectors.some((v) => v.input === ok && !v.blocked), `fixture pins ${ok} as allowed`);
      }
      assert.doesNotThrow(() => assertNoWindowsSecretFileAccess(['git', 'reset', '@~1'], 'C:\\repo'));
      assert.doesNotThrow(() => assertNoWindowsSecretFileAccess(['git', 'log', 'HEAD~1', 'local~1', 'e~2'], 'C:\\repo'));
      for (const bad of ['ENV~1', 'EN1A2B~1', 'GIT-C~10', 'en*~3']) assert.notEqual(findWindowsSecretPathSegment(bad), null, `${bad} still blocked`);
    });

    // -------------------------------------------------------------------- real panel
    await check('REAL Panel: status reports the actual terminal sandbox and proxy-scope allowlist; local terminal sessions run sandboxed (paired operator, .env masked, scopes enforced) or are refused with 501 SANDBOX_UNAVAILABLE', async () => {
      const userData = join(tmpDir, 'ud');
      mkdirSync(userData, { recursive: true });
      const port = 5100 + Math.floor(Math.random() * 500);
      const expected = createOsTerminalSandbox().status;
      const panel = bootPanel(port, {
        AGENT_OS_USER_DATA_DIR: userData,
        AGENT_OS_ACTIVE_WORKSPACE_DIR: ws,
        AGENT_OS_WORKBENCH_TRUSTED_SIGNERS: pub,
        AGENT_OS_CONTROLLER_PROXY_SCOPES: 'https://api.example.com, https://models.example.org',
      });
      try {
        await waitForPanel(port, panel);
        const st = await api(port, 'GET', '/api/isolation/proxy/status');
        assert.equal(st.status, 200);
        const tsb = st.json.terminalSandbox as { driver: string; available: boolean; filesystemConfined: boolean };
        assert.equal(tsb.driver, expected.driver, `Panel reports the host's real sandbox (${expected.detail})`);
        assert.equal(tsb.filesystemConfined, expected.filesystemConfined);
        assert.deepEqual(st.json.proxyScopesAllowlist, ['https://api.example.com', 'https://models.example.org']);

        const re = /\/workbench\/pair#code=(aosop_[0-9a-f]{32})/;
        assert.ok(await waitFor(() => re.test(panel.stdoutText()), 20_000), 'pairing link on stdout');
        const code = re.exec(panel.stdoutText())![1];
        const origin = `http://127.0.0.1:${port}`;
        const paired = await api(port, 'POST', '/api/workbench/operator/pair', { code }, { Origin: origin });
        assert.equal(paired.status, 200, paired.text);
        const secret = typeof paired.json.operatorSession === 'string' ? paired.json.operatorSession : '';
        assert.match(secret, /^aosop_[0-9a-f]{64}$/, 'operator session secret returned once by the pairing POST');
        assert.equal(paired.setCookie.includes('agent_os_op'), false, 'pairing sets no operator cookie');
        const op = { 'X-Agent-OS-Operator-Session': secret, Origin: origin };
        const start = (body: Record<string, unknown>) => api(port, 'POST', '/api/controllers/session/start', { controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox', ...body }, op);

        const notAllowed = await start({ proxyScopes: ['https://evil.example.com'] });
        assert.equal(notAllowed.status, 400, notAllowed.text);
        const httpScope = await start({ proxyScopes: ['http://api.example.com'] });
        assert.equal(httpScope.status, 400, httpScope.text);
        const rootRefused = await start({ terminalRoot: parsePath(ws).root });
        assert.equal(rootRefused.status, 400, rootRefused.text);

        if (!expected.available) {
          const r = await start({});
          assert.equal(r.status, 501, r.text);
          assert.equal(r.json.code, TERMINAL_SANDBOX_UNAVAILABLE_CODE);
          assert.equal(typeof r.json.error, 'string');
          return;
        }
        const started = await start({ proxyScopes: ['https://api.example.com'] });
        assert.equal(started.status, 201, started.text);
        const sid = (started.json.session as { sessionId: string }).sessionId;
        const grantId = started.json.grantId as string;
        if (!existsSync(join(ws, 'probe-fs.cjs'))) return; // the in-sandbox probe is written by the bwrap checks
        const act = await api(port, 'POST', `/api/controllers/session/${sid}/action`, {
          controller: 'terminal',
          action: 'exec',
          command: 'node',
          args: ['probe-fs.cjs', join(outside, 'secret.txt'), homedir()],
          grantId,
        });
        assert.equal(act.status, 200, act.text);
        const res = act.json.result as { outcome: string; summary: string };
        assert.equal(res.outcome, 'ok', act.text);
        // The HTTP result carries the (redacted) output in its summary, after the command line.
        const out = JSON.parse(res.summary.slice(res.summary.indexOf('\n') + 1).trim()) as Record<string, string>;
        assert.notEqual(out.env.startsWith('READ:'), true, 'Panel terminal: .env masked');
        assert.equal(out.outside, 'ENOENT', 'Panel terminal: outside the workspace is absent');
        assert.equal(act.text.includes('sk-ws-secret-value'), false);
      } finally {
        await stopPanel(panel);
      }
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\nverify-phase37-isolation-sandbox: ${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
