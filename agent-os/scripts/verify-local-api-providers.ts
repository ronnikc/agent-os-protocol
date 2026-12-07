// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 11.0.0 (`AO-11A`) Verification — Unsloth Desktop & First-Class Local API Providers.
 *
 * Verifies:
 * 1. AnthropicCompatibleProvider supports Authorization: Bearer (ANTHROPIC_AUTH_TOKEN),
 *    x-api-key (ANTHROPIC_API_KEY), cache_read_input_tokens, and keyless loopback-only gateways
 * 2. unslothLocalProvider enforces loopback SSRF protection & parses Anthropic tool_use blocks
 * 3. LocalOfflineProvider (Ollama / LM Studio) formats tool results and parses OpenAI tool_calls
 * 4. discoverLocalModels() discovers Unsloth (:8888), Ollama (:11434), and LM Studio (:1234)
 * 5. LocalApiRuntimeAdapter (`id: 'api'`) is registered in runtimeRegistry and runs turns against
 *    mocked Unsloth Desktop without any external vendor CLI
 */

import assert from 'node:assert/strict';
import {
  AnthropicCompatibleProvider,
  LocalOfflineProvider,
  discoverLocalModels,
  loadProviderConfigsFromEnv,
  providerRegistry,
  unslothLocalProvider,
} from '@agent-os/providers';
import {
  createLocalApiRuntimeAdapter,
  runtimeRegistry,
} from '@agent-os/adapters';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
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

