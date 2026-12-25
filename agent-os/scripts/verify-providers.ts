#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * verify-providers — runnable functional verification for the model-provider (API fuel) layer.
 *
 * Like verify-adapters, this proves the contract with **no network and no real key**, by
 * injecting a fake `fetch` that returns canned `Response` objects:
 *
 *   1. registry surfaces both providers; validateAll() degrades unconfigured/keyless ones;
 *   2. BYOK is airtight — the key is read from the env by name, reaches the provider API in the
 *      auth header, but never appears in a redacted (lobby-bound) config; assertNoInlineSecret
 *      catches misuse;
 *   3. OpenAI-compatible complete()/stream() POST the right URL/headers/body and parse the
 *      Chat Completions response + SSE deltas;
 *   4. Anthropic-compatible complete()/stream() hoist system turns, POST the Messages API with
 *      x-api-key + anthropic-version, and parse content blocks + SSE text_delta.
 *
 * Exits non-zero on the first failed assertion so it can gate a commit / CI.
 */

import assert from 'node:assert/strict';
import { resolveModelForTier, type ProviderConfig } from '@agent-os-protocol/protocol-core';
import {
  providerRegistry,
  OpenAICompatibleProvider,
  AnthropicCompatibleProvider,
  GeminiCompatibleProvider,
  resolveApiKey,
  hasApiKey,
  redactProviderConfig,
  assertNoInlineSecret,
  loadProviderConfigsFromEnv,
  MissingApiKeyError,
  XaiCompatibleProvider,
} from '@agent-os/providers';

// ── Tiny test runner ──
let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`  ✗ ${name}\n    ${(err as Error).message.split('\n').join('\n    ')}`);
  }
}

interface Recorded {
  url: string;
  init: { method?: string; headers?: Record<string, string>; body?: string };
}

/** A fake fetch that records the request and returns a canned Response. */
function recordingFetch(response: () => Response): { fetchFn: typeof fetch; last: () => Recorded } {
  let last: Recorded | undefined;
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    last = { url: String(url), init: (init ?? {}) as Recorded['init'] };
    return response();
  }) as unknown as typeof fetch;
  return { fetchFn, last: () => last as Recorded };
}

const json = (obj: unknown, status = 200): Response =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const sse = (text: string): Response =>
  new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });

