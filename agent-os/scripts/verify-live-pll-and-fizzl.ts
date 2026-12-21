// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 28.3.0 Verification Gate (`AO-28D`):
 * Offline Concordium PLL-Ready Escrow Transport (`ConcordiumPllEscrowTransport`),
 * Fizzl `/delivery/:tx` SSRF Guard, Daily Mainnet `{"FZDL":1,...}` Anchor Memo Verification,
 * & Deterministic Offline Replay Fixture Verification.
 *
 * NOTE: Concordium Protocol-Level Locking (PLL) is not yet live on mainnet
 * (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`). This script runs
 * 100% offline mocked stubs and deterministic replay fixtures; the legacy filename and
 * `verify-live-pll-and-fizzl` script alias are retained for backward compatibility.
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import {
  ConcordiumPllEscrowTransport,
  FIZZL_ANCHOR_MEMO_INVALID_CODE,
  FIZZL_DELIVERY_URL_UNSAFE_CODE,
  PROTOCOL_LEVEL_ESCROW_MODE,
  fetchLiveFizzlDeliveryProof,
  validateFizzlDeliveryOrigin,
  verifyFizzlDailyAnchorMemo,
  type FizzlDeliveryProofEnvelope,
} from '@agent-os-protocol/concordium-commerce';

async function main() {
  console.log('\n=== Sprint 28.3.0 — Offline Concordium PLL-Ready Escrow Stub & Fizzl /delivery/:tx Replay (AO-28D) ===');

  const fixturePath = join(process.cwd(), 'spec/v1.2/vectors/fizzl-live-delivery-replay.json');
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
    responseBody: string;
    expectedTx: string;
    dailyAnchorMemoJson: string;
    envelope: FizzlDeliveryProofEnvelope;
  };

  // 1. SSRF origin guard for live Fizzl /delivery/:tx fetches
  assert.equal(validateFizzlDeliveryOrigin('https://ccd-facilitator.fizzl.eu').ok, true);
  assert.equal(validateFizzlDeliveryOrigin('https://checkout.fizzl.eu').ok, true);
  const ssrf = validateFizzlDeliveryOrigin('http://169.254.169.254');
  assert.equal(ssrf.ok, false);
  if (!ssrf.ok) assert.equal(ssrf.code, FIZZL_DELIVERY_URL_UNSAFE_CODE);

  // Mocked HTTP fetch against allowed Fizzl origin returns exact fixture
  const fetched = await fetchLiveFizzlDeliveryProof({
    baseUrl: 'https://ccd-facilitator.fizzl.eu',
    txHash: fixture.expectedTx,
    fetchImpl: (async () =>
      new Response(JSON.stringify(fixture.envelope), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch,
  });
  assert.equal(fetched.ok, true);

  // 2. Daily mainnet {"FZDL":1,...} anchor memo verification (valid + tampered root)
  const anchorOk = verifyFizzlDailyAnchorMemo(
    fixture.dailyAnchorMemoJson,
    fixture.envelope.day,
    fixture.envelope.root,
  );
  assert.equal(anchorOk.ok, true);
  const anchorTampered = verifyFizzlDailyAnchorMemo(
    fixture.dailyAnchorMemoJson,
    fixture.envelope.day,
    'f'.repeat(64),
  );
  assert.equal(anchorTampered.ok, false);
  if (!anchorTampered.ok) assert.equal(anchorTampered.code, FIZZL_ANCHOR_MEMO_INVALID_CODE);
  console.log('  [PASS] Fizzl /delivery/:tx SSRF origin guard & daily mainnet {"FZDL":1,...} anchor verification');

  // 3. ConcordiumPllEscrowTransport (transportKind = 'concordium-pll-node', zero custom contracts)
  const arb1Addr = '4A111111111111111111111111111111111111111111111111';
  const arb2Addr = '4B222222222222222222222222222222222222222222222222';
  const arb1 = generateKeyPairSync('ed25519');
  const arb2 = generateKeyPairSync('ed25519');
  const commitments = new Map<string,string>();
  const transport = new ConcordiumPllEscrowTransport({
    async submitPllLock(params) {
      commitments.set(params.escrowId, params.commitmentHex);
      return {
        txHash: createHash('sha256').update(`lock:${params.escrowId}`).digest('hex'),
        blockHeight: 15_500_000,
        finalized: true,
      };
    },
    async queryPllLockFinality({escrowId}) {
      return { finalized: true, blockHeight: 15_500_001, commitmentHex: commitments.get(escrowId) };
    },
    async submitPllRelease(params) {
      return {
        finalized: true, commitmentHex: params.commitmentHex,
        txHash: createHash('sha256').update(`release:${params.escrowId}`).digest('hex'),
      };
    },
    async submitPllArbitration(params) {
      return {
        finalized: true, commitmentHex: params.commitmentHex,
        txHash: createHash('sha256').update(`arb:${params.escrowId}`).digest('hex'),
      };
    },
  }, { arbitratorKeys: {
    [arb1Addr]: arb1.publicKey.export({type:'spki',format:'pem'}).toString(),
    [arb2Addr]: arb2.publicKey.export({type:'spki',format:'pem'}).toString(),
  } });
  assert.equal(transport.mode, PROTOCOL_LEVEL_ESCROW_MODE);
  assert.equal(transport.transportKind, 'concordium-pll-node');

  const buyerAddr = '4UC8o4m8AgTxt5VBFbc2XeWR9dkRsf5n2p3r8u5k2s9m1w8v3x';
  const sellerAddr = '3XSLuJcXg6xEua6iBPnWacc3iWh93yEDMCqX8FbE3RDSbEnT9P';
  const verifierContractSha = createHash('sha256').update('phase28-fizzl-verifier-v1').digest('hex');
  const buyerReceiptDigest = createHash('sha256').update('buyer-approval-28d').digest('hex');
  const lock = await transport.prepareLock({
    commitmentInput: {
      escrowId: 'esc-pll-28d-01',
      network: 'ccd:testnet',
      buyerAddress: buyerAddr,
      sellerAddress: sellerAddr,
      assetKind: 'PLT',
      tokenId: 'EURR',
      amount: '2500000',
      verifierContractSha256: verifierContractSha,
      buyerDecisionReceiptDigest: buyerReceiptDigest,
      arbitrators: [arb1Addr, arb2Addr],
      arbitratorQuorumM: 2,
      expiresAtUnix: 1_800_000_000,
    },
  });
  const finality = await transport.verifyLockFinality(lock.escrowId, lock.commitment.commitmentHex);
  assert.equal(finality.finalized, true);

  // With requireJevDelivered: true and jev: null -> fails closed!
  const blockedNullJev = await transport.releaseWithFizzlDeliveryProof({
    escrowId: lock.escrowId,
    commitmentHex: lock.commitment.commitmentHex,
    verifierContractSha256: verifierContractSha,
    envelope: fixture.envelope,
    expectedTx: fixture.expectedTx,
    expectedResponseBody: fixture.responseBody,
    dailyAnchorMemoJson: fixture.dailyAnchorMemoJson,
    requireJevDelivered: true,
  });
  assert.equal(blockedNullJev.ok, false);

  // With requireJevDelivered: false (hash-only proof profile) -> releases PLL escrow cleanly!
  const released = await transport.releaseWithFizzlDeliveryProof({
    escrowId: lock.escrowId,
    commitmentHex: lock.commitment.commitmentHex,
    verifierContractSha256: verifierContractSha,
    envelope: fixture.envelope,
    expectedTx: fixture.expectedTx,
    expectedResponseBody: fixture.responseBody,
    dailyAnchorMemoJson: fixture.dailyAnchorMemoJson,
    requireJevDelivered: false,
  });
  assert.equal(released.ok, true);
  assert.equal(released.settlement?.state, 'released');

  // 4. M-of-N Dispute Arbitration on ConcordiumPllEscrowTransport
  const lockDispute = await transport.prepareLock({
    commitmentInput: {
      escrowId: 'esc-pll-28d-dispute',
      network: 'ccd:testnet',
      buyerAddress: buyerAddr,
      sellerAddress: sellerAddr,
      assetKind: 'PLT',
      tokenId: 'EURR',
      amount: '1000000',
      verifierContractSha256: verifierContractSha,
      buyerDecisionReceiptDigest: buyerReceiptDigest,
      arbitrators: [arb1Addr, arb2Addr],
      arbitratorQuorumM: 2,
      expiresAtUnix: 1_800_000_000,
    },
  });
  const disputeTermsDigest = computeRequestTermsDigest({
    title: 'PLL escrow arbitration',
    category: 'escrow-arbitration',
    terms: { escrowId: lockDispute.escrowId, commitmentHex: lockDispute.commitment.commitmentHex, disputeAuditSha256: 'c'.repeat(64), sellerShareBps: 6000, buyerRefundBps: 4000 },
  });
  const r1 = signDecisionReceiptEd25519(
    buildDecisionReceiptPayload({
      request_id: 'arb-1',
      decision: 'approved',
      decided_by: arb1Addr,
      terms_digest: disputeTermsDigest,
    }),
    { privateKey: arb1.privateKey, publicKey: arb1.publicKey },
  );
  const r2 = signDecisionReceiptEd25519(
    buildDecisionReceiptPayload({
      request_id: 'arb-2',
      decision: 'approved',
      decided_by: arb2Addr,
      terms_digest: disputeTermsDigest,
    }),
    { privateKey: arb2.privateKey, publicKey: arb2.publicKey },
  );
  const dispute = {
    escrowId: lockDispute.escrowId,
    commitmentHex: lockDispute.commitment.commitmentHex,
    disputeAuditSha256: 'c'.repeat(64),
    sellerShareBps: 6000,
    buyerRefundBps: 4000,
    expectedTermsDigest: disputeTermsDigest,
    arbitratorReceipts: [r1, r2],
  };
  assert.equal((await transport.settleArbitration(dispute)).ok, false);
  assert.ok((await transport.verifyLockFinality(lockDispute.escrowId)).finalized);
  assert.equal((await transport.settleArbitration({ ...dispute, arbitratorReceipts: [r1, r1] })).ok, false);
  assert.equal((await transport.settleArbitration({ ...dispute, sellerShareBps: 10000, buyerRefundBps: 0 })).ok, false);
  const settledArb = await transport.settleArbitration(dispute);
  assert.equal((await transport.settleArbitration(dispute)).ok, false);
  assert.equal(settledArb.ok, true);
  assert.equal(settledArb.state, 'settled_by_arbitration');
  console.log('  [PASS] ConcordiumPllEscrowTransport lock, Fizzl delivery release & 2-of-2 arbitration verified');
}

main().catch((err) => {
  console.error('[verify-live-pll-and-fizzl] FAILED:', err);
  process.exit(1);
});
