#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 6.4.0 verification — Precision Multi-Agent Coordination:
 * Goal Blackboard (optimistic concurrency + redaction), Advisory File/Scope Leases
 * (+ TTL expiry + crash disconnect release + Merge Arbitrator), Typed Handoff Contracts
 * (+ Maker-Checker independent review guard), and SmartDispatcher (telemetry + quota failover).
 */

import assert from 'node:assert/strict';
import {
  FileScopeLeaseManager,
  GoalBlackboardStore,
  HandoffRegistry,
  InMemoryLobbyStore,
  LobbyCoordinator,
  SmartDispatcher,
} from '@agent-os/lobby-server';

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
  console.log('verify-coordination — Phase 6 Sprint 6.4.0 precision coordination checks\n');

  await check('GoalBlackboard enforces optimistic concurrency (409 on stale revision) and redacts secrets', () => {
    const store = new GoalBlackboardStore();
    const secret = 'sk-ant-api03-blackboardLeakTest000000000000';
    const created = store.create({
      goalId: 'goal-p6',
      title: 'Ship Living Memory API',
      actor: 'planning',
      planSteps: ['Design schema', 'Wire Panel routes'],
      constraints: [`Never leak ${secret}`],
    });
    assert.equal(created.revision, 1);
    assert.equal(created.constraints[0].includes(secret), false, 'blackboard must redact secrets');

    const okUpdate = store.update('goal-p6', {
      expectedRevision: 1,
      actor: 'backend',
      patch: {
        contracts: [{ name: 'GET /api/memory/v3/search', spec: 'returns HybridRecallResult', owner: 'backend' }],
      },
    });
    assert.equal(okUpdate.ok, true);
    if (okUpdate.ok) assert.equal(okUpdate.blackboard.revision, 2);

    // Stale concurrent write expecting revision 1 must fail with 409
    const stale = store.update('goal-p6', {
      expectedRevision: 1,
      actor: 'frontend',
      patch: { decisions: ['Overwrite without re-reading'] },
    });
    assert.equal(stale.ok, false);
    if (!stale.ok) {
      assert.equal(stale.status, 409);
      assert.equal(stale.currentRevision, 2);
    }
  });

  await check('FileScopeLeaseManager detects overlapping leases, expires TTLs, and releases on agent disconnect', async () => {
    const store = new InMemoryLobbyStore();
    const coord = new LobbyCoordinator(store);
    const now = 1_000_000;

    const l1 = coord.leases.acquire('backend', 'task-1', ['packages/memory/src'], 60_000, now);
    assert.equal(l1.ok, true);

    // Overlapping subpath by another agent -> conflict!
    const overlap = coord.leases.acquire('frontend', 'task-2', ['packages/memory/src/hybrid-recall.ts'], 60_000, now + 1000);
    assert.equal(overlap.ok, false);
    if (!overlap.ok) {
      assert.equal(overlap.conflicts[0].heldBy, 'backend');
    }

    // Disjoint path succeeds concurrently
    const disjoint = coord.leases.acquire('frontend', 'task-3', ['agent-os-panel/tabs/memory.js'], 60_000, now + 1000);
    assert.equal(disjoint.ok, true);

    // After TTL expires, overlapping path becomes available automatically
    const afterExpiry = coord.leases.acquire('test', 'task-4', ['packages/memory/src/hybrid-recall.ts'], 60_000, now + 65_000);
    assert.equal(afterExpiry.ok, true);

    // Crash/disconnect releases remaining leases held by that agent
    await coord.onDisconnect({ connId: 'c1', lobbyId: 'l1', orgId: 'o1', agentId: 'test' });
    assert.equal(coord.leases.listActive(now + 66_000).some((l) => l.agentId === 'test'), false);
  });

  await check('Merge Arbitrator separates clean auto-mergeable patches from overlapping conflict clusters', () => {
    const arb = FileScopeLeaseManager.arbitrateMerges([
      { agentId: 'frontend', taskId: 't-ui', changedPaths: ['agent-os-panel/tabs/memory-inspector.js'] },
      { agentId: 'backend', taskId: 't-api', changedPaths: ['packages/memory/src/sqlite-memory-store.ts', 'package.json'] },
      { agentId: 'security', taskId: 't-sec', changedPaths: ['package.json', 'packages/local-sandbox/src/os-sandbox.ts'] },
    ]);
    assert.deepEqual(arb.autoMergeable.map((p) => p.taskId), ['t-ui']);
    assert.equal(arb.conflictingClusters.length, 1);
    assert.equal(arb.conflictingClusters[0].path, 'package.json');
    assert.equal(arb.conflictingClusters[0].tasks.length, 2);
  });

  await check('HandoffRegistry enforces Maker-Checker independent review (rejects self-approval 403)', () => {
    const reg = new HandoffRegistry();
    const ho = reg.submit({
      taskId: 'task-auth-fix',
      fromAgent: 'backend',
      toAgent: 'security',
      summary: 'Hardened assertInsideRoot against POSIX & Windows absolute paths',
      filesChanged: ['packages/local-sandbox/src/snapshot-workspace.ts'],
      verificationEvidence: ['verify-local-sandbox-security: 6/6 passed'],
      requireIndependentReview: true,
    });
    assert.equal(ho.status, 'awaiting_review');

    // Author tries to self-approve -> 403
    const selfReview = reg.recordReview(ho.id, { reviewer: 'backend', approved: true, notes: 'Looks good to me!' });
    assert.equal(selfReview.ok, false);
    if (!selfReview.ok) assert.equal(selfReview.status, 403);

    // Independent security agent approves -> approved
    const indepReview = reg.recordReview(ho.id, { reviewer: 'security', approved: true, notes: 'Verified red-team pass.' });
    assert.equal(indepReview.ok, true);
    if (indepReview.ok) assert.equal(indepReview.handoff.status, 'approved');
  });

  await check('SmartDispatcher ranks by role/path/telemetry/load and automatically fails over on quota exhaustion', () => {
    const decision = SmartDispatcher.selectAgent(
      [
        {
          agentId: 'backend-claude',
          role: 'backend',
          ownedPaths: ['packages/memory'],
          runtime: 'claude-cli',
          model: 'sonnet',
          activeTaskCount: 0,
          firstPassRate: 96,
          costPerSuccess: 0.02,
          quotaExhausted: true, // rate-limited / out of quota!
        },
        {
          agentId: 'backend-gemini',
          role: 'backend',
          ownedPaths: ['packages/memory'],
          runtime: 'gemini-cli',
          model: 'gemini-2.5-pro',
          activeTaskCount: 0,
          firstPassRate: 92,
          costPerSuccess: 0.01,
        },
        {
          agentId: 'backend-codex',
          role: 'backend',
          ownedPaths: ['packages/relay'],
          runtime: 'codex-cli',
          model: 'gpt-5',
          activeTaskCount: 3,
          firstPassRate: 80,
          costPerSuccess: 0.03,
        },
      ],
      { targetRole: 'backend', touchedFiles: ['packages/memory/src/hybrid-recall.ts'] },
    );

    assert.equal(decision.excludedCount, 1, 'quota-exhausted agent must be excluded');
    assert.equal(decision.selected?.agentId, 'backend-gemini', 'must fail over to healthy highest-scoring agent');
    assert.equal(decision.fallbackChain[0]?.agentId, 'backend-codex');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-coordination: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
