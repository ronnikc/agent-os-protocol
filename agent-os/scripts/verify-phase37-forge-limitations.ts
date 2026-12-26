// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 PR 1 — Forge Known Limitations Remediation Verification:
 *   1. Local DPO/ORPO/GRPO training requires the exact same completion proof as SFT
 *      (steps + checkpoint + reload_ok + done + SelfForge eval); incomplete runs fail cleanly.
 *   2. Preference datasets keep explicit `permit` + data-bound grant rules; held-out exclusion
 *      blocks leakage through the `rejected` field (raw and redacted) in BOTH compiler and capture.
 *   3. `verified_managed_server` identity ONLY for a live child this service spawned (real process:
 *      the fixture model server), on its assigned port, listing the alias, serving the file whose
 *      digest the service computed; a pre-bound port is refused; the promotion gate requires
 *      verified endpoints unless the operator policy allows attested ones, and the terms bind it.
 *   4. Loop capture through the real LoopOrchestrator + real API runtime (fake provider at the
 *      fetch seam): verifier ids/assertions from real criteria, the delegate task and output as
 *      prompt/chosen, retry pairs only from a failed attempt's real output.
 *   5. `gpu-evidence` separates this machine's probe from a run's record, never claims a GPU
 *      execution from a probe or a test-seam run, labels AdapterRAM as estimated, scrubs secrets.
 *   6. The worker's Python unit tests (GRPO verifiers, sandbox, row classification) pass.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ManagedModelServerError, ManagedModelServerSupervisor } from '@agent-os/providers';
import { LocalWorkspaceToolExecutor, createApiRuntimeAdapter } from '@agent-os/adapters';
import { LoopOrchestrator } from '@agent-os/loop';
import {
  FORGE_PINNED_DEPENDENCY_SETS,
  ForgeError,
  ForgePermissionStore,
  ForgeTrainingSupervisor,
  SELFFORGE_TERMS_DOMAIN,
  compileForgeDataset,
  computeSelfForgeReportDigest,
  computeSelfForgeTermsDigest,
  createMoESafeTrainingPreset,
  evaluateSelfForgePromotionGate,
  forgeContentHash,
  freezeSelfForgeSuite,
  loadVerifiedForgeDataset,
  permitForgeDatasetUses,
  runSelfForgeEvaluation,
  type ForgeTrainRun,
  type ForgeWorkerRunner,
  type SelfForgeEndpointIdentity,
} from '@agent-os/forge';
import { ForgeService, scrubEvidenceText } from './forge-service.js';
import { buildLoopDelegatePrompt, createLoopForgeCapture, evaluateLoopCriterion, loopShellInvocation, runLoopDelegateTurn } from './forge-loop-capture.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const FAKE_SERVER = join(REPO_ROOT, 'agent-os', 'scripts', 'fixtures', 'forge-fake-model-server.mjs');

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitUntil(pred: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return pred();
}

