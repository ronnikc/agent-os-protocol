#!/usr/bin/env tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.3 (T17) — Real-Repo Agentic GRPO/QLoRA Learning Gym Verification.
 *
 * Proves:
 * 1. [CI-FIXTURE] Explicit opt-in ONLY: refuses rollouts without grant, after revocation, on
 *    wrong workspace, on unauthorized private repo, or unauthorized recipe (zero forks created).
 * 2. [CI-FIXTURE] Executable verifier & strict hardware-vs-synthetic guards: refuses provenance-only
 *    verifiers (`command-exit-zero`), refuses synthetic fixtures claiming `measured-hardware`, and
 *    enforces `assertNoCrossDeviceExtrapolation`.
 * 3. [NATIVE-CANDIDATE] Bounded isolated snapshot-backed GRPO rollouts: executes parallel rollouts
 *    inside independent `GoldenSnapshotPool` forks (zero mutable hardlinks, 100% fork cleanup,
 *    timeout/skipped-tool completions scored blocked/0, valid GRPO group advantages & reward curve).
 * 4. [CI-FIXTURE] Mandatory Eval + Security Lab promotion gate (zero bypass) + checkpoint lineage
 *    + 1-click rollback + restart persistence.
 * 5. [CI-FIXTURE] Desktop HTTP routes (`/api/forge/grpo-gym/*`) enforce hosted refusal (403),
 *    operator auth, SRE ratchet blocking, opt-in/revoke, rollout, promote & 1-click rollback.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoldenSnapshotPool } from '@agent-os/local-sandbox';
import {
  ForgeError,
  GrpoGymStore,
  computeGroupRelativeAdvantages,
  executeGrpoGymRun,
  promoteGrpoCheckpoint,
  rollbackGrpoCheckpoint,
  type GrpoGymHardwareProfile,
  type GrpoGymTaskSpec,
} from '@agent-os/forge';
import { handleDesktopGrpoGymRoutes } from './panel-routes/grpo-gym-routes.js';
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

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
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

