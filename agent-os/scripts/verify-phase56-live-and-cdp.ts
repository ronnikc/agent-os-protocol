#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 56 / Sprint 56.0.3 Verification — Live Stream Reconciliation, Scoped Clarification
 * Answer Contract, Inline Signed `DecisionReceipt` Execution, Live Revocation Mid-Dialog Purge,
 * WCAG AA Keyboard Traversal & Cold Zero-Network Offline Replay (`connect-src 'none'`).
 *
 * Evidence Class: `[CI-FIXTURE]` + `[CANDIDATE-BROWSER]` (`E56-04`, `V9-01`, `V9-04`, `V9-06`, `V9-07`).
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import WebSocket from 'ws';
import {
  DesktopProjectStore,
  ProcessFlowSeenStore,
  ThreadWorkbenchManager,
  signDecisionReceiptEd25519,
  validateProcessFlowSnapshot,
  type DecisionReceipt,
  type ProjectRecord,
} from '@agent-os-protocol/protocol-core';
import { WorkbenchPublicationCoordinator } from '../../packages/relay/src/workbench-publisher.js';
import { SqliteLobbyStore } from '../../packages/lobby-server/src/sqlite-store.js';
import { OrgRbacManager } from '../../packages/lobby-server/src/org-rbac.js';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import {
  dispatchProjectWorkUnit,
  reportProjectOutboxResult,
} from '../../packages/lobby-server/src/hosted/project-orchestrator.js';
import { OperatorAuthority, OPERATOR_SESSION_HEADER } from './panel-routes/operator-auth.js';
import { DesktopProcessFlowStreamHub } from './panel-routes/process-flow-routes.js';
import { handleWorkbenchRoutes } from './panel-routes/workbench-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';
import {
  buildOfflineProcessFlowReplaySnapshot,
  createOfflineReplayStateForStep,
  OFFLINE_REPLAY_STEPS,
} from '../../apps/workbench-ui/src/lib/process-flow-replay.js';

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
  readonly networkRequests: Array<{ url: string; type: string; method: string }> = [];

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
            method: String(msg.params?.request?.method ?? 'GET'),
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
    let lastErr = '';
    while (Date.now() < deadline) {
      try {
        const found = await this.eval<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
        if (found) return;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    const diag = await this.eval<string>(`document.body ? document.body.innerText.slice(0, 400) : '(empty)'`).catch(() => '');
    throw new Error(`Timed out waiting for selector "${selector}".${lastErr ? ` Last eval error: ${lastErr}.` : ''} Body preview: ${diag}`);
  }

  async waitForCondition(expr: string, timeoutMs = 12_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastErr = '';
    while (Date.now() < deadline) {
      try {
        const ok = await this.eval<boolean>(`Boolean(${expr})`);
        if (ok) return;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error(`Timed out waiting for condition: ${expr}${lastErr ? ` (last eval error: ${lastErr})` : ''}`);
  }

  async pressKey(key: 'Tab' | 'Enter' | 'Space' | 'Escape'): Promise<void> {
    const map: Record<string, { key: string; code: string; vk: number; text?: string }> = {
      Tab: { key: 'Tab', code: 'Tab', vk: 9 },
      Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
      Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
      Escape: { key: 'Escape', code: 'Escape', vk: 27 },
    };
    const info = map[key]!;
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: info.key,
      code: info.code,
      windowsVirtualKeyCode: info.vk,
      nativeVirtualKeyCode: info.vk,
      ...(info.text ? { text: info.text } : {}),
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: info.key,
      code: info.code,
      windowsVirtualKeyCode: info.vk,
      nativeVirtualKeyCode: info.vk,
    });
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
      throw new Error(`Chrome exited early (${exitCode}): ${chromeStderr.slice(-600)}`);
    }
    const m = chromeStderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
    if (m) {
      port = Number(m[1]);
      break;
    }
    const portFile = join(userDataDir, 'DevToolsActivePort');
    if (existsSync(portFile)) {
      const firstLine = readFileSync(portFile, 'utf8').split(/\r?\n/)[0]?.trim();
      if (firstLine && /^\d+$/.test(firstLine)) {
        port = Number(firstLine);
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.ok(port > 0, `Could not detect Chrome CDP port. stderr=${chromeStderr.slice(-600)}`);

  let targets: Array<{ type: string; webSocketDebuggerUrl?: string }> = [];
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (r.ok) {
        targets = (await r.json()) as any[];
        if (targets.some((t) => t.type === 'page' && t.webSocketDebuggerUrl)) break;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  let pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pageTarget) {
    const putRes = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
    if (putRes.ok) pageTarget = (await putRes.json()) as any;
  }
  assert.ok(pageTarget?.webSocketDebuggerUrl, 'No Chrome page target found for CDP');

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise<void>((res, rej) => {
    ws.once('open', () => res());
    ws.once('error', rej);
  });
  const cdp = new SimpleCdpClient(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  return { proc, cdp, port };
}

function makeSignedReceipt(input: {
  privateKeyPem: string;
  publicKeyPem: string;
  signerId: string;
  decidedBy: string;
  lobbyId: string;
  requestId: string;
  agentId: string;
  termsDigest: string;
  decidedAt?: string;
}): DecisionReceipt {
  return signDecisionReceiptEd25519(
    {
      version: 1,
      request_id: input.requestId,
      lobby_id: input.lobbyId,
      agent_id: input.agentId,
      decision: 'approved',
      decided_by: input.decidedBy,
      terms_digest: input.termsDigest,
      decided_at: input.decidedAt ?? new Date().toISOString(),
    },
    {
      privateKey: input.privateKeyPem,
      publicKey: input.publicKeyPem,
      signerId: input.signerId,
    },
  );
}

function sendJson(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function parseBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        res(raw ? JSON.parse(raw) : {});
      } catch {
        res({ __invalid_json: true });
      }
    });
  });
}

async function collectSseEvents(
  url: string,
  headers: Record<string, string>,
  opts: { maxEvents?: number; timeoutMs?: number; onConnected?: () => Promise<void> } = {},
): Promise<{ status: number; events: Array<{ event: string; data: any }> }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 6000);
  const events: Array<{ event: string; data: any }> = [];
  let status = 0;
  try {
    const res = await fetch(url, { headers: { Accept: 'text/event-stream', ...headers }, signal: ctrl.signal });
    status = res.status;
    if (!res.ok || !res.body) return { status, events };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let triggeredConnected = false;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep = buffer.indexOf('\n\n');
      while (sep >= 0) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let evName = 'message';
        const dataLines: string[] = [];
        for (const line of block.split(/\r?\n/)) {
          if (!line || line.startsWith(':')) continue;
          if (line.startsWith('event:')) evName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length > 0) {
          let parsed: any = dataLines.join('\n');
          try {
            parsed = JSON.parse(parsed);
          } catch {
            // keep raw
          }
          events.push({ event: evName, data: parsed });
          if (evName === 'connected' && !triggeredConnected) {
            triggeredConnected = true;
            if (opts.onConnected) await opts.onConnected();
          }
          if (opts.maxEvents && events.length >= opts.maxEvents) {
            ctrl.abort();
            break;
          }
        }
        sep = buffer.indexOf('\n\n');
      }
      if (opts.maxEvents && events.length >= opts.maxEvents) break;
    }
  } catch (err: any) {
    if (err?.name !== 'AbortError' && !ctrl.signal.aborted) {
      throw err;
    }
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
  return { status, events };
}

function seedDesktopAnchorA(wsDir: string, store: DesktopProjectStore, tm: ThreadWorkbenchManager, ownerId: string) {
  const { project: pA } = store.createProject(
    {
      workspaceDir: wsDir,
      name: 'Project Alpha',
      goal: 'Ship Sprint 56.0.3 live actions',
      ownerId,
      visibility: 'private',
      selectedRosterIds: ['boss-a', 'worker-1', 'worker-2', 'reviewer-1'],
      bossAgentId: 'boss-a',
      limits: { maxActiveWorkers: 12, maxConcurrentWorktrees: 4, maxChildThreads: 24, maxChildThreadDepth: 2 },
    },
    tm,
  );
  const { project: pB } = store.createProject(
    {
      workspaceDir: wsDir,
      name: 'Project Beta',
      goal: 'Clarification and accessibility review',
      ownerId,
      visibility: 'private',
      selectedRosterIds: ['boss-b', 'worker-1', 'worker-2'],
      bossAgentId: 'boss-b',
      limits: { maxActiveWorkers: 12, maxConcurrentWorktrees: 4, maxChildThreads: 24, maxChildThreadDepth: 2 },
    },
    tm,
  );

  const a2 = store.dispatchWorkUnit(wsDir, pA.project_id, tm, {
    actorId: ownerId,
    idempotencyKey: 'a2',
    node: {
      work_unit_id: 'a2',
      title: 'A2 Deliverable To Review',
      description: 'Reviewable output',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-2',
      depends_on: [],
      acceptance_checks: ['checked'],
      billing_mode: 'free_local',
      local_only: true,
    },
  });
  store.reportOutboxResult(wsDir, pA.project_id, tm, {
    operationId: a2.outbox.operation_id,
    leaseToken: a2.outbox.lease_token,
    expectedAssignmentRevision: a2.outbox.assignment_revision,
    actorAgentId: 'worker-2',
    status: 'in_review',
    resultId: 'res-a2',
    summary: 'A2 ready for review',
    outputDigest: createHash('sha256').update('a2-out').digest('hex'),
  });

  const a3 = store.dispatchWorkUnit(wsDir, pA.project_id, tm, {
    actorId: ownerId,
    idempotencyKey: 'a3',
    node: {
      work_unit_id: 'a3',
      title: 'A3 Active Parent Fan-Out',
      description: 'Parent of C1, C2, C3',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-1',
      depends_on: [],
      acceptance_checks: ['active'],
      billing_mode: 'free_local',
      local_only: true,
    },
  });

  const a4 = store.dispatchWorkUnit(wsDir, pA.project_id, tm, {
    actorId: ownerId,
    idempotencyKey: 'a4',
    node: {
      work_unit_id: 'a4',
      title: 'A4 Active Sibling',
      description: 'Working sibling',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-2',
      depends_on: [],
      acceptance_checks: ['active'],
      billing_mode: 'free_local',
      local_only: true,
    },
  });

  const c1 = store.dispatchWorkUnit(wsDir, pA.project_id, tm, {
    actorId: ownerId,
    idempotencyKey: 'c1',
    node: {
      work_unit_id: 'c1',
      title: 'C1 Nested Queued 1',
      description: 'Queued child',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-1',
      parent_work_unit_id: 'a3',
      parent_thread_id: a3.childThread.threadId,
      depends_on: ['a3'],
      acceptance_checks: ['queued'],
      billing_mode: 'free_local',
      local_only: true,
    },
  });

  const c2 = store.dispatchWorkUnit(wsDir, pA.project_id, tm, {
    actorId: ownerId,
    idempotencyKey: 'c2',
    node: {
      work_unit_id: 'c2',
      title: 'C2 Nested Queued 2',
      description: 'Queued child',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-2',
      parent_work_unit_id: 'a3',
      parent_thread_id: a3.childThread.threadId,
      depends_on: ['a3'],
      acceptance_checks: ['queued'],
      billing_mode: 'free_local',
      local_only: true,
    },
  });

  const c3 = store.dispatchWorkUnit(wsDir, pA.project_id, tm, {
    actorId: ownerId,
    idempotencyKey: 'c3',
    node: {
      work_unit_id: 'c3',
      title: 'C3 Nested Independent Review',
      description: 'Completed approved review',
      deliverable_kind: 'review',
      assignee_agent_id: 'worker-1',
      reviewer_agent_id: 'reviewer-1',
      parent_work_unit_id: 'a3',
      parent_thread_id: a3.childThread.threadId,
      depends_on: [],
      acceptance_checks: ['reviewed'],
      billing_mode: 'free_local',
      local_only: true,
    },
  });
  store.reportOutboxResult(wsDir, pA.project_id, tm, {
    operationId: c3.outbox.operation_id,
    leaseToken: c3.outbox.lease_token,
    expectedAssignmentRevision: c3.outbox.assignment_revision,
    actorAgentId: 'worker-1',
    status: 'in_review',
    resultId: 'res-c3-sub',
    summary: 'Submitted for independent review',
    outputDigest: createHash('sha256').update('c3-rev').digest('hex'),
  });
  store.reportOutboxResult(wsDir, pA.project_id, tm, {
    operationId: c3.outbox.operation_id,
    leaseToken: c3.outbox.lease_token,
    expectedAssignmentRevision: c3.outbox.assignment_revision,
    actorAgentId: 'reviewer-1',
    status: 'completed',
    resultId: 'res-c3',
    summary: 'Approved independent review',
    reviewVerdict: 'approved',
    outputDigest: createHash('sha256').update('c3-rev').digest('hex'),
  });

  // Dispatch A1 last on Project A so its blockingRequest.project_revision equals live Project A revision!
  const a1 = store.dispatchWorkUnit(wsDir, pA.project_id, tm, {
    actorId: ownerId,
    idempotencyKey: 'a1',
    node: {
      work_unit_id: 'a1',
      title: 'A1 Scoped Permission Unit',
      description: 'Requires signed human DecisionReceipt',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-1',
      depends_on: [],
      acceptance_checks: ['approved'],
      billing_mode: 'free_local',
      local_only: true,
      requires_human_approval: true,
      approval_category: 'scope_change',
    },
  });

  const b1 = store.dispatchWorkUnit(wsDir, pB.project_id, tm, {
    actorId: ownerId,
    idempotencyKey: 'b1',
    node: {
      work_unit_id: 'b1',
      title: 'B1 Clarification Question',
      description: 'Awaiting clarification answer',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-1',
      depends_on: [],
      acceptance_checks: ['answered'],
      billing_mode: 'free_local',
      local_only: true,
    },
  });
  const b1Clarif = store.createRequest(wsDir, pB.project_id, tm, {
    agentId: 'worker-1',
    category: 'clarification',
    title: 'Use UTC timestamps in summary tables?',
    description: 'Clarification needed for B1',
    threadId: b1.childThread.threadId,
    taskId: b1.outbox.task_id,
    operationId: b1.outbox.operation_id,
  });

  const b2 = store.dispatchWorkUnit(wsDir, pB.project_id, tm, {
    actorId: ownerId,
    idempotencyKey: 'b2',
    node: {
      work_unit_id: 'b2',
      title: 'B2 Deliverable To Review',
      description: 'Reviewable output',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-2',
      depends_on: [],
      acceptance_checks: ['checked'],
      billing_mode: 'free_local',
      local_only: true,
    },
  });
  store.reportOutboxResult(wsDir, pB.project_id, tm, {
    operationId: b2.outbox.operation_id,
    leaseToken: b2.outbox.lease_token,
    expectedAssignmentRevision: b2.outbox.assignment_revision,
    actorAgentId: 'worker-2',
    status: 'in_review',
    resultId: 'res-b2',
    summary: 'B2 ready for review',
    outputDigest: createHash('sha256').update('b2-out').digest('hex'),
  });

  const b3 = store.dispatchWorkUnit(wsDir, pB.project_id, tm, {
    actorId: ownerId,
    idempotencyKey: 'b3',
    node: {
      work_unit_id: 'b3',
      title: 'B3 Active Unit',
      description: 'Working unit',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-2',
      depends_on: [],
      acceptance_checks: ['active'],
      billing_mode: 'free_local',
      local_only: true,
    },
  });

  return { pA, pB, a1, a2, a3, a4, c1, c2, c3, b1, b1Clarif, b2, b3 };
}

