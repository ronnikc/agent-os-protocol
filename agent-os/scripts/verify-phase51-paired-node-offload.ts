#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 51 (Sprint 51.0.1 / P10 & P11) — Paired Execution Node, Warm Test Box,
 * Secret/local_only Refusals, Turnaround Telemetry & 409 WORK_UNIT_FENCED Recovery Gate.
 */

import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import type { PanelRouteContext } from './panel-routes/types.js';
import { handleDesktopMachinesEnvironmentsRoutes } from './panel-routes/machines-environments-routes.js';
import { generateKeyPairSync } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DesktopProjectStore,
  PairedExecutionNodeRegistry,
  PairedNodeError,
  ThreadWorkbenchManager,
  pairedNodeSha256Hex as hash,
  validateNodeTransportEndpoint, assertPinnedRunnerImage,
  sha256Hex,
} from '@agent-os-protocol/protocol-core';
import {
  prepareReviewedNodeInput, describeNodeInput, operatorSigningKey, measurePairedBaseline,
  PairedLinuxNodeSnapshotRunner,
  PairedLinuxNodeWorkerServer,
} from '@agent-os/local-sandbox';
import { WorkstationBridgeExecutor, buildPairedNodeBridgeResultSummary } from '../../packages/relay/src/workstation-bridge-executor.js';

