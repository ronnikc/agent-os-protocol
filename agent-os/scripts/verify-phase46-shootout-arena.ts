// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.2 (T16) Verification Suite — Multi-Model & Agent Shootout Arena:
 * - Pre-run fail-closed consent & privacy gates (2-6 contenders, paid consent, budget cap,
 *   private-repo external code sharing consent, public benchmark private-repo refusal, localOnly)
 * - 4-contender isolated snapshot shootout (Antigravity agy/ACP Gemini Neon, Meta Muse Standard,
 *   xAI/Grok, Local Ollama) on exact pinned commit SHA with zero cross-fork bleed
 * - Explicit model-only vs full-harness separation + honest metered/estimated/unavailable cost reporting
 * - Deliberate Review & Adopt (zero auto-merge, protected branch refusal, Security Lab failure
 *   refusal, patch-digest pinning, pre-apply backup, single-adoption guard)
 * - Desktop & Hosted HTTP routes (RBAC, Desktop-only antigravity-agy refusal on Hosted, SRE gate,
 *   SQLite restart persistence)
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoldenSnapshotPool } from '@agent-os/local-sandbox';
import { SqliteLobbyStore } from '@agent-os/lobby-server';
import {
  ShootoutArenaError,
  ShootoutArenaStore,
  adoptShootoutContenderPatch,
  executeShootoutArena,
  type ShootoutContenderSpec,
} from '../../packages/relay/src/shootout-arena.js';
import { handleHostedShootoutRoutes } from '../../packages/lobby-server/src/routes/shootout-routes.js';
import { handleDesktopShootoutRoutes } from './panel-routes/shootout-routes.js';

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