async function seedHostedAnchorA(
  store: SqliteLobbyStore,
  lobbyId: string,
  ownerDid: string,
  memberDid: string,
  trustedPubPem: string,
) {
  const now = new Date(Date.now() - 60_000).toISOString();
  await store.createLobby({
    lobby_id: lobbyId,
    name: 'Phase 56.0.3 Hosted Lobby',
    visibility: 'public',
    status: 'active',
    org_id: 'org-p56-3',
    created_at: now,
    updated_at: now,
    boss_agent_id: 'boss-a',
  } as any);

  store.mutateHostedState(lobbyId, (hs) => {
    hs.workflowTrustedSigners = [trustedPubPem];
  });

  await store.addMember({
    id: `mem_owner_${lobbyId}`,
    lobby_id: lobbyId,
    identity_ref: ownerDid,
    role: 'owner',
    status: 'active',
  });
  await store.addMember({
    id: `mem_member_${lobbyId}`,
    lobby_id: lobbyId,
    identity_ref: memberDid,
    role: 'operator',
    status: 'active',
  });

  for (const [aid, role, status] of [
    ['boss-a', 'coordinator', 'working'],
    ['boss-b', 'coordinator', 'working'],
    ['worker-1', 'worker', 'working'],
    ['worker-2', 'worker', 'working'],
    ['reviewer-1', 'reviewer', 'idle'],
  ] as const) {
    await store.addAgent(lobbyId, {
      agent_id: aid,
      display_name: aid,
      role,
      runtime: 'hosted-fixture',
      status,
      capabilities: ['docs_text', 'review'],
      registered_at: now,
      last_seen: now,
    } as any);
  }

  const makeProj = async (id: string, name: string, bossId: string, extraMembers: any[] = []) => {
    const rootId = `root_${id}`;
    const proj: ProjectRecord = {
      schemaVersion: 'phase47.project.v1',
      project_id: id,
      lobby_id: lobbyId,
      name,
      goal: `Goal for ${name}`,
      visibility: 'private',
      status: 'active',
      revision: 1,
      owner_id: ownerDid,
      root_thread_id: rootId,
      context_index_ref: `project:${id}`,
      governing_policy_ref: 'policy:default',
      repository_scope: {
        repository: `ronnikc/${id}`,
        allowedBranches: ['main'],
        protectedBranchesBlocked: true,
        authorizationRef: 'auth:p56',
      },
      selected_roster_ids: [bossId, 'worker-1', 'worker-2', 'reviewer-1'],
      boss_agent_id: bossId,
      limits: { maxActiveWorkers: 12, maxConcurrentWorktrees: 4, maxChildThreads: 24, maxChildThreadDepth: 2 },
      members: [
        { principalId: ownerDid, role: 'project_manager', lobbyRoleSnapshot: 'owner', status: 'active', addedAt: now, addedBy: ownerDid },
        ...extraMembers,
      ],
      credential_profile_refs: [],
      created_at: now,
      updated_at: now,
    };
    const rootThread = {
      room_id: rootId,
      thread_id: rootId,
      lobby_id: lobbyId,
      name,
      title: name,
      visibility: 'workspace' as const,
      assigned_agents: [bossId, 'worker-1', 'worker-2', 'reviewer-1'],
      boss_mode: 'inherit' as const,
      boss_agent_id: bossId,
      status: 'active' as const,
      revision: 1,
      created_at: now,
      updated_at: now,
      created_by: ownerDid,
      project_id: id,
      parent_thread_id: null,
      thread_role: 'project_root' as const,
      thread_depth: 0,
    };
    return (await store.createProjectAtomic(proj, rootThread as any)).project;
  };

  const projA = await makeProj('proj_a', 'Project Alpha', 'boss-a', [
    { principalId: memberDid, role: 'contributor', lobbyRoleSnapshot: 'member', status: 'active', addedAt: now, addedBy: ownerDid },
  ]);
  // Project B is private to ownerDid ONLY (memberDid cannot see it!).
  const projB = await makeProj('proj_b', 'Project Beta SECRET_PROJ_B', 'boss-b');

  const ha2 = await dispatchProjectWorkUnit(store, projA, {
    actorId: ownerDid,
    idempotencyKey: 'ha2',
    node: {
      work_unit_id: 'ha2',
      title: 'A2 Hosted Review Unit',
      description: 'Deliverable to review',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-2',
      depends_on: [],
      acceptance_checks: ['checked'],
      billing_mode: 'free_local',
      local_only: false,
    },
  });
  const draftId = 'draft_' + ha2.outbox.attempt_id;
  await store.appendMessage(lobbyId, {
    message_id: draftId, seq: await store.nextSeq(lobbyId), from_agent_id: 'worker-2', to_agent_id: 'boss-a',
    message_type: 'handoff', content: 'ha2 <reviewed>', created_at: now, delivered: false,
    room_id: ha2.outbox.child_thread_id, thread_id: ha2.outbox.child_thread_id,
  });
  await reportProjectOutboxResult(store, projA, {
    operationId: ha2.outbox.operation_id,
    leaseToken: ha2.outbox.lease_token,
    expectedAssignmentRevision: ha2.outbox.assignment_revision,
    actorAgentId: 'worker-2',
    status: 'in_review',
    resultId: 'hres-a2',
    summary: 'A2 hosted output ready',
    outputDigest: createHash('sha256').update('ha2 <reviewed>').digest('hex'),
    artifactRefs: [draftId],
  });
  const ha3 = await dispatchProjectWorkUnit(store, projA, {
    actorId: ownerDid,
    idempotencyKey: 'ha3',
    node: {
      work_unit_id: 'ha3',
      title: 'A3 Hosted Fan-Out Parent',
      description: 'Parent of C1..C3',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-1',
      depends_on: [],
      acceptance_checks: ['active'],
      billing_mode: 'free_local',
      local_only: false,
    },
  });
  const ha4 = await dispatchProjectWorkUnit(store, projA, {
    actorId: ownerDid,
    idempotencyKey: 'ha4',
    node: {
      work_unit_id: 'ha4',
      title: 'A4 Hosted Working Sibling',
      description: 'Working unit',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-2',
      depends_on: [],
      acceptance_checks: ['active'],
      billing_mode: 'free_local',
      local_only: false,
    },
  });
  const hc1 = await dispatchProjectWorkUnit(store, projA, {
    actorId: ownerDid,
    idempotencyKey: 'hc1',
    node: {
      work_unit_id: 'hc1',
      title: 'C1 Hosted Nested Queued 1',
      description: 'Queued child',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-1',
      parent_work_unit_id: 'ha3',
      parent_thread_id: ha3.childThread.thread_id,
      depends_on: ['ha3'],
      acceptance_checks: ['queued'],
      billing_mode: 'free_local',
      local_only: false,
    },
  });
  const hc2 = await dispatchProjectWorkUnit(store, projA, {
    actorId: ownerDid,
    idempotencyKey: 'hc2',
    node: {
      work_unit_id: 'hc2',
      title: 'C2 Hosted Nested Queued 2',
      description: 'Queued child',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-2',
      parent_work_unit_id: 'ha3',
      parent_thread_id: ha3.childThread.thread_id,
      depends_on: ['ha3'],
      acceptance_checks: ['queued'],
      billing_mode: 'free_local',
      local_only: false,
    },
  });
  const hc3 = await dispatchProjectWorkUnit(store, projA, {
    actorId: ownerDid,
    idempotencyKey: 'hc3',
    node: {
      work_unit_id: 'hc3',
      title: 'C3 Hosted Nested Review',
      description: 'Approved review',
      deliverable_kind: 'review',
      assignee_agent_id: 'worker-1',
      reviewer_agent_id: 'reviewer-1',
      parent_work_unit_id: 'ha3',
      parent_thread_id: ha3.childThread.thread_id,
      depends_on: [],
      acceptance_checks: ['reviewed'],
      billing_mode: 'free_local',
      local_only: false,
    },
  });
  await reportProjectOutboxResult(store, projA, {
    operationId: hc3.outbox.operation_id,
    leaseToken: hc3.outbox.lease_token,
    expectedAssignmentRevision: hc3.outbox.assignment_revision,
    actorAgentId: 'worker-1',
    status: 'in_review',
    resultId: 'hres-c3-sub',
    summary: 'Submitted for independent review',
    outputDigest: createHash('sha256').update('hc3').digest('hex'),
  });
  await reportProjectOutboxResult(store, projA, {
    operationId: hc3.outbox.operation_id,
    leaseToken: hc3.outbox.lease_token,
    expectedAssignmentRevision: hc3.outbox.assignment_revision,
    actorAgentId: 'reviewer-1',
    status: 'completed',
    resultId: 'hres-c3',
    summary: 'Independent review approved',
    reviewVerdict: 'approved',
    outputDigest: createHash('sha256').update('hc3').digest('hex'),
  });

  // Dispatch ha1 LAST on projA so its blockingRequest.context.project_revision equals live projA.revision!
  const latestProjA = (await store.getProject(lobbyId, projA.project_id)) ?? projA;
  const ha1 = await dispatchProjectWorkUnit(store, latestProjA, {
    actorId: ownerDid,
    idempotencyKey: 'ha1',
    node: {
      work_unit_id: 'ha1',
      title: 'A1 Hosted Permission Unit',
      description: 'Requires signed Ed25519 DecisionReceipt',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-1',
      depends_on: [],
      acceptance_checks: ['approved'],
      billing_mode: 'free_local',
      local_only: false,
      requires_human_approval: true,
      approval_category: 'scope_change',
    },
  });

  const hb1 = await dispatchProjectWorkUnit(store, projB, {
    actorId: ownerDid,
    idempotencyKey: 'hb1',
    node: {
      work_unit_id: 'hb1',
      title: 'B1 Hosted Clarification Question',
      description: 'Awaiting clarification answer',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-1',
      depends_on: [],
      acceptance_checks: ['answered'],
      billing_mode: 'free_local',
      local_only: false,
    },
  });
  const hb1Clarif = await store.createLobbyRequest({
    request_id: 'hreq_b1_clarif',
    agent_id: 'worker-1',
    agent_display_name: 'worker-1',
    category: 'hand_raise',
    title: 'Clarify timezone format for Project Beta?',
    description: 'Needs clarification answer',
    status: 'pending',
    project_id: projB.project_id,
    root_thread_id: projB.root_thread_id,
    child_thread_id: hb1.childThread.thread_id,
    context: {
      lobby_id: lobbyId,
      project_id: projB.project_id,
      room_id: hb1.childThread.thread_id,
      task_id: hb1.task.task_id,
      operation_id: hb1.outbox.operation_id,
    },
    created_at: now,
    updated_at: now,
  });

  const hb2 = await dispatchProjectWorkUnit(store, projB, {
    actorId: ownerDid,
    idempotencyKey: 'hb2',
    node: {
      work_unit_id: 'hb2',
      title: 'B2 Hosted Deliverable To Review',
      description: 'Deliverable to review',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-2',
      depends_on: [],
      acceptance_checks: ['checked'],
      billing_mode: 'free_local',
      local_only: false,
    },
  });
  await reportProjectOutboxResult(store, projB, {
    operationId: hb2.outbox.operation_id,
    leaseToken: hb2.outbox.lease_token,
    expectedAssignmentRevision: hb2.outbox.assignment_revision,
    actorAgentId: 'worker-2',
    status: 'in_review',
    resultId: 'hres-b2',
    summary: 'B2 ready',
    outputDigest: createHash('sha256').update('hb2').digest('hex'),
  });

  const hb3 = await dispatchProjectWorkUnit(store, projB, {
    actorId: ownerDid,
    idempotencyKey: 'hb3',
    node: {
      work_unit_id: 'hb3',
      title: 'B3 Hosted Working Unit',
      description: 'Working unit',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-2',
      depends_on: [],
      acceptance_checks: ['active'],
      billing_mode: 'free_local',
      local_only: false,
    },
  });

  return { projA, projB, ha1, ha2, ha3, ha4, hc1, hc2, hc3, hb1, hb1Clarif, hb2, hb3 };
}

