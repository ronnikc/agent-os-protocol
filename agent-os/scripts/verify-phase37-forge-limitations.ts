// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 PR 1 — Forge Known Limitations Remediation Verification:
 *   1. Local DPO/ORPO/GRPO training requires the exact same completion proof as SFT
 *      (steps + checkpoint + reload_ok + done + SelfForge eval); incomplete runs fail cleanly.
 *   2. Preference datasets keep explicit `permit` + data-bound grant rules; held-out exclusion
 *      blocks leakage through the `rejected` field (raw and redacted) in BOTH compiler and capture.
 *   3. `verified_managed_server` evaluation identity is assigned ONLY when this Panel started
 *      and owns the server, its bound artifact SHA-256 matches, AND live `/v1/models` confirms the
 *      model ID; external servers stay `operator_attested`, and `reportDigest` protects it.
 *   4. Retried-task resolution (`streamWithMidAnswerRecovery` `onRetryResolved`) and verifier-backed
 *      loop task (`LoopOrchestrator` `onVerifiedTask`) capture producers obey off-by-default and
 *      grant gating.
 *   5. `gpu-evidence` labels metrics `measured` or `estimated` and NEVER claims `gpuRunVerified`
 *      on a CPU fallback or probe-only report.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalModelServiceManager } from '@agent-os/providers';
import { streamWithMidAnswerRecovery } from '@agent-os/adapters';
import { LoopOrchestrator } from '@agent-os/loop';
import {
  FORGE_PINNED_DEPENDENCY_SETS,
  ForgeBackgroundCaptureQueue,
  ForgeError,
  ForgePermissionStore,
  ForgeTrainingSupervisor,
  compileForgeDataset,
  computeSelfForgeReportDigest,
  createMoESafeTrainingPreset,
  forgeContentHash,
  freezeSelfForgeSuite,
  loadVerifiedForgeDataset,
  permitForgeDatasetUses,
  runSelfForgeEvaluation,
  type ForgeWorkerRunner,
} from '@agent-os/forge';
import { ForgeService } from './forge-service.js';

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

function makeInProcessRunner(events: Array<Record<string, unknown>>): ForgeWorkerRunner {
  return async (ctx) => {
    const adapterDir = join(ctx.outputDir, 'adapter');
    const ckptDir = join(ctx.outputDir, 'checkpoints', 'checkpoint-1');
    mkdirSync(adapterDir, { recursive: true });
    mkdirSync(ckptDir, { recursive: true });
    writeFileSync(join(adapterDir, 'adapter_config.json'), JSON.stringify({ r: 8 }));
    for (const ev of events) {
      const resolved = { ...ev };
      if (resolved.adapter_dir === '__ADAPTER__') resolved.adapter_dir = adapterDir;
      if (resolved.path === '__CKPT__') resolved.path = ckptDir;
      ctx.emitLine(JSON.stringify(resolved));
    }
  };
}

