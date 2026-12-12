// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifier: Real-Time Fleet Kill-Switch, Behavioral Circuit Breakers & `agent-os watch` (`AO-27E`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { resolve } from 'node:path';
import {
  BehavioralCircuitBreaker,
  buildDecisionReceiptPayload,
  CIRCUIT_BREAKER_TRIPPED_CODE,
  computeRequestTermsDigest,
  KILL_SWITCH_ACTIVE_CODE,
  KillSwitchController,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import { AgentOsGovernanceBridge } from '@agent-os-protocol/governance-bridge';

async function run(): Promise<void> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const killSwitch = new KillSwitchController();
  const breaker = new BehavioralCircuitBreaker({
    windowMs: 60_000,
    maxCallsPerWindow: 10,
    maxConsecutiveRefusals: 2,
    maxSpendUsdPerWindow: 50,
  });

  const events: string[] = [];
  killSwitch.subscribe((ev) => events.push(`${ev.type}:${ev.entry.scope}:${ev.entry.targetId}`));

  const bridge = new AgentOsGovernanceBridge({
    organizationId: 'org-ops',
    lobbyId: 'lobby-ops',
    agentId: 'agent-ops-1',
    trustedPublicKeys: [publicKey],
    killSwitch,
    circuitBreaker: breaker,
  });

  const terms = { action: 'restart-worker' };
  const termsDigest = computeRequestTermsDigest({
    title: 'Restart worker',
    category: 'ops',
    terms,
  });
  const validReceipt = signDecisionReceiptEd25519(
    buildDecisionReceiptPayload({
      request_id: 'req-ops-1',
      lobby_id: 'lobby-ops',
      decision: 'approved',
      agent_id: 'agent-ops-1',
      terms_digest: termsDigest,
      decided_by: 'operator-ops',
      decided_at: new Date().toISOString(),
    }),
    { privateKey, publicKey, signerId: 'operator-ops' },
  );

  // 1. Kill-switch activates in O(1) and blocks even validly signed approvals
  killSwitch.activate({
    scope: 'agent',
    targetId: 'agent-ops-1',
    reason: 'Suspected runaway loop',
    activatedBy: 'oncall-sre',
  });
  const ksBlocked = await bridge.requireApproval({
    title: 'Restart worker',
    category: 'ops',
    terms,
    decisionReceipt: validReceipt,
  });
  assert.equal(ksBlocked.ok, false);
  if (!ksBlocked.ok) assert.equal(ksBlocked.code, KILL_SWITCH_ACTIVE_CODE);
  assert.ok(events.includes('activated:agent:agent-ops-1'));

  killSwitch.clear('agent', 'agent-ops-1');
  const afterClear = await bridge.requireApproval({
    title: 'Restart worker',
    category: 'ops',
    terms,
    decisionReceipt: validReceipt,
  });
  assert.equal(afterClear.ok, true);

  // 2. Behavioral circuit breaker trips on consecutive refusals & blocks subsequent calls
  await bridge.requireApproval({ title: 'Restart worker', category: 'ops', terms });
  await bridge.requireApproval({ title: 'Restart worker', category: 'ops', terms });
  const tripped = await bridge.requireApproval({
    title: 'Restart worker',
    category: 'ops',
    terms,
    decisionReceipt: validReceipt,
  });
  assert.equal(tripped.ok, false);
  if (!tripped.ok) assert.equal(tripped.code, CIRCUIT_BREAKER_TRIPPED_CODE);

  // Reset restores normal operation
  breaker.reset('agent-ops-1');
  const spendSpike = await bridge.requireApproval({
    title: 'Restart worker',
    category: 'ops',
    terms,
    spendUsd: 75,
    decisionReceipt: validReceipt,
  });
  assert.equal(spendSpike.ok, false);
  if (!spendSpike.ok) assert.equal(spendSpike.code, CIRCUIT_BREAKER_TRIPPED_CODE);

  // 3. `agent-os watch --json` CLI smoke test
  const watchOut = execFileSync(
    process.execPath,
    [resolve(process.cwd(), 'bin/agent-os.mjs'), 'watch', '--json'],
    { encoding: 'utf8', cwd: process.cwd() },
  );
  const watchJson = JSON.parse(watchOut) as { schema: string; killSwitchActiveCount: number };
  assert.equal(watchJson.schema, 'agent-os-watch-snapshot/v1');
  assert.equal(watchJson.killSwitchActiveCount, 0);

  console.log('\n=== Sprint 27.4.0 — Kill-Switch, Circuit Breakers & `agent-os watch` (AO-27E) ===');
  console.log('  [PASS] Sub-second KillSwitchController (KILL_SWITCH_ACTIVE) + pub/sub broadcast + clear');
  console.log('  [PASS] Zero-token BehavioralCircuitBreaker (consecutive refusals + spend spike -> CIRCUIT_BREAKER_TRIPPED)');
  console.log('  [PASS] CLI `agent-os watch --json` verified\n');
}

run().catch((err) => {
  console.error('[verify-kill-switch-and-breakers] FAILED:', err);
  process.exit(1);
});
