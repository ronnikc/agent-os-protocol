// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 fix wave (A1) — human-presence ("operator") factor for the isolation controllers.
 *
 * Boots the REAL local Panel (and, separately, the REAL Panel in `--desktop` mode) and proves over HTTP:
 *   - no page (`/`, `/index.html`, `/workbench/`, `/workbench/pair`, foreign Host) carries the operator
 *     secret or sets the operator cookie;
 *   - the single-use pairing code is printed ONLY to the Panel's stdout; pairing needs a same-origin
 *     loopback POST; wrong codes, reuse, foreign Origin and cross-site requests are refused;
 *     `SIGUSR2` (POSIX) prints a fresh code and invalidates the old one;
 *   - human-only mutations (start, confirm, handback, allowlist widening, DELETE audit) → 403 without the
 *     factor, with a wrong cookie, without Origin, or with a foreign Origin / Sec-Fetch-Site; 2xx with it;
 *   - the DecisionReceipt alternative is bound to a server nonce, the action, the session, the Lite
 *     confirmation id / request digest, is single-use (replay → 403), fresh (stale decided_at → 403) and
 *     needs a trusted signer;
 *   - Take Over, Kill and allowlist narrowing stay available without the factor;
 *   - desktop mode: the code arrives in the private `AGENT_OS_READY` handshake and is consumed once on
 *     the desktop-token-authenticated first page load (Set-Cookie only, never in the body).
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { signDecisionReceiptEd25519, type DecisionReceipt } from '@agent-os-protocol/protocol-core';
import { operatorAuthTermsDigest, operatorRequestDigest, type OperatorAuthTerms } from './panel-routes/operator-auth.js';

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
  setCookie: string;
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
          resolveReq({ status: res.statusCode ?? 0, text, json, setCookie: (res.headers['set-cookie'] ?? []).join('\n') });
        });
      },
    );
    req.on('error', rejectReq);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function expectErr(r: ApiResponse, status: number, code: string | undefined, label: string): void {
  assert.equal(r.status, status, `${label}: status ${r.status} body ${r.text.slice(0, 300)}`);
  if (code !== undefined) assert.equal(r.json.code, code, `${label}: code ${String(r.json.code)} body ${r.text.slice(0, 300)}`);
}

async function waitFor(pred: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return pred();
}

type PanelChild = ChildProcess & { stdoutText: () => string };

