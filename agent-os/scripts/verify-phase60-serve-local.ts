// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 60 / Sprint 60.0.1 (`V9-18`) Verification Suite —
 * Unified Local Inference Compositor & `agent-os serve-local` Gateway.
 *
 * Exercises every mandatory Sprint 60.0.1 integration case against real loopback HTTP
 * backend servers and the real `node bin/agent-os.mjs serve-local` CLI process:
 *  1. Bounded allowlist discovery probes read-only capabilities with ZERO prompts/tokens/secrets;
 *     discovery alone never authorizes an engine (`discovered_untrusted`).
 *  2. Loopback client authentication, Host header guard, Origin allowlist, per-client scopes
 *     (local vs metered provider separation), body limit (413), and rate limit (429).
 *  3. Per-connection outbound SSRF/lookalike/DNS-rebinding refusal, HTTP redirect refusal (502),
 *     and zero forwarding of front-door credentials to upstream engines.
 *  4. Non-loopback bind refusal (403 NON_LOOPBACK_BIND_FORBIDDEN), incomplete LAN setup refusal
 *     (403 LAN_CONFIG_INCOMPLETE), and local_only outage isolation (503 LOCAL_ENGINE_UNAVAILABLE).
 *  5. Pinned per-engine capability matrix refusing unsupported semantics (422 UNSUPPORTED_ENGINE_CAPABILITY).
 *  6. Two real loopback backends serving `/v1/models`, `/v1/chat/completions`, `/v1/responses`,
 *     streaming SSE, client cancellation, request timeout (504, retryPerformed=false),
 *     mid-stream backend crash (no silent retry of partial work), and clean pre-stream failover.
 *  7. Real `node bin/agent-os.mjs serve-local` CLI process startup (`--probe-only` & live server
 *     with `AGENT_OS_SERVE_LOCAL_ENROLLED_ENGINES` + `AGENT_OS_SERVE_LOCAL_TOKEN`) + clean teardown.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  LocalOfflineProvider,
  LocalCompositorError,
  LocalInferenceCompositor,
  parseEnrolledEnginesEnv,
  validateLocalEngineDestinationUrl,
} from '@agent-os/providers';

interface MockEngineStats {
  probeRequests: Array<{ method: string; url: string; headers: IncomingMessage['headers'] }>;
  inferRequests: Array<{ method: string; url: string; headers: IncomingMessage['headers']; body: string }>;
  abortedCount: number;
}

interface MockEngineHandle {
  server: Server;
  port: number;
  baseUrl: string;
  stats: MockEngineStats;
  setMode: (mode: 'normal' | 'redirect' | 'drop-mid-stream' | 'slow-timeout' | 'http-500' | 'partial-json' | 'split-done' | 'responses-done' | 'false-done') => void;
  close: () => Promise<void>;
}

