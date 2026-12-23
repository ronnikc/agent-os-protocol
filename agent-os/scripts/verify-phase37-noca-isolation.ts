// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.3.0 PR 3 of 3 integrated verification (`verify-phase37-noca-isolation`).
 *
 *   1. BOOTS THE REAL LOCAL PANEL (temp AGENT_OS_USER_DATA_DIR + AGENT_OS_ACTIVE_WORKSPACE_DIR, fake
 *      host secrets in its env) and exercises every `/api/isolation/*` and `/api/controllers/*`
 *      contract route over HTTP: loopback Host/Origin guard, malformed / oversize / unknown-field
 *      bodies, strict validation, backend + computer-driver 501s, R-23 pagination, the AC1
 *      zero-credential terminal spawn (allowlisted env, per-action proxy token revoked on exit and
 *      redacted, real verification reported by proxy status), receipt-gated terminal commands,
 *      grant reuse refusal, Lite confirm flow, takeover (with an in-flight command) / handback /
 *      kill / audit / delete, and kill durability across a Panel restart.
 *   2. Hosted surface → 403 ISOLATION_HOSTED_DENIED (route handler with a hosted surface; the Local
 *      Panel itself is never hosted).
 *   3. Compiled `dist/workbench-ui/` includes LiveViewport (`Ctrl+Shift+T`, `aria-live`, `Emergency Kill`)
 *      with zero CDN links and zero inline `<script>` tags.
 *   4. Symmetrical `142 × 142 × 31` catalog audit with zero drift and zero violations.
 */

import { testPanelPort } from './panel-test-port.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CredentialIsolatingProxy } from '@agent-os/local-sandbox';
import { UnifiedTargetControllerManager } from '@agent-os/browser-tools';
import { auditAgentRoster, signDecisionReceiptEd25519 } from '@agent-os-protocol/protocol-core';
import { ISOLATION_HOSTED_DENIED_CODE, handleIsolationRoutes } from './panel-routes/isolation-routes.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const NODE = process.execPath;
const IS_WIN = process.platform === 'win32';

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
  headersSetCookie?: string;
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
          const sc = res.headers['set-cookie'];
          resolveReq({ status: res.statusCode ?? 0, text, json, ...(sc ? { headersSetCookie: sc.join('\n') } : {}) });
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

const SESSION_VIEW_KEYS = [
  'allowedOrigins', 'appAllowlist', 'connected', 'controllers', 'createdAt', 'grantActive', 'inFlightCount', 'localSuspendedAt',
  'mode', 'pausedOnDisconnect', 'remoteAcknowledged', 'sessionId', 'status', 'targetBackend', 'updatedAt',
].sort();