async function main() {
  console.log('\n=== Phase 56 / Sprint 56.0.3 Verification: Live Streams, Inline Actions, Revocation & Offline Replay ===\n');

  const keypair = generateKeyPairSync('ed25519');
  const pubPem = keypair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = keypair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  const otherKeypair = generateKeyPairSync('ed25519');
  const otherPubPem = otherKeypair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const otherPrivPem = otherKeypair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  // ── Check 1: Scoped Clarification Answer Contract, Concurrency, Restart & Concurrent Permission Blocker ──
  await check('1. [CI-FIXTURE] Desktop + Hosted scoped clarification answer contract (idempotency, conflict, race, restart, concurrent permission blocker)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aos-p56-3-clarif-'));
    try {
      // (A) Desktop route stack
      const wsDir = join(tmp, 'desktop-ws');
      const stateDir = join(tmp, 'desktop-state');
      mkdirSync(wsDir, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      const projectsFile = join(stateDir, 'desktop-projects.json');
      const threadsFile = join(stateDir, 'threads.json');
      const seenFile = join(stateDir, 'process-flow-seen.json');

      const operator = new OperatorAuthority();
      const pairCode = operator.issuePairingCode().code;
      const opSecret = operator.pairWithCode(pairCode)!;
      assert.ok(opSecret, 'Operator pairing should issue a session secret');
      const projectStore = new DesktopProjectStore({ stateFile: projectsFile });
      const tm = new ThreadWorkbenchManager({ stateFile: threadsFile });
      const seenStore = new ProcessFlowSeenStore({ stateFile: seenFile, forbiddenCheckoutDirs: [wsDir] });
      const publisher = new WorkbenchPublicationCoordinator(stateDir, { getTrustedSignerKeys: () => [pubPem] });
      const streamHub = new DesktopProcessFlowStreamHub();
      let currentActor = 'desktop-owner';

      const seeded = seedDesktopAnchorA(wsDir, projectStore, tm, 'desktop-owner');
      // Add a concurrent clarification ON TOP OF A1 (which ALREADY has a pending human permission blocker!)
      const a1ConcurrentClarif = projectStore.createRequest(wsDir, seeded.pA.project_id, tm, {
        agentId: 'worker-1',
        category: 'clarification',
        title: 'Should A1 also update staging env?',
        description: 'Concurrent question alongside permission blocker',
        threadId: seeded.a1.childThread.threadId,
        taskId: seeded.a1.outbox.task_id,
        operationId: seeded.a1.outbox.operation_id,
      });

      const srv = createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const ctx: PanelRouteContext = {
          req,
          res,
          url,
          path: url.pathname,
          method: req.method ?? 'GET',
          sendJson,
          parseBody,
          broadcastWs: () => {},
          isAllowedLocalMutation: (r) => {
            const host = String(r.headers.host ?? '');
            const origin = String(r.headers.origin ?? '');
            if (!/^127\.0\.0\.1:\d+$/.test(host)) return false;
            if (origin && origin !== `http://${host}`) return false;
            return true;
          },
          matchRoute: () => null,
        };
        const handled = await handleWorkbenchRoutes(ctx, {
          manager: tm,
          publisher,
          projectStore,
          processFlowSeenStore: seenStore,
          processFlowStreamHub: streamHub,
          getActiveWorkspaceDir: () => wsDir,
          operator,
          getOperatorIdentity: () => currentActor,
          getTrustedSignerKeys: () => [pubPem],
        });
        if (!handled) sendJson(res, { ok: false, error: 'Not found' }, 404);
      });
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
      const port = (srv.address() as any).port;
      const base = `http://127.0.0.1:${port}`;
      const authHeaders = {
        Origin: base,
        [OPERATOR_SESSION_HEADER]: opSecret,
        'Content-Type': 'application/json',
      };

      try {
        const initialSnap = await (await fetch(`${base}/api/workbench/process-flow`, { headers: authHeaders })).json();
        const b1Node = initialSnap.nodes.find((n: any) => n.operationId === seeded.b1.outbox.operation_id);
        const a1Node = initialSnap.nodes.find((n: any) => n.operationId === seeded.a1.outbox.operation_id);
        assert.ok(b1Node && a1Node);
        assert.equal(b1Node.blockerKind, 'answer');
        assert.equal(a1Node.blockerKind, 'permission');
        assert.ok(a1Node.quickActions.includes('review_and_approve') && a1Node.quickActions.includes('answer'));

        const actions = await fetch(`${base}/api/workbench/process-flow/nodes/${encodeURIComponent(a1Node.id)}/actions`,
          { headers: authHeaders });
        assert.equal(actions.status, 200);
        const choices = await actions.json();
        assert.equal(choices.revisionDigest, a1Node.revisionDigest);
        assert.deepEqual(choices.items.map((x: any) => x.requestId).sort(),
          [a1ConcurrentClarif.request_id, seeded.a1.blockingRequest!.request_id].sort());
        assert.equal(choices.items.find((x: any) => x.kind === 'answer').requestId, a1ConcurrentClarif.request_id);
        assert.equal(choices.items.find((x: any) => x.kind === 'review_and_approve').termsDigest, seeded.a1.blockingRequest!.terms_digest);
        assert.equal(actions.headers.get('cache-control'), 'no-store');

        // (1) Reject non-question (A1 human permission) via /answer -> 400 CLARIFICATION_REQUIRED
        const permAsAnswer = await fetch(
          `${base}/api/workbench/projects/${seeded.pA.project_id}/requests/${seeded.a1.blockingRequest!.request_id}/answer`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              threadId: seeded.a1.childThread.threadId,
              revisionDigest: a1Node.revisionDigest,
              answer: 'Trying to bypass approval via answer',
              clientRequestId: 'cid-bypass',
            }),
          },
        );
        assert.equal(permAsAnswer.status, 400);
        assert.equal((await permAsAnswer.json()).code, 'CLARIFICATION_REQUIRED');

        // (2) Reject extra spoofed fields -> 400 WORKBENCH_INVALID_REQUEST
        const spoofed = await fetch(
          `${base}/api/workbench/projects/${seeded.pB.project_id}/requests/${seeded.b1Clarif.request_id}/answer`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              threadId: seeded.b1.childThread.threadId,
              revisionDigest: b1Node.revisionDigest,
              answer: 'Use UTC',
              clientRequestId: 'cid-spoof',
              decision: 'approved',
            }),
          },
        );
        assert.equal(spoofed.status, 400);

        // (3) Reject wrong threadId -> 409 SCOPE_TUPLE_MISMATCH
        const wrongThread = await fetch(
          `${base}/api/workbench/projects/${seeded.pB.project_id}/requests/${seeded.b1Clarif.request_id}/answer`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              threadId: seeded.a1.childThread.threadId,
              revisionDigest: b1Node.revisionDigest,
              answer: 'Use UTC',
              clientRequestId: 'cid-wrong-th',
            }),
          },
        );
        assert.equal(wrongThread.status, 409);

        // (4) Reject stale revisionDigest -> 409 REVISION_MISMATCH
        const staleRev = await fetch(
          `${base}/api/workbench/projects/${seeded.pB.project_id}/requests/${seeded.b1Clarif.request_id}/answer`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              threadId: seeded.b1.childThread.threadId,
              revisionDigest: 'stale-digest-0000',
              answer: 'Use UTC',
              clientRequestId: 'cid-stale',
            }),
          },
        );
        assert.equal(staleRev.status, 409);

        // (5) Reject secret in answer -> 400
        const secretAns = await fetch(
          `${base}/api/workbench/projects/${seeded.pB.project_id}/requests/${seeded.b1Clarif.request_id}/answer`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              threadId: seeded.b1.childThread.threadId,
              revisionDigest: b1Node.revisionDigest,
              answer: 'Use sk-ant-api03-1234567890abcdefghijklmnopqrstuvwxyz1234567890',
              clientRequestId: 'cid-secret',
            }),
          },
        );
        assert.equal(secretAns.status, 400);

        // (6) Concurrent two-submission race on B1 clarification -> exactly one commits, conflicting second returns 409!
        const [race1, race2] = await Promise.all([
          fetch(`${base}/api/workbench/projects/${seeded.pB.project_id}/requests/${seeded.b1Clarif.request_id}/answer`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              threadId: seeded.b1.childThread.threadId,
              revisionDigest: b1Node.revisionDigest,
              answer: 'Always use UTC ISO-8601 timestamps.',
              clientRequestId: 'cid-b1-1',
            }),
          }),
          fetch(`${base}/api/workbench/projects/${seeded.pB.project_id}/requests/${seeded.b1Clarif.request_id}/answer`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              threadId: seeded.b1.childThread.threadId,
              revisionDigest: b1Node.revisionDigest,
              answer: 'Conflicting concurrent answer.',
              clientRequestId: 'cid-b1-2',
            }),
          }),
        ]);
        const statuses = [race1.status, race2.status].sort();
        assert.deepEqual(statuses, [200, 409], `Expected [200, 409] on concurrent race, got ${JSON.stringify(statuses)}`);
        const winRes = race1.status === 200 ? race1 : race2;
        const winCid = race1.status === 200 ? 'cid-b1-1' : 'cid-b1-2';
        const winAns = race1.status === 200 ? 'Always use UTC ISO-8601 timestamps.' : 'Conflicting concurrent answer.';
        assert.equal(winRes.headers.get('cache-control'), 'no-store');
        const winBody = await winRes.json();
        assert.equal(winBody.requestId, seeded.b1Clarif.request_id);
        assert.ok(typeof winBody.replyId === 'string' && winBody.replyId.startsWith('reply_'));
        assert.ok(typeof winBody.answeredAt === 'string');

        // (7) Identical authorized retry returns exact same { requestId, replyId, answeredAt } (lost-ack recovery!)
        const retryRes = await fetch(
          `${base}/api/workbench/projects/${seeded.pB.project_id}/requests/${seeded.b1Clarif.request_id}/answer`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              threadId: seeded.b1.childThread.threadId,
              revisionDigest: b1Node.revisionDigest,
              answer: winAns,
              clientRequestId: winCid,
            }),
          },
        );
        assert.equal(retryRes.status, 200);
        const retryBody = await retryRes.json();
        assert.deepEqual(retryBody, winBody);

        // (8) Conflicting payload with same clientRequestId -> 409 IDEMPOTENCY_CONFLICT
        const conflictRetry = await fetch(
          `${base}/api/workbench/projects/${seeded.pB.project_id}/requests/${seeded.b1Clarif.request_id}/answer`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              threadId: seeded.b1.childThread.threadId,
              revisionDigest: b1Node.revisionDigest,
              answer: 'Different answer under same clientRequestId',
              clientRequestId: winCid,
            }),
          },
        );
        assert.equal(conflictRetry.status, 409);

        // (9) Concurrent permission blocker on A1: answering a1ConcurrentClarif preserves A1 permission blocker!
        const a1AnsRes = await fetch(
          `${base}/api/workbench/projects/${seeded.pA.project_id}/requests/${a1ConcurrentClarif.request_id}/answer`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              threadId: seeded.a1.childThread.threadId,
              revisionDigest: a1Node.revisionDigest,
              answer: 'Production only, do not touch staging.',
              clientRequestId: 'cid-a1-clarif',
            }),
          },
        );
        assert.equal(a1AnsRes.status, 200);
        const afterA1Clarif = await (await fetch(`${base}/api/workbench/process-flow`, { headers: authHeaders })).json();
        const a1StillBlocked = afterA1Clarif.nodes.find((n: any) => n.operationId === seeded.a1.outbox.operation_id);
        assert.equal(a1StillBlocked.state, 'waiting_for_user', 'Answering clarification MUST preserve concurrent permission blocker!');
        assert.equal(a1StillBlocked.blockerKind, 'permission');

        // Verify persisted clarification reply survives DesktopProjectStore restart & NEVER creates decision_receipt or status='approved'!
        const reloadedStore = new DesktopProjectStore({ stateFile: projectsFile });
        const reloadedReplies = reloadedStore.listClarificationReplies(wsDir, seeded.pB.project_id);
        assert.equal(reloadedReplies.length, 1);
        assert.equal(reloadedReplies[0]!.replyId, winBody.replyId);
        const reloadedInputs = reloadedStore.getWorkspaceProcessFlowInputs(wsDir);
        const b1ReqAfter = reloadedInputs.requests.find((r) => r.request_id === seeded.b1Clarif.request_id);
        assert.equal(b1ReqAfter?.status, 'answered');
        assert.equal(b1ReqAfter?.decision_receipt ?? null, null);
      } finally {
        streamHub.closeAll();
        srv.closeAllConnections?.();
        await new Promise<void>((r) => srv.close(() => r()));
      }

      // (B) Hosted SQLite WAL route stack + restart persistence + cross-principal idempotency refusal
      const dbPath = join(tmp, 'hosted-clarif.sqlite');
      let hStore = new SqliteLobbyStore(dbPath);
      const ownerDid = 'did:ccd:testnet:owner-p56-3';
      const memberDid = 'did:ccd:testnet:member-p56-3';
      const lobbyId = 'lobby-p56-clarif';
      let hSeed = await seedHostedAnchorA(hStore, lobbyId, ownerDid, memberDid, pubPem);
      // Add a clarification on Project A (accessible to both ownerDid & memberDid) for cross-principal idempotency test!
      const paClarif = await hStore.createLobbyRequest({
        request_id: 'hreq_a1_clarif',
        agent_id: 'worker-1',
        agent_display_name: 'worker-1',
        category: 'hand_raise',
        title: 'Concurrent question on A1?',
        description: 'Question alongside A1 permission blocker',
        status: 'pending',
        project_id: hSeed.projA.project_id,
        root_thread_id: hSeed.projA.root_thread_id,
        child_thread_id: hSeed.ha1.childThread.thread_id,
        context: {
          lobby_id: lobbyId,
          project_id: hSeed.projA.project_id,
          room_id: hSeed.ha1.childThread.thread_id,
          task_id: hSeed.ha1.task.task_id,
          operation_id: hSeed.ha1.outbox.operation_id,
        },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      let hSrv = await startLobbyServer({ port: 0, store: hStore });
      let hBase = `http://127.0.0.1:${hSrv.port}`;
      const tok = (did: string) => ({
        Authorization: `Bearer ${issueSessionToken(did, lobbyId)}`,
        'Content-Type': 'application/json',
      });
      let firstHostedReply: any;
      let ha1Digest = '';
      try {
        const snap = await (await fetch(`${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow`, { headers: tok(ownerDid) })).json();
        const ha1Node = snap.nodes.find((n: any) => n.operationId === hSeed.ha1.outbox.operation_id);
        assert.ok(ha1Node);
        ha1Digest = ha1Node.revisionDigest;

        const r1 = await fetch(
          `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${hSeed.projA.project_id}/requests/${paClarif.request_id}/answer`,
          {
            method: 'POST',
            headers: tok(ownerDid),
            body: JSON.stringify({
              threadId: hSeed.ha1.childThread.thread_id,
              revisionDigest: ha1Digest,
              answer: 'Only apply to non-production config.',
              clientRequestId: 'hcid-1',
            }),
          },
        );
        assert.equal(r1.status, 200);
        firstHostedReply = await r1.json();
        assert.equal(firstHostedReply.requestId, paClarif.request_id);
        assert.ok(firstHostedReply.replyId.startsWith('reply_'));

        // Cross-principal idempotency reuse refused -> 403!
        const crossPrincipal = await fetch(
          `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${hSeed.projA.project_id}/requests/${paClarif.request_id}/answer`,
          {
            method: 'POST',
            headers: tok(memberDid),
            body: JSON.stringify({
              threadId: hSeed.ha1.childThread.thread_id,
              revisionDigest: ha1Digest,
              answer: 'Only apply to non-production config.',
              clientRequestId: 'hcid-1',
            }),
          },
        );
        assert.equal(crossPrincipal.status, 403);

        // Concurrent permission blocker preserved on Hosted too!
        const snapAfter = await (await fetch(`${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow`, { headers: tok(ownerDid) })).json();
        const ha1After = snapAfter.nodes.find((n: any) => n.operationId === hSeed.ha1.outbox.operation_id);
        assert.equal(ha1After.state, 'waiting_for_user');
        assert.equal(ha1After.blockerKind, 'permission');
      } finally {
        if (hSrv) await hSrv.close();
        hStore.close();
      }

      // Restart SQLite store & verify identical authorized retry returns exact original replyId!
      hStore = new SqliteLobbyStore(dbPath);
      hSrv = await startLobbyServer({ port: 0, store: hStore });
      hBase = `http://127.0.0.1:${hSrv.port}`;
      try {
        const retryAfterRestart = await fetch(
          `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${hSeed.projA.project_id}/requests/${paClarif.request_id}/answer`,
          {
            method: 'POST',
            headers: tok(ownerDid),
            body: JSON.stringify({
              threadId: hSeed.ha1.childThread.thread_id,
              revisionDigest: ha1Digest,
              answer: 'Only apply to non-production config.',
              clientRequestId: 'hcid-1',
            }),
          },
        );
        assert.equal(retryAfterRestart.status, 200);
        assert.deepEqual(await retryAfterRestart.json(), firstHostedReply);
      } finally {
        if (hSrv) await hSrv.close();
        hStore.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    }
  });

  // ── Check 2: Authority Hardening (VOICE_CANNOT_SIGN, Cross-Principal, Self-Approval, Blocked Dispatch) & Authenticated Scoped Live Streams ──
  await check('2. [CI-FIXTURE] Authority guardrails (VOICE_CANNOT_SIGN, cross-principal, self-approval) & scoped SSE streams (zero hidden-project sequence gaps + live revocation)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aos-p56-3-stream-'));
    try {
      const dbPath = join(tmp, 'hosted-stream.sqlite');
      const hStore = new SqliteLobbyStore(dbPath);
      const ownerDid = 'did:ccd:testnet:owner-stream';
      const memberDid = 'did:ccd:testnet:member-stream';
      const lobbyId = 'lobby-p56-stream';
      let hSrv: Awaited<ReturnType<typeof startLobbyServer>> | null = null;
      try {
        const hSeed = await seedHostedAnchorA(hStore, lobbyId, ownerDid, memberDid, pubPem);
        const orgRbac = new OrgRbacManager();
        hSrv = await startLobbyServer({ port: 0, store: hStore, orgRbac });
        const hBase = `http://127.0.0.1:${hSrv.port}`;
        const tok = (did: string) => ({
          Authorization: `Bearer ${issueSessionToken(did, lobbyId)}`,
          'Content-Type': 'application/json',
        });
        // (1) Unauthenticated stream refused (401)
        const unauthStream = await fetch(`${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow/stream`);
        assert.equal(unauthStream.status, 401);

        // (2) VOICE_CANNOT_SIGN refused (403)
        const a1Req = hSeed.ha1.blockingRequest!;
        const validReceipt = makeSignedReceipt({
          privateKeyPem: privPem,
          publicKeyPem: pubPem,
          signerId: 'owner-signer',
          decidedBy: ownerDid,
          lobbyId,
          requestId: a1Req.request_id,
          agentId: a1Req.agent_id,
          termsDigest: a1Req.terms_digest!,
        });
        const voiceRes = await fetch(
          `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${hSeed.projA.project_id}/requests/${a1Req.request_id}/triage`,
          {
            method: 'POST',
            headers: { ...tok(ownerDid), 'x-agent-os-input-source': 'voice' },
            body: JSON.stringify({
              actor_kind: 'human',
              decision: 'approved',
              decision_receipt: validReceipt,
            }),
          },
        );
        assert.equal(voiceRes.status, 403);
        assert.equal((await voiceRes.json()).code, 'VOICE_CANNOT_SIGN');

        // (3) Cross-principal signed receipt refused (403 RECEIPT_ACTOR_MISMATCH)
        const wrongActorReceipt = makeSignedReceipt({
          privateKeyPem: privPem,
          publicKeyPem: pubPem,
          signerId: 'owner-signer',
          decidedBy: memberDid, // signed for memberDid, submitted by ownerDid!
          lobbyId,
          requestId: a1Req.request_id,
          agentId: a1Req.agent_id,
          termsDigest: a1Req.terms_digest!,
        });
        const crossActorRes = await fetch(
          `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${hSeed.projA.project_id}/requests/${a1Req.request_id}/triage`,
          {
            method: 'POST',
            headers: tok(ownerDid),
            body: JSON.stringify({
              actor_kind: 'human',
              decision: 'approved',
              decision_receipt: wrongActorReceipt,
            }),
          },
        );
        assert.equal(crossActorRes.status, 403);
        assert.equal((await crossActorRes.json()).code, 'RECEIPT_ACTOR_MISMATCH');

        // (4) Untrusted key refused (403 RECEIPT_SIGNATURE_INVALID)
        const untrustedReceipt = makeSignedReceipt({
          privateKeyPem: otherPrivPem,
          publicKeyPem: otherPubPem,
          signerId: 'rogue',
          decidedBy: ownerDid,
          lobbyId,
          requestId: a1Req.request_id,
          agentId: a1Req.agent_id,
          termsDigest: a1Req.terms_digest!,
        });
        const untrustedRes = await fetch(
          `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${hSeed.projA.project_id}/requests/${a1Req.request_id}/triage`,
          {
            method: 'POST',
            headers: tok(ownerDid),
            body: JSON.stringify({
              actor_kind: 'human',
              decision: 'approved',
              decision_receipt: untrustedReceipt,
            }),
          },
        );
        assert.equal(untrustedRes.status, 403);

        // A signed single-user receipt cannot replace a required quorum or authorize changed terms.
        const projectBase = `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}`;
        const approve = () => fetch(`${projectBase}/projects/${hSeed.projA.project_id}/requests/${a1Req.request_id}/triage`, {
          method: 'POST', headers: tok(ownerDid),
          body: JSON.stringify({ decision: 'approved', actor_kind: 'human', decision_receipt: validReceipt }),
        });
        orgRbac.setQuorumPolicy(lobbyId, { enabled: true, requiredSignatures: 2, categories: ['scope_change'] });
        assert.equal((await approve()).status, 403, 'Single approval must preserve multi-signer policy');
        for (const alias of ['requests', 'approvals']) {
          const result = await fetch(`${projectBase}/${alias}/${a1Req.request_id}/decide`, {
            method: 'POST', headers: tok(ownerDid),
            body: JSON.stringify({ decision: 'approved', decision_receipt: validReceipt }),
          });
          assert.equal(result.status, 403, `${alias} must also preserve quorum`);
          assert.equal((await result.json()).code, 'QUORUM_REQUIRED');
        }
        orgRbac.setQuorumPolicy(lobbyId, { enabled: false, requiredSignatures: 2 });
        await hStore.updateProjectOutboxCas(lobbyId, hSeed.projA.project_id, hSeed.ha1.outbox.operation_id,
          hSeed.ha1.outbox.assignment_revision, (op) => ({
            ...op, assignment_revision: op.assignment_revision + 1, estimated_cost_usd: op.estimated_cost_usd + 1,
          }));
        assert.equal((await approve()).status, 409, 'Recompute signed operation terms before resuming');
        assert.equal((await hStore.getLobbyRequest(lobbyId, a1Req.request_id))!.status, 'pending');
        assert.equal(await hStore.hasConsumedProjectReceiptDigest(lobbyId, validReceipt.payload_digest!), false);

        // (5) Member stream isolation: mutating hidden Project B produces ZERO events and ZERO sequence gaps for memberDid,
        //     then mutating Project A delivers seq === 2 (contiguous!), then revoking memberDid delivers access_changed!
        const ownerSnap = await (await fetch(`${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow`, { headers: tok(ownerDid) })).json();
        const hb2Node = ownerSnap.nodes.find((n: any) => n.operationId === hSeed.hb2.outbox.operation_id);
        const ha2Node = ownerSnap.nodes.find((n: any) => n.operationId === hSeed.ha2.outbox.operation_id);

        const review = await fetch(`${projectBase}/process-flow/nodes/${encodeURIComponent(ha2Node.id)}/actions`,
          { headers: tok(ownerDid) }).then((r) => r.json());
        assert.equal(review.review?.operationId, hSeed.ha2.outbox.operation_id, 'Open Diff must bind to the selected assignment');
        assert.equal(review.review?.draftId, 'draft_' + hSeed.ha2.outbox.attempt_id);
        assert.equal(review.review?.outputDigest, createHash('sha256').update('ha2 <reviewed>').digest('hex'));
        assert.equal(JSON.stringify(review).includes(hSeed.ha2.outbox.lease_token), false);
        const privateReview = await fetch(`${projectBase}/process-flow/nodes/${encodeURIComponent(hb2Node.id)}/actions`,
          { headers: tok(memberDid) });
        assert.equal(privateReview.status, 404, 'A hidden node has no review target');

        const streamResult = await collectSseEvents(
          `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow/stream`,
          tok(memberDid),
          {
            maxEvents: 3,
            timeoutMs: 6000,
            onConnected: async () => {
              // Mutate hidden Project B (owner marks hb2 seen) -> MUST NOT reach memberDid!
              const rB = await fetch(
                `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow/nodes/${encodeURIComponent(hb2Node.id)}/seen`,
                {
                  method: 'POST',
                  headers: tok(ownerDid),
                  body: JSON.stringify({ revisionDigest: hb2Node.revisionDigest }),
                },
              );
              assert.equal(rB.status, 200);
              // A hidden target in the visible project must not advance this stream either.
              await hSrv!.processFlowStreamHub.notify(lobbyId, 'request_created', {
                projectId: hSeed.projA.project_id, requestId: 'not-authorized-or-missing',
              });
              // Mutate authorized Project A (owner marks ha2 seen) -> MUST reach memberDid as seq 2!
              const rA = await fetch(
                `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow/nodes/${encodeURIComponent(ha2Node.id)}/seen`,
                {
                  method: 'POST',
                  headers: tok(ownerDid),
                  body: JSON.stringify({ revisionDigest: ha2Node.revisionDigest }),
                },
              );
              assert.equal(rA.status, 200);
              // Revoke memberDid -> MUST emit access_changed and close stream!
              const revRes = await fetch(
                `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/members/${encodeURIComponent(`mem_member_${lobbyId}`)}/status`,
                {
                  method: 'POST',
                  headers: tok(ownerDid),
                  body: JSON.stringify({ status: 'revoked' }),
                },
              );
              assert.equal(revRes.status, 200);
            },
          },
        );
        assert.equal(streamResult.status, 200);
        assert.equal(streamResult.events.length, 3, `Expected 3 events (connected, invalidate, access_changed), got ${JSON.stringify(streamResult.events)}`);
        assert.equal(streamResult.events[0]!.event, 'connected');
        assert.equal(streamResult.events[0]!.data.seq, 1);
        assert.equal(streamResult.events[1]!.event, 'invalidate');
        assert.equal(streamResult.events[1]!.data.seq, 2, 'Hidden Project B mutation MUST NOT create a sequence gap!');
        // Ensure zero raw payloads, titles, or project IDs in invalidation event!
        const invStr = JSON.stringify(streamResult.events[1]!.data);
        assert.equal(invStr.includes('proj_b'), false);
        assert.equal(invStr.includes('SECRET_PROJ_B'), false);
        assert.equal(streamResult.events[2]!.event, 'access_changed');
        assert.equal(streamResult.events[2]!.data.reason, 'access_changed');
      } finally {
        if (hSrv) await hSrv.close();
        hStore.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    }
  });

  // ── Check 3: Desktop Workbench Real Chrome CDP (Anchor A Live Signed Receipt + Clarification + WCAG Keyboard + 1440/390) ──
  await check('3. [CANDIDATE-BROWSER] Desktop Workbench CDP (1440x900 & 390x844): Anchor A inline Ed25519 receipt (2/2/5/3/0 -> 1/2/6/3/0), clarification answer, WCAG keyboard & reload persistence', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aos-p56-3-desk-cdp-'));
    const wsDir = join(tmp, 'workspace');
    const userDataDir = join(tmp, 'userdata');
    const chromeProfile = join(tmp, 'chrome-profile');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(userDataDir, { recursive: true });
    mkdirSync(chromeProfile, { recursive: true });

    const wbDir = join(userDataDir, 'workbench');
    mkdirSync(wbDir, { recursive: true });
    const projectStore = new DesktopProjectStore({ stateFile: join(wbDir, 'desktop-projects.json') });
    const threadManager = new ThreadWorkbenchManager({ stateFile: join(wbDir, 'workbench-threads.json') });
    const seeded = seedDesktopAnchorA(wsDir, projectStore, threadManager, 'desktop-operator');

    const extraQuestion = projectStore.createRequest(wsDir, seeded.pA.project_id, threadManager, {
      agentId: 'worker-1', category: 'clarification', title: 'Which migration window?',
      threadId: seeded.a1.childThread.threadId, taskId: seeded.a1.outbox.task_id,
      operationId: seeded.a1.outbox.operation_id,
    });

    // Simulate a persisted reviewed selection without a local checkout on this device.
    const stateFile = join(wbDir, 'desktop-projects.json');
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
    const selection = createHash('sha256').update('reviewed-a2').digest('hex');
    saved.outbox.find((o: any) => o.operation_id === seeded.a2.outbox.operation_id).reviewed_selection_digest = selection;
    writeFileSync(stateFile, JSON.stringify(saved));

    // Seed telemetry with multi-window quotas (including explicit unavailable weekly reset).
    const nowIso = new Date().toISOString();
    writeFileSync(
      join(userDataDir, 'decision-telemetry.json'),
      JSON.stringify({
        providerQuotas: [
          {
            provider_id: 'claude-code',
            label: 'Claude',
            windows: [
              {
                window_label: '5-hour window',
                remaining: { value: 64, freshness: 'reported', source: 'claude-headers', observed_at: nowIso },
                limit: { value: 100, freshness: 'reported', source: 'claude-headers', observed_at: nowIso },
                reset_at: { value: new Date(Date.now() + 3 * 3600_000).toISOString(), freshness: 'reported', source: 'claude-headers', observed_at: nowIso },
              },
              {
                window_label: 'Weekly window',
                remaining: { value: null, freshness: 'unavailable', source: 'claude-headers', observed_at: null },
                used_pct: { value: null, freshness: 'unavailable', source: 'claude-headers', observed_at: null },
                reset_at: { value: null, freshness: 'unavailable', source: 'claude-headers', observed_at: null },
              },
            ],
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
          AGENT_OS_WORKBENCH_TRUSTED_SIGNERS: pubPem,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      },
    );

    let panelOut = '';
    panelProc.stdout?.on('data', (c) => { panelOut += c.toString('utf8'); });
    panelProc.stderr?.on('data', (c) => { panelOut += c.toString('utf8'); });

    let chrome: { proc: ChildProcess; cdp: SimpleCdpClient; port: number } | null = null;
    try {
      let panelBase = '';
      let pairCode = '';
      const startDeadline = Date.now() + 20_000;
      while (Date.now() < startDeadline) {
        if (!panelBase) {
          const m = panelOut.match(/http:\/\/127\.0\.0\.1:(\d+)/);
          if (m) panelBase = `http://127.0.0.1:${m[1]}`;
        }
        if (!pairCode) {
          const p = panelOut.match(/pair#code=([A-Za-z0-9_-]{6,})/i) ?? panelOut.match(/Pairing code[^A-Z0-9]*([A-Z0-9]{4}-[A-Z0-9]{4})/i);
          if (p?.[1]) pairCode = p[1];
        }
        if (panelBase && pairCode) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      assert.ok(panelBase && pairCode, `Panel server failed to report URL & pair code. Output: ${panelOut.slice(-600)}`);

      chrome = await launchChromeCdp(chromeProfile);
      const { cdp } = chrome;
      await cdp.setViewport(1440, 900);

      // Pair via real /workbench/pair#code=... flow!
      await cdp.send('Page.navigate', { url: `${panelBase}/workbench/pair#code=${encodeURIComponent(pairCode)}` });
      await cdp.waitForCondition(`Boolean(window.localStorage.getItem('agent-os:operator-session:v1'))`, 15_000);
      await cdp.send('Page.navigate', { url: `${panelBase}/workbench/?view=flow` });
      await cdp.waitForSelector('[data-testid="desktop-process-flow-canvas"]', 15_000);
      await cdp.waitForSelector('[data-testid="pf-flow-view"]', 15_000);
      await cdp.waitForSelector('[data-testid="pf-filter-waiting"]', 15_000);

      // Verify initial Anchor A counts (2 waiting, 2 to review, 3 working direct/active in panel where coordinators are idle unless observed working)
      const waitInit = await cdp.eval<string>(`document.querySelector('[data-testid="pf-filter-waiting"]')?.textContent || ''`);
      const revInit = await cdp.eval<string>(`document.querySelector('[data-testid="pf-filter-review"]')?.textContent || ''`);
      const workInit = await cdp.eval<string>(`document.querySelector('[data-testid="pf-filter-working"]')?.textContent || ''`);
      assert.ok(waitInit.includes('2 waiting for you'), `Expected 2 waiting, got "${waitInit}"`);
      assert.ok(revInit.includes('2 to review'), `Expected 2 to review, got "${revInit}"`);
      const workNumBefore = Number((workInit.match(/(\d+)\s+working/) ?? [])[1] ?? -1);
      assert.ok(workNumBefore >= 3, `Expected >= 3 working, got "${workInit}"`);

      // WCAG Keyboard Navigation: Tab/Enter/Space/Escape across filters, Flow <-> Board, +3 cluster & modal cancel!
      await cdp.eval(`document.querySelector('[data-testid="pf-filter-waiting"]').focus()`);
      await cdp.pressKey('Enter');
      await cdp.waitForCondition(`document.querySelector('[data-testid="pf-filter-waiting"]')?.getAttribute('aria-pressed') === 'true'`);
      await cdp.pressKey('Space'); // toggles back to all
      await cdp.waitForCondition(`document.querySelector('[data-testid="pf-filter-waiting"]')?.getAttribute('aria-pressed') === 'false'`);

      // Keyboard toggle +3 cluster on A3!
      const clusterSel = `[data-testid="pf-cluster-toggle-node:${seeded.pA.project_id}:${seeded.a3.outbox.operation_id}"]`;
      await cdp.waitForSelector(clusterSel, 12_000);
      await cdp.eval(`document.querySelector(${JSON.stringify(clusterSel)}).focus()`);
      await cdp.pressKey('Enter');
      await cdp.waitForSelector(`[data-testid="pf-node-node:${seeded.pA.project_id}:${seeded.c1.outbox.operation_id}"]`);

      // Keyboard open Answer dialog on B1 -> press Escape -> cancels WITHOUT submitting & restores focus!
      const b1AnsSel = `[data-testid="pf-action-answer-node:${seeded.pB.project_id}:${seeded.b1.outbox.operation_id}"]`;
      await cdp.waitForSelector(b1AnsSel, 12_000);
      await cdp.eval(`document.querySelector(${JSON.stringify(b1AnsSel)}).focus()`);
      await cdp.pressKey('Enter');
      await cdp.waitForSelector('[data-testid="pf-answer-textarea"]');
      await cdp.pressKey('Escape');
      await cdp.waitForCondition(`!document.querySelector('[data-testid="pf-preflight-dialog"]')?.open`);
      const focusedAfterEsc = await cdp.eval<string>(`document.activeElement?.getAttribute('data-testid') || ''`);
      assert.equal(focusedAfterEsc, `pf-action-answer-node:${seeded.pB.project_id}:${seeded.b1.outbox.operation_id}`, 'Escape MUST return focus to triggering button');

      // Live signed Ed25519 DecisionReceipt approval on A1 via inline modal!
      const a1Req = seeded.a1.blockingRequest!;
      const signedReceipt = makeSignedReceipt({
        privateKeyPem: privPem,
        publicKeyPem: pubPem,
        signerId: 'desktop-owner-key',
        decidedBy: 'desktop-operator',
        lobbyId: seeded.pA.lobby_id,
        requestId: a1Req.request_id,
        agentId: a1Req.agent_id,
        termsDigest: a1Req.terms_digest,
      });
      const alsoAnswer = `[data-testid="pf-action-answer-node:${seeded.pA.project_id}:${seeded.a1.outbox.operation_id}"]`;
      await cdp.eval(`document.querySelector(${JSON.stringify(alsoAnswer)}).click()`);
      await cdp.waitForSelector('[data-testid="pf-answer-textarea"]');
      assert.ok(await cdp.eval(`document.querySelector('dialog[open]').textContent.includes(${JSON.stringify(extraQuestion.request_id)})`));
      await cdp.eval(`(() => {
        const ta = document.querySelector('[data-testid="pf-answer-textarea"]');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, 'Night window');
        ta.dispatchEvent(new Event('input', {bubbles:true}));
      })()`);
      await cdp.eval(`document.querySelector('[data-testid="pf-dialog-submit"]').click()`);
      await cdp.waitForCondition(`!document.querySelector(${JSON.stringify(alsoAnswer)})`);
      assert.equal(projectStore.listClarificationReplies(wsDir, seeded.pA.project_id)[0]?.requestId, extraQuestion.request_id);
      const a1AppSel = `[data-testid="pf-action-approve-node:${seeded.pA.project_id}:${seeded.a1.outbox.operation_id}"]`;
      await cdp.waitForSelector(a1AppSel, 12_000);
      await cdp.eval(`document.querySelector(${JSON.stringify(a1AppSel)}).click()`);
      await cdp.waitForSelector('[data-testid="pf-receipt-textarea"]');
      const disabledInitially = await cdp.eval<boolean>(`Boolean(document.querySelector('[data-testid="pf-dialog-submit"]')?.disabled)`);
      assert.equal(disabledInitially, true, 'Approval submit must not be preselected');

      // Fill textarea via React-safe setter & check confirmation box
      await cdp.eval(`(() => {
        const ta = document.querySelector('[data-testid="pf-receipt-textarea"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, ${JSON.stringify(JSON.stringify(signedReceipt))});
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('[data-testid="pf-approval-confirm-checkbox"]').click();
      })()`);
      await cdp.waitForCondition(`!document.querySelector('[data-testid="pf-dialog-submit"]')?.disabled`);
      await cdp.eval(`document.querySelector('[data-testid="pf-dialog-submit"]').click()`);
      await cdp.waitForCondition(`!document.querySelector('[data-testid="pf-preflight-dialog"]')?.open`, 12_000);
      await cdp.waitForCondition(`(document.querySelector('[data-testid="pf-filter-waiting"]')?.textContent || '').includes('1 waiting for you')`, 12_000);
      const workAfterA1 = await cdp.eval<string>(`document.querySelector('[data-testid="pf-filter-working"]')?.textContent || ''`);
      assert.ok(workAfterA1.includes(`${workNumBefore + 1} working`), `Expected working count +1 after A1 receipt, got "${workAfterA1}"`);

      // Live clarification answer on B1 via inline modal -> waiting drops from 1 to 0!
      await cdp.eval(`document.querySelector(${JSON.stringify(b1AnsSel)}).click()`);
      await cdp.waitForSelector('[data-testid="pf-answer-textarea"]');
      await cdp.eval(`(() => {
        const ta = document.querySelector('[data-testid="pf-answer-textarea"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, 'Always use UTC ISO-8601 timestamps.');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await cdp.waitForSelector('[data-testid="pf-dialog-submit"]');
      await cdp.eval(`document.querySelector('[data-testid="pf-dialog-submit"]').click()`);
      await cdp.waitForCondition(`!document.querySelector('[data-testid="pf-preflight-dialog"]')?.open`, 12_000);
      await cdp.waitForCondition(`(document.querySelector('[data-testid="pf-filter-waiting"]')?.textContent || '').includes('0 waiting for you')`, 12_000);

      // Mark seen on A2 & verify persistence across full page reload!
      const a2SeenSel = `[data-testid="pf-action-mark-seen-node:${seeded.pA.project_id}:${seeded.a2.outbox.operation_id}"]`;
      await cdp.eval(`document.querySelector(${JSON.stringify(a2SeenSel)}).click()`);
      await cdp.waitForSelector(`[data-testid="pf-seen-badge-node:${seeded.pA.project_id}:${seeded.a2.outbox.operation_id}"]`);

      await cdp.send('Page.reload');
      await cdp.waitForSelector('[data-testid="desktop-process-flow-canvas"]', 15_000);
      await cdp.waitForSelector(`[data-testid="pf-seen-badge-node:${seeded.pA.project_id}:${seeded.a2.outbox.operation_id}"]`, 15_000);
      const waitAfterReload = await cdp.eval<string>(`document.querySelector('[data-testid="pf-filter-waiting"]')?.textContent || ''`);
      assert.ok(waitAfterReload.includes('0 waiting for you'), `Expected 0 waiting after reload, got "${waitAfterReload}"`);

      // Check 390x844 mobile overflow, 0 inline styles, 0 console/page/CSP errors!
      const inlineStyles = await cdp.eval<number>(`document.querySelectorAll('[data-testid="desktop-process-flow-canvas"] [style]').length`);
      assert.equal(inlineStyles, 0);
      await cdp.setViewport(390, 844);
      await new Promise((r) => setTimeout(r, 150));
      const overflow390 = await cdp.eval<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
      assert.ok(overflow390 <= 0, `Desktop Flow 390px overflow=${overflow390}px`);
      const openDiff = `[data-testid="pf-action-open-diff-node:${seeded.pA.project_id}:${seeded.a2.outbox.operation_id}"]`;
      await cdp.eval(`document.querySelector(${JSON.stringify(openDiff)}).click()`);
      await cdp.waitForSelector('[data-testid="desktop-flow-review-target"]', 5000);
      const reviewText = await cdp.eval<string>(`document.querySelector('[data-testid="desktop-flow-review-target"]')?.textContent`);
      assert.ok(reviewText.includes(selection) && reviewText.includes('a2'), 'Open only the selected assignment and selection');
      await cdp.eval(`document.querySelector('[data-testid="desktop-projects-mode-flow"]').click()`);
      await cdp.waitForCondition(`document.querySelector(${JSON.stringify(openDiff)})?.disabled === false`);
      // A later board read must not silently replace the selected assignment with a different revision.
      await cdp.eval(`(() => {
        const original = window.fetch.bind(window);
        window.fetch = async (...args) => {
          const res = await original(...args);
          if (!res.ok || !res.url.includes('/projects/') || !res.url.endsWith('/board')) return res;
          const board = await res.clone().json();
          const unit = board.outbox.find(o => o.operation_id === ${JSON.stringify(seeded.a2.outbox.operation_id)});
          if (unit) unit.assignment_revision++;
          return new Response(JSON.stringify(board), { headers: { 'Content-Type': 'application/json' } });
        };
      })()`);
      await cdp.eval(`document.querySelector(${JSON.stringify(openDiff)}).click()`);
      await cdp.waitForCondition(`document.body.innerText.includes('The selected assignment changed.')`, 8000);
      assert.equal(await cdp.eval(`!!document.querySelector('[data-testid="desktop-flow-review-target"]')`), false);
      assert.equal(cdp.consoleErrors.length, 0, `Desktop console errors: ${cdp.consoleErrors.join(' | ')}`);
      assert.equal(cdp.pageErrors.length, 0, `Desktop page errors: ${cdp.pageErrors.join(' | ')}`);
      assert.equal(cdp.cspViolations.length, 0, `Desktop CSP violations: ${cdp.cspViolations.join(' | ')}`);
    } finally {
      chrome?.cdp.close();
      if (chrome) killProcTree(chrome.proc);
      killProcTree(panelProc);
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    }
  });

  // ── Check 4: Hosted Panel Real Chrome CDP (Anchor A + Stream Disconnect + Live Member Revocation Mid-Dialog Purge + Guest Anchor B) ──
  await check('4. [CANDIDATE-BROWSER] Hosted Panel CDP (1440x900 & 390x844): Anchor A inline Ed25519 receipt (2/2/5/3/0 -> 1/2/6/3/0), disconnect stale degradation, live mid-dialog revocation purge & Guest 0-leakage', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aos-p56-3-hosted-cdp-'));
    const chromeProfile = join(tmp, 'chrome-profile');
    mkdirSync(chromeProfile, { recursive: true });
    const dbPath = join(tmp, 'hosted-cdp.sqlite');
    const hStore = new SqliteLobbyStore(dbPath);
    const ownerDid = 'did:ccd:testnet:hosted-owner-cdp';
    const memberDid = 'did:ccd:testnet:hosted-member-cdp';
    const lobbyId = 'lobby-p56-hosted-cdp';
    const hSeed = await seedHostedAnchorA(hStore, lobbyId, ownerDid, memberDid, pubPem);
    // Add a pending clarification on Project A for memberDid mid-dialog revocation test!
    await hStore.createLobbyRequest({
      request_id: 'hreq_member_clarif',
      agent_id: 'worker-1',
      agent_display_name: 'worker-1',
      category: 'hand_raise',
      title: 'Clarification visible to memberDid before revocation',
      description: 'Test mid-dialog revocation purge',
      status: 'pending',
      project_id: hSeed.projA.project_id,
      root_thread_id: hSeed.projA.root_thread_id,
      child_thread_id: hSeed.ha4.childThread.thread_id,
      context: {
        lobby_id: lobbyId,
        project_id: hSeed.projA.project_id,
        room_id: hSeed.ha4.childThread.thread_id,
        task_id: hSeed.ha4.task.task_id,
        operation_id: hSeed.ha4.outbox.operation_id,
      },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    const hSrv = await startLobbyServer({ port: 0, store: hStore });
    const hBase = `http://127.0.0.1:${hSrv.port}`;
    const ownerToken = issueSessionToken(ownerDid, lobbyId);
    const memberToken = issueSessionToken(memberDid, lobbyId);

    let chrome: { proc: ChildProcess; cdp: SimpleCdpClient; port: number } | null = null;
    try {
      chrome = await launchChromeCdp(chromeProfile);
      const { cdp } = chrome;
      await cdp.setViewport(1440, 900);

      // (A) Owner session: inline signed receipt approval + live stream disconnect -> stale -> reconnect
      await cdp.send('Page.navigate', { url: `${hBase}/panel/?lobby=${lobbyId}` });
      await cdp.waitForCondition(`document.readyState === 'complete'`);
      await cdp.eval(`localStorage.setItem('agentos.hosted.session', ${JSON.stringify(JSON.stringify({ token: ownerToken, lobbyId, identityRef: ownerDid }))})`);
      await cdp.send('Page.navigate', { url: `${hBase}/panel/flow?lobby=${lobbyId}` });
      await cdp.waitForSelector('[data-testid="hosted-process-flow-canvas"]', 15_000);
      await cdp.waitForCondition(`document.querySelectorAll('[data-testid="hosted-process-flow-canvas"] [data-testid^="pf-node-"]').length >= 7`, 12_000);

      // Wait for live SSE stream subscription to attach
      await cdp.waitForCondition(`document.querySelector('[data-testid="hosted-process-flow-canvas"]')?.dataset.streamFreshness === 'live'`);
      for (let i = 0; i < 30 && hSrv.processFlowStreamHub.subscriberCount(lobbyId) < 1; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(hSrv.processFlowStreamHub.subscriberCount(lobbyId) >= 1, 'Hosted SSE stream should be connected');

      const waitBefore = await cdp.eval<string>(`document.querySelector('[data-testid="pf-filter-waiting"]')?.textContent || ''`);
      assert.ok(waitBefore.includes('3 waiting for you'), `Expected 3 waiting (A1, A4 clarif, B1 clarif), got "${waitBefore}"`);

      const diffSel = `[data-testid="pf-action-open-diff-node:${hSeed.projA.project_id}:${hSeed.ha2.outbox.operation_id}"]`;
      await cdp.eval(`document.querySelector(${JSON.stringify(diffSel)}).focus()`);
      await cdp.pressKey('Enter');
      await cdp.waitForSelector('[data-testid="pf-artifact-review"][open]', 5000);
      assert.equal(await cdp.eval(`document.querySelector('[data-pf-artifact-text]')?.textContent`), 'ha2 <reviewed>');
      assert.equal(await cdp.eval(`document.querySelector('[data-pf-artifact-text]')?.childElementCount`), 0);
      assert.equal(await cdp.eval(`!!document.querySelector('[data-pf-dialog] [data-accept-draft]')`), false);
      await cdp.pressKey('Escape');
      await cdp.waitForCondition(`document.activeElement === document.querySelector(${JSON.stringify(diffSel)})`);
      await cdp.waitForSelector('[data-testid="hosted-process-flow-canvas"]');

      // Approve A1 via inline DecisionReceipt modal -> waiting drops from 3 to 2!
      const a1Req = hSeed.ha1.blockingRequest!;
      const hReceipt = makeSignedReceipt({
        privateKeyPem: privPem,
        publicKeyPem: pubPem,
        signerId: 'hosted-owner-key',
        decidedBy: ownerDid,
        lobbyId,
        requestId: a1Req.request_id,
        agentId: a1Req.agent_id,
        termsDigest: a1Req.terms_digest!,
      });
      const hAppSel = `[data-testid="pf-action-approve-node:${hSeed.projA.project_id}:${hSeed.ha1.outbox.operation_id}"]`;
      await cdp.eval(`document.querySelector(${JSON.stringify(hAppSel)}).click()`);
      await cdp.waitForSelector('[data-testid="pf-receipt-textarea"]');
      assert.equal(await cdp.eval<boolean>(`Boolean(document.querySelector('[data-testid="pf-dialog-submit"]')?.disabled)`), true);
      await cdp.eval(`(() => {
        document.querySelector('[data-testid="pf-receipt-textarea"]').value = ${JSON.stringify(JSON.stringify(hReceipt))};
        document.querySelector('[data-testid="pf-approval-confirm-checkbox"]').click();
      })()`);
      await cdp.waitForCondition(`!document.querySelector('[data-testid="pf-dialog-submit"]')?.disabled`);
      await cdp.eval(`document.querySelector('[data-testid="pf-dialog-submit"]').click()`);
      await cdp.waitForCondition(`(document.querySelector('[data-testid="pf-filter-waiting"]')?.textContent || '').includes('2 waiting for you')`, 12_000);

      // Simulate server stream disconnect -> UI immediately degrades to offline/stale banner, static edges, disabled mutations!
      await cdp.eval(`document.querySelector('[data-action="pf-preview-answer"]').click()`);
      await cdp.waitForSelector('[data-testid="pf-answer-textarea"]');
      hSrv.processFlowStreamHub.disconnectLobby(lobbyId);
      await cdp.waitForSelector('[data-testid="pf-stale-banner"]', 8000);
      const staleFreshness = await cdp.eval<string>(`document.querySelector('[data-testid="hosted-process-flow-canvas"]')?.getAttribute('data-stream-freshness') || ''`);
      assert.equal(staleFreshness, 'offline');
      const staticEdges = await cdp.eval<number>(`document.querySelectorAll('.pf-edge--static').length`);
      assert.ok(staticEdges > 0, 'Disconnected stream MUST pause edge animations via .pf-edge--static');

      assert.equal(await cdp.eval(`!!document.querySelector('dialog[open][data-pf-dialog]')`), false,
        'A disconnected stream must retire open submission forms');
      // A manual refresh during the reconnect delay cannot authorize a mutation.
      await cdp.eval(`document.querySelector('[data-testid="pf-refresh-btn"]').click()`);
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.equal(await cdp.eval(`!!document.querySelector('[data-testid="pf-stale-banner"]')`), true);
      await cdp.waitForCondition(`!document.querySelector('[data-testid="pf-stale-banner"]')`, 10_000);

      // (B) Member session: sees Project A only (ZERO SECRET_PROJ_B leakage), opens Answer dialog with draft,
      //     server revokes member live -> dialog closes & draft + private DOM purge IMMEDIATELY!
      await cdp.eval(`localStorage.setItem('agentos.hosted.session', ${JSON.stringify(JSON.stringify({ token: memberToken, lobbyId, identityRef: memberDid }))})`);
      await cdp.send('Page.navigate', { url: `${hBase}/panel/flow?lobby=${lobbyId}` });
      await cdp.waitForSelector('[data-testid="hosted-process-flow-canvas"]', 15_000);
      const memberBody = await cdp.eval<string>(`document.body.innerText`);
      assert.equal(memberBody.includes('SECRET_PROJ_B'), false, 'Member MUST NEVER see unauthorized Project B');
      assert.equal(memberBody.includes('B1 Hosted Clarification'), false);

      // Wait for member stream subscription
      for (let i = 0; i < 30 && hSrv.processFlowStreamHub.subscriberCount(lobbyId) < 1; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }

      // Open Answer dialog on A4 & enter private draft
      const a4AnsSel = `[data-testid="pf-action-answer-node:${hSeed.projA.project_id}:${hSeed.ha4.outbox.operation_id}"]`;
      await cdp.waitForSelector(a4AnsSel, 10_000);
      await cdp.eval(`document.querySelector(${JSON.stringify(a4AnsSel)}).click()`);
      await cdp.waitForSelector('[data-testid="pf-answer-textarea"]');
      await cdp.eval(`document.querySelector('[data-testid="pf-answer-textarea"]').value = 'PRIVATE_DRAFT_CANARY_56_REVOKED'`);

      // Revoke member live on the server while dialog is open!
      // Hold the authorized response locally, even if the fetch is subsequently aborted.
      await cdp.eval(`(() => {
        const original = window.fetch.bind(window);
        window.fetch = async (url, opts) => {
          const response = await original(url, opts);
          if (!String(url).endsWith('/process-flow')) return response;
          const payload = await response.text();
          return new Promise((resolve) => {
            window.releaseDelayedFlow = () => resolve(new Response(payload, { headers: {'Content-Type':'application/json'} }));
          });
        };
        document.querySelector('[data-testid="pf-refresh-btn"]').click();
      })()`);
      await cdp.waitForCondition(`typeof window.releaseDelayedFlow === 'function'`);
      const revokeRes = await fetch(
        `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/members/${encodeURIComponent(`mem_member_${lobbyId}`)}/status`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'revoked' }),
        },
      );
      assert.equal(revokeRes.status, 200);
      await cdp.waitForCondition(`!document.querySelector('dialog[open][data-pf-dialog]')`);
      await cdp.eval(`window.releaseDelayedFlow()`);
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Verify dialog closed, draft wiped, and ALL private nodes purged from DOM immediately!
      await cdp.waitForCondition(`!document.querySelector('[data-testid="pf-preflight-dialog"]')`, 8000);
      await cdp.waitForCondition(`document.querySelectorAll('[data-testid^="pf-node-"]').length === 0`, 8000);
      const afterRevokeHtml = await cdp.eval<string>(`document.body.innerHTML`);
      assert.equal(afterRevokeHtml.includes('PRIVATE_DRAFT_CANARY_56_REVOKED'), false, 'Revocation MUST purge open drafts');
      assert.equal(afterRevokeHtml.includes('Project Alpha'), false, 'Revocation MUST purge private project titles');
      assert.equal(afterRevokeHtml.includes('A2 Hosted Review Unit'), false, 'Revocation MUST purge private nodes');

      // (C) Guest session (Anchor B): 0 private nodes/counts/edges & 0px overflow at 390x844
      await cdp.eval(`localStorage.removeItem('agentos.hosted.session')`);
      await cdp.send('Page.navigate', { url: `${hBase}/panel/?lobby=${lobbyId}` });
      await cdp.waitForCondition(`(document.body?.innerText || '').includes('Browse only · $0')`, 12_000);
      const guestHtml = await cdp.eval<string>(`document.body?.innerText || ''`);
      assert.equal(guestHtml.includes('Project Alpha'), false);
      assert.equal(guestHtml.includes('SECRET_PROJ_B'), false);

      await cdp.setViewport(390, 844);
      await new Promise((r) => setTimeout(r, 150));
      const guestOverflow = await cdp.eval<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
      assert.ok(guestOverflow <= 0, `Hosted 390px overflow=${guestOverflow}px`);
      assert.equal(cdp.pageErrors.length, 0, `Hosted page errors: ${cdp.pageErrors.join(' | ')}`);
      assert.equal(cdp.cspViolations.length, 0, `Hosted CSP violations: ${cdp.cspViolations.join(' | ')}`);
    } finally {
      chrome?.cdp.close();
      if (chrome) killProcTree(chrome.proc);
      await hSrv.close();
      hStore.close();
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    }
  });

  // ── Check 5: Cold Bundled Offline Process Flow Replay (V9-06, connect-src 'none', 0 external/XHR/beacon calls) ──
  await check('5. [CANDIDATE-BROWSER] Zero-setup bundled Offline Process Flow Replay (V9-06, connect-src none, 0 external/API calls, 1440x900 & 390x844)', async () => {
    // (A) Validate TypeScript replay library produces closed schema-valid snapshots at every step!
    for (let i = 0; i < OFFLINE_REPLAY_STEPS.length; i++) {
      const snap = buildOfflineProcessFlowReplaySnapshot(createOfflineReplayStateForStep(i));
      const checkSchema = validateProcessFlowSnapshot(snap);
      assert.equal(checkSchema.valid, true, `Replay step ${i} schema errors: ${checkSchema.errors.join('; ')}`);
    }
    const step0 = buildOfflineProcessFlowReplaySnapshot(createOfflineReplayStateForStep(0));
    assert.deepEqual(step0.summary, { waitingForYou: 2, toReview: 2, working: 5, idle: 3, fencedOrStale: 0 });
    const step3 = buildOfflineProcessFlowReplaySnapshot(createOfflineReplayStateForStep(3));
    assert.deepEqual(step3.summary, { waitingForYou: 1, toReview: 2, working: 6, idle: 3, fencedOrStale: 0 });

    // (B) Cold launch bundled proof-pack/process-flow-replay.html in Chromium under strict CSP connect-src 'none'
    const proofDir = join(REPO_ROOT, 'apps', 'website', 'proof-pack');
    const STRICT_REPLAY_CSP =
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'none'; font-src 'self'; media-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";
    const mimeByExt: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
    };

    const replaySrv = createServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?')[0]!;
      const rel = urlPath === '/' ? 'process-flow-replay.html' : urlPath.replace(/^\/+/, '');
      const full = resolve(proofDir, rel);
      if (!full.startsWith(proofDir) || !existsSync(full)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': mimeByExt[extname(full)] ?? 'application/octet-stream',
        'Content-Security-Policy': STRICT_REPLAY_CSP,
        'Cache-Control': 'no-store',
      });
      res.end(readFileSync(full));
    });
    await new Promise<void>((r) => replaySrv.listen(0, '127.0.0.1', () => r()));
    const replayPort = (replaySrv.address() as any).port;
    const replayBase = `http://127.0.0.1:${replayPort}`;

    const tmp = mkdtempSync(join(tmpdir(), 'aos-p56-3-replay-'));
    let chrome: { proc: ChildProcess; cdp: SimpleCdpClient; port: number } | null = null;
    try {
      chrome = await launchChromeCdp(join(tmp, 'profile'));
      const { cdp } = chrome;
      await cdp.send('Network.enable');
      await cdp.setViewport(1440, 900);

      await cdp.send('Page.navigate', { url: `${replayBase}/process-flow-replay.html` });
      await cdp.waitForSelector('[data-testid="offline-process-flow-canvas"]', 10_000);

      // Verify explicit provenance banner & initial 2/2/5/3/0 Anchor A state
      const banner = await cdp.eval<string>(`document.querySelector('[data-testid="pf-replay-banner"]')?.textContent || ''`);
      assert.ok(banner.includes('Replay Fixture · Zero Network · No Live Models'), `Unexpected banner: "${banner}"`);
      assert.ok((await cdp.eval<string>(`document.querySelector('[data-testid="pf-filter-waiting"]')?.textContent || ''`)).includes('2 waiting for you'));
      assert.ok((await cdp.eval<string>(`document.querySelector('[data-testid="pf-filter-review"]')?.textContent || ''`)).includes('2 to review'));
      assert.ok((await cdp.eval<string>(`document.querySelector('[data-testid="pf-filter-working"]')?.textContent || ''`)).includes('5 working'));

      // Step 2: expand +3 cluster interactively
      await cdp.eval(`document.querySelector('[data-testid="pf-cluster-toggle-node:proj_a:op_a3"]').click()`);
      await cdp.waitForSelector('[data-testid="pf-node-node:proj_a:op_c1"]');
      await cdp.waitForSelector('[data-testid="pf-node-node:proj_a:op_c3"]');

      // Step 3: Mark A2 seen interactively (toReview stays 2!)
      await cdp.eval(`document.querySelector('[data-testid="pf-action-mark-seen-node:proj_a:op_a2"]').click()`);
      await cdp.waitForSelector('[data-testid="pf-seen-badge-node:proj_a:op_a2"]');
      assert.ok((await cdp.eval<string>(`document.querySelector('[data-testid="pf-filter-review"]')?.textContent || ''`)).includes('2 to review'));

      // Step 4: Simulated DecisionReceipt on A1 via modal -> 1 waiting, 6 working!
      await cdp.eval(`document.querySelector('[data-testid="pf-action-approve-node:proj_a:op_a1"]').click()`);
      await cdp.waitForSelector('[data-testid="pf-preflight-dialog"][open]');
      await cdp.eval(`document.querySelector('[data-testid="pf-dialog-submit"]').click()`);
      await cdp.waitForCondition(`(document.querySelector('[data-testid="pf-filter-waiting"]')?.textContent || '').includes('1 waiting for you')`);
      assert.ok((await cdp.eval<string>(`document.querySelector('[data-testid="pf-filter-working"]')?.textContent || ''`)).includes('6 working'));

      // Flow <-> Board parity
      await cdp.eval(`document.querySelector('[data-testid="pf-mode-board"]').click()`);
      await cdp.waitForSelector('[data-testid="pf-board-view"]');
      await cdp.eval(`document.querySelector('[data-testid="pf-mode-flow"]').click()`);
      await cdp.waitForSelector('[data-testid="pf-flow-view"]');

      // Step 5: Simulated stream disconnect -> stale banner & disabled mutations
      await cdp.eval(`document.querySelector('[data-testid="pfr-step-4"]').click()`);
      await cdp.waitForSelector('[data-testid="pf-stale-banner"]');
      assert.equal(await cdp.eval<string>(`document.querySelector('[data-testid="offline-process-flow-canvas"]')?.getAttribute('data-stream-freshness')`), 'offline');

      // Assert ZERO inline styles, ZERO overflow at 1440px & 390px, ZERO CSP/console/page errors!
      assert.equal(await cdp.eval<number>(`document.querySelectorAll('[style]').length`), 0);
      const ov1440 = await cdp.eval<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
      assert.ok(ov1440 <= 0, `Replay 1440px overflow=${ov1440}`);
      await cdp.setViewport(390, 844);
      await new Promise((r) => setTimeout(r, 150));
      const ov390 = await cdp.eval<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
      assert.ok(ov390 <= 0, `Replay 390px overflow=${ov390}`);

      // Inspect EVERY browser network request: strictly ONLY local replay HTML/CSS/JS (zero API/XHR/WS/external calls!)
      const allowedUrls = new Set([
        `${replayBase}/process-flow-replay.html`,
        `${replayBase}/process-flow-replay.css`,
        `${replayBase}/process-flow-replay.js`,
      ]);
      const unexpected = cdp.networkRequests.filter((r) => !allowedUrls.has(r.url) && !r.url.startsWith('data:'));
      assert.equal(unexpected.length, 0, `Offline replay made unexpected network requests: ${JSON.stringify(unexpected)}`);
      const apiCalls = cdp.networkRequests.filter((r) => ['XHR', 'Fetch', 'WebSocket', 'EventSource', 'Ping'].includes(r.type));
      assert.equal(apiCalls.length, 0, `Offline replay made forbidden API/beacon calls: ${JSON.stringify(apiCalls)}`);
      assert.equal(cdp.consoleErrors.length, 0, `Replay console errors: ${cdp.consoleErrors.join(' | ')}`);
      assert.equal(cdp.pageErrors.length, 0, `Replay page errors: ${cdp.pageErrors.join(' | ')}`);
      assert.equal(cdp.cspViolations.length, 0, `Replay CSP violations: ${cdp.cspViolations.join(' | ')}`);
    } finally {
      chrome?.cdp.close();
      if (chrome) killProcTree(chrome.proc);
      await new Promise<void>((r) => replaySrv.close(() => r()));
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    }
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed.\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal error in verify-phase56-live-and-cdp:', err);
  process.exit(1);
});
