// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifier: Async Human-in-the-Loop Approval Channels (`AO-27A`).
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  buildDecisionReceiptPayload,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import {
  AgentOsGovernanceBridge,
  APPROVAL_WAIT_TIMEOUT_CODE,
  APPROVAL_WEBHOOK_UNSAFE_URL_CODE,
  assertNotUnsignedChatApproval,
  buildDiscordApprovalNotification,
  buildSlackApprovalNotification,
  CHAT_NOTIFICATION_CANNOT_SIGN_CODE,
  validateApprovalNotificationUrl,
  type ApprovalNotificationPayload,
} from '@agent-os-protocol/governance-bridge';

async function run(): Promise<void> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const received: ApprovalNotificationPayload[] = [];

  const bridge = new AgentOsGovernanceBridge({
    organizationId: 'org-hitl',
    lobbyId: 'lobby-hitl',
    agentId: 'agent-deployer',
    lobbyUrl: 'https://lobby.agent-os-protocol.com',
    trustedPublicKeys: [publicKey],
    approvalChannels: [
      {
        id: 'slack-preview',
        kind: 'custom',
        send(payload) {
          received.push(payload);
        },
      },
      {
        id: 'ssrf-evil-webhook',
        kind: 'webhook',
        webhookUrl: 'http://169.254.169.254/latest/meta-data/',
      },
    ],
  });

  // 1. SSRF URL guard rejects cloud metadata & non-HTTPS
  const badUrl = validateApprovalNotificationUrl('http://169.254.169.254/latest/meta-data/');
  assert.equal(badUrl.ok, false);
  if (!badUrl.ok) assert.equal(badUrl.code, APPROVAL_WEBHOOK_UNSAFE_URL_CODE);

  // 2. Unsigned chat callback rejected fail-closed (`CHAT_NOTIFICATION_CANNOT_SIGN`)
  const chatAttempt = assertNotUnsignedChatApproval({ source: 'slack', chatApproved: true });
  assert.equal(chatAttempt.ok, false);
  if (!chatAttempt.ok) assert.equal(chatAttempt.code, CHAT_NOTIFICATION_CANNOT_SIGN_CODE);

  const brokerChatAttempt = bridge
    .getApprovalBroker()
    .submitDecisionReceipt('req-chat-spoof', { channel: 'discord', approved: true });
  assert.equal(brokerChatAttempt.ok, false);
  if (!brokerChatAttempt.ok) assert.equal(brokerChatAttempt.code, CHAT_NOTIFICATION_CANNOT_SIGN_CODE);

  // 3. Async `requestAndWaitForApproval` resumes when human signs DecisionReceipt
  const res = await bridge.requestAndWaitForApproval({
    requestId: 'req-hitl-001',
    title: 'Promote API Gateway to Production',
    category: 'deploy',
    terms: { env: 'prod', version: 'v3.8.0' },
    spendUsd: 0,
    timeoutMs: 2_000,
    onPending(notification) {
      // Verify Slack & Discord formatters emit non-authorizing link buttons
      const slack = buildSlackApprovalNotification(notification);
      const discord = buildDiscordApprovalNotification(notification);
      assert.ok(JSON.stringify(slack).includes(notification.approvalUrl));
      assert.ok(JSON.stringify(discord).includes(notification.approvalUrl));

      const payload = buildDecisionReceiptPayload({
        request_id: notification.requestId,
        lobby_id: notification.lobbyId,
        decision: 'approved',
        agent_id: notification.agentId,
        terms_digest: notification.termsDigest,
        decided_by: 'operator-hitl',
        decided_at: new Date().toISOString(),
      });
      const signed = signDecisionReceiptEd25519(payload, {
        privateKey,
        publicKey,
        signerId: 'operator-hitl',
      });
      const submitted = bridge.getApprovalBroker().submitDecisionReceipt(notification.requestId, signed);
      assert.equal(submitted.ok, true);
      // Idempotent duplicate submission succeeds cleanly
      const dup = bridge.getApprovalBroker().submitDecisionReceipt(notification.requestId, signed);
      assert.equal(dup.ok, true);
      if (dup.ok) assert.equal(dup.idempotent, true);
    },
  });

  assert.equal(res.ok, true);
  assert.equal(received.length, 1);
  assert.ok(res.notifications?.some((n) => n.channelId === 'ssrf-evil-webhook' && !n.delivered && n.code === APPROVAL_WEBHOOK_UNSAFE_URL_CODE));

  // 4. Timeout fails closed with APPROVAL_WAIT_TIMEOUT
  const timedOut = await bridge.requestAndWaitForApproval({
    requestId: 'req-hitl-timeout',
    title: 'Unanswered approval',
    category: 'deploy',
    terms: { env: 'prod' },
    timeoutMs: 25,
  });
  assert.equal(timedOut.ok, false);
  if (!timedOut.ok) assert.equal(timedOut.code, APPROVAL_WAIT_TIMEOUT_CODE);

  console.log('\n=== Sprint 27.0.0 — Async Approval Channels Verification (AO-27A) ===');
  console.log('  [PASS] SSRF webhook guard (APPROVAL_WEBHOOK_UNSAFE_URL) & Slack/Discord read-only handoff links');
  console.log('  [PASS] Unsigned chat callback refused fail-closed (CHAT_NOTIFICATION_CANNOT_SIGN)');
  console.log('  [PASS] requestAndWaitForApproval async pause/resume + idempotent receipt submission + timeout\n');
}

run().catch((err) => {
  console.error('[verify-approval-channels] FAILED:', err);
  process.exit(1);
});
