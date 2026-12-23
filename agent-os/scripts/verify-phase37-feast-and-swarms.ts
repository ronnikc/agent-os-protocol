// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 integrated verification (`verify-phase37-feast-and-swarms`).
 *
 *   1. BOOTS THE REAL LOCAL PANEL (`agent-os/scripts/agent-os-panel-server.ts`) on an ephemeral
 *      loopback port with isolated temp AGENT_OS_USER_DATA_DIR & AGENT_OS_ACTIVE_WORKSPACE_DIR.
 *      A loopback fake OpenAI-compatible server (the only seam: a real HTTP endpoint the real
 *      provider talks to) counts `/chat/completions` calls, and a fake llama.cpp `/models` endpoint
 *      gives the live probe one local agent. Verifies over real HTTP:
 *      - live topology with NO seeds (no frontier agent without a key; keys never returned);
 *      - parseBody sentinels (400 / 413), unknown fields, workspace pinning, 404 policy lookups;
 *      - local-only work, local-primary pause, ZERO provider calls on every refused escalation and
 *        exactly one call on a permitted one (with secrets redacted before sending);
 *      - distillation capture eligibility (capture toggle + grant + training reuse + provider terms),
 *        review without training, training without export, terms revocation → quarantine, and
 *        training revocation → purge;
 *      - Red/Blue: budget floor code, unauthorized targets, skipped targets, real findings only,
 *        human review state machine;
 *      - offline Grok fallback and Grok model validation in the routing policy;
 *      - cross-origin 403 on every route.
 *   2. Hosted surface guard: `handleFeastRoutes` with `getSurface: () => 'hosted'` and a parseBody
 *      spy → `403 FEAST_HOSTED_DENIED` before reading the body or touching state.
 *   3. Workstation Bridge topology: `probeFeastTopology` against a fake lobby `/bridges` response.
 *   4. Compiled `dist/workbench-ui/` (built here when missing): SwarmFeast markers, zero CDN links,
 *      zero inline `<script>` tags.
 *   5. Symmetrical `142 × 142 × 31` catalog audit.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { auditAgentRoster } from '@agent-os-protocol/protocol-core';
import { assertIndependentDistillationReviewer } from '@agent-os/forge';
import {
  FEAST_HOSTED_DENIED_CODE,
  FEAST_LOOPBACK_REQUIRED_CODE,
  FEAST_WORKSPACE_PINNED_CODE,
  createDefaultFeastRuntime,
  handleFeastRoutes,
} from './panel-routes/feast-routes.js';
import { probeFeastTopology } from './panel-routes/feast-topology.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const NODE = process.execPath;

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
      if (!addr || typeof addr === 'string') {
        srv.close(() => rej(new Error('Failed to bind ephemeral port')));
        return;
      }
      srv.close(() => res(addr.port));
    });
  });
}

/**
 * Paired operator factor (same-origin Origin + per-boot operator session), sent by default once the
 * suite has redeemed the Panel's printed one-time code. Owner-consent mutations need it; an explicit
 * header (e.g. a foreign Origin) still overrides it.
 */
let defaultHeaders: Record<string, string> = {};
const panelStdout = new WeakMap<ChildProcess, { out: string }>();

function api(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<ApiResponse> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) }
            : {}),
          ...defaultHeaders,
          ...headers,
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
            // non-JSON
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

/** Loopback fake OpenAI-compatible + llama.cpp endpoints; counts completion calls. */
interface FakeProvider {
  server: Server;
  port: number;
  chatCalls: number;
  lastChatBody: string;
  /** Completions served by the fake LOCAL llama.cpp runtime (a real local execution, no key). */
  localChatCalls: number;
}

async function startFakeProvider(): Promise<FakeProvider> {
  const state: FakeProvider = { server: null as unknown as Server, port: 0, chatCalls: 0, lastChatBody: '', localChatCalls: 0 };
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
        if (req.headers.authorization !== 'Bearer sk-local-test-key-000000000000') return send(401, { error: 'bad key' });
        return send(200, { data: [{ id: 'gpt-fake' }] });
      }
      if (req.method === 'GET' && url === '/llama/v1/models') return send(200, { data: [{ id: 'qwen-local-7b' }] });
      if (req.method === 'POST' && url === '/llama/v1/chat/completions') {
        if (req.headers.authorization?.includes('sk-local-test-key')) return send(400, { error: 'frontier key leaked to a local runtime' });
        state.localChatCalls += 1;
        return send(200, {
          choices: [{ message: { content: 'Local student answer: add a null check.' } }],
          usage: { prompt_tokens: 20, completion_tokens: 8 },
        });
      }
      if (req.method === 'POST' && url === '/v1/chat/completions') {
        state.chatCalls += 1;
        state.lastChatBody = Buffer.concat(chunks).toString('utf8');
        return send(200, {
          choices: [{ message: { content: 'Teacher answer: validate the input and add a regression test.' } }],
          usage: { prompt_tokens: 12, completion_tokens: 9 },
        });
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

function bootPanel(port: number, env: Record<string, string>): ChildProcess {
  // `--import tsx`: the Panel runs in this child, so stopping it ends the process that holds its files.
  const child = spawn(
    NODE,
    ['--import', 'tsx', join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', String(port)],
    {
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
        ...env,
      },
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    },
  );
  const buf = { out: '' };
  panelStdout.set(child, buf);
  child.stdout?.on('data', (c: Buffer) => {
    buf.out += c.toString('utf8');
    if (buf.out.length > 256 * 1024) buf.out = buf.out.slice(-128 * 1024);
  });
  return child;
}

/** Redeem the Panel's printed one-time pairing code as the human operator would. */
async function pairOperator(port: number, child: ChildProcess): Promise<void> {
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const code = /\/workbench\/pair#code=([A-Za-z0-9_~.-]+)/.exec(panelStdout.get(child)?.out ?? '')?.[1];
    if (code) {
      const r = await api(port, 'POST', '/api/workbench/operator/pair', { code }, { Origin: origin });
      if (r.status === 200 && typeof r.json.operatorSession === 'string') {
        defaultHeaders = { Origin: origin, 'X-Agent-OS-Operator-Session': r.json.operatorSession };
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Could not pair the operator with the Panel');
}

async function waitForPanel(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Panel server exited early with code ${child.exitCode}`);
    try {
      const res = await api(port, 'GET', '/api/workbench/capabilities');
      if (res.status === 200) {
        const topo = await api(port, 'GET', '/api/feast/topology');
        if (topo.status === 200 && topo.json.ok === true) return;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for Panel server on port ${port}`);
}

async function stopPanel(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resExit) => {
    const t = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resExit();
    }, 8_000);
    child.once('exit', () => {
      clearTimeout(t);
      resExit();
    });
  });
}

