// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 15.2.0 (`AO-15C`) Verification Gate — Verifier-Gated x402 Escrow
 * & M-of-N Human Dispute Settlement (`@agent-os-protocol/concordium-commerce`).
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
  signDecisionReceiptEs256,
  verifyGovernanceAuditBundle,
  type TaskVerifierContract,
} from '@agent-os-protocol/protocol-core';
import {
  VerifierGatedEscrowEngine,
  computeDisputeTermsDigest,
} from '@agent-os-protocol/concordium-commerce';

async function run(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-os-15c-'));
  const engine = new VerifierGatedEscrowEngine();

  const buyerKey = generateKeyPairSync('ed25519');
  const arb1Key = generateKeyPairSync('ed25519');
  const arb2Key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const rogueKey = generateKeyPairSync('ed25519');

  const verifierContract: TaskVerifierContract = {
    id: 'deliverable-json-check',
    kind: 'json-schema',
    description: 'Deliverable JSON must exist and include passed + report keys',
    targetPath: 'deliverable.json',
    requiredKeys: ['passed', 'report'],
    required: true,
  };

  try {
    // ── Check 1: Happy path (draft -> locked -> independent verifier pass -> auto-released) ──
    const draft1 = engine.createDraft({
      escrowId: 'esc_happy_01',
      buyerId: 'did:ccd:buyer-org-a',
      sellerId: 'did:ccd:seller-org-b',
      asset: 'CCD',
      amount: '50000000',
      network: 'ccd:testnet',
      verifierContract,
      arbitrators: ['did:ccd:arb-1', 'did:ccd:arb-2'],
      requiredArbitratorQuorum: 2,
    });

    const lockReceipt1 = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: draft1.escrowId,
        lobby_id: 'org-a',
        decision: 'approved',
        agent_id: draft1.sellerId,
        terms_digest: computeRequestTermsDigest({
          title: 'Lock escrow esc_happy_01',
          category: 'general',
          terms: { amount: draft1.amount, verifier: draft1.verifierContractSha256 },
        }),
        decided_by: draft1.buyerId,
        decided_at: new Date().toISOString(),
      }),
      { privateKey: buyerKey.privateKey, publicKey: buyerKey.publicKey, signerId: draft1.buyerId },
    );

    const locked1 = engine.lockEscrow(draft1.escrowId, { buyerDecisionReceipts: [lockReceipt1] });
    assert.equal(locked1.ok, true);
    if (!locked1.ok) throw new Error('expected lock ok');
    assert.equal(locked1.escrow.state, 'locked');
    assert.ok(locked1.escrow.onChainMemoHash && locked1.escrow.onChainMemoHash.length === 64);

    // Write valid deliverable matching TaskVerifierContract
    const goodPayload = JSON.stringify({ passed: true, report: 'Zero critical issues found' });
    writeFileSync(join(workDir, 'deliverable.json'), goodPayload, 'utf8');
    const goodSha = createHash('sha256').update(goodPayload).digest('hex');

    // Swapped verifierContractSha256 must fail closed (409)
    const swappedRes = await engine.submitDeliveryAndVerify(draft1.escrowId, {
      artifactSha256: goodSha,
      verifierContractSha256: '0'.repeat(64),
      workspaceDir: workDir,
    });
    assert.equal(swappedRes.ok, false);
    if (!swappedRes.ok) assert.equal(swappedRes.code, 'VERIFIER_CONTRACT_MISMATCH');

    // Forged verdict with mismatched artifactSha256 must fail closed (403)
    const forgedRes = await engine.submitDeliveryAndVerify(draft1.escrowId, {
      artifactSha256: goodSha,
      verifierContractSha256: draft1.verifierContractSha256,
      verdict: {
        verdictId: 'forged_1',
        taskId: draft1.escrowId,
        verifierId: verifierContract.id,
        kind: 'json-schema',
        passed: true,
        artifactSha256: 'f'.repeat(64),
        summary: 'Self-claimed pass',
        executedAt: new Date().toISOString(),
        durationMs: 1,
      },
    });
    assert.equal(forgedRes.ok, false);
    if (!forgedRes.ok) assert.equal(forgedRes.code, 'FORGED_VERDICT');

    // Authentic independent verification executes and releases automatically!
    const releasedRes = await engine.submitDeliveryAndVerify(draft1.escrowId, {
      artifactSha256: goodSha,
      verifierContractSha256: draft1.verifierContractSha256,
      workspaceDir: workDir,
    });
    assert.equal(releasedRes.ok, true, `Expected auto-release on passing verifier: ${JSON.stringify(releasedRes)}`);
    if (releasedRes.ok) {
      assert.equal(releasedRes.escrow.state, 'released');
      assert.equal(releasedRes.escrow.settlementOutcome?.sellerSharePct, 100);
      assert.equal(releasedRes.escrow.verificationVerdict?.passed, true);
    }
    console.log('  [PASS] Check 1: Lock -> anti-drain guards (409/403) -> independent verifier pass -> auto-released');

    // ── Check 2: Failed verification blocks release & transitions to disputed with verifiable .agent-os-audit.json ──
    const badWorkDir = mkdtempSync(join(tmpdir(), 'agent-os-15c-bad-'));
    try {
      const draft2 = engine.createDraft({
        escrowId: 'esc_dispute_02',
        buyerId: 'did:ccd:buyer-org-a',
        sellerId: 'did:ccd:seller-org-b',
        asset: 'PLT:EURD',
        amount: '100.00',
        network: 'ccd:testnet',
        verifierContract,
        arbitrators: ['did:ccd:arb-1', 'did:ccd:arb-2'],
        requiredArbitratorQuorum: 2,
      });
      const lockReceipt2 = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: draft2.escrowId,
          lobby_id: 'org-a',
          decision: 'approved',
          agent_id: draft2.sellerId,
          terms_digest: computeRequestTermsDigest({
            title: 'Lock escrow esc_dispute_02',
            category: 'general',
            terms: { amount: draft2.amount, verifier: draft2.verifierContractSha256 },
          }),
          decided_by: draft2.buyerId,
          decided_at: new Date().toISOString(),
        }),
        { privateKey: buyerKey.privateKey, publicKey: buyerKey.publicKey, signerId: draft2.buyerId },
      );
      assert.equal(engine.lockEscrow(draft2.escrowId, { buyerDecisionReceipts: [lockReceipt2] }).ok, true);

      // Missing deliverable.json -> verifier FAILS -> transitions to disputed with audit evidence
      const failedVerify = await engine.submitDeliveryAndVerify(draft2.escrowId, {
        artifactSha256: 'e'.repeat(64),
        verifierContractSha256: draft2.verifierContractSha256,
        workspaceDir: badWorkDir,
      });
      assert.equal(failedVerify.ok, false);
      if (!failedVerify.ok) {
        assert.equal(failedVerify.code, 'VERIFICATION_FAILED_DISPUTED');
        assert.equal(failedVerify.escrow?.state, 'disputed');
        assert.ok(failedVerify.escrow?.disputeEvidenceBundle, 'Dispute must attach tamper-evident audit bundle');
        const auditCheck = verifyGovernanceAuditBundle(failedVerify.escrow!.disputeEvidenceBundle!);
        assert.equal(auditCheck.valid, true, 'Dispute audit bundle must verify cleanly offline');
      }
      console.log('  [PASS] Check 2: Failed verifier blocks release & attaches verified .agent-os-audit.json dispute bundle');

      // ── Check 3: M-of-N (2-of-2) Human Arbitrator Dispute Resolution -> Refunded ──
      const disputedEscrow = engine.getEscrow(draft2.escrowId)!;
      const disputeDigest = computeDisputeTermsDigest({
        escrowId: draft2.escrowId,
        decision: 'refund_buyer',
        sellerSharePct: 0,
        disputeAuditSha256: disputedEscrow.disputeEvidenceBundle!.bundleSha256,
      });

      const arb1Receipt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: draft2.escrowId,
          lobby_id: 'arbitration',
          decision: 'approved',
          agent_id: draft2.sellerId,
          terms_digest: disputeDigest,
          decided_by: 'did:ccd:arb-1',
          decided_at: new Date().toISOString(),
        }),
        { privateKey: arb1Key.privateKey, publicKey: arb1Key.publicKey, signerId: 'did:ccd:arb-1' },
      );

      const arb2Receipt = signDecisionReceiptEs256(
        buildDecisionReceiptPayload({
          request_id: draft2.escrowId,
          lobby_id: 'arbitration',
          decision: 'approved',
          agent_id: draft2.sellerId,
          terms_digest: disputeDigest,
          decided_by: 'did:ccd:arb-2',
          decided_at: new Date().toISOString(),
        }),
        { privateKey: arb2Key.privateKey, publicKey: arb2Key.publicKey, signerId: 'did:ccd:arb-2' },
      );

      const rogueReceipt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: draft2.escrowId,
          lobby_id: 'arbitration',
          decision: 'approved',
          agent_id: draft2.sellerId,
          terms_digest: disputeDigest,
          decided_by: 'did:ccd:rogue',
          decided_at: new Date().toISOString(),
        }),
        { privateKey: rogueKey.privateKey, publicKey: rogueKey.publicKey, signerId: 'did:ccd:rogue' },
      );

      // Non-arbitrator rejected (403)
      const rogueRes = await engine.resolveDisputeWithQuorum(draft2.escrowId, {
        decision: 'refund_buyer',
        arbitratorReceipts: [arb1Receipt, rogueReceipt],
      });
      assert.equal(rogueRes.ok, false);
      if (!rogueRes.ok) assert.equal(rogueRes.code, 'UNAUTHORIZED_ARBITRATOR');

      // Duplicate arbitrator rejected (409)
      const dupRes = await engine.resolveDisputeWithQuorum(draft2.escrowId, {
        decision: 'refund_buyer',
        arbitratorReceipts: [arb1Receipt, arb1Receipt],
      });
      assert.equal(dupRes.ok, false);
      if (!dupRes.ok) assert.equal(dupRes.code, 'DUPLICATE_ARBITRATOR');

      // Insufficient 1-of-2 quorum rejected (409)
      const oneRes = await engine.resolveDisputeWithQuorum(draft2.escrowId, {
        decision: 'refund_buyer',
        arbitratorReceipts: [arb1Receipt],
      });
      assert.equal(oneRes.ok, false);
      if (!oneRes.ok) assert.equal(oneRes.code, 'INSUFFICIENT_ARBITRATOR_QUORUM');

      // Valid 2-of-2 arbitrator quorum (Ed25519 + ES256) refunds buyer cleanly
      const refundRes = await engine.resolveDisputeWithQuorum(draft2.escrowId, {
        decision: 'refund_buyer',
        arbitratorReceipts: [arb1Receipt, arb2Receipt],
      });
      assert.equal(refundRes.ok, true);
      if (refundRes.ok) {
        assert.equal(refundRes.escrow.state, 'refunded');
        assert.equal(refundRes.escrow.settlementOutcome?.buyerRefundPct, 100);
        assert.equal(refundRes.escrow.arbitratorReceipts?.length, 2);
      }
      console.log('  [PASS] Check 3: M-of-N (2-of-2) human arbitrator dispute resolution & buyer refund verified');
    } finally {
      rmSync(badWorkDir, { recursive: true, force: true });
    }

    console.log('\nPASS: verify-escrow-settlement (3/3 checks passed)');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('FAIL: verify-escrow-settlement', err);
  process.exit(1);
});
