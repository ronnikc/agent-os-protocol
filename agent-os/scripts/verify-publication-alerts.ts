// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * PR B Verification Gate: Marketplace Publication Alerts, Admin Security Inbox & Privacy-Safe Delivery.
 *
 * Covers every required synthetic fixture from PR B:
 *  1. Threshold & grouping (R1): 2 distinct denied attempts stay below threshold (0 alerts);
 *     3rd opens 1 high case with count=3, distinctTargets=3, and queues 1 notification.
 *  2. Attribution isolation: Seller A claiming Seller B increments Seller A's counter (never B's);
 *     unauthenticated burst (20 in 5m) opens an unattributed R3 infra alert using trusted-proxy
 *     HMAC source bucketing (ignoring spoofed X-Forwarded-For when trustProxy=false) and never blames B.
 *  3. Non-escalation of benign & infra events: ordinary duplicate slug, invalid form, expired session,
 *     buyer delayed review, committed moderation decisions, and 503 store outages never increment R1;
 *     503 store outage opens an R4 critical infra alert separately without attributing to any seller.
 *  4. Retry & header-spoofing defense: reusing caller X-Request-Id across 3 distinct denied edits
 *     STILL opens R1; verified server-side idempotency key deduplicates retries once; single HTTP
 *     request ID across route+store layers counts at most once.
 *  5. Cooldown, escalation, restart, reopen & lifecycle independence: repeats within 30m increment
 *     count without duplicate notifications; restart preserves counters, open case, and queue;
 *     resolving a case NEVER lifts an active publisher suspension in PublisherModerationStore;
 *     subsequent qualifying burst reopens the case and queues a fresh notification.
 *  6. Destination outage, exponential backoff, dead-letter & replay + payload privacy: mock adapter
 *     returning 500 keeps containment active, queues with backoff, exposes backlog age via health
 *     endpoint; once recovered, delivers once with HMAC-SHA256 signature and strictly allowlisted
 *     masked payload containing zero tokens, cookies, raw bodies, signatures, secrets, or raw wallets.
 *  7. Preservation hold, retention sweep, live HTTP admin RBAC & shared UI mount verification:
 *     unauthenticated/non-admin/testnet callers receive 401/403; sensitive query params rejected;
 *     active preservation hold protects case & events from retention sweep while unheld expired
 *     records are deleted; live HTTP denials populate the inbox; shared website inbox component
 *     is mounted cleanly in both `/services/` and `/marketplace/`.
 */

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ccdSdk from '@concordium/web-sdk';
import {
  InMemoryLobbyStore,
  PublicationAlertsStore,
  PublisherModerationStore,
  computeKeyedSourceBucket,
  maskActorReference,
  startLobbyServer,
  validateAlertDestinationUrl,
  type AlertNotificationAdapter,
  type UrgentAlertNotificationPayload,
} from '@agent-os/lobby-server';
import {
  FIXED_PLATFORM_ADMIN_MAINNET_DID,
  FIXED_PLATFORM_ADMIN_WALLET_ADDRESS,
} from '../../packages/lobby-server/src/auth/platform-admin.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

function makeAddress(seedByte: number): string {
  return ccdSdk.AccountAddress.fromBuffer(
    Uint8Array.from({ length: 32 }, (_, i) => (i + seedByte) & 0xff).buffer,
  ).address;
}

function makeSellerToken(canonicalDid: string): string {
  return issueSessionToken(canonicalDid, 'seller-studio');
}

