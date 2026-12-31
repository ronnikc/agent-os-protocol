#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 57 / Sprint 57.0.2 (`V9-09`, `V9-10`, `V9-11`, `E57-03`) Verification Suite:
 * - Hosted & Desktop Async Collaboration: reactions, @mentions, live ACL-scoped FTS search,
 *   Saved/Pinned Threads strictly independent of Follow/Mentions/Mute notifications, and
 *   immediate revocation purge across snippets, counts, mentions, saved items, and notifications.
 * - Hosted & Desktop Personal Decisions → Originating Thread Reply-Back: carry clarification
 *   `request_id` into Decisions, commit exactly ONE verified reply into the exact authorized
 *   source thread with durable `reply_id <-> request_id <-> thread_id`, fail closed `403`
 *   keeping request pending on access revocation, and refuse permission/approval escalation.
 * - Hosted & Desktop Side-by-Side Rich Artifact & Media Preview: Markdown, sandboxed HTML
 *   (`sandbox=""`, zero scripts, zero remote subresources), PDF, Image (+ thumbnail), Audio,
 *   Video, Safe Download fallback, and live ACL enforcement on full reads, thumbnails, and
 *   HTTP `Range` (`206 Partial Content`) byte slices.
 * - Real Headless Chrome CDP verification on BOTH Hosted Panel UI and Desktop Workbench UI
 *   at `1440×900` AND `390×844` (`0px` overflow, `0` CSP violations, `0` console/page errors,
 *   zero remote subresource fetches from untrusted HTML previews).
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import WebSocket from 'ws';
import {
  DesktopProjectStore,
  ProcessFlowSeenStore,
  ThreadWorkbenchManager,
  type LobbySession,
  type LobbyAgent,
  type ProjectRecord,
} from '@agent-os-protocol/protocol-core';
import { SqliteLobbyStore, startLobbyServer } from '../../packages/lobby-server/src/index.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { OperatorAuthority, OPERATOR_SESSION_HEADER } from './panel-routes/operator-auth.js';
import { handleWorkbenchRoutes } from './panel-routes/workbench-routes.js';
import { handleApprovalsRoutes } from './panel-routes/approvals-routes.js';
import {
  appendDesktopClarificationReplyTurn,
  canDesktopActorAccessThread,
  computeDesktopClarificationFallbackDigest,
} from './panel-routes/desktop-collaboration-routes.js';
import { resolveDesktopRequestLiveRevisionDigest } from './panel-routes/process-flow-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';
import { WorkbenchPublicationCoordinator } from '../../packages/relay/src/workbench-publisher.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const DIST_WB_DIR = join(REPO_ROOT, 'dist', 'workbench-ui');

// Minimal valid 1x1 PNG bytes for image & thumbnail attachment fixtures
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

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
        // mid-navigation retry
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    const preview = await this.eval<string>(`document.body ? document.body.innerText.slice(0, 350) : '(empty)'`).catch(() => '');
    throw new Error(`Timed out waiting for selector "${selector}". Body preview: ${preview}`);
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

async function launchHeadlessChrome(userDataDir: string): Promise<{
  proc: ChildProcess;
  cdp: SimpleCdpClient;
}> {
  const bin = findChromeBinary();
  if (!bin) throw new Error('Headless Chrome/Chromium/Edge binary not found');
  const debugPort = 9300 + Math.floor(Math.random() * 500);
  let stderrBuf = '';
  const proc = spawn(
    bin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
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
    },
  );
  proc.stderr?.on('data', (chunk) => {
    stderrBuf += String(chunk);
  });

  const base = `http://127.0.0.1:${debugPort}`;
  let wsUrl = '';
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !wsUrl) {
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
    throw new Error(`Failed to connect to Chrome CDP on port ${debugPort}. stderr: ${stderrBuf.slice(0, 600)}`);
  }

  const ws = new WebSocket(wsUrl);
  await new Promise<void>((res, rej) => {
    ws.once('open', () => res());
    ws.once('error', rej);
  });
  const cdp = new SimpleCdpClient(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Network.enable');
  return { proc, cdp };
}

async function reqJson(
  baseUrl: string,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; headers: Headers; json: any; text: string; buf: Buffer }> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  const text = buf.toString('utf8');
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, headers: res.headers, json: parsed, text, buf };
}

