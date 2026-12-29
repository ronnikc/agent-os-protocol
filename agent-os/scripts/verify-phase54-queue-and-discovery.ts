// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 54 (Sprint 54.0.1 / P22 + P23) Verification Suite:
 * 1. MultiMachineCoordinatorQueue: peer authentication refusal, local_only refusal (0 outbound bytes),
 *    priority ordering + live reprioritization, multi-node load balancing, mid-queue node drop/revocation
 *    with atomic 409 WORK_UNIT_FENCED late-result rejection, zero duplicate executions, zero leaseToken
 *    leakage in public snapshots, and out-of-checkout private persistence recovery.
 * 2. Cross-Provider Tool Discovery Conformance Gate across all 5 canonical runtimes
 *    (codex-cli, claude-cli, antigravity-agy, local-ollama, local-llama-cpp) against 12 locked vectors.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CANONICAL_DISCOVERY_RUNTIMES,
  MultiMachineCoordinatorQueue,
  MultiMachineQueueError,
  runCrossProviderToolDiscoveryGate,
  type ToolDiscoverySuiteFixture,
} from '../../packages/protocol-core/dist/index.js';

const ROOT = resolve(import.meta.dirname, '..', '..');
const FIXTURE_PATH = join(ROOT, 'spec', 'conformance', 'tool-discovery-v1.json');

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function main(): Promise<void> {
  console.log('\n=== Phase 54 (Sprint 54.0.1 / P22 + P23) — Multi-Machine Coordinator Queue & Tool Discovery Gate ===');

  const tmpBase = mkdtempSync(join(tmpdir(), 'aos-phase54-s1-'));
  const fakeWorkspace = join(tmpBase, 'repo-checkout');
  const privateStateDir = join(tmpBase, 'private-state');
  const stateFile = join(privateStateDir, 'coordinator-queue.json');

  try {
    // 1. Refuse state file inside workspace checkout
    assert.throws(
      () => new MultiMachineCoordinatorQueue({ stateFilePath: join(fakeWorkspace, 'queue.json'), workspaceDir: fakeWorkspace }),
      (err: unknown) => err instanceof MultiMachineQueueError && err.code === 'STATE_PATH_UNSAFE' && err.status === 403,
      'Must refuse storing queue state inside repository checkout',
    );

    const queue = new MultiMachineCoordinatorQueue({ stateFilePath: stateFile, workspaceDir: fakeWorkspace });

    // 2. Refuse unauthenticated WireGuard/LAN peer fail-closed
    assert.throws(
      () =>
        queue.registerNode({
          nodeId: 'unauth-mesh-node',
          displayName: 'Rogue Mesh Peer',
          transport: 'wireguard_mesh',
          peerAuthenticated: false,
          supportedTaskKinds: ['code_work'],
          maxConcurrentUnits: 2,
        }),
      (err: unknown) => err instanceof MultiMachineQueueError && err.code === 'UNAUTHENTICATED_PEER_REFUSED' && err.status === 403,
      'Must refuse unauthenticated mesh peer',
    );

    // 3. Register 3 legitimate nodes: local desktop + LAN Linux node + WireGuard GPU node
    const localNode = queue.registerNode({
      nodeId: 'node-laptop',
      displayName: 'Operator Laptop',
      transport: 'local_desktop',
      peerAuthenticated: true,
      supportedTaskKinds: ['code_work', 'verification', 'non_code'],
      maxConcurrentUnits: 1,
      utilization: {
        cpuPct: { value: 24, freshness: 'reported', source: 'os-probe', observedAt: '2026-12-29T03:00:00Z' },
        ramUsedMb: { value: 12288, freshness: 'reported', source: 'os-probe', observedAt: '2026-12-29T03:00:00Z' },
      },
    });
    assert.equal(localNode.utilization.gpuPct.freshness, 'unavailable', 'Absent GPU telemetry must remain unavailable');

    queue.registerNode({
      nodeId: 'node-lan-linux',
      displayName: 'LAN Build Node',
      transport: 'direct_lan',
      peerAuthenticated: true,
      publicKeyFingerprintSha256: sha256('lan-pubkey-1'),
      supportedTaskKinds: ['code_work', 'verification', 'batch_render'],
      maxConcurrentUnits: 2,
    });
    queue.registerNode({
      nodeId: 'node-wg-gpu',
      displayName: 'WireGuard GPU Workstation',
      transport: 'wireguard_mesh',
      peerAuthenticated: true,
      publicKeyFingerprintSha256: sha256('wg-pubkey-2'),
      supportedTaskKinds: ['code_work', 'verification', 'batch_render', 'non_code'],
      maxConcurrentUnits: 2,
    });

    // 4. Hard local_only refusal (0 outbound bytes)
    assert.throws(
      () =>
        queue.enqueueItem({
          unitId: 'unit-local-blocked',
          tenantId: 'tenant-1',
          projectId: 'proj-secret',
          coordinatorThreadId: 'thr-coord-1',
          title: 'Private payroll verification',
          taskKind: 'code_work',
          priority: 90,
          localOnly: true,
          approvedNodeIds: ['node-laptop', 'node-wg-gpu'],
        }),
      (err: unknown) =>
        err instanceof MultiMachineQueueError &&
        err.code === 'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED' &&
        err.status === 403 &&
        err.details?.outboundBytes === 0,
      'local_only project must refuse non-local nodes with 0 outbound bytes',
    );

    // 5. Enqueue mixed code & batch_render jobs, reprioritize live, verify priority dispatch order
    queue.enqueueItem({
      unitId: 'unit-low',
      tenantId: 'tenant-1',
      projectId: 'proj-fleet',
      coordinatorThreadId: 'thr-coord-1',
      title: 'Batch render documentation diagrams',
      taskKind: 'batch_render',
      priority: 20,
      localOnly: false,
      approvedNodeIds: ['node-lan-linux', 'node-wg-gpu'],
    });
    queue.enqueueItem({
      unitId: 'unit-mid',
      tenantId: 'tenant-1',
      projectId: 'proj-fleet',
      coordinatorThreadId: 'thr-coord-1',
      title: 'Verify TypeScript workspace build',
      taskKind: 'verification',
      priority: 50,
      localOnly: false,
      approvedNodeIds: ['node-lan-linux', 'node-wg-gpu'],
    });
    queue.enqueueItem({
      unitId: 'unit-boosted',
      tenantId: 'tenant-1',
      projectId: 'proj-fleet',
      coordinatorThreadId: 'thr-coord-1',
      title: 'Urgent Playwright regression check',
      taskKind: 'verification',
      priority: 30,
      localOnly: false,
      approvedNodeIds: ['node-lan-linux', 'node-wg-gpu'],
    });

    const reprio = queue.reprioritizeItem({
      unitId: 'unit-boosted',
      tenantId: 'tenant-1',
      projectId: 'proj-fleet',
      operatorId: 'op-ronni',
      newPriority: 95,
      reason: 'Blocking release candidate',
    });
    assert.equal(reprio.priority, 95);
    assert.equal(reprio.reprioritizeHistory.length, 1);

    const firstBatch = queue.dispatchAvailable('2026-12-29T03:05:00Z');
    assert.equal(firstBatch.length, 3);
    assert.equal(firstBatch[0]!.unitId, 'unit-boosted', 'Reprioritized priority-95 item must dispatch first');
    assert.equal(firstBatch[1]!.unitId, 'unit-mid', 'Priority-50 item must dispatch second');
    assert.equal(firstBatch[2]!.unitId, 'unit-low', 'Priority-20 item must dispatch third');

    // Verify load balanced across both LAN and WireGuard nodes (neither node gets all 3 when both are free)
    const assignedNodes = new Set(firstBatch.map((d) => d.nodeId));
    assert.equal(assignedNodes.size, 2, 'Coordinator must load-balance across both healthy eligible nodes');

    // Verify public snapshot NEVER exposes leaseToken
    const publicSnap = queue.getPublicSnapshot();
    const publicJson = JSON.stringify(publicSnap);
    for (const d of firstBatch) {
      assert.equal(publicJson.includes(d.leaseToken), false, 'Public queue snapshot must never leak leaseToken');
    }

    // 6. Drop & fence one node mid-queue -> automatic rebalance with incremented epoch & 409 WORK_UNIT_FENCED on late result
    const droppedDispatch = firstBatch[0]!;
    const droppedNodeId = droppedDispatch.nodeId;
    const failover = queue.fenceAndRebalanceNode({
      nodeId: droppedNodeId,
      nextStatus: 'revoked',
      reason: 'Node disconnected mid-run; operator revoked credentials',
      now: '2026-12-29T03:06:00Z',
    });
    assert.ok(failover.fencedAttempts.length >= 1, 'Active attempts on dropped node must be fenced');
    assert.ok(failover.requeuedUnitIds.includes(droppedDispatch.unitId), 'Dropped unit must be re-queued');
    const rebalanced = failover.rebalancedDispatches.find((d) => d.unitId === droppedDispatch.unitId);
    assert.ok(rebalanced, 'Dropped unit must rebalance onto surviving healthy node');
    assert.notEqual(rebalanced.nodeId, droppedNodeId, 'Rebalanced node must differ from revoked node');
    assert.equal(rebalanced.assignmentEpoch, droppedDispatch.assignmentEpoch + 1, 'Epoch must increment on failover');
    assert.notEqual(rebalanced.leaseToken, droppedDispatch.leaseToken, 'Lease token must rotate on failover');

    // Stale late result from dropped node fails closed with 409 WORK_UNIT_FENCED
    assert.throws(
      () =>
        queue.submitAttemptResult({
          unitId: droppedDispatch.unitId,
          tenantId: 'tenant-1',
          projectId: 'proj-fleet',
          nodeId: droppedDispatch.nodeId,
          attemptId: droppedDispatch.attemptId,
          assignmentEpoch: droppedDispatch.assignmentEpoch,
          leaseToken: droppedDispatch.leaseToken,
          outcome: 'completed',
          resultDigestSha256: sha256('stale-payload'),
        }),
      (err: unknown) => err instanceof MultiMachineQueueError && err.code === 'WORK_UNIT_FENCED' && err.status === 409,
      'Late result from revoked/dropped node must fail closed with 409 WORK_UNIT_FENCED',
    );

    // Rebalanced attempt completes cleanly, and persistence survives restart
    const completed = queue.submitAttemptResult({
      unitId: rebalanced.unitId,
      tenantId: 'tenant-1',
      projectId: 'proj-fleet',
      nodeId: rebalanced.nodeId,
      attemptId: rebalanced.attemptId,
      assignmentEpoch: rebalanced.assignmentEpoch,
      leaseToken: rebalanced.leaseToken,
      outcome: 'completed',
      resultDigestSha256: sha256('verified-rebalanced-result'),
    });
    assert.equal(completed.status, 'completed');
    assert.equal(completed.completedByNodeId, rebalanced.nodeId);

    // Reload from out-of-checkout private file and verify state + revoked node cannot re-register
    const reloaded = new MultiMachineCoordinatorQueue({ stateFilePath: stateFile, workspaceDir: fakeWorkspace });
    const reloadedSnap = reloaded.getPublicSnapshot();
    assert.equal(reloadedSnap.summary.completedCount, 1);
    assert.ok(reloadedSnap.summary.fencedAttemptCount >= 1);
    assert.throws(
      () =>
        reloaded.registerNode({
          nodeId: droppedNodeId,
          displayName: 'Re-register attempt',
          transport: 'direct_lan',
          peerAuthenticated: true,
          publicKeyFingerprintSha256: sha256('new-key'),
          supportedTaskKinds: ['code_work'],
          maxConcurrentUnits: 1,
        }),
      (err: unknown) => err instanceof MultiMachineQueueError && err.code === 'NODE_REVOKED' && err.status === 403,
      'Revoked node must not silently re-register',
    );

    console.log('  PASS 1 [CI-FIXTURE] MultiMachineCoordinatorQueue (P22): auth refusal, local_only 0-byte block, priority rebalance, 409 WORK_UNIT_FENCED & persistence verified');

    assert.throws(() => reloaded.fenceAndRebalanceNode({
      nodeId: droppedNodeId, nextStatus: 'offline', reason: 'late disconnect',
    }), { code: 'NODE_REVOKED' });
    assert.throws(() => reloaded.registerNode({
      nodeId: 'node-laptop', displayName: 'Rebound', transport: 'direct_lan', peerAuthenticated: true,
      publicKeyFingerprintSha256: sha256('different'), maxConcurrentUnits: 1, supportedTaskKinds: ['code_work'],
    }), { code: 'UNAUTHENTICATED_PEER_REFUSED' });
    assert.throws(() => new MultiMachineCoordinatorQueue({ stateFilePath: 'relative-state.json' }), { code: 'STATE_PATH_UNSAFE' });
    const stale = new MultiMachineCoordinatorQueue({ stateFilePath: stateFile, workspaceDir: fakeWorkspace });
    const workstation = { nodeId: 'new-desktop', displayName: 'Second', transport: 'local_desktop',
      peerAuthenticated: true, maxConcurrentUnits: 1, supportedTaskKinds: ['code_work'] } as const;
    reloaded.registerNode(workstation);
    assert.throws(() => stale.registerNode({ ...workstation, nodeId: 'stale' }), { code: 'STATE_PATH_UNSAFE' });
    assert.ok(!stale.getPublicSnapshot().nodes.some(n => n.nodeId === 'stale'), 'Failed writes roll back');
    assert.ok(new MultiMachineCoordinatorQueue({ stateFilePath: stateFile }).getPublicSnapshot().nodes.some(n => n.nodeId === workstation.nodeId));

    // 7. Cross-Provider Tool Discovery Conformance Gate (P23) across all 5 canonical runtimes
    const slots = new MultiMachineCoordinatorQueue();
    slots.registerNode(workstation);
    const reservation = { tenantId: 'tenant-1', projectId: 'proj-fleet', coordinatorThreadId: 'root-1',
      taskKind: 'code_work', title: 'Reservation', priority: 50, localOnly: true,
      approvedNodeIds: [workstation.nodeId] } as const;
    slots.enqueueItem({ ...reservation, unitId: 'first', assignment: { operationId: 'op1', revision: 1, policyAt: null } });
    assert.throws(() => slots.enqueueItem({ ...reservation, unitId: 'duplicate',
      assignment: { operationId: 'op1', revision: 1, policyAt: null } }), { code: 'INVALID_QUEUE_INPUT' });
    slots.enqueueItem({ ...reservation, unitId: 'second' });
    const first = slots.dispatchAvailable()[0]!;
    const current = slots.getPublicSnapshot().items.find(i => i.unitId === 'first')!;
    assert.throws(() => slots.cancelReservation({ ...current, assignmentEpoch: 0 }), { code: 'WORK_UNIT_FENCED' });
    slots.cancelReservation(current);
    const result = () => ({ outcome: 'completed' as const, resultDigestSha256: sha256('verified') });
    assert.equal(slots.reconcileReservation(first.attemptId, result), false);
    const second = slots.getPublicSnapshot().items.find(i => i.unitId === 'second')!.activeAttempt!;
    assert.equal(slots.reconcileReservation(second.attemptId, () => undefined), false);
    assert.equal(slots.reconcileReservation(second.attemptId, result), true);
    assert.equal(slots.reconcileReservation(second.attemptId, result), false);
    assert.equal(JSON.stringify(slots.getPublicSnapshot()).includes('leaseToken'), false);

    const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as ToolDiscoverySuiteFixture;
    assert.throws(() => runCrossProviderToolDiscoveryGate({ ...fixture, vectors: fixture.vectors.slice(1) }));
    assert.throws(() => runCrossProviderToolDiscoveryGate(fixture, { runtimes: ['codex-cli'] }));
    assert.throws(() => runCrossProviderToolDiscoveryGate(fixture, { minRequiredPassRate: 0 }));
    const weakened = structuredClone(fixture);
    weakened.vectors[0]!.maxActiveSchemaTokens = 1;
    assert.throws(() => runCrossProviderToolDiscoveryGate(weakened));
    const report = runCrossProviderToolDiscoveryGate(fixture);
    assert.equal(report.overallPassed, true, `Tool discovery gate failed: ${JSON.stringify(report.runtimes.filter((r) => r.passRate < 1))}`);
    assert.equal(report.runtimes.length, CANONICAL_DISCOVERY_RUNTIMES.length);
    assert.equal(report.totalChecks, CANONICAL_DISCOVERY_RUNTIMES.length * fixture.vectors.length);
    assert.equal(report.passedChecks, report.totalChecks);
    for (const rs of report.runtimes) {
      assert.equal(rs.passRate, 1, `Runtime ${rs.runtimeProfile} must achieve 100% pass rate`);
      assert.equal(rs.allGovernanceGatesLocked, true);
      assert.ok(rs.avgSavedSchemaTokens > 0, `Runtime ${rs.runtimeProfile} should save schema tokens via scoping`);
    }

    console.log(
      `  PASS 2 [CI-FIXTURE] Cross-Provider Tool Discovery Gate (P23): ${report.passedChecks}/${report.totalChecks} checks passed across ${report.runtimes.map((r) => r.runtimeProfile).join(', ')}`,
    );
    console.log('\nPhase 54 (Sprint 54.0.1) — ALL 2/2 CHECKS PASSED.\n');
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-phase54-queue-and-discovery FAILED:', err);
  process.exit(1);
});
