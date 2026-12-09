// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 17.3.0 (`AO-17D`) Verification Gate — Concordium Escrow Smart-Contract Spec,
 * Fizzl Live Probe Targets & x402 HTTP-200 `errorReason` / `items[]` Interoperability.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  CONCORDIUM_ESCROW_SCHEMA_VERSION,
  PROTOCOL_LEVEL_ESCROW_MODE,
  computeEscrowOnChainCommitment,
  encodeEscrowArbitrationParams,
  encodeEscrowLockParams,
  encodeEscrowOpenDisputeParams,
  encodeEscrowReleaseParams,
  evaluateFacilitatorCapFallback,
  isValidConcordiumAddress,
  reconcileFacilitatorTransactions,
  type ConcordiumEscrowCommitmentInput,
} from '@agent-os-protocol/concordium-commerce';
// @ts-expect-error ESM .mjs probe helper without ambient .d.ts
import { PUBLIC_SERVICE_TARGETS, probePublicService } from '../../scripts/probe-public-services.mjs';

const BUYER_ADDR = '3kBx2h5Y2veb4hZgAJWPrr8GvQjmryqxTaBpAiMrUDsHWixw2a';
const SELLER_ADDR = '4fUk1a1rjx5y8p2vK9mN3qR7sT6uW2xY4zA5bC6dE7fG8hJ9kL';
const ARB_1_ADDR = '3mNp4qR5sT6uV7wX8yZ9aB1cD2eF3gH4jK5mN6pQ7rS8tU9vWx';
const ARB_2_ADDR = '4nPq5rS6tU7vW8xY9zA1bC2dE3fG4hJ5kL6mN7pQ8rS9tU1vWy';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function run(): Promise<void> {
  let passed = 0;

  // ── Check 1: Canonical CCD & PLT escrow lock encoders + 32-byte commitment determinism & tamper sensitivity ──
  assert.equal(PROTOCOL_LEVEL_ESCROW_MODE, 'pll-ready-no-custom-contract');
  assert.equal(isValidConcordiumAddress(BUYER_ADDR), true);
  assert.equal(isValidConcordiumAddress('not-a-ccd-address'), false);

  const ccdInput: ConcordiumEscrowCommitmentInput = {
    escrowId: 'esc_17d_ccd_01',
    network: 'ccd:testnet',
    buyerAddress: BUYER_ADDR,
    sellerAddress: SELLER_ADDR,
    assetKind: 'CCD',
    amount: '50000000',
    verifierContractSha256: sha('verifier-v1'),
    buyerDecisionReceiptDigest: sha('buyer-receipt-v1'),
    arbitrators: [ARB_2_ADDR, ARB_1_ADDR],
    arbitratorQuorumM: 2,
    expiresAtUnix: 1_900_000_000,
  };

  const c1 = computeEscrowOnChainCommitment(ccdInput);
  // Arbitrator order must not perturb canonical 32-byte commitment
  const c2 = computeEscrowOnChainCommitment({ ...ccdInput, arbitrators: [ARB_1_ADDR, ARB_2_ADDR] });
  assert.equal(c1.commitmentHex, c2.commitmentHex);
  assert.equal(c1.commitmentHex.length, 64);
  assert.equal(c1.memoHex, `a0e5${c1.commitmentHex}`);
  assert.equal(c1.memoHex.length, 68);

  // Tampering with amount must alter commitment
  const cTampered = computeEscrowOnChainCommitment({ ...ccdInput, amount: '50000001' });
  assert.notEqual(c1.commitmentHex, cTampered.commitmentHex);

  const lockCcd = encodeEscrowLockParams(ccdInput);
  assert.equal(lockCcd.entrypoint, 'agent_os_escrow.lock');
  assert.equal(lockCcd.schemaVersion, CONCORDIUM_ESCROW_SCHEMA_VERSION);
  assert.equal(lockCcd.assetKind, 'CCD');
  assert.equal(lockCcd.commitmentHex, c1.commitmentHex);
  assert.ok(lockCcd.parameterByteLength > 0);

  const lockPlt = encodeEscrowLockParams({
    ...ccdInput,
    escrowId: 'esc_17d_plt_01',
    assetKind: 'PLT',
    tokenId: 'EURR',
  });
  assert.equal(lockPlt.assetKind, 'PLT');
  assert.ok(lockPlt.canonicalJson.includes('"token_id":"EURR"'));

  // Reject missing tokenId for PLT, invalid address, and impossible quorum M > N
  assert.throws(() => encodeEscrowLockParams({ ...ccdInput, assetKind: 'PLT', tokenId: undefined }));
  assert.throws(() => encodeEscrowLockParams({ ...ccdInput, buyerAddress: 'bad-address' }));
  assert.throws(() => encodeEscrowLockParams({ ...ccdInput, arbitratorQuorumM: 3 }));
  console.log('  [PASS] Check 1: CCD & PLT escrow lock encoders, 32-byte commitment determinism & validation');
  passed += 1;

  // ── Check 2: Release, Open Dispute, and M-of-N Arbitration entrypoint encoders ──
  assert.throws(() =>
    encodeEscrowReleaseParams({
      escrowId: ccdInput.escrowId,
      commitmentHex: c1.commitmentHex,
      verdictId: 'vrd_fail',
      verdictPassed: false,
      verifierContractSha256: ccdInput.verifierContractSha256,
      artifactSha256: sha('artifact-1'),
      executedAtUnix: 1_850_000_000,
    }),
  );

  const releasePayload = encodeEscrowReleaseParams({
    escrowId: ccdInput.escrowId,
    commitmentHex: c1.commitmentHex,
    verdictId: 'vrd_pass_01',
    verdictPassed: true,
    verifierContractSha256: ccdInput.verifierContractSha256,
    artifactSha256: sha('artifact-1'),
    executedAtUnix: 1_850_000_000,
  });
  assert.equal(releasePayload.entrypoint, 'agent_os_escrow.release_with_verdict');

  const disputeAuditSha = sha('audit-bundle-dispute-01');
  const openDispute = encodeEscrowOpenDisputeParams({
    escrowId: ccdInput.escrowId,
    commitmentHex: c1.commitmentHex,
    openedByAddress: BUYER_ADDR,
    disputeAuditSha256: disputeAuditSha,
    reason: 'Verifier check failed on deliverable schema',
    openedAtUnix: 1_850_000_100,
  });
  assert.equal(openDispute.entrypoint, 'agent_os_escrow.open_dispute');

  // Reject bps != 10000 and insufficient arbitrator quorum
  assert.throws(() =>
    encodeEscrowArbitrationParams({
      escrowId: ccdInput.escrowId,
      commitmentHex: c1.commitmentHex,
      disputeAuditSha256: disputeAuditSha,
      sellerShareBps: 6000,
      buyerRefundBps: 3000,
      arbitratorQuorumM: 2,
      arbitratorAddresses: [ARB_1_ADDR, ARB_2_ADDR],
      arbitratorReceiptDigests: [sha('arb-r1'), sha('arb-r2')],
      settledAtUnix: 1_850_000_500,
    }),
  );
  assert.throws(() =>
    encodeEscrowArbitrationParams({
      escrowId: ccdInput.escrowId,
      commitmentHex: c1.commitmentHex,
      disputeAuditSha256: disputeAuditSha,
      sellerShareBps: 6000,
      buyerRefundBps: 4000,
      arbitratorQuorumM: 2,
      arbitratorAddresses: [ARB_1_ADDR],
      arbitratorReceiptDigests: [sha('arb-r1')],
      settledAtUnix: 1_850_000_500,
    }),
  );

  const arbPayload = encodeEscrowArbitrationParams({
    escrowId: ccdInput.escrowId,
    commitmentHex: c1.commitmentHex,
    disputeAuditSha256: disputeAuditSha,
    sellerShareBps: 6000,
    buyerRefundBps: 4000,
    arbitratorQuorumM: 2,
    arbitratorAddresses: [ARB_1_ADDR, ARB_2_ADDR],
    arbitratorReceiptDigests: [sha('arb-r1'), sha('arb-r2')],
    settledAtUnix: 1_850_000_500,
  });
  assert.equal(arbPayload.entrypoint, 'agent_os_escrow.settle_arbitration');
  console.log('  [PASS] Check 2: release_with_verdict, open_dispute & M-of-N settle_arbitration encoders verified');
  passed += 1;

  // ── Check 3: Fizzl live feedback — HTTP 200 structured `errorReason` & `items[]` (`tx`/`to`/`time`) reconciliation ──
  const fizzlOperator = {
    name: 'Fizzl',
    sponsorshipCaps: {
      daily: 25,
      perSellerDailyFree: 3,
      feesUrl: 'https://checkout.fizzl.eu/fees',
    },
  };

  const facLimit = evaluateFacilitatorCapFallback({
    httpStatus: 200,
    errorReason: 'facilitator_daily_limit',
    errorText: '',
    presetId: 'fizzl-mainnet-sponsored',
    operator: fizzlOperator,
  });
  assert.equal(facLimit.capReached, true);
  assert.equal(facLimit.recommendedFallback, 'self-hosted');

  const buyerLimit = evaluateFacilitatorCapFallback({
    httpStatus: 200,
    errorReason: 'buyer_daily_limit',
    errorText: '',
    presetId: 'fizzl-mainnet-sponsored',
    operator: fizzlOperator,
  });
  assert.equal(buyerLimit.capReached, true);
  assert.equal(buyerLimit.recommendedFallback, 'self-hosted');

  const sellerCredit = evaluateFacilitatorCapFallback({
    httpStatus: 200,
    errorReason: 'seller_fee_credit_needed',
    errorText: '',
    presetId: 'fizzl-mainnet-sponsored',
    operator: fizzlOperator,
  });
  assert.equal(sellerCredit.capReached, true);
  assert.equal(sellerCredit.recommendedFallback, 'seller-prepaid-fees');
  assert.equal(sellerCredit.feesUrl, 'https://checkout.fizzl.eu/fees');

  const sellerCreditNoOp = evaluateFacilitatorCapFallback({
    httpStatus: 200,
    errorReason: 'seller_fee_credit_needed',
    errorText: '',
    presetId: 'fizzl-mainnet-sponsored',
  });
  assert.equal(sellerCreditNoOp.capReached, true);
  assert.equal(sellerCreditNoOp.recommendedFallback, 'seller-prepaid-fees');

  // Reconcile against legacy `items[]` (`tx`/`to`/`time`) schema via mock fetchImpl
  const itemsReconcile = await reconcileFacilitatorTransactions(
    'https://checkout.fizzl.eu/transactions.json',
    { memoDigest: 'cafebabe1234', payTo: SELLER_ADDR },
    {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            items: [
              {
                tx: '0xfeedface9876',
                to: SELLER_ADDR,
                time: '2026-12-08T12:00:00Z',
                memo: 'agent-os:receipt:cafebabe1234',
                url: 'https://checkout.fizzl.eu/transactions/0xfeedface9876',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    },
  );
  assert.equal(itemsReconcile.ok, true);
  assert.equal(itemsReconcile.matched, true);
  assert.equal(itemsReconcile.record?.txHash, '0xfeedface9876');
  assert.equal(itemsReconcile.record?.payTo, SELLER_ADDR);
  assert.equal(itemsReconcile.record?.timestamp, '2026-12-08T12:00:00Z');
  console.log('  [PASS] Check 3: Fizzl HTTP-200 errorReason (_limit + seller_fee_credit_needed) & items[] reconciliation verified');
  passed += 1;

  // ── Check 4: `scripts/probe-public-services.mjs` Fizzl Testnet & Mainnet targets offline probe test ──
  assert.ok(PUBLIC_SERVICE_TARGETS.includes('fizzl-testnet'));
  assert.ok(PUBLIC_SERVICE_TARGETS.includes('fizzl-mainnet'));

  const mockFizzlFetch = async (url: string) => {
    if (url.endsWith('/supported')) {
      const net = url.includes('ccd-facilitator') ? 'ccd:testnet' : 'ccd:mainnet';
      return new Response(
        JSON.stringify({
          kinds: [{ scheme: 'exact', network: net, extra: { feePayer: BUYER_ADDR } }],
          operator: { name: 'Fizzl', transactionsJsonUrl: url.replace('/supported', '/transactions.json') },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ transactions: [{ txHash: '0x123' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const probeTestnet = await probePublicService('fizzl-testnet', mockFizzlFetch);
  assert.equal(probeTestnet.ok, true);
  assert.equal(probeTestnet.expectedNetwork, 'ccd:testnet');
  assert.equal(probeTestnet.operatorName, 'Fizzl');
  assert.equal(probeTestnet.transactionsCount, 1);

  const probeMainnet = await probePublicService('fizzl-mainnet', mockFizzlFetch);
  assert.equal(probeMainnet.ok, true);
  assert.equal(probeMainnet.expectedNetwork, 'ccd:mainnet');
  console.log('  [PASS] Check 4: probe-public-services.mjs fizzl-testnet & fizzl-mainnet targets verified offline');
  passed += 1;

  console.log(`\nPASS: verify-escrow-contract-spec (${passed}/4 checks passed)`);
}

run().catch((err) => {
  console.error('FAIL: verify-escrow-contract-spec:', err);
  process.exit(1);
});
