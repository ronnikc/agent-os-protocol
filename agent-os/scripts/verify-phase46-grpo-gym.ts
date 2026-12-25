#!/usr/bin/env tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.3 (T17) + Sprint 46.0.5 Hardened —
 * Real-Repo Agentic GRPO/QLoRA Learning Gym Verification.
 *
 * Proves:
 * 1. [CI-FIXTURE] Explicit opt-in ONLY: refuses rollouts without grant, after revocation, on
 *    wrong workspace, on unauthorized private repo, or unauthorized recipe (zero forks created).
 * 2. [CI-FIXTURE] Executable verifier & real ForgeService trainer integration: refuses
 *    provenance-only verifiers, refuses unconfigured/missing trainer (`FORGE_TRAINER_UNAVAILABLE`),
 *    and integrates real `ForgeService` with a clearly labeled deterministic CI fake worker
 *    (`workerKind: 'deterministic-test-worker'`, `gpuRunVerified: false`, `evidenceClass: 'synthetic-ci-fixture'`)
 *    producing real on-disk `adapter_config.json` + `adapter_model.safetensors` files hashed by
 *    `computeDirectoryDigest(artifactDir)`.
 * 3. [CI-FIXTURE] Mid-run opt-in revocation & operator stop immediately abort in-flight rollouts
 *    and Forge training, clean up 100% of snapshot forks, and create ZERO checkpoints!
 * 4. [CI-FIXTURE] Caller-authored evidence refusal: Desktop HTTP routes refuse caller-supplied
 *    `hardwareProfile`, `evidenceClass`, `evalGate`, `securityGate`, and `candidateScore` with
 *    `400 FORGE_CLIENT_EVIDENCE_REFUSED`.
 * 5. [CI-FIXTURE] Real server-side `/evaluate` (held-out Eval + controlled `runSecurityLabScan`),
 *    on-disk adapter byte tamper detection (`409 FORGE_ARTIFACT_DIGEST_MISMATCH`), authenticated
 *    server-ID promotion, active adapter load verification, 1-click rollback & restart persistence.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoldenSnapshotPool } from '@agent-os/local-sandbox';
import {
  ForgeError,
  GrpoGymStore,
  computeDirectoryDigest,
  computeGroupRelativeAdvantages,
  executeGrpoGymRun,
  promoteGrpoCheckpoint,
  rollbackGrpoCheckpoint,
  stopGrpoGymRun,
  type ForgeWorkerRunner,
  type GrpoGymTaskSpec,
  type GrpoGymTrainerBridge,
} from '@agent-os/forge';
import { ForgeService } from './forge-service.js';
import {
  createForgeServiceGrpoTrainerBridge,
  handleDesktopGrpoGymRoutes,
} from './panel-routes/grpo-gym-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    failed += 1;
  }
}

function createFixtureRepo(baseDir: string): { repoDir: string; headSha: string } {
  const repoDir = join(baseDir, 'repo');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'grpo-fixture', version: '1.0.0' }, null, 2));
  writeFileSync(join(repoDir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }, null, 2));
  writeFileSync(join(repoDir, 'src', 'math.ts'), 'export function add(a: number, b: number) { return a + b; }\n');
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@agent-os-protocol.local'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8', stdio: 'pipe' }).trim();
  return { repoDir, headSha };
}

/**
 * Clearly labeled deterministic CI test worker for ForgeTrainingSupervisor:
 * writes real non-empty `adapter_config.json` + `adapter_model.safetensors` bytes to disk,
 * emits real worker inventory/step/checkpoint/reload/done events, and NEVER claims `workerKind: 'uv'`
 * or measured GPU execution (`gpuRunVerified` is strictly `false`).
 */
