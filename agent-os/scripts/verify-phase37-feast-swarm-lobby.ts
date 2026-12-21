// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 (AC1): Hybrid Feast routing on the STANDALONE Swarm lobby (`npm run lobby`), with
 * no code injection (`verify-phase37-feast-swarm-lobby`).
 *
 * It boots the real `startLobbyServer` with `AGENT_OS_LOBBY_FEAST=1`, then attaches real WebSocket
 * agents. They are a Boss, a frontier-tier agent and a local-tier agent, each with self-asserted
 * `capability_claims`. There is no fake at all: the lobby holds no provider keys and makes no
 * provider call. It covers:
 *   - disabled by default: the policy route answers 501 `FEAST_ROUTING_DISABLED`;
 *   - the owner / manager / Boss-only policy route: 401, 403, 404, strict query / JSON / fields /
 *     destinations / size (400 / 413), then set, read and audit event;
 *   - capability claims strictly validated at registration (lobby-error and the socket closed);
 *   - a teacher node is ASSIGNED to the frontier-tier agent, never to a local agent;
 *   - completion with reported usage settles the reserved budget; the downstream node is promoted
 *     to the local-tier agent;
 *   - role claims are authoritative: a frontier-tier agent never takes a local-primary node, and a
 *     node no agent claims pauses; a legacy agent with no claims is treated as role-capable and
 *     the decision event says so;
 *   - stall escalation: two real reported failures → the node is reassigned to the frontier-tier
 *     agent, carrying the redacted last local attempt;
 *   - a frontier-tier agent that leaves the lobby: the dispatch is settled as failed and the node
 *     pauses (no silent local fallback, even with a role-capable local agent online);
 *   - a reported failure pauses for review; a malformed usage report is refused; reported usage
 *     above the per-task cap is flagged and debited, after which the budget gate pauses the next
 *     teacher node;
 *   - the Workstation Bridge feedback loop: owner approval → node running; `/complete` → node
 *     completed and downstream promoted; rejection / failure → server-counted stall → re-proposed
 *     → paused for review;
 *   - a restart restores the lobby policies, today's spend and the dispatch ledger from
 *     `AGENT_OS_LOBBY_FEAST_STATE_FILE`. Invalid or expired entries are dropped with a warning. A
 *     shutdown is not an agent loss: a dispatch in flight at shutdown is settled by a late usage
 *     report (relayed by the owner) after the restart.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type {
  AgentToLobbyMessage,
  LobbyAgentCapabilityClaimsInput,
  LobbyTask,
  LobbyToAgentMessage,
  VerificationVerdict,
} from '@agent-os-protocol/protocol-core';
import {
  FEAST_BUDGET_EXHAUSTED_CODE,
  FEAST_COST_POLICY_DENIED_CODE,
  InMemoryLobbyStore,
  startLobbyServer,
  type LobbyStore,
  type RunningLobbyServer,
} from '@agent-os/lobby-server';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

const SECRET = 'AKIAIOSFODNN7EXAMPLE';
const OWNER = 'did:ccd:testnet:feast-owner';
const STRANGER = 'did:ccd:testnet:feast-stranger';
const FEAST_ENV_KEYS = ['AGENT_OS_LOBBY_FEAST', 'AGENT_OS_LOBBY_FEAST_STATE_FILE', 'AGENT_OS_FEAST_MODEL_PRICING'] as const;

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

// ── HTTP ────────────────────────────────────────────────────────────────────

interface Res {
  status: number;
  json: Record<string, any>;
  text: string;
}

async function http(port: number, method: string, path: string, token?: string, body?: unknown): Promise<Res> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, any> = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = {};
  }
  return { status: res.status, json, text };
}

// ── WebSocket agents ────────────────────────────────────────────────────────

class Agent {
  agentId = '';
  readonly messages: LobbyToAgentMessage[] = [];
  private waiters: Array<{ pred: (m: LobbyToAgentMessage) => boolean; resolve: (m: LobbyToAgentMessage) => void }> = [];
  readonly closed: Promise<number>;

  private constructor(private readonly socket: WebSocket) {
    this.closed = new Promise((res) => socket.once('close', (code) => res(code)));
    socket.on('message', (data) => {
      const m = JSON.parse(String(data)) as LobbyToAgentMessage;
      this.messages.push(m);
      this.waiters = this.waiters.filter((w) => {
        if (!w.pred(m)) return true;
        w.resolve(m);
        return false;
      });
    });
  }