async function main(): Promise<void> {
  console.log('verify-local-api-providers — Sprint 11.0.0 Unsloth Desktop & Local API Providers\n');

  await test('1. AnthropicCompatibleProvider sends Authorization: Bearer for ANTHROPIC_AUTH_TOKEN and parses tool_use + cached tokens', async () => {
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      seenUrl = String(url);
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(
        JSON.stringify({
          content: [
            { type: 'text', text: 'Checking repo status.' },
            { type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'README.md' } },
          ],
          usage: { input_tokens: 120, output_tokens: 35, cache_read_input_tokens: 80 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const provider = new AnthropicCompatibleProvider({
      fetchFn: mockFetch,
      env: { ANTHROPIC_AUTH_TOKEN: 'sk-unsloth-local-demo-token' },
    });
    const cfg = {
      id: 'anthropic-compatible',
      baseUrl: 'http://127.0.0.1:8888',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      model: 'unsloth/qwen3-coder-30b',
    };
    assert.equal((await provider.validateConfig(cfg)).ok, true);
    await provider.configure(cfg);

    const res = await provider.complete({
      messages: [{ role: 'user', content: 'Read README.md' }],
      tools: [{ name: 'read_file', description: 'Read file', input_schema: { type: 'object' } }],
    });
    assert.equal(seenUrl, 'http://127.0.0.1:8888/v1/messages');
    assert.equal(seenHeaders.authorization, 'Bearer sk-unsloth-local-demo-token');
    assert.equal(seenHeaders['x-api-key'], undefined);
    assert.equal(res.usage?.cachedInputTokens, 80);
    assert.equal(res.toolCalls?.length, 1);
    assert.equal(res.toolCalls?.[0].name, 'read_file');
    assert.deepEqual(res.toolCalls?.[0].arguments, { path: 'README.md' });
  });

  await test('2. unslothLocalProvider allows keyless loopback, rejects remote SSRF, and is registered in providerRegistry', async () => {
    assert.ok(providerRegistry.get('unsloth-local'));
    const okLocal = await unslothLocalProvider.validateConfig({
      id: 'unsloth-local',
      baseUrl: 'http://127.0.0.1:8888',
      model: 'unsloth/gemma-3-12b',
    });
    assert.equal(okLocal.ok, true);

    const blockedMeta = await unslothLocalProvider.validateConfig({
      id: 'unsloth-local',
      baseUrl: 'http://169.254.169.254/latest',
      model: 'unsloth/gemma-3-12b',
    });
    assert.equal(blockedMeta.ok, false);

    const blockedRemote = await unslothLocalProvider.validateConfig({
      id: 'unsloth-local',
      baseUrl: 'https://evil.example.com',
      model: 'unsloth/gemma-3-12b',
    });
    assert.equal(blockedRemote.ok, false);

    const envCfgs = loadProviderConfigsFromEnv({
      UNSLOTH_BASE_URL: 'http://localhost:8888',
      ANTHROPIC_AUTH_TOKEN: 'sk-unsloth-test',
      UNSLOTH_MODEL: 'unsloth/qwen3-14b',
    });
    assert.equal(envCfgs['unsloth-local'].apiKeyEnv, 'ANTHROPIC_AUTH_TOKEN');
    assert.equal(envCfgs['unsloth-local'].authScheme, 'bearer');
    assert.equal(envCfgs['unsloth-local'].model, 'unsloth/qwen3-14b');
  });

  await test('3. LocalOfflineProvider formats tool history and parses OpenAI tool_calls cleanly', async () => {
    let sentBody: Record<string, unknown> = {};
    const mockFetch = (async (_url: string | URL, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '',
                tool_calls: [
                  {
                    id: 'call_ollama_1',
                    type: 'function',
                    function: { name: 'run_shell', arguments: '{"command":"git status"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 18 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const ollama = new LocalOfflineProvider({
      id: 'ollama-local',
      label: 'Ollama',
      defaultBaseUrl: 'http://127.0.0.1:11434/v1',
      fetchFn: mockFetch,
    });
    await ollama.configure({ id: 'ollama-local', model: 'qwen2.5-coder:14b' });
    const res = await ollama.complete({
      messages: [
        { role: 'user', content: 'Check git status' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'prev_1', name: 'list_files', arguments: { path: '.' } }],
        },
        { role: 'tool', tool_call_id: 'prev_1', name: 'list_files', content: 'README.md' },
      ],
      tools: [{ type: 'function', function: { name: 'run_shell' } }],
    });

    const sentMsgs = sentBody.messages as Array<Record<string, unknown>>;
    assert.equal(sentMsgs[2].tool_call_id, 'prev_1');
    assert.equal(res.toolCalls?.length, 1);
    assert.equal(res.toolCalls?.[0].name, 'run_shell');
    assert.deepEqual(res.toolCalls?.[0].arguments, { command: 'git status' });
  });

  await test('4. discoverLocalModels() detects Unsloth Desktop (:8888), Ollama (:11434), and LM Studio (:1234)', async () => {
    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes(':8888/v1/models')) {
        const h = (init?.headers ?? {}) as Record<string, string>;
        assert.equal(h.authorization, 'Bearer sk-unsloth-probe');
        return new Response(JSON.stringify({ data: [{ id: 'unsloth/qwen3-coder' }] }), { status: 200 });
      }
      if (u.includes(':11434/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b' }] }), { status: 200 });
      }
      if (u.includes(':1234/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'gemma-3-12b-it' }] }), { status: 200 });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const found = await discoverLocalModels({
      fetchFn: mockFetch,
      unslothAuthToken: 'sk-unsloth-probe',
    });
    assert.equal(found.unsloth.reachable, true);
    assert.deepEqual(found.unsloth.models, ['unsloth/qwen3-coder']);
    assert.equal(found.ollama.reachable, true);
    assert.equal(found.lmstudio.reachable, true);
    assert.equal(found.allModels.length, 3);
    assert.equal(found.allModels[0].provider, 'unsloth-local');
  });

  await test('5. LocalApiRuntimeAdapter is registered in runtimeRegistry and streams Unsloth Desktop turns with zero CLI', async () => {
    assert.ok(runtimeRegistry.get('api'), 'api runtime must be registered in runtimeRegistry');

    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'unsloth/qwen3-coder' }] }), { status: 200 });
      }
      if (u.includes('/v1/messages')) {
        const h = (init?.headers ?? {}) as Record<string, string>;
        assert.equal(h.authorization, 'Bearer sk-unsloth-live');
        const sse = [
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello from "}}\n\n',
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Unsloth Desktop!"}}\n\n',
          'data: {"type":"message_stop"}\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const localApi = createLocalApiRuntimeAdapter({
      env: {
        UNSLOTH_BASE_URL: 'http://127.0.0.1:8888',
        UNSLOTH_AUTH_TOKEN: 'sk-unsloth-live',
        UNSLOTH_MODEL: 'unsloth/qwen3-coder',
      },
      fetchFn: mockFetch,
      disableLocalTools: true,
    });

    const detected = await localApi.detect();
    assert.equal(detected.installed, true);
    assert.ok(detected.version?.includes('unsloth-local'));

    const handle = await localApi.startAgent({ cwd: process.cwd(), systemPrompt: 'You are a helper.' });
    await localApi.sendInput(handle, { type: 'user', content: 'Say hello' });

    let output = '';
    for await (const ev of localApi.readOutput(handle)) {
      if (ev.type === 'output' && ev.content) output += ev.content;
    }
    assert.equal(output, 'Hello from Unsloth Desktop!');
    await localApi.stopAgent(handle);
  });

  console.log(`\nverify-local-api-providers: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
