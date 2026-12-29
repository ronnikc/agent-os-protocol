// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 55 (Sprint 55.0.3) Verification Suite:
 * Proof Pack v2 Witness Bundles, Desktop & Hosted Phase 55 Routes (Paired Auth & Live 6-Role RBAC),
 * 2-Language Offline Verification (TS + Python) & Real Headless Chrome CDP Verification of
 * `/proof-pack/` and Air-Gapped `/verify/` (`connect-src 'none'`) at `1440x900` and `390x844`.
 */

import assert from 'node:assert/strict';
import { createHash, createPublicKey } from 'node:crypto';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { getV8ProofCatalog, evaluateV8MatchedTrialsSuite, V8_SAMPLE_SPKI_SHA256 } from '../../packages/protocol-core/src/index.js';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { startLobbyServer, InMemoryLobbyStore } from '../../packages/lobby-server/src/index.js';

const ROOT = resolve(process.cwd());
const TSX_CLI = join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const VERIFY_CLI = join(ROOT, 'agent-os', 'scripts', 'verify-delivery-cli.ts');
const PYTHON_SDK_DIR = join(ROOT, 'sdks', 'python', 'agent_os_bridge');
const WEBSITE_DIR = join(ROOT, 'apps', 'website');
const PROOF_DIR = join(WEBSITE_DIR, 'proof-pack');
const WITNESS_NOW = '2026-12-29T09:00:00.000Z';

function findPythonBinary(): string {
  for (const bin of process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python']) {
    try {
      const out = execFileSync(bin, ['--version'], { encoding: 'utf8', stdio: 'pipe', windowsHide: true });
      if (/Python 3\./i.test(out)) return bin;
    } catch {
      // try next
    }
  }
  throw new Error('Python 3 binary not found.');
}

function findChrome(): string {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error('No Chrome/Chromium/Edge binary found for Phase 55 CDP verification.');
}

function killTree(child: ChildProcess | null): void {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
}

async function waitForPanel(proc: ChildProcess): Promise<{ baseUrl: string; pairUrl: string }> {
  return new Promise((resolveReady, rejectReady) => {
    let out = '';
    const timer = setTimeout(() => rejectReady(new Error(`Panel startup timed out. Output:\n${out}`)), 30_000);
    const onData = (chunk: Buffer) => {
      out += chunk.toString('utf8');
      const mUrl = out.match(/http:\/\/127\.0\.0\.1:(\d+)\/?/);
      const mPair = out.match(/(http:\/\/127\.0\.0\.1:\d+\/[^\s"'<>]*pair[^\s"'<>]*)/i);
      if (mUrl && mPair) {
        clearTimeout(timer);
        resolveReady({ baseUrl: `http://127.0.0.1:${mUrl[1]}`, pairUrl: mPair[1]! });
      }
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.on('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Panel exited early (${code}): ${out}`));
    });
  });
}

function startStaticWebsiteServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const mime: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.pem': 'text/plain; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
  };
  return new Promise((resolveReady) => {
    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      const reqPath = (req.url || '/').split('?')[0]!;
      const rel = reqPath.endsWith('/') ? `${reqPath}index.html` : reqPath;
      const full = resolve(WEBSITE_DIR, '.' + rel);
      if (!full.startsWith(WEBSITE_DIR) || !existsSync(full)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = extname(full).toLowerCase();
      res.writeHead(200, { 'Content-Type': mime[ext] || 'application/octet-stream' });
      res.end(readFileSync(full));
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      resolveReady({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((resClose) => srv.close(() => resClose())),
      });
    });
  });
}

class CdpSession {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  readonly consoleErrors: string[] = [];
  readonly cspErrors: string[] = [];

  constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: res, reject: rej } = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(JSON.stringify(msg.error)));
        else res(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.consoleErrors.push(String(msg.params?.exceptionDetails?.text || 'Runtime exception'));
      } else if (msg.method === 'Log.entryAdded') {
        const entry = msg.params?.entry;
        if (entry?.level === 'error') {
          const text = String(entry.text || '');
          if (/Content Security Policy/i.test(text)) this.cspErrors.push(text);
          else if (!/favicon\.ico/i.test(String(entry.url || '')) && !/404/i.test(text)) {
            this.consoleErrors.push(text);
          }
        }
      }
    });
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T = any>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res?.exceptionDetails) throw new Error(`CDP eval error: ${JSON.stringify(res.exceptionDetails)}`);
    return res?.result?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

