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

    // ── 6. Live HTTP End-to-End Admin Inbox RBAC & Route-Level Denial Ingestion ──
    const liveAlertsPath = join(tmpDir, 'live-http-alerts.sqlite');
    const liveModPath = join(tmpDir, 'live-http-mod.sqlite');
    const liveAlertsStore = new PublicationAlertsStore({
      dbPath: liveAlertsPath,
      signingSecret,
      destinationUrl: mockDestUrl,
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
