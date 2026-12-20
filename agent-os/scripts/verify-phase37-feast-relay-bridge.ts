// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 (AC1): REAL relays on a REAL standalone Swarm lobby
 * (`verify-phase37-feast-relay-bridge`).
 *
 * It boots `startLobbyServer` (with `AGENT_OS_LOBBY_FEAST=1`) and spawns real
 * `packages/relay/src/relay-server.ts` processes on the API runtime. The only seam is a fake
 * loopback model server (an Ollama / OpenAI-compatible `/v1/chat/completions` endpoint). It covers:
 *   - relays send self-asserted `capability_claims` automatically:
 *     - a local-only provider preset (Ollama) → `tier: 'local'`, plus provider/model labels and
 *       the `AGENT_OS_AGENT_ROLES` roles;
 *     - a cloud provider with no configured tier → NO tier (never guessed from a model name), and
 *       an invalid `AGENT_OS_AGENT_TIER` is dropped with a warning;
 *     - `--agent-tier frontier` → `tier: 'frontier'`;
 *   - the Workstation Bridge executor end to end:
 *     - the relay registers its bridge node;
 *     - a Task DAG node is proposed to that node and approved by the owner (verifier verdict);
 *     - the relay executes it on its local runtime and reports completion AUTOMATICALLY;
 *     - the node completes and the downstream node is promoted;
 *   - a failing local run is reported as `failed` automatically → a server-counted stall → the node
 *     is re-proposed;
 *   - the executor never runs an unapproved proposal, and never runs one twice.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { AgentToLobbyMessage, LobbyAgent, LobbyTask, LobbyToAgentMessage, VerificationVerdict } from '@agent-os-protocol/protocol-core';
import { InMemoryLobbyStore, startLobbyServer, type LobbyStore } from '@agent-os/lobby-server';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const NODE = process.execPath;
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const RELAY = join(REPO_ROOT, 'packages', 'relay', 'src', 'relay-server.ts');
const OWNER = 'did:ccd:testnet:relay-bridge-owner';
const RUN_TEXT = 'Bridge run complete: parser fixed and regression test added.';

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

function freePort(): Promise<number> {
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

async function waitUntil<T>(fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, what: string, timeoutMs = 45_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

// ── Fake loopback model server (the only seam) ──────────────────────────────

interface FakeModel {
  server: Server;
  port: number;
  bodies: string[];
}

function startFakeModel(): Promise<FakeModel> {
  const state: FakeModel = { server: null as unknown as Server, port: 0, bodies: [] };
  return new Promise((res) => {
    state.server = createHttpServer((req, resp) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const send = (status: number, data: unknown): void => {
          resp.writeHead(status, { 'content-type': 'application/json' });
          resp.end(JSON.stringify(data));
        };
        if (req.method === 'GET' && (req.url ?? '').endsWith('/models')) return send(200, { data: [{ id: 'qwen-test' }, { id: 'gpt-fake' }] });
        if (req.method !== 'POST' || !(req.url ?? '').endsWith('/chat/completions')) return send(404, { error: 'not found' });
        state.bodies.push(body);
        if (body.includes('FAIL-ME')) return send(500, { error: 'model crashed' });
        let stream = false;
        try {
          stream = (JSON.parse(body) as { stream?: boolean }).stream === true;
        } catch {
          /* non-JSON */
        }
        if (stream) {
          resp.writeHead(200, { 'content-type': 'text/event-stream' });
          resp.write(`data: ${JSON.stringify({ choices: [{ delta: { content: RUN_TEXT } }] })}\n\n`);
          resp.end('data: [DONE]\n\n');
          return;
        }
        return send(200, { choices: [{ message: { content: RUN_TEXT }, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 12 } });
      });
    });
    state.server.listen(0, '127.0.0.1', () => {
      const a = state.server.address();
      state.port = typeof a === 'object' && a ? a.port : 0;
      res(state);
    });
  });
}

// ── Real relay processes ────────────────────────────────────────────────────

interface RelayProc {
  child: ChildProcess;
  output: string[];
}

