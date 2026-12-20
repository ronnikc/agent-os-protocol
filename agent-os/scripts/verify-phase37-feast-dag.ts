// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0: Feast-aware Task DAG dispatch, server-side stalls, cost floor, persistence and
 * distillation materialization (`verify-phase37-feast-dag`).
 *
 * Part A: lobby coordinator level. A real `LobbyCoordinator` over a real `InMemoryLobbyStore`
 * (and `SqliteLobbyStore` for persistence), a real `HybridFeastRouter` and a real
 * `FeastDagDispatcher`. The only seam is the frontier executor, a counting fake. It covers:
 *   - local-only work dispatched to a local lobby agent (zero frontier calls);
 *   - a planning node going frontier through `dispatchWithGate` with exactly one provider call
 *     and secrets redacted, the downstream DAG node promoted on completion through the async sink;
 *   - a refused escalation: zero calls and the node paused with the router's code;
 *   - auto-escalation after N server-counted stalls (a reported failure plus a lost agent);
 *   - a local-primary stall paused for review (`paused_needs_review`), then resumed by the Boss;
 *   - a Workstation Bridge proposal for a lost agent (zero-secret, awaiting owner approval);
 *   - a lobby that is not Feast-managed keeps the plain Boss assignment;
 *   - the server-side cost floor, usage reconciliation and kept reservation in the router.
 * Part B: boots the REAL Panel. Fake loopback OpenAI-compatible and llama.cpp HTTP servers are the
 * only seams. It covers:
 *   - the Panel's local lobby over WebSocket: a planning node → exactly one gated provider call →
 *     completed → the downstream implementation node is assigned to the worker;
 *   - `POST /api/feast/escalate` local decisions executed on the live local runtime;
 *   - server-counted stalls (`/api/feast/local-outcome`), with a client `retriesSoFar` on an
 *     execution refused (400); escalation after N real unsolved local attempts;
 *   - the cost floor: estimate 0 → budget / per-task cap still enforced; debit reconciled to the
 *     reported usage, or the reservation is kept when no usage is reported;
 *   - `frontierModels` validated for every provider against the keyed provider's live model list;
 *   - strict query parameters on Feast GET routes, and rooms that are real (never seeded);
 *   - the escalate frontier prompt carries the redacted last local attempt;
 *   - a restart preserves the routing policy, remaining budget, provider-terms attestations,
 *     escalate stall counts, the dispatch ledger and the completed local dispatches (a local-outcome
 *     for a pre-restart dispatch → 200). Persisted entries with unknown ids, or invalid or expired
 *     stalls / records, are dropped;
 *   - materialize: a captured, eligible pair → a Forge dataset (201); after revocation → 409;
 *     export is re-checked per pair (403 when export is not permitted).
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { AgentToLobbyMessage, LobbySession, LobbyTask, LobbyToAgentMessage } from '@agent-os-protocol/protocol-core';
import {
  FEAST_BUDGET_EXHAUSTED_CODE,
  FEAST_COST_POLICY_DENIED_CODE,
  FEAST_PAUSED_NEEDS_REVIEW_CODE,
  FeastDagDispatcher,
  FeastModelPricing,
  HybridFeastRouter,
  InMemoryLobbyStore,
  LobbyCoordinator,
  SqliteLobbyStore,
  WorkstationBridgeManager,
  type Connection,
  type FeastFrontierTaskRequest,
  type FeastMachineNode,
  type LobbyStore,
  type Outbound,
} from '@agent-os/lobby-server';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const NODE = process.execPath;
const SECRET = 'AKIAIOSFODNN7EXAMPLE';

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

// ── Part A helpers ──────────────────────────────────────────────────────────

function makeLobby(): LobbySession {
  const now = new Date().toISOString();
  return {
    lobby_id: randomUUID(),
    org_id: 'default',
    name: 'feast-dag',
    status: 'active',
    visibility: 'public',
    connected_agent_ids: [],
    message_seq: 0,
    created_at: now,
    updated_at: now,
    created_by: 'system',
  } as LobbySession;
}

interface Harness {
  store: LobbyStore;
  coord: LobbyCoordinator;
  router: HybridFeastRouter;
  lobbyId: string;
  ws: string;
  calls: FeastFrontierTaskRequest[];
  asyncOut: Outbound[];
  bridge: WorkstationBridgeManager;
  frontierFail: { on: boolean };
  /** When set, frontier calls wait for it (lets a test act while a dispatch is in flight). */
  frontierGate: { wait?: Promise<void> };
}

const POLICY = {
  localPrimaryRoles: ['implementation', 'test'],
  frontierTeacherRoles: ['planning', 'security'],
  escalateAfterRetries: 2,
  permittedDestinations: ['openai-compatible'],
  dataPolicyId: 'redacted-frontier',
  costPolicyId: 'owner-cap-default',
  remainingBudgetUsd: 5,
  allowFrontierReview: true,
  allowFrontierTrainingReuse: false,
  allowFrontierExport: false,
};

async function harness(opts: { store?: LobbyStore; managed?: boolean; policy?: Partial<typeof POLICY> } = {}): Promise<Harness> {
  const store = opts.store ?? new InMemoryLobbyStore();
  const lobby = makeLobby();
  await store.createLobby(lobby);
  const ws = resolve(mkdtempSync(join(tmpdir(), 'aos-feast-dag-ws-')));
  const router = new HybridFeastRouter({
    pricing: new FeastModelPricing({ 'openai-compatible/*': { inputPerMTokUsd: 1, outputPerMTokUsd: 2 } }),
  });
  router.setRoutingPolicy({ workspaceId: ws, ...POLICY, ...(opts.policy ?? {}) });
  const calls: FeastFrontierTaskRequest[] = [];
  const frontierFail = { on: false };
  const frontierGate: { wait?: Promise<void> } = {};
  const bridge = new WorkstationBridgeManager();
  const teacher: FeastMachineNode = {
    machineId: 'frontier:openai',
    label: 'OpenAI',
    kind: 'frontier',
    providerId: 'openai-compatible',
    model: 'gpt-fake',
    roles: ['planning', 'security', 'research'],
    online: true,
    workspaceIds: [ws],
  };
  const dispatcher = new FeastDagDispatcher({
    router,
    workspaceForLobby: (id) => (opts.managed === false ? undefined : id === lobby.lobby_id ? ws : undefined),
    frontierAgents: () => [teacher],
    invokeFrontier: async (req) => {
      calls.push(req);
      if (frontierGate.wait) await frontierGate.wait;
      if (frontierFail.on) throw new Error('provider 503');
      return { content: `Teacher plan for ${req.taskId.slice(0, 8)}`, usage: { inputTokens: 100, outputTokens: 50 } };
    },
    bridge,
  });
  const coord = new LobbyCoordinator(store, { feast: dispatcher });
  const asyncOut: Outbound[] = [];
  coord.setAsyncOutboundSink((_l, out) => asyncOut.push(...out));
  return { store, coord, router, lobbyId: lobby.lobby_id, ws, calls, asyncOut, bridge, frontierFail, frontierGate };
}