// Import the actual setup-node executable and its dynamic libraries without a registry
// pull, arbitrary Dockerfile or mutable tag. Docker and the real container are mandatory on Ubuntu CI.
function localImage(root: string) {
  const binary = process.execPath;
  const libs = execFileSync('ldd', [binary], { encoding: 'utf8' })
    .split('\n').map(line => line.match(/(?:=>\s+|^\s*)(\/\S+)/)?.[1]).filter((x): x is string => !!x);
  assert.ok(libs.length && libs.some(x => x.includes('ld-linux')));
  const stage = join(root, 'image');
  for (const source of [binary, ...libs]) {
    const path = join(stage, source === binary ? 'usr/bin/node' : source);
    mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
    execFileSync('cp', ['-L', source, path]);
  }
  const tar = join(root, 'node.tar');
  execFileSync('tar', ['cf', tar, '-C', stage, '.']);
  const id = execFileSync('/usr/bin/docker', ['import', '--change', 'ENV PATH=/usr/bin:/bin', tar], { encoding: 'utf8' }).trim();
  assert.match(id, /^sha256:[a-f0-9]{64}$/);
  return 'local/agent-os-runner@' + id;
}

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
  mkdirSync(privateStateDir, { recursive: true, mode: 0o700 });
  mkdirSync(nodePoolDir, { recursive: true, mode: 0o700 });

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
      'assert.equal(add(2, 3), 6);', // passes only with the reviewed overlay
      'import { readFileSync, writeFileSync } from "node:fs";',
      'assert.equal(process.getuid(), 65534);',
      'assert.throws(() => writeFileSync("/workspace/unexpected", "no"));',
      'assert.equal(readFileSync("/proc/net/dev","utf8").trim().split("\\n").length,3);',
      'assert.equal(process.env.GH_TOKEN ?? "", "");',
      'assert.equal(process.env.OPENAI_API_KEY ?? "", "");',
      'assert.equal(process.env.AGENT_OS_REMOTE_NODE_ISOLATED, "1");',
      'console.log("calc-ok");',
      'await new Promise(ok => setTimeout(ok, 350));',
    ].join('\n') + '\n',
    'utf8',
  );
  git(wsDir, ['add', '.']);
  git(wsDir, ['commit', '-m', 'feat: initial calc']);
  const headSha = git(wsDir, ['rev-parse', 'HEAD']);

  const linux = process.platform === 'linux' && (process.env.GITHUB_ACTIONS === 'true' || existsSync('/usr/bin/docker'));
  const PINNED_IMAGE = linux ? localImage(root) : 'local/agent-os-runner@sha256:' + '1'.repeat(64);
  const keys = operatorSigningKey(join(privateStateDir, 'paired-execution', hash(JSON.stringify([realpathSync(wsDir), 'operator-1']))), wsDir);
  const worker = new PairedLinuxNodeWorkerServer({
    operatorPublicKeyPem: keys.publicKeyPem,
    nodeId: 'linux-box-01',
    displayName: 'Spare Linux Build Box',
    poolDir: nodePoolDir,
    pinnedRunnerImages: [PINNED_IMAGE],
    transport: 'direct_lan',
  });

  try {
    const { endpoint } = await worker.start('127.0.0.1', 0);
    const stateFile = join(privateStateDir, 'paired-nodes.json');

    const refused = (code: string) => (err: unknown) => err instanceof PairedNodeError && err.code === code;
    assert.throws(() => new PairedExecutionNodeRegistry({ stateFile: join(wsDir, 'nodes.json'), workspaceDir: wsDir }),
      refused('STATE_DIR_INSIDE_WORKSPACE'));
    const registry = new PairedExecutionNodeRegistry({ stateFile, workspaceDir: wsDir });
    for (const route of ['/offload/run', '/snapshot/build', '/cleanup-orphan', '/health']) {
      const res = await fetch(endpoint + route, { method: 'POST', body: '{}' });
      assert.equal(res.status, 403);
      assert.equal(res.headers.get('connection'), 'close');
    }
    assert.throws(() => validateNodeTransportEndpoint('wireguard_mesh', 'https://fcloud.example'), refused('INVALID_TRANSPORT_ENDPOINT'));
    assert.throws(() => validateNodeTransportEndpoint('direct_lan', 'http://192.168.0.8'), refused('INVALID_TRANSPORT_ENDPOINT'));
    assert.throws(() => assertPinnedRunnerImage('aos:latest'), refused('UNPINNED_RUNNER_IMAGE'));
    const owner = 'operator-1';
    const ch = registry.createPairingChallenge({ authenticatedOwnerId: owner, transport: 'direct_lan', ttlMs: 100_000 });
    assert.equal(Date.parse(ch.expiresAt) - Date.parse(ch.createdAt), 60_000);
    const proof = { challengeId: ch.challengeId, authenticatedOwnerId: owner, nodeId: worker.nodeId, endpoint,
      displayName: worker.displayName, publicKeyPem: worker.publicKeyPem, platform: 'linux' as const,
      pinnedRunnerImages: worker.pinnedRunnerImages, resourceCeilings: worker.resourceCeilings, signatureBase64: worker.signChallenge(ch) };
    assert.throws(() => registry.completePairingChallenge({ ...proof, resourceCeilings: { ...proof.resourceCeilings, maxCpuCores: 7 } }),
      refused('PAIRING_SIGNATURE_INVALID'));
    assert.throws(() => registry.completePairingChallenge({ ...proof, authenticatedOwnerId: 'other' }), refused('PAIRING_SIGNATURE_INVALID'));
    assert.throws(() => registry.completePairingChallenge({ ...proof, metadata: { apiKey: 'blocked' } }), refused('REMOTE_NODE_SECRET_FORBIDDEN'));
    const paired = registry.completePairingChallenge(proof);
    assert.equal(paired.credentialsMounted, false);
    assert.equal(paired.walletAccess, false);
    assert.equal(paired.keyFingerprintSha256.length, 64);
    assert.equal(paired.heartbeatFreshness, 'unavailable');
    assert.throws(() => registry.completePairingChallenge(proof), refused('PAIRING_CHALLENGE_CONSUMED'));
    const fake = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    await assert.rejects(new PairedLinuxNodeSnapshotRunner(paired, fake).heartbeat());
    const runner = new PairedLinuxNodeSnapshotRunner(paired, keys.privateKeyPem);
    await runner.heartbeat();
    registry.recordHeartbeat(paired.nodeId);
    console.log('  PASS 1 Pairing, origin restrictions and mutual Ed25519 authentication');

    const project = { projectId: 'proj-approved', workspaceDir: wsDir, localOnly: false, nodeId: paired.nodeId, runnerImage: PINNED_IMAGE };
    const policy = { ...project, authenticatedOwnerId: owner };
    assert.throws(() => registry.approveProjectOffloadPolicy({ ...policy, localOnly: true }), refused('LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED'));
    const entry = 'tests/calc.test.mjs';
    const selected = ['src/calc.mjs', entry];
    const prepare = () => prepareReviewedNodeInput(wsDir, headSha, PINNED_IMAGE, entry, selected);
    writeFileSync(join(wsDir, 'src/calc.mjs'), 'const apiKey = "blockedvalue";');
    assert.throws(prepare, refused('UNREVIEWED_OR_SECRET_DIFF_BLOCKED'));
    writeFileSync(join(wsDir, 'src/calc.mjs'), 'export const add = (a, b) => a + b + 1;\n');
    const input = prepare();
    const review = describeNodeInput(input);
    const dispatch = { ...project, ...review, operationId: 'op-first', assignmentRevision: 1, workUnitId: 'unit', leaseToken: 'lease-A' };
    assert.throws(() => registry.prepareAndDispatchOffload(dispatch), refused('REMOTE_OFFLOAD_POLICY_REQUIRED'));
    registry.approveProjectOffloadPolicy(policy);
    assert.throws(() => registry.prepareAndDispatchOffload({ ...dispatch, localOnly: true }), refused('LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED'));
    assert.throws(() => registry.prepareAndDispatchOffload({ ...dispatch, extraEnv: { GITHUB_TOKEN: 'blocked' } }), refused('REMOTE_NODE_SECRET_FORBIDDEN'));
    assert.throws(() => registry.prepareAndDispatchOffload({ ...dispatch, reviewedDiffDigest: '0'.repeat(64) }), refused('UNREVIEWED_OR_SECRET_DIFF_BLOCKED'));
    assert.throws(() => registry.prepareAndDispatchOffload({ ...dispatch, requestedRamMb: 8192 }), refused('RESOURCE_CEILING_EXCEEDED'));
    const first = registry.prepareAndDispatchOffload(dispatch);
    const changed = structuredClone(input);
    changed.patches[0]!.content = 'changed';
    await assert.rejects(runner.executeOffload(first, changed, 'unused', () => {}, () => {}, AbortSignal.timeout(5000)),
      refused('UNREVIEWED_OR_SECRET_DIFF_BLOCKED'));
    console.log('  PASS 2 Local-only, secret, unreviewed input, stale review, policy and budget blocks');
    const ticket = await runner.heartbeat();
    const run = (a: typeof first, token: string, line: (s: string) => void = () => {}) =>
      runner.executeOffload(a, input, token, () => {}, line, AbortSignal.timeout(30_000));
    if (linux) {
      const lines: string[] = [];
      const cold = await run(first, ticket, line => lines.push(line));
      assert.ok(lines.includes('calc-ok'));
      const completed = registry.submitSignedOffloadResult(cold.submission, cold);
      assert.equal(completed.status, 'completed');
      assert.equal(completed.telemetry?.cacheHit, false);
      assert.equal(completed.telemetry?.freshness, 'unavailable');
      assert.equal(completed.telemetry?.laptopCpuSavedPct, null);
      assert.throws(() => registry.submitSignedOffloadResult(cold.submission), refused('WORK_UNIT_FENCED'));
      const baseline = await measurePairedBaseline(input, paired.resourceCeilings, AbortSignal.timeout(30_000));
      const second = registry.prepareAndDispatchOffload({ ...dispatch, operationId: 'op-next', leaseToken: 'lease-B' });
      await assert.rejects(run(second, ticket)); // consumed ticket
      const warm = await run(second, await runner.heartbeat());
      const final = registry.submitSignedOffloadResult(warm.submission, { ...warm, ...baseline });
      assert.equal(final.status, 'completed');
      assert.equal(final.telemetry?.cacheHit, true);
      assert.ok(warm.bytes < cold.bytes, 'Warm transfer must omit cached base files');
      for (const t of [completed.telemetry!, final.telemetry!]) {
        assert.equal(t.snapshotTransferMs + t.queueDelayMs + t.executionMs + t.teardownMs, t.totalWallMs);
      }
      assert.equal(final.verdict!.outputDigest, hash('calc-ok\n'));
      assert.equal(final.telemetry?.freshness, 'reported');
      const bridge = buildPairedNodeBridgeResultSummary({ ...final.telemetry!, nodeId: paired.nodeId,
        attemptId: second.attemptId, verifierPassed: final.verdict!.passed, summary: final.verdict!.summary });
      assert.match(bridge, /cache=warm/);
      assert.match(bridge, /verdict=PASS/);
      let shared = '';
      const relay = {
        listProposals: async () => ({ status: 200, data: { proposals: [{ proposal_id: 'p-one', target_node_id: 'workstation',
          target_owner_ref: 'owner', local_approved_by: 'owner', status: 'locally_approved', title: 'Verifier', description: '',
          verifier_verdict: { passed: true } }] } }),
        completeProposalLocally: async (_n: string, _id: string, outcome: { result?: string }) => {
          shared = outcome.result ?? '';
          return { status: 200, data: {} };
        },
      };
      await assert.rejects(WorkstationBridgeExecutor.deliverPairedResult(relay, 'workstation', 'p-one', 'other', () => final));
      assert.equal(shared, '');
      await WorkstationBridgeExecutor.deliverPairedResult(relay, 'workstation', 'p-one', 'owner', () => final);
      assert.ok(shared.includes('verdict=PASS') && shared.includes(final.reviewedDiffDigest!));
      assert.ok(!shared.includes(second.leaseToken) && !shared.includes('calc-ok') && !shared.includes('calc.mjs'));
      const cancelled = registry.prepareAndDispatchOffload({ ...dispatch, operationId: 'op-stop', leaseToken: 'lease-C' });
      const controller = new AbortController();
      let active = false;
      const stop = runner.executeOffload(cancelled, input, await runner.heartbeat(), () => {}, () => {
        active = true;
        controller.abort();
      }, controller.signal);
      await assert.rejects(stop);
      assert.ok(active);
      registry.fenceAttempt(cancelled.attemptId, 'operator_cancelled');
      assert.ok(await runner.confirmedCleanup(cancelled.attemptId, true));
      registry.markOrphanWorkspaceCleaned(cancelled.attemptId);
      console.log('  PASS 3 Real offline Linux container, reviewed bytes, cold + warm and local benchmark', final.telemetry);
    } else {
      await assert.rejects(run(first, ticket));
      assert.ok(worker.pool.listForks().some(f => f.state === 'cleaned'));
      registry.fenceAttempt(first.attemptId, 'no_linux_docker');
      console.log('  PASS 3 Missing Linux runtime refused without host fallback. Container acceptance runs on Ubuntu.');
    }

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
    const checkout = join(root, 'assigned');
    git(wsDir, ['worktree', 'add', '-b', 'paired-test', checkout, headSha]);
    writeFileSync(join(checkout, 'src/calc.mjs'), input.patches[0]!.content);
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
      worktree: { branch: 'paired-test', worktreePath: checkout, repoSha: headSha },
      repoSha: headSha,
    });
    const opId = dispatchedOutbox.outbox.operation_id;
    const oldRev = dispatchedOutbox.outbox.assignment_revision;
    const oldLease = dispatchedOutbox.outbox.lease_token;

    // Exercise the production route with a real project, assignment, isolated checkout and worker.
    // HTTP/browser authentication and real anonymous requests are covered separately in the CDP gate.
    async function request(action: string, body: Record<string, unknown>, expected: number) {
      let code = 0;
      let data: any;
      const ctx = {
        method: 'POST', path: '/api/workbench/machines-environments/' + action,
        req: { headers: {} }, res: new EventEmitter(), parseBody: async () => body,
        sendJson: (_: unknown, result: unknown, status = 200) => { data = result; code = status; },
      } as unknown as PanelRouteContext;
      assert.equal(await handleDesktopMachinesEnvironmentsRoutes(ctx, {
        stateDir: privateStateDir, getActiveWorkspaceDir: () => wsDir, projectStore,
        getOperatorIdentity: () => owner, operator: { isOperatorBrowserRequest: () => true },
      }), true);
      assert.equal(code, expected, action + ' ' + data?.code);
      assert.ok(!JSON.stringify(data).includes(oldLease));
      return data;
    }
    const challenge = (await request('pair-challenge', { transport: 'direct_lan' }, 201)).challenge;
    await request('pair-complete', { ...proof, challengeId: challenge.challengeId, signatureBase64: worker.signChallenge(challenge) }, 201);
    const choice = { operationId: opId, projectId: proj.project.project_id, nodeId: paired.nodeId,
      runnerImage: PINNED_IMAGE, entry, paths: selected, ownerId: 'ignored' };
    await request('offload-policy', { ...choice, operationId: 'foreign', localOnly: false }, 403);
    await request('offload-policy', choice, 200);
    const preview = await request('review', choice, 200);
    const approved = { ...choice, approval: preview.approval, reviewedDiffDigest: preview.reviewedDiffDigest };
    writeFileSync(join(checkout, 'src/calc.mjs'), 'different');
    await request('run', approved, 403);
    writeFileSync(join(checkout, 'src/calc.mjs'), input.patches[0]!.content);
    if (linux) {
      const result = await request('run', approved, 200);
      assert.equal(result.attempt.passed, true);
      assert.equal(result.attempt.leaseToken, undefined);
      assert.deepEqual(result.attempt.lines, ['calc-ok']);
    }


    registry.approveProjectOffloadPolicy({
      projectId: proj.project.project_id,
      workspaceDir: wsDir,
      localOnly: false,
      nodeId: paired.nodeId,
      runnerImage: PINNED_IMAGE,
      authenticatedOwnerId: 'operator-1',
    });

    const attemptMidJob = registry.prepareAndDispatchOffload({ ...dispatch, projectId: proj.project.project_id,
      operationId: opId, workUnitId: 'wu-fence-test', assignmentRevision: oldRev, leaseToken: oldLease });
    let resolveStarted!: () => void;
    const started = new Promise<void>(ok => { resolveStarted = ok; });
    const running = run(attemptMidJob, await runner.heartbeat(), () => resolveStarted());
    if (linux) {
      await Promise.race([started, running.then(() => { throw new Error('No log before completion'); })]);
      assert.ok(worker.pool.listForks().some(f => f.state === 'active' && existsSync(f.forkDir)));
    } else await assert.rejects(running);
    assert.throws(() => registry.reassignAttempt({ previousAttemptId: attemptMidJob.attemptId, target: 'local_desktop',
      newAssignmentRevision: oldRev + 1, newLeaseToken: oldLease }), refused('WORK_UNIT_FENCED'));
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
    if (linux) {
      const late = await running;
      assert.throws(() => registry.submitSignedOffloadResult(late.submission),
        (err: unknown) => err instanceof PairedNodeError && err.code === 'WORK_UNIT_FENCED' && err.status === 409);
    }
    assert.throws(() => projectStore.reportOutboxResult(wsDir, proj.project.project_id, threads, {
      operationId: opId, expectedAssignmentRevision: oldRev, leaseToken: oldLease,
      resultId: 'late-' + attemptMidJob.attemptId, actorAgentId: 'backend', status: 'completed',
      summary: 'late', outputDigest: sha256Hex('late'),
    }), (err: any) => err?.code === 'WORK_UNIT_FENCED' && err?.status === 409);
    assert.equal(await runner.confirmedCleanup(attemptMidJob.attemptId), true);
    assert.ok(worker.pool.listForks().every(f => f.state === 'cleaned' && !existsSync(f.forkDir)));
    registry.markOrphanWorkspaceCleaned(attemptMidJob.attemptId);
    console.log('  PASS 4 Fencing, lease rotation and confirmed orphan cleanup');
    const reloadedRegistry = new PairedExecutionNodeRegistry({ stateFile, workspaceDir: wsDir });
    const reloadedNode = reloadedRegistry.getNode(paired.nodeId);
    assert.equal(reloadedNode?.status, 'revoked');
    assert.equal(reloadedRegistry.getAttempt(attemptMidJob.attemptId)?.orphanedWorkspaceCleaned, true);
    assert.equal(reloadedRegistry.getAttempt(reassignedAttempt.attemptId)?.executionTarget, 'local_desktop');
    console.log('  PASS 5 [CI-FIXTURE] Out-of-checkout registry persistence & fencing history survived restart');

    console.log('\nALL 5/5 PHASE 51 (SPRINT 51.0.1) PAIRED NODE & WARM RUNNER CHECKS PASSED.');
  } finally {
    await worker.stop();
    if (linux) execFileSync('/usr/bin/docker', ['image', 'rm', PINNED_IMAGE.split('@')[1]!], { stdio: 'ignore' });
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