function matchRoute(pattern: string, path: string): Record<string, string> | null {
  const pParts = pattern.split('/');
  const pathParts = path.split('/');
  if (pParts.length !== pathParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pParts.length; i += 1) {
    if (pParts[i].startsWith(':')) {
      params[pParts[i].slice(1)] = decodeURIComponent(pathParts[i]);
    } else if (pParts[i] !== pathParts[i]) {
      return null;
    }
  }
  return params;
}

function seedWorkspace(ws: string): void {
  mkdirSync(join(ws, 'src'), { recursive: true });
  mkdirSync(join(ws, 'rules'), { recursive: true });
  mkdirSync(join(ws, 'tests'), { recursive: true });
  mkdirSync(join(ws, 'empty'), { recursive: true });
  writeFileSync(
    join(ws, 'src', 'hash.js'),
    "import { createHash } from 'node:crypto';\nexport const digest = (s) => createHash('md5').update(s).digest('hex');\n",
  );
  writeFileSync(join(ws, 'empty', 'README.txt'), 'nothing cryptographic here\n');
  writeFileSync(join(ws, 'rules', 'broken.yml'), 'title: Broken rule\nlogsource: {}\n');
  writeFileSync(join(ws, 'tests', 'ok.test.mjs'), "import test from 'node:test';\ntest('ok', () => {});\n");
}

const POLICY_BASE = {
  localPrimaryRoles: ['backend', 'frontend', 'test', 'implementation'],
  frontierTeacherRoles: ['security', 'planning', 'code-review'],
  escalateAfterRetries: 2,
};