async function register(h: Harness, name: string, human = false): Promise<Connection> {
  const conn: Connection = { connId: randomUUID(), lobbyId: h.lobbyId, orgId: 'default' };
  await h.coord.handle(conn, { type: 'lobby-register', display_name: name, ...(human ? { participant_type: 'human' } : {}) } as AgentToLobbyMessage);
  assert.ok(conn.agentId, `${name} registered`);
  return conn;
}

async function createTask(
  h: Harness,
  boss: Connection,
  body: Partial<Extract<AgentToLobbyMessage, { type: 'lobby-task-create' }>> & { assigned_to: string },
): Promise<{ out: Outbound[]; task: LobbyTask }> {
  const r = await h.coord.handle(boss, { type: 'lobby-task-create', title: 'Task', description: 'Do the work.', ...body } as AgentToLobbyMessage);
  const err = r.out.find((o) => o.message.type === 'lobby-error');
  assert.equal(err, undefined, JSON.stringify(err?.message));
  // The task as the coordinator returned it (a gated frontier job may already have finished since).
  const updated = r.out.find((o) => o.message.type === 'lobby-task-updated');
  assert.ok(updated, 'lobby-task-updated emitted');
  return { out: r.out, task: (updated.message as { task: LobbyTask }).task };
}

async function events(h: Harness, type: string): Promise<Array<Record<string, unknown>>> {
  return (await h.store.listEvents(h.lobbyId)).filter((e) => e.type === type).map((e) => (e.detail ?? {}) as Record<string, unknown>);
}

function assignedTo(out: Outbound[], agentId: string): LobbyTask | undefined {
  const o = out.find((x) => x.target.kind === 'agent' && x.target.agentId === agentId && x.message.type === 'lobby-task-assigned');
  return o ? (o.message as { task: LobbyTask }).task : undefined;
}

async function fail(h: Harness, conn: Connection, taskId: string, result: string): Promise<Outbound[]> {
  return (await h.coord.handle(conn, { type: 'lobby-task-update', task_id: taskId, status: 'failed', result } as AgentToLobbyMessage)).out;
}

// ── Part B helpers ──────────────────────────────────────────────────────────

interface ApiResponse {
  status: number;
  text: string;
  json: Record<string, unknown>;
}

function getFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') return srv.close(() => rej(new Error('no port')));
      srv.close(() => res(addr.port));
    });
  });
}

/**
 * Paired operator factor (same-origin Origin + per-boot operator session), re-obtained after every
 * Panel boot from the printed one-time code. Owner-consent mutations (routing policy, provider-terms
 * attestation, capture grants, materialize) need it; loopback alone is not owner consent.
 */
let operatorHeaders: Record<string, string> = {};

function api(port: number, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = operatorHeaders): Promise<ApiResponse> {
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
          ...extraHeaders,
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
            /* non-JSON */
          }
          resolveReq({ status: res.statusCode ?? 0, text, json });
        });
      },
    );
    req.on('error', rejectReq);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

interface Fake {
  server: Server;
  port: number;
  chatCalls: number;
  chatBodies: string[];
  localChatCalls: number;
  omitUsage: boolean;
}

const OPENAI_KEY = 'sk-local-test-key-000000000000';

async function startFake(): Promise<Fake> {
  const state: Fake = { server: null as unknown as Server, port: 0, chatCalls: 0, chatBodies: [], localChatCalls: 0, omitUsage: false };
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = req.url ?? '';
      const send = (status: number, body: unknown): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET' && url === '/v1/models') {
        if (req.headers.authorization !== `Bearer ${OPENAI_KEY}`) return send(401, { error: 'bad key' });
        return send(200, { data: [{ id: 'gpt-fake' }, { id: 'gpt-fake-mini' }] });
      }
      if (req.method === 'POST' && url === '/v1/chat/completions') {
        state.chatCalls += 1;
        state.chatBodies.push(Buffer.concat(chunks).toString('utf8'));
        return send(200, {
          choices: [{ message: { content: 'Teacher answer: validate the input and add a regression test.' } }],
          ...(state.omitUsage ? {} : { usage: { prompt_tokens: 120, completion_tokens: 40 } }),
        });
      }
      if (req.method === 'GET' && url === '/llama/v1/models') return send(200, { data: [{ id: 'qwen-local-7b' }] });
      if (req.method === 'POST' && url === '/llama/v1/chat/completions') {
        if (String(req.headers.authorization ?? '').includes(OPENAI_KEY)) return send(400, { error: 'frontier key sent to a local runtime' });
        state.localChatCalls += 1;
        return send(200, { choices: [{ message: { content: 'Local student answer: add a null check.' } }], usage: { prompt_tokens: 20, completion_tokens: 8 } });
      }
      send(404, { error: 'not found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  state.server = server;
  state.port = typeof addr === 'object' && addr ? addr.port : 0;
  return state;
}

interface PanelProc {
  child: ChildProcess;
  output: string[];
}

function bootPanel(port: number, env: Record<string, string>): PanelProc {
  // `--import tsx`: the Panel runs in this child, so stopping it ends the process that holds its files.
  const child = spawn(NODE, ['--import', 'tsx', join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', String(port)], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      AGENT_OS_PANEL_NO_OPEN: '1',
      XAI_API_KEY: '',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_AUTH_TOKEN: '',
      GEMINI_API_KEY: '',
      OPENAI_API_KEY: '',
      AGENT_OS_LOBBY_URL: '',
      AGENT_OS_FEAST_MODEL_PRICING: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const output: string[] = [];
  child.stdout?.on('data', (c: Buffer) => output.push(c.toString('utf8')));
  child.stderr?.on('data', (c: Buffer) => output.push(c.toString('utf8')));
  return { child, output };
}

async function waitForPanel(port: number, p: PanelProc): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (p.child.exitCode !== null) throw new Error(`Panel exited early (${p.child.exitCode}): ${p.output.join('').slice(-2000)}`);
    try {
      const r = await api(port, 'GET', '/api/feast/topology');
      if (r.status === 200 && r.json.ok === true) {
        await pairOperator(port, p);
        return;
      }
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for the Panel on port ${port}`);
}

/** Redeem this boot's printed one-time pairing code as the human operator would. */
async function pairOperator(port: number, p: PanelProc): Promise<void> {
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const codes = [...p.output.join('').matchAll(/\/workbench\/pair#code=([A-Za-z0-9_~.-]+)/g)].map((m) => m[1]!);
    const code = codes[codes.length - 1];
    if (code) {
      const r = await api(port, 'POST', '/api/workbench/operator/pair', { code }, { Origin: origin });
      if (r.status === 200 && typeof r.json.operatorSession === 'string') {
        operatorHeaders = { Origin: origin, 'X-Agent-OS-Operator-Session': r.json.operatorSession };
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Could not pair the operator with the Panel');
}

async function stopPanel(p: PanelProc | null): Promise<void> {
  if (!p || p.child.exitCode !== null || p.child.signalCode !== null) return;
  p.child.kill('SIGTERM');
  await new Promise<void>((resExit) => {
    const t = setTimeout(() => {
      if (p.child.exitCode === null) p.child.kill('SIGKILL');
      resExit();
    }, 8_000);
    p.child.once('exit', () => {
      clearTimeout(t);
      resExit();
    });
  });
}

class LobbyWsClient {
  readonly messages: LobbyToAgentMessage[] = [];
  agentId = '';
  private waiters: Array<{ pred: (m: LobbyToAgentMessage) => boolean; resolve: (m: LobbyToAgentMessage) => void }> = [];

  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data: Buffer) => {
      let m: LobbyToAgentMessage;
      try {
        m = JSON.parse(data.toString('utf8')) as LobbyToAgentMessage;
      } catch {
        return;
      }
      this.messages.push(m);
      this.waiters = this.waiters.filter((w) => {
        if (!w.pred(m)) return true;
        w.resolve(m);
        return false;
      });
    });
  }

  static async connect(port: number, name: string): Promise<LobbyWsClient> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/agent-lobby/ws/agent`, { headers: { Origin: `http://127.0.0.1:${port}` } });
    await new Promise<void>((res, rej) => {
      socket.once('open', () => res());
      socket.once('error', rej);
    });
    const c = new LobbyWsClient(socket);
    c.send({ type: 'lobby-register', display_name: name } as AgentToLobbyMessage);
    const reg = (await c.waitFor((m) => m.type === 'lobby-registered')) as Extract<LobbyToAgentMessage, { type: 'lobby-registered' }>;
    c.agentId = reg.agent_id;
    return c;
  }

  send(msg: AgentToLobbyMessage): void {
    this.socket.send(JSON.stringify(msg));
  }

  waitFor(pred: (m: LobbyToAgentMessage) => boolean, timeoutMs = 20_000): Promise<LobbyToAgentMessage> {
    const hit = this.messages.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('timeout waiting for a lobby message')), timeoutMs);
      this.waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(t);
          res(m);
        },
      });
    });
  }

  close(): void {
    this.socket.close();
  }
}

