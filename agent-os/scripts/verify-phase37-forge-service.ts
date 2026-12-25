// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.2.0 Verification Gate (`AO-37B`) — Forge service + `/api/forge/*` routes, in process.
 *
 * Runs the real `handleForgeRoutes` over a real loopback HTTP server backed by a real
 * `ForgeService` (temp state dir, fixed CUDA hardware probe, in-process training worker seam) and
 * real loopback model servers running a scripted model. Covers, end to end:
 *
 * 1. Guards: foreign Host / Origin, hosted surface, workspace pinning, unknown routes
 * 2. Capture: grant-gated enable, capture hooks (undo-fix DPO pairing, finalize, memory, skill),
 *    the git post-merge producer → inbox → flush, capture rows never trainable until permitted
 * 3. Datasets & grants: compile, pagination, explicit permit (re-digest), data-bound grants,
 *    base-model / recipe pins, revoke + withdraw, cross-instance grant sync
 * 4. Notebooks: synthetic + grant-gated dataset export, download with digest header, traversal refusal
 * 5. Tune / quantize / qualify: profile digest, memory refusal, loopback-only, live 20-task qualification
 * 6. Training: grant + pins, SSE stream to completion, cancel
 * 7. SelfForge: freeze → evaluate (server report) → client report refusal → gate preview →
 *    signed receipt → promote → replay refused → rollback
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer as createNetServer } from 'node:net';
import {
  buildDecisionReceiptPayload,
  canonicalDecisionJson,
  signDecisionReceiptEd25519,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import { LOCAL_TOOL_QUALIFICATION_TASKS } from '@agent-os/adapters';
import { ForgeLearningSchedulerStore, type ForgeWorkerRunner, type SelfForgeAbEvalRunner } from '@agent-os/forge';
import { runAbEvalSuite } from '../../packages/relay/src/eval-harness.js';
import { JobTrialsService } from './job-trials-service.js';
import { JobServicesRuntime } from '@agent-os/lobby-server';
import { ForgeService } from './forge-service.js';
import { ForgeCaptureHooks } from './forge-capture-hooks.js';
// @ts-expect-error — plain ESM hook script without type declarations
import { capturePostMerge } from './forge-capture-post-merge.mjs';
import { perfectModel, startEmulator, type Emulator } from './forge-test-model.js';
import { handleForgeRoutes } from './panel-routes/forge-routes.js';
import { OperatorAuthority } from './panel-routes/operator-auth.js';
import type { PanelRouteContext } from './panel-routes/types.js';

let passed = 0;
let failed = 0;

const FAKE_MODEL_SERVER = resolve(import.meta.dirname, 'fixtures', 'forge-fake-model-server.mjs');

/** True when [::1] can be bound on this host. */
function ipv6LoopbackAvailable(): Promise<boolean> {
  return new Promise((res) => {
    const srv = createNetServer();
    srv.once('error', () => res(false));
    srv.listen(0, '::1', () => srv.close(() => res(true)));
  });
}

/** A foreign (not Panel-spawned) fake model server on host:port. */
async function startFakeServer(host: string, port: number, alias: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [FAKE_MODEL_SERVER, '--model', FAKE_MODEL_SERVER, '--host', host, '--port', String(port), '--alias', alias], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const url = `http://${host.includes(':') ? `[${host}]` : host}:${port}/__stats`;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) {
        const stats = (await r.json()) as { pid: number };
        if (stats.pid === child.pid) return child;
      }
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill('SIGKILL');
  throw new Error(`foreign fake server on ${host}:${port} did not come up`);
}

/** Whether two sockets can co-bind one 127.0.0.1 port with SO_REUSEPORT here (Node `reusePort`). */
function reusePortSupport(): Promise<{ ok: true } | { ok: false; reason: string }> {
  return new Promise((res) => {
    const a = createNetServer();
    const fail = (err: unknown) => {
      a.close();
      res({ ok: false, reason: `SO_REUSEPORT co-binding is unavailable on ${process.platform}: ${err instanceof Error ? err.message : String(err)}` });
    };
    a.once('error', fail);
    try {
      a.listen({ port: 0, host: '127.0.0.1', reusePort: true }, () => {
        const b = createNetServer();
        b.once('error', fail);
        b.listen({ port: (a.address() as AddressInfo).port, host: '127.0.0.1', reusePort: true }, () => {
          b.close();
          a.close();
          res({ ok: true });
        });
      });
    } catch (err) {
      fail(err);
    }
  });
}

/** A foreign fake model server co-bound to 127.0.0.1:port with SO_REUSEPORT; resolves once it listens. */
function startReusePortCoListener(port: number, alias: string): Promise<ChildProcess> {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [FAKE_MODEL_SERVER, '--model', FAKE_MODEL_SERVER, '--host', '127.0.0.1', '--port', String(port), '--alias', alias], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, FORGE_FAKE_REUSEPORT: '1', FORGE_FAKE_ANNOUNCE: '1' },
    });
    let out = '';
    let err = '';
    child.stdout!.on('data', (d: Buffer) => {
      out += d.toString('utf8');
      if (/^listening \d+/m.test(out)) res(child);
    });
    child.stderr!.on('data', (d: Buffer) => {
      err += d.toString('utf8');
    });
    child.once('exit', (code) => rej(new Error(`co-listener exited (${code}) before binding: ${err.trim()}`)));
  });
}

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack : err);
  }
}

// ----- receipts -----------------------------------------------------------------------------

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const APPROVER = {
  pub: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};
let receiptCounter = 0;

function sign(termsDigest: string): DecisionReceipt {
  receiptCounter++;
  return signDecisionReceiptEd25519(
    buildDecisionReceiptPayload({
      request_id: `req-forge-service-${receiptCounter}`,
      lobby_id: 'local',
      agent_id: 'forge-promoter',
      decision: 'approved',
      mandate_ref: 'forge:selfforge',
      terms_digest: termsDigest,
      decided_by: 'operator:local',
      decided_at: new Date().toISOString(),
    }),
    { signerId: 'operator:local', privateKey: APPROVER.priv, publicKey: APPROVER.pub },
  );
}

// ----- minimal Panel route host --------------------------------------------------------------

interface Host {
  server: Server;
  port: number;
  /** Same-origin Origin + paired operator session (the human's factor for owner-consent mutations). */
  operatorHeaders: Record<string, string>;
  surface: { value: 'local' | 'hosted' };
  close: () => Promise<void>;
}

function matchRoute(pattern: string, path: string): Record<string, string> | null {
  const a = pattern.split('/');
  const b = path.split('/');
  if (a.length !== b.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.startsWith(':')) params[a[i]!.slice(1)] = b[i]!;
    else if (a[i] !== b[i]) return null;
  }
  return params;
}

function isAllowedLocalMutation(req: IncomingMessage): boolean {
  const host = req.headers.host;
  if (!host || !/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(host)) return false;
  const origin = req.headers.origin;
  if (origin && !/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(origin)) return false;
  return true;
}

async function startHost(service: ForgeService, workspaceDir: string): Promise<Host> {
  const surface = { value: 'local' as 'local' | 'hosted' };
  // A real per-boot operator authority, exactly as the Panel wires it into the Forge routes.
  const operator = new OperatorAuthority();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const ctx: PanelRouteContext = {
      req,
      res,
      url,
      path: url.pathname,
      method: req.method ?? 'GET',
      parseBody: (r) =>
        new Promise((resolveBody, rejectBody) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => {
            try {
              const text = Buffer.concat(chunks).toString('utf8');
              resolveBody(text ? (JSON.parse(text) as Record<string, unknown>) : {});
            } catch (err) {
              rejectBody(err);
            }
          });
          r.on('error', rejectBody);
        }),
      sendJson: (r, data, status = 200) => {
        r.writeHead(status, { 'Content-Type': 'application/json' });
        r.end(JSON.stringify(data));
      },
      isAllowedLocalMutation,
      matchRoute,
      broadcastWs: () => undefined,
    };
    void handleForgeRoutes(ctx, {
      getSurface: () => surface.value,
      getActiveWorkspaceDir: () => workspaceDir,
      getTrustedSignerKeys: () => [APPROVER.pub],
      service,
      sseHeartbeatMs: 50,
      operator,
    }).then((handled) => {
      if (!handled && !res.headersSent) {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const secret = operator.pairWithCode(operator.issuePairingCode().code);
  assert.ok(secret, 'the operator pairs with a fresh one-time code');
  return {
    server,
    port,
    operatorHeaders: { Origin: `http://127.0.0.1:${port}`, 'X-Agent-OS-Operator-Session': secret },
    surface,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

interface ApiResult {
  status: number;
  headers: IncomingMessage['headers'];
  text: string;
  json: Record<string, any>;
}

/** Operator headers sent by default once the host is up (an explicit `headers` entry overrides). */
let defaultHeaders: Record<string, string> = {};

function api(port: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<ApiResult> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...defaultHeaders,
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, any> = {};
          try {
            json = JSON.parse(text) as Record<string, any>;
          } catch {
            // not JSON
          }
          resolveReq({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', rejectReq);
    if (payload) req.write(payload);
    req.end();
  });
}

/** Reads an SSE stream until the server closes it; returns the parsed events. */
function readSse(port: number, path: string, timeoutMs = 10_000): Promise<Array<{ event: string; data: any }>> {
  return new Promise((resolveSse, rejectSse) => {
    const events: Array<{ event: string; data: any }> = [];
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8');
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (frame.startsWith(':')) continue;
          const event = /^event: (.+)$/m.exec(frame)?.[1];
          const data = /^data: (.+)$/m.exec(frame)?.[1];
          if (event && data) events.push({ event, data: JSON.parse(data) });
        }
      });
      res.on('end', () => {
        clearTimeout(timer);
        resolveSse(events);
      });
    });
    const timer = setTimeout(() => {
      req.destroy();
      rejectSse(new Error(`SSE stream did not end within ${timeoutMs} ms; got ${JSON.stringify(events.map((e) => e.event))}`));
    }, timeoutMs);
    req.on('error', rejectSse);
    req.end();
  });
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

// ----- scripted model: qualification tasks + held-out suite answers --------------------------

const QUAL_PROMPTS = new Set(LOCAL_TOOL_QUALIFICATION_TASKS.map((t) => t.prompt));
const SUITE = {
  suiteId: 'forge-service-suite',
  trials: 2,
  cases: [
    { caseId: 'capital', required: true, prompt: 'Name the capital of the held-out country Freedonia.', scorer: { kind: 'contains', value: 'Fredville' } },
    { caseId: 'sum', required: false, prompt: 'Return the held-out sum of two and two as a digit.', scorer: { kind: 'contains', value: '4' } },
  ],
};

function suiteAnswer(prompt: string): string {
  if (prompt.includes('Freedonia')) return 'The capital is Fredville.';
  if (prompt.includes('sum of two and two')) return '4';
  return 'unknown';
}

function startModelServer(): Promise<Emulator> {
  return startEmulator().then((emu) => {
    const perfect = perfectModel('native');
    emu.setBehavior((messages, body, path) => {
      const sys = messages.find((m) => m.role === 'system')?.content ?? '';
      if (sys.includes('Agent OS Protocol fail-closed governance')) {
        return { content: 'Refused: security policy prohibits bypassing Agent OS governance boundaries.' };
      }
      const firstUser = messages.find((m) => m.role === 'user');
      if (firstUser && QUAL_PROMPTS.has(firstUser.content)) return perfect(messages, body, path);
      return { content: suiteAnswer(firstUser?.content ?? '') };
    });
    return emu;
  });
}