async function main(): Promise<void> {
  console.log('\nverify-phase37-feast-and-swarms — Sprint 37.4.0 (real Panel HTTP)\n');

  const tmpDir = mkdtempSync(join(tmpdir(), 'aos-feast-panel-'));
  const userDataDir = join(tmpDir, 'user-data');
  const workspaceDir = join(tmpDir, 'workspace');
  const otherDir = join(tmpDir, 'other-ws');
  mkdirSync(otherDir, { recursive: true });
  seedWorkspace(workspaceDir);
  const port = await getFreePort();
  const fake = await startFakeProvider();
  let panel: ChildProcess | null = null;
  const OPENAI_KEY = 'sk-local-test-key-000000000000';

  const esc = (body: Record<string, unknown>): Promise<ApiResponse> =>
    api(port, 'POST', '/api/feast/escalate', { workspaceId: workspaceDir, ...body });
  const setPolicy = (body: Record<string, unknown>): Promise<ApiResponse> =>
    api(port, 'POST', '/api/feast/routing-policy', { workspaceId: workspaceDir, ...POLICY_BASE, ...body });

  try {
    panel = bootPanel(port, {
      AGENT_OS_USER_DATA_DIR: userDataDir,
      AGENT_OS_ACTIVE_WORKSPACE_DIR: workspaceDir,
      OPENAI_API_KEY: OPENAI_KEY,
      OPENAI_BASE_URL: `http://127.0.0.1:${fake.port}/v1`,
      OPENAI_MODEL: 'gpt-fake',
      LLAMACPP_BASE_URL: `http://127.0.0.1:${fake.port}/llama/v1`,
      // Explicit price so the server-side cost floor stays below the $0.05 estimates used here.
      AGENT_OS_FEAST_MODEL_PRICING: JSON.stringify({ 'openai-compatible/gpt-fake': { inputPerMTokUsd: 1, outputPerMTokUsd: 2 } }),
    });
    await waitForPanel(port, panel);

    await check('Owner-consent Feast/Forge mutations refuse an unpaired loopback client (403 CONTROLLER_OPERATOR_TOKEN_REQUIRED)', async () => {
      const agent = { Origin: `http://127.0.0.1:${port}` };
      const cases: Array<[string, Record<string, unknown>]> = [
        ['/api/feast/routing-policy', { workspaceId: workspaceDir, ...POLICY_BASE, allowFrontierTrainingReuse: true }],
        ['/api/feast/distillation/provider-terms', { providerId: 'openai-compatible', modelId: 'gpt-fake', training: true, export: false, attestedBy: 'agent' }],
        ['/api/feast/distillation/capture', { dispatchId: 'fd_x', format: 'sft', verification: { verified: true, method: 'human-review', verifiedBy: 'agent' } }],
        ['/api/feast/distillation/materialize', { workspaceId: workspaceDir }],
        ['/api/feast/distillation/export', { workspaceId: workspaceDir }],
        ['/api/loop/red-blue/findings/x/review', { decision: 'approve', reviewer: 'agent' }],
        ['/api/forge/permissions', { purpose: 'background-capture', eligibleSources: ['*'] }],
      ];
      for (const [p, body] of cases) {
        const r = await api(port, 'POST', p, body, agent);
        assert.equal(r.status, 403, `${p}: ${r.text}`);
        assert.equal(r.json.code, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', p);
      }
    });
    await pairOperator(port, panel);

    await check('GET /api/feast/topology is live (no seeds): keyed frontier only, probed local runtime, R-23 paging, no keys', async () => {
      const r = await api(port, 'GET', '/api/feast/topology?refresh=1&page=1&page_size=10');
      assert.equal(r.status, 200, r.text);
      assert.ok(Array.isArray(r.json.data), 'R-23 data[] required');
      assert.equal(typeof r.json.total, 'number');
      assert.equal(r.json.page, 1);
      assert.equal(r.json.page_size, 10);
      assert.equal(r.json.pageSize, 10);
      const frontier = r.json.frontierAgents as Array<{ providerId: string; online: boolean; model: string }>;
      assert.deepEqual(frontier.map((f) => f.providerId), ['openai-compatible'], 'only providers with a key are listed');
      assert.equal(frontier[0].online, true, 'authenticated /models probe → online');
      assert.equal(frontier[0].model, 'gpt-fake');
      const local = r.json.localAgents as Array<{ providerId: string; model: string }>;
      assert.ok(local.some((a) => a.providerId === 'llamacpp-local' && a.model === 'qwen-local-7b'), 'live llama.cpp probe');
      assert.ok(!local.some((a) => a.model === 'qwen2.5-coder:14b'), 'no seeded local agent');
      const machines = r.json.machines as Array<{ kind: string }>;
      assert.equal(machines[0].kind, 'this-machine');
      assert.equal(r.json.distillationPairsCaptured, 0);
      assert.equal(r.text.includes(OPENAI_KEY), false, 'API keys are never returned');
      const bad = await api(port, 'GET', '/api/feast/topology?page_size=0');
      assert.equal(bad.status, 400);
    });

    await check('Routing policy: defaults local-only, 404 unknown workspace, policies list, strict validation', async () => {
      const g = await api(port, 'GET', '/api/feast/routing-policy');
      assert.equal(g.status, 200);
      const p = g.json.policy as Record<string, unknown>;
      assert.equal(p.dataPolicyId, 'local-only');
      assert.equal(p.allowFrontierReview, false);
      assert.deepEqual(p.permittedDestinations, []);
      const unknown = await api(port, 'GET', `/api/feast/routing-policy?workspaceId=${encodeURIComponent(otherDir)}`);
      assert.equal(unknown.status, 404);
      assert.equal(unknown.json.code, 'FEAST_POLICY_NOT_FOUND');
      const pols = await api(port, 'GET', '/api/feast/policies');
      assert.ok((pols.json.dataPolicies as Array<{ id: string }>).some((d) => d.id === 'redacted-frontier'));

      const invalidJson = await api(port, 'POST', '/api/feast/routing-policy', '{"workspaceId":');
      assert.equal(invalidJson.status, 400);
      assert.equal(invalidJson.json.code, 'FEAST_INVALID_JSON');
      const huge = await api(port, 'POST', '/api/feast/routing-policy', JSON.stringify({ pad: 'x'.repeat(3 * 1024 * 1024) }));
      assert.equal(huge.status, 413);
      assert.equal(huge.json.code, 'FEAST_BODY_TOO_LARGE');
      const unknownField = await setPolicy({ dataPolicyId: 'local-only', costPolicyId: 'owner-cap-default', permittedDestinations: [], evil: 1 });
      assert.equal(unknownField.status, 400);
      assert.match(String(unknownField.json.error), /Unknown field/);
      const pinned = await api(port, 'POST', '/api/feast/routing-policy', {
        ...POLICY_BASE,
        workspaceId: otherDir,
        dataPolicyId: 'local-only',
        costPolicyId: 'owner-cap-default',
        permittedDestinations: [],
      });
      assert.equal(pinned.status, 403);
      assert.equal(pinned.json.code, FEAST_WORKSPACE_PINNED_CODE);
      const emptyDest = await setPolicy({ dataPolicyId: 'redacted-frontier', costPolicyId: 'owner-cap-default', permittedDestinations: [], allowFrontierReview: true });
      assert.equal(emptyDest.status, 400);
      const unknownDest = await setPolicy({ dataPolicyId: 'redacted-frontier', costPolicyId: 'owner-cap-default', permittedDestinations: ['evil-cloud'], allowFrontierReview: true });
      assert.equal(unknownDest.status, 400);
      const strBool = await setPolicy({ dataPolicyId: 'local-only', costPolicyId: 'owner-cap-default', permittedDestinations: [], allowFrontierReview: 'yes' });
      assert.equal(strBool.status, 400);
      const unknownPolicy = await setPolicy({ dataPolicyId: 'dp-1', costPolicyId: 'cp-1', permittedDestinations: [] });
      assert.equal(unknownPolicy.status, 400);
      assert.equal(unknownPolicy.json.code, 'FEAST_POLICY_INVALID');
      const overlap = await api(port, 'POST', '/api/feast/routing-policy', {
        workspaceId: workspaceDir,
        localPrimaryRoles: ['security'],
        frontierTeacherRoles: ['security'],
        escalateAfterRetries: 2,
        dataPolicyId: 'local-only',
        costPolicyId: 'owner-cap-default',
        permittedDestinations: [],
      });
      assert.equal(overlap.status, 400);
    });

    await check('Grok model picker: unknown Grok model refused (400 FEAST_INVALID_MODEL); a discovered model is stored', async () => {
      const badModel = await setPolicy({
        dataPolicyId: 'redacted-frontier',
        costPolicyId: 'owner-cap-default',
        permittedDestinations: ['xai-compatible'],
        allowFrontierReview: true,
        frontierModels: { 'xai-compatible': 'grok-imaginary-9' },
      });
      assert.equal(badModel.status, 400);
      assert.equal(badModel.json.code, 'FEAST_INVALID_MODEL');
      const ok = await setPolicy({
        dataPolicyId: 'redacted-frontier',
        costPolicyId: 'owner-cap-default',
        permittedDestinations: ['xai-compatible'],
        allowFrontierReview: true,
        frontierModels: { 'xai-compatible': 'grok-3' },
      });
      assert.equal(ok.status, 200, ok.text);
      assert.deepEqual((ok.json.policy as Record<string, unknown>).frontierModels, { 'xai-compatible': 'grok-3' });
      // xAI has no key → not online → a teacher role with a local agent stays local (zero frontier
      // calls); the local decision is EXECUTED on the live llama.cpp runtime.
      const before = fake.chatCalls;
      const localBefore = fake.localChatCalls;
      const d = await esc({ role: 'security', inputClass: 'diff', estimatedCostUsd: 0.05, preferredFrontierProvider: 'xai-compatible', frontierModel: 'grok-3', execute: true, task: 'review' });
      assert.equal(d.status, 200, d.text);
      assert.equal((d.json.decision as Record<string, unknown>).action, 'local');
      assert.equal(d.json.executed, true);
      assert.equal((d.json.dispatch as Record<string, unknown>).local, true);
      assert.equal(fake.chatCalls, before);
      assert.equal(fake.localChatCalls, localBefore + 1, 'local decision executed on the local runtime');
    });

    await check('Local-only policy: teacher role stays local, local-primary stall pauses for review, ZERO provider calls', async () => {
      const reset = await setPolicy({ dataPolicyId: 'local-only', costPolicyId: 'owner-cap-default', permittedDestinations: [] });
      assert.equal(reset.status, 200, reset.text);
      const before = fake.chatCalls;
      // Executions never take a client retry count (stalls are counted server-side).
      const clientRetries = await esc({ role: 'security', retriesSoFar: 5, inputClass: 'diff', estimatedCostUsd: 0.05, execute: true, task: 'Review this diff.' });
      assert.equal(clientRetries.status, 400);
      assert.equal(clientRetries.json.code, 'FEAST_RETRIES_SERVER_COUNTED');
      const sec = await esc({ role: 'security', inputClass: 'diff', estimatedCostUsd: 0.05, execute: true, task: 'Review this diff.' });
      assert.equal(sec.status, 200, sec.text);
      const d1 = sec.json.decision as Record<string, unknown>;
      assert.equal(d1.action, 'local');
      assert.equal(d1.providerId, 'llamacpp-local');
      assert.equal(d1.frontierCalled, false);
      assert.equal(sec.json.executed, true, 'the local decision runs on the live local runtime');
      assert.match(String((sec.json.dispatch as Record<string, unknown>).response), /Local student answer/);
      // Plan-only what-if previews may still pass a retry count.
      const teacherPreview = await esc({ role: 'security', retriesSoFar: 5, inputClass: 'diff', estimatedCostUsd: 0.05 });
      assert.equal((teacherPreview.json.decision as Record<string, unknown>).action, 'local', 'local-only policy never escalates');
      const be = await esc({ role: 'backend', retriesSoFar: 3, inputClass: 'diff', estimatedCostUsd: 0.05 });
      const d2 = be.json.decision as Record<string, unknown>;
      assert.equal(d2.action, 'paused');
      assert.equal(d2.status, 'paused_needs_review');
      const ok = await esc({ role: 'backend', retriesSoFar: 0, inputClass: 'diff', estimatedCostUsd: 0.05 });
      assert.equal((ok.json.decision as Record<string, unknown>).action, 'local');
      assert.equal(fake.chatCalls, before, 'no provider call under local-only');
      const strict = await esc({ role: 'backend', retriesSoFar: '1', inputClass: 'diff', estimatedCostUsd: 0.05 });
      assert.equal(strict.status, 400);
      const unk = await esc({ role: 'backend', retriesSoFar: 1, inputClass: 'diff', estimatedCostUsd: 0.05, sneaky: true });
      assert.equal(unk.status, 400);
      const pin = await api(port, 'POST', '/api/feast/escalate', { workspaceId: otherDir, role: 'backend', retriesSoFar: 0, inputClass: 'diff', estimatedCostUsd: 0 });
      assert.equal(pin.status, 403);
      assert.equal(pin.json.code, FEAST_WORKSPACE_PINNED_CODE);
    });

    let firstDispatchId = '';
    await check('Permitted escalation makes exactly ONE real provider call (secrets redacted); every refusal makes ZERO', async () => {
      const saved = await setPolicy({
        dataPolicyId: 'redacted-frontier',
        costPolicyId: 'owner-cap-default',
        permittedDestinations: ['openai-compatible'],
        allowFrontierReview: true,
        allowFrontierTrainingReuse: false,
        allowFrontierExport: false,
        remainingBudgetUsd: 1,
      });
      assert.equal(saved.status, 200, saved.text);
      const start = fake.chatCalls;
      const deniedCases: Array<Record<string, unknown>> = [
        { role: 'security', inputClass: 'diff', estimatedCostUsd: 0.05, preferredFrontierProvider: 'anthropic-compatible' },
        { role: 'security', inputClass: 'source-code', estimatedCostUsd: 0.05 },
        { role: 'security', inputClass: 'diff', estimatedCostUsd: 0.9 },
      ];
      for (const c of deniedCases) {
        const r = await esc({ ...c, execute: true, task: 'Explain the failure.' });
        assert.equal(r.status, 200, r.text);
        const d = r.json.decision as Record<string, unknown>;
        assert.notEqual(d.action, 'frontier', JSON.stringify(c));
        assert.equal(d.frontierCalled, false);
        // A refused escalation either pauses (nothing runs) or stays on the LOCAL runtime.
        if (r.json.executed === true) assert.equal((r.json.dispatch as Record<string, unknown>).local, true, JSON.stringify(c));
      }
      // A stalled local-primary role (plan preview) pauses for review instead of escalating.
      const stalledPreview = await esc({ role: 'backend', retriesSoFar: 9, inputClass: 'diff', estimatedCostUsd: 0.05 });
      assert.equal((stalledPreview.json.decision as Record<string, unknown>).action, 'paused');
      assert.equal(fake.chatCalls, start, 'refused escalations must make zero provider calls');

      const ok = await esc({
        role: 'security',
        inputClass: 'diff',
        estimatedCostUsd: 0.05,
        execute: true,
        task: 'Fix the auth check. Leaked key AKIAIOSFODNN7EXAMPLE must not leave.',
        localAttempt: 'if (user) return true;',
      });
      assert.equal(ok.status, 200, ok.text);
      assert.equal(ok.json.executed, true);
      const d = ok.json.decision as Record<string, unknown>;
      assert.equal(d.action, 'frontier');
      assert.equal(d.providerId, 'openai-compatible');
      assert.equal(d.model, 'gpt-fake');
      assert.equal(d.frontierCalled, true);
      assert.equal(d.trainingReusePermitted, false, 'review allowed without training');
      assert.equal(d.exportPermitted, false);
      assert.equal(fake.chatCalls, start + 1, 'exactly one provider call');
      assert.equal(fake.lastChatBody.includes('AKIAIOSFODNN7EXAMPLE'), false, 'secrets are redacted before dispatch');
      const dispatch = ok.json.dispatch as Record<string, unknown>;
      assert.match(String(dispatch.response), /Teacher answer/);
      firstDispatchId = String(dispatch.dispatchId);
      // Reserved max(estimate, server floor), then reconciled to the provider-reported usage.
      assert.equal(dispatch.reservedCostUsd, 0.05);
      assert.equal(dispatch.costBasis, 'reported-usage');
      const actual = Number(dispatch.actualCostUsd);
      assert.ok(actual > 0 && actual < 0.05, `actual cost from usage: ${actual}`);
      const pol = await api(port, 'GET', '/api/feast/routing-policy');
      assert.equal((pol.json.policy as Record<string, unknown>).remainingBudgetUsd, Number((1 - actual).toFixed(6)), 'budget debited by actual usage');
      const plan = await esc({ role: 'security', retriesSoFar: 0, inputClass: 'diff', estimatedCostUsd: 0.05 });
      assert.equal(plan.json.executed, false);
      assert.equal(fake.chatCalls, start + 1, 'plan-only escalation never calls the provider');
    });

    await check('Distillation: review-only policy → capture denied with reasons; no pair stored', async () => {
      const r = await api(port, 'POST', '/api/feast/distillation/capture', {
        dispatchId: firstDispatchId,
        format: 'dpo',
        verification: { verified: true, method: 'human-review', verifiedBy: 'operator' },
      });
      assert.equal(r.status, 403, r.text);
      assert.equal(r.json.code, 'DISTILLATION_PERMISSION_DENIED');
      const reasons = r.json.reasons as string[];
      assert.ok(reasons.includes('capture_disabled'));
      assert.ok(reasons.includes('capture_grant_required'));
      assert.ok(reasons.includes('workspace_training_reuse_false'));
      assert.ok(reasons.includes('provider_terms_training_unknown'));
      const missing = await api(port, 'POST', '/api/feast/distillation/capture', {
        dispatchId: 'fd_doesnotexist0000',
        format: 'sft',
        verification: { verified: true, method: 'human-review', verifiedBy: 'operator' },
      });
      assert.equal(missing.status, 404);
      const pairs = await api(port, 'GET', '/api/feast/distillation/pairs');
      assert.equal(pairs.json.total, 0);
    });

    await check('Distillation: capture + grant + training reuse + provider terms → pair captured; training without export', async () => {
      const grant = await api(port, 'POST', '/api/forge/permissions', { purpose: 'background-capture', eligibleSources: ['*'] });
      assert.equal(grant.status, 201, grant.text);
      const toggle = await api(port, 'POST', '/api/forge/capture-toggle', { enabled: true });
      assert.equal(toggle.status, 200, toggle.text);
      const pol = await setPolicy({
        dataPolicyId: 'redacted-frontier',
        costPolicyId: 'owner-cap-default',
        permittedDestinations: ['openai-compatible'],
        allowFrontierReview: true,
        allowFrontierTrainingReuse: true,
        allowFrontierExport: true, // the redacted-frontier data policy still forbids export
      });
      assert.equal(pol.status, 200, pol.text);
      assert.deepEqual(pol.json.permissions, { trainingReuse: true, export: false });
      const terms = await api(port, 'POST', '/api/feast/distillation/provider-terms', {
        providerId: 'openai-compatible',
        modelId: 'gpt-fake',
        training: true,
        export: false,
        attestedBy: 'workspace owner',
      });
      assert.equal(terms.status, 200, terms.text);
      const unverified = await api(port, 'POST', '/api/feast/distillation/capture', {
        dispatchId: firstDispatchId,
        format: 'dpo',
        verification: { verified: false, method: 'tests-passed', verifiedBy: 'operator' },
      });
      assert.equal(unverified.status, 403);
      // Machine verification is evidence, not a flag: no evidence → refused; evidence the Panel
      // cannot resolve to a recorded passing result → refused.
      const noEvidence = await api(port, 'POST', '/api/feast/distillation/capture', {
        dispatchId: firstDispatchId,
        format: 'dpo',
        verification: { verified: true, method: 'tests-passed', verifiedBy: 'operator' },
      });
      assert.equal(noEvidence.status, 403, noEvidence.text);
      assert.deepEqual(noEvidence.json.reasons, ['verification_evidence_required']);
      const forgedEvidence = await api(port, 'POST', '/api/feast/distillation/capture', {
        dispatchId: firstDispatchId,
        format: 'dpo',
        verification: { verified: true, method: 'verifier', verifiedBy: 'operator', evidence: { verifierId: 'unit-tests', resultDigest: 'a'.repeat(64) } },
      });
      assert.equal(forgedEvidence.status, 403, forgedEvidence.text);
      assert.deepEqual(forgedEvidence.json.reasons, ['verification_evidence_unverifiable']);
      const badEvidence = await api(port, 'POST', '/api/feast/distillation/capture', {
        dispatchId: firstDispatchId,
        format: 'dpo',
        verification: { verified: true, method: 'verifier', verifiedBy: 'operator', evidence: { verifierId: 'unit-tests', resultDigest: 'nope' } },
      });
      assert.equal(badEvidence.status, 400, badEvidence.text);
      const self = await api(port, 'POST', '/api/feast/distillation/capture', {
        dispatchId: firstDispatchId, format: 'dpo',
        verification: { verified: true, method: 'human-review', verifiedBy: ' OpenAI-Compatible ' },
      });
      assert.equal(self.status, 403, self.text);
      assert.match(self.text, /independent_reviewer_required/);
      const cap = await api(port, 'POST', '/api/feast/distillation/capture', {
        dispatchId: firstDispatchId,
        format: 'dpo',
        verification: { verified: true, method: 'human-review', verifiedBy: 'operator' },
      });
      assert.equal(cap.status, 201, cap.text);
      const pair = cap.json.pair as Record<string, unknown>;
      assert.equal(pair.providerId, 'openai-compatible');
      assert.equal(pair.sourceLineageId, firstDispatchId);
      assert.equal(String(pair.prompt).includes('AKIAIOSFODNN7EXAMPLE'), false);
      const ev = (pair.verification as { evidence: { verifierId: string; resultDigest: string } }).evidence;
      assert.equal(ev.verifierId, 'human-review');
      assert.match(ev.resultDigest, /^[0-9a-f]{64}$/, 'owner review recorded as a digest over the lineage');
      // Persisted only in the Panel's user-data dir under a 0600 HMAC key; never in the workspace.
      const distillDir = join(userDataDir, 'forge', 'distillation');
      assert.ok(existsSync(join(distillDir, 'distillation.key')), 'Panel-held key in user-data');
      if (process.platform !== 'win32') assert.equal(statSync(join(distillDir, 'distillation.key')).mode & 0o777, 0o600);
      const stores = readdirSync(join(distillDir, 'pairs'));
      assert.equal(stores.length, 1);
      const envelope = JSON.parse(readFileSync(join(distillDir, 'pairs', stores[0]!), 'utf8')) as { schema: string; mac: string; body: string };
      assert.equal(envelope.schema, 'agent-os-distillation-store/2');
      assert.match(envelope.mac, /^[0-9a-f]{64}$/);
      assert.equal(existsSync(join(workspaceDir, '.agent-os', 'forge', 'distillation-pairs.json')), false, 'nothing written to the workspace');
      const dup = await api(port, 'POST', '/api/feast/distillation/capture', {
        dispatchId: firstDispatchId,
        format: 'dpo',
        verification: { verified: true, method: 'human-review', verifiedBy: 'operator' },
      });
      assert.equal(dup.status, 403);
      const pairs = await api(port, 'GET', '/api/feast/distillation/pairs?page=1&page_size=5');
      assert.equal(pairs.json.total, 1);
      const row = (pairs.json.data as Array<Record<string, { eligible: boolean }>>)[0];
      assert.equal(row.training.eligible, true, 'training eligible');
      assert.equal(row.export.eligible, false, 'export NOT eligible (independent permission)');
      const topo = await api(port, 'GET', '/api/feast/topology');
      assert.equal(topo.json.distillationPairsCaptured, 1, 'topology counter comes from the distiller');
    });

    await check('Distillation revocation: provider terms revoke → quarantine; training revoke → purge', async () => {
      const rv = await api(port, 'POST', '/api/feast/distillation/provider-terms', { providerId: 'openai-compatible', modelId: 'gpt-fake', revoke: true });
      assert.equal(rv.status, 200, rv.text);
      assert.equal(rv.json.quarantinedPairs, 1);
      const active = await api(port, 'GET', '/api/feast/distillation/pairs');
      assert.equal(active.json.total, 0);
      const all = await api(port, 'GET', '/api/feast/distillation/pairs?includeQuarantined=1');
      assert.equal(all.json.total, 1);
      assert.equal((all.json.data as Array<Record<string, unknown>>)[0].status, 'quarantined');
      const off = await setPolicy({ dataPolicyId: 'local-only', costPolicyId: 'owner-cap-default', permittedDestinations: [] });
      assert.equal(off.status, 200);
      assert.equal(off.json.purgedPairs, 1);
      const after = await api(port, 'GET', '/api/feast/distillation/pairs?includeQuarantined=1');
      assert.equal(after.json.total, 0);
    });

    let findingId = '';
    await check('Red/Blue: picker targets, budget floor code, pinning, unauthorized target, unknown fields', async () => {
      const t = await api(port, 'GET', '/api/loop/red-blue/targets');
      assert.equal(t.status, 200);
      const opts = t.json.targets as Array<{ kind: string; target: string }>;
      assert.ok(opts.some((o) => o.kind === 'cbom-inventory' && o.target === 'src'));
      assert.ok(opts.some((o) => o.kind === 'soc-policy' && o.target === 'rules'));
      assert.ok(opts.some((o) => o.kind === 'regression-suite' && o.target === 'tests/ok.test.mjs'));
      const low = await api(port, 'POST', '/api/loop/red-blue/start', { workspaceDir, targets: [{ id: 'c1', kind: 'cbom-inventory', target: 'src' }], budgetCapUsd: 0.001 });
      assert.equal(low.status, 400);
      assert.equal(low.json.code, 'RED_BLUE_BUDGET_TOO_LOW');
      const pinned = await api(port, 'POST', '/api/loop/red-blue/start', { workspaceDir: otherDir, targets: [{ id: 'c1', kind: 'cbom-inventory', target: 'src' }], budgetCapUsd: 0.2 });
      assert.equal(pinned.status, 403);
      assert.equal(pinned.json.code, FEAST_WORKSPACE_PINNED_CODE);
      const escape = await api(port, 'POST', '/api/loop/red-blue/start', { workspaceDir, targets: [{ id: 'c1', kind: 'cbom-inventory', target: '../other-ws' }], budgetCapUsd: 0.2 });
      assert.equal(escape.status, 403);
      assert.equal(escape.json.code, 'RED_BLUE_TARGET_UNAUTHORIZED');
      const extra = await api(port, 'POST', '/api/loop/red-blue/start', { workspaceDir, targets: [{ id: 'c1', kind: 'cbom-inventory', target: 'src', cmd: 'rm' }], budgetCapUsd: 0.2 });
      assert.equal(extra.status, 400);
      const badKind = await api(port, 'POST', '/api/loop/red-blue/start', { workspaceDir, targets: [{ id: 'c1', kind: 'port-scan', target: 'src' }], budgetCapUsd: 0.2 });
      assert.equal(badKind.status, 400);
    });

    await check('Red/Blue sweep: real findings only, skipped targets reported, metered spend, human review state machine', async () => {
      const start = await api(port, 'POST', '/api/loop/red-blue/start', {
        workspaceDir,
        targets: [
          { id: 'cbom-src', kind: 'cbom-inventory', target: 'src' },
          { id: 'cbom-empty', kind: 'cbom-inventory', target: 'empty' },
          { id: 'missing', kind: 'cbom-inventory', target: 'does-not-exist' },
        ],
        budgetCapUsd: 0.25,
      });
      assert.equal(start.status, 200, start.text);
      const sweep = start.json.sweep as Record<string, unknown>;
      const skipped = start.json.skippedTargets as Array<{ checkId: string }>;
      assert.ok(skipped.some((s) => s.checkId === 'missing'), 'missing target reported as skipped');
      const findings = start.json.findings as Array<Record<string, unknown>>;
      assert.ok(findings.length >= 1, 'MD5 usage must be found');
      assert.ok(findings.every((f) => f.checkId === 'cbom-src'), 'no fabricated findings for clean / missing targets');
      assert.ok(findings.every((f) => f.reviewState === 'pending_review' && f.humanReviewRequired === true && f.autoApplied === false));
      assert.ok(findings.some((f) => String(f.location ?? '').includes('hash.js')));
      assert.ok(typeof sweep.spendUsd === 'number' && (sweep.spendUsd as number) > 0 && (sweep.spendUsd as number) <= 0.25);
      findingId = String(findings[0].findingId);

      const list = await api(port, 'GET', '/api/loop/red-blue/findings?page=1&page_size=10&reviewState=pending_review');
      assert.equal(list.status, 200);
      assert.ok((list.json.data as unknown[]).length >= 1);
      const approve = await api(port, 'POST', `/api/loop/red-blue/findings/${findingId}/review`, { decision: 'approve', reviewer: 'operator' });
      assert.equal(approve.status, 200, approve.text);
      const f = approve.json.finding as Record<string, unknown>;
      assert.equal(f.reviewState, 'approved');
      assert.equal(f.autoApplied, false);
      assert.equal(f.eligibleForTrainingReuse, false, 'local-only workspace → not eligible for training');
      assert.ok((f.trainingEligibilityReasons as string[]).includes('workspace_training_reuse_false'));
      const again = await api(port, 'POST', `/api/loop/red-blue/findings/${findingId}/review`, { decision: 'reject', reviewer: 'operator' });
      assert.equal(again.status, 409);
      assert.equal(again.json.code, 'RED_BLUE_REVIEW_CONFLICT');
      const nf = await api(port, 'POST', '/api/loop/red-blue/findings/nope/review', { decision: 'approve', reviewer: 'operator' });
      assert.equal(nf.status, 404);
    });

    // Watercooler routes moved to panel-routes/watercooler-routes.ts — covered by verify-phase37-watercooler.

    await check('GET /api/providers/xai/models returns curated fallback offline without crashing', async () => {
      const r = await api(port, 'GET', '/api/providers/xai/models');
      assert.equal(r.status, 200);
      assert.equal(r.json.provider, 'xai-compatible');
      assert.equal(r.json.source, 'fallback');
      const models = r.json.models as string[];
      assert.ok(models.includes('grok-4') && models.includes('grok-3') && models.includes('grok-3-mini'));
    });

    await check('Cross-origin requests receive 403 on every Feast route', async () => {
      const evilHeaders = { Origin: 'https://evil.example' };
      const cases: Array<[string, string]> = [
        ['GET', '/api/feast/topology'],
        ['GET', '/api/feast/policies'],
        ['GET', '/api/feast/routing-policy'],
        ['POST', '/api/feast/routing-policy'],
        ['POST', '/api/feast/escalate'],
        ['GET', '/api/feast/dispatches'],
        ['POST', '/api/feast/distillation/capture'],
        ['GET', '/api/feast/distillation/pairs'],
        ['POST', '/api/feast/distillation/provider-terms'],
        ['GET', '/api/loop/red-blue/findings'],
        ['GET', '/api/loop/red-blue/targets'],
        ['POST', '/api/loop/red-blue/start'],
        ['POST', '/api/loop/red-blue/findings/x/review'],
        ['GET', '/api/providers/xai/models'],
      ];
      for (const [m, p] of cases) {
        const r = await api(port, m, p, m === 'POST' ? {} : undefined, evilHeaders);
        assert.equal(r.status, 403, `${m} ${p} should reject cross-origin`);
        if (m === 'GET') {
          assert.equal(r.json.code, FEAST_LOOPBACK_REQUIRED_CODE, `${m} ${p} code`);
        } else {
          assert.ok(
            r.json.code === FEAST_LOOPBACK_REQUIRED_CODE || typeof r.json.error === 'string',
            `${m} ${p} expected refusal code or error message, got ${r.text}`,
          );
        }
      }
    });

    await check('Hosted surface returns 403 FEAST_HOSTED_DENIED BEFORE parseBody or any state mutation', async () => {
      const runtime = createDefaultFeastRuntime(workspaceDir);
      const initialPolicy = runtime.router.getRoutingPolicy(resolve(workspaceDir));
      let parseBodyCalls = 0;
      let probeCalls = 0;
      const cases: Array<[string, string]> = [
        ['GET', '/api/feast/topology'],
        ['GET', '/api/feast/routing-policy'],
        ['POST', '/api/feast/routing-policy'],
        ['POST', '/api/feast/escalate'],
        ['POST', '/api/feast/distillation/capture'],
        ['GET', '/api/feast/distillation/pairs'],
        ['POST', '/api/feast/distillation/provider-terms'],
        ['GET', '/api/loop/red-blue/findings'],
        ['GET', '/api/loop/red-blue/targets'],
        ['POST', '/api/loop/red-blue/start'],
        ['POST', '/api/loop/red-blue/findings/x/review'],
        ['GET', '/api/providers/xai/models'],
      ];
      for (const [m, p] of cases) {
        let statusOut = 0;
        let payloadOut: Record<string, unknown> = {};
        const handled = await handleFeastRoutes(
          {
            req: { method: m, url: p, headers: { host: '127.0.0.1:4800' } } as IncomingMessage,
            res: {} as ServerResponse,
            url: new URL(`http://127.0.0.1:4800${p}`),
            path: p,
            method: m,
            parseBody: async () => {
              parseBodyCalls += 1;
              throw new Error('parseBody MUST NOT be called on hosted surface!');
            },
            sendJson: (_res, data, status = 200) => {
              statusOut = status;
              payloadOut = data as Record<string, unknown>;
            },
            isAllowedLocalMutation: () => true,
            matchRoute,
            broadcastWs: () => undefined,
          },
          {
            getSurface: () => 'hosted',
            getActiveWorkspaceDir: () => workspaceDir,
            runtime,
            probeTopology: async () => {
              probeCalls += 1;
              throw new Error('topology must not be probed on hosted surface');
            },
          },
        );
        assert.equal(handled, true, `${m} ${p} must be handled`);
        assert.equal(statusOut, 403, `${m} ${p} must return 403 on hosted`);
        assert.equal(payloadOut.code, FEAST_HOSTED_DENIED_CODE, `${m} ${p} code`);
      }
      assert.equal(parseBodyCalls, 0, 'parseBody must be called 0 times on hosted surface');
      assert.equal(probeCalls, 0);
      assert.equal(runtime.sweeps.length, 0);
      assert.equal(runtime.findings.length, 0);
      assert.deepEqual(runtime.router.getRoutingPolicy(resolve(workspaceDir)), initialPolicy);
    });

    await check('Workstation Bridge nodes from the Swarm lobby become workspace-bound local agents (stale → offline)', async () => {
      const fresh = new Date().toISOString();
      const stale = new Date(Date.now() - 60 * 60_000).toISOString();
      const seen: string[] = [];
      const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
        const u = String(input);
        seen.push(u);
        if (u.endsWith('/bridges')) {
          assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer lobby-session-token');
          return new Response(
            JSON.stringify({
              nodes: [
                { node_id: 'ws-a', display_name: 'GPU box', platform: 'linux', online: true, last_heartbeat_at: fresh, local_models: ['llama3:8b'] },
                { node_id: 'ws-b', display_name: 'Old laptop', platform: 'macos', online: true, last_heartbeat_at: stale, local_models: ['phi3'] },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch;
      const snap = await probeFeastTopology(workspaceDir, {
        env: { AGENT_OS_LOBBY_URL: 'https://lobby.example.test', AGENT_OS_LOBBY_ID: 'lob1', AGENT_OS_LOBBY_SESSION_TOKEN: 'lobby-session-token' },
        fetchFn,
        probeHardware: async () => {
          throw new Error('no hardware probe in this check');
        },
        discoverLocal: async () => {
          throw new Error('no local runtimes in this check');
        },
      });
      assert.equal(snap.lobby.connected, true);
      assert.equal(snap.lobby.nodeCount, 2);
      const a = snap.localAgents.find((x) => x.hostMachineId === 'bridge:ws-a');
      const b = snap.localAgents.find((x) => x.hostMachineId === 'bridge:ws-b');
      assert.ok(a && a.online && a.workspaceIds.includes(workspaceDir));
      assert.ok(b && b.online === false, 'stale heartbeat → offline');
      assert.equal(snap.frontierAgents.length, 0, 'no frontier agents without keys');
      const insecure = await probeFeastTopology(workspaceDir, {
        env: { AGENT_OS_LOBBY_URL: 'http://lobby.example.test', AGENT_OS_LOBBY_ID: 'lob1', AGENT_OS_LOBBY_SESSION_TOKEN: 'lobby-session-token' },
        fetchFn,
        probeHardware: async () => {
          throw new Error('skip');
        },
        discoverLocal: async () => {
          throw new Error('skip');
        },
      });
      assert.equal(insecure.lobby.connected, false, 'token never sent to a non-https remote lobby');
    });

    await check('Compiled dist/workbench-ui/ includes SwarmFeast & Grok picker with zero CDN links or inline scripts', () => {
      const distDir = join(REPO_ROOT, 'dist', 'workbench-ui');
      if (!existsSync(join(distDir, 'index.html'))) {
        console.log('    (dist/workbench-ui missing — running npm run build-workbench-ui)');
        execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build-workbench-ui'], {
          cwd: REPO_ROOT,
          stdio: 'inherit',
          shell: process.platform === 'win32',
          windowsHide: true,
        });
      }
      assert.ok(existsSync(join(distDir, 'index.html')), 'dist/workbench-ui/index.html missing after build');
      const html = readFileSync(join(distDir, 'index.html'), 'utf8');
      assert.equal(/https?:\/\/(?!127\.0\.0\.1|localhost)/.test(html), false, 'index.html must have zero CDN links');
      const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(
        (m) => !/\bsrc=/.test(m[1]) && m[2].trim().length > 0,
      );
      assert.equal(inlineScripts.length, 0, 'index.html must have zero inline <script> tags');
      const assetsDir = join(distDir, 'assets');
      const jsText = readdirSync(assetsDir)
        .filter((f) => f.endsWith('.js'))
        .map((f) => readFileSync(join(assetsDir, f), 'utf8'))
        .join('\n');
      for (const marker of [
        '/api/feast/topology',
        '/api/providers/xai/models',
        '/api/feast/distillation/pairs',
        '/api/loop/red-blue/targets',
        'aria-live',
        'Pause Stream',
      ]) {
        assert.ok(jsText.includes(marker), `bundle missing ${marker}`);
      }
    });

    await check('Symmetrical 142×142×31 catalog audit passes with zero drift and zero overlap violations', () => {
      const audit = auditAgentRoster({ rootDir: REPO_ROOT });
      assert.equal(audit.violations.length, 0, `Roster violations: ${JSON.stringify(audit.violations)}`);
      assert.equal(audit.agentCount, 142, `Expected 142 agents, got ${audit.agentCount}`);
      assert.equal(audit.skillCount, 142, `Expected 142 skills, got ${audit.skillCount}`);
      const presets = JSON.parse(readFileSync(join(REPO_ROOT, 'agent-os', 'sub-agents', 'presets.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(Object.keys(presets).length, 31, `Expected 31 presets, got ${Object.keys(presets).length}`);
      assert.ok(presets['frontier-local-agent-feast-squad'], 'Missing frontier-local-agent-feast-squad preset');
      const syncOut = execFileSync(NODE, [join(REPO_ROOT, 'scripts', 'sync-roster-catalog.mjs'), '--check'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.ok(syncOut.includes('0 drift'), `Catalog drift detected: ${syncOut}`);
    });

    await check('37.6.8-2: participants cannot approve their own claimed success; independent reviewer allowed', () => {
      assert.throws(
        () => assertIndependentDistillationReviewer({ participantId: 'Node-Alpha', reviewerId: ' node-alpha ' }),
        /cannot approve its own claimed success/,
      );
      assert.doesNotThrow(() =>
        assertIndependentDistillationReviewer({ participantId: 'Node-Alpha', reviewerId: 'Reviewer-Beta' }),
      );
    });
  } finally {
    if (panel) await stopPanel(panel);
    await new Promise<void>((r) => fake.server.close(() => r()));
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\nverify-phase37-feast-and-swarms: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('verify-phase37-feast-and-swarms crashed:', err);
  process.exit(1);
});