type TaskMsg = { type: string; task: LobbyTask };
const isTaskMsg = (type: string, pred: (t: LobbyTask) => boolean) => (m: LobbyToAgentMessage): boolean =>
  m.type === type && pred((m as unknown as TaskMsg).task);

// ── Suite ───────────────────────────────────────────────────────────────────

async function partA(): Promise<void> {
  console.log('\n  Part A: coordinator + HybridFeastRouter + FeastDagDispatcher (counting frontier executor)\n');

  await check('Local-only work is assigned to the local lobby agent; zero frontier calls; decision event emitted', async () => {
    const h = await harness();
    const boss = await register(h, 'boss');
    await h.coord.handle(boss, { type: 'lobby-boss-appoint', agent_id: boss.agentId! } as AgentToLobbyMessage);
    const worker = await register(h, 'worker');
    const { out, task } = await createTask(h, boss, { assigned_to: worker.agentId!, title: 'Implement parser', category: 'implementation' });
    assert.ok(assignedTo(out, worker.agentId!), 'worker receives lobby-task-assigned');
    assert.equal(task.status, 'assigned');
    assert.equal(task.feast?.action, 'local');
    assert.equal(task.feast?.machine_id, `agent:${worker.agentId}`);
    assert.equal(task.feast?.role, 'implementation');
    assert.equal(h.calls.length, 0);
    const ev = await events(h, 'feast_route_decided');
    assert.equal(ev.length, 1);
    assert.equal(ev[0].action, 'local');
    assert.equal(ev[0].task_id, task.task_id);
  });

  await check('Planning node → frontier through dispatchWithGate: exactly ONE call, secrets redacted, downstream node promoted', async () => {
    const h = await harness();
    const boss = await register(h, 'boss');
    await h.coord.handle(boss, { type: 'lobby-boss-appoint', agent_id: boss.agentId! } as AgentToLobbyMessage);
    const worker = await register(h, 'worker');
    let release!: () => void;
    h.frontierGate.wait = new Promise<void>((r) => (release = r));
    const plan = await createTask(h, boss, {
      assigned_to: worker.agentId!,
      title: 'Plan the auth rework',
      description: `Plan it. Leaked key ${SECRET} must never leave this host.`,
      feast_role: 'planning',
      feast_input_class: 'summary',
    });
    assert.equal(plan.task.status, 'in_progress');
    assert.equal(plan.task.assigned_to, 'frontier:openai-compatible');
    assert.equal(plan.task.feast?.action, 'frontier');
    assert.equal(assignedTo(plan.out, worker.agentId!), undefined, 'not assigned to the local worker');
    const impl = await createTask(h, boss, { assigned_to: worker.agentId!, title: 'Implement the plan', category: 'implementation', depends_on: [plan.task.task_id] });
    assert.equal(impl.task.dag_state, 'waiting');
    release();
    await h.coord.whenFeastIdle();
    assert.equal(h.calls.length, 1, 'exactly one provider call');
    assert.equal(h.calls[0].prompt.includes(SECRET), false, 'secret redacted before dispatch');
    const done = await h.store.getTask(h.lobbyId, plan.task.task_id);
    assert.equal(done?.status, 'completed');
    assert.equal(done?.dag_state, 'completed');
    assert.match(String(done?.result), /Teacher plan/);
    assert.ok(done?.feast?.dispatch_id, 'dispatch id recorded');
    const rec = h.router.getDispatchRecord(done!.feast!.dispatch_id!)!;
    assert.equal(rec.status, 'completed');
    assert.equal(rec.costBasis, 'reported-usage', 'spend reconciled to the reported usage');
    assert.ok(assignedTo(h.asyncOut, worker.agentId!), 'downstream node assigned through the async sink');
    const promoted = await h.store.getTask(h.lobbyId, impl.task.task_id);
    assert.equal(promoted?.status, 'assigned');
    assert.equal(promoted?.feast?.action, 'local');
    assert.equal((await events(h, 'feast_frontier_completed'))[0]?.status, 'completed');
  });

  await check('Refused escalation (budget exhausted) → ZERO calls; non-teacher node paused with the router code', async () => {
    const h = await harness({ policy: { remainingBudgetUsd: 0.0001 } });
    const human = await register(h, 'owner', true);
    const worker = await register(h, 'worker');
    const { task } = await createTask(h, human, { assigned_to: worker.agentId!, title: 'Investigate flaky test', category: 'analysis' });
    assert.equal(task.feast?.role, 'research');
    assert.equal(task.feast?.action, 'local');
    await fail(h, worker, task.task_id, 'attempt 1 failed');
    const t1 = await h.store.getTask(h.lobbyId, task.task_id);
    assert.equal(t1?.feast?.stalls, 1);
    assert.equal(t1?.feast?.action, 'local', 'below the threshold → retried locally');
    await fail(h, worker, task.task_id, 'attempt 2 failed');
    const t2 = await h.store.getTask(h.lobbyId, task.task_id);
    assert.equal(t2?.feast?.stalls, 2);
    assert.equal(t2?.dag_state, 'paused');
    assert.equal(t2?.status, 'pending');
    assert.equal(t2?.feast?.code, FEAST_BUDGET_EXHAUSTED_CODE);
    assert.equal(t2?.feast?.status, 'paused_needs_review');
    assert.equal(h.calls.length, 0, 'zero provider calls on refusal');
    assert.equal((await events(h, 'feast_task_stalled')).length, 2);
  });

  await check('Auto-escalation after N server-counted stalls (reported failure + lost agent) → one gated frontier call', async () => {
    const h = await harness();
    const human = await register(h, 'owner', true);
    const w1 = await register(h, 'worker-1');
    const w2 = await register(h, 'worker-2');
    const { task } = await createTask(h, human, { assigned_to: w1.agentId!, title: 'Investigate crash', category: 'analysis' });
    assert.equal(task.feast?.machine_id, `agent:${w1.agentId}`);
    const out1 = await fail(h, w1, task.task_id, `my attempt leaked ${SECRET}`);
    const re = assignedTo(out1, w2.agentId!);
    assert.ok(re, 'after a stall the node is re-routed to another local agent');
    assert.equal(re?.feast?.stalls, 1);
    assert.equal(h.calls.length, 0);
    // worker-2 drops off: a lost assignee is a server-observed stall too.
    await h.coord.onDisconnect(w2);
    const t = await h.store.getTask(h.lobbyId, task.task_id);
    assert.equal(t?.feast?.stalls, 2);
    assert.equal(t?.feast?.action, 'frontier', 'stalled non-primary role escalates through the gate');
    await h.coord.whenFeastIdle();
    assert.equal(h.calls.length, 1, 'exactly one provider call');
    assert.ok(h.calls[0].localAttempt, 'the last local attempt travels with the escalation');
    assert.equal(h.calls[0].localAttempt!.includes(SECRET), false, 'local attempt redacted');
    assert.equal((await h.store.getTask(h.lobbyId, task.task_id))?.status, 'completed');
    const reasons = (await events(h, 'feast_task_stalled')).map((e) => e.reason);
    assert.deepEqual(reasons, ['reported_failed', 'agent_lost']);
  });

  await check('Local-primary stall → paused_needs_review (never escalated); the Boss resumes it locally', async () => {
    const h = await harness();
    const boss = await register(h, 'boss');
    await h.coord.handle(boss, { type: 'lobby-boss-appoint', agent_id: boss.agentId! } as AgentToLobbyMessage);
    const worker = await register(h, 'worker');
    const { task } = await createTask(h, boss, { assigned_to: worker.agentId!, title: 'Implement feature', category: 'implementation' });
    await fail(h, worker, task.task_id, 'fail 1');
    const again = await h.store.getTask(h.lobbyId, task.task_id);
    // Re-routed (Boss agent is also a local agent): the current assignee reports the 2nd failure.
    const assignee = again!.assigned_to === worker.agentId ? worker : boss;
    await fail(h, assignee, task.task_id, 'fail 2');
    const paused = await h.store.getTask(h.lobbyId, task.task_id);
    assert.equal(paused?.dag_state, 'paused');
    assert.equal(paused?.feast?.status, 'paused_needs_review');
    assert.equal(paused?.feast?.code, FEAST_PAUSED_NEEDS_REVIEW_CODE);
    assert.equal(h.calls.length, 0, 'local-primary roles never call the frontier');
    const resumed = await h.coord.handle(boss, { type: 'lobby-task-update', task_id: task.task_id, status: 'assigned' } as AgentToLobbyMessage);
    const t = await h.store.getTask(h.lobbyId, task.task_id);
    assert.equal(t?.status, 'assigned');
    assert.equal(t?.feast?.stalls, 0, 'stall count reset on resume');
    assert.equal(t?.feast?.action, 'local');
    assert.ok(resumed.out.some((o) => o.message.type === 'lobby-task-assigned'));
    assert.equal((await events(h, 'feast_task_resumed')).length, 1);
  });

  await check('Lost agent with only a Workstation Bridge node online → zero-secret bridge proposal awaiting owner approval', async () => {
    const h = await harness();
    const human = await register(h, 'owner', true);
    const worker = await register(h, 'worker');
    const reg = h.bridge.registerNode(h.lobbyId, 'owner-ref', { node_id: 'ws-1', display_name: 'Workstation', local_models: ['qwen-coder'] });
    assert.ok(reg.ok);
    const { task } = await createTask(h, human, { assigned_to: worker.agentId!, title: 'Summarize logs', description: `token ${SECRET}`, category: 'analysis' });
    await h.coord.onDisconnect(worker);
    const t = await h.store.getTask(h.lobbyId, task.task_id);
    assert.equal(t?.assigned_to, 'bridge:ws-1');
    assert.ok(t?.feast?.bridge_proposal_id);
    const proposals = h.bridge.listProposals(h.lobbyId, 'ws-1');
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].status, 'awaiting_local_approval');
    assert.equal(proposals[0].description.includes(SECRET), false, 'proposal text redacted');
    assert.equal(h.calls.length, 0);
    assert.equal((await events(h, 'bridge_proposal_queued')).length, 1);
  });

  await check('Failed frontier dispatch pauses the node (FEAST_FRONTIER_DISPATCH_FAILED); a lobby without a policy is untouched', async () => {
    const h = await harness();
    h.frontierFail.on = true;
    const human = await register(h, 'owner', true);
    const worker = await register(h, 'worker');
    const { task } = await createTask(h, human, { assigned_to: worker.agentId!, title: 'Security review', feast_role: 'security', feast_input_class: 'diff' });
    await h.coord.whenFeastIdle();
    assert.equal(h.calls.length, 1);
    const t = await h.store.getTask(h.lobbyId, task.task_id);
    assert.equal(t?.dag_state, 'paused');
    assert.equal(t?.feast?.code, 'FEAST_FRONTIER_DISPATCH_FAILED');
    const rec = h.router.listDispatchRecords(h.ws).find((r) => r.status === 'failed');
    assert.equal(rec?.costBasis, 'reserved-estimate', 'a failed call keeps its reservation');

    const plain = await harness({ managed: false });
    const b = await register(plain, 'boss');
    const w = await register(plain, 'worker');
    const r = await createTask(plain, b, { assigned_to: w.agentId!, title: 'Plan', feast_role: 'planning' });
    assert.equal(r.task.feast, undefined);
    assert.ok(assignedTo(r.out, w.agentId!), 'plain Boss assignment kept');
    assert.equal(plain.calls.length, 0);
  });

  await check('Invalid Boss routing hints are refused (lobby-error); the Feast state persists in SqliteLobbyStore', async () => {
    const h = await harness();
    const boss = await register(h, 'boss');
    const worker = await register(h, 'worker');
    const bad = await h.coord.handle(boss, { type: 'lobby-task-create', assigned_to: worker.agentId!, title: 't', description: 'd', feast_role: 'Not A Slug' } as AgentToLobbyMessage);
    assert.ok(bad.out.some((o) => o.message.type === 'lobby-error'));

    const dir = mkdtempSync(join(tmpdir(), 'aos-feast-dag-sqlite-'));
    try {
      const file = join(dir, 'lobby.db');
      const sql = await harness({ store: new SqliteLobbyStore(file) });
      const b = await register(sql, 'boss');
      const w = await register(sql, 'worker');
      const { task } = await createTask(sql, b, { assigned_to: w.agentId!, title: 'Implement', category: 'implementation' });
      (sql.store as unknown as { close?: () => void }).close?.();
      const reopened = new SqliteLobbyStore(file);
      const t = await reopened.getTask(sql.lobbyId, task.task_id);
      assert.equal(t?.feast?.action, 'local');
      assert.equal(t?.feast?.role, 'implementation');
      (reopened as unknown as { close?: () => void }).close?.();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  await check('Router cost floor: estimate 0 still reserves price × tokens; usage reconciles; unknown model → conservative default', () => {
    const ws = 'ws-floor';
    const router = new HybridFeastRouter();
    router.setRoutingPolicy({ workspaceId: ws, ...POLICY, remainingBudgetUsd: 0.1 });
    const pool = {
      machines: [
        { machineId: 'f', label: 'F', kind: 'frontier' as const, providerId: 'openai-compatible', model: 'unknown-model', roles: ['planning'], online: true, workspaceIds: [ws] },
      ],
    };
    const input = { workspaceId: ws, role: 'planning', retriesSoFar: 0, inputClass: 'summary', estimatedCostUsd: 0, promptTokens: 1000, maxOutputTokens: 2048 };
    const d = router.routeTask(input, pool);
    assert.equal(d.action, 'paused');
    assert.equal(d.code, FEAST_BUDGET_EXHAUSTED_CODE, 'estimate 0 cannot bypass the budget');
    router.setRoutingPolicy({ workspaceId: ws, ...POLICY, costPolicyId: 'frugal' });
    assert.equal(router.routeTask(input, pool).code, FEAST_COST_POLICY_DENIED_CODE, 'estimate 0 cannot bypass the per-task cap');
    router.setRoutingPolicy({ workspaceId: ws, ...POLICY, remainingBudgetUsd: 1 });
    const ok = router.routeTask(input, pool);
    assert.equal(ok.action, 'frontier');
    assert.equal(ok.pricingSource, 'conservative-default');
    assert.equal(ok.reservedCostUsd, Number(((1000 * 15 + 2048 * 75) / 1e6).toFixed(6)));
  });
}

async function partB(): Promise<void> {
  console.log('\n  Part B: real Panel (fake loopback OpenAI-compatible + llama.cpp servers)\n');
  const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'aos-feast-dag-panel-')));
  const userDataDir = join(tmpDir, 'user-data');
  const workspaceDir = join(tmpDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });
  const fake = await startFake();
  const port = await getFreePort();
  const env = {
    AGENT_OS_USER_DATA_DIR: userDataDir,
    AGENT_OS_ACTIVE_WORKSPACE_DIR: workspaceDir,
    OPENAI_API_KEY: OPENAI_KEY,
    OPENAI_BASE_URL: `http://127.0.0.1:${fake.port}/v1`,
    OPENAI_MODEL: 'gpt-fake',
    LLAMACPP_BASE_URL: `http://127.0.0.1:${fake.port}/llama/v1`,
  };
  let panel: PanelProc | null = null;
  const esc = (body: Record<string, unknown>): Promise<ApiResponse> => api(port, 'POST', '/api/feast/escalate', { workspaceId: workspaceDir, ...body });
  const setPolicy = (body: Record<string, unknown>): Promise<ApiResponse> =>
    api(port, 'POST', '/api/feast/routing-policy', {
      workspaceId: workspaceDir,
      localPrimaryRoles: ['implementation', 'backend'],
      frontierTeacherRoles: ['planning', 'security'],
      escalateAfterRetries: 2,
      dataPolicyId: 'redacted-frontier',
      costPolicyId: 'owner-cap-default',
      permittedDestinations: ['openai-compatible'],
      allowFrontierReview: true,
      ...body,
    });

  try {
    panel = bootPanel(port, env);
    await waitForPanel(port, panel);

    await check('Strict query params on Feast GET routes; topology rooms are real lobby rooms (never seeded)', async () => {
      for (const p of [
        '/api/feast/topology?bogus=1',
        '/api/feast/policies?x=1',
        '/api/feast/routing-policy?nope=1',
        '/api/feast/dispatches?evil=1',
        '/api/feast/distillation/pairs?foo=1',
        '/api/feast/distillation/provider-terms?bar=1',
      ]) {
        const r = await api(port, 'GET', p);
        assert.equal(r.status, 400, `${p} → ${r.status} ${r.text}`);
        assert.equal(typeof r.json.code, 'string');
      }
      const topo = await api(port, 'GET', '/api/feast/topology');
      const rooms = topo.json.rooms as string[];
      assert.ok(Array.isArray(rooms));
      for (const seeded of ['security', 'architecture']) assert.equal(rooms.includes(seeded), false, `seeded room ${seeded}`);
    });

    await check('frontierModels validated against the keyed provider live /models (openai): unknown → 400, listed → 200', async () => {
      const bad = await setPolicy({ frontierModels: { 'openai-compatible': 'gpt-imaginary' } });
      assert.equal(bad.status, 400, bad.text);
      assert.equal(bad.json.code, 'FEAST_INVALID_MODEL');
      const unkeyed = await setPolicy({ frontierModels: { 'anthropic-compatible': 'claude-x' } });
      assert.equal(unkeyed.status, 400, 'a provider without a key cannot validate a model → refused');
      const ok = await setPolicy({ frontierModels: { 'openai-compatible': 'gpt-fake' }, remainingBudgetUsd: 0.1 });
      assert.equal(ok.status, 200, ok.text);
    });

    await check('Cost floor over HTTP: estimate 0 → budget and per-task cap enforced with ZERO frontier calls', async () => {
      const before = fake.chatCalls;
      const r = await esc({ role: 'security', inputClass: 'diff', estimatedCostUsd: 0, execute: true, task: 'Review the diff.' });
      assert.equal(r.status, 200, r.text);
      assert.equal((r.json.decision as Record<string, unknown>).code, FEAST_BUDGET_EXHAUSTED_CODE);
      const frugal = await setPolicy({ costPolicyId: 'frugal', remainingBudgetUsd: 1 });
      assert.equal(frugal.status, 200, frugal.text);
      const r2 = await esc({ role: 'security', inputClass: 'diff', estimatedCostUsd: 0, execute: true, task: 'Review the diff.' });
      assert.equal((r2.json.decision as Record<string, unknown>).code, FEAST_COST_POLICY_DENIED_CODE);
      assert.equal(fake.chatCalls, before, 'zero provider calls');
    });

    await check('Debit = max(estimate, floor) reserved, reconciled to reported usage; no usage → reservation kept', async () => {
      assert.equal((await setPolicy({ remainingBudgetUsd: 1 })).status, 200);
      const before = fake.chatCalls;
      const r = await esc({ role: 'security', inputClass: 'diff', estimatedCostUsd: 0, execute: true, task: 'Review the diff.' });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.executed, true);
      const d = r.json.dispatch as Record<string, number | string>;
      assert.ok(Number(d.reservedCostUsd) >= 0.15, `reserved floor ${d.reservedCostUsd}`);
      assert.equal(d.costBasis, 'reported-usage');
      assert.equal(Number(d.actualCostUsd), Number(((120 * 15 + 40 * 75) / 1e6).toFixed(6)));
      let pol = await api(port, 'GET', '/api/feast/routing-policy');
      const afterFirst = (pol.json.policy as Record<string, number>).remainingBudgetUsd;
      assert.equal(afterFirst, Number((1 - Number(d.actualCostUsd)).toFixed(6)));
      fake.omitUsage = true;
      const r2 = await esc({ role: 'security', inputClass: 'diff', estimatedCostUsd: 0, execute: true, task: 'Review it again.' });
      fake.omitUsage = false;
      const d2 = r2.json.dispatch as Record<string, number | string>;
      assert.equal(d2.costBasis, 'reserved-estimate');
      pol = await api(port, 'GET', '/api/feast/routing-policy');
      assert.equal((pol.json.policy as Record<string, number>).remainingBudgetUsd, Number((afterFirst - Number(d2.reservedCostUsd)).toFixed(6)));
      assert.equal(fake.chatCalls, before + 2);
    });

    await check('Server-counted stalls: local decisions EXECUTE on the local runtime; unsolved outcomes escalate after N', async () => {
      const clientCount = await esc({ role: 'documentation', inputClass: 'summary', estimatedCostUsd: 0.05, retriesSoFar: 5, execute: true, task: 'x' });
      assert.equal(clientCount.status, 400);
      assert.equal(clientCount.json.code, 'FEAST_RETRIES_SERVER_COUNTED');
      const frontierBefore = fake.chatCalls;
      const dispatchIds: string[] = [];
      for (let i = 0; i < 2; i += 1) {
        const localBefore = fake.localChatCalls;
        const r = await esc({ role: 'documentation', inputClass: 'summary', estimatedCostUsd: 0.05, execute: true, taskRef: 'stall-demo', task: 'Find the race.' });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json.executed, true, r.text);
        assert.equal(r.json.retriesSoFar, i);
        assert.equal(r.json.retriesSource, 'server');
        const d = r.json.dispatch as Record<string, unknown>;
        assert.equal(d.local, true);
        assert.equal(d.providerId, 'llamacpp-local');
        assert.equal(fake.localChatCalls, localBefore + 1, 'one real local completion');
        dispatchIds.push(String(d.dispatchId));
        const o = await api(port, 'POST', '/api/feast/local-outcome', { dispatchId: d.dispatchId, solved: false });
        assert.equal(o.status, 200, o.text);
        assert.equal(o.json.stalls, i + 1);
      }
      const dup = await api(port, 'POST', '/api/feast/local-outcome', { dispatchId: dispatchIds[0], solved: false });
      assert.equal(dup.status, 409);
      const unknown = await api(port, 'POST', '/api/feast/local-outcome', { dispatchId: 'fd_nope', solved: false });
      assert.equal(unknown.status, 404);
      const extra = await api(port, 'POST', '/api/feast/local-outcome', { dispatchId: dispatchIds[0], solved: false, sneaky: 1 });
      assert.equal(extra.status, 400);
      assert.equal(fake.chatCalls, frontierBefore, 'no frontier call while below the threshold');
      const esc3 = await esc({ role: 'documentation', inputClass: 'summary', estimatedCostUsd: 0.05, execute: true, taskRef: 'stall-demo', task: 'Find the race.' });
      assert.equal(esc3.status, 200, esc3.text);
      assert.equal(esc3.json.retriesSoFar, 2);
      assert.equal((esc3.json.decision as Record<string, unknown>).action, 'frontier');
      assert.equal(fake.chatCalls, frontierBefore + 1, 'exactly one frontier call after N server-counted stalls');
      // The frontier prompt carries the redacted last local attempt (same framing as the DAG path).
      const frontierBody = fake.chatBodies[fake.chatBodies.length - 1];
      assert.match(frontierBody, /Find the race\./, 'task in the frontier prompt');
      assert.match(frontierBody, /Local student answer: add a null check\./, 'last local attempt appended to the frontier prompt');
      // The last unsolved local attempt becomes the lineage's rejected attempt (DPO-ready).
      const id = (esc3.json.dispatch as Record<string, unknown>).dispatchId;
      const disp = await api(port, 'GET', '/api/feast/dispatches');
      const rec = (disp.json.data as Array<Record<string, unknown>>).find((x) => x.dispatchId === id);
      assert.equal(typeof rec?.localAttemptSha256, 'string', 'local attempt recorded in the lineage');
    });

    await check('Local-primary role: N unsolved local executions → paused_needs_review, zero frontier calls', async () => {
      const frontierBefore = fake.chatCalls;
      for (let i = 0; i < 2; i += 1) {
        const r = await esc({ role: 'backend', inputClass: 'diff', estimatedCostUsd: 0.05, execute: true, taskRef: 'impl-demo', task: 'Fix the handler.' });
        assert.equal(r.json.executed, true, r.text);
        const o = await api(port, 'POST', '/api/feast/local-outcome', { dispatchId: (r.json.dispatch as Record<string, unknown>).dispatchId, solved: false });
        assert.equal(o.status, 200);
      }
      const r = await esc({ role: 'backend', inputClass: 'diff', estimatedCostUsd: 0.05, execute: true, taskRef: 'impl-demo', task: 'Fix the handler.' });
      const d = r.json.decision as Record<string, unknown>;
      assert.equal(d.action, 'paused');
      assert.equal(d.status, 'paused_needs_review');
      assert.equal(r.json.executed, false);
      assert.equal(fake.chatCalls, frontierBefore);
    });

    await check("Panel local lobby DAG: planning node → ONE gated provider call → completed → downstream node assigned to the worker", async () => {
      assert.equal((await setPolicy({ remainingBudgetUsd: 2 })).status, 200);
      const boss = await LobbyWsClient.connect(port, 'boss-agent');
      const worker = await LobbyWsClient.connect(port, 'worker-agent');
      try {
        const before = fake.chatCalls;
        boss.send({
          type: 'lobby-task-create',
          assigned_to: worker.agentId,
          title: 'Plan the migration',
          description: `Draft the plan. Do not leak ${SECRET}.`,
          feast_role: 'planning',
          feast_input_class: 'summary',
        } as AgentToLobbyMessage);
        const running = (await boss.waitFor(isTaskMsg('lobby-task-updated', (t) => t.title === 'Plan the migration' && t.status === 'in_progress'))) as unknown as TaskMsg;
        assert.equal(running.task.assigned_to, 'frontier:openai-compatible');
        boss.send({
          type: 'lobby-task-create',
          assigned_to: worker.agentId,
          title: 'Execute the migration',
          description: 'Apply the plan.',
          category: 'implementation',
          depends_on: [running.task.task_id],
        } as AgentToLobbyMessage);
        const done = (await boss.waitFor(isTaskMsg('lobby-task-updated', (t) => t.task_id === running.task.task_id && t.status === 'completed'))) as unknown as TaskMsg;
        assert.match(String(done.task.result), /Teacher answer/);
        const assigned = (await worker.waitFor(isTaskMsg('lobby-task-assigned', (t) => t.title === 'Execute the migration'))) as unknown as TaskMsg;
        assert.equal(assigned.task.feast?.action, 'local');
        assert.equal(fake.chatCalls, before + 1, 'exactly one provider call');
        assert.equal(fake.chatBodies[fake.chatBodies.length - 1].includes(SECRET), false, 'secret redacted');
        const disp = await api(port, 'GET', '/api/feast/dispatches');
        const rec = (disp.json.data as Array<Record<string, unknown>>).find((x) => x.dispatchId === done.task.feast?.dispatch_id);
        assert.ok(rec, 'DAG dispatch in the Feast ledger');
        assert.equal(rec?.captureAvailable, true, 'artifact kept for distillation review');
      } finally {
        boss.close();
        worker.close();
      }
    });

    let pairId = '';
    await check('Materialize: captured eligible pair → Forge dataset (201); export re-checked per pair (403)', async () => {
      assert.equal((await api(port, 'POST', '/api/forge/permissions', { purpose: 'background-capture', eligibleSources: ['*'] })).status, 201);
      assert.equal((await api(port, 'POST', '/api/forge/capture-toggle', { enabled: true })).status, 200);
      assert.equal((await setPolicy({ allowFrontierTrainingReuse: true, remainingBudgetUsd: 2 })).status, 200);
      const terms = await api(port, 'POST', '/api/feast/distillation/provider-terms', {
        providerId: 'openai-compatible',
        modelId: 'gpt-fake',
        training: true,
        export: false,
        attestedBy: 'workspace owner',
      });
      assert.equal(terms.status, 200, terms.text);
      const empty = await api(port, 'POST', '/api/feast/distillation/materialize', {});
      assert.equal(empty.status, 409, empty.text);
      assert.equal(empty.json.code, 'FEAST_NO_ELIGIBLE_PAIRS');
      const r = await esc({ role: 'security', inputClass: 'diff', estimatedCostUsd: 0.05, execute: true, task: 'Harden the auth check.', localAttempt: 'if (user) return true;' });
      assert.equal(r.json.executed, true, r.text);
      const cap = await api(port, 'POST', '/api/feast/distillation/capture', {
        dispatchId: (r.json.dispatch as Record<string, unknown>).dispatchId,
        format: 'dpo',
        verification: { verified: true, method: 'human-review', verifiedBy: 'operator' },
      });
      assert.equal(cap.status, 201, cap.text);
      pairId = String((cap.json.pair as Record<string, unknown>).pairId);
      const badField = await api(port, 'POST', '/api/feast/distillation/materialize', { datasetId: 'ok-id', evil: 1 });
      assert.equal(badField.status, 400);
      const m = await api(port, 'POST', '/api/feast/distillation/materialize', { datasetId: 'feast-distill-1' });
      assert.equal(m.status, 201, m.text);
      assert.equal(m.json.datasetId, 'feast-distill-1');
      assert.deepEqual(m.json.included, [pairId]);
      assert.equal(typeof m.json.manifestDigest, 'string');
      const ds = await api(port, 'GET', '/api/forge/datasets');
      assert.ok(JSON.stringify(ds.json).includes('feast-distill-1'), 'dataset visible to Forge');
      const ex = await api(port, 'POST', '/api/feast/distillation/export', { pairIds: [pairId] });
      assert.equal(ex.status, 403, ex.text);
      assert.equal((ex.json.refused as Array<Record<string, unknown>>)[0].pairId, pairId);
    });

    await check('Materialize refuses ineligible pairs after provider-terms revocation (409, nothing compiled)', async () => {
      const rv = await api(port, 'POST', '/api/feast/distillation/provider-terms', { providerId: 'openai-compatible', modelId: 'gpt-fake', revoke: true });
      assert.equal(rv.status, 200, rv.text);
      const m = await api(port, 'POST', '/api/feast/distillation/materialize', { datasetId: 'feast-distill-2' });
      assert.equal(m.status, 409, m.text);
      assert.deepEqual(m.json.included, []);
      const ds = await api(port, 'GET', '/api/forge/datasets');
      assert.equal(JSON.stringify(ds.json).includes('feast-distill-2'), false);
      // Re-attest for the restart check below.
      const again = await api(port, 'POST', '/api/feast/distillation/provider-terms', {
        providerId: 'openai-compatible',
        modelId: 'gpt-fake',
        training: true,
        export: false,
        attestedBy: 'workspace owner',
      });
      assert.equal(again.status, 200);
    });

    await check('Restart preserves policy, budget, attestations, stall counts and the dispatch ledger (late local-outcome → 200); invalid persisted entries are dropped', async () => {
      // One real unsolved local attempt on an escalate taskRef before the restart.
      const pre = await esc({ role: 'documentation', inputClass: 'summary', estimatedCostUsd: 0.05, execute: true, taskRef: 'persist-demo', task: 'Trace the leak.' });
      assert.equal(pre.json.executed, true, pre.text);
      assert.equal(pre.json.retriesSoFar, 0);
      const preOutcome = await api(port, 'POST', '/api/feast/local-outcome', { dispatchId: (pre.json.dispatch as Record<string, unknown>).dispatchId, solved: false });
      assert.equal(preOutcome.json.stalls, 1, preOutcome.text);
      // A completed local execution whose solved/unsolved outcome is reported only AFTER the restart.
      const later = await esc({ role: 'documentation', inputClass: 'summary', estimatedCostUsd: 0.05, execute: true, taskRef: 'later-demo', task: 'Check the cache.' });
      assert.equal(later.json.executed, true, later.text);
      const laterId = String((later.json.dispatch as Record<string, unknown>).dispatchId);
      const before = await api(port, 'GET', '/api/feast/routing-policy');
      const policyBefore = before.json.policy as Record<string, unknown>;
      const ledgerBefore = ((await api(port, 'GET', '/api/feast/dispatches')).json.data as Array<Record<string, unknown>>).map((d) => d.dispatchId);
      await stopPanel(panel);
      const stateFile = join(userDataDir, 'forge', 'feast-state.json');
      const state = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown[]>;
      assert.equal(state.schema, 'agent-os-feast-state/v1');
      const stalls = state.escalationStalls as Array<Record<string, unknown>>;
      const persisted = stalls.find((e) => e.taskRef === 'persist-demo');
      assert.equal(persisted?.count, 1, 'escalate stall count persisted to feast-state.json');
      assert.match(String(persisted?.lastLocalAttempt), /Local student answer/);
      stalls.push({ ...persisted, taskRef: 'expired-demo', updatedAt: new Date(Date.now() - 8 * 86_400_000).toISOString() });
      stalls.push({ ...persisted, taskRef: 'bad-demo', count: -3 });
      const records = state.dispatchRecords as Array<Record<string, unknown>>;
      assert.ok(records.some((r) => r.dispatchId === laterId && r.status === 'completed'), 'dispatch ledger persisted');
      const locals = state.localDispatches as Array<Record<string, unknown>>;
      assert.ok(locals.some((l) => l.dispatchId === laterId && l.taskRef === 'later-demo'), 'local dispatch persisted');
      records.push({ ...records[0], dispatchId: 'fd_tampered0001', machineId: 42 });
      locals.push({ ...locals[0], dispatchId: 'fd_nosuchrecord01' });
      const other = join(tmpDir, 'other-ws');
      state.policies.push({ ...(state.policies[0] as Record<string, unknown>), workspaceId: other, dataPolicyId: 'dp-unknown' });
      state.providerTerms.push({ providerId: 'evil-cloud', modelId: 'x', training: true, export: true, attestedBy: 'x', attestedAt: new Date().toISOString() });
      writeFileSync(stateFile, JSON.stringify(state));
      panel = bootPanel(port, env);
      await waitForPanel(port, panel);
      const after = await api(port, 'GET', '/api/feast/routing-policy');
      const policyAfter = after.json.policy as Record<string, unknown>;
      assert.equal(policyAfter.dataPolicyId, 'redacted-frontier');
      assert.equal(policyAfter.remainingBudgetUsd, policyBefore.remainingBudgetUsd, 'remaining budget preserved');
      assert.deepEqual(policyAfter.frontierTeacherRoles, policyBefore.frontierTeacherRoles);
      assert.equal(policyAfter.allowFrontierTrainingReuse, true);
      const terms = await api(port, 'GET', '/api/feast/distillation/provider-terms');
      const list = terms.json.data as Array<Record<string, unknown>>;
      assert.ok(list.some((a) => a.providerId === 'openai-compatible' && a.modelId === 'gpt-fake' && a.training === true), 'attestation preserved');
      assert.equal(list.some((a) => a.providerId === 'evil-cloud'), false, 'unknown provider dropped');
      const log = panel.output.join('');
      assert.match(log, /Dropped persisted routing policy/);
      assert.match(log, /Dropped persisted provider-terms attestation for unknown provider 'evil-cloud'/);
      assert.match(log, /Dropped an invalid persisted escalation-stall entry/);
      assert.match(log, /Dropped 1 persisted Feast dispatch record/);
      assert.match(log, /Dropped 1 invalid persisted local-dispatch entry/);
      const ledgerAfter = ((await api(port, 'GET', '/api/feast/dispatches')).json.data as Array<Record<string, unknown>>).map((d) => d.dispatchId);
      for (const id of ledgerBefore) assert.ok(ledgerAfter.includes(id), `ledger entry ${String(id)} restored`);
      // The owner's outcome for a dispatch made before the restart is accepted (no 404).
      const lateOutcome = await api(port, 'POST', '/api/feast/local-outcome', { dispatchId: laterId, solved: false });
      assert.equal(lateOutcome.status, 200, lateOutcome.text);
      assert.equal(lateOutcome.json.stalls, 1);
      assert.equal(lateOutcome.json.taskRef, 'later-demo');
      // The stall count survived the restart: the next attempt is counted as the second one.
      const post = await esc({ role: 'documentation', inputClass: 'summary', estimatedCostUsd: 0.05, execute: true, taskRef: 'persist-demo', task: 'Trace the leak.' });
      assert.equal(post.status, 200, post.text);
      assert.equal(post.json.retriesSoFar, 1, 'server-counted stalls persisted across the Panel restart');
      assert.equal(post.json.retriesSource, 'server');
      // An expired (TTL) entry is not restored and is not re-saved.
      const expired = await esc({ role: 'documentation', inputClass: 'summary', estimatedCostUsd: 0.05, taskRef: 'expired-demo' });
      assert.equal(expired.status, 200, expired.text);
      assert.equal(expired.json.retriesSoFar, 0, 'TTL-expired stall entry dropped');
      const pairs = await api(port, 'GET', '/api/feast/distillation/pairs?includeQuarantined=1');
      assert.equal(pairs.status, 200);
    });
  } finally {
    await stopPanel(panel);
    await new Promise<void>((r) => fake.server.close(() => r()));
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-feast-dag: Feast Task DAG dispatch, server stalls, cost floor, persistence, materialize\n');
  await partA();
  await partB();
  console.log(`\nverify-phase37-feast-dag: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('verify-phase37-feast-dag crashed:', err);
  process.exit(1);
});