async function main(): Promise<void> {
  console.log('\n=== Phase 55 (Sprint 55.0.3) — Proof Pack v2 Witness Bundles, Desktop/Hosted Routes & Chrome CDP ===');

  // 1. Verify all 6 Proof Pack v2 witness files exist & verify 3 Delivery Records in BOTH TypeScript and Python CLIs
  const pythonBin = findPythonBinary();
  const keyPath = join(PROOF_DIR, 'v8-proof-pack-witness-key.pub.pem');
  const softPath = join(PROOF_DIR, 'v8-software-delivery-record-v1.json');
  const supPath = join(PROOF_DIR, 'v8-supplier-comparison-delivery-record-v1.json');
  const redPath = join(PROOF_DIR, 'v8-supplier-redacted-delivery-record-v1.json');
  const tplPath = join(PROOF_DIR, 'v8-supplier-comparison-template-v1.json');
  const trialsPath = join(PROOF_DIR, 'v8-matched-trials-report-v1.json');

  for (const p of [keyPath, softPath, supPath, redPath, tplPath, trialsPath]) {
    assert.ok(existsSync(p), `Missing Proof Pack v2 artifact: ${p}`);
  }
  const keyPem = readFileSync(keyPath, 'utf8');
  const catalog = getV8ProofCatalog();
  assert.equal(catalog.witnessFiles.length, 6);
  for (const sample of catalog.witnessFiles) assert.ok(sample.present, 'Missing or modified ' + sample.name);
  const spki = createPublicKey(keyPem).export({ type: 'spki', format: 'der' });
  assert.equal(createHash('sha256').update(spki).digest('hex'), V8_SAMPLE_SPKI_SHA256);
  assert.deepEqual(JSON.parse(readFileSync(tplPath, 'utf8')), catalog.publicTemplate);
  const fixture = JSON.parse(readFileSync(join(ROOT, 'spec', 'conformance', 'v8-matched-trials-20.json'), 'utf8'));
  assert.deepEqual(JSON.parse(readFileSync(trialsPath, 'utf8')), evaluateV8MatchedTrialsSuite(fixture));
  assert.deepEqual(catalog.matchedTrials, evaluateV8MatchedTrialsSuite(fixture));
  assert.equal(JSON.parse(readFileSync(softPath, 'utf8')).record.changes.pr_url, null);
  assert.deepEqual(JSON.parse(readFileSync(redPath, 'utf8')).record.changes.selected_files, []);

  assert.ok(keyPem.includes('BEGIN PUBLIC KEY') && !keyPem.includes('PRIVATE KEY'), 'Witness key file must be SPKI public key only');

  for (const [label, filePath, expectedExitZero, expectedCoverage] of [
    ['v8-software', softPath, true, 'complete'],
    ['v8-supplier-full', supPath, true, 'complete'],
    ['v8-supplier-redacted', redPath, false, 'incomplete_omissions'],
  ] as const) {
    let tsOut = '';
    let tsExit = 0;
    try {
      tsOut = execFileSync(
        process.execPath,
        [TSX_CLI, VERIFY_CLI, filePath, '--trusted-key', keyPath, '--now', WITNESS_NOW, '--json'],
        { cwd: ROOT, encoding: 'utf8', stdio: 'pipe', windowsHide: true },
      );
    } catch (err: any) {
      tsExit = Number(err.status ?? 1);
      tsOut = String(err.stdout ?? '');
    }

    let pyOut = '';
    let pyExit = 0;
    try {
      pyOut = execFileSync(
        pythonBin,
        ['-m', 'agent_os_bridge.delivery_record', filePath, '--trusted-key', keyPath, '--now', WITNESS_NOW, '--json'],
        { cwd: PYTHON_SDK_DIR, encoding: 'utf8', stdio: 'pipe', windowsHide: true, env: { ...process.env, PYTHONPATH: PYTHON_SDK_DIR } },
      );
    } catch (err: any) {
      pyExit = Number(err.status ?? 1);
      pyOut = String(err.stdout ?? '');
    }

    assert.equal(tsExit === 0, expectedExitZero, `TS CLI exit mismatch for ${label}`);
    assert.equal(pyExit === 0, expectedExitZero, `Python CLI exit mismatch for ${label}`);
    const tsJson = JSON.parse(tsOut);
    const pyJson = JSON.parse(pyOut);
    assert.equal(tsJson.verdicts.integrity, 'verified');
    assert.equal(tsJson.verdicts.coverage, expectedCoverage);
    assert.deepEqual(tsJson.verdicts, pyJson.verdicts);
  }
  console.log('  PASS 1 [NATIVE-CANDIDATE] All 6 Proof Pack v2 witness files present & verified identically offline by TS and Python CLIs');

  // 2. Real Hosted Lobby Phase 55 Routes (Live 6-Role RBAC)
  const store = new InMemoryLobbyStore();
  const lobby = await startLobbyServer({ port: 0, store, autoDefaultLobby: true });
  const lobbyBase = `http://127.0.0.1:${lobby.port}`;

  const tmpBase = mkdtempSync(join(tmpdir(), 'aos-phase55-s3-'));
  const dataDir = join(tmpBase, 'user-data');
  const wsDir = join(tmpBase, 'workspace');
  const chromeUserData = join(tmpBase, 'chrome-profile');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(chromeUserData, { recursive: true });

  const websiteSrv = await startStaticWebsiteServer();
  let panelProc: ChildProcess | null = null;
  let chromeProc: ChildProcess | null = null;
  let session: CdpSession | null = null;

  try {
    const lobbiesRes = (await (await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies`)).json()) as any;
    const pubLobby = (lobbiesRes.lobbies || []).find((l: any) => l.visibility === 'public') || lobbiesRes.lobbies?.[0];
    assert.ok(pubLobby?.lobby_id, 'Expected public lobby');
    const pubId = pubLobby.lobby_id as string;

    const hostedProofRes = await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies/${encodeURIComponent(pubId)}/proof-pack-v2`);
    assert.equal(hostedProofRes.status, 200);
    const hostedProof = (await hostedProofRes.json()) as any;
    assert.equal(hostedProof.ok, true);
    assert.equal(hostedProof.matchedTrials.totalMatchedTrials, 20);
    assert.equal(hostedProof.matchedTrials.gates.overallPassed, true);
    assert.equal(hostedProof.publicTemplate.boundaries.requiresWallet, false);
    assert.ok(hostedProof.witnessFiles.every((f: any) => f.present === true));

    // Unauthenticated POST supplier-comparison MUST fail closed with 401
    const unauthEval = await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies/${encodeURIComponent(pubId)}/supplier-comparison/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sources: [] }),
    });
    assert.equal(unauthEval.status, 401);
    console.log('  PASS 2 [CI-FIXTURE] Hosted Phase 55 Proof Pack v2 routes enforce public read-only parity and 401 RBAC on writes');

    // 3. Boot real Desktop Panel server + Headless Chrome CDP
    panelProc = spawn(
      process.execPath,
      [TSX_CLI, join(ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', '0'],
      {
        cwd: ROOT,
        env: { ...process.env, AGENT_OS_USER_DATA_DIR: dataDir, AGENT_OS_ACTIVE_WORKSPACE_DIR: wsDir, AGENT_OS_NO_OPEN: '1' },
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const { baseUrl, pairUrl } = await waitForPanel(panelProc);

    // Unpaired access to /api/workbench/phase55/proof-pack-v2 MUST fail closed (403)
    assert.equal((await fetch(`${baseUrl}/api/workbench/phase55/proof-pack-v2`)).status, 403);

    const stderrChunks: string[] = [];
    chromeProc = spawn(
      findChrome(),
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=0',
        `--user-data-dir=${chromeUserData}`,
        '--window-size=1440,900',
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32', windowsHide: true },
    );
    const cdpPort = await new Promise<number>((resolvePort, rejectPort) => {
      const timer = setTimeout(() => rejectPort(new Error('Chrome CDP startup timeout: ' + stderrChunks.join(''))), 25_000);
      chromeProc!.stderr!.on('data', (chunk) => {
        const s = chunk.toString('utf8');
        stderrChunks.push(s);
        const m = s.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (m) {
          clearTimeout(timer);
          resolvePort(Number(m[1]));
        }
      });
      chromeProc!.on('exit', (code) => {
        clearTimeout(timer);
        rejectPort(new Error(`Chrome exited early (${code}): ${stderrChunks.join('')}`));
      });
    });

    const targets = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()) as any[];
    let pageTarget = targets.find((t) => t.type === 'page');
    if (!pageTarget) {
      pageTarget = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: 'PUT' })).json();
    }
    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((res, rej) => {
      ws.addEventListener('open', () => res());
      ws.addEventListener('error', (e) => rej(new Error(String(e))));
    });
    session = new CdpSession(ws);
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    await session.send('Log.enable');

    // Pair operator session on Desktop Panel
    await session.send('Page.navigate', { url: pairUrl });
    let sessionToken = '';
    for (let i = 0; i < 80; i++) {
      const tok = await session.evalJson<string>(
        `(() => { const raw = localStorage.getItem('agent-os:operator-session:v1') || ''; if (!raw) return ''; try { const p = JSON.parse(raw); return p.token || p.sessionToken || raw; } catch { return raw; } })()`,
      );
      if (typeof tok === 'string' && tok.length > 10) {
        sessionToken = tok;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(sessionToken.length > 10, 'Paired browser session must mint operator token');

    const opHeaders = {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      Referer: `${baseUrl}/workbench/`,
      'Sec-Fetch-Site': 'same-origin',
      'X-Agent-OS-Operator-Session': sessionToken,
    };

    const deskProofRes = await fetch(`${baseUrl}/api/workbench/phase55/proof-pack-v2`, { headers: opHeaders });
    assert.equal(deskProofRes.status, 200);
    const deskProof = (await deskProofRes.json()) as any;
    assert.equal(deskProof.matchedTrials.totalMatchedTrials, 20);
    assert.equal(deskProof.publicTemplate.boundaries.requiresRepo, false);

    // Desktop Three-Supplier evaluation: valid + fail-closed unapproved (403)
    const sampleSources = [
      { supplierId: 'sup-a', supplierName: 'A', documentFilename: 'a.txt', documentRevision: 'r1', approved: true, approvedBy: 'ignored', unitPriceUsd: 10, quantity: 10, shippingUsd: 5, leadTimeDays: 5, warrantyMonths: 12, rawDocumentText: 'A Quote r1: 10 units @ $10 + $5 shipping, 5 days, 12m warranty.' },
      { supplierId: 'sup-b', supplierName: 'B', documentFilename: 'b.txt', documentRevision: 'r1', approved: true, approvedBy: 'ignored', unitPriceUsd: 9, quantity: 10, shippingUsd: 5, leadTimeDays: 7, warrantyMonths: 12, rawDocumentText: 'B Quote r1: 10 units @ $9 + $5 shipping, 7 days, 12m warranty.' },
      { supplierId: 'sup-c', supplierName: 'C', documentFilename: 'c.txt', documentRevision: 'r1', approved: true, approvedBy: 'ignored', unitPriceUsd: 11, quantity: 10, shippingUsd: 2, leadTimeDays: 3, warrantyMonths: 24, rawDocumentText: 'C Quote r1: 10 units @ $11 + $2 shipping, 3 days, 24m warranty.' },
    ];
    const hostedEndpoint = lobbyBase + '/api/v1/agent-lobby/lobbies/' + encodeURIComponent(pubId) + '/supplier-comparison/evaluate';
    const identity = 'phase55-member';
    const memberId = 'phase55-member-id';
    await store.addMember({ id: memberId, lobby_id: pubId, role: 'operator', status: 'active', identity_ref: identity });
    const auth = { Authorization: 'Bearer ' + issueSessionToken(identity, pubId), 'Content-Type': 'application/json' };
    const hostedCompare = (fields = {}) => fetch(hostedEndpoint, {
      method: 'POST', headers: auth, body: JSON.stringify({ sources: sampleSources, ...fields }),
    });
    const allowed = await hostedCompare();
    assert.equal(allowed.status, 200);
    const result = (await allowed.json() as any).comparison;
    assert.equal(result.projectId, 'lobby:' + pubId);
    assert.equal(result.ownerId, identity);
    assert.ok(result.sources.every((s: any) => s.approvedBy === identity && !('rawDocumentText' in s)));
    assert.equal((await hostedCompare({ projectId: 'foreign-project' })).status, 403);
    for (const role of ['observer', 'viewer'] as const) {
      await store.updateMember(pubId, memberId, { role });
      assert.equal((await hostedCompare()).status, 403);
    }
    await store.updateMember(pubId, memberId, { role: 'operator', expires_at: '2024-01-01T00:00:00.000Z' });
    assert.equal((await hostedCompare()).status, 403);
    await store.updateMember(pubId, memberId, { status: 'revoked', expires_at: undefined });
    assert.equal((await hostedCompare()).status, 403);
    const scopeViolation = await fetch(baseUrl + '/api/workbench/phase55/supplier-comparison/evaluate', {
      method: 'POST', headers: opHeaders, body: JSON.stringify({ sources: sampleSources, taskId: 'foreign-task' }),
    });
    assert.equal(scopeViolation.status, 403);
    const evalOk = await fetch(`${baseUrl}/api/workbench/phase55/supplier-comparison/evaluate`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ sources: sampleSources }),
    });
    assert.equal(evalOk.status, 200);
    const evalOkJson = (await evalOk.json()) as any;
    assert.equal(evalOkJson.comparison.lowestLandedSupplierId, 'sup-b');
    assert.equal(evalOkJson.comparison.fastestDeliverySupplierId, 'sup-c');
    assert.equal(evalOkJson.comparison.requirements.walletRequired, false);

    const evalUnapproved = await fetch(`${baseUrl}/api/workbench/phase55/supplier-comparison/evaluate`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ sources: [{ ...sampleSources[0]!, approved: false }, sampleSources[1], sampleSources[2]] }),
    });
    assert.equal(evalUnapproved.status, 403);
    console.log('  PASS 3 [CI-FIXTURE] Real Desktop /api/workbench/phase55/* routes: unpaired 403, Proof Pack v2 & Three-Supplier comparison verified');

    // 4. Headless Chrome CDP at 1440x900 & 390x844 across /proof-pack/ and air-gapped /verify/
    for (const vp of [
      { name: 'desktop-1440', width: 1440, height: 900 },
      { name: 'mobile-390', width: 390, height: 844 },
    ]) {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: vp.width < 500,
      });
      await session.send('Page.navigate', { url: `${websiteSrv.url}/proof-pack/` });
      await new Promise((r) => setTimeout(r, 600));
      const ppInfo: { overflow: number; links: string[] } = await session.evalJson<{ overflow: number; links: string[] }>(`(() => ({
        overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        links: Array.from(document.querySelectorAll('a[href^="/proof-pack/v8-"]')).map(a => a.getAttribute('href')),
      }))()`);
      assert.equal(await session.evalJson<boolean>(`(async () => {
        const graphic = document.querySelector('#v8-examples img');
        await graphic.decode();
        return graphic.naturalWidth === 1280 && graphic.getBoundingClientRect().width > 0;
      })()`), true);
      assert.equal(ppInfo.overflow, 0, `${vp.name} /proof-pack/ overflow=${ppInfo.overflow}px`);
      assert.equal(ppInfo.links.length, 6, `${vp.name} /proof-pack/ must expose all 6 Proof Pack v2 witness links`);
      for (const href of ppInfo.links) {
        const res = await fetch(`${websiteSrv.url}${href}`);
        assert.equal(res.status, 200, `Witness link ${href} must return HTTP 200`);
      }

      // Navigate to air-gapped /verify/ (connect-src 'none') and verify all 3 Proof Pack v2 Delivery Records via WebCrypto!
      await session.send('Page.navigate', { url: `${websiteSrv.url}/verify/` });
      await new Promise((r) => setTimeout(r, 600));
      const verifyOverflow: number = await session.evalJson<number>(
        'Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)',
      );
      assert.equal(verifyOverflow, 0, `${vp.name} /verify/ overflow=${verifyOverflow}px`);

      {
        const softEnv = JSON.parse(readFileSync(softPath, 'utf8'));
        const supEnv = JSON.parse(readFileSync(supPath, 'utf8'));
        const redEnv = JSON.parse(readFileSync(redPath, 'utf8'));
        const tamperedEnv = structuredClone(supEnv);
        tamperedEnv.record.changes.tested_tree_sha256 =
          (tamperedEnv.record.changes.tested_tree_sha256[0] === '0' ? '1' : '0') +
          tamperedEnv.record.changes.tested_tree_sha256.slice(1);

        const webCryptoResults: Array<{ id: string; integrity: string; coverage: string; reproduction: string }> = await session.evalJson<
          Array<{ id: string; integrity: string; coverage: string; reproduction: string }>
        >(`(async () => {
          const mod = await import('/verify/verifier.js');
          const pinned = ${JSON.stringify(keyPem)};
          const nowMs = Date.parse(${JSON.stringify(WITNESS_NOW)});
          const rSoft = await mod.verifyArtifactOffline(${JSON.stringify(softEnv)}, { pinnedKeys: pinned, nowMs });
          const rSup = await mod.verifyArtifactOffline(${JSON.stringify(supEnv)}, { pinnedKeys: pinned, nowMs });
          const rRed = await mod.verifyArtifactOffline(${JSON.stringify(redEnv)}, { pinnedKeys: pinned, nowMs });
          const rTamp = await mod.verifyArtifactOffline(${JSON.stringify(tamperedEnv)}, { pinnedKeys: pinned, nowMs });
          return [
            { id: 'soft', ...rSoft.verdicts },
            { id: 'sup', ...rSup.verdicts },
            { id: 'red', ...rRed.verdicts },
            { id: 'tamp', ...rTamp.verdicts },
          ];
        })()`);

        assert.equal(webCryptoResults[0]!.integrity, 'verified');
        assert.equal(webCryptoResults[0]!.coverage, 'complete');
        assert.equal(webCryptoResults[0]!.reproduction, 'reproducible');
        assert.equal(webCryptoResults[1]!.integrity, 'verified');
        assert.equal(webCryptoResults[1]!.coverage, 'complete');
        assert.equal(webCryptoResults[1]!.reproduction, 'reproducible');
        assert.equal(webCryptoResults[2]!.integrity, 'verified');
        assert.equal(webCryptoResults[2]!.coverage, 'incomplete_omissions');
        assert.equal(webCryptoResults[3]!.integrity, 'tampered');
      }
    }

    assert.equal(session.cspErrors.length, 0, `CSP errors: ${session.cspErrors.join('; ')}`);
    assert.equal(session.consoleErrors.length, 0, `Console errors: ${session.consoleErrors.join('; ')}`);
    console.log('  PASS 4 [CANDIDATE-BROWSER] Chrome CDP 1440px & 390px /proof-pack/ & air-gapped /verify/: 0 CSP/console errors, 0px overflow & WebCrypto verified all Proof Pack v2 records');
    console.log('\nPhase 55 (Sprint 55.0.3) — ALL 4/4 PROOF PACK v2 & UI CHECKS PASSED.\n');
  } finally {
    session?.close();
    killTree(chromeProc);
    killTree(panelProc);
    await websiteSrv.close();
    await lobby.close();
    try {
      rmSync(tmpBase, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    } catch {
      /* ignore */
    }
  }
}

main().catch((err) => {
  console.error('[verify-phase55-proof-pack-and-ui] FAILED:', err);
  process.exit(1);
});
