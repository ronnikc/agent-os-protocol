// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 fix wave — Panel-managed local model servers, end to end over HTTP.
 *
 * Boots the REAL local Panel twice (temp AGENT_OS_USER_DATA_DIR / AGENT_OS_ACTIVE_WORKSPACE_DIR):
 *   1. Without a model server binary: `GET /api/forge/servers` says unconfigured and
 *      `POST /api/forge/servers/start` is an honest 501 `FORGE_MODEL_SERVER_UNAVAILABLE` (never a
 *      fabricated record), after strict body validation (client digests, unknown fields, invalid
 *      JSON, cross-origin all refused).
 *   2. With `AGENT_OS_FORGE_MODEL_SERVER_BIN` pointing at a tiny real OpenAI-compatible server
 *      (agent-os/scripts/fixtures/forge-fake-model-server.mjs): the Panel spawns it on a port it
 *      chose, computes the artifact SHA-256 itself, reports it `running` only once `/v1/models`
 *      lists the alias, verifies its identity (also via `localhost`), refuses a foreign server on
 *      another port, refuses a foreign server that takes over the port (crash hand-off and, on
 *      Linux, a live child that stopped listening), records a crash as `exited`, kills the process
 *      on stop, and kills every live server when the Panel exits.
 *   3. Orphan reaping: a Panel that is SIGKILLed (Windows: `taskkill /F` on the Panel only) leaves
 *      its server running; the next Panel boot on the same state dir reaps it from the durable
 *      ledger (identity = start time + executable) and frees the port, but never kills a live pid
 *      whose recorded start time does not match (a reused pid) or whose owner is still running.
 * Plus unit checks of the port-ownership / process-identity tools behind the injectable command
 * runner (macOS `lsof`, Windows `Get-NetTCPConnection` + `netstat`, `ps`, CIM) with canned outputs,
 * and the supervisor failing closed when the tool is unavailable.
 *
 * Endpoint identity on the real host: `verified_managed_server` is asserted on Linux (procfs) and
 * Windows (`Get-NetTCPConnection` / `netstat`), and on macOS when `lsof` is present; the check is
 * skipped with a printed reason only when the OS tool is genuinely absent.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect as netConnect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ManagedModelServerLedgerStore,
  ManagedModelServerSupervisor,
  WINDOWS_PORT_OWNER_SCRIPT,
  WINDOWS_PROCESS_IDENTITY_SCRIPT,
  managedModelServerLedgerDir,
  parseDarwinPsIdentity,
  listenerAcceptsLoopbackV4,
  parseNetstatListeners,
  parseProcNetTcpListeners,
  parseWindowsProcessIdentity,
  proveLoopbackPortOwnership,
  readManagedModelServerLedger,
  readProcessIdentity,
  type ManagedModelServerLedger,
  type ProcessCommandResult,
  type ProcessCommandRunner,
} from '@agent-os/providers';
import { pruneServerIdentities, startServerPolling } from '../../apps/workbench-ui/src/views/forge-servers-state.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const NODE = process.execPath;
const FAKE_SERVER = join(REPO_ROOT, 'agent-os', 'scripts', 'fixtures', 'forge-fake-model-server.mjs');
const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';
const LEDGER_FILE = 'model-servers.ledger.json';

/** Whether this host has the OS tool the port-ownership proof needs (null = available). */
function ownershipToolMissing(): string | null {
  if (IS_LINUX) return existsSync('/proc/net/tcp') ? null : '/proc/net/tcp is not readable';
  if (IS_WIN) {
    const root = process.env.SystemRoot ?? 'C:\\Windows';
    const ps = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const ns = join(root, 'System32', 'NETSTAT.EXE');
    return existsSync(ps) || existsSync(ns) ? null : `neither ${ps} nor ${ns} exists`;
  }
  if (process.platform === 'darwin') {
    return ['/usr/sbin/lsof', '/usr/bin/lsof'].some((p) => existsSync(p)) ? null : 'lsof is not installed';
  }
  return `no port-ownership proof is implemented for ${process.platform}`;
}

/** Canned command runner: records every call, answers from `respond`. */
function cannedRunner(respond: (file: string, args: readonly string[], env: Record<string, string>) => ProcessCommandResult): {
  runner: ProcessCommandRunner;
  calls: Array<{ file: string; args: readonly string[]; env: Record<string, string>; timeoutMs: number }>;
} {
  const calls: Array<{ file: string; args: readonly string[]; env: Record<string, string>; timeoutMs: number }> = [];
  return {
    calls,
    runner: async (file, args, options) => {
      calls.push({ file, args: [...args], env: { ...(options.env ?? {}) }, timeoutMs: options.timeoutMs });
      return respond(file, args, options.env ?? {});
    },
  };
}
const ok = (stdout: string): ProcessCommandResult => ({ exitCode: 0, stdout, stderr: '' });

let passed = 0;
let failed = 0;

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

interface ApiResponse {
  status: number;
  text: string;
  json: Record<string, unknown>;
}

function api(port: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<ApiResponse> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...headers,
        },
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
            // non-JSON body
          }
          resolveReq({ status: res.statusCode ?? 0, text, json });
        });
      },
    );
    req.on('error', rejectReq);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function expectErr(r: ApiResponse, status: number, code: string, label: string): void {
  assert.equal(r.status, status, `${label}: status ${r.status} body ${r.text.slice(0, 300)}`);
  assert.equal(r.json.code, code, `${label}: code ${String(r.json.code)} body ${r.text.slice(0, 300)}`);
  assert.equal(typeof r.json.error, 'string', `${label}: error message`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitFor(pred: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return pred();
}

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const p = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => res(p));
    });
  });
}

function bootPanel(port: number, env: Record<string, string>): ChildProcess {
  const tsxCli = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  return spawn(NODE, [tsxCli, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', String(port)], {
    cwd: REPO_ROOT,
    env: { ...process.env, AGENT_OS_PANEL_NO_OPEN: '1', ...env },
    stdio: 'ignore',
    windowsHide: true,
  });
}

/**
 * The Panel run directly under Node with the tsx loader (no tsx CLI wrapper process), so the pid we
 * hold IS the Panel and a SIGKILL skips every shutdown path.
 */
function bootPanelDirect(port: number, env: Record<string, string>): ChildProcess {
  return spawn(NODE, ['--import', 'tsx', join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', String(port)], {
    cwd: REPO_ROOT,
    env: { ...process.env, AGENT_OS_PANEL_NO_OPEN: '1', ...env },
    stdio: 'ignore',
    windowsHide: true,
  });
}

/** True when 127.0.0.1:port can be bound (nothing listens there). */
function portBindable(port: number): Promise<boolean> {
  return new Promise((res) => {
    const srv = createServer();
    srv.once('error', () => res(false));
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => srv.close(() => res(true)));
  });
}

async function waitForPanel(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Panel server exited early with code ${child.exitCode}`);
    try {
      const res = await api(port, 'GET', '/api/forge/servers');
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for Panel server on port ${port}`);
}

async function stopPanel(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resExit) => {
    const t = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resExit();
    }, 10_000);
    child.once('exit', () => {
      clearTimeout(t);
      resExit();
    });
  });
}

