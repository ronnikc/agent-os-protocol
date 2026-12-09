#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 6.2.0 verification — Live Durable Loop Mode & Sandbox Auto-Rollback.
 *
 * Verifies:
 *  1. SQLite WAL `LoopRunStore` persistence & resume across simulated restart after `awaiting_checkpoint`
 *  2. Live sandboxed command evaluation + forced regression triggers `regression_blocked` & automatic byte-for-byte rollback
 *  3. Independent cross-model/cross-agent `review` gate rejects self-approval (`reviewer === author`)
 *  4. Adaptive stall recovery emits `strategy_adapted` before exhausting `stallWindow`
 *  5. Parallel wave delegation runs disjoint-scope criteria concurrently and serializes overlapping scopes
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExitCriterion, LoopSpec } from '@agent-os-protocol/protocol-core';
import { LocalSnapshotSandbox } from '@agent-os/local-sandbox';
import {
  createLobbyLoopSeams,
  LiveSandboxLoopDriver,
  LoopOrchestrator,
  LoopRunStore,
  partitionDisjointWaves,
} from '@agent-os/loop';

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    failures.push(name);
  }
}

async function main() {
  console.log('verify-loop-live — Phase 6 Sprint 6.2.0 live durable Loop Mode checks\n');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-s620-'));

  try {
    await check('LoopRunStore persists awaiting_checkpoint across restart and converges on resume', async () => {
      const dbPath = join(scratch, 'loop-runs.sqlite');
      const spec: LoopSpec = {
        goal: 'Finish checkpointed feature',
        exitCriteria: [{ type: 'tests' }],
        maxIterations: 4,
        approvalCheckpoints: ['commit'],
      };

      let workDone = false;
      const store1 = new LoopRunStore(dbPath);
      try {
        const orch1 = new LoopOrchestrator({
          evaluate: () => [{ criterion: spec.exitCriteria[0], passed: workDone }],
          delegate: () => {
            workDone = true;
            return { tokensUsed: 150, costUSD: 0.01, summary: 'ready to commit', requestedActions: ['commit'] };
          },
          approveCheckpoint: () => false, // pause awaiting async human approval
        });
        const r1 = await orch1.run(spec, { store: store1, runId: 'run-overnight-1' });
        assert.equal(r1.status, 'awaiting_checkpoint');
        assert.equal(r1.pendingAction, 'commit');
        assert.equal(store1.getRun('run-overnight-1')?.status, 'awaiting_checkpoint');
      } finally {
        store1.close();
      }

      // Simulate full process restart: reopen SQLite DB, grant approval, and resume
      const store2 = new LoopRunStore(dbPath);
      try {
        const granted = store2.grantCheckpointApproval('run-overnight-1', 'commit');
        assert.ok(granted?.approvedActions.includes('commit'));

        const orch2 = new LoopOrchestrator({
          evaluate: () => [{ criterion: spec.exitCriteria[0], passed: workDone }],
          delegate: () => ({ tokensUsed: 50, costUSD: 0.005, summary: 'final commit', requestedActions: ['commit'] }),
          approveCheckpoint: () => false,
        });
        const r2 = await orch2.run(spec, { store: store2, runId: 'run-overnight-1' });
        assert.equal(r2.status, 'converged');
        assert.equal(r2.converged, true);
        assert.ok(store2.listEvents('run-overnight-1').some((e) => e.type === 'converged'));
      } finally {
        store2.close();
      }
    });

    await check('LiveSandboxLoopDriver executes real tests and auto-rolls back workspace on regression', async () => {
      const hostDir = join(scratch, 'host-ws');
      const sandboxesDir = join(scratch, 'sandboxes');
      mkdirSync(hostDir, { recursive: true });
      writeFileSync(join(hostDir, 'calc.mjs'), 'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a + b;\n');
      writeFileSync(
        join(hostDir, 'test-add.mjs'),
        "import { add } from './calc.mjs'; if (add(2, 3) !== 5) process.exit(1);\n",
      );
      writeFileSync(
        join(hostDir, 'test-mul.mjs'),
        "import { mul } from './calc.mjs'; if (mul(2, 3) !== 6) process.exit(1);\n",
      );

      const sandbox = new LocalSnapshotSandbox({
        taskId: 'live-loop-rollback',
        hostWorkspaceDir: hostDir,
        sandboxesBaseDir: sandboxesDir,
      });
      sandbox.provision();

      const cAdd: ExitCriterion = { type: 'assertion', expr: 'test-add' };
      const cMul: ExitCriterion = { type: 'assertion', expr: 'test-mul' };
      const spec: LoopSpec = {
        goal: 'Fix mul() without regressing add()',
        exitCriteria: [cAdd, cMul],
        maxIterations: 4,
      };

      let attempt = 0;
      const adaptedMessages: string[] = [];
      const driver = new LiveSandboxLoopDriver({
        sandbox,
        resolveCommand: (c) => {
          if (c.type === 'assertion' && c.expr === 'test-add') {
            return { command: process.execPath, args: ['test-add.mjs'] };
          }
          if (c.type === 'assertion' && c.expr === 'test-mul') {
            return { command: process.execPath, args: ['test-mul.mjs'] };
          }
          return null;
        },
        delegateInSandbox: (_ctx, _gap, workDir) => {
          attempt += 1;
          if (attempt === 1) {
            // Regression! Breaks add() while fixing mul()
            writeFileSync(
              join(workDir, 'calc.mjs'),
              'export const add = (a, b) => a - b;\nexport const mul = (a, b) => a * b;\n',
            );
            writeFileSync(join(workDir, 'stray-bad-file.txt'), 'should be removed on rollback');
            return { tokensUsed: 100, costUSD: 0.01, summary: 'broken attempt 1' };
          }
          // Verify previous bad attempt was truly rolled back before attempt 2!
          const currentCalc = readFileSync(join(workDir, 'calc.mjs'), 'utf8');
          assert.ok(currentCalc.includes('a + b'), 'workspace was NOT rolled back after regression!');
          writeFileSync(
            join(workDir, 'calc.mjs'),
            'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n',
          );
          return { tokensUsed: 120, costUSD: 0.012, summary: 'clean fix attempt 2' };
        },
        onStallAdapt: (_ctx, noProgress) => {
          const msg = `injecting failure warning & escalating model after noProgress=${noProgress}`;
          adaptedMessages.push(msg);
          return msg;
        },
      });

      const orch = new LoopOrchestrator(driver.createSeams());
      const res = await orch.run(spec, { stallWindow: 3 });

      assert.equal(res.status, 'converged');
      assert.equal(driver.rollbackCount, 1, 'regression must trigger exactly 1 automatic rollback');
      assert.ok(res.events.some((e) => e.type === 'regression_blocked'));
      assert.ok(res.events.some((e) => e.type === 'regression_rolled_back'));
      assert.ok(res.events.some((e) => e.type === 'strategy_adapted'));
      assert.equal(adaptedMessages.length, 1);

      // Host workspace remains untouched until explicit Apply!
      assert.ok(readFileSync(join(hostDir, 'calc.mjs'), 'utf8').includes('export const mul = (a, b) => a + b;'));
      sandbox.destroy();
    });

    await check('Independent review gate rejects self-approval and passes with distinct reviewer', async () => {
      const hostDir = join(scratch, 'review-ws');
      mkdirSync(hostDir, { recursive: true });
      const sandbox = new LocalSnapshotSandbox({
        taskId: 'review-gate',
        hostWorkspaceDir: hostDir,
        sandboxesBaseDir: join(scratch, 'sandboxes'),
      });
      sandbox.provision();

      const reviewCrit: ExitCriterion = { type: 'review', approver: 'security' };
      const selfDriver = new LiveSandboxLoopDriver({
        sandbox,
        evaluateReview: () => ({ reviewer: 'backend', author: 'backend', approved: true }),
        delegateInSandbox: () => ({ summary: 'noop' }),
      });
      const rSelf = await selfDriver.evaluateCriterion(reviewCrit);
      assert.equal(rSelf.passed, false, 'self-approval must be rejected');
      assert.ok(rSelf.detail?.includes('self-approval rejected'));

      const indepDriver = new LiveSandboxLoopDriver({
        sandbox,
        evaluateReview: () => ({ reviewer: 'security', author: 'backend', approved: true, detail: 'LGTM' }),
        delegateInSandbox: () => ({ summary: 'noop' }),
      });
      const rIndep = await indepDriver.evaluateCriterion(reviewCrit);
      assert.equal(rIndep.passed, true);
      sandbox.destroy();
    });

    await check('Parallel wave delegation executes disjoint scopes concurrently and serializes overlaps', async () => {
      const c1: ExitCriterion = { type: 'gate', skill: 'frontend' };
      const c2: ExitCriterion = { type: 'gate', skill: 'backend' };
      const c3: ExitCriterion = { type: 'gate', skill: 'backend-api' };

      const scopes = new Map<ExitCriterion, string[]>([
        [c1, ['apps/website']],
        [c2, ['packages/lobby-server']],
        [c3, ['packages/lobby-server/src/server.ts']], // overlaps with c2!
      ]);

      const waves = partitionDisjointWaves([c1, c2, c3], (c) => scopes.get(c) ?? []);
      assert.equal(waves.length, 2, 'c1+c2 share wave 1; overlapping c3 runs in wave 2');
      assert.equal(waves[0].length, 2);
      assert.equal(waves[1].length, 1);

      let active = 0;
      let maxConcurrent = 0;
      const done = new Set<ExitCriterion>();
      const seams = createLobbyLoopSeams(
        {
          assigneeFor: (c) => (c.type === 'gate' ? c.skill : 'backend'),
          scopeFor: (c) => scopes.get(c) ?? [],
          evaluateCriterion: (c) => ({ criterion: c, passed: done.has(c) }),
          dispatch: async (task) => {
            active += 1;
            maxConcurrent = Math.max(maxConcurrent, active);
            await new Promise((r) => setTimeout(r, 25));
            done.add(task.criterion);
            active -= 1;
            return { status: 'completed', tokensUsed: 40, costUSD: 0.004 };
          },
        },
        { parallel: true },
      );

      const orch = new LoopOrchestrator(seams);
      const res = await orch.run({
        goal: 'Parallel wave convergence',
        exitCriteria: [c1, c2, c3],
        maxIterations: 2,
      });
      assert.equal(res.status, 'converged');
      assert.equal(maxConcurrent, 2, 'disjoint criteria c1 & c2 must run concurrently');
    });
  } finally {
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* best-effort cleanup */
    }
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-loop-live: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