function bootPanel(args: string[], env: Record<string, string>): PanelChild {
  const tsxCli = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const child = spawn(NODE, [tsxCli, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', ...args], {
    cwd: REPO_ROOT,
    // Terminal sessions here exercise the operator factor, not the OS sandbox: fall back to the host
    // only where no sandbox exists (e.g. CI without bwrap); see verify-phase37-isolation-sandbox.
    env: { ...process.env, AGENT_OS_PANEL_NO_OPEN: '1', AGENT_OS_CONTROLLER_ALLOW_UNSANDBOXED_TERMINAL: '1', ...env },
    stdio: ['pipe', 'pipe', 'ignore'],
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

interface ReadyInfo {
  panelPort: number;
  pid: number;
  token?: string;
  operatorPairCode?: string;
}

async function readReady(child: PanelChild): Promise<ReadyInfo> {
  const re = /AGENT_OS_READY:(\{.*\})/;
  const ok = await waitFor(() => re.test(child.stdoutText()) || child.exitCode !== null, 60_000);
  assert.ok(ok && re.test(child.stdoutText()), `Panel did not print AGENT_OS_READY (exit ${child.exitCode}): ${child.stdoutText().slice(-500)}`);
  return JSON.parse(re.exec(child.stdoutText())![1]) as ReadyInfo;
}

const PAIR_RE = /\/workbench\/pair#code=(aosop_[0-9a-f]{32})/g;

function pairCodesPrinted(child: PanelChild): string[] {
  return [...child.stdoutText().matchAll(PAIR_RE)].map((m) => m[1]);
}

async function main(): Promise<void> {
  console.log('verify-phase37-operator-auth — Sprint 37.4.0 fix wave A1 (operator human-presence factor)\n');
  const tmpDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'aos-op-')));
  const kp = generateKeyPairSync('ed25519');
  const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const rogue = generateKeyPairSync('ed25519');
  const roguePub = rogue.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const roguePriv = rogue.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const wsDir = join(tmpDir, 'ws');
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, 'one.cjs'), 'process.exit(0);\n');
  writeFileSync(join(wsDir, 'two.cjs'), 'process.exit(0);\n');
  const panels: PanelChild[] = [];

  const sign = (terms: OperatorAuthTerms, opts: { decidedAt?: string; requestId?: string; rogueKey?: boolean } = {}): DecisionReceipt =>
    signDecisionReceiptEd25519(
      {
        version: 1,
        request_id: opts.requestId ?? terms.nonce,
        lobby_id: 'local',
        decision: 'approved',
        agent_id: 'operator-console',
        terms_digest: operatorAuthTermsDigest(terms),
        decided_by: 'owner',
        decided_at: opts.decidedAt ?? new Date().toISOString(),
      },
      opts.rogueKey ? { privateKey: roguePriv, publicKey: roguePub, signerId: 'rogue' } : { privateKey: privPem, publicKey: pubPem, signerId: 'owner' },
    );

  try {
    // ------------------------------------------------------------------ local (browser) mode
    const port = 5500 + Math.floor(Math.random() * 400);
    const panel = bootPanel(['--port', String(port)], {
      AGENT_OS_USER_DATA_DIR: join(tmpDir, 'ud'),
      AGENT_OS_ACTIVE_WORKSPACE_DIR: wsDir,
      AGENT_OS_WORKBENCH_TRUSTED_SIGNERS: pubPem,
    });
    panels.push(panel);
    const ready = await readReady(panel);
    assert.equal(ready.operatorPairCode, undefined, 'local mode never puts the code in the READY handshake');
    await waitFor(() => pairCodesPrinted(panel).length > 0, 20_000);
    const ORIGIN = `http://127.0.0.1:${port}`;
    let cookieSecret = '';
    const op = (): Record<string, string> => ({ Cookie: `agent_os_op=${cookieSecret}`, Origin: ORIGIN });
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) => api(port, 'POST', path, body, headers);
    const nonce = async (): Promise<string> => {
      const r = await post('/api/controllers/operator/nonce', {});
      assert.equal(r.status, 200, r.text);
      assert.match(String(r.json.nonce), /^aosn_[0-9a-f]{32}$/);
      return r.json.nonce as string;
    };

    await check('No page or GET body carries the operator secret or sets the operator cookie (incl. foreign Host)', async () => {
      for (const [path, headers] of [
        ['/', {}],
        ['/index.html', {}],
        ['/workbench/', {}],
        ['/workbench/pair', {}],
        ['/workbench/live', {}],
        ['/', { Host: 'evil.example.com' }],
        ['/workbench/', { Host: 'evil.example.com' }],
        ['/api/workbench/operator/status', {}],
        ['/api/workbench/capabilities', {}],
        ['/api/isolation/proxy/status', {}],
      ] as Array<[string, Record<string, string>]>) {
        const r = await api(port, 'GET', path, undefined, headers);
        assert.equal(/aosop_[0-9a-f]{24,}/.test(r.text), false, `${path} ${JSON.stringify(headers)} body carries no operator secret`);
        assert.equal(r.setCookie.includes('agent_os_op'), false, `${path} ${JSON.stringify(headers)} sets no operator cookie`);
        assert.equal(r.text.includes('agent-os-operator-token'), false, `${path}: no operator meta tag`);
      }
      const st = await api(port, 'GET', '/api/workbench/operator/status');
      assert.deepEqual(st.json, { paired: false, pairPath: '/workbench/pair' });
      expectErr(await api(port, 'GET', '/api/workbench/operator/status', undefined, { Host: 'evil.example.com' }), 403, undefined, 'status foreign Host');
    });

    await check('Pairing: stdout-only single-use code, same-origin POST only, strict body, SIGUSR2 re-issue', async () => {
      let code = pairCodesPrinted(panel)[0];
      assert.ok(code, 'pairing link printed to the Panel stdout');
      const pair = (body: unknown, headers: Record<string, string> = { Origin: ORIGIN }) => post('/api/workbench/operator/pair', body, headers);
      expectErr(await pair({ code }, {}), 403, 'OPERATOR_PAIR_REFUSED', 'pair without Origin');
      expectErr(await pair({ code }, { Origin: 'http://localhost:' + port }), 403, 'OPERATOR_PAIR_REFUSED', 'pair from a different (loopback) origin');
      expectErr(await pair({ code }, { Origin: 'http://127.0.0.1:1' }), 403, undefined, 'pair from a foreign port origin');
      expectErr(await pair({ code }, { Origin: 'https://evil.example.com' }), 403, undefined, 'pair from a foreign origin');
      expectErr(await pair({ code }, { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-site' }), 403, 'OPERATOR_PAIR_REFUSED', 'pair same-site (not same-origin)');
      expectErr(await pair({ code }, { Origin: ORIGIN, Host: 'evil.example.com' }), 403, undefined, 'pair with foreign Host');
      expectErr(await pair('{nope'), 400, 'OPERATOR_INVALID_JSON', 'pair bad JSON');
      expectErr(await pair({ code, extra: 1 }), 400, 'OPERATOR_INVALID_REQUEST', 'pair unknown field');
      expectErr(await pair({}), 400, 'OPERATOR_INVALID_REQUEST', 'pair missing code');
      expectErr(await pair(JSON.stringify({ pad: 'x'.repeat(1_200_000) })), 413, 'OPERATOR_BODY_TOO_LARGE', 'pair oversize');
      expectErr(await pair({ code: `aosop_${randomBytes(16).toString('hex')}` }), 403, 'OPERATOR_PAIR_REFUSED', 'wrong code');
      if (!IS_WIN) {
        // Terminal-only re-issue path: SIGUSR2 to the real Panel pid prints a fresh link, old code dies.
        process.kill(ready.pid, 'SIGUSR2');
        assert.ok(await waitFor(() => pairCodesPrinted(panel).length >= 2, 10_000), 'SIGUSR2 prints a new pairing link');
        const fresh = pairCodesPrinted(panel)[1];
        assert.notEqual(fresh, code);
        expectErr(await pair({ code }), 403, 'OPERATOR_PAIR_REFUSED', 'superseded code');
        code = fresh;
      }
      const ok = await pair({ code });
      assert.equal(ok.status, 200, ok.text);
      assert.deepEqual(ok.json, { paired: true });
      const m = /agent_os_op=(aosop_[0-9a-f]{64}); HttpOnly; SameSite=Strict; Path=\//.exec(ok.setCookie);
      assert.ok(m, `HttpOnly SameSite=Strict Path=/ operator cookie: ${ok.setCookie}`);
      cookieSecret = m[1];
      assert.notEqual(cookieSecret, code, 'cookie secret is distinct from the pairing code');
      assert.equal(ok.text.includes(cookieSecret), false, 'secret never in a response body');
      expectErr(await pair({ code }), 403, 'OPERATOR_PAIR_REFUSED', 'code is single use');
      const st = await api(port, 'GET', '/api/workbench/operator/status', undefined, { Cookie: `agent_os_op=${cookieSecret}` });
      assert.equal(st.json.paired, true);
      assert.equal(st.text.includes(cookieSecret), false);
      const st2 = await api(port, 'GET', '/api/workbench/operator/status', undefined, { Cookie: `agent_os_op=${cookieSecret.slice(0, -1)}${cookieSecret.endsWith('0') ? '1' : '0'}` });
      assert.equal(st2.json.paired, false, 'wrong cookie value is not paired');
    });

    let termId = '';
    await check('Session start needs the factor: none / wrong cookie / no Origin / other Origin / same-site → 403; paired → 201', async () => {
      const body = { controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox' };
      const path = '/api/controllers/session/start';
      expectErr(await post(path, body), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'start without factor');
      expectErr(await post(path, body, { Cookie: `agent_os_op=aosop_${'0'.repeat(64)}`, Origin: ORIGIN }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'wrong cookie');
      expectErr(await post(path, body, { Cookie: `agent_os_op=${cookieSecret}` }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'cookie without Origin');
      expectErr(await post(path, body, { Cookie: `agent_os_op=${cookieSecret}`, Origin: `http://localhost:${port}` }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'cookie with another origin');
      expectErr(await post(path, body, { ...op(), 'Sec-Fetch-Site': 'same-site' }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'cookie with Sec-Fetch-Site same-site');
      expectErr(await post(path, body, { ...op(), Origin: 'https://evil.example.com' }), 403, undefined, 'cookie with foreign Origin');
      assert.equal((await api(port, 'GET', '/api/controllers/sessions')).json.total, 0, 'refused starts created nothing');
      const ok = await post(path, body, { ...op(), 'Sec-Fetch-Site': 'same-origin' });
      assert.equal(ok.status, 201, ok.text);
      termId = (ok.json.session as { sessionId: string }).sessionId;
    });

    await check('Hand Back: Take Over needs no factor; handback 403 without / with foreign Origin, 200 with the cookie', async () => {
      const to = await post(`/api/controllers/session/${termId}/takeover`, { inputSource: 'keyboard' });
      assert.equal(to.status, 200, `takeover is a safety action and needs no factor: ${to.text}`);
      expectErr(await post(`/api/controllers/session/${termId}/handback`, {}), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'handback without factor');
      expectErr(await post(`/api/controllers/session/${termId}/handback`, {}, { Cookie: `agent_os_op=${cookieSecret}`, Origin: 'http://127.0.0.1:1' }), 403, undefined, 'handback foreign Origin');
      const hb = await post(`/api/controllers/session/${termId}/handback`, {}, op());
      assert.equal(hb.status, 200, hb.text);
      assert.match(String(hb.json.grantId), /^tg_/);
    });

    await check('Receipt alternative: nonce-bound, single use, fresh, trusted signer, bound to session', async () => {
      const takeover = async () => assert.equal((await post(`/api/controllers/session/${termId}/takeover`, { inputSource: 'pointer' })).status, 200);
      await takeover();
      const n1 = await nonce();
      const r1 = sign({ action: 'handback', sessionId: termId, nonce: n1 });
      const ok = await post(`/api/controllers/session/${termId}/handback`, { decisionReceipt: r1 });
      assert.equal(ok.status, 200, `bound fresh receipt hands back without the cookie: ${ok.text}`);
      await takeover();
      expectErr(await post(`/api/controllers/session/${termId}/handback`, { decisionReceipt: r1 }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'receipt replay');
      const n2 = await nonce();
      const stale = sign({ action: 'handback', sessionId: termId, nonce: n2 }, { decidedAt: new Date(Date.now() - 6 * 60_000).toISOString() });
      expectErr(await post(`/api/controllers/session/${termId}/handback`, { decisionReceipt: stale }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'stale decided_at');
      const old2020 = sign({ action: 'handback', sessionId: termId, nonce: n2 }, { decidedAt: '2020-01-01T00:00:00.000Z' });
      expectErr(await post(`/api/controllers/session/${termId}/handback`, { decisionReceipt: old2020 }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', '2020-dated receipt');
      const future = sign({ action: 'handback', sessionId: termId, nonce: n2 }, { decidedAt: new Date(Date.now() + 5 * 60_000).toISOString() });
      expectErr(await post(`/api/controllers/session/${termId}/handback`, { decisionReceipt: future }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'future decided_at');
      const unknownNonce = `aosn_${randomBytes(16).toString('hex')}`;
      expectErr(
        await post(`/api/controllers/session/${termId}/handback`, { decisionReceipt: sign({ action: 'handback', sessionId: termId, nonce: unknownNonce }) }),
        403,
        'CONTROLLER_OPERATOR_TOKEN_REQUIRED',
        'self-chosen nonce',
      );
      expectErr(
        await post(`/api/controllers/session/${termId}/handback`, { decisionReceipt: sign({ action: 'handback', sessionId: termId, nonce: n2 }, { rogueKey: true }) }),
        403,
        'CONTROLLER_OPERATOR_TOKEN_REQUIRED',
        'untrusted signer',
      );
      expectErr(
        await post(`/api/controllers/session/${termId}/handback`, { decisionReceipt: sign({ action: 'handback', sessionId: 'tcs_other', nonce: n2 }) }),
        403,
        'CONTROLLER_OPERATOR_TOKEN_REQUIRED',
        'receipt for another session',
      );
      expectErr(
        await post(`/api/controllers/session/${termId}/handback`, { decisionReceipt: sign({ action: 'audit_delete', sessionId: termId, nonce: n2 }) }),
        403,
        'CONTROLLER_OPERATOR_TOKEN_REQUIRED',
        'receipt for another action',
      );
      // Failed attempts never burned n2: the correct receipt still works once.
      const good = await post(`/api/controllers/session/${termId}/handback`, { decisionReceipt: sign({ action: 'handback', sessionId: termId, nonce: n2 }) });
      assert.equal(good.status, 200, good.text);
    });

    await check('Lite confirm: 403 without factor; receipt bound to another confirmationId → 403; bound receipt / cookie → 200', async () => {
      const lite = await post('/api/controllers/session/start', { controllers: ['terminal'], mode: 'lite', targetBackend: 'local-os-sandbox' }, op());
      assert.equal(lite.status, 201, lite.text);
      const liteId = (lite.json.session as { sessionId: string }).sessionId;
      const grantId = lite.json.grantId as string;
      const challenge = async (arg: string): Promise<string> => {
        const r = await post(`/api/controllers/session/${liteId}/action`, { controller: 'terminal', action: 'exec', command: NODE, args: [arg], grantId });
        expectErr(r, 409, 'CONTROLLER_LITE_APPROVAL_REQUIRED', 'lite challenge');
        return (r.json.confirmation as { confirmationId: string }).confirmationId;
      };
      const c1 = await challenge('one.cjs');
      const c2 = await challenge('two.cjs');
      expectErr(await post(`/api/controllers/session/${liteId}/confirm`, { confirmationId: c1 }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'confirm without factor');
      const n = await nonce();
      const forC1 = sign({ action: 'confirm', sessionId: liteId, nonce: n, confirmationId: c1 });
      expectErr(await post(`/api/controllers/session/${liteId}/confirm`, { confirmationId: c2, decisionReceipt: forC1 }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'receipt for another confirmationId');
      const ok = await post(`/api/controllers/session/${liteId}/confirm`, { confirmationId: c1, decisionReceipt: forC1 });
      assert.equal(ok.status, 200, ok.text);
      expectErr(await post(`/api/controllers/session/${liteId}/confirm`, { confirmationId: c1, decisionReceipt: forC1 }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'confirm receipt replay');
      assert.equal((await post(`/api/controllers/session/${liteId}/confirm`, { confirmationId: c2 }, op())).status, 200, 'cookie confirm');
    });

    let browserId = '';
    await check('Allowlist: widening 403 without factor (cookie or body-bound receipt → 200); narrowing needs none', async () => {
      const br = await post(
        '/api/controllers/session/start',
        { controllers: ['browser'], mode: 'native', targetBackend: 'local-os-sandbox', allowedOrigins: ['https://app.example', 'https://docs.example'] },
        op(),
      );
      assert.equal(br.status, 201, br.text);
      browserId = (br.json.session as { sessionId: string }).sessionId;
      const path = `/api/controllers/session/${browserId}/allowlist`;
      const widen = { allowedOrigins: ['https://app.example', 'https://evil.example'] };
      expectErr(await post(path, widen), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'widen without factor');
      expectErr(await post(path, { appAllowlist: ['Terminal'] }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'add app without factor');
      const narrow = await post(path, { allowedOrigins: ['https://app.example'] });
      assert.equal(narrow.status, 200, `narrowing reduces privilege and needs no factor: ${narrow.text}`);
      assert.deepEqual((narrow.json.session as { allowedOrigins: string[] }).allowedOrigins, ['https://app.example']);
      const n = await nonce();
      const otherBody = sign({ action: 'allowlist', sessionId: browserId, nonce: n, requestDigest: operatorRequestDigest({ allowedOrigins: ['https://app.example', 'https://ok.example'] }) });
      expectErr(await post(path, { ...widen, decisionReceipt: otherBody }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'receipt bound to a different body');
      const bound = sign({ action: 'allowlist', sessionId: browserId, nonce: n, requestDigest: operatorRequestDigest(widen) });
      const viaReceipt = await post(path, { ...widen, decisionReceipt: bound });
      assert.equal(viaReceipt.status, 200, viaReceipt.text);
      const viaCookie = await post(path, { allowedOrigins: ['https://app.example', 'https://evil.example', 'https://docs.example'] }, op());
      assert.equal(viaCookie.status, 200, viaCookie.text);
    });

    await check('DELETE audit: 403 without factor; receipt (single use) or cookie → 200', async () => {
      const path = `/api/controllers/session/${termId}/audit`;
      expectErr(await api(port, 'DELETE', path), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'audit delete without factor');
      expectErr(await api(port, 'DELETE', path, undefined, { Cookie: `agent_os_op=${cookieSecret}`, Origin: `http://localhost:${port}` }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'audit delete other origin');
      assert.ok(((await api(port, 'GET', path)).json.total as number) > 0, 'audit intact after refusals');
      const n = await nonce();
      const rc = sign({ action: 'audit_delete', sessionId: termId, nonce: n });
      const del = await api(port, 'DELETE', path, { decisionReceipt: rc });
      assert.equal(del.status, 200, del.text);
      expectErr(await api(port, 'DELETE', path, { decisionReceipt: rc }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'audit receipt replay');
      assert.equal((await api(port, 'DELETE', path, undefined, op())).status, 200, 'cookie delete');
    });

    await check('Session start via request-bound receipt (single use); Kill needs no factor', async () => {
      const body = { controllers: ['terminal'], mode: 'codex', targetBackend: 'local-os-sandbox' };
      const n = await nonce();
      const rc = sign({ action: 'session_start', sessionId: null, nonce: n, requestDigest: operatorRequestDigest(body) });
      expectErr(await post('/api/controllers/session/start', { ...body, mode: 'native', decisionReceipt: rc }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'receipt for a different start body');
      const ok = await post('/api/controllers/session/start', { ...body, decisionReceipt: rc });
      assert.equal(ok.status, 201, ok.text);
      expectErr(await post('/api/controllers/session/start', { ...body, decisionReceipt: rc }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'start receipt replay');
      for (const id of [termId, browserId]) {
        const k = await post(`/api/controllers/session/${id}/kill`, { inputSource: 'pointer' });
        assert.equal(k.status, 200, `kill is a safety action and needs no factor: ${k.text}`);
      }
      // The receipt-path nonce endpoint is loopback-only and hosted-guarded like every isolation route.
      expectErr(await post('/api/controllers/operator/nonce', {}, { Host: 'evil.example.com' }), 403, undefined, 'nonce foreign Host');
      expectErr(await post('/api/controllers/operator/nonce', { x: 1 }), 400, 'ISOLATION_INVALID_REQUEST', 'nonce unknown field');
    });

    await check('Operator code / secret never reach the terminal child env (zero-credential dry run)', async () => {
      const r = await post('/api/isolation/proxy/check-env', {});
      assert.equal(r.status, 200, r.text);
      assert.equal(/aosop_/.test(r.text), false);
      for (const code of pairCodesPrinted(panel)) assert.equal(r.text.includes(code), false);
    });
    await stopPanel(panel);

    // ------------------------------------------------------------------ desktop (Tauri sidecar) mode
    await check('Desktop mode: code only in the private READY handshake, consumed once on the token-authenticated first load', async () => {
      const ud = join(tmpDir, 'desk-ud');
      mkdirSync(ud, { recursive: true });
      const desk = bootPanel(['--desktop'], {
        AGENT_OS_DESKTOP_MODE: '1',
        AGENT_OS_USER_DATA_DIR: ud,
        AGENT_OS_APP_RESOURCES_DIR: REPO_ROOT,
        AGENT_OS_ACTIVE_WORKSPACE_DIR: wsDir,
        AGENT_OS_WORKBENCH_TRUSTED_SIGNERS: pubPem,
      });
      panels.push(desk);
      const info = await readReady(desk);
      assert.ok(info.token, 'desktop session token in handshake');
      assert.match(String(info.operatorPairCode), /^aosop_[0-9a-f]{32}$/, 'operatorPairCode in the private handshake');
      assert.equal(pairCodesPrinted(desk).length, 0, 'desktop mode prints no browser pairing link');
      const dport = info.panelPort;
      const dOrigin = `http://127.0.0.1:${dport}`;
      const tokenQ = `token=${encodeURIComponent(info.token!)}`;
      // Without the desktop token the pair param is ignored.
      const noTok = await api(dport, 'GET', `/index.html?pair=${info.operatorPairCode}`);
      assert.equal(noTok.setCookie.includes('agent_os_op'), false, 'pair ignored without the desktop token');
      const wrong = await api(dport, 'GET', `/index.html?${tokenQ}&pair=aosop_${'1'.repeat(32)}`);
      assert.equal(wrong.setCookie.includes('agent_os_op'), false, 'wrong code sets no operator cookie');
      const first = await api(dport, 'GET', `/index.html?${tokenQ}&desktop=1&pair=${info.operatorPairCode}`);
      assert.equal(first.status, 200);
      const m = /agent_os_op=(aosop_[0-9a-f]{64}); HttpOnly; SameSite=Strict; Path=\//.exec(first.setCookie);
      assert.ok(m, `desktop first load sets the operator cookie: ${first.setCookie}`);
      assert.equal(/aosop_[0-9a-f]{24,}/.test(first.text), false, 'body carries neither code nor secret');
      const again = await api(dport, 'GET', `/index.html?${tokenQ}&desktop=1&pair=${info.operatorPairCode}`);
      assert.equal(again.setCookie.includes('agent_os_op'), false, 'desktop pair code is single use');
      const deskHdr = { 'X-Agent-OS-Token': info.token! };
      const st = await api(dport, 'GET', '/api/workbench/operator/status', undefined, { ...deskHdr, Cookie: `agent_os_op=${m[1]}` });
      assert.equal(st.json.paired, true, st.text);
      const body = { controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox' };
      expectErr(await api(dport, 'POST', '/api/controllers/session/start', body, { ...deskHdr, Origin: dOrigin }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'desktop token alone is not the human factor');
      const ok = await api(dport, 'POST', '/api/controllers/session/start', body, { ...deskHdr, Origin: dOrigin, Cookie: `agent_os_op=${m[1]}` });
      assert.equal(ok.status, 201, ok.text);
      await stopPanel(desk);
    });
  } finally {
    for (const p of panels) await stopPanel(p);
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
