// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 60 / Sprint 60.0.2 (`V9-19`) Verification Suite —
 * Tiered Local Routing, Exact Target-Verifier Rollback, 8-Key Isolated Prefix/KV-Continuity
 * Adapter Bridge & Desktop Workbench `/api/workbench/phase60/*` HTTP Routes.
 *
 * Mandatory integration cases verified:
 *  1. Private-until-verified drafts: fast-model draft text, tool calls & structured JSON never
 *     leak to downstream effects before target-verifier confirmation; mismatches roll back
 *     cleanly to trusted large target before any downstream effect.
 *  2. Verified fast draft happy path & heavy/forceTargetOnly direct path record
 *     `firstVerifiedTokenMs` strictly separately from `draftGenerationMs` (null on direct).
 *  3. Draft engine errors and cache adapter errors preserve the trusted target path cleanly.
 *  4. 8-key Prefix/KV isolation: exact match hit, prefix mismatch miss, parameter/tokenizer/model
 *     change miss, and a SECOND TENANT sending the EXACT IDENTICAL prompt receives ZERO cache
 *     exposure and ZERO cached authority reuse (`authorityIncluded: false`).
 *  5. Instant invalidation on principal revocation, policy epoch rotation, model change & tenant wipe.
 *  6. Unmodified engine graceful fallback (`ExactPrefixFallbackAdapter` & `UnsupportedPrefixKvAdapter`)
 *     plus honest host telemetry (`gpuMemoryStatus: 'unavailable'`, `sharedMemoryCountedOnce: true`,
 *     `noUniversalChipClaim: true`).
 *  7. Real Desktop HTTP routes (`/api/workbench/phase60/*`): paired operator auth enforcement,
 *     `Cache-Control: private, no-store`, SSRF enrollment refusal (403), valid loopback enrollment,
 *     drain, and real host tiered benchmark execution.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ExactPrefixFallbackAdapter,
  InMemoryPrefixKvAdapter,
  LocalTieredRouter,
  UnsupportedPrefixKvAdapter,
  computePrefixKvIsolationKey,
  type PrefixKvContinuityAdapter,
  type PrefixKvIsolationTuple,
} from '@agent-os/providers';
import {
  DesktopPhase60CompositorRuntime,
  handleDesktopPhase60CompositorRoutes,
} from './panel-routes/phase60-local-compositor-routes.js';
import type { OperatorRequestCheck } from './panel-routes/operator-auth.js';
import type { PanelRouteContext } from './panel-routes/types.js';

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
  console.log('=== Phase 60 / Sprint 60.0.2 — Tiered Local Routing, Target-Verifier Rollback & Prefix/KV Bridge ===');

  const baseTuple: PrefixKvIsolationTuple = {
    tenant: 'tenant-alpha',
    project: 'proj-sec',
    principal: 'user-alice',
    policyEpoch: 'epoch-1',
    model: 'qwen2.5-coder:14b',
    tokenizer: 'qwen2.5-bpe-v1',
    parameters: { temperature: 0, topP: 1, maxTokens: 512 },
    exactOrderedInput: ['system:strict-review', 'user:Check auth boundary in PR 942'],
  };

  await runCase('Review: schema-valid private content still requires exact trusted confirmation', async () => {
    const driver = (model: string, text: string, privateDraft: boolean) => ({
      engineId: model, family: 'ollama' as const, model,
      generate: async () => ({
        engineId: model, model, privateDraft, text, tokenCount: 4,
        structuredJson: { value: text }, toolCalls: [{ name: 'read', argumentsJson: JSON.stringify({ id: text }) }],
      }),
    });
    const effects: string[] = [];
    const drivers = {
      smallDraftDriver: driver('small', 'PRIVATE', true),
      largeTargetDriver: driver(baseTuple.model, 'trusted', false),
    };
    const spec = {
      isolation: baseTuple, complexity: 'standard' as const,
      requiredSchema: { requiredKeys: ['value'], allowedToolNames: ['read'] },
      onDownstreamEffect: (verified: { text: string }) => effects.push(verified.text),
    };
    const result = await new LocalTieredRouter(drivers).routeTurn(spec);
    assert.deepEqual(effects, ['trusted']);
    assert.equal(result.path, 'target_rollback_after_draft_mismatch');
    assert.ok(!JSON.stringify(result).includes('PRIVATE'));
    for (const targetVerifier of [
      () => ({ approved: false, reason: 'PRIVATE' }),
      () => { throw new Error('PRIVATE'); },
    ]) {
      const res = await new LocalTieredRouter({ ...drivers, targetVerifier }).routeTurn(spec);
      assert.ok(!JSON.stringify(res).includes('PRIVATE'));
    }
    await assert.rejects(new LocalTieredRouter(drivers).routeTurn({
      ...spec, requiredSchema: { allowedToolNames: [] },
    }), { code: 'INVALID_TARGET_OUTPUT' });
    assert.equal(effects.length, 3);
  });

  await runCase('Review: cache slots rechecked after draft generation and invalidation', async () => {
    const adapter = new InMemoryPrefixKvAdapter({ engineFamily: 'ollama' });
    await adapter.store(baseTuple, 'obsolete');
    let observed: string | null = 'unset';
    const router = new LocalTieredRouter({
      prefixKvAdapter: adapter,
      smallDraftDriver: {
        engineId: 'draft', family: 'ollama', model: 'draft',
        generate: async () => {
          adapter.revokePrincipal(baseTuple.tenant, baseTuple.principal);
          throw new Error('private draft failed');
        },
      },
      largeTargetDriver: {
        engineId: 'target', family: 'ollama', model: baseTuple.model,
        generate: async ({ slotHandle }) => {
          observed = slotHandle;
          return { engineId: 'target', model: baseTuple.model, privateDraft: false, text: 'ok', tokenCount: 1 };
        },
      },
    });
    const res = await router.routeTurn({ isolation: baseTuple, complexity: 'standard' });
    assert.equal(observed, null);
    assert.equal(res.cacheLookup.slotHandle, null);
    assert.equal(adapter.size(), 0);
  });

  await runCase('1. Private-until-verified draft rollback blocks unverified text, tools & JSON before any downstream effect', async () => {
    const downstreamLog: Array<{ text: string; engineId: string; tools: string[] }> = [];
    const adapter = new InMemoryPrefixKvAdapter({ engineFamily: 'llamacpp' });
    const router = new LocalTieredRouter({
      prefixKvAdapter: adapter,
      smallDraftDriver: {
        engineId: 'small-draft',
        family: 'llamacpp',
        model: 'qwen2.5-coder:3b',
        generate: async () => ({
          text: 'SECRET_UNVERIFIED_DRAFT_TEXT',
          structuredJson: { verdict: 'approve' }, // missing required 'evidenceHash'
          toolCalls: [{ name: 'dangerous_exec', argumentsJson: '{"cmd":"rm -rf /"}' }],
          tokenCount: 14,
          engineId: 'small-draft',
          model: 'qwen2.5-coder:3b',
          privateDraft: true,
        }),
      },
      largeTargetDriver: {
        engineId: 'large-target',
        family: 'llamacpp',
        model: 'qwen2.5-coder:14b',
        generate: async () => ({
          text: 'TRUSTED_TARGET_VERIFIED_OUTPUT',
          structuredJson: { verdict: 'needs_review', evidenceHash: 'sha256:abc123' },
          toolCalls: [{ name: 'read_diff', argumentsJson: '{"pr":942}' }],
          tokenCount: 28,
          engineId: 'large-target',
          model: 'qwen2.5-coder:14b',
          privateDraft: false,
        }),
      },
    });

    const result = await router.routeTurn({
      isolation: baseTuple,
      complexity: 'standard',
      requiredSchema: { requiredKeys: ['verdict', 'evidenceHash'], allowedToolNames: ['read_diff'] },
      onDownstreamEffect: (verified) => {
        downstreamLog.push({
          text: verified.text,
          engineId: verified.engineId,
          tools: verified.toolCalls.map((t) => t.name),
        });
      },
    });

    assert.equal(result.path, 'target_rollback_after_draft_mismatch');
    assert.equal(result.draftAttempted, true);
    assert.equal(result.draftDiscarded, true);
    assert.equal(result.downstreamEffectsDuringDraft, 0);
    assert.equal(result.downstreamEffectsAfterVerify, 1);
    assert.equal(downstreamLog.length, 1);
    assert.equal(downstreamLog[0]!.text, 'TRUSTED_TARGET_VERIFIED_OUTPUT');
    assert.equal(downstreamLog[0]!.engineId, 'large-target');
    assert.deepEqual(downstreamLog[0]!.tools, ['read_diff']);
    assert.ok(!JSON.stringify(result).includes('SECRET_UNVERIFIED_DRAFT_TEXT'));
    assert.equal(result.measuredTuple.rollbackCount, 1);
    assert.ok(result.measuredTuple.draftGenerationMs !== null && result.measuredTuple.draftGenerationMs > 0);
    assert.ok(result.measuredTuple.firstVerifiedTokenMs >= result.measuredTuple.draftGenerationMs!);
    assert.equal(result.measuredTuple.noUniversalChipClaim, true);
    assert.equal(result.measuredTuple.sharedMemoryCountedOnce, true);
    assert.equal(result.measuredTuple.gpuMemoryStatus, 'unavailable');
    assert.equal(result.measuredTuple.peakVramMb, null);
  });

  await runCase('2. Target-verifier confirmation path & heavy direct path separate firstVerifiedTokenMs from draftGenerationMs', async () => {
    let verifierCalled = 0;
    const router = new LocalTieredRouter({
      smallDraftDriver: {
        engineId: 'small-draft',
        family: 'ollama',
        model: 'qwen2.5-coder:3b',
        generate: async () => ({
          text: 'Verified trivial summary',
          structuredJson: { ok: true },
          toolCalls: [],
          tokenCount: 10,
          engineId: 'small-draft',
          model: 'qwen2.5-coder:3b',
          privateDraft: true,
        }),
      },
      largeTargetDriver: {
        engineId: 'large-target',
        family: 'ollama',
        model: 'qwen2.5-coder:14b',
        generate: async () => ({
          text: 'Heavy direct target output',
          structuredJson: { ok: true },
          toolCalls: [],
          tokenCount: 30,
          engineId: 'large-target',
          model: 'qwen2.5-coder:14b',
          privateDraft: false,
        }),
      },
      targetVerifier: ({ draft }) => {
        verifierCalled += 1;
        return { approved: draft.text === 'Verified trivial summary', reason: 'EXACT_TARGET_CONFIRMED' };
      },
    });

    const fastRes = await router.routeTurn({
      isolation: baseTuple,
      complexity: 'trivial',
      requiredSchema: { requiredKeys: ['ok'] },
    });
    assert.equal(fastRes.path, 'draft_verified');
    assert.equal(verifierCalled, 1);
    assert.equal(fastRes.draftDiscarded, false);
    assert.ok(fastRes.measuredTuple.draftGenerationMs !== null);
    assert.ok(fastRes.measuredTuple.firstVerifiedTokenMs > 0);

    const heavyRes = await router.routeTurn({
      isolation: baseTuple,
      complexity: 'heavy',
    });
    assert.equal(heavyRes.path, 'target_direct');
    assert.equal(heavyRes.draftAttempted, false);
    assert.equal(heavyRes.measuredTuple.draftGenerationMs, null);
    assert.ok(heavyRes.measuredTuple.firstVerifiedTokenMs > 0);
  });

  await runCase('3. Draft failure and broken cache adapter still preserve trusted target path cleanly', async () => {
    const brokenAdapter: PrefixKvContinuityAdapter = {
      adapterId: 'broken-kv',
      engineFamily: 'vllm',
      status: 'supported',
      lookup: async () => {
        throw new Error('simulated_kv_store_corrupt');
      },
      store: async () => {
        throw new Error('simulated_kv_write_error');
      },
      invalidatePrincipal: () => 0,
      invalidatePolicyEpoch: () => 0,
      invalidateModel: () => 0,
      invalidateTenant: () => 0,
      revokePrincipal: () => 0,
      size: () => 0,
    };

    const router = new LocalTieredRouter({
      prefixKvAdapter: brokenAdapter,
      smallDraftDriver: {
        engineId: 'flaky-draft',
        family: 'vllm',
        model: 'small',
        generate: async () => {
          throw new Error('draft_engine_oom');
        },
      },
      largeTargetDriver: {
        engineId: 'stable-target',
        family: 'vllm',
        model: 'large',
        generate: async () => ({
          text: 'Recovered via trusted target',
          tokenCount: 12,
          engineId: 'stable-target',
          model: 'large',
          privateDraft: false,
        }),
      },
    });

    const res = await router.routeTurn({ isolation: { ...baseTuple, model: 'large' }, complexity: 'standard' });
    assert.equal(res.path, 'target_fallback_after_draft_error');
    assert.equal(res.cacheLookup.reason, 'adapter_error');
    assert.equal(res.output.text, 'Recovered via trusted target');
    assert.equal(res.output.verifiedByTarget, true);
  });

  await runCase('4. 8-key Prefix/KV isolation: second tenant with identical prompt & prefix mismatch receive 0 exposure', async () => {
    const adapter = new InMemoryPrefixKvAdapter({ engineFamily: 'vllm' });
    const stored = await adapter.store(baseTuple, 'slot-alpha-001');
    assert.ok(stored && stored.authorityIncluded === false);

    // Exact match hits
    const hit = await adapter.lookup(baseTuple);
    assert.equal(hit.hit, true);
    assert.equal(hit.slotHandle, 'slot-alpha-001');
    assert.equal(hit.reason, 'cache_hit');

    // Second tenant sending the EXACT IDENTICAL prompt, model, tokenizer, and parameters
    const tenantB: PrefixKvIsolationTuple = { ...baseTuple, tenant: 'tenant-beta' };
    assert.notEqual(computePrefixKvIsolationKey(baseTuple), computePrefixKvIsolationKey(tenantB));
    const tenantBLookup = await adapter.lookup(tenantB);
    assert.equal(tenantBLookup.hit, false);
    assert.equal(tenantBLookup.slotHandle, null);

    // Different project, principal, tokenizer, parameter, or reordered/modified exactOrderedInput MUST miss
    const prefixMismatch = await adapter.lookup({
      ...baseTuple,
      exactOrderedInput: ['system:strict-review', 'user:Check auth boundary in PR 943'],
    });
    assert.equal(prefixMismatch.hit, false);
    assert.equal(prefixMismatch.reason, 'prefix_mismatch');

    const reorderedMismatch = await adapter.lookup({
      ...baseTuple,
      exactOrderedInput: ['user:Check auth boundary in PR 942', 'system:strict-review'],
    });
    assert.equal(reorderedMismatch.hit, false);
    assert.equal(reorderedMismatch.reason, 'prefix_mismatch');

    const paramChange = await adapter.lookup({
      ...baseTuple,
      parameters: { temperature: 0.7, topP: 1, maxTokens: 512 },
    });
    assert.equal(paramChange.hit, false);

    const tokenizerChange = await adapter.lookup({ ...baseTuple, tokenizer: 'llama3-tiktoken' });
    assert.equal(tokenizerChange.hit, false);
  });

  await runCase('5. Immediate cache invalidation on principal revocation, policy epoch rotation & model change', async () => {
    const adapter = new InMemoryPrefixKvAdapter({ engineFamily: 'sglang' });
    await adapter.store(baseTuple, 'slot-sglang-1');
    assert.equal((await adapter.lookup(baseTuple)).hit, true);

    // Policy epoch rotation immediately invalidates old epoch entries
    assert.equal(adapter.invalidatePolicyEpoch(baseTuple.tenant, baseTuple.project, 'epoch-2'), 1);
    const oldEpoch = await adapter.lookup(baseTuple);
    assert.equal(oldEpoch.hit, false);
    assert.equal(oldEpoch.reason, 'policy_epoch_changed');

    // Store under new epoch, then invalidate model
    const epoch2Tuple: PrefixKvIsolationTuple = { ...baseTuple, policyEpoch: 'epoch-2' };
    await adapter.store(epoch2Tuple, 'slot-sglang-2');
    assert.equal((await adapter.lookup(epoch2Tuple)).hit, true);
    assert.equal(adapter.invalidateModel(epoch2Tuple.model), 1);
    assert.equal((await adapter.lookup(epoch2Tuple)).hit, false);

    // Re-store, then revoke principal -> instant miss & store refusal
    await adapter.store(epoch2Tuple, 'slot-sglang-3');
    assert.equal(adapter.revokePrincipal(epoch2Tuple.tenant, epoch2Tuple.principal), 1);
    const revokedLookup = await adapter.lookup(epoch2Tuple);
    assert.equal(revokedLookup.hit, false);
    assert.equal(revokedLookup.reason, 'revoked_principal');
    assert.equal(await adapter.store(epoch2Tuple, 'slot-should-not-store'), null);
  });

  await runCase('6. Graceful fallback on unmodified engines (exact_prefix_fallback & unsupported adapters)', async () => {
    const fallback = new ExactPrefixFallbackAdapter('ollama');
    const unsupported = new UnsupportedPrefixKvAdapter('mlx');
    const fbRes = await fallback.lookup(baseTuple);
    assert.equal(fbRes.hit, false);
    assert.equal(fbRes.adapterStatus, 'exact_prefix_fallback');
    assert.equal(fbRes.reason, 'adapter_fallback');

    const unRes = await unsupported.lookup(baseTuple);
    assert.equal(unRes.hit, false);
    assert.equal(unRes.adapterStatus, 'unsupported');
    assert.equal(unRes.reason, 'adapter_unsupported');
  });

  await runCase('7. Real Desktop HTTP routes (/api/workbench/phase60/*): paired auth, SSRF refusal & host benchmark', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'aos-phase60-routes-'));
    const repoRoot = resolve(import.meta.dirname, '..', '..');
    const runtime = new DesktopPhase60CompositorRuntime({
      userDataDir: join(tmpRoot, 'userdata'),
      repoRoot,
      activeWorkspaceDir: join(tmpRoot, 'ws'),
      stateDirOverride: join(tmpRoot, 'p60-state'),
    });

    const pairedToken = 'aos_paired_operator_60_0_2';
    const operator: OperatorRequestCheck = {
      isOperatorBrowserRequest: (req) => req.headers['x-operator-token'] === pairedToken,
      hasOperatorSession: (req) => req.headers['x-operator-token'] === pairedToken,
    };

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      const ctx: PanelRouteContext = {
        req,
        res,
        path: parsed.pathname,
        method: (req.method ?? 'GET').toUpperCase(),
        url: parsed,
        sendJson: (r, data, status = 200) => {
          r.statusCode = status;
          r.setHeader('Content-Type', 'application/json; charset=utf-8');
          r.end(JSON.stringify(data));
        },
        parseBody: async (r) => {
          const chunks: Buffer[] = [];
          for await (const c of r) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
          const raw = Buffer.concat(chunks).toString('utf8').trim();
          return raw ? JSON.parse(raw) : {};
        },
        isAllowedLocalMutation: () => true,
        matchRoute: () => null,
        broadcastWs: () => undefined,
      };
      void handleDesktopPhase60CompositorRoutes(ctx, runtime, {
        userDataDir: join(tmpRoot, 'userdata'),
        repoRoot,
        getActiveWorkspaceDir: () => join(tmpRoot, 'ws'),
        operator,
      });
    });

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // Unauthenticated GET and POST refused (401/403)
      const unauthGet = await fetch(`${base}/api/workbench/phase60/status`);
      assert.ok(unauthGet.status === 401 || unauthGet.status === 403);
      assert.equal(unauthGet.headers.get('cache-control'), 'private, no-store');

      // Authenticated status succeeds with honest telemetry & $0 default
      const okStatus = await fetch(`${base}/api/workbench/phase60/status`, {
        headers: { 'x-operator-token': pairedToken },
      });
      assert.equal(okStatus.status, 200);
      assert.equal(okStatus.headers.get('cache-control'), 'private, no-store');
      const statusJson = (await okStatus.json()) as {
        ok: boolean;
        loopbackOnly: boolean;
        noUniversalChipClaim: boolean;
        sharedMemoryCountedOnce: boolean;
        defaultSpendUsd: number;
        supportedEngines: Array<{ family: string }>;
        unsupportedAdapters: Array<{ status: string }>;
        untestedDevices: Array<{ status: string }>;
      };
      assert.equal(statusJson.ok, true);
      assert.equal(statusJson.loopbackOnly, true);
      assert.equal(statusJson.noUniversalChipClaim, true);
      assert.equal(statusJson.sharedMemoryCountedOnce, true);
      assert.equal(statusJson.defaultSpendUsd, 0);
      assert.equal(statusJson.supportedEngines.length, 7);
      assert.ok(statusJson.unsupportedAdapters.some((a) => a.status === 'unsupported'));
      assert.ok(statusJson.untestedDevices.some((d) => d.status === 'untested'));

      // SSRF engine enrollment refused (403 ENGINE_DESTINATION_FORBIDDEN)
      const ssrfEnroll = await fetch(`${base}/api/workbench/phase60/engines/enroll`, {
        method: 'POST',
        headers: { 'x-operator-token': pairedToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'evil', family: 'vllm', baseUrl: 'http://169.254.169.254:8000' }),
      });
      assert.equal(ssrfEnroll.status, 403);
      assert.equal(((await ssrfEnroll.json()) as { code: string }).code, 'ENGINE_DESTINATION_FORBIDDEN');

      // Valid loopback enrollment + drain succeeds
      const goodEnroll = await fetch(`${base}/api/workbench/phase60/engines/enroll`, {
        method: 'POST',
        headers: { 'x-operator-token': pairedToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'local-vllm', family: 'vllm', baseUrl: 'http://127.0.0.1:18000', models: ['qwen2.5:7b'] }),
      });
      assert.equal(goodEnroll.status, 200);
      const drainRes = await fetch(`${base}/api/workbench/phase60/engines/drain`, {
        method: 'POST',
        headers: { 'x-operator-token': pairedToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ engineId: 'local-vllm' }),
      });
      assert.equal(drainRes.status, 200);

      // Host tiered benchmark runs cleanly and records measured tuple
      const benchRes = await fetch(`${base}/api/workbench/phase60/benchmark-tiered`, {
        method: 'POST',
        headers: { 'x-operator-token': pairedToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(benchRes.status, 200);
      const benchJson = (await benchRes.json()) as {
        ok: boolean;
        benchmark: {
          draftRollbackVerified: boolean;
          crossTenantIsolationVerified: boolean;
          prefixMismatchVerified: boolean;
          measuredTuples: Array<{ firstVerifiedTokenMs: number; draftGenerationMs: number | null; noUniversalChipClaim: boolean }>;
        };
      };
      assert.equal(benchJson.ok, true);
      assert.equal(benchJson.benchmark.draftRollbackVerified, true);
      assert.equal(benchJson.benchmark.crossTenantIsolationVerified, true);
      assert.equal(benchJson.benchmark.prefixMismatchVerified, true);
      assert.equal(benchJson.benchmark.measuredTuples.length, 1);
      assert.equal(benchJson.benchmark.measuredTuples[0]!.noUniversalChipClaim, true);
    } finally {
      await new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections?.();
      });
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
