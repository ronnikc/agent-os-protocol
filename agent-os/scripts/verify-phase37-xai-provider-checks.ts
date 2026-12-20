// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 fix wave (C1) — xAI / Grok provider end-to-end checks, run from
 * `verify-phase37-xai-and-feast.ts`.
 *
 * Real code paths only: the API runtime, the local API runtime, the xAI provider, model discovery,
 * `testProviderConnection`, the Panel setup route and the CredentialIsolatingProxy are exercised
 * as shipped. Network is replaced at the injected `fetch` seam: a routing fetch asserts the
 * request goes to `https://api.x.ai/...` and then forwards it to a REAL local HTTP server (SSE
 * streaming, stalled bodies, oversize bodies), so abort/timeout behaviour runs on real sockets.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import {
  XAI_BASE_URL_REFUSED_CODE,
  checkXaiBaseUrl,
  classifyEndpointIp,
  inspectSandboxEnv,
  isXaiProviderId,
  redactSensitiveText,
  resolveModelForTier,
  testProviderConnection,
} from '@agent-os-protocol/protocol-core';
import {
  CredentialIsolatingProxy,
  SANDBOX_PROVIDER_ORIGIN_DENIED_CODE,
  SandboxCredentialError,
  isAllowedProviderProxyOrigin,
} from '@agent-os/local-sandbox';
import {
  OpenAICompatibleProvider,
  XAI_CURATED_FALLBACK_MODELS,
  XaiCompatibleProvider,
  assertNoInlineSecret,
  clearXaiModelDiscoveryCache,
  listXaiModels,
} from '@agent-os/providers';
import { ApiRuntimeAdapter, LocalApiRuntimeAdapter, resolveLocalApiProviderFromEnv } from '@agent-os/adapters';
import { handleSetupRoutes } from './panel-routes/setup-routes.js';

type Check = (name: string, fn: () => void | Promise<void>) => Promise<void>;

const KEY = 'xai-REALKEYabcdefghijklmnopqrstuvwxyz0123456789';
const REPO_ROOT = resolve(import.meta.dirname ?? '.', '../..');

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

/** A real loopback HTTP server whose handler is swapped per check. */
class LocalUpstream {
  private server: Server | null = null;
  port = 0;
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void = (_q, res) => res.end('{}');

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => this.handler(req, res, Buffer.concat(chunks).toString('utf8')));
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', () => r()));
    const addr = this.server.address();
    this.port = addr && typeof addr === 'object' ? addr.port : 0;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections?.();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}

function headersOf(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init?.headers ?? {}).forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

/**
 * Routing fetch: records the logical request (must be https://api.x.ai or an allowed origin) and
 * forwards it to the real local server, preserving method, headers, body and abort signal.
 */
function routingFetch(upstream: LocalUpstream, seen: Seen[], allowedOrigin = 'https://api.x.ai'): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    seen.push({ url, method: init?.method ?? 'GET', headers: headersOf(init), body: typeof init?.body === 'string' ? init.body : '' });
    const u = new URL(url);
    if (u.origin !== allowedOrigin) throw new Error(`test fetch refused unexpected origin ${u.origin}`);
    return fetch(`http://127.0.0.1:${upstream.port}${u.pathname}${u.search}`, init);
  }) as typeof fetch;
}

function sse(res: ServerResponse, events: unknown[], end = true): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write(`data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`);
  if (end) res.end();
}

const failingLookup = async (): Promise<Array<{ address: string }>> => {
  throw new Error('no DNS in tests');
};