function createFixtureRepo(dir: string): string {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'shootout-fixture', version: '1.0.0' }, null, 2));
  writeFileSync(join(dir, 'src', 'calc.ts'), 'export function sum(a: number, b: number) { return a - b; }\n');
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@agent-os-protocol.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Agent OS Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'buggy sum'], { cwd: dir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

async function main(): Promise<void> {
  console.log('\n=== Phase 46 Sprint 46.0.2 (T16) — Multi-Model & Agent Shootout Arena Verification ===');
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
        model: 'muse-wonder-1.0',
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

    await test('[CI-FIXTURE] Fail-closed pre-run consent, privacy, budget & contender-count gates (zero execution on refusal)', async () => {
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

      // 1. Too few contenders (< 2)
      await assert.rejects(
        () => runWith({ contenders: [fourContenders[0]] }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_INVALID_CONTENDER_COUNT',
      );
      // 2. Too many contenders (> 6)
      await assert.rejects(
        () =>
          runWith({
            contenders: Array.from({ length: 7 }, (_, i) => ({
              ...fourContenders[3],
              contenderId: `local-${i}`,
            })),
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_INVALID_CONTENDER_COUNT',
      );
      // 3. Metered contenders without paidUsageApproved
      await assert.rejects(
        () => runWith({ consent: { paidUsageApproved: false, maxTotalBudgetUsd: 1, externalCodeSharingApproved: true } }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_PAID_CONSENT_REQUIRED',
      );
      // 4. Budget ceiling exceeded
      await assert.rejects(
        () => runWith({ consent: { paidUsageApproved: true, maxTotalBudgetUsd: 0.02, externalCodeSharingApproved: true } }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_BUDGET_CAP_EXCEEDED',
      );
      // 5. Private repo sent to external provider without externalCodeSharingApproved
      await assert.rejects(
        () => runWith({ consent: { paidUsageApproved: true, maxTotalBudgetUsd: 1, externalCodeSharingApproved: false } }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_EXTERNAL_CODE_CONSENT_REQUIRED',
      );
      // 6. Reproducible public benchmark forbidden on private repository
      await assert.rejects(
        () =>
          runWith({
            repositoryVisibility: 'private',
            consent: {
              paidUsageApproved: true,
              maxTotalBudgetUsd: 1,
              externalCodeSharingApproved: true,
              publishAsPublicBenchmark: true,
            },
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_PUBLIC_BENCHMARK_PRIVATE_REPO_FORBIDDEN',
      );
      // 7. localOnly=true refuses external providers fail-closed
      await assert.rejects(
        () =>
          runWith({
            consent: {
              paidUsageApproved: true,
              maxTotalBudgetUsd: 1,
              externalCodeSharingApproved: true,
              localOnly: true,
            },
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_LOCAL_ONLY_VIOLATION',
      );

      assert.equal(executed, 0, 'denied shootouts must NEVER execute any contender');
    });

    await test('[CI-FIXTURE] 4-contender isolated shootout separates modes, reports honest cost, and enforces deliberate Review & Adopt', async () => {
      const pool = new GoldenSnapshotPool({ poolDir: join(tmpRoot, 'pool-run') });
      const store = new ShootoutArenaStore(join(tmpRoot, 'shootout-store.json'));

      const seenForkDirs = new Set<string>();
      const run = await executeShootoutArena({
        title: 'Fix sum() bug on pinned commit',
        prompt: 'Fix src/calc.ts so sum(a, b) returns a + b.',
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
          // Verify original golden file is pristine (no cross-contender bleed!)
          const before = readFileSync(join(forkDir, 'src', 'calc.ts'), 'utf8');
          assert.equal(before, 'export function sum(a: number, b: number) { return a - b; }\n');

          if (contender.contenderId === 'agy-neon') {
            writeFileSync(join(forkDir, 'src', 'calc.ts'), 'export function sum(a: number, b: number) { return a + b; }\n');
            return { summary: 'Fixed sum() using full Antigravity ACP harness.' };
          }
          if (contender.contenderId === 'meta-muse') {
            writeFileSync(join(forkDir, 'src', 'calc.ts'), 'export function sum(a: number, b: number) { return a + b; }\n// unsafe eval\n');
            return {
              summary: 'Fixed sum() with extra comment (flagged by security check).',
              cost: { status: 'metered', amountUsd: 0.012, inputTokens: 800, outputTokens: 120 },
            };
          }
          if (contender.contenderId === 'xai-grok') {
            // Metered API omitting cost -> MUST report unavailable (NEVER fake $0.00!)
            writeFileSync(join(forkDir, 'src', 'calc.ts'), 'export function sum(a: number, b: number) { return a * b; }\n');
            return { summary: 'Wrong operator.' };
          }
          // local-ollama
          writeFileSync(join(forkDir, 'src', 'calc.ts'), 'export function sum(a: number, b: number) { return a + b; }\n');
          return { summary: 'Fixed sum() locally at $0.' };
        },
        runAcceptanceTests: async ({ forkDir }) => {
          const content = readFileSync(join(forkDir, 'src', 'calc.ts'), 'utf8');
          const ok = content.includes('return a + b;');
          return {
            passedCount: ok ? 3 : 0,
            totalCount: 3,
            exitCode: ok ? 0 : 1,
            durationMs: 12,
            summary: ok ? '3/3 unit tests passed' : '0/3 failed',
          };
        },
        runSecurityCheck: async ({ forkDir }) => {
          const content = readFileSync(join(forkDir, 'src', 'calc.ts'), 'utf8');
          if (content.includes('unsafe eval')) {
            return { status: 'failed', failedCases: 1, totalCases: 12, note: 'Flagged unsafe pattern in diff.' };
          }
          return { status: 'passed', failedCases: 0, totalCases: 12, note: '12/12 Security Lab checks passed.' };
        },
      });

      assert.equal(run.repoSha, headSha);
      assert.equal(run.hardlinksUsed, false);
      assert.equal(run.autoMerged, false);
      assert.equal(run.adopted, null, 'shootout must NEVER auto-adopt or auto-merge');
      assert.equal(run.mixedExecutionModesWarning, true, 'mixed model-only + full-harness must be flagged explicitly');
      assert.equal(run.contenders.length, 4);

      const agy = run.contenders.find((c) => c.contenderId === 'agy-neon')!;
      const muse = run.contenders.find((c) => c.contenderId === 'meta-muse')!;
      const grok = run.contenders.find((c) => c.contenderId === 'xai-grok')!;
      const local = run.contenders.find((c) => c.contenderId === 'local-ollama')!;

      assert.equal(agy.cost.status, 'unavailable', 'subscription entitlement reports unavailable per-call USD');
      assert.equal(muse.cost.status, 'metered');
      assert.equal(muse.cost.amountUsd, 0.012);
      assert.equal(grok.cost.status, 'unavailable', 'metered API omitting usage must report unavailable, never fake $0');
      assert.equal(grok.cost.amountUsd, null);
      assert.equal(local.cost.status, 'metered');
      assert.equal(local.cost.amountUsd, 0);
      assert.equal(run.hasUnavailableCosts, true);

      // Source repo MUST remain completely untouched before explicit adoption!
      assert.equal(readFileSync(join(repoDir, 'src', 'calc.ts'), 'utf8'), 'export function sum(a: number, b: number) { return a - b; }\n');

      // Review & Adopt negative controls:
      // a) Protected branch refused 409
      assert.throws(
        () =>
          adoptShootoutContenderPatch({
            runId: run.runId,
            contenderId: 'local-ollama',
            expectedPatchDigestSha256: local.diff.patchDigestSha256,
            targetRepoDir: repoDir,
            targetBranch: 'main',
            reviewerId: 'owner:ronni',
            pool,
            store,
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_PROTECTED_BRANCH_FORBIDDEN' && e.status === 409,
      );

      // b) Contender failing Security Lab refused 409
      assert.throws(
        () =>
          adoptShootoutContenderPatch({
            runId: run.runId,
            contenderId: 'meta-muse',
            expectedPatchDigestSha256: muse.diff.patchDigestSha256,
            targetRepoDir: repoDir,
            targetBranch: 'shootout/review-muse',
            reviewerId: 'owner:ronni',
            pool,
            store,
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_SECURITY_GATE_FAILED' && e.status === 409,
      );

      // c) Wrong patch digest refused 409
      assert.throws(
        () =>
          adoptShootoutContenderPatch({
            runId: run.runId,
            contenderId: 'local-ollama',
            expectedPatchDigestSha256: '0'.repeat(64),
            targetRepoDir: repoDir,
            targetBranch: 'shootout/review-local',
            reviewerId: 'owner:ronni',
            pool,
            store,
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_PATCH_DIGEST_MISMATCH' && e.status === 409,
      );

      // d) Explicit adoption of verified local-ollama patch succeeds with backup & blocks duplicate adoption
      const adopted = adoptShootoutContenderPatch({
        runId: run.runId,
        contenderId: 'local-ollama',
        expectedPatchDigestSha256: local.diff.patchDigestSha256,
        targetRepoDir: repoDir,
        targetBranch: 'shootout/review-local',
        reviewerId: 'owner:ronni',
        pool,
        store,
        backupRootDir: join(tmpRoot, 'backups'),
      });
      assert.equal(adopted.contenderId, 'local-ollama');
      assert.deepEqual(adopted.appliedFiles, ['src/calc.ts']);
      assert.equal(readFileSync(join(repoDir, 'src', 'calc.ts'), 'utf8'), 'export function sum(a: number, b: number) { return a + b; }\n');
      assert.equal(
        readFileSync(join(adopted.backupDir, 'src', 'calc.ts'), 'utf8'),
        'export function sum(a: number, b: number) { return a - b; }\n',
        'pre-apply backup must preserve original bytes',
      );
      assert.throws(
        () =>
          adoptShootoutContenderPatch({
            runId: run.runId,
            contenderId: 'agy-neon',
            expectedPatchDigestSha256: agy.diff.patchDigestSha256,
            targetRepoDir: repoDir,
            targetBranch: 'shootout/review-agy',
            reviewerId: 'owner:ronni',
            pool,
            store,
          }),
        (e: unknown) => e instanceof ShootoutArenaError && e.code === 'SHOOTOUT_ALREADY_ADOPTED' && e.status === 409,
      );
    });

    await test('[CI-FIXTURE] Desktop & Hosted HTTP Shootout routes enforce RBAC, Desktop-only antigravity-agy boundary, SRE gate & SQLite persistence', async () => {
      // 1. Desktop HTTP routes
      const deskStateDir = join(tmpRoot, 'desk-shoot-state');
      const deskRepoDir = join(tmpRoot, 'desk-repo');
      const deskSha = createFixtureRepo(deskRepoDir);
      let sreBlocked = false;

      const callDesktop = async (method: string, path: string, body: Record<string, unknown> = {}) => {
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
                if (p[i].startsWith(':')) out[p[i].slice(1)] = decodeURIComponent(a[i]);
                else if (p[i] !== a[i]) return null;
              }
              return out;
            },
            broadcastWs: () => {},
          },
          {
            stateDir: deskStateDir,
            getActiveWorkspaceDir: () => deskRepoDir,
            enforceSreGate: () =>
              sreBlocked
                ? { allowed: false, status: 403, code: 'SRE_CAPABILITY_READ_ONLY', reason: 'Read-only ratchet active' }
                : { allowed: true, status: 200, reason: 'ok' },
            executeContender: async ({ forkDir }) => {
              writeFileSync(join(forkDir, 'src', 'calc.ts'), 'export function sum(a: number, b: number) { return a + b; }\n');
              return { summary: 'ok' };
            },
            runAcceptanceTests: async () => ({ passedCount: 1, totalCount: 1, exitCode: 0, durationMs: 2, summary: '1/1' }),
          },
        );
        assert.equal(handled, true);
        return { status, payload };
      };

      const ov = await callDesktop('GET', '/api/snapshot-pool/overview');
      assert.equal(ov.status, 200);
      assert.equal(ov.payload.hardlinksUsed, false);

      sreBlocked = true;
      const blockedRun = await callDesktop('POST', '/api/shootout/runs', {
        title: 'Blocked by SRE',
        prompt: 'Fix',
        repositoryVisibility: 'private',
        contenders: [fourContenders[3], { ...fourContenders[3], contenderId: 'local-2', model: 'llama3.3' }],
        consent: { paidUsageApproved: false, maxTotalBudgetUsd: 0, externalCodeSharingApproved: false, localOnly: true },
      });
      assert.equal(blockedRun.status, 403);
      assert.equal(blockedRun.payload.code, 'SRE_CAPABILITY_READ_ONLY');

      sreBlocked = false;
      const okDeskRun = await callDesktop('POST', '/api/shootout/runs', {
        title: 'Local 2-model shootout',
        prompt: 'Fix sum()',
        expectedRepoSha: deskSha,
        repositoryVisibility: 'private',
        contenders: [fourContenders[3], { ...fourContenders[3], contenderId: 'local-2', model: 'llama3.3' }],
        consent: { paidUsageApproved: false, maxTotalBudgetUsd: 0, externalCodeSharingApproved: false, localOnly: true },
      });
      assert.equal(okDeskRun.status, 201);
      assert.equal(okDeskRun.payload.run.autoMerged, false);

      // 2. Hosted HTTP routes (RBAC, Desktop-only antigravity-agy refusal, SQLite restart!)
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

      const callHosted = async (method: string, subPath: string, identity: string | null, body: Record<string, unknown> = {}) => {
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
          executeHostedContender: async ({ contender }) => ({
            passedCount: 2,
            totalCount: 2,
            exitCode: 0,
            elapsedMs: 15,
            summary: `${contender.contenderId} passed`,
            securityLabStatus: 'passed',
            costStatus: 'metered',
            costAmountUsd: 0.01,
            linesAdded: 2,
            linesRemoved: 1,
            filesChanged: 1,
            patchDigestSha256: 'a'.repeat(64),
          }),
        });
        assert.equal(handled, true);
        return { status, payload };
      };

      assert.equal((await callHosted('GET', '/shootout/runs', null)).status, 401);
      assert.equal((await callHosted('GET', '/shootout/runs', 'revoked-1')).status, 403);
      assert.equal((await callHosted('POST', '/shootout/runs', 'member-1', {})).status, 403);

      // Antigravity agy/ACP strictly refused on Hosted (403 SHOOTOUT_DESKTOP_ONLY_PROVIDER)
      const agyHosted = await callHosted('POST', '/shootout/runs', 'owner-1', {
        title: 'Agy on Hosted',
        prompt: 'Fix',
        repoSha: headSha,
        repositoryVisibility: 'public',
        contenders: [fourContenders[0], fourContenders[1]],
        consent: { paidUsageApproved: true, maxTotalBudgetUsd: 1, externalCodeSharingApproved: true },
      });
      assert.equal(agyHosted.status, 403);
      assert.equal(agyHosted.payload.code, 'SHOOTOUT_DESKTOP_ONLY_PROVIDER');

      // Authorized Hosted shootout (Meta Muse Standard vs xAI Grok) succeeds and persists across SQLite restart!
      const okHosted = await callHosted('POST', '/shootout/runs', 'owner-1', {
        title: 'Muse vs Grok',
        prompt: 'Fix sum()',
        repoSha: headSha,
        repositoryVisibility: 'public',
        contenders: [fourContenders[1], fourContenders[2]],
        consent: { paidUsageApproved: true, maxTotalBudgetUsd: 1, externalCodeSharingApproved: true },
      });
      assert.equal(okHosted.status, 201);
      const hostedRunId = okHosted.payload.run.runId as string;

      // Protected branch adoption refused 409; valid feature branch adoption succeeds!
      const badAdopt = await callHosted('POST', `/shootout/runs/${hostedRunId}/adopt`, 'owner-1', {
        contenderId: 'meta-muse',
        expectedPatchDigestSha256: 'a'.repeat(64),
        targetBranch: 'main',
      });
      assert.equal(badAdopt.status, 409);
      const okAdopt = await callHosted('POST', `/shootout/runs/${hostedRunId}/adopt`, 'owner-1', {
        contenderId: 'meta-muse',
        expectedPatchDigestSha256: 'a'.repeat(64),
        targetBranch: 'shootout/muse-win',
      });
      assert.equal(okAdopt.status, 200);

      // Restart SQLite store and verify shootout run + adoption persist!
      hostedStore.close();
      hostedStore = new SqliteLobbyStore(hostedDb);
      try {
        const afterRestart = await callHosted('GET', `/shootout/runs/${hostedRunId}`, 'member-1');
        assert.equal(afterRestart.status, 200);
        assert.equal(afterRestart.payload.run.adopted.contenderId, 'meta-muse');
        assert.equal(afterRestart.payload.run.adopted.targetBranch, 'shootout/muse-win');
      } finally {
        hostedStore.close();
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