  /** Opens a socket and registers; resolves with the first `lobby-registered` or `lobby-error`. */
  static async open(
    port: number,
    lobbyId: string,
    name: string,
    claims?: unknown,
    extra: Record<string, unknown> = {},
  ): Promise<{ agent: Agent; first: LobbyToAgentMessage }> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/agent-lobby/ws/agent?lobby_id=${encodeURIComponent(lobbyId)}`);
    await new Promise<void>((res, rej) => {
      socket.once('open', () => res());
      socket.once('error', rej);
    });
    const agent = new Agent(socket);
    agent.send({ type: 'lobby-register', display_name: name, ...extra, ...(claims !== undefined ? { capability_claims: claims } : {}) } as AgentToLobbyMessage);
    const first = await agent.waitFor((m) => m.type === 'lobby-registered' || m.type === 'lobby-error');
    if (first.type === 'lobby-registered') agent.agentId = (first as { agent_id: string }).agent_id;
    return { agent, first };
  }

  static async connect(port: number, lobbyId: string, name: string, claims?: LobbyAgentCapabilityClaimsInput): Promise<Agent> {
    const { agent, first } = await Agent.open(port, lobbyId, name, claims);
    assert.equal(first.type, 'lobby-registered', `${name} registered: ${JSON.stringify(first)}`);
    return agent;
  }

  send(msg: AgentToLobbyMessage): void {
    this.socket.send(JSON.stringify(msg));
  }

  waitFor(pred: (m: LobbyToAgentMessage) => boolean, timeoutMs = 15_000): Promise<LobbyToAgentMessage> {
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

  /** Count of messages already received (to wait only for NEW messages after an action). */
  mark(): number {
    return this.messages.length;
  }

  waitForAfter(mark: number, pred: (m: LobbyToAgentMessage) => boolean, timeoutMs = 15_000): Promise<LobbyToAgentMessage> {
    const hit = this.messages.slice(mark).find(pred);
    if (hit) return Promise.resolve(hit);
    return this.waitFor((m) => this.messages.indexOf(m) >= mark && pred(m), timeoutMs);
  }

  async close(): Promise<void> {
    this.socket.close();
    await this.closed;
  }
}

type TaskMsg = { type: string; task: LobbyTask };
const taskMsg = (type: string, pred: (t: LobbyTask) => boolean) => (m: LobbyToAgentMessage): boolean =>
  m.type === type && pred((m as unknown as TaskMsg).task);
const taskOf = (m: LobbyToAgentMessage): LobbyTask => (m as unknown as TaskMsg).task;

async function waitUntil<T>(fn: () => Promise<T | undefined | null | false>, what: string, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

// ── Fixtures ────────────────────────────────────────────────────────────────

async function createLobby(store: LobbyStore, name: string): Promise<string> {
  const lobbyId = `feast-${name}-${randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  await store.createLobby({
    lobby_id: lobbyId,
    org_id: 'default',
    name,
    status: 'active',
    visibility: 'public',
    created_by: OWNER,
    connected_agent_ids: [],
    message_seq: 0,
    created_at: now,
    updated_at: now,
  });
  await store.addMember({ id: `mem_${randomUUID()}`, lobby_id: lobbyId, identity_ref: OWNER, role: 'owner', status: 'active' });
  return lobbyId;
}

async function eventsOf(store: LobbyStore, lobbyId: string, type: string): Promise<Array<Record<string, any>>> {
  return (await store.listEvents(lobbyId)).filter((e) => e.type === type).map((e) => (e.detail ?? {}) as Record<string, any>);
}

function setFeastEnv(values: Partial<Record<(typeof FEAST_ENV_KEYS)[number], string>>): void {
  for (const k of FEAST_ENV_KEYS) {
    if (values[k] === undefined) delete process.env[k];
    else process.env[k] = values[k];
  }
}

const POLICY = {
  localPrimaryRoles: ['implementation', 'test'],
  frontierTeacherRoles: ['planning', 'security'],
  escalateAfterRetries: 2,
  remainingBudgetUsd: 5,
};

const PRICING = JSON.stringify({ 'lobby-frontier-agent/*': { inputPerMTokUsd: 1, outputPerMTokUsd: 2 } });

function verdict(taskId: string): VerificationVerdict {
  return {
    verdictId: `verd_${randomUUID().slice(0, 8)}`,
    taskId,
    verifierId: 'unit-tests',
    kind: 'command',
    passed: true,
    artifactSha256: 'b'.repeat(64),
    summary: 'Unit tests passed on the workstation.',
    durationMs: 50,
    executedAt: new Date().toISOString(),
  };
}

// ── Suite ───────────────────────────────────────────────────────────────────

async function disabledByDefault(): Promise<void> {
  setFeastEnv({});
  const tmp = resolve(mkdtempSync(join(tmpdir(), 'aos-feast-swarm-off-')));
  const store = new InMemoryLobbyStore(join(tmp, 'lobby-store.json'), true);
  const server = await startLobbyServer({ port: 0, store, autoDefaultLobby: false });
  try {
    const lobbyId = await createLobby(store, 'off');
    const token = issueSessionToken(OWNER, lobbyId);
    await check('Disabled by default: the policy route answers 501 FEAST_ROUTING_DISABLED; plain Boss assignment is kept', async () => {
      const r = await http(server.port, 'GET', `/api/v1/agent-lobby/lobbies/${lobbyId}/feast/routing-policy`, token);
      assert.equal(r.status, 501, r.text);
      assert.equal(r.json.code, 'FEAST_ROUTING_DISABLED');
      const boss = await Agent.connect(server.port, lobbyId, 'boss');
      const worker = await Agent.connect(server.port, lobbyId, 'worker', { tier: 'local', roles: ['implementation'] });
      try {
        boss.send({ type: 'lobby-boss-appoint', agent_id: boss.agentId } as AgentToLobbyMessage);
        await boss.waitFor((m) => m.type === 'lobby-boss-appointed');
        boss.send({ type: 'lobby-task-create', assigned_to: worker.agentId, title: 'Plan it', description: 'd', feast_role: 'planning' } as AgentToLobbyMessage);
        const assigned = taskOf(await worker.waitFor(taskMsg('lobby-task-assigned', (t) => t.title === 'Plan it')));
        assert.equal(assigned.feast, undefined, 'no Feast state on a lobby without Feast routing');
      } finally {
        await boss.close();
        await worker.close();
      }
    });
  } finally {
    await server.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function enabled(): Promise<void> {
  const tmp = resolve(mkdtempSync(join(tmpdir(), 'aos-feast-swarm-')));
  const stateFile = join(tmp, 'lobby-feast.json');
  setFeastEnv({ AGENT_OS_LOBBY_FEAST: '1', AGENT_OS_LOBBY_FEAST_STATE_FILE: stateFile, AGENT_OS_FEAST_MODEL_PRICING: PRICING });
  const store = new InMemoryLobbyStore(join(tmp, 'lobby-store.json'), true);
  let server: RunningLobbyServer | null = await startLobbyServer({ port: 0, store, autoDefaultLobby: false });
  const lobbyA = await createLobby(store, 'swarm');
  const lobbyB = await createLobby(store, 'bridge');
  const ownerA = issueSessionToken(OWNER, lobbyA);
  const ownerB = issueSessionToken(OWNER, lobbyB);
  const strangerA = issueSessionToken(STRANGER, lobbyA);
  const strangerB = issueSessionToken(STRANGER, lobbyB);
  const policyPath = (id: string): string => `/api/v1/agent-lobby/lobbies/${id}/feast/routing-policy`;
  const agents: Agent[] = [];
  const connect = async (lobbyId: string, name: string, claims?: LobbyAgentCapabilityClaimsInput): Promise<Agent> => {
    const a = await Agent.connect(server!.port, lobbyId, name, claims);
    agents.push(a);
    return a;
  };

  try {
    const port = (): number => server!.port;

    await check('Policy route: 404 unknown lobby, 401 unauthenticated, 403 non-manager, 404 before set, strict query/JSON/fields/destinations/size', async () => {
      assert.equal((await http(port(), 'GET', policyPath('no-such-lobby'), ownerA)).status, 404);
      const anon = await http(port(), 'GET', policyPath(lobbyA));
      assert.equal(anon.status, 401, anon.text);
      const stranger = await http(port(), 'POST', policyPath(lobbyA), strangerA, POLICY);
      assert.equal(stranger.status, 403, stranger.text);
      assert.equal(stranger.json.code, 'FEAST_POLICY_FORBIDDEN');
      const none = await http(port(), 'GET', policyPath(lobbyA), ownerA);
      assert.equal(none.status, 404);
      assert.equal(none.json.code, 'FEAST_POLICY_NOT_FOUND');
      assert.equal((await http(port(), 'GET', `${policyPath(lobbyA)}?x=1`, ownerA)).status, 400);
      const badJson = await http(port(), 'POST', policyPath(lobbyA), ownerA, '{not json');
      assert.equal(badJson.status, 400);
      assert.equal(badJson.json.code, 'FEAST_INVALID_JSON');
      const unknown = await http(port(), 'POST', policyPath(lobbyA), ownerA, { ...POLICY, allowFrontierExport: true });
      assert.equal(unknown.status, 400, unknown.text);
      assert.equal(unknown.json.code, 'FEAST_POLICY_INVALID');
      const keyed = await http(port(), 'POST', policyPath(lobbyA), ownerA, { ...POLICY, permittedDestinations: ['openai-compatible'] });
      assert.equal(keyed.status, 400, 'a Swarm lobby holds no provider keys');
      const big = await http(port(), 'POST', policyPath(lobbyA), ownerA, { ...POLICY, dataPolicyId: 'x'.repeat(70 * 1024) });
      assert.equal(big.status, 413);
      assert.equal((await http(port(), 'POST', policyPath(lobbyA), ownerA, [])).status, 400);
    });

    await check('Owner sets the lobby policy (200): destination lobby-frontier-agent, training/export off; GET + audit event', async () => {
      const set = await http(port(), 'POST', policyPath(lobbyA), ownerA, POLICY);
      assert.equal(set.status, 200, set.text);
      assert.deepEqual(set.json.policy.permittedDestinations, ['lobby-frontier-agent']);
      assert.equal(set.json.policy.allowFrontierTrainingReuse, false);
      assert.equal(set.json.policy.allowFrontierExport, false);
      const got = await http(port(), 'GET', policyPath(lobbyA), ownerA);
      assert.equal(got.status, 200);
      assert.equal(got.json.policy.lobbyId, lobbyA);
      assert.equal(got.json.daySpendUsd, 0);
      const evts = await eventsOf(store, lobbyA, 'feast_policy_updated');
      assert.equal(evts.length, 1);
      assert.equal(evts[0].action, 'set');
      const setB = await http(port(), 'PUT', policyPath(lobbyB), ownerB, POLICY);
      assert.equal(setB.status, 200, setB.text);
    });

    await check('Capability claims are validated at registration: bad tier / unknown field → lobby-error and the socket closes', async () => {
      for (const claims of [{ tier: 'cloud' }, { tier: 'frontier', api_key: 'x' }, { roles: ['Not A Slug'] }, { tier: 'local', model: `bearer ${'x'.repeat(300)}` }]) {
        const { agent, first } = await Agent.open(port(), lobbyA, 'bad-claims', claims);
        assert.equal(first.type, 'lobby-error', JSON.stringify(claims));
        await agent.closed;
      }
    });

    const boss = await connect(lobbyA, 'boss', { tier: 'local', roles: ['coordination'] });
    boss.send({ type: 'lobby-boss-appoint', agent_id: boss.agentId } as AgentToLobbyMessage);
    await boss.waitFor((m) => m.type === 'lobby-boss-appointed');
    let frontier = await connect(lobbyA, 'frontier-1', { tier: 'frontier', roles: ['planning', 'security', 'research'], provider: 'anthropic', model: 'claude-test' });
    const local = await connect(lobbyA, 'local-1', { tier: 'local', roles: ['implementation', 'test', 'research', 'security'], model: 'qwen-coder' });
    const create = (body: Record<string, unknown>): void =>
      boss.send({ type: 'lobby-task-create', title: 'Task', description: 'Do the work.', ...body } as AgentToLobbyMessage);
    const storedTask = (id: string): Promise<LobbyTask | undefined> => store.getTask(lobbyA, id);

    let planId = '';
    let implId = '';
    await check('Teacher node → ASSIGNED to the frontier-tier agent (its own key; no lobby provider call); claims recorded', async () => {
      create({ assigned_to: local.agentId, title: 'Plan the migration', description: 'Draft the plan.', feast_role: 'planning', feast_input_class: 'summary' });
      const t = taskOf(await frontier.waitFor(taskMsg('lobby-task-assigned', (x) => x.title === 'Plan the migration')));
      planId = t.task_id;
      assert.equal(t.assigned_to, frontier.agentId);
      assert.equal(t.feast?.action, 'frontier');
      assert.equal(t.feast?.remote, true);
      assert.equal(t.feast?.frontier_called, false, 'the lobby made no provider call');
      assert.equal(t.feast?.provider_id, 'lobby-frontier-agent');
      assert.equal(t.feast?.model, 'claude-test');
      assert.equal(t.feast?.role_claimed, true);
      assert.ok(t.feast?.dispatch_id);
      assert.equal(local.messages.some(taskMsg('lobby-task-assigned', (x) => x.task_id === planId)), false, 'never assigned to the local agent');
      const ev = (await eventsOf(store, lobbyA, 'feast_route_decided')).find((e) => e.task_id === planId);
      assert.equal(ev?.remote_frontier, true);
      assert.equal(ev?.role_claims, 'registered');
      assert.equal(ev?.capability_claims?.self_asserted, true, 'claims are shown as self-asserted');
      assert.equal(ev?.capability_claims?.tier, 'frontier');
      assert.ok(Number(ev?.reserved_cost_usd) >= 0.05, 'reservation >= estimate');
      const pol = await http(port(), 'GET', policyPath(lobbyA), ownerA);
      assert.equal(pol.json.dispatches[0].status, 'running');
      assert.equal(pol.json.dispatches[0].remote, true);
    });

    await check('Completion with reported usage settles the reservation; the downstream node is promoted to the local-tier agent', async () => {
      create({ assigned_to: local.agentId, title: 'Implement the plan', category: 'implementation', depends_on: [planId] });
      const pending = taskOf(await boss.waitFor(taskMsg('lobby-task-updated', (x) => x.title === 'Implement the plan')));
      implId = pending.task_id;
      assert.equal(local.messages.some(taskMsg('lobby-task-assigned', (x) => x.task_id === implId)), false, 'blocked until the plan completes');
      const before = (await http(port(), 'GET', policyPath(lobbyA), ownerA)).json.policy.remainingBudgetUsd as number;
      frontier.send({
        type: 'lobby-task-update',
        task_id: planId,
        status: 'completed',
        result: 'Plan: step 1, step 2.',
        usage: { input_tokens: 1000, output_tokens: 500 },
      } as AgentToLobbyMessage);
      const impl = taskOf(await local.waitFor(taskMsg('lobby-task-assigned', (x) => x.task_id === implId)));
      assert.equal(impl.feast?.action, 'local');
      assert.equal(impl.feast?.role_claimed, true);
      const done = await storedTask(planId);
      assert.equal(done?.status, 'completed');
      assert.equal(done?.feast?.actual_cost_usd, 0.002, '1000 in × $1/M + 500 out × $2/M');
      assert.equal(done?.feast?.cost_basis, 'reported-usage');
      const pol = await http(port(), 'GET', policyPath(lobbyA), ownerA);
      const rec = (pol.json.dispatches as Array<Record<string, any>>).find((d) => d.dispatchId === done?.feast?.dispatch_id);
      assert.equal(rec?.status, 'completed');
      assert.equal(pol.json.daySpendUsd, 0.002);
      assert.equal(pol.json.policy.remainingBudgetUsd, Number((before + Number(rec?.reservedCostUsd) - 0.002).toFixed(6)), 'reservation replaced by the reported usage');
      const ev = (await eventsOf(store, lobbyA, 'feast_frontier_completed')).find((e) => e.task_id === planId);
      assert.equal(ev?.remote, true);
      assert.equal(ev?.status, 'completed');
    });

    await check('Role claims are authoritative: a local-primary node assigned to the frontier agent goes to the local agent', async () => {
      create({ assigned_to: frontier.agentId, title: 'Write the tests', category: 'testing' });
      const t = taskOf(await local.waitFor(taskMsg('lobby-task-assigned', (x) => x.title === 'Write the tests')));
      assert.equal(t.feast?.action, 'local');
      assert.equal(frontier.messages.some(taskMsg('lobby-task-assigned', (x) => x.title === 'Write the tests')), false);
      const ev = (await eventsOf(store, lobbyA, 'feast_route_decided')).find((e) => e.task_id === t.task_id);
      assert.equal(ev?.reassigned_from, frontier.agentId);
      local.send({ type: 'lobby-task-update', task_id: t.task_id, status: 'completed', result: 'ok' } as AgentToLobbyMessage);
      local.send({ type: 'lobby-task-update', task_id: implId, status: 'completed', result: 'ok' } as AgentToLobbyMessage);
      await waitUntil(async () => (await storedTask(implId))?.status === 'completed', 'impl completed');
    });

    await check('No agent claims the role → paused with a code; a legacy agent (no claims) is role-capable and the event says so', async () => {
      create({ assigned_to: local.agentId, title: 'Deploy it', feast_role: 'deployment', feast_input_class: 'summary' });
      const paused = taskOf(await boss.waitFor(taskMsg('lobby-task-updated', (x) => x.title === 'Deploy it' && x.dag_state === 'paused')));
      assert.equal(paused.feast?.action, 'paused');
      assert.ok(paused.feast?.code, 'paused with a router code');
      assert.equal(local.messages.some(taskMsg('lobby-task-assigned', (x) => x.task_id === paused.task_id)), false);
      const legacy = await connect(lobbyA, 'legacy-agent');
      const mark = legacy.mark();
      boss.send({ type: 'lobby-task-update', task_id: paused.task_id, status: 'assigned' } as AgentToLobbyMessage);
      const t = taskOf(await legacy.waitForAfter(mark, taskMsg('lobby-task-assigned', (x) => x.task_id === paused.task_id)));
      assert.equal(t.feast?.action, 'local');
      assert.equal(t.feast?.role_claimed, false);
      const ev = (await eventsOf(store, lobbyA, 'feast_route_decided')).filter((e) => e.task_id === paused.task_id).pop();
      assert.equal(ev?.role_claims, 'none-registered (treated as role-capable)');
      legacy.send({ type: 'lobby-task-update', task_id: t.task_id, status: 'completed', result: 'deployed' } as AgentToLobbyMessage);
      await waitUntil(async () => (await storedTask(t.task_id))?.status === 'completed', 'deploy completed');
      await legacy.close();
    });

    await check('Stall escalation: two reported local failures → reassigned to the frontier-tier agent with the redacted last attempt', async () => {
      create({ assigned_to: local.agentId, title: 'Find the race', feast_role: 'research', feast_input_class: 'summary' });
      const first = taskOf(await local.waitFor(taskMsg('lobby-task-assigned', (x) => x.title === 'Find the race')));
      assert.equal(first.feast?.action, 'local');
      let mark = local.mark();
      local.send({ type: 'lobby-task-update', task_id: first.task_id, status: 'failed', result: 'attempt 1: no luck' } as AgentToLobbyMessage);
      const retry = taskOf(await local.waitForAfter(mark, taskMsg('lobby-task-assigned', (x) => x.task_id === first.task_id)));
      assert.equal(retry.feast?.stalls, 1);
      assert.equal(retry.feast?.action, 'local', 'below escalateAfterRetries → retried locally');
      mark = frontier.mark();
      local.send({ type: 'lobby-task-update', task_id: first.task_id, status: 'failed', result: `attempt 2: tried key ${SECRET}` } as AgentToLobbyMessage);
      const esc = taskOf(await frontier.waitForAfter(mark, taskMsg('lobby-task-assigned', (x) => x.task_id === first.task_id)));
      assert.equal(esc.feast?.action, 'frontier');
      assert.equal(esc.feast?.remote, true);
      assert.equal(esc.feast?.stalls, 2);
      assert.match(String(esc.feast?.last_local_attempt), /attempt 2/);
      assert.equal(String(esc.feast?.last_local_attempt).includes(SECRET), false, 'last local attempt redacted');
      assert.equal((await eventsOf(store, lobbyA, 'feast_task_stalled')).filter((e) => e.task_id === first.task_id).length, 2);

      // The frontier agent reports failure → paused for review (never silently re-routed).
      frontier.send({ type: 'lobby-task-update', task_id: first.task_id, status: 'failed', result: 'could not reproduce' } as AgentToLobbyMessage);
      const paused = await waitUntil(async () => {
        const t = await storedTask(first.task_id);
        return t?.dag_state === 'paused' ? t : undefined;
      }, 'paused after a remote failure');
      assert.equal(paused.feast?.code, 'FEAST_FRONTIER_DISPATCH_FAILED');
      assert.equal(paused.feast?.status, 'paused_needs_review');
      const pol = await http(port(), 'GET', policyPath(lobbyA), ownerA);
      assert.equal((pol.json.dispatches as Array<Record<string, any>>).find((d) => d.dispatchId === esc.feast?.dispatch_id)?.status, 'failed');
    });

    await check('Frontier-tier agent leaves → dispatch settled failed; node PAUSED even with a role-capable local agent online', async () => {
      create({ assigned_to: local.agentId, title: 'Security review', feast_role: 'security', feast_input_class: 'summary' });
      const t = taskOf(await frontier.waitFor(taskMsg('lobby-task-assigned', (x) => x.title === 'Security review')));
      const mark = local.mark();
      await frontier.close();
      const paused = await waitUntil(async () => {
        const x = await storedTask(t.task_id);
        return x?.dag_state === 'paused' ? x : undefined;
      }, 'paused after the frontier agent left');
      assert.ok(paused.feast?.code, 'paused with the refusal code');
      assert.equal(paused.feast?.status, 'paused_needs_review');
      assert.match(String(paused.progress), /never falls back/);
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(local.messages.slice(mark).some(taskMsg('lobby-task-assigned', (x) => x.task_id === t.task_id)), false, 'no silent local fallback');
      const lost = (await eventsOf(store, lobbyA, 'feast_frontier_completed')).find((e) => e.task_id === t.task_id);
      assert.equal(lost?.reason, 'agent_lost');
      const pol = await http(port(), 'GET', policyPath(lobbyA), ownerA);
      assert.equal((pol.json.dispatches as Array<Record<string, any>>).find((d) => d.dispatchId === t.feast?.dispatch_id)?.status, 'failed');
    });

    await check('Malformed usage refused; usage above the per-task cap is flagged and debited; the budget gate then pauses teacher nodes', async () => {
      frontier = await connect(lobbyA, 'frontier-2', { tier: 'frontier', roles: ['planning', 'security'], model: 'claude-test' });
      create({ assigned_to: local.agentId, title: 'Threat model', feast_role: 'security', feast_input_class: 'summary' });
      const t = taskOf(await frontier.waitFor(taskMsg('lobby-task-assigned', (x) => x.title === 'Threat model')));
      let mark = frontier.mark();
      frontier.send({ type: 'lobby-task-update', task_id: t.task_id, status: 'completed', result: 'x', usage: { tokens: 5 } } as unknown as AgentToLobbyMessage);
      const err = await frontier.waitForAfter(mark, (m) => m.type === 'lobby-error');
      assert.match(String((err as { error: string }).error), /usage/i);
      assert.equal((await storedTask(t.task_id))?.status, 'assigned', 'a refused report changes nothing');
      frontier.send({ type: 'lobby-task-update', task_id: t.task_id, status: 'completed', result: 'Model done.', usage: { cost_usd: 6 } } as AgentToLobbyMessage);
      const done = await waitUntil(async () => {
        const x = await storedTask(t.task_id);
        return x?.status === 'completed' ? x : undefined;
      }, 'threat model completed');
      assert.equal(done.feast?.cost_cap_exceeded, true);
      assert.equal(done.feast?.actual_cost_usd, 6);
      const cap = (await eventsOf(store, lobbyA, 'feast_cost_cap_exceeded')).find((e) => e.task_id === t.task_id);
      assert.equal(cap?.actual_cost_usd, 6);
      const pol = await http(port(), 'GET', policyPath(lobbyA), ownerA);
      assert.equal(pol.json.policy.remainingBudgetUsd, 0, 'reported spend debited from the remaining budget');
      mark = frontier.mark();
      create({ assigned_to: local.agentId, title: 'Plan phase 2', feast_role: 'planning', feast_input_class: 'summary' });
      const paused = taskOf(await boss.waitFor(taskMsg('lobby-task-updated', (x) => x.title === 'Plan phase 2' && x.dag_state === 'paused')));
      assert.ok([FEAST_BUDGET_EXHAUSTED_CODE, FEAST_COST_POLICY_DENIED_CODE].includes(String(paused.feast?.code) as never), String(paused.feast?.code));
      assert.equal(frontier.messages.slice(mark).some(taskMsg('lobby-task-assigned', (x) => x.task_id === paused.task_id)), false);
    });

    // ── Workstation Bridge feedback (lobby B) ──
    const bossB = await connect(lobbyB, 'boss-b', { tier: 'local', roles: ['coordination'] });
    bossB.send({ type: 'lobby-boss-appoint', agent_id: bossB.agentId } as AgentToLobbyMessage);
    await bossB.waitFor((m) => m.type === 'lobby-boss-appointed');
    const bridgeBase = `/api/v1/agent-lobby/lobbies/${lobbyB}/bridges`;
    const createB = (body: Record<string, unknown>): void =>
      bossB.send({ type: 'lobby-task-create', title: 'Task', description: 'Do the work.', ...body } as AgentToLobbyMessage);
    const taskB = (title: string): Promise<LobbyTask> =>
      waitUntil(async () => (await store.listTasks(lobbyB)).find((t) => t.title === title && t.feast?.bridge_proposal_id), `${title} proposed`);

    await check('Bridge: owner approval → node running; /complete → node completed and the downstream node promoted', async () => {
      const reg = await http(port(), 'POST', `${bridgeBase}/register`, ownerB, { node_id: 'ws-1', display_name: 'Workstation', local_models: ['qwen-coder'] });
      assert.equal(reg.status, 201, reg.text);
      createB({ assigned_to: bossB.agentId, title: 'Fix the parser', category: 'implementation' });
      const queued = await taskB('Fix the parser');
      assert.equal(queued.assigned_to, 'bridge:ws-1');
      createB({ assigned_to: bossB.agentId, title: 'Announce the fix', feast_role: 'coordination', feast_input_class: 'summary', depends_on: [queued.task_id] });
      const pid = String(queued.feast?.bridge_proposal_id);
      const early = await http(port(), 'POST', `${bridgeBase}/ws-1/proposals/${pid}/complete`, ownerB, { outcome: 'completed' });
      assert.equal(early.status, 409);
      assert.equal(early.json.code, 'PROPOSAL_NOT_APPROVED');
      const noVerdict = await http(port(), 'POST', `${bridgeBase}/ws-1/proposals/${pid}/local-approve`, ownerB, { decision: 'approve' });
      assert.equal(noVerdict.status, 409);
      const approve = await http(port(), 'POST', `${bridgeBase}/ws-1/proposals/${pid}/local-approve`, ownerB, { decision: 'approve', verifier_verdict: verdict(pid) });
      assert.equal(approve.status, 200, approve.text);
      const running = taskOf(await bossB.waitFor(taskMsg('lobby-task-updated', (x) => x.task_id === queued.task_id && x.status === 'in_progress')));
      assert.match(String(running.progress), /Approved by the workstation owner/);
      const extra = await http(port(), 'POST', `${bridgeBase}/ws-1/proposals/${pid}/complete`, ownerB, { outcome: 'completed', sneaky: 1 });
      assert.equal(extra.status, 400);
      const notOwner = await http(port(), 'POST', `${bridgeBase}/ws-1/proposals/${pid}/complete`, strangerB, { outcome: 'completed' });
      assert.equal(notOwner.status, 403);
      assert.equal(notOwner.json.code, 'NOT_WORKSTATION_OWNER');
      const badOutcome = await http(port(), 'POST', `${bridgeBase}/ws-1/proposals/${pid}/complete`, ownerB, { outcome: 'maybe' });
      assert.equal(badOutcome.status, 400);
      const complete = await http(port(), 'POST', `${bridgeBase}/ws-1/proposals/${pid}/complete`, ownerB, { outcome: 'completed', result: 'Parser fixed; regression test added.' });
      assert.equal(complete.status, 200, complete.text);
      assert.equal(complete.json.proposal.status, 'completed');
      const done = taskOf(await bossB.waitFor(taskMsg('lobby-task-updated', (x) => x.task_id === queued.task_id && x.status === 'completed')));
      assert.match(String(done.result), /Parser fixed/);
      const next = taskOf(await bossB.waitFor(taskMsg('lobby-task-assigned', (x) => x.title === 'Announce the fix')));
      assert.equal(next.feast?.action, 'local', 'downstream node promoted after the bridge completion');
      const fb = (await eventsOf(store, lobbyB, 'feast_bridge_outcome')).filter((e) => e.task_id === queued.task_id).map((e) => e.status);
      assert.deepEqual(fb, ['locally_approved', 'completed']);
      assert.equal((await eventsOf(store, lobbyB, 'bridge_proposal_completed')).length, 1, 'one owner audit event');
      const again = await http(port(), 'POST', `${bridgeBase}/ws-1/proposals/${pid}/complete`, ownerB, { outcome: 'completed' });
      assert.equal(again.status, 409, 'a proposal completes once');
    });

    await check('Bridge rejection and failure are server-counted stalls → re-proposed → local-primary paused for review', async () => {
      createB({ assigned_to: bossB.agentId, title: 'Refactor storage', category: 'implementation' });
      const first = await taskB('Refactor storage');
      const p1 = String(first.feast?.bridge_proposal_id);
      const reject = await http(port(), 'POST', `${bridgeBase}/ws-1/proposals/${p1}/local-approve`, ownerB, { decision: 'reject', notes: 'Too risky today.' });
      assert.equal(reject.status, 200, reject.text);
      const second = await waitUntil(async () => {
        const t = await store.getTask(lobbyB, first.task_id);
        return t?.feast?.bridge_proposal_id && t.feast.bridge_proposal_id !== p1 ? t : undefined;
      }, 're-proposed after rejection');
      assert.equal(second.feast?.stalls, 1);
      const p2 = String(second.feast?.bridge_proposal_id);
      assert.equal((await http(port(), 'POST', `${bridgeBase}/ws-1/proposals/${p2}/local-approve`, ownerB, { decision: 'approve', verifier_verdict: verdict(p2) })).status, 200);
      await waitUntil(async () => (await store.getTask(lobbyB, first.task_id))?.status === 'in_progress', 'running');
      const leaky = await http(port(), 'POST', `${bridgeBase}/ws-1/proposals/${p2}/complete`, ownerB, { outcome: 'failed', result: `migration crashed (key ${SECRET})` });
      assert.equal(leaky.status, 400, 'zero-secret bridge: secret-shaped outcomes are refused');
      assert.equal(leaky.json.code, 'SECRET_MATERIAL_FORBIDDEN');
      const failRes = await http(port(), 'POST', `${bridgeBase}/ws-1/proposals/${p2}/complete`, ownerB, { outcome: 'failed', result: 'migration crashed on step 3' });
      assert.equal(failRes.status, 200, failRes.text);
      assert.equal(failRes.json.proposal.status, 'failed');
      const paused = await waitUntil(async () => {
        const t = await store.getTask(lobbyB, first.task_id);
        return t?.dag_state === 'paused' ? t : undefined;
      }, 'paused after two bridge stalls');
      assert.equal(paused.feast?.stalls, 2);
      assert.equal(paused.feast?.status, 'paused_needs_review');
      assert.match(String(paused.feast?.last_local_attempt), /migration crashed on step 3/, 'the failure becomes the last local attempt');
      const reasons = (await eventsOf(store, lobbyB, 'feast_task_stalled')).filter((e) => e.task_id === first.task_id).map((e) => e.reason);
      assert.deepEqual(reasons, ['bridge_rejected', 'bridge_failed']);
    });

    await check("Restart: policies, today's spend and the dispatch ledger restored; an in-flight remote dispatch is settled by a late usage report", async () => {
      // An in-flight remote frontier dispatch in lobby B at shutdown time.
      const fb = await connect(lobbyB, 'frontier-b', { tier: 'frontier', roles: ['planning'], model: 'claude-test' });
      createB({ assigned_to: bossB.agentId, title: 'Plan the rollout', feast_role: 'planning', feast_input_class: 'summary' });
      const inflight = taskOf(await fb.waitFor(taskMsg('lobby-task-assigned', (x) => x.title === 'Plan the rollout')));
      const dispatchId = String(inflight.feast?.dispatch_id);
      const beforeB = await http(port(), 'GET', policyPath(lobbyB), ownerB);
      const reserved = Number((beforeB.json.dispatches as Array<Record<string, any>>).find((d) => d.dispatchId === dispatchId)?.reservedCostUsd);
      assert.ok(reserved > 0);
      assert.equal(beforeB.json.daySpendUsd, reserved, 'the reservation is debited');
      const before = await http(port(), 'GET', policyPath(lobbyA), ownerA);
      // Server shutdown with agents still connected: dropping their sockets is NOT an agent loss.
      await server!.close();
      server = null;
      for (const a of agents) await a.close().catch(() => undefined);
      agents.length = 0;
      if (process.platform !== 'win32') assert.equal(statSync(stateFile).mode & 0o777, 0o600, 'state file is owner-only');
      const state = JSON.parse(readFileSync(stateFile, 'utf8')) as {
        schema: string;
        policies: Array<Record<string, unknown>>;
        dispatches: Record<string, Array<Record<string, unknown>>>;
      };
      assert.equal(state.schema, 'agent-os-lobby-feast/v1');
      assert.equal(state.policies.length, 2);
      assert.equal(state.dispatches[lobbyB]?.find((d) => d.dispatchId === dispatchId)?.status, 'running', 'in-flight dispatch persisted');
      assert.ok(state.dispatches[lobbyA]?.length > 0, 'lobby A ledger persisted');
      state.policies.push({ ...state.policies[0], lobbyId: 'evil-lobby', permittedDestinations: ['openai-compatible'] });
      state.dispatches[lobbyA].push({ ...state.dispatches[lobbyA][0], dispatchId: 'fd_expired0001', startedAt: '2020-01-01T00:00:00.000Z', finishedAt: '2020-01-01T00:00:01.000Z' });
      state.dispatches[lobbyA].push({ dispatchId: 'not-an-id', status: 'running' });
      writeFileSync(stateFile, JSON.stringify(state));
      const warnings: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(' '));
      };
      try {
        server = await startLobbyServer({ port: 0, store, autoDefaultLobby: false });
      } finally {
        console.warn = origWarn;
      }
      const after = await http(port(), 'GET', policyPath(lobbyA), ownerA);
      assert.equal(after.status, 200, after.text);
      assert.deepEqual(after.json.policy.frontierTeacherRoles, before.json.policy.frontierTeacherRoles);
      assert.equal(after.json.policy.remainingBudgetUsd, before.json.policy.remainingBudgetUsd, 'remaining budget preserved');
      assert.equal(after.json.daySpendUsd, before.json.daySpendUsd, "today's spend preserved");
      assert.deepEqual(
        (after.json.dispatches as Array<Record<string, any>>).map((d) => d.dispatchId).sort(),
        (before.json.dispatches as Array<Record<string, any>>).map((d) => d.dispatchId).sort(),
        'lobby A ledger restored (expired / invalid entries dropped)',
      );
      assert.ok(warnings.some((w) => /Dropped persisted Feast policy for lobby 'evil-lobby'/.test(w)), warnings.join('\n'));
      assert.ok(warnings.some((w) => /Dropped 2 persisted Feast dispatch record/.test(w)), warnings.join('\n'));

      const afterB = await http(port(), 'GET', policyPath(lobbyB), ownerB);
      assert.equal((afterB.json.dispatches as Array<Record<string, any>>).find((d) => d.dispatchId === dispatchId)?.status, 'running', 'still reconcilable');
      assert.equal((await store.getTask(lobbyB, inflight.task_id))?.status, 'assigned', 'shutdown did not count as a lost agent');
      // The frontier agent reconnected under a new id; the owner (a human participant) relays its
      // late completion + usage report.
      const { agent: owner, first } = await Agent.open(port(), lobbyB, 'owner', undefined, { participant_type: 'human' });
      agents.push(owner);
      assert.equal(first.type, 'lobby-registered');
      owner.send({ type: 'lobby-task-update', task_id: inflight.task_id, status: 'completed', result: 'Rollout plan.', usage: { input_tokens: 1000, output_tokens: 500 } } as AgentToLobbyMessage);
      const settled = await waitUntil(async () => {
        const t = await store.getTask(lobbyB, inflight.task_id);
        return t?.status === 'completed' ? t : undefined;
      }, 'late report settled');
      assert.equal(settled.feast?.cost_basis, 'reported-usage');
      assert.equal(settled.feast?.actual_cost_usd, 0.002);
      const finalB = await http(port(), 'GET', policyPath(lobbyB), ownerB);
      assert.equal((finalB.json.dispatches as Array<Record<string, any>>).find((d) => d.dispatchId === dispatchId)?.status, 'completed');
      assert.equal(finalB.json.daySpendUsd, 0.002, 'reservation replaced by the late usage report');
      assert.equal(finalB.json.policy.remainingBudgetUsd, Number((beforeB.json.policy.remainingBudgetUsd + reserved - 0.002).toFixed(6)));

      const del = await http(port(), 'DELETE', policyPath(lobbyB), ownerB);
      assert.equal(del.status, 200);
      assert.equal((await http(port(), 'GET', policyPath(lobbyB), ownerB)).status, 404);
      const saved = JSON.parse(readFileSync(stateFile, 'utf8')) as { policies: Array<Record<string, unknown>>; dispatches: Record<string, unknown> };
      assert.deepEqual(saved.policies.map((p) => p.lobbyId), [lobbyA], 'removal persisted');
      assert.equal(saved.dispatches[lobbyB], undefined, 'a removed lobby policy drops its ledger from the file');
    });
  } finally {
    for (const a of agents) await a.close().catch(() => undefined);
    if (server) await server.close();
    setFeastEnv({});
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-feast-swarm-lobby: Hybrid Feast routing on the standalone Swarm lobby (real server + WS agents)\n');
  await disabledByDefault();
  await enabled();
  console.log(`\nverify-phase37-feast-swarm-lobby: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('verify-phase37-feast-swarm-lobby crashed:', err);
  process.exit(1);
});