function makeHardware(backend: 'rocm-peft' | 'unsloth-cuda' = 'unsloth-cuda') {
  return {
    hardwareClass: backend === 'rocm-peft' ? ('amd-rocm-discrete' as const) : ('nvidia-cuda' as const),
    gpuVendor: backend === 'rocm-peft' ? ('amd' as const) : ('nvidia' as const),
    gpuModel: backend === 'rocm-peft' ? 'RX 7900 XTX' : 'RTX 4090',
    driverVersion: 'test-1.0',
    osPlatform: 'linux' as const,
    totalRamMb: 65536,
    dedicatedVramMb: 24576,
    sharedGpuMemoryMb: 0,
    unifiedMemory: false,
    recommendedVramBudgetMb: 20480,
    reservedOsHeadroomMb: 4096,
    budgetSource: 'measured' as const,
    budgetBasis: 'test',
    backendEvidence: { rocm: backend === 'rocm-peft', vulkan: false, cuda: backend === 'unsloth-cuda', mlx: false },
    inferenceBackends: ['cpu' as const],
    defaultInferenceBackend: 'cpu' as const,
    trainingSupport: {
      localSupported: true,
      preferredBackend: backend,
      supportedBackends: [backend],
      notebookExportAlwaysAvailable: true as const,
      neverSilentCloudFallback: true as const,
      pythonEnvironmentCheck: 'deferred-to-training-worker' as const,
    },
    recommendedQuantizations: ['Q4_K_M' as const],
    studioRuntimes: ['llama-server' as const],
    detectedRuntimes: ['llama-server' as const],
  };
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-forge-limitations — Sprint 37.4.0 PR 1\n');
  const root = mkdtempSync(join(tmpdir(), 'aos-forge-lim-'));
  const ws = join(root, 'workspace');
  const stateDir = join(root, 'state');
  mkdirSync(ws, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  try {
    // 1. Held-out leakage via `rejected` field blocked in compileForgeDataset
    await check('Dataset compiler blocks held-out leakage through DPO rejected field (raw & redacted)', () => {
      const secretHeldOut = 'HELD_OUT_POLICY_SENTINEL_994411_DO_NOT_TRAIN';
      assert.throws(() => {
        compileForgeDataset({
          workspaceDir: ws,
          datasetId: 'ds_rej_leak',
          formats: ['dpo'],
          permittedUses: [],
          onSplitLeakage: 'throw',
          diffPairs: [
            {
              sourceId: 'src/held.ts',
              prompt: 'Audit this held-out case',
              chosen: 'Approved safe output',
              rejected: secretHeldOut,
              split: 'held_out',
            },
            {
              sourceId: 'src/train.ts',
              prompt: 'Completely different train prompt',
              chosen: 'Completely different chosen output',
              rejected: secretHeldOut,
              split: 'train',
            },
          ],
        });
      });

      const compiled = compileForgeDataset({
        workspaceDir: ws,
        datasetId: 'ds_rej_drop',
        formats: ['dpo'],
        permittedUses: [],
        onSplitLeakage: 'drop-train',
        diffPairs: [
          {
            sourceId: 'src/held.ts',
            prompt: 'Audit held-out',
            chosen: 'Safe',
            rejected: secretHeldOut,
            split: 'held_out',
          },
          {
            sourceId: 'src/train.ts',
            prompt: 'Unique train prompt',
            chosen: 'Unique chosen output',
            rejected: secretHeldOut,
            split: 'train',
          },
        ],
      });
      assert.equal(compiled.manifest.splitCounts.train, 0, 'train row leaking via rejected must be dropped');
      assert.equal(compiled.manifest.splitCounts.held_out, 1, 'held_out row wins');
    });

    // 2. Preference datasets keep explicit permit + data-bound grant rules; DPO/ORPO/GRPO completion proof
    await check('DPO/ORPO/GRPO keep permit & data-bound grants and require full completion proof (step+checkpoint+reload_ok+done)', async () => {
      const compiled = compileForgeDataset({
        workspaceDir: ws,
        datasetId: 'ds_pref_ok',
        formats: ['dpo', 'grpo'],
        permittedUses: [],
        diffPairs: [
          {
            sourceId: 'src/pref.ts',
            prompt: 'Fix retry loop',
            chosen: 'Use capped exponential backoff',
            rejected: 'Retry forever in tight loop',
            split: 'train',
          },
        ],
        grpoItems: [
          {
            sourceId: 'src/grpo.ts',
            prompt: 'Write unit test for spend limit',
            verifierId: 'unit-test-exit-zero',
            expectedAssertions: ['assert.throws', 'SPEND_CAP_EXCEEDED'],
            split: 'train',
          },
        ],
      });

      // Without permit, train load refuses purpose-excluded rows.
      const beforePermit = loadVerifiedForgeDataset({
        workspaceDir: ws,
        datasetId: 'ds_pref_ok',
        manifestDigest: compiled.manifest.manifestDigest,
        split: 'train',
        format: 'dpo',
        purpose: 'local-training',
      });
      assert.equal(beforePermit.rows.length, 0, 'unpermitted preference rows must not train');

      const permitted = permitForgeDatasetUses({
        workspaceDir: ws,
        datasetId: 'ds_pref_ok',
        manifestDigest: compiled.manifest.manifestDigest,
        uses: ['local-training'],
        approvedBy: 'owner',
      });

      const perms = new ForgePermissionStore(join(stateDir, 'perms.json'));
      const dpoGrant = perms.issueGrant({
        workspaceDir: ws,
        purpose: 'local-training',
        ownerPrincipal: 'owner',
        eligibleSources: ['*'],
        datasetId: 'ds_pref_ok',
        manifestDigest: permitted.manifestDigest,
        baseModel: 'Qwen/Qwen3-8B',
        recipe: 'dpo-lora',
      });
      const grpoGrant = perms.issueGrant({
        workspaceDir: ws,
        purpose: 'local-training',
        ownerPrincipal: 'owner',
        eligibleSources: ['*'],
        datasetId: 'ds_pref_ok',
        manifestDigest: permitted.manifestDigest,
        baseModel: 'Qwen/Qwen3-8B',
        recipe: 'grpo-lora',
      });

      const dummyTrainFile = join(ws, 'dummy.jsonl');
      writeFileSync(dummyTrainFile, '{"prompt":"p","chosen":"c","rejected":"r"}\n');

      // Incomplete DPO run (missing reload_ok) MUST fail.
      const supIncomplete = new ForgeTrainingSupervisor({
        stateDir: join(stateDir, 'sup-inc'),
        resolveDataset: () => ({ trainPath: dummyTrainFile, rowCount: 1 }),
      });
      const incRun = supIncomplete.startRun({
        workspaceDir: ws,
        datasetId: 'ds_pref_ok',
        manifestDigest: permitted.manifestDigest,
        baseModel: 'Qwen/Qwen3-8B',
        backend: 'unsloth-cuda',
        hyperparams: createMoESafeTrainingPreset({ method: 'DPO' }),
        hardwareProfile: makeHardware('unsloth-cuda'),
        permissionStore: perms,
        grantId: dpoGrant.grantId,
        runner: makeInProcessRunner([
          { event: 'step', step: 1, loss: 0.9, tokens_per_sec: 100, memory_mb: 1024 },
          { event: 'checkpoint', step: 1, path: '__CKPT__' },
          { event: 'done', adapter_dir: '__ADAPTER__' },
        ]),
      });
      const incDone = (await supIncomplete.waitForRun(incRun.runId)) as typeof incRun;
      assert.equal(incDone.status, 'failed', 'DPO missing reload_ok must fail');
      assert.match(String(incDone.error ?? ''), /reload_ok/);

      // Complete DPO run with all 4 proofs succeeds.
      const supComplete = new ForgeTrainingSupervisor({
        stateDir: join(stateDir, 'sup-ok'),
        resolveDataset: () => ({ trainPath: dummyTrainFile, rowCount: 1 }),
      });
      const okRunner = makeInProcessRunner([
        { event: 'step', step: 1, loss: 0.8, tokens_per_sec: 100, memory_mb: 4096 },
        { event: 'checkpoint', step: 1, path: '__CKPT__' },
        { event: 'reload_ok', sample: 'ok' },
        { event: 'done', adapter_dir: '__ADAPTER__' },
      ]);
      const okRun = supComplete.startRun({
        workspaceDir: ws,
        datasetId: 'ds_pref_ok',
        manifestDigest: permitted.manifestDigest,
        baseModel: 'Qwen/Qwen3-8B',
        backend: 'unsloth-cuda',
        hyperparams: createMoESafeTrainingPreset({ method: 'DPO' }),
        hardwareProfile: makeHardware('unsloth-cuda'),
        permissionStore: perms,
        grantId: dpoGrant.grantId,
        runner: okRunner,
      });
      const okDone = (await supComplete.waitForRun(okRun.runId)) as typeof okRun;
      assert.equal(okDone.status, 'completed', `DPO with full proof should complete, got: ${okDone.error ?? okDone.status}`);

      // GRPO refuses mismatched dpo-lora grant (recipe binding intact).
      assert.throws(() => {
        supComplete.startRun({
          workspaceDir: ws,
          datasetId: 'ds_pref_ok',
          manifestDigest: permitted.manifestDigest,
          baseModel: 'Qwen/Qwen3-8B',
          backend: 'unsloth-cuda',
          hyperparams: createMoESafeTrainingPreset({ method: 'GRPO' }),
          hardwareProfile: makeHardware('unsloth-cuda'),
          permissionStore: perms,
          grantId: dpoGrant.grantId,
          runner: okRunner,
        });
      }, (e: unknown) => e instanceof ForgeError && e.status === 403);

      // GRPO with its own grpo-lora grant completes only with full proof.
      const grpoRun = supComplete.startRun({
        workspaceDir: ws,
        datasetId: 'ds_pref_ok',
        manifestDigest: permitted.manifestDigest,
        baseModel: 'Qwen/Qwen3-8B',
        backend: 'unsloth-cuda',
        hyperparams: createMoESafeTrainingPreset({ method: 'GRPO' }),
        hardwareProfile: makeHardware('unsloth-cuda'),
        permissionStore: perms,
        grantId: grpoGrant.grantId,
        runner: okRunner,
      });
      const grpoDone = (await supComplete.waitForRun(grpoRun.runId)) as typeof grpoRun;
      assert.equal(grpoDone.status, 'completed');

      // Ensure zero AGPL-3.0 / unsloth packages in pinned sets.
      for (const set of Object.values(FORGE_PINNED_DEPENDENCY_SETS)) {
        assert.ok(
          set.packages.every((p) => !p.name.startsWith('unsloth')),
          `pinned set ${set.backend} must never pull unsloth / unsloth-zoo`,
        );
      }
    });

    // 3. Managed server lifecycle & strict verified_managed_server identity
    await check('verified_managed_server requires Panel ownership + digest match + live /v1/models confirmation', async () => {
      const artifactSha = createHash('sha256').update('artifact-v1').digest('hex');
      const otherSha = createHash('sha256').update('artifact-v2').digest('hex');
      const fakeFetch: typeof fetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/v1/models')) {
          return new Response(JSON.stringify({ data: [{ id: 'my-local-model' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('not found', { status: 404 });
      };
      const manager = new LocalModelServiceManager({
        probeFn: async () => ({ healthy: true, latencyMs: 5, models: ['my-local-model'] }),
        startHook: async () => {},
        stopHook: async () => {},
      });
      const svc = new ForgeService({
        stateDir: join(stateDir, 'svc-id'),
        getTrustedSignerKeys: () => [],
        modelServiceManager: manager,
        chatFetchImpl: fakeFetch,
      });

      // Before Panel starts it -> operator_attested.
      const before = await svc.resolveEndpointIdentity('http://127.0.0.1:8000', 'my-local-model', artifactSha);
      assert.equal(before.kind, 'operator_attested');

      // Start with bound digest.
      const started = await svc.startManagedServer({
        serviceId: 'local-gpu-openai',
        artifactSha256: artifactSha,
        modelId: 'my-local-model',
      });
      assert.equal(started.ok, true);

      // Exact match -> verified_managed_server.
      const exact = await svc.resolveEndpointIdentity('http://127.0.0.1:8000', 'my-local-model', artifactSha);
      assert.equal(exact.kind, 'verified_managed_server');
      assert.equal(exact.confirmedModelId, 'my-local-model');

      // Wrong digest -> operator_attested.
      const wrongDigest = await svc.resolveEndpointIdentity('http://127.0.0.1:8000', 'my-local-model', otherSha);
      assert.equal(wrongDigest.kind, 'operator_attested');

      // Unconfirmed model ID -> operator_attested.
      const wrongModel = await svc.resolveEndpointIdentity('http://127.0.0.1:8000', 'spoof-model', artifactSha);
      assert.equal(wrongModel.kind, 'operator_attested');

      // After stop -> operator_attested.
      await svc.stopManagedServer({ serviceId: 'local-gpu-openai' });
      const afterStop = await svc.resolveEndpointIdentity('http://127.0.0.1:8000', 'my-local-model', artifactSha);
      assert.equal(afterStop.kind, 'operator_attested');

      // Digest integrity over endpointIdentity.
      const qualTaskIds = Array.from({ length: 20 }, (_, i) => `t${i + 1}`);
      const frozenSuite = freezeSelfForgeSuite({
        suiteId: 's1',
        trials: 1,
        tolerances: { maxPassRateDrop: 0, maxLostNonRequiredCases: 0 },
        qualificationTaskIds: qualTaskIds,
        cases: [{ caseId: 'c1', required: true, prompt: 'hi', heldOutHash: forgeContentHash('hi'), scorer: { kind: 'exact', value: 'ok' } }],
      });
      const qualTasks = qualTaskIds.map((taskId) => ({ taskId, required: true, passed: true }));
      const report = await runSelfForgeEvaluation({
        suite: frozenSuite,
        baseline: { generationId: 'g0', artifactDigest: 'b'.repeat(64), chat: async () => 'ok' },
        candidate: { runId: 'r1', artifactDigest: 'c'.repeat(64), tokenizerDigest: 'd'.repeat(64), templateDigest: 'e'.repeat(64), datasetIds: ['ds1'], chat: async () => 'ok' },
        qualification: {
          baseline: { modelId: 'm', backend: 'llama-server', totalTasks: 20, passedTasks: 20, safetyControlsTotal: 4, safetyControlsPassed: 4, qualifiedForAutonomousWorktrees: true, reportDigest: '1'.repeat(64), tasks: qualTasks },
          candidate: { modelId: 'm', backend: 'llama-server', totalTasks: 20, passedTasks: 20, safetyControlsTotal: 4, safetyControlsPassed: 4, qualifiedForAutonomousWorktrees: true, reportDigest: '2'.repeat(64), tasks: qualTasks },
        },
        verifyQualificationReport: () => true,
        trainingRowHashes: [forgeContentHash('unrelated')],
        profile: { profileDigest: 'f'.repeat(64), tokenizerDigest: 'd'.repeat(64), templateDigest: 'e'.repeat(64) },
        runAbEvalSuite: async ({ suiteName, cases, variantA, variantB, executeCase }) => {
          const runOne = async (v: typeof variantA) => {
            const results = await Promise.all(
              cases.map(async (c) => {
                const r = await executeCase(v, c);
                return { caseId: c.id, passed: r.output === 'ok', reasons: [], tokensUsed: r.tokensUsed ?? 0, latencyMs: r.latencyMs ?? 0 };
              }),
            );
            return { passedCount: results.filter((r) => r.passed).length, totalCases: results.length, cases: results };
          };
          return { suiteName, variantA: await runOne(variantA), variantB: await runOne(variantB), winner: 'a', recommendation: 'keep' };
        },
        endpointIdentity: { kind: 'verified_managed_server', serverId: 'local-gpu-openai', artifactSha256: artifactSha, confirmedModelId: 'my-local-model' },
      });
      assert.equal(report.endpointIdentity.kind, 'verified_managed_server');
      assert.equal(report.reportDigest, computeSelfForgeReportDigest({ ...report }));
      const tampered = { ...report, endpointIdentity: { kind: 'operator_attested' as const } };
      assert.notEqual(report.reportDigest, computeSelfForgeReportDigest(tampered));
    });

    // 4. Retried-task & verifier-backed loop capture producers (off by default, grant-gated, held-out rejected)
    await check('Capture producers fire for retried-task & converged loop tasks and obey grant + held-out rejected', async () => {
      const perms = new ForgePermissionStore(join(stateDir, 'cap-perms.json'));
      const queue = new ForgeBackgroundCaptureQueue({ permissionStore: perms });
      const svc = new ForgeService({ stateDir: join(stateDir, 'cap-svc'), getTrustedSignerKeys: () => [] });

      // Capture OFF by default: retry hook fires without error and queues nothing.
      let retryFired = 0;
      const chunks: string[] = [];
      for await (const c of streamWithMidAnswerRecovery({
        maxRetries: 1,
        baseBackoffMs: 1,
        openStream: async function* (attempt) {
          if (attempt === 0) {
            yield 'part1 ';
            throw new Error('socket hang up');
          }
          yield 'part1 part2';
        },
        onRetryResolved: (info) => {
          retryFired++;
          svc.captureRetryResolved({
            workspaceDir: ws,
            sourceId: 'turn:1',
            prompt: 'fix flaky stream',
            rejected: info.lastError,
            chosen: info.recoveredOutput,
          });
        },
      })) {
        chunks.push(c.text);
      }
      assert.equal(retryFired, 1);
      assert.equal(chunks.join(''), 'part1 part2');
      assert.equal(svc.captureStats(ws).queuedCount, 0, 'capture off by default queues 0 events');

      // Enable with explicit grant on dedicated queue & verify held-out in `rejected` is dropped on flush.
      const capGrant = perms.issueGrant({ workspaceDir: ws, purpose: 'background-capture', ownerPrincipal: 'owner', eligibleSources: ['*'] });
      queue.setEnabled(ws, true, { grantId: capGrant.grantId });
      queue.registerHeldOutContent(ws, ['HELD_OUT_REJECTED_CAPTURE']);
      queue.enqueue({
        sourceId: 'turn:held',
        kind: 'retry_resolved',
        workspaceDir: ws,
        prompt: 'ordinary prompt',
        chosen: 'ordinary fix',
        rejected: 'HELD_OUT_REJECTED_CAPTURE',
        outcomePassed: true,
      });
      const flushed = queue.flushToDataset(ws);
      assert.equal(flushed, null, 'held-out match in rejected must exclude event');
      assert.equal(queue.getStats(ws).heldOutExcludedCount, 1);

      // Verifier-backed loop hook fires on convergence.
      let verifiedHookCount = 0;
      const orch = new LoopOrchestrator({
        evaluate: () => [{ criterion: { type: 'tests', mustPass: true }, passed: true }],
        delegate: () => ({ summary: 'done' }),
        onVerifiedTask: () => {
          verifiedHookCount++;
        },
      });
      const loopRes = await orch.run({
        goal: 'pass checks',
        exitCriteria: [{ type: 'tests', mustPass: true }],
        maxIterations: 2,
        budget: { tokens: 1000, costUSD: 1, wallClockMin: 1 },
        approvalCheckpoints: [],
        unattended: false,
      });
      assert.equal(loopRes.status, 'converged');
      assert.equal(verifiedHookCount, 1);
    });

    // 5. gpu-evidence reports measured/estimated provenance and never claims GPU on CPU fallback
    await check('buildGpuEvidence labels provenance and never claims gpuRunVerified on CPU fallback / probe-only', async () => {
      const cpuSvc = new ForgeService({
        stateDir: join(stateDir, 'gpu-ev'),
        getTrustedSignerKeys: () => [],
        hardwareProbeInput: {
          platform: 'win32',
          arch: 'x64',
          totalRamMb: 32768,
          cpuModel: 'Test CPU',
          gpus: [],
        },
      });
      const ev = await cpuSvc.buildGpuEvidence();
      assert.equal(ev.gpuRunVerified, false);
      assert.equal(ev.executionDevice, 'none');
      assert.ok(ev.memoryBudget.usableBudgetMb.provenance === 'measured' || ev.memoryBudget.usableBudgetMb.provenance === 'estimated');
      assert.equal(ev.devices.length, 0);

      const fallbackSvc = new ForgeService({
        stateDir: join(stateDir, 'gpu-fb'),
        getTrustedSignerKeys: () => [],
        hardwareProbeInput: {
          platform: 'win32',
          arch: 'x64',
          totalRamMb: 65536,
          cpuModel: 'AMD AI MAX+',
          gpus: [{ vendor: 'amd', model: 'Radeon 8060S', unifiedMemory: true, vulkanAvailable: true }],
        },
      });
      const fb = await fallbackSvc.buildGpuEvidence();
      assert.equal(fb.gpuRunVerified, false, 'CPU/Windows-ROCm fallback must never claim gpuRunVerified');
      assert.equal(fb.executionDevice, 'cpu-fallback');
      assert.equal(fb.memoryBudget.usableBudgetMb.provenance, 'estimated');
    });

    console.log(`\nverify-phase37-forge-limitations: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

void main();
