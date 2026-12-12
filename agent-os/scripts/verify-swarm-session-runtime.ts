// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * AO-30B Verification Gate — Live `SwarmSessionRuntime`
 * (Parallel waves, delegation attenuation, checkpoint pause/resume, wave fork, < 50 ms KillSwitch halt & signed bundle verification).
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  KillSwitchController,
  SWARM_BUDGET_OVERFLOW_CODE,
  SWARM_DAG_CYCLE_DETECTED_CODE,
  SWARM_DELEGATION_ATTENUATION_VIOLATION_CODE,
  SwarmSessionRuntime,
  verifySwarmRunBundle,
  type SwarmDagNodeSpec,
} from '@agent-os-protocol/protocol-core';

async function main() {
  console.log('\n=== AO-30B: Live SwarmSessionRuntime & Mission Control Engine Gate ===');

  const signer = generateKeyPairSync('ed25519');
  const pubPem = signer.publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const nodes: SwarmDagNodeSpec[] = [
    {
      nodeId: 'plan',
      agentSlug: 'planning',
      taskPrompt: 'Draft technical architecture',
      dependsOn: [],
      allowedActions: ['repo.read'],
      maxSpendUsd: 0.5,
    },
    {
      nodeId: 'impl-api',
      agentSlug: 'backend',
      taskPrompt: 'Implement API endpoints',
      dependsOn: ['plan'],
      allowedActions: ['repo.read', 'repo.write'],
      maxSpendUsd: 1.5,
    },
    {
      nodeId: 'impl-ui',
      agentSlug: 'frontend',
      taskPrompt: 'Implement Panel cockpit UI',
      dependsOn: ['plan'],
      allowedActions: ['repo.read', 'repo.write'],
      maxSpendUsd: 1.5,
    },
    {
      nodeId: 'audit',
      agentSlug: 'security',
      taskPrompt: 'Run fail-closed security audit',
      dependsOn: ['impl-api', 'impl-ui'],
      allowedActions: ['repo.read', 'audit.verify'],
      maxSpendUsd: 1.0,
    },
  ];

  // 1. Rejects DAG cycles, budget overflows, and delegation scope widening fail-closed
  assert.throws(
    () =>
      new SwarmSessionRuntime({
        sessionId: 'bad-cycle',
        goal: 'cycle',
        rootHumanDid: 'did:ccd:mainnet:owner',
        rootAllowedActions: ['repo.read'],
        totalBudgetUsd: 5,
        nodes: [
          { nodeId: 'a', agentSlug: 'backend', taskPrompt: 'a', dependsOn: ['b'], allowedActions: ['repo.read'], maxSpendUsd: 1 },
          { nodeId: 'b', agentSlug: 'frontend', taskPrompt: 'b', dependsOn: ['a'], allowedActions: ['repo.read'], maxSpendUsd: 1 },
        ],
      }),
    (err: { code?: string }) => err.code === SWARM_DAG_CYCLE_DETECTED_CODE,
  );

  assert.throws(
    () =>
      new SwarmSessionRuntime({
        sessionId: 'bad-budget',
        goal: 'budget',
        rootHumanDid: 'did:ccd:mainnet:owner',
        rootAllowedActions: ['repo.read', 'repo.write', 'audit.verify'],
        totalBudgetUsd: 2.0,
        nodes,
      }),
    (err: { code?: string }) => err.code === SWARM_BUDGET_OVERFLOW_CODE,
  );

  assert.throws(
    () =>
      new SwarmSessionRuntime({
        sessionId: 'bad-scope',
        goal: 'scope',
        rootHumanDid: 'did:ccd:mainnet:owner',
        rootAllowedActions: ['repo.read'],
        totalBudgetUsd: 10,
        nodes,
      }),
    (err: { code?: string }) => err.code === SWARM_DELEGATION_ATTENUATION_VIOLATION_CODE,
  );

  // 2. Pause after Wave 0, serialize checkpoint, resume to completion
  const events: string[] = [];
  const rt = new SwarmSessionRuntime({
    sessionId: 'swarm-phase30-live',
    goal: 'Ship Phase 30 feature end to end',
    rootHumanDid: 'did:ccd:mainnet:owner-01',
    rootAllowedActions: ['repo.read', 'repo.write', 'audit.verify'],
    totalBudgetUsd: 5.0,
    nodes,
    signer: { id: 'operator-ed25519', privateKey: signer.privateKey, publicKey: signer.publicKey },
  });
  rt.onEvent((ev) => events.push(`${ev.type}:${ev.nodeId ?? ev.waveIndex ?? ''}`));
  assert.deepEqual(rt.getWaves(), [['plan'], ['impl-api', 'impl-ui'], ['audit']]);

  const executor = async ({ node }: { node: SwarmDagNodeSpec }) => ({
    summary: `Completed ${node.nodeId}`,
    actualSpendUsd: 0.25,
    toolCalls: [`tool.${node.nodeId}`],
    fileDiffDigests: [`diff.${node.nodeId}`],
    passed: true,
  });

  const pausedCp = await rt.run(executor, { stopAfterWave: 0 });
  assert.equal(pausedCp.status, 'paused');
  assert.equal(pausedCp.nextWaveIndex, 1);
  assert.equal(pausedCp.records.length, 1);

  const resumed = SwarmSessionRuntime.fromCheckpoint(JSON.parse(JSON.stringify(pausedCp)), {
    signer: { id: 'operator-ed25519', privateKey: signer.privateKey, publicKey: signer.publicKey },
  });
  const finalCp = await resumed.run(executor);
  assert.equal(finalCp.status, 'completed');
  assert.equal(finalCp.records.length, 4);
  assert.equal(finalCp.spentUsd, 1.0);
  assert.ok(finalCp.records.every((r) => Boolean(r.attestation)));

  // 3. Export & verify signed SwarmRunBundle + reject tampered bundle
  const bundle = resumed.exportRunBundle();
  const verOk = verifySwarmRunBundle(bundle, { trustedPublicKeyPems: [pubPem] });
  assert.equal(verOk.valid, true);
  const tampered = structuredClone(bundle);
  tampered.records[1].output!.actualSpendUsd = 999;
  const verBad = verifySwarmRunBundle(tampered, { trustedPublicKeyPems: [pubPem] });
  assert.equal(verBad.valid, false);

  // 4. Time-travel fork from Wave 1 preserves Wave 0 & re-runs Waves 1..2
  const forked = resumed.forkFromWave(1, 'swarm-phase30-fork-1', {
    signer: { id: 'operator-ed25519', privateKey: signer.privateKey, publicKey: signer.publicKey },
  });
  const forkDone = await forked.run(executor);
  assert.equal(forkDone.status, 'completed');
  assert.equal(forkDone.records.length, 4);

  // 5. Sub-50 ms KillSwitchController fail-closed halt
  const ks = new KillSwitchController();
  const haltedRt = new SwarmSessionRuntime({
    sessionId: 'swarm-kill-test',
    goal: 'Halt immediately on kill switch',
    rootHumanDid: 'did:ccd:mainnet:owner-01',
    rootAllowedActions: ['repo.read', 'repo.write', 'audit.verify'],
    totalBudgetUsd: 5.0,
    nodes,
    killSwitch: ks,
  });
  const t0 = performance.now();
  haltedRt.halt('Runaway spend detected', 'ops-console');
  const haltRes = await haltedRt.run(executor);
  const elapsedMs = performance.now() - t0;
  assert.equal(haltRes.status, 'halted');
  assert.equal(haltRes.records.length, 0);
  assert.ok(elapsedMs < 50, `Kill-switch halt took ${elapsedMs.toFixed(2)}ms >= 50ms`);

  console.log(
    `  [PASS] Parallel DAG waves, checkpoint resume, wave fork, signed SwarmRunBundle & ${elapsedMs.toFixed(2)}ms KillSwitch halt verified`,
  );
}

main().catch((err) => {
  console.error('[verify-swarm-session-runtime] FAILED:', err);
  process.exit(1);
});