/** A foreign (not Panel-spawned) OpenAI-compatible server on `port` serving `alias`. */
async function startForeign(port: number, modelFile: string, alias: string): Promise<ChildProcess> {
  const child = spawn(NODE, [FAKE_SERVER, '--model', modelFile, '--host', '127.0.0.1', '--port', String(port), '--alias', alias], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const up = await waitFor(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/v1/models`);
      return r.ok;
    } catch {
      return false;
    }
  }, 10_000);
  assert.ok(up, `foreign server on ${port} came up`);
  return child;
}

type ServerRecord = { serverId: string; pid: number; port: number; baseUrl: string; state: string; artifactDigest: string; modelId: string; modelPath: string; error?: string };

async function serverState(port: number, serverId: string): Promise<ServerRecord | undefined> {
  const r = await api(port, 'GET', '/api/forge/servers');
  return (r.json.servers as ServerRecord[] | undefined)?.find((s) => s.serverId === serverId);
}

async function waitState(port: number, serverId: string, states: string[], ms = 20_000): Promise<ServerRecord> {
  let last: ServerRecord | undefined;
  await waitFor(async () => {
    last = await serverState(port, serverId);
    return Boolean(last && states.includes(last.state));
  }, ms);
  assert.ok(last && states.includes(last.state), `server ${serverId} reached ${states.join('|')} (last: ${last?.state} ${last?.error ?? ''})`);
  return last!;
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-forge-managed-server — Panel-spawned model servers over HTTP\n');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-forge-msrv-'));
  const wsDir = join(tmp, 'ws');
  const storeDir = join(tmp, 'models');
  const outsideDir = join(tmp, 'outside');
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(storeDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const modelFile = join(storeDir, 'tiny-model.gguf');
  writeFileSync(modelFile, Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(4096, 7)]));
  const modelSha = createHash('sha256').update(readFileSync(modelFile)).digest('hex');
  const outsideFile = join(outsideDir, 'secret.gguf');
  writeFileSync(outsideFile, 'GGUF-outside');
  let linkInStore: string | null = join(storeDir, 'escape.gguf');
  try {
    symlinkSync(outsideFile, linkInStore);
  } catch {
    linkInStore = null; // symlinks may need privileges on Windows
  }

  const foreign: ChildProcess[] = [];
  let panel: ChildProcess | undefined;
  const baseEnv = {
    AGENT_OS_USER_DATA_DIR: join(tmp, 'ud'),
    AGENT_OS_ACTIVE_WORKSPACE_DIR: wsDir,
    AGENT_OS_FORGE_MODEL_STORE: storeDir,
  };

  try {
    // ---------------------------------------------------------------------------------------------
    await check('macOS lsof port proof: fixed argv, pid / process-group owners, foreign, none, tool missing', async () => {
      const port = 43125;
      const darwin = (out: ProcessCommandResult) => cannedRunner(() => out);
      let c = darwin(ok('p501\ng501\n'));
      let r = await proveLoopbackPortOwnership(port, 501, { platform: 'darwin', runner: c.runner });
      assert.deepEqual({ status: r.status, method: r.method }, { status: 'owned', method: 'lsof' });
      assert.equal(c.calls.length, 1);
      assert.match(c.calls[0]!.file, /lsof$/);
      assert.deepEqual(c.calls[0]!.args, ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpgn']);
      assert.equal(c.calls[0]!.env.LC_ALL, 'C');
      // A wrapper's server grandchild in the child's process group counts as the child.
      c = darwin(ok('p777\ng501\n'));
      assert.equal((await proveLoopbackPortOwnership(port, 501, { platform: 'darwin', runner: c.runner })).status, 'owned');
      c = darwin(ok('p501\ng501\np900\ng900\n'));
      r = await proveLoopbackPortOwnership(port, 501, { platform: 'darwin', runner: c.runner });
      assert.equal(r.status, 'foreign');
      assert.deepEqual(r.listenerPids, [501, 900]);
      // Only sockets that can accept 127.0.0.1 count: a [::1] listener is not a rival, a wildcard is.
      c = darwin(ok(`p501\ng501\nf10\nn127.0.0.1:${port}\np900\ng900\nf11\nn[::1]:${port}\n`));
      r = await proveLoopbackPortOwnership(port, 501, { platform: 'darwin', runner: c.runner });
      assert.deepEqual({ status: r.status, listenerPids: r.listenerPids }, { status: 'owned', listenerPids: [501] });
      c = darwin(ok(`p501\ng501\nf10\nn127.0.0.1:${port}\np900\ng900\nf11\nn*:${port}\n`));
      assert.equal((await proveLoopbackPortOwnership(port, 501, { platform: 'darwin', runner: c.runner })).status, 'foreign');
      c = darwin(ok(`p900\ng900\nf11\nn[::1]:${port}\n`));
      assert.equal((await proveLoopbackPortOwnership(port, 501, { platform: 'darwin', runner: c.runner })).status, 'none', 'only a [::1] listener: nothing serves 127.0.0.1');
      c = darwin({ exitCode: 1, stdout: '', stderr: '' });
      assert.equal((await proveLoopbackPortOwnership(port, 501, { platform: 'darwin', runner: c.runner })).status, 'none');
      c = darwin({ exitCode: 1, stdout: '', stderr: 'lsof: WARNING: can\'t stat()' });
      assert.equal((await proveLoopbackPortOwnership(port, 501, { platform: 'darwin', runner: c.runner })).status, 'unavailable');
      c = darwin({ exitCode: null, stdout: '', stderr: '', error: 'ENOENT' });
      r = await proveLoopbackPortOwnership(port, 501, { platform: 'darwin', runner: c.runner });
      assert.equal(r.status, 'unavailable');
      assert.match(String(r.reason), /ENOENT/);
    });

    await check('Windows port proof: constant PowerShell script (port via env), tree owners, stale parent, netstat fallback', async () => {
      const port = 43126;
      const calls: string[] = [];
      let r = await proveLoopbackPortOwnership(port, 4242, {
        platform: 'win32',
        runner: cannedRunner((file, args, env) => {
          calls.push(file);
          assert.match(file, /powershell\.exe$/i);
          assert.deepEqual(args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
          const script = Buffer.from(String(args[5]), 'base64').toString('utf16le');
          assert.equal(script, WINDOWS_PORT_OWNER_SCRIPT, 'the script text is a constant');
          assert.ok(!script.includes(String(port)), 'the port is never interpolated into the script');
          assert.match(script, /Get-NetTCPConnection -LocalPort \$port -State Listen/);
          assert.equal(env.AGENT_OS_QUERY_PORT, String(port));
          assert.equal(env.AGENT_OS_QUERY_PID, '4242');
          return ok('L 127.0.0.1 4242:0\r\nOK\r\n');
        }).runner,
      });
      assert.deepEqual({ status: r.status, method: r.method }, { status: 'owned', method: 'get-nettcpconnection' });
      assert.equal(calls.length, 1);
      // Listener 5000 is a descendant of 4242 (parent created first): owned.
      r = await proveLoopbackPortOwnership(port, 4242, { platform: 'win32', runner: cannedRunner(() => ok('L 127.0.0.1 5000:200 4242:100\nOK\n')).runner });
      assert.equal(r.status, 'owned');
      // A stale ParentProcessId (the "parent" was created after the listener) is not ownership.
      r = await proveLoopbackPortOwnership(port, 4242, { platform: 'win32', runner: cannedRunner(() => ok('L 127.0.0.1 5000:100 4242:200\nOK\n')).runner });
      assert.equal(r.status, 'foreign');
      r = await proveLoopbackPortOwnership(port, 4242, { platform: 'win32', runner: cannedRunner(() => ok('L 127.0.0.1 4242:0\nL 0.0.0.0 6000:5 4:1\nOK\n')).runner });
      assert.equal(r.status, 'foreign');
      assert.deepEqual(r.listenerPids, [4242, 6000]);
      r = await proveLoopbackPortOwnership(port, 4242, { platform: 'win32', runner: cannedRunner(() => ok('OK\n')).runner });
      assert.equal(r.status, 'none');
      // A listener on ::1 cannot take a connection to 127.0.0.1 (same rule as Linux procfs); :: can.
      r = await proveLoopbackPortOwnership(port, 4242, { platform: 'win32', runner: cannedRunner(() => ok('L 127.0.0.1 4242:0\r\nL ::1 6000:5 4:1\r\nOK\r\n')).runner });
      assert.deepEqual({ status: r.status, listenerPids: r.listenerPids }, { status: 'owned', listenerPids: [4242] });
      r = await proveLoopbackPortOwnership(port, 4242, { platform: 'win32', runner: cannedRunner(() => ok('L 127.0.0.1 4242:0\r\nL :: 6000:5 4:1\r\nOK\r\n')).runner });
      assert.equal(r.status, 'foreign');
      for (const [addr, accepts] of [['127.0.0.1', true], ['0.0.0.0', true], ['::', true], ['[::]', true], ['*', true], ['::ffff:127.0.0.1', true], ['::1', false], ['[::1]', false], ['192.168.1.5', false], ['fe80::1%12', false]] as const) {
        assert.equal(listenerAcceptsLoopbackV4(addr), accepts, addr);
      }
      // Truncated output (no OK sentinel) is not trusted: falls back to netstat.
      const netstat = [
        '',
        'Active Connections',
        '',
        '  Proto  Local Address          Foreign Address        State           PID',
        `  TCP    127.0.0.1:${port}        0.0.0.0:0              LISTENING       4242`,
        `  TCP    127.0.0.1:${port}        127.0.0.1:51000        ESTABLISHED     4242`,
        `  TCP    127.0.0.1:51000        127.0.0.1:${port}        ESTABLISHED     999`,
        `  TCP    0.0.0.0:${port + 1}         0.0.0.0:0              ABHÖREN         888`,
        `  TCP    [::1]:${port}            [::]:0                 LISTENING       999`,
      ].join('\r\n');
      const seen: Array<{ file: string; args: readonly string[] }> = [];
      r = await proveLoopbackPortOwnership(port, 4242, {
        platform: 'win32',
        runner: cannedRunner((file, args) => {
          seen.push({ file, args });
          return /powershell/i.test(file) ? { exitCode: 3, stdout: '', stderr: '' } : ok(netstat);
        }).runner,
      });
      assert.deepEqual({ status: r.status, method: r.method }, { status: 'owned', method: 'netstat' });
      assert.match(seen[1]!.file, /netstat\.exe$/i);
      assert.deepEqual(seen[1]!.args, ['-ano', '-p', 'TCP']);
      assert.deepEqual(parseNetstatListeners(netstat, port + 1), [{ address: '0.0.0.0', pid: 888 }], 'localized LISTENING state is recognised');
      r = await proveLoopbackPortOwnership(port + 1, 4242, {
        platform: 'win32',
        runner: cannedRunner((file) => (/powershell/i.test(file) ? ok('L 127.0.0.1 4242:0\n') : ok(netstat))).runner,
      });
      assert.equal(r.status, 'foreign', 'netstat fallback: another pid is foreign');
      r = await proveLoopbackPortOwnership(port, 4242, {
        platform: 'win32',
        runner: cannedRunner(() => ({ exitCode: null, stdout: '', stderr: '', error: 'ENOENT' })).runner,
      });
      assert.equal(r.status, 'unavailable', 'both tools missing: unavailable (fail closed)');
    });

    await check('Process identity tools: ps lstart/comm (macOS) and CIM CreationDate (Windows) parsing and argv', async () => {
      assert.deepEqual(parseDarwinPsIdentity('Sat Dec 19 10:00:01 2026     /opt/homebrew/bin/node\n'), {
        startIdentity: 'lstart:Sat Dec 19 10:00:01 2026',
        executable: '/opt/homebrew/bin/node',
      });
      assert.equal(parseDarwinPsIdentity('garbage'), null);
      assert.deepEqual(parseWindowsProcessIdentity('T 639012345678901234\r\nE C:\\Program Files\\nodejs\\node.exe\r\n'), {
        startIdentity: 'win:639012345678901234',
        executable: 'C:\\Program Files\\nodejs\\node.exe',
      });
      assert.equal(parseWindowsProcessIdentity('T 0\nE x'), null);
      const mac = cannedRunner(() => ok('Sat Dec 19 10:00:01 2026 /nonexistent/node\n'));
      const macId = await readProcessIdentity(321, { platform: 'darwin', runner: mac.runner });
      assert.equal(macId.startIdentity, 'lstart:Sat Dec 19 10:00:01 2026');
      assert.deepEqual(mac.calls[0]!.args, ['-p', '321', '-o', 'lstart=', '-o', 'comm=']);
      assert.equal(mac.calls[0]!.env.TZ, 'UTC');
      const win = cannedRunner(() => ok('T 42\nE C:\\x\\node.exe\n'));
      const winId = await readProcessIdentity(321, { platform: 'win32', runner: win.runner });
      assert.equal(winId.startIdentity, 'win:42');
      assert.equal(win.calls[0]!.env.AGENT_OS_QUERY_PID, '321');
      assert.equal(Buffer.from(String(win.calls[0]!.args[5]), 'base64').toString('utf16le'), WINDOWS_PROCESS_IDENTITY_SCRIPT, 'constant script; the pid only travels in the environment');
      const gone = await readProcessIdentity(321, { platform: 'win32', runner: cannedRunner(() => ({ exitCode: 4, stdout: '', stderr: '' })).runner });
      assert.deepEqual(gone, { startIdentity: null, executable: null });
      if (IS_LINUX) {
        const self = await readProcessIdentity(process.pid);
        assert.match(String(self.startIdentity), /^linux:[0-9a-f-]+:\d+$/);
        assert.equal(self.executable, realpathSync(process.execPath));
      }
    });

    await check('Supervisor: verified only with a port proof (canned lsof / Get-NetTCPConnection); tool missing -> not verified', async () => {
      // A real child on this host, verified through the OTHER platforms' code paths via the runner seam.
      const cases: Array<{ platform: NodeJS.Platform; respond: (pid: number) => ProcessCommandResult; expect: string | null }> = [
        { platform: 'darwin', respond: (pid) => ok(`p${pid}\ng${pid}\n`), expect: 'lsof' },
        { platform: 'win32', respond: (pid) => ok(`L 127.0.0.1 ${pid}:0\nOK\n`), expect: 'get-nettcpconnection' },
        { platform: 'darwin', respond: () => ({ exitCode: null, stdout: '', stderr: '', error: 'ENOENT' }), expect: null },
        { platform: 'win32', respond: () => ({ exitCode: null, stdout: '', stderr: '', error: 'ENOENT' }), expect: null },
      ];
      for (const tc of cases) {
        let childPid = 0;
        const sup = new ManagedModelServerSupervisor({
          binaryPath: FAKE_SERVER,
          startupTimeoutMs: 15_000,
          processTools: { platform: tc.platform, runner: async () => tc.respond(childPid) },
        });
        try {
          const { record, ready } = await sup.start({ modelPath: modelFile, modelId: 'tiny', artifactDigest: modelSha, artifactKind: 'file' });
          childPid = record.pid;
          await ready;
          const id = await sup.verifyIdentity(record.baseUrl, 'tiny');
          if (tc.expect) {
            assert.equal(id.ok, true, `${tc.platform}: ${id.reason}`);
            assert.equal(id.portOwnership, tc.expect);
          } else {
            assert.equal(id.ok, false, `${tc.platform}: tool missing must not verify`);
            assert.match(String(id.reason), /could not be proven/);
          }
        } finally {
          await sup.shutdown();
        }
      }
    });

    await check('procfs port proof: tcp6 [::] and ::ffff:127.0.0.1 listeners count, ::1 does not; accepted sockets only with includeAccepted', async () => {
      const port = 8080; // 1F90
      const hdr = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
      const row = (local: string, remote: string, st: string, inode: string) =>
        `   0: ${local} ${remote} ${st} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`;
      const v4 =
        hdr +
        row('0100007F:1F90', '00000000:0000', '0A', '111') + // 127.0.0.1 LISTEN
        row('0100007F:1F90', '0100007F:C350', '01', '112') + // accepted, held
        row('0100007F:1F90', '0100007F:C351', '06', '0') + // TIME_WAIT (no inode)
        row('0100007F:C350', '0100007F:1F90', '01', '113') + // our client side: other local port
        row('0101A8C0:1F90', '00000000:0000', '0A', '114'); // 192.168.1.1: cannot take a 127.0.0.1 connection
      const v6 =
        hdr +
        row('00000000000000000000000000000000:1F90', '00000000000000000000000000000000:0000', '0A', '221') + // [::]
        row('0000000000000000FFFF00000100007F:1F90', '00000000000000000000000000000000:0000', '0A', '222') + // ::ffff:127.0.0.1
        row('00000000000000000000000001000000:1F90', '00000000000000000000000000000000:0000', '0A', '223'); // ::1
      assert.deepEqual([...parseProcNetTcpListeners(v4, port)].sort(), ['111']);
      assert.deepEqual([...parseProcNetTcpListeners(v4, port, { v6Text: v6 })].sort(), ['111', '221', '222']);
      assert.deepEqual([...parseProcNetTcpListeners(v4, port, { v6Text: v6, includeAccepted: true })].sort(), ['111', '112', '221', '222']);
    });

    if (IS_LINUX) {
      await check('Linux: SO_REUSEPORT co-listener is foreign while bound, and still foreign through a connection it accepted after dropping its listener', async () => {
        const reuse = await new Promise<string | null>((res) => {
          const a = createServer();
          a.once('error', (e) => res(e.message));
          try {
            a.listen({ port: 0, host: '127.0.0.1', reusePort: true }, () => a.close(() => res(null)));
          } catch (e) {
            res(e instanceof Error ? e.message : String(e));
          }
        });
        if (reuse) {
          console.log(`    (skipped: SO_REUSEPORT unavailable here: ${reuse})`);
          return;
        }
        const sup = new ManagedModelServerSupervisor({ binaryPath: FAKE_SERVER, startupTimeoutMs: 20_000, passEnv: ['FORGE_FAKE_REUSEPORT'] });
        const sockets: Socket[] = [];
        let co: ChildProcess | undefined;
        try {
          process.env.FORGE_FAKE_REUSEPORT = '1';
          let started;
          try {
            started = await sup.start({ modelPath: modelFile, modelId: 'tiny', artifactDigest: modelSha, artifactKind: 'file' });
          } finally {
            delete process.env.FORGE_FAKE_REUSEPORT;
          }
          const rec = await started.ready;
          assert.equal((await sup.proveListenerOwnership(rec.serverId)).status, 'owned');
          // Co-listener: binds the child's port with SO_REUSEPORT, accepts ONE connection, then closes
          // its listening socket but keeps the accepted connection (it is the one answering).
          const coSrc =
            "const net=require('net');const port=Number(process.argv[process.argv.length-1]);" +
            "const srv=net.createServer((s)=>{s.on('error',()=>{});if(srv.listening){srv.close();process.stdout.write('accepted\\n');}});" +
            "srv.listen({port,host:'127.0.0.1',reusePort:true},()=>process.stdout.write('listening\\n'));setInterval(()=>{},1e6);";
          co = spawn(NODE, ['-e', coSrc, String(rec.port)], { stdio: ['ignore', 'pipe', 'inherit'] });
          let coOut = '';
          co.stdout!.on('data', (d: Buffer) => {
            coOut += d.toString('utf8');
          });
          assert.ok(await waitFor(() => coOut.includes('listening'), 10_000), 'co-listener bound the managed port (SO_REUSEPORT)');
          const whileBound = await sup.proveListenerOwnership(rec.serverId);
          assert.equal(whileBound.status, 'foreign', JSON.stringify(whileBound));
          // Connect until the kernel hands one connection to the co-listener.
          for (let i = 0; i < 400 && !coOut.includes('accepted'); i++) {
            const sock = netConnect({ port: rec.port, host: '127.0.0.1' });
            sock.on('error', () => undefined);
            sockets.push(sock);
            await new Promise((r) => setTimeout(r, 10));
          }
          assert.ok(await waitFor(() => coOut.includes('accepted'), 5000), 'the co-listener accepted a connection');
          // Its listener is gone: a listener-only proof is blind to it ...
          assert.ok(
            await waitFor(async () => (await proveLoopbackPortOwnership(rec.port, rec.pid)).status === 'owned', 5000),
            'listener-only proof sees only the child listening again',
          );
          // ... but the per-call proof still finds the connection it accepted.
          const accepted = await sup.proveListenerOwnership(rec.serverId);
          assert.equal(accepted.status, 'foreign', JSON.stringify(accepted));
          assert.match(String(accepted.reason), /accepted/);
          // Gone: the child owns the port again (no false positive from closed / TIME_WAIT sockets).
          for (const sck of sockets) sck.destroy();
          const exited = new Promise((r) => co!.once('exit', r));
          co.kill('SIGKILL');
          await exited;
          assert.ok(
            await waitFor(async () => (await sup.proveListenerOwnership(rec.serverId)).status === 'owned', 5000),
            'owned again once the co-listener is gone',
          );
        } finally {
          for (const sck of sockets) sck.destroy();
          if (co && co.exitCode === null) co.kill('SIGKILL');
          await sup.shutdown();
        }
      });
    }

    await check('Supervisor: concurrent starts cannot exceed maxServers; a failed start releases its slot', async () => {
      const sup = new ManagedModelServerSupervisor({ binaryPath: FAKE_SERVER, maxServers: 2, startupTimeoutMs: 20_000 });
      try {
        const results = await Promise.allSettled(
          Array.from({ length: 6 }, (_, i) => sup.start({ modelPath: modelFile, modelId: `m${i}`, artifactDigest: modelSha, artifactKind: 'file' })),
        );
        const ok = results.filter((r) => r.status === 'fulfilled');
        const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        assert.equal(ok.length, 2, 'exactly maxServers starts succeed');
        assert.equal(refused.length, 4);
        for (const r of refused) assert.equal((r.reason as { code?: string }).code, 'FORGE_MODEL_SERVER_LIMIT');
        await Promise.all(ok.map((r) => (r as PromiseFulfilledResult<{ ready: Promise<unknown> }>).value.ready));
        assert.equal(sup.list().filter((x) => x.state === 'running').length, 2);
      } finally {
        await sup.shutdown();
      }
      // maxServers = 1: a start that fails after reserving (port already bound) must free the slot.
      const squat = createServer();
      await new Promise<void>((res) => squat.listen(0, '127.0.0.1', () => res()));
      const squatPort = (squat.address() as { port: number }).port;
      let useSquat = true;
      const one = new ManagedModelServerSupervisor({
        binaryPath: FAKE_SERVER,
        maxServers: 1,
        startupTimeoutMs: 20_000,
        allocatePort: async () => (useSquat ? squatPort : freePort()),
      });
      try {
        await assert.rejects(
          one.start({ modelPath: modelFile, modelId: 'a', artifactDigest: modelSha, artifactKind: 'file' }),
          (err: { code?: string }) => err.code === 'FORGE_MODEL_SERVER_PORT_IN_USE',
        );
        useSquat = false;
        const { ready } = await one.start({ modelPath: modelFile, modelId: 'b', artifactDigest: modelSha, artifactKind: 'file' });
        await ready;
        await assert.rejects(
          one.start({ modelPath: modelFile, modelId: 'c', artifactDigest: modelSha, artifactKind: 'file' }),
          (err: { code?: string }) => err.code === 'FORGE_MODEL_SERVER_LIMIT',
        );
      } finally {
        await one.shutdown();
        squat.close();
      }
    });

    await check('Ledger: concurrent writers in separate processes (Panels sharing one user-data dir) and a reaper lose no entries', async () => {
      const dir = mkdtempSync(join(tmp, 'ledger-race-'));
      const ledgerPath = join(dir, LEDGER_FILE);
      const store = new ManagedModelServerLedgerStore(ledgerPath);
      // Pre-existing state: two resolved orphans (one legacy row, one per-entry file) the reaper
      // deletes, and one kept legacy row and one kept file it must not touch.
      const seed = (serverId: string) => ({
        serverId,
        pid: 4_000_000,
        pgid: null,
        port: 1,
        binary: '/x',
        executable: '/x',
        startIdentity: null,
        modelId: 'seed',
        startedAt: new Date().toISOString(),
        ownerPid: 1,
        ownerStartIdentity: null,
        bootId: 'seed-boot',
      });
      writeFileSync(ledgerPath, JSON.stringify({ schemaVersion: 1, entries: [seed('msrv_legacygone'), seed('msrv_legacykept')] }));
      store.put(seed('msrv_filegone'));
      store.put(seed('msrv_filekept'));
      const writers = 6;
      const count = 60;
      const fixture = join(REPO_ROOT, 'agent-os', 'scripts', 'fixtures', 'forge-ledger-writer.ts');
      const run = (args: string[]) =>
        new Promise<{ code: number | null; out: string; err: string }>((res) => {
          const c = spawn(NODE, ['--import', 'tsx', fixture, ...args], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
          let out = '';
          let err = '';
          c.stdout!.on('data', (d: Buffer) => (out += d.toString('utf8')));
          c.stderr!.on('data', (d: Buffer) => (err += d.toString('utf8')));
          c.once('exit', (code) => res({ code, out, err }));
        });
      const procs = [
        ...Array.from({ length: writers }, (_, w) => run(['writer', ledgerPath, `w${w}`, String(count)])),
        run(['reaper', ledgerPath, 'msrv_legacygone,msrv_filegone']),
      ];
      await new Promise((r) => setTimeout(r, 1500)); // all processes up and waiting
      writeFileSync(`${ledgerPath}.go`, '');
      const results = await Promise.all(procs);
      for (const r of results) assert.equal(r.code, 0, `${r.out}\n${r.err}`);
      const ids = new Set(readManagedModelServerLedger(ledgerPath).entries.map((e) => e.serverId));
      const expected = new Set(['msrv_legacykept', 'msrv_filekept']);
      for (let w = 0; w < writers; w++) for (let i = 0; i < count; i += 2) expected.add(`msrv_w${w}_${i}`);
      const lost = [...expected].filter((id) => !ids.has(id));
      const extra = [...ids].filter((id) => !expected.has(id));
      assert.deepEqual(lost, [], `entries lost under concurrency: ${lost.length}`);
      assert.deepEqual(extra, [], 'deleted / resolved entries stay deleted');
      assert.equal(ids.size, writers * (count / 2) + 2);
    });

    // ---------------------------------------------------------------------------------------------
    await check('No server binary: strict validation first, then an honest 501 (no fabricated record)', async () => {
      const port = await freePort();
      panel = bootPanel(port, { ...baseEnv, AGENT_OS_FORGE_MODEL_SERVER_BIN: '' });
      try {
        await waitForPanel(port, panel);
        const list = await api(port, 'GET', '/api/forge/servers');
        assert.equal(list.status, 200);
        assert.equal(list.json.configured, false);
        assert.equal(list.json.endpointPolicy, 'verified_required');
        assert.deepEqual(list.json.servers, []);
        assert.match(String(list.json.reason), /AGENT_OS_FORGE_MODEL_SERVER_BIN/);

        expectErr(
          await api(port, 'POST', '/api/forge/servers/start', { modelPath: modelFile, artifactSha256: modelSha }),
          400,
          'FORGE_INVALID_REQUEST',
          'client artifactSha256 refused',
        );
        expectErr(await api(port, 'POST', '/api/forge/servers/start', { serviceId: 'local-gpu' }), 400, 'FORGE_INVALID_REQUEST', 'unknown field');
        expectErr(await api(port, 'POST', '/api/forge/servers/start', '{not json'), 400, 'FORGE_INVALID_JSON', 'invalid JSON');
        expectErr(await api(port, 'POST', '/api/forge/servers/start', {}), 400, 'FORGE_INVALID_REQUEST', 'neither runId nor modelPath');
        const xo = await api(port, 'POST', '/api/forge/servers/start', { modelPath: modelFile }, { Origin: 'http://evil.example' });
        assert.equal(xo.status, 403, 'cross-origin refused');
        expectErr(await api(port, 'POST', '/api/forge/servers/start', { modelPath: modelFile }), 501, 'FORGE_MODEL_SERVER_UNAVAILABLE', 'no binary');
        const after = await api(port, 'GET', '/api/forge/servers');
        assert.deepEqual(after.json.servers, [], 'no record was created');
      } finally {
        await stopPanel(panel);
      }
    });

    // ---------------------------------------------------------------------------------------------
    const port = await freePort();
    panel = bootPanel(port, {
      ...baseEnv,
      AGENT_OS_FORGE_MODEL_SERVER_BIN: FAKE_SERVER,
      AGENT_OS_FORGE_MODEL_SERVER_STARTUP_MS: '20000',
    });
    await waitForPanel(port, panel);
    let first: ServerRecord | undefined;

    await check('Configured: path checks (outside store, symlink escape) and digest field refused', async () => {
      const list = await api(port, 'GET', '/api/forge/servers');
      assert.equal(list.json.configured, true);
      assert.equal(list.json.kind, 'openai-compatible');
      assert.deepEqual(list.json.modelStores, [realpathSync(storeDir)]);
      expectErr(
        await api(port, 'POST', '/api/forge/servers/start', { modelPath: outsideFile }),
        400,
        'FORGE_MODEL_PATH_OUTSIDE_STORE',
        'outside store',
      );
      if (linkInStore) {
        expectErr(
          await api(port, 'POST', '/api/forge/servers/start', { modelPath: linkInStore }),
          400,
          'FORGE_MODEL_PATH_OUTSIDE_STORE',
          'symlink escaping the store',
        );
      }
      expectErr(
        await api(port, 'POST', '/api/forge/servers/start', { modelPath: modelFile, modelId: 'tiny', artifactDigest: modelSha }),
        400,
        'FORGE_INVALID_REQUEST',
        'artifactDigest refused',
      );
      expectErr(await api(port, 'POST', '/api/forge/servers/start', { runId: 'run_nope' }), 404, 'FORGE_RUN_NOT_FOUND', 'unknown run');
      expectErr(await api(port, 'POST', '/api/forge/servers/stop', { serverId: 'msrv_000000000000' }), 404, 'FORGE_MODEL_SERVER_NOT_FOUND', 'unknown server');
    });

    await check('Start: Panel picks the port, spawns the real binary, computes the digest, reports running only after /v1/models', async () => {
      const r = await api(port, 'POST', '/api/forge/servers/start', { modelPath: modelFile, modelId: 'tiny' });
      assert.equal(r.status, 202, r.text);
      const rec = r.json.server as ServerRecord;
      assert.equal(rec.state, 'starting');
      assert.equal(rec.artifactDigest, modelSha, 'server-computed SHA-256 of the served file');
      assert.equal(rec.modelPath, realpathSync(modelFile));
      assert.match(rec.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.ok(rec.pid > 0 && pidAlive(rec.pid), 'child process is alive');
      first = await waitState(port, rec.serverId, ['running']);
      const models = (await (await fetch(`${first.baseUrl}/v1/models`)).json()) as { data: Array<{ id: string }> };
      assert.deepEqual(models.data.map((m) => m.id), ['tiny']);
    });

    await check('Identity: verified for the Panel child (127.0.0.1 and localhost), attested for foreign / wrong model', async () => {
      assert.ok(first);
      const v = await api(port, 'POST', '/api/forge/servers/verify', { baseUrl: first.baseUrl, modelId: 'tiny' });
      assert.equal(v.status, 200, v.text);
      const id = v.json.identity as Record<string, unknown>;
      const missing = ownershipToolMissing();
      if (missing) {
        console.log(`    (skip verified-identity assertion: ${missing}; the endpoint must stay operator_attested)`);
        assert.equal(id.kind, 'operator_attested', JSON.stringify(id));
        assert.match(String(id.reason), /could not be proven/);
      } else {
        assert.equal(id.kind, 'verified_managed_server', JSON.stringify(id));
        assert.equal(id.serverId, first.serverId);
        assert.equal(id.artifactSha256, modelSha);
        const expectedMethods = IS_LINUX ? ['procfs-inode'] : IS_WIN ? ['get-nettcpconnection', 'netstat'] : ['lsof'];
        assert.ok(expectedMethods.includes(String(id.portOwnership)), `portOwnership ${String(id.portOwnership)}`);

        const viaLocalhost = await api(port, 'POST', '/api/forge/servers/verify', { baseUrl: `http://localhost:${first.port}/v1`, modelId: 'tiny' });
        assert.equal((viaLocalhost.json.identity as Record<string, unknown>).kind, 'verified_managed_server', viaLocalhost.text);
      }

      const wrongModel = await api(port, 'POST', '/api/forge/servers/verify', { baseUrl: first.baseUrl, modelId: 'other' });
      assert.equal((wrongModel.json.identity as Record<string, unknown>).kind, 'operator_attested');

      const fPort = await freePort();
      foreign.push(await startForeign(fPort, modelFile, 'tiny'));
      const f = await api(port, 'POST', '/api/forge/servers/verify', { baseUrl: `http://127.0.0.1:${fPort}`, modelId: 'tiny' });
      const fid = f.json.identity as Record<string, unknown>;
      assert.equal(fid.kind, 'operator_attested', 'a foreign server serving the same file and alias is not verified');
      assert.match(String(fid.reason), /No Panel-managed server/);

      expectErr(
        await api(port, 'POST', '/api/forge/servers/verify', { baseUrl: first.baseUrl, modelId: 'tiny', artifactSha256: modelSha }),
        400,
        'FORGE_INVALID_REQUEST',
        'verify refuses a client digest',
      );
    });

    await check('Stop kills the process; the stopped endpoint is no longer verified', async () => {
      assert.ok(first);
      const r = await api(port, 'POST', '/api/forge/servers/stop', { serverId: first.serverId });
      assert.equal(r.status, 200, r.text);
      assert.equal((r.json.server as ServerRecord).state, 'stopped');
      assert.ok(await waitFor(() => !pidAlive(first!.pid), 8000), 'child pid is gone after stop');
      const v = await api(port, 'POST', '/api/forge/servers/verify', { baseUrl: first.baseUrl, modelId: 'tiny' });
      assert.equal((v.json.identity as Record<string, unknown>).kind, 'operator_attested');
    });

    await check('Crash is recorded as exited; a foreign server taking over the port is never verified', async () => {
      const r = await api(port, 'POST', '/api/forge/servers/start', { modelPath: modelFile, modelId: 'tiny' });
      assert.equal(r.status, 202, r.text);
      const rec = await waitState(port, (r.json.server as ServerRecord).serverId, ['running']);
      await fetch(`${rec.baseUrl}/__crash`, { method: 'POST' });
      const crashed = await waitState(port, rec.serverId, ['exited']);
      assert.match(String(crashed.error), /exited unexpectedly/);
      // Hijack: something else binds the freed port with the same alias.
      foreign.push(await startForeign(rec.port, modelFile, 'tiny'));
      const v = await api(port, 'POST', '/api/forge/servers/verify', { baseUrl: rec.baseUrl, modelId: 'tiny' });
      assert.equal((v.json.identity as Record<string, unknown>).kind, 'operator_attested', v.text);
    });

    if (IS_LINUX) {
      await check('Linux: live Panel child that stopped listening + foreign listener on its port is refused (procfs inode check)', async () => {
        const r = await api(port, 'POST', '/api/forge/servers/start', { modelPath: modelFile, modelId: 'tiny' });
        const rec = await waitState(port, (r.json.server as ServerRecord).serverId, ['running']);
        await fetch(`${rec.baseUrl}/__unlisten`, { method: 'POST' });
        await waitFor(async () => {
          try {
            await fetch(`${rec.baseUrl}/v1/models`);
            return false;
          } catch {
            return true;
          }
        }, 5000);
        foreign.push(await startForeign(rec.port, modelFile, 'tiny'));
        assert.ok(pidAlive(rec.pid), 'Panel child still alive');
        const v = await api(port, 'POST', '/api/forge/servers/verify', { baseUrl: rec.baseUrl, modelId: 'tiny' });
        const id = v.json.identity as Record<string, unknown>;
        assert.equal(id.kind, 'operator_attested', v.text);
        assert.match(String(id.reason), /not listened on by the managed child/);
        await api(port, 'POST', '/api/forge/servers/stop', { serverId: rec.serverId });
        assert.ok(await waitFor(() => !pidAlive(rec.pid), 8000));
      });
    }

    await check('Panel: 6 concurrent start requests -> exactly 4 (default maxServers) accepted, the rest 409 FORGE_MODEL_SERVER_LIMIT', async () => {
      const live = ((await api(port, 'GET', '/api/forge/servers')).json.servers as ServerRecord[]).filter((x) => ['starting', 'running', 'stopping'].includes(x.state));
      assert.equal(live.length, 0, 'no live managed server before the burst');
      const responses = await Promise.all(
        Array.from({ length: 6 }, (_, i) => api(port, 'POST', '/api/forge/servers/start', { modelPath: modelFile, modelId: `burst-${i}` })),
      );
      const accepted = responses.filter((r) => r.status === 202);
      const refused = responses.filter((r) => r.status === 409);
      assert.equal(accepted.length, 4, responses.map((r) => r.status).join(','));
      assert.equal(refused.length, 2);
      for (const r of refused) expectErr(r, 409, 'FORGE_MODEL_SERVER_LIMIT', 'burst over the limit');
      for (const r of accepted) await waitState(port, (r.json.server as ServerRecord).serverId, ['running']);
      for (const r of accepted) {
        const stopped = await api(port, 'POST', '/api/forge/servers/stop', { serverId: (r.json.server as ServerRecord).serverId });
        assert.equal(stopped.status, 200, stopped.text);
      }
    });

    await check('Forge Studio state: polling with backoff while a server starts (stops once none is); identity cache pruned on exit/stop/disappear', async () => {
      // Deterministic backoff trace with injected timers: starting, starting, error, running -> stop.
      const script: Array<'starting' | 'error' | 'running'> = ['starting', 'starting', 'error', 'running'];
      const timers: Array<{ fn: () => void; ms: number }> = [];
      const errors: unknown[] = [];
      const seen: string[] = [];
      const fake = startServerPolling({
        fetchServers: async () => {
          const next = script.shift();
          if (next === 'error') throw new Error('panel unreachable');
          return { servers: [{ serverId: 's1', state: next ?? 'running' }] };
        },
        onUpdate: (info) => seen.push(info.servers[0]!.state),
        onError: (e) => errors.push(e),
        initialDelayMs: 1000,
        maxDelayMs: 2500,
        factor: 2,
        setTimer: (fn, ms) => timers.push({ fn, ms }),
        clearTimer: () => undefined,
      });
      while (timers.length > 0) {
        timers.shift()!.fn();
        await new Promise((res) => setTimeout(res, 5));
      }
      await fake.done;
      assert.deepEqual(seen, ['starting', 'starting', 'running']);
      assert.equal(errors.length, 1, 'a failed poll is reported and polling continues');
      assert.deepEqual([...fake.delays], [1000, 2000, 2500, 2500], 'exponential backoff capped at maxDelayMs');
      assert.equal(fake.polls, 4);

      const r = await api(port, 'POST', '/api/forge/servers/start', { modelPath: modelFile, modelId: 'ui-poll' });
      assert.equal(r.status, 202, r.text);
      const rec = r.json.server as ServerRecord;
      let last: { servers: ServerRecord[] } | undefined;
      const updates: string[] = [];
      const poller = startServerPolling({
        fetchServers: async () => (await api(port, 'GET', '/api/forge/servers')).json as unknown as { servers: ServerRecord[] },
        onUpdate: (info) => {
          last = info;
          updates.push(info.servers.find((x) => x.serverId === rec.serverId)?.state ?? 'missing');
        },
        initialDelayMs: 50,
        maxDelayMs: 400,
      });
      const finished = await Promise.race([poller.done.then(() => true), new Promise<boolean>((res) => setTimeout(() => res(false), 30_000))]);
      poller.stop();
      assert.ok(finished, `polling stopped by itself once nothing was starting (updates: ${updates.join(',')})`);
      assert.equal(updates[updates.length - 1], 'running', updates.join(','));
      assert.ok(poller.polls >= 1);
      const d = poller.delays;
      for (let i = 1; i < d.length; i++) assert.ok(d[i]! >= d[i - 1]! && d[i]! <= 400, `backoff ${d.join(',')}`);
      const pollsAtStop = poller.polls;
      await new Promise((res) => setTimeout(res, 600));
      assert.equal(poller.polls, pollsAtStop, 'no polling after it stopped');

      // Identity cache: a real verified identity is kept while running and dropped once the server is gone.
      const v = await api(port, 'POST', '/api/forge/servers/verify', { baseUrl: rec.baseUrl, modelId: 'ui-poll' });
      let cache: Record<string, unknown> = { [rec.serverId]: v.json.identity, msrv_vanished000: { kind: 'verified_managed_server' } };
      cache = pruneServerIdentities(cache, last!.servers);
      assert.deepEqual(Object.keys(cache), [rec.serverId], 'identity of a server missing from the list is dropped');
      const same = pruneServerIdentities(cache, last!.servers);
      assert.equal(same, cache, 'unchanged cache keeps its identity (no re-render churn)');
      await fetch(`${rec.baseUrl}/__crash`, { method: 'POST' });
      await waitState(port, rec.serverId, ['exited']);
      const after = (await api(port, 'GET', '/api/forge/servers')).json as unknown as { servers: ServerRecord[] };
      assert.deepEqual(pruneServerIdentities(cache, after.servers), {}, 'identity of an exited server is dropped');
    });

    await check('Panel exit kills every live managed server', async () => {
      const r = await api(port, 'POST', '/api/forge/servers/start', { modelPath: modelFile, modelId: 'tiny-exit' });
      const rec = await waitState(port, (r.json.server as ServerRecord).serverId, ['running']);
      assert.ok(pidAlive(rec.pid));
      await stopPanel(panel!);
      if (IS_WIN) {
        // Windows has no SIGTERM: child.kill() terminates the Panel without running its shutdown
        // path, so only POSIX can observe the graceful tree kill from outside.
        try {
          process.kill(rec.pid);
        } catch {
          // already gone
        }
        return;
      }
      assert.ok(await waitFor(() => !pidAlive(rec.pid), 10_000), 'managed child exits with the Panel');
      const ledger = readManagedModelServerLedger(join(baseEnv.AGENT_OS_USER_DATA_DIR, 'forge', LEDGER_FILE));
      assert.deepEqual(ledger.entries, [], 'a graceful Panel exit clears its ledger entries');
    });

    await check('SIGKILLed Panel: orphan survives, next boot reaps it from the ledger; reused pid / live owner never killed', async () => {
      const ud = join(tmp, 'ud-orphan');
      const ledgerPath = join(ud, 'forge', LEDGER_FILE);
      const env = { ...baseEnv, AGENT_OS_USER_DATA_DIR: ud, AGENT_OS_FORGE_MODEL_SERVER_BIN: FAKE_SERVER, AGENT_OS_FORGE_MODEL_SERVER_STARTUP_MS: '20000' };
      let p1: ChildProcess | undefined;
      let p2: ChildProcess | undefined;
      let sleeper: ChildProcess | undefined;
      let orphanPid = 0;
      try {
        const port1 = await freePort();
        p1 = bootPanelDirect(port1, env);
        await waitForPanel(port1, p1);
        const r = await api(port1, 'POST', '/api/forge/servers/start', { modelPath: modelFile, modelId: 'orphan' });
        assert.equal(r.status, 202, r.text);
        const rec = await waitState(port1, (r.json.server as ServerRecord).serverId, ['running']);
        orphanPid = rec.pid;
        const before = readManagedModelServerLedger(ledgerPath);
        const entry = before.entries.find((e) => e.serverId === rec.serverId);
        assert.ok(entry, 'the live child is in the ledger');
        assert.ok(existsSync(join(managedModelServerLedgerDir(ledgerPath), `${rec.serverId}.json`)), 'recorded as its own per-entry file');
        assert.ok(!existsSync(ledgerPath), 'the shared single-file ledger is never rewritten by a Panel');
        assert.equal(entry.pid, rec.pid);
        assert.equal(entry.port, rec.port);
        assert.equal(entry.ownerPid, p1.pid);
        assert.equal(entry.executable, realpathSync(NODE));
        assert.equal(entry.binary, realpathSync(FAKE_SERVER));
        assert.ok(entry.startIdentity, 'start-time identity recorded');
        assert.equal(entry.pgid, IS_WIN ? null : rec.pid);

        // Kill the Panel itself, without any shutdown path (Windows: the Panel only, no /T).
        if (IS_WIN) execFileSync('taskkill', ['/PID', String(p1.pid), '/F'], { windowsHide: true, stdio: 'ignore' });
        else p1.kill('SIGKILL');
        assert.ok(await waitFor(() => p1!.exitCode !== null || p1!.signalCode !== null, 10_000), 'Panel is dead');
        await new Promise((res) => setTimeout(res, 300));
        let ledgerEntries = before.entries;
        if (IS_WIN && !pidAlive(rec.pid)) {
          // libuv puts non-detached children in a kill-on-close job object, so on Windows the
          // Panel's server died with it. Exercise the Windows reap path (CIM identity + taskkill /T)
          // with a genuinely orphaned server: detached from this suite, recorded like the Panel does.
          console.log('    (Windows: the job object killed the child with the Panel; reaping a detached orphan instead)');
          const orphan = spawn(NODE, [FAKE_SERVER, '--model', modelFile, '--host', '127.0.0.1', '--port', String(rec.port), '--alias', 'orphan'], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          });
          orphan.unref();
          await new Promise((res) => orphan.once('spawn', res));
          const orphanId = await readProcessIdentity(orphan.pid!);
          assert.ok(orphanId.startIdentity, 'Windows start-time identity readable');
          ledgerEntries = before.entries.map((e) => (e.serverId === rec.serverId ? { ...e, pid: orphan.pid!, startIdentity: orphanId.startIdentity } : e));
          rec.pid = orphan.pid!;
          assert.ok(
            await waitFor(async () => {
              try {
                return (await fetch(`${rec.baseUrl}/v1/models`)).ok;
              } catch {
                return false;
              }
            }, 10_000),
            'detached orphan serves the port',
          );
        }
        orphanPid = rec.pid;
        assert.ok(pidAlive(rec.pid), 'the managed server outlived the SIGKILLed Panel (orphan)');
        assert.ok((await fetch(`${rec.baseUrl}/v1/models`)).ok, 'orphan still serves its port');

        // A harmless live process with forged ledger entries: one with a wrong start time (pid reuse)
        // whose owner is dead, one with its real identity but whose owner (this suite) is alive.
        sleeper = spawn(NODE, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore', windowsHide: true });
        await new Promise((res) => sleeper!.once('spawn', res));
        const sleeperId = await readProcessIdentity(sleeper.pid!);
        const selfId = await readProcessIdentity(process.pid);
        const forgedBase = {
          pid: sleeper.pid!,
          pgid: IS_WIN ? null : sleeper.pid!,
          port: rec.port + 1,
          binary: realpathSync(FAKE_SERVER),
          executable: realpathSync(NODE),
          modelId: 'forged',
          startedAt: new Date().toISOString(),
        };
        // The reuse entry goes in a legacy single-file ledger (entries written by earlier versions are
        // still read and pruned); the others are per-entry files.
        const legacy: ManagedModelServerLedger = {
          schemaVersion: 1,
          entries: [
            { ...forgedBase, serverId: 'msrv_forgedreuse0', startIdentity: `${sleeperId.startIdentity ?? 'x'}-not-this-process`, ownerPid: p1.pid!, ownerStartIdentity: entry.ownerStartIdentity, bootId: 'forged-boot-1' },
          ],
        };
        writeFileSync(ledgerPath, JSON.stringify(legacy, null, 2));
        const store = new ManagedModelServerLedgerStore(ledgerPath);
        for (const e of ledgerEntries) store.put(e);
        store.put({ ...forgedBase, serverId: 'msrv_forgedowner0', startIdentity: sleeperId.startIdentity, ownerPid: process.pid, ownerStartIdentity: selfId.startIdentity, bootId: 'forged-boot-2' });
        assert.deepEqual(
          readManagedModelServerLedger(ledgerPath).entries.map((e) => e.serverId).sort(),
          [rec.serverId, 'msrv_forgedowner0', 'msrv_forgedreuse0'].sort(),
        );

        const port2 = await freePort();
        p2 = bootPanelDirect(port2, env);
        await waitForPanel(port2, p2);
        assert.ok(await waitFor(() => !pidAlive(rec.pid), 20_000), 'the orphan was reaped by the next Panel boot');
        assert.ok(
          await waitFor(async () => {
            try {
              await fetch(`${rec.baseUrl}/v1/models`);
              return false;
            } catch {
              return true;
            }
          }, 5000),
          'the orphan port no longer answers',
        );
        assert.ok(await waitFor(() => portBindable(rec.port), 5000), 'the orphan port is free again');
        assert.ok(pidAlive(sleeper.pid!), 'the unrelated live process behind forged entries was NOT killed');

        let list = await api(port2, 'GET', '/api/forge/servers');
        await waitFor(async () => {
          list = await api(port2, 'GET', '/api/forge/servers');
          return Boolean(list.json.orphanReap);
        }, 15_000);
        const report = list.json.orphanReap as { reaped: Array<{ serverId: string }>; skipped: Array<{ serverId: string; reason: string }>; kept: Array<{ serverId: string }> };
        assert.ok(report, list.text);
        assert.deepEqual(report.reaped.map((x) => x.serverId), [rec.serverId]);
        const reuse = report.skipped.find((x) => x.serverId === 'msrv_forgedreuse0');
        assert.ok(reuse, JSON.stringify(report));
        assert.match(reuse.reason, /start time differs|identity unavailable/);
        assert.ok(report.kept.some((x) => x.serverId === 'msrv_forgedowner0'), 'an entry whose owner is alive is kept');
        const after = readManagedModelServerLedger(ledgerPath);
        assert.deepEqual(after.entries.map((e) => e.serverId), ['msrv_forgedowner0'], 'reaped and stale entries removed from the ledger');
        assert.ok(!existsSync(ledgerPath), 'the legacy file is deleted once all its entries are resolved');
      } finally {
        if (p1) await stopPanel(p1);
        if (p2) await stopPanel(p2);
        if (orphanPid && pidAlive(orphanPid)) {
          try {
            process.kill(orphanPid, 'SIGKILL');
          } catch {
            // gone
          }
        }
        try {
          sleeper?.kill('SIGKILL');
        } catch {
          // gone
        }
      }
    });

    await check('37.6.0-3: pinned binarySha256/tokenizer/toolPolicy, FORGE_ARTIFACT_REPLACED, unverified_external_alias & FORGE_SERVER_NOT_OWNED', async () => {
      const sup = new ManagedModelServerSupervisor({
        binaryPath: FAKE_SERVER,
        kind: 'openai-compatible',
        startupTimeoutMs: 10_000,
      });
      const art = join(tmp, 'replaced-model.gguf');
      const initialBytes = Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.from('original-weights-3760')]);
      writeFileSync(art, initialBytes);
      const artDigest = `sha256:${createHash('sha256').update(initialBytes).digest('hex')}`;
      try {
        const extCheck = await sup.verifyIdentity('http://127.0.0.1:59999', 'ext');
        assert.equal(extCheck.ok, false);
        assert.equal(extCheck.endpointKind, 'unverified_external_alias');
        assert.equal(extCheck.externalAliasWarning, true);
        assert.equal(extCheck.loadedWeightsAttested, false);

        await assert.rejects(
          sup.stop('msrv_unowned_ext', { requireOwnedMessage: true }),
          (e: unknown) => e instanceof Error && (e as { code?: string }).code === 'FORGE_SERVER_NOT_OWNED',
        );

        const started = await sup.start({
          modelPath: art,
          modelId: 'pinned-3760',
          artifactDigest: artDigest,
          artifactKind: 'file',
          tokenizerRef: 'tok-v1',
          chatTemplateRef: 'tpl-v1',
          toolPolicyId: 'pol-v1',
          toolPolicyDigest: `sha256:${'a'.repeat(64)}`,
        });
        const ready = await started.ready;
        assert.match(ready.binarySha256 ?? '', /^sha256:[0-9a-f]{64}$/);
        assert.equal(ready.artifactFormat, 'gguf');
        assert.equal(ready.tokenizerRef, 'tok-v1');
        assert.equal(ready.toolPolicyId, 'pol-v1');
        assert.ok(typeof ready.coldStartMs === 'number' && ready.coldStartMs >= 0);

        // Replace model bytes on disk while running -> verifyIdentity MUST fail closed with FORGE_ARTIFACT_REPLACED
        writeFileSync(art, Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.from('tampered-weights-3760')]));
        const replaced = await sup.verifyIdentity(ready.baseUrl, 'pinned-3760');
        assert.equal(replaced.ok, false);
        assert.equal(replaced.code, 'FORGE_ARTIFACT_REPLACED');
        assert.equal(replaced.loadedWeightsAttested, false);
        await sup.stop(ready.serverId);
      } finally {
        await sup.shutdown();
      }
    });
  } finally {
    if (panel) await stopPanel(panel);
    for (const f of foreign) {
      try {
        f.kill('SIGKILL');
      } catch {
        // gone
      }
    }
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\nverify-phase37-forge-managed-server: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void main();