const SCRUBBED_ENV_KEYS = [
  'AGENT_OS_AGENT_TIER',
  'AGENT_OS_AGENT_ROLES',
  'AGENT_OS_BRIDGE_NODE_ID',
  'AGENT_OS_LOBBY_SESSION_TOKEN',
  'AGENT_OS_LOBBY_ID',
  'AGENT_OS_PROVIDER',
  'AGENT_OS_MODEL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'GEMINI_API_KEY',
  'XAI_API_KEY',
  'UNSLOTH_BASE_URL',
  'UNSLOTH_AUTH_TOKEN',
  'UNSLOTH_MODEL',
  'OLLAMA_BASE_URL',
  'OLLAMA_MODEL',
  'LMSTUDIO_BASE_URL',
  'LMSTUDIO_MODEL',
];

function spawnRelay(args: string[], env: Record<string, string>, userDataDir: string): RelayProc {
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const k of SCRUBBED_ENV_KEYS) delete base[k];
  const child = spawn(NODE, [TSX_CLI, RELAY, ...args], {
    cwd: REPO_ROOT,
    env: {
      ...base,
      AGENT_OS_RUNTIME: 'api',
      AGENT_OS_USER_DATA_DIR: userDataDir,
      AGENT_OS_MULTIPLEX_AGENTS: '0',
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

async function stopRelay(p: RelayProc | null): Promise<void> {
  if (!p || p.child.exitCode !== null) return;
  await new Promise<void>((res) => {
    const t = setTimeout(() => {
      p.child.kill('SIGKILL');
      res();
    }, 5000);
    p.child.once('exit', () => {
      clearTimeout(t);
      res();
    });
    p.child.kill();
  });
}

// ── WS Boss (a real lobby agent) ────────────────────────────────────────────

class Agent {
  agentId = '';
  readonly messages: LobbyToAgentMessage[] = [];
  private waiters: Array<{ pred: (m: LobbyToAgentMessage) => boolean; resolve: (m: LobbyToAgentMessage) => void }> = [];

  private constructor(private readonly socket: WebSocket) {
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

  static async connect(port: number, lobbyId: string, name: string, claims?: Record<string, unknown>): Promise<Agent> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/agent-lobby/ws/agent?lobby_id=${encodeURIComponent(lobbyId)}`);
    await new Promise<void>((res, rej) => {
      socket.once('open', () => res());
      socket.once('error', rej);
    });
    const a = new Agent(socket);
    a.send({ type: 'lobby-register', display_name: name, ...(claims ? { capability_claims: claims } : {}) } as AgentToLobbyMessage);
    const reg = await a.waitFor((m) => m.type === 'lobby-registered' || m.type === 'lobby-error');
    assert.equal(reg.type, 'lobby-registered', JSON.stringify(reg));
    a.agentId = (reg as { agent_id: string }).agent_id;
    return a;
  }

  send(msg: AgentToLobbyMessage): void {
    this.socket.send(JSON.stringify(msg));
  }

  waitFor(pred: (m: LobbyToAgentMessage) => boolean, timeoutMs = 45_000): Promise<LobbyToAgentMessage> {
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

const taskMsg = (type: string, pred: (t: LobbyTask) => boolean) => (m: LobbyToAgentMessage): boolean =>
  m.type === type && pred((m as unknown as { task: LobbyTask }).task);

async function createLobby(store: LobbyStore, name: string): Promise<string> {
  const lobbyId = `relay-${name}-${randomUUID().slice(0, 8)}`;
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

async function http(port: number, method: string, path: string, token: string, body?: unknown): Promise<{ status: number; json: Record<string, any>; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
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

function verdict(taskId: string): VerificationVerdict {
  return {
    verdictId: `verd_${randomUUID().slice(0, 8)}`,
    taskId,
    verifierId: 'unit-tests',
    kind: 'command',
    passed: true,
    artifactSha256: 'c'.repeat(64),
    summary: 'Unit tests passed on the workstation.',
    durationMs: 40,
    executedAt: new Date().toISOString(),
  };
}

const POLICY = {
  localPrimaryRoles: ['implementation', 'test'],
  frontierTeacherRoles: ['planning', 'security'],
  escalateAfterRetries: 2,
  remainingBudgetUsd: 5,
};

// ── Suite ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log('\nverify-phase37-feast-relay-bridge: real relays (claims + bridge executor) on a real Swarm lobby\n');
  const tmp = resolve(mkdtempSync(join(tmpdir(), 'aos-feast-relay-')));
  const userDataDir = join(tmp, 'user-data');
  mkdirSync(userDataDir, { recursive: true });
  const prevFeast = process.env.AGENT_OS_LOBBY_FEAST;
  process.env.AGENT_OS_LOBBY_FEAST = '1';
  const store = new InMemoryLobbyStore(join(tmp, 'lobby-store.json'), true);
  const server = await startLobbyServer({ port: 0, store, autoDefaultLobby: false });
  const fake = await startFakeModel();
  const lobbyA = await createLobby(store, 'claims');
  const lobbyB = await createLobby(store, 'bridge');
  const ownerA = issueSessionToken(OWNER, lobbyA);
  const ownerB = issueSessionToken(OWNER, lobbyB);
  const lobbyUrl = `http://127.0.0.1:${server.port}`;
  const relays: RelayProc[] = [];
  const agents: Agent[] = [];
  const executorState = join(tmp, 'bridge-executor.json');
  const roster = async (lobbyId: string, name: string): Promise<LobbyAgent | undefined> =>
    (await store.roster(lobbyId)).find((a) => a.display_name === name && a.status !== 'disconnected');

  try {
    assert.equal((await http(server.port, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyA}/feast/routing-policy`, ownerA, POLICY)).status, 200);
    assert.equal((await http(server.port, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyB}/feast/routing-policy`, ownerB, POLICY)).status, 200);

    // Relay 1: local-only Ollama preset + roles + Workstation Bridge executor (lobby B).
    relays.push(
      spawnRelay(['--port', String(await freePort()), '--agent-name', 'relay-bridge', '--lobby-id', lobbyB], {
        AGENT_OS_LOBBY_URL: lobbyUrl,
        AGENT_OS_PROVIDER: 'ollama-local',
        OLLAMA_BASE_URL: `http://127.0.0.1:${fake.port}/v1`,
        OLLAMA_MODEL: 'qwen-test',
        AGENT_OS_AGENT_ROLES: 'review, Docs!, review',
        AGENT_OS_LOBBY_SESSION_TOKEN: ownerB,
        AGENT_OS_BRIDGE_NODE_ID: 'ws-relay',
        AGENT_OS_BRIDGE_EXECUTOR_STATE_FILE: executorState,
        AGENT_OS_BRIDGE_POLL_MS: '300',
      }, userDataDir),
    );
    // Relay 2: cloud provider, invalid tier env → no tier (never guessed from the model name).
    relays.push(
      spawnRelay(['--port', String(await freePort()), '--agent-name', 'relay-cloud', '--lobby-id', lobbyA], {
        AGENT_OS_LOBBY_URL: lobbyUrl,
        AGENT_OS_PROVIDER: 'openai-compatible',
        OPENAI_API_KEY: 'sk-test-not-a-real-key-000000000000',
        OPENAI_BASE_URL: `http://127.0.0.1:${fake.port}/v1`,
        OPENAI_MODEL: 'gpt-fake',
        AGENT_OS_AGENT_TIER: 'cloud',
      }, userDataDir),
    );
    // Relay 3: explicit `--agent-tier frontier` + `--agent-roles`.
    relays.push(
      spawnRelay(['--port', String(await freePort()), '--agent-name', 'relay-frontier', '--lobby-id', lobbyA, '--agent-tier', 'frontier', '--agent-roles', 'planning,security'], {
        AGENT_OS_LOBBY_URL: lobbyUrl,
        AGENT_OS_PROVIDER: 'openai-compatible',
        OPENAI_API_KEY: 'sk-test-not-a-real-key-000000000000',
        OPENAI_BASE_URL: `http://127.0.0.1:${fake.port}/v1`,
        OPENAI_MODEL: 'gpt-fake',
      }, userDataDir),
    );

    await check('Relay on a local-only preset (Ollama) registers tier local + provider/model labels + its valid roles', async () => {
      const a = await waitUntil(() => roster(lobbyB, 'relay-bridge'), 'relay-bridge registered', 90_000);
      assert.deepEqual(a.capability_claims, { self_asserted: true, tier: 'local', roles: ['review'], provider: 'ollama-local', model: 'qwen-test' });
      assert.match(relays[0].output.join(''), /Ignoring invalid role 'docs!'/);
    });

    await check('Relay on a cloud provider with an invalid tier env sends NO tier (not guessed from the model name)', async () => {
      const a = await waitUntil(() => roster(lobbyA, 'relay-cloud'), 'relay-cloud registered', 90_000);
      assert.equal(a.capability_claims?.tier, undefined);
      assert.equal(a.capability_claims?.provider, 'openai-compatible');
      assert.equal(a.capability_claims?.model, 'gpt-fake');
      assert.equal(a.capability_claims?.roles, undefined);
      assert.match(relays[1].output.join(''), /Ignoring AGENT_OS_AGENT_TIER='cloud'/);
    });

    await check('Relay with --agent-tier frontier --agent-roles registers as a frontier-tier teacher (self-asserted)', async () => {
      const a = await waitUntil(() => roster(lobbyA, 'relay-frontier'), 'relay-frontier registered', 90_000);
      assert.deepEqual(a.capability_claims, { self_asserted: true, tier: 'frontier', roles: ['planning', 'security'], provider: 'openai-compatible', model: 'gpt-fake' });
    });

    const boss = await Agent.connect(server.port, lobbyB, 'boss-b', { tier: 'local', roles: ['coordination'] });
    agents.push(boss);
    boss.send({ type: 'lobby-boss-appoint', agent_id: boss.agentId } as AgentToLobbyMessage);
    await boss.waitFor((m) => m.type === 'lobby-boss-appointed');
    const create = (body: Record<string, unknown>): void =>
      boss.send({ type: 'lobby-task-create', title: 'Task', description: 'Do the work.', ...body } as AgentToLobbyMessage);
    const proposedTask = (title: string): Promise<LobbyTask> =>
      waitUntil(async () => (await store.listTasks(lobbyB)).find((t) => t.title === title && t.feast?.bridge_proposal_id), `${title} proposed`);

    await check('Bridge E2E: propose → owner approves → the relay EXECUTES on its local runtime → auto-complete → downstream promoted', async () => {
      const node = await waitUntil(async () => {
        const r = await http(server.port, 'GET', `/api/v1/agent-lobby/lobbies/${lobbyB}/bridges`, ownerB);
        return (r.json.nodes as Array<Record<string, any>> | undefined)?.find((n) => n.node_id === 'ws-relay');
      }, 'bridge node registered by the relay');
      assert.deepEqual(node.local_models, ['qwen-test']);
      create({ assigned_to: boss.agentId, title: 'Fix the tokenizer', description: 'Make the tokenizer handle CRLF.', category: 'implementation' });
      const task = await proposedTask('Fix the tokenizer');
      assert.equal(task.assigned_to, 'bridge:ws-relay', 'relay-bridge claims only "review": the node goes to the bridge');
      create({ assigned_to: boss.agentId, title: 'Announce the tokenizer fix', feast_role: 'coordination', feast_input_class: 'summary', depends_on: [task.task_id] });
      const pid = String(task.feast?.bridge_proposal_id);
      // Unapproved: the executor must not run it.
      await new Promise((r) => setTimeout(r, 1200));
      assert.equal(fake.bodies.some((b) => b.includes('Fix the tokenizer')), false, 'an unapproved proposal is never executed');
      const approve = await http(server.port, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyB}/bridges/ws-relay/proposals/${pid}/local-approve`, ownerB, { decision: 'approve', verifier_verdict: verdict(pid) });
      assert.equal(approve.status, 200, approve.text);
      const done = (await boss.waitFor(taskMsg('lobby-task-updated', (t) => t.task_id === task.task_id && t.status === 'completed'))) as unknown as { task: LobbyTask };
      assert.match(String(done.task.result), /Bridge run complete/);
      assert.ok(fake.bodies.some((b) => b.includes('Fix the tokenizer') && b.includes('APPROVED WORKSTATION BRIDGE PROPOSAL')), 'executed on the relay runtime');
      const next = (await boss.waitFor(taskMsg('lobby-task-assigned', (t) => t.title === 'Announce the tokenizer fix'))) as unknown as { task: LobbyTask };
      assert.equal(next.task.feast?.action, 'local');
      const proposals = await http(server.port, 'GET', `/api/v1/agent-lobby/lobbies/${lobbyB}/bridges/ws-relay/proposals`, ownerB);
      assert.equal((proposals.json.proposals as Array<Record<string, any>>).find((p) => p.proposal_id === pid)?.status, 'completed');
      // The relay records `reported` once the lobby's /complete reply reaches it, which can be after
      // the boss sees the task complete.
      await waitUntil(() => {
        try {
          const state = JSON.parse(readFileSync(executorState, 'utf8')) as { entries: Record<string, { state: string }> };
          return state.entries[pid]?.state === 'reported';
        } catch {
          return false;
        }
      }, 'executor recorded the delivered outcome', 15_000);
      const runs = fake.bodies.filter((b) => b.includes('Fix the tokenizer')).length;
      await new Promise((r) => setTimeout(r, 1200));
      assert.equal(fake.bodies.filter((b) => b.includes('Fix the tokenizer')).length, runs, 'never executed twice');
    });

    await check('Bridge E2E: a failing local run is reported as failed automatically → server-counted stall → re-proposed', async () => {
      create({ assigned_to: boss.agentId, title: 'Migrate the schema', description: 'FAIL-ME: migrate the schema.', category: 'implementation' });
      const task = await proposedTask('Migrate the schema');
      const pid = String(task.feast?.bridge_proposal_id);
      assert.equal((await http(server.port, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyB}/bridges/ws-relay/proposals/${pid}/local-approve`, ownerB, { decision: 'approve', verifier_verdict: verdict(pid) })).status, 200);
      const restaged = await waitUntil(async () => {
        const t = await store.getTask(lobbyB, task.task_id);
        return t?.feast?.bridge_proposal_id && t.feast.bridge_proposal_id !== pid ? t : undefined;
      }, 're-proposed after the failed run');
      assert.equal(restaged.feast?.stalls, 1);
      assert.match(String(restaged.feast?.last_local_attempt), /Local run failed/);
      const proposals = await http(server.port, 'GET', `/api/v1/agent-lobby/lobbies/${lobbyB}/bridges/ws-relay/proposals`, ownerB);
      const list = proposals.json.proposals as Array<Record<string, any>>;
      assert.equal(list.find((p) => p.proposal_id === pid)?.status, 'failed');
      assert.equal(list.find((p) => p.proposal_id === restaged.feast?.bridge_proposal_id)?.status, 'awaiting_local_approval', 'the new proposal waits for the owner');
      const stalled = (await store.listEvents(lobbyB)).filter((e) => e.type === 'feast_task_stalled' && (e.detail as Record<string, unknown>)?.task_id === task.task_id);
      assert.equal((stalled[0]?.detail as Record<string, unknown>)?.reason, 'bridge_failed');
    });
  } finally {
    for (const a of agents) a.close();
    for (const r of relays) await stopRelay(r);
    if (failed > 0) {
      for (const [i, r] of relays.entries()) console.error(`--- relay ${i} output (tail) ---\n${r.output.join('').slice(-3000)}`);
    }
    await server.close();
    await new Promise<void>((r) => fake.server.close(() => r()));
    if (prevFeast === undefined) delete process.env.AGENT_OS_LOBBY_FEAST;
    else process.env.AGENT_OS_LOBBY_FEAST = prevFeast;
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  console.log(`\nverify-phase37-feast-relay-bridge: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('verify-phase37-feast-relay-bridge crashed:', err);
  process.exit(1);
});