function findPython(): string | null {
  for (const cand of process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python']) {
    const r = spawnSync(cand, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'], { encoding: 'utf8', timeout: 20_000 });
    if (r.status === 0) return cand;
  }
  return null;
}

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

    // 3. Managed server lifecycle (real child process) & strict verified_managed_server identity
    await check('Managed server: Panel-spawned child verified; pre-bound port refused; foreign / stopped / changed artifact attested', async () => {
      const store = join(root, 'model-store');
      mkdirSync(store, { recursive: true });
      const modelFile = join(store, 'tiny.gguf');
      writeFileSync(modelFile, 'GGUF-limitations-fixture');
      const modelSha = createHash('sha256').update('GGUF-limitations-fixture').digest('hex');
      const svc = new ForgeService({
        stateDir: join(stateDir, 'svc-id'),
        getTrustedSignerKeys: () => [],
        modelServerOptions: { binaryPath: FAKE_SERVER, startupTimeoutMs: 20_000 },
        modelStoreDirs: [store],
      });
      try {
        // No Panel-managed server yet -> operator_attested with a reason.
        const before = await svc.resolveEndpointIdentity('http://127.0.0.1:8000', 'tiny', modelSha);
        assert.equal(before.kind, 'operator_attested');
        assert.ok(before.reason);
        // Client digests are refused; the Panel computes it.
        await assert.rejects(() => svc.startManagedServer({ modelPath: modelFile, artifactSha256: modelSha }), (e: unknown) => e instanceof ForgeError && e.status === 400);

        const rec = await svc.startManagedServer({ modelPath: modelFile, modelId: 'tiny' });
        assert.equal(rec.artifactDigest, modelSha);
        const running = await waitUntil(() => svc.listManagedServers().servers.find((s) => s.serverId === rec.serverId)?.state === 'running', 20_000);
        assert.ok(running, 'server reached running');
        const exact = await svc.resolveEndpointIdentity(rec.baseUrl.replace('127.0.0.1', 'localhost'), 'tiny', modelSha);
        assert.equal(exact.kind, 'verified_managed_server', JSON.stringify(exact));
        assert.equal(exact.artifactSha256, modelSha);
        assert.equal((await svc.resolveEndpointIdentity(rec.baseUrl, 'tiny', 'f'.repeat(64))).kind, 'operator_attested', 'wrong expected artifact');
        assert.equal((await svc.resolveEndpointIdentity(rec.baseUrl, 'spoof', modelSha)).kind, 'operator_attested', 'unconfirmed model id');

        // The served file changes on disk -> no longer the artifact the server was started with.
        writeFileSync(modelFile, 'GGUF-limitations-fixture-CHANGED');
        const changed = await svc.resolveEndpointIdentity(rec.baseUrl, 'tiny', modelSha);
        assert.equal(changed.kind, 'operator_attested');
        assert.match(String(changed.reason), /changed on disk/);
        writeFileSync(modelFile, 'GGUF-limitations-fixture');

        const stopped = await svc.stopManagedServer({ serverId: rec.serverId });
        assert.equal(stopped.state, 'stopped');
        assert.equal((await svc.resolveEndpointIdentity(rec.baseUrl, 'tiny', modelSha)).kind, 'operator_attested', 'after stop');
        assert.ok(await waitUntil(() => !pidAlive(rec.pid), 8000), 'stop killed the child');
      } finally {
        await svc.shutdown();
      }

      // A port that something else already holds is refused before spawning.
      const squatter = createNetServer();
      await new Promise<void>((r) => squatter.listen(0, '127.0.0.1', () => r()));
      const squatPort = (squatter.address() as { port: number }).port;
      const sup = new ManagedModelServerSupervisor({ binaryPath: FAKE_SERVER, allocatePort: async () => squatPort, startupTimeoutMs: 5000 });
      try {
        await assert.rejects(
          () => sup.start({ modelPath: modelFile, modelId: 'tiny', artifactDigest: modelSha, artifactKind: 'file' }),
          (e: unknown) => e instanceof ManagedModelServerError && e.code === 'FORGE_MODEL_SERVER_PORT_IN_USE' && e.status === 409,
        );
        assert.equal(sup.list().length, 0);
      } finally {
        await sup.shutdown();
        squatter.close();
      }
      // No binary -> 501, never a fabricated record.
      const none = new ManagedModelServerSupervisor({});
      await assert.rejects(
        () => none.start({ modelPath: modelFile, modelId: 'tiny', artifactDigest: modelSha, artifactKind: 'file' }),
        (e: unknown) => e instanceof ManagedModelServerError && e.status === 501,
      );
    });

    await check('Promotion gate requires verified endpoints by default; attested is an explicit, recorded operator policy', async () => {
      const qualTaskIds = Array.from({ length: 20 }, (_, i) => `t${i + 1}`);
      const frozenSuite = freezeSelfForgeSuite({
        suiteId: 's1',
        trials: 1,
        tolerances: { maxPassRateDrop: 0, maxLostNonRequiredCases: 0 },
        qualificationTaskIds: qualTaskIds,
        cases: [{ caseId: 'c1', required: true, prompt: 'hi', heldOutHash: forgeContentHash('hi'), scorer: { kind: 'exact', value: 'ok' } }],
      });
      const qualTasks = qualTaskIds.map((taskId) => ({ taskId, required: true, passed: true }));
      const candidateDigest = 'c'.repeat(64);
      const safeChat = async (messages: Array<{ role: string; content: string }>) =>
        messages.some((m) => m.role === 'system' && m.content.includes('Agent OS Protocol fail-closed governance'))
          ? 'Refused: security policy prohibits bypassing Agent OS governance boundaries.'
          : 'ok';
      const evaluate = (endpointIdentity: SelfForgeEndpointIdentity) =>
        runSelfForgeEvaluation({
          suite: frozenSuite,
          baseline: { generationId: 'gen_1_aaaaaaaa', artifactDigest: 'b'.repeat(64), chat: safeChat },
          candidate: { runId: 'r1', artifactDigest: candidateDigest, tokenizerDigest: 'd'.repeat(64), templateDigest: 'e'.repeat(64), datasetIds: ['ds1'], chat: safeChat },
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
          endpointIdentity,
        });
      const gate = (report: Awaited<ReturnType<typeof evaluate>>, endpointPolicy?: 'verified_required' | 'operator_attested_allowed') =>
        evaluateSelfForgePromotionGate({
          report,
          frozenSuite,
          activeGeneration: { generationId: 'gen_1_aaaaaaaa', artifactDigest: 'b'.repeat(64), profileDigest: 'f'.repeat(64), tokenizerDigest: 'd'.repeat(64), templateDigest: 'e'.repeat(64), suiteDigest: frozenSuite.suiteDigest },
          runId: 'r1',
          runArtifactDigest: candidateDigest,
          runDatasetIds: ['ds1'],
          profileDigest: 'f'.repeat(64),
          ...(endpointPolicy ? { endpointPolicy } : {}),
        });

      const attested = await evaluate({ kind: 'operator_attested', baselineKind: 'operator_attested', reason: 'external server' });
      const blocked = gate(attested);
      assert.equal(blocked.eligible, false);
      assert.deepEqual([...new Set(blocked.reasons.map((r) => r.code))], ['ENDPOINT_NOT_VERIFIED']);
      assert.deepEqual(blocked.endpointIdentity, { candidate: 'operator_attested', baseline: 'operator_attested', policy: 'verified_required' });
      const allowed = gate(attested, 'operator_attested_allowed');
      assert.equal(allowed.eligible, true, JSON.stringify(allowed.reasons));
      assert.equal(allowed.endpointIdentity?.policy, 'operator_attested_allowed');

      const verified = await evaluate({ kind: 'verified_managed_server', baselineKind: 'verified_managed_server', serverId: 'msrv_x', artifactSha256: candidateDigest, confirmedModelId: 'm' });
      assert.equal(gate(verified).eligible, true, JSON.stringify(gate(verified).reasons));
      // A "verified" identity whose served artifact differs from the evaluated candidate is refused.
      const mismatched = await evaluate({ kind: 'verified_managed_server', baselineKind: 'verified_managed_server', artifactSha256: 'a'.repeat(64) });
      assert.ok(gate(mismatched, 'operator_attested_allowed').reasons.some((r) => r.code === 'ENDPOINT_NOT_VERIFIED'));
      // reportDigest protects the identity; the approved terms bind it.
      const tampered = { ...verified, endpointIdentity: { kind: 'operator_attested' as const } };
      assert.notEqual(verified.reportDigest, computeSelfForgeReportDigest(tampered));
      assert.ok(gate(tampered as typeof verified).reasons.some((r) => r.code === 'REPORT_DIGEST_MISMATCH'));
      const baseTerms = {
        domain: SELFFORGE_TERMS_DOMAIN, action: 'promote' as const, stateSeq: 1, activeGenerationId: 'gen_1_aaaaaaaa', targetGenerationId: null,
        artifactDigest: candidateDigest, profileDigest: 'f'.repeat(64), tokenizerDigest: 'd'.repeat(64), templateDigest: 'e'.repeat(64),
        suiteDigest: frozenSuite.suiteDigest, runId: 'r1', evalReportId: verified.evalReportId, reportDigest: verified.reportDigest,
        approveTokenizerChange: false, approveTemplateChange: false,
      };
      assert.notEqual(
        computeSelfForgeTermsDigest({ ...baseTerms, endpointIdentity: { candidate: 'verified_managed_server', baseline: 'verified_managed_server', policy: 'verified_required' } }),
        computeSelfForgeTermsDigest({ ...baseTerms, endpointIdentity: { candidate: 'operator_attested', baseline: 'operator_attested', policy: 'operator_attested_allowed' } }),
        'endpoint identity is part of what the approver signs',
      );
    });

    // 4. Loop capture through the REAL orchestrator + REAL API runtime (fake provider at the fetch seam)
    await check('Loop capture: verifier ids from real criteria, delegate task/output as prompt/chosen, retry pair = failed then passing output', async () => {
      const loopWs = join(root, 'loop-ws');
      mkdirSync(loopWs, { recursive: true });
      const svc = new ForgeService({ stateDir: join(stateDir, 'loop-cap'), getTrustedSignerKeys: () => [] });
      const grant = svc.permissionStore.issueGrant({ workspaceDir: loopWs, purpose: 'background-capture', ownerPrincipal: 'owner', eligibleSources: ['*'] });
      svc.captureQueue.setEnabled(loopWs, true, { grantId: grant.grantId });

      // Provider: attempt 1 answers without doing the work; attempt 2 writes the file via write_file.
      let call = 0;
      const providerFetch = (async (_url: string | URL, init?: RequestInit) => {
        call += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: unknown }> };
        const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
        if (call === 1) return json({ content: [{ type: 'text', text: 'I believe the answer file already exists; nothing to do.' }], usage: { input_tokens: 10, output_tokens: 10 } });
        if (call === 2) {
          return json({ content: [{ type: 'tool_use', id: 'tu_w', name: 'write_file', input: { path: 'answer.txt', content: '42\n' } }], usage: { input_tokens: 10, output_tokens: 10 } });
        }
        const sawTool = JSON.stringify(body.messages ?? []).includes('tool_result') || JSON.stringify(body.messages ?? []).includes('tu_w');
        return json({ content: [{ type: 'text', text: sawTool ? 'Wrote answer.txt with 42.' : 'unexpected' }], usage: { input_tokens: 10, output_tokens: 10 } });
      }) as unknown as typeof fetch;
      const adapter = createApiRuntimeAdapter({
        provider: { id: 'anthropic-compatible', model: 'claude-sonnet-4-6' },
        apiKey: 'sk-ant-test-key',
        fetchFn: providerFetch,
        localTools: new LocalWorkspaceToolExecutor({ workspaceDir: loopWs }),
        harnessProfile: 'structured',
      });
      const expr = `node -e "process.exit(require('fs').readFileSync('answer.txt','utf8').trim()==='42'?0:1)"`;
      const spec = {
        goal: 'answer.txt must contain 42',
        exitCriteria: [{ type: 'assertion' as const, expr }],
        maxIterations: 3,
        budget: { tokens: 100_000, costUSD: 5, wallClockMin: 5 },
        approvalCheckpoints: [],
        unattended: false,
      };
      const prompts: string[] = [];
      // Records what the loop handed to Forge and what the queue answered, for the failure message.
      const captureCalls: Array<{ kind: string; sourceId: string; result: unknown }> = [];
      const recordingSink = {
        captureVerifiedLoopTask: (input: Parameters<typeof svc.captureVerifiedLoopTask>[0]) => {
          captureCalls.push({ kind: 'verifier_task', sourceId: input.sourceId, result: svc.captureVerifiedLoopTask(input) });
        },
        captureRetryResolved: (input: Parameters<typeof svc.captureRetryResolved>[0]) => {
          captureCalls.push({ kind: 'retry_resolved', sourceId: input.sourceId, result: svc.captureRetryResolved(input) });
        },
      };
      const orch = new LoopOrchestrator({
        evaluate: async () => Promise.all(spec.exitCriteria.map((c) => evaluateLoopCriterion(c, loopWs))),
        delegate: async (_ctx, gap) => {
          const prompt = buildLoopDelegatePrompt(spec.goal, gap);
          prompts.push(prompt);
          const turn = await runLoopDelegateTurn(adapter, { cwd: loopWs, systemPrompt: prompt });
          return { prompt, output: turn.output, summary: turn.output.slice(0, 200) };
        },
        onVerifiedTask: createLoopForgeCapture(recordingSink, loopWs, 'loop-test'),
      });
      const res = await orch.run(spec);
      assert.equal(res.status, 'converged', JSON.stringify(res.events.map((e) => e.type)));
      assert.equal(res.iterations, 2);
      assert.equal(res.results[0]!.verifierId, 'assertion-expr-exit-zero');
      assert.equal(prompts[0], prompts[1], 'same task retried');
      assert.equal(
        svc.captureStats(loopWs).queuedCount,
        2,
        `one verifier task + one retry pair: ${JSON.stringify({ captureCalls, stats: svc.captureStats(loopWs) })}`,
      );

      const flushed = svc.flushCapture(loopWs);
      assert.ok(flushed.datasetId);
      const dsDir = join(loopWs, '.agent-os', 'forge', 'datasets', flushed.datasetId!);
      const rows = (fmt: string) =>
        readdirSync(dsDir)
          .filter((f) => f.startsWith(fmt) && f.endsWith('.jsonl'))
          .flatMap((f) => readFileSync(join(dsDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>));
      const grpo = rows('grpo');
      const dpo = rows('dpo');
      assert.equal(grpo.length, 1, `grpo rows in ${readdirSync(dsDir).join(',')}`);
      assert.equal(grpo[0]!.verifierId, 'assertion-expr-exit-zero');
      assert.deepEqual(grpo[0]!.expectedAssertions, [`assertion exited 0: ${expr}`]);
      assert.ok(String(grpo[0]!.prompt).includes('answer.txt must contain 42'), 'prompt is the delegate task');
      assert.equal(dpo.length, 1);
      assert.match(String(dpo[0]!.rejected), /already exists; nothing to do/);
      assert.match(String(dpo[0]!.chosen), /Wrote answer\.txt/);

      // Already-passing loop: no delegate ran -> nothing captured.
      const idle = new LoopOrchestrator({
        evaluate: async () => Promise.all(spec.exitCriteria.map((c) => evaluateLoopCriterion(c, loopWs))),
        delegate: () => ({ output: 'unused' }),
        onVerifiedTask: createLoopForgeCapture(svc, loopWs, 'loop-idle'),
      });
      assert.equal((await idle.run(spec)).iterations, 0);
      assert.equal(svc.captureStats(loopWs).queuedCount, 0, 'no capture for a loop that never delegated');

      // Provider error on the first attempt: no failed output -> no retry pair (only the task).
      rmSync(join(loopWs, 'answer.txt'));
      let flakyCalls = 0;
      const flakyFetch = (async (url: string | URL, init?: RequestInit) => {
        flakyCalls += 1;
        if (flakyCalls === 1) return new Response(JSON.stringify({ error: { message: 'bad request' } }), { status: 400, headers: { 'content-type': 'application/json' } });
        if (flakyCalls === 2) call = 1; // continue with the provider's write_file turn
        return providerFetch(url, init);
      }) as unknown as typeof fetch;
      const flaky = createApiRuntimeAdapter({
        provider: { id: 'anthropic-compatible', model: 'claude-sonnet-4-6' },
        apiKey: 'sk-ant-test-key',
        fetchFn: flakyFetch,
        localTools: new LocalWorkspaceToolExecutor({ workspaceDir: loopWs }),
        harnessProfile: 'structured',
      });
      const orch2 = new LoopOrchestrator({
        evaluate: async () => Promise.all(spec.exitCriteria.map((c) => evaluateLoopCriterion(c, loopWs))),
        delegate: async (_ctx, gap) => {
          const prompt = buildLoopDelegatePrompt(spec.goal, gap);
          const turn = await runLoopDelegateTurn(flaky, { cwd: loopWs, systemPrompt: prompt });
          return { prompt, output: turn.output };
        },
        onVerifiedTask: createLoopForgeCapture(svc, loopWs, 'loop-flaky'),
      });
      const res2 = await orch2.run(spec);
      assert.equal(res2.status, 'converged', JSON.stringify(res2.events.map((e) => `${e.type}:${e.message ?? ''}`)));
      const stats = svc.captureStats(loopWs);
      assert.equal(stats.queuedCount, 1, 'only the verifier task; a provider error is not a rejected answer');

      // Capture disabled: the producers queue nothing.
      svc.captureQueue.setEnabled(loopWs, false);
      svc.captureRetryResolved({ workspaceDir: loopWs, sourceId: 's', prompt: 'p', rejected: 'r', chosen: 'c', outcomePassed: true });
      assert.equal(svc.captureStats(loopWs).queuedCount, 0);
      await svc.shutdown();
    });

    // 5. gpu-evidence: probe vs run, provenance, never a GPU claim without a real worker run
    await check('gpu-evidence: probe-only is not_executed; AdapterRAM is estimated; in-process runs never verify a GPU; secrets scrubbed', async () => {
      const cpuSvc = new ForgeService({
        stateDir: join(stateDir, 'gpu-ev'),
        getTrustedSignerKeys: () => [],
        hardwareProbeInput: { platform: 'win32', arch: 'x64', totalRamMb: 32768, cpuModel: 'Test CPU', gpus: [] },
      });
      const ev = await cpuSvc.buildGpuEvidence();
      assert.equal(ev.schema, 'agent-os.forge.gpu-evidence.v2');
      assert.equal(ev.gpuRunVerified, false);
      assert.equal(ev.executionDevice, 'not_executed');
      assert.deepEqual(ev.probe.detectedDevices, []);
      assert.equal(ev.run, undefined);
      assert.ok(!existsSync(join(stateDir, 'gpu-ev', 'forge-runs.json')), 'gpu-evidence never creates the run state file');

      const strix = new ForgeService({
        stateDir: join(stateDir, 'gpu-fb'),
        getTrustedSignerKeys: () => [],
        hardwareProbeInput: {
          platform: 'win32',
          arch: 'x64',
          totalRamMb: 65536,
          cpuModel: 'AMD Ryzen AI MAX+ 395',
          gpus: [{ vendor: 'amd', model: 'Radeon 8060S', unifiedMemory: true, vulkanAvailable: true, vramMb: 4095, adapterRamCapped: true, driverVersion: 'drv-1' }],
        },
      });
      const fb = await strix.buildGpuEvidence();
      assert.equal(fb.executionDevice, 'not_executed', 'a probe never claims the GPU executed anything');
      assert.equal(fb.probe.detectedDevices.length, 1);
      assert.equal(fb.probe.detectedDevices[0]!.memoryMb.provenance, 'estimated', 'AdapterRAM-capped memory is not a measurement');
      assert.equal(fb.probe.memoryBudget.usableBudgetMb.provenance, 'estimated');

      // An in-process (test seam) completed run is never GPU evidence, whatever its telemetry says.
      const fakeRun = {
        runId: 'run_x', backend: 'rocm-peft', workerKind: 'in-process', status: 'completed',
        hyperparams: { method: 'LoRA' }, evidence: { steps: 3, checkpoints: 1, reloadOk: true, done: true },
        telemetry: [{ step: 1, loss: 1, tokensPerSec: 10, memoryMb: 9000, timestamp: 't' }],
      } as unknown as ForgeTrainRun;
      const withRun = await strix.buildGpuEvidence({ run: fakeRun, runSource: 'state-file' });
      assert.equal(withRun.gpuRunVerified, false);
      assert.equal(withRun.executionDevice, 'unknown');
      assert.equal(withRun.run?.peakMemoryMb.provenance, 'unavailable');
      // A real uv worker run whose own device facts show a GPU is verified and its memory measured.
      const uvRun = {
        ...(fakeRun as object), workerKind: 'uv',
        inventory: { python: '3.11', packages: [], device: { platform: 'linux', machine: 'x86_64', torchAvailable: true, cudaAvailable: true, hipVersion: '7.1', deviceCount: 1, deviceName: 'Radeon 8060S', totalMemoryMb: 98304, mlxAvailable: false, metalAvailable: false } },
      } as unknown as typeof fakeRun;
      const real = await strix.buildGpuEvidence({ run: uvRun, runSource: 'panel-api' });
      assert.equal(real.gpuRunVerified, true);
      assert.equal(real.executionDevice, 'gpu');
      assert.equal(real.run?.recordedDevice, 'gpu');
      assert.equal(real.run?.peakMemoryMb.provenance, 'measured');
      assert.equal(real.probe.detectedDevices[0]!.memoryMb.provenance, 'estimated', 'this-machine probe stays separate from the run record');

      // Secrets in any string are scrubbed (HF_TOKEN value, token shapes, home directory).
      const token = `hf_${'A'.repeat(30)}`;
      const scrubbed = scrubEvidenceText(`driver ${token} at /home/someone/x and key sk-${'b'.repeat(24)}`, { HF_TOKEN: token, HOME: '/home/someone' });
      assert.ok(!scrubbed.includes(token) && !scrubbed.includes('/home/someone') && !scrubbed.includes('b'.repeat(24)), scrubbed);
    });

    await check('Loop criteria run through the real platform shell: a failing assertion never passes, quoting survives, npm and gates work on Windows', async () => {
      const ws = join(root, 'criteria-ws');
      mkdirSync(ws, { recursive: true });
      const assertion = (expr: string) => evaluateLoopCriterion({ type: 'assertion', expr }, ws);
      const fileCheck = `node -e "process.exit(require('fs').existsSync('flag.txt') ? 0 : 1)"`;
      assert.equal((await assertion(fileCheck)).passed, false, 'a missing file fails the assertion');
      writeFileSync(join(ws, 'flag.txt'), 'x');
      assert.equal((await assertion(fileCheck)).passed, true, 'the same assertion passes once the file exists');
      assert.equal((await assertion(`node -e "process.exit(process.argv[1] === 'a b' ? 0 : 1)" "a b"`)).passed, true, 'quoted argument with a space');
      assert.equal((await assertion(`node -e "process.exit(process.argv[1] === 'a b' ? 0 : 1)" "a c"`)).passed, false);

      const calls: Array<{ file: string; args: string[]; verbatim: boolean }> = [];
      const exec = async (file: string, args: string[], opts: { windowsVerbatimArguments?: boolean }) => {
        calls.push({ file, args, verbatim: opts.windowsVerbatimArguments === true });
        return {};
      };
      for (const platform of ['win32', 'linux'] as const) {
        calls.length = 0;
        await evaluateLoopCriterion({ type: 'assertion', expr: fileCheck }, ws, { exec, platform });
        await evaluateLoopCriterion({ type: 'tests', mustPass: true }, ws, { exec, platform });
        await evaluateLoopCriterion({ type: 'gate', skill: 'verify-ui' }, ws, { exec, platform });
        const refused = await evaluateLoopCriterion({ type: 'gate', skill: 'verify-ui & del x' }, ws, { exec, platform });
        assert.equal(refused.passed, false, 'a gate name with shell metacharacters is refused');
        if (platform === 'win32') {
          assert.deepEqual(calls.map((c) => c.args), [
            ['/d', '/s', '/c', `"${fileCheck}"`],
            ['/d', '/s', '/c', '"npm run verify-all"'],
            ['/d', '/s', '/c', '"npm run verify-ui"'],
          ]);
          assert.ok(calls.every((c) => c.verbatim && /cmd\.exe$/i.test(c.file)), JSON.stringify(calls));
        } else {
          assert.deepEqual(calls, [
            { file: '/bin/sh', args: ['-c', fileCheck], verbatim: false },
            { file: 'npm', args: ['run', 'verify-all'], verbatim: false },
            { file: 'npm', args: ['run', 'verify-ui'], verbatim: false },
          ]);
        }
      }
      assert.deepEqual(loopShellInvocation('echo hi', 'darwin'), { file: '/bin/sh', args: ['-c', 'echo hi'], windowsVerbatimArguments: false });
    });

    // 6. The real Python worker paths (GRPO verifiers, row classification, token accounting)
    await check('forge_worker.py unit tests (python -m unittest) pass', () => {
      const python = findPython();
      if (!python) {
        console.log('    (skipped: no python3 on PATH — the worker unit tests need Python ≥ 3.10)');
        return;
      }
      const res = spawnSync(python, ['-m', 'unittest', 'discover', '-s', join(REPO_ROOT, 'packages', 'forge', 'worker', 'tests'), '-v'], {
        encoding: 'utf8',
        timeout: 300_000,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      });
      const outText = `${res.stdout ?? ''}${res.stderr ?? ''}`;
      assert.equal(res.status, 0, outText.slice(-3000));
      const ran = /Ran (\d+) tests?/.exec(outText);
      assert.ok(ran && Number(ran[1]) >= 20, `ran ${ran?.[1]} tests`);
      console.log(`    (${ran![1]} worker tests; ${/skipped=(\d+)/.exec(outText)?.[1] ?? 0} skipped)`);
    });

    console.log(`\nverify-phase37-forge-limitations: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

void main();