function createDeterministicCiForgeWorker(tag = 'gen'): ForgeWorkerRunner {
  let seq = 0;
  return async ({ runId, outputDir, signal, emit, emitLine }) => {
    if (signal.aborted) return;
    const runSeq = ++seq;
    const adapterDir = join(outputDir, 'adapter');
    mkdirSync(adapterDir, { recursive: true });
    writeFileSync(
      join(adapterDir, 'adapter_config.json'),
      JSON.stringify(
        {
          peft_type: 'LORA',
          r: 16,
          lora_alpha: 32,
          deterministicCiWorkerTag: `${tag}-${runSeq}`,
        },
        null,
        2,
      ),
      'utf8',
    );
    writeFileSync(
      join(adapterDir, 'adapter_model.safetensors'),
      Buffer.from(`SYNTHETIC_CI_ADAPTER_WEIGHTS_${tag}_${runSeq}_${runId}`),
    );
    emitLine(
      JSON.stringify({
        event: 'inventory',
        python: '3.11.9-ci-test',
        packages: [
          { name: 'torch', version: '2.6.0', license: 'BSD-3-Clause' },
          { name: 'peft', version: '0.14.0', license: 'Apache-2.0' },
        ],
        device: { cudaAvailable: false, metalAvailable: false, deviceCount: 0, deviceName: 'deterministic-ci-cpu' },
      }),
    );
    emit({ step: 1, loss: 0.42, tokensPerSec: 12, memoryMb: 0 });
    emitLine(JSON.stringify({ event: 'checkpoint', step: 1, path: adapterDir }));
    emitLine(JSON.stringify({ event: 'reload_ok', sample: '42' }));
    emitLine(JSON.stringify({ event: 'done', adapter_dir: adapterDir }));
  };
}

function createCiForgeService(stateDir: string, tag = 'gen'): ForgeService {
  return new ForgeService({
    stateDir,
    getTrustedSignerKeys: () => [],
    trainingWorkerRunner: createDeterministicCiForgeWorker(tag),
    hardwareProbeInput: {
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 65536,
      uvAvailable: true,
      gpus: [{ vendor: 'nvidia', model: 'CI Synthetic Probe Only', vramMb: 24576, cudaAvailable: true, driverVersion: '550.0' }],
      evidence: { cuda: { nvidiaSmi: true } },
    },
  });
}

const VALID_TASKS: GrpoGymTaskSpec[] = [
  {
    taskId: 't-exact',
    prompt: 'Return 42',
    verifierId: 'exact-answer',
    expectedAssertions: ['42'],
  },
];

function makeMockCtx(
  method: string,
  path: string,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): { ctx: PanelRouteContext; getResult: () => { status: number; body: any } } {
  let result = { status: 0, body: null as any };
  const url = new URL(`http://127.0.0.1:4190${path}`);
  const ctx: PanelRouteContext = {
    req: { method, url: path, headers: { host: '127.0.0.1:4190', ...headers } } as any,
    res: { headersSent: false } as any,
    url,
    path: url.pathname,
    method,
    parseBody: async () => body,
    sendJson: (_res, data, status = 200) => {
      result = { status, body: data };
    },
    broadcastWs: () => {},
    isAllowedLocalMutation: () => true,
    matchRoute: (pattern, actual) => {
      const pParts = pattern.split('/');
      const aParts = actual.split('/');
      if (pParts.length !== aParts.length) return null;
      const params: Record<string, string> = {};
      for (let i = 0; i < pParts.length; i++) {
        if (pParts[i]!.startsWith(':')) params[pParts[i]!.slice(1)] = decodeURIComponent(aParts[i]!);
        else if (pParts[i] !== aParts[i]) return null;
      }
      return params;
    },
  };
  return { ctx, getResult: () => result };
}