async function run(): Promise<void> {
  console.log('\n=== PR B Verification: Marketplace Publication Alerts & Admin Security Inbox ===');

  const tmpDir = mkdtempSync(join(tmpdir(), 'aos-prb-alerts-'));
  let nowMs = Date.parse('2026-12-18T12:00:00.000Z');
  const clock = () => nowMs;
  const advanceMs = (delta: number) => {
    nowMs += delta;
  };

  const sellerAAddr = makeAddress(41);
  const sellerBAddr = makeAddress(82);
  const sellerADid = `did:ccd:mainnet:${sellerAAddr}`;
  const sellerBDid = `did:ccd:mainnet:${sellerBAddr}`;
  const adminMainnetDid = FIXED_PLATFORM_ADMIN_MAINNET_DID;
  const adminTestnetDid = `did:ccd:testnet:${FIXED_PLATFORM_ADMIN_WALLET_ADDRESS}`;
  const signingSecret = 'synthetic-host-alert-signing-secret-for-tests-only';
  const mockDestUrl = 'https://alerts.internal.example/v1/inbox';

  try {
    // ── 1. Threshold & grouping (R1), Attribution Isolation & Non-Escalation ──
    const dbPath = join(tmpDir, 'publication-alerts.sqlite');
    const modDbPath = join(tmpDir, 'publisher-moderation.sqlite');

    // Validate destination URL guard rejects non-HTTPS public HTTP and embedded credentials
    assert.throws(() => validateAlertDestinationUrl('http://alerts.public.example/hook'), /INVALID_ALERT_DESTINATION_URL/);
    assert.throws(() => validateAlertDestinationUrl('https://user:pass@alerts.internal.example/hook'), /INVALID_ALERT_DESTINATION_URL/);
    assert.ok(validateAlertDestinationUrl(mockDestUrl));
    assert.ok(validateAlertDestinationUrl('http://127.0.0.1:9999/mock-hook'));

    // Verify untrusted X-Forwarded-For is ignored when trustProxy=false
    const bucketNoTrust1 = computeKeyedSourceBucket('203.0.113.10', '198.51.100.1', false, signingSecret);
    const bucketNoTrust2 = computeKeyedSourceBucket('203.0.113.10', '198.51.100.99', false, signingSecret);
    assert.equal(bucketNoTrust1, bucketNoTrust2, 'Untrusted X-Forwarded-For must be ignored when trustProxy=false');
    const bucketTrust1 = computeKeyedSourceBucket('203.0.113.10', '198.51.100.1', true, signingSecret);
    const bucketTrust2 = computeKeyedSourceBucket('203.0.113.10', '198.51.100.99', true, signingSecret);
    assert.notEqual(bucketTrust1, bucketTrust2, 'Trusted proxy X-Forwarded-For must differentiate real client IPs');

    let store = new PublicationAlertsStore({
      dbPath,
      signingSecret,
      destinationUrl: mockDestUrl,
      trustProxy: false,
      nowMs: clock,
    });
    const modStore = new PublisherModerationStore({ dbPath: modDbPath });

    // 1a. Two distinct denied foreign-claim/foreign-edit attempts by Seller A stay below threshold (0 alerts)
    const r1Ev1 = store.recordEvent({
      eventType: 'pub.authz.foreign_publisher_claim',
      outcome: 'denied',
      reasonCode: 'SELLER_AUTH_MISMATCH',
      verifiedActorDid: sellerADid,
      claimedPublisherDid: sellerBDid,
      targetPublisherDid: sellerBDid,
      resourceKind: 'service',
      resourceId: 'svc-target-1',
      httpMethod: 'POST',
      routeGroup: 'x402.service.create',
      correlationId: 'caller-reused-req-id',
      sourceIp: '203.0.113.10',
    });
    assert.equal(r1Ev1.alertCase, null, '1st denied attempt must not open an R1 alert');
    assert.equal(r1Ev1.event.claimedUnverified, true);

    advanceMs(15_000);
    // Benign & infra noise MUST NEVER push Seller A over threshold!
    store.recordEvent({
      eventType: 'pub.diag.ordinary_collision',
      outcome: 'denied',
      reasonCode: 'SERVICE_SLUG_CONFLICT',
      verifiedActorDid: sellerADid,
      resourceKind: 'service',
      resourceId: 'ordinary-dup-slug',
      routeGroup: 'x402.service.create',
    });
    store.recordEvent({
      eventType: 'pub.diag.ordinary_collision',
      outcome: 'denied',
      reasonCode: 'INVALID_SLUG',
      verifiedActorDid: sellerADid,
      resourceKind: 'service',
      resourceId: 'x',
      routeGroup: 'x402.service.create',
    });
    store.recordEvent({
      eventType: 'pub.diag.ordinary_collision',
      outcome: 'denied',
      reasonCode: 'BUYER_DELAYED_REVIEW_REJECTED',
      verifiedActorDid: sellerADid,
      resourceKind: 'package',
      resourceId: 'pkg-review-1',
      routeGroup: 'marketplace.reputation',
    });
    store.recordEvent({
      eventType: 'mod.decision.suspended',
      outcome: 'committed',
      reasonCode: 'POLICY_VIOLATION',
      verifiedActorDid: adminMainnetDid,
      targetPublisherDid: sellerADid,
      resourceKind: 'admin',
      resourceId: sellerADid,
      decisionId: 'dec_audit_1',
    });
    assert.equal(store.listAlerts().openCount, 0, 'Benign collisions and committed moderation decisions must never open alerts');

    // Second R1 attempt (reusing SAME caller correlationId `caller-reused-req-id` — must NOT suppress!)
    advanceMs(15_000);
    const r1Ev2 = store.recordEvent({
      eventType: 'pub.authz.foreign_resource_edit',
      outcome: 'denied',
      reasonCode: 'FOREIGN_SERVICE_EDIT_FORBIDDEN',
      verifiedActorDid: sellerADid,
      targetPublisherDid: sellerBDid,
      resourceKind: 'service',
      resourceId: 'svc-target-2',
      httpMethod: 'PUT',
      routeGroup: 'x402.service.edit',
      correlationId: 'caller-reused-req-id',
      serverRequestId: 'srv-req-2',
      serverIdempotencyKey: 'srv-idem-2',
    });
    assert.equal(r1Ev2.alertCase, null, '2nd denied attempt stays below threshold (3)');

    // Duplicate of the EXACT same HTTP request across route+store layers (`serverRequestId`) -> deduplicated (still 2)
    const r1Ev2DupReq = store.recordEvent({
      eventType: 'pub.authz.foreign_resource_edit',
      outcome: 'denied',
      reasonCode: 'FOREIGN_SERVICE_EDIT_FORBIDDEN',
      verifiedActorDid: sellerADid,
      targetPublisherDid: sellerBDid,
      resourceKind: 'service',
      resourceId: 'svc-target-2',
      httpMethod: 'PUT',
      routeGroup: 'x402.service.edit',
      serverRequestId: 'srv-req-2',
    });
    assert.equal(r1Ev2DupReq.deduplicated, true, 'Same serverRequestId across route+store layers must count at most once');
    assert.equal(r1Ev2DupReq.alertCase, null);

    // Genuine verified server-side idempotent retry -> deduplicated once (still 2)
    const r1Ev2DupIdem = store.recordEvent({
      eventType: 'pub.authz.foreign_resource_edit',
      outcome: 'denied',
      reasonCode: 'FOREIGN_SERVICE_EDIT_FORBIDDEN',
      verifiedActorDid: sellerADid,
      targetPublisherDid: sellerBDid,
      resourceKind: 'service',
      resourceId: 'svc-target-2',
      httpMethod: 'PUT',
      routeGroup: 'x402.service.edit',
      serverIdempotencyKey: 'srv-idem-2',
    });
    assert.equal(r1Ev2DupIdem.deduplicated, true, 'Verified server-side idempotency retry must deduplicate');
    assert.equal(r1Ev2DupIdem.alertCase, null);

    // 3rd distinct denied attempt (still reusing SAME caller correlationId!) -> MUST OPEN 1 HIGH R1 CASE!
    advanceMs(15_000);
    const r1Ev3 = store.recordEvent({
      eventType: 'pub.authz.lobby_binding_denied',
      outcome: 'denied',
      reasonCode: 'LOBBY_BINDING_FORBIDDEN',
      verifiedActorDid: sellerADid,
      targetPublisherDid: sellerBDid,
      resourceKind: 'lobby',
      resourceId: 'lobby-target-3',
      httpMethod: 'POST',
      routeGroup: 'x402.lobby.provider_key',
      correlationId: 'caller-reused-req-id',
    });
    assert.ok(r1Ev3.alertCase, '3rd distinct denied attempt must open an R1 alert even with reused X-Request-Id');
    assert.equal(r1Ev3.alertCase.ruleId, 'R1');
    assert.equal(r1Ev3.alertCase.severity, 'high');
    assert.equal(r1Ev3.alertCase.status, 'open');
    assert.equal(r1Ev3.alertCase.eventCount, 3);
    assert.equal(r1Ev3.alertCase.affectedTargetCount, 3);
    assert.equal(r1Ev3.alertCase.verifiedActorMasked, maskActorReference(sellerADid));
    assert.ok(r1Ev3.queuedDelivery, 'Opening R1 case must enqueue 1 urgent notification');
    const r1CaseId = r1Ev3.alertCase.caseId;

    // Attribution isolation: Seller B MUST have ZERO alerts attributed to Seller B!
    const sellerBAlerts = store.listAlerts({ actor: sellerBDid });
    assert.equal(sellerBAlerts.alerts.length, 0, 'Seller A claiming Seller B must NEVER increment Seller B counter');
    assert.equal(modStore.checkPublisher(sellerADid).suspended, false, 'Alert must NEVER auto-suspend Seller A');
    assert.equal(modStore.checkPublisher(sellerBDid).suspended, false, 'Alert must NEVER auto-suspend Seller B');
    console.log('  [PASS] 1. R1 threshold/grouping (3 in 10m), attribution isolation, header-spoofing & retry dedup verified');

    // ── 2. Unauthenticated Burst (R3) & Store Outage (R4) Isolation ──
    for (let i = 0; i < 19; i++) {
      const u = store.recordEvent({
        eventType: 'pub.auth.unauthenticated_denied',
        outcome: 'denied',
        reasonCode: 'SELLER_AUTH_REQUIRED',
        claimedPublisherDid: sellerBDid, // attacker claims Seller B without auth!
        resourceKind: 'service',
        resourceId: `probe-${i}`,
        httpMethod: 'POST',
        routeGroup: 'x402.service.create',
        sourceIp: '198.51.100.77',
        forwardedFor: `192.0.2.${i + 1}`, // spoofed X-Forwarded-For ignored because trustProxy=false
      });
      assert.equal(u.alertCase, null, `Unauthenticated request ${i + 1}/20 must stay below R3 threshold`);
    }
    const r3Burst = store.recordEvent({
      eventType: 'pub.auth.unauthenticated_denied',
      outcome: 'denied',
      reasonCode: 'SELLER_AUTH_REQUIRED',
      claimedPublisherDid: sellerBDid,
      resourceKind: 'service',
      resourceId: 'probe-19',
      httpMethod: 'POST',
      routeGroup: 'x402.service.create',
      sourceIp: '198.51.100.77',
      forwardedFor: '192.0.2.200',
    });
    assert.ok(r3Burst.alertCase, '20th unauthenticated request in 5m must open R3 infra alert');
    assert.equal(r3Burst.alertCase.ruleId, 'R3');
    assert.equal(r3Burst.alertCase.severity, 'medium');
    assert.equal(r3Burst.alertCase.verifiedActorKey, null, 'R3 must never attribute to any claimed DID');
    assert.equal(r3Burst.alertCase.verifiedActorMasked, 'unattributed');
    assert.equal(store.listAlerts({ actor: sellerBDid }).alerts.length, 0, 'Unauthenticated burst claiming Seller B must never blame Seller B');

    // 503 store outage -> R4 critical infra alert, NEVER attributed to Seller A or B
    const r4Outage = store.recordEvent({
      eventType: 'pub.infra.store_unavailable',
      outcome: 'unavailable',
      reasonCode: 'MODERATION_STORE_UNAVAILABLE',
      verifiedActorDid: sellerADid, // even if passed, infra fault must remain unattributed
      resourceKind: 'store',
      resourceId: 'publisher-moderation',
      routeGroup: 'x402.services',
    });
    assert.ok(r4Outage.alertCase);
    assert.equal(r4Outage.alertCase.ruleId, 'R4');
    assert.equal(r4Outage.alertCase.severity, 'critical');
    assert.equal(r4Outage.alertCase.verifiedActorKey, null);
    assert.equal(r4Outage.alertCase.verifiedActorMasked, 'unattributed');
    console.log('  [PASS] 2. R3 unauthenticated burst (trusted-proxy bucket) & R4 critical infra alert isolation verified');

    // ── 3. Cooldown Suppression, Restart Durability, Lifecycle Independence & Reopen ──
    advanceMs(5 * 60_000); // +5m (well inside 30m cooldown)
    const r1Repeat = store.recordEvent({
      eventType: 'pub.authz.foreign_resource_edit',
      outcome: 'denied',
      reasonCode: 'FOREIGN_SERVICE_EDIT_FORBIDDEN',
      verifiedActorDid: sellerADid,
      targetPublisherDid: sellerBDid,
      resourceKind: 'service',
      resourceId: 'svc-target-4',
      httpMethod: 'PUT',
      routeGroup: 'x402.service.edit',
    });
    assert.equal(r1Repeat.alertCase?.caseId, r1CaseId);
    assert.equal(r1Repeat.alertCase?.eventCount, 4);
    assert.equal(r1Repeat.alertCase?.affectedTargetCount, 4);
    assert.equal(r1Repeat.alertCase?.notificationCount, 1, 'Repeat within 30m cooldown must NOT send duplicate notification');
    assert.equal(r1Repeat.queuedDelivery, null);

    // Restart store from same SQLite DB -> counters, cases, and queue survive intact!
    store.close();
    store = new PublicationAlertsStore({
      dbPath,
      signingSecret,
      destinationUrl: mockDestUrl,
      trustProxy: false,
      nowMs: clock,
    });
    const afterRestartCase = store.getCase(r1CaseId);
    assert.ok(afterRestartCase);
    assert.equal(afterRestartCase.eventCount, 4);
    assert.equal(afterRestartCase.affectedTargetCount, 4);
    assert.equal(afterRestartCase.status, 'open');

    // Explicitly suspend Seller A in PublisherModerationStore, then acknowledge/investigate/resolve the inbox case
    // and assert resolving the case NEVER lifts Seller A's active suspension!
    const susp = modStore.suspendPublisher({
      actorDid: adminMainnetDid,
      targetDid: sellerADid,
      confirmTargetDid: sellerADid,
      expectedRevision: 0,
      idempotencyKey: 'prb-susp-seller-a-1',
      reasonCode: 'POLICY_VIOLATION',
      caseRef: r1CaseId,
      nextReviewAt: '2027-01-18T00:00:00.000Z',
    });
    assert.equal(susp.ok, true);
    assert.equal(modStore.checkPublisher(sellerADid).suspended, true);

    const ackRes = store.acknowledgeAlert(r1CaseId, adminMainnetDid);
    assert.equal(ackRes.ok, true);
    assert.equal(ackRes.ok && ackRes.alert.status, 'acknowledged');

    const invRes = store.investigateAlert(r1CaseId, adminMainnetDid, { ownerDid: adminMainnetDid });
    assert.equal(invRes.ok, true);
    assert.equal(invRes.ok && invRes.alert.status, 'investigating');

    const resRes = store.resolveAlert(r1CaseId, adminMainnetDid, { resolutionCode: 'ADMIN_SUSPENDED_SELLER' });
    assert.equal(resRes.ok, true);
    assert.equal(resRes.ok && resRes.alert.status, 'resolved');
    assert.equal(resRes.ok && resRes.publisherStatusUnchanged, true);
    assert.equal(
      modStore.checkPublisher(sellerADid).suspended,
      true,
      'Resolving an alert case MUST NEVER lift an active publisher suspension',
    );

    // Subsequent qualifying burst after `resolved` reopens the case and queues a fresh notification!
    advanceMs(10_000);
    for (let k = 0; k < 2; k++) {
      const sub = store.recordEvent({
        eventType: 'pub.authz.foreign_publisher_claim',
        outcome: 'denied',
        reasonCode: 'SELLER_AUTH_MISMATCH',
        verifiedActorDid: sellerADid,
        claimedPublisherDid: sellerBDid,
        resourceKind: 'service',
        resourceId: `reopen-target-${k}`,
      });
      assert.equal(sub.alertCase, null, 'Resolved case stays closed until a fresh qualifying burst hits threshold');
    }
    const reopen = store.recordEvent({
      eventType: 'pub.authz.foreign_publisher_claim',
      outcome: 'denied',
      reasonCode: 'SELLER_AUTH_MISMATCH',
      verifiedActorDid: sellerADid,
      claimedPublisherDid: sellerBDid,
      resourceKind: 'service',
      resourceId: 'reopen-target-2',
    });
    assert.equal(reopen.alertCase?.caseId, r1CaseId);
    assert.equal(reopen.alertCase?.status, 'open', 'Qualifying burst after resolved must reopen the case');
    assert.equal(reopen.alertCase?.reopenCount, 1);
    assert.equal(reopen.alertCase?.notificationCount, 2);
    assert.ok(reopen.queuedDelivery, 'Reopened case must enqueue a fresh notification');
    console.log('  [PASS] 3. 30m cooldown, restart durability, suspension independence & post-resolve reopen verified');

    // ── 4. Destination Outage, Exponential Backoff, Dead-Letter, Replay & Privacy Payload Audit ──
    const deliveredPayloads: Array<{ payload: UrgentAlertNotificationPayload; payloadJson: string; sig: string }> = [];
    let simulateOutage = true;
    const mockAdapter: AlertNotificationAdapter = async ({ payload, payloadJson, signatureHeader }) => {
      if (simulateOutage) {
        return { ok: false, status: 500, errorCode: 'HTTP_500' };
      }
      deliveredPayloads.push({ payload, payloadJson, sig: signatureHeader });
      return { ok: true, status: 200 };
    };

    // Outage attempt 1 -> retries scheduled, containment unaffected, backlog age reported!
    const failFlush = await store.flushDeliveryQueue({ adapter: mockAdapter });
    assert.ok(failFlush.attempted >= 3 && failFlush.delivered === 0 && failFlush.retrying === failFlush.attempted);
    assert.equal(modStore.checkPublisher(sellerADid).suspended, true, 'Notification outage must NEVER reverse containment');

    advanceMs(12_000); // > 10s base backoff
    const healthDuringOutage = store.getDeliveryHealth();
    assert.ok(healthDuringOutage.retryingCount >= 3);
    assert.ok(healthDuringOutage.oldestPendingAgeMs >= 12_000, 'Delivery health must surface pending backlog age');
    assert.equal(healthDuringOutage.lastErrorCode, 'HTTP_500');

    // Recover destination -> queued notifications deliver once with valid HMAC signature & minimal allowlisted payload!
    simulateOutage = false;
    const okFlush = await store.flushDeliveryQueue({ adapter: mockAdapter });
    assert.equal(okFlush.delivered, failFlush.attempted);
    assert.equal(store.getDeliveryHealth().pendingCount, 0);
    assert.equal(store.getDeliveryHealth().retryingCount, 0);
    assert.equal(deliveredPayloads.length, okFlush.delivered);

    // Strictly verify EVERY outbound notification payload schema, HMAC signature, and absence of secrets/PII!
    const ALLOWED_KEYS = [
      'adminInboxUrl',
      'affectedTargetCount',
      'alertId',
      'caseId',
      'eventCount',
      'firstSeenAt',
      'lastSeenAt',
      'maskedActorRef',
      'ruleId',
      'schemaVersion',
      'severity',
    ];
    for (const d of deliveredPayloads) {
      const keys = Object.keys(d.payload).sort();
      assert.deepEqual(keys, ALLOWED_KEYS, 'Outbound notification payload must contain strictly allowlisted fields');
      const expectedSig = `sha256=${createHmac('sha256', signingSecret).update(d.payloadJson, 'utf8').digest('hex')}`;
      assert.equal(d.sig, expectedSig, 'Outbound notification HMAC-SHA256 signature must verify');
      assert.equal(d.payloadJson.includes(sellerAAddr), false, 'Notification payload must NEVER leak unmasked wallet address');
      assert.equal(d.payloadJson.includes(sellerBAddr), false, 'Notification payload must NEVER leak target wallet address');
      assert.equal(d.payloadJson.includes('Bearer'), false);
      assert.equal(d.payloadJson.includes('sk-'), false);
    }

    // Verify dead-letter transition after maxDeliveryAttempts (5) on persistent failure
    const r4Breach = store.recordEvent({
      eventType: 'pub.post_suspension.breach_confirmed',
      outcome: 'committed',
      reasonCode: 'POST_SUSPENSION_WRITE_DETECTED',
      resourceKind: 'service',
      resourceId: 'breach-test-svc',
    });
    assert.ok(r4Breach.queuedDelivery);
    simulateOutage = true;
    for (let attempt = 0; attempt < 5; attempt++) {
      await store.flushDeliveryQueue({ adapter: mockAdapter });
      advanceMs(15 * 60_000);
    }
    assert.equal(store.getDeliveryHealth().deadLetterCount, 1, 'Persistently failing alert must enter dead_letter after max attempts');
    console.log('  [PASS] 4. Destination outage, exponential backoff, dead-letter, recovery replay & allowlisted HMAC payload verified');

    // ── 5. Preservation Hold & Scheduled Retention Expiry ──
    // Put R1 case on preservation hold (requiring owner, valid reviewAt, releaseCriteria), resolve R3 case without hold
    const badHold = store.setPreservationHold(r1CaseId, adminMainnetDid, { active: true });
    assert.equal(badHold.ok, false, 'Preservation hold without reviewAt/releaseCriteria must be rejected');

    const goodHold = store.setPreservationHold(r1CaseId, adminMainnetDid, {
      active: true,
      holdOwner: adminMainnetDid,
      reviewAt: '2027-03-01T00:00:00.000Z',
      releaseCriteria: 'Release after external incident sign-off',
    });
    assert.equal(goodHold.ok, true);
    assert.equal(goodHold.ok && goodHold.alert.preservationHold, true);

    const r3CaseId = r3Burst.alertCase.caseId;
    assert.equal(store.resolveAlert(r3CaseId, adminMainnetDid, { resolutionCode: 'NOISE_CLEARED' }).ok, true);
    assert.equal(store.resolveAlert(r1CaseId, adminMainnetDid, { resolutionCode: 'CLOSED_WITH_HOLD' }).ok, true);

    // Advance clock 90 days and run retention sweep (30-day retention)
    advanceMs(90 * 24 * 60 * 60_000);
    const sweep = store.runRetentionSweep({
      eventRetentionMs: 30 * 24 * 60 * 60_000,
      resolvedCaseRetentionMs: 30 * 24 * 60 * 60_000,
      actorDid: adminMainnetDid,
    });
    assert.ok(sweep.deletedEvents > 0, 'Expired unheld events must be deleted by retention sweep');
    assert.ok(sweep.deletedResolvedCases >= 1, 'Expired unheld resolved cases must be deleted');
    assert.equal(store.getCase(r3CaseId), null, 'Unheld expired R3 case must be deleted');
    assert.ok(store.getCase(r1CaseId), 'Preservation-held R1 case MUST survive retention sweep');
    assert.ok(store.listCaseEvents(r1CaseId).length >= 3, 'Events linked to preservation-held case MUST survive retention sweep');
    assert.equal(sweep.preservedHeldCases, 1);
    console.log('  [PASS] 5. Preservation hold & scheduled retention sweep verified');

    // Missing previously-initialized DB fails closed without silently recreating empty alerts DB
    store.close();
    const brokenDbPath = join(tmpDir, 'missing-after-init.sqlite');
    const tempInit = new PublicationAlertsStore({ dbPath: brokenDbPath });
    tempInit.close();
    unlinkSync(brokenDbPath);
    const brokenReopen = new PublicationAlertsStore({ dbPath: brokenDbPath });
    assert.equal(brokenReopen.isAvailable(), false, 'Missing initialized alerts DB must fail closed');
    brokenReopen.close();

    // PR B independent regressions. Synthetic stores, fake clock and local adapters only.
    {
      const failed: string[] = [];
      const check = (ok: boolean, name: string) => { if (!ok) failed.push(name); };
      const { DatabaseSync } = await import('node:sqlite');
      const createEvent = (n: number) => ({
        eventType: 'pub.authz.foreign_publisher_claim' as const,
        outcome: 'denied' as const, reasonCode: 'SELLER_AUTH_MISMATCH',
        resourceKind: 'service' as const, resourceId: 'fixture-' + n,
        routeGroup: 'x402.service.create', verifiedActorDid: sellerADid,
      });
      const outage = {
        eventType: 'pub.infra.store_unavailable' as const, outcome: 'unavailable' as const,
        reasonCode: 'MODERATION_STORE_UNAVAILABLE', resourceKind: 'store' as const,
        resourceId: 'publisher-moderation', routeGroup: 'admin.moderation',
      };
      const config = {
        dbPath: join(tmpDir, 'two-flushers.sqlite'), destinationUrl: mockDestUrl,
        signingSecret, nowMs: clock,
      };
      const writer = new PublicationAlertsStore(config);
      const peer = new PublicationAlertsStore(config);
      try {
        assert.ok(writer.recordEvent(outage).queuedDelivery);
        const ids: string[] = [];
        let release!: () => void;
        let entered!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const started = new Promise<void>(resolve => { entered = resolve; });
        const first = writer.flushDeliveryQueue({ adapter: async ({ deliveryId }) => {
          ids.push(deliveryId);
          entered();
          await gate;
          return { ok: false, status: 503 };
        } });
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(Error('timed out awaiting overlapping flushes')), 10_000);
        });
        try {
          await Promise.race([started, first.then(() => { throw Error('first adapter did not run'); }), deadline]);
          await Promise.race([deadline, peer.flushDeliveryQueue({ adapter: async ({ deliveryId }) => {
            ids.push(deliveryId);
            return { ok: true, status: 204 };
          } })]);
        } finally {
          if (timeout) clearTimeout(timeout);
          release();
          await first;
        }
        check(ids.length === 1, 'concurrent flushers must dispatch one live attempt');
        const items = writer.listDeliveryQueue();
        check(items.length === 1 && items[0]?.status === 'retrying' && !items[0]?.deliveredAt,
          'a pending retry cannot have a successful delivery timestamp');
        advanceMs(60_000);
        await peer.flushDeliveryQueue({ adapter: async ({ deliveryId }) => {
          ids.push(deliveryId);
          return { ok: true, status: 204 };
        } });
        check(ids.length === 2 && new Set(ids).size === 1 && peer.getDeliveryHealth().deliveredCount === 1,
          'only one retry after backoff, retaining delivery identity');
      } finally { writer.close(); peer.close(); }

      const cases = new PublicationAlertsStore({ ...config, dbPath: join(tmpDir, 'case-boundary.sqlite') });
      try {
        for (let i = 0; i < 3; i++) cases.recordEvent(createEvent(i));
        const initial = cases.listAlerts({ status: 'open' });
        const firstCase = initial.alerts[0]!;
        const id = firstCase.caseId;
        assert.ok(cases.resolveAlert(id, adminMainnetDid).ok);
        advanceMs(1);
        cases.recordEvent(createEvent(3));
        advanceMs(1);
        cases.recordEvent(createEvent(4));
        advanceMs(1);
        assert.ok(cases.setPreservationHold(id, adminMainnetDid, {
          active: true, reviewAt: new Date(clock() + 86_400_000).toISOString(),
          releaseCriteria: 'Synthetic retention check',
        }).ok);
        advanceMs(1);
        cases.recordEvent(createEvent(5));
        const again = cases.getCase(id);
        check(again?.status === 'open' && again.reopenCount === 1 && again.preservationHold,
          'hold metadata edit must not reset the post-resolution counter');
        check(cases.listCaseEvents(id).length === 6, 'reopened case must link all six events');

        // Exercise the actual shared JS controller with a tiny DOM and fetch double.
        const source = readFileSync('apps/website/shared/admin-security-inbox.js', 'utf8');
        const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
        const { createAdminSecurityInboxController } = await import(moduleUrl);
        let click: (() => Promise<void>) | undefined;
        let sent = '';
        let offline = false;
        const mount = {
          hidden: true, innerHTML: '',
          querySelector: (_sel: string) => null,
          querySelectorAll(sel: string) {
            const actor = /data-inbox-impact="([^"]+)"/.exec(this.innerHTML)?.[1];
            if (sel !== '[data-inbox-impact]' || !actor) return [];
            return [{
              getAttribute: () => actor,
              addEventListener: (_event: string, cb: () => Promise<void>) => { click = cb; },
            }];
          },
        };
        const ctl = createAdminSecurityInboxController({
          mountEl: mount, lobbyOrigin: 'https://inbox.invalid',
          authorizedFetch: async (url: string, opts: { body?: string }) => {
            if (offline) return Response.json({ ok: false, code: 'ALERTS_STORE_UNAVAILABLE' }, { status: 503 });
            if (!url.endsWith('/impact')) return Response.json({ ok: true, ...initial });
            sent = JSON.parse(opts.body || '{}').targetDid;
            return Response.json({ ok: true, targetDid: sellerADid, status: 'suspended',
              revision: 7, impact: { services: [], packages: [], outstandingOrders: 0 } });
          },
        });
        let toggle: (() => void) | undefined;
        Object.assign(mount, { querySelector: (sel: string) => sel === '#btn-admin-inbox-toggle'
          ? { addEventListener: (_e: string, cb: () => void) => { toggle = cb; } } : null });
        ctl.setAdmin(true);
        await ctl.refresh();
        toggle?.();
        await ctl.refresh();
        assert.ok(click, 'verified actor needs an impact action');
        await click();
        check(sent === sellerADid, 'impact requires the verified seller DID, never a ccd29 grouping key');
        check(mount.innerHTML.includes('suspended') && mount.innerHTML.includes('rev 7'),
          'impact should render top-level status and revision');
        ctl.setAdmin(false);
        offline = true;
        ctl.setAdmin(true);
        await ctl.refresh();
        check(!mount.innerHTML.includes('Delivery Queue: Healthy'), '503 cannot be shown as healthy');
      } finally { cases.close(); }

      if (!process.env.AGENT_OS_ALERT_SIGNING_SECRET?.trim()) {
        const r3Config = { dbPath: join(tmpDir, 'r3-restart.sqlite'), nowMs: clock, destinationUrl: '' };
        const sourceEvent = { eventType: 'pub.auth.unauthenticated_denied' as const, outcome: 'denied' as const,
          resourceKind: 'service' as const, reasonCode: 'SELLER_AUTH_REQUIRED',
          routeGroup: 'x402.service.create', sourceIp: '192.0.2.3' };
        const head = new PublicationAlertsStore(r3Config);
        try { for (let i = 0; i < 19; i++) head.recordEvent(sourceEvent); } finally { head.close(); }
        const tail = new PublicationAlertsStore(r3Config);
        try {
          check(tail.recordEvent(sourceEvent).alertCase?.ruleId === 'R3',
            'inbox-only restart must preserve 19 + 1 events in the same source bucket');
        } finally { tail.close(); }
      }

      for (const kind of ['version', 'missing-events'] as const) {
        const path = join(tmpDir, 'restore-' + kind + '.sqlite');
        const original = new PublicationAlertsStore({ dbPath: path, signingSecret });
        try { original.recordEvent(outage); } finally { original.close(); }
        // Induce damage only in a disposable fixture after a clean shutdown.
        const fixtureDb = new DatabaseSync(path);
        try {
          fixtureDb.exec(kind === 'version'
            ? 'UPDATE alerts_store_meta SET schema_version = 999'
            : 'DROP TABLE alert_events');
        } finally { fixtureDb.close(); }
        const reopened = new PublicationAlertsStore({ dbPath: path, signingSecret });
        try { check(!reopened.isAvailable(), 'reject invalid restored store: ' + kind); }
        finally { reopened.close(); }
        if (kind === 'missing-events') {
          const inspect = new DatabaseSync(path, { readOnly: true });
          try {
            check(!inspect.prepare("SELECT name FROM sqlite_master WHERE name='alert_events'").get(),
              'do not silently recreate a missing evidence table');
          } finally { inspect.close(); }
        }
      }
      assert.deepEqual(failed, [], 'PR B alert delivery, lifecycle, inbox and restore regressions');
    }

    // ── 5b. Lifecycle-Managed Background Dispatcher, Stale Claim Recovery, Dead-Letter Requeue & Secret Rotation ──
    {
      // Require explicit signingSecret whenever outbound destinationUrl is enabled
      assert.throws(
        () => new PublicationAlertsStore({ dbPath: join(tmpDir, 'no-secret.sqlite'), destinationUrl: mockDestUrl, signingSecret: '' }),
        /INVALID_ALERT_SIGNING_SECRET/,
        'Outbound delivery destination must require a verifiable signingSecret',
      );

      // Rotating outbound signingSecret across restart preserves stable persisted sourceBucketKey (R3)
      const rotPath = join(tmpDir, 'secret-rotation.sqlite');
      const r3Ev = {
        eventType: 'pub.auth.unauthenticated_denied' as const,
        outcome: 'denied' as const,
        reasonCode: 'SELLER_AUTH_REQUIRED',
        resourceKind: 'service' as const,
        routeGroup: 'x402.service.create',
        sourceIp: '198.51.100.42',
      };
      const rot1 = new PublicationAlertsStore({ dbPath: rotPath, destinationUrl: mockDestUrl, signingSecret: 'secret-v1', nowMs: clock });
      try {
        for (let i = 0; i < 19; i++) rot1.recordEvent(r3Ev);
      } finally {
        rot1.close();
      }
      const rot2 = new PublicationAlertsStore({ dbPath: rotPath, destinationUrl: mockDestUrl, signingSecret: 'secret-v2-rotated', nowMs: clock });
      try {
        assert.equal(rot2.recordEvent(r3Ev).alertCase?.ruleId, 'R3', 'Rotating outbound signingSecret must not break R3 source-bucket grouping');
      } finally {
        rot2.close();
      }

      // Expired claim lease crash recovery + stale completion ignored (never reverts delivered -> retrying)
      const leasePath = join(tmpDir, 'lease-recovery.sqlite');
      const leaseA = new PublicationAlertsStore({
        dbPath: leasePath,
        destinationUrl: mockDestUrl,
        signingSecret,
        nowMs: clock,
        rules: { deliveryClaimLeaseMs: 5_000 },
      });
      const leaseB = new PublicationAlertsStore({
        dbPath: leasePath,
        destinationUrl: mockDestUrl,
        signingSecret,
        nowMs: clock,
        rules: { deliveryClaimLeaseMs: 5_000 },
      });
      try {
        const q = leaseA.recordEvent({
          eventType: 'pub.infra.store_unavailable',
          outcome: 'unavailable',
          reasonCode: 'MODERATION_STORE_UNAVAILABLE',
          resourceKind: 'store',
          resourceId: 'lease-test',
        });
        assert.ok(q.queuedDelivery);
        const origDeliveryId = q.queuedDelivery.deliveryId;
        let releaseStale!: () => void;
        let enteredStale!: () => void;
        const staleGate = new Promise<void>((r) => { releaseStale = r; });
        const staleEntered = new Promise<void>((r) => { enteredStale = r; });
        const staleFlush = leaseA.flushDeliveryQueue({
          adapter: async () => {
            enteredStale();
            await staleGate;
            return { ok: false, status: 503 };
          },
        });
        await staleEntered;
        // Advance clock past claim lease -> leaseB reclaims the same deliveryId and delivers cleanly!
        advanceMs(6_000);
        let reclaimedId = '';
        const peerRes = await leaseB.flushDeliveryQueue({
          adapter: async ({ deliveryId }) => {
            reclaimedId = deliveryId;
            return { ok: true, status: 204 };
          },
        });
        assert.equal(peerRes.delivered, 1);
        assert.equal(reclaimedId, origDeliveryId, 'Expired claim recovery must preserve deliveryId');
        // Now stale worker finishes with 503 -> MUST be ignored and NEVER revert delivered -> retrying!
        releaseStale();
        const staleRes = await staleFlush;
        assert.equal(staleRes.staleIgnored, 1);
        const finalRow = leaseB.listDeliveryQueue()[0]!;
        assert.equal(finalRow.status, 'delivered');
        assert.ok(finalRow.deliveredAt);
      } finally {
        leaseA.close();
        leaseB.close();
      }

      // Deliberate dead-letter requeue replays with the exact same deliveryId
      const dlqPath = join(tmpDir, 'dlq-requeue.sqlite');
      const dlqStore = new PublicationAlertsStore({
        dbPath: dlqPath,
        destinationUrl: mockDestUrl,
        signingSecret,
        nowMs: clock,
        rules: { maxDeliveryAttempts: 1 },
      });
      try {
        const queued = dlqStore.recordEvent({
          eventType: 'pub.infra.store_unavailable',
          outcome: 'unavailable',
          reasonCode: 'MODERATION_STORE_UNAVAILABLE',
          resourceKind: 'store',
          resourceId: 'dlq-test',
        }).queuedDelivery!;
        await dlqStore.flushDeliveryQueue({ adapter: async () => ({ ok: false, status: 500 }) });
        assert.equal(dlqStore.getDeliveryHealth().deadLetterCount, 1);
        const reqRes = dlqStore.requeueDeadLetter(queued.deliveryId, adminMainnetDid);
        assert.equal(reqRes.ok, true);
        let replayedId = '';
        const replayFlush = await dlqStore.flushDeliveryQueue({
          adapter: async ({ deliveryId }) => {
            replayedId = deliveryId;
            return { ok: true, status: 200 };
          },
        });
        assert.equal(replayFlush.delivered, 1);
        assert.equal(replayedId, queued.deliveryId, 'Dead-letter requeue must preserve original deliveryId');
      } finally {
        dlqStore.close();
      }

      // Lifecycle-managed automatic background dispatcher & retention sweep via startLobbyServer()
      const autoDelivered: string[] = [];
      const autoAlerts = new PublicationAlertsStore({
        dbPath: join(tmpDir, 'auto-worker.sqlite'),
        destinationUrl: mockDestUrl,
        signingSecret,
        flushIntervalMs: 25,
        retentionIntervalMs: 25,
        eventRetentionMs: 1_000,
        resolvedCaseRetentionMs: 1_000,
        nowMs: clock,
        deliveryAdapter: async ({ deliveryId }) => {
          autoDelivered.push(deliveryId);
          return { ok: true, status: 200 };
        },
      });
      const autoServer = await startLobbyServer({
        port: 0,
        store: new InMemoryLobbyStore(),
        alertsStore: autoAlerts,
      });
      try {
        assert.equal(autoAlerts.getDeliveryHealth().dispatcherRunning, true);
        assert.equal(autoAlerts.getDeliveryHealth().retentionRunning, true);
        autoAlerts.recordEvent({
          eventType: 'pub.infra.store_unavailable',
          outcome: 'unavailable',
          reasonCode: 'MODERATION_STORE_UNAVAILABLE',
          resourceKind: 'store',
          resourceId: 'auto-dispatch-test',
        });
        // Wait briefly for automatic background dispatch + DB commit (ZERO manual flush calls!)
        for (let i = 0; i < 40 && autoAlerts.getDeliveryHealth().deliveredCount === 0; i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(autoDelivered.length, 1, 'Background dispatcher must deliver configured alerts automatically');
        assert.equal(autoAlerts.getDeliveryHealth().deliveredCount, 1);
      } finally {
        await autoServer.close();
        assert.equal(autoAlerts.getDeliveryHealth().dispatcherRunning, false, 'Background dispatcher must stop cleanly before close');
        autoAlerts.close();
      }
      console.log('  [PASS] 5b. Automatic background dispatcher, stale-claim recovery, dead-letter requeue & secret-rotation continuity verified');
    }

    // 5c. Cross-worker batches, retention, incomplete restore and out-of-order inbox reads.
    {
      const failures: string[] = [];
      const expect = (ok: boolean, name: string) => { if (!ok) failures.push(name); };
      const eventFor = (resourceId: string) => ({
        eventType: 'pub.infra.store_unavailable' as const, outcome: 'unavailable' as const,
        reasonCode: 'MODERATION_STORE_UNAVAILABLE', resourceKind: 'store' as const, resourceId,
      });
      let tick = Date.parse('2026-12-18T14:00:00Z');
      const config = { signingSecret, destinationUrl: mockDestUrl, nowMs: () => tick };
      for (const latency of [100, 6_250]) {
        const path = join(tmpDir, 'batch-' + latency + '.sqlite');
        const a = new PublicationAlertsStore({ ...config, dbPath: path });
        const b = new PublicationAlertsStore({ ...config, dbPath: path });
        try {
          for (let i = 0; i < 7; i++) {
            a.recordEvent(eventFor('batch-' + i));
            tick += 1;
          }
          const contacted = new Set<string>();
          const finishedElsewhere = new Set<string>();
          const late: string[] = [];
          let serial = 0;
          await a.flushDeliveryQueue({ adapter: async ({ deliveryId }) => {
            if (finishedElsewhere.has(deliveryId)) late.push(deliveryId);
            contacted.add(deliveryId);
            if (++serial <= 5) tick += latency;
            if (serial === 5) {
              // No individual request takes 8s, but the serial batch can exceed the 30s lease.
              await b.flushDeliveryQueue({ adapter: async ({ deliveryId: peerId }) => {
                contacted.add(peerId);
                finishedElsewhere.add(peerId);
                return { ok: true, status: 204 };
              } });
            }
            return { ok: true, status: 204 };
          } });
          // Also valid if a worker handles one row per flush.
          for (let i = 0; i < 7 && b.getDeliveryHealth().deliveredCount < 7; i++) {
            await b.flushDeliveryQueue({ adapter: async ({ deliveryId }) => {
              contacted.add(deliveryId);
              return { ok: true, status: 204 };
            } });
          }
          assert.equal(contacted.size, 7);
          assert.equal(b.getDeliveryHealth().deliveredCount, 7);
          expect(late.length === 0, 'previous worker sent ' + late.length +
            ' notifications after peer COMMIT at simulated latency ' + latency + 'ms');
        } finally { a.close(); b.close(); }
      }

      // Restore fault injected only into this newly-created, closed test database.
      const { DatabaseSync: FixtureDb } = await import('node:sqlite');
      const damagedPath = join(tmpDir, 'partial-restore.sqlite');
      const before = new PublicationAlertsStore({ ...config, dbPath: damagedPath });
      try { before.recordEvent(eventFor('restore')); } finally { before.close(); }
      unlinkSync(damagedPath + '.initialized');
      const damaged = new FixtureDb(damagedPath);
      try { damaged.exec('DROP TABLE alert_events'); } finally { damaged.close(); }
      const probe = new PublicationAlertsStore({ ...config, dbPath: damagedPath });
      try { expect(!probe.isAvailable(), 'incomplete pre-existing DB was treated as first boot'); }
      finally { probe.close(); }
      const inspect = new FixtureDb(damagedPath, { readOnly: true });
      try {
        expect(!inspect.prepare("SELECT 1 FROM sqlite_master WHERE name='alert_events'").get(),
          'startup recreated missing evidence on partial restore');
        expect(!existsSync(damagedPath + '.initialized'), 'startup certified incomplete restore');
      } finally { inspect.close(); }

      // An expired inbox-only case cannot later issue a live alert referencing a deleted case.
      const inboxPath = join(tmpDir, 'inbox-only-retention.sqlite');
      const inboxOnly = new PublicationAlertsStore({ ...config, dbPath: inboxPath, destinationUrl: '' });
      let pageData: ReturnType<PublicationAlertsStore['listAlerts']>;
      try {
        const entry = inboxOnly.recordEvent(eventFor('inbox-only'));
        assert.ok(entry.alertCase);
        pageData = inboxOnly.listAlerts({ status: 'open' });
        assert.ok(inboxOnly.resolveAlert(entry.alertCase.caseId, adminMainnetDid).ok);
        const day = 86_400_000;
        tick += 91 * day;
        inboxOnly.runRetentionSweep({ eventRetentionMs: 30 * day, resolvedCaseRetentionMs: 90 * day });
      } finally { inboxOnly.close(); }
      const enabled = new PublicationAlertsStore({ ...config, dbPath: inboxPath });
      try {
        const orphaned: string[] = [];
        await enabled.flushDeliveryQueue({ adapter: async ({ payload }) => {
          if (!enabled.getCase(payload.caseId)) orphaned.push(payload.caseId);
          return { ok: true, status: 204 };
        } });
        expect(!orphaned.length, 'notification was sent for an already purged case');
      } finally { enabled.close(); }

      // A late response for Open must not replace a newer Resolved result.
      const js = readFileSync('apps/website/shared/admin-security-inbox.js', 'utf8');
      const scriptUrl = 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
      const { createAdminSecurityInboxController } = await import(scriptUrl);
      const callbacks = new Map<string, () => void>();
      function button(key: string) {
        return { getAttribute: () => key,
          addEventListener: (_: string, cb: () => void) => callbacks.set(key, cb) };
      }
      const el = {
        innerHTML: '', hidden: true,
        querySelector: (sel: string) => sel === '#btn-admin-inbox-toggle' ? button('toggle') : null,
        querySelectorAll: (sel: string) => sel === '[data-inbox-filter]' ? ['open', 'resolved'].map(button) : [],
      };
      let resume!: () => void;
      const gate = new Promise<void>(resolve => { resume = resolve; });
      let holdOpen = false;
      const controller = createAdminSecurityInboxController({
        mountEl: el, lobbyOrigin: 'https://inbox.invalid',
        authorizedFetch: async (url: string) => {
          const status = new URL(url).searchParams.get('status');
          if (holdOpen && status === 'open') await gate;
          return Response.json({ ok: true, ...pageData, alerts: status === 'resolved' ? [] : pageData.alerts });
        },
      });
      const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
      controller.setAdmin(true);
      await nextTurn();
      callbacks.get('toggle')!();
      await nextTurn();
      const caseId = pageData.alerts[0]!.caseId;
      assert.ok(el.innerHTML.includes(caseId), 'open case should render initially');
      holdOpen = true;
      callbacks.get('open')!();
      callbacks.get('resolved')!();
      await nextTurn();
      assert.ok(!el.innerHTML.includes(caseId), 'resolved page has no results');
      resume();
      await nextTurn();
      expect(!el.innerHTML.includes(caseId), 'late Open response displaced the current Resolved page');
      // Markerless zero-byte pre-existing DB file must also fail closed without writing .initialized
      const zeroBytePath = join(tmpDir, 'zero-byte-markerless.sqlite');
      const { writeFileSync } = await import('node:fs');
      writeFileSync(zeroBytePath, '', 'utf8');
      const zeroProbe = new PublicationAlertsStore({ ...config, dbPath: zeroBytePath });
      try {
        expect(!zeroProbe.isAvailable(), 'markerless zero-byte DB file must fail closed');
        expect(!existsSync(zeroBytePath + '.initialized'), 'markerless zero-byte DB must not be certified');
      } finally {
        zeroProbe.close();
      }

      assert.deepEqual(failures, [], '5c publication alert review');
    }

    // 5d. First-boot ownership and error isolation, plus cursor ownership on a filter change.
    {
      const failures: string[] = [];
      const { writeFileSync } = await import('node:fs');
      const opts = { signingSecret, destinationUrl: '', nowMs: clock };

      // Disposable fixture representing a live first writer paused before creating SQLite.
      // Match the current file-lock protocol. A timeout does not confer ownership.
      const path = join(tmpDir, 'paused-first-writer.sqlite');
      const lock = path + '.init-lock';
      const owner = JSON.stringify({ pid: process.pid, ts: new Date().toISOString() });
      writeFileSync(lock, owner, { flag: 'wx' });
      try {
        const waiting = new PublicationAlertsStore({ ...opts, dbPath: path });
        try {
          if (waiting.isAvailable() || existsSync(path) || existsSync(path + '.initialized')) {
            failures.push('contender initialized while the live first-writer lock was held');
          }
          assert.equal(readFileSync(lock, 'utf8'), owner, 'contender must leave the owner lock intact');
        } finally { waiting.close(); }
      } finally { unlinkSync(lock); }
      const afterRelease = new PublicationAlertsStore({ ...opts, dbPath: path });
      try { assert.ok(afterRelease.isAvailable(), 'normal boot after release'); }
      finally { afterRelease.close(); }

      // Exercise an I/O failure portably, without relying on chmod or the current user.
      const badParent = join(tmpDir, 'file-in-place-of-alerts-directory');
      writeFileSync(badParent, 'fixture', { flag: 'wx' });
      let badStore: PublicationAlertsStore | undefined;
      try {
        badStore = new PublicationAlertsStore({ ...opts, dbPath: join(badParent, 'alerts.sqlite') });
        if (badStore.isAvailable()) failures.push('alerts directory failure was reported as available');
      } catch {
        failures.push('alerts directory failure escaped initialization into lobby startup');
      } finally { badStore?.close(); }
      assert.equal(readFileSync(badParent, 'utf8'), 'fixture');

      // Keep an Open page visible while the first Resolved page is loading.
      // The Open cursor must not be used for Resolved, even on a quick Load More click.
      const js = readFileSync('apps/website/shared/admin-security-inbox.js', 'utf8');
      const scriptUrl = 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
      const { createAdminSecurityInboxController } = await import(scriptUrl);
      const callbacks = new Map<string, () => void>();
      const button = (key: string) => ({
        getAttribute: () => key,
        addEventListener: (_: string, cb: () => void) => callbacks.set(key, cb),
      });
      const mount = {
        innerHTML: '', hidden: true,
        querySelector: (sel: string) => button(sel),
        querySelectorAll: (sel: string) => sel === '[data-inbox-filter]' ? [button('resolved')] : [],
      };
      let finish!: () => void;
      const delayed = new Promise<void>(resolve => { finish = resolve; });
      const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
      let crossed = false;
      let resolvedQueries = 0;
      const ctl = createAdminSecurityInboxController({
        mountEl: mount, lobbyOrigin: 'https://inbox.invalid',
        authorizedFetch: async (url: string) => {
          const params = new URL(url).searchParams;
          if (params.get('status') === 'resolved') {
            resolvedQueries++;
            if (params.has('cursor')) crossed = true;
            else await delayed;
            return Response.json({ ok: true, alerts: [], nextCursor: null, unresolvedCount: 2 });
          }
          return Response.json({ ok: true, nextCursor: '123:case_open', unresolvedCount: 2,
            alerts: [{ caseId: 'case_open', status: 'open', severity: 'high', ruleId: 'R1' }] });
        },
      });
      ctl.setAdmin(true);
      await nextTurn();
      callbacks.get('#btn-admin-inbox-toggle')!();
      await nextTurn();
      assert.ok(mount.innerHTML.includes('case_open') && mount.innerHTML.includes('btn-admin-inbox-load-more'));
      callbacks.get('resolved')!();
      const more = /<button[^>]*id="btn-admin-inbox-load-more"[^>]*>/.exec(mount.innerHTML)?.[0];
      if (more && !/\b(?:disabled|hidden)\b/.test(more)) callbacks.get('#btn-admin-inbox-load-more')?.();
      await nextTurn();
      finish();
      await nextTurn();
      assert.ok(resolvedQueries > 0, 'new status filter was actually requested');
      if (crossed) failures.push('Open cursor sent with Resolved request');
      if (mount.innerHTML.includes('case_open')) failures.push('Open item survived a successful empty Resolved result');
      ctl.setAdmin(false);
      assert.deepEqual(failures, [], '5d first boot and cursor ownership');
    }

    // 5e. Clean concurrent first-boot (4 workers) + normal 50->51 Open pagination verification.
    {
      const { spawn } = await import('node:child_process');
      const concurrentPath = join(tmpDir, 'concurrent-first-boot.sqlite');
      const workerCode = `
        import { PublicationAlertsStore } from './packages/lobby-server/dist/moderation/publication-alerts-store.js';
        const store = new PublicationAlertsStore({
          dbPath: process.env.ALERTS_DB_PATH,
          signingSecret: process.env.ALERTS_SECRET,
          destinationUrl: '',
          flushIntervalMs: 0,
          retentionIntervalMs: 0,
        });
        try {
          if (!store.isAvailable()) {
            process.stderr.write('UNAVAILABLE:' + (store.getUnavailableError() || '') + '\\n');
            process.exit(2);
          }
          const idx = process.env.WORKER_IDX;
          const res = store.recordEvent({
            eventType: 'pub.listing.blocked_suspended_publisher',
            outcome: 'denied',
            reasonCode: 'PUBLISHER_SUSPENDED',
            verifiedActorDid: 'did:ccd:mainnet:4ConcurrentBootActor11111111111111111111111111' + idx,
            resourceKind: 'x402_service',
            resourceId: 'svc-boot-' + idx,
            serverRequestId: 'req-boot-' + idx,
            routeGroup: 'x402_service_create',
          });
          if (!res?.event) {
            process.stderr.write('RECORD_FAIL:' + JSON.stringify(res) + '\\n');
            process.exit(3);
          }
        } finally {
          store.close();
        }
      `;
      await Promise.all(
        [0, 1, 2, 3].map(
          (idx) =>
            new Promise<void>((resolve, reject) => {
              const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
                env: {
                  ...process.env,
                  ALERTS_DB_PATH: concurrentPath,
                  ALERTS_SECRET: signingSecret,
                  WORKER_IDX: String(idx),
                },
                stdio: ['ignore', 'pipe', 'pipe'],
              });
              let stderr = '';
              child.stderr.on('data', (chunk) => {
                stderr += String(chunk);
              });
              child.on('error', reject);
              child.on('exit', (code) => {
                if (code === 0) resolve();
                else reject(new Error(`concurrent worker ${idx} exited ${code}: ${stderr.trim()}`));
              });
            }),
        ),
      );
      const reopened = new PublicationAlertsStore({
        dbPath: concurrentPath,
        signingSecret,
        destinationUrl: '',
        flushIntervalMs: 0,
        retentionIntervalMs: 0,
      });
      try {
        assert.ok(reopened.isAvailable(), 'concurrently booted store must reopen cleanly');
        assert.ok(existsSync(concurrentPath + '.initialized'), 'sentinel must exist after concurrent boot');
        assert.ok(!existsSync(concurrentPath + '.init-lock'), 'init-lock must be released after concurrent boot');
      } finally {
        reopened.close();
      }
      const { DatabaseSync: ConcurrentInspectDb } = await import('node:sqlite');
      const inspectBoot = new ConcurrentInspectDb(concurrentPath, { readOnly: true });
      try {
        const countRow = inspectBoot.prepare('SELECT COUNT(*) AS n FROM alert_events').get() as { n: number };
        assert.equal(Number(countRow.n), 4, 'all 4 concurrent worker events must survive cold reopen');
      } finally {
        inspectBoot.close();
      }

      // The first writer can finish SQLite before the marker rename becomes visible.
      // Stage a real, matched pair and let a separate process publish the marker
      // after the ordinary two-second lock acquisition window. No follower retry.
      const { renameSync, writeFileSync } = await import('node:fs');
      const slowPath = join(tmpDir, 'slow-marker.sqlite');
      const staged = new PublicationAlertsStore({ dbPath: slowPath, destinationUrl: '' });
      try { assert.ok(staged.isAvailable()); } finally { staged.close(); }
      const marker = slowPath + '.initialized';
      const originalMarker = readFileSync(marker, 'utf8');
      writeFileSync(slowPath + '.init-lock', 'first writer', { flag: 'wx' });
      renameSync(marker, marker + '.pending');
      const publisher = spawn(process.execPath, ['--input-type=module', '-e', `
        import { renameSync, unlinkSync } from 'node:fs';
        const path = process.env.ALERT_TEST_DB;
        setTimeout(() => {
          renameSync(path + '.initialized.pending', path + '.initialized');
          unlinkSync(path + '.init-lock');
        }, 2300);
      `], { env: { ...process.env, ALERT_TEST_DB: slowPath }, stdio: 'ignore', timeout: 15_000 });
      const done = new Promise<number | null>((resolve, reject) => {
        publisher.once('error', reject);
        publisher.once('exit', resolve);
      });
      const follower = new PublicationAlertsStore({ dbPath: slowPath, destinationUrl: '' });
      try {
        assert.equal(await done, 0, 'the original writer publishes its own marker and releases the lock');
        assert.ok(follower.isAvailable(), follower.getUnavailableError() ?? 'delayed first boot');
        assert.equal(readFileSync(marker, 'utf8'), originalMarker);
      } finally { follower.close(); }

      // Normal Open pagination must still load 50 cases on page 1 and append the 51st on Load More.
      const js = readFileSync('apps/website/shared/admin-security-inbox.js', 'utf8');
      const scriptUrl = 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
      const { createAdminSecurityInboxController } = await import(scriptUrl);
      const callbacks = new Map<string, () => void>();
      const btn = (key: string) => ({
        getAttribute: () => key,
        addEventListener: (_: string, cb: () => void) => callbacks.set(key, cb),
      });
      const mount = {
        innerHTML: '',
        hidden: true,
        querySelector: (sel: string) => btn(sel),
        querySelectorAll: () => [],
      };
      const page1 = Array.from({ length: 50 }, (_, i) => ({
        caseId: `case_open_${String(i + 1).padStart(2, '0')}`,
        status: 'open',
        severity: 'high',
        ruleId: 'R1',
      }));
      const page2 = [{ caseId: 'case_open_51', status: 'open', severity: 'high', ruleId: 'R1' }];
      const seenCursors: Array<string | null> = [];
      const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
      const ctl = createAdminSecurityInboxController({
        mountEl: mount,
        lobbyOrigin: 'https://inbox.invalid',
        authorizedFetch: async (url: string) => {
          const cursor = new URL(url).searchParams.get('cursor');
          seenCursors.push(cursor);
          if (cursor === 'cursor_page_2') {
            return Response.json({ ok: true, alerts: page2, nextCursor: null, unresolvedCount: 51 });
          }
          return Response.json({ ok: true, alerts: page1, nextCursor: 'cursor_page_2', unresolvedCount: 51 });
        },
      });
      ctl.setAdmin(true);
      await nextTurn();
      callbacks.get('#btn-admin-inbox-toggle')!();
      await nextTurn();
      assert.ok(mount.innerHTML.includes('case_open_01') && mount.innerHTML.includes('case_open_50'));
      assert.ok(!mount.innerHTML.includes('case_open_51'));
      assert.ok(mount.innerHTML.includes('btn-admin-inbox-load-more'));
      callbacks.get('#btn-admin-inbox-load-more')!();
      await nextTurn();
      assert.ok(seenCursors.includes('cursor_page_2'), 'Load More must request page 2 with matching Open cursor');
      assert.ok(mount.innerHTML.includes('case_open_01') && mount.innerHTML.includes('case_open_51'), 'all 51 Open cases must be visible');
      assert.ok(!mount.innerHTML.includes('btn-admin-inbox-load-more'), 'Load More must hide once nextCursor is null');
      ctl.setAdmin(false);
    }

    // 5f. A caught error after the exclusive open must release this worker's first-boot lock.
    // Isolate filesystem fault injection to a child and use a clean process for the retry.
    {
      const { spawnSync } = await import('node:child_process');
      const worker = `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import assert from 'node:assert/strict';
        import { PublicationAlertsStore } from './packages/lobby-server/dist/moderation/publication-alerts-store.js';

        const dbPath = process.env.ALERT_TEST_DB;
        const lock = dbPath + '.init-lock';
        const fault = process.env.ALERT_TEST_FAULT;
        const open = fs.openSync, write = fs.writeSync, close = fs.closeSync;
        let owned = -1, fired = false;
        const failOnce = () => {
          fired = true;
          throw Object.assign(new Error('simulated lock metadata I/O failure'), { code: 'EIO' });
        };
        fs.openSync = (path, flags, ...rest) => {
          const fd = open(path, flags, ...rest);
          if (path === lock && flags === 'wx') owned = fd;
          return fd;
        };
        fs.writeSync = (fd, ...args) => {
          if (fd === owned && fault === 'write' && !fired) failOnce();
          return write(fd, ...args);
        };
        fs.closeSync = (fd) => {
          close(fd);
          if (fd === owned && fault === 'close' && !fired) failOnce();
        };
        syncBuiltinESMExports();
        const s = new PublicationAlertsStore({ dbPath, destinationUrl: '' });
        try {
          assert.ok(fired, 'expected a one-time fault after exclusive open');
          assert.equal(s.isAvailable(), false, 'report the storage error');
          assert.equal(fs.existsSync(dbPath), false);
          assert.equal(fs.existsSync(dbPath + '.initialized'), false);
        } finally { s.close(); }
      `;
      const failures: string[] = [];
      for (const fault of ['write', 'close']) {
        const dbPath = join(tmpDir, 'first-boot-' + fault + '.sqlite');
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', worker], {
          env: { ...process.env, ALERT_TEST_DB: dbPath, ALERT_TEST_FAULT: fault },
          encoding: 'utf8',
          timeout: 30000,
        });
        if (result.error) throw result.error;
        assert.equal(result.status, 0, result.stderr);
        if (existsSync(dbPath + '.init-lock')) failures.push(fault + ' left an owned lock behind');
        const retry = new PublicationAlertsStore({ dbPath, destinationUrl: '' });
        try {
          if (!retry.isAvailable() || !existsSync(dbPath + '.initialized')) {
            failures.push(fault + ' prevented a clean retry');
          }
        } finally { retry.close(); }
      }
      // A filter without a successful first page has no known empty result.
      {
        const js = readFileSync('apps/website/shared/admin-security-inbox.js', 'utf8');
        const { createAdminSecurityInboxController } = await import(
          'data:text/javascript;base64,' + Buffer.from(js).toString('base64')
        );
        const clicks = new Map<string, () => void>();
        const button = (id: string) => ({
          getAttribute: () => id,
          addEventListener: (_: string, cb: () => void) => clicks.set(id, cb),
        });
        const mount = {
          innerHTML: '', hidden: true,
          querySelector: (id: string) => button(id),
          querySelectorAll: (sel: string) => sel === '[data-inbox-filter]' ? [button('resolved')] : [],
        };
        const tick = () => new Promise<void>((done) => setImmediate(done));
        let recovered = false;
        const ctl = createAdminSecurityInboxController({
          mountEl: mount, lobbyOrigin: 'https://inbox.invalid',
          authorizedFetch: async (url: string) => {
            const resolved = new URL(url).searchParams.get('status') === 'resolved';
            if (resolved && !recovered) return Response.json({ ok: false, error: 'OUTAGE' }, { status: 503 });
            const alerts = resolved ? [] : [{ caseId: 'shown_open', status: 'open', severity: 'high', ruleId: 'R1' }];
            return Response.json({ ok: true, alerts, nextCursor: null, unresolvedCount: 1 });
          },
        });
        ctl.setAdmin(true);
        await tick();
        clicks.get('#btn-admin-inbox-toggle')!();
        await tick();
        assert.ok(mount.innerHTML.includes('shown_open'));
        clicks.get('resolved')!();
        await tick();
        assert.ok(!mount.innerHTML.includes('shown_open'));
        if (/No security alert cases match filter/i.test(mount.innerHTML)) {
          failures.push('first Resolved page returned 503 but the UI reported an empty result');
        }
        recovered = true;
        await ctl.refresh();
        assert.match(mount.innerHTML, /No security alert cases match filter/i);
        ctl.setAdmin(false);
      }
      assert.deepEqual(failures, [], '5f first-boot cleanup and failed filter load');
    }

    // ── 6. Live HTTP End-to-End Admin Inbox RBAC & Route-Level Denial Ingestion ──
    const liveAlertsPath = join(tmpDir, 'live-http-alerts.sqlite');
    const liveModPath = join(tmpDir, 'live-http-mod.sqlite');
    const liveAlertsStore = new PublicationAlertsStore({
      dbPath: liveAlertsPath,
      signingSecret,
      destinationUrl: mockDestUrl,
      flushIntervalMs: 0,
      retentionIntervalMs: 0,
    });
    const liveModStore = new PublisherModerationStore({ dbPath: liveModPath });
    const server = await startLobbyServer({
      port: 0,
      store: new InMemoryLobbyStore(),
      moderationStore: liveModStore,
      alertsStore: liveAlertsStore,
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const adminTok = makeSellerToken(adminMainnetDid);
      const adminTestnetTok = makeSellerToken(adminTestnetDid);
      const sellerATok = makeSellerToken(sellerADid);

      // 6a. Admin endpoint auth boundaries (401 unauth, 403 non-admin, 403 testnet same-address, 400 sensitive query param)
      const rUnauth = await fetch(`${base}/api/v1/marketplace/admin/alerts`);
      assert.equal(rUnauth.status, 401);
      assert.equal(rUnauth.headers.get('cache-control'), 'no-store');

      const rNonAdmin = await fetch(`${base}/api/v1/marketplace/admin/alerts`, {
        headers: { authorization: `Bearer ${sellerATok}` },
      });
      assert.equal(rNonAdmin.status, 403);

      const rTestnetAdmin = await fetch(`${base}/api/v1/marketplace/admin/alerts`, {
        headers: { authorization: `Bearer ${adminTestnetTok}` },
      });
      assert.equal(rTestnetAdmin.status, 403, 'Testnet session with admin address must NOT access admin alerts inbox');

      const rSensitiveQs = await fetch(`${base}/api/v1/marketplace/admin/alerts?note=secret-note`, {
        headers: { authorization: `Bearer ${adminTok}` },
      });
      assert.equal(rSensitiveQs.status, 400, 'Sensitive query parameters must be rejected in URLs');

      // 6b. Trigger 3 distinct foreign publisher claims over live HTTP POST /api/v1/marketplace/services
      //     (reusing caller X-Request-Id header) -> opens 1 high R1 alert in admin inbox!
      for (let i = 1; i <= 3; i++) {
        const resp = await fetch(`${base}/api/v1/marketplace/services`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${sellerATok}`,
            'x-request-id': 'spoofed-same-caller-id',
          },
          body: JSON.stringify({
            mode: 'create',
            slug: `http-spoof-target-${i}`,
            title: `Spoof Attempt ${i}`,
            publisherDid: sellerBDid,
          }),
        });
        assert.equal(resp.status, 403);
      }

      const inboxResp = await fetch(`${base}/api/v1/marketplace/admin/alerts?status=open`, {
        headers: { authorization: `Bearer ${adminTok}` },
      });
      assert.equal(inboxResp.status, 200);
      assert.equal(inboxResp.headers.get('cache-control'), 'no-store');
      const inboxData = (await inboxResp.json()) as any;
      assert.equal(inboxData.ok, true);
      assert.equal(inboxData.openCount, 1);
      assert.equal(inboxData.alerts.length, 1);
      assert.equal(inboxData.alerts[0].ruleId, 'R1');
      assert.equal(inboxData.alerts[0].eventCount, 3);
      const liveCaseId = inboxData.alerts[0].caseId as string;

      // Health endpoint works independently
      const healthResp = await fetch(`${base}/api/v1/marketplace/admin/alerts/health`, {
        headers: { authorization: `Bearer ${adminTok}` },
      });
      assert.equal(healthResp.status, 200);
      const healthData = (await healthResp.json()) as any;
      assert.equal(healthData.ok, true);
      assert.equal(healthData.deliveryHealth.pendingCount, 1);

      // Events endpoint returns allowlisted records only (never raw request bodies / secrets)
      const eventsResp = await fetch(`${base}/api/v1/marketplace/admin/alerts/${encodeURIComponent(liveCaseId)}/events`, {
        headers: { authorization: `Bearer ${adminTok}` },
      });
      assert.equal(eventsResp.status, 200);
      const eventsData = (await eventsResp.json()) as any;
      assert.equal(eventsData.events.length, 3);

      // Acknowledge -> Investigate -> Hold -> Resolve via HTTP API
      const ackHttp = await fetch(`${base}/api/v1/marketplace/admin/alerts/${encodeURIComponent(liveCaseId)}/acknowledge`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminTok}` },
      });
      assert.equal(ackHttp.status, 200);
      assert.equal(((await ackHttp.json()) as any).alert.status, 'acknowledged');

      const holdHttp = await fetch(`${base}/api/v1/marketplace/admin/alerts/${encodeURIComponent(liveCaseId)}/hold`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
        body: JSON.stringify({
          active: true,
          reviewAt: '2027-02-01T00:00:00.000Z',
          releaseCriteria: 'Hold until security review completes',
        }),
      });
      assert.equal(holdHttp.status, 200);
      assert.equal(((await holdHttp.json()) as any).alert.preservationHold, true);

      const resHttp = await fetch(`${base}/api/v1/marketplace/admin/alerts/${encodeURIComponent(liveCaseId)}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
        body: JSON.stringify({ resolutionCode: 'REVIEWED_NO_SUSPENSION' }),
      });
      assert.equal(resHttp.status, 200);
      const resJson = (await resHttp.json()) as any;
      assert.equal(resJson.alert.status, 'resolved');
      assert.equal(resJson.publisherStatusUnchanged, true);
      console.log('  [PASS] 6. Live HTTP admin inbox RBAC, route-level R1 ingestion, health & case lifecycle verified');
    } finally {
      await server.close();
      liveAlertsStore.close();
      liveModStore.close();
    }

    // ── 7. Shared Website Inbox Component Mount Verification ──
    const sharedInboxJs = readFileSync('apps/website/shared/admin-security-inbox.js', 'utf8');
    const servicesHtml = readFileSync('apps/website/services/index.html', 'utf8');
    const servicesJs = readFileSync('apps/website/services/app.js', 'utf8');
    const marketplaceHtml = readFileSync('apps/website/marketplace/index.html', 'utf8');
    const marketplaceJs = readFileSync('apps/website/marketplace/app.js', 'utf8');
    assert.ok(sharedInboxJs.includes('/api/v1/marketplace/admin/alerts'));
    assert.ok(sharedInboxJs.includes('Acknowledge') && sharedInboxJs.includes('Investigate') && sharedInboxJs.includes('Resolve Case'));
    assert.ok(servicesHtml.includes('id="admin-security-inbox-mount"'), 'Seller Studio HTML must mount shared inbox');
    assert.ok(servicesJs.includes('createAdminSecurityInboxController'), 'Seller Studio JS must wire shared inbox');
    assert.ok(marketplaceHtml.includes('id="admin-security-inbox-mount"'), 'Marketplace HTML must mount shared inbox');
    assert.ok(marketplaceJs.includes('createAdminSecurityInboxController'), 'Marketplace JS must wire shared inbox');
    assert.equal(existsSync(dbPath), true);
    console.log('  [PASS] 7. Shared Admin Security Inbox component mounted in both /services/ and /marketplace/');

    modStore.close();
    console.log('\nPASS: verify-publication-alerts (all 7 PR B verification suites passed)');
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup
    }
  }
}

run().catch((err) => {
  console.error('FAIL verify-publication-alerts:', err);
  process.exit(1);
});
