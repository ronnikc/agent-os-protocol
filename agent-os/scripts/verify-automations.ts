#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 7.3.0 verification — Custom Cron/Event Automations & Signed Remote Chat Approvals.
 */

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  AutomationRuleEngine,
  handleInboundChatWebhook,
  InMemoryLobbyStore,
  matchesCronExpression,
  parseCheckpointChatCommand,
} from '@agent-os/lobby-server';
import { LoopRunStore } from '@agent-os/loop';
import { saveIntegrationSecret } from '../../packages/lobby-server/src/integrations/githubApp.js';
import { connectOwnerIntegration } from '../../packages/lobby-server/src/integrations/ownerConnectedApp.js';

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
  console.log('verify-automations — Phase 7 Sprint 7.3.0 cron/event automations & remote chat approval checks\n');

  await check('5-field UTC cron parser matches steps, ranges, lists, and wildcards accurately', () => {
    const mon930 = new Date('2026-12-07T09:30:00Z'); // Monday (dow=1)
    assert.equal(matchesCronExpression('30 9 * * 1-5', mon930), true);
    assert.equal(matchesCronExpression('*/15 9 * * 1,3,5', mon930), true);
    assert.equal(matchesCronExpression('0 9 * * 1-5', mon930), false);
    assert.equal(matchesCronExpression('30 9 * * 0,6', mon930), false);
  });

  await check('AutomationRuleEngine dispatches cron & event triggers, redacts secrets, and enforces cooldowns', () => {
    const engine = new AutomationRuleEngine();
    const cronRule = engine.addRule({
      name: 'Morning security sweep',
      trigger: { kind: 'cron', expression: '0 8 * * 1-5' },
      targetAgent: 'security',
      promptTemplate: 'Run dependency audit at {{timeUtc}}',
      cooldownMs: 3600_000,
    });
    const evRule = engine.addRule({
      name: 'Notify on paused loop',
      trigger: { kind: 'event', eventType: 'loop_paused' },
      targetAgent: 'planning',
      promptTemplate: 'Loop {{runId}} paused for {{action}} (token={{secret}})',
      cooldownMs: 60_000,
    });

    const t0 = new Date('2026-12-07T08:00:00Z');
    const c1 = engine.evaluateCronTick(t0);
    assert.equal(c1.length, 1);
    assert.equal(c1[0].status, 'dispatched');
    assert.equal(c1[0].ruleId, cronRule.id);

    // Within cooldown -> skipped_cooldown
    const c2 = engine.evaluateCronTick(t0);
    assert.equal(c2[0].status, 'skipped_cooldown');

    const secret = 'sk-proj-automationSecretLeak999999999999';
    const e1 = engine.handleEvent('loop_paused', { runId: 'run-42', action: 'commit', secret }, 5_000_000);
    assert.equal(e1.length, 1);
    assert.equal(e1[0].status, 'dispatched');
    assert.equal(e1[0].ruleId, evRule.id);
    assert.ok(e1[0].renderedPrompt.includes('Loop run-42 paused for commit'));
    assert.equal(e1[0].renderedPrompt.includes(secret), false, 'automation prompt must redact secrets');
  });

  await check('Signed Slack webhook `/approve` enforces approver allowlist (403 non-approver) and updates LoopRunStore', async () => {
    assert.deepEqual(parseCheckpointChatCommand('/approve run-99 commit'), {
      decision: 'approve',
      runId: 'run-99',
      action: 'commit',
    });

    const store = new InMemoryLobbyStore();
    const lobby = await store.createLobby({ name: 'Ops', org_id: 'org-1', visibility: 'private', status: 'active' });
    const signingSecret = 'slack-test-secret-0123456789';
    const slackInteg = await connectOwnerIntegration({
      lobbyId: lobby.lobby_id,
      identityRef: 'did:ccd:testnet:owner',
      provider: 'slack',
      secret: 'xoxb-test-token',
      externalId: 'C_OPS_01',
    }, store);
    await saveIntegrationSecret(slackInteg.id, 'signing_secret', signingSecret, store);

    const loopStore = new LoopRunStore(':memory:');
    try {
      loopStore.saveRun({
        runId: 'run-99',
        spec: { goal: 'Ship fix', exitCriteria: [{ type: 'tests' }], maxIterations: 3, approvalCheckpoints: ['commit'] },
        status: 'awaiting_checkpoint',
        iteration: 1,
        noProgress: 0,
        attended: true,
        results: [],
        budgetUsed: { tokens: 100, costUSD: 0.01, wallClockMin: 1 },
        pendingAction: 'commit',
        approvedActions: [],
      });

      const makeSignedSlackReq = (user: string, text: string, eventId: string) => {
        const nowSec = Math.floor(Date.now() / 1000);
        const rawBody = JSON.stringify({
          type: 'event_callback',
          event_id: eventId,
          event: { type: 'message', channel: 'C_OPS_01', user, text },
        });
        const sig = `v0=${createHmac('sha256', signingSecret).update(`v0:${nowSec}:${rawBody}`).digest('hex')}`;
        return {
          provider: 'slack' as const,
          lobbyId: lobby.lobby_id,
          rawBody,
          nowSec,
          headers: { 'x-slack-request-timestamp': String(nowSec), 'x-slack-signature': sig },
          approverIds: ['U_OWNER_1'],
          onCheckpointCommand: (cmd: { decision: string; runId: string; action: 'commit' | 'merge' | 'deploy' | 'scope-change' }) => {
            if (cmd.decision === 'approve') {
              const updated = loopStore.grantCheckpointApproval(cmd.runId, cmd.action);
              return { ok: Boolean(updated), message: 'approved' };
            }
            return { ok: true, message: 'rejected' };
          },
        };
      };

      // Unauthorized user -> 403 fail-closed (R7-04)
      const unauth = await handleInboundChatWebhook(
        store,
        makeSignedSlackReq('U_RANDOM_GUEST', '/approve run-99 commit', 'Ev_unauth_1'),
      );
      assert.equal(unauth.status, 403, 'non-approver must receive 403');
      assert.equal(loopStore.getRun('run-99')?.approvedActions.length, 0);

      // Authorized owner -> 200 & grants checkpoint approval in LoopRunStore!
      const ok = await handleInboundChatWebhook(
        store,
        makeSignedSlackReq('U_OWNER_1', '/approve run-99 commit', 'Ev_auth_1'),
      );
      assert.equal(ok.status, 200);
      assert.ok(loopStore.getRun('run-99')?.approvedActions.includes('commit'));
    } finally {
      loopStore.close();
    }
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-automations: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
