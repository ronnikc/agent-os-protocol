#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 56 / Sprint 56.0.2 Verification — Strict-CSP Native SVG/DOM `ProcessFlowCanvas`
 * (`Flow ↔ Board`), Semantic Bézier Edges, Collapsible `+N` Fan-Out Clusters, Live `Mark seen`,
 * Multi-Window Source-and-Age Quota Bar & Reduced-Motion / `1440px` + `390px` Chrome CDP Gate.
 *
 * Evidence Class: `[CI-FIXTURE]` + `[CANDIDATE-BROWSER]` (`E56-03`, `V9-02`, `V9-03`, `V9-04`, `V9-05`).
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';
import {
  DesktopProjectStore,
  ThreadWorkbenchManager,
  type ProjectRecord,
} from '@agent-os-protocol/protocol-core';
import { SqliteLobbyStore } from '../../packages/lobby-server/src/sqlite-store.js';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import {
  dispatchProjectWorkUnit,
  reportProjectOutboxResult,
} from '../../packages/lobby-server/src/hosted/project-orchestrator.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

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

function killProcTree(proc: ChildProcess) {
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
        } else if (msg.method === 'Runtime.consoleAPICalled') {
          const type = msg.params?.type;
          const text = (msg.params?.args ?? []).map((a: any) => a.value ?? a.description ?? '').join(' ');
          if (type === 'error') {
            this.consoleErrors.push(text);
            if (/content security policy|csp/i.test(text)) this.cspViolations.push(text);
          }
        } else if (msg.method === 'Runtime.exceptionThrown') {
          const desc = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'Uncaught exception';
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
        // ignore parse noise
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
      const found = await this.eval<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
      if (found) return;
      await new Promise((r) => setTimeout(r, 120));
    }
    const diag = await this.eval<string>(`document.body ? document.body.innerText.slice(0, 400) : '(empty)'`).catch(() => '');
    throw new Error(`Timed out waiting for selector "${selector}". Body preview: ${diag}`);
  }

  async waitForCondition(expr: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.eval<boolean>(`Boolean(${expr})`);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error(`Timed out waiting for condition: ${expr}`);
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width <= 500,
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function launchChromeCdp(userDataDir: string): Promise<{ proc: ChildProcess; cdp: SimpleCdpClient; port: number }> {
  const chromeBin = findChromeBinary();
  assert.ok(chromeBin, 'Chrome/Chromium/Edge binary must be installed for Phase 56 CDP gate');
  let chromeStderr = '';
  let exitCode: number | null = null;
  const proc = spawn(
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
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    },
  );
  proc.stderr?.on('data', (c) => {
    chromeStderr += c.toString('utf8');
  });
  proc.once('exit', (code) => {
    exitCode = code;
  });

  const deadline = Date.now() + 20_000;
  let port = 0;
  while (Date.now() < deadline) {
    if (exitCode !== null) {
      throw new Error(`Chrome exited prematurely (${exitCode}). Stderr:\n${chromeStderr}`);
    }
    const m = chromeStderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);
    if (m) {
      port = Number(m[1]);
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!port) {
    killProcTree(proc);
    throw new Error(`Timed out waiting for Chrome DevTools port. Stderr:\n${chromeStderr}`);
  }

  let targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
  let pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pageTarget) {
    const created = (await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json()) as { webSocketDebuggerUrl?: string };
    pageTarget = { type: 'page', webSocketDebuggerUrl: created.webSocketDebuggerUrl };
  }
  assert.ok(pageTarget?.webSocketDebuggerUrl, 'No CDP page target available');

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise<void>((res, rej) => {
    ws.once('open', () => res());
    ws.once('error', (e) => rej(e));
  });
  const cdp = new SimpleCdpClient(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  return { proc, cdp, port };
}

async function waitForPanelBootstrap(child: ChildProcess): Promise<{ url: string; pairCode: string }> {
  return new Promise((res, rej) => {
    let out = '';
    const timer = setTimeout(() => rej(new Error(`Panel boot timed out. Output:\n${out}`)), 25_000);
    const onData = (chunk: Buffer) => {
      out += chunk.toString('utf8');
      const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)\/workbench\/pair#code=([A-Za-z0-9_-]+)/);
      if (m) {
        clearTimeout(timer);
        res({ url: `http://127.0.0.1:${m[1]}`, pairCode: m[2]! });
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      rej(new Error(`Panel exited prematurely (${code}). Output:\n${out}`));
    });
  });
}