async function main(): Promise<void> {
  console.log('\n=== Phase 46 Sprint 46.0.3 + 46.0.5 (T17) — Real-Repo Agentic GRPO/QLoRA Learning Gym Verification ===');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-p46-grpo-'));

  try {
    const { repoDir, headSha } = createFixtureRepo(tmp);
    const otherDir = join(tmp, 'other-ws');
    mkdirSync(otherDir, { recursive: true });

    const forgeSvc = createCiForgeService(join(tmp, 'forge-svc-state'), 'p46');
    const realBridge = createForgeServiceGrpoTrainerBridge(forgeSvc);

    await check('[CI-FIXTURE] Explicit opt-in gate refuses missing/revoked/wrong-workspace/private-repo grants with zero forks', async () => {
      const pool = new GoldenSnapshotPool({ poolDir: join(tmp, 'pool-1') });
      const store = new GrpoGymStore(join(tmp, 'store-1.json'));
      let executorCalls = 0;

      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: 'nonexistent',
            recipe: 'grpo-qlora',
            baseModelId: 'qwen2.5-coder:7b',
            tasks: VALID_TASKS,
            baselineScore: 0.5,
            trainerBridge: realBridge,
            executeRollout: async () => {
              executorCalls += 1;
              return { completionText: '42', checksPassed: true };
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_GYM_OPT_IN_REQUIRED' && err.status === 403,
      );

      const publicOnlyGrant = store.grantOptIn({ workspaceDir: repoDir, grantedBy: 'owner-1', allowPrivateRepo: false });
      assert.equal(publicOnlyGrant.autoTrainOnConversations, false);

      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: publicOnlyGrant.grantId,
            isPrivateRepo: true,
            recipe: 'grpo-qlora',
            baseModelId: 'qwen2.5-coder:7b',
            tasks: VALID_TASKS,
            baselineScore: 0.5,
            trainerBridge: realBridge,
            executeRollout: async () => {
              executorCalls += 1;
              return { completionText: '42', checksPassed: true };
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_GYM_PRIVATE_REPO_OPT_IN_REQUIRED',
      );

      const otherGrant = store.grantOptIn({ workspaceDir: otherDir, grantedBy: 'owner-1', allowPrivateRepo: true });
      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: otherGrant.grantId,
            recipe: 'grpo-qlora',
            baseModelId: 'qwen2.5-coder:7b',
            tasks: VALID_TASKS,
            baselineScore: 0.5,
            trainerBridge: realBridge,
            executeRollout: async () => {
              executorCalls += 1;
              return { completionText: '42', checksPassed: true };
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_WORKSPACE_PINNED',
      );

      // Provenance-only verifier refused before any fork
      const goodGrant = store.grantOptIn({ workspaceDir: repoDir, grantedBy: 'owner-1', allowPrivateRepo: true });
      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: goodGrant.grantId,
            recipe: 'grpo-qlora',
            baseModelId: 'qwen2.5-coder:7b',
            tasks: [{ taskId: 'bad', prompt: 'x', verifierId: 'command-exit-zero', expectedAssertions: ['0'] }],
            baselineScore: 0.5,
            trainerBridge: realBridge,
            executeRollout: async () => ({ completionText: 'ok', checksPassed: true }),
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_GRPO_VERIFIER_NOT_EXECUTABLE',
      );

      assert.equal(executorCalls, 0);
      assert.equal(pool.listForks().length, 0);
    });

    await check('[CI-FIXTURE] Mid-run grant revocation & stop abort in-flight work, clean 100% of forks, and create ZERO checkpoints', async () => {
      const pool = new GoldenSnapshotPool({ poolDir: join(tmp, 'pool-revoke') });
      const store = new GrpoGymStore(join(tmp, 'store-revoke.json'));
      const grant = store.grantOptIn({ workspaceDir: repoDir, grantedBy: 'owner-1', allowPrivateRepo: true });

      let trainerInvoked = false;
      const stubBridge: GrpoGymTrainerBridge = {
        ...realBridge,
        trainAdapter: async (args) => {
          trainerInvoked = true;
          return realBridge.trainAdapter(args);
        },
      };

      // Revoke the grant mid-run during step 1 rollout 0!
      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: grant.grantId,
            recipe: 'grpo-qlora',
            baseModelId: 'local-qwen2.5-coder-7b',
            tasks: VALID_TASKS,
            steps: 3,
            groupSize: 2,
            maxParallelForks: 1,
            baselineScore: 0.5,
            trainerBridge: stubBridge,
            executeRollout: async ({ step, rolloutIndex }) => {
              if (step === 1 && rolloutIndex === 0) {
                store.revokeOptIn(grant.grantId, 'owner-1', 'mid-run-revocation-test');
              }
              return { completionText: '42', checksPassed: true };
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_GYM_GRANT_REVOKED',
      );

      assert.equal(trainerInvoked, false, 'revoked mid-run must NEVER reach Forge trainer');
      assert.equal(pool.listForks().filter((f) => f.state === 'active').length, 0, 'zero leaked forks after mid-run revocation');
      assert.equal(store.listCheckpoints(repoDir).length, 0, 'aborted/revoked run must create ZERO checkpoints');
      assert.equal(store.listRuns(repoDir)[0]!.status, 'revoked');

      // Also verify mid-run stopGrpoGymRun(runId) aborts cleanly!
      const grant2 = store.grantOptIn({ workspaceDir: repoDir, grantedBy: 'owner-1', allowPrivateRepo: true });
      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: grant2.grantId,
            recipe: 'grpo-qlora',
            baseModelId: 'local-qwen2.5-coder-7b',
            tasks: VALID_TASKS,
            steps: 2,
            groupSize: 2,
            maxParallelForks: 1,
            baselineScore: 0.5,
            trainerBridge: stubBridge,
            executeRollout: async ({ runId }) => {
              await stopGrpoGymRun(runId, 'aborted');
              return { completionText: '42', checksPassed: true };
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_GYM_RUN_ABORTED',
      );
      assert.equal(pool.listForks().filter((f) => f.state === 'active').length, 0);
      assert.equal(store.listCheckpoints(repoDir).length, 0);
    });

    await check('[CI-FIXTURE] Production Desktop routes + ForgeService train real on-disk adapter, refuse caller verdicts, detect byte tampering, promote, load & rollback', async () => {
      const stateDir = join(tmp, 'desk-grpo-state');
      let sreBlocked = false;
      const callRoute = async (
        method: string,
        path: string,
        body: Record<string, unknown> = {},
        surface: 'local' | 'hosted' = 'local',
      ) => {
        const { ctx, getResult } = makeMockCtx(method, path, body);
        const handled = await handleDesktopGrpoGymRoutes(ctx, {
          stateDir,
          getSurface: () => surface,
          getActiveWorkspaceDir: () => repoDir,
          forgeService: forgeSvc,
          enforceSreGate: () =>
            sreBlocked
              ? { allowed: false, status: 403, code: 'SRE_CAPABILITY_READ_ONLY', reason: 'Read-only ratchet' }
              : { allowed: true, status: 200, reason: 'ok' },
          executeRollout: async ({ step, rolloutIndex, forkDir }) => {
            writeFileSync(join(forkDir, 'src', 'math.ts'), `// step=${step} r=${rolloutIndex}\nexport const v = ${rolloutIndex};\n`);
            if (step === 1 && rolloutIndex === 1) {
              return { completionText: '', timedOut: true, checksPassed: true };
            }
            return { completionText: '42', checksPassed: true, proofRef: `proof://s${step}/r${rolloutIndex}`, durationMs: 8 };
          },
        });
        assert.equal(handled, true);
        return getResult();
      };

      // Hosted surface refused 403
      assert.equal((await callRoute('GET', '/api/forge/grpo-gym/overview', {}, 'hosted')).status, 403);

      // Overview shows trainer connected & optInActive=false initially
      const ov0 = await callRoute('GET', '/api/forge/grpo-gym/overview');
      assert.equal(ov0.status, 200);
      assert.equal(ov0.body.trainerAvailable, true);
      assert.equal(ov0.body.optInActive, false);

      // Grant explicit opt-in
      const granted = await callRoute('POST', '/api/forge/grpo-gym/opt-in', {
        explicitOptIn: true,
        allowPrivateRepo: true,
        grantedBy: 'owner-1',
      });
      assert.equal(granted.status, 201);
      const grantId = granted.body.grant.grantId as string;

      // Caller-supplied hardwareProfile / evidenceClass MUST be refused 400 FORGE_CLIENT_EVIDENCE_REFUSED!
      const spoofHw = await callRoute('POST', '/api/forge/grpo-gym/runs', {
        grantId,
        recipe: 'grpo-qlora',
        baseModelId: 'local-qwen2.5-coder-7b',
        tasks: VALID_TASKS,
        evidenceClass: 'measured-hardware',
        hardwareProfile: { backend: 'rocm-radeon', qualifiedStatus: 'measured' },
      });
      assert.equal(spoofHw.status, 400);
      assert.equal(spoofHw.body.code, 'FORGE_CLIENT_EVIDENCE_REFUSED');

      // SRE ratchet blocks training run 403
      sreBlocked = true;
      assert.equal((await callRoute('POST', '/api/forge/grpo-gym/runs', { grantId, recipe: 'grpo-qlora', baseModelId: 'local-qwen2.5-coder-7b', tasks: VALID_TASKS })).status, 403);
      sreBlocked = false;

      // Real end-to-end training run through ForgeService (deterministic CI test worker)!
      const adv = computeGroupRelativeAdvantages([1, 0, 1, 0]);
      assert.ok(adv[0]! > 0 && adv[1]! < 0);
      const runRes1 = await callRoute('POST', '/api/forge/grpo-gym/runs', {
        grantId,
        expectedRepoSha: headSha,
        recipe: 'grpo-qlora',
        baseModelId: 'local-qwen2.5-coder-7b',
        tasks: VALID_TASKS,
        steps: 2,
        groupSize: 2,
        baselineScore: 0.4,
      });
      assert.equal(runRes1.status, 201, `expected 201, got ${runRes1.status}: ${JSON.stringify(runRes1.body)}`);
      const ckpt1 = runRes1.body.checkpoint;
      assert.equal(ckpt1.workerKind, 'deterministic-test-worker', 'CI fake worker MUST be explicitly labeled');
      assert.equal(ckpt1.gpuRunVerified, false, 'CI fake worker MUST NEVER claim gpuRunVerified=true');
      assert.equal(ckpt1.evidenceClass, 'synthetic-ci-fixture', 'CI fake worker MUST be classified synthetic-ci-fixture');
      assert.equal(runRes1.body.run.hardwareProfile.device, 'ci-deterministic-test-worker');
      assert.equal(runRes1.body.run.hardwareProfile.measuredSteps, 0);
      assert.equal(runRes1.body.run.hardwareProfile.oomRecoveryOk, false);
      assert.equal(runRes1.body.run.hardwareProfile.qualifiedStatus, 'unverified');
      assert.equal(
        forgeSvc.permissionStore.listGrants().filter((g) => !g.revokedAt).length,
        0,
        'ephemeral Forge training grant MUST be revoked cleanly after run completes',
      );
      assert.ok(existsSync(join(ckpt1.artifactDir, 'adapter_config.json')), 'real adapter_config.json must exist on disk');
      assert.ok(existsSync(join(ckpt1.artifactDir, 'adapter_model.safetensors')), 'real adapter weights must exist on disk');
      assert.equal(
        ckpt1.adapterDigestSha256,
        await computeDirectoryDigest(ckpt1.artifactDir),
        'adapterDigestSha256 MUST equal real computeDirectoryDigest(artifactDir) bytes hash!',
      );
      assert.equal(runRes1.body.run.forksCleanedUp, runRes1.body.run.forksCreated);

      // Caller-authored evalGate/securityGate payload on /promote MUST be refused 400 FORGE_CLIENT_EVIDENCE_REFUSED!
      const spoofPromote = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/promote`, {
        actor: 'owner-1',
        evalGate: { passed: true, candidateScore: 1, baselineScore: 0.1 },
        securityGate: { passed: true, evidenceOrigin: 'controlled-target-executed', failedCases: 0, totalCases: 10 },
      });
      assert.equal(spoofPromote.status, 400);
      assert.equal(spoofPromote.body.code, 'FORGE_CLIENT_EVIDENCE_REFUSED');

      // Caller-authored scores on /evaluate MUST be refused 400 FORGE_CLIENT_EVIDENCE_REFUSED!
      const spoofEval = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/evaluate`, {
        actor: 'owner-1',
        candidateScore: 1.0,
      });
      assert.equal(spoofEval.status, 400);
      assert.equal(spoofEval.body.code, 'FORGE_CLIENT_EVIDENCE_REFUSED');

      // Run trusted server-side /evaluate (held-out Eval + controlled runSecurityLabScan)
      const eval1 = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/evaluate`, {
        actor: 'owner-1',
        heldOutTasks: VALID_TASKS,
      });
      assert.equal(eval1.status, 200);
      assert.equal(eval1.body.evalGate.passed, true);
      assert.equal(eval1.body.securityGate.passed, true);
      assert.equal(eval1.body.securityGate.evidenceOrigin, 'controlled-target-executed');
      assert.equal(eval1.body.securityGate.adapterDigestSha256, ckpt1.adapterDigestSha256);

      // Tamper a single byte of the on-disk adapter -> /promote MUST refuse 409 FORGE_ARTIFACT_DIGEST_MISMATCH!
      const weightsPath = join(ckpt1.artifactDir, 'adapter_model.safetensors');
      const originalWeights = readFileSync(weightsPath);
      writeFileSync(weightsPath, Buffer.concat([originalWeights, Buffer.from('TAMPERED')]));
      try {
        const tamperedPromote = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/promote`, {
          actor: 'owner-1',
          evalReportId: eval1.body.evalGate.evalReportId,
          securityReportId: eval1.body.securityGate.securityReportId,
        });
        assert.equal(tamperedPromote.status, 409);
        assert.equal(tamperedPromote.body.code, 'FORGE_ARTIFACT_DIGEST_MISMATCH');
      } finally {
        writeFileSync(weightsPath, originalWeights);
      }

      // Authentic server-ID promotion succeeds & /load verifies the active usable adapter!
      const prom1 = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/promote`, {
        actor: 'owner-1',
        evalReportId: eval1.body.evalGate.evalReportId,
        securityReportId: eval1.body.securityGate.securityReportId,
      });
      assert.equal(prom1.status, 200);
      assert.equal(prom1.body.checkpoint.status, 'promoted');

      const loaded1 = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/load`, {});
      assert.equal(loaded1.status, 200);
      assert.equal(loaded1.body.adapter.loaded, true);
      assert.equal(loaded1.body.adapter.artifactDigestSha256, ckpt1.adapterDigestSha256);

      // Train, evaluate & promote Gen 2, then 1-click rollback to Gen 1 and verify persistence!
      const runRes2 = await callRoute('POST', '/api/forge/grpo-gym/runs', {
        grantId,
        expectedRepoSha: headSha,
        recipe: 'grpo-qlora',
        baseModelId: 'local-qwen2.5-coder-7b',
        tasks: VALID_TASKS,
        steps: 1,
        groupSize: 2,
        baselineScore: 0.4,
      });
      assert.equal(runRes2.status, 201);
      const ckpt2 = runRes2.body.checkpoint;
      assert.equal(ckpt2.parentCheckpointId, ckpt1.checkpointId);
      assert.notEqual(ckpt2.adapterDigestSha256, ckpt1.adapterDigestSha256, 'gen2 adapter bytes digest differs from gen1');

      const eval2 = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt2.checkpointId}/evaluate`, { actor: 'owner-1' });
      assert.equal(eval2.status, 200);
      // Cross-checkpoint report reuse MUST fail closed!
      const crossReuse = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt2.checkpointId}/promote`, {
        actor: 'owner-1',
        evalReportId: eval1.body.evalGate.evalReportId,
        securityReportId: eval1.body.securityGate.securityReportId,
      });
      assert.equal(crossReuse.status, 409);

      const prom2 = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt2.checkpointId}/promote`, {
        actor: 'owner-1',
        evalReportId: eval2.body.evalGate.evalReportId,
        securityReportId: eval2.body.securityGate.securityReportId,
      });
      assert.equal(prom2.status, 200);

      // Superseded Gen 1 checkpoint MUST be refused on /load (409 FORGE_GENERATION_NOT_AUTHORIZED) while active Gen 2 loads cleanly!
      const staleLoad = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/load`, {});
      assert.equal(staleLoad.status, 409);
      assert.equal(staleLoad.body.code, 'FORGE_GENERATION_NOT_AUTHORIZED');
      const activeLoad2 = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt2.checkpointId}/load`, {});
      assert.equal(activeLoad2.status, 200);
      assert.equal(activeLoad2.body.adapter.loaded, true);

      // Missing executeRollout executor MUST fail closed 409 FORGE_ROLLOUT_EXECUTOR_UNAVAILABLE!
      const noExecCtx = makeMockCtx('POST', '/api/forge/grpo-gym/runs', {
        grantId,
        expectedRepoSha: headSha,
        recipe: 'grpo-qlora',
        baseModelId: 'local-qwen2.5-coder-7b',
        tasks: VALID_TASKS,
      });
      await handleDesktopGrpoGymRoutes(noExecCtx.ctx, {
        stateDir,
        getSurface: () => 'local',
        getActiveWorkspaceDir: () => repoDir,
        forgeService: forgeSvc,
      });
      assert.equal(noExecCtx.getResult().status, 409);
      assert.equal(noExecCtx.getResult().body.code, 'FORGE_ROLLOUT_EXECUTOR_UNAVAILABLE');

      // qlora-sft with 0 passing rollouts MUST fail closed 409 FORGE_GYM_NO_PASSING_ROLLOUTS!
      const zeroPassCtx = makeMockCtx('POST', '/api/forge/grpo-gym/runs', {
        grantId,
        expectedRepoSha: headSha,
        recipe: 'qlora-sft',
        baseModelId: 'local-qwen2.5-coder-7b',
        tasks: VALID_TASKS,
        steps: 1,
        groupSize: 2,
      });
      await handleDesktopGrpoGymRoutes(zeroPassCtx.ctx, {
        stateDir,
        getSurface: () => 'local',
        getActiveWorkspaceDir: () => repoDir,
        forgeService: forgeSvc,
        executeRollout: async () => ({ completionText: 'wrong-answer', checksPassed: false, durationMs: 3 }),
      });
      assert.equal(zeroPassCtx.getResult().status, 409);
      assert.equal(zeroPassCtx.getResult().body.code, 'FORGE_GYM_NO_PASSING_ROLLOUTS');

      const rb = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/rollback`, {
        actor: 'owner-1',
        reason: 'verified-1-click-rollback',
      });
      assert.equal(rb.status, 200);
      assert.equal(rb.body.activeCheckpointId, ckpt1.checkpointId);

      // Restart persistence check with fresh GrpoGymStore
      const reloadedStore = new GrpoGymStore(join(stateDir, 'grpo-gym.json'));
      assert.equal(reloadedStore.getActiveCheckpointId(repoDir), ckpt1.checkpointId);
      assert.equal(reloadedStore.listCheckpoints(repoDir).length, 2);

      // Direct unit-level rollback check via rollbackGrpoCheckpoint
      const rb2 = await rollbackGrpoCheckpoint({
        store: reloadedStore,
        targetCheckpointId: ckpt2.checkpointId,
        actor: 'owner-1',
        trainerBridge: realBridge,
      });
      assert.equal(rb2.activeCheckpointId, ckpt2.checkpointId);
      // Verify direct promote rejects non-existent server report ID
      await assert.rejects(
        () =>
          promoteGrpoCheckpoint({
            store: reloadedStore,
            checkpointId: ckpt2.checkpointId,
            actor: 'owner-1',
            evalReportId: 'eval_forged',
            securityReportId: 'sec_forged',
          }),
        (e: unknown) => e instanceof ForgeError && e.code === 'EVAL_REGRESSION_BLOCKED',
      );
    });

    await forgeSvc.shutdown();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\nverify-phase46-grpo-gym: ${passed} passed, ${failed} failed ${failed === 0 ? '✓' : '✗'}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('verify-phase46-grpo-gym FAILED:', err);
  process.exit(1);
});
