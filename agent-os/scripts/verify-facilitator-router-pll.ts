// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 19.4.0 Verification — Autonomous Multi-Facilitator Failover Router &
 * Concordium PLL Adapter (`AO-19E`).
 *
 * Verifies:
 *   1. Ordered failover from HTTP 200 `facilitator_daily_limit` -> HTTP 200
 *      `seller_fee_credit_needed` (surfacing `seller-prepaid-fees` + `feesUrl`) -> `self-hosted`.
 *   2. Fail-closed `REQUIRES_RESIGN_FOR_FEE_PAYER` enforcement when `feePayer` changes across
 *      failover targets, followed by clean settlement when fresh `resignForFeePayer` re-signs.
 *   3. Multi-feed `/transactions.json` reconciliation supporting both `transactions[]` and `items[]`.
 *   4. Full `InMemoryPllEscrowTransport` lock -> finality -> verdict-gated release (fail-closed on
 *      failed verdict) & M-of-N arbitration lifecycle with `PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`.
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import {
  buildFacilitatorDecisionReceiptExtension,
  buildX402DecisionReceiptTerms,
  computeDisputeTermsDigest,
  evaluateFacilitatorCapFallback,
  FacilitatorRouter,
  InMemoryPllEscrowTransport,
  MANDATE_REFUSED_CODE,
  PROTOCOL_LEVEL_ESCROW_MODE,
  REQUIRES_RESIGN_FOR_FEE_PAYER_CODE,
  X402_DECISION_RECEIPT_EXTENSION_KEY,
} from '@agent-os-protocol/concordium-commerce';

const SAMPLE_BUYER = '3kBx2h5Y2veb4hZgAJWPrr8GvQjmryqxTaBpAiMrUDsHWixw2a';
const SAMPLE_SELLER = '4fUk1a1rjx5y8p2vK9mN3qR7sT6uW2xY4zA5bC6dE7fG8hJ9kL';
const SAMPLE_ARB_1 = '3mNp4qR5sT6uV7wX8yZ9aB1cD2eF3gH4jK5mN6pQ7rS8tU9vWx';
const SAMPLE_ARB_2 = '4nPq5rS6tU7vW8xY9zA1bC2dE3fG4hJ5kL6mN7pQ8rS9tU1vWy';
const SAMPLE_FEE_PAYER_FIZZL = '3kBx2h5Y2veb4hZgAJWPrr8GvQjmhCVRmGMggfeEscNF6x3n4b';
const SAMPLE_FEE_PAYER_PARTNER = '4fG8hJ2kL9mN3pQ5rS7tU1vW4xY6zA8bC2dE5fG7hJ9kL1mN3p';