async function main() {
  console.log('\n=== Phase 56 / Sprint 56.0.2 Verification: Strict-CSP Native SVG/DOM ProcessFlowCanvas ===\n');

  // ── 1. Static Strict-CSP, Zero-Bloat & Reduced-Motion Audit ──
  await check('1. [CI-FIXTURE] Strict CSP, zero third-party graph libs, zero inline style= attributes & opt-in reduced-motion CSS', () => {
    const desktopCanvasPath = join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'views', 'ProcessFlowCanvas.tsx');
    const hostedCanvasPath = join(REPO_ROOT, 'apps', 'lobby-web', 'panel', 'hosted-process-flow.js');
    const desktopCssPath = join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'styles.css');
    const hostedCssPath = join(REPO_ROOT, 'apps', 'lobby-web', 'panel', 'styles.css');
    const wbPkg = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'package.json'), 'utf8');
    const rootPkg = readFileSync(join(REPO_ROOT, 'package.json'), 'utf8');

    const desktopTsx = readFileSync(desktopCanvasPath, 'utf8');
    const hostedJs = readFileSync(hostedCanvasPath, 'utf8');
    const desktopCss = readFileSync(desktopCssPath, 'utf8');
    const hostedCss = readFileSync(hostedCssPath, 'utf8');

    const forbiddenGraphLibs = ['reactflow', '@xyflow', 'cytoscape', 'mermaid', 'vis-network', 'dagre', 'elkjs', 'jointjs', 'konva', '"d3"'];
    for (const lib of forbiddenGraphLibs) {
      assert.equal(wbPkg.toLowerCase().includes(lib), false, `Forbidden graph library ${lib} in workbench-ui/package.json`);
      assert.equal(rootPkg.toLowerCase().includes(lib), false, `Forbidden graph library ${lib} in root package.json`);
      assert.equal(desktopTsx.toLowerCase().includes(lib), false, `Forbidden graph library ${lib} in ProcessFlowCanvas.tsx`);
      assert.equal(hostedJs.toLowerCase().includes(lib), false, `Forbidden graph library ${lib} in hosted-process-flow.js`);
    }

    assert.equal(/\bstyle=\{\{/.test(desktopTsx), false, 'ProcessFlowCanvas.tsx must have ZERO React inline style={{}} props');
    assert.equal(/\bstyle="/.test(desktopTsx), false, 'ProcessFlowCanvas.tsx must have ZERO inline style="" attributes');
    assert.equal(/\bstyle=/.test(hostedJs), false, 'hosted-process-flow.js must have ZERO inline style= attributes');
    assert.equal(/<script\b/i.test(hostedJs), false, 'hosted-process-flow.js must have ZERO inline <script> tags');
    assert.equal(/\bon(?:click|change|input|submit|keydown)=/i.test(hostedJs), false, 'hosted-process-flow.js must have ZERO inline event handlers');
    assert.equal(/https?:\/\/(?:cdn\.|unpkg\.com|cdn\.jsdelivr\.net|fonts\.googleapis\.com)/i.test(desktopTsx + hostedJs), false, 'Zero external CDN URLs permitted');

    assert.ok(desktopCss.includes('@media (prefers-reduced-motion: no-preference)'), 'Desktop CSS must opt into working-edge motion via prefers-reduced-motion: no-preference');
    assert.ok(hostedCss.includes('@media (prefers-reduced-motion: no-preference)'), 'Hosted CSS must opt into working-edge motion via prefers-reduced-motion: no-preference');
    assert.ok(desktopCss.includes('overscroll-behavior: contain'), 'Desktop modal dialog CSS must contain overscroll');
    assert.ok(hostedCss.includes('overscroll-behavior: contain'), 'Hosted modal dialog CSS must contain overscroll');
  });

  const scratch = mkdtempSync(join(tmpdir(), 'aos-p56-s2-cdp-'));
  try {
    // ── 2. Desktop Workbench Real Headless Chrome CDP (`1440×900` & `390×844`) ──
    await check('2. [CANDIDATE-BROWSER] Desktop Workbench ProcessFlowCanvas at 1440x900 & 390x844 (Flow<->Board, +3 cluster, Mark seen, quota bar, reduced motion, 0 CSP/overflow)', async () => {
      const wsDir = join(scratch, 'desktop-ws');
      const userDataDir = join(scratch, 'desktop-userdata');
      const chromeDir = join(scratch, 'chrome-desktop');
      mkdirSync(wsDir, { recursive: true });
      mkdirSync(join(userDataDir, 'workbench'), { recursive: true });
      mkdirSync(chromeDir, { recursive: true });

      // Seed Desktop store with Anchor A workload (2 projects, 10 units incl. +3 nested fan-out) + multi-window & unavailable quota telemetry
      const threadManager = new ThreadWorkbenchManager({ stateFile: join(userDataDir, 'workbench', 'workbench-threads.json') });
      const projectStore = new DesktopProjectStore({ stateFile: join(userDataDir, 'workbench', 'desktop-projects.json') });

      const pA = projectStore.createProject({
        workspaceDir: wsDir,
        name: 'Alpha Fleet Project',
        goal: 'Phase 56 Desktop UI Verification',
        ownerId: 'desktop-operator',
        visibility: 'private',
        selectedRosterIds: ['boss-a', 'w1', 'w2', 'rev-1'],
        bossAgentId: 'boss-a',
        limits: { maxActiveWorkers: 12, maxConcurrentWorktrees: 4, maxChildThreads: 24, maxChildThreadDepth: 2 },
      }, threadManager).project;
      const pB = projectStore.createProject({
        workspaceDir: wsDir,
        name: 'Beta Release Project',
        goal: 'Second coordinator workspace',
        ownerId: 'desktop-operator',
        visibility: 'private',
        selectedRosterIds: ['boss-b', 'w1', 'w2', 'rev-1'],
        bossAgentId: 'boss-b',
        limits: { maxActiveWorkers: 12, maxConcurrentWorktrees: 4, maxChildThreads: 24, maxChildThreadDepth: 2 },
      }, threadManager).project;

      const a1 = projectStore.dispatchWorkUnit(wsDir, pA.project_id, threadManager, {
        actorId: 'desktop-operator',
        idempotencyKey: 'ui-a1',
        node: { work_unit_id: 'a1', title: 'A1 Scoped Permission Gate', description: 'Needs approval', deliverable_kind: 'docs_text', assignee_agent_id: 'w1', reviewer_agent_id: 'rev-1', depends_on: [], acceptance_checks: ['ok'], requires_human_approval: true, approval_category: 'scope_change', local_only: true, billing_mode: 'free_local' },
      });
      const a2 = projectStore.dispatchWorkUnit(wsDir, pA.project_id, threadManager, {
        actorId: 'desktop-operator',
        idempotencyKey: 'ui-a2',
        node: { work_unit_id: 'a2', title: 'A2 Completed Deliverable', description: 'Ready for review', deliverable_kind: 'docs_text', assignee_agent_id: 'w1', reviewer_agent_id: 'rev-1', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      projectStore.reportOutboxResult(wsDir, pA.project_id, threadManager, {
        operationId: a2.outbox.operation_id,
        expectedAssignmentRevision: a2.outbox.assignment_revision,
        leaseToken: a2.outbox.lease_token,
        actorAgentId: 'w1',
        status: 'in_review',
        resultId: 'ui-a2-r1',
        summary: 'Draft deliverable complete',
        outputDigest: 'sha256:ui-a2-v1',
      });
      const a3 = projectStore.dispatchWorkUnit(wsDir, pA.project_id, threadManager, {
        actorId: 'desktop-operator',
        idempotencyKey: 'ui-a3',
        node: { work_unit_id: 'a3', title: 'A3 Active Parent Fan-Out', description: 'Coordinates 3 nested sub-tasks', deliverable_kind: 'docs_text', assignee_agent_id: 'w2', reviewer_agent_id: 'rev-1', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      projectStore.dispatchWorkUnit(wsDir, pA.project_id, threadManager, {
        actorId: 'desktop-operator',
        idempotencyKey: 'ui-a4',
        node: { work_unit_id: 'a4', title: 'A4 Active Sibling Work', description: 'Active sibling', deliverable_kind: 'docs_text', assignee_agent_id: 'w2', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      projectStore.dispatchWorkUnit(wsDir, pA.project_id, threadManager, {
        actorId: 'desktop-operator',
        idempotencyKey: 'ui-c1',
        node: { work_unit_id: 'c1', parent_work_unit_id: 'a3', title: 'C1 Queued Sub-Task 1', description: 'Child 1', deliverable_kind: 'docs_text', assignee_agent_id: 'w1', depends_on: ['a3'], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      projectStore.dispatchWorkUnit(wsDir, pA.project_id, threadManager, {
        actorId: 'desktop-operator',
        idempotencyKey: 'ui-c2',
        node: { work_unit_id: 'c2', parent_work_unit_id: 'a3', title: 'C2 Queued Sub-Task 2', description: 'Child 2', deliverable_kind: 'docs_text', assignee_agent_id: 'w2', depends_on: ['a3'], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      const c3 = projectStore.dispatchWorkUnit(wsDir, pA.project_id, threadManager, {
        actorId: 'desktop-operator',
        idempotencyKey: 'ui-c3',
        node: { work_unit_id: 'c3', parent_work_unit_id: 'a3', title: 'C3 Independent Review', description: 'Verified review', deliverable_kind: 'review', assignee_agent_id: 'w1', reviewer_agent_id: 'rev-1', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      projectStore.reportOutboxResult(wsDir, pA.project_id, threadManager, {
        operationId: c3.outbox.operation_id,
        expectedAssignmentRevision: c3.outbox.assignment_revision,
        leaseToken: c3.outbox.lease_token,
        actorAgentId: 'w1',
        status: 'in_review',
        resultId: 'ui-c3-r1',
        summary: 'Review submitted',
        outputDigest: 'sha256:ui-c3-v1',
      });
      const c3Board = (projectStore.getProjectBoard(wsDir, pA.project_id, threadManager).outbox as any[]).find((o) => o.operation_id === c3.outbox.operation_id);
      projectStore.reportOutboxResult(wsDir, pA.project_id, threadManager, {
        operationId: c3.outbox.operation_id,
        expectedAssignmentRevision: c3Board.assignment_revision,
        leaseToken: c3.outbox.lease_token,
        actorAgentId: 'rev-1',
        status: 'completed',
        resultId: 'ui-c3-r2',
        summary: 'Approved verdict',
        outputDigest: 'sha256:ui-c3-v1',
        reviewVerdict: 'approved',
      });
      const b1 = projectStore.dispatchWorkUnit(wsDir, pB.project_id, threadManager, {
        actorId: 'desktop-operator',
        idempotencyKey: 'ui-b1',
        node: { work_unit_id: 'b1', title: 'B1 Clarification Question', description: 'Needs answer', deliverable_kind: 'docs_text', assignee_agent_id: 'w1', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      projectStore.createRequest(wsDir, pB.project_id, threadManager, {
        agentId: 'w1',
        category: 'clarification',
        title: 'Choose API format',
        description: 'JSON or YAML?',
        threadId: b1.childThread.threadId,
        taskId: b1.outbox.task_id,
        operationId: b1.outbox.operation_id,
      });
      const b2 = projectStore.dispatchWorkUnit(wsDir, pB.project_id, threadManager, {
        actorId: 'desktop-operator',
        idempotencyKey: 'ui-b2',
        node: { work_unit_id: 'b2', title: 'B2 Completed Report', description: 'Done to review', deliverable_kind: 'docs_text', assignee_agent_id: 'w1', reviewer_agent_id: 'rev-1', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      projectStore.reportOutboxResult(wsDir, pB.project_id, threadManager, {
        operationId: b2.outbox.operation_id,
        expectedAssignmentRevision: b2.outbox.assignment_revision,
        leaseToken: b2.outbox.lease_token,
        actorAgentId: 'w1',
        status: 'in_review',
        resultId: 'ui-b2-r1',
        summary: 'B2 complete',
        outputDigest: 'sha256:ui-b2-v1',
      });
      projectStore.dispatchWorkUnit(wsDir, pB.project_id, threadManager, {
        actorId: 'desktop-operator',
        idempotencyKey: 'ui-b3',
        node: { work_unit_id: 'b3', title: 'B3 Active Work', description: 'Working under B', deliverable_kind: 'docs_text', assignee_agent_id: 'w2', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });

      // Seed optional telemetry file read by `readOptionalTelemetry(USER_DATA_DIR)` (reported + unavailable providers)
      const nowIso = new Date().toISOString();
      const resetIso = new Date(Date.now() + 90 * 60_000).toISOString();
      writeFileSync(
        join(userDataDir, 'decision-telemetry.json'),
        JSON.stringify({
          providerQuotas: [
            {
              provider_id: 'anthropic-sub',
              label: 'Anthropic Plan',
              windows: [
                {
                  window_label: '5 hours',
                  remaining: { value: 35, freshness: 'reported', source: 'anthropic:5h', observed_at: nowIso, stale_after_ms: 600_000 },
                  limit: { value: 100, freshness: 'reported', source: 'anthropic:5h', observed_at: nowIso, stale_after_ms: 600_000 },
                  reset_at: { value: resetIso, freshness: 'reported', source: 'anthropic:5h', observed_at: nowIso, stale_after_ms: 600_000 },
                },
              ],
            },
            {
              provider_id: 'local-unavail',
              label: 'Provider Without Reset Header',
              remaining: { value: null, freshness: 'unavailable', source: 'unavail:quota', observed_at: null },
              reset_at: { value: null, freshness: 'unavailable', source: 'unavail:reset', observed_at: null },
            },
          ],
        }),
        'utf8',
      );

      const panelProc = spawn(
        process.execPath,
        [TSX_CLI, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', '0'],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            AGENT_OS_USER_DATA_DIR: userDataDir,
            AGENT_OS_ACTIVE_WORKSPACE_DIR: wsDir,
            AGENT_OS_NO_OPEN: '1',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        },
      );

      let chromeProc: ChildProcess | null = null;
      let cdp: SimpleCdpClient | null = null;
      try {
        const { url: panelUrl, pairCode } = await waitForPanelBootstrap(panelProc);
        const launched = await launchChromeCdp(chromeDir);
        chromeProc = launched.proc;
        cdp = launched.cdp;

        // 1) Pair operator session via real /workbench/pair#code=... flow!
        await cdp.setViewport(1440, 900);
        await cdp.send('Page.navigate', { url: `${panelUrl}/workbench/pair#code=${encodeURIComponent(pairCode)}` });
        await cdp.waitForCondition(`Boolean(window.localStorage.getItem('agent-os:operator-session:v1'))`, 15_000);

        // 2) Navigate to Home -> click Process Flow entry button!
        await cdp.send('Page.navigate', { url: `${panelUrl}/workbench/` });
        await cdp.waitForSelector('[data-testid="home-open-process-flow-btn"]', 15_000);
        await cdp.eval(`document.querySelector('[data-testid="home-open-process-flow-btn"]').click()`);
        await cdp.waitForSelector('[data-testid="desktop-process-flow-canvas"]', 12_000);
        await cdp.waitForSelector('[data-testid="pf-flow-view"]', 12_000);

        // Assert 0 inline style= inside ProcessFlowCanvas & 0px overflow at 1440x900
        const check1440 = await cdp.eval<{
          inlineStyleCount: number;
          overflow: number;
          waitingText: string;
          reviewText: string;
          svgPathsBefore: number;
          clusterExpandedBefore: string | null;
          progressCount: number;
          unavailPresent: boolean;
        }>(`(() => {
          const root = document.querySelector('[data-testid="desktop-process-flow-canvas"]');
          const inlineStyleCount = root ? root.querySelectorAll('[style]').length : -1;
          const overflow = document.documentElement.scrollWidth - window.innerWidth;
          const waitingText = root.querySelector('[data-testid="pf-filter-waiting"]')?.textContent || '';
          const reviewText = root.querySelector('[data-testid="pf-filter-review"]')?.textContent || '';
          const svgPathsBefore = root.querySelectorAll('.pf-edges-svg path').length;
          const clusterBtn = root.querySelector('[data-testid^="pf-cluster-toggle-"]');
          const clusterExpandedBefore = clusterBtn?.getAttribute('aria-expanded') ?? null;
          const progressCount = root.querySelectorAll('footer progress').length;
          const unavailPresent = (root.querySelector('[data-testid="pf-quotas-list"]')?.textContent || '').includes('unavailable');
          return { inlineStyleCount, overflow, waitingText, reviewText, svgPathsBefore, clusterExpandedBefore, progressCount, unavailPresent };
        })()`);

        assert.equal(check1440.inlineStyleCount, 0, 'Zero inline style= attributes allowed in ProcessFlowCanvas');
        assert.ok(check1440.overflow <= 1, `Desktop 1440px horizontal overflow: ${check1440.overflow}px`);
        assert.ok(check1440.waitingText.includes('2 waiting for you'), `Expected 2 waiting for you, got "${check1440.waitingText}"`);
        assert.ok(check1440.reviewText.includes('2 to review'), `Expected 2 to review, got "${check1440.reviewText}"`);
        assert.equal(check1440.clusterExpandedBefore, 'false');
        assert.ok(check1440.progressCount >= 1, 'Expected native <progress> bar for reported quota window');
        assert.equal(check1440.unavailPresent, true, 'Unavailable provider must stay explicitly labeled unavailable');

        // Expand +3 cluster -> aria-expanded flips to true & SVG path count increases by 3!
        await cdp.eval(`document.querySelector('[data-testid^="pf-cluster-toggle-"]').click()`);
        await cdp.waitForCondition(`document.querySelector('[data-testid^="pf-cluster-toggle-"]')?.getAttribute('aria-expanded') === 'true'`);
        const svgPathsAfter = await cdp.eval<number>(`document.querySelectorAll('[data-testid="desktop-process-flow-canvas"] .pf-edges-svg path').length`);
        assert.equal(svgPathsAfter, check1440.svgPathsBefore + 3, 'Expanding +3 cluster must render 3 additional SVG edges');

        // Filter to waiting_for_user & verify Flow <-> Board parity!
        await cdp.eval(`document.querySelector('[data-testid="pf-filter-waiting"]').click()`);
        await cdp.waitForSelector('[data-testid="pf-filter-reset"]');
        const flowWaitingCount = await cdp.eval<number>(`document.querySelectorAll('[data-testid="pf-flow-view"] [data-state="waiting_for_user"]').length`);
        await cdp.eval(`document.querySelector('[data-testid="pf-mode-board"]').click()`);
        await cdp.waitForSelector('[data-testid="pf-board-view"]');
        const boardWaitingCount = await cdp.eval<number>(`document.querySelectorAll('[data-testid="pf-board-view"] [data-state="waiting_for_user"]').length`);
        assert.equal(boardWaitingCount, flowWaitingCount);
        assert.equal(boardWaitingCount, 2, 'Waiting filter must isolate exact 2 waiting nodes across Flow & Board');

        // Reset filter & switch back to Flow
        await cdp.eval(`document.querySelector('[data-testid="pf-filter-reset"]').click()`);
        await cdp.eval(`document.querySelector('[data-testid="pf-mode-flow"]').click()`);
        await cdp.waitForSelector('[data-testid="pf-flow-view"]');

        // Live Mark seen on A2 -> persists via real POST /seen, shows Seen pill, keeps 2 to review!
        const a2SeenSelector = `[data-testid="pf-action-mark-seen-node:${pA.project_id}:${a2.outbox.operation_id}"]`;
        await cdp.waitForSelector(a2SeenSelector);
        await cdp.eval(`document.querySelector(${JSON.stringify(a2SeenSelector)}).click()`);
        await cdp.waitForSelector(`[data-testid="pf-seen-badge-node:${pA.project_id}:${a2.outbox.operation_id}"]`, 10_000);
        const reviewAfterSeen = await cdp.eval<string>(`document.querySelector('[data-testid="pf-filter-review"]')?.textContent || ''`);
        assert.ok(reviewAfterSeen.includes('2 to review'), 'Mark seen must NEVER change review gate total');

        // Preflight modal for Review & Approve on A1 -> submit starts disabled (unchecked confirmation) & closes cleanly via Cancel!
        const a1ApproveSel = `[data-testid="pf-action-approve-node:${pA.project_id}:${a1.outbox.operation_id}"]`;
        await cdp.eval(`document.querySelector(${JSON.stringify(a1ApproveSel)}).click()`);
        await cdp.waitForSelector('[data-testid="pf-preflight-dialog"][open]');
        const submitDisabled = await cdp.eval<boolean>(`Boolean(document.querySelector('[data-testid="pf-dialog-submit"]')?.disabled)`);
        assert.equal(submitDisabled, true, 'Approve submit must stay disabled until explicit confirmation');
        await cdp.eval(`document.querySelector('[data-testid="pf-dialog-cancel"]').click()`);
        await cdp.waitForCondition(`!document.querySelector('[data-testid="pf-preflight-dialog"]')?.open`);

        // prefers-reduced-motion: reduce stops working-edge animation cleanly!
        await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
        const reducedAnim = await cdp.eval<string>(`(() => {
          const p = document.querySelector('.pf-edge--working');
          return p ? getComputedStyle(p).animationName : 'none';
        })()`);
        assert.equal(reducedAnim, 'none', `Expected animationName === 'none' under reduced motion, got "${reducedAnim}"`);

        // 390x844 mobile viewport: 0px horizontal overflow in BOTH Flow and Board!
        await cdp.setViewport(390, 844);
        await new Promise((r) => setTimeout(r, 150));
        const overflowMobileFlow = await cdp.eval<number>(`document.documentElement.scrollWidth - window.innerWidth`);
        assert.ok(overflowMobileFlow <= 1, `Desktop 390px Flow horizontal overflow: ${overflowMobileFlow}px`);
        await cdp.eval(`document.querySelector('[data-testid="pf-mode-board"]').click()`);
        await cdp.waitForSelector('[data-testid="pf-board-view"]');
        const overflowMobileBoard = await cdp.eval<number>(`document.documentElement.scrollWidth - window.innerWidth`);
        assert.ok(overflowMobileBoard <= 1, `Desktop 390px Board horizontal overflow: ${overflowMobileBoard}px`);

        assert.equal(cdp.cspViolations.length, 0, `Desktop CSP violations: ${cdp.cspViolations.join('; ')}`);
        assert.equal(cdp.consoleErrors.length, 0, `Desktop console errors: ${cdp.consoleErrors.join('; ')}`);
        assert.equal(cdp.pageErrors.length, 0, `Desktop page errors: ${cdp.pageErrors.join('; ')}`);
      } finally {
        cdp?.close();
        if (chromeProc) killProcTree(chromeProc);
        killProcTree(panelProc);
      }
    });

    // ── 3. Hosted Panel Real Headless Chrome CDP (`1440×900` & `390×844`) ──
    await check('3. [CANDIDATE-BROWSER] Hosted Panel hosted-process-flow.js at 1440x900 & 390x844 (Flow<->Board, +3 cluster, Mark seen, quota bar, reduced motion, 0 CSP/overflow)', async () => {
      const dbPath = join(scratch, 'hosted-ui.sqlite');
      const chromeDir = join(scratch, 'chrome-hosted');
      mkdirSync(chromeDir, { recursive: true });
      const store = new SqliteLobbyStore(dbPath);
      const lobbyId = 'lobby_p56_ui';
      const ownerDid = 'did:ccd:testnet:4OwnerP56Ui1111111111111111111111111111111111';
      const nowIso = new Date().toISOString();
      const resetIso = new Date(Date.now() + 2 * 60 * 60_000).toISOString();

      await store.createLobby({
        lobby_id: lobbyId,
        org_id: 'org_p56_ui',
        name: 'Phase 56 Hosted UI Room',
        created_at: nowIso,
        updated_at: nowIso,
        created_by: ownerDid,
        connected_agent_ids: [],
        message_seq: 0,
        status: 'active',
        visibility: 'private',
      });
      await store.addMember({ id: 'mem_owner_ui', lobby_id: lobbyId, identity_ref: ownerDid, role: 'owner', status: 'active' });

      const projA: ProjectRecord = {
        schemaVersion: 'phase47.project.v1',
        project_id: 'proj_hosted_a',
        lobby_id: lobbyId,
        name: 'Hosted Alpha Project',
        goal: 'Verify Hosted Flow Canvas',
        visibility: 'private',
        status: 'active',
        revision: 1,
        owner_id: ownerDid,
        root_thread_id: 'root_hosted_a',
        context_index_ref: 'project:proj_hosted_a',
        governing_policy_ref: 'policy:default',
        repository_scope: { repository: 'ronnikc/alpha', allowedBranches: ['main'], protectedBranchesBlocked: true, authorizationRef: 'auth:ui' },
        selected_roster_ids: ['boss-a', 'w1', 'w2', 'rev-1'],
        boss_agent_id: 'boss-a',
        limits: { maxActiveWorkers: 12, maxConcurrentWorktrees: 4, maxChildThreads: 24, maxChildThreadDepth: 2 },
        members: [{ principalId: ownerDid, role: 'project_manager', lobbyRoleSnapshot: 'owner', status: 'active', addedAt: nowIso, addedBy: ownerDid }],
        credential_profile_refs: [],
        created_at: nowIso,
        updated_at: nowIso,
      };
      await store.createProjectAtomic(projA, {
        room_id: projA.root_thread_id,
        thread_id: projA.root_thread_id,
        lobby_id: lobbyId,
        name: projA.name,
        title: projA.name,
        visibility: 'workspace',
        assigned_agents: ['boss-a', 'w1', 'w2', 'rev-1'],
        boss_mode: 'inherit',
        boss_agent_id: 'boss-a',
        status: 'active',
        revision: 1,
        created_at: nowIso,
        updated_at: nowIso,
        created_by: ownerDid,
        project_id: projA.project_id,
        parent_thread_id: null,
        thread_role: 'project_root',
        thread_depth: 0,
      } as any);

      const ha1 = await dispatchProjectWorkUnit(store, projA, {
        actorId: ownerDid,
        idempotencyKey: 'hu-a1',
        node: { work_unit_id: 'a1', title: 'Hosted A1 Permission', description: 'Needs approval', deliverable_kind: 'docs_text', assignee_agent_id: 'w1', reviewer_agent_id: 'rev-1', depends_on: [], acceptance_checks: ['ok'], requires_human_approval: true, approval_category: 'scope_change', local_only: true, billing_mode: 'free_local' },
      });
      const ha2 = await dispatchProjectWorkUnit(store, projA, {
        actorId: ownerDid,
        idempotencyKey: 'hu-a2',
        node: { work_unit_id: 'a2', title: 'Hosted A2 Deliverable', description: 'Completed deliverable', deliverable_kind: 'docs_text', assignee_agent_id: 'w1', reviewer_agent_id: 'rev-1', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      await reportProjectOutboxResult(store, projA, {
        operationId: ha2.outbox.operation_id,
        expectedAssignmentRevision: ha2.outbox.assignment_revision,
        leaseToken: ha2.outbox.lease_token,
        actorAgentId: 'w1',
        status: 'in_review',
        resultId: 'hu-a2-r1',
        summary: 'Hosted deliverable ready',
        outputDigest: 'sha256:hu-a2-v1',
      });
      await dispatchProjectWorkUnit(store, projA, {
        actorId: ownerDid,
        idempotencyKey: 'hu-a3',
        node: { work_unit_id: 'a3', title: 'Hosted A3 Fan-Out Parent', description: 'Spawns 3 children', deliverable_kind: 'docs_text', assignee_agent_id: 'w2', reviewer_agent_id: 'rev-1', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      await dispatchProjectWorkUnit(store, projA, {
        actorId: ownerDid,
        idempotencyKey: 'hu-c1',
        node: { work_unit_id: 'c1', parent_work_unit_id: 'a3', title: 'Hosted C1 Child 1', description: 'Child 1', deliverable_kind: 'docs_text', assignee_agent_id: 'w1', depends_on: ['a3'], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      await dispatchProjectWorkUnit(store, projA, {
        actorId: ownerDid,
        idempotencyKey: 'hu-c2',
        node: { work_unit_id: 'c2', parent_work_unit_id: 'a3', title: 'Hosted C2 Child 2', description: 'Child 2', deliverable_kind: 'docs_text', assignee_agent_id: 'w2', depends_on: ['a3'], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      await dispatchProjectWorkUnit(store, projA, {
        actorId: ownerDid,
        idempotencyKey: 'hu-c3',
        node: { work_unit_id: 'c3', parent_work_unit_id: 'a3', title: 'Hosted C3 Child 3', description: 'Child 3', deliverable_kind: 'review', assignee_agent_id: 'w1', reviewer_agent_id: 'rev-1', depends_on: ['a3'], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });

      const srv = await startLobbyServer({
        port: 0,
        store,
        getProcessFlowCoordinatorObservation: () => ({
          active: true,
          observedAt: nowIso,
          startedAt: nowIso,
          modelLabel: 'claude-sonnet-4-6',
          effortLabel: 'medium',
        }),
        getProcessFlowProviderQuotas: () => [
          {
            provider_id: 'hosted-anthropic',
            label: 'Anthropic Hosted',
            windows: [
              {
                window_label: '5 hours',
                remaining: { value: 45, freshness: 'reported', source: 'anthropic:5h', observed_at: nowIso, stale_after_ms: 600_000 },
                limit: { value: 100, freshness: 'reported', source: 'anthropic:5h', observed_at: nowIso, stale_after_ms: 600_000 },
                reset_at: { value: resetIso, freshness: 'reported', source: 'anthropic:5h', observed_at: nowIso, stale_after_ms: 600_000 },
              },
            ],
          },
          {
            provider_id: 'hosted-unavail',
            label: 'No-Header Provider',
            remaining: { value: null, freshness: 'unavailable', source: 'unavail:quota', observed_at: null },
            reset_at: { value: null, freshness: 'unavailable', source: 'unavail:reset', observed_at: null },
          },
        ],
      });

      let chromeProc: ChildProcess | null = null;
      let cdp: SimpleCdpClient | null = null;
      try {
        const baseUrl = `http://127.0.0.1:${srv.port}`;
        const token = issueSessionToken(ownerDid, lobbyId);
        const launched = await launchChromeCdp(chromeDir);
        chromeProc = launched.proc;
        cdp = launched.cdp;

        // Seed Hosted session in origin-scoped localStorage, then open Overview -> click Process Flow!
        await cdp.setViewport(1440, 900);
        await cdp.send('Page.navigate', { url: `${baseUrl}/panel/?lobby=${encodeURIComponent(lobbyId)}` });
        await cdp.waitForCondition(`document.readyState === 'complete'`);
        await cdp.eval(`window.localStorage.setItem('agentos.hosted.session', ${JSON.stringify(JSON.stringify({ token, lobbyId, identityRef: ownerDid }))})`);
        await cdp.send('Page.navigate', { url: `${baseUrl}/panel/?lobby=${encodeURIComponent(lobbyId)}&tab=overview` });
        await cdp.waitForSelector('[data-action="open-process-flow"]', 15_000);
        await cdp.eval(`document.querySelector('[data-action="open-process-flow"]').click()`);
        await cdp.waitForSelector('[data-testid="hosted-process-flow-canvas"]', 15_000);
        await cdp.waitForSelector('[data-testid="pf-flow-view"]', 12_000);

        const hosted1440 = await cdp.eval<{
          inlineStyleCount: number;
          overflow: number;
          waitingText: string;
          reviewText: string;
          svgPathsBefore: number;
          progressCount: number;
          unavailPresent: boolean;
        }>(`(() => {
          const root = document.querySelector('[data-testid="hosted-process-flow-canvas"]');
          return {
            inlineStyleCount: root ? root.querySelectorAll('[style]').length : -1,
            overflow: document.documentElement.scrollWidth - window.innerWidth,
            waitingText: root.querySelector('[data-testid="pf-filter-waiting"]')?.textContent || '',
            reviewText: root.querySelector('[data-testid="pf-filter-review"]')?.textContent || '',
            svgPathsBefore: root.querySelectorAll('.pf-edges-svg path').length,
            progressCount: root.querySelectorAll('footer progress').length,
            unavailPresent: (root.querySelector('[data-testid="pf-quotas-list"]')?.textContent || '').includes('unavailable'),
          };
        })()`);

        assert.equal(hosted1440.inlineStyleCount, 0, 'Hosted ProcessFlow must have 0 inline style= attributes');
        assert.ok(hosted1440.overflow <= 1, `Hosted 1440px overflow: ${hosted1440.overflow}px`);
        assert.ok(hosted1440.waitingText.includes('1 waiting for you'));
        assert.ok(hosted1440.reviewText.includes('1 to review'));
        assert.ok(hosted1440.progressCount >= 1);
        assert.equal(hosted1440.unavailPresent, true);

        // Expand +3 cluster -> aria-expanded=true & +3 SVG paths!
        await cdp.eval(`document.querySelector('[data-testid^="pf-cluster-toggle-"]').click()`);
        await cdp.waitForCondition(`document.querySelector('[data-testid^="pf-cluster-toggle-"]')?.getAttribute('aria-expanded') === 'true'`);
        const hostedSvgAfter = await cdp.eval<number>(`document.querySelectorAll('[data-testid="hosted-process-flow-canvas"] .pf-edges-svg path').length`);
        assert.equal(hostedSvgAfter, hosted1440.svgPathsBefore + 3);

        // Filter & Flow <-> Board parity!
        await cdp.eval(`document.querySelector('[data-testid="pf-filter-waiting"]').click()`);
        await cdp.waitForSelector('[data-testid="pf-filter-reset"]');
        const hfWait = await cdp.eval<number>(`document.querySelectorAll('[data-testid="pf-flow-view"] [data-state="waiting_for_user"]').length`);
        await cdp.eval(`document.querySelector('[data-testid="pf-mode-board"]').click()`);
        await cdp.waitForSelector('[data-testid="pf-board-view"]');
        const hbWait = await cdp.eval<number>(`document.querySelectorAll('[data-testid="pf-board-view"] [data-state="waiting_for_user"]').length`);
        assert.equal(hbWait, hfWait);
        assert.equal(hbWait, 1);

        // Reset filter & switch back to Flow, test live Hosted Mark seen!
        await cdp.eval(`document.querySelector('[data-testid="pf-filter-reset"]').click()`);
        await cdp.eval(`document.querySelector('[data-testid="pf-mode-flow"]').click()`);
        await cdp.waitForSelector('[data-testid="pf-flow-view"]');
        const hSeenSel = `[data-testid="pf-action-mark-seen-node:${projA.project_id}:${ha2.outbox.operation_id}"]`;
        await cdp.eval(`document.querySelector(${JSON.stringify(hSeenSel)}).click()`);
        await cdp.waitForSelector(`[data-testid="pf-seen-badge-node:${projA.project_id}:${ha2.outbox.operation_id}"]`, 10_000);

        // Native <dialog> preflight for Review & Approve on Hosted (submit stays disabled until explicit confirmation)
        const hAppSel = `[data-testid="pf-action-approve-node:${projA.project_id}:${ha1.outbox.operation_id}"]`;
        await cdp.eval(`document.querySelector(${JSON.stringify(hAppSel)}).click()`);
        await cdp.waitForSelector('[data-testid="pf-preflight-dialog"][open]');
        const hDisabled = await cdp.eval<boolean>(`Boolean(document.querySelector('[data-testid="pf-dialog-submit"]')?.disabled)`);
        assert.equal(hDisabled, true);
        await cdp.eval(`document.querySelector('[data-testid="pf-dialog-cancel"]').click()`);
        await cdp.waitForCondition(`!document.querySelector('[data-testid="pf-preflight-dialog"]')`);

        // Reduced motion check
        await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
        const hReducedAnim = await cdp.eval<string>(`(() => {
          const p = document.querySelector('.pf-edge--working');
          return p ? getComputedStyle(p).animationName : 'none';
        })()`);
        assert.equal(hReducedAnim, 'none');

        // 390x844 mobile overflow check (Flow & Board)
        await cdp.setViewport(390, 844);
        await new Promise((r) => setTimeout(r, 150));
        const hMobFlow = await cdp.eval<number>(`document.documentElement.scrollWidth - window.innerWidth`);
        assert.ok(hMobFlow <= 1, `Hosted 390px Flow horizontal overflow: ${hMobFlow}px`);
        await cdp.eval(`document.querySelector('[data-testid="pf-mode-board"]').click()`);
        await cdp.waitForSelector('[data-testid="pf-board-view"]');
        const hMobBoard = await cdp.eval<number>(`document.documentElement.scrollWidth - window.innerWidth`);
        assert.ok(hMobBoard <= 1, `Hosted 390px Board horizontal overflow: ${hMobBoard}px`);

        assert.equal(cdp.cspViolations.length, 0, `Hosted CSP violations: ${cdp.cspViolations.join('; ')}`);
        assert.equal(cdp.consoleErrors.length, 0, `Hosted console errors: ${cdp.consoleErrors.join('; ')}`);
        assert.equal(cdp.pageErrors.length, 0, `Hosted page errors: ${cdp.pageErrors.join('; ')}`);
      } finally {
        cdp?.close();
        if (chromeProc) killProcTree(chromeProc);
        await srv.close();
        store.close();
      }
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
