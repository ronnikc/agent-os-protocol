#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 59 / Sprint 59.0.3 (`V9-17`, `E59-04`) Verification Suite:
 * 1. Pure deterministic 4-protocol offline replay invariants (`scripted_offline_fixture`, `$0`,
 *    `busMessagesNeverCountAsVotes: true`, distinct-principal vote math & send-cap invariants).
 * 2. Static strict-CSP audit across standalone `/proof-pack/swarm-protocol-replay.{html,css,js}`,
 *    Desktop `SwarmProtocolComparisonPanel.tsx`, and Hosted `hosted-process-flow.js` (`connect-src 'none'`,
 *    `0` inline scripts, `0` inline `style=` attributes, `0` inline handlers, `0` external CDNs).
 * 3. Real Headless Chrome CDP on standalone `/proof-pack/swarm-protocol-replay.html` @ `1440×900` & `390×844`:
 *    - Exercises all 4 protocol tabs (`hierarchical`, `peer_to_peer`, `adversarial_debate`, `self_organizing`),
 *    - Verifies native SVG flow, `<progress>` bars, explicit dissent/guards, responsive comparison table,
 *    - `0` outbound network calls after load, `0` inline `style=` in DOM, `0px` overflow, `0` CSP/console errors.
 * 4. Real Headless Chrome CDP on Desktop Workbench (`/workbench/?view=flow` + real `handleDesktopPhase59SwarmProtocolRoutes`)
 *    @ `1440×900` & `390×844`: offline 4-protocol picker + live `/api/workbench/phase59/status` & `/compare`,
 *    `0` inline styles in panel, `0px` overflow, `0` CSP/console errors.
 * 5. Real Headless Chrome CDP on Hosted Panel (`startLobbyServer` + `SqliteLobbyStore`) @ `1440×900` & `390×844`:
 *    - Guest: `0` console/401/403 errors + interactive 4-protocol offline comparison,
 *    - Manager: live `/swarm-protocols/status` + `/swarm-protocols/compare`, `0` inline styles, `0px` overflow, `0` CSP/console errors.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import WebSocket from 'ws';
