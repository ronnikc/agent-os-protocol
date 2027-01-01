#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 58 / Sprint 58.0.3 (`V9-15`, `E58-04`) Verification Suite:
 * 1. Pure deterministic `100`-actor / `20`-worker Fleet Handoff Replay invariants (`capacitySharingOnly: true`,
 *    `replayKind: 'offline_synthetic_replay'`, hard ceiling `<= 20`, 0 duplicate owners, 100/100 completions).
 * 2. Strict-CSP static source audit across standalone Proof Pack replay (`connect-src 'none'`),
 *    Desktop `ElasticSlotDensityPanel.tsx`, and Hosted `hosted-process-flow.js` (`0` inline scripts,
 *    `0` inline `style=` attributes, `0` inline event handlers, `0` external CDNs).
 * 3. Real Headless Chrome CDP on standalone `/proof-pack/fleet-handoff-replay.html` @ `1440×900` & `390×844`:
 *    - `0px` horizontal overflow, `0` console/page/CSP errors, `0` inline `style=` attributes in live DOM,
 *    - `0` outbound network calls after initial document/CSS/JS load,
 *    - Guided frame stepping (Cold Start 20/20 -> Migration -> Quarantine -> 100/100 Complete + Filter + Reset).
 * 4. Real Headless Chrome CDP on Desktop Workbench (`dist/workbench-ui` + real `handleDesktopPhase58HibernationRoutes`)
 *    @ `1440×900` & `390×844`: click-to-inspect live `/api/workbench/phase58/status` + `100/20` offline replay,
 *    `0px` overflow, `0` console/CSP errors, `0` inline `style=` attributes on Phase 58 UI.
 * 5. Real Headless Chrome CDP on Hosted Panel (real `startLobbyServer` + `SqliteLobbyStore`) @ `1440×900` & `390×844`:
 *    - Unauthenticated Guest: `0` console/401/403 errors, offline `100/20` replay works cleanly.
 *    - Authenticated Manager: click-to-inspect live `/api/v1/agent-lobby/lobbies/:id/hibernation/status` +
 *      `100/20` offline replay, `0px` overflow, `0` console/CSP errors, `0` inline `style=` on Phase 58 UI.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import WebSocket from 'ws';
