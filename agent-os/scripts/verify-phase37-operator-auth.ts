// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 fix wave (A1 + F1) — human-presence ("operator") factor for the isolation controllers.
 *
 * Boots the REAL local Panel (and, separately, the REAL Panel in `--desktop` mode) and proves over HTTP:
 *   - no page (`/`, `/index.html`, `/workbench/`, `/workbench/pair`, foreign Host) or GET body carries the
 *     operator secret, before or after pairing, and NO response ever sets an operator cookie (cookies are
 *     not port-isolated: an agent's server on another 127.0.0.1 port would receive it);
 *   - the single-use pairing code is printed ONLY to the Panel's stdout; pairing needs a same-origin
 *     loopback POST and returns the per-boot session secret once in the JSON body; wrong codes, reuse,
 *     foreign Origin and cross-site requests are refused; `SIGUSR2` (POSIX) prints a fresh code, is rate
 *     limited, and never invalidates an already-paired session;
 *   - human-only mutations (start, confirm, handback, allowlist widening, DELETE audit) → 403 without the
 *     factor, with a cookie carrying the real secret, with a wrong header, without Origin, or with a
 *     foreign Origin / Sec-Fetch-Site; 2xx with the `X-Agent-OS-Operator-Session` header;
 *   - the Workbench client (`apps/workbench-ui/src/api.ts`, run for real) stores the secret from the pairing
 *     POST and attaches it to same-origin requests only: a server on another loopback port never sees it;
 *   - the DecisionReceipt alternative is bound to a server nonce, the action, the session, the Lite
 *     confirmation id / request digest, is single-use (replay → 403), fresh (stale decided_at → 403) and
 *     needs a trusted signer; a nonce flood answers 429 and never evicts a live nonce;
 *   - Take Over, Kill and allowlist narrowing stay available without the factor; 3000 factor-less
 *     narrowing/no-op posts neither evict lifecycle/exec audit entries nor cancel a pending Lite
 *     confirmation (rate limited → 429), and the audit ring keeps lifecycle entries under real churn;
 *   - desktop mode: the code arrives in the private `AGENT_OS_READY` handshake; the legacy page module
 *     (`agent-os-panel/lib/operator-pairing.js`, run for real) pairs once from the URL fragment and stores
 *     the secret in the Panel origin's localStorage.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { signDecisionReceiptEd25519, type DecisionReceipt } from '@agent-os-protocol/protocol-core';
import { UnifiedTargetControllerManager } from '@agent-os/browser-tools';
import { OperatorAuthority, operatorAuthTermsDigest, operatorRequestDigest, type OperatorAuthTerms } from './panel-routes/operator-auth.js';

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
  // `--import tsx`: the Panel runs in this child, so stopPanel() ends the process that holds its files.
  const child = spawn(NODE, ['--import', 'tsx', join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', ...args], {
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

// ---------------------------------------------------------------------------------------------
// A minimal browser environment for running the REAL page code (Workbench api.ts, legacy pairing
// module) in Node: origin-scoped localStorage, location/history, and a fetch that resolves relative
// URLs against the page origin and adds what a browser adds (Origin on non-GET / cross-origin).
// ---------------------------------------------------------------------------------------------

interface FakeBrowser {
  storage: Map<string, string>;
  location: { href: string; origin: string; pathname: string; search: string; hash: string };
  restore(): void;
}

function installFakeBrowser(pageOrigin: string, pagePath: string, sameOriginExtraHeaders: Record<string, string> = {}): FakeBrowser {
  const g = globalThis as unknown as { window?: unknown; fetch: typeof fetch };
  const saved = { window: g.window, fetch: g.fetch };
  const storage = new Map<string, string>();
  const u0 = new URL(pagePath, pageOrigin);
  const location = { href: u0.href, origin: pageOrigin, pathname: u0.pathname, search: u0.search, hash: u0.hash };
  const history = {
    replaceState: (_state: unknown, _title: string, url: string) => {
      const u = new URL(url, location.href);
      Object.assign(location, { href: u.href, pathname: u.pathname, search: u.search, hash: u.hash });
    },
  };
  const localStorage = {
    getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
    setItem: (k: string, v: string) => void storage.set(k, String(v)),
    removeItem: (k: string) => void storage.delete(k),
  };
  g.window = { location, history, localStorage };
  const realFetch = saved.fetch;
  g.fetch = ((input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), location.href);
    const headers = new Headers(init.headers);
    const method = (init.method ?? 'GET').toUpperCase();
    if (method !== 'GET' || url.origin !== pageOrigin) headers.set('Origin', pageOrigin);
    if (url.origin === pageOrigin) for (const [k, v] of Object.entries(sameOriginExtraHeaders)) headers.set(k, v);
    return realFetch(url, { ...init, headers });
  }) as typeof fetch;
  return { storage, location, restore: () => Object.assign(g, saved) };
}

/** A plain HTTP server on another loopback port (an agent's dev server) that records request headers. */
async function startHeaderSpy(): Promise<{ port: number; seen: IncomingHttpHeaders[]; close: () => Promise<void> }> {
  const seen: IncomingHttpHeaders[] = [];
  const srv = createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end('{"ok":true}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { port: (srv.address() as AddressInfo).port, seen, close: () => new Promise((r) => srv.close(() => r())) };
}

/** The parts of the Workbench client (`apps/workbench-ui/src/api.ts`) this suite runs for real. */
interface WorkbenchApi {
  OPERATOR_SESSION_STORAGE_KEY: string;
  getOperatorStatus(): Promise<{ paired: boolean }>;
  pairOperator(code: string): Promise<{ paired: true }>;
  fetchJson<T>(url: string, init?: RequestInit): Promise<T>;
}

const SECRET_RE = /aosop_[0-9a-f]{64}/;
const OP_HEADER = 'X-Agent-OS-Operator-Session';

async function main(): Promise<void> {
  console.log('verify-phase37-operator-auth — Sprint 37.4.0 fix wave A1/F1 (operator human-presence factor, header-only)\n');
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
  writeFileSync(join(wsDir, 'three.cjs'), 'process.exit(0);\n');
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
    // ------------------------------------------------------------------ in-process authority rules
    await check('OperatorAuthority: re-issue is rate limited and never invalidates a paired session; nonce store never evicts live nonces', () => {
      let t = 1_000_000;
      const auth = new OperatorAuthority({ now: () => t, maxNonces: 3, nonceBurst: 100 });
      const reqWith = (secret?: string, cookie?: string) =>
        ({ headers: { host: '127.0.0.1:4800', origin: 'http://127.0.0.1:4800', ...(secret ? { 'x-agent-os-operator-session': secret } : {}), ...(cookie ? { cookie } : {}) } }) as never;
      const c0 = auth.issuePairingCode().code;
      const secret = auth.pairWithCode(c0);
      assert.match(String(secret), /^aosop_[0-9a-f]{64}$/);
      assert.equal(auth.pairWithCode(c0), null, 'code is single use');
      assert.equal(auth.isOperatorBrowserRequest(reqWith(secret!)), true);
      assert.equal(auth.isOperatorBrowserRequest(reqWith(undefined, `agent_os_op=${secret}`)), false, 'a cookie carrying the real secret is not the factor');
      const r1 = auth.reissuePairingCode();
      assert.equal(r1.ok, true);
      const r2 = auth.reissuePairingCode();
      assert.equal(r2.ok, false, 'second re-issue within 30 s is refused');
      assert.equal(auth.isOperatorBrowserRequest(reqWith(secret!)), true, 're-issue never invalidates the paired session');
      t += 31_000;
      const r3 = auth.reissuePairingCode();
      assert.equal(r3.ok, true, 're-issue allowed again after the interval');
      assert.equal(auth.pairWithCode(r1.ok ? r1.code : ''), null, 'a re-issue supersedes the previous UNUSED code');
      assert.equal(auth.isOperatorBrowserRequest(reqWith(secret!)), true, 'still paired after another re-issue');
      assert.equal(auth.pairWithCode(r3.ok ? r3.code : ''), secret, 'every pairing returns the same per-boot secret');
      const n = [auth.issueNonce('a'), auth.issueNonce('b'), auth.issueNonce('c')];
      assert.ok(n.every((x) => x.ok));
      const full = auth.issueNonce('d');
      assert.equal(full.ok, false);
      assert.equal(full.ok ? '' : full.reason, 'store_full');
      for (const x of n) assert.equal(auth.isLiveNonce(x.ok ? x.nonce : ''), true, 'live nonces are never evicted');
      t += 5 * 60_000 + 1;
      assert.equal(auth.issueNonce('d').ok, true, 'expired nonces free capacity');
      const burst = new OperatorAuthority({ now: () => t, nonceBurst: 2, nonceRefillPerSec: 1 });
      assert.equal(burst.issueNonce('x').ok, true);
      assert.equal(burst.issueNonce('x').ok, true);
      const limited = burst.issueNonce('x');
      assert.equal(limited.ok ? '' : limited.reason, 'rate_limited');
      assert.equal(burst.issueNonce('y').ok, true, 'the bucket is per client');
      t += 1000;
      assert.equal(burst.issueNonce('x').ok, true, 'the bucket refills');
    });

    await check('Audit ring: allowlist churn never evicts lifecycle/exec entries; no-op updates change nothing', () => {
      const mgr = new UnifiedTargetControllerManager({ getTrustedSignerKeys: () => [], maxAuditEntries: 200 });
      const { session } = mgr.startSession({ controllers: ['browser'], mode: 'native', targetBackend: 'local-os-sandbox', allowedOrigins: ['https://a.example', 'https://b.example'] });
      const id = session.sessionId;
      mgr.takeOver(id, { inputSource: 'pointer' });
      for (let i = 0; i < 3000; i += 1) {
        mgr.updateAllowlist(id, { allowedOrigins: i % 2 === 0 ? ['https://a.example'] : ['https://a.example', 'https://b.example'] });
      }
      const all = mgr.getAuditReplay(id, { page: 1, pageSize: 200 }).data;
      const actions = all.map((s) => s.action);
      assert.ok(actions.includes('session_started'), `session_started survives 3000 allowlist changes: ${actions.slice(0, 5).join(',')}`);
      assert.ok(actions.includes('human_takeover'), 'human_takeover survives');
      assert.ok(actions.filter((a) => a === 'allowlist_updated').length <= 50, 'allowlist noise is held to its own share of the ring');
      const before = mgr.getAuditReplay(id).total;
      const view = mgr.getSession(id);
      for (let i = 0; i < 3000; i += 1) mgr.updateAllowlist(id, { allowedOrigins: [...view.allowedOrigins].reverse() });
      assert.equal(mgr.getAuditReplay(id).total, before, '3000 no-op updates add no audit entries');
      mgr.dispose();
    });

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
    let secret = '';
    const op = (): Record<string, string> => ({ [OP_HEADER]: secret, Origin: ORIGIN });
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) => api(port, 'POST', path, body, headers);
    const nonce = async (): Promise<string> => {
      const r = await post('/api/controllers/operator/nonce', {});
      assert.equal(r.status, 200, r.text);
      assert.match(String(r.json.nonce), /^aosn_[0-9a-f]{32}$/);
      return r.json.nonce as string;
    };
    const GET_PAGES: Array<[string, Record<string, string>]> = [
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
      ['/api/controllers/sessions', {}],
    ];
    const assertNoSecretInGets = async (extra: Record<string, string>, label: string, needle?: string) => {
      for (const [path, headers] of GET_PAGES) {
        const r = await api(port, 'GET', path, undefined, { ...extra, ...headers });
        assert.equal(SECRET_RE.test(r.text), false, `${label}: ${path} ${JSON.stringify(headers)} body carries no operator secret`);
        if (needle) assert.equal(r.text.includes(needle), false, `${label}: ${path} never echoes the secret`);
        assert.equal(/agent_os_op/i.test(r.setCookie), false, `${label}: ${path} sets no operator cookie`);
        assert.equal(r.text.includes('agent-os-operator-token'), false, `${label}: ${path}: no operator meta tag`);
      }
    };

    await check('No page or GET body carries the operator secret and nothing sets an operator cookie (incl. foreign Host)', async () => {
      await assertNoSecretInGets({}, 'unpaired');
      const st = await api(port, 'GET', '/api/workbench/operator/status');
      assert.deepEqual(st.json, { paired: false, pairPath: '/workbench/pair' });
      expectErr(await api(port, 'GET', '/api/workbench/operator/status', undefined, { Host: 'evil.example.com' }), 403, undefined, 'status foreign Host');
    });

    await check('Pairing: stdout-only single-use code, same-origin POST only, strict body, rate-limited SIGUSR2 re-issue, secret once in the body', async () => {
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
      const wrong = await pair({ code: `aosop_${randomBytes(16).toString('hex')}` });
      expectErr(wrong, 403, 'OPERATOR_PAIR_REFUSED', 'wrong code');
      assert.equal(SECRET_RE.test(wrong.text), false, 'refusal bodies never carry the secret');
      if (!IS_WIN) {
        // Terminal-only re-issue path: SIGUSR2 to the real Panel pid prints a fresh link, old code dies;
        // an immediate second signal is rate limited and leaves the fresh link valid.
        process.kill(ready.pid, 'SIGUSR2');
        assert.ok(await waitFor(() => pairCodesPrinted(panel).length >= 2, 10_000), 'SIGUSR2 prints a new pairing link');
        const fresh = pairCodesPrinted(panel)[1];
        assert.notEqual(fresh, code);
        process.kill(ready.pid, 'SIGUSR2');
        assert.ok(await waitFor(() => /re-issue ignored \(rate limited/.test(panel.stdoutText()), 10_000), 'second SIGUSR2 within 30 s is rate limited');
        assert.equal(pairCodesPrinted(panel).length, 2, 'no third code was minted');
        expectErr(await pair({ code }), 403, 'OPERATOR_PAIR_REFUSED', 'superseded code');
        code = fresh;
      }
      const ok = await pair({ code });
      assert.equal(ok.status, 200, ok.text);
      assert.deepEqual(Object.keys(ok.json).sort(), ['header', 'operatorSession', 'paired']);
      assert.equal(ok.json.paired, true);
      assert.equal(ok.json.header, OP_HEADER);
      secret = String(ok.json.operatorSession);
      assert.match(secret, /^aosop_[0-9a-f]{64}$/, 'per-boot secret returned in the pairing body');
      assert.notEqual(secret, code, 'secret is distinct from the pairing code');
      assert.equal(/agent_os_op/i.test(ok.setCookie), false, `pairing sets no operator cookie: ${ok.setCookie}`);
      assert.equal(ok.setCookie, '', 'pairing sets no cookie at all');
      const again = await pair({ code });
      expectErr(again, 403, 'OPERATOR_PAIR_REFUSED', 'code is single use');
      assert.equal(again.text.includes(secret), false, 'a reused code never gets the secret again');
      const st = await api(port, 'GET', '/api/workbench/operator/status', undefined, { [OP_HEADER]: secret });
      assert.deepEqual(st.json, { paired: true, pairPath: '/workbench/pair' });
      const flipped = `${secret.slice(0, -1)}${secret.endsWith('0') ? '1' : '0'}`;
      assert.equal((await api(port, 'GET', '/api/workbench/operator/status', undefined, { [OP_HEADER]: flipped })).json.paired, false, 'wrong header value is not paired');
      assert.equal((await api(port, 'GET', '/api/workbench/operator/status', undefined, { Cookie: `agent_os_op=${secret}` })).json.paired, false, 'a cookie is not the factor');
      // After pairing, no GET (with or without the header) ever returns the secret.
      await assertNoSecretInGets({}, 'paired (no header)', secret);
      await assertNoSecretInGets({ [OP_HEADER]: secret }, 'paired (with header)', secret);
      if (!IS_WIN) {
        // A re-issue attempt after pairing (rate limited here; the 30 s path is covered in-process)
        // never unpairs the browser.
        process.kill(ready.pid, 'SIGUSR2');
        await new Promise((r) => setTimeout(r, 300));
        assert.equal((await api(port, 'GET', '/api/workbench/operator/status', undefined, { [OP_HEADER]: secret })).json.paired, true, 'SIGUSR2 never invalidates a paired session');
      }
      assert.equal(panel.stdoutText().includes(secret), false, 'the secret is never written to the Panel output');
    });

    await check('Workbench client (real api.ts): stores the secret, sends it same-origin only; a server on another loopback port never sees it', async () => {
      const spy = await startHeaderSpy();
      const fb = installFakeBrowser(ORIGIN, '/workbench/live');
      try {
        const wb = (await import(pathToFileURL(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'api.ts')).href)) as WorkbenchApi;
        fb.storage.set(wb.OPERATOR_SESSION_STORAGE_KEY, secret);
        assert.equal((await wb.getOperatorStatus()).paired, true, 'stored secret is attached to same-origin requests');
        await wb.fetchJson(`http://127.0.0.1:${spy.port}/agent-dev-server`);
        await wb.fetchJson(`http://localhost:${port}/api/workbench/operator/status`).catch(() => undefined);
        assert.equal(spy.seen.length, 1, 'the spy server was reached');
        assert.equal(JSON.stringify(spy.seen).includes(secret), false, 'no header, cookie or URL carried the secret to another loopback port');
        assert.equal(Object.keys(spy.seen[0]!).some((h) => /operator/i.test(h)), false, 'no operator header sent cross-origin');
        // A stale secret (e.g. from before a Panel restart) is cleared when the Panel says unpaired.
        fb.storage.set(wb.OPERATOR_SESSION_STORAGE_KEY, `aosop_${'0'.repeat(64)}`);
        assert.equal((await wb.getOperatorStatus()).paired, false);
        assert.equal(fb.storage.has(wb.OPERATOR_SESSION_STORAGE_KEY), false, 'stale secret cleared');
        fb.storage.set(wb.OPERATOR_SESSION_STORAGE_KEY, secret);
      } finally {
        fb.restore();
        await spy.close();
      }
    });

    let termId = '';
    await check('Session start needs the factor: none / cookie with the real secret / wrong header / no Origin / other Origin / same-site → 403; header → 201', async () => {
      const body = { controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox' };
      const path = '/api/controllers/session/start';
      expectErr(await post(path, body), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'start without factor');
      // The old ambient factor: a cookie captured by another loopback port, replayed with a forged Origin.
      expectErr(await post(path, body, { Cookie: `agent_os_op=${secret}`, Origin: ORIGIN }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'cookie-only (real secret, forged Origin)');
      expectErr(await post(path, body, { [OP_HEADER]: `aosop_${'0'.repeat(64)}`, Origin: ORIGIN }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'wrong header value');
      expectErr(await post(path, body, { [OP_HEADER]: secret }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'header without Origin');
      expectErr(await post(path, body, { [OP_HEADER]: secret, Origin: `http://localhost:${port}` }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'header with another origin');
      expectErr(await post(path, body, { ...op(), 'Sec-Fetch-Site': 'same-site' }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'header with Sec-Fetch-Site same-site');
      expectErr(await post(path, body, { ...op(), Origin: 'https://evil.example.com' }), 403, undefined, 'header with foreign Origin');
      const refused = await post(path, body);
      assert.equal(refused.text.includes(secret), false, 'refusals never echo the secret');
      assert.equal((await api(port, 'GET', '/api/controllers/sessions')).json.total, 0, 'refused starts created nothing');
      const ok = await post(path, body, { ...op(), 'Sec-Fetch-Site': 'same-origin' });
      assert.equal(ok.status, 201, ok.text);
      termId = (ok.json.session as { sessionId: string }).sessionId;
    });

    await check('Hand Back: Take Over needs no factor; handback 403 without / with foreign Origin, 200 with the header', async () => {
      const to = await post(`/api/controllers/session/${termId}/takeover`, { inputSource: 'keyboard' });
      assert.equal(to.status, 200, `takeover is a safety action and needs no factor: ${to.text}`);
      expectErr(await post(`/api/controllers/session/${termId}/handback`, {}), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'handback without factor');
      expectErr(await post(`/api/controllers/session/${termId}/handback`, {}, { [OP_HEADER]: secret, Origin: 'http://127.0.0.1:1' }), 403, undefined, 'handback foreign Origin');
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
      assert.equal(ok.status, 200, `bound fresh receipt hands back without the session header: ${ok.text}`);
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

    await check('Lite confirm: 403 without factor; receipt bound to another confirmationId → 403; bound receipt / header → 200', async () => {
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
      expectErr(await post(`/api/controllers/session/${liteId}/confirm`, { confirmationId: c1 }, { Cookie: `agent_os_op=${secret}`, Origin: ORIGIN }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'confirm with cookie only');
      const n = await nonce();
      const forC1 = sign({ action: 'confirm', sessionId: liteId, nonce: n, confirmationId: c1 });
      expectErr(await post(`/api/controllers/session/${liteId}/confirm`, { confirmationId: c2, decisionReceipt: forC1 }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'receipt for another confirmationId');
      const ok = await post(`/api/controllers/session/${liteId}/confirm`, { confirmationId: c1, decisionReceipt: forC1 });
      assert.equal(ok.status, 200, ok.text);
      expectErr(await post(`/api/controllers/session/${liteId}/confirm`, { confirmationId: c1, decisionReceipt: forC1 }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'confirm receipt replay');
      assert.equal((await post(`/api/controllers/session/${liteId}/confirm`, { confirmationId: c2 }, op())).status, 200, 'header confirm');
    });

    let browserId = '';
    await check('Allowlist: widening 403 without factor (header or body-bound receipt → 200); narrowing needs none', async () => {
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
      expectErr(await post(path, widen, { Cookie: `agent_os_op=${secret}`, Origin: ORIGIN }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'widen with cookie only');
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
      const viaHeader = await post(path, { allowedOrigins: ['https://app.example', 'https://evil.example', 'https://docs.example'] }, op());
      assert.equal(viaHeader.status, 200, viaHeader.text);
    });

    await check('Allowlist flood: 3000 factor-less narrowing/no-op posts keep session_started/exec audit entries and the pending Lite confirmation', async () => {
      const lite = await post('/api/controllers/session/start', { controllers: ['terminal'], mode: 'lite', targetBackend: 'local-os-sandbox' }, op());
      assert.equal(lite.status, 201, lite.text);
      const id = (lite.json.session as { sessionId: string }).sessionId;
      const grantId = lite.json.grantId as string;
      const act = (arg: string, confirmationId?: string) =>
        post(`/api/controllers/session/${id}/action`, { controller: 'terminal', action: 'exec', command: NODE, args: [arg], grantId, ...(confirmationId ? { confirmationId } : {}) });
      const ch1 = await act('one.cjs');
      expectErr(ch1, 409, 'CONTROLLER_LITE_APPROVAL_REQUIRED', 'challenge 1');
      const c1 = (ch1.json.confirmation as { confirmationId: string }).confirmationId;
      assert.equal((await post(`/api/controllers/session/${id}/confirm`, { confirmationId: c1 }, op())).status, 200);
      const ran = await act('one.cjs', c1);
      assert.equal(ran.status, 200, ran.text);
      const ch2 = await act('three.cjs');
      expectErr(ch2, 409, 'CONTROLLER_LITE_APPROVAL_REQUIRED', 'challenge 2 (left pending)');
      const c2 = (ch2.json.confirmation as { confirmationId: string }).confirmationId;
      const auditPath = `/api/controllers/session/${id}/audit?page=1&page_size=200`;
      const before = await api(port, 'GET', auditPath);
      const beforeActions = (before.json.data as Array<{ action: string; controller: string }>).map((s) => `${s.controller}:${s.action}`);
      assert.ok(beforeActions.includes('system:session_started'), beforeActions.join(','));
      assert.ok(beforeActions.includes('terminal:exec'), `exec audit entry present: ${beforeActions.join(',')}`);
      // A few no-ops within the rate-limit burst: 200, and nothing changes.
      for (let i = 0; i < 3; i += 1) {
        const r = await post(`/api/controllers/session/${id}/allowlist`, { appAllowlist: [] });
        assert.equal(r.status, 200, r.text);
      }
      assert.equal((await api(port, 'GET', auditPath)).json.total, before.json.total, 'no-op updates add no audit entries');
      const counts = new Map<number, number>();
      for (let i = 0; i < 3000; i += 1) {
        const r = await post(`/api/controllers/session/${id}/allowlist`, { appAllowlist: [] });
        counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
        if (r.status === 429) assert.equal(r.json.code, 'CONTROLLER_ALLOWLIST_RATE_LIMITED');
      }
      assert.deepEqual([...counts.keys()].sort(), [200, 429], `flood is answered with 200 (no-op) / 429 (rate limited): ${JSON.stringify([...counts])}`);
      const after = await api(port, 'GET', auditPath);
      assert.equal(after.json.total, before.json.total, 'the flood added no audit entries');
      const afterActions = (after.json.data as Array<{ action: string; controller: string }>).map((s) => `${s.controller}:${s.action}`);
      assert.ok(afterActions.includes('system:session_started') && afterActions.includes('terminal:exec'), 'lifecycle and exec entries intact');
      const cf = await post(`/api/controllers/session/${id}/confirm`, { confirmationId: c2 }, op());
      assert.equal(cf.status, 200, `the pending Lite confirmation was not cancelled: ${cf.text}`);
      assert.equal((await act('three.cjs', c2)).status, 200, 'the confirmed action runs');
      // The paired operator is not rate limited.
      assert.equal((await post(`/api/controllers/session/${id}/allowlist`, { appAllowlist: [] }, op())).status, 200, 'operator update not rate limited');
    });

    await check('DELETE audit: 403 without factor; receipt (single use) or header → 200', async () => {
      const path = `/api/controllers/session/${termId}/audit`;
      expectErr(await api(port, 'DELETE', path), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'audit delete without factor');
      expectErr(await api(port, 'DELETE', path, undefined, { [OP_HEADER]: secret, Origin: `http://localhost:${port}` }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'audit delete other origin');
      expectErr(await api(port, 'DELETE', path, undefined, { Cookie: `agent_os_op=${secret}`, Origin: ORIGIN }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'audit delete cookie only');
      assert.ok(((await api(port, 'GET', path)).json.total as number) > 0, 'audit intact after refusals');
      const n = await nonce();
      const rc = sign({ action: 'audit_delete', sessionId: termId, nonce: n });
      const del = await api(port, 'DELETE', path, { decisionReceipt: rc });
      assert.equal(del.status, 200, del.text);
      expectErr(await api(port, 'DELETE', path, { decisionReceipt: rc }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'audit receipt replay');
      assert.equal((await api(port, 'DELETE', path, undefined, op())).status, 200, 'header delete');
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

    await check('Nonce flood → 429 without evicting the fresh nonce a human is about to sign', async () => {
      const lite = await post('/api/controllers/session/start', { controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox' }, op());
      assert.equal(lite.status, 201, lite.text);
      const id = (lite.json.session as { sessionId: string }).sessionId;
      assert.equal((await post(`/api/controllers/session/${id}/takeover`, { inputSource: 'pointer' })).status, 200);
      const humans = await post('/api/controllers/operator/nonce', {});
      assert.equal(humans.status, 200, humans.text);
      const humanNonce = humans.json.nonce as string;
      let limited = 0;
      for (let i = 0; i < 1100; i += 1) {
        const r = await post('/api/controllers/operator/nonce', {});
        if (r.status === 429) {
          limited += 1;
          assert.equal(r.json.code, 'OPERATOR_NONCE_RATE_LIMITED');
        } else assert.equal(r.status, 200, r.text);
      }
      assert.ok(limited > 1000, `flood is rate limited (${limited} × 429)`);
      const hb = await post(`/api/controllers/session/${id}/handback`, { decisionReceipt: sign({ action: 'handback', sessionId: id, nonce: humanNonce }) });
      assert.equal(hb.status, 200, `the human's nonce survived the flood: ${hb.text}`);
    });

    await check('Operator code / secret never reach the terminal child env (zero-credential dry run)', async () => {
      const r = await post('/api/isolation/proxy/check-env', {});
      assert.equal(r.status, 200, r.text);
      assert.equal(/aosop_/.test(r.text), false);
      for (const code of pairCodesPrinted(panel)) assert.equal(r.text.includes(code), false);
    });
    await stopPanel(panel);

    // ------------------------------------------------------------------ desktop (Tauri sidecar) mode
    await check('Desktop mode: code only in the private READY handshake; the legacy page module pairs once from the URL fragment into localStorage', async () => {
      const bootstrap = readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src', 'bootstrap.js'), 'utf8');
      assert.ok(bootstrap.includes('#operatorPair='), 'bootstrap passes the code in the URL fragment');
      assert.equal(/[?&]pair=/.test(bootstrap.replace(/\/\/.*$/gm, '')), false, 'bootstrap never puts the code in the query string');
      const legacyModule = readFileSync(join(REPO_ROOT, 'agent-os-panel', 'lib', 'operator-pairing.js'), 'utf8');
      const wbApi = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'api.ts'), 'utf8');
      const key = /OPERATOR_SESSION_STORAGE_KEY = '([^']+)'/.exec(legacyModule)?.[1];
      assert.ok(key && wbApi.includes(`OPERATOR_SESSION_STORAGE_KEY = '${key}'`), 'legacy page and Workbench share one storage key');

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
      const deskHdr = { 'X-Agent-OS-Token': info.token! };
      // The former query-string path is gone: it neither sets a cookie nor consumes the code.
      // Phase 40 Cutover PR A (DEL-01): `/` and `/index.html` now serve the unified desktop shell.
      const firstLoad = await api(dport, 'GET', `/index.html?${tokenQ}&desktop=1&pair=${info.operatorPairCode}`);
      assert.equal(firstLoad.status, 200);
      assert.equal(/agent_os_op/i.test(firstLoad.setCookie), false, 'no operator cookie on the first load');
      assert.equal(SECRET_RE.test(firstLoad.text) || firstLoad.text.includes(info.operatorPairCode!), false, 'first-load body carries neither code nor secret');
      assert.match(firstLoad.text, /<script type="module"[^>]+src="\/workbench\/assets\/[^"]+\.js"><\/script>/, 'the unified desktop entry loads its external module bundle');
      const wbApiBoot = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'api.ts'), 'utf8');
      assert.ok(wbApiBoot.includes('operatorPair'), 'the unified desktop shell wires fragment-based operator pairing');
      // Without the desktop token the API (and so pairing) is refused outright.
      const noTok = await api(dport, 'POST', '/api/workbench/operator/pair', { code: info.operatorPairCode }, { Origin: dOrigin });
      assert.equal(noTok.status >= 400 && noTok.status < 500, true, `pairing without the desktop token refused: ${noTok.status}`);

      // Run the REAL legacy page module in a fake webview on the Panel origin: it reads the fragment,
      // strips it, POSTs once and stores the secret in localStorage.
      const fb = installFakeBrowser(dOrigin, `/?${tokenQ}&desktop=1`, deskHdr);
      let storedSecret = '';
      try {
        const mod = (await import(`${pathToFileURL(join(REPO_ROOT, 'agent-os-panel', 'lib', 'operator-pairing.js')).href}?t=${Date.now()}`)) as {
          pairFromFragment(): Promise<boolean>;
          OPERATOR_SESSION_STORAGE_KEY: string;
        };
        fb.location.hash = `#operatorPair=${info.operatorPairCode}`;
        assert.equal(await mod.pairFromFragment(), true, 'legacy module pairs from the fragment');
        assert.equal(fb.location.hash, '', 'fragment stripped from the address bar');
        assert.equal(fb.location.search, `?${tokenQ}&desktop=1`, 'query untouched');
        storedSecret = fb.storage.get(mod.OPERATOR_SESSION_STORAGE_KEY) ?? '';
        assert.match(storedSecret, /^aosop_[0-9a-f]{64}$/, 'secret stored in the Panel origin localStorage');
        fb.location.hash = `#operatorPair=${info.operatorPairCode}`;
        assert.equal(await mod.pairFromFragment(), false, 'desktop pair code is single use');
      } finally {
        fb.restore();
      }
      assert.equal(desk.stdoutText().includes(storedSecret), false, 'the secret never reaches the Panel output');
      const st = await api(dport, 'GET', '/api/workbench/operator/status', undefined, { ...deskHdr, [OP_HEADER]: storedSecret });
      assert.equal(st.json.paired, true, st.text);
      const body = { controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox' };
      expectErr(await api(dport, 'POST', '/api/controllers/session/start', body, { ...deskHdr, Origin: dOrigin }), 403, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', 'desktop token alone is not the human factor');
      const ok = await api(dport, 'POST', '/api/controllers/session/start', body, { ...deskHdr, Origin: dOrigin, [OP_HEADER]: storedSecret });
      assert.equal(ok.status, 201, ok.text);
      await stopPanel(desk);
    });
  } finally {
    for (const p of panels) await stopPanel(p);
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
