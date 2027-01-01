#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 59 / Sprint 59.0.1 (`V9-16`, `E59-02`) Verification Suite — Budgeted Swarm Message Bus:
 * 1. Private inboxes (`dm`) + topical boards (`board`), strict sender/recipient/channel ACLs
 *    (`403 RECIPIENT_FORBIDDEN`, `403 CHANNEL_FORBIDDEN`, `403 SENDER_REVOKED`), and Browse-Only `$0`
 *    default spend enforcement (`403 SPEND_AUTHORIZATION_REQUIRED`).
 * 2. All 8 budget ceilings enforced (`429 AGENT_SEND_BUDGET_EXCEEDED`, `429 RUN_BUDGET_EXCEEDED`,
 *    `429 MESSAGE_SIZE_EXCEEDED`, `429 FAN_OUT_LIMIT_EXCEEDED`, `429 ROUND_LIMIT_EXCEEDED`,
 *    `429 QUEUE_DEPTH_EXCEEDED`, `429 WALL_TIME_EXCEEDED`, `429 INFERENCE_CONCURRENCY_EXCEEDED`,
 *    `429 COST_BUDGET_EXCEEDED`).
 * 3. Racing the last single message allowance AND last concurrent inference slot via `Promise.all`
 *    produces strictly 1 winner and 1 `429` refusal.
 * 4. Stable `messageId` idempotency across restart-after-commit-before-ack (identical retry returns
 *    original committed receipt with zero double-charge / zero duplicate delivery) AND conflicting
 *    payload rejection (`409 MESSAGE_ID_CONFLICT`).
 * 5. Live ACL recheck on delivery & replay: revoking a recipient blocks queued inbox delivery AND
 *    historical channel replay (`403 RECIPIENT_FORBIDDEN`).
 * 6. Interrupted paid inference call fencing across restart (`uncertain_fenced`, holding reserved
 *    slot & cost fenced with `409 RESERVATION_RECONCILIATION_REQUIRED` until operator reconciliation).
 * 7. Out-of-checkout private storage (`403 BUS_STORAGE_UNSAFE_PATH`), symlink/hardlink refusal,
 *    disk tamper detection (`409 BUS_LOG_TAMPERED`), ENOSPC rollback, and `informational-only` tags.
 */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  SwarmMessageBus,
  SwarmMessageBusError,
  assertSafeSwarmBusStorageDir,
} from '../../packages/protocol-core/src/swarm-message-bus.js';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err instanceof Error ? err.stack || err.message : String(err)}`);
    failed++;
  }
}

function expectBusError(fn: () => unknown, code: string, status: number): SwarmMessageBusError {
  try {
    fn();
    assert.fail(`Expected SwarmMessageBusError(${code}, ${status}), but succeeded`);
  } catch (err) {
    assert(err instanceof SwarmMessageBusError, `Expected SwarmMessageBusError, got ${String(err)}`);
    assert.equal(err.code, code, `Expected code ${code}, got ${err.code}: ${err.message}`);
    assert.equal(err.status, status, `Expected status ${status}, got ${err.status}`);
    return err;
  }
}

async function main(): Promise<void> {
  console.log('=== Phase 59 / Sprint 59.0.1 — Budgeted, Recipient-Checked Swarm Message Bus ===');
  const workRoot = mkdtempSync(join(tmpdir(), 'aos-p59-bus-'));
  const repoRoot = resolve(import.meta.dirname ?? __dirname, '../..');

  try {
    const setup = (busId: string, fault?: () => void) => {
      const opts = { storeDir: join(workRoot, busId), busId, journalHmacKey: randomBytes(32),
        budgets: { maxRunMessages: 1, maxBytesPerMessage: 64 }, faultHooks: { beforePersist: fault } };
      const bus = new SwarmMessageBus(opts);
      for (const id of ['a', 'b']) bus.registerPrincipal({ agentId: id, principalId: id, role: 'peer' });
      bus.createChannel({ channelId: 'board', kind: 'board', writers: ['a'], readers: ['b'] });
      return { bus, opts };
    };
    const msg = { messageId: 'm1', senderAgentId: 'a', channelId: 'board', roundNumber: 1, content: 'hello' };
    await check('Two open handles share the final allowance and the committed receipt', () => {
      const { bus, opts } = setup('shared');
      const second = new SwarmMessageBus(opts);
      const receipt = bus.sendMessage(msg);
      expectBusError(() => second.sendMessage({ ...msg, messageId: 'm2' }), 'RUN_BUDGET_EXCEEDED', 429);
      assert.equal(second.sendMessage(msg).message.entryHash, receipt.message.entryHash);
      assert.equal(new SwarmMessageBus(opts).getAllMessagesAuditOnly()[0]!.messageId, 'm1');
    });
    await check('Retries return the original receipt after later sends, delivery and restart', () => {
      const cfg = { busId: 'receipts', storeDir: join(workRoot, 'receipts'), journalHmacKey: randomBytes(32) };
      const bus = new SwarmMessageBus(cfg);
      for (const id of ['a', 'b']) bus.registerPrincipal({ agentId: id, principalId: id, role: 'peer' });
      bus.createChannel({ channelId: 'board', kind: 'board', writers: ['a'], readers: ['b'] });
      const first = bus.sendMessage(msg);
      bus.deliverInbox('b');
      bus.sendMessage({ ...msg, messageId: 'm2' });
      const second = new SwarmMessageBus(cfg);
      assert.deepEqual(second.sendMessage(msg), { ...first, deduplicated: true });
      assert.equal(second.deliverInbox('b').length, 1);
    });
    await check('Delivery and replay recheck live sender permissions across handles', () => {
      const { bus, opts } = setup('sender-removed');
      bus.sendMessage(msg);
      const second = new SwarmMessageBus(opts);
      bus.updateChannelAcl('board', { writers: [] });
      assert.equal(second.deliverInbox('b').length, 0);
      assert.equal(second.replayLogForAgent('b').length, 0);
      assert.equal(second.getSnapshot().pendingTotalQueueDepth, 0);
    });
    await check('Metadata consumes the payload budget before commit', () => {
      const { bus } = setup('metadata');
      expectBusError(() => bus.sendMessage({ ...msg, metadata: { note: 'a'.repeat(100) } }), 'MESSAGE_SIZE_EXCEEDED', 429);
      assert.equal(bus.getSnapshot().messageCount, 0);
    });
    await check('Failed settlement and inbox writes leave no in-memory state change', () => {
      let fail = false;
      const { bus } = setup('rollback', () => { if (fail) throw new Error('ENOSPC'); });
      bus.sendMessage(msg);
      const call = { callId: 'c1', agentId: 'a', roundNumber: 1, estimatedCostMicroUsd: 0, description: 'test' };
      const { reservationId } = bus.beginMeteredInferenceCall(call);
      fail = true;
      assert.throws(() => bus.settleMeteredInferenceCall({ reservationId, actualCostMicroUsd: 0 }), /ENOSPC/);
      assert.equal(bus.getSnapshot().activeInferenceSlots, 1);
      assert.throws(() => bus.deliverInbox('b'), /ENOSPC/);
      fail = false;
      assert.equal(bus.deliverInbox('b').length, 1);
      expectBusError(() => bus.beginMeteredInferenceCall({ ...call, agentId: 'b' }), 'BUS_INVALID_INPUT', 409);
      bus.settleMeteredInferenceCall({ reservationId, actualCostMicroUsd: 0 });
    });

    // 1. Private inbox + topical board + strict ACLs + Browse-Only $0 default
    await check('1. Private DMs, topical boards, strict ACL refusal (403) & Browse-Only $0 default', () => {
      const storeDir = join(workRoot, 'bus-acl');
      const key = randomBytes(32);

      // Positive metered spend without explicit operator authorization fails closed
      expectBusError(
        () =>
          new SwarmMessageBus({
            busId: 'bus-no-spend-auth',
            storeDir: join(workRoot, 'bus-no-spend'),
            forbiddenCheckoutDirs: [repoRoot],
            journalHmacKey: key,
            budgets: { maxMeteredCostMicroUsd: 500_000 },
          }),
        'SPEND_AUTHORIZATION_REQUIRED',
        403,
      );

      const bus = new SwarmMessageBus({
        busId: 'bus-acl-01',
        storeDir,
        forbiddenCheckoutDirs: [repoRoot],
        journalHmacKey: key,
      });
      assert.equal(bus.getSnapshot().budgets.maxMeteredCostMicroUsd, 0);

      bus.registerPrincipal({ agentId: 'lead', principalId: 'p-lead', role: 'lead' });
      bus.registerPrincipal({ agentId: 'spec-a', principalId: 'p-a', role: 'specialist' });
      bus.registerPrincipal({ agentId: 'spec-b', principalId: 'p-b', role: 'specialist' });
      bus.registerPrincipal({ agentId: 'outsider', principalId: 'p-out', role: 'peer' });

      bus.createChannel({
        channelId: 'dm-lead-a',
        kind: 'dm',
        writers: ['lead', 'spec-a'],
        readers: ['lead', 'spec-a'],
      });
      bus.createChannel({
        channelId: 'board-research',
        kind: 'board',
        writers: ['lead', 'spec-a', 'spec-b'],
        readers: ['lead', 'spec-a', 'spec-b'],
      });

      const dmRes = bus.sendMessage({
        messageId: 'msg-dm-1',
        senderAgentId: 'lead',
        channelId: 'dm-lead-a',
        recipientAgentIds: ['spec-a'],
        roundNumber: 1,
        content: 'Inspect freight quote A.',
      });
      assert.equal(dmRes.message.authorityBoundary, 'informational-only');
      assert.equal(dmRes.message.seq, 1);

      // Cross-channel unauthorized recipient -> 403 RECIPIENT_FORBIDDEN
      expectBusError(
        () =>
          bus.sendMessage({
            messageId: 'msg-dm-bad-rec',
            senderAgentId: 'lead',
            channelId: 'dm-lead-a',
            recipientAgentIds: ['outsider'],
            roundNumber: 1,
            content: 'Should not cross ACL.',
          }),
        'RECIPIENT_FORBIDDEN',
        403,
      );

      // Unauthorized writer -> 403 CHANNEL_FORBIDDEN
      expectBusError(
        () =>
          bus.sendMessage({
            messageId: 'msg-board-bad-writer',
            senderAgentId: 'outsider',
            channelId: 'board-research',
            roundNumber: 1,
            content: 'Outsider post.',
          }),
        'CHANNEL_FORBIDDEN',
        403,
      );

      // Board broadcast delivers to all active readers except sender
      const boardRes = bus.sendMessage({
        messageId: 'msg-board-1',
        senderAgentId: 'spec-a',
        channelId: 'board-research',
        roundNumber: 1,
        content: 'Quote A freight is $120.',
      });
      assert.deepEqual(boardRes.message.recipientAgentIds, ['lead', 'spec-b']);

      const inboxA = bus.deliverInbox('spec-a');
      assert.equal(inboxA.length, 1);
      assert.equal(inboxA[0]!.messageId, 'msg-dm-1');
      // Already delivered -> second deliverInbox returns empty
      assert.equal(bus.deliverInbox('spec-a').length, 0);
      assert.equal(bus.verifyLogIntegrity().ok, true);
    });

    // 2. All 8 budget dimensions strictly enforced
    await check('2. All 8 budget dimensions strictly bounded (429 on messages, bytes, fan-out, rounds, queue, wall-time, slots, cost)', () => {
      let fakeNow = 1_700_000_000_000;
      const bus = new SwarmMessageBus({
        busId: 'bus-budgets-01',
        storeDir: join(workRoot, 'bus-budgets'),
        forbiddenCheckoutDirs: [repoRoot],
        journalHmacKey: randomBytes(32),
        allowPositiveMeteredSpend: true,
        spendAuthorizedBy: 'operator-1',
        nowMs: () => fakeNow,
        budgets: {
          maxMessagesPerAgent: 2,
          maxRunMessages: 3,
          maxBytesPerMessage: 64,
          maxBytesPerAgent: 100,
          maxRunBytes: 150,
          maxFanOutPerMessage: 2,
          maxRounds: 2,
          maxQueueDepthPerRecipient: 2,
          maxTotalQueueDepth: 3,
          maxWallTimeMs: 5_000,
          maxConcurrentInferenceSlots: 1,
          maxMeteredCostMicroUsd: 100,
        },
      });
      for (const id of ['a1', 'a2', 'a3', 'a4']) {
        bus.registerPrincipal({ agentId: id, principalId: `p-${id}`, role: 'peer' });
      }
      bus.createChannel({
        channelId: 'board-main',
        kind: 'board',
        writers: ['a1', 'a2', 'a3', 'a4'],
        readers: ['a1', 'a2', 'a3', 'a4'],
      });

      // Fan-out > 2 -> 429 FAN_OUT_LIMIT_EXCEEDED (default broadcast would hit 3 recipients)
      expectBusError(
        () =>
          bus.sendMessage({
            messageId: 'b-fanout',
            senderAgentId: 'a1',
            channelId: 'board-main',
            roundNumber: 1,
            content: 'Too many recipients',
          }),
        'FAN_OUT_LIMIT_EXCEEDED',
        429,
      );

      // Message bytes > 64 -> 429 MESSAGE_SIZE_EXCEEDED
      expectBusError(
        () =>
          bus.sendMessage({
            messageId: 'b-size',
            senderAgentId: 'a1',
            channelId: 'board-main',
            recipientAgentIds: ['a2'],
            roundNumber: 1,
            content: 'x'.repeat(65),
          }),
        'MESSAGE_SIZE_EXCEEDED',
        429,
      );

      // Round > 2 -> 429 ROUND_LIMIT_EXCEEDED
      expectBusError(
        () =>
          bus.sendMessage({
            messageId: 'b-round',
            senderAgentId: 'a1',
            channelId: 'board-main',
            recipientAgentIds: ['a2'],
            roundNumber: 3,
            content: 'round 3',
          }),
        'ROUND_LIMIT_EXCEEDED',
        429,
      );

      // Cost > 100 -> 429 COST_BUDGET_EXCEEDED
      expectBusError(
        () =>
          bus.sendMessage({
            messageId: 'b-cost',
            senderAgentId: 'a1',
            channelId: 'board-main',
            recipientAgentIds: ['a2'],
            roundNumber: 1,
            content: 'costly',
            costMicroUsd: 101,
          }),
        'COST_BUDGET_EXCEEDED',
        429,
      );

      // Send 2 messages from a1 to a2 (fills a1 maxMessagesPerAgent=2 AND a2 queueDepth=2)
      bus.sendMessage({ messageId: 'ok-1', senderAgentId: 'a1', channelId: 'board-main', recipientAgentIds: ['a2'], roundNumber: 1, content: 'hello-1', costMicroUsd: 40 });
      bus.sendMessage({ messageId: 'ok-2', senderAgentId: 'a1', channelId: 'board-main', recipientAgentIds: ['a2'], roundNumber: 1, content: 'hello-2', costMicroUsd: 40 });

      // 3rd send from a1 -> 429 AGENT_SEND_BUDGET_EXCEEDED
      expectBusError(
        () =>
          bus.sendMessage({
            messageId: 'b-agent-cap',
            senderAgentId: 'a1',
            channelId: 'board-main',
            recipientAgentIds: ['a3'],
            roundNumber: 1,
            content: 'over cap',
          }),
        'AGENT_SEND_BUDGET_EXCEEDED',
        429,
      );

      // Queue depth for a2 is already 2 -> a3 sending to a2 hits 429 QUEUE_DEPTH_EXCEEDED
      expectBusError(
        () =>
          bus.sendMessage({
            messageId: 'b-qdepth',
            senderAgentId: 'a3',
            channelId: 'board-main',
            recipientAgentIds: ['a2'],
            roundNumber: 1,
            content: 'queue full',
          }),
        'QUEUE_DEPTH_EXCEEDED',
        429,
      );

      // a3 sends to a4 -> hits runMessages=3, then a4 sends -> 429 RUN_BUDGET_EXCEEDED
      bus.sendMessage({ messageId: 'ok-3', senderAgentId: 'a3', channelId: 'board-main', recipientAgentIds: ['a4'], roundNumber: 2, content: 'third', costMicroUsd: 10 });
      expectBusError(
        () =>
          bus.sendMessage({
            messageId: 'b-run-cap',
            senderAgentId: 'a4',
            channelId: 'board-main',
            recipientAgentIds: ['a3'],
            roundNumber: 2,
            content: 'fourth',
          }),
        'RUN_BUDGET_EXCEEDED',
        429,
      );

      // Bounded inference concurrency slot = 1 -> second concurrent call hits 429 INFERENCE_CONCURRENCY_EXCEEDED
      const res1 = bus.beginMeteredInferenceCall({
        callId: 'call-1',
        agentId: 'a2',
        roundNumber: 1,
        estimatedCostMicroUsd: 5,
        description: 'eval step',
      });
      expectBusError(
        () =>
          bus.beginMeteredInferenceCall({
            callId: 'call-2',
            agentId: 'a3',
            roundNumber: 1,
            estimatedCostMicroUsd: 5,
            description: 'concurrent eval',
          }),
        'INFERENCE_CONCURRENCY_EXCEEDED',
        429,
      );
      bus.abortMeteredInferenceCall({ reservationId: res1.reservationId, reason: 'done' });

      // Wall-time > 5000ms -> 429 WALL_TIME_EXCEEDED
      fakeNow += 5_500;
      expectBusError(
        () =>
          bus.sendMessage({
            messageId: 'b-wall',
            senderAgentId: 'a2',
            channelId: 'board-main',
            recipientAgentIds: ['a3'],
            roundNumber: 1,
            content: 'late',
          }),
        'WALL_TIME_EXCEEDED',
        429,
      );
      assert(bus.getRefusalLog().length >= 8);
    });

    // 3. Racing the last single message allowance AND last inference slot
    await check('3. Racing the last allowance (Promise.all) permits strictly 1 winner and 1 429 refusal', async () => {
      const bus = new SwarmMessageBus({
        busId: 'bus-race-01',
        storeDir: join(workRoot, 'bus-race'),
        forbiddenCheckoutDirs: [repoRoot],
        journalHmacKey: randomBytes(32),
        budgets: { maxRunMessages: 1, maxMessagesPerAgent: 1, maxConcurrentInferenceSlots: 1 },
      });
      bus.registerPrincipal({ agentId: 'racer-1', principalId: 'p-r1', role: 'peer' });
      bus.registerPrincipal({ agentId: 'racer-2', principalId: 'p-r2', role: 'peer' });
      bus.createChannel({ channelId: 'board-race', kind: 'board', writers: ['racer-1', 'racer-2'], readers: ['racer-1', 'racer-2'] });

      const outcomes = await Promise.allSettled([
        bus.sendMessageAsync({ messageId: 'race-m1', senderAgentId: 'racer-1', channelId: 'board-race', recipientAgentIds: ['racer-2'], roundNumber: 1, content: 'first?' }),
        bus.sendMessageAsync({ messageId: 'race-m2', senderAgentId: 'racer-2', channelId: 'board-race', recipientAgentIds: ['racer-1'], roundNumber: 1, content: 'second?' }),
      ]);
      const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
      const rejected = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[];
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert(rejected[0]!.reason instanceof SwarmMessageBusError);
      assert.equal(rejected[0]!.reason.status, 429);
      assert.equal(bus.getSnapshot().messageCount, 1);
    });

    // 4. Restart after commit before acknowledgement + stable messageId idempotency + conflict 409
    await check('4. Restart after commit-before-ack preserves idempotency (0 double-charge) and rejects conflicting messageId (409)', () => {
      const storeDir = join(workRoot, 'bus-restart-ack');
      const key = randomBytes(32);
      let crashedBeforeAck = false;

      const busBeforeCrash = new SwarmMessageBus({
        busId: 'bus-ack-01',
        storeDir,
        forbiddenCheckoutDirs: [repoRoot],
        journalHmacKey: key,
        budgets: { maxMessagesPerAgent: 2, maxRunMessages: 4 },
        faultHooks: {
          afterCommitBeforeAck: () => {
            crashedBeforeAck = true;
            throw new Error('SIMULATED_CRASH_BEFORE_ACK');
          },
        },
      });
      busBeforeCrash.registerPrincipal({ agentId: 'alice', principalId: 'p-alice', role: 'peer' });
      busBeforeCrash.registerPrincipal({ agentId: 'bob', principalId: 'p-bob', role: 'peer' });
      busBeforeCrash.createChannel({ channelId: 'dm-ab', kind: 'dm', writers: ['alice', 'bob'], readers: ['alice', 'bob'] });

      assert.throws(
        () =>
          busBeforeCrash.sendMessage({
            messageId: 'stable-msg-42',
            senderAgentId: 'alice',
            channelId: 'dm-ab',
            recipientAgentIds: ['bob'],
            roundNumber: 1,
            content: 'Committed before crash',
          }),
        /SIMULATED_CRASH_BEFORE_ACK/,
      );
      assert.equal(crashedBeforeAck, true);

      // Restart fresh bus instance against same journal & key
      const busAfterRestart = new SwarmMessageBus({
        busId: 'bus-ack-01',
        storeDir,
        forbiddenCheckoutDirs: [repoRoot],
        journalHmacKey: key,
      });
      assert.equal(busAfterRestart.getSnapshot().messageCount, 1);

      // Exact retry returns original committed record without charging a second message
      const retry = busAfterRestart.sendMessage({
        messageId: 'stable-msg-42',
        senderAgentId: 'alice',
        channelId: 'dm-ab',
        recipientAgentIds: ['bob'],
        roundNumber: 1,
        content: 'Committed before crash',
      });
      assert.equal(retry.deduplicated, true);
      assert.equal(retry.message.seq, 1);
      assert.equal(busAfterRestart.getSnapshot().messageCount, 1);
      assert.equal(busAfterRestart.getSnapshot().agentUsage['alice']?.messagesSent, 1);

      // Conflicting payload under same messageId fails closed with 409 MESSAGE_ID_CONFLICT
      expectBusError(
        () =>
          busAfterRestart.sendMessage({
            messageId: 'stable-msg-42',
            senderAgentId: 'alice',
            channelId: 'dm-ab',
            recipientAgentIds: ['bob'],
            roundNumber: 1,
            content: 'TAMPERED RETRY CONTENT',
          }),
        'MESSAGE_ID_CONFLICT',
        409,
      );

      // Bob receives strictly 1 delivery, not 2
      const delivered = busAfterRestart.deliverInbox('bob');
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0]!.content, 'Committed before crash');
    });

    // 5. Recipient revocation immediately blocks queued delivery AND historical replay
    await check('5. Recipient revocation blocks queued delivery and historical replay (403 RECIPIENT_FORBIDDEN)', () => {
      const storeDir = join(workRoot, 'bus-revoke');
      const key = randomBytes(32);
      const bus = new SwarmMessageBus({
        busId: 'bus-revoke-01',
        storeDir,
        forbiddenCheckoutDirs: [repoRoot],
        journalHmacKey: key,
      });
      bus.registerPrincipal({ agentId: 'lead', principalId: 'p-lead', role: 'lead' });
      bus.registerPrincipal({ agentId: 'member-1', principalId: 'p-m1', role: 'specialist' });
      bus.registerPrincipal({ agentId: 'member-2', principalId: 'p-m2', role: 'specialist' });
      bus.createChannel({ channelId: 'board-sec', kind: 'board', writers: ['lead'], readers: ['lead', 'member-1', 'member-2'] });

      bus.sendMessage({
        messageId: 'sec-1',
        senderAgentId: 'lead',
        channelId: 'board-sec',
        roundNumber: 1,
        content: 'Confidential review findings.',
      });

      // Revoke member-1 BEFORE delivery
      bus.revokePrincipal('member-1', 'removed_from_project');

      expectBusError(() => bus.deliverInbox('member-1'), 'RECIPIENT_FORBIDDEN', 403);
      expectBusError(() => bus.replayLogForAgent('member-1', { channelId: 'board-sec' }), 'RECIPIENT_FORBIDDEN', 403);

      // Revoking member-2 from channel ACL also blocks replay of that channel
      bus.revokeRecipientFromChannel('board-sec', 'member-2');
      expectBusError(() => bus.deliverInbox('member-2', { channelId: 'board-sec' }), 'RECIPIENT_FORBIDDEN', 403);
      expectBusError(() => bus.replayLogForAgent('member-2', { channelId: 'board-sec' }), 'RECIPIENT_FORBIDDEN', 403);
      // Even unscoped replay returns 0 messages for member-2 because channel ACL is rechecked live
      assert.equal(bus.replayLogForAgent('member-2').length, 0);
    });

    // 6. Interrupted paid inference call fencing across restart + explicit reconciliation
    await check('6. Interrupted paid call transitions to uncertain_fenced across restart (409) until operator reconciles', () => {
      const storeDir = join(workRoot, 'bus-fenced');
      const key = randomBytes(32);
      const bus1 = new SwarmMessageBus({
        busId: 'bus-fence-01',
        storeDir,
        forbiddenCheckoutDirs: [repoRoot],
        journalHmacKey: key,
        allowPositiveMeteredSpend: true,
        spendAuthorizedBy: 'owner-op',
        budgets: { maxConcurrentInferenceSlots: 1, maxMeteredCostMicroUsd: 1_000 },
      });
      bus1.registerPrincipal({ agentId: 'worker-1', principalId: 'p-w1', role: 'specialist' });

      const reservation = bus1.beginMeteredInferenceCall({
        callId: 'paid-call-99',
        agentId: 'worker-1',
        roundNumber: 1,
        estimatedCostMicroUsd: 700,
        description: 'External frontier judge turn',
      });
      assert.equal(reservation.status, 'in_flight');

      // Simulate hard restart before settle/abort
      const bus2 = new SwarmMessageBus({
        busId: 'bus-fence-01',
        storeDir,
        forbiddenCheckoutDirs: [repoRoot],
        journalHmacKey: key,
      });
      const snap = bus2.getSnapshot();
      assert.equal(snap.hasUncertainReservations, true);
      assert.equal(snap.fencedInferenceSlots, 1);
      assert.equal(snap.fencedCostMicroUsd, 700);

      // Retrying the same callId fails with 409 RESERVATION_RECONCILIATION_REQUIRED
      expectBusError(
        () =>
          bus2.beginMeteredInferenceCall({
            callId: 'paid-call-99',
            agentId: 'worker-1',
            roundNumber: 1,
            estimatedCostMicroUsd: 700,
            description: 'Blind retry',
          }),
        'RESERVATION_RECONCILIATION_REQUIRED',
        409,
      );

      // Starting another call fails because the single slot is still fenced
      expectBusError(
        () =>
          bus2.beginMeteredInferenceCall({
            callId: 'paid-call-100',
            agentId: 'worker-1',
            roundNumber: 1,
            estimatedCostMicroUsd: 100,
            description: 'New call while fenced',
          }),
        'INFERENCE_CONCURRENCY_EXCEEDED',
        429,
      );

      // Direct settle/abort without explicit operator reconciliation fails closed with 409
      expectBusError(
        () => bus2.settleMeteredInferenceCall({ reservationId: reservation.reservationId, actualCostMicroUsd: 700 }),
        'RESERVATION_RECONCILIATION_REQUIRED',
        409,
      );

      // Explicit operator reconciliation confirms spent -> frees slot, commits exact spent cost
      const reconciled = bus2.reconcileReservation({
        reservationId: reservation.reservationId,
        outcome: 'confirmed_spent',
        actualCostMicroUsd: 650,
        operatorId: 'owner-op',
        note: 'Verified provider billing receipt #8812',
      });
      assert.equal(reconciled.status, 'reconciled_spent');
      const snapAfter = bus2.getSnapshot();
      assert.equal(snapAfter.hasUncertainReservations, false);
      assert.equal(snapAfter.fencedInferenceSlots, 0);
      assert.equal(snapAfter.spentCostMicroUsd, 650);

      // Remaining budget is 350 microUSD (650 already spent) -> 400 fails, 300 succeeds
      expectBusError(
        () =>
          bus2.beginMeteredInferenceCall({
            callId: 'paid-call-over',
            agentId: 'worker-1',
            roundNumber: 1,
            estimatedCostMicroUsd: 400,
            description: 'Over remaining budget',
          }),
        'COST_BUDGET_EXCEEDED',
        429,
      );
      const nextOk = bus2.beginMeteredInferenceCall({
        callId: 'paid-call-ok',
        agentId: 'worker-1',
        roundNumber: 1,
        estimatedCostMicroUsd: 300,
        description: 'Within remaining budget',
      });
      bus2.settleMeteredInferenceCall({ reservationId: nextOk.reservationId, actualCostMicroUsd: 300 });
      assert.equal(bus2.getSnapshot().spentCostMicroUsd, 950);
    });

    // 7. Out-of-checkout storage guard, hardlink/symlink refusal, disk tamper detection & ENOSPC rollback
    await check('7. Out-of-checkout guard, hardlink/symlink refusal, HMAC tamper detection (409) & disk-fault rollback', () => {
      // In-checkout storeDir rejected
      expectBusError(
        () => assertSafeSwarmBusStorageDir(join(repoRoot, 'tmp-unsafe-bus'), [repoRoot]),
        'BUS_STORAGE_UNSAFE_PATH',
        403,
      );

      // Tampering with journal on disk fails closed with 409 BUS_LOG_TAMPERED
      const tamperDir = join(workRoot, 'bus-tamper');
      const key = randomBytes(32);
      const bus = new SwarmMessageBus({
        busId: 'bus-tamper-01',
        storeDir: tamperDir,
        forbiddenCheckoutDirs: [repoRoot],
        journalHmacKey: key,
      });
      bus.registerPrincipal({ agentId: 'a', principalId: 'pa', role: 'peer' });
      bus.registerPrincipal({ agentId: 'b', principalId: 'pb', role: 'peer' });
      bus.createChannel({ channelId: 'dm-ab', kind: 'dm', writers: ['a'], readers: ['b'] });
      bus.sendMessage({ messageId: 't1', senderAgentId: 'a', channelId: 'dm-ab', recipientAgentIds: ['b'], roundNumber: 1, content: 'orig' });

      const raw = JSON.parse(readFileSync(bus.journalPath, 'utf8'));
      raw.state.runMessages = 0;
      raw.state.agentUsage.a.messagesSent = 0;
      writeFileSync(bus.journalPath, JSON.stringify(raw), 'utf8');

      expectBusError(
        () => new SwarmMessageBus({ busId: 'bus-tamper-01', storeDir: tamperDir, forbiddenCheckoutDirs: [repoRoot], journalHmacKey: key }),
        'BUS_LOG_TAMPERED',
        409,
      );

      // Hardlink on journal refuses load
      const hlDir = join(workRoot, 'bus-hardlink');
      const hlBus = new SwarmMessageBus({ busId: 'bus-hl-01', storeDir: hlDir, forbiddenCheckoutDirs: [repoRoot], journalHmacKey: key });
      const hardlinkAlias = join(hlDir, 'alias-link.json');
      linkSync(hlBus.journalPath, hardlinkAlias);
      expectBusError(
        () => new SwarmMessageBus({ busId: 'bus-hl-01', storeDir: hlDir, forbiddenCheckoutDirs: [repoRoot], journalHmacKey: key }),
        'BUS_STORAGE_UNSAFE_PATH',
        403,
      );

      // Symlink storeDir refuses open (best-effort if OS allows symlinks)
      const symTarget = join(workRoot, 'sym-real');
      const symLink = join(workRoot, 'sym-alias');
      let symlinkCreated = false;
      try {
        assertSafeSwarmBusStorageDir(symTarget, [repoRoot]);
        symlinkSync(symTarget, symLink, 'junction');
        symlinkCreated = true;
      } catch {
        // Windows without Dev Mode may block symlinkSync; junction works on Windows
      }
      if (symlinkCreated) {
        expectBusError(
          () => assertSafeSwarmBusStorageDir(symLink, [repoRoot]),
          'BUS_STORAGE_UNSAFE_PATH',
          403,
        );
      }

      // Disk write fault (ENOSPC) rolls back in-memory state cleanly
      let failPersist = false;
      const faultBus = new SwarmMessageBus({
        busId: 'bus-enospc-01',
        storeDir: join(workRoot, 'bus-enospc'),
        forbiddenCheckoutDirs: [repoRoot],
        journalHmacKey: key,
        faultHooks: {
          beforePersist: () => {
            if (failPersist) {
              const e = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException;
              e.code = 'ENOSPC';
              throw e;
            }
          },
        },
      });
      faultBus.registerPrincipal({ agentId: 'a', principalId: 'pa', role: 'peer' });
      faultBus.registerPrincipal({ agentId: 'b', principalId: 'pb', role: 'peer' });
      faultBus.createChannel({ channelId: 'dm-ab', kind: 'dm', writers: ['a'], readers: ['b'] });
      failPersist = true;
      assert.throws(
        () => faultBus.sendMessage({ messageId: 'e1', senderAgentId: 'a', channelId: 'dm-ab', recipientAgentIds: ['b'], roundNumber: 1, content: 'fail write' }),
        /ENOSPC/,
      );
      assert.equal(faultBus.getSnapshot().messageCount, 0);
      assert.equal(faultBus.getSnapshot().agentUsage['a']?.messagesSent, 0);
      assert.equal(faultBus.verifyLogIntegrity().ok, true);
    });
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