async function startMockLocalEngine(opts: {
  id: string;
  models: string[];
  ollamaStyle?: boolean;
}): Promise<MockEngineHandle> {
  const stats: MockEngineStats = { probeRequests: [], inferRequests: [], abortedCount: 0 };
  let mode: 'normal' | 'redirect' | 'drop-mid-stream' | 'slow-timeout' | 'http-500' | 'partial-json' | 'split-done' | 'responses-done' | 'false-done' = 'normal';

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/';
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET' && (url === '/v1/models' || url === '/api/tags')) {
      stats.probeRequests.push({ method, url, headers: { ...req.headers } });
      if (mode === 'redirect') {
        res.statusCode = 302;
        res.setHeader('Location', 'http://169.254.169.254/latest/meta-data/');
        res.end();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      if (opts.ollamaStyle || url === '/api/tags') {
        res.end(JSON.stringify({ models: opts.models.map((name) => ({ name })) }));
      } else {
        res.end(JSON.stringify({ object: 'list', data: opts.models.map((id) => ({ id, object: 'model' })) }));
      }
      return;
    }

    if (method === 'POST' && (url === '/v1/chat/completions' || url === '/v1/responses')) {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('aborted', () => {
        stats.abortedCount += 1;
      });
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        stats.inferRequests.push({ method, url, headers: { ...req.headers }, body: rawBody });

        if (mode === 'redirect') {
          res.statusCode = 307;
          res.setHeader('Location', 'http://169.254.169.254/latest/meta-data/');
          res.end();
          return;
        }
        if (mode === 'partial-json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.write('{"id":"partial"');
          setTimeout(() => res.destroy(), 25);
          return;
        }
        if (mode === 'split-done' || mode === 'responses-done' || mode === 'false-done') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          if (mode === 'split-done') {
            res.write('data: [DO');
            setTimeout(() => res.end('NE]\r\n\r\n'), 25);
          } else if (mode === 'responses-done') {
            res.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
          } else {
            res.end('data: {"choices":[{"delta":{"content":"[DONE]"}}]}\n\n');
          }
          return;
        }
        if (mode === 'http-500') {
          res.statusCode = 503;
          res.end(JSON.stringify({ error: 'backend_overloaded' }));
          return;
        }
        if (mode === 'slow-timeout') {
          const timer = setTimeout(() => {
            if (!res.writableEnded) {
              res.statusCode = 200;
              res.end(JSON.stringify({ id: 'late', choices: [] }));
            }
          }, 5_000);
          res.once('close', () => {
            clearTimeout(timer);
            stats.abortedCount += 1;
          });
          return;
        }

        const parsed = JSON.parse(rawBody || '{}') as Record<string, unknown>;
        const model = String(parsed.model ?? opts.models[0] ?? 'local-model');
        if (parsed.stream === true) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/event-stream');
          res.write(`data: ${JSON.stringify({ id: `chunk-1-${opts.id}`, model, choices: [{ delta: { content: 'Hello ' } }] })}\n\n`);
          if (mode === 'drop-mid-stream') {
            setTimeout(() => {
              // Simulate abrupt mid-stream crash after first chunk (no [DONE] terminator).
              res.destroy();
            }, 30);
            return;
          }
          setTimeout(() => {
            if (!res.writableEnded) {
              res.write(`data: ${JSON.stringify({ id: `chunk-2-${opts.id}`, model, choices: [{ delta: { content: `from ${opts.id}` } }] })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
            }
          }, 25);
          return;
        }

        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        if (url === '/v1/responses') {
          res.end(
            JSON.stringify({
              id: `resp-${opts.id}`,
              object: 'response',
              model,
              output_text: `response-from-${opts.id}`,
              usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              id: `chat-${opts.id}`,
              object: 'chat.completion',
              model,
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: `completion-from-${opts.id}` },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
            }),
          );
        }
      });
      return;
    }

    res.statusCode = 404;
    res.end('not found');
  });

  await new Promise<void>((resListen) => server.listen(0, '127.0.0.1', () => resListen()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    server,
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    stats,
    setMode: (m) => {
      mode = m;
    },
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      }),
  };
}

function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  } catch {
    // Already exited
  }
}

let passed = 0;
let failed = 0;

async function runCase(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}`);
    console.error(err);
  }
}

async function main(): Promise<void> {
  console.log('=== Phase 60 / Sprint 60.0.1 — Unified Local Inference Compositor (`agent-os serve-local`) ===');

  const tmpStateRoot = mkdtempSync(join(tmpdir(), 'aos-phase60-s1-'));
  const repoRoot = resolve(import.meta.dirname, '..', '..');
  const engineA = await startMockLocalEngine({ id: 'ollama-a', models: ['qwen2.5-coder:7b'], ollamaStyle: true });
  const engineB = await startMockLocalEngine({ id: 'llamacpp-b', models: ['qwen2.5-coder:7b', 'llama-3.2:3b'] });
  const engineMlx = await startMockLocalEngine({ id: 'mlx-limited', models: ['mlx-small'] });

  const adminToken = 'aos_test_admin_token_60_0_1_0001';
  const modelsOnlyToken = 'aos_test_models_only_token_60_0_1';
  const rateLimitedToken = 'aos_test_rate_limit_token_60_0_1';

  const compositor = new LocalInferenceCompositor({
    bindHost: '127.0.0.1',
    bindPort: 0,
    maxBodyBytes: 4096,
    requestTimeoutMs: 450,
    stateDir: join(tmpStateRoot, 'state'),
    forbiddenCheckoutDirs: [repoRoot],
    discoveryAllowlist: [
      { id: 'ollama-a', family: 'ollama', baseUrl: engineA.baseUrl, probePath: '/api/tags' },
      { id: 'llamacpp-b', family: 'llamacpp', baseUrl: engineB.baseUrl, probePath: '/v1/models' },
      { id: 'mlx-limited', family: 'mlx', baseUrl: engineMlx.baseUrl, probePath: '/v1/models' },
    ],
    clients: [
      {
        clientId: 'dev-cli',
        token: adminToken,
        scopes: ['local:models', 'local:infer', 'local:telemetry', 'local:admin'],
        localOnly: true,
      },
      {
        clientId: 'models-reader',
        token: modelsOnlyToken,
        scopes: ['local:models'],
        localOnly: true,
      },
      {
        clientId: 'rate-capped',
        token: rateLimitedToken,
        scopes: ['local:models', 'local:infer'],
        rateLimitPerMin: 2,
        localOnly: true,
      },
    ],
  });

  try {
    const bound = await compositor.start();

    await runCase('Review: discovery cannot replace an enrollment by reusing its ID', async () => {
      const pinned = new LocalInferenceCompositor({
        enrolledEngines: [{ id: 'pinned', family: 'ollama', baseUrl: engineA.baseUrl, capabilities: { streaming: false } }],
      });
      await pinned.discoverAllowlistedEngines([{ id: 'pinned', family: 'llamacpp', baseUrl: engineB.baseUrl }]);
      const [first] = pinned.listEngines();
      assert.equal(first?.baseUrl, engineA.baseUrl);
      assert.equal(first.capabilities.streaming, false);
      await pinned.discoverAllowlistedEngines();
      assert.ok(pinned.listEngines().find(e => e.id === 'pinned')?.models.includes('qwen2.5-coder:7b'));
    });

    await runCase('Review: partial JSON is never replayed and SSE completion is frame-aware', async () => {
      const proxy = new LocalInferenceCompositor({
        bindPort: 0, clients: [{ clientId: 'fixture', token: adminToken, scopes: ['local:infer'] }],
        enrolledEngines: [engineA, engineB].map((e, i) => ({
          id: `local-${i}`, family: 'llamacpp', baseUrl: e.baseUrl, models: ['demo'],
        })),
      });
      const { url } = await proxy.start();
      try {
        const call = (stream: boolean, responses = false) => fetch(url + (responses ? '/v1/responses' : '/v1/chat/completions'), {
          method: 'POST', headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'demo', stream, ...(responses ? { input: 'ping' } : { messages: [] }) }),
        });
        const count = engineB.stats.inferRequests.length;
        engineA.setMode('split-done');
        assert.doesNotMatch(await (await call(true)).text(), /UPSTREAM_STREAM_INTERRUPTED/);
        engineA.setMode('responses-done');
        assert.doesNotMatch(await (await call(true, true)).text(), /UPSTREAM_STREAM_INTERRUPTED/);
        engineA.setMode('partial-json');
        const partial = await call(false);
        assert.equal(partial.status, 503);
        assert.equal((await partial.json() as { details: { retryPerformed: boolean } }).details.retryPerformed, false);
        assert.equal(engineB.stats.inferRequests.length, count);
        await proxy.enrollEngine({ id: 'local-0', family: 'llamacpp', baseUrl: engineA.baseUrl, models: ['demo'] });
        engineA.setMode('false-done');
        assert.match(await (await call(true)).text(), /UPSTREAM_STREAM_INTERRUPTED/);
      } finally {
        engineA.setMode('normal');
        await proxy.stop();
      }
    });

    await runCase('1. Bounded discovery probes read-only without prompts/secrets; discovery never authorizes engines', async () => {
      const discovered = await compositor.discoverAllowlistedEngines();
      assert.equal(discovered.length, 3);
      for (const rec of discovered) {
        assert.equal(rec.health, 'healthy');
        assert.equal(rec.authorizationState, 'discovered_untrusted');
      }
      // Verify zero prompts or Authorization headers sent during discovery
      for (const probe of [...engineA.stats.probeRequests, ...engineB.stats.probeRequests]) {
        assert.equal(probe.method, 'GET');
        assert.equal(probe.headers.authorization, undefined);
        assert.equal(probe.headers['x-agent-os-local-token'], undefined);
      }
      // Discovered-but-untrusted engines MUST NOT appear in /v1/models or serve inference!
      const modelsResp = await fetch(`${bound.url}/v1/models`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(modelsResp.status, 200);
      const modelsJson = (await modelsResp.json()) as { data: unknown[] };
      assert.equal(modelsJson.data.length, 0, 'Unenrolled discovered engines must never be exposed');

      const inferResp = await fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'qwen2.5-coder:7b', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(inferResp.status, 503);
      const errBody = (await inferResp.json()) as { code: string };
      assert.equal(errBody.code, 'LOCAL_ENGINE_UNAVAILABLE');
    });

    await runCase('2. Loopback client auth, Origin guard, per-client scopes, metered separation, body (413) & rate limit (429)', async () => {
      // Unauthenticated request on loopback fails closed (401)
      const noAuth = await fetch(`${bound.url}/v1/models`);
      assert.equal(noAuth.status, 401);
      assert.equal(((await noAuth.json()) as { code: string }).code, 'LOCAL_CLIENT_AUTH_REQUIRED');

      // Bad Origin header fails closed (403)
      const badOrigin = await fetch(`${bound.url}/v1/models`, {
        headers: { Authorization: `Bearer ${adminToken}`, Origin: 'https://evil.example' },
      });
      assert.equal(badOrigin.status, 403);
      assert.equal(((await badOrigin.json()) as { code: string }).code, 'ORIGIN_FORBIDDEN');

      // DNS-rebinding Host header fails closed (403 HOST_HEADER_FORBIDDEN)
      const badHostRes = await new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
        const r = httpRequest(
          {
            host: '127.0.0.1',
            port: bound.port,
            path: '/v1/models',
            method: 'GET',
            headers: { Host: 'rebind.evil.example', Authorization: `Bearer ${adminToken}` },
          },
          (resp) => {
            const chunks: Buffer[] = [];
            resp.on('data', (c: Buffer) => chunks.push(c));
            resp.on('end', () => resolveReq({ status: resp.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
          },
        );
        r.on('error', rejectReq);
        r.end();
      });
      assert.equal(badHostRes.status, 403);
      assert.equal((JSON.parse(badHostRes.body) as { code: string }).code, 'HOST_HEADER_FORBIDDEN');

      // Duplicate enrolled engine ID rejected before mutation
      assert.throws(
        () =>
          parseEnrolledEnginesEnv(
            JSON.stringify([
              { id: 'dup', family: 'ollama', baseUrl: engineA.baseUrl },
              { id: 'dup', family: 'llamacpp', baseUrl: engineB.baseUrl },
            ]),
          ),
        (err: unknown) => err instanceof LocalCompositorError && err.code === 'INVALID_ENROLLED_ENGINES_CONFIG',
      );

      // Scope enforcement: models-only client refused on /v1/chat/completions
      const badScope = await fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${modelsOnlyToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'qwen2.5-coder:7b', messages: [{ role: 'user', content: 'x' }] }),
      });
      assert.equal(badScope.status, 403);
      assert.equal(((await badScope.json()) as { code: string }).code, 'CLIENT_SCOPE_FORBIDDEN');

      // Separate local vs metered provider permissions
      const meteredAttempt = await fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
          'X-Agent-OS-Provider-Tier': 'metered',
        },
        body: JSON.stringify({ model: 'qwen2.5-coder:7b', messages: [{ role: 'user', content: 'x' }] }),
      });
      assert.equal(meteredAttempt.status, 403);
      assert.equal(((await meteredAttempt.json()) as { code: string }).code, 'LOCAL_METERED_SCOPE_SEPARATION');

      // Oversized body limit -> 413
      const huge = await fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'qwen2.5-coder:7b', padding: 'A'.repeat(6000) }),
      });
      assert.equal(huge.status, 413);
      assert.equal(((await huge.json()) as { code: string }).code, 'PAYLOAD_TOO_LARGE');

      // Rate limit (2/min) -> 3rd request returns 429
      assert.equal((await fetch(`${bound.url}/v1/models`, { headers: { Authorization: `Bearer ${rateLimitedToken}` } })).status, 200);
      assert.equal((await fetch(`${bound.url}/v1/models`, { headers: { Authorization: `Bearer ${rateLimitedToken}` } })).status, 200);
      const r3 = await fetch(`${bound.url}/v1/models`, { headers: { Authorization: `Bearer ${rateLimitedToken}` } });
      assert.equal(r3.status, 429);
      assert.equal(((await r3.json()) as { code: string }).code, 'RATE_LIMIT_EXCEEDED');

      // Revoking a client immediately invalidates its bearer token (401)
      assert.equal(compositor.revokeClient('rate-capped'), true);
      const revokedRes = await fetch(`${bound.url}/v1/models`, { headers: { Authorization: `Bearer ${rateLimitedToken}` } });
      assert.equal(revokedRes.status, 401);
      assert.equal(((await revokedRes.json()) as { code: string }).code, 'LOCAL_CLIENT_AUTH_INVALID');
    });

    await runCase('3. SSRF/lookalike/DNS-rebinding refusal, HTTP redirect refusal & zero credential forwarding', async () => {
      for (const badUrl of [
        'http://169.254.169.254/latest/meta-data',
        'http://127.0.0.1.nip.io:11434',
        'http://192.168.1.50:11434',
        'http://user:pass@127.0.0.1:11434',
        'file:///etc/passwd',
      ]) {
        await assert.rejects(
          () => validateLocalEngineDestinationUrl(badUrl),
          (err: unknown) => err instanceof LocalCompositorError && err.code === 'ENGINE_DESTINATION_FORBIDDEN',
        );
      }
      // DNS rebinding guard: localhost resolving to non-loopback IP rejected
      await assert.rejects(
        () => validateLocalEngineDestinationUrl('http://localhost:11434', async () => ['10.0.0.5']),
        (err: unknown) => err instanceof LocalCompositorError && err.code === 'ENGINE_DESTINATION_FORBIDDEN',
      );

      // Enroll all three real local mock engines now
      await compositor.enrollEngine({ id: 'ollama-a', family: 'ollama', baseUrl: engineA.baseUrl, probePath: '/api/tags', models: ['qwen2.5-coder:7b'] });
      await compositor.enrollEngine({ id: 'llamacpp-b', family: 'llamacpp', baseUrl: engineB.baseUrl, probePath: '/v1/models', models: ['qwen2.5-coder:7b', 'llama-3.2:3b'] });
      await compositor.enrollEngine({ id: 'mlx-limited', family: 'mlx', baseUrl: engineMlx.baseUrl, probePath: '/v1/models', models: ['mlx-small'] });

      // Redirect refusal on backend
      engineA.setMode('redirect');
      const redirResp = await fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
          'X-Agent-OS-Engine-Id': 'ollama-a',
        },
        body: JSON.stringify({ model: 'qwen2.5-coder:7b', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(redirResp.status, 502);
      assert.equal(((await redirResp.json()) as { code: string }).code, 'UPSTREAM_REDIRECT_FORBIDDEN');
      engineA.setMode('normal');
      await compositor.discoverAllowlistedEngines();

      // Normal inference verifies front-door Bearer token is NEVER forwarded to upstream engine
      const okResp = await fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          Cookie: 'session=secret-cookie',
          'Content-Type': 'application/json',
          'X-Agent-OS-Engine-Id': 'ollama-a',
        },
        body: JSON.stringify({ model: 'qwen2.5-coder:7b', messages: [{ role: 'user', content: 'hello' }] }),
      });
      assert.equal(okResp.status, 200);
      const lastInfer = engineA.stats.inferRequests.at(-1)!;
      assert.equal(lastInfer.headers.authorization, undefined);
      assert.equal(lastInfer.headers.cookie, undefined);
      assert.equal(lastInfer.headers['x-agent-os-local-token'], undefined);
    });

    await runCase('4. Non-loopback bind (403), incomplete LAN opt-in (403) & in-checkout stateDir refusal', async () => {
      const lanDenied = new LocalInferenceCompositor({ bindHost: '0.0.0.0', bindPort: 0 });
      await assert.rejects(
        () => lanDenied.start(),
        (err: unknown) => err instanceof LocalCompositorError && err.code === 'NON_LOOPBACK_BIND_FORBIDDEN' && err.status === 403,
      );

      const lanNoTls = new LocalInferenceCompositor({
        bindHost: '0.0.0.0',
        bindPort: 0,
        lanOptIn: true,
        clients: [{ clientId: 'lan-c', token: 'aos_lan_token_1234567890', scopes: ['local:infer'], lanAllowed: true }],
      });
      await assert.rejects(
        () => lanNoTls.start(),
        (err: unknown) => err instanceof LocalCompositorError && err.code === 'LAN_CONFIG_INCOMPLETE' && err.status === 403,
      );

      assert.throws(
        () =>
          new LocalInferenceCompositor({
            stateDir: join(repoRoot, 'tmp-forbidden-state'),
            forbiddenCheckoutDirs: [repoRoot],
          }),
        (err: unknown) => err instanceof LocalCompositorError && err.code === 'COMPOSITOR_STORAGE_UNSAFE_PATH',
      );
    });

    await runCase('5. Pinned per-engine capability matrix rejects unsupported tool calls, structured outputs & fields (422)', async () => {
      // mlx-limited does not support toolCalls or structuredOutput
      const noTools = await fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'mlx-small',
          messages: [{ role: 'user', content: 'run tool' }],
          tools: [{ type: 'function', function: { name: 'read_file' } }],
        }),
      });
      assert.equal(noTools.status, 422);
      assert.equal(((await noTools.json()) as { code: string }).code, 'UNSUPPORTED_ENGINE_CAPABILITY');

      const noStructured = await fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'mlx-small',
          messages: [{ role: 'user', content: 'json' }],
          response_format: { type: 'json_object' },
        }),
      });
      assert.equal(noStructured.status, 422);

      // ollama-a explicitly marks 'logprobs' unsupported
      const unsupportedField = await fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
          'X-Agent-OS-Engine-Id': 'ollama-a',
        },
        body: JSON.stringify({
          model: 'qwen2.5-coder:7b',
          messages: [{ role: 'user', content: 'hi' }],
          logprobs: true,
        }),
      });
      assert.equal(unsupportedField.status, 422);
      assert.equal(((await unsupportedField.json()) as { code: string }).code, 'UNSUPPORTED_ENGINE_CAPABILITY');
    });

    await runCase('6. Multi-engine /v1/responses, SSE streaming, client cancel, timeout (no retry), mid-stream drop (no retry) & drain failover', async () => {
      // /v1/responses succeeds
      const respApi = await fetch(`${bound.url}/v1/responses`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'llama-3.2:3b', input: 'Summarize local status.' }),
      });
      assert.equal(respApi.status, 200);
      assert.equal(((await respApi.json()) as { output_text: string }).output_text, 'response-from-llamacpp-b');

      // Normal SSE streaming succeeds
      const sseOk = await fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
          'X-Agent-OS-Engine-Id': 'ollama-a',
        },
        body: JSON.stringify({ model: 'qwen2.5-coder:7b', stream: true, messages: [{ role: 'user', content: 'stream' }] }),
      });
      assert.equal(sseOk.status, 200);
      const sseText = await sseOk.text();
      assert.ok(sseText.includes('Hello ') && sseText.includes('from ollama-a') && sseText.includes('[DONE]'));

      // Pre-stream HTTP 503 on engineA fails over cleanly to healthy engineB
      engineA.setMode('http-500');
      const preStreamFailover = await fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'qwen2.5-coder:7b', messages: [{ role: 'user', content: 'pre-stream-503' }] }),
      });
      assert.equal(preStreamFailover.status, 200);
      assert.equal(preStreamFailover.headers.get('x-agent-os-engine-id'), 'llamacpp-b');
      assert.ok(compositor.getTelemetrySnapshot().counters.failoversBeforeStream >= 1);
      engineA.setMode('normal');
      await compositor.discoverAllowlistedEngines();

      // Timeout -> 504 with retryPerformed: false (does NOT silently retry on engineB)
      const inferCountBeforeB = engineB.stats.inferRequests.length;
      engineA.setMode('slow-timeout');
      const timeoutResp = await fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'qwen2.5-coder:7b', messages: [{ role: 'user', content: 'slow' }] }),
      });
      assert.equal(timeoutResp.status, 504);
      const timeoutJson = (await timeoutResp.json()) as { code: string; details?: { retryPerformed: boolean } };
      assert.equal(timeoutJson.code, 'UPSTREAM_TIMEOUT');
      assert.equal(timeoutJson.details?.retryPerformed, false);
      assert.equal(engineB.stats.inferRequests.length, inferCountBeforeB, 'Timed-out request must NOT silently retry on engineB');

      // Client cancellation aborts upstream request cleanly
      const abortedBefore = engineA.stats.abortedCount;
      const cancelController = new AbortController();
      const cancelPromise = fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
          'X-Agent-OS-Engine-Id': 'ollama-a',
        },
        body: JSON.stringify({ model: 'qwen2.5-coder:7b', messages: [{ role: 'user', content: 'cancel-me' }] }),
        signal: cancelController.signal,
      }).catch((e) => e);
      await new Promise((r) => setTimeout(r, 80));
      cancelController.abort();
      await cancelPromise;
      await new Promise((r) => setTimeout(r, 80));
      assert.ok(engineA.stats.abortedCount > abortedBefore, 'Client cancellation must propagate abort upstream');

      // Mid-stream crash after first chunk -> emits error event, retryPerformed=false, zero silent retry on engineB!
      engineA.setMode('drop-mid-stream');
      const dropResp = await fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'qwen2.5-coder:7b', stream: true, messages: [{ role: 'user', content: 'drop' }] }),
      });
      assert.equal(dropResp.status, 200);
      const dropText = await dropResp.text();
      assert.ok(dropText.includes('Hello '));
      assert.ok(dropText.includes('UPSTREAM_STREAM_INTERRUPTED'));
      assert.ok(dropText.includes('"retryPerformed":false'));
      assert.equal(engineB.stats.inferRequests.length, inferCountBeforeB, 'Partial stream must NOT silently retry on engineB');

      // Subsequent request routes cleanly to healthy engineB because engineA was marked degraded!
      const failoverResp = await fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'qwen2.5-coder:7b', messages: [{ role: 'user', content: 'after-drop' }] }),
      });
      assert.equal(failoverResp.status, 200);
      assert.equal(failoverResp.headers.get('x-agent-os-engine-id'), 'llamacpp-b');
      const failoverJson = (await failoverResp.json()) as { choices: Array<{ message: { content: string } }> };
      assert.equal(failoverJson.choices[0]?.message.content, 'completion-from-llamacpp-b');

      // Drain remaining engineB -> local_only returns 503 LOCAL_ENGINE_UNAVAILABLE
      compositor.drainEngine('llamacpp-b');
      const outage = await fetch(`${bound.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
          'X-Agent-OS-Project-Policy': 'local_only',
        },
        body: JSON.stringify({ model: 'qwen2.5-coder:7b', messages: [{ role: 'user', content: 'outage' }] }),
      });
      assert.equal(outage.status, 503);
      assert.equal(((await outage.json()) as { code: string }).code, 'LOCAL_ENGINE_UNAVAILABLE');
    });

    await runCase('7. Real CLI (`node bin/agent-os.mjs serve-local`) --probe-only and live multi-engine server', async () => {
      engineA.setMode('normal');
      const probeOut = execFileSync(
        process.execPath,
        [join(repoRoot, 'bin', 'agent-os.mjs'), 'serve-local', '--probe-only', '--json'],
        { encoding: 'utf8', env: { ...process.env }, timeout: 20_000 },
      );
      const probeJson = JSON.parse(probeOut) as { ok: boolean; telemetry: { schemaVersion: string; loopbackOnly: boolean; noUniversalChipClaim: boolean } };
      assert.equal(probeJson.ok, true);
      assert.equal(probeJson.telemetry.schemaVersion, 'local-compositor/v1');
      assert.equal(probeJson.telemetry.loopbackOnly, true);
      assert.equal(probeJson.telemetry.noUniversalChipClaim, true);

      // Spawn real `agent-os serve-local` daemon with enrolled engines via documented env vars
      const cliToken = 'aos_cli_live_operator_token_60_0_1';
      const enrolledPayload = JSON.stringify([
        { id: 'cli-ollama', family: 'ollama', baseUrl: engineA.baseUrl, probePath: '/api/tags', models: ['qwen2.5-coder:7b'] },
        { id: 'cli-llamacpp', family: 'llamacpp', baseUrl: engineB.baseUrl, probePath: '/v1/models', models: ['llama-3.2:3b'] },
      ]);
      const child = spawn(
        process.execPath,
        [join(repoRoot, 'bin', 'agent-os.mjs'), 'serve-local', '--host', '127.0.0.1', '--port', '0', '--json'],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          env: {
            ...process.env,
            AGENT_OS_SERVE_LOCAL_TOKEN: cliToken,
            AGENT_OS_SERVE_LOCAL_TIERED_PAIR: JSON.stringify({
              draftEngineId: 'cli-llamacpp', draftModel: 'llama-3.2:3b',
              targetEngineId: 'cli-ollama', targetModel: 'qwen2.5-coder:7b',
            }),
            AGENT_OS_SERVE_LOCAL_STATE_DIR: join(tmpStateRoot, 'cli-state'),
            AGENT_OS_SERVE_LOCAL_ENROLLED_ENGINES: enrolledPayload,
          },
        },
      );
      try {
        const readyLine = await new Promise<string>((resolveReady, rejectReady) => {
          let buf = '';
          const timer = setTimeout(() => rejectReady(new Error(`CLI serve-local timed out; stdout=${buf}`)), 20_000);
          child.stdout.on('data', (d: Buffer) => {
            buf += d.toString('utf8');
            const nl = buf.indexOf('\n');
            if (nl !== -1) {
              clearTimeout(timer);
              resolveReady(buf.slice(0, nl).trim());
            }
          });
          child.once('exit', (code) => {
            clearTimeout(timer);
            rejectReady(new Error(`CLI serve-local exited early (${code}); stdout=${buf}`));
          });
        });

        const ready = JSON.parse(readyLine) as { ok: boolean; url: string; enrolledCount: number; tokenSource: string };
        assert.equal(ready.ok, true);
        assert.equal(ready.enrolledCount, 2);
        assert.equal(ready.tokenSource, 'operator_env');

        // Real CLI HTTP request against live serve-local process
        const liveModels = await fetch(`${ready.url}/v1/models`, {
          headers: { Authorization: `Bearer ${cliToken}` },
        });
        assert.equal(liveModels.status, 200);
        const liveModelsJson = (await liveModels.json()) as { data: Array<{ id: string }> };
        assert.ok(liveModelsJson.data.some((m) => m.id === 'qwen2.5-coder:7b'));
        assert.ok(liveModelsJson.data.some((m) => m.id === 'llama-3.2:3b'));

        const liveChat = await fetch(`${ready.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${cliToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'qwen2.5-coder:7b', messages: [{ role: 'user', content: 'ping' }] }),
        });
        assert.equal(liveChat.status, 200);
        assert.equal(liveChat.headers.get('x-agent-os-local-route'), 'rollback');
        // The same process must service a Desktop Projects local provider without exposing its token.
        const previous = process.env;
        try {
          process.env = { ...previous, AGENT_OS_SERVE_LOCAL_PORT: new URL(ready.url).port, AGENT_OS_SERVE_LOCAL_TOKEN: cliToken };
          const provider = new LocalOfflineProvider({ id: 'lmstudio-local', label: 'Local', defaultBaseUrl: ready.url + '/v1' });
          await provider.configure({ id: 'lmstudio-local', model: 'qwen2.5-coder:7b' });
          const reply = await provider.complete({ messages: [{ role: 'user', content: 'desktop' }] });
          assert.equal(reply.content, 'completion-from-ollama-a');
          for (const engine of [engineA, engineB]) {
            const last = engine.stats.inferRequests.at(-1)!;
            assert.equal(last.headers.authorization, undefined);
            assert.match(last.body, /desktop/);
          }
        } finally {
          process.env = previous;
        }
        const liveChatJson = (await liveChat.json()) as { choices: Array<{ message: { content: string } }> };
        assert.equal(liveChatJson.choices[0]?.message.content, 'completion-from-ollama-a');
        const readStatus = await fetch(`${ready.url}/telemetry`, { headers: { Authorization: `Bearer ${cliToken}` } });
        const { telemetry } = await readStatus.json() as { telemetry: { engines: Array<{ id: string; lastTurn?: { route: string } }> } };
        const schema = JSON.parse(readFileSync(join(repoRoot, 'docs/phase-60/local-compositor-v1.schema.json'), 'utf8'));
        const validate = new Ajv2020().compile(schema);
        assert.ok(validate(telemetry), JSON.stringify(validate.errors));
        assert.equal(telemetry.engines.find(e => e.id === 'cli-ollama')?.lastTurn?.route, 'rollback');
        assert.ok(!JSON.stringify(telemetry).includes(cliToken));
        const refused = await fetch(`${ready.url}/admin/drain`, {
          method: 'POST', headers: { Authorization: `Bearer ${cliToken}` }, body: JSON.stringify({ engineId: 'cli-ollama' }),
        });
        assert.equal(refused.status, 403);
      } finally {
        killProcessTree(child);
      }
    });
  } finally {
    await compositor.stop();
    await engineA.close();
    await engineB.close();
    await engineMlx.close();
    rmSync(tmpStateRoot, { recursive: true, force: true });
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
