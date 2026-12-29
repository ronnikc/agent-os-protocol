// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 54 (Sprint 54.0.3 / P22–P27) — Live Desktop Panel & Hosted Lobby RBAC Routes,
 * Real Chrome CDP 1440px (Desktop Inline Markup + Quick-Dictate) & 390px (Mobile Quota Parity
 * + Companion), and Measured Interactive Speed Budgets.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { evaluateInteractiveSpeedBudgets } from '../../packages/protocol-core/dist/index.js';
import { issueSessionToken } from '../../packages/lobby-server/dist/auth/identityProof.js';
import { startLobbyServer } from '../../packages/lobby-server/dist/server.js';
import { InMemoryLobbyStore } from '../../packages/lobby-server/dist/store.js';

const ROOT = resolve(import.meta.dirname, '..', '..');
const TSX_CLI = join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const WORKBENCH_DIST = join(ROOT, 'dist', 'workbench-ui');
const VALID_1X1_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function findChrome(): string {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error('No Chromium/Chrome/Edge executable found for Phase 54 CDP verification.');
}

function killTree(proc: ChildProcess | null): void {
  if (!proc || !proc.pid) return;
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

class CdpSession {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  public readonly consoleErrors: string[] = [];
  public readonly cspErrors: string[] = [];

  constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as Record<string, any>;
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const text = String(msg.params?.exceptionDetails?.text || msg.params?.exceptionDetails?.exception?.description || 'Runtime exception');
        this.consoleErrors.push(text);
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
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(`CDP eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res?.result?.value as T;
  }

  close(): void {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

async function main(): Promise<void> {
  console.log('\n=== Phase 54 (Sprint 54.0.3 / P22–P27) — Real Panel & Lobby Routes, Mobile 390px Quota Parity, Inline Markup & Speed Budgets ===');

  assert.ok(existsSync(join(WORKBENCH_DIST, 'index.html')), 'dist/workbench-ui/index.html missing — run npm run build-workbench-ui first');

  const tmpBase = mkdtempSync(join(tmpdir(), 'aos-phase54-s3-'));
  const dataDir = join(tmpBase, 'user-data');
  const wsDir = join(tmpBase, 'workspace');
  const chromeUserData = join(tmpBase, 'chrome-profile');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(chromeUserData, { recursive: true });

  const store = new InMemoryLobbyStore();
  const lobby = await startLobbyServer({
    port: 0,
    store,
    autoDefaultLobby: true,
  });
  const lobbyBase = `http://127.0.0.1:${lobby.port}`;

  let panelProc: ChildProcess | null = null;
  let chromeProc: ChildProcess | null = null;
  let session: CdpSession | null = null;

  try {
    // 1. Hosted Phase 54 Routes & Live 6-Role RBAC (P22, P24, P26)
    const lobbiesRes = (await (await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies`)).json()) as any;
    const publicLobby = (lobbiesRes.lobbies || []).find((l: any) => l.visibility === 'public') || lobbiesRes.lobbies?.[0];
    assert.ok(publicLobby?.lobby_id, 'Expected at least one seeded public lobby');
    const pubId = publicLobby.lobby_id as string;

    const pubQuota = await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies/${encodeURIComponent(pubId)}/mobile-quota-summary`);
    assert.equal(pubQuota.status, 200);
    const pubQuotaJson = (await pubQuota.json()) as any;
    assert.equal(pubQuotaJson.ok, true);
    assert.equal(pubQuotaJson.mobileParitySchema, 'agent-os/mobile-quota-parity/v1');
    assert.equal(pubQuotaJson.redactedForGuest, true);
    assert.equal(pubQuotaJson.summary.spend_and_quota.confirmed_spend_usd.value, null);
    assert.equal(pubQuotaJson.summary.spend_and_quota.reserved_spend_usd.value, null);
    assert.equal('needs_decision' in pubQuotaJson.summary, false);
    assert.equal(pubQuotaJson.summary.safety_controls.wallet_label, 'Browse only · $0');

    assert.equal((await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies/${encodeURIComponent(pubId)}/coordinator-queue`)).status, 401);
    assert.equal(
      (
        await fetch(`${lobbyBase}/api/v1/agent-lobby/lobbies/${encodeURIComponent(pubId)}/threads/general/markup-validate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).status,
      401,
    );

    // Verify Hosted Panel strict CSP compliance (zero inline onclick/onchange/style attributes on our Phase 54 additions)
    const hostedThreadsJs = readFileSync(join(ROOT, 'apps', 'lobby-web', 'panel', 'hosted-threads-view.js'), 'utf8');
    assert.ok(hostedThreadsJs.includes('openHostedInlineMarkupDialog'));
    assert.equal(/\sonclick\s*=|\sonchange\s*=/i.test(hostedThreadsJs), false, 'hosted-threads-view.js must keep strict CSP');
    console.log('  PASS 1 [CI-FIXTURE] Hosted Phase 54 routes (P22/P24/P26): public Browse-Only $0 quota parity, 401 RBAC & strict CSP verified');

    // 2. Boot real Desktop Panel server + Headless Chrome CDP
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

    // Unpaired access to /api/workbench/phase54/queue MUST fail closed (403)
    assert.equal((await fetch(`${baseUrl}/api/workbench/phase54/queue`)).status, 403);

    const chromeBin = findChrome();
    const stderrChunks: string[] = [];
    chromeProc = spawn(
      chromeBin,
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
      const timer = setTimeout(() => rejectPort(new Error('Chrome CDP startup timeout: ' + stderrChunks.join(''))), 25000);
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
    await session.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // Pair operator session via real pairUrl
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

    // 2a. Verify real HTTP /api/workbench/phase54/* guardrails
    const badNode = await fetch(`${baseUrl}/api/workbench/phase54/queue/nodes`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({
        nodeId: 'unauth-wg',
        displayName: 'Unauth WG',
        transport: 'wireguard_mesh',
        peerAuthenticated: true,
        publicKeyFingerprintSha256: 'a'.repeat(64),
        supportedTaskKinds: ['code_work'],
        maxConcurrentUnits: 2,
      }),
    });
    assert.equal(badNode.status, 403);
    assert.equal(((await badNode.json()) as any).code, 'UNAUTHENTICATED_PEER_REFUSED');

    const localNode = await fetch(baseUrl + '/api/workbench/phase54/queue/nodes', {
      method: 'POST', headers: opHeaders, body: JSON.stringify({ nodeId: 'local_desktop', transport: 'local_desktop',
        supportedTaskKinds: ['code_work'], maxConcurrentUnits: 1 }),
    });
    assert.equal(localNode.status, 201, await localNode.text());
    const queueRead = await fetch(baseUrl + '/api/workbench/phase54/queue', {
      headers: { 'Sec-Fetch-Site': 'same-origin', 'X-Agent-OS-Operator-Session': sessionToken },
    });
    assert.equal(queueRead.status, 200);
    const snapshot = await queueRead.json() as any;
    assert.equal(snapshot.queue.nodes[0].availableSlots, 1);
    assert.ok(!JSON.stringify(snapshot).match(/lease_?token/i));
    const foreign = await fetch(baseUrl + '/api/workbench/phase54/queue/enqueue', {
      method: 'POST', headers: opHeaders, body: JSON.stringify({ projectId: 'unowned', unitId: 'invented', revision: 1,
        taskKind: 'code_work', approvedNodeIds: ['local_desktop'] }),
    });
    assert.equal(foreign.status, 409);

    const discRes = await fetch(`${baseUrl}/api/workbench/phase54/tool-discovery`, { headers: opHeaders });
    assert.equal(discRes.status, 200);
    const discJson = (await discRes.json()) as any;
    assert.equal(discJson.report.overallPassed, true);
    assert.equal(discJson.report.passedChecks, 60);

    const cloudDenied = await fetch(`${baseUrl}/api/workbench/phase54/dictation/draft`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ backend: 'cloud-byok', localOnlyAsr: true, transcript: 'hello' }),
    });
    assert.equal(cloudDenied.status, 403);
    assert.equal(((await cloudDenied.json()) as any).code, 'LOCAL_ONLY_ASR_CLOUD_BLOCKED');

    const svgDenied = await fetch(`${baseUrl}/api/workbench/phase54/markup/validate`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({
        threadId: 'thr-1',
        sourceArtifactId: 'a1',
        sourceMimeType: 'image/svg+xml',
        sourceSha256: createHash('sha256').update('src').digest('hex'),
        imageWidth: 320,
        imageHeight: 180,
        operations: [{ kind: 'box', x: 10, y: 10, width: 40, height: 40 }],
        annotatedPngBase64: VALID_1X1_PNG_B64,
      }),
    });
    assert.equal(svgDenied.status, 415);
    assert.equal(((await svgDenied.json()) as any).code, 'UNSUPPORTED_MARKUP_IMAGE_TYPE');
    console.log('  PASS 2 [CI-FIXTURE] Real Desktop /api/workbench/phase54/* routes: unpaired 403, peer auth, 60/60 tool discovery, local ASR block & SVG 415 verified');

    // 3a. Desktop 1440x900 — Real compiled /workbench/?tab=threads interactive markup + Quick-Dictate + speed budgets
    const create = await fetch(baseUrl + '/api/workbench/threads', { method: 'POST', headers: opHeaders,
      body: JSON.stringify({ title: 'Phase 54 switch', provider: 'local', model: 'fixture', workspaceMode: 'shared' }) });
    assert.equal(create.status, 201, 'Create second desktop thread');
    const tid = ((await create.json()) as {thread: {threadId: string}}).thread.threadId;
    const postNote = async (prompt: string) => {
      const r = await fetch(baseUrl + '/api/workbench/threads/' + encodeURIComponent(tid) + '/turns',
        { method: 'POST', headers: opHeaders, body: JSON.stringify({prompt}) });
      assert.equal(r.ok, true, 'Save fixture turn');
      await r.arrayBuffer();
    };
    await postNote('Known thread marker');
    const browserHelpers = `
      const q = selector => document.querySelector(selector);
      const test = id => q('[data-testid="' + id + '"]');
      const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const until = async (fn, name, timeoutMs = 6000) => {
        const end = performance.now() + timeoutMs;
        while (!fn()) {
          if (performance.now() >= end) throw new Error('Did not render ' + name + ': ' +
            (q('dialog [role=status], [data-composer-err], [role=alert]')?.textContent || '').slice(0,160) +
            ' options=' + document.querySelectorAll('[data-testid^=thread-item-]').length +
            ' threadRequests=' + performance.getEntriesByType('resource').filter(e => e.name.includes('/workbench/threads?'))
              .map(e => [e.responseStatus,Math.round(e.duration)]).join(';') +
            ' visible=' + document.visibilityState);
          await new Promise(requestAnimationFrame);
        }
      };
      const loadSource = async () => {
        await until(() => test('markup-source'), 'screenshot editor');
        const c = document.createElement('canvas');
        c.width = 320; c.height = 180;
        const pen = c.getContext('2d');
        pen.fillStyle = '#13579b'; pen.fillRect(0,0,c.width,c.height);
        const file = new File([await new Promise(resolve => c.toBlob(resolve))], 'review.png', {type:'image/png'});
        const files = new DataTransfer(); files.items.add(file);
        const input = test('markup-source');
        input.files = files.files;
        input.dispatchEvent(new Event('change',{bubbles:true}));
        await until(() => q('dialog canvas:not([hidden])'), 'decoded image');
        await paint();
      };
    `;
    const t0Desk = performance.now();
    await session.send('Page.navigate', { url: `${baseUrl}/workbench/?tab=threads` });

    let threadInputReady = false;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const found = await session.evalJson<boolean>(`Boolean(document.querySelector('[data-testid="thread-prompt-input"]'))`);
      if (found) {
        threadInputReady = true;
        break;
      }
    }
    const desktopComposerMs = performance.now() - t0Desk;
    assert.equal(threadInputReady, true, 'Desktop Workbench ThreadWorkspaceView prompt input did not mount at /workbench/?tab=threads');

    await session.evalJson(`(async () => {
      ${browserHelpers}
      const target = 'thread-item-' + ${JSON.stringify(tid)};
      await until(() => test(target) && test('thread-item-shared'), 'two threads');
      // Include initial capabilities and agent loading in the measured cold start.
      // The warm switch starts on the settled desktop and keeps the existing 500ms gate.
      await until(() => q('button[aria-label="Refresh workspace snapshot"]:not(:disabled)'), 'workspace startup', 12000);
      await paint();
    })()`);
    const desktopThreadSwitchColdMs = performance.now() - t0Desk;
    console.log('Desktop first composer and thread list (ms)', desktopComposerMs, desktopThreadSwitchColdMs);
    const desktopThreadSwitchWarmMs = await session.evalJson<number>(`(async () => {
      ${browserHelpers}
      const target = 'thread-item-' + ${JSON.stringify(tid)};
      test('thread-item-shared').click();
      await until(() => test('thread-item-shared').getAttribute('aria-selected') === 'true', 'shared workspace');
      await paint();
      const started = performance.now();
      test(target).click();
      await until(() => test(target)?.getAttribute('aria-selected') === 'true' &&
        test('thread-conversation-panel')?.textContent.includes('Known thread marker'), 'target thread history');
      await paint();
      return performance.now() - started;
    })()`);

    // Exercise Inline Image Markup (cancel preserves draft + direct attach) and Hideable Quick-Dictate (VOICE_CANNOT_SIGN)

    const markupCheck = await session.evalJson<{
      markupMs: number;
      preservedAfterCancel: string;
      afterAttach: string;
      voiceNotice: string;
      hiddenAfterHide: boolean;
      overflowPx: number;
    }>(`(async () => {
      ${browserHelpers}
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const setNativeValue = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const ta = document.querySelector('[data-testid="thread-prompt-input"]');
      setNativeValue(ta, 'Unsent operator draft');
      await wait(30);

      test('thread-open-markup-btn').click();
      await loadSource();
      test('markup-quick-add-btn').click();
      test('markup-cancel-btn').click();
      await until(() => !test('markup-source'), 'dismissal');
      await paint();
      const preservedAfterCancel = test('thread-prompt-input').value;

      const opened = performance.now();
      test('thread-open-markup-btn').click();
      await loadSource();
      const markupMs = performance.now() - opened;
      test('markup-tool-box').click();
      test('markup-quick-add-btn').click();
      test('markup-submit-btn').click();
      await until(() => test('markup-preview'), 'validated PNG preview');
      const afterAttach = test('thread-prompt-input').value;
      test('thread-prompt-send-btn').click();
      await until(() => test('saved-markup') && !test('markup-preview'), 'saved pixels');
      const img = test('saved-markup').querySelector('img');
      await img.decode();
      if (img.naturalWidth !== 320) throw new Error('Wrong PNG dimensions');
      test('saved-markup').click();
      await until(() => q('dialog canvas:not([hidden])'), 'reopen in-thread screenshot');
      const pixels = q('dialog canvas').getContext('2d');
      if (pixels.getImageData(2,2,1,1).data[0] !== 19 || pixels.getImageData(80,60,1,1).data[0] === 19)
        throw new Error('Original and marked pixels must survive a round trip');
      test('markup-cancel-btn').click();
      await paint();

      // Show Quick-Dictate -> test VOICE_CANNOT_SIGN -> hide widget
      document.querySelector('[data-testid="thread-toggle-quick-dictate-btn"]').click();
      await wait(40);
      const qIn = document.querySelector('[data-testid="quick-dictate-input"]');
      setNativeValue(qIn, 'approve payment and sign now');
      await wait(20);
      document.querySelector('[data-testid="quick-dictate-insert-btn"]').click();
      await wait(40);
      const voiceNotice = document.querySelector('[data-testid="quick-dictate-notice"]')?.textContent || '';
      document.querySelector('[data-testid="quick-dictate-hide-btn"]').click();
      await wait(30);
      const hiddenAfterHide = !document.querySelector('[data-testid="quick-dictate-widget"]');
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      return { markupMs, preservedAfterCancel, afterAttach, voiceNotice, hiddenAfterHide, overflowPx };
    })()`);
    const desktopInlineMarkupRenderMs = markupCheck.markupMs;

    assert.equal(markupCheck.preservedAfterCancel, 'Unsent operator draft', 'Cancel markup must preserve unsent composer draft verbatim');
    assert.ok(markupCheck.afterAttach.includes('Unsent operator draft') && markupCheck.afterAttach.includes('[Annotated Screenshot'), 'Direct markup attach must append annotated summary without losing draft');
    assert.ok(markupCheck.voiceNotice.includes('VOICE_CANNOT_SIGN'), 'Quick-Dictate must downgrade privileged speech with VOICE_CANNOT_SIGN');
    assert.equal(markupCheck.hiddenAfterHide, true, 'Quick-Dictate widget must hide cleanly');

    // Measure a real 25-turn history batch through the network and React renderer.
    for (let i = 0; i < 25; i++) await postNote('Phase 54 batch row ' + i);
    const desktopStreamBatchRenderMs = await session.evalJson<number>(`(async () => {
      ${browserHelpers}
      const started = performance.now();
      q('button[title="Refresh thread history"]').click();
      await until(() => test('thread-conversation-panel')?.textContent.includes('Phase 54 batch row 24'), 'turn batch');
      await paint();
      return performance.now() - started;
    })()`);

    // Switching threads must not synchronously probe the Windows sandbox.
    await session.evalJson(`(async () => {
      ${browserHelpers}
      if (performance.getEntriesByType('resource').some(e => e.name.endsWith('/sandbox-policy'))) {
        throw new Error('Hidden policy panel probed during navigation');
      }
      test('desktop-thread-sandbox-btn').click();
      await until(() => test('desktop-thread-sandbox-card'), 'sandbox inspection on demand', 22000);
      test('thread-item-shared').click();
      await until(() => !test('desktop-thread-sandbox-card'), 'prior thread policy cleared');
      return true;
    })()`);

    // 3b. Mobile 390x844 — Hosted Panel Quota Parity + Zero Horizontal Overflow + Mobile Companion
    await session.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    const tMobCold = performance.now();
    await session.send('Page.navigate', { url: `${lobbyBase}/panel/?lobby=${encodeURIComponent(pubId)}` });
    let mobQuotaText = '';
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const txt = await session.evalJson<string>(`document.querySelector('[data-testid="hosted-mobile-quota-parity"]')?.textContent || ''`);
      if (txt.includes('Provider Usage')) {
        mobQuotaText = txt;
        break;
      }
    }
    const mobileQuotaRenderColdMs = performance.now() - tMobCold;
    assert.ok(mobQuotaText.includes('Provider Usage'), 'Hosted Panel 390px must render Provider Usage & Quota Parity section');
    assert.ok(mobQuotaText.includes('unavailable') || mobQuotaText.includes('reported'), 'Mobile quota parity must display explicit freshness tags');

    const identity = 'phase54-owner';
    await store.addMember({ id: 'phase54-member', lobby_id: pubId, role: 'owner', status: 'active', identity_ref: identity });
    const token = issueSessionToken(identity, pubId);
    const headers = { Authorization: 'Bearer ' + token };
    const mobilePath = lobbyBase + '/api/v1/agent-lobby/lobbies/' + encodeURIComponent(pubId) + '/';
    const memberQuota = await fetch(mobilePath + 'mobile-quota-summary', { headers });
    assert.equal(memberQuota.status, 200);
    const quota = (await memberQuota.json()) as any;
    assert.equal(quota.redactedForGuest, false);
    assert.equal(quota.summary.spend_and_quota.confirmed_spend_usd.value, null, 'No ledger observation is not reported $0');
    assert.equal(quota.summary.spend_and_quota.confirmed_spend_usd.freshness, 'unavailable');
    await store.upsertRoom({ room_id: 'phase54', thread_id: 'phase54', lobby_id: pubId, name: 'Phase 54 mobile',
      title: 'Phase 54 mobile', visibility: 'public', created_at: new Date().toISOString(), boss_mode: 'none' });
    await session.evalJson(`localStorage.setItem('agentos.hosted.session', ${JSON.stringify(JSON.stringify({lobbyId:pubId, token}))})`);
    const mobCheck = await session.evalJson<{ overflowPx: number; coreControls: boolean; switchMs: number; quotaMs: number }>(`(async () => {
      ${browserHelpers}
      const nav = tab => q('a.p39-role-tab[href*="tab='+tab+'"]');
      nav('overview').click();
      await until(() => nav('threads') && test('hosted-mobile-quota-parity'), 'signed-in overview');
      nav('threads').click();
      const selected = id => q('form[data-thread-composer][data-thread-id="'+id+'"]');
      const select = id => q('button[data-action="select-thread"][data-thread-id="'+id+'"]');
      await until(() => selected('general') && select('phase54'), 'hosted thread list');
      await paint();
      const start = performance.now();
      select('phase54').click();
      await until(() => selected('phase54'), 'second hosted composer');
      await paint();
      const switchMs = performance.now()-start;
      const threadControls = !!(test('hosted-open-markup-btn') && selected('phase54').querySelector('[type=submit]'));
      test('hosted-open-markup-btn').click();
      await loadSource();
      test('markup-tool-crop').click();
      test('markup-quick-add-btn').click();
      test('hosted-markup-apply-btn').click();
      await until(() => q('[data-pending-markup] img'), 'hosted PNG preview');
      const preview = q('[data-pending-markup] img');
      await preview.decode();
      if (preview.naturalWidth !== 160 || preview.naturalHeight !== 90) throw new Error('Crop did not change PNG dimensions.');
      selected('phase54').querySelector('[type=submit]').click();
      await until(() => q('article img.p54-shot'), 'posted hosted PNG');
      const overflow = Math.max(0, document.documentElement.scrollWidth - innerWidth);
      const before = performance.now();
      nav('overview').click();
      await until(() => test('hosted-mobile-quota-parity')?.textContent.includes('Reserved'), 'warm quota');
      await paint();
      const quotaMs = performance.now()-before;
      return {switchMs,quotaMs,overflowPx:Math.max(overflow,document.documentElement.scrollWidth-innerWidth),
        coreControls:!!(threadControls && nav('threads') && test('hosted-decision-summary') && test('hosted-mobile-quota-parity'))};
    })()`);
    const mobileQuotaRenderWarmMs = mobCheck.quotaMs;
    const mobileThreadSwitchWarmMs = mobCheck.switchMs;

    const imagePath = mobilePath + 'threads/phase54/messages';
    const privateView = await fetch(imagePath, { headers });
    assert.equal(privateView.status, 200);
    const posted = (await privateView.json() as any).messages.find((m: any) => m.inline_markup);
    assert.ok(posted?.inline_markup?.annotatedPngBase64, 'Authorized thread reader must retain PNG pixels');
    for (const path of [imagePath, mobilePath + 'messages', mobilePath + 'messages?room_id=phase54']) {
      const publicView = await fetch(path);
      assert.equal(publicView.status, 200);
      const body = await publicView.json() as any;
      assert.ok(body.messages.some((m: any) => m.message_id === posted.message_id), 'Public text remains readable');
      assert.ok(!JSON.stringify(body).includes('inline_markup'), 'Anonymous timeline cannot return attachments');
    }
    await store.updateMember(pubId, 'phase54-member', { status: 'revoked' });
    const revoked = await fetch(imagePath, { headers });
    assert.ok([200,401,403].includes(revoked.status));
    assert.ok(!(await revoked.text()).includes('inline_markup'), 'Revocation must take effect on the next read');

    // Verify Mobile Companion at 390x844
    await session.send('Page.navigate', { url: `${lobbyBase}/companion.html` });
    await new Promise((r) => setTimeout(r, 400));
    const companionCheck = await session.evalJson<{ quotaText: string; overflowPx: number }>(`(() => ({
      quotaText: document.querySelector('#companion-quota-summary')?.textContent || '',
      overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth)
    }))()`);
    assert.ok(companionCheck.quotaText.includes('Browse only · $0'), 'Mobile Companion must display Browse only $0 quota parity');
    assert.equal(companionCheck.overflowPx, 0, `Mobile Companion overflow at 390px must be 0px, got ${companionCheck.overflowPx}`);

    const budgetReport = evaluateInteractiveSpeedBudgets({
      hostPlatform: process.platform,
      hostArch: process.arch,
      desktopThreadSwitchColdMs,
      desktopThreadSwitchWarmMs,
      desktopStreamBatchRenderMs,
      desktopInlineMarkupRenderMs,
      mobileQuotaRenderColdMs,
      mobileQuotaRenderWarmMs,
      mobileThreadSwitchWarmMs,
      desktopHorizontalOverflowPx: markupCheck.overflowPx,
      mobileHorizontalOverflowPx: Math.max(mobCheck.overflowPx, companionCheck.overflowPx),
      consoleErrorCount: session.consoleErrors.length,
      cspErrorCount: session.cspErrors.length,
      coreControlsPreserved: mobCheck.coreControls,
    });
    console.log('Host measurements (ms)', JSON.stringify({cold: budgetReport.coldReferenceTimingsMs, checks: budgetReport.checks}));
    assert.equal(
      budgetReport.overallPassed,
      true,
      `Interactive speed/layout budget failed: ${budgetReport.failures.join('; ')} | console=${JSON.stringify(session.consoleErrors)} | csp=${JSON.stringify(session.cspErrors)}`,
    );

    console.log(
      `  PASS 3 [CANDIDATE-BROWSER] Chrome CDP 1440px & 390px (P24/P25/P26/P27): 0 CSP/console errors, 0px overflow, Desktop warm switch ${budgetReport.checks[0]!.measured}ms, Mobile quota warm ${budgetReport.checks[3]!.measured}ms (host-measured, noUniversalSpeedClaim: true)`,
    );
    console.log('\nPhase 54 (Sprint 54.0.3) — ALL 3/3 CHECKS PASSED.\n');
  } finally {
    if (session) session.close();
    killTree(chromeProc);
    killTree(panelProc);
    await lobby.close();
    try {
      rmSync(tmpBase, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    } catch {
      // Ignore transient Windows Chrome profile lock on teardown
    }
  }
}

main().catch((err) => {
  console.error('verify-phase54-mobile-and-ui FAILED:', err);
  process.exit(1);
});
