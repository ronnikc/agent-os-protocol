#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 6.5.0 verification — End-to-End Phase 6 Flywheel Integration Test.
 *
 * Exercises all 4 Phase 6 pillars together in one continuous scenario:
 *   Goal Blackboard -> SmartDispatcher (with quota failover) -> File Scope Lease
 *   -> Durable Live Sandbox Loop (forced regression -> automatic byte-for-byte rollback)
 *   -> Failure Episode + Closed-Loop Skill Proposal + A/B Regression Eval
 *   -> Maker-Checker Independent Review Handoff -> Task-Scoped Hybrid Recall on next task.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExitCriterion, LoopSpec } from '@agent-os-protocol/protocol-core';
import { LocalSnapshotSandbox } from '@agent-os/local-sandbox';
import {
  buildDependencyGraph,
  MemoryStore,
  OutcomeTelemetryStore,
  recallForTask,
  SelfLearningEngine,
} from '@agent-os/memory';
import { LiveSandboxLoopDriver, LoopOrchestrator, LoopRunStore } from '@agent-os/loop';
import {
  InMemoryLobbyStore,
  LobbyCoordinator,
  SmartDispatcher,
} from '@agent-os/lobby-server';
import { runAbEvalSuite } from '../../packages/relay/src/eval-harness.js';

