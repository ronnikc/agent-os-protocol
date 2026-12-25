// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 44 Sprint 44.0.1 Verification Suite (`verify-phase44-providers.ts`).
 *
 * Strictly separates:
 *  - `[CI-FIXTURE]` deterministic simulated loopback HTTP + mocked ACP stdio tests
 *    (Meta Muse Standard, xAI/Grok, official Antigravity `agy`/ACP, SSRF guards,
 *    zero retired Muse Contributor IDs, key scrubbing, rate-limit/cancellation/resume,
 *    zero silent billing switches, local-only cloud refusal, Desktop vs Hosted boundaries).
 *  - `[NATIVE-CANDIDATE]` real local binary detection via `inspectMachinePrerequisites` &
 *    `probeAntigravityCli` reporting truthful `installed` / `unavailable` status.
 *  - `[AUTH-PROVIDER-LIVE]` strictly opt-in live `/v1/models` smoke checks ONLY when
 *    `AGENT_OS_LIVE_PROVIDER_SMOKE=1` AND dedicated non-personal credentials are configured.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  META_BASE_URL_REFUSED_CODE,
  XAI_BASE_URL_REFUSED_CODE,
  checkMetaMuseBaseUrl,
  checkXaiBaseUrl,
  inspectMachinePrerequisites,
  isMetaMuseProviderId,
  isRetiredMuseContributorModelId,
  isXaiProviderId,
  issueRootHumanDelegation,
  resolveMetaMuseBaseUrlSafely,
  resolveModelForTier,
  testProviderConnection,
} from '@agent-os-protocol/protocol-core';
import {
  META_MUSE_CURATED_FALLBACK_MODELS,
  MetaMuseCompatibleProvider,
  XAI_CURATED_FALLBACK_MODELS,
  XaiCompatibleProvider,
  clearMetaMuseModelDiscoveryCache,
  clearXaiModelDiscoveryCache,
  getMetaMuseProviderTransparency,
  getXaiProviderTransparency,
  listMetaMuseModels,
  listXaiModels,
  providerRegistry,
} from '@agent-os/providers';
import {
  ANTIGRAVITY_DESKTOP_ONLY_CODE,
  ANTIGRAVITY_ENTITLEMENT_REQUIRED_CODE,
  ANTIGRAVITY_OFFICIAL_MODELS,
  AntigravityAcpAdapter,
  ApiRuntimeAdapter,
  LocalApiRuntimeAdapter,
  getAntigravityTransparency,
  probeAntigravityCli,
  runtimeRegistry,
  type AcpClientTransport,
} from '@agent-os/adapters';
import { handleProviderModelsRoute } from '../../packages/lobby-server/src/routes/provider-models-route.js';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';
import { setProviderKey } from '../../packages/lobby-server/src/providers/key-custody.js';

interface TestResult {
  name: string;
  evidenceClass: 'CI-FIXTURE' | 'NATIVE-CANDIDATE' | 'AUTH-PROVIDER-LIVE';
  ok: boolean;
  detail: string;
}

const results: TestResult[] = [];