export async function runXaiProviderChecks(check: Check): Promise<void> {
  const upstream = new LocalUpstream();
  await upstream.start();
  try {
    await check('xAI: api-runtime sends OpenAI wire to https://api.x.ai/v1/chat/completions with Bearer + function tools', async () => {
      const seen: Seen[] = [];
      let turn = 0;
      upstream.handler = (_req, res) => {
        turn += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        if (turn === 1) {
          res.end(JSON.stringify({
            choices: [{ message: { content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'inspect_board', arguments: '{}' } }] } }],
            usage: { prompt_tokens: 10, completion_tokens: 2 },
          }));
        } else {
          res.end(JSON.stringify({ choices: [{ message: { content: 'board looks fine' } }], usage: { prompt_tokens: 12, completion_tokens: 3 } }));
        }
      };
      let inspected = 0;
      const rt = new ApiRuntimeAdapter({
        provider: { id: 'xai-compatible', model: 'grok-4', baseUrl: 'https://api.x.ai/v1' },
        apiKey: KEY,
        fetchFn: routingFetch(upstream, seen),
        bossTools: {
          delegateTask: async () => 'ok',
          askAgent: async () => 'ok',
          inspectBoard: async () => {
            inspected += 1;
            return 'empty board';
          },
          triageRequest: async () => 'ok',
        },
      });
      assert.equal((await rt.detect()).installed, true);
      const h = await rt.startAgent({ systemPrompt: 'You are Boss.' } as never);
      await rt.sendInput(h, { content: 'status?' } as never);
      const out: string[] = [];
      for await (const ev of rt.readOutput(h)) if (ev.type === 'output' && ev.content) out.push(ev.content);
      assert.ok(seen.length >= 2, 'two provider turns');
      for (const s of seen) {
        assert.equal(s.url, 'https://api.x.ai/v1/chat/completions');
        assert.equal(s.method, 'POST');
        assert.equal(s.headers.authorization, `Bearer ${KEY}`);
        assert.equal(s.headers['x-api-key'], undefined, 'no Anthropic x-api-key header');
        assert.equal(s.headers['anthropic-version'], undefined);
      }
      const body = JSON.parse(seen[0]!.body) as { model: string; messages: Array<{ role: string }>; tools: Array<{ type: string; function: { name: string; parameters: unknown } }> };
      assert.equal(body.model, 'grok-4');
      assert.equal(body.messages[0]!.role, 'system', 'OpenAI wire keeps system as a message');
      assert.ok(body.tools.length > 0 && body.tools.every((t) => t.type === 'function' && typeof t.function.name === 'string'));
      assert.ok(body.tools.some((t) => t.function.name === 'inspect_board'));
      const second = JSON.parse(seen[1]!.body) as { messages: Array<{ role: string; tool_call_id?: string; tool_calls?: unknown[] }> };
      assert.ok(second.messages.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls)));
      assert.ok(second.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'call_1'));
      assert.equal(inspected, 1);
      assert.ok(out.join('').includes('board looks fine'));
    });

    await check('xAI: env resolution (XAI_API_KEY, AGENT_OS_PROVIDER=xai-compatible) drives the local API runtime end to end', async () => {
      const onlyXai = resolveLocalApiProviderFromEnv({ XAI_API_KEY: KEY });
      assert.equal(onlyXai?.provider.id, 'xai-compatible');
      assert.equal(onlyXai?.provider.baseUrl, 'https://api.x.ai/v1');
      assert.equal(onlyXai?.provider.model, 'grok-4');
      assert.equal(onlyXai?.apiKey, KEY);
      const both = resolveLocalApiProviderFromEnv({ XAI_API_KEY: KEY, OPENAI_API_KEY: 'sk-openai-abcdefghijklmnop' });
      assert.equal(both?.provider.id, 'openai-compatible', 'priority order keeps openai before xai');
      const explicit = resolveLocalApiProviderFromEnv({
        XAI_API_KEY: KEY,
        OPENAI_API_KEY: 'sk-openai-abcdefghijklmnop',
        AGENT_OS_PROVIDER: 'xai-compatible',
        XAI_MODEL: 'grok-3-mini',
      });
      assert.equal(explicit?.provider.id, 'xai-compatible');
      assert.equal(explicit?.provider.model, 'grok-3-mini');
      assert.equal(resolveLocalApiProviderFromEnv({ AGENT_OS_PROVIDER: 'xai-compatible' }), undefined, 'no key ⇒ no provider');

      const seen: Seen[] = [];
      upstream.handler = (_req, res) => sse(res, [{ choices: [{ delta: { content: 'hello ' } }] }, { choices: [{ delta: { content: 'grok' } }] }, '[DONE]']);
      const local = new LocalApiRuntimeAdapter({
        env: { XAI_API_KEY: KEY, AGENT_OS_PROVIDER: 'xai-compatible' },
        fetchFn: routingFetch(upstream, seen),
        disableLocalTools: true,
      });
      const h = await local.startAgent({} as never);
      await local.sendInput(h, { content: 'hi' } as never);
      const out: string[] = [];
      for await (const ev of local.readOutput(h)) if (ev.type === 'output' && ev.content) out.push(ev.content);
      await local.stopAgent(h);
      assert.equal(out.join(''), 'hello grok');
      assert.equal(seen[0]?.url, 'https://api.x.ai/v1/chat/completions');
      assert.equal(seen[0]?.headers.authorization, `Bearer ${KEY}`);
      assert.equal(JSON.parse(seen[0]!.body).stream, true);
    });

    await check('xAI: tier resolution and lobby alias matching use exact id / prefix (no maxai- false match)', () => {
      assert.equal(resolveModelForTier('deep', 'xai-compatible'), 'grok-4');
      assert.equal(resolveModelForTier('fast', 'grok'), 'grok-3-mini');
      assert.equal(resolveModelForTier('balanced', 'grok-gateway'), 'grok-3');
      assert.notEqual(resolveModelForTier('fast', 'maxai-gateway'), 'grok-3-mini');
      assert.notEqual(resolveModelForTier('fast', 'my-grokker'), 'grok-3-mini');
      for (const id of ['xai', 'grok', 'XAI', 'xai-compatible', 'grok-4']) assert.equal(isXaiProviderId(id), true, id);
      for (const id of ['maxai', 'maxai-compatible', 'openai', 'anthropic', 'groke', '']) assert.equal(isXaiProviderId(id), false, id);
    });

    await check('xAI: base URL guard refuses http, userinfo, metadata/private/loopback IPs and custom hosts without opt-in', async () => {
      const opt = { XAI_ALLOW_CUSTOM_BASE_URL: '1' };
      const refusals: Array<[string, Record<string, string>]> = [
        ['http://api.x.ai/v1', {}],
        ['https://api.x.ai:8443/v1', opt],
        ['https://user:pw@api.x.ai/v1', {}],
        ['https://api.x.ai/v1?key=1', {}],
        ['https://gateway.example.com/v1', {}],
        ['http://169.254.169.254/latest', opt],
        ['https://169.254.169.254/latest', opt],
        ['https://10.0.0.5/v1', opt],
        ['https://192.168.1.10/v1', opt],
        ['https://127.0.0.1:8888', opt],
        ['https://2130706433/v1', opt],
        ['https://[::1]/v1', opt],
        ['https://[::ffff:127.0.0.1]/v1', opt],
        ['https://[fe80::1]/v1', opt],
        ['https://localhost/v1', opt],
        ['https://metadata.google.internal/v1', opt],
        ['https://gateway.local/v1', opt],
      ];
      for (const [url, env] of refusals) {
        const r = checkXaiBaseUrl(url, env);
        assert.equal(r.ok, false, url);
        if (!r.ok) {
          assert.equal(r.code, XAI_BASE_URL_REFUSED_CODE);
          assert.equal(r.reason.includes('pw'), false);
        }
      }
      assert.equal(classifyEndpointIp('100.64.1.1'), 'cgnat');
      assert.deepEqual(checkXaiBaseUrl('', {}), { ok: true, baseUrl: 'https://api.x.ai/v1', official: true, host: 'api.x.ai' });
      assert.equal((checkXaiBaseUrl('https://api.x.ai:443/v1/', {}) as { baseUrl: string }).baseUrl, 'https://api.x.ai/v1');
      assert.equal(checkXaiBaseUrl('https://gateway.example.com/v1', opt).ok, true);

      // Provider: refused base URLs never reach fetch; validateConfig + complete + stream fail closed.
      for (const [url, env] of refusals) {
        let calls = 0;
        const p = new XaiCompatibleProvider({ apiKey: KEY, env, lookup: failingLookup, fetchFn: (async () => { calls += 1; return new Response('{}'); }) as typeof fetch });
        await p.configure({ id: 'xai-compatible', model: 'grok-4', baseUrl: url });
        const v = await p.validateConfig({ id: 'xai-compatible', model: 'grok-4', baseUrl: url });
        assert.equal(v.ok, false, url);
        assert.match(String(v.message), /XAI_BASE_URL_REFUSED/);
        await assert.rejects(p.complete({ messages: [{ role: 'user', content: 'x' }] }), (e: Error) => /XAI_BASE_URL_REFUSED/.test(e.message) && !e.message.includes(KEY));
        const evts = [];
        for await (const e of p.stream({ messages: [{ role: 'user', content: 'x' }] })) evts.push(e);
        assert.equal(evts[0]?.type, 'error');
        assert.match(String(evts[0]?.content), /^xai-compatible: XAI_BASE_URL_REFUSED/);
        assert.equal(calls, 0, `no request for ${url}`);
      }

      // Opted-in custom gateway whose DNS answer is private ⇒ refused at request time (no fetch).
      let calls = 0;
      const rebinding = new XaiCompatibleProvider({
        apiKey: KEY,
        env: opt,
        lookup: async () => [{ address: '10.1.2.3' }],
        fetchFn: (async () => { calls += 1; return new Response('{}'); }) as typeof fetch,
      });
      await rebinding.configure({ id: 'xai-compatible', model: 'grok-4', baseUrl: 'https://gateway.example.com/v1' });
      await assert.rejects(rebinding.complete({ messages: [{ role: 'user', content: 'x' }] }), /non-public/);
      assert.equal(calls, 0);

      // Opted-in public gateway is used verbatim.
      const seen: Seen[] = [];
      upstream.handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'via gateway' } }] }));
      };
      const gw = new XaiCompatibleProvider({
        apiKey: KEY,
        env: opt,
        lookup: async () => [{ address: '93.184.216.34' }],
        fetchFn: routingFetch(upstream, seen, 'https://gateway.example.com'),
      });
      await gw.configure({ id: 'xai-compatible', model: 'grok-4', baseUrl: 'https://gateway.example.com/v1' });
      assert.equal((await gw.complete({ messages: [{ role: 'user', content: 'x' }] })).content, 'via gateway');
      assert.equal(seen[0]?.url, 'https://gateway.example.com/v1/chat/completions');
    });

    await check('xAI: upstream errors are prefixed xai-compatible: and never echo the key (openai prefix unchanged)', async () => {
      upstream.handler = (_req, res) => {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `invalid key ${KEY}` }));
      };
      const seen: Seen[] = [];
      const p = new XaiCompatibleProvider({ apiKey: KEY, fetchFn: routingFetch(upstream, seen) });
      await p.configure({ id: 'xai-compatible', model: 'grok-4' });
      await assert.rejects(p.complete({ messages: [{ role: 'user', content: 'x' }] }), (e: Error) => e.message.startsWith('xai-compatible: 401') && !e.message.includes(KEY));
      const evts = [];
      for await (const e of p.stream({ messages: [{ role: 'user', content: 'x' }] })) evts.push(e);
      assert.equal(evts[0]?.type, 'error');
      assert.ok(String(evts[0]?.content).startsWith('xai-compatible: 401'));
      assert.equal(String(evts[0]?.content).includes(KEY), false);

      const o = new OpenAICompatibleProvider({
        apiKey: 'sk-openai-abcdefghijklmnop',
        fetchFn: (async () => new Response('boom', { status: 500 })) as typeof fetch,
      });
      await o.configure({ id: 'openai-compatible', model: 'gpt-4o' });
      await assert.rejects(o.complete({ messages: [{ role: 'user', content: 'x' }] }), /^Error: openai-compatible: 500 boom$/);
    });

    await check('xAI: streamed delta.tool_calls are accumulated by index and emitted as tool_call events (real SSE server)', async () => {
      upstream.handler = (_req, res) =>
        sse(res, [
          { choices: [{ delta: { content: 'Let me check. ' } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'list_files', arguments: '{"pa' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: 'th":"src"}' } }] } }] },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]);
      for (const Ctor of [XaiCompatibleProvider, OpenAICompatibleProvider]) {
        const seen: Seen[] = [];
        const origin = Ctor === XaiCompatibleProvider ? 'https://api.x.ai' : 'https://api.openai.com';
        const p = new Ctor({ apiKey: Ctor === XaiCompatibleProvider ? KEY : 'sk-openai-abcdefghijklmnop', fetchFn: routingFetch(upstream, seen, origin) });
        await p.configure({ id: p.id, model: 'm' });
        const evts = [];
        for await (const e of p.stream({ messages: [{ role: 'user', content: 'x' }] })) evts.push(e);
        assert.deepEqual(evts, [
          { type: 'text', content: 'Let me check. ' },
          { type: 'tool_call', toolCall: { id: 'call_a', name: 'read_file', arguments: { path: 'README.md' } } },
          { type: 'tool_call', toolCall: { id: 'call_b', name: 'list_files', arguments: { path: 'src' } } },
          { type: 'done' },
        ], p.id);
      }
    });

    await check('xAI: stream() honours request.signal — aborting a stalled real SSE stream ends promptly with an abort error', async () => {
      upstream.handler = (_req, res) => sse(res, [{ choices: [{ delta: { content: 'partial ' } }] }], false); // never ends
      const seen: Seen[] = [];
      const p = new XaiCompatibleProvider({ apiKey: KEY, fetchFn: routingFetch(upstream, seen) });
      await p.configure({ id: 'xai-compatible', model: 'grok-4' });
      const ac = new AbortController();
      const started = Date.now();
      const evts = [];
      for await (const e of p.stream({ messages: [{ role: 'user', content: 'x' }], signal: ac.signal })) {
        evts.push(e);
        if (e.type === 'text') setTimeout(() => ac.abort(), 20);
      }
      assert.ok(Date.now() - started < 3_000, 'abort ends the stream promptly');
      assert.deepEqual(evts, [{ type: 'text', content: 'partial ' }, { type: 'error', content: 'xai-compatible: aborted' }]);

      const pre = new AbortController();
      pre.abort();
      const before = seen.length;
      const evts2 = [];
      for await (const e of p.stream({ messages: [{ role: 'user', content: 'x' }], signal: pre.signal })) evts2.push(e);
      assert.deepEqual(evts2, [{ type: 'error', content: 'xai-compatible: aborted' }]);
      assert.equal(seen.length, before, 'pre-aborted stream sends no request');
    });

    await check('xAI discovery: live result, cache (key-hash keyed, TTL), timeout on stalled body, size & entry caps, schema, fallback codes', async () => {
      clearXaiModelDiscoveryCache();
      let hits = 0;
      let mode: 'ok' | 'stall' | 'big' | 'bigNoLength' | 'many' | 'schema' | 'http' = 'ok';
      upstream.handler = (req, res) => {
        hits += 1;
        assert.equal(req.headers.authorization?.startsWith('Bearer xai-'), true);
        if (mode === 'ok') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'grok-4' }, { id: 'grok-4-fast' }, { id: 'bad id with spaces' }, { id: 42 }, { id: 'grok-4' }] }));
        } else if (mode === 'stall') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.write('{"data":['); // never ends
        } else if (mode === 'big') {
          const payload = JSON.stringify({ data: [{ id: 'x'.repeat(10) }], pad: 'p'.repeat(2 * 1024 * 1024) });
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) });
          res.end(payload);
        } else if (mode === 'bigNoLength') {
          res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
          for (let i = 0; i < 40; i += 1) res.write('p'.repeat(64 * 1024));
          res.end();
        } else if (mode === 'many') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: Array.from({ length: 600 }, (_, i) => ({ id: `grok-m${i}` })) }));
        } else if (mode === 'schema') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ models: ['grok-4'] }));
        } else {
          res.writeHead(500);
          res.end(`upstream failure for ${KEY}`);
        }
      };
      const seen: Seen[] = [];
      const fetchFn = routingFetch(upstream, seen);
      let clock = 1_000_000;
      const now = () => clock;

      const live = await listXaiModels({ apiKey: KEY, fetchFn, env: {}, now });
      assert.equal(live.source, 'live');
      assert.deepEqual(live.models, ['grok-4', 'grok-4-fast'], 'schema-validated, deduplicated');
      assert.equal(seen[0]?.url, 'https://api.x.ai/v1/models');
      const cached = await listXaiModels({ apiKey: KEY, fetchFn, env: {}, now });
      assert.equal(cached.cached, true);
      assert.equal(hits, 1, 'second call served from cache');
      await listXaiModels({ apiKey: `${KEY}X`, fetchFn, env: {}, now });
      assert.equal(hits, 2, 'different key ⇒ different cache entry');
      clock += 11 * 60 * 1000;
      await listXaiModels({ apiKey: KEY, fetchFn, env: {}, now });
      assert.equal(hits, 3, 'TTL expiry refetches');

      const run = async (m: typeof mode, extra: Record<string, unknown> = {}) => {
        mode = m;
        return listXaiModels({ apiKey: KEY, fetchFn, env: {}, now, bypassCache: true, ...extra });
      };
      const t0 = Date.now();
      const stalled = await run('stall', { timeoutMs: 150 });
      assert.ok(Date.now() - t0 < 3_000);
      assert.equal(stalled.source, 'fallback');
      assert.equal(stalled.code, 'XAI_DISCOVERY_TIMEOUT');
      assert.deepEqual(stalled.models, [...XAI_CURATED_FALLBACK_MODELS]);

      const big = await run('big');
      assert.equal(big.code, 'XAI_DISCOVERY_TOO_LARGE');
      const bigStream = await run('bigNoLength');
      assert.equal(bigStream.code, 'XAI_DISCOVERY_TOO_LARGE');
      const many = await run('many');
      assert.equal(many.source, 'live');
      assert.equal(many.models.length, 500);
      assert.equal(many.code, 'XAI_DISCOVERY_TRUNCATED');
      const schema = await run('schema');
      assert.equal(schema.code, 'XAI_DISCOVERY_SCHEMA_INVALID');
      const http = await run('http');
      assert.equal(http.code, 'XAI_DISCOVERY_HTTP_ERROR');
      for (const r of [stalled, big, bigStream, schema, http]) assert.equal(String(r.warning).includes(KEY), false);

      const netErr = await listXaiModels({
        apiKey: KEY,
        env: {},
        bypassCache: true,
        fetchFn: (async () => { throw new Error(`connect failed with ${KEY}`); }) as typeof fetch,
      });
      assert.equal(netErr.code, 'XAI_DISCOVERY_NETWORK_ERROR');
      assert.equal(String(netErr.warning).includes(KEY), false);

      const noKey = await listXaiModels({ env: {} });
      assert.equal(noKey.code, 'XAI_KEY_MISSING');

      let refusedCalls = 0;
      const refusedFetch = (async () => { refusedCalls += 1; return new Response('{}'); }) as typeof fetch;
      for (const baseUrl of ['http://169.254.169.254/latest', 'https://evil.example.com/v1', 'https://user:pw@api.x.ai/v1']) {
        const r = await listXaiModels({ apiKey: KEY, baseUrl, env: {}, fetchFn: refusedFetch });
        assert.equal(r.source, 'fallback');
        assert.equal(r.code, XAI_BASE_URL_REFUSED_CODE);
      }
      const envBase = await listXaiModels({ apiKey: KEY, env: { XAI_BASE_URL: 'http://127.0.0.1:8888' }, fetchFn: refusedFetch });
      assert.equal(envBase.code, XAI_BASE_URL_REFUSED_CODE);
      assert.equal(refusedCalls, 0, 'refused base URLs never receive the key');
      clearXaiModelDiscoveryCache();
    });

    await check('xAI: testProviderConnection defaults to https://api.x.ai/v1 and never sends a key to loopback/unknown endpoints', async () => {
      const urls: string[] = [];
      const recFetch = (async (u: string | URL, init?: RequestInit) => {
        urls.push(String(u));
        const auth = headersOf(init).authorization;
        assert.equal(auth, `Bearer ${KEY}`);
        if (String(u).endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'grok-4' }] }), { status: 200 });
        return new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: 'ping_tool' } }] } }] }), { status: 200 });
      }) as typeof fetch;
      const ok = await testProviderConnection({ providerId: 'xai-compatible', apiKey: KEY, fetchFn: recFetch, env: {} });
      assert.equal(ok.ok, true);
      assert.equal(ok.baseUrl, 'https://api.x.ai/v1');
      assert.deepEqual(urls, ['https://api.x.ai/v1/models', 'https://api.x.ai/v1/chat/completions']);
      assert.equal(ok.toolCallingSupported, true);

      let calls = 0;
      const never = (async () => { calls += 1; return new Response('{}'); }) as typeof fetch;
      for (const params of [
        { providerId: 'xai-compatible', baseUrl: 'http://127.0.0.1:8888' },
        { providerId: 'grok', baseUrl: 'https://127.0.0.1:8888' },
        { providerId: 'xai-compatible', baseUrl: 'https://gateway.example.com/v1' },
        { providerId: 'xai-compatible', baseUrl: 'https://169.254.169.254/v1' },
        { providerId: 'some-unknown-provider' },
        { providerId: 'openai-compatible', baseUrl: 'https://169.254.169.254/v1' },
      ]) {
        const r = await testProviderConnection({ ...params, apiKey: KEY, fetchFn: never, env: {} });
        assert.equal(r.ok, false, JSON.stringify(params));
        assert.equal(String(r.error).includes(KEY), false);
      }
      assert.equal(calls, 0, 'no request sent for refused destinations');
    });

    await check('xAI: Panel POST /api/providers/test-connection falls back to XAI_API_KEY from env', async () => {
      const prev = process.env.XAI_API_KEY;
      process.env.XAI_API_KEY = KEY;
      try {
        let auth = '';
        let lastPayload: { ok?: boolean; baseUrl?: string } = {};
        const fetchFn = (async (u: string | URL, init?: RequestInit) => {
          assert.ok(String(u).startsWith('https://api.x.ai/v1/'));
          auth = headersOf(init).authorization ?? '';
          return String(u).endsWith('/models')
            ? new Response(JSON.stringify({ data: [{ id: 'grok-4' }] }), { status: 200 })
            : new Response(JSON.stringify({ choices: [{ message: { content: 'hi' } }] }), { status: 200 });
        }) as typeof fetch;
        const handled = await handleSetupRoutes(
          {
            req: {} as never,
            res: {} as never,
            url: new URL('http://127.0.0.1:4800/api/providers/test-connection'),
            path: '/api/providers/test-connection',
            method: 'POST',
            parseBody: async () => ({ providerId: 'xai-compatible' }),
            sendJson: (_res: unknown, payload: unknown) => {
              lastPayload = payload as typeof lastPayload;
            },
            isAllowedLocalMutation: () => true,
            matchRoute: () => null,
            broadcastWs: () => {},
          } as never,
          { fetchFn } as never,
        );
        assert.equal(handled, true);
        assert.equal(auth, `Bearer ${KEY}`);
        assert.equal(lastPayload.ok, true);
        assert.equal(lastPayload.baseUrl, 'https://api.x.ai/v1');
        assert.equal(JSON.stringify(lastPayload).includes(KEY), false, 'key never echoed');
      } finally {
        if (prev === undefined) delete process.env.XAI_API_KEY;
        else process.env.XAI_API_KEY = prev;
      }
    });

    await check('xAI: CredentialIsolatingProxy refuses to bind an xAI key to any origin but https://api.x.ai (real enforcement point)', async () => {
      let upstreamAuth = '';
      let upstreamUrl = '';
      const proxy = new CredentialIsolatingProxy({
        fetchImpl: (async (u: string | URL, init?: RequestInit) => {
          upstreamUrl = String(u);
          upstreamAuth = headersOf(init).authorization ?? '';
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as typeof fetch,
        additionalProviderOrigins: { xai: ['https://xai-gateway.corp.example'] },
      });
      await proxy.start();
      try {
        const base = { principalId: 'p', agentId: 'a', target: 'grok', allowedHosts: ['api.x.ai'], allowedActions: ['llm.chat'] };
        const denied = (fn: () => unknown) =>
          assert.throws(fn, (e: unknown) => e instanceof SandboxCredentialError && e.code === SANDBOX_PROVIDER_ORIGIN_DENIED_CODE && !e.message.includes(KEY));
        denied(() => proxy.issueSessionToken({ ...base, injectedHeadersByHost: { 'api.openai.com': { Authorization: `Bearer ${KEY}` } } }));
        denied(() => proxy.issueSessionToken({ ...base, injectedHeadersByHost: { 'https://api.x.ai:8443': { Authorization: `Bearer ${KEY}` } } }));
        denied(() => proxy.issueSessionToken({ ...base, injectedHeadersByHost: { 'api.x.ai.evil.com': { Authorization: `Bearer ${KEY}` } } }));
        denied(() => proxy.issueSessionToken({ ...base, injectedHeadersByHost: { [`http://127.0.0.1:${upstream.port}`]: { Authorization: `Bearer ${KEY}` } } }));
        denied(() => proxy.issueSessionToken({ ...base, provider: 'xai-compatible', injectedHeadersByHost: { 'api.example.com': { Authorization: 'Bearer opaque-token-0123456789abcdef' } } }));
        denied(() => proxy.issueSessionToken({ ...base, injectedHeadersByHost: { 'api.x.ai': { 'x-goog-api-key': 'AIzaSyA-abcdefghijklmnopqrstuvwxyz012' } } }));
        const audit = proxy.getAuditLog();
        assert.ok(audit.some((e) => e.code === SANDBOX_PROVIDER_ORIGIN_DENIED_CODE), 'refusal audited');
        assert.equal(JSON.stringify(audit).includes(KEY), false, 'audit never holds the key');

        // Operator-approved gateway origin is accepted.
        proxy.issueSessionToken({ ...base, injectedHeadersByHost: { 'xai-gateway.corp.example': { Authorization: `Bearer ${KEY}` } } });

        const issued = proxy.issueSessionToken({ ...base, provider: 'grok', injectedHeadersByHost: { 'api.x.ai': { Authorization: `Bearer ${KEY}` } } });
        const res = await fetch(`${issued.proxyUrl}/proxy/forward`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-sandbox-token': issued.token },
          body: JSON.stringify({ url: 'https://api.x.ai/v1/chat/completions', action: 'llm.chat', target: 'grok', method: 'POST', body: { model: 'grok-4' } }),
        });
        assert.equal(res.status, 200);
        assert.equal(upstreamUrl, 'https://api.x.ai/v1/chat/completions');
        assert.equal(upstreamAuth, `Bearer ${KEY}`, 'key injected host-side for the exact api.x.ai origin');
        assert.equal((await res.text()).includes(KEY), false);

        assert.equal(isAllowedProviderProxyOrigin('https://api.x.ai', 'xai'), true);
        assert.equal(isAllowedProviderProxyOrigin('https://api.openai.com', 'xai'), false);
        assert.equal(isAllowedProviderProxyOrigin('https://api.x.ai', 'openai'), false);
      } finally {
        await proxy.stop();
      }
    });

    await check('xAI detectors agree across guardrails / sandbox env / byok on 16–19 char bodies, _xai- prefix and gateway paths', () => {
      const vectors = JSON.parse(
        readFileSync(join(REPO_ROOT, 'packages/local-sandbox/fixtures/sandbox-secret-env-vectors.json'), 'utf8'),
      ) as { vectors: Array<{ name: string; value: string; sensitive: boolean }> };
      const xaiValueVectors = vectors.vectors.filter((v) => v.value.includes('xai-') && !/^XAI_/i.test(v.name));
      assert.ok(xaiValueVectors.length >= 7, 'shared xAI value vectors present');
      for (const v of xaiValueVectors) {
        assert.equal(inspectSandboxEnv({ [v.name]: v.value }).clean, !v.sensitive, `sandbox ${v.name}`);
        const redacted = redactSensitiveText(v.value).text;
        assert.equal(redacted.includes('[REDACTED:xai_api_key]'), v.sensitive, `guardrails ${v.name}`);
        const inline = () => assertNoInlineSecret({ id: 'xai-compatible', model: 'grok-4', baseUrl: `https://api.x.ai${v.value.startsWith('/') ? v.value : `/${v.value}`}` });
        if (v.sensitive) assert.throws(inline, `byok ${v.name}`);
        else assert.doesNotThrow(inline, `byok ${v.name}`);
      }
      const redacted = redactSensitiveText(`token=FOO_${KEY}-tail`).text;
      assert.equal(redacted.includes('REALKEY'), false, 'whole token consumed by redaction');
    });

    await check('xAI: doctor reports XAI_API_KEY readiness (presence only, never the value)', () => {
      const out = execFileSync(process.execPath, [join(REPO_ROOT, 'bin/agent-os.mjs'), 'doctor', '--json', '--no-local-probe'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, XAI_API_KEY: KEY },
      });
      assert.equal(out.includes(KEY), false);
      const parsed = JSON.parse(out) as { providersEnvPresent?: Record<string, boolean>; localLlmAndByok?: { providersEnvPresent?: Record<string, boolean> } };
      const present = parsed.providersEnvPresent ?? parsed.localLlmAndByok?.providersEnvPresent ?? {};
      assert.equal(present.XAI_API_KEY, true);
    });
  } finally {
    await upstream.stop();
  }
}
