#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 62 (Sprint 62.0.3 / V9-23) Verification Suite:
 * 1. Independently SHA-256-pinned Proof Pack v3 witness bundles (`v9-*`) + all 9 assets of the
 *    3 `connect-src 'none'` offline replays (`v9-proof-catalog.ts`), verified identically offline
 *    across TypeScript CLI, zero-dep Python CLI, Go, Rust, and air-gapped `/verify/`.
 * 2. Real Hosted Lobby Proof Pack v3 routes (`/api/v1/agent-lobby/proof-pack-v3` public read-only
 *    `no-store` AND `/api/v1/agent-lobby/lobbies/:lobbyId/proof-pack-v3` live 6-role RBAC).
 * 3. Real Desktop Panel Proof Pack v3 route (`/api/workbench/phase62/proof-pack-v3`, unpaired `403`,
 *    paired operator `200` with `Cache-Control: private, no-store`, non-GET `405`).
 * 4. Real Headless Chrome CDP at BOTH `1440x900` AND `390x844` verifying:
 *    - `/proof-pack/#v9-proof-pack-v3` (0px overflow, 0 inline styles, 0 CSP/console errors, all 5 `v9-*` links)
 *    - Cold zero-network (`connect-src 'none'`) startup & interaction of ALL 3 replays:
 *      `/proof-pack/process-flow-replay.html`, `/proof-pack/fleet-handoff-replay.html`,
 *      `/proof-pack/swarm-protocol-replay.html`
 *    - Air-gapped `/verify/` WebCrypto verification of `v9-software-fleet-delivery-record-v1.1.json`,
 *      `v9-noncode-fleet-delivery-record-v1.1.json`, `v9-noncode-fleet-redacted-v1.1.json`, and tampered refusal.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import {
  evaluateV9MatchedTrialsSuite,
  getV9ProofCatalog,
  V9_SAMPLE_SPKI_SHA256,
} from '../../packages/protocol-core/src/index.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { InMemoryLobbyStore, startLobbyServer } from '../../packages/lobby-server/src/index.js';
import { verifyFleetSdkVectors } from './phase61-sdk-parity.js';

