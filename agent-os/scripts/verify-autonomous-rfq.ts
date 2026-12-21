// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 29.3.0 Verification Gate (`AO-29D`):
 * Autonomous Multi-Agent Sealed-Bid RFQ & Governed Concordium PLL Escrow Trade.
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AGENT_PASSPORT_SCHEMA,
  attachPqCosignature,
  buildDecisionReceiptPayload,
  issueAgentPassport,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import { createMlDsa65Provider, generateMlDsa65KeyPair } from '@agent-os-protocol/pq-crypto';
import {
  ConcordiumPllEscrowTransport,
  RFQ_BUDGET_EXCEEDED_CODE,
  RFQ_QUOTE_COMMITMENT_MISMATCH_CODE,
  awardAndSettleRfq,
  computeRfqAwardTermsDigest,
  createGovernedRfq,
  submitSealedRfqQuote,
  verifyRevealedRfqQuote,
  type FizzlDeliveryProofEnvelope,
} from '@agent-os-protocol/concordium-commerce';

async function main() {
  console.log('\n=== Sprint 29.3.0 — Autonomous Multi-Agent Sealed-Bid RFQ & Escrow Trade (AO-29D) ===');

  const fixture = JSON.parse(
    readFileSync(join(process.cwd(), 'spec/v1.2/vectors/fizzl-live-delivery-replay.json'), 'utf8'),
  ) as {
    responseBody: string;
    expectedTx: string;
    dailyAnchorMemoJson: string;
    envelope: FizzlDeliveryProofEnvelope;
  };

  const mlProvider = createMlDsa65Provider();
  const pqKp = generateMlDsa65KeyPair();
  const issuerEd = generateKeyPairSync('ed25519');
  const buyerEd = generateKeyPairSync('ed25519');

  const buyerAddr = '4UC8o4m8AgTxt5VBFbc2XeWR9dkRsf5n2p3r8u5k2s9m1w8v3x';
  const sellerAddr = '3XSLuJcXg6xEua6iBPnWacc3iWh93yEDMCqX8FbE3RDSbEnT9P';
  const arb1Addr = '4A111111111111111111111111111111111111111111111111';
  const arb2Addr = '4B222222222222222222222222222222222222222222222222';
  const verifierContractSha = createHash('sha256').update('rfq-sla-verifier-v2').digest('hex');

  const sellerPassport = await issueAgentPassport({
    payload: {
      schema: AGENT_PASSPORT_SCHEMA,
      passportId: 'pass_seller_nordic_01',
      agentDid: 'did:ccd:seller-nordic-compute',
      displayName: 'Nordic Compute Seller Agent',
      rootHumanAnchor: `did:ccd:${sellerAddr}`,
      rootHumanAnchorKind: 'concordium-account',
      issuerDid: 'did:ccd:agent-os-issuer',
      delegationCeiling: {
        allowedActions: ['rfq:quote', 'x402:deliver'],
        allowedOrigins: ['https://checkout.fizzl.eu'],
        maxDailySpendUsd: 2000,
        maxDelegationDepth: 1,
      },
      trackRecord: {
        attestationsMerkleRoot: 'b'.repeat(64),
        verifiedTaskCount: 85,
        refusalCount: 1,
        zeroIncidentStreak: 85,
        deliveryScorePct: 99.1,
      },
      revocationPointer: 'https://agent-os-protocol.com/verify',
      issuedAt: '2026-12-12T00:00:00Z',
      expiresAt: '2027-12-12T00:00:00Z',
    },
    issuerPrivateKey: issuerEd.privateKey,
    issuerPublicKey: issuerEd.publicKey,
    pq: {
      provider: mlProvider,
      privateKey: pqKp.secretKey,
      publicKeyBase64Url: pqKp.publicKeyBase64Url,
    },
  });

  const rfq = createGovernedRfq({
    rfqId: 'rfq-2026-12-001',
    buyerAgentDid: 'did:ccd:buyer-agent-01',
    buyerAccount: buyerAddr,
    taskSpecSha256: 'c'.repeat(64),
    verifierContractSha256: verifierContractSha,
    maxBudgetAtomic: '5000000',
    assetKind: 'PLT',
    tokenId: 'EURR',
    network: 'ccd:testnet',
    minDeliveryScorePct: 95,
    expiresAtUnix: 1_800_000_000,
  });

  const commit = submitSealedRfqQuote({
    rfqId: rfq.rfqId,
    sellerAgentDid: sellerPassport.payload.agentDid,
    sellerAccount: sellerAddr,
    priceAtomic: '3200000',
    slaSeconds: 60,
    nonce: 'nonce-sealed-99',
  });

  // Tampered reveal rejected (anti-front-running)
  const badReveal = await verifyRevealedRfqQuote({
    rfq,
    commit,
    reveal: {
      rfqId: rfq.rfqId,
      sellerAgentDid: sellerPassport.payload.agentDid,
      sellerAccount: sellerAddr,
      priceAtomic: '3199999', // altered after commit!
      slaSeconds: 60,
      nonce: 'nonce-sealed-99',
      sellerPassport,
    },
    trustedPassportIssuerPems: [sellerPassport.issuerPublicKeyPem],
    pqProvider: mlProvider,
    requirePq: true,
  });
  assert.equal(badReveal.ok, false);
  if (!badReveal.ok) assert.equal(badReveal.code, RFQ_QUOTE_COMMITMENT_MISMATCH_CODE);

  // Over-budget quote rejected
  const overCommit = submitSealedRfqQuote({
    rfqId: rfq.rfqId,
    sellerAgentDid: sellerPassport.payload.agentDid,
    sellerAccount: sellerAddr,
    priceAtomic: '9000000',
    slaSeconds: 60,
    nonce: 'nonce-over',
  });
  const overCheck = await verifyRevealedRfqQuote({
    rfq,
    commit: overCommit,
    reveal: {
      rfqId: rfq.rfqId,
      sellerAgentDid: sellerPassport.payload.agentDid,
      sellerAccount: sellerAddr,
      priceAtomic: '9000000',
      slaSeconds: 60,
      nonce: 'nonce-over',
      sellerPassport,
    },
    trustedPassportIssuerPems: [sellerPassport.issuerPublicKeyPem],
    pqProvider: mlProvider,
    requirePq: true,
  });
  assert.equal(overCheck.ok, false);
  if (!overCheck.ok) assert.equal(overCheck.code, RFQ_BUDGET_EXCEEDED_CODE);

  // End-to-end governed RFQ award + VoP + Hybrid PQ Receipt + PLL Escrow + Fizzl Delivery
  const termsDigest = computeRfqAwardTermsDigest(rfq, commit, [arb1Addr, arb2Addr]);
  const classicalReceipt = signDecisionReceiptEd25519(
    buildDecisionReceiptPayload({
      request_id: 'req-rfq-award-1',
      decision: 'approved',
      decided_by: buyerAddr,
      terms_digest: termsDigest,
    }),
    { privateKey: buyerEd.privateKey, publicKey: buyerEd.publicKey },
  );
  const hybridReceipt = await attachPqCosignature(classicalReceipt, {
    provider: mlProvider,
    privateKey: pqKp.secretKey,
    publicKeyBase64Url: pqKp.publicKeyBase64Url,
  });

  let commitmentHex: string | undefined;
  const transport = new ConcordiumPllEscrowTransport({
    async submitPllLock(p) {
      commitmentHex = p.commitmentHex;
      return { txHash: createHash('sha256').update(`lock:${p.escrowId}`).digest('hex'), blockHeight: 16_000_000, finalized: true };
    },
    async queryPllLockFinality() {
      return { finalized: true, blockHeight: 16_000_001, commitmentHex };
    },
    async submitPllRelease(p) {
      return { finalized: true, commitmentHex: p.commitmentHex, txHash: createHash('sha256').update(`rel:${p.escrowId}`).digest('hex') };
    },
    async submitPllArbitration(p) {
      return { txHash: createHash('sha256').update(`arb:${p.escrowId}`).digest('hex') };
    },
  });

  const award: Parameters<typeof awardAndSettleRfq>[0] = {
    rfq,
    winningCommit: commit,
    winningReveal: {
      rfqId: rfq.rfqId,
      sellerAgentDid: sellerPassport.payload.agentDid,
      sellerAccount: sellerAddr,
      priceAtomic: '3200000',
      slaSeconds: 60,
      nonce: 'nonce-sealed-99',
      sellerPassport,
    },
    trustedPassportIssuerPems: [sellerPassport.issuerPublicKeyPem],
    vopInput: {
      request: {
        expectedLegalName: 'Nordic Compute ApS',
        payTo: sellerAddr, network: rfq.network,
      },
      provider: {
        name: 'payonce-vop-test',
        async checkPayee() {
          return {
            verdict: 'MATCH',
            matchedLegalName: 'Nordic Compute ApS',
            confidence: 1.0,
            provider: 'payonce-vop-test',
            reasons: [],
            checkedAt: new Date().toISOString(),
          };
        },
      },
    },
    buyerApprovalReceipt: hybridReceipt,
    expectedApprovalTermsDigest: termsDigest,
    trustedBuyerPublicKeyPem: buyerEd.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    pqProvider: mlProvider,
    requirePq: true,
    escrowTransport: transport,
    arbitrators: [arb1Addr, arb2Addr],
    deliveryEnvelope: fixture.envelope,
    expectedDeliveryTx: fixture.expectedTx,
    expectedDeliveryBody: fixture.responseBody,
    dailyAnchorMemoJson: fixture.dailyAnchorMemoJson,
    requireJevDelivered: false,
  };
  assert.equal((await awardAndSettleRfq({ ...award, trustedBuyerPublicKeyPem: undefined })).ok, false);
  assert.equal((await awardAndSettleRfq({ ...award, arbitrators: [arb1Addr] })).ok, false);
  assert.equal((await awardAndSettleRfq({ ...award, rfq: { ...rfq, tokenId: 'other' } })).ok, false);
  assert.equal(commitmentHex, undefined);
  const settled = await awardAndSettleRfq(award);
  assert.equal(settled.ok, true);
  if (settled.ok) {
    assert.equal(settled.tradeReceipt.schema, 'agent-os-autonomous-trade-receipt/v2');
    assert.equal(settled.tradeReceipt.tradeReceiptSha256.length, 64);
  }
  console.log('  [PASS] Commit-reveal RFQ, anti-front-running, AgentPassport v2, VoP, Hybrid PQ & PLL Escrow Trade Receipt verified');
}

main().catch((err) => {
  console.error('[verify-autonomous-rfq] FAILED:', err);
  process.exit(1);
});
