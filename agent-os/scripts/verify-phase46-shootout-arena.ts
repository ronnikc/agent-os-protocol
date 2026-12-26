// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.2 (T16) + Sprint 46.0.5 Hardened Verification Suite —
 * Multi-Model & Agent Shootout Arena:
 * - Pre-run fail-closed consent, privacy, server-side billing/visibility, and server-side spend
 *   reservation gates (defeating caller billing/estimate/visibility spoofing)
 * - Unconfigured Desktop & Hosted runners return honest `unavailable` / `adoptable: false` /
 *   `patchDigestSha256: null` (zero placeholder metrics or fabricated patches)
 * - 4-contender isolated snapshot shootout on exact pinned commit SHA with real acceptance command
 *   execution (stripped secret env) & real controlled `runSecurityLabScan` + secret-hygiene gates
 * - Per-contender SRE & cumulative spend cap enforcement blocking subsequent contenders mid-run
 * - Deliberate Review & Adopt onto real isolated Git review branch worktree (`explicitHumanApproval`,
 *   `main` HEAD/worktree untouched, dirty-target refusal, base-SHA-drift refusal, existing-branch
 *   refusal, protected-branch refusal, Security Lab failure refusal, patch-digest pinning, rollback)
 * - Hosted HTTP routes: RBAC, Desktop-only `antigravity-agy` boundary, unconfigured provider honesty,
 *   private-lobby visibility enforcement, fail-closed `409 SHOOTOUT_REPO_NOT_CONNECTED`, real branch
 *   adoption commit SHA, and SQLite restart persistence
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoldenSnapshotPool } from '@agent-os/local-sandbox';
import { SqliteLobbyStore } from '@agent-os/lobby-server';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import {
  ShootoutArenaError,
  ShootoutArenaStore,
  adoptShootoutContenderPatch,
  executeShootoutArena,
  type ShootoutContenderSpec,
} from '../../packages/relay/src/shootout-arena.js';
import { handleHostedShootoutRoutes } from '../../packages/lobby-server/src/routes/shootout-routes.js';
import {
  createProductionDesktopAcceptanceRunner,
  handleDesktopShootoutRoutes,
  productionDesktopSecurityChecker,
} from './panel-routes/shootout-routes.js';

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