async function main() {
  console.log('verify-phase6-e2e — Full Phase 6 Flywheel End-to-End Integration\n');

  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-p6-e2e-'));
  const hostDir = join(scratch, 'workspace');
  const sandboxesDir = join(scratch, 'sandboxes');
  const memDb = join(scratch, '.agent-os', 'memory.sqlite');
  const loopDb = join(scratch, '.agent-os', 'loop.sqlite');

  const mem = new MemoryStore(memDb);
  const tel = new OutcomeTelemetryStore(memDb);
  const learning = new SelfLearningEngine(memDb, mem, tel);
  const loopStore = new LoopRunStore(loopDb);
  const coordinator = new LobbyCoordinator(new InMemoryLobbyStore());

  try {
    // 1. Seed a real workspace with 2 modules + tests
    mkdirSync(join(hostDir, 'src'), { recursive: true });
    writeFileSync(
      join(hostDir, 'src', 'pricing.mjs'),
      'export const subtotal = (a, b) => a + b;\nexport const discount = (price, pct) => price + pct;\n',
    );
    writeFileSync(
      join(hostDir, 'src', 'test-subtotal.mjs'),
      "import { subtotal } from './pricing.mjs'; if (subtotal(10, 5) !== 15) process.exit(1);\n",
    );
    writeFileSync(
      join(hostDir, 'src', 'test-discount.mjs'),
      "import { discount } from './pricing.mjs'; if (discount(100, 10) !== 90) process.exit(1);\n",
    );

    const graphSnap = buildDependencyGraph(hostDir);
    mem.replaceGraphEdges(graphSnap.edges);
    assert.ok(graphSnap.edgeCount >= 2, 'dependency graph must link tests -> pricing.mjs');
    console.log('  ✓ Step 1: Pure-Node dependency graph built for workspace');

    // 2. Create Goal Blackboard & agree interface contract
    const bb = coordinator.blackboards.create({
      goalId: 'goal-pricing-fix',
      title: 'Fix discount() without regressing subtotal()',
      actor: 'planning',
      planSteps: ['Fix discount formula', 'Pass tests', 'Independent security review'],
      contracts: [{ name: 'discount(price, pct)', spec: 'returns price * (1 - pct / 100)', owner: 'backend' }],
    });
    assert.equal(bb.revision, 1);
    console.log('  ✓ Step 2: Goal Blackboard initialized with agreed interface contract');

    // 3. SmartDispatcher selects healthy specialist (auto-failover from quota-exhausted runtime)
    const dispatch = SmartDispatcher.selectAgent(
      [
        { agentId: 'backend-claude', role: 'backend', ownedPaths: ['src'], runtime: 'claude-cli', activeTaskCount: 0, firstPassRate: 95, quotaExhausted: true },
        { agentId: 'backend-gemini', role: 'backend', ownedPaths: ['src'], runtime: 'gemini-cli', activeTaskCount: 0, firstPassRate: 90, costPerSuccess: 0.01 },
      ],
      { targetRole: 'backend', touchedFiles: ['src/pricing.mjs'] },
    );
    assert.equal(dispatch.selected?.agentId, 'backend-gemini');
    console.log('  ✓ Step 3: SmartDispatcher failed over from quota-exhausted runtime to backend-gemini');

    // 4. Acquire File Scope Lease (blocking overlapping concurrent edits)
    const lease = coordinator.leases.acquire('backend-gemini', 'task-pricing', ['src/pricing.mjs'], 60_000);
    assert.equal(lease.ok, true);
    const blocked = coordinator.leases.acquire('other-agent', 'task-other', ['src/pricing.mjs'], 60_000);
    assert.equal(blocked.ok, false);
    console.log('  ✓ Step 4: Advisory file scope lease acquired and overlapping edit blocked');

    // 5. Run Durable Live Loop inside LocalSnapshotSandbox (forced regression -> auto-rollback -> adaptive retry -> converge)
    const sandbox = new LocalSnapshotSandbox({
      taskId: 'p6-flywheel',
      hostWorkspaceDir: hostDir,
      sandboxesBaseDir: sandboxesDir,
    });
    sandbox.provision();

    const cSub: ExitCriterion = { type: 'assertion', expr: 'subtotal' };
    const cDisc: ExitCriterion = { type: 'assertion', expr: 'discount' };
    const cRev: ExitCriterion = { type: 'review', approver: 'security' };
    const spec: LoopSpec = {
      goal: bb.title,
      exitCriteria: [cSub, cDisc, cRev],
      maxIterations: 4,
    };

    let attempt = 0;
    let learnedEpisodeId = '';
    const driver = new LiveSandboxLoopDriver({
      sandbox,
      resolveCommand: (c) => {
        if (c.type === 'assertion' && c.expr === 'subtotal') return { command: process.execPath, args: ['src/test-subtotal.mjs'] };
        if (c.type === 'assertion' && c.expr === 'discount') return { command: process.execPath, args: ['src/test-discount.mjs'] };
        return null;
      },
      evaluateReview: () => ({
        reviewer: 'security',
        author: 'backend-gemini',
        approved: attempt >= 2,
        detail: attempt >= 2 ? 'Verified discount formula & no regression' : 'Awaiting clean fix',
      }),
      delegateInSandbox: (_ctx, _gap, workDir) => {
        attempt += 1;
        if (attempt === 1) {
          // Bad edit: breaks subtotal while trying to fix discount -> triggers regression_blocked + auto rollback
          writeFileSync(
            join(workDir, 'src', 'pricing.mjs'),
            'export const subtotal = (a, b) => a - b;\nexport const discount = (price, pct) => price * (1 - pct / 100);\n',
          );
          return { tokensUsed: 120, costUSD: 0.01, summary: 'broken attempt 1' };
        }
        // Verify rollback restored subtotal = a + b before attempt 2!
        assert.ok(readFileSync(join(workDir, 'src', 'pricing.mjs'), 'utf8').includes('a + b'));
        writeFileSync(
          join(workDir, 'src', 'pricing.mjs'),
          'export const subtotal = (a, b) => a + b;\nexport const discount = (price, pct) => price * (1 - pct / 100);\n',
        );
        return { tokensUsed: 140, costUSD: 0.012, summary: 'clean attempt 2' };
      },
      onStallAdapt: () => {
        const res = learning.learnFromOutcome({
          kind: 'task_retry_resolved',
          agentSlug: 'backend',
          skillSlug: 'pricing-safety',
          taskId: 'task-pricing',
          scopePaths: ['src/pricing.mjs'],
          errorSignature: 'subtotal regressed while modifying discount',
          rootCause: 'edited subtotal operator unintentionally',
          fixSummary: 'Preserve subtotal(a, b) = a + b when updating discount()',
          expectedRuleToken: 'a + b',
          forbiddenPatternToken: 'a - b',
          runtime: 'gemini-cli',
          model: 'gemini-2.5-pro',
        });
        learnedEpisodeId = res.episodeId;
        return 'Recorded failure episode & staged review-gated skill proposal';
      },
    });

    const orch = new LoopOrchestrator(driver.createSeams());
    const loopResult = await orch.run(spec, { store: loopStore, runId: 'flywheel-run-1', stallWindow: 3 });
    assert.equal(loopResult.status, 'converged');
    assert.equal(driver.rollbackCount, 1);
    assert.ok(learnedEpisodeId.length > 0);
    console.log('  ✓ Step 5: Live Durable Loop auto-rolled back regression, adapted, and converged');

    // 6. Maker-Checker Typed Handoff + Independent Approval + Lease Release
    const ho = coordinator.handoffs.submit({
      taskId: 'task-pricing',
      fromAgent: 'backend-gemini',
      toAgent: 'security',
      summary: 'Fixed discount() with zero subtotal regression',
      filesChanged: ['src/pricing.mjs'],
      verificationEvidence: ['test-subtotal pass', 'test-discount pass'],
      requireIndependentReview: true,
    });
    const selfTry = coordinator.handoffs.recordReview(ho.id, { reviewer: 'backend-gemini', approved: true });
    assert.equal(selfTry.ok, false);
    const approved = coordinator.handoffs.recordReview(ho.id, { reviewer: 'security', approved: true, notes: 'Approved' });
    assert.equal(approved.ok, true);
    if (lease.ok) coordinator.leases.release(lease.lease.leaseId);
    console.log('  ✓ Step 6: Maker-Checker handoff rejected self-approval & completed via independent reviewer');

    // 7. Run Live A/B Eval on auto-extracted regression case + verify Hybrid Recall warns next task
    const storedCases = learning.listEvalCases('pricing-safety');
    assert.equal(storedCases.length, 1);
    const evalReport = await runAbEvalSuite({
      suiteName: 'pricing-safety auto-extracted regression',
      variantA: { id: 'v1', label: 'pricing-safety@v1' },
      variantB: { id: 'v2', label: 'pricing-safety@v2' },
      cases: storedCases,
      async executeCase(variant) {
        return variant.id === 'v1'
          ? { output: 'export const subtotal = (a, b) => a - b;' }
          : { output: 'export const subtotal = (a, b) => a + b;' };
      },
    });
    assert.equal(evalReport.winner, 'variantB');

    const nextRecall = recallForTask(mem, {
      agentSlug: 'backend',
      taskQuery: 'update pricing subtotal discount calculation',
      touchedFiles: ['src/pricing.mjs'],
    });
    assert.ok(nextRecall.promptBlock.includes('## Warnings from Past Failures'));
    assert.ok(nextRecall.promptBlock.includes('Preserve subtotal(a, b) = a + b'));
    console.log('  ✓ Step 7: Live A/B Eval passed & Hybrid Recall surfaced learned warning on the next task');

    sandbox.destroy();
    console.log('\n7 passed, 0 failed');
    console.log('verify-phase6-e2e: full Phase 6 flywheel passed ✓');
  } finally {
    learning.close();
    tel.close();
    mem.close();
    loopStore.close();
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* best-effort cleanup */
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
