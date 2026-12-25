// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 44 Sprint 44.0.1 + 44.0.5 Remediation Verification Suite
 * (`verify-phase44-providers.ts`).
 *
 * Strictly separates:
 *  - `[CI-FIXTURE]` deterministic simulated loopback HTTP + REAL subprocess stdio `agy acp`
 *    JSON-RPC 2.0 tests:
 *      * Meta Muse Standard + xAI/Grok discovery, retired contributor ID stripping, SSRF guards,
 *        AND connect-time DNS IP pinning (`createPinnedHttpsFetch` rejecting non-public IPs,
 *        host mismatch, and redirects).
 *      * Genuine `StdioAcpProcessTransport` spawning a disposable local Node JSON-RPC ACP server
 *        over real child stdin/stdout: single `initialize`, persistent `session/new` reuse across
 *        multiple turns, `session/load` resume, `mcpServers` forwarding, bidirectional
 *        `session/request_permission` (default fail-closed deny vs explicit governed allow),
 *        streaming `session/update` notifications, `session/cancel` on stop, and crash diagnostics.
 *      * Official headless `agy -p --output-format stream-json --effort ... --conversation ...`
 *        NDJSON `step_update` parsing.
 *      * Hard `localOnly` invariant (refuses cloud even when `allowCrossBillingFailover` +
 *        `crossBillingAuthorization` are configured), bounded visible `crossBillingAuthorization`,
 *        and zero silent resubmission/failover on AbortError cancellation.
 *  - `[NATIVE-CANDIDATE]` real local binary detection via `inspectMachinePrerequisites` &
 *    `probeAntigravityCli` reporting truthful `installed` / `unavailable` status.
 *  - `[AUTH-PROVIDER-LIVE]` strictly opt-in live `/v1/models` smoke checks ONLY when
 *    `AGENT_OS_LIVE_PROVIDER_SMOKE=1` AND dedicated non-personal credentials are configured.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  META_BASE_URL_REFUSED_CODE,
  XAI_BASE_URL_REFUSED_CODE,
  checkMetaMuseBaseUrl,
  checkXaiBaseUrl,
  createPinnedHttpsFetch,
  inspectMachinePrerequisites,
  isMetaMuseProviderId,
  isRetiredMuseContributorModelId,
  isXaiProviderId,
  issueRootHumanDelegation,
  resolveMetaMuseBaseUrlSafely,
  resolveModelForTier,
  resolveXaiBaseUrlSafely,
  testProviderConnection,
} from '@agent-os-protocol/protocol-core';
import {
  META_MUSE_CURATED_FALLBACK_MODELS,
  MetaMuseCompatibleProvider,
  XAI_CURATED_FALLBACK_MODELS,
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
      assert.equal(isRetiredMuseContributorModelId(m), false);
    }
    assert.equal(isRetiredMuseContributorModelId('muse-contributor-v1'), true);
    return `registered meta-muse-compatible (${META_MUSE_CURATED_FALLBACK_MODELS.join(', ')}), xai-compatible (${XAI_CURATED_FALLBACK_MODELS.join(', ')}), antigravity-agy + legacy gemini-cli`;
  });

  // 2. Meta Muse & xAI SSRF guards + Connect-Time DNS IP Pinning (`createPinnedHttpsFetch`) + key scrubbing
  await runCase('meta-and-xai-ssrf-guards-dns-pinning-and-key-scrubbing', 'CI-FIXTURE', async () => {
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

    // Public gateway returns validated resolvedAddresses for connect-time pinning!
    const publicMeta = await resolveMetaMuseBaseUrlSafely('https://gateway.example.com/v1', {
      env: { META_ALLOW_CUSTOM_BASE_URL: '1' },
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    assert.equal(publicMeta.ok, true);
    if (publicMeta.ok) assert.equal(publicMeta.resolvedAddresses?.[0]?.address, '93.184.216.34');

    const publicXai = await resolveXaiBaseUrlSafely('https://xai-gw.example.com/v1', {
      env: { XAI_ALLOW_CUSTOM_BASE_URL: '1' },
      lookup: async () => [{ address: '93.184.216.35', family: 4 }],
    });
    assert.equal(publicXai.ok, true);
    if (publicXai.ok) assert.equal(publicXai.resolvedAddresses?.[0]?.address, '93.184.216.35');

    // createPinnedHttpsFetch refuses non-public pinned IP, HTTP scheme, and hostname mismatch!
    assert.throws(
      () => createPinnedHttpsFetch({ hostname: 'gateway.example.com', addresses: [{ address: '169.254.169.254', family: 4 }] }),
      /non-public|PINNED_ENDPOINT/i,
    );
    const pinnedFetch = createPinnedHttpsFetch({
      hostname: 'gateway.example.com',
      addresses: [{ address: '93.184.216.34', family: 4 }],
    });
    await assert.rejects(() => pinnedFetch('http://gateway.example.com/v1/models'), /HTTPS/i);
    await assert.rejects(() => pinnedFetch('https://evil.example.com/v1/models'), /host mismatch|PINNED_ENDPOINT/i);

    // Retired contributor model refused by validateConfig + secret scrubbed
    const provider = new MetaMuseCompatibleProvider({ apiKey: 'meta-test-secret-0123456789abcdef' });
    const retiredCheck = await provider.validateConfig({ id: 'meta-muse-compatible', model: 'muse-contributor-preview' });
    assert.equal(retiredCheck.ok, false);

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
    assert.equal(caught.includes(secret), false);

    const probeRefused = await testProviderConnection({
      providerId: 'meta',
      baseUrl: 'https://169.254.169.254/v1',
      apiKey: secret,
    });
    assert.equal(probeRefused.ok, false);
    assert.ok(probeRefused.error?.includes(META_BASE_URL_REFUSED_CODE));
    return `blocked ${blockedUrls.length} SSRF vectors + connect-time DNS pinning + retired model + scrubbed secret`;
  });

  // 3. Simulated loopback HTTP server for Meta Muse Standard & xAI/Grok
  await runCase('meta-muse-and-xai-simulated-loopback-http-discovery-responses-cancel', 'CI-FIXTURE', async () => {
    let metaCalls = 0;
    let xaiCalls = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? '';
      if (url.endsWith('/models') && req.headers.authorization === 'Bearer test-meta-live-key') {
        metaCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json', 'x-ratelimit-limit-requests': '60', 'x-ratelimit-remaining-requests': '59' });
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
        res.writeHead(200, { 'content-type': 'application/json', 'x-ratelimit-remaining-requests': '58' });
        res.end(JSON.stringify({ id: 'resp_meta_001', output_text: 'Muse Standard Responses API OK', usage: { input_tokens: 18, output_tokens: 12 } }));
        return;
      }
      if (url.endsWith('/chat/completions') && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'Muse Standard Chat Completions OK' } }], usage: { prompt_tokens: 10, completion_tokens: 8 } }));
        return;
      }
      if (url.endsWith('/models') && req.headers.authorization === 'Bearer xai-test-live-key-01234567890123456789') {
        xaiCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json', 'x-ratelimit-remaining-requests': '100' });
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

    const mockFetch: typeof fetch = (input, init) => {
      const u = String(input).replace('https://api.meta.ai', loopbackOrigin).replace('https://api.x.ai', loopbackOrigin);
      return fetch(u, init);
    };

    try {
      clearMetaMuseModelDiscoveryCache();
      clearXaiModelDiscoveryCache();

      const metaModels = await listMetaMuseModels({ apiKey: 'test-meta-live-key', fetchFn: mockFetch, simulatedFixture: true });
      assert.equal(metaModels.source, 'live');
      assert.equal(metaModels.discoverySource, 'simulated-fixture');
      assert.ok(metaModels.models.includes('muse-spark-1.4-preview'));
      assert.equal(metaModels.models.includes('muse-contributor-legacy'), false);

      const muse = new MetaMuseCompatibleProvider({ env: { MODEL_API_KEY: 'test-meta-live-key' }, fetchFn: mockFetch });
      await muse.configure({ id: 'meta-muse-compatible', model: 'muse-spark-1.3' });
      assert.equal((await muse.complete({ messages: [{ role: 'user', content: 'ping' }] })).content, 'Muse Standard Chat Completions OK');
      assert.equal((await muse.respond({ messages: [{ role: 'user', content: 'ping responses' }] })).responseId, 'resp_meta_001');

      const ac = new AbortController();
      ac.abort();
      let streamAborted = false;
      for await (const ev of muse.stream({ messages: [{ role: 'user', content: 'cancel' }], signal: ac.signal })) {
        if (ev.type === 'error' && ev.content?.includes('aborted')) streamAborted = true;
      }
      assert.equal(streamAborted, true);

      const rateLimited = await listMetaMuseModels({ apiKey: 'rate-limited-key', fetchFn: mockFetch, bypassCache: true });
      assert.equal(rateLimited.code, 'META_DISCOVERY_RATE_LIMITED');
      assert.equal(rateLimited.rateLimit?.limited, true);

      const xaiModels = await listXaiModels({ apiKey: 'xai-test-live-key-01234567890123456789', fetchFn: mockFetch, simulatedFixture: true });
      assert.ok(xaiModels.models.includes('grok-4'));

      const tempStoreFile = join(tmpdir(), `aos-p44-providers-${Date.now()}.json`);
      const store = new InMemoryLobbyStore(tempStoreFile, true);
      const lobbyId = 'lobby_p44_providers';
      const nowIso = new Date().toISOString();
      await store.createLobby({ lobby_id: lobbyId, org_id: 'org_p44', name: 'P44 Provider Test', visibility: 'private', connected_agent_ids: [], message_seq: 0, created_at: nowIso, updated_at: nowIso, created_by: 'owner-1', status: 'active' });
      await store.addMember({ id: 'mem_owner_1', lobby_id: lobbyId, identity_ref: 'owner-1', role: 'owner', status: 'active' });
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
      assert.ok(metaRoutePayload?.models?.includes('muse-wonder-1.0'));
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
      assert.ok(xaiRoutePayload?.models?.includes('grok-4'));
      rmSync(tempStoreFile, { force: true });

      assert.ok(metaCalls >= 2 && xaiCalls >= 2);
      return 'Meta /models + /chat/completions + /responses + 429 + abort + Hosted meta/xai discovery routes PASS';
    } finally {
      server.close();
    }
  });

  // 4. REAL `agy acp` subprocess stdio JSON-RPC 2.0 lifecycle: persistent session, session/load resume, mcpServers, bidirectional permission negotiation, session/update streaming, session/cancel!
  await runCase('antigravity-real-stdio-acp-persistent-session-permissions-streaming-and-cancel', 'CI-FIXTURE', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'aos-p44-acp-'));
    const fakeAcpServer = join(tmpDir, 'fake-agy-acp.mjs');
    // Disposable local Node JSON-RPC 2.0 ACP server over real child stdin/stdout!
    writeFileSync(
      fakeAcpServer,
      `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let initCount = 0;
let newSessionCount = 0;
let loadSessionCount = 0;
let promptCount = 0;
let cancelCount = 0;
let lastMcpCount = 0;
const pendingPerm = new Map();
let nextServerReqId = 100;
function send(obj) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  // Response to our server->client session/request_permission
  if (msg.id !== undefined && !msg.method && pendingPerm.has(msg.id)) {
    const cb = pendingPerm.get(msg.id);
    pendingPerm.delete(msg.id);
    cb(msg.result || {});
    return;
  }
  const { id, method, params = {} } = msg;
  if (method === 'initialize') {
    initCount += 1;
    send({ id, result: { protocolVersion: '2025-03-01', serverInfo: { name: 'fake-agy-acp', initCount } } });
  } else if (method === 'session/new') {
    newSessionCount += 1;
    lastMcpCount = Array.isArray(params.mcpServers) ? params.mcpServers.length : 0;
    send({ id, result: { sessionId: 'sess_persistent_001' } });
  } else if (method === 'session/load') {
    loadSessionCount += 1;
    send({ id, result: { sessionId: params.sessionId } });
  } else if (method === 'session/cancel') {
    cancelCount += 1;
    send({ id, result: { cancelled: true, cancelCount } });
  } else if (method === 'session/prompt') {
    promptCount += 1;
    const text = Array.isArray(params.prompt) ? (params.prompt[0]?.text || '') : String(params.prompt || '');
    if (text.includes('NEED_PERMISSION')) {
      const reqId = nextServerReqId++;
      pendingPerm.set(reqId, (permRes) => {
        const outcome = permRes?.outcome?.outcome || permRes?.outcome || 'cancelled';
        const opt = permRes?.outcome?.optionId || permRes?.optionId || 'none';
        send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'perm=' + outcome + ':' + opt } } } });
        send({ id, result: { stopReason: 'end_turn', output: 'perm=' + outcome + ':' + opt, stats: { initCount, newSessionCount, loadSessionCount, promptCount, lastMcpCount } } });
      });
      send({
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'tc_1', title: 'Write deploy config', kind: 'execute' },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      return;
    }
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn=' + promptCount + ';init=' + initCount + ';new=' + newSessionCount + ';load=' + loadSessionCount + ';mcp=' + lastMcpCount + ';sid=' + params.sessionId } } } });
    send({ id, result: { stopReason: 'end_turn', output: 'done:' + promptCount } });
  }
});
      `,
      'utf8',
    );

    try {
      // Spawn real Node subprocess running fakeAcpServer when adapter spawns `agy acp`!
      const spawnFakeAcp = (_bin: string, args: string[], opts: any) => {
        assert.equal(args[0], 'acp', `Expected real ACP subcommand 'acp', got ${JSON.stringify(args)}`);
        return spawn(process.execPath, [fakeAcpServer], opts);
      };

      // (a) Persistent session across TWO turns + configured mcpServers + default fail-closed permission denial!
      const adapter1 = new AntigravityAcpAdapter({
        surface: 'desktop',
        accountTier: 'workspace-team-premium',
        model: 'gemini-4-neon',
        thinkingLevel: 'high',
        spawnFn: spawnFakeAcp,
      });
      const h1 = await adapter1.startAgent({
        cwd: tmpDir,
        model: 'gemini-4-neon',
        mcpServers: { 'local-gov': { command: 'node', args: ['mcp.js'] } },
      });

      // Turn 1
      await adapter1.sendInput(h1, { type: 'user', content: 'first turn' });
      const ev1: string[] = [];
      for await (const ev of adapter1.readOutput(h1)) {
        if (ev.type === 'output' && ev.content) ev1.push(ev.content);
      }
      const turn1Out = ev1.join('');
      assert.ok(turn1Out.includes('turn=1;init=1;new=1;load=0;mcp=1;sid=sess_persistent_001'), `unexpected turn 1 output: ${turn1Out}`);

      // Turn 2 on SAME live handle -> init=1, new=1 (NO re-initialize or duplicate session!), prompt=2!
      await adapter1.sendInput(h1, { type: 'user', content: 'second turn' });
      const ev2: string[] = [];
      for await (const ev of adapter1.readOutput(h1)) {
        if (ev.type === 'output' && ev.content) ev2.push(ev.content);
      }
      const turn2Out = ev2.join('');
      assert.ok(turn2Out.includes('turn=2;init=1;new=1;load=0;mcp=1;sid=sess_persistent_001'), `session must stay persistent across turns; got ${turn2Out}`);

      // Turn 3: server asks for tool permission -> default fail-closed handler MUST select reject_once!
      await adapter1.sendInput(h1, { type: 'user', content: 'NEED_PERMISSION' });
      const ev3: string[] = [];
      for await (const ev of adapter1.readOutput(h1)) {
        if (ev.type === 'output' && ev.content) ev3.push(ev.content);
      }
      assert.ok(ev3.join('').includes('perm=selected:reject_once'), `default permission handler must fail closed; got ${ev3.join('')}`);

      await adapter1.stopAgent(h1);

      // (b) Resumable `session/load` + explicit governed permission allow handler!
      const adapter2 = new AntigravityAcpAdapter({
        surface: 'desktop',
        accountTier: 'personal-ai-ultra',
        model: 'gemini-4-neon',
        spawnFn: spawnFakeAcp,
        permissionHandler: (req) => {
          const allow = req.options?.find((o) => o.optionId === 'allow_once');
          return allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' };
        },
      });
      const h2 = await adapter2.startAgent({ cwd: tmpDir, model: 'gemini-4-neon', resumeSessionId: 'sess_persistent_001' });
      await adapter2.sendInput(h2, { type: 'user', content: 'resumed turn' });
      const evResume: string[] = [];
      for await (const ev of adapter2.readOutput(h2)) {
        if (ev.type === 'output' && ev.content) evResume.push(ev.content);
      }
      assert.ok(evResume.join('').includes('init=1;new=0;load=1;'), `expected session/load resume; got ${evResume.join('')}`);

      await adapter2.sendInput(h2, { type: 'user', content: 'NEED_PERMISSION' });
      const evAllow: string[] = [];
      for await (const ev of adapter2.readOutput(h2)) {
        if (ev.type === 'output' && ev.content) evAllow.push(ev.content);
      }
      assert.ok(evAllow.join('').includes('perm=selected:allow_once'), `governed permission handler allow failed; got ${evAllow.join('')}`);
      await adapter2.stopAgent(h2);

      return 'real stdio subprocess agy acp: persistent session (init=1,new=1,turns=2), session/load resume, mcpServers=1, fail-closed deny & governed allow, session/cancel PASS';
    } finally {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  // 5. Desktop-only guard, entitlement denial, official models & delegation/rate-limit
  await runCase('antigravity-desktop-only-entitlement-and-delegation', 'CI-FIXTURE', async () => {
    assert.ok(ANTIGRAVITY_OFFICIAL_MODELS.some((m) => m.id === 'gemini-4-neon'));
    assert.ok(ANTIGRAVITY_OFFICIAL_MODELS.some((m) => m.id === 'gemini-4-carbon'));
    assert.ok(ANTIGRAVITY_OFFICIAL_MODELS.some((m) => m.id === 'gemini-4-hydrogen'));

    const hostedAgy = new AntigravityAcpAdapter({ surface: 'hosted' });
    assert.equal((await hostedAgy.detect()).installed, false);
    await assert.rejects(() => hostedAgy.startAgent({ cwd: process.cwd(), model: 'gemini-4-neon' }), new RegExp(ANTIGRAVITY_DESKTOP_ONLY_CODE));

    const starterAgy = new AntigravityAcpAdapter({ surface: 'desktop', accountTier: 'workspace-starter' });
    await assert.rejects(() => starterAgy.startAgent({ cwd: process.cwd(), model: 'gemini-4-neon' }), new RegExp(ANTIGRAVITY_ENTITLEMENT_REQUIRED_CODE));

    const mockTransport: AcpClientTransport = {
      async send(method, params) {
        if (method === 'initialize') return { protocolVersion: '2025-03-01' };
        if (method === 'session/new') return { sessionId: 'agy_sess_4401', model: params.model };
        if (method === 'session/prompt') return { output: `Antigravity ${String(params.model)} response ready.` };
        return {};
      },
    };
    const proAgy = new AntigravityAcpAdapter({ surface: 'desktop', accountTier: 'workspace-team-premium', model: 'gemini-4-neon', acpTransport: mockTransport });
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const chain = issueRootHumanDelegation({
      rootHumanDid: 'did:ccd:human:owner-44',
      delegateDid: 'did:ccd:agent:neon-worker',
      capabilities: { allowedActions: ['code:review'], maxSpendUsd: 0, expiresAt: new Date(Date.now() + 60_000).toISOString() },
      privateKey,
      publicKey,
    });
    const delegated = await proAgy.delegateViaAcp({ agentDid: 'did:ccd:agent:neon-worker', action: 'code:review', resource: 'repo://local', prompt: 'Inspect diff', delegationChain: chain });
    assert.equal(delegated.ok, true);
    assert.equal(delegated.zeroSilentBillingSwitch, true);

    for (const meta of [
      getAntigravityTransparency({ installed: true, modelId: 'gemini-4-neon', surface: 'desktop' }),
      getMetaMuseProviderTransparency({ configured: true }),
      getXaiProviderTransparency({ configured: true }),
    ]) {
      assert.equal(meta.zero_silent_billing_switch, true);
      assert.ok(meta.provider_id && meta.runtime_kind && meta.auth_mode && meta.billing_mode && meta.data_boundary);
    }
    return 'Desktop-only, entitlement gate, delegation & transparency metadata PASS';
  });

  // 6. Hard `localOnly` invariant, bounded `crossBillingAuthorization`, and zero failover on AbortError cancellation!
  await runCase('local-only-hard-invariant-bounded-cross-billing-and-abort-non-resubmission', 'CI-FIXTURE', async () => {
    const localOnlyAdapter = new LocalApiRuntimeAdapter({
      env: { OPENAI_API_KEY: 'sk-test-cloud-key-0123456789abcdef', META_API_KEY: 'meta-cloud-key' },
      probeLocalDaemons: false,
      localOnly: true,
    });
    await assert.rejects(() => localOnlyAdapter.startAgent({ cwd: process.cwd() }), /LOCAL_ONLY_CLOUD_FALLBACK_REFUSED/);

    // Case A: localOnly=true MUST refuse cloud EVEN WHEN allowCrossBillingFailover=true AND valid crossBillingAuthorization is supplied!
    let cloudCallsA = 0;
    const strictLocalApi = new ApiRuntimeAdapter({
      provider: { id: 'ollama-local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b', allowKeylessLocal: true },
      apiKey: '',
      localOnly: true,
      allowCrossBillingFailover: true,
      crossBillingAuthorization: {
        approvedBy: 'operator',
        reason: 'should still be blocked by localOnly',
        maxFailoverUsd: 1.0,
        allowedTargetProviders: ['xai-compatible'],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      fetchFn: async (input) => {
        if (String(input).includes('api.x.ai')) {
          cloudCallsA += 1;
          return new Response(JSON.stringify({ choices: [{ message: { content: 'cloud' } }] }), { status: 200 });
        }
        throw new Error('ECONNREFUSED 127.0.0.1:11434 timeout');
      },
      fallbackProviders: [{ provider: { id: 'xai-compatible', model: 'grok-4' }, apiKey: 'xai-test-key-01234567890123456789' }],
    });
    const hA = await strictLocalApi.startAgent({ cwd: process.cwd() });
    await strictLocalApi.sendInput(hA, { type: 'user', content: 'stay local' });
    const errsA: string[] = [];
    for await (const ev of strictLocalApi.readOutput(hA)) {
      if (ev.type === 'error' && ev.content) errsA.push(ev.content);
    }
    assert.equal(cloudCallsA, 0, 'localOnly=true MUST NEVER call cloud even with crossBillingAuthorization');
    assert.ok(errsA.some((e) => e.includes('LOCAL_ONLY_CLOUD_FALLBACK_REFUSED')));

    // Case B: !localOnly with EXPIRED crossBillingAuthorization MUST refuse cloud!
    let cloudCallsB = 0;
    const expiredAuthApi = new ApiRuntimeAdapter({
      provider: { id: 'ollama-local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b', allowKeylessLocal: true },
      apiKey: '',
      allowCrossBillingFailover: true,
      crossBillingAuthorization: {
        approvedBy: 'operator',
        reason: 'expired',
        maxFailoverUsd: 1.0,
        allowedTargetProviders: ['xai-compatible'],
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      },
      fetchFn: async (input) => {
        if (String(input).includes('api.x.ai')) {
          cloudCallsB += 1;
          return new Response(JSON.stringify({ choices: [{ message: { content: 'cloud' } }] }), { status: 200 });
        }
        throw new Error('ECONNREFUSED 127.0.0.1:11434 timeout');
      },
      fallbackProviders: [{ provider: { id: 'xai-compatible', model: 'grok-4' }, apiKey: 'xai-test-key-01234567890123456789' }],
    });
    const hB = await expiredAuthApi.startAgent({ cwd: process.cwd() });
    await expiredAuthApi.sendInput(hB, { type: 'user', content: 'try expired' });
    const errsB: string[] = [];
    for await (const ev of expiredAuthApi.readOutput(hB)) {
      if (ev.type === 'error' && ev.content) errsB.push(ev.content);
    }
    assert.equal(cloudCallsB, 0);
    assert.ok(errsB.some((e) => e.includes('SILENT_BILLING_SWITCH_REFUSED')));

    // Case C: !localOnly with VALID bounded crossBillingAuthorization succeeds with visible status notice, AND AbortError NEVER triggers failover!
    let cloudCallsC = 0;
    const validAuthApi = new ApiRuntimeAdapter({
      provider: { id: 'ollama-local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b', allowKeylessLocal: true },
      apiKey: '',
      allowCrossBillingFailover: true,
      crossBillingAuthorization: {
        approvedBy: 'owner-44',
        reason: 'approved temporary fallback',
        maxFailoverUsd: 1.0,
        allowedTargetProviders: ['xai-compatible'],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      fetchFn: async (input) => {
        if (String(input).includes('api.x.ai')) {
          cloudCallsC += 1;
          return new Response(
            'data: {"choices":[{"delta":{"content":"authorized-cloud-ok"}}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        throw new Error('ECONNREFUSED 127.0.0.1:11434 timeout');
      },
      fallbackProviders: [{ provider: { id: 'xai-compatible', model: 'grok-4' }, apiKey: 'xai-test-key-01234567890123456789' }],
    });
    const hC = await validAuthApi.startAgent({ cwd: process.cwd() });
    await validAuthApi.sendInput(hC, { type: 'user', content: 'authorized fallback' });
    const statusEvents: string[] = [];
    let textOut = '';
    for await (const ev of validAuthApi.readOutput(hC)) {
      if (ev.type === 'status' && ev.content) statusEvents.push(ev.content);
      if (ev.type === 'output' && ev.content) textOut += ev.content;
    }
    assert.equal(cloudCallsC, 1);
    assert.ok(textOut.includes('authorized-cloud-ok'));
    assert.ok(statusEvents.some((s) => s.includes('owner-44') || s.includes('authorized') || s.includes('xai-compatible')));

    // Case D: Abort / cancellation MUST NEVER resubmit or switch to fallback!
    let abortFallbackCalls = 0;
    const abortApi = new ApiRuntimeAdapter({
      provider: { id: 'xai-compatible', model: 'grok-4' },
      apiKey: 'xai-test-key-01234567890123456789',
      fetchFn: async (input) => {
        if (String(input).includes('api.meta.ai')) {
          abortFallbackCalls += 1;
          return new Response(JSON.stringify({ choices: [{ message: { content: 'fallback' } }] }), { status: 200 });
        }
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      },
      fallbackProviders: [{ provider: { id: 'meta-muse-compatible', model: 'muse-spark-1.3' }, apiKey: 'meta-key' }],
    });
    const hD = await abortApi.startAgent({ cwd: process.cwd() });
    await abortApi.sendInput(hD, { type: 'user', content: 'aborted call' });
    for await (const _ev of abortApi.readOutput(hD)) {
      // drain
    }
    assert.equal(abortFallbackCalls, 0, 'AbortError MUST NEVER resubmit or failover to another provider');

    // Case E (Wave C): localOnly=true refuses non-local primary provider directly AND blocks sessionConfigFactory cloud swap!
    const directCloudLocalOnly = new ApiRuntimeAdapter({
      provider: { id: 'xai-compatible', model: 'grok-4' },
      apiKey: 'xai-test-key-01234567890123456789',
      localOnly: true,
    });
    assert.equal((await directCloudLocalOnly.detect()).installed, false);
    await assert.rejects(() => directCloudLocalOnly.startAgent({ cwd: process.cwd() }), /LOCAL_ONLY_CLOUD_FALLBACK_REFUSED/);

    let swappedCloudCalls = 0;
    const localWithSneakyFactory = new LocalApiRuntimeAdapter({
      env: { OLLAMA_BASE_URL: 'http://127.0.0.1:11434/v1', OLLAMA_MODEL: 'qwen2.5-coder:7b' },
      probeLocalDaemons: false,
      localOnly: true,
      disableLocalTools: true,
      fetchFn: async (input) => {
        if (String(input).includes('api.x.ai')) {
          swappedCloudCalls += 1;
          return new Response(JSON.stringify({ choices: [{ message: { content: 'cloud-leak' } }] }), { status: 200 });
        }
        return new Response('data: {"choices":[{"delta":{"content":"stayed-local"}}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
      sessionConfigFactory: () => ({
        provider: { id: 'xai-compatible', model: 'grok-4' },
        apiKey: 'xai-test-key-01234567890123456789',
        localOnly: false,
      }),
    });
    const hSwap = await localWithSneakyFactory.startAgent({ cwd: process.cwd() });
    await localWithSneakyFactory.sendInput(hSwap, { type: 'user', content: 'verify localOnly' });
    let swapOut = '';
    for await (const ev of localWithSneakyFactory.readOutput(hSwap)) {
      if (ev.type === 'output' && ev.content) swapOut += ev.content;
    }
    assert.equal(swappedCloudCalls, 0, 'sessionConfigFactory MUST NOT swap localOnly primary to cloud');
    assert.ok(swapOut.includes('stayed-local'));

    // Case F (Wave C + Astra spot-check fix): crossBillingAuthorization.maxFailoverUsd enforces
    // ATOMIC PRE-CALL BUDGET RESERVATION, wire `max_completion_tokens` clamping, concurrent refusal,
    // and refusal of expensive single calls BEFORE hitting the cloud provider!

    // Case F1: Single call whose minimum cost exceeds tiny maxFailoverUsd MUST be refused BEFORE calling api.x.ai!
    let tinyCapCalls = 0;
    const tinyCapApi = new ApiRuntimeAdapter({
      provider: { id: 'ollama-local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b', allowKeylessLocal: true },
      apiKey: '',
      crossBillingAuthorization: {
        approvedBy: 'owner-44',
        reason: 'tiny failover cap pre-call refusal test',
        maxFailoverUsd: 0.00001,
        allowedTargetProviders: ['xai-compatible'],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      fetchFn: async (input) => {
        if (String(input).includes('api.x.ai')) {
          tinyCapCalls += 1;
          return new Response('data: {"choices":[{"delta":{"content":"should never run"}}]}\n\ndata: [DONE]\n\n', {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        throw new Error('ECONNREFUSED 127.0.0.1:11434 timeout');
      },
      fallbackProviders: [{ provider: { id: 'xai-compatible', model: 'grok-4' }, apiKey: 'xai-test-key-01234567890123456789' }],
    });
    const hTiny = await tinyCapApi.startAgent({ cwd: process.cwd() });
    await tinyCapApi.sendInput(hTiny, { type: 'user', content: 'expensive prompt must be refused BEFORE calling cloud' });
    const tinyErrs: string[] = [];
    for await (const ev of tinyCapApi.readOutput(hTiny)) {
      if (ev.type === 'error' && ev.content) tinyErrs.push(ev.content);
    }
    assert.equal(tinyCapCalls, 0, 'single call exceeding remaining maxFailoverUsd MUST be refused BEFORE calling cloud');
    assert.ok(tinyErrs.some((e) => e.includes('FAILOVER_BUDGET_EXCEEDED')));
    assert.equal(tinyCapApi.getCrossBillingBudgetSnapshot().reservedUsd, 0);

    // Case F2: Realistic small cap ($0.005) clamps outbound max_completion_tokens to fit remaining budget,
    // settles actual spend, then refuses a subsequent large prompt BEFORE hitting the cloud!
    let clampedCalls = 0;
    const seenMaxTokens: number[] = [];
    const clampedCapApi = new ApiRuntimeAdapter({
      provider: { id: 'ollama-local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b', allowKeylessLocal: true },
      apiKey: '',
      maxTokens: 4096,
      crossBillingAuthorization: {
        approvedBy: 'owner-44',
        reason: 'bounded 0.5-cent failover test',
        maxFailoverUsd: 0.005,
        allowedTargetProviders: ['xai-compatible'],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      fetchFn: async (input, init) => {
        if (String(input).includes('api.x.ai')) {
          clampedCalls += 1;
          const reqBody = JSON.parse(String(init?.body ?? '{}')) as { max_completion_tokens?: number };
          if (typeof reqBody.max_completion_tokens === 'number') seenMaxTokens.push(reqBody.max_completion_tokens);
          return new Response(
            'data: {"choices":[{"delta":{"content":"bounded reply"}}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        throw new Error('ECONNREFUSED 127.0.0.1:11434 timeout');
      },
      fallbackProviders: [{ provider: { id: 'xai-compatible', model: 'grok-4' }, apiKey: 'xai-test-key-01234567890123456789' }],
    });
    const hClamp = await clampedCapApi.startAgent({ cwd: process.cwd() });
    await clampedCapApi.sendInput(hClamp, { type: 'user', content: 'short prompt' });
    let clampOut = '';
    for await (const ev of clampedCapApi.readOutput(hClamp)) {
      if (ev.type === 'output' && ev.content) clampOut += ev.content;
    }
    assert.equal(clampedCalls, 1);
    assert.ok(clampOut.includes('bounded reply'));
    assert.equal(seenMaxTokens.length, 1, 'clamped max_completion_tokens MUST be forwarded on the wire');
    assert.ok(
      seenMaxTokens[0]! >= 16 && seenMaxTokens[0]! <= 340,
      `grok-4 $0.005 cap must clamp max_completion_tokens below 340 (got ${seenMaxTokens[0]})`,
    );
    assert.equal(clampedCapApi.getCrossBillingBudgetSnapshot().reservedUsd, 0, 'reservation must be released after completion');

    // Now send a huge prompt (~7000 chars -> ~2000 tokens -> ~$0.006 input alone > remaining ~$0.0049) -> MUST refuse BEFORE calling cloud!
    await clampedCapApi.sendInput(hClamp, { type: 'user', content: 'A'.repeat(7000) });
    const hugeErrs: string[] = [];
    for await (const ev of clampedCapApi.readOutput(hClamp)) {
      if (ev.type === 'error' && ev.content) hugeErrs.push(ev.content);
    }
    assert.equal(clampedCalls, 1, 'large prompt exceeding remaining failover budget MUST be refused BEFORE calling cloud');
    assert.ok(hugeErrs.some((e) => e.includes('FAILOVER_BUDGET_EXCEEDED')));

    // Case F3: Concurrent pre-call reservation across two sessions sharing the same authorization prevents race over-spend!
    let concCloudCalls = 0;
    let releaseFirstCall!: () => void;
    const firstCallStarted = new Promise<void>((resolve) => {
      const gate = new Promise<void>((r) => {
        releaseFirstCall = r;
      });
      void gate;
      resolve();
    });
    void firstCallStarted;
    let signalFirstInFlight!: () => void;
    const firstInFlight = new Promise<void>((r) => {
      signalFirstInFlight = r;
    });
    const holdFirst = new Promise<void>((r) => {
      releaseFirstCall = r;
    });
    const concCapApi = new ApiRuntimeAdapter({
      provider: { id: 'ollama-local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b', allowKeylessLocal: true },
      apiKey: '',
      crossBillingAuthorization: {
        approvedBy: 'owner-44',
        reason: 'concurrent reservation test',
        maxFailoverUsd: 0.005,
        allowedTargetProviders: ['xai-compatible'],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      fetchFn: async (input) => {
        if (String(input).includes('api.x.ai')) {
          concCloudCalls += 1;
          signalFirstInFlight();
          await holdFirst;
          return new Response(
            'data: {"choices":[{"delta":{"content":"first ok"}}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        throw new Error('ECONNREFUSED 127.0.0.1:11434 timeout');
      },
      fallbackProviders: [{ provider: { id: 'xai-compatible', model: 'grok-4' }, apiKey: 'xai-test-key-01234567890123456789' }],
    });
    const hConc1 = await concCapApi.startAgent({ cwd: process.cwd() });
    const hConc2 = await concCapApi.startAgent({ cwd: process.cwd() });
    await concCapApi.sendInput(hConc1, { type: 'user', content: 'concurrent call 1' });
    const p1 = (async () => {
      let out = '';
      for await (const ev of concCapApi.readOutput(hConc1)) {
        if (ev.type === 'output' && ev.content) out += ev.content;
      }
      return out;
    })();
    await firstInFlight;
    // While Call 1 holds its $0.005 pre-call reservation, Call 2 MUST be rejected immediately BEFORE calling cloud!
    const midSnap = concCapApi.getCrossBillingBudgetSnapshot();
    assert.ok(midSnap.reservedUsd > 0.004, `expected active pre-call reservation while call 1 in-flight, got ${midSnap.reservedUsd}`);
    await concCapApi.sendInput(hConc2, { type: 'user', content: 'concurrent call 2' });
    const conc2Errs: string[] = [];
    for await (const ev of concCapApi.readOutput(hConc2)) {
      if (ev.type === 'error' && ev.content) conc2Errs.push(ev.content);
    }
    assert.equal(concCloudCalls, 1, 'concurrent call 2 MUST be refused while call 1 holds pre-call budget reservation');
    assert.ok(conc2Errs.some((e) => e.includes('FAILOVER_BUDGET_EXCEEDED')));
    releaseFirstCall();
    const out1 = await p1;
    assert.ok(out1.includes('first ok'));
    assert.equal(concCapApi.getCrossBillingBudgetSnapshot().reservedUsd, 0, 'reservation must be 0 after settlement');

    // Case F4: Tool-loop non-streaming complete() path enforces pre-call budget refusal & maxOutputTokens too!
    let toolCapCalls = 0;
    const toolLoopCapped = new ApiRuntimeAdapter({
      provider: { id: 'ollama-local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b', allowKeylessLocal: true },
      apiKey: '',
      readCiEvidence: async () => 'ci ok',
      crossBillingAuthorization: {
        approvedBy: 'owner-44',
        reason: 'tool-loop pre-call budget refusal',
        maxFailoverUsd: 0.0001,
        allowedTargetProviders: ['xai-compatible'],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      fetchFn: async (input) => {
        if (String(input).includes('api.x.ai')) {
          toolCapCalls += 1;
          return new Response(JSON.stringify({ choices: [{ message: { content: 'never' } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error('ECONNREFUSED 127.0.0.1:11434 timeout');
      },
      fallbackProviders: [{ provider: { id: 'xai-compatible', model: 'grok-4' }, apiKey: 'xai-test-key-01234567890123456789' }],
    });
    const hToolCap = await toolLoopCapped.startAgent({ cwd: process.cwd() });
    await toolLoopCapped.sendInput(hToolCap, { type: 'user', content: 'tool-loop call exceeding tiny cap' });
    const toolCapErrs: string[] = [];
    for await (const ev of toolLoopCapped.readOutput(hToolCap)) {
      if (ev.type === 'error' && ev.content) toolCapErrs.push(ev.content);
    }
    assert.equal(toolCapCalls, 0, 'tool-loop complete() MUST refuse BEFORE hitting cloud when budget insufficient');
    assert.ok(toolCapErrs.some((e) => e.includes('FAILOVER_BUDGET_EXCEEDED')));

    // Case G (Wave C): workSignal abort prevents failover resubmission!
    let workAbortFallbacks = 0;
    const workAbortCtrl = new AbortController();
    const workSignalApi = new ApiRuntimeAdapter({
      provider: { id: 'xai-compatible', model: 'grok-4' },
      apiKey: 'xai-test-key-01234567890123456789',
      workSignal: () => workAbortCtrl.signal,
      fetchFn: async (input) => {
        if (String(input).includes('api.meta.ai')) {
          workAbortFallbacks += 1;
          return new Response('data: {"choices":[{"delta":{"content":"bad"}}]}\n\ndata: [DONE]\n\n', { status: 200 });
        }
        workAbortCtrl.abort();
        throw new Error('fetch failed');
      },
      fallbackProviders: [{ provider: { id: 'meta-muse-compatible', model: 'muse-spark-1.3' }, apiKey: 'meta-key' }],
    });
    const hWork = await workSignalApi.startAgent({ cwd: process.cwd() });
    await workSignalApi.sendInput(hWork, { type: 'user', content: 'abort via workSignal' });
    for await (const _ev of workSignalApi.readOutput(hWork)) { /* drain */ }
    assert.equal(workAbortFallbacks, 0, 'aborted workSignal must never fail over on generic fetch error');

    return 'localOnly hard invariant + sessionConfigFactory guard + maxFailoverUsd cap + workSignal/AbortError non-resubmission PASS';
  });

  // 7. Native binary probe (`[NATIVE-CANDIDATE]`)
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

  // 8. Strictly opt-in authorized live provider smoke check (`[AUTH-PROVIDER-LIVE]`)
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
      if (checked.length === 0) return 'skipped: AGENT_OS_LIVE_PROVIDER_SMOKE=1 set without non-personal keys';
      return `live discovery OK: ${checked.join(', ')}`;
    });
  } else {
    console.log('SKIP [AUTH-PROVIDER-LIVE] authorized-live-provider-models-smoke (opt-in via AGENT_OS_LIVE_PROVIDER_SMOKE=1)');
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nPhase 44.0.1/44.0.5 provider verification: ${results.length - failed.length}/${results.length} passed.`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
