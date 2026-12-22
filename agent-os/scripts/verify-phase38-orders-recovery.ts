// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 38 Sprint 38.0.7 Verification Suite:
 * Shared Orders Across All 4 Surfaces, Orthogonal State Machine, Dual-Signer Pre-Check,
 * Pre-Dispatch txHash Journal, Buyer-Only `0 CCD` Recovery, Sponsor `404` & Missing Artifact `202` Hold.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  PreDispatchOrderJournal,
  computeDeterministicOrderRef,
  validateDualSignersBeforeDispatch,
} from '../../packages/concordium-commerce/src/order-recovery-guard.js';

const ROOT = process.cwd();

async function main(): Promise<void> {
  console.log('\n=== Phase 38 Sprint 38.0.7: Shared Orders, Dual-Signer Pre-Check & Recovery ===');

  const ordersUrl = pathToFileURL(join(ROOT, 'apps/website/shared/orders-client.js')).href;
  const ordersMod = await import(ordersUrl);

  // 1. All 4 surfaces mount the shared Orders section
  for (const rel of [
    'apps/website/launch/index.html',
    'apps/website/marketplace/index.html',
    'apps/website/services/index.html',
    'apps/wallet-signer/public/index.html',
  ]) {
    const html = readFileSync(join(ROOT, rel), 'utf8');
    assert.ok(html.includes('orders-mount'), `${rel} must include shared Orders mount`);
  }
  console.log('  [PASS] 38.0.7-1: Shared Orders mount verified across Launch, Marketplace, Services & Wallet');

  // 2. Dual-signer pre-validation (#647 Mainnet lesson): buyer unlocks + sponsor fails -> 0 signatures, 0 broadcasts
  const sponsorMissing = validateDualSignersBeforeDispatch({
    buyerUnlocked: true,
    buyerAddress: '4buyerAddr',
    sponsorRequired: true,
    sponsorUnlocked: false,
    sponsorAddress: '',
  });
  assert.equal(sponsorMissing.ok, false);
  assert.equal(sponsorMissing.code, 'DUAL_SIGNER_PRECHECK_FAILED');

  const bothReady = validateDualSignersBeforeDispatch({
    buyerUnlocked: true,
    buyerAddress: '4buyerAddr',
    sponsorRequired: true,
    sponsorUnlocked: true,
    sponsorAddress: '4sponsorAddr',
  });
  assert.equal(bothReady.ok, true);
  console.log('  [PASS] 38.0.7-2: Dual-signer pre-validation blocks signing when sponsor is unavailable');

  // 3. Persistent pre-dispatch journal: accepted tx + lost response -> preserved txHash, zero resend, mismatch halts
  const journal = new PreDispatchOrderJournal();
  const orderRef = computeDeterministicOrderRef({
    payerAddress: '4buyerAddr',
    recipientAddress: '4merchantAddr',
    amountAtomic: '1000000',
    nonce: '7',
    network: 'ccd:testnet',
  });
  const localTxHash = 'aa'.repeat(32);
  const pre = journal.recordBeforeBroadcast({
    orderRef,
    localTxHash,
    network: 'ccd:testnet',
    payerAddress: '4buyerAddr',
    sponsorAddress: '4sponsorAddr',
  });
  assert.equal(pre.paymentStatus, 'submitted_uncertain');
  assert.equal(pre.recoveryStatus, 'reconciling');

  // Attempting to broadcast a second time while submitted_uncertain MUST throw DUPLICATE_DISPATCH_BLOCKED
  assert.throws(
    () =>
      journal.recordBeforeBroadcast({
        orderRef,
        localTxHash,
        network: 'ccd:testnet',
        payerAddress: '4buyerAddr',
      }),
    /DUPLICATE_DISPATCH_BLOCKED/,
  );

  // Returned txHash mismatch MUST halt
  assert.throws(() => journal.confirmBroadcastHash(orderRef, 'ff'.repeat(32)), /TX_HASH_MISMATCH/);
  journal.confirmBroadcastHash(orderRef, localTxHash);

  const finalized = journal.markFinalizedAwaitingDelivery(orderRef, { artifactId: 'art_1042' });
  assert.equal(finalized.paymentStatus, 'finalized');
  assert.equal(finalized.recoveryStatus, 'available_buyer_only');
  console.log('  [PASS] 38.0.7-3: Pre-dispatch txHash journal blocks duplicate broadcasts & hash mismatches');

  // 4. Orthogonal UI state projection: never offer Pay Again on submitted_uncertain or finalized
  const waitingState = ordersMod.deriveOrthogonalOrderState({ orderId: 'A-1042', status: 'submitted_uncertain' });
  assert.equal(waitingState.labScreen, 'waiting');
  assert.equal(waitingState.canOfferPayAgain, false);

  const recoverState = ordersMod.deriveOrthogonalOrderState(finalized);
  assert.equal(recoverState.labScreen, 'recover');
  assert.equal(recoverState.canOfferPayAgain, false);
  assert.equal(recoverState.recoveryChargeDisplay, '0 CCD');

  const holdState = ordersMod.deriveOrthogonalOrderState(
    journal.markFinalizedAwaitingDelivery(orderRef, { artifactId: 'art_1042', delayedHold: true }),
  );
  assert.equal(holdState.labScreen, 'hold');
  assert.equal(holdState.canOfferPayAgain, false);

  const doneState = ordersMod.deriveOrthogonalOrderState({ ...journal.markDelivered(orderRef, 'art_1042'), transferCount: 1, providerRunCount: 1 });
  assert.equal(doneState.labScreen, 'done');
  assert.equal(doneState.transferCount, 1);
  assert.equal(doneState.providerRunCount, 1);

  // 5. Buyer-only artifact recovery (`0 CCD`), sponsor `404`, missing artifact `202` hold, R-23 unwrap
  const deliveredBytes = new TextEncoder().encode('ORIGINAL-DELIVERED-ARTIFACT-BYTES');
  const mockFetch = async (url: string, init: any = {}) => {
    const headers = init.headers || {};
    const role = String(headers['x-agent-os-caller-role'] || '');
    if (url.endsWith('/api/v1/spend-control/budgets')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [doneState], total: 1 }),
      };
    }
    if (url.endsWith('/x402/artifacts/art_1042')) {
      if (role === 'sponsor') {
        return { ok: false, status: 404, json: async () => ({ error: 'Artifact not found' }) };
      }
      if (headers.authorization === 'Bearer buyer-valid-token') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/octet-stream', 'x-agent-os-artifact-sha256': 'deadbeef' }),
          arrayBuffer: async () => deliveredBytes.buffer,
        };
      }
    }
    if (url.endsWith('/x402/artifacts/art_missing_bytes')) {
      return {
        ok: false,
        status: 202,
        json: async () => ({
          supportReference: 'HOLD-ARTMISSING',
          error: 'Payment confirmed, deliverable delayed.',
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) };
  };

  const client = ordersMod.createSharedOrderRecoveryClient({ fetchImpl: mockFetch, lobbyOrigin: 'http://127.0.0.1:4730' });

  const listRes = await client.listOrders();
  assert.equal(listRes.total, 1);
  assert.equal(listRes.orders.length, 1);

  const buyerRec = await client.recoverBuyerArtifact({
    artifactId: 'art_1042',
    bearerToken: 'buyer-valid-token',
    callerRole: 'buyer',
  });
  assert.equal(buyerRec.ok, true);
  assert.equal(buyerRec.status, 200);
  assert.equal(buyerRec.recoveryChargeDisplay, '0 CCD');
  assert.equal(buyerRec.providerRerun, false);
  assert.equal(new TextDecoder().decode(buyerRec.bytes), 'ORIGINAL-DELIVERED-ARTIFACT-BYTES');

  const sponsorRec = await client.recoverBuyerArtifact({
    artifactId: 'art_1042',
    bearerToken: 'buyer-valid-token',
    callerRole: 'sponsor',
  });
  assert.equal(sponsorRec.ok, false);
  assert.equal(sponsorRec.status, 404);
  assert.equal(sponsorRec.code, 'BUYER_ONLY_ACCESS_DENIED');

  const holdRec = await client.recoverBuyerArtifact({
    artifactId: 'art_missing_bytes',
    bearerToken: 'buyer-valid-token',
    callerRole: 'buyer',
  });
  assert.equal(holdRec.ok, false);
  assert.equal(holdRec.status, 202);
  assert.equal(holdRec.code, 'DELIVERY_DELAYED_HOLD');
  assert.equal(holdRec.canOfferPayAgain, false);
  assert.equal(holdRec.supportReference, 'HOLD-ARTMISSING');
  console.log('  [PASS] 38.0.7-4: Buyer 0 CCD recovery, sponsor 404 denial, 202 hold & R-23 unwrap verified');

  // 6. Real Lobby route handler verification (`handleX402ServicesRoutes`) for sponsor 404 & missing-bytes 202 hold
  const { handleX402ServicesRoutes } = await import('../../packages/lobby-server/src/routes/x402-services-routes.js');
  const routeCalls: Array<{ status: number; body: any }> = [];
  const makeCtx = (headers: Record<string, string>, artifact: any) => ({
    req: { method: 'GET', headers } as any,
    res: { setHeader: () => {}, writeHead: () => {}, end: () => {} } as any,
    url: new URL('http://127.0.0.1:4730/x402/artifacts/art_live_route_1'),
    path: '/x402/artifacts/art_live_route_1',
    corsHeaders: {},
    x402Store: {
      getArtifact: () => artifact,
      verifyArtifactAccessToken: (_a: any, tok: string) => tok === 'valid-buyer-tok',
    } as any,
    json: (body: any, status = 200) => {
      routeCalls.push({ status, body });
    },
    text: () => {},
    readJson: async () => ({}),
    getClientIp: () => '127.0.0.1',
    requireRateLimit: () => true,
    requireOwnerAuth: async () => null,
    serverOrigin: 'http://127.0.0.1:4730',
  });

  // Sponsor role MUST receive fail-closed 404
  const handledSponsor = await handleX402ServicesRoutes(
    makeCtx(
      { authorization: 'Bearer valid-buyer-tok', 'x-agent-os-caller-role': 'sponsor' },
      { id: 'art_live_route_1', isPrivate: true, base64Data: Buffer.from('bytes').toString('base64'), sha256: 'abc' },
    ) as any,
  );
  assert.equal(handledSponsor, true);
  assert.equal(routeCalls[routeCalls.length - 1].status, 404);
  assert.equal(routeCalls[routeCalls.length - 1].body.code, 'BUYER_ONLY_ARTIFACT');

  // Buyer with valid token when bytes are delayed (`base64Data: ''`) MUST receive 202 DELIVERY_DELAYED_HOLD
  const handledDelayed = await handleX402ServicesRoutes(
    makeCtx(
      { authorization: 'Bearer valid-buyer-tok', 'x-agent-os-caller-role': 'buyer' },
      { id: 'art_live_route_1', isPrivate: true, base64Data: '', sha256: '' },
    ) as any,
  );
  assert.equal(handledDelayed, true);
  assert.equal(routeCalls[routeCalls.length - 1].status, 202);
  assert.equal(routeCalls[routeCalls.length - 1].body.code, 'DELIVERY_DELAYED_HOLD');
  assert.equal(routeCalls[routeCalls.length - 1].body.paymentStatus, 'finalized');
  assert.ok(String(routeCalls[routeCalls.length - 1].body.supportReference || '').startsWith('HOLD-'));
  console.log('  [PASS] 38.0.7-5: Real Lobby handleX402ServicesRoutes enforces sponsor 404 & delayed-hold 202 fail-closed');
}

main().catch((err) => {
  console.error('FAIL verify-phase38-orders-recovery:', err);
  process.exit(1);
});
