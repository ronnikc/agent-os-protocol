#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 37 / Sprint `37.5.0` (`v5.7.0`) Labor Market — PR 1 Core Verification Gate
 * (`verify-phase37-labor-market-core`).
 *
 * Deterministically verifies offline:
 *   1. Specialist discovery, AgentPassport v2, anti-Sybil proof-backed reputation,
 *      v5.5.0 JobDefinitionContract & v5.6.0 jobServiceRef binding + pagination.
 *   2. Spend Control enforcement: browse_only denied, hard-limit breaches ALWAYS denied
 *      (never escalated or overridable via approveHire), eligible orders above autoApproveMax
 *      escalate to approval_pending and transition only with a valid signed DecisionReceipt.
 *   3. Cross-connection SQLite WAL concurrency & restart persistence: two separate coordinator
 *      instances sharing one SQLite file cannot oversubscribe a budget; identical purchaseId
 *      replay is idempotent while changed terms fail closed with LABOR_PURCHASE_TERMS_MISMATCH.
 *   4. Nested delegation attenuation: budget, expiry, depth, and specialist subset bounds.
 *   5. Pre-payment criteriaHash timing: pre-funding commitment succeeds; post-funding/missing
 *      commitment yields criteria_timing_unproven and holds settlement even when bytes match.
 *   6. Independent verification & settlement separation: digest match alone never releases;
 *      caller-supplied verdict refused; verified_live refuses sim_ refs & missing live transport;
 *      unfinalized funding returns pending_finality; passing verifier releases once; conflicting
 *      second disposition rejected (LABOR_DISPOSITION_ALREADY_FINALIZED).
 *   7. Evaluation failure & M-of-N dispute resolution: failing verifier auto-disputes with
 *      .agent-os-audit.json evidence bundle and freezes release; buyer/seller self-arbitration
 *      rejected; < M quorum rejected; valid M-of-N arbitrator receipts finalize once.
 *   8. Pinned x402 recovery profile (#3848 409 -> 503 keeping reservation/purchaseId, #4774 202
 *      reconciliationRequired refused before payment confirmation & pausing retries after) +
 *      Hedera observation rules (unknown vs confirmed_absent, fresh tx requiring new purchaseId).
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  computeVerifierContractSha256,
  issueAgentPassport,
  signDecisionReceiptEd25519,
  type TaskVerifierContract,
  type VerifiedReputationProof,
} from '@agent-os-protocol/protocol-core';
import {
  AgentLaborMarketCoordinator,
  LABOR_MARKET_ERROR_CODES,
  X402_RECOVERY_PROFILE,
  computeLaborDisputeResolutionDigest,
  computeSpendControlPolicyDigest,
  evaluateHederaObservation,
  validateConcordiumPllRailSupport,
  type LiveSettlementTransportVerifier,
  type SignedSpendControlPolicy,
  type SpendControlPolicyPayload,
} from '@agent-os-protocol/concordium-commerce';

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function sha256(s: string | Buffer): string {
  return createHash('sha256').update(s).digest('hex');
}

function makeEd25519() {
  return generateKeyPairSync('ed25519');
}

function signReceipt(
  kp: ReturnType<typeof makeEd25519>,
  signerId: string,
  requestId: string,
  termsDigest: string,
  decision: 'approved' | 'rejected' = 'approved',
) {
  const payload = buildDecisionReceiptPayload({
    request_id: requestId,
    lobby_id: 'labor-market-test',
    decision,
    agent_id: 'buyer-agent',
    terms_digest: termsDigest,
    decided_by: signerId,
    decided_at: new Date().toISOString(),
  });
  return signDecisionReceiptEd25519(payload, {
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
    signerId,
  });
}

function makeSignedPolicy(overrides: Partial<SpendControlPolicyPayload> = {}): SignedSpendControlPolicy {
  const now = Date.now();
  const base: SpendControlPolicyPayload = {
    schema: 'agent-os-spend-control-policy/v1',
    policyId: `pol_${randomUUID().slice(0, 8)}`,
    budgetId: `bud_${randomUUID().slice(0, 8)}`,
    version: 1,
    ownerDid: 'did:ccd:testnet:4OwnerTestAccount111111111111111111111111111111111',
    ownerAccountAddress: '4OwnerTestAccount111111111111111111111111111111111',
    agentDid: 'did:ccd:testnet:4BuyerAgentDid1111111111111111111111111111111111',
    network: 'ccd:testnet',
    payerAddress: '4PayerDedicatedAcct1111111111111111111111111111111',
    bindingNonce: '0',
    asset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
    feeAsset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
    approvalMode: 'auto_within_limits',
    limits: {
      maxPerOrderAtomic: '1000',
      maxDailyAtomic: '1500',
      dailyResetTz: 'UTC',
      maxTotalPolicy: { mode: 'capped', atomic: '5000' },
      maxOrderCountPolicy: { mode: 'capped', count: 10 },
      maxBuyerFeeAtomic: '100',
      autoApproveMaxAtomic: '600',
      usdLimits: { enabled: false },
    },
    sellerScope: { mode: 'explicit_any_verified' },
    serviceScope: { mode: 'explicit_any_for_seller' },
    allowedOperations: ['x402-pay'],
    issuedAt: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 3_600_000).toISOString(),
    ...overrides,
  };
  const digest = computeSpendControlPolicyDigest(base);
  return {
    ...base,
    policyDigest: digest,
    ownerSignature: {
      scheme: 'ed25519',
      signerRef: base.ownerDid,
      signature: 'test-ed25519-sig',
      signedAt: base.issuedAt,
    },
  };
}