import { runThreeProtocolComparison, generatePrincipalKeyPair, parseSwarmProtocolYaml, buildCanonicalProtocolYaml, type LobbySession } from '@agent-os-protocol/protocol-core';
import { SqliteLobbyStore, startLobbyServer } from '../../packages/lobby-server/src/index.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import {
  buildSwarmProtocolReplayDataset,
  verifySwarmProtocolReplayInvariants,
} from '../../apps/workbench-ui/src/lib/swarm-protocol-replay.js';
import { OperatorAuthority } from './panel-routes/operator-auth.js';
import {
  DesktopPhase59SwarmProtocolRuntime,
  handleDesktopPhase59SwarmProtocolRoutes,
} from './panel-routes/phase59-swarm-protocols-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const DIST_WB_DIR = join(REPO_ROOT, 'dist', 'workbench-ui');
const WEBSITE_DIR = join(REPO_ROOT, 'apps', 'website');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err instanceof Error ? err.stack || err.message : String(err)}`);
    failed++;
  }
}

function killProcTree(proc: ChildProcess): void {
  try {
    if (process.platform === 'win32' && proc.pid) {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else if (proc.pid) {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        proc.kill('SIGKILL');
      }
    }
  } catch {
    // ignore
  }
}

function findChromeBinary(): string | null {
  const envBin = process.env.AGENT_OS_CHROME_BIN || process.env.CHROME_PATH || process.env.CHROMIUM_PATH;
  const candidates = [
    envBin,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter((x): x is string => Boolean(x));
  return candidates.find((p) => existsSync(p)) ?? null;
}

class SimpleCdpClient {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];
  readonly cspViolations: string[] = [];
  readonly networkRequests: Array<{ url: string; type: string }> = [];

  constructor(private readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else entry.resolve(msg.result);
          }
          return;
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          this.pageErrors.push(msg.params?.exceptionDetails?.text || 'Uncaught exception');
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          const txt = (msg.params?.args || []).map((a: any) => a.value ?? a.description ?? '').join(' ');
          if (/Content Security Policy|CSP/i.test(txt)) this.cspViolations.push(txt);
          this.consoleErrors.push(txt);
        } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
          const txt = String(msg.params?.entry?.text || '');
          if (/Content Security Policy|CSP/i.test(txt)) this.cspViolations.push(txt);
          this.consoleErrors.push(txt);
        } else if (msg.method === 'Network.requestWillBeSent') {
          const url = String(msg.params?.request?.url || '');
          const type = String(msg.params?.type || '');
          if (url && !url.startsWith('data:')) {
            this.networkRequests.push({ url, type });
          }
        }
      } catch {
        // ignore
      }
    });
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolveFn, rejectFn) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rejectFn(new Error(`CDP ${method} timed out`));
        }
      }, 15_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolveFn(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          rejectFn(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval exception');
    }
    return res?.result?.value as T;
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width <= 500,
    });
    await new Promise((r) => setTimeout(r, 80));
  }

  async waitForSelector(selector: string, timeoutMs = 10_000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = await this.eval<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
      if (found) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timed out waiting for selector ${selector}`);
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function launchHeadlessChrome(userDataDir: string): Promise<{ proc: ChildProcess; cdp: SimpleCdpClient }> {
  const bin = findChromeBinary();
  if (!bin) throw new Error('Headless Chrome/Chromium/Edge binary not found');
  const debugPort = 9450 + Math.floor(Math.random() * 350);
  let stderrBuf = '';
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.DBUS_SESSION_BUS_ADDRESS;

  const proc = spawn(
    bin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-background-networking',
      '--disable-extensions',
      '--disable-sync',
      '--metrics-recording-only',
      '--mute-audio',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: process.platform !== 'win32',
      env: childEnv,
    },
  );
  proc.stderr?.on('data', (chunk) => {
    stderrBuf += String(chunk);
  });

  const base = `http://127.0.0.1:${debugPort}`;
  let wsUrl = '';
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && !wsUrl) {
    if (proc.exitCode !== null) break;
    try {
      const listRes = await fetch(`${base}/json/list`);
      if (listRes.ok) {
        const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (pageTarget?.webSocketDebuggerUrl) {
          wsUrl = pageTarget.webSocketDebuggerUrl;
          break;
        }
        const createRes = await fetch(`${base}/json/new?about:blank`, { method: 'PUT' });
        if (createRes.ok) {
          const created = (await createRes.json()) as { webSocketDebuggerUrl?: string };
          if (created.webSocketDebuggerUrl) {
            wsUrl = created.webSocketDebuggerUrl;
            break;
          }
        }
      }
    } catch {
      // retry until CDP port binds
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!wsUrl) {
    killProcTree(proc);
    throw new Error(
      `Failed to connect to Chrome CDP on port ${debugPort} (exitCode=${String(proc.exitCode)}). stderr: ${stderrBuf.slice(-800)}`,
    );
  }

  const ws = new WebSocket(wsUrl);
  await new Promise<void>((res, rej) => {
    ws.once('open', () => res());
    ws.once('error', (err) => rej(err));
  });
  const cdp = new SimpleCdpClient(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  await cdp.send('Log.enable');
  return { proc, cdp };
}

async function main(): Promise<void> {
  console.log('=== Phase 59 / Sprint 59.0.3 — Protocol Picker, 3-Protocol Comparison UI & Chrome CDP ===');

  // 1. Pure replay invariants
  await check('1. Deterministic 4-protocol offline replay invariants (scripted_offline_fixture, $0, distinct votes)', () => {
    const dataset = buildSwarmProtocolReplayDataset();
    const res = verifySwarmProtocolReplayInvariants(dataset);
    assert.equal(res.ok, true);
    assert.equal(res.protocolCount, 4);
    assert.deepEqual(res.threeComparisonProtocols, ['hierarchical', 'peer_to_peer', 'adversarial_debate']);
    assert.equal(dataset.busMessagesNeverCountAsVotes, true);
    assert.equal(dataset.costUsd, 0);
    const storeDir = mkdtempSync(join(tmpdir(), 'p59-parity-'));
    try {
      const actual = runThreeProtocolComparison({ storeDir });
      assert.equal(dataset.identicalInputsDigest, actual.identicalInputsDigest);
      assert.equal(dataset.question, actual.question);
      assert.equal(dataset.evidenceRevision, actual.evidenceRevision);
      for (const row of actual.results) {
        const shown = dataset.scenarios.find(s => s.protocol === row.protocol)!;
        assert.equal(shown.refusalCount, row.refusalCount, row.protocol);
        assert.equal(shown.messageCount, row.messageCount);
        assert.equal(shown.validDistinctVotes, row.validDistinctVotes);
        assert.equal(shown.quorumRequired, row.quorumRequired);
        assert.equal(shown.winnerOptionId, row.winnerOptionId);
        assert.equal(shown.dissent.length, row.dissentCount);
        assert.equal(shown.outcome, row.outcome);
      }
    } finally { rmSync(storeDir, { recursive: true, force: true }); }
  });

  // 2. Static strict-CSP audit
  await check('2. Static strict-CSP audit (connect-src none, 0 inline scripts/styles/handlers, 0 external CDNs)', () => {
    const html = readFileSync(join(WEBSITE_DIR, 'proof-pack', 'swarm-protocol-replay.html'), 'utf8');
    const js = readFileSync(join(WEBSITE_DIR, 'proof-pack', 'swarm-protocol-replay.js'), 'utf8');
    const css = readFileSync(join(WEBSITE_DIR, 'proof-pack', 'swarm-protocol-replay.css'), 'utf8');
    const deskTsx = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'views', 'SwarmProtocolComparisonPanel.tsx'), 'utf8');
    const hostedJs = readFileSync(join(REPO_ROOT, 'apps', 'lobby-web', 'panel', 'hosted-process-flow.js'), 'utf8');

    assert.match(html, /connect-src 'none'/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
    assert.doesNotMatch(html, /\sstyle=/i);
    assert.doesNotMatch(html, /\son(?:click|load|change|input|keydown)=/i);
    assert.doesNotMatch(js, /\binnerHTML\b|\bouterHTML\b|\beval\(/);
    assert.doesNotMatch(js, /\.style\./);
    assert.doesNotMatch(css, /https?:\/\//i);
    assert.doesNotMatch(deskTsx, /\bstyle=\{\{/);
    assert.doesNotMatch(deskTsx, /https?:\/\/cdn/i);
    assert.match(hostedJs, /renderHostedSwarmProtocolsSection/);
    assert.doesNotMatch(hostedJs.slice(hostedJs.indexOf('renderHostedSwarmProtocolsSection')), /\sstyle=/i);
  });

  assert.ok(existsSync(join(DIST_WB_DIR, 'index.html')), 'dist/workbench-ui/index.html must exist (run npm run build-workbench-ui)');

  const root = mkdtempSync(join(tmpdir(), 'aos-p59-cdp-'));
  const siteServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const target = resolve(WEBSITE_DIR, rel);
    if (!target.startsWith(WEBSITE_DIR) || !existsSync(target)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[extname(target)] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(readFileSync(target));
  });
  await new Promise<void>((r) => siteServer.listen(0, '127.0.0.1', () => r()));
  const siteBase = `http://127.0.0.1:${(siteServer.address() as { port: number }).port}`;

  // Desktop Workbench server with real Phase 59 routes
  const operator = new OperatorAuthority();
  const { code: pairCode } = operator.issuePairingCode();
  const opSecret = operator.pairWithCode(pairCode)!;
  const deskRuntime = new DesktopPhase59SwarmProtocolRuntime({
    userDataDir: join(root, 'desk-ud'),
    repoRoot: join(root, 'desk-repo'),
    activeWorkspaceDir: join(root, 'desk-ws'),
    storeDirOverride: join(root, 'desk-p59-state'),
  });

  const deskServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    const parseBody = async (r: IncomingMessage): Promise<Record<string, unknown>> => {
      const chunks: Buffer[] = [];
      for await (const c of r) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks).toString('utf8');
      return raw.trim() ? JSON.parse(raw) : {};
    };
    const sendJson = (resp: ServerResponse, data: unknown, status = 200) => {
      resp.statusCode = status;
      resp.setHeader('Content-Type', 'application/json');
      resp.end(JSON.stringify(data));
    };
    const ctx: PanelRouteContext = {
      req,
      res,
      url,
      path,
      method,
      parseBody,
      sendJson,
      isAllowedLocalMutation: () => true,
      matchRoute: () => null,
      broadcastWs: () => undefined,
    };

    if (
      await handleDesktopPhase59SwarmProtocolRoutes(ctx, deskRuntime, {
        userDataDir: join(root, 'desk-ud'),
        repoRoot: join(root, 'desk-repo'),
        getActiveWorkspaceDir: () => join(root, 'desk-ws'),
        operator,
      })
    ) {
      return;
    }

    if (path === '/api/workbench/process-flow') {
      return sendJson(res, {
        ok: true,
        schemaVersion: 'agent-os/process-flow/v1',
        surface: 'desktop',
        scopeId: 'desktop-default',
        observedAt: new Date().toISOString(),
        revision: 1,
        stale: false,
        counts: { waitingForUser: 0, doneToReview: 0, working: 0, pendingItems: 0 },
        nodes: [],
        edges: [],
        clusters: [],
        spend: { mode: 'browse_only', spentUsd: 0, reservedUsd: 0, ceilingUsd: 0 },
        quotas: [],
      });
    }
    if (path === '/api/workbench/process-flow/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ seq: 1, scopeId: 'desktop-default' })}\n\n`);
      return;
    }
    if (path === '/api/workbench/capabilities') {
      return sendJson(res, { ok: true, surface: 'local', capabilities: { worktrees: true, pty: true } });
    }
    if (path === '/api/workbench/preferences') {
      return sendJson(res, { ok: true, preferences: { activeModelMode: 'local_only', theme: 'dark' } });
    }
    if (path === '/api/workbench/threads') {
      return sendJson(res, { ok: true, threads: [] });
    }
    if (path === '/api/workbench/projects') {
      return sendJson(res, { ok: true, projects: [] });
    }
    if (path === '/api/desktop/workspaces') {
      return sendJson(res, { ok: true, activeWorkspaceDir: join(root, 'desk-ws'), workspaces: [{ path: join(root, 'desk-ws'), name: 'desk-ws' }] });
    }
    if (path === '/api/desktop/device-models') {
      return sendJson(res, { ok: true, providers: [], localModels: [], activeModelMode: 'local_only' });
    }
    if (path === '/api/models/hardware-probe') {
      return sendJson(res, {
        ok: true,
        detectedHardware: { platform: process.platform, arch: process.arch, cpuModel: 'Test CPU', cpuCores: 8, totalRamGb: 32, unifiedMemory: false, sharedMemoryCountedOnce: true, usableMemoryGb: 24, gpuHint: 'none' },
        shipsWithModel: false,
        silentCloudFallback: false,
        selection: { mode: 'sample', modelId: '', backend: 'ollama', dataLeavesDevice: false, egressDestination: null },
      });
    }
    if (path.startsWith('/api/')) {
      return sendJson(res, { ok: true, items: [], agents: [], runs: [], providers: [], blueprints: [], status: 'ready' });
    }

    const stripped = path.startsWith('/workbench/') ? path.slice('/workbench/'.length) : path.replace(/^\/+/, '');
    const rel = !stripped || stripped === 'workbench' ? 'index.html' : stripped;
    let target = resolve(DIST_WB_DIR, rel);
    if (!target.startsWith(DIST_WB_DIR) || !existsSync(target)) {
      target = join(DIST_WB_DIR, 'index.html');
    }
    res.writeHead(200, {
      'Content-Type': MIME[extname(target)] ?? 'application/octet-stream',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; script-src-attr 'none'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(readFileSync(target));
  });
  await new Promise<void>((r) => deskServer.listen(0, '127.0.0.1', () => r()));
  const deskBase = `http://127.0.0.1:${(deskServer.address() as { port: number }).port}`;

  // Hosted Lobby server (SQLite WAL v3)
  const dbPath = join(root, 'hosted-p59.sqlite');
  const lobbyId = 'lobby-p59-cdp';
  const ownerDid = 'did:ccd:owner-p59-cdp';
  const hostedStore = new SqliteLobbyStore(dbPath);
  const nowIso = new Date().toISOString();
  const lobbyRec: LobbySession = {
    lobby_id: lobbyId,
    org_id: 'org-p59-cdp',
    name: 'Phase 59 CDP Lobby',
    visibility: 'public',
    join_policy: 'allowlisted',
    created_by: ownerDid,
    created_at: nowIso,
    updated_at: nowIso,
    status: 'active',
    message_seq: 0,
    connected_agent_ids: [],
    allowlist: [ownerDid],
  };
  await hostedStore.createLobby(lobbyRec);
  await hostedStore.addMember({
    id: 'mem-owner-p59-cdp',
    lobby_id: lobbyId,
    identity_ref: ownerDid,
    role: 'owner',
    status: 'active',
    invited_by_identity_ref: ownerDid,
  });
  const ownerToken = issueSessionToken(ownerDid, lobbyId);
  const hostedSrv = await startLobbyServer({ port: 0, store: hostedStore, autoDefaultLobby: false });
  const hostedBase = `http://127.0.0.1:${hostedSrv.port}`;
  const seedFlow = async (base: string, headers: Record<string, string>) => {
    const spec = parseSwarmProtocolYaml(buildCanonicalProtocolYaml('peer_to_peer'));
    const trustedPublicKeysByPrincipal = Object.fromEntries(spec.roster.map(({ principalId }) =>
      [principalId, generatePrincipalKeyPair(principalId).publicKeyPem]));
    for (const [route, body, expected] of [
      ['/runs', { runId: 'flow-check', spec, trustedPublicKeysByPrincipal }, 201],
      ['/runs/flow-check/send', { messageId: 'sample', senderAgentId: 'peer-sre', channelId: 'board-evidence',
        content: 'private fixture content', roundNumber: 1 }, 200],
    ] as const) {
      const res = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body) });
      assert.equal(res.status, expected, await res.text());
    }
    const status = await fetch(base + '/status', { headers });
    const raw = await status.text();
    assert.equal(status.status, 200);
    assert.ok(!raw.includes('private fixture content'));
    assert.equal(JSON.parse(raw).runs[0].busSnapshot.messageCount, 1);
  };

  let chromeProc: ChildProcess | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    const launched = await launchHeadlessChrome(join(root, 'chrome-profile'));
    chromeProc = launched.proc;
    cdp = launched.cdp;

    // 3. Offline standalone `/proof-pack/swarm-protocol-replay.html`
    await check('3. Chrome CDP Offline /proof-pack/swarm-protocol-replay.html (1440x900 & 390x844): 4 tabs, 0 overflow, 0 CSP/console errors, 0 inline styles, 0 outbound calls', async () => {
      cdp!.consoleErrors.length = 0;
      cdp!.pageErrors.length = 0;
      cdp!.cspViolations.length = 0;
      cdp!.networkRequests.length = 0;

      await cdp!.setViewport(1440, 900);
      await cdp!.send('Page.navigate', { url: `${siteBase}/proof-pack/swarm-protocol-replay.html` });
      await cdp!.waitForSelector('[data-testid="spr-comparison-table"]');

      const initialReqs = cdp!.networkRequests.length;
      for (const proto of ['hierarchical', 'peer_to_peer', 'adversarial_debate', 'self_organizing']) {
        await cdp!.eval(`document.querySelector('[data-testid="spr-tab-${proto}"]').click()`);
        const sel = await cdp!.eval<string>(`document.querySelector('[data-testid="spr-tab-${proto}"]').getAttribute('aria-selected')`);
        assert.equal(sel, 'true');
        const title = await cdp!.eval<string>(`document.querySelector('[data-testid="spr-active-title"]').textContent`);
        assert.ok(title.length > 5);
      }

      const focused = await cdp!.eval<string>(`(() => {
        const tab = document.querySelector('[data-testid="spr-tablist"] [aria-selected="true"]');
        tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
        return document.activeElement?.getAttribute('data-testid');
      })()`);
      assert.equal(focused, 'spr-tab-hierarchical');
      const counts = await cdp!.eval<string[]>(`Array.from(document.querySelectorAll('[data-testid="spr-comparison-table"] tbody tr'), row => row.children[5].textContent)`);
      assert.deepEqual(counts, ['5 (0 blocked)', '7 (1 blocked)', '5 (0 blocked)']);
      assert.equal(cdp!.networkRequests.length, initialReqs, 'Offline replay interactions must emit 0 network calls');
      const externalReqs = cdp!.networkRequests.filter((r) => !r.url.startsWith(siteBase) && !r.url.startsWith('data:'));
      assert.equal(externalReqs.length, 0, `Unexpected external requests: ${JSON.stringify(externalReqs)}`);

      const inlineStyles = await cdp!.eval<number>(`document.querySelectorAll('[style]').length`);
      assert.equal(inlineStyles, 0, 'Offline replay DOM must have 0 inline style= attributes');

      for (const [w, h] of [[1440, 900], [390, 844]] as const) {
        await cdp!.setViewport(w, h);
        const ov = await cdp!.eval<{ sw: number; cw: number }>(`({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })`);
        assert.ok(ov.sw <= ov.cw + 1, `Offline replay overflow at ${w}x${h}: ${ov.sw} > ${ov.cw}`);
      }
      assert.equal(cdp!.cspViolations.length, 0, cdp!.cspViolations.join('; '));
      assert.equal(cdp!.consoleErrors.length, 0, cdp!.consoleErrors.join('; '));
      assert.equal(cdp!.pageErrors.length, 0, cdp!.pageErrors.join('; '));
    });

    // 4. Desktop Workbench Chrome CDP
    await check('4. Chrome CDP Desktop Workbench (?view=flow, 1440x900 & 390x844): 4-protocol picker + live /phase59/compare, 0 overflow, 0 CSP/console errors', async () => {
      cdp!.consoleErrors.length = 0;
      cdp!.pageErrors.length = 0;
      cdp!.cspViolations.length = 0;

      await cdp!.setViewport(1440, 900);
      await cdp!.send('Page.navigate', { url: `${deskBase}/workbench/?view=flow` });
      await new Promise((r) => setTimeout(r, 300));
      await cdp!.eval(`localStorage.setItem('agent-os:operator-session:v1', ${JSON.stringify(opSecret)})`);
      await cdp!.send('Page.navigate', { url: `${deskBase}/workbench/?view=flow` });
      await cdp!.waitForSelector('[data-testid="p59-protocol-panel"]');

      // Switch across all 4 protocol tabs
      for (const proto of ['hierarchical', 'peer_to_peer', 'self_organizing', 'adversarial_debate']) {
        await cdp!.eval(`document.querySelector('[data-testid="p59-tab-${proto}"]').click()`);
        const sel = await cdp!.eval<string>(`document.querySelector('[data-testid="p59-tab-${proto}"]').getAttribute('aria-selected')`);
        assert.equal(sel, 'true');
      }

      const desktopFocus = await cdp!.eval<string>(`(() => {
        document.querySelector('[data-testid="p59-tab-adversarial_debate"]').dispatchEvent(
          new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        return document.activeElement?.getAttribute('data-testid');
      })()`);
      assert.equal(desktopFocus, 'p59-tab-self_organizing');
      await seedFlow(deskBase + '/api/workbench/phase59', { Origin: deskBase, 'X-Agent-OS-Operator-Session': opSecret });
      // Switch to Live Server Engine and execute real server-side /api/workbench/phase59/compare
      await cdp!.eval(`document.querySelector('[data-testid="p59-view-live"]').click()`);
      await cdp!.waitForSelector('[data-testid="p59-load-live-btn"]');
      await cdp!.eval(`document.querySelector('[data-testid="p59-load-live-btn"]').click()`);
      await cdp!.waitForSelector('[data-testid="p59-live-snapshot"]');
      await cdp!.eval(`document.querySelector('[data-testid="p59-run-live-compare-btn"]').click()`);
      await cdp!.waitForSelector('[data-testid="p59-live-comparison-results"]');
      const flow = await cdp!.eval<string>(`document.querySelector('[data-testid="p59-run-flow"]')?.textContent || ''`);
      assert.match(flow, /peer-sre.*board-evidence/);
      const modeTxt = await cdp!.eval<string>(`document.querySelector('[data-testid="p59-live-compare-mode"]').textContent`);
      assert.equal(modeTxt.trim(), 'scripted_offline_fixture');

      const inlineInPanel = await cdp!.eval<number>(`document.querySelector('[data-testid="p59-protocol-panel"]').querySelectorAll('[style]').length`);
      assert.equal(inlineInPanel, 0, 'Desktop Phase 59 panel must have 0 inline style= attributes');

      for (const [w, h] of [[1440, 900], [390, 844]] as const) {
        await cdp!.setViewport(w, h);
        const ov = await cdp!.eval<{ sw: number; cw: number }>(`({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })`);
        assert.ok(ov.sw <= ov.cw + 1, `Desktop Workbench overflow at ${w}x${h}: ${ov.sw} > ${ov.cw}`);
      }
      assert.equal(cdp!.cspViolations.length, 0, cdp!.cspViolations.join('; '));
      assert.equal(cdp!.consoleErrors.length, 0, cdp!.consoleErrors.join('; '));
      assert.equal(cdp!.pageErrors.length, 0, cdp!.pageErrors.join('; '));
    });

    // 5. Hosted Panel Chrome CDP (Guest 0-console-error + Manager live compare)
    await check('5. Chrome CDP Hosted Panel (1440x900 & 390x844): Guest 0-error + Manager live /swarm-protocols/compare', async () => {
      // 5a. Unauthenticated Guest visit -> 0 console/401/403 errors and 0 unauthorized /swarm-protocols/ fetches
      cdp!.consoleErrors.length = 0;
      cdp!.pageErrors.length = 0;
      cdp!.cspViolations.length = 0;
      cdp!.networkRequests.length = 0;

      await cdp!.setViewport(1440, 900);
      await cdp!.send('Page.navigate', { url: `${hostedBase}/panel/` });
      await new Promise((r) => setTimeout(r, 350));
      await cdp!.eval(`localStorage.removeItem('agentos.hosted.session')`);
      await cdp!.send('Page.navigate', { url: `${hostedBase}/panel/?lobby=${encodeURIComponent(lobbyId)}` });
      await cdp!.waitForSelector('main');
      await new Promise((r) => setTimeout(r, 400));
      const guestProtoReqs = cdp!.networkRequests.filter((r) => r.url.includes('/swarm-protocols/'));
      assert.equal(guestProtoReqs.length, 0, 'Unauthenticated guest must emit 0 /swarm-protocols/ requests');
      assert.equal(cdp!.consoleErrors.length, 0, `Guest console errors: ${cdp!.consoleErrors.join('; ')}`);
      assert.equal(cdp!.cspViolations.length, 0, cdp!.cspViolations.join('; '));

      // 5b. Authenticated Manager -> Process Flow -> 4-protocol picker + live /swarm-protocols/compare
      cdp!.consoleErrors.length = 0;
      cdp!.pageErrors.length = 0;
      cdp!.cspViolations.length = 0;
      await cdp!.eval(`localStorage.setItem('agentos.hosted.session', JSON.stringify({
        lobbyId: ${JSON.stringify(lobbyId)},
        token: ${JSON.stringify(ownerToken)},
        identityRef: ${JSON.stringify(ownerDid)},
        name: 'Owner'
      }))`);
      await cdp!.send('Page.navigate', { url: `${hostedBase}/panel/threads?lobby=${encodeURIComponent(lobbyId)}` });
      await cdp!.waitForSelector('[data-testid="hosted-threads-mode-flow"]');
      await cdp!.eval(`document.querySelector('[data-testid="hosted-threads-mode-flow"]').click()`);
      await cdp!.waitForSelector('[data-testid="hosted-p59-panel"]');

      // Switch protocol tabs in offline compare mode
      await cdp!.eval(`document.querySelector('[data-testid="hosted-p59-tab-peer_to_peer"]').click()`);
      const protoTitle = await cdp!.eval<string>(`document.querySelector('[data-testid="hosted-p59-active-title"]').textContent`);
      assert.match(protoTitle, /Peer-to-Peer/i);

      await cdp!.eval(`document.querySelector('[data-testid="hosted-p59-tab-peer_to_peer"]').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))`);
      assert.equal(await cdp!.eval<string>(`document.querySelector('[data-testid="hosted-p59-tab-hierarchical"]').getAttribute('aria-selected')`), 'true');
      const hostedCounts = await cdp!.eval<string[]>(`Array.from(document.querySelectorAll('[data-testid="hosted-p59-table"] tbody tr'), row => row.children[5].textContent)`);
      assert.deepEqual(hostedCounts, ['5 (0 blocked)', '7 (1 blocked)', '5 (0 blocked)']);
      await seedFlow(hostedBase + '/api/v1/agent-lobby/lobbies/' + encodeURIComponent(lobbyId) + '/swarm-protocols',
        { Authorization: 'Bearer ' + ownerToken });
      // Switch to live protocols -> inspect live -> run server-side 3-protocol comparison
      await cdp!.eval(`document.querySelector('[data-testid="hosted-p59-mode-live"]').click()`);
      await cdp!.waitForSelector('[data-testid="hosted-p59-load-live"]');
      await cdp!.eval(`document.querySelector('[data-testid="hosted-p59-load-live"]').click()`);
      await cdp!.waitForSelector('[data-testid="hosted-p59-run-compare"]');
      await cdp!.eval(`document.querySelector('[data-testid="hosted-p59-run-compare"]').click()`);
      const cmpDeadline = Date.now() + 8_000;
      let cmpState = '';
      while (Date.now() < cmpDeadline) {
        cmpState = (await cdp!.eval<string>(`document.querySelector('[data-testid="hosted-p59-live-compare-state"]')?.textContent || ''`)).trim();
        if (cmpState === 'scripted_offline_fixture') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(await cdp!.eval<number>(`document.querySelectorAll('[data-testid="hosted-p59-results"] article').length`), 3);
      const flow = await cdp!.eval<string>(`document.querySelector('[data-testid="hosted-p59-run-flow"]')?.textContent || ''`);
      assert.match(flow, /peer-sre.*board-evidence/);
      assert.equal(cmpState, 'scripted_offline_fixture');

      const hostedInline = await cdp!.eval<number>(`document.querySelector('[data-testid="hosted-p59-panel"]').querySelectorAll('[style]').length`);
      assert.equal(hostedInline, 0, 'Hosted Phase 59 panel must have 0 inline style= attributes');

      for (const [w, h] of [[1440, 900], [390, 844]] as const) {
        await cdp!.setViewport(w, h);
        const ov = await cdp!.eval<{ sw: number; cw: number }>(`({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })`);
        assert.ok(ov.sw <= ov.cw + 1, `Hosted panel overflow at ${w}x${h}: ${ov.sw} > ${ov.cw}`);
      }
      assert.equal(cdp!.cspViolations.length, 0, cdp!.cspViolations.join('; '));
      assert.equal(cdp!.consoleErrors.length, 0, cdp!.consoleErrors.join('; '));
      assert.equal(cdp!.pageErrors.length, 0, cdp!.pageErrors.join('; '));
    });
  } finally {
    if (cdp) cdp.close();
    if (chromeProc) killProcTree(chromeProc);
    await new Promise<void>((r) => siteServer.close(() => r()));
    await new Promise<void>((r) => deskServer.close(() => r()));
    await hostedSrv.close();
    hostedStore.close();
    rmSync(root, { recursive: true, force: true });
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