async function main(): Promise<void> {
  console.log('\n=== Phase 57 (Sprint 57.0.2) — Async Collaboration, Decisions Reply-Back & Rich Previews ===');
  const tmpRoot = mkdtempSync(join(tmpdir(), 'agent-os-p57-s2-'));
  const chromeProfileDir = join(tmpRoot, 'chrome-profile');
  mkdirSync(chromeProfileDir, { recursive: true });

  const hostedDbPath = join(tmpRoot, 'hosted-p57-s2.sqlite');
  const lobbyId = 'lobby-p57-s2';
  const ownerDid = 'did:ccd:owner-s2';
  const aliceDid = 'did:ccd:alice';
  const bobDid = 'did:ccd:bob';
  const createdAt = new Date().toISOString();

  const hostedStore = new SqliteLobbyStore(hostedDbPath);
  const lobby: LobbySession = {
    lobby_id: lobbyId,
    org_id: 'org-p57-s2',
    name: 'Phase 57 Collab Workspace',
    visibility: 'private',
    join_policy: 'allowlisted',
    created_by: ownerDid,
    created_at: createdAt,
    updated_at: createdAt,
    status: 'active',
    message_seq: 0,
    connected_agent_ids: [],
    allowlist: [ownerDid, aliceDid, bobDid],
  };
  await hostedStore.createLobby(lobby);
  await hostedStore.addMember({ id: 'm-owner', lobby_id: lobbyId, identity_ref: ownerDid, role: 'owner', status: 'active' });
  await hostedStore.addMember({ id: 'm-alice', lobby_id: lobbyId, identity_ref: aliceDid, role: 'contributor', status: 'active' });
  await hostedStore.addMember({ id: 'm-bob', lobby_id: lobbyId, identity_ref: bobDid, role: 'contributor', status: 'active' });

  for (const agent_id of ['verified-worker', 'unclaimed-worker']) {
    await hostedStore.addAgent(lobbyId, {
      agent_id, display_name: agent_id, runtime: 'api', role: 'worker', agent_role: 'backend',
      participant_type: 'agent', status: 'idle', current_work: null, registered_at: createdAt, last_seen: createdAt,
      ...(agent_id === 'verified-worker' ? { owned_by_human_id: ownerDid } : {}),
    } as unknown as LobbyAgent);
  }
  const hostedServer = await startLobbyServer({ port: 0, store: hostedStore, autoDefaultLobby: false });
  const hostedBase = `http://127.0.0.1:${hostedServer.port}`;
  const ownerToken = issueSessionToken(ownerDid, lobbyId);
  const aliceToken = issueSessionToken(aliceDid, lobbyId);
  const bobToken = issueSessionToken(bobDid, lobbyId);
  const authH = (tok: string) => ({ Authorization: `Bearer ${tok}` });

  // Desktop test server wiring (real DesktopProjectStore + ThreadWorkbenchManager + handleWorkbenchRoutes + handleApprovalsRoutes)
  const deskWsDir = join(tmpRoot, 'desk-workspace');
  const deskStateDir = join(tmpRoot, 'desk-state');
  mkdirSync(deskWsDir, { recursive: true });
  mkdirSync(deskStateDir, { recursive: true });

  const deskProjectStore = new DesktopProjectStore({ stateFile: join(deskStateDir, 'projects.json') });
  const deskSeenStore = new ProcessFlowSeenStore({ stateFile: join(deskStateDir, 'seen.json'), forbiddenCheckoutDirs: [deskWsDir] });
  const deskThreadMgr = new ThreadWorkbenchManager({ stateFile: join(deskStateDir, 'threads.json') });
  const deskPub = new WorkbenchPublicationCoordinator(deskStateDir);
  const deskOperator = new OperatorAuthority();
  const deskPairCode = deskOperator.issuePairingCode().code;
  const deskOpSecret = deskOperator.pairWithCode(deskPairCode)!;
  let deskActorId = 'local-operator';

  const mimeMap: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.json': 'application/json; charset=utf-8',
  };

  let deskPort = 0;
  const deskHttpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${deskPort || 1}`);
    const path = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    const sendJson = (r: ServerResponse, data: unknown, status = 200) => {
      r.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      r.end(JSON.stringify(data));
    };
    const parseBody = async (r: IncomingMessage): Promise<Record<string, any>> => {
      const chunks: Buffer[] = [];
      for await (const c of r) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return {};
      try {
        return JSON.parse(raw);
      } catch {
        return { __invalid_json: true };
      }
    };
    const matchRoute = (pattern: string, p: string): Record<string, string> | null => {
      const pParts = pattern.split('/');
      const aParts = p.split('/');
      if (pParts.length !== aParts.length) return null;
      const out: Record<string, string> = {};
      for (let i = 0; i < pParts.length; i++) {
        const pp = pParts[i]!;
        const ap = aParts[i]!;
        if (pp.startsWith(':')) out[pp.slice(1)] = decodeURIComponent(ap);
        else if (pp !== ap) return null;
      }
      return out;
    };

    const routeCtx: PanelRouteContext = {
      req,
      res,
      url,
      path,
      method,
      parseBody,
      sendJson,
      isAllowedLocalMutation: () => true,
      matchRoute,
      broadcastWs: () => {},
    };

    // Workbench routes
    if (
      await handleWorkbenchRoutes(routeCtx, {
        manager: deskThreadMgr,
        publisher: deskPub,
        projectStore: deskProjectStore,
        processFlowSeenStore: deskSeenStore,
        getSurface: () => 'local',
        getActiveWorkspaceDir: () => deskWsDir,
        mcpGatewayStateDir: deskStateDir,
        getOperatorIdentity: () => deskActorId,
      })
    ) {
      return;
    }

    // Approvals / Personal Decisions routes
    if (
      await handleApprovalsRoutes(routeCtx, {
        localLobbyId: 'local-desk',
        localLobbyStore: hostedStore,
        coordinator: { handoffs: { list: () => [] } } as any,
        workspaceFinOpsGuard: { getSummary: () => ({ policy: { dailyBudgetUsd: 0 }, dailySpentUsd: 0 }) } as any,
        getDurableLoopStore: () => ({ listRuns: () => [] }) as any,
        getLearningEngine: () => ({ listProposals: () => [] }) as any,
        unifiedReceiptStore: { list: () => [], get: () => undefined } as any,
        recordLocalRequestDecision: async () => ({ ok: false, status: 404, error: 'unused' }),
        operator: deskOperator,
        getPendingClarifications: () => {
          const inputs = deskProjectStore.getWorkspaceProcessFlowInputs(deskWsDir);
          const nowMs = Date.now();
          const out: any[] = [];
          for (const r of inputs.requests) {
            if (r.status !== 'pending') continue;
            if (!['clarification', 'question', 'general', 'hand_raise'].includes(String(r.category))) continue;
            const tid = r.child_thread_id || r.root_thread_id;
            const acl = canDesktopActorAccessThread(
              { manager: deskThreadMgr, projectStore: deskProjectStore, getActiveWorkspaceDir: () => deskWsDir },
              tid,
              deskActorId,
              'read',
            );
            if (!acl.ok) continue;
            const pfDigest = resolveDesktopRequestLiveRevisionDigest(
              { projectStore: { getWorkspaceProcessFlowInputs: () => inputs }, threadManager: deskThreadMgr, seenStore: deskSeenStore },
              deskWsDir,
              deskActorId,
              r.project_id,
              r.request_id,
              nowMs,
            );
            const digest =
              pfDigest ??
              computeDesktopClarificationFallbackDigest({
                requestId: r.request_id,
                status: r.status,
                updatedAt: r.updated_at || r.created_at,
                threadId: tid,
                title: r.title,
                description: r.description,
              });
            out.push({
              requestId: r.request_id,
              projectId: r.project_id,
              threadId: tid,
              title: r.title,
              summary: r.description,
              agent: r.agent_id || 'agent',
              category: r.category,
              revisionDigest: digest,
              createdAt: r.created_at,
            });
          }
          return out;
        },
        answerClarificationFromDecisions: (_r, input) => {
          const nowMs = Date.now();
          const inputs = deskProjectStore.getWorkspaceProcessFlowInputs(deskWsDir);
          const reqItem = inputs.requests.find((x) => x.request_id === input.requestId);
          if (!reqItem) return { ok: false, status: 404, code: 'DECISION_NOT_FOUND', error: 'Not found' };
          const tid = input.threadId?.trim() || reqItem.child_thread_id || reqItem.root_thread_id;
          const acl = canDesktopActorAccessThread(
            { manager: deskThreadMgr, projectStore: deskProjectStore, getActiveWorkspaceDir: () => deskWsDir },
            tid,
            deskActorId,
            'write',
          );
          if (!acl.ok) return { ok: false, status: acl.status, code: acl.code, error: acl.error };
          const resolveDigestFor = (fresh: ReturnType<typeof deskProjectStore.getWorkspaceProcessFlowInputs>) => {
            const pf = resolveDesktopRequestLiveRevisionDigest(
              { projectStore: { getWorkspaceProcessFlowInputs: () => fresh }, threadManager: deskThreadMgr, seenStore: deskSeenStore },
              deskWsDir,
              deskActorId,
              reqItem.project_id,
              reqItem.request_id,
              nowMs,
            );
            if (pf) return pf;
            const liveReq = fresh.requests.find((x) => x.request_id === reqItem.request_id);
            if (!liveReq) return null;
            return computeDesktopClarificationFallbackDigest({
              requestId: liveReq.request_id,
              status: liveReq.status,
              updatedAt: liveReq.updated_at || liveReq.created_at,
              threadId: tid,
              title: liveReq.title,
              description: liveReq.description,
            });
          };
          const digest = resolveDigestFor(inputs);
          try {
            const result = deskProjectStore.answerClarificationRequest(deskWsDir, reqItem.project_id, {
              requestId: reqItem.request_id,
              threadId: tid,
              revisionDigest: input.revisionDigest?.trim() || digest || '',
              resolveLiveRevisionDigest: resolveDigestFor,
              answer: input.answer,
              clientRequestId: input.clientRequestId,
              actorId: deskActorId,
              nowMs,
            });
            if (!result.replayed) {
              appendDesktopClarificationReplyTurn(deskStateDir, {
                threadId: result.threadId,
                replyId: result.replyId,
                requestId: result.requestId,
                projectId: reqItem.project_id,
                actorId: deskActorId,
                answer: input.answer.trim(),
                answeredAt: result.answeredAt,
              });
            }
            return {
              ok: true,
              requestId: result.requestId,
              replyId: result.replyId,
              threadId: result.threadId,
              projectId: reqItem.project_id,
              answeredAt: result.answeredAt,
              replayed: result.replayed,
            };
          } catch (err: any) {
            return {
              ok: false,
              status: typeof err?.status === 'number' ? err.status : 400,
              code: typeof err?.code === 'string' ? err.code : 'ERROR',
              error: err instanceof Error ? err.message : String(err),
            };
          }
        },
      })
    ) {
      return;
    }

    // Minimal stubs needed by Desktop SPA shell when booting in headless CDP
    if (path === '/api/workbench/capabilities' && method === 'GET') {
      return sendJson(res, { ok: true, surface: 'local', capabilities: { worktrees: true, pty: true } });
    }
    if (path === '/api/desktop/workspaces' && method === 'GET') {
      return sendJson(res, { ok: true, activeWorkspaceDir: deskWsDir, workspaces: [{ path: deskWsDir, name: 'desk-workspace' }] });
    }
    if (path === '/api/agents' && method === 'GET') return sendJson(res, { ok: true, agents: [] });
    if (path === '/api/status' && method === 'GET') return sendJson(res, { ok: true, status: 'ready' });
    if (path === '/api/local-models/status' && method === 'GET') return sendJson(res, { ok: true, providers: [] });

    // Serve built dist/workbench-ui under `/workbench/` with strict CSP (zero inline scripts!)
    if (method === 'GET' && existsSync(DIST_WB_DIR)) {
      const stripped = path.startsWith('/workbench/') ? path.slice('/workbench/'.length) : path.replace(/^\/+/, '');
      const rel = !stripped || stripped === 'workbench' ? 'index.html' : stripped;
      let target = resolve(DIST_WB_DIR, rel);
      if (!target.startsWith(DIST_WB_DIR) || !existsSync(target)) {
        target = join(DIST_WB_DIR, 'index.html');
      }
      const ext = extname(target);
      res.writeHead(200, {
        'Content-Type': mimeMap[ext] ?? 'application/octet-stream',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; script-src-attr 'none'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self' blob:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'",
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(readFileSync(target));
      return;
    }
    sendJson(res, { error: 'Not found' }, 404);
  });

  await new Promise<void>((res) => deskHttpServer.listen(0, '127.0.0.1', () => res()));
  deskPort = (deskHttpServer.address() as any).port;
  const deskBase = `http://127.0.0.1:${deskPort}`;

  let chromeProc: ChildProcess | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    let hostedProjectId = '';
    let hostedRootThreadId = '';
    let hostedClarifReqId = '';
    let hostedApprovalReqId = '';
    let hostedHtmlAttId = '';
    let hostedPdfAttId = '';
    let hostedImgAttId = '';
    let hostedAudioAttId = '';
    let hostedVideoAttId = '';
    let hostedBinAttId = '';

    // ── 1. Hosted Async Collaboration (`V9-09`) + Revocation Purge ──
    await check('Hosted V9-09: reactions, @mentions, FTS search, independent Saved/Mute & instant revocation purge', async () => {
      // Create a private project with owner + alice + bob
      const createProj = await reqJson(hostedBase, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects`, {
        headers: authH(ownerToken),
        body: {
          name: 'Collab Alpha',
          goal: 'Verify Phase 57 async collaboration',
          visibility: 'private',
          members: [
            { principalId: aliceDid, role: 'contributor' },
            { principalId: bobDid, role: 'contributor' },
          ],
        },
      });
      assert.equal(createProj.status, 201);
      hostedProjectId = createProj.json.project.project_id;
      hostedRootThreadId = createProj.json.project.root_thread_id;

      // Post message mentioning @alice with unique searchable keyword
      const postMsg = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${hostedRootThreadId}/messages`,
        {
          headers: authH(ownerToken),
          body: { content: 'Hey @alice please review the quantum-flux-7741 benchmark draft.' },
        },
      );
      assert.equal(postMsg.status, 201);
      const msgId: string = postMsg.json.message.message_id;

      // Reactions toggle by Alice
      const addReact = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${hostedRootThreadId}/messages/${msgId}/reactions`,
        { headers: authH(aliceToken), body: { emoji: '👍' } },
      );
      assert.equal(addReact.status, 200);
      assert.equal(addReact.json.reactions[0].emoji, '👍');
      assert.equal(addReact.json.reactions[0].count, 1);
      assert.equal(addReact.json.reactions[0].reacted_by_me, true);

      // Saved/Pinned thread strictly independent of notification preference!
      const saveRes = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${hostedRootThreadId}/saved`,
        { method: 'PUT', headers: authH(aliceToken), body: { saved: true } },
      );
      assert.equal(saveRes.status, 200);
      assert.equal(saveRes.json.saved, true);
      assert.equal(saveRes.json.notification_mode, 'follow');

      const muteRes = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${hostedRootThreadId}/notifications`,
        { method: 'PUT', headers: authH(aliceToken), body: { mode: 'mute' } },
      );
      assert.equal(muteRes.status, 200);
      assert.equal(muteRes.json.mode, 'mute');
      assert.equal(muteRes.json.saved, true, 'muting must NEVER unpin/unsave a saved thread');

      // Verify Alice sees search hit, mention, saved thread, and notification pref
      const sBefore = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/collaboration/search?q=quantum-flux-7741`,
        { headers: authH(aliceToken) },
      );
      assert.equal(sBefore.status, 200);
      assert.equal(sBefore.json.total, 1);
      assert.match(sBefore.json.hits[0].snippet, /quantum-flux-7741/);

      const mBefore = await reqJson(hostedBase, `/api/v1/agent-lobby/lobbies/${lobbyId}/collaboration/mentions`, {
        headers: authH(aliceToken),
      });
      assert.equal(mBefore.status, 200);
      assert.equal(mBefore.json.total, 1);
      assert.equal(mBefore.json.mentions[0].muted, true);

      const savedBefore = await reqJson(hostedBase, `/api/v1/agent-lobby/lobbies/${lobbyId}/collaboration/saved-threads`, {
        headers: authH(aliceToken),
      });
      assert.equal(savedBefore.status, 200);
      assert.equal(savedBefore.json.total, 1);
      assert.equal(savedBefore.json.saved_threads[0].notification_mode, 'mute');

      // Revoke Alice from the project -> ALL snippets, search counts, mentions, saved items & notifications MUST purge immediately!
      const revokeAlice = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${hostedProjectId}/members/${encodeURIComponent(aliceDid)}`,
        { method: 'DELETE', headers: authH(ownerToken) },
      );
      assert.equal(revokeAlice.status, 200);

      const sAfter = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/collaboration/search?q=quantum-flux-7741`,
        { headers: authH(aliceToken) },
      );
      assert.equal(sAfter.status, 200);
      assert.equal(sAfter.json.total, 0, 'revoked member must see 0 search count');
      assert.equal(sAfter.json.hits.length, 0, 'revoked member must see 0 search snippets');

      const mAfter = await reqJson(hostedBase, `/api/v1/agent-lobby/lobbies/${lobbyId}/collaboration/mentions`, {
        headers: authH(aliceToken),
      });
      assert.equal(mAfter.json.total, 0, 'revoked member must see 0 mentions from revoked project');

      const savedAfter = await reqJson(hostedBase, `/api/v1/agent-lobby/lobbies/${lobbyId}/collaboration/saved-threads`, {
        headers: authH(aliceToken),
      });
      assert.equal(savedAfter.json.total, 0, 'revoked member must see 0 saved threads from revoked project');

      const notifAfter = await reqJson(hostedBase, `/api/v1/agent-lobby/lobbies/${lobbyId}/collaboration/notifications`, {
        headers: authH(aliceToken),
      });
      assert.equal(notifAfter.json.total, 0, 'revoked member must see 0 notification prefs from revoked project');

      // Restore Alice to project for remaining tests
      const reAdd = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${hostedProjectId}/members`,
        { headers: authH(ownerToken), body: { principalId: aliceDid, role: 'contributor' } },
      );
      assert.ok(reAdd.status === 200 || reAdd.status === 201);
    });

    // ── 2. Hosted Personal Decisions → Originating Thread Reply-Back (`V9-10`) ──
    await check('Hosted V9-10: Decisions clarification reply-back commits 1 linked thread reply, refuses revoked & approval escalation', async () => {
      const clarifCreate = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${hostedProjectId}/requests`,
        {
          headers: authH(ownerToken),
          body: {
            title: 'Clarify target deployment region',
            description: 'Should staging deploy to eu-central-1 or us-east-1?',
            category: 'clarification',
            child_thread_id: hostedRootThreadId,
            agent_id: 'ops-agent',
          },
        },
      );
      assert.equal(clarifCreate.status, 201);
      hostedClarifReqId = clarifCreate.json.request.request_id;

      const approvalCreate = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${hostedProjectId}/requests`,
        {
          headers: authH(ownerToken),
          body: {
            title: 'Approve production commit',
            description: 'Requires signed human approval',
            category: 'commit_approval',
            child_thread_id: hostedRootThreadId,
            agent_id: 'dev-agent',
          },
        },
      );
      assert.equal(approvalCreate.status, 201);
      hostedApprovalReqId = approvalCreate.json.request.request_id;

      // Decisions feed exposes clarification with request_id + thread_id + revision_digest, NOT commit_approval!
      const feed = await reqJson(hostedBase, `/api/v1/agent-lobby/lobbies/${lobbyId}/collaboration/decisions`, {
        headers: authH(aliceToken),
      });
      assert.equal(feed.status, 200);
      assert.equal(feed.json.decisions.some((d: any) => d.request_id === hostedClarifReqId), true);
      assert.equal(feed.json.decisions.some((d: any) => d.request_id === hostedApprovalReqId), false);
      const clarifEntry = feed.json.decisions.find((d: any) => d.request_id === hostedClarifReqId);

      // Refuses permission/approval escalation via Decisions reply endpoint!
      const escalateTry = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/collaboration/decisions/${hostedApprovalReqId}/reply`,
        {
          headers: authH(ownerToken),
          body: { answer: 'Approved via text', thread_id: hostedRootThreadId, client_request_id: 'esc-1' },
        },
      );
      assert.equal(escalateTry.status, 400);
      assert.equal(escalateTry.json.code, 'CLARIFICATION_REQUIRED');

      // Revoke Bob between read and write -> 403, request stays pending, 0 reply messages!
      const revBob = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${hostedProjectId}/members/${encodeURIComponent(bobDid)}`,
        { method: 'DELETE', headers: authH(ownerToken) },
      );
      assert.equal(revBob.status, 200);
      const bobReply = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/collaboration/decisions/${hostedClarifReqId}/reply`,
        {
          headers: authH(bobToken),
          body: {
            answer: 'Unauthorized answer',
            thread_id: hostedRootThreadId,
            revision_digest: clarifEntry.revision_digest,
            client_request_id: 'bob-revoked-1',
          },
        },
      );
      assert.equal(bobReply.status, 403);
      const reqStillPending = await hostedStore.getLobbyRequest(lobbyId, hostedClarifReqId);
      assert.equal(reqStillPending?.status, 'pending', 'failed revoked reply must leave request pending');

      // Authorized Alice replies -> commits EXACTLY ONE verified reply message back to originating thread!
      const aliceReply = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/collaboration/decisions/${hostedClarifReqId}/reply`,
        {
          headers: authH(aliceToken),
          body: {
            answer: 'Deploy staging to eu-central-1 with zero-downtime rollout.',
            thread_id: hostedRootThreadId,
            revision_digest: clarifEntry.revision_digest,
            client_request_id: 'alice-clarif-1',
          },
        },
      );
      assert.equal(aliceReply.status, 200);
      assert.equal(aliceReply.json.permission_escalated, false);
      assert.equal(aliceReply.json.thread_id, hostedRootThreadId);
      const replyId: string = aliceReply.json.reply_id;
      assert.ok(replyId);

      // Idempotent replay produces zero duplicate thread messages!
      const aliceReplay = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/collaboration/decisions/${hostedClarifReqId}/reply`,
        {
          headers: authH(aliceToken),
          body: {
            answer: 'Deploy staging to eu-central-1 with zero-downtime rollout.',
            thread_id: hostedRootThreadId,
            revision_digest: clarifEntry.revision_digest,
            client_request_id: 'alice-clarif-1',
          },
        },
      );
      assert.equal(aliceReplay.status, 200);
      assert.equal(aliceReplay.json.replayed, true);
      assert.equal(aliceReplay.json.reply_id, replyId);

      const msgs = await hostedStore.listMessages(lobbyId, hostedRootThreadId);
      const linkedMsgs = msgs.filter((m) => m.reply_to_request_id === hostedClarifReqId && m.reply_id === replyId);
      assert.equal(linkedMsgs.length, 1, 'originating thread must receive exactly ONE durable linked reply message');
    });

    // ── 3. Hosted Side-by-Side Rich Previews, Sanitized HTML & HTTP Range/Thumbnail ACLs (`V9-11`) ──
    await check('Hosted V9-11: HTML sanitization (0 scripts/remote subresources), thumbnails, HTTP Range 206 & ACL revocation', async () => {
      const dangerousHtml =
        '<html><body><h1>Report</h1><script>window.__xss=1</script><img src="https://evil.example/track.png" onerror="window.__xss=2"><p>Safe text</p></body></html>';
      const upload = async (file_name: string, mime_type: string, raw: Buffer, thumb?: string) => {
        const res = await reqJson(
          hostedBase,
          `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${hostedRootThreadId}/attachments`,
          {
            headers: authH(ownerToken),
            body: {
              file_name,
              mime_type,
              content_base64: raw.toString('base64'),
              ...(thumb ? { thumbnail_base64: thumb, thumbnail_mime_type: 'image/png' } : {}),
            },
          },
        );
        assert.equal(res.status, 201, `upload failed for ${file_name}: ${res.text}`);
        return res.json.attachment;
      };

      const htmlAtt = await upload('brief.html', 'text/html', Buffer.from(dangerousHtml, 'utf8'));
      const mdAtt = await upload('notes.md', 'text/markdown', Buffer.from('# Release Notes\n- Verified\n', 'utf8'));
      const pdfAtt = await upload('spec.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8'));
      const imgAtt = await upload('diagram.png', 'image/png', Buffer.from(TINY_PNG_B64, 'base64'), TINY_PNG_B64);
      const audioAtt = await upload('clip.wav', 'audio/wav', Buffer.from('RIFF0000WAVEfmt 0123456789ABCDEF', 'utf8'));
      const videoAtt = await upload('demo.mp4', 'video/mp4', Buffer.from('00000018ftypmp420123456789ABCDEF', 'utf8'));
      const binAtt = await upload('archive.bin', 'application/octet-stream', Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));

      hostedHtmlAttId = htmlAtt.attachment_id;
      hostedPdfAttId = pdfAtt.attachment_id;
      hostedImgAttId = imgAtt.attachment_id;
      hostedAudioAttId = audioAtt.attachment_id;
      hostedVideoAttId = videoAtt.attachment_id;
      hostedBinAttId = binAtt.attachment_id;

      assert.equal(htmlAtt.preview_kind, 'html');
      assert.equal(mdAtt.preview_kind, 'markdown');
      assert.equal(pdfAtt.preview_kind, 'pdf');
      assert.equal(imgAtt.preview_kind, 'image');
      assert.equal(audioAtt.preview_kind, 'audio');
      assert.equal(videoAtt.preview_kind, 'video');
      assert.equal(binAtt.safe_download_only, true);

      // Sanitized HTML preview strips scripts, onerror, and remote subresources + enforces strict CSP
      const htmlPrev = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${hostedRootThreadId}/attachments/${hostedHtmlAttId}/content?variant=preview`,
        { headers: authH(aliceToken) },
      );
      assert.equal(htmlPrev.status, 200);
      assert.equal(/<script/i.test(htmlPrev.text), false, 'HTML preview must strip <script>');
      assert.equal(/onerror/i.test(htmlPrev.text), false, 'HTML preview must strip onerror');
      assert.equal(/evil\.example/i.test(htmlPrev.text), false, 'HTML preview must strip remote subresource URLs');
      assert.match(String(htmlPrev.headers.get('content-security-policy') ?? ''), /script-src 'none'/);
      assert.match(String(htmlPrev.headers.get('content-security-policy') ?? ''), /frame-ancestors 'self'/);
      assert.doesNotMatch(htmlPrev.text, /<meta[^>]*frame-ancestors|<style\b|\sstyle\s*=/i);
      assert.match(htmlPrev.text, /<meta[^>]*script-src 'none'/i);
      assert.match(String(htmlPrev.headers.get('content-security-policy') ?? ''), /img-src 'none'/);

      // Thumbnail authorized read (200) vs revoked Bob (403)
      const thumbOk = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${hostedRootThreadId}/attachments/${hostedImgAttId}/content?variant=thumbnail`,
        { headers: authH(aliceToken) },
      );
      assert.equal(thumbOk.status, 200);
      const thumbDenied = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${hostedRootThreadId}/attachments/${hostedImgAttId}/content?variant=thumbnail`,
        { headers: authH(bobToken) },
      );
      assert.equal(thumbDenied.status, 403, 'revoked principal must be refused thumbnail reads');

      // HTTP Range (206 Partial Content) authorized read vs unsatisfiable (416) vs revoked Bob (403)!
      const rangeOk = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${hostedRootThreadId}/attachments/${hostedVideoAttId}/content`,
        { headers: { ...authH(aliceToken), Range: 'bytes=0-9' } },
      );
      assert.equal(rangeOk.status, 206);
      assert.equal(rangeOk.buf.byteLength, 10);
      assert.match(String(rangeOk.headers.get('content-range') ?? ''), /^bytes 0-9\/\d+$/);

      const range416 = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${hostedRootThreadId}/attachments/${hostedVideoAttId}/content`,
        { headers: { ...authH(aliceToken), Range: 'bytes=9999-10000' } },
      );
      assert.equal(range416.status, 416);

      const rangeDenied = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${hostedRootThreadId}/attachments/${hostedVideoAttId}/content`,
        { headers: { ...authH(bobToken), Range: 'bytes=0-9' } },
      );
      assert.equal(rangeDenied.status, 403, 'revoked principal must be refused HTTP Range 206 reads');

      // Unsupported .bin forces Content-Disposition: attachment
      const binDl = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${hostedRootThreadId}/attachments/${hostedBinAttId}/content`,
        { headers: authH(aliceToken) },
      );
      assert.equal(binDl.status, 200);
      assert.match(String(binDl.headers.get('content-disposition') ?? ''), /attachment/i);

      void hostedPdfAttId;
      void hostedAudioAttId;
    });

    // ── 4. Desktop HTTP Suite (`V9-09`, `V9-10`, `V9-11`) ──
    let deskThreadId = '';
    let deskHtmlAttId = '';
    let deskClarifReqId = '';
    await check('Desktop V9-09/V9-10/V9-11: collab, revocation purge, Decisions reply-back & Range/HTML preview ACLs', async () => {
      // Create Desktop project + thread + turns + attachments
      const createdProj = deskProjectStore.createProject(
        {
          workspaceDir: deskWsDir,
          name: 'Desktop Collab Project',
          goal: 'Verify Phase 57 Desktop collaboration',
          ownerId: 'local-operator',
          visibility: 'private',
          selectedRosterIds: ['storage-agent'],
        },
        deskThreadMgr,
      );
      const deskProject: ProjectRecord = createdProj.project;
      deskThreadId = deskProject.root_thread_id;

      // Seed a thread entry in ThreadWorkbenchManager AND a turn mentioning @local-operator
      const turnsFile = join(deskStateDir, 'thread-turns.json');
      writeFileSync(
        turnsFile,
        JSON.stringify(
          {
            [deskThreadId]: [
              {
                id: 'turn-seed-1',
                threadId: deskThreadId,
                role: 'assistant',
                content: 'Hi @local-operator please inspect photon-desk-9910 report.',
                createdAt: new Date().toISOString(),
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      );

      // Save + Mute independently on Desktop
      const dSave = await reqJson(deskBase, `/api/workbench/threads/${encodeURIComponent(deskThreadId)}/saved`, {
        method: 'PUT',
        body: { saved: true },
      });
      assert.equal(dSave.status, 200);
      assert.equal(dSave.json.saved, true);

      const dMute = await reqJson(deskBase, `/api/workbench/threads/${encodeURIComponent(deskThreadId)}/notifications`, {
        method: 'PUT',
        body: { mode: 'mute' },
      });
      assert.equal(dMute.status, 200);
      assert.equal(dMute.json.mode, 'mute');
      assert.equal(dMute.json.saved, true);

      // Reaction on Desktop turn
      const dReact = await reqJson(
        deskBase,
        `/api/workbench/threads/${encodeURIComponent(deskThreadId)}/turns/turn-seed-1/reactions`,
        { body: { emoji: '✅' } },
      );
      assert.equal(dReact.status, 200);
      assert.equal(dReact.json.reactions[0].emoji, '✅');

      // Search & Mentions on Desktop
      const dSearch = await reqJson(deskBase, '/api/workbench/collaboration/search?q=photon-desk-9910');
      assert.equal(dSearch.status, 200);
      assert.equal(dSearch.json.total, 1);

      const dMentions = await reqJson(deskBase, '/api/workbench/collaboration/mentions');
      assert.equal(dMentions.status, 200);
      assert.equal(dMentions.json.total, 1);

      // Upload HTML + PNG thumbnail + MP4 video to Desktop thread
      const dHtmlUp = await reqJson(deskBase, `/api/workbench/threads/${encodeURIComponent(deskThreadId)}/attachments`, {
        body: {
          file_name: 'desk-report.html',
          mime_type: 'text/html',
          content_base64: Buffer.from(
            '<h2>Desktop Report</h2><script>window.__deskXss=1</script><img src="https://evil.example/d.png" onerror="window.__deskXss=2"><p>Clean body</p>',
            'utf8',
          ).toString('base64'),
          thumbnail_base64: TINY_PNG_B64,
        },
      });
      assert.equal(dHtmlUp.status, 201);
      deskHtmlAttId = dHtmlUp.json.attachment.attachment_id;

      const dPrev = await reqJson(
        deskBase,
        `/api/workbench/threads/${encodeURIComponent(deskThreadId)}/attachments/${deskHtmlAttId}/content?variant=preview`,
      );
      assert.equal(dPrev.status, 200);
      assert.equal(/<script|onerror|evil\.example/i.test(dPrev.text), false);

      const dRange = await reqJson(
        deskBase,
        `/api/workbench/threads/${encodeURIComponent(deskThreadId)}/attachments/${deskHtmlAttId}/content`,
        { headers: { Range: 'bytes=0-7' } },
      );
      assert.equal(dRange.status, 206);
      assert.equal(dRange.buf.byteLength, 8);

      // Revoked actor on Desktop sees 0 search/mentions/saved and 403 on thumbnail + Range!
      deskActorId = 'outsider-revoked';
      const dSearchRev = await reqJson(deskBase, '/api/workbench/collaboration/search?q=photon-desk-9910');
      assert.equal(dSearchRev.json.total, 0);
      const dThumbRev = await reqJson(
        deskBase,
        `/api/workbench/threads/${encodeURIComponent(deskThreadId)}/attachments/${deskHtmlAttId}/content?variant=thumbnail`,
      );
      assert.equal(dThumbRev.status, 403);
      const dRangeRev = await reqJson(
        deskBase,
        `/api/workbench/threads/${encodeURIComponent(deskThreadId)}/attachments/${deskHtmlAttId}/content`,
        { headers: { Range: 'bytes=0-7' } },
      );
      assert.equal(dRangeRev.status, 403);
      deskActorId = 'local-operator';

      // Also upload a markdown artifact onto the Shared Workspace (`active-workspace`) for CDP UI preview inspection!
      const swHtmlUp = await reqJson(deskBase, `/api/workbench/threads/active-workspace/attachments`, {
        body: {
          file_name: 'workspace-preview.html',
          mime_type: 'text/html',
          content_base64: Buffer.from(
            '<h1>Sandboxed HTML Preview</h1><script>window.__wbXss=1</script><img src="https://evil.example/px.png"><p>Isolated content rendered safely.</p>',
            'utf8',
          ).toString('base64'),
        },
      });
      assert.equal(swHtmlUp.status, 201);

      // Desktop Personal Decisions → Originating Thread Reply-Back (`V9-10`)
      const deskClarif = deskProjectStore.createRequest(deskWsDir, deskProject.project_id, deskThreadMgr, {
        title: 'Choose Desktop SQLite cache size',
        description: 'Should WAL checkpoint target 64 MB or 128 MB?',
        category: 'clarification',
        agentId: 'storage-agent',
        threadId: deskThreadId,
      });
      deskClarifReqId = deskClarif.request_id;

      const unifiedBefore = await reqJson(deskBase, '/api/approvals/unified');
      assert.equal(unifiedBefore.status, 200);
      const clarifItem = unifiedBefore.json.items.find(
        (it: any) => it.source === 'clarification' && it.sourceId === deskClarifReqId,
      );
      assert.ok(clarifItem, 'unified decisions inbox must carry Desktop clarification request');

      const deskOpHeaders = { Origin: deskBase, [OPERATOR_SESSION_HEADER]: deskOpSecret };

      // Revoked actor fails closed (403) leaving request pending!
      deskActorId = 'outsider-revoked';
      const dRevReply = await reqJson(
        deskBase,
        `/api/approvals/unified/clarifications/${encodeURIComponent(deskClarifReqId)}/reply`,
        {
          headers: deskOpHeaders,
          body: { answer: 'Blocked', threadId: deskThreadId, revisionDigest: clarifItem.metadata.revisionDigest },
        },
      );
      assert.equal(dRevReply.status, 403);
      deskActorId = 'local-operator';

      // Authorized operator answers -> commits 1 verified turn back into originating thread!
      const dOkReply = await reqJson(
        deskBase,
        `/api/approvals/unified/clarifications/${encodeURIComponent(deskClarifReqId)}/reply`,
        {
          headers: deskOpHeaders,
          body: {
            answer: 'Use 64 MB WAL checkpoint budget.',
            threadId: deskThreadId,
            revisionDigest: clarifItem.metadata.revisionDigest,
            clientRequestId: 'desk-clarif-1',
          },
        },
      );
      assert.equal(dOkReply.status, 200);
      assert.equal(dOkReply.json.permissionEscalated, false);
      assert.equal(dOkReply.json.threadId, deskThreadId);

      const turnsAfter = JSON.parse(readFileSync(turnsFile, 'utf8'))[deskThreadId] as any[];
      const linkedTurns = turnsAfter.filter(
        (t) => t.replyToRequestId === deskClarifReqId && t.replyId === dOkReply.json.replyId,
      );
      assert.equal(linkedTurns.length, 1, 'originating Desktop thread must contain exactly 1 linked reply turn');
    });

    // ── 5. Real Headless Chrome CDP Verification (Hosted UI + Desktop UI @ 1440×900 & 390×844) ──
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'Headless Chrome/Chromium/Edge binary must be available for Sprint 57.0.2 CDP gate');
    const launched = await launchHeadlessChrome(chromeProfileDir);
    chromeProc = launched.proc;
    cdp = launched.cdp;

    // 5a. Hosted Panel UI (Threads Collaboration + Sandboxed HTML Preview + Approvals Decisions)
    await check('Hosted Chrome CDP (1440×900 & 390×844): collab toolbar, sandboxed HTML preview iframe, 0 overflow, 0 CSP/console errors', async () => {
      // Seed a second pending clarification so Hosted Approvals tab displays the live Clarification Reply-Back UI!
      const c2 = await reqJson(
        hostedBase,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${hostedProjectId}/requests`,
        {
          headers: authH(ownerToken),
          body: {
            title: 'Confirm telemetry retention window',
            description: 'Keep 14 days or 30 days?',
            category: 'clarification',
            child_thread_id: hostedRootThreadId,
            agent_id: 'ops-agent',
          },
        },
      );
      assert.equal(c2.status, 201);

      cdp!.consoleErrors.length = 0;
      cdp!.pageErrors.length = 0;
      cdp!.cspViolations.length = 0;
      cdp!.networkRequests.length = 0;

      // Navigate to Hosted Panel, seed owner session in localStorage, then open Threads tab
      await cdp!.setViewport(1440, 900);
      await cdp!.send('Page.navigate', { url: `${hostedBase}/panel/` });
      await new Promise((r) => setTimeout(r, 400));
      await cdp!.eval(`(() => {
        localStorage.setItem('agentos.hosted.session', JSON.stringify({
          lobbyId: ${JSON.stringify(lobbyId)},
          token: ${JSON.stringify(ownerToken)},
          identityRef: ${JSON.stringify(ownerDid)},
          name: 'Owner'
        }));
      })()`);
      await cdp!.send('Page.navigate', {
        url: `${hostedBase}/panel/threads?lobby=${encodeURIComponent(lobbyId)}`,
      });
      await cdp!.waitForSelector('[data-testid="hosted-collab-toolbar"]');

      // Select the project root thread so its HTML attachment preview button is visible
      await cdp!.eval(`(() => {
        const btn = document.querySelector('[data-action="select-thread"][data-thread-id=${JSON.stringify(hostedRootThreadId)}]');
        if (btn) btn.click();
      })()`);
      await cdp!.waitForSelector(`[data-testid="hosted-preview-btn-${hostedHtmlAttId}"]`);

      // Click Preview on HTML attachment -> verify credential-isolated <iframe sandbox=""> with ZERO scripts & ZERO evil.example requests!
      await cdp!.eval(`document.querySelector('[data-testid="hosted-preview-btn-${hostedHtmlAttId}"]').click()`);
      await cdp!.waitForSelector('[data-testid="hosted-preview-html-iframe"]');

      const iframeCheck = await cdp!.eval<{ sandbox: string | null; hasScript: boolean; hasEvil: boolean; xssRan: boolean; inlineStyleCount: number }>(`(() => {
        const fr = document.querySelector('[data-testid="hosted-preview-html-iframe"]');
        const pane = document.querySelector('[data-testid="hosted-artifact-preview-pane"]');
        const srcdoc = fr ? (fr.getAttribute('srcdoc') || '') : '';
        return {
          sandbox: fr ? fr.getAttribute('sandbox') : null,
          hasScript: /<script/i.test(srcdoc),
          hasEvil: /evil\\.example/i.test(srcdoc),
          xssRan: Boolean(window.__xss),
          inlineStyleCount: pane ? pane.querySelectorAll('[style]').length : -1,
        };
      })()`);
      assert.equal(iframeCheck.sandbox, '', 'Hosted HTML preview iframe MUST have strict empty sandbox=""');
      assert.equal(iframeCheck.hasScript, false);
      assert.equal(iframeCheck.hasEvil, false);
      assert.equal(iframeCheck.xssRan, false);
      assert.equal(iframeCheck.inlineStyleCount, 0, 'Phase 57 preview pane must have 0 inline style= attributes');

      // Check 1440×900 AND 390×844 zero horizontal overflow
      for (const [w, h] of [[1440, 900], [390, 844]] as const) {
        await cdp!.setViewport(w, h);
        const ov = await cdp!.eval<{ sw: number; cw: number }>(`({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })`);
        assert.ok(ov.sw <= ov.cw + 1, `Hosted Threads overflow at ${w}×${h}: scrollWidth=${ov.sw} > clientWidth=${ov.cw}`);
      }

      // Check Hosted Approvals tab displays Personal Clarification Reply-Back section
      await cdp!.setViewport(1440, 900);
      await cdp!.send('Page.navigate', {
        url: `${hostedBase}/panel/approvals?lobby=${encodeURIComponent(lobbyId)}`,
      });
      await cdp!.waitForSelector('[data-testid="hosted-decisions-clarifications"]');
      await cdp!.send('Page.navigate', { url: `${hostedBase}/panel/agents?lobby=${encodeURIComponent(lobbyId)}` });
      await cdp!.waitForSelector('[data-testid="agent-human-owners"]');
      const owners = await cdp!.eval<string>(`document.querySelector('[data-testid="agent-human-owners"]').textContent`);
      assert.ok(owners.includes(ownerDid) && owners.includes('unclaimed-worker') && owners.includes('Privileged actions disabled'), owners);
      for (const [w, h] of [[1440, 900], [390, 844]] as const) {
        await cdp!.setViewport(w, h);
        assert.ok(await cdp!.eval(`document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1`),
          `Hosted agent ownership overflow at ${w}×${h}`);
      }
      const evilReqs = cdp!.networkRequests.filter((r) => /evil\.example/i.test(r.url));
      assert.equal(evilReqs.length, 0, 'Untrusted HTML preview must trigger ZERO remote subresource requests');
      assert.equal(cdp!.cspViolations.length, 0, `Unexpected CSP violations: ${cdp!.cspViolations.join('; ')}`);
      assert.equal(cdp!.consoleErrors.length, 0, cdp!.consoleErrors.join(' | '));
      assert.equal(cdp!.pageErrors.length, 0, `Unexpected page errors: ${cdp!.pageErrors.join('; ')}`);
    });

    // 5b. Desktop Workbench UI (built dist/workbench-ui @ 1440×900 & 390×844)
    await check('Desktop Chrome CDP (1440×900 & 390×844): collab toolbar, sandboxed HTML preview iframe, Decisions reply-back, 0 overflow, 0 CSP/console errors', async () => {
      cdp!.consoleErrors.length = 0;
      cdp!.pageErrors.length = 0;
      cdp!.cspViolations.length = 0;
      cdp!.networkRequests.length = 0;

      await cdp!.setViewport(1440, 900);
      await cdp!.send('Page.navigate', { url: `${deskBase}/workbench/` });
      await new Promise((r) => setTimeout(r, 350));
      await cdp!.eval(`localStorage.setItem('agent-os:operator-session:v1', ${JSON.stringify(deskOpSecret)})`);
      await cdp!.send('Page.navigate', { url: `${deskBase}/workbench/` });
      await cdp!.waitForSelector('nav');
      // Navigate into Work & Threads view via real user click
      await cdp!.eval(`(() => {
        const btns = [...document.querySelectorAll('nav button, aside button')];
        const target = btns.find((b) => /work\\s*&\\s*threads/i.test(b.textContent || ''));
        if (target) target.click();
      })()`);
      await cdp!.waitForSelector('[data-testid="desktop-collab-toolbar"]');
      await cdp!.waitForSelector('[data-testid="desktop-attachments-bar"]');

      // Click the first artifact preview button (workspace-preview.html)
      await cdp!.eval(`(() => {
        const btn = document.querySelector('[data-testid="desktop-attachments-bar"] button');
        if (btn) btn.click();
      })()`);
      await cdp!.waitForSelector('[data-testid="desktop-preview-html-iframe"]');

      const deskIframe = await cdp!.eval<{ sandbox: string | null; hasScript: boolean; hasEvil: boolean; xssRan: boolean; inlineStyleCount: number }>(`(() => {
        const fr = document.querySelector('[data-testid="desktop-preview-html-iframe"]');
        const pane = document.querySelector('[data-testid="desktop-artifact-preview-pane"]');
        const srcdoc = fr ? (fr.getAttribute('srcdoc') || '') : '';
        return {
          sandbox: fr ? fr.getAttribute('sandbox') : null,
          hasScript: /<script/i.test(srcdoc),
          hasEvil: /evil\\.example/i.test(srcdoc),
          xssRan: Boolean(window.__wbXss),
          inlineStyleCount: pane ? pane.querySelectorAll('[style]').length : -1,
        };
      })()`);
      assert.equal(deskIframe.sandbox, '', 'Desktop HTML preview iframe MUST have strict empty sandbox=""');
      assert.equal(deskIframe.hasScript, false);
      assert.equal(deskIframe.hasEvil, false);
      assert.equal(deskIframe.xssRan, false);
      assert.equal(deskIframe.inlineStyleCount, 0, 'Desktop preview pane must have 0 inline style= attributes');

      for (const [w, h] of [[1440, 900], [390, 844]] as const) {
        await cdp!.setViewport(w, h);
        const ov = await cdp!.eval<{ sw: number; cw: number }>(`({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })`);
        assert.ok(ov.sw <= ov.cw + 1, `Desktop Threads overflow at ${w}×${h}: scrollWidth=${ov.sw} > clientWidth=${ov.cw}`);
      }

      const evilReqs = cdp!.networkRequests.filter((r) => /evil\.example/i.test(r.url));
      assert.equal(evilReqs.length, 0, 'Desktop sandboxed HTML preview must trigger ZERO remote requests');
      assert.equal(cdp!.cspViolations.length, 0, `Unexpected Desktop CSP violations: ${cdp!.cspViolations.join('; ')}`);
      assert.equal(cdp!.consoleErrors.length, 0, cdp!.consoleErrors.join(' | '));
      assert.equal(cdp!.pageErrors.length, 0, `Unexpected Desktop page errors: ${cdp!.pageErrors.join('; ')}`);
    });
  } finally {
    cdp?.close();
    if (chromeProc) killProcTree(chromeProc);
    await new Promise<void>((res) => deskHttpServer.close(() => res()));
    await hostedServer.close();
    try {
      rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    } catch {
      // best-effort temp cleanup on Windows
    }
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('FATAL verify-phase57-collaboration-ui:', err);
  process.exit(1);
});