function makeVerifier(targetPath = 'report.json'): TaskVerifierContract {
  return {
    id: 'deliverable-report-exists',
    kind: 'file-exists',
    description: 'Verifies deliverable report file exists in workspace',
    targetPath,
    required: true,
    timeoutMs: 5_000,
  };
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-labor-market-core — Sprint 37.5.0 PR 1 gate\n');

  const tmp = mkdtempSync(join(tmpdir(), 'aos-labor-market-'));
  const ownerKp = makeEd25519();
  const issuerKp = makeEd25519();
  const buyer1Kp = makeEd25519();
  const arb1Kp = makeEd25519();
  const arb2Kp = makeEd25519();
  const sellerKp = makeEd25519();

  const specialistDid = 'did:ccd:testnet:4SpecialistQuoteEval11111111111111111111111111';
  const principalDid = 'did:ccd:testnet:4BuyerAgentDid1111111111111111111111111111111111';
  const arb1Did = 'did:ccd:testnet:4ArbitratorOne1111111111111111111111111111111111';
  const arb2Did = 'did:ccd:testnet:4ArbitratorTwo1111111111111111111111111111111111';

  const nowIso = new Date().toISOString();
  const futureIso = new Date(Date.now() + 1_800_000).toISOString();
  const earlierIso = new Date(Date.now() - 120_000).toISOString();

  const makeValidProof = (buyerDid: string, buyerKp: ReturnType<typeof makeEd25519>, escrowId: string): VerifiedReputationProof => {
    const artifactSha256 = sha256(`artifact:${escrowId}`);
    const receipt = signReceipt(buyerKp, buyerDid, `req_${escrowId}`, sha256(`terms:${escrowId}`));
    return {
      proofId: `prf_${escrowId}`,
      packageId: specialistDid,
      buyerDid,
      escrowId,
      escrowState: 'released',
      artifactSha256,
      verdict: {
        verdictId: `vd_${escrowId}`,
        taskId: escrowId,
        verifierId: 'deliverable-report-exists',
        kind: 'file-exists',
        passed: true,
        artifactSha256,
        summary: 'Passed verification',
        executedAt: nowIso,
        durationMs: 1,
      },
      buyerDecisionReceipt: receipt,
      recordedAt: nowIso,
    };
  };

  try {
    await check('1. Specialist registration: AgentPassport v2, anti-Sybil reputation, v5.5/v5.6 refs & pagination', async () => {
      const lm = new AgentLaborMarketCoordinator();
      try {
        const passport = await issueAgentPassport({
          payload: {
            schema: 'agent-os-passport/v2',
            passportId: 'pass_quote_01',
            agentDid: specialistDid,
            displayName: 'Quote Evaluator Pro',
            rootHumanAnchor: '4RootHuman11111111111111111111111111111111111111111',
            rootHumanAnchorKind: 'concordium-account',
            issuerDid: 'did:ccd:testnet:4Issuer111111111111111111111111111111111111111',
            delegationCeiling: {
              allowedActions: ['x402-pay'],
              allowedOrigins: ['https://specialist.example'],
              maxDailySpendUsd: 50,
              maxDelegationDepth: 2,
            },
            trackRecord: {
              attestationsMerkleRoot: sha256('merkle-root'),
              verifiedTaskCount: 1,
              refusalCount: 0,
              zeroIncidentStreak: 1,
              deliveryScorePct: 100,
            },
            revocationPointer: 'https://issuer.example/revocations',
            issuedAt: earlierIso,
            expiresAt: futureIso,
          },
          issuerPrivateKey: issuerKp.privateKey,
          issuerPublicKey: issuerKp.publicKey,
        });

        const goodProof = makeValidProof('did:ccd:testnet:buyer1', buyer1Kp, 'esc_1');
        // Forged/self-signed duplicate buyer proof MUST be rejected by anti-Sybil check
        const dupProof = makeValidProof('did:ccd:testnet:buyer1', buyer1Kp, 'esc_2');
        const badProof: VerifiedReputationProof = {
          ...makeValidProof('did:ccd:testnet:buyer2', buyer1Kp, 'esc_bad'),
          buyerDecisionReceipt: {
            ...makeValidProof('did:ccd:testnet:buyer2', buyer1Kp, 'esc_bad').buyerDecisionReceipt,
            signature: 'invalid-signature',
          },
        };

        const listing = await lm.registerSpecialist({
          specialistDid,
          displayName: 'Quote Evaluator Pro',
          payeeAddress: '4SpecialistPayee11111111111111111111111111111111111',
          sellerOrigin: 'https://specialist.example',
          supportedNetworks: ['ccd:testnet'],
          supportedAssetIds: ['CCD'],
          capabilities: ['supplier-quote-comparison'],
          passport,
          passportOptions: { trustedIssuerPublicKeyPems: [issuerKp.publicKey.export({ type: 'spki', format: 'pem' }).toString()] },
          reputationProofs: [goodProof, dupProof, badProof],
          selfClaimedRating: 999, // Must be ignored
          jobDefinitionRef: { jobDefinitionId: 'supplier-quote-eval', revision: '1.0', contentSha256: sha256('job-def') },
          jobServiceRef: { serviceId: 'svc_quote_1', activeRevision: 2 },
        });

        assert.equal(listing.passportVerified, true);
        assert.equal(listing.reputation.verifiedBuyerCount, 1);
        assert.ok(listing.reputation.rejectedProofs.length >= 2);
        assert.equal(listing.jobDefinitionRef?.jobDefinitionId, 'supplier-quote-eval');
        assert.equal(listing.jobServiceRef?.serviceId, 'svc_quote_1');

        const page = lm.listSpecialists({ capability: 'supplier-quote-comparison', network: 'ccd:testnet', page: 1, pageSize: 10 });
        assert.equal(page.total, 1);
        assert.equal(page.page, 1);
        assert.equal(page.page_size, 10);
        assert.equal(page.data[0].specialistDid, specialistDid);
      } finally {
        lm.close();
      }
    });

    await check('2. Spend Control: browse_only & hard-limit breaches ALWAYS deny (never overridable); eligible over-auto escalates', async () => {
      const lm = new AgentLaborMarketCoordinator({
        defaultTrustedApproverKeys: [ownerKp.publicKey],
      });
      try {
        await lm.registerSpecialist({
          specialistDid,
          displayName: 'Quote Evaluator',
          payeeAddress: '4SpecialistPayee11111111111111111111111111111111111',
          sellerOrigin: 'https://specialist.example',
          supportedNetworks: ['ccd:testnet'],
          supportedAssetIds: ['CCD'],
          capabilities: ['eval'],
        });
        const verifier = makeVerifier();
        const vSha = computeVerifierContractSha256(verifier);
        const cHash = sha256('criteria-v1');
        lm.registerCriteriaCommitment({
          commitmentEvidenceId: 'cmt_1',
          criteriaHash: cHash,
          verifierContractSha256: vSha,
          committedBy: principalDid,
          committedAt: earlierIso,
          evidenceRef: 'git:commit:abc',
        });

        // A) browse_only denied
        const browsePolicy = makeSignedPolicy({
          approvalMode: 'browse_only',
          limits: {
            maxPerOrderAtomic: '1000',
            maxDailyAtomic: '1500',
            dailyResetTz: 'UTC',
            maxTotalPolicy: { mode: 'capped', atomic: '5000' },
            maxOrderCountPolicy: { mode: 'capped', count: 10 },
            maxBuyerFeeAtomic: '100',
            autoApproveMaxAtomic: null,
            usdLimits: { enabled: false },
          },
        });
        const browseDenied = lm.proposeHire({
          purchaseId: 'pur_browse',
          principalDid,
          specialistDid,
          taskSpec: 'Evaluate quotes',
          network: 'ccd:testnet',
          assetId: 'CCD',
          maxBudgetAtomic: '200',
          feeTerms: { maxFeeAtomic: '10' },
          expiresAt: futureIso,
          spendPolicy: browsePolicy,
          payerAvailableAssetAtomic: 10_000n,
          verifierContract: verifier,
          criteriaHash: cHash,
          commitmentEvidenceId: 'cmt_1',
          settlementPath: 'escrow_funding',
          settlementMode: 'simulated',
        });
        assert.equal(browseDenied.status, 'denied');
        assert.equal(browseDenied.spendDecisionCode, 'SPEND_MODE_BROWSE_ONLY');

        // B) Hard per-order breach ALWAYS denies and approveHire MUST refuse override
        const activePolicy = makeSignedPolicy();
        const hardBreach = lm.proposeHire({
          purchaseId: 'pur_hard_breach',
          principalDid,
          specialistDid,
          taskSpec: 'Evaluate quotes (over cap)',
          network: 'ccd:testnet',
          assetId: 'CCD',
          maxBudgetAtomic: '1200', // > maxPerOrderAtomic (1000)
          feeTerms: { maxFeeAtomic: '10' },
          expiresAt: futureIso,
          spendPolicy: activePolicy,
          payerAvailableAssetAtomic: 10_000n,
          verifierContract: verifier,
          criteriaHash: cHash,
          commitmentEvidenceId: 'cmt_1',
          settlementPath: 'escrow_funding',
          settlementMode: 'simulated',
        });
        assert.equal(hardBreach.status, 'denied');
        assert.equal(hardBreach.spendDecisionCode, 'SPEND_HARD_PER_ORDER_EXCEEDED');
        assert.throws(
          () =>
            lm.approveHire({
              contractId: hardBreach.contractId,
              operationId: 'op_try_bypass',
              decisionReceipt: signReceipt(ownerKp, activePolicy.ownerDid, hardBreach.contractId, hardBreach.termsDigest),
            }),
          new RegExp(LABOR_MARKET_ERROR_CODES.HARD_LIMIT_DENIED),
        );

        // C) Eligible order above autoApproveMax (600) but <= maxPerOrder (1000) escalates -> approval_pending -> reserved
        const escalated = lm.proposeHire({
          purchaseId: 'pur_escalate',
          principalDid,
          specialistDid,
          taskSpec: 'Evaluate quotes (escalate)',
          network: 'ccd:testnet',
          assetId: 'CCD',
          maxBudgetAtomic: '800',
          feeTerms: { maxFeeAtomic: '10' },
          expiresAt: futureIso,
          spendPolicy: activePolicy,
          payerAvailableAssetAtomic: 10_000n,
          verifierContract: verifier,
          criteriaHash: cHash,
          commitmentEvidenceId: 'cmt_1',
          settlementPath: 'escrow_funding',
          settlementMode: 'simulated',
        });
        assert.equal(escalated.status, 'approval_pending');
        assert.equal(escalated.spendDecisionCode, 'SPEND_OWNER_APPROVAL_REQUIRED');

        const approved = lm.approveHire({
          contractId: escalated.contractId,
          operationId: 'op_approve_1',
          decisionReceipt: signReceipt(ownerKp, activePolicy.ownerDid, escalated.contractId, escalated.termsDigest),
        });
        assert.equal(approved.status, 'reserved');
      } finally {
        lm.close();
      }
    });

    await check('3. Cross-connection SQLite WAL budget reservation, idempotency & changed-terms replay protection', async () => {
      const dbPath = join(tmp, 'shared-lm.sqlite');
      const lm1 = new AgentLaborMarketCoordinator({ dbPath });
      const lm2 = new AgentLaborMarketCoordinator({ dbPath });
      try {
        await lm1.registerSpecialist({
          specialistDid,
          displayName: 'Quote Evaluator',
          payeeAddress: '4SpecialistPayee11111111111111111111111111111111111',
          sellerOrigin: 'https://specialist.example',
          supportedNetworks: ['ccd:testnet'],
          supportedAssetIds: ['CCD'],
          capabilities: ['eval'],
        });
        const verifier = makeVerifier();
        const vSha = computeVerifierContractSha256(verifier);
        const cHash = sha256('criteria-conc');
        lm1.registerCriteriaCommitment({
          commitmentEvidenceId: 'cmt_conc',
          criteriaHash: cHash,
          verifierContractSha256: vSha,
          committedBy: principalDid,
          committedAt: earlierIso,
          evidenceRef: 'git:commit:conc',
        });
        const policy = makeSignedPolicy({
          limits: {
            maxPerOrderAtomic: '1000',
            maxDailyAtomic: '1000',
            dailyResetTz: 'UTC',
            maxTotalPolicy: { mode: 'capped', atomic: '1000' },
            maxOrderCountPolicy: { mode: 'capped', count: 5 },
            maxBuyerFeeAtomic: '100',
            autoApproveMaxAtomic: '1000',
            usdLimits: { enabled: false },
          },
        });

        const baseInput = {
          principalDid,
          specialistDid,
          taskSpec: 'Concurrent job',
          network: 'ccd:testnet',
          assetId: 'CCD',
          maxBudgetAtomic: '600',
          feeTerms: { maxFeeAtomic: '10' },
          expiresAt: futureIso,
          spendPolicy: policy,
          payerAvailableAssetAtomic: 10_000n,
          verifierContract: verifier,
          criteriaHash: cHash,
          commitmentEvidenceId: 'cmt_conc',
          settlementPath: 'escrow_funding' as const,
          settlementMode: 'simulated' as const,
        };

        // Connection 1 reserves 600/1000; Connection 2 attempting another 600/1000 MUST be denied (1200 > 1000)
        const c1 = lm1.proposeHire({ ...baseInput, purchaseId: 'pur_conc_1' });
        assert.equal(c1.status, 'reserved');
        const c2 = lm2.proposeHire({ ...baseInput, purchaseId: 'pur_conc_2' });
        assert.equal(c2.status, 'denied');
        assert.equal(c2.spendDecisionCode, 'SPEND_HARD_DAILY_EXCEEDED');

        // Idempotent replay with identical terms returns exact same contract
        const c1Replay = lm2.proposeHire({ ...baseInput, purchaseId: 'pur_conc_1' });
        assert.equal(c1Replay.contractId, c1.contractId);

        // Changed terms on same purchaseId MUST fail closed
        assert.throws(
          () => lm2.proposeHire({ ...baseInput, purchaseId: 'pur_conc_1', maxBudgetAtomic: '500' }),
          new RegExp(LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH),
        );
      } finally {
        lm1.close();
        lm2.close();
      }
    });

    await check('4. Nested delegation attenuation rejects over-budget, later expiry & out-of-subset specialist', async () => {
      const lm = new AgentLaborMarketCoordinator();
      try {
        await lm.registerSpecialist({
          specialistDid,
          displayName: 'Quote Evaluator',
          payeeAddress: '4SpecialistPayee11111111111111111111111111111111111',
          sellerOrigin: 'https://specialist.example',
          supportedNetworks: ['ccd:testnet'],
          supportedAssetIds: ['CCD'],
          capabilities: ['eval'],
        });
        const verifier = makeVerifier();
        const vSha = computeVerifierContractSha256(verifier);
        const cHash = sha256('criteria-del');
        lm.registerCriteriaCommitment({
          commitmentEvidenceId: 'cmt_del',
          criteriaHash: cHash,
          verifierContractSha256: vSha,
          committedBy: principalDid,
          committedAt: earlierIso,
          evidenceRef: 'git:commit:del',
        });
        const policy = makeSignedPolicy({ limits: { maxPerOrderAtomic: '1000', maxDailyAtomic: '5000', dailyResetTz: 'UTC', maxTotalPolicy: { mode: 'unlimited' }, maxOrderCountPolicy: { mode: 'unlimited' }, maxBuyerFeeAtomic: '100', autoApproveMaxAtomic: '1000', usdLimits: { enabled: false } } });
        const parent = lm.proposeHire({
          purchaseId: 'pur_parent',
          principalDid,
          specialistDid,
          taskSpec: 'Parent engagement',
          network: 'ccd:testnet',
          assetId: 'CCD',
          maxBudgetAtomic: '500',
          feeTerms: { maxFeeAtomic: '10' },
          expiresAt: futureIso,
          spendPolicy: policy,
          payerAvailableAssetAtomic: 10_000n,
          verifierContract: verifier,
          criteriaHash: cHash,
          commitmentEvidenceId: 'cmt_del',
          settlementPath: 'escrow_funding',
          settlementMode: 'simulated',
        });
        assert.equal(parent.status, 'reserved');

        // Child exceeding parent remaining budget
        assert.throws(
          () =>
            lm.proposeHire({
              purchaseId: 'pur_child_big',
              principalDid,
              specialistDid,
              taskSpec: 'Child too big',
              network: 'ccd:testnet',
              assetId: 'CCD',
              maxBudgetAtomic: '501',
              feeTerms: { maxFeeAtomic: '10' },
              expiresAt: futureIso,
              spendPolicy: policy,
              payerAvailableAssetAtomic: 10_000n,
              verifierContract: verifier,
              criteriaHash: cHash,
              commitmentEvidenceId: 'cmt_del',
              settlementPath: 'escrow_funding',
              settlementMode: 'simulated',
              parentContractId: parent.contractId,
            }),
          new RegExp(LABOR_MARKET_ERROR_CODES.DELEGATION_ATTENUATION_VIOLATION),
        );

        // Child outside allowed specialist list
        assert.throws(
          () =>
            lm.proposeHire({
              purchaseId: 'pur_child_spec',
              principalDid,
              specialistDid,
              taskSpec: 'Child unauthorized specialist',
              network: 'ccd:testnet',
              assetId: 'CCD',
              maxBudgetAtomic: '100',
              feeTerms: { maxFeeAtomic: '10' },
              expiresAt: futureIso,
              spendPolicy: policy,
              payerAvailableAssetAtomic: 10_000n,
              verifierContract: verifier,
              criteriaHash: cHash,
              commitmentEvidenceId: 'cmt_del',
              settlementPath: 'escrow_funding',
              settlementMode: 'simulated',
              parentDelegation: {
                remainingBudgetAtomic: '400',
                expiresAt: futureIso,
                maxDelegationDepth: 2,
                currentDepth: 0,
                allowedSpecialistDids: ['did:ccd:testnet:other'],
              },
            }),
          new RegExp(LABOR_MARKET_ERROR_CODES.DELEGATION_ATTENUATION_VIOLATION),
        );
      } finally {
        lm.close();
      }
    });

    await check('5. Pre-payment criteriaHash timing: post-funding commitment yields criteria_timing_unproven & holds funds', async () => {
      const lm = new AgentLaborMarketCoordinator();
      const wsDir = mkdtempSync(join(tmp, 'ws-timing-'));
      try {
        await lm.registerSpecialist({
          specialistDid,
          displayName: 'Quote Evaluator',
          payeeAddress: '4SpecialistPayee11111111111111111111111111111111111',
          sellerOrigin: 'https://specialist.example',
          supportedNetworks: ['ccd:testnet'],
          supportedAssetIds: ['CCD'],
          capabilities: ['eval'],
        });
        const verifier = makeVerifier('report.json');
        const vSha = computeVerifierContractSha256(verifier);
        const lateCriteria = sha256('late-criteria');
        const fundedAt = new Date(Date.now() - 60_000).toISOString();
        const committedAfterFunding = new Date(Date.now() - 10_000).toISOString();

        lm.registerCriteriaCommitment({
          commitmentEvidenceId: 'cmt_late',
          criteriaHash: lateCriteria,
          verifierContractSha256: vSha,
          committedBy: principalDid,
          committedAt: committedAfterFunding,
          evidenceRef: 'git:commit:late',
        });

        const policy = makeSignedPolicy();
        const contract = lm.proposeHire({
          purchaseId: 'pur_late_criteria',
          principalDid,
          specialistDid,
          taskSpec: 'Late criteria test',
          network: 'ccd:testnet',
          assetId: 'CCD',
          maxBudgetAtomic: '300',
          feeTerms: { maxFeeAtomic: '10' },
          expiresAt: futureIso,
          spendPolicy: policy,
          payerAvailableAssetAtomic: 10_000n,
          verifierContract: verifier,
          criteriaHash: lateCriteria,
          commitmentEvidenceId: 'cmt_late',
          settlementPath: 'escrow_funding',
          settlementMode: 'simulated',
        });
        await lm.recordFundingObservation({
          contractId: contract.contractId,
          operationId: 'op_fund_late',
          outcome: 'confirmed',
          lockRef: 'sim_lock_late',
          finalizedAt: fundedAt,
        });

        const bytes = Buffer.from('{"ok":true}');
        writeFileSync(join(wsDir, 'report.json'), bytes);

        const held = await lm.verifyAndSettle({
          contractId: contract.contractId,
          operationId: 'op_verify_late',
          deliverableBytes: bytes,
          deliverableSha256: sha256(bytes),
          deliverableWorkspaceDir: wsDir,
        });
        assert.equal(held.artifactAvailabilityObservation, 'available_digest_verified');
        assert.equal(held.criteriaTimingStatus, 'criteria_timing_unproven');
        assert.equal(held.status, 'on_hold');
        assert.notEqual(held.escrowDispositionObservation, 'released');
      } finally {
        lm.close();
        rmSync(wsDir, { recursive: true, force: true });
      }
    });

    await check('6. Independent verification, live transport guard, caller-verdict refusal & single finalized disposition', async () => {
      const lm = new AgentLaborMarketCoordinator();
      const wsDir = mkdtempSync(join(tmp, 'ws-settle-'));
      try {
        await lm.registerSpecialist({
          specialistDid,
          displayName: 'Quote Evaluator',
          payeeAddress: '4SpecialistPayee11111111111111111111111111111111111',
          sellerOrigin: 'https://specialist.example',
          supportedNetworks: ['ccd:testnet'],
          supportedAssetIds: ['CCD'],
          capabilities: ['eval'],
        });
        const verifier = makeVerifier('report.json');
        const vSha = computeVerifierContractSha256(verifier);
        const cHash = sha256('criteria-ok');
        lm.registerCriteriaCommitment({
          commitmentEvidenceId: 'cmt_ok',
          criteriaHash: cHash,
          verifierContractSha256: vSha,
          committedBy: principalDid,
          committedAt: earlierIso,
          evidenceRef: 'git:commit:ok',
        });

        const policy = makeSignedPolicy();

        // verified_live refuses sim_ refs AND missing live transport
        const liveContract = lm.proposeHire({
          purchaseId: 'pur_live_guard',
          principalDid,
          specialistDid,
          taskSpec: 'Live mode test',
          network: 'ccd:testnet',
          assetId: 'CCD',
          maxBudgetAtomic: '200',
          feeTerms: { maxFeeAtomic: '10' },
          expiresAt: futureIso,
          spendPolicy: policy,
          payerAvailableAssetAtomic: 10_000n,
          verifierContract: verifier,
          criteriaHash: cHash,
          commitmentEvidenceId: 'cmt_ok',
          settlementPath: 'escrow_funding',
          settlementMode: 'verified_live',
          verifyOwnerSignature: () => true, // Offline policy verifier fixture
        });
        await assert.rejects(
          () => lm.recordFundingObservation({ contractId: liveContract.contractId, operationId: 'op_sim', outcome: 'confirmed', lockRef: 'sim_fake' }),
          new RegExp(LABOR_MARKET_ERROR_CODES.SIMULATED_REF_FORBIDDEN_IN_LIVE),
        );
        await assert.rejects(
          () => lm.recordFundingObservation({ contractId: liveContract.contractId, operationId: 'op_no_tr', outcome: 'confirmed', lockRef: 'real_lock_1' }),
          new RegExp(LABOR_MARKET_ERROR_CODES.LIVE_TRANSPORT_UNAVAILABLE),
        );

        // Simulated happy path: caller verdict rejected; digest alone holds; pending finality holds; passing verifier releases once
        const c = lm.proposeHire({
          purchaseId: 'pur_settle_ok',
          principalDid,
          specialistDid,
          taskSpec: 'Verified release test',
          network: 'ccd:testnet',
          assetId: 'CCD',
          maxBudgetAtomic: '300',
          feeTerms: { maxFeeAtomic: '10' },
          expiresAt: futureIso,
          spendPolicy: policy,
          payerAvailableAssetAtomic: 10_000n,
          verifierContract: verifier,
          criteriaHash: cHash,
          commitmentEvidenceId: 'cmt_ok',
          settlementPath: 'escrow_funding',
          settlementMode: 'simulated',
        });
        const bytes = Buffer.from('{"total":42}');
        writeFileSync(join(wsDir, 'report.json'), bytes);

        await assert.rejects(
          () => lm.verifyAndSettle({ contractId: c.contractId, operationId: 'op_bad_verdict', callerClaimedVerdict: { passed: true } }),
          new RegExp(LABOR_MARKET_ERROR_CODES.CALLER_VERDICT_FORBIDDEN),
        );

        // Pending finality before funding confirmation
        const pending = await lm.verifyAndSettle({
          contractId: c.contractId,
          operationId: 'op_pre_fund',
          deliverableBytes: bytes,
          deliverableSha256: sha256(bytes),
          deliverableWorkspaceDir: wsDir,
        });
        assert.equal(pending.status, 'funding_pending');

        await lm.recordFundingObservation({
          contractId: c.contractId,
          operationId: 'op_fund_ok',
          outcome: 'confirmed',
          lockRef: 'sim_lock_ok',
        });

        // Digest match WITHOUT workspace/attestation leaves settlement on hold
        const digestOnly = await lm.verifyAndSettle({
          contractId: c.contractId,
          operationId: 'op_digest_only',
          deliverableSha256: sha256(bytes),
        });
        assert.equal(digestOnly.status, 'on_hold');

        // Independent verifier passes -> released
        const released = await lm.verifyAndSettle({
          contractId: c.contractId,
          operationId: 'op_release_ok',
          deliverableBytes: bytes,
          deliverableSha256: sha256(bytes),
          deliverableWorkspaceDir: wsDir,
        });
        assert.equal(released.status, 'released');
        assert.equal(released.finalDisposition, 'released');
        assert.ok(released.settlementRef?.startsWith('sim_release_'));

        // Conflicting second disposition (refund after release) MUST fail closed
        assert.throws(
          () => lm.requestReturnOrRefund({ contractId: c.contractId, operationId: 'op_conflict_refund' }),
          new RegExp(LABOR_MARKET_ERROR_CODES.DISPOSITION_ALREADY_FINALIZED),
        );

        // Also test live transport happy path with mock verified transport
        const mockLive: LiveSettlementTransportVerifier = {
          async verifyFinalizedFunding(inp) {
            return { outcome: 'confirmed', txHash: `0x${sha256(inp.lockRef)}`, finalizedAt: nowIso };
          },
          async executeFinalDisposition(inp) {
            return { outcome: 'confirmed', settlementRef: `0x${sha256(inp.operationId)}`, settledAt: nowIso };
          },
        };
        const lmLive = new AgentLaborMarketCoordinator({ liveTransport: mockLive, dbPath: join(tmp, 'adapter.sqlite') });
        try {
          await lmLive.registerSpecialist({
            specialistDid,
            displayName: 'Live Specialist',
            payeeAddress: '4SpecialistPayee11111111111111111111111111111111111',
            sellerOrigin: 'https://specialist.example',
            supportedNetworks: ['ccd:testnet'],
            supportedAssetIds: ['CCD'],
            capabilities: ['eval'],
          });
          lmLive.registerCriteriaCommitment({
            commitmentEvidenceId: 'cmt_live',
            criteriaHash: cHash,
            verifierContractSha256: vSha,
            committedBy: principalDid,
            committedAt: earlierIso,
            evidenceRef: 'git:commit:live',
          });
          const lc = lmLive.proposeHire({
            purchaseId: 'pur_live_ok',
            principalDid,
            specialistDid,
            taskSpec: 'Live happy',
            network: 'ccd:testnet',
            assetId: 'CCD',
            maxBudgetAtomic: '200',
            feeTerms: { maxFeeAtomic: '10' },
            expiresAt: futureIso,
            spendPolicy: makeSignedPolicy(),
            payerAvailableAssetAtomic: 10_000n,
            verifierContract: verifier,
            criteriaHash: cHash,
            commitmentEvidenceId: 'cmt_live',
            settlementPath: 'escrow_funding',
            settlementMode: 'verified_live',
            verifyOwnerSignature: () => true, // Offline policy verifier fixture
          });
          await lmLive.recordFundingObservation({ contractId: lc.contractId, operationId: 'op_lf', outcome: 'confirmed', lockRef: 'ccd_lock_99' });
          const lr = await lmLive.verifyAndSettle({ contractId: lc.contractId, operationId: 'op_lr', deliverableBytes: bytes, deliverableSha256: sha256(bytes), deliverableWorkspaceDir: wsDir });
          assert.equal(lr.status, 'released');
          assert.ok(lr.settlementRef?.startsWith('0x'));
        } finally {
          lmLive.close();
        }
      } finally {
        lm.close();
        rmSync(wsDir, { recursive: true, force: true });
      }
    });

    await check('7. Failing verifier auto-disputes with audit bundle; M-of-N arbitration rejects self-arb & <M quorum', async () => {
      const lm = new AgentLaborMarketCoordinator();
      const emptyWs = mkdtempSync(join(tmp, 'ws-fail-'));
      try {
        await lm.registerSpecialist({
          specialistDid,
          displayName: 'Quote Evaluator',
          payeeAddress: '4SpecialistPayee11111111111111111111111111111111111',
          sellerOrigin: 'https://specialist.example',
          supportedNetworks: ['ccd:testnet'],
          supportedAssetIds: ['CCD'],
          capabilities: ['eval'],
        });
        const verifier = makeVerifier('missing-report.json');
        const vSha = computeVerifierContractSha256(verifier);
        const cHash = sha256('criteria-disp');
        lm.registerCriteriaCommitment({
          commitmentEvidenceId: 'cmt_disp',
          criteriaHash: cHash,
          verifierContractSha256: vSha,
          committedBy: principalDid,
          committedAt: earlierIso,
          evidenceRef: 'git:commit:disp',
        });

        const c = lm.proposeHire({
          purchaseId: 'pur_dispute',
          principalDid,
          specialistDid,
          taskSpec: 'Dispute test',
          network: 'ccd:testnet',
          assetId: 'CCD',
          maxBudgetAtomic: '400',
          feeTerms: { maxFeeAtomic: '10' },
          expiresAt: futureIso,
          spendPolicy: makeSignedPolicy(),
          payerAvailableAssetAtomic: 10_000n,
          verifierContract: verifier,
          criteriaHash: cHash,
          commitmentEvidenceId: 'cmt_disp',
          settlementPath: 'escrow_funding',
          settlementMode: 'simulated',
          arbitrators: [arb1Did, arb2Did],
          requiredArbitratorQuorum: 2,
        });
        await lm.recordFundingObservation({ contractId: c.contractId, operationId: 'op_df', outcome: 'confirmed', lockRef: 'sim_lock_d' });

        // Verifier fails because missing-report.json does not exist -> auto-disputed with audit bundle
        const disputed = await lm.verifyAndSettle({
          contractId: c.contractId,
          operationId: 'op_dv',
          deliverableWorkspaceDir: emptyWs,
        });
        assert.equal(disputed.status, 'disputed');
        assert.equal(disputed.escrowDispositionObservation, 'dispute_held');
        assert.ok(disputed.disputeEvidenceBundle);

        const evSha = sha256(JSON.stringify(disputed.disputeEvidenceBundle));
        const resDigest = computeLaborDisputeResolutionDigest({
          contractId: c.contractId,
          purchaseId: c.purchaseId,
          decision: 'partial_settlement',
          sellerSharePct: 40,
          evidenceBundleSha256: evSha,
        });

        // Seller self-arbitration rejected
        await assert.rejects(
          () =>
            lm.resolveDispute({
              contractId: c.contractId,
              operationId: 'op_self_arb',
              decision: 'partial_settlement',
              sellerSharePct: 40,
              evidenceBundleSha256: evSha,
              resolutionDigest: resDigest,
              authorityReceipts: [signReceipt(sellerKp, specialistDid, c.contractId, resDigest)],
            }),
          new RegExp(LABOR_MARKET_ERROR_CODES.ARBITRATOR_UNAUTHORIZED),
        );

        // 1-of-2 below quorum rejected
        await assert.rejects(
          () =>
            lm.resolveDispute({
              contractId: c.contractId,
              operationId: 'op_low_q',
              decision: 'partial_settlement',
              sellerSharePct: 40,
              evidenceBundleSha256: evSha,
              resolutionDigest: resDigest,
              authorityReceipts: [signReceipt(arb1Kp, arb1Did, c.contractId, resDigest)],
              trustedArbitratorKeys: [arb1Kp.publicKey, arb2Kp.publicKey],
            }),
          new RegExp(LABOR_MARKET_ERROR_CODES.ARBITRATOR_QUORUM_NOT_MET),
        );

        // Valid 2-of-2 arbitrator receipts finalize once
        const settled = await lm.resolveDispute({
          contractId: c.contractId,
          operationId: 'op_res_ok',
          decision: 'partial_settlement',
          sellerSharePct: 40,
          evidenceBundleSha256: evSha,
          resolutionDigest: resDigest,
          authorityReceipts: [
            signReceipt(arb1Kp, arb1Did, c.contractId, resDigest),
            signReceipt(arb2Kp, arb2Did, c.contractId, resDigest),
          ],
          trustedArbitratorKeys: [arb1Kp.publicKey, arb2Kp.publicKey],
        });
        assert.equal(settled.status, 'settled_by_arbitration');
        assert.equal(settled.sellerSharePct, 40);
        assert.equal(settled.buyerRefundPct, 60);
      } finally {
        lm.close();
        rmSync(emptyWs, { recursive: true, force: true });
      }
    });

    await check('8. Pinned x402 recovery profile (#3848 409->503, #4774 202) & Hedera observation rules', async () => {
      assert.equal(X402_RECOVERY_PROFILE.profileId, 'x402-recovery-profile/v1-local');
      assert.equal(X402_RECOVERY_PROFILE.localBehaviorOnly, true);

      const lm = new AgentLaborMarketCoordinator();
      try {
        await lm.registerSpecialist({
          specialistDid,
          displayName: 'Quote Evaluator',
          payeeAddress: '4SpecialistPayee11111111111111111111111111111111111',
          sellerOrigin: 'https://specialist.example',
          supportedNetworks: ['ccd:testnet'],
          supportedAssetIds: ['CCD'],
          capabilities: ['eval'],
        });
        const verifier = makeVerifier();
        const cHash = sha256('criteria-rec');
        lm.registerCriteriaCommitment({
          commitmentEvidenceId: 'cmt_rec',
          criteriaHash: cHash,
          verifierContractSha256: computeVerifierContractSha256(verifier),
          committedBy: principalDid,
          committedAt: earlierIso,
          evidenceRef: 'git:commit:rec',
        });
        const c = lm.proposeHire({
          purchaseId: 'pur_recovery',
          principalDid,
          specialistDid,
          taskSpec: 'Recovery test',
          network: 'ccd:testnet',
          assetId: 'CCD',
          maxBudgetAtomic: '250',
          feeTerms: { maxFeeAtomic: '10' },
          expiresAt: futureIso,
          spendPolicy: makeSignedPolicy(),
          payerAvailableAssetAtomic: 10_000n,
          verifierContract: verifier,
          criteriaHash: cHash,
          commitmentEvidenceId: 'cmt_rec',
          settlementPath: 'immediate_x402',
          settlementMode: 'simulated',
        });

        // #4774 202 refused before payment confirmation
        assert.throws(
          () => lm.applyX402RecoverySignal({ contractId: c.contractId, httpStatus: 202, reconciliationRequired: true }),
          new RegExp(LABOR_MARKET_ERROR_CODES.RECOVERY_REQUIRES_CONFIRMED_PAYMENT),
        );

        // #3848 409 operation_in_flight -> pending_finality
        const r409 = lm.applyX402RecoverySignal({
          contractId: c.contractId,
          httpStatus: 409,
          errorCode: 'operation_in_flight',
          retryAfterSec: 15,
        });
        assert.equal(r409.paymentObservation, 'pending_finality');
        assert.equal(r409.purchaseId, 'pur_recovery');
        assert.equal(r409.retryAfterSec, 15);

        // #3848 503 payment_unresolved -> uncertain, blocks refund
        const r503 = lm.applyX402RecoverySignal({
          contractId: c.contractId,
          httpStatus: 503,
          errorCode: 'payment_unresolved',
        });
        assert.equal(r503.paymentObservation, 'uncertain');
        assert.equal(r503.purchaseId, 'pur_recovery');
        assert.throws(
          () => lm.requestReturnOrRefund({ contractId: c.contractId, operationId: 'op_ref_uncertain' }),
          new RegExp(LABOR_MARKET_ERROR_CODES.INVALID_STATE),
        );

        // Confirm payment, then #4774 202 pauses retries with 0 additional provider calls
        await lm.recordFundingObservation({ contractId: c.contractId, operationId: 'op_rf', outcome: 'confirmed', txHash: 'sim_tx_rec' });
        const r202 = lm.applyX402RecoverySignal({
          contractId: c.contractId,
          httpStatus: 202,
          reconciliationRequired: true,
        });
        assert.equal(r202.fulfillmentObservation, 'reconciliation_required');
        assert.equal(r202.autoRetryPaused, true);
        assert.equal(r202.additionalProviderCalls, 0);
        assert.equal(r202.purchaseId, 'pur_recovery');

        // Hedera observation rules
        assert.equal(
          evaluateHederaObservation({
            evidenceStatus: 'inconclusive',
            validUntilMs: 1000,
            observedAtMs: 2000,
            authoritativeLookupCoveredFullWindow: true,
          }).status,
          'unknown',
        );
        assert.equal(
          evaluateHederaObservation({
            evidenceStatus: 'absent_candidate',
            validUntilMs: 1000,
            observedAtMs: 2000,
            authoritativeLookupCoveredFullWindow: false,
          }).status,
          'unknown',
        );
        assert.equal(evaluateHederaObservation({
          evidenceStatus: 'absent_candidate', validUntilMs: 1000, observedAtMs: 2000,
          authoritativeLookupCoveredFullWindow: true, requireNodeSpecificEvidence: false,
        }).status, 'unknown');
        const absent = evaluateHederaObservation({
          evidenceStatus: 'absent_candidate', nodeId: '0.0.3',
          validUntilMs: 1000,
          observedAtMs: 2000,
          authoritativeLookupCoveredFullWindow: true,
        });
        assert.equal(absent.status, 'confirmed_absent');
        assert.equal(absent.mayRetryWithFreshTx, false);
        assert.throws(
          () =>
            evaluateHederaObservation({
              evidenceStatus: 'absent_candidate', nodeId: '0.0.3',
              validUntilMs: 1000,
              observedAtMs: 2000,
              authoritativeLookupCoveredFullWindow: true,
              freshTransactionId: '0.0.123@1234',
            }),
          new RegExp(LABOR_MARKET_ERROR_CODES.HEDERA_FRESH_TX_REQUIRES_DECISION),
        );
        const freshOk = evaluateHederaObservation({
          evidenceStatus: 'absent_candidate', nodeId: '0.0.3',
          validUntilMs: 1000,
          observedAtMs: 2000,
          authoritativeLookupCoveredFullWindow: true,
          freshTransactionId: '0.0.123@1234',
          explicitNewPurchaseDecisionId: 'dec_new_01',
        });
        assert.equal(freshOk.mayRetryWithFreshTx, true);
      } finally {
        lm.close();
      }
    });

    // Offline only. The adapter below records calls and never broadcasts.
    const contractFixture = async (transport?: LiveSettlementTransportVerifier) => {
      const dbPath = join(tmp, randomUUID() + '.sqlite');
      const connect = () => new AgentLaborMarketCoordinator({ dbPath, liveTransport: transport });
      const lm = connect();
      const listing = {
        specialistDid, displayName: 'Offline reviewer', payeeAddress: '4SpecialistPayee11111111111111111111111111111111111',
        sellerOrigin: 'https://specialist.example', supportedNetworks: ['ccd:testnet'], supportedAssetIds: ['CCD'], capabilities: ['eval'],
      };
      await lm.registerSpecialist(listing);
      const verifierContract = makeVerifier();
      const commitment = {
        commitmentEvidenceId: 'original', criteriaHash: sha256('frozen criteria'),
        verifierContractSha256: computeVerifierContractSha256(verifierContract),
        committedBy: principalDid, committedAt: earlierIso, evidenceRef: 'offline:fixture',
      };
      lm.registerCriteriaCommitment(commitment);
      const proposal: Parameters<typeof lm.proposeHire>[0] = {
        purchaseId: randomUUID(), principalDid, specialistDid, taskSpec: 'Verify report',
        network: 'ccd:testnet', assetId: 'CCD', maxBudgetAtomic: '500', feeTerms: { maxFeeAtomic: '20' },
        expiresAt: futureIso, spendPolicy: makeSignedPolicy(), payerAvailableAssetAtomic: 10_000n,
        verifierContract, criteriaHash: commitment.criteriaHash, commitmentEvidenceId: commitment.commitmentEvidenceId,
        settlementPath: 'escrow_funding', settlementMode: transport ? 'verified_live' : 'simulated',
        ...(transport ? { verifyOwnerSignature: () => true } : {}),
      };
      const fund = (contractId: string) => lm.recordFundingObservation({
        contractId, operationId: 'fund', outcome: 'confirmed', lockRef: transport ? 'offline_lock' : 'sim_lock_fixture',
      });
      const bytes = Buffer.from('{"total":125}');
      writeFileSync(join(tmp, 'report.json'), bytes);
      const verify = (contractId: string) => ({
        contractId, operationId: 'verify', deliverableBytes: bytes,
        deliverableSha256: sha256(bytes), deliverableWorkspaceDir: tmp,
      });
      return { lm, connect, listing, commitment, proposal, fund, verify };
    };

    await check('9. Prior USD holds count across connections even when the token cap has room', async () => {
      const { lm, connect, proposal } = await contractFixture();
      const peer = connect();
      try {
        const spendPolicy = makeSignedPolicy({ limits: {
          ...proposal.spendPolicy.limits,
          usdLimits: { enabled: true, maxDailyUsdMicros: '900', trustedRateSources: ['fixture'], maxRateAgeSec: 600 },
        } });
        const order = { ...proposal, spendPolicy, pinnedUsdRate: {
          assetId: 'CCD', source: 'fixture', observedAt: nowIso, usdMicrosPerWholeUnit: '1000000',
        } };
        assert.equal(lm.proposeHire(order).status, 'reserved');
        assert.equal(peer.proposeHire({ ...order, purchaseId: 'over' }).status, 'denied');
        assert.equal(peer.proposeHire({ ...order, purchaseId: 'exact', maxBudgetAtomic: '400' }).status, 'reserved');
      } finally { peer.close(); lm.close(); }
    });

    await check('10. Same-asset fees stay in committed usage after release', async () => {
      const { lm, proposal, fund, verify } = await contractFixture();
      try {
        const spendPolicy = makeSignedPolicy({ limits: {
          ...proposal.spendPolicy.limits, maxDailyAtomic: '1030', includeSameAssetFeeInCaps: true,
        } });
        const c = lm.proposeHire({ ...proposal, spendPolicy });
        await fund(c.contractId);
        assert.equal((await lm.verifyAndSettle(verify(c.contractId))).status, 'released');
        assert.equal(lm.proposeHire({ ...proposal, spendPolicy, purchaseId: 'over' }).status, 'denied');
      } finally { lm.close(); }
    });

    await check('11. A late commitment with an earlier timestamp cannot authorize release', async () => {
      const { lm, proposal, commitment, fund, verify } = await contractFixture();
      try {
        const { contractId } = lm.proposeHire({ ...proposal, commitmentEvidenceId: 'late' });
        await fund(contractId);
        lm.registerCriteriaCommitment({ ...commitment, commitmentEvidenceId: 'late' });
        const result = await lm.verifyAndSettle(verify(contractId));
        assert.equal(result.criteriaTimingStatus, 'criteria_timing_unproven');
        assert.equal(result.status, 'on_hold');
        assert.deepEqual(lm.registerCriteriaCommitment({ ...commitment, committedAt: futureIso }), commitment);
      } finally { lm.close(); }
    });

    await check('12. A successful file check on different bytes cannot release a delivery', async () => {
      const { lm, proposal, fund, verify } = await contractFixture();
      try {
        const { contractId } = lm.proposeHire(proposal);
        await fund(contractId);
        writeFileSync(join(tmp, 'report.json'), '{"total":999}');
        const result = await lm.verifyAndSettle(verify(contractId));
        assert.equal(result.status, 'disputed');
        assert.equal(result.artifactAvailabilityObservation, 'digest_mismatch');
        assert.ok(result.disputeEvidenceBundle);
        assert.equal(result.finalDisposition, undefined);
      } finally { lm.close(); }
    });

    await check('13. Bytes without independent verification stay on hold and terminal releases stay immutable', async () => {
      const { lm, proposal, fund, verify } = await contractFixture();
      try {
        const { contractId } = lm.proposeHire(proposal);
        await fund(contractId);
        const request = verify(contractId);
        const held = await lm.verifyAndSettle({ ...request, operationId: 'bytes', deliverableWorkspaceDir: undefined });
        assert.equal(held.status, 'on_hold');
        const released = await lm.verifyAndSettle(request);
        assert.equal(released.status, 'released');
        assert.deepEqual(await lm.verifyAndSettle(request), lm.getContract(contractId));
        await assert.rejects(lm.verifyAndSettle({ ...request, operationId: 'again' }));
        await assert.rejects(lm.verifyAndSettle({ ...request, deliverableSha256: sha256('changed') }));
        assert.throws(() => lm.applyX402RecoverySignal({ contractId, httpStatus: 503, errorCode: 'payment_unresolved' }));
        assert.equal(lm.getContract(contractId)?.settlementRef, released.settlementRef);
      } finally { lm.close(); }
    });

    await check('14. Unapproved hires and unresolved payments cannot return funds or open disputes', async () => {
      const { lm, proposal, verify } = await contractFixture();
      try {
        for (const amount of ['9999', '700', '500']) {
          const { contractId, status } = lm.proposeHire({ ...proposal, purchaseId: amount, maxBudgetAtomic: amount });
          assert.throws(() => lm.requestReturnOrRefund({ contractId, operationId: 'return' }));
          if (status !== 'reserved') await assert.rejects(lm.verifyAndSettle(verify(contractId)));
          assert.equal(lm.getContract(contractId)?.status, status);
        }
      } finally { lm.close(); }
    });

    await check('15. Immediate payments never invoke a second escrow disposition (offline adapter)', async () => {
      let calls = 0;
      const { lm, proposal, fund, verify } = await contractFixture({
        async verifyFinalizedFunding() { return { outcome: 'confirmed', txHash: 'offline_tx', finalizedAt: nowIso }; },
        async executeFinalDisposition() { calls++; throw Error('Unexpected escrow action'); },
      });
      try {
        const { contractId } = lm.proposeHire({ ...proposal, settlementPath: 'immediate_x402' });
        await fund(contractId);
        const result = await lm.verifyAndSettle(verify(contractId));
        assert.equal(result.buyerAcceptanceObservation, 'accepted');
        assert.equal(result.escrowDispositionObservation, 'not_applicable');
        assert.equal(result.settlementRef, 'offline_tx');
        assert.equal(calls, 0);
      } finally { lm.close(); }
    });

    await check('16. Two workers, lost response and restart use one dispatch and lookup only (offline adapter)', async () => {
      let calls = 0;
      let lookups = 0;
      const { lm, proposal, fund, verify, connect } = await contractFixture({
        async verifyFinalizedFunding() { return { outcome: 'confirmed', txHash: 'offline_tx', finalizedAt: nowIso }; },
        async executeFinalDisposition() { calls++; throw Error('lost response'); },
        async lookupFinalDisposition(input) {
          lookups++;
          assert.equal(input.operationId, 'verify');
          return { outcome: 'confirmed', settlementRef: 'offline_final', settledAt: nowIso };
        },
      });
      const peer = connect();
      const { contractId } = lm.proposeHire(proposal);
      await fund(contractId);
      const request = verify(contractId);
      try {
        await Promise.allSettled([
          lm.verifyAndSettle(request), peer.verifyAndSettle({ ...request, operationId: 'second' }),
        ]);
        assert.equal(calls, 1);
        assert.throws(() => peer.requestReturnOrRefund({ contractId, operationId: 'return' }));
        assert.equal(peer.getContract(contractId)?.finalDisposition, undefined);
      } finally { lm.close(); peer.close(); }
      const restarted = connect();
      try {
        const result = await restarted.reconcileDisposition(contractId);
        assert.equal(result.status, 'released');
        assert.equal(result.settlementRef, 'offline_final');
        assert.equal((await restarted.verifyAndSettle(request)).settlementRef, 'offline_final');
        assert.equal(calls, 1);
        assert.equal(lookups, 1);
      } finally { restarted.close(); }
    });

    await check('17. Funding retains the approved beneficiary across relisting, and refuses synthetic live returns', async () => {
      let beneficiary = '';
      const { lm, proposal, listing, fund } = await contractFixture({
        async verifyFinalizedFunding(input) {
          beneficiary = input.beneficiary;
          return { outcome: 'confirmed', txHash: 'offline_pinned', finalizedAt: nowIso };
        },
        async executeFinalDisposition() { throw Error('Unexpected disposition'); },
      });
      try {
        assert.throws(() => lm.proposeHire({ ...proposal, verifyOwnerSignature: undefined }));
        const { contractId } = lm.proposeHire(proposal);
        await lm.registerSpecialist({ ...listing, payeeAddress: '4ChangedPayee111111111111111111111111111111111111' });
        assert.throws(() => lm.proposeHire(proposal), new RegExp(LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH));
        await fund(contractId);
        assert.equal(beneficiary, listing.payeeAddress);
        assert.throws(() => lm.requestReturnOrRefund({ contractId, operationId: 'return' }));
        assert.equal(lm.getContract(contractId)?.status, 'funded');
      } finally { lm.close(); }
    });

    await check('18. Sibling fee grants and dispute evidence remain bound', async () => {
      const { lm, proposal, fund, verify } = await contractFixture();
      try {
        const { contractId } = lm.proposeHire({ ...proposal, arbitrators: [arb1Did], requiredArbitratorQuorum: 1 });
        const child = { ...proposal, purchaseId: 'first-child', parentContractId: contractId, maxBudgetAtomic: '100' };
        assert.equal(lm.proposeHire(child).status, 'reserved');
        assert.throws(() => lm.proposeHire({ ...child, purchaseId: 'second-child' }),
          new RegExp(LABOR_MARKET_ERROR_CODES.DELEGATION_ATTENUATION_VIOLATION));
        await fund(contractId);
        const result = await lm.verifyAndSettle({ ...verify(contractId), deliverableSha256: sha256('different') });
        assert.equal(result.status, 'disputed');
        const alternate = {
          contractId, purchaseId: proposal.purchaseId, decision: 'refund_buyer' as const,
          sellerSharePct: 0, evidenceBundleSha256: sha256('unrelated'),
        };
        const resolutionDigest = computeLaborDisputeResolutionDigest(alternate);
        await assert.rejects(lm.resolveDispute({
          ...alternate, operationId: 'resolve', resolutionDigest, trustedArbitratorKeys: [arb1Kp.publicKey],
          authorityReceipts: [signReceipt(arb1Kp, arb1Did, contractId, resolutionDigest)],
        }), new RegExp(LABOR_MARKET_ERROR_CODES.RESOLUTION_DIGEST_MISMATCH));
        assert.equal(lm.getContract(contractId)?.status, 'disputed');
      } finally { lm.close(); }
    });

    await check('19. An open reservation keeps its exact price, fees and pinned USD across UTC rollover', async () => {
      const { lm, connect, proposal } = await contractFixture();
      const peer = connect();
      try {
        const before = '2026-12-20T23:59:59.000Z';
        const after = '2026-12-21T00:00:01.000Z';
        const expiresAt = '2026-12-21T00:15:00.000Z';
        for (const usd of [false, true]) {
          const spendPolicy = makeSignedPolicy({
            issuedAt: '2026-12-20T23:30:00.000Z', expiresAt,
            limits: {
              ...proposal.spendPolicy.limits, maxDailyAtomic: usd ? '1500' : '1039',
              includeSameAssetFeeInCaps: !usd,
              usdLimits: usd ? { enabled: true, maxDailyUsdMicros: '999', trustedRateSources: ['fixture'], maxRateAgeSec: 600 }
                : { enabled: false },
            },
          });
          const order = (now: string, amount: string) => ({
            ...proposal, purchaseId: randomUUID(), spendPolicy, expiresAt, nowIso: now, maxBudgetAtomic: amount,
            ...(usd ? { pinnedUsdRate: { assetId: 'CCD', source: 'fixture', observedAt: now, usdMicrosPerWholeUnit: '1000000' } } : {}),
          });
          const prior = lm.proposeHire(order(before, '500'));
          assert.equal(prior.status, 'reserved');
          assert.equal(peer.proposeHire(order(after, '500')).status, 'denied');
          assert.equal(peer.proposeHire(order(after, '499')).status, 'reserved');
          assert.equal(peer.getContract(prior.contractId)?.status, 'reserved');
        }
      } finally { peer.close(); lm.close(); }
    });

    await check('20. Sprint 37.7.4: parent + 2 children, reputation freshness, unsupported network/asset, placeholder digest & strict arbitrator rejection', async () => {
      const { lm, proposal, fund, verify } = await contractFixture();
      try {
        // Placeholder all-zero digests rejected fail-closed
        assert.throws(
          () => lm.registerCriteriaCommitment({
            commitmentEvidenceId: 'cmt_zero',
            criteriaHash: '0'.repeat(64),
            verifierContractSha256: computeVerifierContractSha256(proposal.verifierContract),
            committedBy: principalDid,
            committedAt: earlierIso,
            evidenceRef: 'git:zero',
          }),
          new RegExp(LABOR_MARKET_ERROR_CODES.INVALID_INPUT),
        );

        // Unsupported network / asset rejected
        assert.throws(
          () => lm.proposeHire({ ...proposal, purchaseId: 'bad_net', network: 'eth:mainnet' }),
          new RegExp(LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH),
        );
        assert.throws(
          () => lm.proposeHire({ ...proposal, purchaseId: 'bad_asset', assetId: 'UNKNOWN' }),
          new RegExp(LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH),
        );

        // Stale reputation rejected when maxReputationAgeMs exceeded
        assert.throws(
          () => lm.proposeHire({
            ...proposal,
            purchaseId: 'stale_rep',
            maxReputationAgeMs: 1_000,
            nowIso: new Date(Date.now() + 60_000).toISOString(),
          }),
          new RegExp(LABOR_MARKET_ERROR_CODES.INVALID_STATE),
        );

        // Parent with 2 valid children fits within fee/budget grant; 3rd exceeds
        const parent = lm.proposeHire({
          ...proposal,
          purchaseId: 'parent_2c',
          maxBudgetAtomic: '500',
          feeTerms: { maxFeeAtomic: '20' },
          arbitrators: [arb1Did, arb2Did],
          requiredArbitratorQuorum: 2,
        });
        assert.equal(parent.status, 'reserved');
        const c1 = lm.proposeHire({
          ...proposal,
          purchaseId: 'child_1',
          parentContractId: parent.contractId,
          maxBudgetAtomic: '200',
          feeTerms: { maxFeeAtomic: '10' },
        });
        const c2 = lm.proposeHire({
          ...proposal,
          purchaseId: 'child_2',
          parentContractId: parent.contractId,
          maxBudgetAtomic: '200',
          feeTerms: { maxFeeAtomic: '10' },
        });
        assert.equal(c1.status, 'reserved');
        assert.equal(c2.status, 'reserved');
        assert.throws(
          () => lm.proposeHire({
            ...proposal,
            purchaseId: 'child_3_over',
            parentContractId: parent.contractId,
            maxBudgetAtomic: '50',
            feeTerms: { maxFeeAtomic: '1' },
          }),
          new RegExp(LABOR_MARKET_ERROR_CODES.DELEGATION_ATTENUATION_VIOLATION),
        );

        // Placeholder all-zero deliverableSha256 rejected on verifyAndSettle
        await fund(parent.contractId);
        await assert.rejects(
          () => lm.verifyAndSettle({
            contractId: parent.contractId,
            operationId: 'op_zero_sha',
            deliverableSha256: '0'.repeat(64),
          }),
          new RegExp(LABOR_MARKET_ERROR_CODES.INVALID_INPUT),
        );

        // Duplicate vote & vote for different terms explicitly rejected (not silently skipped)
        const disp = await lm.verifyAndSettle({
          ...verify(parent.contractId),
          operationId: 'op_disp_3774',
          deliverableSha256: sha256('tampered'),
        });
        assert.equal(disp.status, 'disputed');
        const evSha = sha256(JSON.stringify(disp.disputeEvidenceBundle));
        const resDigest = computeLaborDisputeResolutionDigest({
          contractId: parent.contractId,
          purchaseId: parent.purchaseId,
          decision: 'refund_buyer',
          sellerSharePct: 0,
          evidenceBundleSha256: evSha,
        });
        const arb1Receipt = signReceipt(arb1Kp, arb1Did, parent.contractId, resDigest);
        await assert.rejects(
          () => lm.resolveDispute({
            contractId: parent.contractId,
            operationId: 'op_dup_vote',
            decision: 'refund_buyer',
            sellerSharePct: 0,
            evidenceBundleSha256: evSha,
            resolutionDigest: resDigest,
            authorityReceipts: [arb1Receipt, arb1Receipt],
            trustedArbitratorKeys: [arb1Kp.publicKey, arb2Kp.publicKey],
          }),
          new RegExp(LABOR_MARKET_ERROR_CODES.ARBITRATOR_UNAUTHORIZED),
        );
        const wrongTermsReceipt = signReceipt(arb2Kp, arb2Did, parent.contractId, sha256('other-terms'));
        await assert.rejects(
          () => lm.resolveDispute({
            contractId: parent.contractId,
            operationId: 'op_wrong_terms_vote',
            decision: 'refund_buyer',
            sellerSharePct: 0,
            evidenceBundleSha256: evSha,
            resolutionDigest: resDigest,
            authorityReceipts: [arb1Receipt, wrongTermsReceipt],
            trustedArbitratorKeys: [arb1Kp.publicKey, arb2Kp.publicKey],
          }),
          new RegExp(LABOR_MARKET_ERROR_CODES.RESOLUTION_DIGEST_MISMATCH),
        );
      } finally {
        lm.close();
      }
    });

    await check('21. Sprint 37.7.5: observation journal, #3848 606s non-threshold, #4774 restart replay, Hedera node evidence & Concordium PLL rail guard', async () => {
      const { lm, connect, proposal, fund } = await contractFixture();
      try {
        const c = lm.proposeHire({ ...proposal, purchaseId: 'pur_3775_rec' });
        // #3848: 409 operation_in_flight retains Retry-After (606s sets NO threshold)
        const r409 = lm.applyX402RecoverySignal({
          contractId: c.contractId,
          operationId: 'op_rec_409',
          expectedAmountAtomic: c.terms.maxBudgetAtomic,
          providerRef: 'prov_ref_409',
          httpStatus: 409,
          errorCode: 'operation_in_flight',
          retryAfterSec: 606,
        });
        assert.equal(r409.paymentObservation, 'pending_finality');
        assert.equal(r409.retryAfterSec, 606);
        assert.equal(r409.unresolvedAmountAtomic, c.terms.maxBudgetAtomic);
        assert.equal(r409.nextPermittedAction, 'reconcile_payment_read_only');

        // Replaying same operationId with different amount MUST fail closed
        assert.throws(
          () => lm.applyX402RecoverySignal({
            contractId: c.contractId,
            operationId: 'op_rec_409',
            expectedAmountAtomic: '999',
            httpStatus: 409,
            errorCode: 'operation_in_flight',
          }),
          new RegExp(LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH),
        );

        // #3848: 503 payment_unresolved clears Retry-After and keeps reservation
        const r503 = lm.applyX402RecoverySignal({
          contractId: c.contractId,
          operationId: 'op_rec_503',
          httpStatus: 503,
          errorCode: 'payment_unresolved',
        });
        assert.equal(r503.paymentObservation, 'uncertain');
        assert.equal(r503.retryAfterSec, undefined);
        assert.equal(r503.unresolvedAmountAtomic, c.terms.maxBudgetAtomic);
        assert.equal(r503.additionalProviderCalls, 0);
        assert.throws(() => lm.applyX402RecoverySignal({
          contractId: c.contractId, operationId: 'op_rec_503', httpStatus: 503,
          errorCode: 'payment_unresolved', retryAfterSec: 5,
        }));
        assert.equal(lm.applyX402RecoverySignal({
          contractId: c.contractId, operationId: ' op_rec_409 ', httpStatus: 409, errorCode: 'operation_in_flight',
          providerRef: 'prov_ref_409', retryAfterSec: 606,
        }).paymentObservation, 'uncertain');

        // Confirm payment, then #4774 202 pauses retries with 0 extra provider calls across restart
        await fund(c.contractId);
        const r202 = lm.applyX402RecoverySignal({
          contractId: c.contractId,
          operationId: 'op_rec_202',
          httpStatus: 202,
          reconciliationRequired: true,
        });
        assert.equal(r202.fulfillmentObservation, 'reconciliation_required');
        assert.equal(r202.autoRetryPaused, true);
        assert.equal(r202.retryAfterSec, undefined);
        assert.equal(r202.additionalProviderCalls, 0);
        assert.equal(r202.nextPermittedAction, 'reconcile_delivery_read_only');

        // Restart check: observation journal & paused state persist cleanly
        const peer = connect();
        try {
          const replay = peer.applyX402RecoverySignal({
            contractId: c.contractId,
            operationId: 'op_rec_202',
            httpStatus: 202,
            reconciliationRequired: true,
          });
          assert.equal(replay.additionalProviderCalls, 0);
          assert.equal(replay.autoRetryPaused, true);
          const journal = peer.listObservationJournal(c.contractId);
          assert.ok(journal.length >= 4, `Expected >= 4 journal entries, got ${journal.length}`);
          assert.equal(journal[0].kind, 'recovery_signal');
        } finally {
          peer.close();
        }

        // Hedera node-specific evidence rule
        assert.equal(
          evaluateHederaObservation({
            evidenceStatus: 'absent_candidate',
            validUntilMs: 1000,
            observedAtMs: 2000,
            authoritativeLookupCoveredFullWindow: true,
            requireNodeSpecificEvidence: true,
          }).status,
          'unknown',
        );
        assert.equal(
          evaluateHederaObservation({
            evidenceStatus: 'absent_candidate',
            validUntilMs: 1000,
            observedAtMs: 2000,
            authoritativeLookupCoveredFullWindow: true,
            requireNodeSpecificEvidence: true,
            nodeId: '0.0.3',
          }).status,
          'confirmed_absent',
        );

        // Concordium PLL rail & asset validation (PLT only; mainnet guarded until Jan 27, 2027 activation)
        const pllTestnetPlt = validateConcordiumPllRailSupport({
          network: 'ccd:testnet',
          assetKind: 'PLT',
          adapterKind: 'in-memory-pll-simulator',
        });
        assert.equal(pllTestnetPlt.ok, true);
        if (pllTestnetPlt.ok) {
          assert.equal(pllTestnetPlt.rail.assetKind, 'PLT');
        }
        const pllCcdRejected = validateConcordiumPllRailSupport({
          network: 'ccd:testnet',
          assetKind: 'CCD',
          adapterKind: 'in-memory-pll-simulator',
        });
        assert.equal(pllCcdRejected.ok, false);
        if (!pllCcdRejected.ok) {
          assert.equal(pllCcdRejected.code, 'UNSUPPORTED_ESCROW_ASSET');
        }
        const pllMainnetInactive = validateConcordiumPllRailSupport({
          network: 'ccd:mainnet',
          assetKind: 'PLT',
          adapterKind: 'concordium-pll-node',
        });
        assert.equal(pllMainnetInactive.ok, false);
        if (!pllMainnetInactive.ok) {
          assert.equal(pllMainnetInactive.code, 'PLL_MAINNET_NOT_YET_ACTIVE');
        }
        assert.equal(validateConcordiumPllRailSupport({
          network: 'ccd:mainnet',
          assetKind: 'PLT',
          adapterKind: 'concordium-pll-node',
          mainnetPllActivated: true,
        }).ok, true);
        const pllSimLiveRejected = validateConcordiumPllRailSupport({
          network: 'ccd:testnet',
          assetKind: 'PLT',
          adapterKind: 'in-memory-pll-simulator',
          requireLiveAdapter: true,
        });
        assert.equal(pllSimLiveRejected.ok, false);
        if (!pllSimLiveRejected.ok) {
          assert.equal(pllSimLiveRejected.code, 'SIMULATOR_NOT_PERMITTED_FOR_LIVE');
        }
        const pllUnsupportedNet = validateConcordiumPllRailSupport({
          network: 'eth:mainnet',
          assetKind: 'PLT',
          adapterKind: 'concordium-pll-node',
        });
        assert.equal(pllUnsupportedNet.ok, false);
        if (!pllUnsupportedNet.ok) {
          assert.equal(pllUnsupportedNet.code, 'UNSUPPORTED_ESCROW_RAIL');
        }
      } finally {
        lm.close();
      }
    });

    console.log(`\nverify-phase37-labor-market-core: ${passed} passed, 0 failed\n`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