function createFixtureRepo(dir: string): string {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'shootout-fixture', version: '1.0.0' }, null, 2));
  writeFileSync(join(dir, 'src', 'calc.mjs'), 'export function sum(a, b) { return a - b; }\n');
  writeFileSync(
    join(dir, 'src', 'calc.test.mjs'),
    `import { sum } from './calc.mjs';\nif (process.env.OPENAI_API_KEY) { console.error('HOST SECRET LEAKED'); process.exit(9); }\nif (sum(2, 3) !== 5) { console.error('sum failed'); process.exit(1); }\nconsole.log('calc test passed');\n`,
  );
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@agent-os-protocol.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Agent OS Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'buggy sum'], { cwd: dir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function makeDesktopCaller(deps: Parameters<typeof handleDesktopShootoutRoutes>[1]) {
  return async (method: string, path: string, body: Record<string, unknown> = {}) => {
    let status = 0;
    let payload: any = null;
    const handled = await handleDesktopShootoutRoutes(
      {
        req: { method, headers: { host: '127.0.0.1:4800' } } as IncomingMessage,
        res: {} as ServerResponse,
        url: new URL(`http://127.0.0.1:4800${path}`),
        path,
        method,
        parseBody: async () => body,
        sendJson: (_r, d, s = 200) => {
          payload = d;
          status = s;
        },
        isAllowedLocalMutation: () => true,
        matchRoute: (pattern, actual) => {
          const p = pattern.split('/');
          const a = actual.split('/');
          if (p.length !== a.length) return null;
          const out: Record<string, string> = {};
          for (let i = 0; i < p.length; i += 1) {
            if (p[i]!.startsWith(':')) out[p[i]!.slice(1)] = decodeURIComponent(a[i]!);
            else if (p[i] !== a[i]) return null;
          }
          return out;
        },
        broadcastWs: () => {},
      },
      deps,
    );
    assert.equal(handled, true);
    return { status, payload };
  };
}

async function main(): Promise<void> {
  console.log('\n=== Phase 46 Sprint 46.0.2 + 46.0.5 (T16) — Multi-Model & Agent Shootout Arena Verification ===');
  const tmpRoot = mkdtempSync(join(tmpdir(), 'aos-p46-shootout-'));
  try {
    const repoDir = join(tmpRoot, 'repo');
    const headSha = createFixtureRepo(repoDir);

    const fourContenders: ShootoutContenderSpec[] = [
      {
        contenderId: 'agy-neon',
        label: 'Antigravity agy/ACP (Gemini 4 Neon)',
        provider: 'antigravity-agy',
        model: 'gemini-4-neon',
        executionMode: 'full-harness',
        billingMode: 'subscription-entitled',
        harnessProfile: 'antigravity-acp-default',
      },
      {
        contenderId: 'meta-muse',
        label: 'Meta Muse Standard',
        provider: 'meta-muse-compatible',
        model: 'muse-spark-1.3',
        executionMode: 'model-only',
        billingMode: 'metered-api',
        estimatedMaxCostUsd: 0.04,
      },
      {
        contenderId: 'xai-grok',
        label: 'xAI Grok 4',
        provider: 'xai-compatible',
        model: 'grok-4',
        executionMode: 'model-only',
        billingMode: 'metered-api',
        estimatedMaxCostUsd: 0.05,
      },
      {
        contenderId: 'local-ollama',
        label: 'Local Ollama (Qwen 2.5 Coder)',
        provider: 'local-ollama',
        model: 'qwen2.5-coder:7b',
        executionMode: 'full-harness',
        billingMode: 'local-free',
        harnessProfile: 'local-tool-harness',
      },
    ];

    await test('[CI-FIXTURE] Fail-closed pre-run consent, server-side billing/estimate/visibility spoofing & budget gates (zero execution)', async () => {
      const pool = new GoldenSnapshotPool({ poolDir: join(tmpRoot, 'pool-neg') });
      let executed = 0;
      const runWith = (overrides: Partial<Parameters<typeof executeShootoutArena>[0]>) =>
        executeShootoutArena({
          title: 'Fix sum()',
          prompt: 'Fix sum(a, b) to add instead of subtract.',
          sourceWorkspaceDir: repoDir,
          expectedRepoSha: headSha,
          repositoryVisibility: 'private',
          contenders: fourContenders,
          consent: {
            paidUsageApproved: true,
            maxTotalBudgetUsd: 1.0,
            externalCodeSharingApproved: true,
          },
          pool,
          executeContender: async () => {
            executed += 1;
            return { summary: 'should never run' };
          },
          runAcceptanceTests: async () => ({ passedCount: 0, totalCount: 1, exitCode: 1, durationMs: 1, summary: '' }),
          ...overrides,
        });

      await assert.rejects(
        () => runWith({ contenders: [fourContenders[0]!] }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_INVALID_CONTENDER_COUNT',
      );
      await assert.rejects(
        () =>
          runWith({
            contenders: Array.from({ length: 7 }, (_, i) => ({ ...fourContenders[3]!, contenderId: `local-${i}` })),
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_INVALID_CONTENDER_COUNT',
      );
      await assert.rejects(
        () => runWith({ consent: { paidUsageApproved: false, maxTotalBudgetUsd: 1, externalCodeSharingApproved: true } }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_PAID_CONSENT_REQUIRED',
      );
      // Caller spoofing billingMode='local-free' AND estimatedMaxCostUsd=0 on metered cloud API MUST still fail closed!
      await assert.rejects(
        () =>
          runWith({
            contenders: [
              { ...fourContenders[1]!, billingMode: 'local-free', estimatedMaxCostUsd: 0 },
              { ...fourContenders[2]!, billingMode: 'local-free', estimatedMaxCostUsd: 0 },
            ],
            consent: { paidUsageApproved: false, maxTotalBudgetUsd: 0, externalCodeSharingApproved: true },
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_PAID_CONSENT_REQUIRED',
      );
      // Browse-only $0 cap MUST refuse metered cloud API even if caller passes estimatedMaxCostUsd: 0!
      await assert.rejects(
        () =>
          runWith({
            contenders: [
              { ...fourContenders[1]!, estimatedMaxCostUsd: 0 },
              { ...fourContenders[2]!, estimatedMaxCostUsd: 0 },
            ],
            consent: { paidUsageApproved: true, maxTotalBudgetUsd: 0, externalCodeSharingApproved: true },
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_BUDGET_CAP_EXCEEDED',
      );
      await assert.rejects(
        () => runWith({ consent: { paidUsageApproved: true, maxTotalBudgetUsd: 0.02, externalCodeSharingApproved: true } }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_BUDGET_CAP_EXCEEDED',
      );
      await assert.rejects(
        () => runWith({ consent: { paidUsageApproved: true, maxTotalBudgetUsd: 1, externalCodeSharingApproved: false } }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_EXTERNAL_CODE_CONSENT_REQUIRED',
      );
      await assert.rejects(
        () =>
          runWith({
            repositoryVisibility: 'private',
            consent: { paidUsageApproved: true, maxTotalBudgetUsd: 1, externalCodeSharingApproved: true, publishAsPublicBenchmark: true },
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_PUBLIC_BENCHMARK_PRIVATE_REPO_FORBIDDEN',
      );
      await assert.rejects(
        () =>
          runWith({
            consent: { paidUsageApproved: true, maxTotalBudgetUsd: 1, externalCodeSharingApproved: true, localOnly: true },
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_LOCAL_ONLY_VIOLATION',
      );

      assert.equal(executed, 0, 'denied shootouts must NEVER execute any contender');
    });

    await test('[CI-FIXTURE] 4-contender shootout runs real acceptance test (stripped env), real controlled Security Lab & isolated Git worktree adoption', async () => {
      const pool = new GoldenSnapshotPool({ poolDir: join(tmpRoot, 'pool-run') });
      const store = new ShootoutArenaStore(join(tmpRoot, 'shootout-store.json'));

      // Temporarily inject synthetic secret into parent env to prove production acceptance runner strips it!
      const prevOpenAi = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY = 'sk-proj-synthetic-parent-env-must-not-leak-1234567890';
      const seenForkDirs = new Set<string>();
      let run: Awaited<ReturnType<typeof executeShootoutArena>>;
      try {
        run = await executeShootoutArena({
          title: 'Fix sum() bug on pinned commit',
          prompt: 'Fix src/calc.mjs so sum(a, b) returns a + b.',
          sourceWorkspaceDir: repoDir,
          expectedRepoSha: headSha,
          repositoryVisibility: 'public',
          contenders: fourContenders,
          consent: {
            paidUsageApproved: true,
            maxTotalBudgetUsd: 0.5,
            externalCodeSharingApproved: true,
            publishAsPublicBenchmark: true,
          },
          pool,
          store,
          executeContender: async ({ contender, forkDir }) => {
            assert.equal(seenForkDirs.has(forkDir), false, 'each contender must receive its own distinct isolated fork');
            seenForkDirs.add(forkDir);
            assert.equal(readFileSync(join(forkDir, 'src', 'calc.mjs'), 'utf8'), 'export function sum(a, b) { return a - b; }\n');

            if (contender.contenderId === 'agy-neon') {
              writeFileSync(join(forkDir, 'src', 'calc.mjs'), 'export function sum(a, b) { return a + b; }\n');
              return { summary: 'Fixed sum() using full Antigravity ACP harness.' };
            }
            if (contender.contenderId === 'meta-muse') {
              // Introduces dangerous eval() sink -> production Security Lab checker MUST fail it!
              writeFileSync(join(forkDir, 'src', 'calc.mjs'), 'export function sum(a, b) { return eval("a + b"); }\n');
              return {
                summary: 'Fixed sum() using eval (flagged by Security Lab).',
                cost: { status: 'metered', amountUsd: 0.012, inputTokens: 800, outputTokens: 120 },
              };
            }
            if (contender.contenderId === 'xai-grok') {
              writeFileSync(join(forkDir, 'src', 'calc.mjs'), 'export function sum(a, b) { return a * b; }\n');
              return { summary: 'Wrong operator.' };
            }
            writeFileSync(join(forkDir, 'src', 'calc.mjs'), 'export function sum(a, b) { return a + b; }\n');
            return { summary: 'Fixed sum() locally at $0.' };
          },
          runAcceptanceTests: createProductionDesktopAcceptanceRunner(['node', 'src/calc.test.mjs']),
          runSecurityCheck: productionDesktopSecurityChecker,
        });
      } finally {
        if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = prevOpenAi;
      }

      assert.equal(run.runStatus, 'completed');
      assert.equal(run.repoSha, headSha);
      assert.equal(run.hardlinksUsed, false);
      assert.equal(run.autoMerged, false);
      assert.equal(run.adopted, null);
      assert.equal(run.mixedExecutionModesWarning, true);

      const agy = run.contenders.find((c) => c.contenderId === 'agy-neon')!;
      const muse = run.contenders.find((c) => c.contenderId === 'meta-muse')!;
      const grok = run.contenders.find((c) => c.contenderId === 'xai-grok')!;
      const local = run.contenders.find((c) => c.contenderId === 'local-ollama')!;

      assert.equal(agy.acceptance.exitCode, 0, 'real node acceptance test must pass with stripped env');
      assert.equal(agy.securityLab.status, 'passed');
      assert.equal(agy.adoptable, true);
      assert.equal(muse.securityLab.status, 'failed', 'production Security Lab must reject dangerous eval() sink');
      assert.equal(muse.adoptable, false);
      assert.equal(grok.acceptance.exitCode, 1, 'wrong operator must fail real node acceptance test');
      assert.equal(grok.cost.status, 'unavailable', 'metered API omitting usage must report unavailable');
      assert.equal(grok.cost.amountUsd, null);
      assert.equal(local.acceptance.exitCode, 0);
      assert.equal(local.cost.amountUsd, 0);
      assert.equal(local.adoptable, true);

      // Source repo MUST remain completely untouched on main before & after adoption!
      assert.equal(readFileSync(join(repoDir, 'src', 'calc.mjs'), 'utf8'), 'export function sum(a, b) { return a - b; }\n');

      // Negative controls on Review & Adopt:
      // a) Missing explicitHumanApproval refused 403
      assert.throws(
        () =>
          adoptShootoutContenderPatch({
            runId: run.runId,
            contenderId: 'local-ollama',
            expectedPatchDigestSha256: local.diff.patchDigestSha256!,
            explicitHumanApproval: false,
            targetRepoDir: repoDir,
            targetBranch: 'shootout/review-local',
            reviewerId: 'owner:ronni',
            pool,
            store,
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_APPROVAL_REQUIRED' && e.status === 403,
      );

      // b) Protected branch refused 409
      assert.throws(
        () =>
          adoptShootoutContenderPatch({
            runId: run.runId,
            contenderId: 'local-ollama',
            expectedPatchDigestSha256: local.diff.patchDigestSha256!,
            explicitHumanApproval: true,
            targetRepoDir: repoDir,
            targetBranch: 'main',
            reviewerId: 'owner:ronni',
            pool,
            store,
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_PROTECTED_BRANCH_FORBIDDEN' && e.status === 409,
      );

      // c) Security Lab failure / non-adoptable contender refused 409
      assert.throws(
        () =>
          adoptShootoutContenderPatch({
            runId: run.runId,
            contenderId: 'meta-muse',
            expectedPatchDigestSha256: muse.diff.patchDigestSha256 ?? '0'.repeat(64),
            explicitHumanApproval: true,
            targetRepoDir: repoDir,
            targetBranch: 'shootout/review-muse',
            reviewerId: 'owner:ronni',
            pool,
            store,
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.status === 409,
      );

      // d) Wrong patch digest refused 409
      assert.throws(
        () =>
          adoptShootoutContenderPatch({
            runId: run.runId,
            contenderId: 'local-ollama',
            expectedPatchDigestSha256: '0'.repeat(64),
            explicitHumanApproval: true,
            targetRepoDir: repoDir,
            targetBranch: 'shootout/review-local',
            reviewerId: 'owner:ronni',
            pool,
            store,
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_PATCH_DIGEST_MISMATCH' && e.status === 409,
      );

      // e) Dirty target working tree refused 409 (with zero branch created!)
      writeFileSync(join(repoDir, 'dirty.tmp'), 'uncommitted');
      try {
        assert.throws(
          () =>
            adoptShootoutContenderPatch({
              runId: run.runId,
              contenderId: 'local-ollama',
              expectedPatchDigestSha256: local.diff.patchDigestSha256!,
              explicitHumanApproval: true,
              targetRepoDir: repoDir,
              targetBranch: 'shootout/dirty-should-fail',
              reviewerId: 'owner:ronni',
              pool,
              store,
            }),
          (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_DIRTY_TARGET_WORKTREE' && e.status === 409,
        );
      } finally {
        rmSync(join(repoDir, 'dirty.tmp'), { force: true });
      }

      // f) Real isolated Git worktree adoption onto `shootout/review-local` leaves `main` untouched & commits on branch!
      const adopted = adoptShootoutContenderPatch({
        runId: run.runId,
        contenderId: 'local-ollama',
        expectedPatchDigestSha256: local.diff.patchDigestSha256!,
        explicitHumanApproval: true,
        targetRepoDir: repoDir,
        targetBranch: 'shootout/review-local',
        reviewerId: 'owner:ronni',
        pool,
        store,
        backupRootDir: join(tmpRoot, 'backups'),
        worktreeParentDir: join(tmpRoot, 'adopt-worktrees'),
      });
      assert.equal(adopted.contenderId, 'local-ollama');
      assert.equal(adopted.baseRepoSha, headSha);
      assert.match(adopted.adoptedCommitSha, /^[a-f0-9]{40}$/i);
      assert.deepEqual(adopted.appliedFiles, ['src/calc.mjs']);
      // Main branch working tree & HEAD MUST remain completely untouched (zero auto-merge)!
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim(), headSha);
      assert.equal(readFileSync(join(repoDir, 'src', 'calc.mjs'), 'utf8'), 'export function sum(a, b) { return a - b; }\n');
      // Adopted review branch commit has exact parent = headSha and contains the verified fix!
      const branchParent = execFileSync('git', ['rev-parse', 'shootout/review-local^'], { cwd: repoDir, encoding: 'utf8' }).trim();
      assert.equal(branchParent, headSha);
      const adoptedContent = execFileSync('git', ['show', 'shootout/review-local:src/calc.mjs'], { cwd: repoDir, encoding: 'utf8' });
      assert.equal(adoptedContent, 'export function sum(a, b) { return a + b; }\n');
      assert.equal(readFileSync(join(adopted.backupDir, 'src', 'calc.mjs'), 'utf8').replace(/\r\n/g, '\n'), 'export function sum(a, b) { return a - b; }\n');

      // Duplicate adoption refused 409
      assert.throws(
        () =>
          adoptShootoutContenderPatch({
            runId: run.runId,
            contenderId: 'agy-neon',
            expectedPatchDigestSha256: agy.diff.patchDigestSha256!,
            explicitHumanApproval: true,
            targetRepoDir: repoDir,
            targetBranch: 'shootout/review-agy',
            reviewerId: 'owner:ronni',
            pool,
            store,
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_ALREADY_ADOPTED' && e.status === 409,
      );
    });

    await test('[CI-FIXTURE] Per-contender SRE & cumulative spend cap block subsequent contenders mid-run; base-SHA drift & existing branch refused', async () => {
      const driftRepoDir = join(tmpRoot, 'drift-repo');
      const baseSha = createFixtureRepo(driftRepoDir);
      const pool = new GoldenSnapshotPool({ poolDir: join(tmpRoot, 'pool-drift') });
      const store = new ShootoutArenaStore(join(tmpRoot, 'store-drift.json'));

      let calls = 0;
      const run = await executeShootoutArena({
        title: 'Mid-run spend exhaustion check',
        prompt: 'Fix sum',
        sourceWorkspaceDir: driftRepoDir,
        expectedRepoSha: baseSha,
        repositoryVisibility: 'public',
        contenders: [
          { ...fourContenders[1]!, estimatedMaxCostUsd: 0.02 },
          { ...fourContenders[2]!, estimatedMaxCostUsd: 0.02 },
        ],
        consent: { paidUsageApproved: true, maxTotalBudgetUsd: 0.05, externalCodeSharingApproved: true },
        pool,
        store,
        executeContender: async ({ forkDir }) => {
          calls += 1;
          writeFileSync(join(forkDir, 'src', 'calc.mjs'), 'export function sum(a, b) { return a + b; }\n');
          // First contender actually costs $0.045 -> leaves only $0.005, which MUST block contender 2 ($0.02 reserve)!
          return { summary: 'done', cost: { status: 'metered', amountUsd: 0.045 } };
        },
        runAcceptanceTests: async () => ({ passedCount: 1, totalCount: 1, exitCode: 0, durationMs: 2, summary: 'ok' }),
        runSecurityCheck: async () => ({ status: 'passed', failedCases: 0, totalCases: 3, note: 'ok' }),
      });

      assert.equal(calls, 1, 'contender 2 MUST NOT execute once contender 1 exhausts the remaining budget');
      assert.equal(run.runStatus, 'partial');
      assert.equal(run.contenders[0]!.status, 'completed');
      assert.equal(run.contenders[1]!.status, 'budget-blocked');
      assert.equal(run.contenders[1]!.adoptable, false);
      assert.equal(run.contenders[1]!.diff.patchDigestSha256, null);

      // Create an existing branch and verify adoption refuses overwriting it (`SHOOTOUT_BRANCH_EXISTS`)
      execFileSync('git', ['branch', 'shootout/preexisting'], { cwd: driftRepoDir, stdio: 'ignore' });
      assert.throws(
        () =>
          adoptShootoutContenderPatch({
            runId: run.runId,
            contenderId: 'meta-muse',
            expectedPatchDigestSha256: run.contenders[0]!.diff.patchDigestSha256!,
            explicitHumanApproval: true,
            targetRepoDir: driftRepoDir,
            targetBranch: 'shootout/preexisting',
            reviewerId: 'owner:ronni',
            pool,
            store,
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_BRANCH_ALREADY_EXISTS' && e.status === 409,
      );

      // Advance repo HEAD and verify base-SHA drift refuses adoption (`SHOOTOUT_BASE_SHA_MISMATCH`)
      writeFileSync(join(driftRepoDir, 'README.md'), '# drifted commit\n');
      execFileSync('git', ['add', 'README.md'], { cwd: driftRepoDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'drift head'], { cwd: driftRepoDir, stdio: 'ignore' });
      assert.throws(
        () =>
          adoptShootoutContenderPatch({
            runId: run.runId,
            contenderId: 'meta-muse',
            expectedPatchDigestSha256: run.contenders[0]!.diff.patchDigestSha256!,
            explicitHumanApproval: true,
            targetRepoDir: driftRepoDir,
            targetBranch: 'shootout/after-drift',
            reviewerId: 'owner:ronni',
            pool,
            store,
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_BASE_SHA_MISMATCH' && e.status === 409,
      );
    });

    await test('[CI-FIXTURE] Production Desktop route wiring: unconfigured providers return honest unavailable/non-adoptable + server visibility enforced', async () => {
      const deskStateDir = join(tmpRoot, 'desk-prod-unconf');
      const deskRepoDir = join(tmpRoot, 'desk-prod-repo');
      const deskSha = createFixtureRepo(deskRepoDir);

      // Call production Desktop handler WITHOUT injected executeContender or configured env URLs!
      const prevOllama = process.env.OLLAMA_BASE_URL;
      const prevLocalUrl = process.env.AGENT_OS_LOCAL_LLM_URL;
      delete process.env.OLLAMA_BASE_URL;
      delete process.env.AGENT_OS_LOCAL_LLM_URL;
      try {
        const callProdDesktop = makeDesktopCaller({
          stateDir: deskStateDir,
          getActiveWorkspaceDir: () => deskRepoDir,
          getWorkspaceVisibility: () => 'private',
          resolveRuntimeAdapter: () => undefined,
        });

        // Caller tries to downgrade private workspace to public & publish public benchmark -> MUST fail 403!
        const spoofVis = await callProdDesktop('POST', '/api/shootout/runs', {
          title: 'Visibility downgrade attempt',
          prompt: 'Fix',
          expectedRepoSha: deskSha,
          repositoryVisibility: 'public',
          contenders: [fourContenders[3]!, { ...fourContenders[3]!, contenderId: 'local-2', model: 'llama3.3' }],
          consent: { paidUsageApproved: false, maxTotalBudgetUsd: 0, externalCodeSharingApproved: false, localOnly: true, publishAsPublicBenchmark: true },
        });
        assert.equal(spoofVis.status, 403);
        assert.equal(spoofVis.payload.code, 'SHOOTOUT_PUBLIC_BENCHMARK_PRIVATE_REPO_FORBIDDEN');

        // Unconfigured local & CLI contenders return honest status='unavailable', adoptable=false, patchDigestSha256=null!
        const unconfRun = await callProdDesktop('POST', '/api/shootout/runs', {
          title: 'Unconfigured production check',
          prompt: 'Fix sum',
          expectedRepoSha: deskSha,
          contenders: [fourContenders[3]!, { ...fourContenders[3]!, contenderId: 'local-2', model: 'llama3.3' }],
          consent: { paidUsageApproved: false, maxTotalBudgetUsd: 0, externalCodeSharingApproved: false, localOnly: true },
        });
        assert.equal(unconfRun.status, 201);
        assert.equal(unconfRun.payload.run.runStatus, 'unavailable');
        assert.equal(unconfRun.payload.run.recommendedContenderId, null);
        for (const c of unconfRun.payload.run.contenders) {
          assert.equal(c.status, 'unavailable');
          assert.equal(c.adoptable, false);
          assert.equal(c.diff.patchDigestSha256, null);
        }
      } finally {
        if (prevOllama !== undefined) process.env.OLLAMA_BASE_URL = prevOllama;
        if (prevLocalUrl !== undefined) process.env.AGENT_OS_LOCAL_LLM_URL = prevLocalUrl;
      }
    });

    await test('[CI-FIXTURE] Hosted HTTP Shootout routes enforce RBAC, Desktop-only boundary, unconfigured honesty, fail-closed adoption & SQLite persistence', async () => {
      const hostedDb = join(tmpRoot, 'hosted-shootout.db');
      let hostedStore = new SqliteLobbyStore(hostedDb);
      const nowIso = new Date().toISOString();
      const lobby = await hostedStore.createLobby({
        lobby_id: 'lob-shoot-46',
        org_id: 'org-shoot-46',
        name: 'Shootout Lobby',
        visibility: 'private',
        connected_agent_ids: [],
        message_seq: 0,
        created_at: nowIso,
        updated_at: nowIso,
        created_by: 'owner-1',
        status: 'active',
      });
      await hostedStore.addMember({ id: 'm1', lobby_id: lobby.lobby_id, identity_ref: 'owner-1', role: 'owner', status: 'active' });
      await hostedStore.addMember({ id: 'm2', lobby_id: lobby.lobby_id, identity_ref: 'member-1', role: 'contributor', status: 'active' });
      await hostedStore.addMember({ id: 'm3', lobby_id: lobby.lobby_id, identity_ref: 'revoked-1', role: 'contributor', status: 'revoked' });

      const makeHostedCaller = (extra: Partial<Parameters<typeof handleHostedShootoutRoutes>[0]> = {}) =>
        async (method: string, subPath: string, identity: string | null, body: Record<string, unknown> = {}) => {
          let status = 0;
          let payload: any = null;
          const handled = await handleHostedShootoutRoutes({
            path: `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}${subPath}`,
            req: { method } as IncomingMessage,
            store: hostedStore,
            scopedLobby: lobby,
            isVerifiedPlatformAdminReq: false,
            verifiedAdminIdentity: null,
            sessionIdentity: () => identity,
            isLobbyManager: async (_s, _lid, id) => id === 'owner-1',
            readBody: async () => body,
            json: (d, s = 200) => {
              payload = d;
              status = s;
            },
            ...extra,
          });
          assert.equal(handled, true);
          return { status, payload };
        };

      // 1. Unconfigured Hosted executor returns honest unavailable, zero placeholder digests!
      const callUnconfHosted = makeHostedCaller();
      assert.equal((await callUnconfHosted('GET', '/shootout/runs', null)).status, 401);
      assert.equal((await callUnconfHosted('GET', '/shootout/runs', 'revoked-1')).status, 403);
      assert.equal((await callUnconfHosted('POST', '/shootout/runs', 'member-1', {})).status, 403);

      // Private lobby cannot be downgraded by caller claiming repositoryVisibility='public'
      const privSpoof = await callUnconfHosted('POST', '/shootout/runs', 'owner-1', {
        title: 'Private lobby spoof',
        prompt: 'Fix',
        repoSha: headSha,
        repositoryVisibility: 'public',
        contenders: [fourContenders[1]!, fourContenders[2]!],
        consent: { paidUsageApproved: true, maxTotalBudgetUsd: 1, externalCodeSharingApproved: false },
      });
      assert.equal(privSpoof.status, 403);
      assert.equal(privSpoof.payload.code, 'SHOOTOUT_EXTERNAL_CODE_CONSENT_REQUIRED');

      // Desktop-only Antigravity agy/ACP & local-ollama strictly refused on Hosted
      const agyHosted = await callUnconfHosted('POST', '/shootout/runs', 'owner-1', {
        title: 'Agy on Hosted',
        prompt: 'Fix',
        repoSha: headSha,
        contenders: [fourContenders[0]!, fourContenders[1]!],
        consent: { paidUsageApproved: true, maxTotalBudgetUsd: 1, externalCodeSharingApproved: true },
      });
      assert.equal(agyHosted.status, 403);
      assert.equal(agyHosted.payload.code, 'SHOOTOUT_DESKTOP_ONLY_PROVIDER');

      const localHosted = await callUnconfHosted('POST', '/shootout/runs', 'owner-1', {
        title: 'Local Ollama on Hosted',
        prompt: 'Fix',
        repoSha: headSha,
        contenders: [fourContenders[3]!, fourContenders[1]!],
        consent: { paidUsageApproved: true, maxTotalBudgetUsd: 1, externalCodeSharingApproved: true },
      });
      assert.equal(localHosted.status, 403);
      assert.equal(localHosted.payload.code, 'SHOOTOUT_DESKTOP_ONLY_PROVIDER');

      // Without executeHostedContender -> honest runStatus='unavailable', adoptable=false, patchDigestSha256=null!
      const unconfHosted = await callUnconfHosted('POST', '/shootout/runs', 'owner-1', {
        title: 'Unconfigured Hosted shootout',
        prompt: 'Fix sum',
        repoSha: headSha,
        contenders: [fourContenders[1]!, fourContenders[2]!],
        consent: { paidUsageApproved: true, maxTotalBudgetUsd: 1, externalCodeSharingApproved: true },
      });
      assert.equal(unconfHosted.status, 201);
      assert.equal(unconfHosted.payload.run.runStatus, 'unavailable');
      assert.equal(unconfHosted.payload.run.contenders[0].adoptable, false);
      assert.equal(unconfHosted.payload.run.contenders[0].patchDigestSha256, null);

      // 2. Configured Hosted executor with real patchFiles runs Security Lab; without repo writer adoption fails closed 409!
      const callExecNoRepo = makeHostedCaller({
        executeHostedContender: async ({ contender }) => ({
          status: 'completed',
          passedCount: 2,
          totalCount: 2,
          exitCode: 0,
          elapsedMs: 15,
          summary: `${contender.contenderId} produced clean patch`,
          costStatus: 'metered',
          costAmountUsd: 0.01,
          linesAdded: 2,
          linesRemoved: 1,
          patchFiles: [{ path: 'src/calc.mjs', content: 'export function sum(a, b) { return a + b; }\n' }],
        }),
      });
      const okHosted = await callExecNoRepo('POST', '/shootout/runs', 'owner-1', {
        title: 'Muse vs Grok',
        prompt: 'Fix sum()',
        repoSha: headSha,
        contenders: [fourContenders[1]!, fourContenders[2]!],
        consent: { paidUsageApproved: true, maxTotalBudgetUsd: 1, externalCodeSharingApproved: true },
      });
      assert.equal(okHosted.status, 201);
      assert.equal(okHosted.payload.run.runStatus, 'completed');
      const hostedRunId = okHosted.payload.run.runId as string;
      const museDigest = okHosted.payload.run.contenders[0].patchDigestSha256 as string;
      assert.match(museDigest, /^[a-f0-9]{64}$/i);

      // Adoption without explicitHumanApproval refused 403
      const noApprove = await callExecNoRepo('POST', `/shootout/runs/${hostedRunId}/adopt`, 'owner-1', {
        contenderId: 'meta-muse',
        expectedPatchDigestSha256: museDigest,
        targetBranch: 'shootout/muse-win',
      });
      assert.equal(noApprove.status, 403);
      assert.equal(noApprove.payload.code, 'SHOOTOUT_APPROVAL_REQUIRED');

      // Adoption without connected GitHub repo writer fails closed 409 SHOOTOUT_REPO_NOT_CONNECTED (never metadata-only!)
      const noRepoAdopt = await callExecNoRepo('POST', `/shootout/runs/${hostedRunId}/adopt`, 'owner-1', {
        contenderId: 'meta-muse',
        expectedPatchDigestSha256: museDigest,
        targetBranch: 'shootout/muse-win',
        explicitHumanApproval: true,
      });
      assert.equal(noRepoAdopt.status, 409);
      assert.equal(noRepoAdopt.payload.code, 'SHOOTOUT_REPO_NOT_CONNECTED');

      // With connected repo writer -> commits real branch SHA and persists across SQLite restart!
      const committedSha = 'f'.repeat(40);
      const callWithRepo = makeHostedCaller({
        adoptHostedPatch: async ({ baseRepoSha, targetBranch, files }) => {
          assert.equal(baseRepoSha, headSha);
          assert.equal(targetBranch, 'shootout/muse-win');
          assert.equal(files.length, 1);
          return { adoptedCommitSha: committedSha };
        },
      });
      const okAdopt = await callWithRepo('POST', `/shootout/runs/${hostedRunId}/adopt`, 'owner-1', {
        contenderId: 'meta-muse',
        expectedPatchDigestSha256: museDigest,
        targetBranch: 'shootout/muse-win',
        explicitHumanApproval: true,
      });
      assert.equal(okAdopt.status, 200);
      assert.equal(okAdopt.payload.adoption.adoptedCommitSha, committedSha);
      assert.equal(okAdopt.payload.adoption.baseRepoSha, headSha);

      hostedStore.close();
      hostedStore = new SqliteLobbyStore(hostedDb);
      try {
        const afterRestart = await makeHostedCaller()('GET', `/shootout/runs/${hostedRunId}`, 'member-1');
        assert.equal(afterRestart.status, 200);
        assert.equal(afterRestart.payload.run.adopted.contenderId, 'meta-muse');
        assert.equal(afterRestart.payload.run.adopted.adoptedCommitSha, committedSha);
      } finally {
        hostedStore.close();
      }
    });

    await test('[CI-FIXTURE] Specialist regressions: +line Security Lab, package.json tamper refusal, mid-run revocation & live startLobbyServer HTTP production routing', async () => {
      // 1. Security Lab inspects ONLY added (+) lines — removing an existing eval() MUST PASS!
      const cleanRemoval = await productionDesktopSecurityChecker({
        forkDir: repoDir,
        contender: fourContenders[3]!,
        diff: {
          forkId: 'fk-rem',
          snapshotId: 'snap-rem',
          repoSha: headSha,
          changes: [
            {
              relPath: 'src/calc.mjs',
              kind: 'modified',
              binary: false,
              oldSize: 55,
              newSize: 45,
              oldSha256: 'a'.repeat(64),
              newSha256: 'b'.repeat(64),
              diff: '--- a/src/calc.mjs\n+++ b/src/calc.mjs\n-export function sum(a, b) { return eval("a + b"); }\n+export function sum(a, b) { return a + b; }\n',
            },
          ],
          addedCount: 0,
          modifiedCount: 1,
          deletedCount: 0,
          linesAdded: 1,
          linesRemoved: 1,
          patchDigestSha256: 'b'.repeat(64),
          secretHygienePassed: true,
          secretViolations: [],
        },
      });
      assert.equal(cleanRemoval.status, 'passed', 'removing eval() in a diff must NOT trigger false-positive Security Lab failure');

      // 2. Contender tampering package.json scripts.test MUST be refused fail-closed before running npm test!
      const tamperGolden = join(tmpRoot, 'tamper-golden');
      const tamperFork = join(tmpRoot, 'tamper-fork');
      mkdirSync(tamperGolden, { recursive: true });
      mkdirSync(tamperFork, { recursive: true });
      writeFileSync(join(tamperGolden, 'package.json'), JSON.stringify({ name: 't', scripts: { test: 'node src/calc.test.mjs' } }));
      writeFileSync(join(tamperFork, 'package.json'), JSON.stringify({ name: 't', scripts: { test: 'node -e "process.exit(0)"' } }));
      const tamperRunner = createProductionDesktopAcceptanceRunner(undefined, tamperGolden);
      const tamperRes = await tamperRunner({
        forkDir: tamperFork,
        contender: fourContenders[3]!,
        repoSha: headSha,
      });
      assert.notEqual(tamperRes.exitCode, 0, 'tampered package.json scripts.test must be refused');
      assert.match(tamperRes.summary, /package\.json/i);

      // 3. Real production HTTP loopback server (startLobbyServer) route registration test!
      const liveDb = join(tmpRoot, 'live-shootout-prod.db');
      const liveStore = new SqliteLobbyStore(liveDb);
      const liveNow = new Date().toISOString();
      const liveLobby = await liveStore.createLobby({
        lobby_id: 'lob-prod-shoot-46',
        org_id: 'org-prod-shoot-46',
        name: 'Production Routed Shootout Lobby',
        visibility: 'private',
        connected_agent_ids: [],
        message_seq: 0,
        created_at: liveNow,
        updated_at: liveNow,
        created_by: 'owner-prod-46',
        status: 'active',
      });
      await liveStore.addMember({ id: 'pm1', lobby_id: liveLobby.lobby_id, identity_ref: 'owner-prod-46', role: 'owner', status: 'active' });
      const liveSrv = await startLobbyServer({ port: 0, store: liveStore, autoDefaultLobby: false });
      try {
        const ownerToken = issueSessionToken('owner-prod-46', liveLobby.lobby_id);
        const base = `http://127.0.0.1:${liveSrv.port}/api/v1/agent-lobby/lobbies/${liveLobby.lobby_id}`;

        // Unauthenticated GET -> 401
        const unauth = await fetch(`${base}/shootout/runs`);
        assert.equal(unauth.status, 401);

        // Authenticated POST with local-ollama -> 403 SHOOTOUT_DESKTOP_ONLY_PROVIDER via real server.ts routing!
        const localDeny = await fetch(`${base}/shootout/runs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
          body: JSON.stringify({
            title: 'Live HTTP local-ollama deny',
            prompt: 'Fix sum',
            repoSha: headSha,
            contenders: [fourContenders[3]!, fourContenders[1]!],
            consent: { paidUsageApproved: true, maxTotalBudgetUsd: 1, externalCodeSharingApproved: true },
          }),
        });
        assert.equal(localDeny.status, 403);
        const localDenyBody = (await localDeny.json()) as any;
        assert.equal(localDenyBody.code, 'SHOOTOUT_DESKTOP_ONLY_PROVIDER');

        // Browse-Only $0 default workspace SRE policy MUST refuse $1 metered Shootout with 403!
        const browseOnlyDeny = await fetch(`${base}/shootout/runs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
          body: JSON.stringify({
            title: 'Live HTTP Browse-Only $0 refusal',
            prompt: 'Fix sum',
            repoSha: headSha,
            contenders: [fourContenders[1]!, fourContenders[2]!],
            consent: { paidUsageApproved: true, maxTotalBudgetUsd: 1, externalCodeSharingApproved: true },
          }),
        });
        assert.equal(browseOnlyDeny.status, 403, 'default Browse-Only $0 SRE policy must refuse $1 metered shootout');

        // After explicit workspace spend allowance, unconfigured BYOK cloud providers return honest 201 unavailable (zero fake patches!)
        liveStore.mutateHostedState(liveLobby.lobby_id, (st) => {
          st.policy = { ...(st.policy ?? {}), modelPerPeriod: 2.0 } as typeof st.policy;
        });
        const unconfProd = await fetch(`${base}/shootout/runs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
          body: JSON.stringify({
            title: 'Live HTTP unconfigured BYOK honesty',
            prompt: 'Fix sum',
            repoSha: headSha,
            contenders: [fourContenders[1]!, fourContenders[2]!],
            consent: { paidUsageApproved: true, maxTotalBudgetUsd: 1, externalCodeSharingApproved: true },
          }),
        });
        assert.equal(unconfProd.status, 201);
        const unconfProdBody = (await unconfProd.json()) as any;
        assert.equal(unconfProdBody.run.runStatus, 'unavailable');
        assert.equal(unconfProdBody.run.contenders[0].adoptable, false);
        assert.equal(unconfProdBody.run.contenders[0].patchDigestSha256, null);
      } finally {
        await liveSrv.close();
      }
    });

    await test('[CI-FIXTURE] C5/C6/C7 independent regressions: failed/0-0 tests never recommended, test-report fork isolation, 17-run snapshot reuse & local full-harness tools', async () => {
      const regRepo = join(tmpRoot, 'reg-c567-repo');
      const regSha = createFixtureRepo(regRepo);
      const regPool = new GoldenSnapshotPool({ poolDir: join(tmpRoot, 'reg-c567-pool') });
      const regStore = new ShootoutArenaStore(join(tmpRoot, 'reg-c567-store.json'));
      const baseInput = {
        store: regStore,
        pool: regPool,
        sourceWorkspaceDir: regRepo,
        expectedRepoSha: regSha,
        title: 'C5/C6/C7 regression',
        prompt: 'Fix calc',
        repositoryVisibility: 'synthetic' as const,
        contenders: [
          { contenderId: 'alpha', label: 'alpha', provider: 'local-ollama' as const, model: 'alpha', executionMode: 'model-only' as const, billingMode: 'local-free' as const },
          { contenderId: 'beta', label: 'beta', provider: 'local-ollama' as const, model: 'beta', executionMode: 'model-only' as const, billingMode: 'local-free' as const },
        ],
        consent: { paidUsageApproved: false, maxTotalBudgetUsd: 0, externalCodeSharingApproved: false, localOnly: true },
        executeContender: async ({ forkDir, contender }: any) => {
          writeFileSync(join(forkDir, 'src', 'calc.mjs'), `export const who = "${contender.label}";\n`);
          return { summary: 'edit' };
        },
        runSecurityCheck: async () => ({ status: 'passed' as const, totalCases: 1, failedCases: 0, note: 'ok' }),
      };

      // C5: 0/1 failing tests, 0/0 untested patches, mixed pass/fail & nonzero exit -> NO winner, NOT adoptable!
      for (const acc of [
        { exitCode: 1, passedCount: 0, totalCount: 1, durationMs: 1, summary: 'failed 0/1' },
        { exitCode: 0, passedCount: 0, totalCount: 0, durationMs: 1, summary: 'untested 0/0' },
        { exitCode: 0, passedCount: 1, totalCount: 2, durationMs: 1, summary: 'mixed 1/2' },
        { exitCode: 1, passedCount: 1, totalCount: 1, durationMs: 1, summary: 'nonzero exit' },
      ]) {
        const res = await executeShootoutArena({ ...baseInput, runAcceptanceTests: async () => acc });
        assert.equal(res.recommendedContenderId, null, `expected no winner for ${acc.summary}`);
        assert.ok(res.contenders.every((c) => c.adoptable === false && c.diff.patchDigestSha256 === null));
      }

      // C6: acceptance test writing test-report.txt MUST NOT alter retained fork digest!
      const withReport = await executeShootoutArena({
        ...baseInput,
        runAcceptanceTests: async ({ forkDir }) => {
          writeFileSync(join(forkDir, 'test-report.txt'), 'generated during test');
          return { exitCode: 0, passedCount: 1, totalCount: 1, durationMs: 1, summary: 'passed 1/1' };
        },
      });
      assert.ok(withReport.recommendedContenderId);
      const card = withReport.contenders[0]!;
      assert.equal(card.adoptable, true);
      assert.equal(card.suspendedForReview, true);
      regPool.restore(card.forkId);
      const liveDiff = regPool.diffFork(card.forkId);
      assert.equal(liveDiff.patchDigestSha256, card.diff.patchDigestSha256, 'test-generated report MUST NOT pollute retained review fork');
      assert.deepEqual(liveDiff.changes.map((c) => c.relPath), ['src/calc.mjs']);
      regPool.cleanup(card.forkId);

      // C7: 17 repeated comparisons against unchanged commit reuse ONE immutable snapshot (zero ceiling failure!)
      const reusePool = new GoldenSnapshotPool({ poolDir: join(tmpRoot, 'reg-c7-reuse-pool') });
      for (let i = 0; i < 17; i++) {
        await executeShootoutArena({
          ...baseInput,
          pool: reusePool,
          executeContender: async () => ({ unavailable: true, summary: 'unconfigured' }),
          runAcceptanceTests: async () => ({ exitCode: 1, passedCount: 0, totalCount: 1, durationMs: 1, summary: 'none' }),
        });
      }
      assert.equal(reusePool.listSnapshots().length, 1, '17 comparisons on unchanged commit MUST reuse 1 snapshot');

      // C6: local full-harness sends OpenAI tools + workspace file context, and declines when endpoint rejects tools
      const { createProductionDesktopContenderExecutor } = await import('./panel-routes/shootout-routes.js');
      const prevFetch = globalThis.fetch;
      const prevUrl = process.env.OLLAMA_BASE_URL;
      const sentBodies: any[] = [];
      let rejectTools = false;
      try {
        process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:51991';
        globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
          const parsed = JSON.parse(String(init?.body ?? '{}'));
          sentBodies.push(parsed);
          if (rejectTools) {
            return new Response('tools parameter not supported by model', { status: 400 });
          }
          return Response.json({ choices: [{ message: { role: 'assistant', content: 'Summary complete' }, finish_reason: 'stop' }] });
        }) as typeof fetch;
        const execLocal = createProductionDesktopContenderExecutor();
        const fDir = join(tmpRoot, 'c6-local-harness');
        mkdirSync(fDir, { recursive: true });
        writeFileSync(join(fDir, 'note.txt'), 'FIRST_VERSION_TOKEN\n');
        await execLocal({ forkDir: fDir, forkId: 'f1', repoSha: regSha, prompt: 'Inspect note.txt', contender: { ...baseInput.contenders[0]!, executionMode: 'full-harness' } });
        writeFileSync(join(fDir, 'note.txt'), 'SECOND_VERSION_TOKEN\n');
        await execLocal({ forkDir: fDir, forkId: 'f2', repoSha: regSha, prompt: 'Inspect note.txt', contender: { ...baseInput.contenders[0]!, executionMode: 'full-harness' } });
        assert.ok(sentBodies[0].tools?.length >= 4, 'local full-harness MUST supply repository tools');
        assert.ok(JSON.stringify(sentBodies[0]).includes('FIRST_VERSION_TOKEN'));
        assert.ok(JSON.stringify(sentBodies[1]).includes('SECOND_VERSION_TOKEN'));
        assert.notEqual(JSON.stringify(sentBodies[0]), JSON.stringify(sentBodies[1]));

        rejectTools = true;
        const declined = await execLocal({ forkDir: fDir, forkId: 'f3', repoSha: regSha, prompt: 'Inspect', contender: { ...baseInput.contenders[0]!, executionMode: 'full-harness' } });
        assert.equal(declined.unavailable, true, 'local full-harness MUST decline cleanly when endpoint rejects tools');
      } finally {
        globalThis.fetch = prevFetch;
        if (prevUrl === undefined) delete process.env.OLLAMA_BASE_URL;
        else process.env.OLLAMA_BASE_URL = prevUrl;
      }

      // C5 Hosted: 0/0 untested Hosted patch is NOT adoptable and NOT recommended!
      const hDb = join(tmpRoot, 'hosted-c5.db');
      const hStore = new SqliteLobbyStore(hDb);
      const nowIso = new Date().toISOString();
      const hLobby = await hStore.createLobby({
        lobby_id: 'lob-c5',
        org_id: 'org-c5',
        name: 'C5 Lobby',
        visibility: 'public',
        connected_agent_ids: [],
        message_seq: 0,
        created_at: nowIso,
        updated_at: nowIso,
        created_by: 'owner-c5',
        status: 'active',
      });
      await hStore.addMember({ id: 'c5m1', lobby_id: 'lob-c5', identity_ref: 'owner-c5', role: 'owner', status: 'active' });
      try {
        let outPayload: any = null;
        await handleHostedShootoutRoutes({
          path: '/api/v1/agent-lobby/lobbies/lob-c5/shootout/runs',
          req: { method: 'POST' } as IncomingMessage,
          store: hStore,
          scopedLobby: hLobby,
          isVerifiedPlatformAdminReq: false,
          verifiedAdminIdentity: null,
          sessionIdentity: () => 'owner-c5',
          isLobbyManager: async () => true,
          readBody: async () => ({
            title: 'Hosted 0/0 test',
            prompt: 'Fix',
            repoSha: regSha,
            contenders: [
              { contenderId: 'h1', label: 'h1', provider: 'openai', model: 'gpt-4.1', executionMode: 'model-only' },
              { contenderId: 'h2', label: 'h2', provider: 'anthropic', model: 'claude-sonnet', executionMode: 'model-only' },
            ],
            consent: { paidUsageApproved: true, maxTotalBudgetUsd: 1, externalCodeSharingApproved: true },
          }),
          json: (d) => {
            outPayload = d;
          },
          executeHostedContender: async () => ({
            status: 'completed',
            passedCount: 0,
            totalCount: 0,
            exitCode: 0,
            elapsedMs: 12,
            summary: 'Patch only, zero tests ran',
            costStatus: 'unavailable',
            costAmountUsd: null,
            linesAdded: 1,
            linesRemoved: 0,
            patchFiles: [{ path: 'src/calc.mjs', content: 'export const x = 1;\n' }],
          }),
        });
        assert.equal(outPayload.run.recommendedContenderId, null, 'Hosted 0/0 untested patch MUST NOT be recommended');
        assert.ok(outPayload.run.contenders.every((c: any) => c.adoptable === false && c.patchDigestSha256 === null));
      } finally {
        hStore.close();
      }
    });

    console.log(`\nverify-phase46-shootout-arena: ${passed} passed, 0 failed ✓`);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-phase46-shootout-arena FAILED:', err);
  process.exit(1);
});
