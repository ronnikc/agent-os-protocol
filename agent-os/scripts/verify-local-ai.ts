#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 7.0.0 verification — Local Offline AI Providers (Ollama / LM Studio) & Hybrid Tiering.
 */

import assert from 'node:assert/strict';
import {
  discoverLocalModels,
  HybridModelTierRouter,
  isSafeLocalBaseUrl,
  LocalOfflineProvider,
  lmStudioLocalProvider,
  ollamaLocalProvider,
} from '@agent-os/providers';

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    failures.push(name);
  }
}

async function main() {
  console.log('verify-local-ai — Phase 7 Sprint 7.0.0 local offline AI & hybrid tiering checks\n');

  await check('Zero-key Ollama & LM Studio configs validate cleanly and block SSRF metadata URLs', async () => {
    const ok1 = await ollamaLocalProvider.validateConfig({ id: 'ollama-local', model: 'qwen2.5-coder:7b' });
    assert.equal(ok1.ok, true);
    const ok2 = await lmStudioLocalProvider.validateConfig({ id: 'lmstudio-local', model: 'llama-3.3-8b' });
    assert.equal(ok2.ok, true);

    // SSRF defense R7-01: cloud metadata / remote non-loopback rejected
    assert.equal(isSafeLocalBaseUrl('http://169.254.169.254/latest/meta-data').ok, false);
    assert.equal(isSafeLocalBaseUrl('http://metadata.google.internal/v1').ok, false);
    assert.equal(isSafeLocalBaseUrl('https://evil.example/v1').ok, false);
    const bad = await ollamaLocalProvider.validateConfig({
      id: 'ollama-local',
      model: 'qwen2.5-coder:7b',
      baseUrl: 'http://169.254.169.254/v1',
    });
    assert.equal(bad.ok, false);
  });

  await check('LocalOfflineProvider complete() & stream() work with zero API key over mocked loopback', async () => {
    let seenUrl = '';
    let seenAuth: string | undefined;
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuth = headers.authorization || headers.Authorization;
      const body = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean };
      if (body.stream) {
        return new Response(
          'data: {"model":"qwen2.5-coder:7b","choices":[{"delta":{"content":"hello "}}]}\n\n' +
          'data: {"model":"qwen2.5-coder:7b","choices":[{"delta":{"content":"offline"}}]}\n\n' +
          'data: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return new Response(
        JSON.stringify({
          model: 'qwen2.5-coder:7b',
          choices: [{ message: { content: 'local ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const p = new LocalOfflineProvider({
      id: 'ollama-local',
      label: 'Ollama',
      defaultBaseUrl: 'http://127.0.0.1:11434/v1',
      fetchFn: fakeFetch,
    });
    await p.configure({ id: 'ollama-local', model: 'qwen2.5-coder:7b' });
    const res = await p.complete({ messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(seenUrl, 'http://127.0.0.1:11434/v1/chat/completions');
    assert.equal(seenAuth, undefined, 'local provider must not require Authorization header');
    assert.equal(res.content, 'local ok');

    let streamed = '';
    for await (const ev of p.stream({ messages: [{ role: 'user', content: 'hi' }], stream: true })) {
      if (ev.type === 'text' && ev.content) streamed += ev.content;
    }
    assert.equal(streamed, 'hello offline');
  });

  await check('discoverLocalModels parses Ollama /api/tags and LM Studio /v1/models cleanly', async () => {
    const fakeFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      if (s.endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b' }, { name: 'llama3.2:3b' }] }), { status: 200 });
      }
      if (s.includes(':1234/') && s.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'mistral-7b-instruct' }] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const disc = await discoverLocalModels({ fetchFn: fakeFetch });
    assert.equal(disc.ollama.reachable, true);
    assert.equal(disc.lmstudio.reachable, true);
    assert.equal(disc.allModels.length, 3);
  });

  await check('HybridModelTierRouter keeps privacy-sensitive & low-complexity tasks local and escalates retries/high complexity', () => {
    const local = [{ provider: 'ollama-local' as const, model: 'qwen2.5-coder:7b' }];
    const cloud = ['anthropic-compatible', 'gemini-compatible'];

    // Privacy-sensitive stays local even at high complexity
    const priv = HybridModelTierRouter.selectTier({
      complexity: 'high',
      privacySensitive: true,
      localModelsAvailable: local,
      cloudProvidersAvailable: cloud,
    });
    assert.equal(priv.isLocal, true);
    assert.equal(priv.reason, 'privacy_sensitive_local_only');
    assert.ok(priv.estimatedCloudSavingsUsd > 0);

    // Exhausted daily cloud budget downgrades to local
    const budget = HybridModelTierRouter.selectTier({
      complexity: 'medium',
      remainingDailyCloudBudgetUsd: 0,
      localModelsAvailable: local,
      cloudProvidersAvailable: cloud,
    });
    assert.equal(budget.isLocal, true);
    assert.equal(budget.reason, 'cloud_budget_exhausted_local_downgrade');

    // Low complexity first pass -> local
    const low = HybridModelTierRouter.selectTier({
      complexity: 'low',
      retryCount: 0,
      localModelsAvailable: local,
      cloudProvidersAvailable: cloud,
    });
    assert.equal(low.isLocal, true);

    // High complexity or 2+ retries -> cloud frontier escalation
    const escalated = HybridModelTierRouter.selectTier({
      complexity: 'low',
      retryCount: 2,
      localModelsAvailable: local,
      cloudProvidersAvailable: cloud,
    });
    assert.equal(escalated.isLocal, false);
    assert.equal(escalated.tier, 'cloud_frontier');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-local-ai: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