async function main(): Promise<void> {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  };

  console.log('Sprint 19.4.0 — Multi-Facilitator Failover Router & Concordium PLL Adapter Verification\n');

  // 1. Fail-closed REQUIRES_RESIGN_FOR_FEE_PAYER + full ordered failover with re-signing & seller-prepaid-fees guidance
  await check('1. Ordered failover (HTTP 200 cap refusals -> self-hosted) & REQUIRES_RESIGN_FOR_FEE_PAYER guard', async () => {
    const router = new FacilitatorRouter({
      allowLoopback: true,
      chain: [
        {
          id: 'fizzl-mainnet-sponsored',
          presetId: 'fizzl-mainnet-sponsored',
          baseUrl: 'https://checkout.fizzl.eu',
          feePayer: SAMPLE_FEE_PAYER_FIZZL,
        },
        {
          id: 'partner-custom',
          presetId: 'custom',
          baseUrl: 'https://partner.facilitator.example',
          feePayer: SAMPLE_FEE_PAYER_PARTNER,
          operator: {
            name: 'Partner Facilitator',
            sponsorshipCaps: {
              perSellerDailyFree: 5,
              feesUrl: 'https://partner.facilitator.example/fees',
            },
          },
        },
        {
          id: 'self-hosted',
          presetId: 'self-hosted',
          baseUrl: 'http://127.0.0.1:4999',
          feePayer: undefined,
        },
      ],
    });

    // Without resignForFeePayer callback: after Fizzl returns HTTP 200 facilitator_daily_limit,
    // advancing to partner-custom (different feePayer) MUST fail closed with REQUIRES_RESIGN_FOR_FEE_PAYER
    const blockedRes = await router.routeSettlement({
      payload: { signedBy: 'buyer', feePayer: SAMPLE_FEE_PAYER_FIZZL },
      signedForFeePayer: SAMPLE_FEE_PAYER_FIZZL,
      settleWithTarget: async (target) => {
        if (target.id === 'fizzl-mainnet-sponsored') {
          return {
            httpStatus: 200,
            success: false,
            errorReason: 'facilitator_daily_limit',
            error: 'Daily sponsored transaction cap reached',
          };
        }
        throw new Error('Must never submit stale feePayer signature to partner-custom!');
      },
    });
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.code, REQUIRES_RESIGN_FOR_FEE_PAYER_CODE);
    if (!blockedRes.ok && blockedRes.code === REQUIRES_RESIGN_FOR_FEE_PAYER_CODE) {
      assert.equal(blockedRes.nextTarget.id, 'partner-custom');
      assert.equal(blockedRes.previousFeePayer, SAMPLE_FEE_PAYER_FIZZL);
      assert.equal(blockedRes.nextFeePayer, SAMPLE_FEE_PAYER_PARTNER);
    }

    // With resignForFeePayer callback: Fizzl (200 facilitator_daily_limit) -> Partner (200 seller_fee_credit_needed) -> self-hosted (200 settled!)
    const seenFeePayers: Array<string | undefined> = [];
    const settledRes = await router.routeSettlement({
      payload: { signedBy: 'buyer', feePayer: SAMPLE_FEE_PAYER_FIZZL },
      signedForFeePayer: SAMPLE_FEE_PAYER_FIZZL,
      resignForFeePayer: async (ctx) => ({
        payload: { signedBy: 'buyer-resigned', feePayer: ctx.nextFeePayer },
        signedForFeePayer: ctx.nextFeePayer,
      }),
      settleWithTarget: async (target, payload) => {
        seenFeePayers.push(payload.feePayer as string | undefined);
        if (target.id === 'fizzl-mainnet-sponsored') {
          return {
            httpStatus: 200,
            success: false,
            errorReason: 'facilitator_daily_limit',
            error: 'Facilitator daily limit exceeded',
          };
        }
        if (target.id === 'partner-custom') {
          return {
            httpStatus: 200,
            success: false,
            errorReason: 'seller_fee_credit_needed',
            error: 'Seller free sponsorship quota exhausted',
            feesUrl: 'https://partner.facilitator.example/fees',
          };
        }
        return {
          httpStatus: 200,
          success: true,
          txHash: 'ccd_tx_self_hosted_998877',
        };
      },
    });

    assert.equal(settledRes.ok, true);
    if (settledRes.ok) {
      assert.equal(settledRes.settledTarget.id, 'self-hosted');
      assert.equal(settledRes.txHash, 'ccd_tx_self_hosted_998877');
      assert.equal(settledRes.resignedCount, 2);
      assert.equal(settledRes.attempts.length, 3);
      assert.equal(settledRes.sellerGuidance?.recommendedFallback, 'seller-prepaid-fees');
      assert.equal(settledRes.sellerGuidance?.feesUrl, 'https://partner.facilitator.example/fees');
      assert.deepEqual(seenFeePayers, [SAMPLE_FEE_PAYER_FIZZL, SAMPLE_FEE_PAYER_PARTNER, undefined]);
    }
  });

  // 2. Multi-feed `/transactions.json` reconciliation across both `transactions[]` and `items[]`
  await check('2. Cross-feed /transactions.json reconciliation supports transactions[] and items[]', async () => {
    const receiptMemoDigest = createHash('sha256').update('receipt-19e-memo').digest('hex');

    const feedServer = createServer((req, res) => {
      if (req.url === '/feed-a/transactions.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ transactions: [{ txHash: '0xother1', memo: 'unrelated' }] }));
        return;
      }
      if (req.url === '/feed-b/transactions.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            items: [
              {
                txHash: 'ccd_tx_matched_19e',
                memo: `a0e5${receiptMemoDigest}`,
                payTo: SAMPLE_SELLER,
                asset: 'EURR',
                amount: '500000',
                network: 'ccd:mainnet',
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => feedServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (feedServer.address() as { port: number }).port;

    try {
      const router = new FacilitatorRouter({
        allowLoopback: true,
        chain: [
          {
            id: 'feed-a',
            presetId: 'custom',
            baseUrl: `http://127.0.0.1:${port}/feed-a`,
            transactionsJsonUrl: `http://127.0.0.1:${port}/feed-a/transactions.json`,
          },
          {
            id: 'feed-b',
            presetId: 'custom',
            baseUrl: `http://127.0.0.1:${port}/feed-b`,
            transactionsJsonUrl: `http://127.0.0.1:${port}/feed-b/transactions.json`,
          },
        ],
      });

      const reconciled = await router.reconcileAcrossFeeds({
        memoDigest: receiptMemoDigest,
        payTo: SAMPLE_SELLER,
      });
      assert.equal(reconciled.ok, true);
      assert.equal(reconciled.matched, true);
      assert.equal(reconciled.matchedTargetId, 'feed-b');
      assert.equal(reconciled.record?.txHash, 'ccd_tx_matched_19e');
      assert.equal(reconciled.inspectedFeeds.length, 2);
    } finally {
      feedServer.closeAllConnections?.();
      await new Promise<void>((resolve) => feedServer.close(() => resolve()));
    }
  });

  // 3. InMemoryPllEscrowTransport: prepareLock -> verifyLockFinality -> fail-closed failed verdict -> passing release
  await check('3. InMemoryPllEscrowTransport lock -> finality -> verdict-gated release (zero custom contract)', async () => {
    const transport = new InMemoryPllEscrowTransport({ autoFinalize: false });
    assert.equal(transport.mode, PROTOCOL_LEVEL_ESCROW_MODE);
    assert.equal(transport.mode, 'pll-ready-no-custom-contract');

    const verifierSha = createHash('sha256').update('verifier-contract-19e').digest('hex');
    const receiptSha = createHash('sha256').update('buyer-receipt-19e').digest('hex');
    const artifactSha = createHash('sha256').update('deliverable-19e').digest('hex');

    const prepared = await transport.prepareLock({
      commitmentInput: {
        escrowId: 'escrow-pll-release-1',
        network: 'ccd:testnet',
        buyerAddress: SAMPLE_BUYER,
        sellerAddress: SAMPLE_SELLER,
        assetKind: 'PLT',
        amount: '2500000',
        tokenId: 'EURR',
        verifierContractSha256: verifierSha,
        buyerDecisionReceiptDigest: receiptSha,
        arbitrators: [SAMPLE_ARB_1, SAMPLE_ARB_2],
        arbitratorQuorumM: 2,
        expiresAtUnix: Math.floor(Date.now() / 1000) + 3600,
      },
    });
    assert.equal(prepared.state, 'prepared');
    assert.ok(prepared.commitment.memoHex.startsWith('a0e5'));

    // Before finality, verifyLockFinality returns finalized: false
    const preFinality = await transport.verifyLockFinality('escrow-pll-release-1', prepared.commitment.commitmentHex);
    assert.equal(preFinality.finalized, false);

    // Mark finalized & verify finality
    transport.markFinalized('escrow-pll-release-1');
    const postFinality = await transport.verifyLockFinality('escrow-pll-release-1', prepared.commitment.commitmentHex);
    assert.equal(postFinality.finalized, true);
    assert.equal(postFinality.commitmentHex, prepared.commitment.commitmentHex);

    // Failed verdict MUST block release fail-closed
    const blockedRelease = await transport.releaseWithVerdict({
      escrowId: 'escrow-pll-release-1',
      commitmentHex: prepared.commitment.commitmentHex,
      verifierContractSha256: verifierSha,
      verdict: {
        verdictId: 'verd-fail-1',
        taskId: 'escrow-pll-release-1',
        verifierId: 'json-schema-verifier',
        kind: 'json-schema',
        passed: false,
        artifactSha256: artifactSha,
        summary: 'Missing required keys',
        executedAt: new Date().toISOString(),
        durationMs: 9,
      },
    });
    assert.equal(blockedRelease.ok, false);
    assert.equal(blockedRelease.code, 'VERDICT_FAILED_RELEASE_BLOCKED');

    // Passing verdict releases funds cleanly
    const released = await transport.releaseWithVerdict({
      escrowId: 'escrow-pll-release-1',
      commitmentHex: prepared.commitment.commitmentHex,
      verifierContractSha256: verifierSha,
      verdict: {
        verdictId: 'verd-pass-1',
        taskId: 'escrow-pll-release-1',
        verifierId: 'json-schema-verifier',
        kind: 'json-schema',
        passed: true,
        artifactSha256: artifactSha,
        summary: 'All checks passed',
        executedAt: new Date().toISOString(),
        durationMs: 11,
      },
    });
    assert.equal(released.ok, true);
    assert.equal(released.state, 'released');
    assert.equal(released.sellerShareBps, 10000);
    assert.ok(released.settlementTxHash);
  });

  // 4. InMemoryPllEscrowTransport M-of-N cryptographic arbitration settlement
  await check('4. InMemoryPllEscrowTransport M-of-N arbitration quorum & BPS split enforcement', async () => {
    const transport = new InMemoryPllEscrowTransport({ autoFinalize: true });
    const arb1 = generateKeyPairSync('ed25519');
    const arb2 = generateKeyPairSync('ed25519');
    const arbDid1 = SAMPLE_ARB_1;
    const arbDid2 = SAMPLE_ARB_2;

    const verifierSha = createHash('sha256').update('verifier-arb-19e').digest('hex');
    const receiptSha = createHash('sha256').update('buyer-arb-19e').digest('hex');
    const disputeAuditSha = createHash('sha256').update('dispute-bundle-19e').digest('hex');

    const prepared = await transport.prepareLock({
      commitmentInput: {
        escrowId: 'escrow-pll-arb-1',
        network: 'ccd:testnet',
        buyerAddress: SAMPLE_BUYER,
        sellerAddress: SAMPLE_SELLER,
        assetKind: 'CCD',
        amount: '5000000',
        verifierContractSha256: verifierSha,
        buyerDecisionReceiptDigest: receiptSha,
        arbitrators: [arbDid1, arbDid2],
        arbitratorQuorumM: 2,
        expiresAtUnix: Math.floor(Date.now() / 1000) + 3600,
      },
    });

    const disputeDigest = computeDisputeTermsDigest({
      escrowId: 'escrow-pll-arb-1',
      decision: 'partial_settlement',
      sellerSharePct: 60,
      disputeAuditSha256: disputeAuditSha,
    });
    const nowIso = new Date().toISOString();
    const receipt1 = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: 'escrow-pll-arb-1',
        lobby_id: 'arbitration',
        decision: 'approved',
        agent_id: 'escrow-arb',
        terms_digest: disputeDigest,
        decided_by: arbDid1,
        decided_at: nowIso,
      }),
      { privateKey: arb1.privateKey, publicKey: arb1.publicKey, signerId: arbDid1 },
    );
    const receipt2 = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: 'escrow-pll-arb-1',
        lobby_id: 'arbitration',
        decision: 'approved',
        agent_id: 'escrow-arb',
        terms_digest: disputeDigest,
        decided_by: arbDid2,
        decided_at: nowIso,
      }),
      { privateKey: arb2.privateKey, publicKey: arb2.publicKey, signerId: arbDid2 },
    );

    // 1-of-2 must fail closed (`ARBITRATION_QUORUM_NOT_MET`)
    const underQuorum = await transport.settleArbitration({
      escrowId: 'escrow-pll-arb-1',
      commitmentHex: prepared.commitment.commitmentHex,
      disputeAuditSha256: disputeAuditSha,
      sellerShareBps: 6000,
      buyerRefundBps: 4000,
      expectedTermsDigest: disputeDigest,
      arbitratorReceipts: [receipt1],
    });
    assert.equal(underQuorum.ok, false);
    assert.equal(underQuorum.code, 'ARBITRATION_QUORUM_NOT_MET');

    // 2-of-2 settles cleanly at 60/40 BPS split
    const settled = await transport.settleArbitration({
      escrowId: 'escrow-pll-arb-1',
      commitmentHex: prepared.commitment.commitmentHex,
      disputeAuditSha256: disputeAuditSha,
      sellerShareBps: 6000,
      buyerRefundBps: 4000,
      expectedTermsDigest: disputeDigest,
      arbitratorReceipts: [receipt1, receipt2],
    });
    assert.equal(settled.ok, true);
    assert.equal(settled.state, 'settled_by_arbitration');
    assert.equal(settled.sellerShareBps, 6000);
    assert.equal(settled.buyerRefundBps, 4000);
    assert.ok(settled.settlementTxHash);
  });

  // 5. Open Protocol v1.0 facilitator mandate/receipt refusal reasonCodes + /prepare DecisionReceipt extension helper
  await check('5. Open Protocol v1.0 facilitator reasonCodes short-circuit fail-closed & /prepare receipt extension matches spec', async () => {
    let activeCode:
      | 'MANDATE_REVOKED'
      | 'SPEND_CAP_EXCEEDED'
      | 'APPROVAL_REQUIRED'
      | 'TERMS_DIGEST_MISMATCH'
      | 'INVALID_DECISION_RECEIPT' = 'MANDATE_REVOKED';
    let fallbackCalled = false;

    const mockFacilitator = createServer((req, res) => {
      if (req.url === '/primary/settle' && req.method === 'POST') {
        res.writeHead(activeCode === 'SPEND_CAP_EXCEEDED' ? 200 : 403, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: false,
            reasonCode: activeCode,
            error: `Refused by facilitator policy (${activeCode})`,
          }),
        );
        return;
      }
      if (req.url === '/fallback/settle') {
        fallbackCalled = true;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, txHash: 'should_never_run' }));
    });

    await new Promise<void>((resolve) => mockFacilitator.listen(0, '127.0.0.1', resolve));
    const addr = mockFacilitator.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const router = new FacilitatorRouter({
        allowLoopback: true,
        chain: [
          { id: 'fizzl-primary', presetId: 'fizzl-testnet-sponsored', baseUrl: `${base}/primary` },
          { id: 'self-hosted-fallback', presetId: 'self-hosted', baseUrl: `${base}/fallback` },
        ],
      });

      for (const code of [
        'MANDATE_REVOKED',
        'SPEND_CAP_EXCEEDED',
        'APPROVAL_REQUIRED',
        'TERMS_DIGEST_MISMATCH',
        'INVALID_DECISION_RECEIPT',
      ] as const) {
        activeCode = code;
        // Verify evaluateFacilitatorCapFallback never misclassifies SPEND_CAP_EXCEEDED as a sponsorship cap
        const advice = evaluateFacilitatorCapFallback({
          httpStatus: 200,
          errorText: `Mandate refusal: ${code}`,
          reasonCode: code,
          presetId: 'fizzl-testnet-sponsored',
        });
        assert.equal(advice.capReached, false);
        assert.equal(advice.recommendedFallback, 'none');
        assert.equal(advice.mandateRefusalCode, code);

        // Verify live HTTP /settle reads body.reasonCode directly and short-circuits failover
        const res = await router.routeSettlement({ payload: { amount: '1000000' } });
        assert.equal(res.ok, false);
        assert.equal(res.code, MANDATE_REFUSED_CODE);
        if (!res.ok && res.code === MANDATE_REFUSED_CODE) {
          assert.equal(res.reasonCode, code);
          assert.equal(res.attempts.length, 1);
          assert.equal(res.attempts[0]?.outcome, 'mandate_refused');
          assert.equal(res.attempts[0]?.reasonCode, code);
        }
      }
      assert.equal(fallbackCalled, false, 'Mandate/receipt refusal must NEVER fail over to downstream facilitator');

      // Verify /prepare extensions["agent-os-decision-receipt"] terms_digest parity
      const approval = buildX402DecisionReceiptTerms({
        network: 'ccd:testnet',
        payer: SAMPLE_BUYER,
        payTo: SAMPLE_SELLER,
        asset: 'CCD',
        amount: '1000000',
        ticket: 'ticket_fizzl_001',
      });
      const expectedDigest = computeRequestTermsDigest({
        title: 'x402 payment',
        category: 'payment',
        terms: {
          network: 'ccd:testnet',
          payer: SAMPLE_BUYER,
          payTo: SAMPLE_SELLER,
          asset: 'CCD',
          amount: '1000000',
          ticket: 'ticket_fizzl_001',
        },
      });
      assert.equal(approval.termsDigest, expectedDigest);
      const ownerKey = generateKeyPairSync('ed25519');
      const receipt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'x402-prepare-1',
          lobby_id: 'x402-payment',
          decision: 'approved',
          agent_id: SAMPLE_BUYER,
          terms_digest: approval.termsDigest,
          decided_by: 'did:ccd:testnet:owner-1',
          decided_at: new Date().toISOString(),
        }),
        {
          privateKey: ownerKey.privateKey,
          publicKey: ownerKey.publicKey,
          signerId: 'did:ccd:testnet:owner-1',
        },
      );
      const ext = buildFacilitatorDecisionReceiptExtension({
        receipt,
        ownerProof: { proofType: 'zk-adult-v1', proof: 'opaque' },
      });
      assert.equal(ext[X402_DECISION_RECEIPT_EXTENSION_KEY].receipt.payload_digest, receipt.payload_digest);
      assert.ok(ext[X402_DECISION_RECEIPT_EXTENSION_KEY].ownerProof);
    } finally {
      await new Promise<void>((resolve) => mockFacilitator.close(() => resolve()));
    }
  });

  console.log(`\nALL ${passed}/${passed} SPRINT 19.4.0 FACILITATOR ROUTER & PLL TRANSPORT CHECKS PASSED.`);
}

main().catch((err) => {
  console.error('verify-facilitator-router-pll failed:', err);
  process.exit(1);
});