async function runCase(
  name: string,
  evidenceClass: TestResult['evidenceClass'],
  fn: () => Promise<string> | string,
): Promise<void> {
  try {
    const detail = await fn();
    results.push({ name, evidenceClass, ok: true, detail });
    console.log(`PASS [${evidenceClass}] ${name}: ${detail}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ name, evidenceClass, ok: false, detail });
    console.error(`FAIL [${evidenceClass}] ${name}: ${detail}`);
  }
}

async function main(): Promise<void> {
  // 1. Registry & alias resolution + zero retired Muse Contributor IDs
  await runCase('meta-muse-first-class-registration-and-no-retired-ids', 'CI-FIXTURE', () => {
    assert.ok(providerRegistry.get('meta-muse-compatible'), 'meta-muse-compatible registered');
    assert.ok(providerRegistry.get('xai-compatible'), 'xai-compatible registered');
    assert.ok(runtimeRegistry.get('antigravity-agy'), 'antigravity-agy registered');
    assert.ok(runtimeRegistry.get('gemini-cli'), 'legacy gemini-cli preserved separately');

    assert.equal(isMetaMuseProviderId('meta'), true);
    assert.equal(isMetaMuseProviderId('muse'), true);
    assert.equal(isMetaMuseProviderId('meta-muse-compatible'), true);
    assert.equal(isMetaMuseProviderId('metadata-service'), false);
    assert.equal(isXaiProviderId('xai'), true);
    assert.equal(isXaiProviderId('grok'), true);
    assert.equal(isXaiProviderId('maxai-other'), false);

    assert.equal(resolveModelForTier('deep', 'meta'), 'muse-wonder-1.0');
    assert.equal(resolveModelForTier('balanced', 'muse'), 'muse-spark-1.3');
    assert.equal(resolveModelForTier('fast', 'meta-muse-compatible'), 'muse-ember-1.1');

    for (const m of META_MUSE_CURATED_FALLBACK_MODELS) {
      assert.equal(isRetiredMuseContributorModelId(m), false, `curated model ${m} must not be retired contributor`);
    }
    assert.equal(isRetiredMuseContributorModelId('muse-contributor-v1'), true);
    return `registered meta-muse-compatible (${META_MUSE_CURATED_FALLBACK_MODELS.join(', ')}), xai-compatible (${XAI_CURATED_FALLBACK_MODELS.join(', ')}), antigravity-agy + legacy gemini-cli`;
  });

  // 2. Meta Muse & xAI fail-closed SSRF / destination guards + key scrubbing
  await runCase('meta-and-xai-ssrf-guards-and-key-scrubbing', 'CI-FIXTURE', async () => {
    const blockedUrls = [
      'http://api.meta.ai/v1',
      'https://127.0.0.1/v1',
      'https://localhost/v1',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/v1',
      'https://192.168.1.5/v1',
      'https://user:pass@api.meta.ai/v1',
      'https://evil.example.com/v1',
    ];
    for (const url of blockedUrls) {
      const mCheck = checkMetaMuseBaseUrl(url, {});
      assert.equal(mCheck.ok, false, `Meta guard must reject ${url}`);
      if (!mCheck.ok) assert.equal(mCheck.code, META_BASE_URL_REFUSED_CODE);

      const xCheck = checkXaiBaseUrl(url.replace('api.meta.ai', 'api.x.ai'), {});
      assert.equal(xCheck.ok, false, `xAI guard must reject ${url}`);
      if (!xCheck.ok) assert.equal(xCheck.code, XAI_BASE_URL_REFUSED_CODE);
    }

    // DNS rebinding / non-public resolution refusal even with META_ALLOW_CUSTOM_BASE_URL=1
    const dnsRebind = await resolveMetaMuseBaseUrlSafely('https://gateway.example.com/v1', {
      env: { META_ALLOW_CUSTOM_BASE_URL: '1' },
      lookup: async () => [{ address: '169.254.169.254', family: 4 }],
    });
    assert.equal(dnsRebind.ok, false);

    // Public gateway allowed only with explicit opt-in and public DNS
    const publicOptIn = await resolveMetaMuseBaseUrlSafely('https://gateway.example.com/v1', {
      env: { META_ALLOW_CUSTOM_BASE_URL: '1' },
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    assert.equal(publicOptIn.ok, true);

    // Retired contributor model refused by validateConfig
    const provider = new MetaMuseCompatibleProvider({ apiKey: 'meta-test-secret-0123456789abcdef' });
    const retiredCheck = await provider.validateConfig({ id: 'meta-muse-compatible', model: 'muse-contributor-preview' });
    assert.equal(retiredCheck.ok, false);

    // Secret scrubbing on error
    const secret = 'meta_secret_token_9876543210abcdef';
    const failProvider = new MetaMuseCompatibleProvider({
      apiKey: secret,
      fetchFn: async () => {
        throw new Error(`network failure carrying ${secret}`);
      },
    });
    await failProvider.configure({ id: 'meta-muse-compatible', model: 'muse-spark-1.3' });
    let caught = '';
    try {
      await failProvider.complete({ messages: [{ role: 'user', content: 'hi' }] });
    } catch (e) {
      caught = e instanceof Error ? e.message : String(e);
    }
    assert.ok(caught.includes('[REDACTED]') || !caught.includes(secret), 'secret must never leak in error message');
    assert.equal(caught.includes(secret), false);

    // testProviderConnection also refuses non-official Meta endpoint
    const probeRefused = await testProviderConnection({
      providerId: 'meta',
      baseUrl: 'https://169.254.169.254/v1',
      apiKey: secret,
    });
    assert.equal(probeRefused.ok, false);
    assert.ok(probeRefused.error?.includes(META_BASE_URL_REFUSED_CODE));
    return `blocked ${blockedUrls.length} SSRF vectors + DNS rebinding + retired model + scrubbed secret`;
  });

  // 3. Simulated loopback HTTP server for Meta Muse Standard (/v1/models, /v1/chat/completions, /v1/responses, rate-limit, cancellation) & xAI/Grok
  await runCase('meta-muse-and-xai-simulated-loopback-http-discovery-responses-cancel', 'CI-FIXTURE', async () => {
    let metaCalls = 0;
    let xaiCalls = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? '';
      if (url.endsWith('/models') && req.headers.authorization === 'Bearer test-meta-live-key') {
        metaCalls += 1;
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-ratelimit-limit-requests': '60',
          'x-ratelimit-remaining-requests': '59',
        });
        // Include one retired contributor ID to verify it is filtered out automatically!
        res.end(JSON.stringify({
          data: [
            { id: 'muse-wonder-1.0' },
            { id: 'muse-spark-1.3' },
            { id: 'muse-spark-1.4-preview' },
            { id: 'muse-contributor-legacy' },
          ],
        }));
        return;
      }
      if (url.endsWith('/responses') && req.method === 'POST') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-ratelimit-remaining-requests': '58',
        });
        res.end(JSON.stringify({
          id: 'resp_meta_001',
          output_text: 'Muse Standard Responses API OK',
          usage: { input_tokens: 18, output_tokens: 12 },
        }));
        return;
      }
      if (url.endsWith('/chat/completions') && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: 'Muse Standard Chat Completions OK' } }],
          usage: { prompt_tokens: 10, completion_tokens: 8 },
        }));
        return;
      }
      if (url.endsWith('/models') && req.headers.authorization === 'Bearer xai-test-live-key-01234567890123456789') {
        xaiCalls += 1;
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-ratelimit-remaining-requests': '100',
        });
        res.end(JSON.stringify({ data: [{ id: 'grok-4' }, { id: 'grok-3' }] }));
        return;
      }
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '45' });
      res.end(JSON.stringify({ error: 'rate_limit_exceeded' }));
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const loopbackOrigin = `http://127.0.0.1:${addr.port}`;

    // Redirect official origin requests to local loopback mock strictly in this unit test fetch seam
    const mockFetch: typeof fetch = (input, init) => {
      const u = String(input)
        .replace('https://api.meta.ai', loopbackOrigin)
        .replace('https://api.x.ai', loopbackOrigin);
      return fetch(u, init);
    };

    try {
      clearMetaMuseModelDiscoveryCache();
      clearXaiModelDiscoveryCache();

      // Live discovery wins over curated fallback + strips retired contributor IDs
      const metaModels = await listMetaMuseModels({
        apiKey: 'test-meta-live-key',
        fetchFn: mockFetch,
        simulatedFixture: true,
      });
      assert.equal(metaModels.source, 'live');
      assert.equal(metaModels.discoverySource, 'simulated-fixture');
      assert.ok(metaModels.models.includes('muse-spark-1.4-preview'), 'live model wins over static list');
      assert.equal(metaModels.models.includes('muse-contributor-legacy'), false, 'retired contributor ID stripped');
      assert.equal(metaModels.rateLimit?.remainingRequests, 59);

      // MODEL_API_KEY compatibility fallback + chat completions + /v1/responses + cancellation
      const muse = new MetaMuseCompatibleProvider({
        env: { MODEL_API_KEY: 'test-meta-live-key' },
        fetchFn: mockFetch,
      });
      await muse.configure({ id: 'meta-muse-compatible', model: 'muse-spark-1.3' });
      const chatRes = await muse.complete({ messages: [{ role: 'user', content: 'ping' }] });
      assert.equal(chatRes.content, 'Muse Standard Chat Completions OK');
      const respRes = await muse.respond({ messages: [{ role: 'user', content: 'ping responses' }] });
      assert.equal(respRes.content, 'Muse Standard Responses API OK');
      assert.equal(respRes.responseId, 'resp_meta_001');

      // Abort / cancellation check
      const ac = new AbortController();
      ac.abort();
      let streamAborted = false;
      for await (const ev of muse.stream({ messages: [{ role: 'user', content: 'cancel' }], signal: ac.signal })) {
        if (ev.type === 'error' && ev.content?.includes('aborted')) streamAborted = true;
      }
      assert.equal(streamAborted, true, 'stream must honor AbortSignal cancellation');

      // Rate limit 429 visibility
      const rateLimited = await listMetaMuseModels({
        apiKey: 'rate-limited-key',
        fetchFn: mockFetch,
        bypassCache: true,
      });
      assert.equal(rateLimited.source, 'fallback');
      assert.equal(rateLimited.code, 'META_DISCOVERY_RATE_LIMITED');
      assert.equal(rateLimited.rateLimit?.limited, true);
      assert.ok(rateLimited.rateLimit?.quotaStatus.startsWith('rate-limited (retry at '));

      // xAI discovery + Hosted provider-models-route wiring for BOTH meta and xai
      const xaiModels = await listXaiModels({
        apiKey: 'xai-test-live-key-01234567890123456789',
        fetchFn: mockFetch,
        simulatedFixture: true,
      });
      assert.equal(xaiModels.source, 'live');
      assert.equal(xaiModels.discoverySource, 'simulated-fixture');
      assert.ok(xaiModels.models.includes('grok-4'));

      const tempStoreFile = join(tmpdir(), `aos-p44-providers-${Date.now()}.json`);
      const store = new InMemoryLobbyStore(tempStoreFile, true);
      const lobbyId = 'lobby_p44_providers';
      const nowIso = new Date().toISOString();
      await store.createLobby({
        lobby_id: lobbyId,
        org_id: 'org_p44',
        name: 'P44 Provider Test',
        visibility: 'private',
        connected_agent_ids: [],
        message_seq: 0,
        created_at: nowIso,
        updated_at: nowIso,
        created_by: 'owner-1',
        status: 'active',
      });
      await store.addMember({
        id: 'mem_owner_1',
        lobby_id: lobbyId,
        identity_ref: 'owner-1',
        role: 'owner',
        status: 'active',
      });
      await setProviderKey(store, { lobbyId, provider: 'meta', apiKey: 'test-meta-live-key', identityRef: 'owner-1' });
      await setProviderKey(store, { lobbyId, provider: 'xai', apiKey: 'xai-test-live-key-01234567890123456789', identityRef: 'owner-1' });

      let metaRoutePayload: any = null;
      await handleProviderModelsRoute({
        path: `/api/v1/agent-lobby/lobbies/${lobbyId}/providers/meta/models`,
        req: { method: 'GET' } as IncomingMessage,
        store,
        sessionIdentity: () => 'owner-1',
        json: (data) => { metaRoutePayload = data; },
        fetchFn: mockFetch,
      });
      assert.ok(Array.isArray(metaRoutePayload?.models) && metaRoutePayload.models.includes('muse-wonder-1.0'));
      assert.equal(metaRoutePayload?.data_boundary, 'external-provider-api (api.meta.ai)');

      let xaiRoutePayload: any = null;
      await handleProviderModelsRoute({
        path: `/api/v1/agent-lobby/lobbies/${lobbyId}/providers/xai/models`,
        req: { method: 'GET' } as IncomingMessage,
        store,
        sessionIdentity: () => 'owner-1',
        json: (data) => { xaiRoutePayload = data; },
        fetchFn: mockFetch,
      });
      assert.ok(Array.isArray(xaiRoutePayload?.models) && xaiRoutePayload.models.includes('grok-4'));
      assert.equal(xaiRoutePayload?.data_boundary, 'external-provider-api (api.x.ai)');
      rmSync(tempStoreFile, { force: true });

      assert.ok(metaCalls >= 2 && xaiCalls >= 2);
      return `Meta /models + /chat/completions + /responses + 429 + abort + Hosted meta/xai discovery routes PASS`;
    } finally {
      server.close();
    }
  });

  // 4. Official Google Antigravity (agy / ACP) mocked stdio handshake, entitlement denial, rate-limit, Desktop-only guard
  await runCase('antigravity-agy-acp-handshake-entitlement-and-desktop-only', 'CI-FIXTURE', async () => {
    assert.ok(ANTIGRAVITY_OFFICIAL_MODELS.some((m) => m.id === 'gemini-4-neon'));
    assert.ok(ANTIGRAVITY_OFFICIAL_MODELS.some((m) => m.id === 'gemini-4-carbon'));
    assert.ok(ANTIGRAVITY_OFFICIAL_MODELS.some((m) => m.id === 'gemini-4-hydrogen'));

    // Hosted surface refusal
    const hostedAgy = new AntigravityAcpAdapter({ surface: 'hosted' });
    const hostedDetect = await hostedAgy.detect();
    assert.equal(hostedDetect.installed, false);
    assert.ok(hostedDetect.message?.includes(ANTIGRAVITY_DESKTOP_ONLY_CODE));
    await assert.rejects(() => hostedAgy.startAgent({ cwd: process.cwd(), model: 'gemini-4-neon' }), new RegExp(ANTIGRAVITY_DESKTOP_ONLY_CODE));

    // Free/Starter plan entitlement refusal for Gemini 4 Neon (no silent billing switch!)
    const starterAgy = new AntigravityAcpAdapter({ surface: 'desktop', accountTier: 'workspace-starter' });
    await assert.rejects(() => starterAgy.startAgent({ cwd: process.cwd(), model: 'gemini-4-neon' }), new RegExp(ANTIGRAVITY_ENTITLEMENT_REQUIRED_CODE));
    // Hydrogen still allowed on starter tier
    const hydrogenHandle = await starterAgy.startAgent({ cwd: process.cwd(), model: 'gemini-4-hydrogen' });
    await starterAgy.stopAgent(hydrogenHandle);

    // Entitled Workspace Team Premium mocked `agy acp` stdio JSON-RPC 2.0 handshake + delegation chain
    const methodsSeen: string[] = [];
    const mockTransport: AcpClientTransport = {
      async send(method, params) {
        methodsSeen.push(method);
        if (method === 'initialize') return { protocolVersion: '2025-03-01', serverInfo: { name: 'antigravity-acp' } };
        if (method === 'session/new') return { sessionId: 'agy_sess_4401', model: params.model };
        if (method === 'session/prompt') return { output: `Antigravity ${String(params.model)} response ready.` };
        return {};
      },
    };
    const proAgy = new AntigravityAcpAdapter({
      surface: 'desktop',
      accountTier: 'workspace-team-premium',
      model: 'gemini-4-neon',
      thinkingLevel: 'high',
      acpTransport: mockTransport,
    });
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const chain = issueRootHumanDelegation({
      rootHumanDid: 'did:ccd:human:owner-44',
      delegateDid: 'did:ccd:agent:neon-worker',
      capabilities: {
        allowedActions: ['code:review'],
        maxSpendUsd: 0,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      privateKey,
      publicKey,
    });
    const delegated = await proAgy.delegateViaAcp({
      agentDid: 'did:ccd:agent:neon-worker',
      action: 'code:review',
      resource: 'repo://local/workspace',
      prompt: 'Inspect diff',
      delegationChain: chain,
    });
    assert.equal(delegated.ok, true);
    assert.equal(delegated.zeroSilentBillingSwitch, true);
    assert.equal(delegated.quotaStatus, 'ready');
    assert.deepEqual(methodsSeen, ['initialize', 'session/new', 'session/prompt']);

    // Rate-limit on ACP reports rate-limited without falling back to legacy gemini-cli or GEMINI_API_KEY
    const rateLimitedAgy = new AntigravityAcpAdapter({
      surface: 'desktop',
      accountTier: 'personal-ai-ultra',
      acpTransport: {
        async send(method) {
          if (method === 'session/prompt') throw new Error('429 RESOURCE_EXHAUSTED retry_at=2026-12-25T10:00:00Z');
          return { sessionId: 'agy_rl' };
        },
      },
    });
    const rlRes = await rateLimitedAgy.delegateViaAcp({
      agentDid: 'did:ccd:agent:neon-worker',
      action: 'code:review',
      resource: 'repo://local/workspace',
      prompt: 'Inspect diff',
      delegationChain: chain,
    });
    assert.equal(rlRes.ok, false);
    assert.ok(rlRes.quotaStatus.startsWith('rate-limited (retry at '));
    assert.equal(rlRes.zeroSilentBillingSwitch, true);

    // Transparency metadata schema completeness
    const agyMeta = getAntigravityTransparency({ installed: true, modelId: 'gemini-4-neon', surface: 'desktop' });
    const museMeta = getMetaMuseProviderTransparency({ configured: true });
    const xaiMeta = getXaiProviderTransparency({ configured: true });
    for (const meta of [agyMeta, museMeta, xaiMeta]) {
      assert.equal(meta.zero_silent_billing_switch, true);
      assert.ok(meta.provider_id && meta.runtime_kind && meta.auth_mode && meta.billing_mode && meta.data_boundary);
    }
    return 'Antigravity agy/ACP Desktop-only, entitlement gate, mocked JSON-RPC delegation, rate-limit & transparency PASS';
  });

  // 5. Strict zero silent billing switch + local-only cloud fallback refusal
  await runCase('zero-silent-billing-switch-and-local-only-refusal', 'CI-FIXTURE', async () => {
    // LocalApiRuntimeAdapter with localOnly=true refuses cloud keys even when env has OPENAI_API_KEY + META_API_KEY
    const localOnlyAdapter = new LocalApiRuntimeAdapter({
      env: { OPENAI_API_KEY: 'sk-test-cloud-key-0123456789abcdef', META_API_KEY: 'meta-cloud-key' },
      probeLocalDaemons: false,
      localOnly: true,
    });
    await assert.rejects(
      () => localOnlyAdapter.startAgent({ cwd: process.cwd() }),
      /LOCAL_ONLY_CLOUD_FALLBACK_REFUSED/,
    );

    // ApiRuntimeAdapter refuses silent failover from $0 ollama-local onto metered xai-compatible
    let cloudCalled = false;
    const apiAdapter = new ApiRuntimeAdapter({
      provider: { id: 'ollama-local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b', allowKeylessLocal: true },
      apiKey: '',
      enableResourceMeter: true,
      fetchFn: async (input) => {
        if (String(input).includes('api.x.ai')) {
          cloudCalled = true;
          return new Response(JSON.stringify({ choices: [{ message: { content: 'cloud' } }] }), { status: 200 });
        }
        throw new Error('ECONNREFUSED 127.0.0.1:11434 timeout');
      },
      fallbackProviders: [
        { provider: { id: 'xai-compatible', model: 'grok-4' }, apiKey: 'xai-test-key-01234567890123456789' },
      ],
    });
    const h = await apiAdapter.startAgent({ cwd: process.cwd() });
    await apiAdapter.sendInput(h, { type: 'user', content: 'run local only' });
    const errs: string[] = [];
    for await (const ev of apiAdapter.readOutput(h)) {
      if (ev.type === 'error' && ev.content) errs.push(ev.content);
    }
    assert.equal(cloudCalled, false, 'metered cloud provider must NEVER be invoked silently from $0 local');
    assert.ok(errs.some((e) => e.includes('SILENT_BILLING_SWITCH_REFUSED')));
    return 'local-only refusal + SILENT_BILLING_SWITCH_REFUSED verified (0 cloud requests sent)';
  });

  // 6. Native binary probe (`[NATIVE-CANDIDATE]`)
  await runCase('native-cli-binary-probes', 'NATIVE-CANDIDATE', () => {
    const machine = inspectMachinePrerequisites();
    const agyProbe = probeAntigravityCli();
    assert.ok('antigravity-agy' in machine.runtimes);
    assert.ok('gemini-cli' in machine.runtimes);
    assert.ok('META_API_KEY' in machine.providersEnvPresent);
    assert.ok('XAI_API_KEY' in machine.providersEnvPresent);
    assert.equal(agyProbe.zeroSilentBillingSwitch, true);
    return `platform=${machine.platform} agy=${agyProbe.installed ? agyProbe.version : 'unavailable'} gemini-cli=${machine.runtimes['gemini-cli'].installed ? 'installed' : 'unavailable'}`;
  });

  // 7. Strictly opt-in authorized live provider smoke check (`[AUTH-PROVIDER-LIVE]`)
  if (process.env.AGENT_OS_LIVE_PROVIDER_SMOKE === '1') {
    await runCase('authorized-live-provider-models-smoke', 'AUTH-PROVIDER-LIVE', async () => {
      const checked: string[] = [];
      if (process.env.META_API_KEY?.trim() || process.env.MODEL_API_KEY?.trim()) {
        const meta = await listMetaMuseModels({ bypassCache: true });
        assert.equal(meta.source, 'live', `live Meta discovery failed: ${meta.warning ?? meta.code}`);
        checked.push(`meta(${meta.models.length} models)`);
      }
      if (process.env.XAI_API_KEY?.trim()) {
        const xai = await listXaiModels({ bypassCache: true });
        assert.equal(xai.source, 'live', `live xAI discovery failed: ${xai.warning ?? xai.code}`);
        checked.push(`xai(${xai.models.length} models)`);
      }
      if (checked.length === 0) {
        return 'skipped: AGENT_OS_LIVE_PROVIDER_SMOKE=1 set without non-personal META_API_KEY/XAI_API_KEY';
      }
      return `live discovery OK: ${checked.join(', ')}`;
    });
  } else {
    console.log('SKIP [AUTH-PROVIDER-LIVE] authorized-live-provider-models-smoke (opt-in via AGENT_OS_LIVE_PROVIDER_SMOKE=1)');
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nPhase 44.0.1 provider verification: ${results.length - failed.length}/${results.length} passed.`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