function assertView(v: unknown, label: string): Record<string, unknown> {
  assert.ok(v && typeof v === 'object', `${label}: session view`);
  assert.deepEqual(Object.keys(v as object).sort(), SESSION_VIEW_KEYS, `${label}: exact TargetSessionView keys`);
  return v as Record<string, unknown>;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitFor(pred: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return pred();
}

function readPid(file: string): number {
  try {
    const n = Number(readFileSync(file, 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** Panel child plus everything it printed to its own stdout (the only place the pairing link goes). */
type PanelChild = ChildProcess & { stdoutText: () => string };

function bootPanel(port: number, env: Record<string, string>): PanelChild {
  // `--import tsx`: the Panel runs in this child, so stopping it ends the process that holds its files.
  const child = spawn(NODE, ['--import', 'tsx', join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', String(port)], {
    cwd: REPO_ROOT,
    env: { ...process.env, AGENT_OS_PANEL_NO_OPEN: '1', ...env },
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

/** Wait for the pairing link the Panel prints to its stdout and return the single-use code. */
async function readPairCode(child: PanelChild): Promise<string> {
  const re = /\/workbench\/pair#code=(aosop_[0-9a-f]{32})/;
  assert.ok(await waitFor(() => re.test(child.stdoutText()), 20_000), 'Panel prints an operator pairing link to its stdout');
  return re.exec(child.stdoutText())![1];
}

async function waitForPanel(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Panel server exited early with code ${child.exitCode}`);
    try {
      const res = await api(port, 'GET', '/api/workbench/capabilities');
      if (res.status === 200) {
        // The isolation proxy starts asynchronously at boot.
        const st = await api(port, 'GET', '/api/isolation/proxy/status');
        if (st.status === 200 && st.json.active === true) return;
      }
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
    }, 8000);
    child.once('exit', () => {
      clearTimeout(t);
      resExit();
    });
  });
}

const FAKE_SECRETS = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-hostsecretAAAAAAAAAAAAAAAAAAAAAAAA',
  GITHUB_TOKEN: 'ghp_hostsecretBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
  AGENT_OS_WALLET_PASS: 'wallet-pass-hostsecret-CCCC',
};

async function main(): Promise<void> {
  console.log('verify-phase37-noca-isolation — Sprint 37.3.0 PR 3 of 3 integrated verification\n');
  const tmpDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'aos-iso-')));
  const kp = generateKeyPairSync('ed25519');
  const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const wsDir = join(tmpDir, 'ws');
  mkdirSync(join(wsDir, 'sub'), { recursive: true });
  writeFileSync(join(wsDir, 'ok.cjs'), "console.log('hello sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123');\n");
  writeFileSync(join(wsDir, 'exit3.cjs'), 'process.exit(3);\n');
  // Dumps the child's full env to a file (outside the API), exercises the per-action proxy token
  // DURING the turn, and prints the token to stdout (the API must redact it).
  writeFileSync(
    join(wsDir, 'envdump.cjs'),
    [
      "const fs = require('fs');",
      "const http = require('http');",
      'const [, , outFile, target] = process.argv;',
      'const env = process.env;',
      "const u = new URL(env.AGENT_OS_PROXY_URL || 'http://127.0.0.1:1');",
      "const body = JSON.stringify({ url: 'https://api.example.com/v1/x', action: 'chat', target });",
      "const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: '/proxy/forward', headers: { 'Content-Type': 'application/json', 'X-Sandbox-Token': env.AGENT_OS_SESSION_TOKEN || '', 'Content-Length': Buffer.byteLength(body) } }, (res) => {",
      "  let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => finish(res.statusCode, t));",
      '});',
      "req.on('error', (e) => finish(0, String(e)));",
      'req.end(body);',
      'function finish(status, text) {',
      '  fs.writeFileSync(outFile, JSON.stringify({ env, inTurnProxy: { status, text } }));',
      "  console.log('token=' + (env.AGENT_OS_SESSION_TOKEN || 'none'));",
      '}',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(wsDir, 'sub', 'tree.cjs'),
    [
      "const { spawn } = require('child_process');",
      "const fs = require('fs');",
      "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      'fs.writeFileSync(process.argv[2], String(g.pid));',
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n'),
  );
  const outsideDir = join(tmpDir, 'outside');
  mkdirSync(outsideDir, { recursive: true });
  const userDataDir = join(tmpDir, 'ud');
  mkdirSync(userDataDir, { recursive: true });
  const panelEnv: Record<string, string> = {
    AGENT_OS_USER_DATA_DIR: userDataDir,
    AGENT_OS_ACTIVE_WORKSPACE_DIR: wsDir,
    AGENT_OS_WORKBENCH_TRUSTED_SIGNERS: pubPem,
    // This suite inspects the proxy over TCP and the host pids of terminal children, so it runs the
    // EXPLICIT unsandboxed opt-in; the OS sandbox itself is covered by verify-phase37-isolation-sandbox.
    AGENT_OS_CONTROLLER_ALLOW_UNSANDBOXED_TERMINAL: 'force',
    ...FAKE_SECRETS,
  };
  const strayPids: number[] = [];
  let panel: PanelChild | null = null;
  const sign = (termsDigest: string, requestId: string) =>
    signDecisionReceiptEd25519(
      { version: 1, request_id: requestId, lobby_id: 'local', decision: 'approved', agent_id: 'agent-1', terms_digest: termsDigest, decided_by: 'operator', decided_at: new Date().toISOString() },
      { privateKey: privPem, publicKey: pubPem, signerId: 'owner' },
    );

  try {
    await check('Real Panel: /api/isolation/* & /api/controllers/* contract over HTTP (AC1 zero-credential spawn, guards, validation, 501s, receipts, Lite, takeover/handback/kill/audit, restart durability)', async () => {
      panel = bootPanel(0, panelEnv);
      const port = await testPanelPort(panel, panel.stdoutText);
      await waitForPanel(port, panel);
      // Operator factor: pages never carry it; pair with the code from the Panel's own stdout.
      const pairOperatorSession = async (child: PanelChild): Promise<string> => {
        for (const page of ['/', '/workbench/']) {
          const res = await fetch(`http://127.0.0.1:${port}${page}`);
          assert.equal(res.status, 200, `${page} served`);
          const html = await res.text();
          assert.equal(/aosop_[0-9a-f]{24,}/.test(html), false, `${page} carries no operator secret`);
          assert.equal((res.headers.get('set-cookie') ?? '').includes('agent_os_op'), false, `${page} sets no operator cookie`);
        }
        const code = await readPairCode(child);
        const paired = await api(port, 'POST', '/api/workbench/operator/pair', { code }, { Origin: `http://127.0.0.1:${port}` });
        assert.equal(paired.status, 200, paired.text);
        assert.equal((paired.headersSetCookie ?? '').includes('agent_os_op'), false, 'pairing sets no operator cookie (cookies leak across loopback ports)');
        const secret = typeof paired.json.operatorSession === 'string' ? paired.json.operatorSession : '';
        assert.match(secret, /^aosop_[0-9a-f]{64}$/, `pairing returns the operator session secret once: ${paired.text.slice(0, 200)}`);
        assert.notEqual(secret, code, 'session secret is distinct from the pairing code');
        assert.equal(paired.text.includes(code), false, 'pairing response never echoes the code');
        return secret;
      };
      let opToken = await pairOperatorSession(panel);
      let opHeaders = (): Record<string, string> => ({ 'X-Agent-OS-Operator-Session': opToken, Origin: `http://127.0.0.1:${port}` });
      const statusLeakCheck = await api(port, 'GET', '/api/isolation/proxy/status');
      assert.equal(statusLeakCheck.text.includes(opToken), false, 'operator token must NEVER appear in /api/isolation/proxy/status');
      const sessLeakCheck = await api(port, 'GET', '/api/controllers/sessions');
      assert.equal(sessLeakCheck.text.includes(opToken), false, 'operator token must NEVER appear in /api/controllers/sessions');
      // Verify operator token is NEVER written to any file under userDataDir.
      const { readdirSync: rdir, statSync: stSync } = await import('node:fs');
      const scanDirForToken = (dir: string): void => {
        for (const entry of rdir(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) scanDirForToken(full);
          else if (entry.isFile() && stSync(full).size <= 2 * 1024 * 1024) {
            assert.equal(readFileSync(full, 'utf8').includes(opToken), false, `operator token leaked to disk: ${full}`);
          }
        }
      };
      scanDirForToken(userDataDir);
      // Human-side requests carry the paired operator session header + same Origin by default; pass explicit
      // headers (e.g. `{}`) to act as a non-operator local process.
      const post = (path: string, body?: unknown, headers?: Record<string, string>) => api(port, 'POST', path, body ?? {}, headers ?? opHeaders());
      const get = (path: string, headers?: Record<string, string>) => api(port, 'GET', path, undefined, headers);

      // --- Loopback guard (Host + Origin) and unknown routes ---
      const startBody = { controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox' };
      expectErr(await get('/api/isolation/proxy/status', { Host: 'evil.example.com' }), 403, 'ISOLATION_LOOPBACK_REQUIRED', 'foreign Host GET');
      // Mutations are refused by the Panel-wide loopback mutation guard first (403, no code) or by the
      // isolation guard (403 ISOLATION_LOOPBACK_REQUIRED) — either way nothing is created.
      for (const h of [{ Host: 'evil.example.com' }, { Origin: 'https://evil.example.com' }, { 'Sec-Fetch-Site': 'cross-site' }] as Array<Record<string, string>>) {
        const r = await post('/api/controllers/session/start', startBody, h);
        assert.equal(r.status, 403, `foreign ${JSON.stringify(h)} POST: ${r.text}`);
        assert.ok(r.json.code === undefined || r.json.code === 'ISOLATION_LOOPBACK_REQUIRED', r.text);
      }
      expectErr(await get('/api/controllers/sessions', { Origin: 'https://evil.example.com' }), 403, 'ISOLATION_LOOPBACK_REQUIRED', 'foreign Origin GET');
      expectErr(await get('/api/controllers/nope'), 404, 'ISOLATION_ROUTE_NOT_FOUND', 'unknown route');
      assert.equal((await get('/api/controllers/sessions')).json.total, 0, 'guarded requests created nothing');

      // --- Proxy status before any spawn: running, but nothing verified yet ---
      const st0 = await get('/api/isolation/proxy/status');
      assert.equal(st0.status, 200);
      assert.deepEqual(Object.keys(st0.json).sort(), ['active', 'activeSessions', 'blockedCredentialLeaks', 'lastVerification', 'proxyScopesAllowlist', 'terminalSandbox', 'zeroSecretEnvVerified']);
      const tsb0 = st0.json.terminalSandbox as { driver: string; filesystemConfined: boolean };
      assert.equal(tsb0.driver, 'unsandboxed-host', 'explicit opt-in is reported honestly as unsandboxed');
      assert.equal(tsb0.filesystemConfined, false);
      assert.deepEqual(st0.json.proxyScopesAllowlist, [], 'no operator proxy scopes by default');
      assert.equal(st0.json.active, true, 'the Panel starts its credential-isolating proxy at boot');
      assert.equal(st0.json.zeroSecretEnvVerified, false, 'not verified before any real spawn');
      assert.equal(st0.json.lastVerification, null);
      assert.equal(st0.json.activeSessions, 0);
      if (!IS_WIN) {
        assert.ok(existsSync(join(userDataDir, 'isolation', 'proxy.sock')), 'POSIX: proxy unix socket under the user-data dir');
      }

      // --- Pure check-env dry run ---
      const dirty = await post('/api/isolation/proxy/check-env', { env: { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-leaked1234567890abcdefghij', NOTES: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' } });
      assert.equal(dirty.status, 200, dirty.text);
      assert.equal(dirty.json.clean, false);
      const leaks = dirty.json.leaks as Array<{ name: string; reason: string }>;
      assert.deepEqual(leaks.map((l) => l.name).sort(), ['NOTES', 'OPENAI_API_KEY']);
      assert.equal(leaks.find((l) => l.name === 'OPENAI_API_KEY')?.reason, 'sensitive-name');
      assert.equal(leaks.find((l) => l.name === 'NOTES')?.reason, 'sensitive-value-format');
      assert.equal(dirty.text.includes('sk-leaked') || dirty.text.includes('ghp_abc'), false, 'never echo secret values');
      const st1 = await get('/api/isolation/proxy/status');
      assert.deepEqual(st1.json, st0.json, 'check-env is a pure dry-run (no counters, no verification, no token)');
      const childEnv = await post('/api/isolation/proxy/check-env', {});
      assert.equal(childEnv.status, 200);
      assert.equal(childEnv.json.clean, true, 'the terminal controller base env is clean even with host secrets in the Panel env');
      assert.deepEqual(await get('/api/isolation/proxy/status').then((r) => r.json), st0.json);
      expectErr(await post('/api/isolation/proxy/check-env', { env: { A: 1 } }), 400, 'ISOLATION_INVALID_REQUEST', 'non-string env');
      expectErr(await post('/api/isolation/proxy/check-env', { env: {}, extra: true }), 400, 'ISOLATION_INVALID_REQUEST', 'unknown field');
      expectErr(await post('/api/isolation/proxy/check-env', '{bad'), 400, 'ISOLATION_INVALID_JSON', 'check-env bad JSON');

      // --- Body parsing sentinels ---
      expectErr(await post('/api/controllers/session/start', '{bad json'), 400, 'ISOLATION_INVALID_JSON', 'malformed JSON start');
      expectErr(await post('/api/controllers/session/start', '[1,2]'), 400, 'ISOLATION_INVALID_REQUEST', 'array body');
      expectErr(await post('/api/controllers/session/start', JSON.stringify({ pad: 'x'.repeat(1_200_000) })), 413, 'ISOLATION_BODY_TOO_LARGE', 'oversize');

      // --- Start validation & capability 501s ---
      const base = { controllers: ['terminal', 'browser'], mode: 'native', targetBackend: 'local-os-sandbox', allowedOrigins: ['https://app.example'] };
      expectErr(await post('/api/controllers/session/start', { ...base, mode: undefined }), 400, 'ISOLATION_INVALID_REQUEST', 'missing mode');
      expectErr(await post('/api/controllers/session/start', { ...base, mode: 'yolo' }), 400, 'ISOLATION_INVALID_REQUEST', 'invalid mode');
      expectErr(await post('/api/controllers/session/start', { ...base, targetBackend: undefined }), 400, 'ISOLATION_INVALID_REQUEST', 'missing backend');
      expectErr(await post('/api/controllers/session/start', { ...base, controllers: ['terminal', 'robot'] }), 400, 'ISOLATION_INVALID_REQUEST', 'invalid controller');
      expectErr(await post('/api/controllers/session/start', { ...base, controllers: [] }), 400, 'ISOLATION_INVALID_REQUEST', 'empty controllers');
      expectErr(await post('/api/controllers/session/start', { ...base, allowedOrigins: [42] }), 400, 'ISOLATION_INVALID_REQUEST', 'non-string origin');
      expectErr(await post('/api/controllers/session/start', { ...base, allowedOrigins: ['http://app.example'] }), 400, 'ISOLATION_INVALID_REQUEST', 'http origin');
      expectErr(await post('/api/controllers/session/start', { ...base, allowedOrigins: [] }), 400, 'ISOLATION_INVALID_REQUEST', 'empty origins with browser');
      expectErr(await post('/api/controllers/session/start', { ...base, terminalRoot: outsideDir }), 400, 'ISOLATION_INVALID_REQUEST', 'terminalRoot outside workspace');
      expectErr(await post('/api/controllers/session/start', { ...base, humanConfirmed: true }), 400, 'ISOLATION_INVALID_REQUEST', 'unknown field');
      expectErr(await post('/api/controllers/session/start', { ...base, targetBackend: 'docker' }), 501, 'CONTROLLER_BACKEND_UNAVAILABLE', 'docker');
      expectErr(await post('/api/controllers/session/start', { ...base, targetBackend: 'noca-openshell' }), 501, 'CONTROLLER_BACKEND_UNAVAILABLE', 'noca');
      // A remote backend never receives the host workspace path as its root.
      expectErr(await post('/api/controllers/session/start', { ...base, targetBackend: 'docker', terminalRoot: '/workspace' }), 501, 'CONTROLLER_BACKEND_UNAVAILABLE', 'docker with backend root');
      expectErr(await post('/api/controllers/session/start', { controllers: ['computer'], mode: 'native', targetBackend: 'local-os-sandbox', appAllowlist: ['VSCode'] }), 501, 'COMPUTER_DRIVER_UNAVAILABLE', 'computer');
      expectErr(await post('/api/controllers/session/start', { controllers: ['computer'], mode: 'native', targetBackend: 'local-os-sandbox' }), 400, 'COMPUTER_APP_NOT_ALLOWLISTED', 'computer without allowlist');
      assert.equal((await get('/api/controllers/sessions')).json.total, 0, 'refused starts created nothing');

      const started = await post('/api/controllers/session/start', { ...base, terminalRoot: 'sub' });
      assert.equal(started.status, 201, started.text);
      assert.deepEqual(Object.keys(started.json).sort(), ['grantId', 'session']);
      const session = assertView(started.json.session, 'start');
      const id = session.sessionId as string;
      const firstGrant = started.json.grantId as string;
      let grant = firstGrant;
      assert.match(grant, /^tg_[0-9a-f]{32}$/);
      assert.equal(session.remoteAcknowledged, 'not_applicable');
      // Default terminal root = the active workspace.
      const started2 = await post('/api/controllers/session/start', startBody);
      assert.equal(started2.status, 201, started2.text);
      const id2 = (started2.json.session as { sessionId: string }).sessionId;
      const grant2 = started2.json.grantId as string;

      // --- R-23 sessions pagination ---
      for (const q of ['page=0', 'page_size=0', 'page_size=201', 'page_size=-1', 'page=1e20', 'page=abc']) {
        expectErr(await get(`/api/controllers/sessions?${q}`), 400, 'ISOLATION_INVALID_REQUEST', q);
      }
      const list = await get('/api/controllers/sessions?page=2&page_size=1');
      assert.equal(list.status, 200);
      assert.deepEqual(Object.keys(list.json).sort(), ['data', 'page', 'page_size', 'total']);
      assert.equal(list.json.total, 2);
      assert.equal((list.json.data as unknown[]).length, 1);
      assertView((list.json.data as unknown[])[0], 'list');
      assert.equal(list.text.includes(grant) || list.text.includes(grant2), false, 'lists never contain grant ids');

      // Agent-side dispatch never carries the operator factor.
      const action = (sid: string, body: Record<string, unknown>) => post(`/api/controllers/session/${sid}/action`, body, {});

      // --- AC1: zero-credential terminal spawn with a per-action proxy token ---
      const envFile = join(wsDir, 'env-out.json');
      const dump = await action(id2, { controller: 'terminal', action: 'exec', command: NODE, args: ['envdump.cjs', envFile, `controller-session:${id2}`], grantId: grant2 });
      assert.equal(dump.status, 200, dump.text);
      assert.equal((dump.json.result as { outcome: string }).outcome, 'ok', dump.text);
      const seen = JSON.parse(readFileSync(envFile, 'utf8')) as { env: Record<string, string>; inTurnProxy: { status: number; text: string } };
      assert.equal(JSON.stringify(seen.env).includes(opToken), false, 'operator session secret never reaches the terminal child env');
      assert.equal(/aosop_[0-9a-f]{24,}/.test(JSON.stringify(seen.env)), false, 'no operator code or secret in the terminal child env');
      const childToken = seen.env.AGENT_OS_SESSION_TOKEN;
      assert.match(childToken ?? '', /^[0-9a-f]{64}$/, 'child received a per-action session token');
      assert.match(seen.env.AGENT_OS_PROXY_URL ?? '', /^http:\/\/127\.0\.0\.1:\d+$/, 'child received the loopback proxy URL');
      if (!IS_WIN) assert.ok((seen.env.AGENT_OS_PROXY_SOCKET ?? '').endsWith('proxy.sock'), 'POSIX: child received the proxy socket path');
      for (const [k, v] of Object.entries(FAKE_SECRETS)) {
        assert.equal(k in seen.env, false, `host ${k} not in child env`);
        assert.equal(JSON.stringify(seen.env).includes(v), false, `host ${k} value not in child env`);
      }
      for (const k of Object.keys(seen.env)) {
        assert.ok(!/KEY|SECRET|PASS|CREDENTIAL|AUTH/i.test(k) || k === 'AGENT_OS_SESSION_TOKEN', `no secret-named entries in child env (${k})`);
      }
      assert.notEqual(seen.inTurnProxy.status, 401, `token was live during the turn: ${seen.inTurnProxy.text.slice(0, 200)}`);
      assert.equal(seen.inTurnProxy.status, 403, `token scope authorises no upstream host: ${seen.inTurnProxy.text.slice(0, 200)}`);
      assert.equal(dump.text.includes(childToken), false, 'token never in the API response');
      assert.ok(/token=\[REDACTED[_:]/.test(dump.text), `token redacted (not dropped) from captured output: ${dump.text}`);
      // Revoked at exit: the proxy now refuses it.
      const pu = new URL(seen.env.AGENT_OS_PROXY_URL);
      const afterTurn = await new Promise<number>((res) => {
        const r = httpRequest(
          { host: pu.hostname, port: Number(pu.port), method: 'POST', path: '/proxy/forward', headers: { 'Content-Type': 'application/json', 'X-Sandbox-Token': childToken } },
          (resp) => {
            resp.resume();
            resp.on('end', () => res(resp.statusCode ?? 0));
          },
        );
        r.on('error', () => res(0));
        r.end(JSON.stringify({ url: 'https://api.example.com/v1/x', action: 'chat', target: `controller-session:${id2}` }));
      });
      assert.equal(afterTurn, 401, 'per-action token revoked when the command exited');
      const st2 = await get('/api/isolation/proxy/status');
      assert.equal(st2.json.zeroSecretEnvVerified, true, 'verified only after a real clean spawn');
      const lv = st2.json.lastVerification as { source: string; leakCount: number; verifiedAt: string };
      assert.equal(lv.source, 'controller-terminal');
      assert.equal(lv.leakCount, 0);
      assert.ok(!Number.isNaN(Date.parse(lv.verifiedAt)));
      assert.equal(st2.json.activeSessions, 0, 'no live proxy tokens after the turn');
      assert.equal(st2.json.blockedCredentialLeaks, 0);
      const dumpAudit = await get(`/api/controllers/session/${id2}/audit?page=1&page_size=200`);
      assert.equal(dumpAudit.text.includes(childToken), false, 'token never in the audit');
      for (const v of Object.values(FAKE_SECRETS)) assert.equal(dumpAudit.text.includes(v) || dump.text.includes(v), false, 'no host secret in response/audit');
      rmSync(envFile, { force: true });

      // --- More terminal actions ---
      const okRun = await action(id2, { controller: 'terminal', action: 'exec', command: NODE, args: ['ok.cjs'], grantId: grant2 });
      assert.equal(okRun.status, 200, okRun.text);
      assert.deepEqual(Object.keys(okRun.json).sort(), ['auditId', 'result']);
      const okRes = okRun.json.result as Record<string, unknown>;
      assert.deepEqual(Object.keys(okRes).sort(), ['exitCode', 'exitSignal', 'ok', 'outcome', 'summary']);
      assert.equal(okRes.ok, true);
      assert.equal(okRes.outcome, 'ok');
      assert.equal(okRes.exitCode, 0);
      assert.equal(String(okRes.summary).includes('sk-ant-api03-abc'), false, 'summary redacted');
      const failRun = await action(id2, { controller: 'terminal', action: 'exec', command: NODE, args: ['exit3.cjs'], grantId: grant2 });
      assert.equal(failRun.status, 200);
      assert.equal((failRun.json.result as { ok: boolean }).ok, false);
      assert.equal((failRun.json.result as { outcome: string }).outcome, 'failed');
      assert.equal((failRun.json.result as { exitCode: number }).exitCode, 3);
      expectErr(await action(id2, { controller: 'terminal', action: 'exec', command: 'sh', args: ['-c', 'id'], grantId: grant2 }), 403, 'CONTROLLER_TERMINAL_POLICY_DENIED', 'shell');
      expectErr(await action(id2, { controller: 'terminal', action: 'exec', command: NODE, args: ['ok.cjs'], cwd: outsideDir, grantId: grant2 }), 403, 'CONTROLLER_TERMINAL_POLICY_DENIED', 'cwd outside');
      expectErr(await action(id2, { controller: 'terminal', action: 'exec', command: NODE, args: ['ok.cjs'], timeoutMs: 10 ** 10, grantId: grant2 }), 400, 'ISOLATION_INVALID_REQUEST', 'timeout bound');
      expectErr(await action(id2, { controller: 'terminal', action: 'Erase', command: 'ls', grantId: grant2 }), 400, 'ISOLATION_INVALID_REQUEST', 'unknown action');
      expectErr(await action(id2, { controller: 'terminal', action: 'exec', command: 'ls', grantId: grant2, humanConfirmed: true }), 400, 'ISOLATION_INVALID_REQUEST', 'humanConfirmed flag rejected');
      expectErr(await action(id2, { controller: 'terminal', action: 'exec', command: 'ls', grantId: 'agent-picked-grant' }), 403, 'CONTROLLER_GRANT_REVOKED', 'client grant');
      expectErr(await action(id2, { controller: 'terminal', action: 'exec', command: 'ls' }), 400, 'ISOLATION_INVALID_REQUEST', 'missing grant');
      expectErr(await post(`/api/controllers/session/${id2}/action`, '{oops'), 400, 'ISOLATION_INVALID_JSON', 'action bad JSON');
      expectErr(await action('tcs_doesnotexist', { controller: 'terminal', action: 'exec', command: 'ls', grantId: grant2 }), 404, 'CONTROLLER_SESSION_NOT_FOUND', 'unknown session');
      expectErr(await action('bad.id', { controller: 'terminal', action: 'exec', command: 'ls', grantId: grant2 }), 400, 'ISOLATION_INVALID_REQUEST', 'malformed id');

      // Receipt-gated terminal command (git push): 403 with termsDigest → signed → runs (fails honestly: not a repo).
      const push = { controller: 'terminal', action: 'exec', command: 'git', args: ['push', 'origin', 'main'], grantId: grant2 };
      const need = await action(id2, push);
      expectErr(need, 403, 'TERMINAL_RECEIPT_REQUIRED', 'git push');
      assert.equal(typeof need.json.termsDigest, 'string');
      assert.equal(typeof need.json.actionSummary, 'string');
      const otherKp = generateKeyPairSync('ed25519');
      const untrusted = signDecisionReceiptEd25519(
        { version: 1, request_id: 'http-push-untrusted', lobby_id: 'local', decision: 'approved', agent_id: 'agent-1', terms_digest: need.json.termsDigest as string, decided_by: 'x', decided_at: new Date().toISOString() },
        { privateKey: otherKp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), publicKey: otherKp.publicKey.export({ type: 'spki', format: 'pem' }).toString(), signerId: 'x' },
      );
      expectErr(await action(id2, { ...push, decisionReceipt: untrusted }), 403, 'TERMINAL_RECEIPT_REQUIRED', 'untrusted signer');
      expectErr(await action(id2, { ...push, decisionReceipt: sign('0'.repeat(64), 'http-push-wrong') }), 403, 'TERMINAL_RECEIPT_REQUIRED', 'wrong terms digest');
      const receipt = sign(need.json.termsDigest as string, 'http-push-1');
      const pushed = await action(id2, { ...push, decisionReceipt: receipt });
      assert.equal(pushed.status, 200, pushed.text);
      assert.equal((pushed.json.result as { ok: boolean }).ok, false, 'git push outside a repository fails honestly');
      expectErr(await action(id2, { ...push, decisionReceipt: receipt }), 403, 'TERMINAL_RECEIPT_REQUIRED', 'receipt replay');

      // Browser: recorded_only (no CDP transport) — never reported as executed.
      const nav = await action(id, { controller: 'browser', action: 'navigate', url: 'https://app.example/docs', grantId: grant });
      assert.equal(nav.status, 200, nav.text);
      assert.equal((nav.json.result as { outcome: string }).outcome, 'recorded_only');
      assert.equal((nav.json.result as { ok: boolean }).ok, false);
      expectErr(await action(id, { controller: 'browser', action: 'navigate', url: 'https://evil.example/', grantId: grant }), 403, 'BROWSER_TAKEOVER_ORIGIN_BLOCKED', 'origin');

      // --- Take Over with an in-flight command, handback, grant reuse ---
      expectErr(await post(`/api/controllers/session/${id}/handback`, {}, {}), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'handback without operator token refused');
      expectErr(await post(`/api/controllers/session/${id}/handback`, {}, opHeaders()), 409, 'CONTROLLER_HANDBACK_INVALID_STATE', 'handback while active');
      const pidFile = join(wsDir, 'sub', 'tree.pid');
      const inFlight = action(id, { controller: 'terminal', action: 'exec', command: NODE, args: ['tree.cjs', pidFile], grantId: grant, timeoutMs: 60_000 });
      const early = await Promise.race([inFlight, new Promise<null>((r) => setTimeout(() => r(null), 300))]);
      assert.equal(early, null, `in-flight command must still be running: ${early ? early.text : ''}`);
      assert.ok(await waitFor(() => readPid(pidFile) > 0, 10_000), 'in-flight command started');
      const gpid = readPid(pidFile);
      strayPids.push(gpid);
      const stLive = await get('/api/isolation/proxy/status');
      assert.equal(stLive.json.activeSessions, 1, 'one live per-action token while the command runs');
      expectErr(await post(`/api/controllers/session/${id}/takeover`, {}), 400, 'ISOLATION_INVALID_REQUEST', 'takeover needs inputSource');
      expectErr(await post(`/api/controllers/session/${id}/takeover`, { inputSource: 'voice' }), 400, 'ISOLATION_INVALID_REQUEST', 'bad inputSource');
      const to = await post(`/api/controllers/session/${id}/takeover`, { inputSource: 'keyboard' });
      assert.equal(to.status, 200, to.text);
      assert.deepEqual(Object.keys(to.json).sort(), ['localSuspendedAt', 'remoteAcknowledged', 'session']);
      assert.equal(assertView(to.json.session, 'takeover').status, 'human_takeover');
      assert.equal(to.json.remoteAcknowledged, 'not_applicable');
      const late = await inFlight;
      expectErr(late, 409, 'HUMAN_TAKEOVER_ACTIVE', 'late in-flight result');
      assert.ok(await waitFor(() => !pidAlive(gpid), 6000), 'in-flight process tree (incl. grandchild) killed');
      assert.equal((await get('/api/isolation/proxy/status')).json.activeSessions, 0, 'aborted command token revoked');
      const to2 = await post(`/api/controllers/session/${id}/takeover`, { inputSource: 'pointer' });
      assert.equal(to2.status, 200);
      assert.equal(to2.json.localSuspendedAt, to.json.localSuspendedAt, 'takeover is idempotent');
      expectErr(await action(id, { controller: 'browser', action: 'navigate', url: 'https://app.example/', grantId: grant }), 409, 'HUMAN_TAKEOVER_ACTIVE', 'dispatch during takeover');
      expectErr(await post(`/api/controllers/session/${id}/handback`, { freshGrantId: 'agent-picked-grant' }, opHeaders()), 400, 'ISOLATION_INVALID_REQUEST', 'client-chosen grant refused');
      const hb = await post(`/api/controllers/session/${id}/handback`, {}, opHeaders());
      assert.equal(hb.status, 200, hb.text);
      assert.deepEqual(Object.keys(hb.json).sort(), ['grantId', 'session']);
      const fresh = hb.json.grantId as string;
      assert.match(fresh, /^tg_[0-9a-f]{32}$/);
      assert.notEqual(fresh, grant);
      assert.equal(assertView(hb.json.session, 'handback').status, 'active');
      expectErr(await action(id, { controller: 'browser', action: 'navigate', url: 'https://app.example/', grantId: grant }), 403, 'CONTROLLER_GRANT_REVOKED', 'old grant reuse');
      const nav2 = await action(id, { controller: 'browser', action: 'navigate', url: 'https://app.example/', grantId: fresh });
      assert.equal(nav2.status, 200);
      grant = fresh;

      // --- Allowlist ---
      expectErr(await post(`/api/controllers/session/${id}/allowlist`, '{nope'), 400, 'ISOLATION_INVALID_JSON', 'allowlist bad JSON');
      expectErr(await post(`/api/controllers/session/${id}/allowlist`, { allowedOrigins: ['https://*'] }), 400, 'ISOLATION_INVALID_REQUEST', 'wildcard');
      expectErr(await post(`/api/controllers/session/${id}/allowlist`, {}), 400, 'ISOLATION_INVALID_REQUEST', 'empty patch');
      const al = await post(`/api/controllers/session/${id}/allowlist`, { allowedOrigins: ['https://app.example', 'https://docs.example'] });
      assert.equal(al.status, 200, al.text);
      assert.deepEqual(assertView(al.json.session, 'allowlist').allowedOrigins, ['https://app.example', 'https://docs.example']);

      // --- Lite confirm flow ---
      const lite = await post('/api/controllers/session/start', { controllers: ['terminal'], mode: 'lite', targetBackend: 'local-os-sandbox' });
      assert.equal(lite.status, 201, lite.text);
      const liteId = (lite.json.session as { sessionId: string }).sessionId;
      const liteGrant = lite.json.grantId as string;
      const step = { controller: 'terminal', action: 'exec', command: NODE, args: ['ok.cjs'], grantId: liteGrant };
      const ch = await action(liteId, step);
      expectErr(ch, 409, 'CONTROLLER_LITE_APPROVAL_REQUIRED', 'lite challenge');
      const conf = ch.json.confirmation as { confirmationId: string; actionSummary: string; expiresAt: string };
      assert.deepEqual(Object.keys(conf).sort(), ['actionSummary', 'confirmationId', 'expiresAt']);
      expectErr(await post(`/api/controllers/session/${liteId}/confirm`, { confirmationId: 'tcc_nope' }, {}), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'confirm without operator token refused');
      expectErr(await post(`/api/controllers/session/${liteId}/confirm`, { confirmationId: 'tcc_nope' }, opHeaders()), 404, 'CONTROLLER_CONFIRMATION_NOT_FOUND', 'unknown confirmation');
      expectErr(await post(`/api/controllers/session/${liteId}/confirm`, {}, opHeaders()), 400, 'ISOLATION_INVALID_REQUEST', 'missing confirmationId');
      const cf = await post(`/api/controllers/session/${liteId}/confirm`, { confirmationId: conf.confirmationId }, opHeaders());
      assert.equal(cf.status, 200, cf.text);
      assert.deepEqual(cf.json, { confirmationId: conf.confirmationId, confirmed: true, expiresAt: conf.expiresAt });
      expectErr(await action(liteId, { ...step, args: ['exit3.cjs'], confirmationId: conf.confirmationId }), 409, 'CONTROLLER_LITE_APPROVAL_REQUIRED', 'confirmation bound to the exact action');
      const ran = await action(liteId, { ...step, confirmationId: conf.confirmationId });
      assert.equal(ran.status, 200, ran.text);
      assert.equal((ran.json.result as { outcome: string }).outcome, 'ok');
      expectErr(await action(liteId, { ...step, confirmationId: conf.confirmationId }), 409, 'CONTROLLER_LITE_APPROVAL_REQUIRED', 'single use');
      // Lite + receipt: after a valid confirmation the re-post gets the receipt 403 (not a second 409).
      const litePush = { controller: 'terminal', action: 'exec', command: 'git', args: ['push'], grantId: liteGrant };
      const ch2 = await action(liteId, litePush);
      expectErr(ch2, 409, 'CONTROLLER_LITE_APPROVAL_REQUIRED', 'lite push challenge');
      const c2 = (ch2.json.confirmation as { confirmationId: string }).confirmationId;
      assert.equal((await post(`/api/controllers/session/${liteId}/confirm`, { confirmationId: c2 }, opHeaders())).status, 200);
      expectErr(await action(liteId, { ...litePush, confirmationId: c2 }), 403, 'TERMINAL_RECEIPT_REQUIRED', 'lite push needs a receipt after confirm');

      // --- Kill with an in-flight action, idempotency, refusals ---
      rmSync(pidFile, { force: true });
      const inFlight2 = action(id, { controller: 'terminal', action: 'exec', command: NODE, args: ['tree.cjs', pidFile], grantId: grant, timeoutMs: 60_000 });
      assert.ok(await waitFor(() => readPid(pidFile) > 0, 10_000), 'second in-flight command started');
      const gpid2 = readPid(pidFile);
      strayPids.push(gpid2);
      const k1 = await post(`/api/controllers/session/${id}/kill`, { inputSource: 'pointer' });
      assert.equal(k1.status, 200, k1.text);
      assert.deepEqual(Object.keys(k1.json).sort(), ['inFlightOutcomes', 'localSuspendedAt', 'remoteAcknowledged', 'session']);
      assert.equal(assertView(k1.json.session, 'kill').status, 'killed');
      assert.equal(k1.json.remoteAcknowledged, 'not_applicable');
      const outcomes = k1.json.inFlightOutcomes as Array<{ actionId: string; outcome: string }>;
      assert.equal(outcomes.length, 1);
      assert.deepEqual(Object.keys(outcomes[0]).sort(), ['actionId', 'outcome']);
      assert.equal(outcomes[0].outcome, 'killed');
      expectErr(await inFlight2, 409, 'CONTROLLER_SESSION_KILLED', 'in-flight result after kill');
      assert.ok(await waitFor(() => !pidAlive(gpid2), 6000), 'killed process tree');
      const k2 = await post(`/api/controllers/session/${id}/kill`, {});
      assert.equal(k2.status, 200);
      assert.equal(k2.json.localSuspendedAt, k1.json.localSuspendedAt, 'kill is idempotent');
      expectErr(await action(id, { controller: 'browser', action: 'navigate', url: 'https://app.example/', grantId: grant }), 409, 'CONTROLLER_SESSION_KILLED', 'dispatch after kill');
      expectErr(await post(`/api/controllers/session/${id}/handback`, {}, opHeaders()), 409, 'CONTROLLER_HANDBACK_INVALID_STATE', 'handback after kill');
      expectErr(await post(`/api/controllers/session/${id}/allowlist`, { allowedOrigins: ['https://app.example'] }), 409, 'CONTROLLER_SESSION_KILLED', 'allowlist after kill');
      const toK = await post(`/api/controllers/session/${id}/takeover`, { inputSource: 'keyboard' });
      assert.equal(toK.status, 200);
      assert.equal(toK.json.localSuspendedAt, k1.json.localSuspendedAt, 'takeover on a killed session is a no-op');
      assert.equal(assertView(toK.json.session, 'takeover-after-kill').status, 'killed');

      // --- Audit replay: R-23, exact step keys, no secrets/grants, delete ---
      for (const q of ['page=0', 'page_size=500', 'page=x']) expectErr(await get(`/api/controllers/session/${id}/audit?${q}`), 400, 'ISOLATION_INVALID_REQUEST', `audit ${q}`);
      const a1 = await get(`/api/controllers/session/${id}/audit?page=1&page_size=3`);
      assert.equal(a1.status, 200);
      assert.deepEqual(Object.keys(a1.json).sort(), ['data', 'page', 'page_size', 'total']);
      const total = a1.json.total as number;
      assert.ok(total > 6, `audit total ${total}`);
      const allAudit = await get(`/api/controllers/session/${id}/audit?page=1&page_size=200`);
      const steps = allAudit.json.data as Array<Record<string, unknown>>;
      assert.equal(steps.length, total);
      const allowedKeys = ['id', 'at', 'controller', 'action', 'outcome', 'summary', 'inputSource', 'receiptDigest', 'screenshotRef'];
      for (const s of steps) for (const k of Object.keys(s)) assert.ok(allowedKeys.includes(k), `audit key ${k}`);
      for (let i = 1; i < steps.length; i += 1) assert.ok(String(steps[i - 1].at) <= String(steps[i].at), 'audit oldest first');
      assert.ok(steps.some((s) => s.outcome === 'killed' && s.inputSource === 'pointer'));
      assert.ok(steps.some((s) => s.outcome === 'stale_after_takeover'));
      for (const g of [grant, firstGrant]) assert.equal(allAudit.text.includes(g), false, 'audit never contains grant ids');
      const pushAudit = await get(`/api/controllers/session/${id2}/audit?page=1&page_size=200`);
      assert.ok((pushAudit.json.data as Array<{ receiptDigest?: string }>).some((s) => s.receiptDigest === receipt.payload_digest), 'receiptDigest = payload_digest');
      assert.equal(pushAudit.text.includes('sk-ant-api03-abc'), false);
      expectErr(await api(port, 'DELETE', `/api/controllers/session/${id}/audit`), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'audit delete without operator');
      const del = await api(port, 'DELETE', `/api/controllers/session/${id}/audit`, undefined, opHeaders());
      assert.equal(del.status, 200);
      assert.deepEqual(Object.keys(del.json), ['deleted']);
      assert.equal(del.json.deleted, total);
      assert.equal((await get(`/api/controllers/session/${id}/audit`)).json.total, 0);
      expectErr(await get('/api/controllers/session/tcs_unknown/audit'), 404, 'CONTROLLER_SESSION_NOT_FOUND', 'audit unknown');

      // --- Restart durability: killed stays killed, live sessions come back paused without a grant ---
      await stopPanel(panel);
      if (!IS_WIN) assert.equal(existsSync(join(userDataDir, 'isolation', 'proxy.sock')), false, 'proxy socket removed on graceful shutdown');
      panel = bootPanel(port, panelEnv);
      await waitForPanel(port, panel);
      const oldOpHeaders = opHeaders();
      opToken = await pairOperatorSession(panel);
      opHeaders = () => ({ 'X-Agent-OS-Operator-Session': opToken, Origin: `http://127.0.0.1:${port}` });
      assert.notEqual(opHeaders()['X-Agent-OS-Operator-Session'], oldOpHeaders['X-Agent-OS-Operator-Session'], 'operator session secret rotates on Panel restart');
      expectErr(await post(`/api/controllers/session/${id2}/handback`, {}, oldOpHeaders), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'pre-restart operator token rejected');
      const after = await get('/api/controllers/sessions?page=1&page_size=50');
      const byId = new Map((after.json.data as Array<{ sessionId: string; status: string; grantActive: boolean }>).map((s) => [s.sessionId, s]));
      assert.equal(byId.get(id)?.status, 'killed', 'kill survives a Panel restart');
      assert.equal(byId.get(id2)?.status, 'paused_disconnected', 'live session restarts paused');
      assert.equal(byId.get(id2)?.grantActive, false);
      expectErr(await action(id2, { controller: 'terminal', action: 'exec', command: NODE, args: ['ok.cjs'], grantId: grant2 }), 409, 'CONTROLLER_PAUSED_DISCONNECTED', 'no resume after restart');
      expectErr(await post(`/api/controllers/session/${id}/handback`, {}, opHeaders()), 409, 'CONTROLLER_HANDBACK_INVALID_STATE', 'killed after restart');
      const hb2 = await post(`/api/controllers/session/${id2}/handback`, {}, opHeaders());
      assert.equal(hb2.status, 200, hb2.text);
      assert.notEqual(hb2.json.grantId, grant2);
      const stR = await get('/api/isolation/proxy/status');
      assert.equal(stR.json.zeroSecretEnvVerified, false, 'verification is per proxy lifetime (fresh after restart)');
    });

    await check('Hosted surface → 403 ISOLATION_HOSTED_DENIED before any body is read or state touched', async () => {
      let touched = false;
      const controllers = new UnifiedTargetControllerManager({ getTrustedSignerKeys: () => [] });
      const proxy = new CredentialIsolatingProxy();
      const captured: { status: number; body: Record<string, unknown> }[] = [];
      const routes: Array<[string, string]> = [
        ['GET', '/api/isolation/proxy/status'],
        ['POST', '/api/isolation/proxy/check-env'],
        ['POST', '/api/controllers/session/start'],
        ['GET', '/api/controllers/sessions'],
        ['POST', '/api/controllers/session/tcs_x/kill'],
      ];
      for (const [method, path] of routes) {
        const handled = await handleIsolationRoutes(
          {
            req: { headers: { host: '127.0.0.1:4800' }, method } as unknown as IncomingMessage,
            res: {} as ServerResponse,
            url: new URL(`http://127.0.0.1:4800${path}`),
            path,
            method,
            parseBody: async () => {
              touched = true;
              return {};
            },
            sendJson: (_res, data, status) => captured.push({ status: status ?? 200, body: data as Record<string, unknown> }),
            isAllowedLocalMutation: () => true,
            matchRoute: () => null,
            broadcastWs: () => {},
          },
          { getSurface: () => 'hosted', getActiveWorkspaceDir: () => tmpDir, proxy, controllers },
        );
        assert.equal(handled, true);
      }
      assert.equal(touched, false, 'no body is read on hosted surfaces');
      assert.equal(captured.length, routes.length);
      for (const c of captured) {
        assert.equal(c.status, 403);
        assert.equal(c.body.code, ISOLATION_HOSTED_DENIED_CODE);
      }
      assert.equal(controllers.listSessions().total, 0);
      controllers.dispose();
    });

    await check('Compiled dist/workbench-ui/ includes LiveViewport with Ctrl+Shift+T, aria-live, Emergency Kill, zero CDN links, and zero inline scripts', () => {
      const distDir = join(REPO_ROOT, 'dist', 'workbench-ui');
      assert.ok(existsSync(join(distDir, 'index.html')), 'dist/workbench-ui/index.html missing — run npm run build-workbench-ui');
      const indexHtml = readFileSync(join(distDir, 'index.html'), 'utf8');
      assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false, 'index.html must not contain inline <script>');
      assert.equal(/https?:\/\/(?:cdn\.|fonts\.googleapis\.com|unpkg\.com|jsdelivr\.net)/i.test(indexHtml), false, 'index.html must not load CDNs');
      const assetsDir = join(distDir, 'assets');
      const jsText = readdirSync(assetsDir)
        .filter((f) => f.endsWith('.js'))
        .map((f) => readFileSync(join(assetsDir, f), 'utf8'))
        .join('\n');
      assert.ok(jsText.includes('Ctrl+Shift+T'), 'Compiled bundle must include Ctrl+Shift+T shortcut');
      assert.ok(jsText.includes('Emergency Kill'), 'Compiled bundle must include Emergency Kill control');
      assert.ok(jsText.includes('aria-live'), 'Compiled bundle must include aria-live announcements');
      assert.ok(jsText.includes('/api/isolation/proxy/status'), 'Compiled bundle must call /api/isolation/proxy/status');
    });

    await check('Symmetrical 142×142×31 catalog audit passes with zero drift and zero overlap violations', () => {
      const audit = auditAgentRoster({ rootDir: REPO_ROOT });
      assert.equal(audit.violations.length, 0, `Roster violations: ${JSON.stringify(audit.violations)}`);
      assert.equal(audit.agentCount, 142, `Expected 142 agents, got ${audit.agentCount}`);
      assert.equal(audit.skillCount, 142, `Expected 142 skills, got ${audit.skillCount}`);
      const presets = JSON.parse(readFileSync(join(REPO_ROOT, 'agent-os', 'sub-agents', 'presets.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(Object.keys(presets).length, 31, `Expected 31 presets, got ${Object.keys(presets).length}`);
      assert.ok(presets['noca-isolated-computer-use-squad'], 'Missing noca-isolated-computer-use-squad preset');
      const syncOut = execFileSync(NODE, [join(REPO_ROOT, 'scripts', 'sync-roster-catalog.mjs'), '--check'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true });
      assert.ok(syncOut.includes('0 drift'), `Catalog drift detected: ${syncOut}`);
    });
  } finally {
    if (panel) await stopPanel(panel);
    for (const pid of strayPids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\nverify-phase37-noca-isolation: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('verify-phase37-noca-isolation crashed:', err);
  process.exit(1);
});