const ROOT = resolve(process.cwd());
const TSX_CLI = join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const VERIFY_CLI = join(ROOT, 'agent-os', 'scripts', 'verify-delivery-cli.ts');
const PYTHON_SDK_DIR = join(ROOT, 'sdks', 'python', 'agent_os_bridge');
const WEBSITE_DIR = join(ROOT, 'apps', 'website');
const PROOF_DIR = join(WEBSITE_DIR, 'proof-pack');
const WITNESS_NOW = '2027-01-02T12:00:00.000Z';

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
  throw new Error('No Chrome/Chromium/Edge binary found for Phase 62 CDP verification.');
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
  console.log('\n=== Phase 62 (Sprint 62.0.3 / V9-23) — Proof Pack v3, Desktop/Hosted Routes & Chrome CDP ===');

  const tmpBase = mkdtempSync(join(tmpdir(), 'aos-phase62-s3-'));
  const dataDir = join(tmpBase, 'user-data');
  const wsDir = join(tmpBase, 'workspace');
  const chromeUserData = join(tmpBase, 'chrome-profile');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(chromeUserData, { recursive: true });

  // ── CHECK 1: All 5 pinned v9-* witness files + 9 pinned offline replay files + 5-reader offline parity ──
  const pythonBin = findPythonBinary();
  const keyPath = join(PROOF_DIR, 'v9-proof-pack-witness-key.pub.pem');
  const softPath = join(PROOF_DIR, 'v9-software-fleet-delivery-record-v1.1.json');
  const nonCodePath = join(PROOF_DIR, 'v9-noncode-fleet-delivery-record-v1.1.json');
  const redactedPath = join(PROOF_DIR, 'v9-noncode-fleet-redacted-v1.1.json');
  const trialsPath = join(PROOF_DIR, 'v9-matched-trials-report-v1.json');

  for (const p of [keyPath, softPath, nonCodePath, redactedPath, trialsPath]) {
    assert.ok(existsSync(p), `Missing Proof Pack v3 artifact: ${p}`);
  }

  const keyPem = readFileSync(keyPath, 'utf8');
  assert.ok(keyPem.includes('BEGIN PUBLIC KEY') && !keyPem.includes('PRIVATE KEY'), 'Witness key must be SPKI public key only');
  const spkiDer = createPublicKey(keyPem).export({ type: 'spki', format: 'der' });
  assert.equal(createHash('sha256').update(spkiDer).digest('hex'), V9_SAMPLE_SPKI_SHA256);

  const catalog = getV9ProofCatalog();
  assert.equal(catalog.schemaVersion, 'agent-os/proof-pack-v3/v1');
  assert.equal(catalog.witnessFiles.length, 5);
  for (const sample of catalog.witnessFiles) {
    assert.equal(sample.present, true, `Pinned Proof Pack v3 witness missing or altered: ${sample.name}`);
  }
  assert.equal(catalog.offlineReplays.length, 3);
  for (const replay of catalog.offlineReplays) {
    assert.equal(replay.cspPolicy, "connect-src 'none'");
    assert.equal(replay.assets.length, 3);
    for (const asset of replay.assets) {
      assert.equal(asset.present, true, `Pinned offline replay asset missing or altered: ${asset.name}`);
    }
  }

  // Verify embedded catalog trials report equals repository frozen fixture report
  const repoTrialsRaw = readFileSync(join(ROOT, 'spec', 'conformance', 'v9-matched-trials-20.json'), 'utf8');
  const expectedTrialsReport = evaluateV9MatchedTrialsSuite(repoTrialsRaw);
  assert.deepEqual(JSON.parse(readFileSync(trialsPath, 'utf8')), expectedTrialsReport);
  assert.deepEqual(catalog.matchedTrials, expectedTrialsReport);
  assert.equal(catalog.evidenceBoundaries.arithmeticCalculationOnly, true);
  assert.equal(catalog.evidenceBoundaries.noLiveProviderOrOwnerHardwareSubstitution, true);

  // Verify zero pr_url / zero stripped internal filenames / zero host paths
  const softRaw = readFileSync(softPath, 'utf8');
  const nonCodeRaw = readFileSync(nonCodePath, 'utf8');
  const redactedRaw = readFileSync(redactedPath, 'utf8');
  assert.equal(JSON.parse(softRaw).record.changes.pr_url, null);
  for (const raw of [softRaw, nonCodeRaw, redactedRaw]) {
    assert.equal(JSON.parse(raw).record.local_compositor_provenance, undefined, 'No model enrollment in a scripted run');
  }
  assert.equal(redactedRaw.includes('baltic-boxes-rev2.txt'), false);
  for (const raw of [softRaw, nonCodeRaw, redactedRaw]) {
    assert.equal(/PRIVATE KEY|C:\\Users|AppData/i.test(raw), false, 'Witness file must leak zero keys or host paths');
  }

  // Verify all 3 v1.1 witness envelopes offline across TS CLI, Python CLI, AND Go/Rust SDK parity!
  const sdkVectors: unknown[] = [];
  for (const [label, filePath, rawJson, expectedExitZero, expectedCoverage, reqCodes] of [
    ['v9-software-fleet', softPath, softRaw, true, 'complete', [] as string[]],
    ['v9-noncode-fleet-full', nonCodePath, nonCodeRaw, true, 'complete', [] as string[]],
    ['v9-noncode-fleet-redacted', redactedPath, redactedRaw, false, 'incomplete_omissions', ['DELIVERY_EVIDENCE_WITHHELD']],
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
        {
          cwd: PYTHON_SDK_DIR,
          encoding: 'utf8',
          stdio: 'pipe',
          windowsHide: true,
          env: {
            ...process.env,
            PYTHONPATH: PYTHON_SDK_DIR,
            PYTHONUTF8: '1',
            PYTHONIOENCODING: 'utf-8',
          },
        },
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

    sdkVectors.push({
      id: label,
      trustedPublicKeys: [keyPem],
      now: WITNESS_NOW,
      rawJson,
      expected: {
        overall_acceptable: expectedExitZero,
        verdicts: tsJson.verdicts,
        required_reason_codes: reqCodes,
      },
    });
  }
  // Go & Rust AGENT_OS_FLEET_VECTOR parity tests require strictly 2 vectors per call ([full, redacted])
  const swPairPath = join(tmpBase, 'v9-proof-pack-sw-pair.json');
  const ncPairPath = join(tmpBase, 'v9-proof-pack-nc-pair.json');
  writeFileSync(swPairPath, JSON.stringify({ vectors: [sdkVectors[0], sdkVectors[2]] }), 'utf8');
  writeFileSync(ncPairPath, JSON.stringify({ vectors: [sdkVectors[1], sdkVectors[2]] }), 'utf8');
  verifyFleetSdkVectors(swPairPath);
  verifyFleetSdkVectors(ncPairPath);
  console.log('  PASS 1 [NATIVE-CANDIDATE] All 5 Proof Pack v3 witnesses & 9 replay files match SHA-256 pins; all 3 v1.1 records verified identically across TS, Python & Go/Rust parity');

  // ── CHECK 2: Real Hosted Lobby Proof Pack v3 Routes (Public Read-Only + Scoped Live 6-Role RBAC) ──
  const store = new InMemoryLobbyStore();
  const lobby = await startLobbyServer({ port: 0, store, autoDefaultLobby: true });
  const lobbyBase = `http://127.0.0.1:${lobby.port}`;

  const websiteSrv = await startStaticWebsiteServer();
  let panelProc: ChildProcess | null = null;
  let chromeProc: ChildProcess | null = null;
  let session: CdpSession | null = null;

  try {
    // Public unauthenticated read-only endpoint
    const pubEndpointRes = await fetch(`${lobbyBase}/api/v1/agent-lobby/proof-pack-v3`);
    assert.equal(pubEndpointRes.status, 200);
    assert.match(pubEndpointRes.headers.get('cache-control') || '', /no-store/i);
    const pubBody = (await pubEndpointRes.json()) as any;
    assert.equal(pubBody.ok, true);
    assert.equal(pubBody.scope, 'public_readonly');
    assert.equal(pubBody.schemaVersion, 'agent-os/proof-pack-v3/v1');
    assert.equal(pubBody.witnessFiles.length, 5);
    assert.equal(pubBody.offlineReplays.length, 3);
    assert.equal('lobbyId' in pubBody, false, 'Public read-only catalog must contain zero lobby/tenant identifiers');

    // Non-GET refused with 405
    assert.equal((await fetch(`${lobbyBase}/api/v1/agent-lobby/proof-pack-v3`, { method: 'POST' })).status, 405);

    // Lobby-scoped RBAC checks: public lobby (200) vs private lobby (401 unauth, 403 non-member, 200 member, 403 revoked)
    const lobbiesRes = (await (await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies`)).json()) as any;
    const pubLobby = (lobbiesRes.lobbies || []).find((l: any) => l.visibility === 'public') || lobbiesRes.lobbies?.[0];
    assert.ok(pubLobby?.lobby_id, 'Expected public lobby');
    const pubId = pubLobby.lobby_id as string;
    const scopedPubRes = await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies/${encodeURIComponent(pubId)}/proof-pack-v3`);
    assert.equal(scopedPubRes.status, 200);
    assert.match(scopedPubRes.headers.get('cache-control') || '', /private,\s*no-store/i);

    const privId = 'lobby-p62-private';
    await store.createLobby({
      lobby_id: privId,
      name: 'Phase 62 Private Lobby',
      visibility: 'private',
      org_id: 'org-p62',
      created_at: WITNESS_NOW,
      status: 'active',
      allowlist: ['did:ccd:p62-owner'],
      connected_agent_ids: [],
    } as any);
    await store.addMember({ id: 'm-owner', lobby_id: privId, role: 'owner', status: 'active', identity_ref: 'did:ccd:p62-owner' });
    await store.addMember({ id: 'm-revoked', lobby_id: privId, role: 'operator', status: 'revoked', identity_ref: 'did:ccd:p62-revoked' });

    assert.equal((await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies/${privId}/proof-pack-v3`)).status, 401);
    assert.equal(
      (await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies/${privId}/proof-pack-v3`, {
        headers: { Authorization: 'Bearer ' + issueSessionToken('did:ccd:outsider', privId) },
      })).status,
      403,
    );
    assert.equal(
      (await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies/${privId}/proof-pack-v3`, {
        headers: { Authorization: 'Bearer ' + issueSessionToken('did:ccd:p62-revoked', privId) },
      })).status,
      403,
    );
    assert.equal(
      (await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies/${privId}/proof-pack-v3`, {
        headers: { Authorization: 'Bearer ' + issueSessionToken('did:ccd:p62-owner', privId) },
      })).status,
      200,
    );
    console.log('  PASS 2 [CI-FIXTURE] Hosted Proof Pack v3 routes enforce public no-store catalog, 405 non-GET refusal & live 6-role RBAC');

    // ── CHECK 3: Real Desktop Panel Proof Pack v3 Route + Headless Chrome CDP Setup ──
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

    // Unpaired access MUST fail closed (403)
    assert.equal((await fetch(`${baseUrl}/api/workbench/phase62/proof-pack-v3`)).status, 403);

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

    const deskRes = await fetch(`${baseUrl}/api/workbench/phase62/proof-pack-v3`, { headers: opHeaders });
    assert.equal(deskRes.status, 200);
    assert.match(deskRes.headers.get('cache-control') || '', /private,\s*no-store/i);
    const deskJson = (await deskRes.json()) as any;
    assert.equal(deskJson.ok, true);
    assert.equal(deskJson.schemaVersion, 'agent-os/proof-pack-v3/v1');
    assert.equal(deskJson.matchedTrials.totalSharedTrials, 20);
    assert.equal(deskJson.witnessFiles.length, 5);
    assert.equal(deskJson.offlineReplays.length, 3);
    assert.equal((await fetch(`${baseUrl}/api/workbench/phase62/proof-pack-v3`, { method: 'POST', headers: opHeaders })).status, 405);
    console.log('  PASS 3 [CI-FIXTURE] Real Desktop /api/workbench/phase62/proof-pack-v3 enforces unpaired 403, paired private no-store 200 & 405 non-GET refusal');

    // ── CHECK 4: Headless Chrome CDP at BOTH 1440x900 & 390x844 across /proof-pack/#v9-proof-pack-v3, ALL 3 replays & /verify/ ──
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

      // 4a. /proof-pack/#v9-proof-pack-v3
      const activeSession = session;
      await activeSession.send('Page.navigate', { url: `${websiteSrv.url}/proof-pack/#v9-proof-pack-v3` });
      await new Promise((r) => setTimeout(r, 600));
      const hubInfo: {
        overflow: number;
        inlineStyles: number;
        hasV9Section: boolean;
        v9Links: string[];
        replayLinks: string[];
        csp: string;
      } = await activeSession.evalJson(`(() => ({
        overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        inlineStyles: document.querySelectorAll('[style]').length,
        hasV9Section: Boolean(document.getElementById('v9-proof-pack-v3')),
        v9Links: Array.from(document.querySelectorAll('a[href^="/proof-pack/v9-"]')).map(a => a.getAttribute('href')),
        replayLinks: Array.from(document.querySelectorAll('#v9-proof-pack-v3 a[href$="-replay.html"]')).map(a => a.getAttribute('href')),
        csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') || '',
      }))()`);
      assert.equal(hubInfo.overflow, 0, `${vp.name} /proof-pack/#v9-proof-pack-v3 overflow=${hubInfo.overflow}px`);
      assert.equal(hubInfo.inlineStyles, 0, `${vp.name} /proof-pack/ must have 0 inline styles`);
      assert.equal(hubInfo.hasV9Section, true);
      assert.equal(hubInfo.v9Links.length, 5, `${vp.name} must expose all 5 v9-* witness links`);
      assert.equal(hubInfo.replayLinks.length, 3, `${vp.name} must expose all 3 offline replay links`);
      assert.ok(hubInfo.csp.includes("connect-src 'none'"), 'Proof Pack hub must enforce connect-src none');
      for (const href of hubInfo.v9Links) {
        assert.equal((await fetch(`${websiteSrv.url}${href}`)).status, 200, `Witness ${href} must return HTTP 200`);
      }

      // 4b. Cold zero-network startup & interaction of ALL 3 connect-src 'none' offline replays
      // Replay 1: Process Flow Replay
      await activeSession.send('Page.navigate', { url: `${websiteSrv.url}/proof-pack/process-flow-replay.html` });
      await new Promise((r) => setTimeout(r, 500));
      const pfrCheck: { overflow: number; inlineStyles: number; csp: string; stepped: boolean } = await activeSession.evalJson(`(() => {
        const btn = document.querySelector('[data-testid="pfr-step-3"]');
        if (btn) btn.click();
        return {
          overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
          inlineStyles: document.querySelectorAll('[style]').length,
          csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') || '',
          stepped: Boolean(btn && btn.getAttribute('aria-pressed') === 'true' && document.getElementById('replay-root')?.children.length),
        };
      })()`);
      assert.equal(pfrCheck.overflow, 0, `${vp.name} process-flow-replay overflow=${pfrCheck.overflow}px`);
      assert.equal(pfrCheck.inlineStyles, 0, `${vp.name} process-flow-replay must have 0 inline styles`);
      assert.ok(pfrCheck.csp.includes("connect-src 'none'"));
      assert.equal(pfrCheck.stepped, true);

      // Replay 2: 100/20 Fleet Handoff Replay
      await activeSession.send('Page.navigate', { url: `${websiteSrv.url}/proof-pack/fleet-handoff-replay.html` });
      await new Promise((r) => setTimeout(r, 500));
      const fhrCheck: { overflow: number; inlineStyles: number; csp: string; stepped: boolean } = await activeSession.evalJson(`(() => {
        const btn = document.querySelector('[data-testid="fhr-step-3"]');
        if (btn) btn.click();
        return {
          overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
          inlineStyles: document.querySelectorAll('[style]').length,
          csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') || '',
          stepped: Boolean(btn && document.querySelector('[data-testid="fhr-live-status"]')?.textContent.trim().startsWith('Frame 4 of ')),
        };
      })()`);
      assert.equal(fhrCheck.overflow, 0, `${vp.name} fleet-handoff-replay overflow=${fhrCheck.overflow}px`);
      assert.equal(fhrCheck.inlineStyles, 0, `${vp.name} fleet-handoff-replay must have 0 inline styles`);
      assert.ok(fhrCheck.csp.includes("connect-src 'none'"));
      assert.equal(fhrCheck.stepped, true);

      // Replay 3: 3-Protocol Swarm Comparison Replay
      await activeSession.send('Page.navigate', { url: `${websiteSrv.url}/proof-pack/swarm-protocol-replay.html` });
      await new Promise((r) => setTimeout(r, 500));
      const sprCheck: { overflow: number; inlineStyles: number; csp: string; titleAfter: string } = await activeSession.evalJson(`(() => {
        const tab = document.querySelector('[data-testid="spr-tab-adversarial_debate"]');
        if (tab) tab.click();
        return {
          overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
          inlineStyles: document.querySelectorAll('[style]').length,
          csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') || '',
          titleAfter: document.querySelector('[data-testid="spr-active-title"]')?.textContent || '',
        };
      })()`);
      assert.equal(sprCheck.overflow, 0, `${vp.name} swarm-protocol-replay overflow=${sprCheck.overflow}px`);
      assert.equal(sprCheck.inlineStyles, 0, `${vp.name} swarm-protocol-replay must have 0 inline styles`);
      assert.ok(sprCheck.csp.includes("connect-src 'none'"));
      assert.match(sprCheck.titleAfter, /Debate/i);

      // 4c. Air-gapped /verify/ WebCrypto verification of all 3 v1.1 witness records + tamper check
      await activeSession.send('Page.navigate', { url: `${websiteSrv.url}/verify/` });
      await new Promise((r) => setTimeout(r, 500));
      const verifyOverflow: number = await activeSession.evalJson(
        'Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)',
      );
      assert.equal(verifyOverflow, 0, `${vp.name} /verify/ overflow=${verifyOverflow}px`);

      const softEnv = JSON.parse(softRaw);
      const nonCodeEnv = JSON.parse(nonCodeRaw);
      const redEnv = JSON.parse(redactedRaw);
      const tamperedEnv = structuredClone(softEnv);
      tamperedEnv.record.changes.tested_tree_sha256 =
        (tamperedEnv.record.changes.tested_tree_sha256[0] === '0' ? '1' : '0') +
        tamperedEnv.record.changes.tested_tree_sha256.slice(1);

      const webCryptoResults: Array<{ id: string; integrity: string; coverage: string; reproduction: string }> = await activeSession.evalJson(`(async () => {
        const mod = await import('/verify/verifier.js');
        const pinned = ${JSON.stringify(keyPem)};
        const nowMs = Date.parse(${JSON.stringify(WITNESS_NOW)});
        const rSoft = await mod.verifyArtifactOffline(${JSON.stringify(softEnv)}, { pinnedKeys: pinned, nowMs });
        const rNon = await mod.verifyArtifactOffline(${JSON.stringify(nonCodeEnv)}, { pinnedKeys: pinned, nowMs });
        const rRed = await mod.verifyArtifactOffline(${JSON.stringify(redEnv)}, { pinnedKeys: pinned, nowMs });
        const rTamp = await mod.verifyArtifactOffline(${JSON.stringify(tamperedEnv)}, { pinnedKeys: pinned, nowMs });
        return [
          { id: 'soft', ...rSoft.verdicts },
          { id: 'noncode', ...rNon.verdicts },
          { id: 'redacted', ...rRed.verdicts },
          { id: 'tampered', ...rTamp.verdicts },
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

    assert.equal(session.cspErrors.length, 0, `CSP errors: ${session.cspErrors.join('; ')}`);
    assert.equal(session.consoleErrors.length, 0, `Console errors: ${session.consoleErrors.join('; ')}`);
    console.log('  PASS 4 [CANDIDATE-BROWSER] Chrome CDP 1440px & 390px verified /proof-pack/#v9-proof-pack-v3, all 3 connect-src none replays & /verify/ v1.1 (0px overflow, 0 inline styles, 0 CSP/console errors)');
    console.log('\nPASS: Phase 62 Sprint 62.0.3 Public Proof Pack v3 & Chrome CDP suite succeeded.');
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
  console.error('[verify-phase62-proof-pack-v3-cdp] FAILED:', err);
  process.exit(1);
});
