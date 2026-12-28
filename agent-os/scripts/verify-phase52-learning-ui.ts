#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 52 (Sprint 52.0.3 / P18 + P19 + P20 + P02) — Desktop & Hosted Learning Optimizer
 * Routes, Live 6-Role RBAC, Strict CSP & Real Headless Chrome CDP (390px & 1440px) Gate.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';
import { SqliteLobbyStore } from '../../packages/lobby-server/src/sqlite-store.js';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

function killProcTree(proc: ChildProcess | null | undefined): void {
  if (!proc?.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(-proc.pid, 'SIGKILL');
    }
  } catch {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

function findChrome(): string {
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error('Headless Chrome/Chromium binary not found on this host.');
}

async function waitForPanel(proc: ChildProcess): Promise<{ baseUrl: string; pairUrl: string }> {
  return new Promise((res, rej) => {
    let out = '';
    let baseUrl = '';
    let pairUrl = '';
    const timer = setTimeout(() => rej(new Error(`Panel startup timeout:\n${out.slice(-1500)}`)), 45_000);
    const onData = (chunk: Buffer) => {
      out += chunk.toString('utf8');
      const mp = out.match(/http:\/\/127\.0\.0\.1:\d+\/workbench\/pair#code=[A-Za-z0-9_-]+/);
      if (mp) pairUrl = mp[0];
      const mb = out.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (mb) baseUrl = `http://127.0.0.1:${mb[1]}`;
      if (baseUrl && pairUrl) {
        clearTimeout(timer);
        res({ baseUrl, pairUrl });
      }
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
  });
}

async function waitForChromeWs(chromeProc: ChildProcess, chromeProfile: string, getStderr: () => string): Promise<string> {
  const deadline = Date.now() + 30_000;
  let port: number | null = null;
  while (Date.now() < deadline) {
    if (chromeProc.exitCode !== null) {
      throw new Error(`Chrome exited early (${chromeProc.exitCode}):\n${getStderr().slice(-1500)}`);
    }
    try {
      const p = Number(readFileSync(join(chromeProfile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
      if (Number.isFinite(p) && p > 0) {
        port = p;
        break;
      }
    } catch { /* wait */ }
    const m = getStderr().match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
    if (m) {
      port = Number(m[1]);
      break;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  if (!port) throw new Error(`Chrome CDP port timeout:\n${getStderr().slice(-1500)}`);

  const listRes = await fetch(`http://127.0.0.1:${port}/json/list`);
  let targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
  let page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) {
    const newRes = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
    page = (await newRes.json()) as { type?: string; webSocketDebuggerUrl?: string };
  }
  if (!page?.webSocketDebuggerUrl) throw new Error('Unable to acquire Chrome CDP page target.');
  return page.webSocketDebuggerUrl;
}

class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  public readonly consoleErrors: string[] = [];
  public readonly pageErrors: string[] = [];

  constructor(private readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as any;
      if (typeof msg.id === 'number') {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
        return;
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const txt = (msg.params.args ?? []).map((a: any) => a.value ?? a.description ?? '').join(' ');
        this.consoleErrors.push(txt);
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        this.pageErrors.push(d?.exception?.description || d?.text || 'Runtime exception');
      }
    });
  }

  public send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  public async evalJs<T = any>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(`CDP eval error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res?.result?.value as T;
  }

  public close(): void {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

async function waitForSelector(cdp: CdpClient, selector: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await cdp.evalJs<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
    if (ok) return;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

async function main(): Promise<void> {
  console.log('\n=== Phase 52 (Sprint 52.0.3) — Learning Studio UI, Desktop/Hosted Routes, RBAC & Chrome CDP (390px/1440px) ===');
  const root = mkdtempSync(join(tmpdir(), 'aos-phase52-ui-'));
  const wsDir = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(join(wsDir, 'src'), { recursive: true });
  mkdirSync(join(dataDir, 'workbench'), { recursive: true });
  writeFileSync(join(wsDir, 'src', 'index.ts'), 'export const version = "7.5.0-dev";\n', 'utf8');

  // ── CASE 1: Hosted 6-role RBAC on /api/v1/agent-lobby/lobbies/:lobbyId/learning-optimizer* ──
  const dbPath = join(root, 'hosted-p52.sqlite');
  const lobbyStore = new SqliteLobbyStore(dbPath);
  const lobbyId = 'lobby-p52-learning';
  const ownerDid = 'did:ccd:testnet:4OwnerP52111111111111111111111111111111111111';
  const contribDid = 'did:ccd:testnet:4ContribP521111111111111111111111111111111111';
  const nowIso = new Date().toISOString();
  await lobbyStore.createLobby({
    lobby_id: lobbyId,
    org_id: 'org_p52',
    name: 'Phase 52 Learning Lobby',
    created_at: nowIso,
    updated_at: nowIso,
    created_by: ownerDid,
    connected_agent_ids: [],
    message_seq: 0,
    status: 'active',
    visibility: 'private',
  });
  await lobbyStore.addMember({ id: 'm-owner', lobby_id: lobbyId, identity_ref: ownerDid, role: 'owner', status: 'active' });
  await lobbyStore.addMember({ id: 'm-contrib', lobby_id: lobbyId, identity_ref: contribDid, role: 'contributor', status: 'active' });
  for (const item of [
    { id: 'm-viewer', role: 'viewer', status: 'active' },
    { id: 'm-invited', role: 'operator', status: 'invited' },
    { id: 'm-revoked', role: 'contributor', status: 'revoked' },
  ] as const) {
    await lobbyStore.addMember({
      id: item.id,
      lobby_id: lobbyId,
      identity_ref: contribDid + item.id,
      role: item.role,
      status: item.status,
    } as Parameters<typeof lobbyStore.addMember>[0]);
  }

  const lobbySrv = await startLobbyServer({ store: lobbyStore, port: 0 });
  let panelProc: ChildProcess | null = null;
  let chromeProc: ChildProcess | null = null;
  let cdp: CdpClient | null = null;

  try {
    const lobbyBase = `http://127.0.0.1:${lobbySrv.port}`;
    const ownerToken = issueSessionToken(ownerDid, lobbyId);
    const contribToken = issueSessionToken(contribDid, lobbyId);
    const baseEndpoint = `${lobbyBase}/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/learning-optimizer`;

    // Unauthenticated -> 401
    assert.equal((await fetch(baseEndpoint)).status, 401);
    // Viewer / invited / revoked -> 401/403 on GET & POST
    for (const suffix of ['m-viewer', 'm-invited', 'm-revoked']) {
      const tok = issueSessionToken(contribDid + suffix, lobbyId);
      const rGet = await fetch(baseEndpoint, { headers: { Authorization: `Bearer ${tok}` } });
      assert.ok([401, 403].includes(rGet.status), `${suffix} GET must be refused`);
      const rPost = await fetch(`${baseEndpoint}/consent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ enabled: true }),
      });
      assert.ok([401, 403].includes(rPost.status), `${suffix} POST must be refused`);
    }

    // Active contributor receives redacted GET and 403 on mutations
    const contribGet = await fetch(baseEndpoint, { headers: { Authorization: `Bearer ${contribToken}` } });
    assert.equal(contribGet.status, 200);
    const contribBody = (await contribGet.json()) as any;
    assert.equal(contribBody.canManageOptimizer, false);
    assert.equal(contribBody.redacted, true);
    assert.equal(contribBody.localTrainingSupportedOnHosted, false);
    assert.equal(contribBody.activePolicy, undefined, 'Contributor must not see raw promptTemplate');

    const contribMut = await fetch(`${baseEndpoint}/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${contribToken}` },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(contribMut.status, 403);

    // Owner: client-supplied eval score rejected (400 CLIENT_EVAL_SCORE_FORBIDDEN)
    const injectedEval = await fetch(`${baseEndpoint}/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ passRate: 1.0, candidateSpec: { label: 'x', promptTemplate: 'x', skillBundleRef: 'x', routingPolicy: {} } }),
    });
    assert.equal(injectedEval.status, 400);
    assert.equal(((await injectedEval.json()) as any).code, 'CLIENT_EVAL_SCORE_FORBIDDEN');

    // Owner: analyze without consent -> 403 HISTORY_INSPECTION_CONSENT_REQUIRED
    const unconsentedAnalyze = await fetch(`${baseEndpoint}/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ failures: [] }),
    });
    assert.equal(unconsentedAnalyze.status, 403);
    assert.equal(((await unconsentedAnalyze.json()) as any).code, 'HISTORY_INSPECTION_CONSENT_REQUIRED');

    const forged = await fetch(`${baseEndpoint}/evaluate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ candidateSpec: { derivedFromDatasetIds: ['other-project'] } }),
    });
    assert.equal(forged.status, 400);
    // Owner: evaluate -> activate -> rollback cleanly
    const evalRes = await fetch(`${baseEndpoint}/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        candidateSpec: {
          label: 'Hosted Safe Budget Policy v2',
          promptTemplate: 'List failures or unfinished tasks from {{input}}',
          skillBundleRef: 'skills/core-verified@v2',
          routingPolicy: { primaryProfile: 'local-specialist-default', fallbackProfile: 'human-review', escalationConfidenceThreshold: 0.85, maxCostPerTaskUsd: 0, localOnlyPreferred: true },
        },
      }),
    });
    assert.equal(evalRes.status, 200);
    const evalBody = (await evalRes.json()) as any;
    assert.equal(evalBody.report.decision, 'candidate_improved');

    const mismatch = await fetch(`${baseEndpoint}/activate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ evalReportId: evalBody.report.evalReportId, candidatePolicyDigest: 'changed' }),
    });
    assert.equal(mismatch.status, 409);
    const actRes = await fetch(`${baseEndpoint}/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ evalReportId: evalBody.report.evalReportId, candidatePolicyDigest: evalBody.report.candidatePolicyDigest }),
    });
    assert.equal(actRes.status, 200);

    const rbRes = await fetch(`${baseEndpoint}/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ targetVersionId: evalBody.report.baselineVersionId }),
    });
    assert.equal(rbRes.status, 200);
    console.log('  PASS 1 [CI-FIXTURE] Hosted Learning Optimizer live 6-role RBAC, CLIENT_EVAL_SCORE_FORBIDDEN, consent gate & evaluate/activate/rollback');

    // ── CASE 2: Hosted Projects view embeds strict-CSP Phase 52 governance boundary card ──
    const hostedProjectsJs = readFileSync(join(REPO_ROOT, 'apps', 'lobby-web', 'panel', 'hosted-projects-view.js'), 'utf8');
    assert.ok(hostedProjectsJs.includes('data-phase52-hosted-learning'));
    assert.ok(hostedProjectsJs.includes('LOCKED_TEST_PARTITION_FORBIDDEN') && hostedProjectsJs.includes('CLIENT_EVAL_SCORE_FORBIDDEN'));
    assert.equal(/\sonclick\s*=|\sonchange\s*=/i.test(hostedProjectsJs), false, 'Hosted Projects view must keep strict CSP');
    console.log('  PASS 2 [CI-FIXTURE] Hosted Panel Projects view embeds strict-CSP Phase 52 governance card');

    // ── CASE 3 & 4: Real Desktop Panel + API Guardrails + Headless Chrome CDP (1440px & 390px) ──
    panelProc = spawn(
      process.execPath,
      [TSX_CLI, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', '0'],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, AGENT_OS_USER_DATA_DIR: dataDir, AGENT_OS_ACTIVE_WORKSPACE_DIR: wsDir, AGENT_OS_NO_OPEN: '1' },
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const { baseUrl, pairUrl } = await waitForPanel(panelProc);

    // Unpaired access to /api/forge/phase52/overview MUST fail closed (403)
    assert.equal((await fetch(`${baseUrl}/api/forge/phase52/overview`)).status, 403);

    const chromeProfile = join(root, 'chrome-prof');
    mkdirSync(chromeProfile, { recursive: true });
    let chromeStderr = '';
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
        `--user-data-dir=${chromeProfile}`,
        'about:blank',
      ],
      { detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );
    chromeProc.stderr?.on('data', (d: Buffer) => { chromeStderr += d.toString('utf8'); });
    const wsUrl = await waitForChromeWs(chromeProc, chromeProfile, () => chromeStderr);
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
    cdp = new CdpClient(ws);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // Pair operator session via pairUrl (poll until operator-session token persists in localStorage)
    await cdp.send('Page.navigate', { url: pairUrl });
    let sessionToken = '';
    for (let i = 0; i < 80; i += 1) {
      const tok = await cdp.evalJs<string>(
        `(() => { const raw = localStorage.getItem('agent-os:operator-session:v1') || ''; if (!raw) return ''; try { const p = JSON.parse(raw); return p.token || p.sessionToken || raw; } catch { return raw; } })()`,
      );
      if (typeof tok === 'string' && tok.length > 10) {
        sessionToken = tok;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(sessionToken.length > 10, 'Paired browser session must mint operator token');

    // Verify paired Desktop API security gates directly via operator headers
    const opHeaders = {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      Referer: `${baseUrl}/workbench/`,
      'Sec-Fetch-Site': 'same-origin',
      'X-Agent-OS-Operator-Session': sessionToken,
    };
    const badClientScore = await fetch(`${baseUrl}/api/forge/phase52/optimizer/evaluate`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ candidateScore: 0.99, candidateSpec: { label: 'x', promptTemplate: 'x', skillBundleRef: 'x', routingPolicy: {} } }),
    });
    assert.equal(badClientScore.status, 400);
    assert.equal(((await badClientScore.json()) as any).code, 'CLIENT_EVAL_SCORE_FORBIDDEN');

    const badLockedRead = await fetch(`${baseUrl}/api/forge/phase52/partitions/compile`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ includeLockedTestRows: true, candidates: [] }),
    });
    assert.equal(badLockedRead.status, 403);
    assert.equal(((await badLockedRead.json()) as any).code, 'LOCKED_TEST_PARTITION_FORBIDDEN');

    const badHistoryScan = await fetch(`${baseUrl}/api/forge/phase52/skill-recommendations/analyze`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ failures: [] }),
    });
    assert.equal(badHistoryScan.status, 403);
    assert.equal(((await badHistoryScan.json()) as any).code, 'HISTORY_INSPECTION_CONSENT_REQUIRED');
    console.log('  PASS 3 [CI-FIXTURE] Desktop /api/forge/phase52/* enforces unpaired 403, CLIENT_EVAL_SCORE_FORBIDDEN, LOCKED_TEST_PARTITION_FORBIDDEN & HISTORY_INSPECTION_CONSENT_REQUIRED');

    const post = async (path: string, body: object, expected: number) => {
      const response = await fetch(baseUrl + path, { method: 'POST', headers: opHeaders, body: JSON.stringify(body) });
      const data = await response.json() as any;
      assert.equal(response.status, expected, `${path} ${data.code ?? ''} ${data.error ?? ''}`);
      return data;
    };
    const learn = '/api/forge/phase52';
    await post(learn + '/partitions/compile', { candidates: [{ reviewed: true }] }, 400);
    await post(learn + '/optimizer/evaluate', { candidateSpec: { routingPolicy: { score: 1 } } }, 400);
    const projects = '/api/workbench/projects';
    const { project } = await post(projects, { name: 'Learning CI', goal: 'Review project checks' }, 201);
    const p = projects + '/' + encodeURIComponent(project.project_id);
    const ids: string[] = [];
    for (const task of ['Recheck tests', 'Recheck lint']) {
      const { item } = await post(p + '/context', { title: '- [ ] ' + task, content: task,
        source_ref: task.replace(' ', '-'), approval_state: 'approved', rights_classification: 'owned_permitted' }, 201);
      ids.push(item.item_id);
    }
    const selection = { projectId: project.project_id, sourceIds: ids };
    await post(learn + '/partitions/compile', { ...selection, curateGrantId: 'unknown' }, 403);
    const { grant } = await post(p + '/forge/grants', { purpose: 'project:dataset_curate' }, 201);
    for (const label of ['Incomplete routing', 'Missing CI coverage']) {
      const { report } = await post(learn + '/optimizer/evaluate', { candidateSpec: {
        label, promptTemplate: 'List unfinished tasks from {{input}}', skillBundleRef: 'skills/core-verified@v2',
        routingPolicy: { primaryProfile: 'local-checklist', fallbackProfile: 'human-review', localOnlyPreferred: true },
      } }, 200);
      assert.equal(report.decision, 'rejected_regression');
      await post(learn + '/optimizer/review', { evalReportId: report.evalReportId }, 200);
    }

    // Exercise the live project grant path without substituting caller-generated permissions.
    const { manifest } = await post(learn + '/partitions/compile', { ...selection, curateGrantId: grant.grant_id }, 201);
    assert.ok(manifest.countsByPartition.locked_test > 0);
    const projectSpec = {
      label: 'Project policy', skillBundleRef: 'skills/core-verified@v2',
      promptTemplate: 'List failures or unfinished tasks from {{input}}', derivedFromDatasetIds: [manifest.datasetId],
      routingPolicy: { primaryProfile: 'local-specialist-default', fallbackProfile: 'human-review',
        escalationConfidenceThreshold: 0.85, localOnlyPreferred: true, maxCostPerTaskUsd: 0 },
    };
    const { report: checked } = await post(learn + '/optimizer/evaluate', { candidateSpec: projectSpec }, 200);
    assert.equal(checked.projectBenchmark.candidatePassed, checked.projectBenchmark.total);
    assert.equal(checked.decision, 'candidate_improved');
    const approval = { evalReportId: checked.evalReportId, candidatePolicyDigest: checked.candidatePolicyDigest };
    await post(learn + '/optimizer/activate', approval, 200);
    const revoked = await fetch(baseUrl + p + '/forge/grants/' + encodeURIComponent(grant.grant_id),
      { method: 'DELETE', headers: opHeaders });
    assert.equal(revoked.status, 200);
    const restored = await post(learn + '/optimizer/run', { input: '* [ ] Check fallback' }, 200);
    assert.equal(restored.versionId, 'hpol_baseline_v1');
    await post(learn + '/optimizer/activate', approval, 409);
    await post(learn + '/optimizer/evaluate', { candidateSpec: projectSpec }, 403);
    await post(learn + '/optimizer/rollback', { targetVersionId: checked.candidateVersionId }, 409);
    const { grant: replacement } = await post(p + '/forge/grants', { purpose: 'project:dataset_curate' }, 201);

    // Open Learning Studio in real Desktop Workbench at 1440x900
    await cdp.send('Page.navigate', { url: `${baseUrl}/workbench/?tab=learning` });
    await waitForSelector(cdp, '[data-testid="phase52-optimizer-panel"]');
    await waitForSelector(cdp, '[data-testid="phase52-active-policy-badge"]');

    // Verify initial History Scan badge is OFF
    const initialConsent = await cdp.evalJs<string>(`document.querySelector('[data-testid="phase52-consent-badge"]')?.textContent || ''`);
    assert.ok(initialConsent.includes('OFF'), `Expected History Scan OFF by default, got: ${initialConsent}`);

    // Interactive flow: Evaluate -> Activate -> Rollback -> Cache Benchmark -> Grant Consent -> Scan -> Compile & Withdraw Quarantine
    await cdp.evalJs(`document.querySelector('[data-testid="phase52-eval-btn"]')?.click()`);
    await waitForSelector(cdp, '[data-testid="phase52-activate-btn"]');

    await cdp.evalJs(`document.querySelector('[data-testid="phase52-activate-btn"]')?.click()`);
    await waitForSelector(cdp, '[data-testid="phase52-rollback-btn"]:enabled');
    const activeAfterPromote = await cdp.evalJs<string>(`document.querySelector('[data-testid="phase52-active-policy-badge"]')?.textContent || ''`);
    assert.ok(activeAfterPromote.includes('Local CI and checklist'), `Expected promoted candidate active, got: ${activeAfterPromote}`);

    assert.deepEqual((await post(learn + '/optimizer/run', { input: '* [ ] Pending' }, 200)).result.output, ['Pending']);
    await cdp.evalJs(`document.querySelector('[data-testid="phase52-rollback-btn"]')?.click()`);
    await waitForSelector(cdp, '[data-testid="phase52-rollback-btn"]:disabled');
    await waitForSelector(cdp, '[data-testid="phase52-cache-bench-btn"]:enabled');
    const activeAfterRollback = await cdp.evalJs<string>(`document.querySelector('[data-testid="phase52-active-policy-badge"]')?.textContent || ''`);
    assert.ok(activeAfterRollback.includes('hpol_baseline_v1'), `Expected baseline restored after rollback, got: ${activeAfterRollback}`);

    assert.equal((await post(learn + '/optimizer/run', { input: '* [ ] Pending' }, 200)).result.disposition, 'escalated');
    await cdp.evalJs(`document.querySelector('[data-testid="phase52-cache-bench-btn"]:enabled')?.click()`);
    await waitForSelector(cdp, '[data-testid="phase52-cache-results"]');
    const cacheText = await cdp.evalJs<string>(`document.querySelector('[data-testid="phase52-cache-results"]')?.textContent || ''`);
    assert.ok(cacheText.includes('disk_cache_offload') && cacheText.includes('unavailable'));

    await cdp.evalJs(`document.querySelector('[data-testid="phase52-toggle-consent-btn"]')?.click()`);
    await waitForSelector(cdp, '[data-testid="phase52-scan-skills-btn"]:enabled');
    await cdp.evalJs(`document.querySelector('[data-testid="phase52-scan-skills-btn"]')?.click()`);
    await waitForSelector(cdp, '[data-testid="phase52-skill-rec"]');

    await post(learn + '/skill-recommendations/analyze', { failures: [] }, 400);
    for (const [field, value] of [['project', project.project_id], ['sources', ids.join(',')], ['curate', replacement.grant_id]]) {
      await cdp.evalJs(`(() => {
        const el = document.querySelector('[data-testid="phase52-${field}"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
    }
    await waitForSelector(cdp, '[data-testid="phase52-compile-btn"]:enabled');
    await cdp.evalJs(`document.querySelector('[data-testid="phase52-compile-btn"]')?.click()`);
    await waitForSelector(cdp, '[data-testid="phase52-ds-active"]');
    await waitForSelector(cdp, '[data-testid="phase52-withdraw-btn"]:enabled');
    await cdp.evalJs(`document.querySelector('[data-testid="phase52-withdraw-btn"]')?.click()`);
    await waitForSelector(cdp, '[data-testid="phase52-ds-quarantined"] + [data-testid="phase52-ds-quarantined"]');

    // Check 0px horizontal overflow at 1440px AND 390px!
    const overflow1440 = await cdp.evalJs<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
    assert.ok(overflow1440 <= 1, `Expected 0px overflow at 1440px, got ${overflow1440}px`);

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await new Promise((r) => setTimeout(r, 350));
    const overflow390 = await cdp.evalJs<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
    assert.ok(overflow390 <= 1, `Expected 0px overflow at 390px, got ${overflow390}px`);

    assert.equal(cdp.pageErrors.length, 0, `Unexpected page errors: ${cdp.pageErrors.join(' | ')}`);
    assert.equal(cdp.consoleErrors.length, 0, `Unexpected console errors: ${cdp.consoleErrors.join(' | ')}`);
    console.log('  PASS 4 [CANDIDATE-BROWSER] Chrome CDP 1440px & 390px: 0 CSP/console errors, 0px overflow, live evaluate/activate/rollback/cache/consent/quarantine verified');

    console.log('\nPhase 52 (Sprint 52.0.3) — ALL 4/4 CHECKS PASSED.\n');
  } finally {
    cdp?.close();
    killProcTree(chromeProc);
    killProcTree(panelProc);
    await lobbySrv.close();
    await lobbyStore.close();
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-phase52-learning-ui FAILED:', err);
  process.exit(1);
});