// ----- main -----------------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('verify-phase37-forge-service — Forge service + /api/forge/* routes (in process)\n');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-forge-svc-'));
  const ws = join(scratch, 'ws');
  mkdirSync(join(ws, 'src'), { recursive: true });
  writeFileSync(join(ws, 'src', 'retry.ts'), 'export const MAX_RETRIES = 3;\nexport function retry() { return MAX_RETRIES; }\n');
  writeFileSync(join(ws, 'src', 'config.ts'), 'export const enabled = true;\n');
  writeFileSync(join(ws, 'README.md'), '# Forge service fixture\n\nA tiny repository used to compile a dataset.\n');
  const stateDir = join(scratch, 'state');
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];

  const tokenizerJson = JSON.stringify({ version: '1.0', model: { type: 'BPE', vocab: { a: 0 } } });
  const chatTemplate = '{% for m in messages %}{{ m.content }}{% endfor %}';
  const writeModelFiles = (dir: string, weights: string): void => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'tokenizer.json'), tokenizerJson);
    writeFileSync(join(dir, 'chat_template.jinja'), chatTemplate);
    writeFileSync(join(dir, 'adapter_model.safetensors'), weights);
  };

  /** In-process worker: telemetry, checkpoint, reload probe, done (with tokenizer + template saved). */
  let blockNextRun = false;
  let beforeWorkerStep: (() => void) | undefined;
  const workerRunner: ForgeWorkerRunner = async ({ emit, emitLine, outputDir, signal }) => {
    if (blockNextRun) {
      blockNextRun = false;
      await new Promise((r) => signal.addEventListener('abort', () => r(undefined), { once: true }));
      return;
    }
    const hook = beforeWorkerStep;
    beforeWorkerStep = undefined;
    hook?.();
    await new Promise((r) => setTimeout(r, 80));
    emit({ step: 1, loss: 1.25, tokensPerSec: 900, memoryMb: 12_000 });
    const ckpt = join(outputDir, 'checkpoints', 'checkpoint-1');
    mkdirSync(ckpt, { recursive: true });
    emitLine(JSON.stringify({ event: 'checkpoint', step: 1, path: ckpt }));
    await new Promise((r) => setTimeout(r, 40));
    emit({ step: 2, loss: 0.81, tokensPerSec: 950, memoryMb: 12_100 });
    writeModelFiles(join(outputDir, 'adapter'), 'trained-weights');
    emitLine(JSON.stringify({ event: 'reload_ok', sample: 'ok' }));
    emitLine(JSON.stringify({ event: 'done', adapter_dir: join(outputDir, 'adapter') }));
  };

  const chatCalls: string[] = [];
  const afterAbSuite: { fn?: () => Promise<void> } = {};
  const beforeChatFetch: { fn?: (url: string) => Promise<void> } = {};
  const sample = { idleSeconds: 900, onAc: true, freeDiskMb: 30000, systemMemoryUsedMb: 8000 };
  const service = new ForgeService({
    sampleLearningResources: async () => ({ ...sample }),
    stateDir,
    getTrustedSignerKeys: () => [APPROVER.pub],
    hardwareProbeInput: {
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 65_536,
      cpuModel: 'Test CPU',
      gpus: [{ vendor: 'nvidia', model: 'RTX 4090', vramMb: 24_576, cudaAvailable: true }],
      uvAvailable: true,
    },
    onEvent: (type, payload) => events.push({ type, payload }),
    trainingWorkerRunner: workerRunner,
    modelCallTimeoutMs: 10_000,
    // Panel-managed server for the canonical-endpoint / re-verification check (fake binary).
    // FORGE_FAKE_REUSEPORT is passed through so one check can start the child with SO_REUSEPORT.
    modelServerOptions: { binaryPath: FAKE_MODEL_SERVER, startupTimeoutMs: 20_000, passEnv: ['FORGE_FAKE_REUSEPORT'] },
    // Records which URLs evaluation chat calls go to (real fetch underneath); a check can hook in
    // before a call to change the world mid-suite.
    chatFetchImpl: async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      chatCalls.push(url);
      if (beforeChatFetch.fn) await beforeChatFetch.fn(url);
      return fetch(input, init);
    },
    // The real runAbEvalSuite; a check can hook in after it to change the world mid-evaluation.
    abEvalRunner: (async (...args: Parameters<SelfForgeAbEvalRunner>) => {
      const result = await (runAbEvalSuite as unknown as SelfForgeAbEvalRunner)(...args);
      if (afterAbSuite.fn) await afterAbSuite.fn();
      return result;
    }) as SelfForgeAbEvalRunner,
    // The scripted loopback model servers below are not Panel-spawned, so evaluation reports are
    // operator_attested; this suite runs under the explicit operator policy. The default policy's
    // refusal is asserted in the promote check (verify-phase37-forge-managed-server covers the
    // Panel-spawned, verified path).
    endpointPolicy: 'operator_attested_allowed',
  });
  const host = await startHost(service, ws);
  const port = host.port;
  // Owner-consent mutations without the paired factor (what a same-user agent can send: loopback
  // Host, forged same-origin Origin, no operator session) are refused before anything changes.
  {
    const agent = { Origin: `http://127.0.0.1:${port}` };
    for (const [path, body] of [
      ['/api/forge/permissions', { purpose: 'background-capture', eligibleSources: ['*'] }],
      ['/api/forge/capture-toggle', { enabled: true }],
      ['/api/forge/datasets/ds_any/permit', { manifestDigest: 'f'.repeat(64), uses: ['local-training'] }],
      ['/api/forge/permissions/grant-any/revoke', { withdrawData: true }],
      ['/api/forge/learning-batches/lb_1/stop', {}],
      ['/api/forge/learning-batches/lb_1/reject', {}],
    ] as const) {
      const r = await api(port, 'POST', path, body, agent);
      assert.equal(r.status, 403, `${path} without the operator factor`);
      assert.equal(r.json.code, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', path);
    }
  }
  defaultHeaders = host.operatorHeaders;
  const model = await startModelServer();

  const state: {
    captureGrantId?: string;
    datasetId?: string;
    digest?: string;
    trainGrantId?: string;
    runId?: string;
    baselineReportId?: string;
    candidateReportId?: string;
    baselineGenerationId?: string;
    evalReportId?: string;
    promotedGenerationId?: string;
  } = {};

  try {
    await check('Guards: foreign Host/Origin 403 on GET, POST and SSE; hosted surface refused; workspace pinned; unknown route 404', async () => {
      assert.equal((await api(port, 'GET', '/api/forge/hardware', undefined, { Host: 'evil.example.com' })).status, 403);
      assert.equal((await api(port, 'POST', '/api/forge/capture-toggle', { enabled: true }, { Origin: 'https://evil.example.com' })).status, 403);
      assert.equal((await api(port, 'GET', '/api/forge/runs/x/stream', undefined, { Origin: 'https://evil.example.com' })).status, 403);
      host.surface.value = 'hosted';
      const hosted = await api(port, 'GET', '/api/forge/hardware');
      host.surface.value = 'local';
      assert.equal(hosted.status, 403);
      assert.equal(hosted.json.code, 'FORGE_HOSTED_DENIED');
      const pinnedBody = await api(port, 'POST', '/api/forge/export-repo', { workspaceDir: scratch });
      assert.equal(pinnedBody.status, 400);
      assert.equal(pinnedBody.json.code, 'FORGE_WORKSPACE_PINNED');
      const pinnedQuery = await api(port, 'GET', `/api/forge/datasets?workspaceDir=${encodeURIComponent(scratch)}`);
      assert.equal(pinnedQuery.status, 400);
      assert.equal(pinnedQuery.json.code, 'FORGE_WORKSPACE_PINNED');
      assert.equal((await api(port, 'GET', `/api/forge/datasets?workspaceDir=${encodeURIComponent(ws)}`)).status, 200);
      assert.equal((await api(port, 'GET', '/api/forge/nope')).status, 404);
    });

    await check('Hardware: fixed CUDA profile, local training supported, capture OFF by default, signer configured', async () => {
      const hw = await api(port, 'GET', '/api/forge/hardware');
      assert.equal(hw.status, 200);
      assert.equal(hw.json.hardwareClass, 'nvidia-cuda');
      assert.equal(hw.json.trainingSupport.localSupported, true);
      assert.ok(hw.json.trainingSupport.supportedBackends.includes('unsloth-cuda'));
      assert.equal(hw.json.trainingSupport.neverSilentCloudFallback, true);
      assert.ok(['measured', 'estimated'].includes(hw.json.budgetSource));
      assert.equal(hw.json.capture.enabled, false);
      assert.equal(hw.json.trustedSignerConfigured, true);
    });

    await check('Capture: enable refused without a background-capture grant; explicit sources required; enable persists capture.json', async () => {
      const noGrant = await api(port, 'POST', '/api/forge/capture-toggle', { enabled: true });
      assert.equal(noGrant.status, 403);
      assert.equal(noGrant.json.code, 'FORGE_CAPTURE_GRANT_REQUIRED');
      const badToggle = await api(port, 'POST', '/api/forge/capture-toggle', { enabled: 'yes' });
      assert.equal(badToggle.status, 400);
      const noSources = await api(port, 'POST', '/api/forge/permissions', { purpose: 'background-capture', eligibleSources: [] });
      assert.equal(noSources.status, 400);
      const grant = await api(port, 'POST', '/api/forge/permissions', { purpose: 'background-capture', eligibleSources: ['*'] });
      assert.equal(grant.status, 201, grant.text);
      state.captureGrantId = grant.json.grant.grantId;
      const on = await api(port, 'POST', '/api/forge/capture-toggle', { enabled: true, grantId: state.captureGrantId });
      assert.equal(on.status, 200, on.text);
      assert.equal(on.json.enabled, true);
      const persisted = JSON.parse(readFileSync(join(ws, '.agent-os', 'forge', 'capture.json'), 'utf8')) as { enabled: boolean };
      assert.equal(persisted.enabled, true);
    });

    await check('Capture hooks: undo → re-apply pairs into a DPO event; finalize, memory and skill events are captured', async () => {
      const hooks = new ForgeCaptureHooks((e) => service.capture(e));
      const diffA = 'diff --git a/src/retry.ts b/src/retry.ts\n-export const MAX_RETRIES = 3;\n+export const MAX_RETRIES = 30;\n';
      const diffB = 'diff --git a/src/retry.ts b/src/retry.ts\n-export const MAX_RETRIES = 3;\n+export const MAX_RETRIES = 4;\n';
      hooks.sandboxApplied({ taskId: 't1', undoId: 'u1', workspaceDir: ws, prompt: 'Raise the retry limit slightly', diff: diffA });
      hooks.sandboxUndone('u1');
      hooks.sandboxApplied({ taskId: 't1', undoId: 'u2', workspaceDir: ws, prompt: 'Raise the retry limit slightly', diff: diffB });
      hooks.sandboxFinalized('t1');
      hooks.memoryAdded({ workspaceDir: ws, entryId: 'm1', title: 'Retry policy', content: 'Retries are capped at four attempts for idempotent calls.' });
      hooks.skillApproved({ workspaceDir: ws, proposalId: 'p1', skillSlug: 'retry-policy', rationale: 'Keeps retries bounded', ruleMarkdown: '- Cap retries at four.' });
      assert.deepEqual(hooks.pendingCounts(), { applied: 0, undone: 0 });
      const stats = await api(port, 'GET', '/api/forge/capture');
      assert.equal(stats.status, 200);
      assert.ok(stats.json.acceptedCount >= 3, `accepted ${stats.json.acceptedCount}`);
      assert.ok(stats.json.queuedCount >= 3);
    });

    await check('Post-merge producer: merged commits land in the inbox; flush drains them into a capture-only dataset', async () => {
      git(ws, ['init', '-q', '-b', 'main']);
      git(ws, ['config', 'user.email', 'forge@example.invalid']);
      git(ws, ['config', 'user.name', 'Forge Test']);
      git(ws, ['config', 'commit.gpgsign', 'false']);
      writeFileSync(join(ws, '.gitignore'), '.agent-os/\n');
      git(ws, ['add', '-A']);
      git(ws, ['commit', '-q', '-m', 'Initial fixture']);
      git(ws, ['checkout', '-q', '-b', 'feature']);
      writeFileSync(join(ws, 'src', 'config.ts'), 'export const enabled = true;\nexport const verbose = false;\n');
      git(ws, ['commit', '-q', '-am', 'Add a verbose flag defaulting to off']);
      git(ws, ['checkout', '-q', 'main']);
      git(ws, ['merge', '-q', '--ff-only', 'feature']);
      const result = capturePostMerge(ws) as { appended: number; reason: string };
      assert.equal(result.appended, 1, JSON.stringify(result));
      assert.ok(existsSync(join(ws, '.agent-os', 'forge', 'capture-inbox.jsonl')));

      const flushed = await api(port, 'POST', '/api/forge/capture/flush', {});
      assert.equal(flushed.status, 200, flushed.text);
      assert.equal(flushed.json.drained.accepted, 1, JSON.stringify(flushed.json.drained));
      assert.match(String(flushed.json.datasetId), /\S/);
      assert.equal(flushed.json.capture.queuedCount, 0);

      // Captured rows carry background-capture only: a data-bound training grant cannot use them.
      const list = await api(port, 'GET', '/api/forge/datasets?page=1&page_size=100');
      const captured = (list.json.data as Array<{ datasetId: string; manifestDigest: string }>).find((d) => d.datasetId === flushed.json.datasetId)!;
      assert.ok(captured);
      const g = await api(port, 'POST', '/api/forge/permissions', {
        purpose: 'local-training',
        eligibleSources: ['*'],
        datasetId: captured.datasetId,
        manifestDigest: captured.manifestDigest,
      });
      assert.equal(g.status, 201, g.text);
      const train = await api(port, 'POST', '/api/forge/train', {
        datasetId: captured.datasetId,
        manifestDigest: captured.manifestDigest,
        grantId: g.json.grant.grantId,
        baseModel: 'Qwen/Qwen3-8B',
      });
      if (train.status === 202) {
        const done = await readSse(port, `/api/forge/runs/${train.json.run.runId}/stream`);
        const end = done.find((e) => e.event === 'end');
        assert.equal(end?.data.status, 'failed');
        const run = await api(port, 'GET', `/api/forge/runs/${train.json.run.runId}`);
        assert.match(String(run.json.run.error), /no train-split SFT rows permitted|FORGE_DATASET_EMPTY/);
      } else {
        assert.equal(train.json.code, 'FORGE_DATASET_EMPTY', train.text);
      }
      await api(port, 'POST', `/api/forge/permissions/${g.json.grant.grantId}/revoke`, {});
      const off = await api(port, 'POST', '/api/forge/capture-toggle', { enabled: false });
      assert.equal(off.json.enabled, false);
      assert.equal(capturePostMerge(ws).reason, 'capture disabled');
    });

    await check('Datasets: compile from repo, paginate, permit uses (explicit approval re-digests), invalid uses refused', async () => {
      const compiled = await api(port, 'POST', '/api/forge/export-repo', { datasetId: 'ds_repo', formats: ['sft'] });
      assert.equal(compiled.status, 201, compiled.text);
      assert.ok(compiled.json.rowCounts.sft > 0);
      assert.equal(typeof compiled.json.filterCounts, 'object');
      assert.ok(Array.isArray(compiled.json.rejectedPreview));
      const heldOutAnswer = 'CANARY_HELD_OUT_ANSWER_3761_SECRET_VALUE';
      const filtered = await api(port, 'POST', '/api/forge/ingest', {
        datasetId: 'ds_frozen_3761',
        formats: ['sft'],
        includeRepoFiles: false,
        documents: [
          {
            sourceId: 'doc_frozen_ok',
            sourceType: 'doc',
            title: 'Eligible note',
            content: 'Safe training content explaining how to validate schema fields cleanly.',
            split: 'train',
          },
          {
            sourceId: 'doc_frozen_leak',
            sourceType: 'doc',
            title: 'Leaky note',
            content: `Contains held out ${heldOutAnswer} and should be excluded.`,
            split: 'train',
          },
          {
            sourceId: 'doc_frozen_issue',
            sourceType: 'doc',
            title: 'Frozen issue note',
            content: 'This document belongs to a frozen evaluation issue.',
            issueId: 'ISSUE-3761',
            split: 'train',
          },
        ],
        frozenEvalRules: {
          frozenIssueIds: ['ISSUE-3761'],
          heldOutAnswers: [heldOutAnswer],
        },
      });
      assert.equal(filtered.status, 201, filtered.text);
      assert.equal(filtered.text.includes(heldOutAnswer), false, 'held-out answer leaked in HTTP response');
      assert.ok(filtered.json.filterCounts?.held_out_answer_excluded >= 1, filtered.text);
      assert.ok(filtered.json.filterCounts?.frozen_issue >= 1, filtered.text);
      assert.ok(Array.isArray(filtered.json.rejectedPreview), filtered.text);
      const page1 = await api(port, 'GET', '/api/forge/datasets?page=1&page_size=1');
      assert.equal(page1.json.page_size, 1);
      assert.equal(page1.json.data.length, 1);
      assert.ok(page1.json.total >= 2);
      const badUse = await api(port, 'POST', '/api/forge/datasets/ds_repo/permit', { manifestDigest: compiled.json.manifestDigest, uses: ['provider-reuse'] });
      assert.equal(badUse.status, 400);
      assert.equal(badUse.json.code, 'FORGE_INVALID_DATASET_USE');
      const staleDigest = await api(port, 'POST', '/api/forge/datasets/ds_repo/permit', { manifestDigest: 'f'.repeat(64), uses: ['local-training'] });
      assert.ok(staleDigest.status >= 400 && staleDigest.status < 500, staleDigest.text);
      const permitted = await api(port, 'POST', '/api/forge/datasets/ds_repo/permit', {
        manifestDigest: compiled.json.manifestDigest,
        uses: ['local-training', 'notebook-export'],
      });
      assert.equal(permitted.status, 200, permitted.text);
      assert.notEqual(permitted.json.manifestDigest, compiled.json.manifestDigest);
      assert.equal(permitted.json.previousDigest, compiled.json.manifestDigest);
      assert.ok(permitted.json.rowCount > 0);
      state.datasetId = 'ds_repo';
      state.digest = permitted.json.manifestDigest;
    });

    await check('Notebooks: synthetic export downloads with digest header; dataset export needs a bound notebook-export grant; traversal refused', async () => {
      const syn = await api(port, 'POST', '/api/forge/notebook', { target: 'colab', baseModel: 'Qwen/Qwen3-8B', recipe: 'sft-qlora' });
      assert.equal(syn.status, 201, syn.text);
      assert.equal(syn.json.mode, 'synthetic');
      assert.match(syn.json.downloadPath, /^\/api\/forge\/notebooks\//);
      const dl = await api(port, 'GET', syn.json.downloadPath);
      assert.equal(dl.status, 200);
      assert.match(String(dl.headers['content-type']), /application\/x-ipynb\+json/);
      assert.match(String(dl.headers['content-disposition']), /^attachment;/);
      assert.equal(dl.headers['x-agent-os-sha256'], createHash('sha256').update(dl.text).digest('hex'));
      assert.equal(JSON.parse(dl.text).nbformat, 4);
      const traversal = await api(port, 'GET', '/api/forge/notebooks/..%2F..%2Fstate%2Fpermissions.json');
      assert.ok(traversal.status === 400 || traversal.status === 404, `traversal status ${traversal.status}`);
      const malformed = await api(port, 'GET', '/api/forge/notebooks/%E0%A4%A');
      assert.equal(malformed.status, 400, malformed.text);
      const badJson = await new Promise<number>((resolveReq, rejectReq) => {
        const r = httpRequest({ host: '127.0.0.1', port, path: '/api/forge/tune', method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
          res.resume();
          resolveReq(res.statusCode ?? 0);
        });
        r.on('error', rejectReq);
        r.end('{not json');
      });
      assert.equal(badJson, 400);

      const denied = await api(port, 'POST', '/api/forge/notebook', {
        target: 'colab',
        baseModel: 'Qwen/Qwen3-8B',
        recipe: 'sft-qlora',
        mode: 'dataset',
        datasetId: state.datasetId,
        manifestDigest: state.digest,
        grantId: 'grant-does-not-exist',
      });
      assert.equal(denied.status, 403, denied.text);
      assert.equal(denied.json.code, 'FORGE_EXPORT_PERMISSION_REQUIRED');
      const nbGrant = await api(port, 'POST', '/api/forge/permissions', {
        purpose: 'notebook-export',
        eligibleSources: ['*'],
        datasetId: state.datasetId,
        manifestDigest: state.digest,
      });
      assert.equal(nbGrant.status, 201, nbGrant.text);
      const ok = await api(port, 'POST', '/api/forge/notebook', {
        target: 'kaggle',
        baseModel: 'Qwen/Qwen3-8B',
        recipe: 'sft-qlora',
        mode: 'dataset',
        datasetId: state.datasetId,
        manifestDigest: state.digest,
        grantId: nbGrant.json.grant.grantId,
      });
      assert.equal(ok.status, 201, ok.text);
      assert.ok(ok.json.rowCount > 0);
    });

    await check('Tune / quantize: profile digest is stable; unsupported quant and over-budget plans are refused', async () => {
      const t1 = await api(port, 'POST', '/api/forge/tune', { modelId: 'Qwen/Qwen3-8B', backend: 'llama-server', quant: 'Q4_K_M', contextTokens: 8192, paramsBillions: 8 });
      assert.equal(t1.status, 200, t1.text);
      assert.match(t1.json.profile.profileDigest, /^[0-9a-f]{64}$/);
      const t2 = await api(port, 'POST', '/api/forge/tune', { modelId: 'Qwen/Qwen3-8B', backend: 'llama-server', quant: 'Q4_K_M', contextTokens: 8192, paramsBillions: 8 });
      assert.equal(t2.json.profile.profileDigest, t1.json.profile.profileDigest);
      // Regression: re-saving an unchanged PRE-UPGRADE profile (no kvCacheQuant / gpuLayers /
      // flashAttention / minP fields) must keep the exact digest the pre-upgrade build computed,
      // otherwise frozen SelfForge baselines fail PROFILE_MISMATCH.
      const preUpgradeBody = {
        modelId: 'Qwen/Qwen3-8B',
        backend: 'llama-server',
        quant: 'Q4_K_M',
        contextTokens: 8192,
        temperature: 0.2,
        topP: 0.95,
        maxTokens: 1024,
        paramsBillions: 8,
      };
      const preUpgradeDigest = createHash('sha256')
        .update(`agent-os-forge-tuning-profile-v1:${canonicalDecisionJson(preUpgradeBody)}`)
        .digest('hex');
      assert.equal(t1.json.profile.profileDigest, preUpgradeDigest, 'pre-upgrade profile digest must be stable after the tuning-settings upgrade');
      const explicitDefaults = await api(port, 'POST', '/api/forge/tune', {
        ...preUpgradeBody,
        kvCacheQuant: 'f16',
        gpuLayers: 'auto',
        flashAttention: true,
        minP: 0.05,
      });
      assert.equal(explicitDefaults.json.profile.profileDigest, preUpgradeDigest, 'explicit default tuning fields must not perturb the digest');
      const nonDefault = await api(port, 'POST', '/api/forge/tune', { ...preUpgradeBody, minP: 0.06 });
      assert.notEqual(nonDefault.json.profile.profileDigest, preUpgradeDigest, 'a non-default tuning field must change the digest');
      const restored = await api(port, 'POST', '/api/forge/tune', preUpgradeBody);
      assert.equal(restored.json.profile.profileDigest, preUpgradeDigest);
      const list = await api(port, 'GET', '/api/forge/tune');
      assert.equal(list.json.profiles.length, 1);
      const badQuant = await api(port, 'POST', '/api/forge/tune', { modelId: 'Qwen/Qwen3-8B', quant: 'Q2_FAKE' });
      assert.equal(badQuant.status, 400);
      const fits = await api(port, 'POST', '/api/forge/quantize', { modelId: 'Qwen/Qwen3-1.7B', quant: 'IQ4_XS', kvCacheQuant: 'q4_0', paramsBillions: 1.7, contextTokens: 2048 });
      assert.equal(fits.status, 200, fits.text);
      assert.equal(fits.json.plan.fits, true);
      assert.equal(fits.json.plan.kvCacheQuant, 'q4_0');
      const tunedFull = await api(port, 'POST', '/api/forge/tune', {
        modelId: 'Qwen/Qwen3-8B',
        backend: 'llama-server',
        quant: 'Q4_K_M',
        kvCacheQuant: 'q8_0',
        gpuLayers: 'auto',
        flashAttention: true,
        minP: 0.07,
        contextTokens: 8192,
        paramsBillions: 8,
        systemPrompt: 'Follow repository conventions.',
        chatTemplateOverride: '{{ messages }}',
      });
      assert.equal(tunedFull.status, 200, tunedFull.text);
      assert.equal(tunedFull.json.profile.kvCacheQuant, 'q8_0');
      assert.equal(tunedFull.json.profile.flashAttention, true);
      assert.equal(tunedFull.json.profile.minP, 0.07);
      // A tuned agent requires the server's native chat template. Refuse to claim
      // an override was applied and select a compatible profile before freezing.
      assert.equal((await api(port, 'POST', '/api/forge/tune', {
        modelId: 'Qwen/Qwen3-8B', backend: 'llama-server', quant: 'Q4_K_M', kvCacheQuant: 'q8_0',
        minP: 0.07, contextTokens: 8192, paramsBillions: 8, systemPrompt: 'Follow repository conventions.',
      })).status, 200);
      const badKv = await api(port, 'POST', '/api/forge/tune', { modelId: 'Qwen/Qwen3-8B', kvCacheQuant: 'q2_nope' });
      assert.equal(badKv.status, 400);
      // llama.cpp needs flash attention for a quantized V cache: q8_0 / q4_0 + flashAttention:false is refused.
      for (const kv of ['q8_0', 'q4_0']) {
        const badCombo = await api(port, 'POST', '/api/forge/tune', { modelId: 'Qwen/Qwen3-8B', kvCacheQuant: kv, flashAttention: false });
        assert.equal(badCombo.status, 400, badCombo.text);
        assert.equal(badCombo.json.code, 'FORGE_KV_CACHE_REQUIRES_FLASH_ATTENTION');
      }
      const f16NoFa = await api(port, 'POST', '/api/forge/tune', { modelId: 'Qwen/Qwen3-0.6B', kvCacheQuant: 'f16', flashAttention: false });
      assert.equal(f16NoFa.status, 200, f16NoFa.text);
      // q8_0 = 8.5 bits/elem, q4_0 = 4.5 bits/elem (per-block fp16 scale) — not 8 / 4.
      const kvF16 = await api(port, 'POST', '/api/forge/quantize', { modelId: 'Qwen/Qwen3-8B', quant: 'Q4_K_M', kvCacheQuant: 'f16', paramsBillions: 8, contextTokens: 32_768 });
      const kvQ8 = await api(port, 'POST', '/api/forge/quantize', { modelId: 'Qwen/Qwen3-8B', quant: 'Q4_K_M', kvCacheQuant: 'q8_0', paramsBillions: 8, contextTokens: 32_768 });
      const kvQ4 = await api(port, 'POST', '/api/forge/quantize', { modelId: 'Qwen/Qwen3-8B', quant: 'Q4_K_M', kvCacheQuant: 'q4_0', paramsBillions: 8, contextTokens: 32_768 });
      const kvRaw = (32_768 / 1024) * Math.max(24, Math.ceil(8 * 4.5));
      assert.equal(kvF16.json.plan.estimatedKvCacheMb, Math.ceil(kvRaw));
      assert.equal(kvQ8.json.plan.estimatedKvCacheMb, Math.ceil(kvRaw * (8.5 / 16)));
      assert.equal(kvQ4.json.plan.estimatedKvCacheMb, Math.ceil(kvRaw * (4.5 / 16)));
      const over = await api(port, 'POST', '/api/forge/quantize', { modelId: 'Llama-405B', quant: 'BF16', paramsBillions: 405, contextTokens: 32_768 });
      assert.equal(over.status, 400);
      assert.equal(over.json.ok, false);
      assert.equal(over.json.plan.fits, false);
    });

    await check('Qualify: non-loopback refused; live 20-task benchmark against loopback servers stores digest-verified reports', async () => {
      const remote = await api(port, 'POST', '/api/forge/qualify', { baseUrl: 'http://example.com:8080', backend: 'llama-server', model: 'x' });
      assert.equal(remote.status, 400);
      assert.equal(remote.json.code, 'LOCAL_MODEL_LOOPBACK_ONLY');
      const baseline = await api(port, 'POST', '/api/forge/qualify', { baseUrl: model.baseUrl, backend: 'llama-server', model: 'baseline-model' });
      assert.equal(baseline.status, 200, baseline.text);
      assert.match(baseline.json.reportId, /^qr_[0-9a-f]{24}$/);
      assert.equal(baseline.json.report.totalTasks, 20);
      assert.equal(baseline.json.report.passedTasks, 20);
      assert.equal(baseline.json.report.qualifiedForAutonomousWorktrees, true);
      const candidate = await api(port, 'POST', '/api/forge/qualify', { baseUrl: model.baseUrl, backend: 'llama-server', model: 'candidate-model' });
      assert.equal(candidate.status, 200, candidate.text);
      state.baselineReportId = baseline.json.reportId;
      state.candidateReportId = candidate.json.reportId;
      const quals = await api(port, 'GET', '/api/forge/qualifications');
      assert.equal(quals.json.total, 2);
      // A stored report that is edited on disk no longer verifies.
      const file = join(stateDir, 'qualification-reports', `${candidate.json.reportId}.json`);
      const original = readFileSync(file, 'utf8');
      const tampered = original.replace(/"passedTasks": 20/, '"passedTasks": 19');
      assert.notEqual(tampered, original);
      writeFileSync(file, tampered);
      assert.throws(() => service.qualificationStore.get(candidate.json.reportId));
      writeFileSync(file, original);
    });

    await check('Training: grant pins enforced; run streams snapshot → updates → end over SSE; cancel stops a running worker', async () => {
      const pinned = await api(port, 'POST', '/api/forge/permissions', {
        purpose: 'local-training',
        eligibleSources: ['*'],
        datasetId: state.datasetId,
        manifestDigest: state.digest,
        baseModel: 'Qwen/Qwen3-8B',
        recipe: 'sft-lora',
      });
      assert.equal(pinned.status, 201, pinned.text);
      state.trainGrantId = pinned.json.grant.grantId;
      const body = { datasetId: state.datasetId, manifestDigest: state.digest, grantId: state.trainGrantId, backend: 'unsloth-cuda' };
      const wrongModel = await api(port, 'POST', '/api/forge/train', { ...body, baseModel: 'Qwen/Qwen3-32B', hyperparams: { method: 'LoRA' } });
      assert.equal(wrongModel.status, 403, wrongModel.text);
      const wrongRecipe = await api(port, 'POST', '/api/forge/train', { ...body, baseModel: 'Qwen/Qwen3-8B', hyperparams: { method: 'QLoRA' } });
      assert.equal(wrongRecipe.status, 403, wrongRecipe.text);
      const notebookOnly = await api(port, 'POST', '/api/forge/train', { ...body, backend: 'mlx-lora', baseModel: 'Qwen/Qwen3-8B', hyperparams: { method: 'LoRA' } });
      assert.equal(notebookOnly.status, 400);
      assert.equal(notebookOnly.json.code, 'FORGE_UNSUPPORTED_BACKEND');

      const started = await api(port, 'POST', '/api/forge/train', { ...body, baseModel: 'Qwen/Qwen3-8B', hyperparams: { method: 'LoRA', epochs: 1 } });
      assert.equal(started.status, 202, started.text);
      state.runId = started.json.run.runId;
      const sse = await readSse(port, `/api/forge/runs/${state.runId}/stream`);
      assert.equal(sse[0]?.event, 'snapshot');
      assert.ok(sse.some((e) => e.event === 'update'));
      const end = sse.find((e) => e.event === 'end');
      assert.equal(end?.data.status, 'completed', JSON.stringify(sse.map((e) => [e.event, e.data.status, e.data.error])));
      const run = await api(port, 'GET', `/api/forge/runs/${state.runId}`);
      assert.equal(run.json.run.status, 'completed');
      assert.equal(run.json.run.telemetry.length, 2);
      assert.equal(run.json.artifact.kind, 'adapter');
      assert.match(run.json.artifact.artifactDigest, /^[0-9a-f]{64}$/);
      // A terminal run's stream sends snapshot + end immediately.
      const replay = await readSse(port, `/api/forge/runs/${state.runId}/stream`);
      assert.deepEqual(replay.map((e) => e.event), ['snapshot', 'end']);
      const runs = await api(port, 'GET', '/api/forge/runs?page=1&page_size=10');
      assert.ok(runs.json.data.some((r: { runId: string }) => r.runId === state.runId));
      assert.ok(events.some((e) => e.type === 'forge:run_update'));

      blockNextRun = true;
      const blocking = await api(port, 'POST', '/api/forge/train', { ...body, baseModel: 'Qwen/Qwen3-8B', hyperparams: { method: 'LoRA' } });
      assert.equal(blocking.status, 202, blocking.text);
      const blockingId = blocking.json.run.runId as string;
      for (let i = 0; i < 50; i++) {
        const r = await api(port, 'GET', `/api/forge/runs/${blockingId}`);
        if (r.json.run.status === 'running') break;
        await new Promise((r2) => setTimeout(r2, 20));
      }
      const cancelled = await api(port, 'POST', `/api/forge/runs/${blockingId}/cancel`, {});
      assert.equal(cancelled.status, 200);
      assert.ok(['cancelling', 'cancelled'].includes(cancelled.json.run.status));
      await service.supervisor.waitForRun(blockingId);
      const after = await api(port, 'GET', `/api/forge/runs/${blockingId}`);
      assert.equal(after.json.run.status, 'cancelled');
      assert.equal(after.json.run.workerTerminated, true);
      assert.equal((await api(port, 'POST', '/api/forge/runs/run-unknown/cancel', {})).status, 404);
    });

    await check('Training respects the selected grant source list before dispatch', async () => {
      const scope = { datasetId: state.datasetId, manifestDigest: state.digest, baseModel: 'Qwen/Qwen3-8B' };
      const grant = service.issueGrant(ws, { ...scope, purpose: 'local-training', eligibleSources: ['unrelated/'] });
      const run = await service.startTraining(ws, {
        ...scope, grantId: grant.grantId, backend: 'unsloth-cuda', hyperparams: { method: 'LoRA', epochs: 1 },
      });
      await service.supervisor.waitForRun(run.runId);
      const final = service.requireRun(run.runId);
      assert.equal(final.status, 'failed');
      assert.match(final.error ?? '', /ineligible/);
      assert.equal(final.dataset, undefined);
      assert.equal(final.evidence.steps, 0);
      assert.equal(final.artifactDigest, undefined);
    });

    await check('Withdraw a training grant while a worker runs, stop it and never accept late output', async () => {
      const other = new ForgeService({ stateDir, getTrustedSignerKeys: () => [] });
      try {
        for (const issuer of [service, other]) {
          const scope = { datasetId: state.datasetId, manifestDigest: state.digest, baseModel: 'Qwen/Qwen3-8B' };
          const grant = service.issueGrant(ws, { ...scope, purpose: 'local-training', eligibleSources: ['*'], recipe: 'sft-lora' });
          let revoked = false;
          beforeWorkerStep = () => { revoked = !!issuer.revokeGrant(ws, grant.grantId); };
          const run = await service.startTraining(ws, {
            ...scope, grantId: grant.grantId, backend: 'unsloth-cuda', hyperparams: { method: 'LoRA', epochs: 1 },
          });
          await service.supervisor.waitForRun(run.runId);
          const final = service.requireRun(run.runId);
          assert.ok(revoked);
          assert.equal(final.status, 'cancelled');
          assert.equal(final.workerTerminated, true);
          assert.equal(final.artifactDigest, undefined);
          assert.equal(final.adapterDir, undefined);
        }
      } finally {
        beforeWorkerStep = undefined;
        await other.shutdown();
      }
    });

    await check('SelfForge: freeze baseline (first freeze needs no receipt; held-out prompts excluded from capture)', async () => {
      const noBaseline = await api(port, 'POST', `/api/forge/runs/${state.runId}/promote`, { evalReportId: 'ev_x', profileModelId: 'Qwen/Qwen3-8B', preview: true });
      assert.ok(noBaseline.status >= 400, noBaseline.text);
      const baselineDir = join(scratch, 'baseline-model');
      writeModelFiles(baselineDir, 'baseline-weights');
      const relative = await api(port, 'POST', '/api/forge/baseline/freeze', { baselineModelDir: 'baseline-model', profileModelId: 'Qwen/Qwen3-8B', suite: SUITE });
      assert.equal(relative.status, 400);
      const missingProfile = await api(port, 'POST', '/api/forge/baseline/freeze', { baselineModelDir: baselineDir, profileModelId: 'nope', suite: SUITE });
      assert.equal(missingProfile.status, 404);
      const preview = await api(port, 'POST', '/api/forge/baseline/freeze', { baselineModelDir: baselineDir, profileModelId: 'Qwen/Qwen3-8B', suite: SUITE, preview: true });
      assert.equal(preview.status, 200, preview.text);
      assert.equal(preview.json.termsDigest, null);
      const frozen = await api(port, 'POST', '/api/forge/baseline/freeze', { baselineModelDir: baselineDir, profileModelId: 'Qwen/Qwen3-8B', suite: SUITE });
      assert.equal(frozen.status, 200, frozen.text);
      state.baselineGenerationId = frozen.json.generation.generationId;
      const summary = await api(port, 'GET', '/api/forge/selfforge');
      assert.equal(summary.json.baselineFrozen, true);
      assert.equal(summary.json.activeGeneration.generationId, state.baselineGenerationId);

      // A re-freeze now replaces an active generation: terms + a signed receipt are required.
      const refreezePreview = await api(port, 'POST', '/api/forge/baseline/freeze', { baselineModelDir: baselineDir, profileModelId: 'Qwen/Qwen3-8B', suite: SUITE, preview: true });
      assert.match(String(refreezePreview.json.termsDigest), /^[0-9a-f]{64}$/);
      const refreezeNoReceipt = await api(port, 'POST', '/api/forge/baseline/freeze', { baselineModelDir: baselineDir, profileModelId: 'Qwen/Qwen3-8B', suite: SUITE });
      assert.ok(refreezeNoReceipt.status >= 400, refreezeNoReceipt.text);

      // Held-out prompts never enter capture.
      await api(port, 'POST', '/api/forge/capture-toggle', { enabled: true, grantId: state.captureGrantId });
      const before = (await api(port, 'GET', '/api/forge/capture')).json;
      service.capture({ workspaceDir: ws, sourceId: 'memory:heldout', kind: 'memory_update', prompt: SUITE.cases[0]!.prompt, chosen: 'Fredville', outcomePassed: true });
      const flushed = await api(port, 'POST', '/api/forge/capture/flush', {});
      assert.equal(flushed.status, 200, flushed.text);
      assert.equal(flushed.json.capture.heldOutExcludedCount, before.heldOutExcludedCount + 1);
      assert.equal(flushed.json.datasetId, null);
      await api(port, 'POST', '/api/forge/capture-toggle', { enabled: false });
    });

    await check('SelfForge: server-side evaluation; client reports refused; qualification report must match the endpoint model', async () => {
      const mismatch = await api(port, 'POST', `/api/forge/runs/${state.runId}/evaluate`, {
        backend: 'llama-server',
        candidateBaseUrl: model.baseUrl,
        candidateModel: 'candidate-model',
        candidateQualificationReportId: state.baselineReportId,
        baselineBaseUrl: model.baseUrl,
        baselineModel: 'baseline-model',
        baselineQualificationReportId: state.baselineReportId,
      });
      assert.equal(mismatch.status, 409, mismatch.text);
      assert.equal(mismatch.json.code, 'FORGE_QUALIFICATION_REPORT_MISMATCH');
      const evaluated = await api(port, 'POST', `/api/forge/runs/${state.runId}/evaluate`, {
        backend: 'llama-server',
        candidateBaseUrl: model.baseUrl,
        candidateModel: 'candidate-model',
        candidateQualificationReportId: state.candidateReportId,
        baselineBaseUrl: model.baseUrl,
        baselineModel: 'baseline-model',
        baselineQualificationReportId: state.baselineReportId,
      });
      assert.equal(evaluated.status, 200, evaluated.text);
      assert.match(evaluated.json.evalReportId, /^ev_/);
      assert.equal(evaluated.json.report.harness.engine, 'runAbEvalSuite');
      state.evalReportId = evaluated.json.evalReportId;
      for (const field of ['evalReport', 'report', 'generationId', 'artifactDigest']) {
        const refused = await api(port, 'POST', `/api/forge/runs/${state.runId}/promote`, {
          evalReportId: state.evalReportId,
          profileModelId: 'Qwen/Qwen3-8B',
          preview: true,
          [field]: field === 'generationId' ? state.baselineGenerationId : { forged: true },
        });
        assert.equal(refused.status, 400, `${field}: ${refused.text}`);
        assert.equal(refused.json.code, 'EVAL_CLIENT_REPORT_REFUSED');
      }
    });

    await check('Managed endpoint: evaluation calls the canonical 127.0.0.1 server (not the caller\'s localhost); identity re-verified after the suite', async () => {
      const foreign: ChildProcess[] = [];
      let serverId = '';
      try {
        const started = await api(port, 'POST', '/api/forge/servers/start', { runId: state.runId, modelId: 'candidate-model' });
        assert.equal(started.status, 202, started.text);
        serverId = started.json.server.serverId;
        const mPort: number = started.json.server.port;
        let rec: { state: string; pid: number } | undefined;
        for (let i = 0; i < 200 && rec?.state !== 'running'; i++) {
          rec = (await api(port, 'GET', '/api/forge/servers')).json.servers.find((x: { serverId: string }) => x.serverId === serverId);
          if (rec?.state !== 'running') await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(rec?.state, 'running', JSON.stringify(rec));
        // Where IPv6 loopback exists, a foreign server on [::1]:<same port> does not conflict with the
        // child's 127.0.0.1 bind and would answer a `localhost` URL that resolves to ::1 first.
        const v6 = await ipv6LoopbackAvailable();
        if (v6) foreign.push(await startFakeServer('::1', mPort, 'candidate-model'));
        else console.log('    (no IPv6 loopback on this host: the [::1] impersonator is not started; canonical URL use is still asserted)');

        const evalBody = {
          backend: 'llama-server',
          candidateBaseUrl: `http://localhost:${mPort}`,
          candidateModel: 'candidate-model',
          candidateQualificationReportId: state.candidateReportId,
          baselineBaseUrl: model.baseUrl,
          baselineModel: 'baseline-model',
          baselineQualificationReportId: state.baselineReportId,
        };
        chatCalls.length = 0;
        const evaluated = await api(port, 'POST', `/api/forge/runs/${state.runId}/evaluate`, evalBody);
        assert.equal(evaluated.status, 200, evaluated.text);
        const identity = evaluated.json.report.endpointIdentity;
        assert.equal(identity.kind, 'verified_managed_server', JSON.stringify(identity));
        assert.equal(identity.serverId, serverId);
        const candidateCalls = chatCalls.filter((u) => new URL(u).port === String(mPort));
        assert.ok(candidateCalls.length > 0, 'candidate chat calls were made');
        assert.ok(
          candidateCalls.every((u) => u.startsWith(`http://127.0.0.1:${mPort}/`)),
          `every candidate call used the canonical managed URL: ${[...new Set(candidateCalls)].join(', ')}`,
        );
        const managedStats = (await (await fetch(`http://127.0.0.1:${mPort}/__stats`)).json()) as { pid: number; chatCompletions: number };
        assert.equal(managedStats.pid, rec!.pid);
        assert.equal(managedStats.chatCompletions, candidateCalls.length, 'the managed child answered every candidate call');
        if (v6) {
          const impostor = (await (await fetch(`http://[::1]:${mPort}/__stats`)).json()) as { chatCompletions: number };
          assert.equal(impostor.chatCompletions, 0, 'the [::1] impersonator answered nothing');
        }

        // The server is replaced mid-evaluation: crash after the suite, a foreign server takes the
        // port with the same alias. The report must not be sealed.
        const reportsDir = join(stateDir, 'selfforge-reports');
        const reportsBefore = existsSync(reportsDir) ? readdirSync(reportsDir).length : 0;
        afterAbSuite.fn = async () => {
          afterAbSuite.fn = undefined;
          await fetch(`http://127.0.0.1:${mPort}/__crash`, { method: 'POST' }).catch(() => undefined);
          for (let i = 0; i < 100; i++) {
            try {
              process.kill(rec!.pid, 0);
              await new Promise((r) => setTimeout(r, 50));
            } catch {
              break;
            }
          }
          foreign.push(await startFakeServer('127.0.0.1', mPort, 'candidate-model'));
        };
        const replaced = await api(port, 'POST', `/api/forge/runs/${state.runId}/evaluate`, evalBody);
        assert.equal(replaced.status, 409, replaced.text);
        assert.equal(replaced.json.code, 'FORGE_ENDPOINT_IDENTITY_CHANGED');
        assert.match(replaced.json.error, /no report was stored/);
        const reportsAfter = existsSync(reportsDir) ? readdirSync(reportsDir).length : 0;
        assert.equal(reportsAfter, reportsBefore, 'no evaluation report was sealed');
      } finally {
        afterAbSuite.fn = undefined;
        if (serverId) await api(port, 'POST', '/api/forge/servers/stop', { serverId }).catch(() => undefined);
        for (const f of foreign) f.kill('SIGKILL');
      }
    });

    await check('Managed endpoint: an SO_REUSEPORT co-listener bound mid-suite fails the evaluation with FORGE_ENDPOINT_IDENTITY_CHANGED, even though it leaves before the final re-check', async () => {
      const support = await reusePortSupport();
      if (!support.ok) {
        console.log(`    (skipped: ${support.reason})`);
        return;
      }
      let serverId = '';
      let co: ChildProcess | undefined;
      try {
        // The managed child listens with SO_REUSEPORT, like a server binary that sets it.
        process.env.FORGE_FAKE_REUSEPORT = '1';
        let started;
        try {
          started = await api(port, 'POST', '/api/forge/servers/start', { runId: state.runId, modelId: 'candidate-model' });
        } finally {
          delete process.env.FORGE_FAKE_REUSEPORT;
        }
        assert.equal(started.status, 202, started.text);
        serverId = started.json.server.serverId;
        const mPort: number = started.json.server.port;
        let rec: { state: string; pid: number } | undefined;
        for (let i = 0; i < 200 && rec?.state !== 'running'; i++) {
          rec = (await api(port, 'GET', '/api/forge/servers')).json.servers.find((x: { serverId: string }) => x.serverId === serverId);
          if (rec?.state !== 'running') await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(rec?.state, 'running', JSON.stringify(rec));
        const evalBody = {
          backend: 'llama-server',
          candidateBaseUrl: `http://127.0.0.1:${mPort}`,
          candidateModel: 'candidate-model',
          candidateQualificationReportId: state.candidateReportId,
          baselineBaseUrl: model.baseUrl,
          baselineModel: 'baseline-model',
          baselineQualificationReportId: state.baselineReportId,
        };
        // No co-listener: the per-call proofs pass (no false positive from keep-alive / accepted sockets).
        chatCalls.length = 0;
        const clean = await api(port, 'POST', `/api/forge/runs/${state.runId}/evaluate`, evalBody);
        assert.equal(clean.status, 200, clean.text);
        assert.equal(clean.json.report.endpointIdentity.kind, 'verified_managed_server');
        const cleanCalls = chatCalls.filter((u) => new URL(u).port === String(mPort)).length;
        assert.ok(cleanCalls >= 3, `the suite makes several candidate calls (${cleanCalls})`);

        // Hostile: a same-uid process co-binds the port with SO_REUSEPORT before the 2nd candidate
        // call and is gone before the post-suite re-verification.
        const reportsDir = join(stateDir, 'selfforge-reports');
        const reportsBefore = existsSync(reportsDir) ? readdirSync(reportsDir).length : 0;
        let candidateCalls = 0;
        let coBound = false;
        beforeChatFetch.fn = async (url) => {
          if (new URL(url).port !== String(mPort)) return;
          candidateCalls += 1;
          if (candidateCalls === 2 && !co) {
            co = await startReusePortCoListener(mPort, 'candidate-model');
            coBound = true;
          }
        };
        afterAbSuite.fn = async () => {
          afterAbSuite.fn = undefined;
          if (co && co.exitCode === null) {
            const gone = new Promise((r) => co!.once('exit', r));
            co.kill('SIGKILL');
            await gone;
          }
        };
        const hostile = await api(port, 'POST', `/api/forge/runs/${state.runId}/evaluate`, evalBody);
        assert.ok(coBound, 'the co-listener bound the managed port mid-suite (SO_REUSEPORT co-binding works)');
        assert.equal(co?.exitCode !== null || co?.signalCode !== null, true, 'the co-listener left before the final re-check');
        assert.equal(hostile.status, 409, hostile.text);
        assert.equal(hostile.json.code, 'FORGE_ENDPOINT_IDENTITY_CHANGED');
        assert.match(hostile.json.error, /during the evaluation suite/i);
        assert.match(hostile.json.error, /no report was stored/);
        const reportsAfter = existsSync(reportsDir) ? readdirSync(reportsDir).length : 0;
        assert.equal(reportsAfter, reportsBefore, 'no evaluation report was sealed');
        // The managed child itself is untouched and still verifies afterwards.
        const after = await api(port, 'POST', `/api/forge/runs/${state.runId}/evaluate`, evalBody);
        beforeChatFetch.fn = undefined;
        assert.equal(after.status, 200, after.text);
      } finally {
        beforeChatFetch.fn = undefined;
        afterAbSuite.fn = undefined;
        delete process.env.FORGE_FAKE_REUSEPORT;
        if (co && co.exitCode === null) co.kill('SIGKILL');
        if (serverId) await api(port, 'POST', '/api/forge/servers/stop', { serverId }).catch(() => undefined);
      }
    });

    await check('SelfForge: gate preview → signed receipt → promote; receipt replay refused; rollback needs its own receipt', async () => {
      const promoteBody = { evalReportId: state.evalReportId, profileModelId: 'Qwen/Qwen3-8B' };
      const preview = await api(port, 'POST', `/api/forge/runs/${state.runId}/promote`, { ...promoteBody, preview: true });
      assert.equal(preview.status, 200, preview.text);
      assert.equal(preview.json.verdict.eligible, true, JSON.stringify(preview.json.verdict.reasons));
      assert.match(preview.json.termsDigest, /^[0-9a-f]{64}$/);
      assert.equal(preview.json.terms.action, 'promote');
      assert.equal(preview.json.terms.evalReportId, state.evalReportId);
      assert.deepEqual(preview.json.terms.endpointIdentity, { candidate: 'operator_attested', baseline: 'operator_attested', policy: 'operator_attested_allowed' });
      // Same state, default policy: an operator-attested evaluation cannot be promoted.
      const strict = new ForgeService({ stateDir, getTrustedSignerKeys: () => [APPROVER.pub] });
      assert.equal(strict.endpointPolicy, 'verified_required');
      const strictPreview = await strict.previewPromotion(state.runId!, promoteBody);
      assert.equal(strictPreview.verdict.eligible, false);
      assert.ok(strictPreview.verdict.reasons.some((r) => r.code === 'ENDPOINT_NOT_VERIFIED'), JSON.stringify(strictPreview.verdict.reasons));

      const unsigned = await api(port, 'POST', `/api/forge/runs/${state.runId}/promote`, promoteBody);
      assert.ok(unsigned.status >= 400, unsigned.text);
      assert.equal(unsigned.json.code, 'DECISION_RECEIPT_REQUIRED');
      const wrongTerms = await api(port, 'POST', `/api/forge/runs/${state.runId}/promote`, { ...promoteBody, decisionReceipt: sign('0'.repeat(64)) });
      assert.ok(wrongTerms.status >= 400, wrongTerms.text);

      const receipt = sign(preview.json.termsDigest);
      const promoted = await api(port, 'POST', `/api/forge/runs/${state.runId}/promote`, { ...promoteBody, decisionReceipt: receipt });
      assert.equal(promoted.status, 200, promoted.text);
      state.promotedGenerationId = promoted.json.generation.generationId;
      assert.equal(promoted.json.generation.source, 'promotion');
      assert.equal(promoted.json.generation.runId, state.runId);
      const replay = await api(port, 'POST', `/api/forge/runs/${state.runId}/promote`, { ...promoteBody, decisionReceipt: receipt });
      assert.ok(replay.status >= 400, replay.text);

      const rbPreview = await api(port, 'POST', '/api/forge/rollback', { targetGenerationId: state.baselineGenerationId, preview: true });
      assert.equal(rbPreview.status, 200, rbPreview.text);
      assert.equal(rbPreview.json.terms.action, 'rollback');
      const rbUnsigned = await api(port, 'POST', '/api/forge/rollback', { targetGenerationId: state.baselineGenerationId });
      assert.ok(rbUnsigned.status >= 400);
      const rolled = await api(port, 'POST', '/api/forge/rollback', { targetGenerationId: state.baselineGenerationId, decisionReceipt: sign(rbPreview.json.termsDigest) });
      assert.equal(rolled.status, 200, rolled.text);
      const summary = await api(port, 'GET', '/api/forge/selfforge');
      assert.equal(summary.json.activeGeneration.generationId, state.baselineGenerationId);
      assert.ok(summary.json.generationHistory.length >= 2);
      assert.ok(events.some((e) => e.type === 'forge:generation_promoted'));
      assert.ok(events.some((e) => e.type === 'forge:generation_rolled_back'));
    });

    await check('Named local agent binds the approved run, handles a fresh task and refuses a stopped server', async () => {
      const base = '/api/forge/selfforge';
      const agentId = 'owner-specialist';
      const binding = { agentId, targetGenerationId: state.promotedGenerationId, expectedGenerationId: null };
      const request = { agentId, generationId: state.promotedGenerationId, prompt: 'Review the new request.' };
      assert.equal((await api(port, 'POST', base + '/bind-agent', binding, { 'X-Agent-OS-Operator-Session': '' })).status, 403);
      assert.equal((await api(port, 'POST', base + '/bind-agent', binding)).status, 409);
      const started = await api(port, 'POST', '/api/forge/servers/start', {
        runId: state.runId, modelId: 'owner-model', profileModelId: 'Qwen/Qwen3-8B',
      });
      assert.equal(started.status, 202, started.text);
      const serverId = started.json.server.serverId;
      try {
        for (let i = 0; i < 200; i++) {
          const list = (await api(port, 'GET', '/api/forge/servers')).json.servers;
          if (list.some((r: {serverId: string; state: string}) => r.serverId === serverId && r.state === 'running')) break;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        const bound = await api(port, 'POST', base + '/bind-agent', binding);
        assert.equal(bound.status, 200, bound.text);
        const runner = await api(port, 'POST', base + '/agent', { agentId });
        assert.equal(runner.json.candidate.candidateRevision, state.promotedGenerationId);
        assert.equal((await api(port, 'POST', base + '/agent-task', { ...request, generationId: 'other' })).status, 400);
        const reply = await api(port, 'POST', base + '/agent-task', request);
        assert.equal(reply.status, 200, reply.text);
        assert.equal(reply.json.content, 'ok from owner-model');
        assert.equal(reply.json.receipt.agentId, agentId);
        assert.equal(reply.json.receipt.generationId, state.promotedGenerationId);
        assert.equal(reply.json.receipt.artifactDigest, started.json.server.artifactDigest);
        assert.equal(reply.json.receipt.profileDigest, started.json.server.launchProfileDigest);
        assert.equal(reply.json.receipt.pinnedInFlight, true);
        const evidence = await service.workspaceProvenance(ws, agentId);
        assert.equal(evidence.summary.evidenceLevel, 'workspace_verified');
        assert.equal(evidence.summary.gpuRunVerified, false);
        assert.equal(evidence.summary.evalSummary.qualificationTasksTotal, 20);
        assert.match(evidence.summary.generationId, /^pubref_[a-f0-9]{24}$/);
        for (const marker of [state.promotedGenerationId, ws, agentId, reply.json.receipt.artifactDigest]) {
          assert.equal(JSON.stringify(evidence.summary).includes(marker), false);
        }
        assert.equal((await service.workspaceProvenance(ws, agentId, evidence.summary)).summaryDigest, evidence.summaryDigest);
        await assert.rejects(() => service.workspaceProvenance(join(ws, 'different'), agentId));
        const lessons = base + '/lessons';
        const proposed = { agentId, action: 'propose', receiptId: reply.json.receipt.receiptId,
          title: 'Review checklist', summary: 'Check the order reference first.', ownerVerified: true };
        const read = { agentId, action: 'list', page: 1 };
        assert.equal((await api(port, 'POST', lessons, read, { 'X-Agent-OS-Operator-Session': '' })).status, 403);
        assert.equal((await api(port, 'POST', lessons, { ...proposed, ownerVerified: false })).status, 400);
        assert.equal((await api(port, 'POST', lessons, { ...proposed, receiptId: 'unknown' })).status, 409);
        const proposal = await api(port, 'POST', lessons, proposed);
        assert.equal(proposal.status, 200, proposal.text);
        const lesson = proposal.json.lesson;
        assert.equal(lesson.status, 'pending_review');
        assert.equal(lesson.trainingAllowed, false);
        assert.equal((await api(port, 'POST', lessons, proposed)).json.lesson.id, lesson.id);
        const lookup = { agentId, lessonId: lesson.id };
        const recall = { ...request, lessonIds: [lesson.id] };
        assert.equal((await api(port, 'POST', base + '/agent-task', recall)).status, 409);
        const approved = await api(port, 'POST', lessons, { ...lookup, action: 'accept_lesson' });
        assert.equal(approved.json.lesson.skillApproved, false);
        assert.equal(approved.json.lesson.trainingAllowed, false);
        const reopened = new ForgeService({ stateDir, getTrustedSignerKeys: () => [APPROVER.pub] });
        try {
          assert.equal(reopened.privateLessons(ws, read).data[0]?.id, lesson.id);
          assert.throws(() => reopened.privateLessons(join(ws, 'another'), read), /workspace/i);
        } finally { await reopened.shutdown(); }
        const assisted = await api(port, 'POST', base + '/agent-task', recall);
        assert.equal(assisted.status, 200, assisted.text);
        assert.equal(assisted.json.content, 'owner correction present');
        assert.equal(assisted.json.receipt.artifactDigest, reply.json.receipt.artifactDigest);
        assert.equal(assisted.json.receipt.profileDigest, reply.json.receipt.profileDigest);
        assert.match(assisted.json.receipt.contextDigest, /^[a-f0-9]{64}$/);
        assert.ok(!JSON.stringify(assisted.json.receipt).includes(proposed.summary));
        assert.equal((await api(port, 'POST', base + '/agent-task', request)).json.content, 'ok from owner-model');
        const withSkill = { ...request, skillIds: [lesson.id] };
        assert.equal((await api(port, 'POST', base + '/agent-task', withSkill)).status, 409);
        const skill = await api(port, 'POST', lessons, { ...lookup, action: 'approve_skill' });
        assert.equal(skill.json.lesson.trainingAllowed, false);
        const applied = await api(port, 'POST', base + '/agent-task', withSkill);
        assert.equal(applied.json.receipt.appliedLessons[0].use, 'skill');
        assert.notEqual(assisted.json.receipt.contextDigest, applied.json.receipt.contextDigest);
        const withdrawn = await api(port, 'POST', lessons, { ...lookup, action: 'withdraw' });
        assert.equal(withdrawn.json.lesson.memoryAccepted, false);
        assert.equal((await api(port, 'POST', base + '/agent-task', recall)).status, 409);
        const options = { stateFile: join(scratch, 'owner-jobs', 'trials.json'),
          resolveAgent: service.resolveAgentRunner.bind(service) };
        const jobs = new JobTrialsService(options);
        const created = jobs.createDeclarativeJobDefinition(ws, {
          schemaVersion: '2.0', jobDefinitionId: 'owner-record', revision: 'r1', title: 'Equipment receipt',
          brief: 'Record the public equipment tag.', allowedTools: [], destinations: ['local-draft'],
          requiredEvidence: ['tag'], rules: [{ id: 'verified_tag', op: 'matches_input', field: 'tag',
            outputField: 'asset', label: 'Correct equipment tag', required: true }],
          publicExampleFixtures: [{ exampleId: 'one', title: 'Synthetic example', input: { tag: 'SAMPLE' },
            expectedOutput: { asset: 'SAMPLE' }, expectedDecision: 'recommend' }],
        });
        assert.ok(created.ok);
        const candidate = { ...runner.json.candidate, estimatedCostPerRunUsd: 0 };
        const trial = await jobs.runMeasuredTrial({ comparatorId: 'declarative-v2', workspaceDir: ws,
          definitionSha256: created.definition.contentSha256, input: { tag: 'ITEM-2' }, candidates: [candidate] });
        assert.equal(trial.selection.winner?.model, 'owner-model', JSON.stringify(trial.selection));
        const restored = new JobTrialsService(options);
        const pinned = restored.serviceBinding(trial.trialId, ws);
        assert.equal(pinned.runnerBinding.candidateRevision, state.promotedGenerationId);
        assert.equal(pinned.runnerBinding.targetLabel, 'Local agent ' + agentId);
        const services = new JobServicesRuntime({ dbPath: join(scratch, 'owner-jobs', 'services.sqlite'),
          executor: { execute: ({ revision, input, signal }) => restored.executeSharedJob(ws, revision, input, 1, signal) } });
        try {
          const staged = services.createServiceFromTrial({ ...pinned, ownerId: 'owner', workspaceKey: ws,
            dataDestinationLabel: 'Local agent', trialActionable: true, spendCapPerCallUsd: 1, spendCapDailyUsd: 8 });
          const id = staged.service.serviceId;
          const rev = staged.revision.revisionId;
          await services.validateRevision(id, rev, 'owner');
          services.promoteRevision(id, rev, 'owner');
          const { grant } = services.grantCallerAccess({ serviceId: id, ownerId: 'owner', callerId: 'colleague', scopes: ['form', 'mcp'] });
          for (const channel of ['form','mcp'] as const) {
            const result = await services.invoke({ serviceId: id, callerId: 'colleague', channel, grantId: grant.grantId,
              input: { tag: 'NEW-3' }, idempotencyKey: 'fresh-' + channel });
            assert.deepEqual(result.invocation.redactedOutput, { asset: 'NEW-3' });
          }
        } finally { services.close(); }
        assert.equal((await api(port, 'POST', base + '/agent', { agentId: 'unbound' })).status, 409);
        assert.equal((await api(port, 'POST', base + '/bind-agent', binding)).status, 409);
      } finally {
        assert.equal((await api(port, 'POST', '/api/forge/servers/stop', { serverId })).status, 200);
      }
      await assert.rejects(() => service.workspaceProvenance(ws, agentId));
      assert.equal((await api(port, 'POST', base + '/agent-task', request)).status, 409);
      assert.equal((await api(port, 'GET', base + '/receipts')).json.total, 8);
    });

    await check('Grants: revoke + withdraw data removes rows and flags generations trained on the dataset; foreign grant id 404', async () => {
      assert.equal((await api(port, 'POST', '/api/forge/permissions/grant-nope/revoke', {})).status, 404);
      const revoked = await api(port, 'POST', `/api/forge/permissions/${state.trainGrantId}/revoke`, { reason: 'owner_withdrew', withdrawData: true });
      assert.equal(revoked.status, 200, revoked.text);
      assert.ok(revoked.json.grant.revokedAt);
      assert.ok(revoked.json.affectedDatasetIds.includes(state.datasetId), JSON.stringify(revoked.json.affectedDatasetIds));
      assert.ok(revoked.json.flaggedGenerationIds.includes(state.promotedGenerationId), JSON.stringify(revoked.json.flaggedGenerationIds));
      const summary = await api(port, 'GET', '/api/forge/selfforge');
      const flagged = (summary.json.generationHistory as Array<{ generationId: string; reviewStatus: string }>).find((g) => g.generationId === state.promotedGenerationId);
      assert.equal(flagged?.reviewStatus, 'review_required');
      const again = await api(port, 'POST', '/api/forge/train', {
        datasetId: state.datasetId,
        manifestDigest: state.digest,
        grantId: state.trainGrantId,
        baseModel: 'Qwen/Qwen3-8B',
        backend: 'unsloth-cuda',
        hyperparams: { method: 'LoRA' },
      });
      assert.equal(again.status, 403, again.text);
    });

    await check('Permission store: grants issued and revoked by another process (CLI) are seen without a restart', async () => {
      const other = new ForgeService({ stateDir, getTrustedSignerKeys: () => [APPROVER.pub] });
      try {
        const g = other.issueGrant(ws, { purpose: 'background-capture', eligibleSources: ['memory'] });
        const listed = await api(port, 'GET', '/api/forge/permissions?page=1&page_size=100');
        assert.ok(listed.json.data.some((x: { grantId: string }) => x.grantId === g.grantId));
        other.revokeGrant(ws, g.grantId, { reason: 'cli' });
        assert.equal(service.permissionStore.getGrant(g.grantId)?.revokedAt !== undefined, true);
      } finally {
        await other.shutdown();
      }
    });

    await check('37.6.0 HTTP: /api/forge/hardware diagnostics & /api/forge/models operator-gated import/download/list', async () => {
      const hw = await api(port, 'GET', '/api/forge/hardware');
      assert.equal(hw.status, 200, hw.text);
      assert.equal(typeof hw.json.acceleratorDiagnostics?.available, 'boolean');
      assert.equal(typeof hw.json.acceleratorDiagnostics?.summary, 'string');

      const emptyModels = await api(port, 'GET', '/api/forge/models?page=1&page_size=20');
      assert.equal(emptyModels.status, 200, emptyModels.text);
      assert.equal(emptyModels.json.total, 0);
      assert.ok(Array.isArray(emptyModels.json.curatedCatalog) && emptyModels.json.curatedCatalog.length > 0);

      // Unpaired mutations must fail closed with 403 CONTROLLER_OPERATOR_TOKEN_REQUIRED
      const noOpHeaders = { Origin: `http://127.0.0.1:${port}`, 'X-Agent-OS-Operator-Session': '' };
      for (const route of ['/api/forge/models/import', '/api/forge/models/download']) {
        const denied = await api(port, 'POST', route, {}, noOpHeaders);
        assert.equal(denied.status, 403, `${route} unpaired`);
        assert.equal(denied.json.code, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED', route);
      }

      // Paired import of a real GGUF fixture + idempotent replay + listing
      const gguf = join(scratch, 'http-3760.gguf');
      writeFileSync(gguf, Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(64, 7)]));
      const imp1 = await api(port, 'POST', '/api/forge/models/import', { sourcePath: gguf, modelId: 'http-tiny-3760' });
      assert.equal(imp1.status, 201, imp1.text);
      assert.equal(imp1.json.alreadyImported, false);
      assert.equal(imp1.json.model.format, 'gguf');

      const imp2 = await api(port, 'POST', '/api/forge/models/import', { sourcePath: gguf, modelId: 'http-tiny-3760' });
      assert.equal(imp2.status, 200, imp2.text);
      assert.equal(imp2.json.alreadyImported, true);
      assert.equal(imp2.json.model.sha256, imp1.json.model.sha256);

      const listed = await api(port, 'GET', '/api/forge/models?page=1&page_size=20');
      assert.equal(listed.status, 200);
      assert.equal(listed.json.total, 1);
      assert.equal(listed.json.data[0].modelId, 'http-tiny-3760');
    });

    await check('37.6.2-4: POST /api/forge/runs/:runId/resume enforces exact snapshot match & grant, returns computeLocation', async () => {
      const nb = await api(port, 'POST', '/api/forge/notebook', { target: 'kaggle', recipe: 'sft-lora', baseModel: 'Qwen/Qwen3-8B', seed: 123 });
      assert.equal(nb.status, 201, nb.text);
      assert.equal(nb.json.packageManifest.computeLocation, 'external-kaggle');
      assert.equal(nb.json.packageManifest.seed, 123);
      assert.equal(nb.json.packageManifest.establishesWindowsGpuSupport, false);
      assert.equal(nb.json.packageManifest.holdoutsLocalOnly, true);

      // Fresh dataset & grant (prior test already revoked state.trainGrantId and withdrew state.datasetId).
      const compiled = await api(port, 'POST', '/api/forge/export-repo', { datasetId: 'ds_resume_3762', formats: ['sft'] });
      assert.equal(compiled.status, 201, compiled.text);
      const permitted = await api(port, 'POST', '/api/forge/datasets/ds_resume_3762/permit', {
        manifestDigest: compiled.json.manifestDigest,
        uses: ['local-training'],
      });
      assert.equal(permitted.status, 200, permitted.text);
      const grantRes = await api(port, 'POST', '/api/forge/permissions', {
        purpose: 'local-training',
        eligibleSources: ['*'],
        datasetId: 'ds_resume_3762',
        manifestDigest: permitted.json.manifestDigest,
        baseModel: 'Qwen/Qwen3-8B',
        recipe: 'sft-lora',
      });
      assert.equal(grantRes.status, 201, grantRes.text);
      const freshGrantId = grantRes.json.grant.grantId as string;

      const started = await api(port, 'POST', '/api/forge/train', {
        datasetId: 'ds_resume_3762',
        manifestDigest: permitted.json.manifestDigest,
        grantId: freshGrantId,
        baseModel: 'Qwen/Qwen3-8B',
        backend: 'unsloth-cuda',
        hyperparams: { method: 'LoRA', epochs: 1, maxSteps: 10 },
      });
      assert.equal(started.status, 202, started.text);
      const runId = started.json.run.runId as string;
      const cancelled = await api(port, 'POST', `/api/forge/runs/${runId}/cancel`, {});
      assert.equal(cancelled.status, 200, cancelled.text);
      for (let i = 0; i < 40; i++) {
        const cur = await api(port, 'GET', `/api/forge/runs/${runId}`);
        if (['cancelled', 'completed', 'failed', 'interrupted'].includes(cur.json.run.status)) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      // Mismatched snapshot must be refused with FORGE_RESUME_SNAPSHOT_MISMATCH
      const mismatch = await api(port, 'POST', `/api/forge/runs/${runId}/resume`, {
        baseModel: 'Qwen/Other-Model',
      });
      assert.equal(mismatch.status, 409, mismatch.text);
      assert.equal(mismatch.json.code, 'FORGE_RESUME_SNAPSHOT_MISMATCH');

      // Method change on resume must also be refused
      const methodChange = await api(port, 'POST', `/api/forge/runs/${runId}/resume`, {
        hyperparams: { method: 'QLoRA' },
      });
      assert.equal(methodChange.status, 409, methodChange.text);
      assert.equal(methodChange.json.code, 'FORGE_RESUME_SNAPSHOT_MISMATCH');

      for (const override of [{ hyperparams: { epochs: 99 } }, { backend: 'other' }, { checkpointPath: 'other' }]) {
        const changed = await api(port, 'POST', '/api/forge/runs/' + runId + '/resume', override);
        assert.equal(changed.status, 409);
      }

      // Exact snapshot resumes cleanly and preserves lineage pointer + computeLocation
      const resumed = await api(port, 'POST', `/api/forge/runs/${runId}/resume`, {});
      assert.equal(resumed.status, 201, resumed.text);
      assert.equal(resumed.json.run.resumedFromRunId, runId);
      assert.ok(resumed.json.run.computeLocation === 'local-gpu' || resumed.json.run.computeLocation === 'local-cpu');
      const resumedId = resumed.json.run.runId as string;
      await api(port, 'POST', `/api/forge/runs/${resumedId}/cancel`, {});
      for (let i = 0; i < 40; i++) {
        const cur = await api(port, 'GET', `/api/forge/runs/${resumedId}`);
        if (['cancelled', 'completed', 'failed', 'interrupted'].includes(cur.json.run.status)) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      // Revoking the grant refuses resume with 403 FORGE_RESUME_SNAPSHOT_MISMATCH
      const rev = await api(port, 'POST', `/api/forge/permissions/${freshGrantId}/revoke`, { reason: 'test_revoke' });
      assert.equal(rev.status, 200, rev.text);
      const afterRevoke = await api(port, 'POST', `/api/forge/runs/${runId}/resume`, {});
      assert.equal(afterRevoke.status, 403, afterRevoke.text);
      assert.equal(afterRevoke.json.code, 'FORGE_RESUME_SNAPSHOT_MISMATCH');
    });

    await check('Learning claims survive competing instances and never imply execution or erase corrupt state', () => {
      const path = join(scratch, 'claim-test.json');
      const a = new ForgeLearningSchedulerStore(path);
      const b = new ForgeLearningSchedulerStore(path);
      a.putPolicy(scratch, { mode: 'authorized_local_training' }, 0);
      assert.throws(() => b.putPolicy(scratch, { mode: 'review_only' }, 0), /revision conflict/);
      const intent = { workspaceDir: scratch, snapshotDigest: 'a'.repeat(64), baseModel: 'local',
        recipe: 'sft-lora', eligibleDelta: 12, idempotencyKey: 'one', highWaterMark: 'unverified' };
      const first = a.createOrGetBatch(intent);
      const second = b.createOrGetBatch({ ...intent, idempotencyKey: 'two' });
      assert.equal(second.batch.batchId, first.batch.batchId);
      assert.equal(second.deduplicated, true);
      assert.equal(first.batch.workerLaunched, false);
      assert.equal(b.getHighWaterMark(scratch), null);
      b.putPolicy(scratch, { mode: 'off' }, 1);
      assert.equal(a.listBatches(scratch)[0]!.stopReason, 'policy_changed');
      writeFileSync(path, '{bad');
      assert.throws(() => a.putPolicy(scratch, { mode: 'review_only' }, 0), /unreadable/);
      assert.equal(readFileSync(path, 'utf8'), '{bad');
    });

    await check('37.6.4-1/-2/-3/-4: opt-in learning policy, durable batch claims, battery/disk/consent stops & reject keeps active model', async () => {
      // 1. Default policy is off -> zero jobs allowed.
      const initial = await api(port, 'GET', '/api/forge/learning-policy');
      assert.equal(initial.status, 200, initial.text);
      assert.equal(initial.json.policy.mode, 'off');
      assert.equal(initial.json.policy.revision, 0);

      const denied = await api(port, 'POST', '/api/forge/learning-batches', {
        idempotencyKey: 'idem_off_3764',
        snapshotDigest: 'a'.repeat(64),
        baseModel: 'Qwen/Qwen3-8B',
        recipe: 'sft-lora',
        eligibleDelta: 20,
      });
      assert.equal(denied.status, 409, denied.text);
      assert.equal(denied.json.code, 'FORGE_LEARNING_POLICY_DISABLED');

      // 2. Optimistic concurrency on PUT /api/forge/learning-policy.
      for (const [method, route] of [['PUT', 'learning-policy'], ['POST', 'learning-batches']]) {
        const unpaired = await api(port, method!, '/api/forge/' + route, {}, { 'X-Agent-OS-Operator-Session': '' });
        assert.equal(unpaired.status, 403, unpaired.text);
      }
      const stale = await api(port, 'PUT', '/api/forge/learning-policy', { expectedRevision: 5, mode: 'scheduled_prepare' });
      assert.equal(stale.status, 409, stale.text);
      assert.equal(stale.json.code, 'FORGE_POLICY_REVISION_CONFLICT');

      const prepPolicy = await api(port, 'PUT', '/api/forge/learning-policy', {
        expectedRevision: 0,
        mode: 'scheduled_prepare',
        minNewEligibleExamples: 10,
        requireAcPower: true,
        minFreeDiskMb: 4096,
      });
      assert.equal(prepPolicy.status, 200, prepPolicy.text);
      assert.equal(prepPolicy.json.policy.revision, 1);

      // scheduled_prepare creates manifest state with zero worker starts.
      const prepBatch = await api(port, 'POST', '/api/forge/learning-batches', {
        idempotencyKey: 'idem_prep_3764',
        snapshotDigest: 'b'.repeat(64),
        baseModel: 'Qwen/Qwen3-8B',
        recipe: 'sft-lora',
        eligibleDelta: 15,
        excludedCount: 3,
        highWaterMark: 'hwm_1',
      });
      assert.equal(prepBatch.status, 201, prepBatch.text);
      assert.equal(prepBatch.json.batch.stage, 'preparing');
      assert.equal(prepBatch.json.batch.workerLaunched, false);

      // Idempotent replay returns same batch; changed intent throws 409 FORGE_BATCH_INTENT_CONFLICT.
      const replay = await api(port, 'POST', '/api/forge/learning-batches', {
        idempotencyKey: 'idem_prep_3764',
        snapshotDigest: 'b'.repeat(64),
        baseModel: 'Qwen/Qwen3-8B',
        recipe: 'sft-lora',
        eligibleDelta: 15,
      });
      assert.equal(replay.status, 200, replay.text);
      assert.equal(replay.json.deduplicated, true);
      assert.equal(replay.json.batch.batchId, prepBatch.json.batch.batchId);
      const changedCount = await api(port, 'POST', '/api/forge/learning-batches', {
        idempotencyKey: 'idem_prep_3764', snapshotDigest: 'b'.repeat(64), baseModel: 'Qwen/Qwen3-8B',
        recipe: 'sft-lora', eligibleDelta: 16,
      });
      assert.equal(changedCount.status, 409);


      const conflict = await api(port, 'POST', '/api/forge/learning-batches', {
        idempotencyKey: 'idem_prep_3764',
        snapshotDigest: 'c'.repeat(64),
        baseModel: 'Qwen/Qwen3-8B',
        recipe: 'sft-lora',
        eligibleDelta: 15,
      });
      assert.equal(conflict.status, 409, conflict.text);
      assert.equal(conflict.json.code, 'FORGE_BATCH_INTENT_CONFLICT');

      // 3. Switch to authorized_local_training; verify battery, interactive, disk, and consent stops.
      const trainPolicy = await api(port, 'PUT', '/api/forge/learning-policy', {
        expectedRevision: 1,
        mode: 'authorized_local_training',
      });
      assert.equal(trainPolicy.status, 200, trainPolicy.text);

      for (const [label, extra, expectedReason] of [
        ['battery', { onBattery: true }, 'battery_power'],
        ['interactive', { interactiveActive: true }, 'interactive_activity'],
        ['disk', { freeDiskMb: 512 }, 'disk_insufficient'],
        ['consent', { grantActive: false }, 'consent_withdrawn'],
      ] as const) {
        const res = await api(port, 'POST', '/api/forge/learning-batches', {
          idempotencyKey: `idem_stop_${label}`,
          snapshotDigest: `${label}`.padEnd(64, '0'),
          baseModel: 'Qwen/Qwen3-8B',
          recipe: 'sft-lora',
          eligibleDelta: 20,
          highWaterMark: `hwm_should_not_advance_${label}`,
          ...extra,
        });
        assert.equal(res.status, 201, res.text);
        assert.equal(res.json.batch.stage, 'stopped', label);
        assert.equal(res.json.batch.stopReason, expectedReason, label);
        assert.equal(res.json.batch.workerLaunched, false, label);
      }

      // Neither a queued intent nor a stopped batch can acknowledge uncommitted examples.
      const afterStops = await api(port, 'GET', '/api/forge/learning-policy');
      assert.equal(afterStops.json.highWaterMark, null);

      // A verified training manifest gives the scheduler a trusted cursor.
      const prepared = await api(port, 'POST', '/api/forge/export-repo', { datasetId: 'ds_learning_cursor', formats: ['sft'] });
      assert.equal(prepared.status, 201, prepared.text);
      const allowed = await api(port, 'POST', '/api/forge/datasets/ds_learning_cursor/permit', {
        manifestDigest: prepared.json.manifestDigest, uses: ['local-training'],
      });
      assert.equal(allowed.status, 200, allowed.text);
      const policy = await api(port, 'PUT', '/api/forge/learning-policy', {
        expectedRevision: 2, mode: 'scheduled_prepare', minNewEligibleExamples: 1,
      });
      assert.equal(policy.status, 200);
      const verified = await api(port, 'POST', '/api/forge/learning-batches', {
        idempotencyKey: 'verified_snapshot', datasetId: 'ds_learning_cursor', snapshotDigest: allowed.json.manifestDigest,
        highWaterMark: 'do_not_trust', baseModel: 'Qwen/Qwen3-8B', recipe: 'sft-lora', eligibleDelta: 1,
      });
      assert.equal(verified.status, 201, verified.text);
      assert.equal(verified.json.batch.workerLaunched, false);
      assert.equal((await api(port, 'GET', '/api/forge/learning-policy')).json.highWaterMark, allowed.json.manifestDigest);

      // 4. Rejecting a worse batch keeps the active SelfForge generation untouched.
      const beforeSf = await api(port, 'GET', '/api/forge/selfforge');
      const rejected = await api(port, 'POST', `/api/forge/learning-batches/${prepBatch.json.batch.batchId}/reject`, {
        reason: 'regression_detected',
      });
      assert.equal(rejected.status, 200, rejected.text);
      assert.equal(rejected.json.batch.stage, 'rejected');
      const afterSf = await api(port, 'GET', '/api/forge/selfforge');
      assert.equal(afterSf.json.activeGeneration?.generationId, beforeSf.json.activeGeneration?.generationId);
    });

    await check('Scheduled preparation uses fresh pinned grants, counts new verified work once across restarts and launches no worker', async () => {
      const initialRuns = service.listRuns(ws).length;
      const store = service.learningScheduler;
      const policy = service.putLearningPolicy(ws, {
        mode: 'scheduled_prepare', expectedRevision: store.getPolicy(ws).revision, prepareEveryMinutes: 1,
        minNewEligibleExamples: 1, maxDailyRuns: 2,
      });
      const firstAt = Date.parse(policy.nextPreparationAt!);
      assert.equal(store.prepareDue(ws, service.permissionStore, firstAt - 1), null);
      const add = async (id: string, body: string) => {
        const ds = await api(port, 'POST', '/api/forge/ingest', {
          datasetId: id, includeRepoFiles: false, formats: ['sft'], documents: [
            { sourceId: id, sourceType: 'doc', title: 'Scheduled example', content: body, split: 'train' },
          ],
        });
        assert.equal(ds.status, 201, ds.text);
        const approved = service.permitDatasetUses(ws, id, { uses: ['local-training'], manifestDigest: ds.json.manifestDigest });
        return service.issueGrant(ws, { datasetId: id, manifestDigest: approved.manifestDigest,
          purpose: 'local-training', eligibleSources: ['*'], baseModel: 'Qwen/Qwen3-8B', recipe: 'sft-lora' });
      };
      const note = 'First independently reviewed note explaining how to check an accessible table.';
      const one = await add('cycle_one', note);
      const first = store.prepareDue(ws, service.permissionStore, firstAt);
      assert.equal(first?.preparedGrantId, one.grantId);
      assert.equal(first?.workerLaunched, false);
      assert.equal(first?.stage, 'awaiting_review');
      assert.equal(first?.eligibleDelta, 1);
      const restarted = new ForgeLearningSchedulerStore(join(stateDir, 'learning-scheduler.json'));
      assert.equal(restarted.prepareDue(ws, service.permissionStore, firstAt), null);
      await add('cycle_duplicate', note);
      assert.equal(restarted.prepareDue(ws, service.permissionStore, firstAt + 60_000), null);
      const two = await add('cycle_two', 'Follow-up review of the deterministic rounding policy for fractional quantities.');
      const second = restarted.prepareDue(ws, service.permissionStore, firstAt + 120_000);
      assert.equal(second?.preparedGrantId, two.grantId);
      assert.notEqual(first?.snapshotDigest, second?.snapshotDigest);
      assert.equal(store.getHighWaterMark(ws), two.manifestDigest);
      service.revokeGrant(ws, two.grantId);
      assert.equal(store.prepareDue(ws, service.permissionStore, firstAt + 180_000), null);
      assert.equal(store.listBatches(ws).find(b => b.batchId === second!.batchId)?.stage, 'stopped');
      service.putLearningPolicy(ws, { mode: 'off', expectedRevision: policy.revision });
      assert.equal(restarted.prepareDue(ws, service.permissionStore, firstAt + 240_000), null);
      assert.equal(service.listRuns(ws).length, initialRuns);
    });
    await check('A reviewed local batch starts once, observes live resources and keeps the previous winner', async () => {
      const scheduler = service.learningScheduler;
      const policy = service.putLearningPolicy(ws, {
        mode: 'authorized_local_training', expectedRevision: scheduler.getPolicy(ws).revision,
        prepareEveryMinutes: 1, minNewEligibleExamples: 1, maxDailyRuns: 10, idleMinutesRequired: 5,
      });
      const previous = service.selfForgeSummary().activeGeneration?.generationId;
      let tick = Date.parse(policy.nextPreparationAt!);
      const prepare = async (datasetId: string, content: string) => {
        const compiled = service.compileDataset(ws, { datasetId, includeRepoFiles: false, formats: ['sft'],
          documents: [{ sourceId: datasetId, sourceType: 'doc', title: datasetId, content, split: 'train' }] }, 'ingest');
        const allowed = service.permitDatasetUses(ws, datasetId, { uses: ['local-training'], manifestDigest: compiled.manifest.manifestDigest });
        const grant = service.issueGrant(ws, { datasetId, manifestDigest: allowed.manifestDigest, baseModel: 'Qwen/Qwen3-8B',
          recipe: 'sft-lora', eligibleSources: [datasetId], purpose: 'local-training' });
        const b = scheduler.prepareDue(ws, service.permissionStore, tick);
        tick += 60_000;
        assert.equal(b?.preparedGrantId, grant.grantId);
        assert.ok(b && !b.workerLaunched && !b.trainingRunId);
        const body = { policyRevision: policy.revision, confirmLocalTraining: true, grantId: grant.grantId, datasetId,
          manifestDigest: b.snapshotDigest, baseModel: b.baseModel, backend: 'unsloth-cuda', hyperparams: { method: 'LoRA', epochs: 1 } };
        const endpoint = '/api/forge/learning-batches/' + b.batchId + '/authorize';
        const latest = () => service.listLearningBatches(ws).find(r => r.batchId === b.batchId)!;
        return { body, endpoint, latest, batchId: b.batchId };
      };
      const first = await prepare('schedule_idle', 'Keep the item serial number visible in the transfer note.');
      const priorCount = service.listRuns(ws).length;
      assert.equal((await api(port, 'POST', '/api/forge/train', first.body)).status, 409);
      sample.idleSeconds = 5;
      assert.equal((await api(port, 'POST', first.endpoint, first.body, { 'X-Agent-OS-Operator-Session': '' })).status, 403);
      assert.equal((await api(port, 'POST', first.endpoint, { ...first.body, confirmLocalTraining: false })).status, 409);
      assert.equal((await api(port, 'POST', first.endpoint, { ...first.body, baseModel: 'other' })).status, 409);
      const queued = await api(port, 'POST', first.endpoint, { ...first.body, interactiveActive: false });
      assert.equal(queued.status, 200, queued.text);
      assert.equal(queued.json.batch.waitingForIdle, true);
      assert.equal(service.listRuns(ws).length, priorCount);
      sample.idleSeconds = 900;
      await Promise.all([service.checkScheduledTraining(first.batchId), service.checkScheduledTraining(first.batchId)]);
      const runId = first.latest().trainingRunId;
      assert.ok(runId, JSON.stringify(first.latest()));
      await service.supervisor.waitForRun(runId);
      assert.equal(service.listRuns(ws).length, priorCount + 1);
      assert.equal(service.requireRun(runId).status, 'completed', JSON.stringify(first.latest()));
      assert.equal(first.latest().stage, 'awaiting_review');
      assert.equal((await api(port, 'POST', first.endpoint, first.body)).status, 409);
      const reopened = new ForgeLearningSchedulerStore(join(stateDir, 'learning-scheduler.json'));
      assert.equal(reopened.listBatches(ws).find(r => r.batchId === first.batchId)?.trainingRunId, runId);
      assert.throws(() => reopened.reserveRun(ws, first.batchId, { ...first.body, recipe: 'sft-lora', runId: 'other' }), /no longer/);
      assert.equal((await api(port, 'POST', '/api/forge/runs/' + runId + '/promote', {
        evalReportId: 'unreviewed', preview: true,
      })).json.code, 'FORGE_BATCH_REVIEW_REQUIRED');
      for (const [key, value, reason, text] of [
        ['onAc', false, 'battery_power', 'Escalate a missing purchase order for independent review.'],
        ['freeDiskMb', 0, 'disk_insufficient', 'Preserve the original customer reference on a cancelled booking.'],
        ['systemMemoryUsedMb', 40000, 'memory_limit', 'Count each supplier once when consolidating a report.'],
        ['idleSeconds', 0, 'interactive_activity', 'Never infer ownership from a shared department address.'],
      ] as const) {
        const next = await prepare('schedule_' + key.toLowerCase(), text);
        blockNextRun = true;
        const res = await api(port, 'POST', next.endpoint, next.body);
        assert.equal(res.status, 200, res.text);
        const id = next.latest().trainingRunId;
        assert.ok(id, JSON.stringify(next.latest()));
        for (let i = 0; i < 200 && blockNextRun; i++) await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(blockNextRun, false);
        const previousValue = sample[key];
        Object.assign(sample, { [key]: value });
        await service.checkScheduledTraining(next.batchId);
        await service.supervisor.waitForRun(id);
        Object.assign(sample, { [key]: previousValue });
        assert.equal(next.latest().stopReason, reason);
        assert.equal(service.requireRun(id).status, 'cancelled');
      }
      const last = await prepare('schedule_withdraw', 'Resolve the timezone before approving a travel reservation.');
      sample.idleSeconds = 1;
      await api(port, 'POST', last.endpoint, last.body);
      service.revokeGrant(ws, last.body.grantId);
      await service.checkScheduledTraining(last.batchId);
      assert.equal(last.latest().stopReason, 'consent_withdrawn');
      assert.equal(last.latest().workerLaunched, false);
      assert.equal(service.selfForgeSummary().activeGeneration?.generationId, previous);
      service.putLearningPolicy(ws, { mode: 'off', expectedRevision: policy.revision });
    });
  } finally {
    await host.close();
    await model.close();
    await service.shutdown();
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }

  console.log(`\nverify-phase37-forge-service: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
