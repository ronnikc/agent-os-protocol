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
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const NODE = process.execPath;
const FAKE_SERVER = join(REPO_ROOT, 'agent-os', 'scripts', 'fixtures', 'forge-fake-model-server.mjs');
const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';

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
      assert.equal(id.kind, 'verified_managed_server', JSON.stringify(id));
      assert.equal(id.serverId, first.serverId);
      assert.equal(id.artifactSha256, modelSha);
      if (IS_LINUX) assert.equal(id.portOwnership, 'procfs-inode');

      const viaLocalhost = await api(port, 'POST', '/api/forge/servers/verify', { baseUrl: `http://localhost:${first.port}/v1`, modelId: 'tiny' });
      assert.equal((viaLocalhost.json.identity as Record<string, unknown>).kind, 'verified_managed_server', viaLocalhost.text);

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
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\nverify-phase37-forge-managed-server: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void main();
