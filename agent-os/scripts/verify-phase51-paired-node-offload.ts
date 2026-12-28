#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 51 (Sprint 51.0.1 / P10 & P11) — Paired Execution Node, Warm Test Box,
 * Secret/local_only Refusals, Turnaround Telemetry & 409 WORK_UNIT_FENCED Recovery Gate.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DesktopProjectStore,
  PairedExecutionNodeRegistry,
  PairedNodeError,
  ThreadWorkbenchManager,
  sha256Hex,
} from '@agent-os-protocol/protocol-core';
import {
  PairedLinuxNodeSnapshotRunner,
  PairedLinuxNodeWorkerServer,
} from '@agent-os/local-sandbox';
import { buildPairedNodeBridgeResultSummary } from '../../packages/relay/src/workstation-bridge-executor.js';

const PINNED_IMAGE = 'ghcr.io/ronnikc/agent-os-runner@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function main(): Promise<void> {
  console.log('\n=== Phase 51 (Sprint 51.0.1) — Paired Execution Node, Warm Runner & Fencing Gate ===');
  const root = mkdtempSync(join(tmpdir(), 'aos-phase51-node-'));
  const wsDir = join(root, 'repo');
  const privateStateDir = join(root, 'operator-state');
  const nodePoolDir = join(root, 'node-pool');
  mkdirSync(join(wsDir, 'src'), { recursive: true });
  mkdirSync(join(wsDir, 'tests'), { recursive: true });
  mkdirSync(privateStateDir, { recursive: true });
  mkdirSync(nodePoolDir, { recursive: true });

  // Seed clean repo with a real Node verifier test
  git(wsDir, ['init', '-b', 'main']);
  git(wsDir, ['config', 'user.email', 'ci@agent-os.example']);
  git(wsDir, ['config', 'user.name', 'Agent OS CI']);
  writeFileSync(join(wsDir, 'src', 'calc.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
  writeFileSync(
    join(wsDir, 'tests', 'calc.test.mjs'),
    [
      'import assert from "node:assert/strict";',
      'import { add } from "../src/calc.mjs";',
      'assert.equal(add(2, 3), 5);',
      'assert.equal(process.env.GH_TOKEN ?? "", "");',
      'assert.equal(process.env.OPENAI_API_KEY ?? "", "");',
      'assert.equal(process.env.AGENT_OS_REMOTE_NODE_ISOLATED, "1");',
      'console.log("calc-ok");',
    ].join('\n') + '\n',
    'utf8',
  );
  git(wsDir, ['add', '.']);
  git(wsDir, ['commit', '-m', 'feat: initial calc']);
  const headSha = git(wsDir, ['rev-parse', 'HEAD']);

  const worker = new PairedLinuxNodeWorkerServer({
    nodeId: 'linux-box-01',
    displayName: 'Spare Linux Build Box',
    poolDir: nodePoolDir,
    pinnedRunnerImages: [PINNED_IMAGE],
    transport: 'direct_lan',
  });

  try {
    const { endpoint } = await worker.start('127.0.0.1', 0);
    const stateFile = join(privateStateDir, 'paired-nodes.json');

    // Guardrail: stateFile inside workspace must fail closed
    assert.throws(
      () => new PairedExecutionNodeRegistry({ stateFile: join(wsDir, 'paired-nodes.json'), workspaceDir: wsDir }),
      (err: unknown) => err instanceof PairedNodeError && err.code === 'STATE_DIR_INSIDE_WORKSPACE',
    );

    const registry = new PairedExecutionNodeRegistry({ stateFile, workspaceDir: wsDir });

    // ── CASE 1: Guided Ed25519 pairing across direct LAN, unpinned image & secret refusals ──
    const chUnpinned = registry.createPairingChallenge({
      authenticatedOwnerId: 'operator-1',
      transport: 'direct_lan',
      displayNameHint: 'Spare Linux Build Box',
    });
    assert.throws(
      () =>
        registry.completePairingChallenge({
          challengeId: chUnpinned.challengeId,
          authenticatedOwnerId: 'operator-1',
          nodeId: 'linux-box-01',
          displayName: 'Spare Linux Build Box',
          platform: 'linux',
          endpoint,
          publicKeyPem: worker.publicKeyPem,
          pinnedRunnerImages: ['ghcr.io/ronnikc/agent-os-runner:latest'],
          resourceCeilings: worker.resourceCeilings,
          signatureBase64: worker.signChallenge(chUnpinned),
        }),
      (err: unknown) => err instanceof PairedNodeError && err.code === 'UNPINNED_RUNNER_IMAGE',
    );

    const chSecret = registry.createPairingChallenge({
      authenticatedOwnerId: 'operator-1',
      transport: 'wireguard_mesh',
    });
    assert.throws(
      () =>
        registry.completePairingChallenge({
          challengeId: chSecret.challengeId,
          authenticatedOwnerId: 'operator-1',
          nodeId: 'linux-box-01',
          displayName: 'Spare Linux Build Box',
          platform: 'linux',
          endpoint,
          publicKeyPem: worker.publicKeyPem,
          pinnedRunnerImages: [PINNED_IMAGE],
          resourceCeilings: worker.resourceCeilings,
          signatureBase64: worker.signChallenge({ ...chSecret, transport: 'wireguard_mesh' }),
          metadata: { github_token: 'ghp_12345678901234567890123456' },
        }),
      (err: unknown) => err instanceof PairedNodeError && err.code === 'REMOTE_NODE_SECRET_FORBIDDEN',
    );

    const chValid = registry.createPairingChallenge({
      authenticatedOwnerId: 'operator-1',
      transport: 'direct_lan',
      displayNameHint: 'Spare Linux Build Box',
    });
    const paired = registry.completePairingChallenge({
      challengeId: chValid.challengeId,
      authenticatedOwnerId: 'operator-1',
      nodeId: 'linux-box-01',
      displayName: 'Spare Linux Build Box',
      platform: 'linux',
      endpoint,
      publicKeyPem: worker.publicKeyPem,
      pinnedRunnerImages: [PINNED_IMAGE],
      resourceCeilings: worker.resourceCeilings,
      signatureBase64: worker.signChallenge(chValid),
    });
    assert.equal(paired.status, 'paired');
    assert.equal(paired.credentialsMounted, false);
    assert.equal(paired.walletAccess, false);
    assert.equal(paired.heartbeatProvesConnectivityOnly, true);
    assert.equal(paired.keyFingerprintSha256.length, 64);

    // Replay of consumed challenge must fail
    assert.throws(
      () =>
        registry.completePairingChallenge({
          challengeId: chValid.challengeId,
          authenticatedOwnerId: 'operator-1',
          nodeId: 'linux-box-01',
          displayName: 'Spare Linux Build Box',
          platform: 'linux',
          endpoint,
          publicKeyPem: worker.publicKeyPem,
          pinnedRunnerImages: [PINNED_IMAGE],
          resourceCeilings: worker.resourceCeilings,
          signatureBase64: worker.signChallenge(chValid),
        }),
      (err: unknown) => err instanceof PairedNodeError && err.code === 'PAIRING_CHALLENGE_CONSUMED',
    );
    console.log('  PASS 1 [CI-FIXTURE] Guided Ed25519 pairing, unpinned image refusal & remote secret refusal');

    // ── CASE 2: local_only refusal & unreviewed/secret-bearing diff refusal (0 bytes sent) ──
    assert.throws(
      () =>
        registry.approveProjectOffloadPolicy({
          projectId: 'proj-local-only',
          workspaceDir: wsDir,
          localOnly: true,
          nodeId: paired.nodeId,
          runnerImage: PINNED_IMAGE,
          authenticatedOwnerId: 'operator-1',
        }),
      (err: unknown) => err instanceof PairedNodeError && err.code === 'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED' && err.details?.outboundBytes === 0,
    );

    const policy = registry.approveProjectOffloadPolicy({
      projectId: 'proj-offload-ok',
      workspaceDir: wsDir,
      localOnly: false,
      nodeId: paired.nodeId,
      runnerImage: PINNED_IMAGE,
      authenticatedOwnerId: 'operator-1',
    });
    assert.equal(policy.remoteOffloadApproved, true);

    assert.throws(
      () =>
        registry.prepareAndDispatchOffload({
          projectId: 'proj-offload-ok',
          workspaceDir: wsDir,
          localOnly: true,
          operationId: 'op-local-1',
          workUnitId: 'wu-local-1',
          assignmentRevision: 1,
          leaseToken: 'lease-1',
          nodeId: paired.nodeId,
          runnerImage: PINNED_IMAGE,
          snapshotId: 'snap-1',
          repoSha: headSha,
          sourceFingerprint: 'fp-1',
          snapshotBytes: 1024,
        }),
      (err: unknown) => err instanceof PairedNodeError && err.code === 'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED' && err.details?.outboundBytes === 0,
    );

    // Unreviewed diff digest mismatch fails closed before transfer
    const cleanDiff = 'export const add = (a, b) => Number(a) + Number(b);\n';
    assert.throws(
      () =>
        registry.prepareAndDispatchOffload({
          projectId: 'proj-offload-ok',
          workspaceDir: wsDir,
          localOnly: false,
          operationId: 'op-diff-1',
          workUnitId: 'wu-diff-1',
          assignmentRevision: 1,
          leaseToken: 'lease-2',
          nodeId: paired.nodeId,
          runnerImage: PINNED_IMAGE,
          snapshotId: 'snap-1',
          repoSha: headSha,
          sourceFingerprint: 'fp-1',
          snapshotBytes: 1024,
          diffText: cleanDiff,
          diffPaths: ['src/calc.mjs'],
          reviewedDiffDigest: 'deadbeef',
        }),
      (err: unknown) => err instanceof PairedNodeError && err.code === 'UNREVIEWED_OR_SECRET_DIFF_BLOCKED' && err.details?.outboundBytes === 0,
    );

    // Secret-bearing diff fails closed even if reviewedDiffDigest matches!
    const secretDiff = 'const token = "ghp_123456789012345678901234567890";\n';
    assert.throws(
      () =>
        registry.prepareAndDispatchOffload({
          projectId: 'proj-offload-ok',
          workspaceDir: wsDir,
          localOnly: false,
          operationId: 'op-diff-2',
          workUnitId: 'wu-diff-2',
          assignmentRevision: 1,
          leaseToken: 'lease-3',
          nodeId: paired.nodeId,
          runnerImage: PINNED_IMAGE,
          snapshotId: 'snap-1',
          repoSha: headSha,
          sourceFingerprint: 'fp-1',
          snapshotBytes: 1024,
          diffText: secretDiff,
          diffPaths: ['src/calc.mjs'],
          reviewedDiffDigest: sha256Hex(secretDiff),
        }),
      (err: unknown) => err instanceof PairedNodeError && err.code === 'UNREVIEWED_OR_SECRET_DIFF_BLOCKED' && err.details?.outboundBytes === 0,
    );
    console.log('  PASS 2 [CI-FIXTURE] local_only refusal & unreviewed/secret-bearing diff refusal (0 outbound bytes)');

    // ── CASE 3: Real warm-box offload over signed loopback runner (cold -> warm + honest telemetry) ──
    const runner = new PairedLinuxNodeSnapshotRunner(paired.nodeId, endpoint);
    const attempt1 = registry.prepareAndDispatchOffload({
      projectId: 'proj-offload-ok',
      workspaceDir: wsDir,
      localOnly: false,
      operationId: 'op-real-1',
      workUnitId: 'wu-calc-1',
      assignmentRevision: 1,
      leaseToken: 'lease-real-1',
      nodeId: paired.nodeId,
      runnerImage: PINNED_IMAGE,
      snapshotId: 'snap-real-1',
      repoSha: headSha,
      sourceFingerprint: 'fp-real-1',
      snapshotBytes: 2048,
      diffText: cleanDiff,
      diffPaths: ['src/calc.mjs'],
      reviewedDiffDigest: sha256Hex(cleanDiff),
    });

    // Cold run with NO local baseline -> freshness MUST be 'unavailable' (never fabricated!)
    const subCold = await runner.executeOffload({
      attemptId: attempt1.attemptId,
      operationId: attempt1.operationId,
      assignmentRevision: attempt1.assignmentRevision,
      leaseToken: attempt1.leaseToken,
      nodeEpoch: attempt1.nodeEpoch,
      sourceWorkspaceDir: wsDir,
      runnerImage: PINNED_IMAGE,
      reviewedDiffDigest: attempt1.reviewedDiffDigest,
      diffPatches: [{ relPath: 'src/calc.mjs', content: cleanDiff }],
      verifierId: 'node-calc-test',
      command: 'node',
      args: ['tests/calc.test.mjs'],
    });
    const completedCold = registry.submitSignedOffloadResult(subCold);
    assert.equal(completedCold.status, 'completed');
    assert.equal(completedCold.verdict?.passed, true);
    assert.equal(completedCold.telemetry?.cacheHit, false);
    assert.equal(completedCold.telemetry?.freshness, 'unavailable');
    assert.equal(completedCold.telemetry?.laptopCpuSavedPct, null);

    // Warm run WITH measured local baseline -> cacheHit=true, freshness='reported'
    const attempt2 = registry.prepareAndDispatchOffload({
      projectId: 'proj-offload-ok',
      workspaceDir: wsDir,
      localOnly: false,
      operationId: 'op-real-2',
      workUnitId: 'wu-calc-2',
      assignmentRevision: 1,
      leaseToken: 'lease-real-2',
      nodeId: paired.nodeId,
      runnerImage: PINNED_IMAGE,
      snapshotId: 'snap-real-1',
      repoSha: headSha,
      sourceFingerprint: 'fp-real-1',
      snapshotBytes: 2048,
      diffText: cleanDiff,
      diffPaths: ['src/calc.mjs'],
      reviewedDiffDigest: sha256Hex(cleanDiff),
    });
    const subWarm = await runner.executeOffload({
      attemptId: attempt2.attemptId,
      operationId: attempt2.operationId,
      assignmentRevision: attempt2.assignmentRevision,
      leaseToken: attempt2.leaseToken,
      nodeEpoch: attempt2.nodeEpoch,
      sourceWorkspaceDir: wsDir,
      runnerImage: PINNED_IMAGE,
      reviewedDiffDigest: attempt2.reviewedDiffDigest,
      diffPatches: [{ relPath: 'src/calc.mjs', content: cleanDiff }],
      verifierId: 'node-calc-test',
      command: 'node',
      args: ['tests/calc.test.mjs'],
      localBaselineWallMs: 850,
      localBaselineCpuPct: 78,
      observedLaptopCpuPct: 8,
      localBaselineRamMb: 2400,
      observedLaptopRamMb: 320,
    });
    const completedWarm = registry.submitSignedOffloadResult(subWarm);
    assert.equal(completedWarm.status, 'completed');
    assert.equal(completedWarm.telemetry?.cacheHit, true);
    assert.equal(completedWarm.telemetry?.freshness, 'reported');
    assert.equal(completedWarm.telemetry?.laptopCpuSavedPct, 70);
    assert.equal(completedWarm.telemetry?.laptopRamSavedMb, 2080);

    const bridgeSummary = buildPairedNodeBridgeResultSummary({
      nodeId: paired.nodeId,
      attemptId: completedWarm.attemptId,
      verifierPassed: true,
      cacheHit: true,
      totalWallMs: completedWarm.telemetry!.totalWallMs,
      snapshotTransferMs: completedWarm.telemetry!.snapshotTransferMs,
      executionMs: completedWarm.telemetry!.executionMs,
      teardownMs: completedWarm.telemetry!.teardownMs,
      summary: completedWarm.verdict!.summary,
    });
    assert.ok(bridgeSummary.includes('cache=warm') && bridgeSummary.includes('verdict=PASS'));
    console.log(
      `  PASS 3 [NATIVE-CANDIDATE] Cold (${completedCold.telemetry!.totalWallMs}ms, baseline unavailable) -> Warm (${completedWarm.telemetry!.totalWallMs}ms, cpuSaved=${completedWarm.telemetry!.laptopCpuSavedPct}%, ramSaved=${completedWarm.telemetry!.laptopRamSavedMb}MB) signed offload PASS`,
    );

    // ── CASE 4: Mid-job disconnect -> revocation -> reassignment -> reconnect late result 409 WORK_UNIT_FENCED + orphan cleanup ──
    const threads = new ThreadWorkbenchManager({ stateFile: join(privateStateDir, 'threads.json') });
    const projectStore = new DesktopProjectStore({ stateFile: join(privateStateDir, 'projects.json') });
    const proj = projectStore.createProject(
      {
        workspaceDir: wsDir,
        name: 'Offload Fencing Verification',
        goal: 'Verify mid-job node revocation fences late payloads and cleans orphaned forks',
        ownerId: 'operator-1',
        bossAgentId: 'backend',
        selectedRosterIds: ['backend', 'frontend', 'security'],
      },
      threads,
    );
    const dispatchedOutbox = projectStore.dispatchWorkUnit(wsDir, proj.project.project_id, threads, {
      actorId: 'operator-1',
      idempotencyKey: 'p51-fence-1',
      node: {
        work_unit_id: 'wu-fence-test',
        title: 'Run heavy test suite on paired node',
        description: 'Verify fencing across mid-job disconnect, revocation, and reassignment',
        deliverable_kind: 'code_repo',
        assignee_agent_id: 'backend',
        reviewer_agent_id: 'security',
        depends_on: [],
        target_paths: ['src/calc.mjs'],
        acceptance_checks: ['node-calc-test'],
        billing_mode: 'included_plan',
        local_only: false,
        estimated_cost_usd: 0,
      },
      repoSha: headSha,
    });
    const opId = dispatchedOutbox.outbox.operation_id;
    const oldRev = dispatchedOutbox.outbox.assignment_revision;
    const oldLease = dispatchedOutbox.outbox.lease_token;

    registry.approveProjectOffloadPolicy({
      projectId: proj.project.project_id,
      workspaceDir: wsDir,
      localOnly: false,
      nodeId: paired.nodeId,
      runnerImage: PINNED_IMAGE,
      authenticatedOwnerId: 'operator-1',
    });

    const attemptMidJob = registry.prepareAndDispatchOffload({
      projectId: proj.project.project_id,
      workspaceDir: wsDir,
      localOnly: false,
      operationId: opId,
      workUnitId: 'wu-fence-test',
      assignmentRevision: oldRev,
      leaseToken: oldLease,
      nodeId: paired.nodeId,
      runnerImage: PINNED_IMAGE,
      snapshotId: 'snap-fence-1',
      repoSha: headSha,
      sourceFingerprint: 'fp-fence-1',
      snapshotBytes: 2048,
    });

    // Launch real offload on worker, disconnect mid-job so fork stays orphaned, revoke node, reassign unit!
    const inFlightPromise = runner.executeOffload({
      attemptId: attemptMidJob.attemptId,
      operationId: opId,
      assignmentRevision: oldRev,
      leaseToken: oldLease,
      nodeEpoch: attemptMidJob.nodeEpoch,
      sourceWorkspaceDir: wsDir,
      runnerImage: PINNED_IMAGE,
      reviewedDiffDigest: null,
      verifierId: 'node-calc-test',
      command: 'node',
      args: ['tests/calc.test.mjs'],
      simulateDelayMs: 400,
    });

    await new Promise((r) => setTimeout(r, 120));
    worker.setDisconnected(true);
    const orphanForkPath = worker.getActiveForkPath(attemptMidJob.attemptId);
    assert.ok(orphanForkPath && existsSync(orphanForkPath), 'Active remote fork must exist during mid-job disconnect');

    // Operator revokes the disconnected node and reassigns outbox unit to local Desktop
    const revoked = registry.revokeNode({
      nodeId: paired.nodeId,
      authenticatedRevokerId: 'operator-1',
      reason: 'disconnected_mid_job',
    });
    assert.equal(revoked.node.status, 'revoked');
    assert.ok(revoked.fencedAttemptIds.includes(attemptMidJob.attemptId));

    const reassignedOutbox = projectStore.controlOutboxUnit(wsDir, proj.project.project_id, {
      operationId: opId,
      action: 'reassign',
      expectedAssignmentRevision: oldRev,
      threadManager: threads,
      nextAssigneeAgentId: 'frontend',
      reason: 'Paired node disconnected & revoked; reassigned to local Desktop',
    });
    assert.ok(reassignedOutbox.assignment_revision > oldRev);
    assert.notEqual(reassignedOutbox.lease_token, oldLease);

    const reassignedAttempt = registry.reassignAttempt({
      previousAttemptId: attemptMidJob.attemptId,
      newAssignmentRevision: reassignedOutbox.assignment_revision,
      newLeaseToken: reassignedOutbox.lease_token,
      target: 'local_desktop',
    });
    assert.equal(reassignedAttempt.executionTarget, 'local_desktop');

    // Original node finishes and reconnects with late signed completion payload
    const lateSignedSubmission = await inFlightPromise;
    worker.setDisconnected(false);

    // 1) Registry MUST reject late result with 409 WORK_UNIT_FENCED
    assert.throws(
      () => registry.submitSignedOffloadResult(lateSignedSubmission),
      (err: unknown) => err instanceof PairedNodeError && err.code === 'WORK_UNIT_FENCED' && err.status === 409 && err.details?.cleanupRequired === true,
    );
    // 2) DesktopProjectStore MUST ALSO reject stale revision/lease with 409 WORK_UNIT_FENCED
    assert.throws(
      () =>
        projectStore.reportOutboxResult(wsDir, proj.project.project_id, threads, {
          operationId: opId,
          expectedAssignmentRevision: oldRev,
          leaseToken: oldLease,
          resultId: `late-${attemptMidJob.attemptId}`,
          actorAgentId: 'backend',
          status: 'completed',
          summary: lateSignedSubmission.verdict.summary,
          outputDigest: sha256Hex('late'),
        }),
      (err: any) => err?.code === 'WORK_UNIT_FENCED' && err?.status === 409,
    );

    // 3) Trigger mandatory orphan workspace cleanup on reconnected node and verify physical deletion on disk
    const cleaned = await runner.cleanupOrphanAttempt(attemptMidJob.attemptId);
    assert.equal(cleaned.cleaned, true);
    assert.equal(existsSync(orphanForkPath), false, 'Orphaned remote node workspace must be deleted on disk');
    const markedCleaned = registry.markOrphanWorkspaceCleaned(attemptMidJob.attemptId);
    assert.equal(markedCleaned.orphanedWorkspaceCleaned, true);
    console.log('  PASS 4 [NATIVE-CANDIDATE] Mid-job disconnect -> revoke -> reassign -> reconnect late result 409 WORK_UNIT_FENCED + orphan fork deleted on disk');

    // ── CASE 5: Restart durability of persisted registry & fenced history ──
    const reloadedRegistry = new PairedExecutionNodeRegistry({ stateFile, workspaceDir: wsDir });
    const reloadedNode = reloadedRegistry.getNode(paired.nodeId);
    assert.equal(reloadedNode?.status, 'revoked');
    assert.equal(reloadedRegistry.getAttempt(attemptMidJob.attemptId)?.orphanedWorkspaceCleaned, true);
    assert.equal(reloadedRegistry.getAttempt(reassignedAttempt.attemptId)?.executionTarget, 'local_desktop');
    console.log('  PASS 5 [CI-FIXTURE] Out-of-checkout registry persistence & fencing history survived restart');

    console.log('\nALL 5/5 PHASE 51 (SPRINT 51.0.1) PAIRED NODE & WARM RUNNER CHECKS PASSED.');
  } finally {
    await worker.stop();
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
