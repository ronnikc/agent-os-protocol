// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 PR 3 — xAI/Grok Provider, Zero-Credential Proxy Allowlist, Hybrid Feast Router,
 * Teacher-Student Distiller, Watercooler In-Flight ACL Revocation, Defensive Red/Blue Preset,
 * and Formal Invariant GRPO Verifier Verification.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildZeroCredentialChildEnv,
  inspectSandboxEnv,
  redactSensitiveText,
  resolveModelForTier,
} from '@agent-os-protocol/protocol-core';
import {
  DEFAULT_PROVIDER_PROXY_ORIGINS,
  isAllowedProviderProxyOrigin,
} from '@agent-os/local-sandbox';
import {
  XAI_CURATED_FALLBACK_MODELS,
  assertNoInlineSecret,
  clearXaiModelDiscoveryCache,
  listXaiModels,
  loadProviderConfigsFromEnv,
  providerRegistry,
} from '@agent-os/providers';
import {
  FEAST_BUDGET_EXHAUSTED_CODE,
  FEAST_DESTINATION_DENIED_CODE,
  FEAST_FRONTIER_DISABLED_CODE,
  HybridFeastRouter,
  WATERCOOLER_ACL_ISOLATED_CODE,
  WATERCOOLER_MAX_TOKENS_PER_TURN,
  WatercoolerBus,
  WatercoolerError,
} from '@agent-os/lobby-server';
import {
  DISTILLATION_PERMISSION_DENIED_CODE,
  ForgeError,
  TeacherStudentDistiller,
} from '@agent-os/forge';
import {
  runDefensiveRedBlueSweep,
  runFormalInvariantVerifier,
} from '@agent-os/loop';
import { runXaiProviderChecks } from './verify-phase37-xai-provider-checks.js';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-xai-and-feast — Sprint 37.4.0 PR 3\n');

  await check('xAI/Grok provider registered, env-configured, BYOK-guarded, and mapped in resolveModelForTier', () => {
    const provider = providerRegistry.get('xai-compatible');
    assert.ok(provider, 'xai-compatible registered in providerRegistry');
    const cfgs = loadProviderConfigsFromEnv({ XAI_API_KEY: 'present', XAI_MODEL: 'grok-4' });
    assert.equal(cfgs['xai-compatible'].apiKeyEnv, 'XAI_API_KEY');
    assert.equal(cfgs['xai-compatible'].baseUrl, 'https://api.x.ai/v1');
    assert.equal(cfgs['xai-compatible'].model, 'grok-4');
    assert.equal(resolveModelForTier('deep', 'xai-compatible'), 'grok-4');
    assert.equal(resolveModelForTier('fast', 'grok'), 'grok-3-mini');
    assert.throws(() =>
      assertNoInlineSecret({
        id: 'xai-compatible',
        model: 'grok-4',
        baseUrl: 'https://api.x.ai/v1?key=xai-abcdefghijklmnopqrstuvwxyz0123',
      }),
    );
  });

  await check('xAI secret-env vector (harmless name xai-…) scrubbed & redacted; proxy allows ONLY exact https://api.x.ai', () => {
    const vectors = JSON.parse(
      readFileSync(join(process.cwd(), 'packages/local-sandbox/fixtures/sandbox-secret-env-vectors.json'), 'utf8'),
    ) as { vectors: Array<{ name: string; value: string; sensitive: boolean }> };
    const xaiKey = vectors.vectors.find((v) => v.name === 'XAI_API_KEY');
    const xaiVal = vectors.vectors.find((v) => v.name !== 'XAI_API_KEY' && v.value.startsWith('xai-'));
    assert.ok(xaiKey?.sensitive, 'XAI_API_KEY vector present');
    assert.ok(xaiVal?.sensitive, 'harmless-name xai- value vector present');

    const secret = 'xai-abcdefghijklmnopqrstuvwxyz012345';
    assert.equal(inspectSandboxEnv({ XAI_API_KEY: secret, HARMLESS: secret }).clean, false);
    const built = buildZeroCredentialChildEnv({ PATH: '/usr/bin', XAI_API_KEY: secret, HARMLESS: secret });
    assert.equal(built.env.XAI_API_KEY, undefined);
    assert.equal(built.env.HARMLESS, undefined);
    assert.equal(redactSensitiveText(`key=${secret}`).text.includes(secret), false);
    assert.ok(redactSensitiveText(`key=${secret}`).text.includes('[REDACTED:xai_api_key]'));

    assert.ok(DEFAULT_PROVIDER_PROXY_ORIGINS.includes('https://api.x.ai'));
    assert.equal(isAllowedProviderProxyOrigin('https://api.x.ai'), true);
    assert.equal(isAllowedProviderProxyOrigin('https://api.x.ai/v1/chat/completions'), true);
    assert.equal(isAllowedProviderProxyOrigin('http://api.x.ai/v1/models'), false, 'plain http refused');
    assert.equal(isAllowedProviderProxyOrigin('https://api.x.ai:8443/v1/models'), false, 'non-443 port refused');
    assert.equal(isAllowedProviderProxyOrigin('https://api.x.ai.evil.com/v1/models'), false, 'spoofed host refused');
    assert.equal(isAllowedProviderProxyOrigin('https://sub.api.x.ai/v1/models'), false, 'subdomain refused');
  });

  await check('xAI live model discovery supports live response, timeout abort, and curated fallback', async () => {
    clearXaiModelDiscoveryCache();
    const live = await listXaiModels({
      apiKey: 'xai-test-key-0123456789abcdef',
      fetchFn: async () =>
        new Response(JSON.stringify({ data: [{ id: 'grok-4' }, { id: 'grok-4-fast' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    assert.equal(live.source, 'live');
    assert.deepEqual(live.models, ['grok-4', 'grok-4-fast']);

    const timedOut = await listXaiModels({
      apiKey: 'xai-test-key-0123456789abcdef',
      timeoutMs: 60,
      bypassCache: true,
      fetchFn: async (_url, init) =>
        new Promise((_res, rej) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            rej(err);
          });
        }),
    });
    assert.equal(timedOut.source, 'fallback');
    assert.deepEqual(timedOut.models, [...XAI_CURATED_FALLBACK_MODELS]);
    assert.match(String(timedOut.warning ?? ''), /timed out/i);

    const noKey = await listXaiModels({ env: {} });
    assert.equal(noKey.source, 'fallback');
    assert.deepEqual(noKey.models, [...XAI_CURATED_FALLBACK_MODELS]);
    clearXaiModelDiscoveryCache();
  });

  // Sprint 37.4.0 fix wave (C1): xAI end to end — runtimes, base-URL guard, streaming tool calls,
  // abort, discovery caps/cache, testProviderConnection, setup route, proxy origin pinning, detectors.
  await runXaiProviderChecks(check);

  await check('HybridFeastRouter makes ZERO provider calls on denied escalation, budget exhaustion, or disabled frontier', async () => {
    const router = new HybridFeastRouter();
    router.registerMachine({ machineId: 'local-1', label: 'AMD 8060S', kind: 'local', providerId: 'ollama-local', model: 'qwen3:32b', roles: ['coder'], online: true });
    router.registerMachine({ machineId: 'grok-1', label: 'xAI Grok', kind: 'frontier', providerId: 'xai-compatible', model: 'grok-4', roles: ['architect'], online: true });

    let frontierCalls = 0;
    const invokeFrontier = async () => {
      frontierCalls++;
      return 'frontier-ok';
    };

    // 1. Disallowed destination -> stays local, 0 frontier calls.
    router.setRoutingPolicy({
      workspaceId: 'ws-1',
      localPrimaryRoles: ['coder'],
      frontierTeacherRoles: ['architect'],
      escalateAfterRetries: 2,
      permittedDestinations: ['anthropic-compatible'],
      dataPolicyId: 'dp-1',
      costPolicyId: 'cp-1',
      remainingBudgetUsd: 5,
      allowFrontierReview: true,
      allowFrontierTrainingReuse: false,
      allowFrontierExport: false,
    });
    const d1 = await router.dispatchWithGate({ workspaceId: 'ws-1', role: 'coder', retriesSoFar: 3, inputClass: 'code', estimatedCostUsd: 0.1 }, { invokeFrontier });
    assert.equal(d1.decision.action, 'local');
    assert.equal(d1.decision.code, FEAST_DESTINATION_DENIED_CODE);
    assert.equal(frontierCalls, 0);

    // 2. Frontier disabled -> stays local, 0 frontier calls.
    router.setRoutingPolicy({ ...router.getRoutingPolicy('ws-1')!, permittedDestinations: ['xai-compatible'], allowFrontierReview: false });
    const d2 = await router.dispatchWithGate({ workspaceId: 'ws-1', role: 'architect', retriesSoFar: 0, inputClass: 'code', estimatedCostUsd: 0.1 }, { invokeFrontier });
    assert.equal(d2.decision.code, FEAST_FRONTIER_DISABLED_CODE);
    assert.equal(frontierCalls, 0);

    // 3. Budget exhausted -> stays local, 0 frontier calls.
    router.setRoutingPolicy({ ...router.getRoutingPolicy('ws-1')!, allowFrontierReview: true, remainingBudgetUsd: 0.01 });
    const d3 = await router.dispatchWithGate({ workspaceId: 'ws-1', role: 'architect', retriesSoFar: 0, inputClass: 'code', estimatedCostUsd: 0.5 }, { invokeFrontier });
    assert.equal(d3.decision.code, FEAST_BUDGET_EXHAUSTED_CODE);
    assert.equal(frontierCalls, 0);

    // 4. Permitted review WITHOUT training/export -> calls frontier, permissions resolved independently.
    router.setRoutingPolicy({ ...router.getRoutingPolicy('ws-1')!, remainingBudgetUsd: 5, allowFrontierTrainingReuse: false, allowFrontierExport: false });
    const d4 = await router.dispatchWithGate({ workspaceId: 'ws-1', role: 'architect', retriesSoFar: 0, inputClass: 'code', estimatedCostUsd: 0.25 }, { invokeFrontier });
    assert.equal(d4.decision.action, 'frontier');
    assert.equal(d4.decision.frontierCalled, true);
    assert.equal(d4.decision.trainingReusePermitted, false);
    assert.equal(d4.decision.exportPermitted, false);
    assert.equal(frontierCalls, 1);
  });

  await check('TeacherStudentDistiller separates review, training reuse, and export; revocations block reuse immediately', () => {
    const distiller = new TeacherStudentDistiller();
    const baseCtx = {
      workspaceId: 'ws-1',
      captureEnabled: true,
      workspacePermitsTrainingReuse: false,
      workspacePermitsExport: false,
      providerId: 'xai-compatible',
      modelId: 'grok-4',
      providerTermsPermitTraining: true as const,
      providerTermsPermitExport: false as const,
      sourceLineageId: 'lin-1',
    };

    // Review permitted, training NOT permitted -> refused.
    const r1 = distiller.captureDistillationPair({ context: baseCtx, prompt: 'p', localAttempt: 'bad', frontierRescue: 'good', format: 'dpo', verifiedOutcome: true });
    assert.equal(r1.captured, false);
    assert.equal(r1.code, DISTILLATION_PERMISSION_DENIED_CODE);
    assert.equal(distiller.listPairs().length, 0);

    // Training permitted, export NOT permitted -> captured, training allowed, export denied.
    const trainCtx = { ...baseCtx, workspacePermitsTrainingReuse: true };
    const r2 = distiller.captureDistillationPair({ context: trainCtx, prompt: 'fix xai-abcdefghijklmnopqrstuvwxyz012345', localAttempt: 'bad', frontierRescue: 'good', format: 'dpo', verifiedOutcome: true });
    assert.equal(r2.captured, true);
    assert.ok(r2.pair);
    assert.equal(r2.pair!.prompt.includes('xai-abcdefghijklmnopqrstuvwxyz012345'), false, 'distilled prompt must be redacted');
    assert.doesNotThrow(() => distiller.assertEligibleForTraining(r2.pair!.pairId, trainCtx));
    assert.throws(() => distiller.assertEligibleForExport(r2.pair!.pairId, trainCtx), (e: unknown) => e instanceof ForgeError && e.code === DISTILLATION_PERMISSION_DENIED_CODE);

    // Revoking workspace training blocks subsequent training checks.
    distiller.revokeWorkspaceTraining('ws-1');
    assert.throws(() => distiller.assertEligibleForTraining(r2.pair!.pairId, trainCtx), (e: unknown) => e instanceof ForgeError && e.code === DISTILLATION_PERMISSION_DENIED_CODE);
  });

  await check('WatercoolerBus revokes ACL against an already in-flight message, invalidates cache, blocks search & reconnect', async () => {
    const receivedByReviewer: string[] = [];
    const receivedByLead: string[] = [];
    let revokedNotified = false;
    const L = 'lob-1';
    const R = 'room-sec';

    const bus = new WatercoolerBus({
      beforeDeliverHook: async (_beacon, memberId) => {
        if (memberId === 'reviewer') {
          // Simulate ACL revocation happening while the beacon is mid-flight!
          bus.revokeMembership(L, R, 'reviewer');
        }
      },
    });
    bus.grantMembership(L, R, 'lead');
    bus.grantMembership(L, R, 'reviewer');

    await bus.subscribe({ lobbyId: L, memberId: 'lead', roomId: R, onBeacon: (b) => { receivedByLead.push(b.beaconId); } });
    await bus.subscribe({
      lobbyId: L,
      memberId: 'reviewer',
      roomId: R,
      onBeacon: (b) => { receivedByReviewer.push(b.beaconId); },
      onRevoked: () => { revokedNotified = true; },
    });

    // Prime reviewer's recall cache before revocation.
    assert.equal((await bus.recallBeacons({ lobbyId: L, roomId: R, memberId: 'reviewer', query: 'policy' })).data.length, 0);

    const pub = await bus.publishBeacon({
      lobbyId: L,
      roomId: R,
      authorId: 'lead',
      summary: 'Policy gate caught an unapproved retry loop in scheduler',
      tags: ['policy', 'scheduler'],
    });
    assert.equal(bus.verifyBeaconSignature(pub.beacon), true);
    assert.equal(pub.beacon.informationalOnly, true);
    assert.ok(pub.deliveredTo.includes('lead'));
    assert.ok(pub.droppedRevoked.includes('reviewer'), 'in-flight delivery to revoked reviewer must be dropped');
    assert.equal(receivedByReviewer.length, 0, 'revoked reviewer must receive ZERO in-flight messages');
    assert.equal(receivedByLead.length, 1);
    assert.equal(revokedNotified, true);

    const isAcl = (e: unknown) => e instanceof WatercoolerError && e.code === WATERCOOLER_ACL_ISOLATED_CODE;
    // Search/recall/list/reconnect MUST all fail closed after revocation.
    await assert.rejects(bus.recallBeacons({ lobbyId: L, roomId: R, memberId: 'reviewer', query: 'policy' }), isAcl);
    await assert.rejects(bus.listBeacons({ lobbyId: L, memberId: 'reviewer', roomId: R }), isAcl);
    await assert.rejects(bus.reconnect({ lobbyId: L, memberId: 'reviewer', roomId: R, onBeacon: () => {} }), isAcl);

    // Budget cap <= 400 tokens/turn honored (oversized requests are clamped).
    const recalled = await bus.recallBeacons({ lobbyId: L, roomId: R, memberId: 'lead', query: 'policy', maxTokens: 9999 });
    assert.equal(recalled.data.length, 1);
    assert.equal(recalled.maxTokens, WATERCOOLER_MAX_TOKENS_PER_TURN);
    assert.ok(WATERCOOLER_MAX_TOKENS_PER_TURN === 400);
  });

  await check('Defensive Red/Blue preset requires human review & FormalInvariantVerifier blocks on skipped required solver', async () => {
    const sweep = await runDefensiveRedBlueSweep({
      workspaceDir: '/tmp/ws',
      targets: [{ id: 'cbom-1', kind: 'cbom-inventory', target: 'packages/' }],
      budgetCapUsd: 1,
      workspacePermitsTrainingReuse: false,
      executeCheck: async () => [{ severity: 'medium', summary: 'Weak hash reference found', proposedPatch: 'Use SHA-256' }],
    });
    assert.equal(sweep.humanReviewRequired, true);
    assert.equal(sweep.findings.length, 1);
    assert.equal(sweep.findings[0].autoApplied, false);
    assert.equal(sweep.findings[0].eligibleForTrainingReuse, false);

    // Missing optional Lean 4 solver on a REQUIRED check MUST report 'skipped' and block acceptance regardless of high aggregate reward!
    const report = await runFormalInvariantVerifier(
      [
        { id: 'prop-1', description: 'spend cap invariant', required: true, kind: 'property', weight: 9, checkFn: () => true },
        { id: 'lean-1', description: 'formal proof', required: true, kind: 'lean4', weight: 1, specPath: 'spec.lean' },
      ],
      { isSolverAvailable: () => false },
    );
    assert.equal(report.reward, 0.9);
    assert.equal(report.accepted, false, 'skipped required solver must block acceptance even at 0.9 reward');
    assert.ok(report.blockedBy.includes('lean-1:skipped'));
    assert.equal(report.checks.find((c) => c.id === 'lean-1')?.status, 'skipped');
  });

  console.log(`\nverify-phase37-xai-and-feast: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void main();