async function main(): Promise<void> {
  console.log('verify-providers — model provider (API fuel) layer\n');

  // 1 ── Registry ──────────────────────────────────────────────────────────────
  await check('registry registers cloud BYOK + local offline providers', () => {
    const ids = providerRegistry.list().map((p) => p.id).sort();
    assert.deepEqual(ids, ['anthropic-compatible', 'gemini-compatible', 'lmstudio-local', 'meta-muse-compatible', 'ollama-local', 'openai-compatible', 'unsloth-local', 'xai-compatible']);
  });

  await check('validateAll degrades unconfigured / keyless providers (no throw)', async () => {
    const v = await providerRegistry.validateAll({});
    assert.equal(v['openai-compatible'].ok, false);
    assert.equal(v['openai-compatible'].message, 'not configured');
    // configured but no key present locally → ok:false with a BYOK message, still no throw
    const cfgs = loadProviderConfigsFromEnv({});
    const v2 = await providerRegistry.validateAll(cfgs);
    assert.equal(v2['anthropic-compatible'].ok, false);
    assert.match(v2['anthropic-compatible'].message ?? '', /BYOK key env/);
  });

  // 2 ── BYOK invariants ───────────────────────────────────────────────────────
  await check('resolveApiKey reads the key from env by name; throws when absent', () => {
    assert.equal(resolveApiKey({ apiKeyEnv: 'X_KEY' }, { X_KEY: 'secret-123' }), 'secret-123');
    assert.equal(hasApiKey({ apiKeyEnv: 'X_KEY' }, { X_KEY: 'secret-123' }), true);
    assert.equal(hasApiKey({ apiKeyEnv: 'X_KEY' }, {}), false);
    assert.throws(() => resolveApiKey({ apiKeyEnv: 'X_KEY' }, {}), MissingApiKeyError);
  });

  await check('redactProviderConfig carries only the env-var name, never a value', () => {
    const cfg: ProviderConfig = { id: 'openai-compatible', model: 'gpt-x', apiKeyEnv: 'OPENAI_API_KEY', baseUrl: 'https://api.openai.com/v1' };
    const red = redactProviderConfig(cfg);
    assert.deepEqual(red, cfg); // structural fields only — no secret field exists by type
    assert.ok(!JSON.stringify(red).includes('sk-'));
  });

  await check('assertNoInlineSecret catches a secret smuggled into a config', () => {
    assert.doesNotThrow(() => assertNoInlineSecret({ id: 'openai-compatible', model: 'gpt-x', apiKeyEnv: 'OPENAI_API_KEY' }));
    assert.throws(() => assertNoInlineSecret({ id: 'openai-compatible', model: 'gpt-x', baseUrl: 'https://x/sk-ABCDEFGHIJKLMNOPQRSTUV' } as ProviderConfig), /BYOK violation/);
  });

  // 3 ── OpenAI-compatible ──────────────────────────────────────────────────────
  const openaiCfg: ProviderConfig = { id: 'openai-compatible', model: 'gpt-4o-mini', apiKeyEnv: 'OPENAI_API_KEY', baseUrl: 'https://api.openai.com/v1' };
  process.env.OPENAI_API_KEY = 'sk-test-openai-LOCAL';

  await check('openai validateConfig ok when model + baseUrl + key present', async () => {
    const v = await new OpenAICompatibleProvider().validateConfig(openaiCfg);
    assert.equal(v.ok, true);
    assert.equal(v.capabilities?.toolUse, true);
  });

  await check('openai complete() POSTs chat/completions with Bearer auth and parses the reply', async () => {
    const rec = recordingFetch(() => json({ choices: [{ message: { content: 'hi there' } }], usage: { prompt_tokens: 7, completion_tokens: 2 } }));
    const p = new OpenAICompatibleProvider({ fetchFn: rec.fetchFn });
    await p.configure(openaiCfg);
    const out = await p.complete({ messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(out.content, 'hi there');
    assert.equal(out.usage?.inputTokens, 7);
    const req = rec.last();
    assert.equal(req.url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(req.init.headers?.authorization, 'Bearer sk-test-openai-LOCAL');
    const body = JSON.parse(req.init.body!);
    assert.equal(body.model, 'gpt-4o-mini');
    assert.equal(body.stream, false);
    assert.deepEqual(body.messages, [{ role: 'user', content: 'hi' }]);
  });

  await check('openai stream() parses SSE deltas then done', async () => {
    const rec = recordingFetch(() =>
      sse('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: [DONE]\n\n'),
    );
    const p = new OpenAICompatibleProvider({ fetchFn: rec.fetchFn });
    await p.configure(openaiCfg);
    const evts = [];
    for await (const e of p.stream({ messages: [{ role: 'user', content: 'hi' }], stream: true })) evts.push(e);
    assert.deepEqual(evts.map((e) => e.type), ['text', 'text', 'done']);
    assert.equal(evts.filter((e) => e.type === 'text').map((e) => e.content).join(''), 'Hello');
    assert.equal(JSON.parse(rec.last().init.body!).stream, true);
  });

  // 4 ── Anthropic-compatible ───────────────────────────────────────────────────
  const anthCfg: ProviderConfig = { id: 'anthropic-compatible', model: 'claude-sonnet-4-6', apiKeyEnv: 'ANTHROPIC_API_KEY', baseUrl: 'https://api.anthropic.com' };
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-LOCAL';

  await check('anthropic complete() POSTs /v1/messages, hoists system, sets headers, parses content', async () => {
    const rec = recordingFetch(() => json({ content: [{ type: 'text', text: 'answer' }], usage: { input_tokens: 9, output_tokens: 3 } }));
    const p = new AnthropicCompatibleProvider({ fetchFn: rec.fetchFn });
    await p.configure(anthCfg);
    const out = await p.complete({ messages: [{ role: 'system', content: 'be terse' }, { role: 'user', content: 'q' }] });
    assert.equal(out.content, 'answer');
    assert.equal(out.usage?.outputTokens, 3);
    const req = rec.last();
    assert.equal(req.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(req.init.headers?.['x-api-key'], 'sk-ant-test-LOCAL');
    assert.equal(req.init.headers?.['anthropic-version'], '2023-06-01');
    const body = JSON.parse(req.init.body!);
    assert.equal(body.system, 'be terse'); // system hoisted out of messages
    assert.deepEqual(body.messages, [{ role: 'user', content: 'q' }]);
    assert.ok(typeof body.max_tokens === 'number');
  });

  await check('anthropic stream() parses content_block_delta then message_stop', async () => {
    const rec = recordingFetch(() =>
      sse(
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"par"}}\n\n' +
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"tial"}}\n\n' +
          'data: {"type":"message_stop"}\n\n',
      ),
    );
    const p = new AnthropicCompatibleProvider({ fetchFn: rec.fetchFn });
    await p.configure(anthCfg);
    const evts = [];
    for await (const e of p.stream({ messages: [{ role: 'user', content: 'hi' }], stream: true })) evts.push(e);
    assert.deepEqual(evts.map((e) => e.type), ['text', 'text', 'done']);
    assert.equal(evts.filter((e) => e.type === 'text').map((e) => e.content).join(''), 'partial');
  });

  // 4b ── Gemini-compatible (native generateContent + SSE) ─────────────────────
  const geminiCfg: ProviderConfig = {
    id: 'gemini-compatible',
    model: 'gemini-2.5-flash',
    apiKeyEnv: 'GEMINI_API_KEY',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  };
  process.env.GEMINI_API_KEY = 'AIzaSy-test-gemini-LOCAL';

  await check('gemini complete() POSTs generateContent with x-goog-api-key header, systemInstruction, tools & usage', async () => {
    const rec = recordingFetch(() => json({
      candidates: [{
        content: {
          parts: [
            { text: 'checking repo' },
            { functionCall: { name: 'read_file', args: { path: 'README.md' } } },
          ],
        },
      }],
      usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 11 },
    }));
    const p = new GeminiCompatibleProvider({ fetchFn: rec.fetchFn });
    await p.configure(geminiCfg);
    const out = await p.complete({
      messages: [
        { role: 'system', content: 'be concise' },
        { role: 'user', content: 'inspect README' },
      ],
      tools: [{ name: 'read_file', description: 'Read file', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
      jsonMode: true,
    });
    assert.equal(out.content, 'checking repo');
    assert.equal(out.usage?.inputTokens, 25);
    assert.equal(out.usage?.outputTokens, 11);
    assert.equal(out.toolCalls?.length, 1);
    assert.equal(out.toolCalls?.[0].name, 'read_file');
    assert.deepEqual(out.toolCalls?.[0].arguments, { path: 'README.md' });
    const req = rec.last();
    assert.equal(req.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    assert.ok(!req.url.includes('AIzaSy'), 'API key must never appear in URL query params');
    assert.equal(req.init.headers?.['x-goog-api-key'], 'AIzaSy-test-gemini-LOCAL');
    const body = JSON.parse(req.init.body!);
    assert.deepEqual(body.systemInstruction, { parts: [{ text: 'be concise' }] });
    assert.equal(body.generationConfig?.responseMimeType, 'application/json');
    assert.equal(body.tools?.[0]?.functionDeclarations?.[0]?.name, 'read_file');
  });

  await check('gemini stream() parses streamGenerateContent SSE text chunks', async () => {
    const rec = recordingFetch(() =>
      sse(
        'data: {"candidates":[{"content":{"parts":[{"text":"Gem"}]}}]}\n\n' +
          'data: {"candidates":[{"content":{"parts":[{"text":"ini"}]}}]}\n\n',
      ),
    );
    const p = new GeminiCompatibleProvider({ fetchFn: rec.fetchFn });
    await p.configure(geminiCfg);
    const evts = [];
    for await (const e of p.stream({ messages: [{ role: 'user', content: 'hi' }], stream: true })) evts.push(e);
    assert.deepEqual(evts.map((e) => e.type), ['text', 'text', 'done']);
    assert.equal(evts.filter((e) => e.type === 'text').map((e) => e.content).join(''), 'Gemini');
    assert.match(rec.last().url, /:streamGenerateContent\?alt=sse$/);
  });

  await check('gemini-4-neon round-trips thoughtSignature on multi-turn tool calls & forwards thinkingConfig.thinkingLevel', async () => {
    let callNum = 0;
    const rec = recordingFetch(() => {
      callNum += 1;
      if (callNum === 1) {
        return json({
          candidates: [{
            content: {
              parts: [
                { text: 'internal reasoning', thought: true },
                {
                  functionCall: { name: 'read_file', args: { path: 'package.json' } },
                  thoughtSignature: 'sig_neon_turn1_opaque_abc123',
                },
                {
                  functionCall: { name: 'list_files', args: { dir: 'src' } },
                },
              ],
            },
          }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, cachedContentTokenCount: 60 },
        });
      }
      return json({
        candidates: [{ content: { parts: [{ text: 'done inspecting' }] } }],
        usageMetadata: { promptTokenCount: 180, candidatesTokenCount: 15 },
      });
    });

    const p = new GeminiCompatibleProvider({ fetchFn: rec.fetchFn });
    await p.configure({
      id: 'gemini-compatible',
      model: 'gemini-4-neon',
      apiKeyEnv: 'GEMINI_API_KEY',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      thinkingLevel: 'medium',
    });

    const turn1 = await p.complete({
      messages: [{ role: 'user', content: 'inspect repo' }],
      tools: [{ name: 'read_file', description: 'Read file', input_schema: { type: 'object' } }],
    });
    assert.equal(turn1.content, '', 'thought=true parts must not leak into assistant content');
    assert.equal(turn1.usage?.cachedInputTokens, 60);
    assert.equal(turn1.toolCalls?.length, 2);
    assert.equal(turn1.toolCalls?.[0].thoughtSignature, 'sig_neon_turn1_opaque_abc123');
    assert.equal(turn1.toolCalls?.[1].thoughtSignature, undefined, 'sibling calls must not duplicate thoughtSignature');
    const req1Body = JSON.parse(rec.last().init.body!);
    assert.deepEqual(req1Body.generationConfig?.thinkingConfig, { thinkingLevel: 'medium' });

    const turn2 = await p.complete({
      messages: [
        { role: 'user', content: 'inspect repo' },
        { role: 'assistant', content: '', tool_calls: turn1.toolCalls },
        { role: 'tool', name: 'read_file', content: '{"version":"3.2.0"}' },
        { role: 'tool', name: 'list_files', content: 'index.ts' },
      ],
      thinkingLevel: 'xhigh',
    });
    assert.equal(turn2.content, 'done inspecting');
    const req2Body = JSON.parse(rec.last().init.body!);
    assert.deepEqual(req2Body.generationConfig?.thinkingConfig, { thinkingLevel: 'xhigh' });
    const modelTurn = req2Body.contents.find((c: { role: string }) => c.role === 'model');
    assert.equal(modelTurn.parts[0].thoughtSignature, 'sig_neon_turn1_opaque_abc123', 'thoughtSignature must round-trip verbatim');
    assert.equal(modelTurn.parts[1].thoughtSignature, undefined, 'sibling functionCall must remain unsigned');
  });

  await check('gemini-4 stream() preserves thoughtSignature on tool_call events & skips thought parts', async () => {
    const rec = recordingFetch(() =>
      sse(
        'data: {"candidates":[{"content":{"parts":[{"text":"hidden chain","thought":true}]}}]}\n\n' +
          'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"run_test","args":{}},"thoughtSignature":"sig_stream_xyz"}]}}]}\n\n',
      ),
    );
    const p = new GeminiCompatibleProvider({ fetchFn: rec.fetchFn });
    await p.configure({
      id: 'gemini-compatible',
      model: 'gemini-4-carbon',
      apiKeyEnv: 'GEMINI_API_KEY',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    });
    const evts = [];
    for await (const e of p.stream({ messages: [{ role: 'user', content: 'test' }], stream: true })) evts.push(e);
    assert.deepEqual(evts.map((e) => e.type), ['tool_call', 'done']);
    assert.equal(evts[0].toolCall?.thoughtSignature, 'sig_stream_xyz');
  });

  await check('resolveModelForTier maps fast/balanced/deep across all three vendors', () => {
    assert.match(resolveModelForTier('fast', 'gemini-compatible'), /gemini-4-hydrogen/);
    assert.match(resolveModelForTier('balanced', 'gemini-compatible'), /gemini-4-neon/);
    assert.match(resolveModelForTier('deep', 'gemini'), /gemini-4-carbon/);
    assert.match(resolveModelForTier('fast', 'anthropic'), /haiku/);
    assert.match(resolveModelForTier('balanced', 'openai'), /gpt-4o/);
  });

  // 5 ── BYOK end-to-end: key reaches the API, but never a lobby-bound config ────
  await check('the key flows to the provider API but not into a redacted config', async () => {
    const rec = recordingFetch(() => json({ choices: [{ message: { content: 'ok' } }] }));
    const p = new OpenAICompatibleProvider({ fetchFn: rec.fetchFn });
    await p.configure(openaiCfg);
    await p.complete({ messages: [{ role: 'user', content: 'hi' }] });
    // key DID reach the API (that's the point of fueling)…
    assert.ok(rec.last().init.headers?.authorization?.includes('sk-test-openai-LOCAL'));
    // …but the config that would cross a lobby boundary carries no secret.
    assert.ok(!JSON.stringify(redactProviderConfig(openaiCfg)).includes('sk-test-openai-LOCAL'));
  });

  // 6 ── xAI / Grok: OpenAI wire to api.x.ai only; shared streaming tool_calls ──
  await check('xai complete() POSTs https://api.x.ai/v1/chat/completions with Bearer from XAI_API_KEY', async () => {
    process.env.XAI_API_KEY = 'xai-test-LOCALabcdefghijklmnopqrstuvwxyz';
    try {
      const rec = recordingFetch(() => json({ choices: [{ message: { content: 'grok ok' } }] }));
      const p = new XaiCompatibleProvider({ fetchFn: rec.fetchFn, env: {} });
      await p.configure({ id: 'xai-compatible', model: 'grok-4' });
      const r = await p.complete({ messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 't', parameters: { type: 'object' } } }] });
      assert.equal(r.content, 'grok ok');
      assert.equal(rec.last().url, 'https://api.x.ai/v1/chat/completions');
      assert.equal(rec.last().init.headers?.authorization, 'Bearer xai-test-LOCALabcdefghijklmnopqrstuvwxyz');
      assert.equal(JSON.parse(rec.last().init.body!).tools[0].type, 'function');
      assert.equal((await p.validateConfig({ id: 'xai-compatible', model: 'grok-4', baseUrl: 'http://169.254.169.254' })).ok, false);
    } finally {
      delete process.env.XAI_API_KEY;
    }
  });

  await check('openai stream() emits accumulated delta.tool_calls as tool_call events; text output unchanged', async () => {
    const body =
      'data: {"choices":[{"delta":{"content":"a"}}]}\n\n' +
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"f","arguments":"{\\"x\\""}}]}}]}\n\n' +
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":1}"}}]}}]}\n\n' +
      'data: [DONE]\n\n';
    const p = new OpenAICompatibleProvider({ fetchFn: recordingFetch(() => sse(body)).fetchFn, apiKey: 'sk-x' });
    await p.configure({ id: 'openai-compatible', model: 'gpt-4o' });
    const evts: unknown[] = [];
    for await (const e of p.stream({ messages: [{ role: 'user', content: 'hi' }] })) evts.push(e);
    assert.deepEqual(evts, [
      { type: 'text', content: 'a' },
      { type: 'tool_call', toolCall: { id: 'c1', name: 'f', arguments: { x: 1 } } },
      { type: 'done' },
    ]);
  });

  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.GEMINI_API_KEY;

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-providers: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