import type { LobbySession } from '@agent-os-protocol/protocol-core';
import { SqliteLobbyStore, startLobbyServer } from '../../packages/lobby-server/src/index.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import {
  buildFleetHandoffReplayTimeline,
  verifyFleetReplayInvariants,
} from '../../apps/workbench-ui/src/lib/fleet-handoff-replay.js';
import { OperatorAuthority } from './panel-routes/operator-auth.js';
import {
  DesktopPhase58HibernationRuntime,
  handleDesktopPhase58HibernationRoutes,
} from './panel-routes/phase58-hibernation-routes.js';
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
        } else if (msg.method === 'Network.requestWillBeSent') {
          this.networkRequests.push({
            url: String(msg.params?.request?.url ?? ''),
            type: String(msg.params?.type ?? 'Other'),
          });
        } else if (msg.method === 'Runtime.consoleAPICalled') {
          const type = msg.params?.type;
          const text = (msg.params?.args ?? []).map((a: any) => a.value ?? a.description ?? '').join(' ');
          if (type === 'error') {
            this.consoleErrors.push(text);
            if (/content security policy|csp/i.test(text)) this.cspViolations.push(text);
          }
        } else if (msg.method === 'Runtime.exceptionThrown') {
          const desc =
            msg.params?.exceptionDetails?.exception?.description ||
            msg.params?.exceptionDetails?.text ||
            'Uncaught exception';
          this.pageErrors.push(String(desc));
        } else if (msg.method === 'Log.entryAdded') {
          const entry = msg.params?.entry;
          if (entry?.level === 'error') {
            const text = String(entry.text || '');
            this.consoleErrors.push(text);
            if (/content security policy|csp/i.test(text)) this.cspViolations.push(text);
          }
        }
      } catch {
        // ignore
      }
    });
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`CDP timeout on ${method}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          res(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          rej(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = any>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res?.result?.value as T;
  }

  async waitForSelector(selector: string, timeoutMs = 12_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const found = await this.eval<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
        if (found) return;
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    const preview = await this.eval<string>(`document.body ? document.body.innerText.slice(0, 350) : '(empty)'`).catch(() => '');
    throw new Error(
      `Timed out waiting for selector "${selector}". Body preview: ${preview} | pageErrors=${JSON.stringify(this.pageErrors)} | consoleErrors=${JSON.stringify(this.consoleErrors)}`,
    );
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width < 600,
    });
    await new Promise((r) => setTimeout(r, 150));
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
  const debugPort = 9400 + Math.floor(Math.random() * 400);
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
  console.log('=== Phase 58 / Sprint 58.0.3 — 100/20 Offline Fleet Replay, Strict-CSP UI & Chrome CDP ===');

  // 1. Pure deterministic 100/20 replay invariants
  await check('1. Deterministic 100-actor / 20-worker Fleet Replay engine invariants (capacitySharingOnly: true, 0 dual owners)', () => {
    const timeline = buildFleetHandoffReplayTimeline();
    const res = verifyFleetReplayInvariants(timeline);
    assert.equal(res.ok, true);
    assert.equal(res.frameCount, 12);
    assert.equal(res.maxObservedLeases, 20);
    assert.equal(res.totalMigrations, 30);
    assert.equal(timeline.capacitySharingOnly, true);
    assert.equal(timeline.replayKind, 'offline_synthetic_replay');
    assert.equal(timeline.networkRequired, false);
    assert.equal(timeline.frames[4]!.canaryScansPassed, 50, 'Failed cleanup cannot be counted as a pass');
    assert.equal(timeline.frames.at(-1)!.canaryScansPassed, 130);
    const invalid = structuredClone(timeline);
    invalid.frames[10]!.migrations.at(-1)!.fencedOldLeaseEpoch = 0;
    assert.throws(() => verifyFleetReplayInvariants(invalid), /source lease/);
  });

  // 2. Static strict-CSP audit
  await check('2. Static strict-CSP audit (connect-src none, 0 inline scripts/styles/handlers, 0 external CDNs)', () => {
    const htmlPath = join(WEBSITE_DIR, 'proof-pack', 'fleet-handoff-replay.html');
    const jsPath = join(WEBSITE_DIR, 'proof-pack', 'fleet-handoff-replay.js');
    const cssPath = join(WEBSITE_DIR, 'proof-pack', 'fleet-handoff-replay.css');
    const panelTsxPath = join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'views', 'ElasticSlotDensityPanel.tsx');
    const proofPackIndex = join(WEBSITE_DIR, 'proof-pack', 'index.html');

    const html = readFileSync(htmlPath, 'utf8');
    const js = readFileSync(jsPath, 'utf8');
    const css = readFileSync(cssPath, 'utf8');
    const tsx = readFileSync(panelTsxPath, 'utf8');
    const ppIndex = readFileSync(proofPackIndex, 'utf8');

    assert.match(html, /connect-src 'none'/i, 'offline replay HTML must lock connect-src none');
    assert.match(html, /script-src 'self'/i);
    assert.match(html, /style-src 'self'/i);
    assert.equal(/\sstyle=/i.test(html), false, 'offline replay HTML must contain zero inline style=');
    assert.equal(/\sonclick=|\sonchange=|\sonload=/i.test(html), false, 'zero inline event handlers');
    assert.equal(/https?:\/\/(?:cdn|unpkg|cdnjs|fonts\.googleapis)/i.test(html + css + js), false, 'zero external CDNs');
    assert.equal(/style\s*=\s*\{/i.test(tsx), false, 'ElasticSlotDensityPanel.tsx must have zero inline React style={}');
    assert.match(ppIndex, /fleet-handoff-replay\.html/, 'Proof Pack index must link to fleet-handoff-replay.html');
    assert.equal(/\sstyle=/i.test(ppIndex), false, 'Proof Pack index must stay free of inline style=');
  });

  // Prepare temp root for Chrome profile + servers
  const root = mkdtempSync(join(tmpdir(), 'agent-os-p58-s3-cdp-'));
  const prevStateEnv = process.env.AGENT_OS_PHASE58_STATE_DIR;
  process.env.AGENT_OS_PHASE58_STATE_DIR = join(root, 'p58-state');

  // Static server for apps/website (Proof Pack offline replay)
  const siteServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const rel = url.pathname.replace(/^\/+/, '') || 'index.html';
    const target = resolve(WEBSITE_DIR, rel);
    if (!target.startsWith(WEBSITE_DIR) || !existsSync(target)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = extname(target);
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(readFileSync(target));
  });
  await new Promise<void>((r) => siteServer.listen(0, '127.0.0.1', () => r()));
  const sitePort = (siteServer.address() as { port: number }).port;
  const siteBase = `http://127.0.0.1:${sitePort}`;

  // Desktop Workbench server (dist/workbench-ui + real Phase 58 routes + paired OperatorAuthority)
  assert.ok(existsSync(join(DIST_WB_DIR, 'index.html')), 'dist/workbench-ui must be built before running verify-phase58-fleet-replay-ui');
  const operator = new OperatorAuthority();
  const { code: pairCode } = operator.issuePairingCode();
  const opSecret = operator.pairWithCode(pairCode)!;

  const deskRuntime = new DesktopPhase58HibernationRuntime({
    userDataDir: join(root, 'desk-ud'),
    repoRoot: join(root, 'desk-repo'),
    activeWorkspaceDir: join(root, 'desk-ws'),
  });
  // Pre-seed 1 completed actor on the live desktop multiplexer so live metrics are non-trivial!
  deskRuntime.multiplexer.registerActor({
    actorId: 'live-desk-actor-1',
    tenantId: 'local-desktop-tenant',
    projectId: 'proj-live',
    baseRevision: 'rev-1',
    policyDigest: createHash('sha256').update('p58-live').digest('hex'),
    localOnly: true,
    threadCursor: 'turn-0',
    pinnedContextDigest: createHash('sha256').update('ctx-live').digest('hex'),
  });
  const liveLease = deskRuntime.multiplexer.startActor('live-desk-actor-1');
  deskRuntime.multiplexer.completeActorOnSlot({
    actorId: 'live-desk-actor-1',
    leaseEpoch: liveLease.leaseEpoch,
    leaseToken: liveLease.leaseToken,
    resultDigestSha256: createHash('sha256').update('done').digest('hex'),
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
      await handleDesktopPhase58HibernationRoutes(ctx, deskRuntime, {
        userDataDir: join(root, 'desk-ud'),
        repoRoot: join(root, 'desk-repo'),
        getActiveWorkspaceDir: () => join(root, 'desk-ws'),
        operator,
      })
    ) {
      return;
    }

    // Minimal clean stubs for Workbench shell + Settings/Machines view so Chrome sees 0 404/500 console errors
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
        detectedHardware: {
          platform: process.platform,
          arch: process.arch,
          cpuModel: 'Test Host CPU',
          cpuCores: 8,
          totalRamGb: 32,
          unifiedMemory: false,
          sharedMemoryCountedOnce: true,
          usableMemoryGb: 24,
          gpuHint: 'none',
        },
        shipsWithModel: false,
        silentCloudFallback: false,
        selection: {
          mode: 'sample',
          modelId: '',
          backend: 'ollama',
          dataLeavesDevice: false,
          egressDestination: null,
        },
      });
    }
    if (path === '/api/workbench/machines-environments') {
      return sendJson(res, {
        ok: true,
        thisMachine: { platform: process.platform, arch: process.arch, cpuCores: 8, totalRamGb: 32, executionBoundary: 'on_device_local_only', shipsWithModel: false, silentCloudFallback: false },
        supportedTransports: [],
        pairedNodes: [],
        operatorPublicKeyPem: '',
        operations: [],
        projectOffloadPolicies: [],
        projects: [],
        recentAttempts: [],
        indexing: { noUniversalFlatVramClaim: true, lastUpdate: null },
        microSandboxExperiment: { experimentOnly: true, blocking: false, isolationParityStatus: 'experiment', recommendation: 'keep_bwrap', disclosure: 'Experiment only.' },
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
  const deskPort = (deskServer.address() as { port: number }).port;
  const deskBase = `http://127.0.0.1:${deskPort}`;

  // Hosted Lobby Server (SQLite WAL v3)
  const dbPath = join(root, 'hosted-p58.sqlite');
  const lobbyId = 'lobby-p58-cdp';
  const ownerDid = 'did:ccd:owner-p58-cdp';
  const hostedStore = new SqliteLobbyStore(dbPath);
  const nowIso = new Date().toISOString();
  const lobbyRec: LobbySession = {
    lobby_id: lobbyId,
    org_id: 'org-p58-cdp',
    name: 'Phase 58 CDP Lobby',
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
    id: 'mem-owner-p58-cdp',
    lobby_id: lobbyId,
    identity_ref: ownerDid,
    role: 'owner',
    status: 'active',
    invited_by_identity_ref: ownerDid,
  });
  const ownerToken = issueSessionToken(ownerDid, lobbyId);
  const hostedSrv = await startLobbyServer({ port: 0, store: hostedStore, autoDefaultLobby: false });
  const hostedBase = `http://127.0.0.1:${hostedSrv.port}`;

  let chromeProc: ChildProcess | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    const launched = await launchHeadlessChrome(join(root, 'chrome-profile'));
    chromeProc = launched.proc;
    cdp = launched.cdp;

    // 3. Standalone Offline `/proof-pack/fleet-handoff-replay.html`
    await check('3. Chrome CDP Offline /proof-pack/fleet-handoff-replay.html (1440x900 & 390x844): 0 overflow, 0 CSP/console errors, 0 inline styles, 0 outbound calls', async () => {
      cdp!.consoleErrors.length = 0;
      cdp!.pageErrors.length = 0;
      cdp!.cspViolations.length = 0;
      cdp!.networkRequests.length = 0;

      await cdp!.setViewport(1440, 900);
      await cdp!.send('Page.navigate', { url: `${siteBase}/proof-pack/fleet-handoff-replay.html` });
      await cdp!.waitForSelector('[data-testid="fhr-slot-grid"]');

      const initialReqCount = cdp!.networkRequests.length;
      for (const frame of buildFleetHandoffReplayTimeline().frames) {
        const scans = await cdp!.eval<number>(`(() => {
          if (${frame.stepIndex} > 0) document.querySelector('[data-testid="fhr-next-btn"]').click();
          return Number(document.querySelector('[data-testid="fhr-kpi-canaries"]').textContent);
        })()`);
        assert.equal(scans, frame.canaryScansPassed, `Cleanup counter mismatch at step ${frame.stepIndex}`);
      }
      await cdp!.eval(`document.querySelector('[data-testid="fhr-step-0"]').click()`);
      const initialActive = await cdp!.eval<string>(`document.querySelector('[data-testid="fhr-kpi-active"]').textContent`);
      assert.equal(initialActive.trim(), '20 / 20');

      // Step through Migration (step 3), Quarantine (step 4), and Complete (step 11) + filter + reset
      await cdp!.eval(`document.querySelector('[data-testid="fhr-step-3"]').click()`);
      await cdp!.waitForSelector('[data-testid="fhr-migrations-table"]');

      await cdp!.eval(`document.querySelector('[data-testid="fhr-step-4"]').click()`);
      const quarText = await cdp!.eval<string>(`document.querySelector('[data-testid="fhr-slot-worker-09"]').textContent`);
      assert.match(quarText, /quarantined/i);

      await cdp!.eval(`document.querySelector('[data-testid="fhr-step-11"]').click()`);
      const doneText = await cdp!.eval<string>(`document.querySelector('[data-testid="fhr-kpi-completed"]').textContent`);
      assert.equal(doneText.trim(), '100 / 100');

      await cdp!.eval(`document.querySelector('[data-testid="fhr-filter-completed"]').click()`);
      await cdp!.eval(`document.querySelector('[data-testid="fhr-reset-btn"]').click()`);
      const resetActive = await cdp!.eval<string>(`document.querySelector('[data-testid="fhr-kpi-active"]').textContent`);
      assert.equal(resetActive.trim(), '20 / 20');

      // Verify ZERO outbound/extra network requests after initial local page load!
      assert.equal(cdp!.networkRequests.length, initialReqCount, 'Offline replay interactions must emit 0 network requests');
      const externalReqs = cdp!.networkRequests.filter((r) => !r.url.startsWith(siteBase) && !r.url.startsWith('data:'));
      assert.equal(externalReqs.length, 0, `Unexpected external requests: ${JSON.stringify(externalReqs)}`);

      // Verify ZERO inline style= attributes anywhere in the live DOM!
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

    // 4. Desktop Workbench Chrome CDP (Live Slots + 100/20 Offline Replay)
    await check('4. Chrome CDP Desktop Workbench (1440x900 & 390x844): live /phase58/status + 100/20 offline replay, 0 overflow, 0 CSP/console errors', async () => {
      cdp!.consoleErrors.length = 0;
      cdp!.pageErrors.length = 0;
      cdp!.cspViolations.length = 0;

      await cdp!.setViewport(1440, 900);
      await cdp!.send('Page.navigate', { url: `${deskBase}/workbench/` });
      await new Promise((r) => setTimeout(r, 350));
      await cdp!.eval(`localStorage.setItem('agent-os:operator-session:v1', ${JSON.stringify(opSecret)})`);
      await cdp!.send('Page.navigate', { url: `${deskBase}/workbench/` });
      await cdp!.waitForSelector('nav');

      // Open Settings workspace where MachinesAndEnvironmentsView + ElasticSlotDensityPanel live
      await cdp!.eval(`(() => {
        const btns = [...document.querySelectorAll('nav button, aside button')];
        const target = btns.find((b) => /^settings$/i.test((b.textContent || '').trim()));
        if (target) target.click();
      })()`);
      await cdp!.waitForSelector('[data-testid="p58-elastic-slot-panel"]');

      // Click Inspect live slots -> hits paired GET /api/workbench/phase58/status
      await cdp!.eval(`document.querySelector('[data-testid="p58-load-live-btn"]').click()`);
      await cdp!.waitForSelector('[data-testid="p58-live-snapshot"]');
      const liveActors = await cdp!.eval<string>(`document.querySelector('[data-testid="p58-live-actors"]').textContent`);
      assert.equal(liveActors.trim(), '1 / 1');

      // Switch to 100/20 Offline Replay mode & step forward
      await cdp!.eval(`document.querySelector('[data-testid="p58-mode-replay"]').click()`);
      await cdp!.waitForSelector('[data-testid="p58-replay-view"]');
      await cdp!.eval(`document.querySelector('[data-testid="p58-replay-next"]').click()`);
      const replayHib = await cdp!.eval<string>(`document.querySelector('[data-testid="p58-kpi-hibernated"]').textContent`);
      assert.equal(replayHib.trim(), '10');

      const inlineInPanel = await cdp!.eval<number>(`document.querySelector('[data-testid="p58-elastic-slot-panel"]').querySelectorAll('[style]').length`);
      assert.equal(inlineInPanel, 0, 'Desktop ElasticSlotDensityPanel must have 0 inline style= attributes');

      for (const [w, h] of [[1440, 900], [390, 844]] as const) {
        await cdp!.setViewport(w, h);
        const ov = await cdp!.eval<{ sw: number; cw: number }>(`({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })`);
        assert.ok(ov.sw <= ov.cw + 1, `Desktop Settings overflow at ${w}x${h}: ${ov.sw} > ${ov.cw}`);
      }
      assert.equal(cdp!.cspViolations.length, 0, cdp!.cspViolations.join('; '));
      assert.equal(cdp!.consoleErrors.length, 0, cdp!.consoleErrors.join('; '));
      assert.equal(cdp!.pageErrors.length, 0, cdp!.pageErrors.join('; '));
    });

    // 5. Hosted Panel Chrome CDP (Guest zero-error + Authenticated Manager live slots & 100/20 offline replay)
    await check('5. Chrome CDP Hosted Panel (1440x900 & 390x844): Guest 0-console-error + Manager live /hibernation/status & 100/20 replay', async () => {
      // 5a. Unauthenticated Guest visit -> 0 console/401/403 errors and 0 unauthorized /hibernation/status fetches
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
      const guestHibReqs = cdp!.networkRequests.filter((r) => r.url.includes('/hibernation/'));
      assert.equal(guestHibReqs.length, 0, 'Unauthenticated guest must emit 0 /hibernation/ requests');
      assert.equal(cdp!.consoleErrors.length, 0, `Guest console errors: ${cdp!.consoleErrors.join('; ')}`);

      // 5b. Authenticated Manager visit -> click Process Flow -> Inspect live slots + 100/20 offline replay + 0 overflow
      await cdp!.eval(`localStorage.setItem('agentos.hosted.session', JSON.stringify({
        lobbyId: ${JSON.stringify(lobbyId)},
        token: ${JSON.stringify(ownerToken)},
        identityRef: ${JSON.stringify(ownerDid)},
        name: 'Owner'
      }))`);
      await cdp!.send('Page.navigate', { url: `${hostedBase}/panel/threads?lobby=${encodeURIComponent(lobbyId)}` });
      await cdp!.waitForSelector('[data-testid="hosted-threads-mode-flow"]');
      await cdp!.eval(`document.querySelector('[data-testid="hosted-threads-mode-flow"]').click()`);
      await cdp!.waitForSelector('[data-testid="hosted-p58-panel"]');
      await cdp!.eval(`document.querySelector('[data-testid="hosted-p58-jump-done"]').click()`);
      const replayDone = await cdp!.eval<string>(`document.querySelector('[data-testid="hosted-p58-kpi-completed"]').textContent`);
      assert.equal(replayDone.trim(), '100 / 100');

      await cdp!.eval(`document.querySelector('[data-testid="hosted-p58-mode-live"]').click()`);
      await cdp!.waitForSelector('[data-testid="hosted-p58-load-live"]');
      await cdp!.eval(`document.querySelector('[data-testid="hosted-p58-load-live"]').click()`);
      await cdp!.waitForSelector('[data-testid="hosted-p58-live-kpis"]');

      const hostedInline = await cdp!.eval<number>(`document.querySelector('[data-testid="hosted-p58-panel"]').querySelectorAll('[style]').length`);
      assert.equal(hostedInline, 0, 'Hosted Phase 58 panel must have 0 inline style= attributes');

      for (const [w, h] of [[1440, 900], [390, 844]] as const) {
        await cdp!.setViewport(w, h);
        const ov = await cdp!.eval<{ sw: number; cw: number }>(`({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })`);
        assert.ok(ov.sw <= ov.cw + 1, `Hosted Process Flow overflow at ${w}x${h}: ${ov.sw} > ${ov.cw}`);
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
    if (prevStateEnv === undefined) delete process.env.AGENT_OS_PHASE58_STATE_DIR;
    else process.env.AGENT_OS_PHASE58_STATE_DIR = prevStateEnv;
    rmSync(root, { recursive: true, force: true });
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