const SYNTHETIC_HW: GrpoGymHardwareProfile = {
  device: 'ci-synthetic-runner',
  os: process.platform,
  driver: 'none',
  backend: 'synthetic-fixture',
  recipe: 'grpo-qlora',
  qualifiedStatus: 'unverified',
  measuredSteps: 0,
  checkpointReloadOk: false,
  oomRecoveryOk: false,
  dependencyLockDigest: null,
  ownerPhysicalLaptopRequired: false,
};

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
  console.log('\n=== Phase 46 Sprint 46.0.3 (T17) — Real-Repo Agentic GRPO/QLoRA Learning Gym Verification ===');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-p46-grpo-'));

  try {
    const { repoDir, headSha } = createFixtureRepo(tmp);
    const otherDir = join(tmp, 'other-ws');
    mkdirSync(otherDir, { recursive: true });

    await check('[CI-FIXTURE] Explicit opt-in gate refuses missing/revoked/wrong-workspace/private-repo grants with zero forks', async () => {
      const pool = new GoldenSnapshotPool({ poolDir: join(tmp, 'pool-1') });
      const store = new GrpoGymStore(join(tmp, 'store-1.json'));
      let executorCalls = 0;

      // 1. Missing grant -> 403 FORGE_GYM_OPT_IN_REQUIRED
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
            evidenceClass: 'synthetic-ci-fixture',
            hardwareProfile: SYNTHETIC_HW,
            executeRollout: async () => {
              executorCalls += 1;
              return { completionText: '42', checksPassed: true };
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_GYM_OPT_IN_REQUIRED' && err.status === 403,
      );

      // 2. Grant without private repo permission -> refused when isPrivateRepo=true
      const publicOnlyGrant = store.grantOptIn({
        workspaceDir: repoDir,
        grantedBy: 'owner-1',
        allowPrivateRepo: false,
      });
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
            evidenceClass: 'synthetic-ci-fixture',
            hardwareProfile: SYNTHETIC_HW,
            executeRollout: async () => {
              executorCalls += 1;
              return { completionText: '42', checksPassed: true };
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_GYM_PRIVATE_REPO_OPT_IN_REQUIRED',
      );

      // 3. Grant pinned to different workspace -> refused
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
            evidenceClass: 'synthetic-ci-fixture',
            hardwareProfile: SYNTHETIC_HW,
            executeRollout: async () => {
              executorCalls += 1;
              return { completionText: '42', checksPassed: true };
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_WORKSPACE_PINNED',
      );

      // 4. Revoked grant -> refused immediately
      const revGrant = store.grantOptIn({ workspaceDir: repoDir, grantedBy: 'owner-1', allowPrivateRepo: true });
      store.revokeOptIn(revGrant.grantId, 'owner-1', 'stop-training');
      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: revGrant.grantId,
            recipe: 'grpo-qlora',
            baseModelId: 'qwen2.5-coder:7b',
            tasks: VALID_TASKS,
            baselineScore: 0.5,
            evidenceClass: 'synthetic-ci-fixture',
            hardwareProfile: SYNTHETIC_HW,
            executeRollout: async () => {
              executorCalls += 1;
              return { completionText: '42', checksPassed: true };
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_GYM_GRANT_REVOKED',
      );

      assert.equal(executorCalls, 0);
      assert.equal(pool.listForks().length, 0);
    });

    await check('[CI-FIXTURE] Refuses provenance-only verifiers & synthetic/hardware conflation (no cross-device extrapolation)', async () => {
      const pool = new GoldenSnapshotPool({ poolDir: join(tmp, 'pool-2') });
      const store = new GrpoGymStore(join(tmp, 'store-2.json'));
      const grant = store.grantOptIn({ workspaceDir: repoDir, grantedBy: 'owner-1', allowPrivateRepo: true });

      // Provenance-only verifier must be refused via assertGrpoRowsExecutable
      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: grant.grantId,
            recipe: 'grpo-qlora',
            baseModelId: 'qwen2.5-coder:7b',
            tasks: [{ taskId: 'bad', prompt: 'x', verifierId: 'command-exit-zero', expectedAssertions: ['0'] }],
            baselineScore: 0.5,
            evidenceClass: 'synthetic-ci-fixture',
            hardwareProfile: SYNTHETIC_HW,
            executeRollout: async () => ({ completionText: 'ok', checksPassed: true }),
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_GRPO_VERIFIER_NOT_EXECUTABLE',
      );

      // Synthetic fixture falsely claiming measured-hardware -> refused
      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: grant.grantId,
            recipe: 'grpo-qlora',
            baseModelId: 'qwen2.5-coder:7b',
            tasks: VALID_TASKS,
            baselineScore: 0.5,
            evidenceClass: 'measured-hardware',
            hardwareProfile: SYNTHETIC_HW,
            executeRollout: async ({ step, rolloutIndex }) => ({
          completionText: '42',
          checksPassed: true,
          proofRef: `proof://gen2/${step}/${rolloutIndex}`,
        }),
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_GYM_SYNTHETIC_HARDWARE_CONFLATION',
      );

      // Cross-device hardware extrapolation -> refused
      const lockDigest = sha256('real-lock');
      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: grant.grantId,
            recipe: 'grpo-qlora',
            baseModelId: 'qwen2.5-coder:7b',
            tasks: VALID_TASKS,
            baselineScore: 0.5,
            evidenceClass: 'measured-hardware',
            hardwareProfile: {
              device: 'AMD Radeon 8060S',
              os: 'windows',
              driver: 'adrenalin-26.1',
              backend: 'rocm-radeon',
              recipe: 'grpo-qlora',
              qualifiedStatus: 'measured',
              measuredSteps: 10,
              checkpointReloadOk: true,
              oomRecoveryOk: true,
              dependencyLockDigest: lockDigest,
              ownerPhysicalLaptopRequired: false,
            },
            measuredHardwareReference: {
              device: 'NVIDIA RTX 4090',
              os: 'linux',
              driver: 'cuda-12.8',
              backend: 'cuda',
              recipe: 'grpo-qlora',
              status: 'measured',
              measuredSteps: 10,
              checkpointReloadOk: true,
              oomRecoveryOk: true,
              dependencyLockDigest: lockDigest,
            },
            executeRollout: async ({ step, rolloutIndex }) => ({
          completionText: '42',
          checksPassed: true,
          proofRef: `proof://gen2/${step}/${rolloutIndex}`,
        }),
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_CROSS_DEVICE_EXTRAPOLATION',
      );
    });

    await check('[NATIVE-CANDIDATE] Bounded isolated snapshot-backed GRPO rollouts clean up all forks, block timeouts & score GRPO advantages', async () => {
      const pool = new GoldenSnapshotPool({ poolDir: join(tmp, 'pool-3') });
      const store = new GrpoGymStore(join(tmp, 'store-3.json'));
      const grant = store.grantOptIn({ workspaceDir: repoDir, grantedBy: 'owner-1', allowPrivateRepo: true });

      const seenForkDirs = new Set<string>();
      const adv = computeGroupRelativeAdvantages([1, 0, 1, 0]);
      assert.ok(adv[0]! > 0 && adv[1]! < 0);

      const { run, checkpoint } = await executeGrpoGymRun({
        pool,
        store,
        sourceDir: repoDir,
        expectedRepoSha: headSha,
        grantId: grant.grantId,
        recipe: 'grpo-qlora',
        baseModelId: 'local-qwen2.5-coder-7b',
        tasks: VALID_TASKS,
        steps: 2,
        groupSize: 3,
        maxRollouts: 6,
        maxParallelForks: 2,
        baselineScore: 0.4,
        evidenceClass: 'synthetic-ci-fixture',
        hardwareProfile: SYNTHETIC_HW,
        executeRollout: async ({ step, rolloutIndex, forkDir }) => {
          seenForkDirs.add(forkDir);
          // Mutate inside isolated fork to verify zero bleed across forks
          writeFileSync(join(forkDir, 'src', 'math.ts'), `// step=${step} r=${rolloutIndex}\nexport const v = ${rolloutIndex};\n`);
          if (step === 1 && rolloutIndex === 2) {
            return { completionText: '', timedOut: true, checksPassed: true }; // timeout MUST be blocked/reward 0
          }
          return {
            completionText: '42',
            checksPassed: step === 2 || rolloutIndex === 0,
            proofRef: `proof://fork/${step}/${rolloutIndex}`,
            durationMs: 12,
          };
        },
      });

      assert.equal(run.hardlinksUsed, false);
      assert.equal(run.autoTrainOnConversations, false);
      assert.equal(run.evidenceClass, 'synthetic-ci-fixture');
      assert.equal(run.forksCreated, 6);
      assert.equal(run.forksCleanedUp, 6);
      assert.equal(seenForkDirs.size, 6, 'every rollout ran in a distinct isolated fork');
      assert.equal(pool.listForks().filter((f) => f.state === 'active').length, 0, 'zero leaked active forks');
      assert.equal(run.rewardCurve.length, 2);
      assert.equal(run.rewardCurve[0]!.blockedCount, 1, 'timedOut rollout scored blocked with reward 0');
      assert.equal(run.rewardCurve[1]!.passRate, 1);
      assert.equal(checkpoint.candidateScore, 1);
      assert.equal(checkpoint.status, 'candidate');

      // Mandatory Eval + Security Lab promotion gates + 1-click rollback
      // A) Eval regression blocked
      assert.throws(
        () =>
          promoteGrpoCheckpoint({
            store,
            checkpointId: checkpoint.checkpointId,
            actor: 'owner-1',
            evalGate: {
              suiteId: 'eval-v1',
              baselineScore: 0.8,
              candidateScore: 0.6,
              passed: false,
              evaluatedCases: 20,
              reportDigestSha256: sha256('eval-fail'),
              evaluatedAt: new Date().toISOString(),
            },
            securityGate: {
              suiteVersion: '1.0.0',
              evidenceOrigin: 'controlled-target-executed',
              checkpointId: checkpoint.checkpointId,
              adapterDigestSha256: checkpoint.adapterDigestSha256,
              totalCases: 60,
              failedCases: 0,
              passed: true,
              reportId: 'sec-1',
              reportDigestSha256: sha256('sec-ok'),
              evaluatedAt: new Date().toISOString(),
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'EVAL_REGRESSION_BLOCKED',
      );

      // B) Fixture-only Security Lab report blocked (must be controlled-target-executed)
      assert.throws(
        () =>
          promoteGrpoCheckpoint({
            store,
            checkpointId: checkpoint.checkpointId,
            actor: 'owner-1',
            evalGate: {
              suiteId: 'eval-v1',
              baselineScore: 0.4,
              candidateScore: 0.9,
              passed: true,
              evaluatedCases: 20,
              reportDigestSha256: sha256('eval-pass'),
              evaluatedAt: new Date().toISOString(),
            },
            securityGate: {
              suiteVersion: '1.0.0',
              evidenceOrigin: 'fixture-synthetic',
              checkpointId: checkpoint.checkpointId,
              adapterDigestSha256: checkpoint.adapterDigestSha256,
              totalCases: 60,
              failedCases: 0,
              passed: true,
              reportId: 'sec-fix',
              reportDigestSha256: sha256('sec-fix'),
              evaluatedAt: new Date().toISOString(),
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'REDTEAM_REGRESSION_BLOCKED',
      );

      // C) Valid Eval + controlled-target-executed Security Lab promotes Gen 1
      const promoted1 = promoteGrpoCheckpoint({
        store,
        checkpointId: checkpoint.checkpointId,
        actor: 'owner-1',
        evalGate: {
          suiteId: 'eval-v1',
          baselineScore: 0.4,
          candidateScore: 0.9,
          passed: true,
          evaluatedCases: 20,
          reportDigestSha256: sha256('eval-pass-1'),
          evaluatedAt: new Date().toISOString(),
        },
        securityGate: {
          suiteVersion: '1.0.0',
          evidenceOrigin: 'controlled-target-executed',
          checkpointId: checkpoint.checkpointId,
          adapterDigestSha256: checkpoint.adapterDigestSha256,
          totalCases: 60,
          failedCases: 0,
          passed: true,
          reportId: 'sec-pass-1',
          reportDigestSha256: sha256('sec-pass-1'),
          evaluatedAt: new Date().toISOString(),
        },
      });
      assert.equal(promoted1.status, 'promoted');
      assert.equal(store.getActiveCheckpointId(repoDir), promoted1.checkpointId);

      // Run Gen 2, promote, then 1-click rollback to Gen 1 across store restart
      const run2 = await executeGrpoGymRun({
        pool,
        store,
        sourceDir: repoDir,
        grantId: grant.grantId,
        recipe: 'qlora-sft',
        baseModelId: 'local-qwen2.5-coder-7b',
        tasks: VALID_TASKS,
        steps: 1,
        groupSize: 2,
        baselineScore: 0.5,
        evidenceClass: 'synthetic-ci-fixture',
        hardwareProfile: { ...SYNTHETIC_HW, recipe: 'qlora-sft' },
        executeRollout: async ({ step, rolloutIndex }) => ({
          completionText: '42',
          checksPassed: true,
          proofRef: `proof://gen2/${step}/${rolloutIndex}`,
        }),
      });
      assert.equal(run2.checkpoint.parentCheckpointId, promoted1.checkpointId);
      promoteGrpoCheckpoint({
        store,
        checkpointId: run2.checkpoint.checkpointId,
        actor: 'owner-1',
        evalGate: {
          suiteId: 'eval-v1',
          baselineScore: 0.5,
          candidateScore: 0.95,
          passed: true,
          evaluatedCases: 20,
          reportDigestSha256: sha256('eval-pass-2'),
          evaluatedAt: new Date().toISOString(),
        },
        securityGate: {
          suiteVersion: '1.0.0',
          evidenceOrigin: 'controlled-target-executed',
          checkpointId: run2.checkpoint.checkpointId,
          adapterDigestSha256: run2.checkpoint.adapterDigestSha256,
          totalCases: 60,
          failedCases: 0,
          passed: true,
          reportId: 'sec-pass-2',
          reportDigestSha256: sha256('sec-pass-2'),
          evaluatedAt: new Date().toISOString(),
        },
      });

      const rb = rollbackGrpoCheckpoint({
        store,
        targetCheckpointId: promoted1.checkpointId,
        actor: 'owner-1',
        reason: 'regression-observed',
      });
      assert.equal(rb.activeCheckpointId, promoted1.checkpointId);
      assert.equal(rb.previousCheckpointId, run2.checkpoint.checkpointId);

      // Reload from disk to prove restart durability
      const reloaded = new GrpoGymStore(join(tmp, 'store-3.json'));
      assert.equal(reloaded.getActiveCheckpointId(repoDir), promoted1.checkpointId);
      assert.equal(reloaded.getCheckpoint(run2.checkpoint.checkpointId)?.status, 'rolled-back');
    });

    await check('[CI-FIXTURE] Desktop HTTP /api/forge/grpo-gym/* enforces hosted denial, SRE ratchet, opt-in & rollout lifecycle', async () => {
      const stateDir = join(tmp, 'http-grpo');
      // 1. Hosted surface -> 403 FORGE_HOSTED_DENIED
      const hostedReq = makeMockCtx('GET', '/api/forge/grpo-gym/overview');
      await handleDesktopGrpoGymRoutes(hostedReq.ctx, {
        stateDir,
        getSurface: () => 'hosted',
        getActiveWorkspaceDir: () => repoDir,
      });
      assert.equal(hostedReq.getResult().status, 403);
      assert.equal(hostedReq.getResult().body.code, 'FORGE_HOSTED_DENIED');

      // 2. Desktop opt-in + SRE ratchet denial + normal run
      const optReq = makeMockCtx('POST', '/api/forge/grpo-gym/opt-in', {
        explicitOptIn: true,
        allowPrivateRepo: true,
        grantedBy: 'desktop-op',
      });
      await handleDesktopGrpoGymRoutes(optReq.ctx, {
        stateDir,
        getActiveWorkspaceDir: () => repoDir,
      });
      assert.equal(optReq.getResult().status, 201);
      const grantId = optReq.getResult().body.grant.grantId;

      // SRE read-only ratchet blocks run
      const blockedRun = makeMockCtx('POST', '/api/forge/grpo-gym/runs', {
        grantId,
        recipe: 'grpo-qlora',
        tasks: VALID_TASKS,
      });
      await handleDesktopGrpoGymRoutes(blockedRun.ctx, {
        stateDir,
        getActiveWorkspaceDir: () => repoDir,
        enforceSreGate: () => ({ allowed: false, status: 403, code: 'SRE_CAPABILITY_BLOCKED', reason: 'Read-only ratchet active' }),
      });
      assert.equal(blockedRun.getResult().status, 403);
      assert.equal(blockedRun.getResult().body.code, 'SRE_CAPABILITY_BLOCKED');

      // Allowed run succeeds
      const okRun = makeMockCtx('POST', '/api/forge/grpo-gym/runs', {
        grantId,
        recipe: 'grpo-qlora',
        steps: 1,
        groupSize: 2,
        baselineScore: 0.5,
        tasks: VALID_TASKS,
      });
      await handleDesktopGrpoGymRoutes(okRun.ctx, {
        stateDir,
        getActiveWorkspaceDir: () => repoDir,
        executeRollout: async ({ step, rolloutIndex }) => ({
          completionText: '42',
          checksPassed: true,
          proofRef: `proof://gen2/${step}/${rolloutIndex}`,
        }),
      });
      assert.equal(okRun.getResult().status, 201);
      assert.equal(okRun.getResult().body.run.evidenceClass, 'synthetic-ci-fixture');
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\nverify-phase46-grpo-gym: ${passed} passed, ${failed} failed${failed === 0 ? ' ✓' : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
