#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Integrated Phase 37 End-to-End Verification Gate (`verify-phase37-e2e`).
 *
 * Verifies the complete v5.1.0 -> v5.7.0 journey deterministically offline:
 *   1. Workbench UI & Accessibility hooks (37.1.0 -> 37.5.0).
 *   2. Agent OS Forge + Hybrid Ed25519 + ML-DSA-65 LocalModelProvenanceCard (37.2.0 + 37.5.0).
 *   3. NOCA Zero-Credential env scrubbing (37.3.0).
 *   4. Hybrid Feast + Watercooler live ACL revocation (37.4.0).
 *   5. Continuous flagship journey: v5.5.0 JobDefinitionContract -> v5.6.0 JobServicesRuntime ->
 *      v5.7.0 AgentLaborMarketCoordinator (Spend Control, pre-payment criteriaHash, release,
 *      auto-dispute + 2-of-2 arbitration, #3848/#4774 recovery & Hedera observation).
 *   6. Symmetrical 142×142×31 catalog audit & SmartDispatch-142 (smoke + frozen held-out suite
 *      reporting per-family sample sizes, top-1/top-3 accuracy, abstentions, and regressions).
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  auditAgentRoster,
  buildDecisionReceiptPayload,
  buildSupplierQuoteJobDefinition,
  buildZeroCredentialChildEnv,
  computeVerifierContractSha256,
  evaluateDispatchDecision,
  inspectSandboxEnv,
  reconcileInterruptedRevisionCall,
  REQUIRED_JOURNEY_STEP_ORDER,
  routeTaskAcrossRoster,
  signDecisionReceiptEd25519,
  validateJourneyContinuity,
  validateNoPrivateLeakInPublicCorrelation,
  type JourneyEvidenceLevel,
  type RedactedJourneyCorrelationRecord,
  type RevisionPromotionState,
  type TaskVerifierContract,
} from '@agent-os-protocol/protocol-core';
import {
  AgentLaborMarketCoordinator,
  X402_RECOVERY_PROFILE,
  computeLaborDisputeResolutionDigest,
  computeSpendControlPolicyDigest,
  evaluateHederaObservation,
  type SignedSpendControlPolicy,
  type SpendControlPolicyPayload,
} from '@agent-os-protocol/concordium-commerce';
import {
  PROVENANCE_ERROR_CODES,
  computeProvenancePublishTermsDigest,
  computeProvenanceSignTermsDigest,
  computeProvenanceWithdrawTermsDigest,
  previewModelProvenanceSummary,
  publishModelProvenanceCard,
  signModelProvenanceCard,
  verifyModelProvenanceCard,
  withdrawModelProvenanceCard,
} from '@agent-os/forge';
import { createMlDsa65Provider, generateMlDsa65KeyPair } from '@agent-os-protocol/pq-crypto';
import { JobServicesRuntime, WatercoolerBus } from '@agent-os/lobby-server';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function sha256(s: string | Buffer): string {
  return createHash('sha256').update(s).digest('hex');
}

function signReceipt(
  kp: ReturnType<typeof generateKeyPairSync>,
  signerId: string,
  requestId: string,
  termsDigest: string,
) {
  return signDecisionReceiptEd25519(
    buildDecisionReceiptPayload({
      request_id: requestId,
      lobby_id: 'phase37-e2e',
      decision: 'approved',
      agent_id: 'buyer-agent',
      terms_digest: termsDigest,
      decided_by: signerId,
      decided_at: new Date().toISOString(),
    }),
    { privateKey: kp.privateKey, publicKey: kp.publicKey, signerId },
  );
}

interface HeldOutCase {
  family: string;
  kind: 'in_scope' | 'ambiguous' | 'out_of_scope';
  prompt: string;
  expectedTop3: string[];
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-e2e — Integrated Phase 37 (v5.1.0 -> v5.7.0) Gate\n');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-p37-e2e-'));

  try {
    await check('1. Workbench accessibility hooks and server-backed Labor Market actions (37.7.4)', async () => {
      const appTsx = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'App.tsx'), 'utf8');
      const lmTsx = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'views', 'LaborMarket.tsx'), 'utf8');
      for (const marker of ['JobTrials', 'JobServiceConsole', 'LaborMarket', 'ForgeStudio', 'LiveViewport', 'SwarmFeast']) {
        assert.ok(appTsx.includes(marker), `App.tsx missing ${marker}`);
      }
      assert.ok(lmTsx.includes('aria-live="polite"'), 'LaborMarket.tsx missing aria-live status region');
      assert.match(lmTsx, /Simulation mode · Live payments disabled/);
      assert.match(lmTsx, /disabled=\{loading\}/);
      assert.match(lmTsx, /disabled=\{saving/);
      assert.match(lmTsx, /describeApiError/);
      assert.match(lmTsx, /ALL_ZERO_SHA256_RE/);
      assert.match(lmTsx, /pendingDisposition/);
      assert.match(lmTsx, /autoRetryPaused/);
      assert.match(lmTsx, /role="alert"/);
      assert.doesNotMatch(lmTsx, /gen_local_latest|gen_rocm_sft_v1/);
      assert.doesNotMatch(lmTsx, /fetch\(|fetchJson/);
      const api = await import(pathToFileURL(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'api.ts')).href);
      const originalFetch = globalThis.fetch;
      const requests: Array<{ url: string; method: string }> = [];
      try {
        globalThis.fetch = async (url, init) => {
          requests.push({ url: String(url), method: init?.method ?? 'GET' });
          return Response.json({ ok: true, page: 2, total: 20, page_size: 20, data: [], contract: { contractId: 'lmc_1' }, commitment: {} });
        };
        await api.listLaborMarketSpecialists(2);
        await api.listLaborMarketContracts(2);
        await api.listModelProvenanceCards(2);
        await api.registerLaborMarketCommitment({
          commitmentEvidenceId: 'cmt_ui',
          committedBy: 'did:example:principal',
          criteriaHash: 'a'.repeat(64),
          verifierContractSha256: 'b'.repeat(64),
          evidenceRef: 'git:ui',
        });
        await api.approveLaborMarketHire('lmc_1', { operationId: 'op_a', decisionReceipt: {} });
        await api.recordLaborMarketFunding('lmc_1', { operationId: 'op_f', outcome: 'confirmed', lockRef: 'sim_1' });
        await api.verifyAndSettleLaborContract('lmc_1', { operationId: 'op_v', deliverableSha256: 'c'.repeat(64) });
        await api.openLaborContractDispute('lmc_1', { operationId: 'op_d', reason: 'r', evidenceBundleSha256: 'd'.repeat(64), decisionReceipt: {} });
        await api.resolveLaborContractDispute('lmc_1', { operationId: 'op_r', decision: 'refund_buyer', sellerSharePct: 0, evidenceBundleSha256: 'd'.repeat(64), resolutionDigest: 'e'.repeat(64), authorityReceipts: [] });
        await api.sendLaborContractRecoverySignal('lmc_1', { operationId: 'op_rec', httpStatus: 409, errorCode: 'operation_in_flight', retryAfterSec: 10 });
        assert.deepEqual(requests, [
          { url: '/api/v1/labor-market/specialists?page=2', method: 'GET' },
          { url: '/api/v1/labor-market/contracts?page=2', method: 'GET' },
          { url: '/api/forge/provenance/cards?page=2', method: 'GET' },
          { url: '/api/v1/labor-market/commitments', method: 'POST' },
          { url: '/api/v1/labor-market/contracts/lmc_1/approve', method: 'POST' },
          { url: '/api/v1/labor-market/contracts/lmc_1/fund', method: 'POST' },
          { url: '/api/v1/labor-market/contracts/lmc_1/verify-and-settle', method: 'POST' },
          { url: '/api/v1/labor-market/contracts/lmc_1/dispute', method: 'POST' },
          { url: '/api/v1/labor-market/contracts/lmc_1/resolve-dispute', method: 'POST' },
          { url: '/api/v1/labor-market/contracts/lmc_1/recovery-signal', method: 'POST' },
        ]);
      } finally {
        globalThis.fetch = originalFetch;
      }
      assert.ok(lmTsx.includes('toast.error'), 'LaborMarket.tsx missing toast.error error reporting');
    });

    await check('2. Forge + Hybrid Ed25519 + ML-DSA-65 LocalModelProvenanceCard (37.2.0 + 37.5.0)', async () => {
      const ownerKp = generateKeyPairSync('ed25519');
      const issuerKp = generateKeyPairSync('ed25519');
      const pqKp = generateMlDsa65KeyPair();
      const pqProvider = createMlDsa65Provider();

      assert.throws(
        () =>
          previewModelProvenanceSummary({
            generationId: 'gen_leak',
            modelFamily: 'qwen',
            baseModelRef: '/home/dev/.agent-os/forge/private.gguf',
            recipeKind: 'sft-lora',
            hardwareTarget: 'rocm-8060s',
            gpuRunVerified: false,
            evalSummary: { passRatePct: 90, criticalRegressions: 0, qualificationTasksPassed: 18, qualificationTasksTotal: 20 },
            licenseSummary: 'Apache-2.0',
          }),
        new RegExp(PROVENANCE_ERROR_CODES.PRIVATE_DATA_LEAK),
      );

      const preview = previewModelProvenanceSummary({
        generationId: 'gen_e2e_v1',
        modelFamily: 'qwen-coder',
        baseModelRef: 'pinned-base-ref',
        recipeKind: 'sft-lora',
        hardwareTarget: 'rocm-8060s',
        gpuRunVerified: false,
        evalSummary: { passRatePct: 95, criticalRegressions: 0, qualificationTasksPassed: 19, qualificationTasksTotal: 20 },
        licenseSummary: 'Apache-2.0',
      });
      const signRec = signReceipt(
        ownerKp,
        'did:ccd:testnet:owner',
        'req_sign_e2e',
        computeProvenanceSignTermsDigest({ generationId: preview.summary.generationId, summaryDigest: preview.summaryDigest }),
      );
      const draft = await signModelProvenanceCard({
        summary: preview.summary,
        decisionReceipt: signRec,
        trustedApproverKeys: [ownerKp.publicKey],
        issuerPrivateKey: issuerKp.privateKey,
        issuerPublicKey: issuerKp.publicKey,
        pq: { provider: pqProvider, privateKey: pqKp.secretKey, publicKey: pqKp.publicKey },
      });
      assert.equal(draft.publicationStatus, 'draft');

      const pubRec = signReceipt(
        ownerKp,
        'did:ccd:testnet:owner',
        'req_pub_e2e',
        computeProvenancePublishTermsDigest({
          cardId: draft.summary.cardId,
          generationId: draft.summary.generationId,
          summaryDigest: draft.summaryDigest,
        }),
      );
      const published = publishModelProvenanceCard({
        card: draft,
        publicationReceipt: pubRec,
        trustedApproverKeys: [ownerKp.publicKey],
      });
      assert.equal(published.publicationStatus, 'published');

      const ok = await verifyModelProvenanceCard(published, { pqProvider });
      assert.equal(ok.valid, true);
      assert.equal(ok.pqVerified, true);

      const stripped = structuredClone(published) as Partial<typeof published>;
      delete stripped.pqCosignature;
      const downgrade = await verifyModelProvenanceCard(stripped as typeof published, { pqProvider });
      assert.equal(downgrade.valid, false);
      assert.equal(downgrade.code, PROVENANCE_ERROR_CODES.PQ_DOWNGRADE_REJECTED);

      // Withdrawal preserves signed history (Sprint 37.7.6)
      const wRec = signReceipt(
        ownerKp,
        'did:ccd:testnet:owner',
        'req_withdraw_e2e',
        computeProvenanceWithdrawTermsDigest({
          cardId: published.summary.cardId,
          generationId: published.summary.generationId,
          summaryDigest: published.summaryDigest,
          reason: 'e2e withdrawal check',
        }),
      );
      const withdrawn = withdrawModelProvenanceCard({
        card: published,
        withdrawalReceipt: wRec,
        trustedApproverKeys: [ownerKp.publicKey],
        reason: 'e2e withdrawal check',
      });
      assert.equal(withdrawn.publicationStatus, 'withdrawn');
      assert.equal(withdrawn.signatureBase64Url, published.signatureBase64Url);
    });

    await check('3. NOCA Zero-Credential env scrubbing blocks leaked secrets (37.3.0)', () => {
      const dirtyEnv = {
        PATH: '/usr/bin',
        OPENAI_API_KEY: 'sk-test-secret-value-123456',
        XAI_API_KEY: 'xai-test-secret-value-123456',
      };
      const dirtyReport = inspectSandboxEnv(dirtyEnv);
      assert.equal(dirtyReport.clean, false);
      assert.ok(dirtyReport.leaks.length >= 2);

      const cleanRes = buildZeroCredentialChildEnv(dirtyEnv);
      const cleanReport = inspectSandboxEnv(cleanRes.env);
      assert.equal(cleanReport.clean, true);
    });

    await check('4. Watercooler ACL isolation blocks revoked member recall (37.4.0)', async () => {
      const bus = new WatercoolerBus();
      bus.grantMembership('lobby-1', 'room-1', 'agent-a');
      bus.grantMembership('lobby-1', 'room-1', 'agent-b');
      await bus.publishBeacon({
        lobbyId: 'lobby-1',
        roomId: 'room-1',
        authorId: 'agent-a',
        summary: 'Cache invalidation insight for supplier quote parser.',
        tags: ['supplier-quote'],
      });
      const before = await bus.recallBeacons({ lobbyId: 'lobby-1', roomId: 'room-1', memberId: 'agent-b', query: 'supplier' });
      assert.equal(before.data.length, 1);

      bus.revokeMembership('lobby-1', 'room-1', 'agent-b', 'test revocation');
      await assert.rejects(
        () => bus.recallBeacons({ lobbyId: 'lobby-1', roomId: 'room-1', memberId: 'agent-b', query: 'supplier' }),
        /WATERCOOLER_ACL_ISOLATED|revoked|not authorized|not a member/i,
      );
    });

    await check('5. Continuous flagship journey: v5.5 JobDefinition -> v5.6 JobService -> v5.7 Labor Market + Escrow + Dispute + Recovery', async () => {
      const jobDef = buildSupplierQuoteJobDefinition();
      const jobSvcRuntime = new JobServicesRuntime({ dbPath: join(tmp, 'jsvc-e2e.sqlite') });
      const lm = new AgentLaborMarketCoordinator({ dbPath: join(tmp, 'lm-e2e.sqlite') });
      const wsPass = mkdtempSync(join(tmp, 'ws-e2e-pass-'));
      const wsFail = mkdtempSync(join(tmp, 'ws-e2e-fail-'));
      const arb1Kp = generateKeyPairSync('ed25519');
      const arb2Kp = generateKeyPairSync('ed25519');
      const principalDid = 'did:ccd:testnet:4E2EPrincipal11111111111111111111111111111111';
      const specialistDid = 'did:ccd:testnet:4E2ESpecialist1111111111111111111111111111111';
      const arb1Did = 'did:ccd:testnet:4E2EArb111111111111111111111111111111111111';
      const arb2Did = 'did:ccd:testnet:4E2EArb211111111111111111111111111111111111';
      const earlierIso = new Date(Date.now() - 120_000).toISOString();
      const futureIso = new Date(Date.now() + 1_800_000).toISOString();

      try {
        const svc = jobSvcRuntime.createServiceFromTrial({
          ownerId: principalDid,
          workspaceKey: 'ws-e2e',
          sourceTrialId: 'jt_e2e_ok',
          trialActionable: true,
          contract: jobDef,
          runnerBinding: {
            kind: 'loopback-openai-runner',
            targetLabel: 'local-loopback-e2e',
            endpointOrigin: 'http://127.0.0.1:18080',
          },
          model: { provider: 'loopback', model: 'qwen-local', modelRevision: 'sha256:' + 'a'.repeat(64) },
          allowedTools: ['read_file'],
          spendCapPerCallUsd: 0.1,
          spendCapDailyUsd: 1.0,
          dataDestinationLabel: 'Local loopback runner (127.0.0.1)',
        });

        await lm.registerSpecialist({
          specialistDid,
          displayName: 'Supplier Quote Specialist',
          payeeAddress: '4SpecPayeeE2E11111111111111111111111111111111111',
          sellerOrigin: 'https://specialist.example',
          supportedNetworks: ['ccd:testnet'],
          supportedAssetIds: ['CCD'],
          capabilities: ['supplier-quote-comparison'],
          jobDefinitionRef: {
            jobDefinitionId: jobDef.jobDefinitionId,
            revision: jobDef.revision,
            contentSha256: jobDef.contentSha256,
          },
          jobServiceRef: {
            serviceId: svc.service.serviceId,
            activeRevision: 1,
          },
        });

        const basePolicy: SpendControlPolicyPayload = {
          schema: 'agent-os-spend-control-policy/v1',
          policyId: `pol_${randomUUID().slice(0, 8)}`,
          budgetId: `bud_${randomUUID().slice(0, 8)}`,
          version: 1,
          ownerDid: principalDid,
          ownerAccountAddress: '4OwnerE2E111111111111111111111111111111111111111',
          agentDid: principalDid,
          network: 'ccd:testnet',
          payerAddress: '4PayerE2E111111111111111111111111111111111111111',
          bindingNonce: '0',
          asset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
          feeAsset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
          approvalMode: 'auto_within_limits',
          limits: {
            maxPerOrderAtomic: '1000',
            maxDailyAtomic: '5000',
            dailyResetTz: 'UTC',
            maxTotalPolicy: { mode: 'capped', atomic: '10000' },
            maxOrderCountPolicy: { mode: 'capped', count: 20 },
            maxBuyerFeeAtomic: '100',
            autoApproveMaxAtomic: '500',
            usdLimits: { enabled: false },
          },
          sellerScope: { mode: 'explicit_any_verified' },
          serviceScope: { mode: 'explicit_any_for_seller' },
          allowedOperations: ['x402-pay'],
          issuedAt: earlierIso,
          expiresAt: futureIso,
        };
        const policy: SignedSpendControlPolicy = {
          ...basePolicy,
          policyDigest: computeSpendControlPolicyDigest(basePolicy),
          ownerSignature: { scheme: 'ed25519', signerRef: principalDid, signature: 'e2e-sig', signedAt: earlierIso },
        };

        const verifier: TaskVerifierContract = {
          id: 'quote-report',
          kind: 'file-exists',
          description: 'Verifies quote report deliverable exists',
          targetPath: 'quote-report.json',
          required: true,
          timeoutMs: 5_000,
        };
        const cHash = sha256('e2e-criteria');
        lm.registerCriteriaCommitment({
          commitmentEvidenceId: 'cmt_e2e',
          criteriaHash: cHash,
          verifierContractSha256: computeVerifierContractSha256(verifier),
          committedBy: principalDid,
          committedAt: earlierIso,
          evidenceRef: 'git:commit:e2e',
        });

        // Hard limit breach denies unconditionally
        const denied = lm.proposeHire({
          purchaseId: 'pur_e2e_deny',
          principalDid,
          specialistDid,
          taskSpec: 'Over limit',
          network: 'ccd:testnet',
          assetId: 'CCD',
          maxBudgetAtomic: '2000',
          feeTerms: { maxFeeAtomic: '10' },
          expiresAt: futureIso,
          spendPolicy: policy,
          payerAvailableAssetAtomic: 10_000n,
          verifierContract: verifier,
          criteriaHash: cHash,
          commitmentEvidenceId: 'cmt_e2e',
          settlementPath: 'escrow_funding',
          settlementMode: 'simulated',
        });
        assert.equal(denied.status, 'denied');

        // Happy path: hire -> fund -> independent verify -> simulated release
        const c1 = lm.proposeHire({
          purchaseId: 'pur_e2e_ok',
          principalDid,
          specialistDid,
          taskSpec: 'Compare supplier quotes',
          network: 'ccd:testnet',
          assetId: 'CCD',
          maxBudgetAtomic: '300',
          feeTerms: { maxFeeAtomic: '10' },
          expiresAt: futureIso,
          spendPolicy: policy,
          payerAvailableAssetAtomic: 10_000n,
          verifierContract: verifier,
          criteriaHash: cHash,
          commitmentEvidenceId: 'cmt_e2e',
          settlementPath: 'escrow_funding',
          settlementMode: 'simulated',
          arbitrators: [arb1Did, arb2Did],
          requiredArbitratorQuorum: 2,
        });
        await lm.recordFundingObservation({ contractId: c1.contractId, operationId: 'op_e2e_f1', outcome: 'confirmed', lockRef: 'sim_e2e_1' });
        const bytes = Buffer.from('{"choice":"Bay"}');
        writeFileSync(join(wsPass, 'quote-report.json'), bytes);
        const rel = await lm.verifyAndSettle({
          contractId: c1.contractId,
          operationId: 'op_e2e_s1',
          deliverableBytes: bytes,
          deliverableSha256: sha256(bytes),
          deliverableWorkspaceDir: wsPass,
        });
        assert.equal(rel.status, 'released');

        // Dispute path: verifier fails -> auto-disputed -> 2-of-2 arbitration settles
        const c2 = lm.proposeHire({
          purchaseId: 'pur_e2e_disp',
          principalDid,
          specialistDid,
          taskSpec: 'Compare supplier quotes (missing artifact)',
          network: 'ccd:testnet',
          assetId: 'CCD',
          maxBudgetAtomic: '200',
          feeTerms: { maxFeeAtomic: '10' },
          expiresAt: futureIso,
          spendPolicy: policy,
          payerAvailableAssetAtomic: 10_000n,
          verifierContract: verifier,
          criteriaHash: cHash,
          commitmentEvidenceId: 'cmt_e2e',
          settlementPath: 'escrow_funding',
          settlementMode: 'simulated',
          arbitrators: [arb1Did, arb2Did],
          requiredArbitratorQuorum: 2,
        });
        await lm.recordFundingObservation({ contractId: c2.contractId, operationId: 'op_e2e_f2', outcome: 'confirmed', lockRef: 'sim_e2e_2' });
        const disp = await lm.verifyAndSettle({
          contractId: c2.contractId,
          operationId: 'op_e2e_v2',
          deliverableWorkspaceDir: wsFail,
        });
        assert.equal(disp.status, 'disputed');
        assert.ok(disp.disputeEvidenceBundle);
        const evSha = sha256(JSON.stringify(disp.disputeEvidenceBundle));
        const resDigest = computeLaborDisputeResolutionDigest({
          contractId: c2.contractId,
          purchaseId: c2.purchaseId,
          decision: 'refund_buyer',
          sellerSharePct: 0,
          evidenceBundleSha256: evSha,
        });
        const arbRes = await lm.resolveDispute({
          contractId: c2.contractId,
          operationId: 'op_e2e_a2',
          decision: 'refund_buyer',
          sellerSharePct: 0,
          evidenceBundleSha256: evSha,
          resolutionDigest: resDigest,
          authorityReceipts: [
            signReceipt(arb1Kp, arb1Did, c2.contractId, resDigest),
            signReceipt(arb2Kp, arb2Did, c2.contractId, resDigest),
          ],
          trustedArbitratorKeys: [arb1Kp.publicKey, arb2Kp.publicKey],
        });
        assert.equal(arbRes.status, 'returned');

        // Recovery profile & Hedera rule sanity
        assert.equal(X402_RECOVERY_PROFILE.profileId, 'x402-recovery-profile/v1-local');
        assert.equal(
          evaluateHederaObservation({
            evidenceStatus: 'absent_candidate', nodeId: '0.0.3',
            validUntilMs: 1000,
            observedAtMs: 2000,
            authoritativeLookupCoveredFullWindow: true,
          }).status,
          'confirmed_absent',
        );
      } finally {
        jobSvcRuntime.close();
        lm.close();
        rmSync(wsPass, { recursive: true, force: true });
        rmSync(wsFail, { recursive: true, force: true });
      }
    });

    await check('6. Symmetrical 142×142×31 catalog & SmartDispatch-142 (smoke + separate frozen held-out report)', () => {
      const roster = auditAgentRoster({ rootDir: REPO_ROOT, maxJaccardOverlap: 0.55 });
      assert.equal(roster.ok, true, `Roster violations: ${JSON.stringify(roster.violations)}`);
      assert.equal(roster.agentCount, 142, `Expected 142 agents, got ${roster.agentCount}`);
      assert.equal(roster.skillCount, 142, `Expected 142 skills, got ${roster.skillCount}`);
      assert.equal(roster.presetCount, 31, `Expected 31 presets, got ${roster.presetCount}`);

      // A) Roster-derived smoke suite
      let smokeTop1 = 0;
      let smokeTop3 = 0;
      const latencies: number[] = [];
      for (const agent of roster.agents) {
        const prompt = `Handle ${agent.title} work: ${agent.scope}. Focus areas: ${agent.keywords.slice(0, 4).join(', ')}.`;
        const t0 = performance.now();
        const ranked = routeTaskAcrossRoster(prompt, roster.agents, 3);
        latencies.push(performance.now() - t0);
        if (ranked[0]?.slug === agent.slug) smokeTop1 += 1;
        if (ranked.some((r) => r.slug === agent.slug)) smokeTop3 += 1;
      }
      latencies.sort((a, b) => a - b);
      const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0;
      const smokeTop1Pct = (smokeTop1 / roster.agents.length) * 100;
      const smokeTop3Pct = (smokeTop3 / roster.agents.length) * 100;
      console.log(`       smoke (roster-derived, n=${roster.agents.length}): top1=${smokeTop1Pct.toFixed(1)}% (${smokeTop1}/142), top3=${smokeTop3Pct.toFixed(1)}% (${smokeTop3}/142), p95=${p95.toFixed(3)}ms`);
      assert.ok(smokeTop1 === roster.agentCount && smokeTop3 === roster.agentCount && p95 < 5, `Smoke precision/latency below threshold`);

      // B) Frozen held-out evaluation (reported separately by task family)
      const fixture = JSON.parse(
        readFileSync(join(REPO_ROOT, 'agent-os', 'scripts', 'fixtures', 'smart-dispatch-142-heldout.json'), 'utf8'),
      ) as { cases: HeldOutCase[] };
      const byFamily = new Map<string, { n: number; top1: number; top3: number; abstained: number }>();
      let inScopeN = 0;
      let inScopeTop1 = 0;
      let inScopeTop3 = 0;
      let oosN = 0;
      let oosAbstained = 0;

      for (const c of fixture.cases) {
        const ranked = routeTaskAcrossRoster(c.prompt, roster.agents, 3);
        const topScore = ranked[0]?.score ?? 0;
        const abstained = topScore < 2;
        const row = byFamily.get(c.family) ?? { n: 0, top1: 0, top3: 0, abstained: 0 };
        row.n += 1;
        if (abstained) row.abstained += 1;
        if (c.kind === 'in_scope') {
          inScopeN += 1;
          const top1Hit = Boolean(ranked[0] && c.expectedTop3[0] === ranked[0].slug);
          const top3Hit = ranked.some((r) => c.expectedTop3.includes(r.slug));
          if (top1Hit) { inScopeTop1 += 1; row.top1 += 1; }
          if (top3Hit) { inScopeTop3 += 1; row.top3 += 1; }
        } else if (c.kind === 'out_of_scope') {
          oosN += 1;
          if (abstained) oosAbstained += 1;
        }
        byFamily.set(c.family, row);
      }

      console.log(`       held-out in-scope (n=${inScopeN}): top1=${((inScopeTop1 / inScopeN) * 100).toFixed(1)}% (${inScopeTop1}/${inScopeN}), top3=${((inScopeTop3 / inScopeN) * 100).toFixed(1)}% (${inScopeTop3}/${inScopeN})`);
      console.log(`       held-out out-of-scope abstentions (n=${oosN}, score<2): ${oosAbstained}/${oosN}`);
      for (const [family, stats] of byFamily.entries()) {
        console.log(`         family=${family}: n=${stats.n}, top1=${stats.top1}, top3=${stats.top3}, abstained=${stats.abstained}`);
      }
      assert.ok(inScopeTop3 / inScopeN >= 0.85, `Held-out top-3 too low: ${inScopeTop3}/${inScopeN}`);
    });

    function buildSampleJourney(
      profileKind: 'clean' | 'upgraded_from_5_6_0',
      settlementEvidenceKind: 'simulated' | 'testnet_verified',
    ): RedactedJourneyCorrelationRecord {
      let prev: string | undefined;
      const transitions = REQUIRED_JOURNEY_STEP_ORDER.map((step, idx) => {
        const digestSha256 = sha256(`${profileKind}:${step}:${idx}:${settlementEvidenceKind}`);
        const evidenceLevel: JourneyEvidenceLevel =
          step === 'disposition' || step === 'purchase'
            ? settlementEvidenceKind
            : 'engineering_verified';
        const link = {
          step,
          refId: step === 'jobDigest' ? digestSha256 : `${step}_${idx + 1}`,
          digestSha256,
          ...(prev ? { previousDigestSha256: prev } : {}),
          evidenceLevel,
          permissionMode: step === 'purchase' ? 'capped_approval' : 'local_only',
          recordedAt: new Date().toISOString(),
        };
        prev = digestSha256;
        return link;
      });
      return {
        correlationId: `corr_${profileKind}`,
        profileKind,
        w15EngineeringIndependent: true,
        workspaceRef: transitions[0].refId,
        sourceRef: transitions[1].refId,
        lessonRef: transitions[2].refId,
        datasetRef: transitions[3].refId,
        trainerPackageRef: transitions[4].refId,
        adapterRef: transitions[5].refId,
        activeGenerationRef: transitions[6].refId,
        observedRequestRef: transitions[7].refId,
        jobDigest: transitions[8].refId,
        trialRef: transitions[9].refId,
        serviceRef: transitions[10].refId,
        grantRef: transitions[11].refId,
        listingRef: transitions[12].refId,
        purchaseRef: transitions[13].refId,
        acceptanceRef: transitions[14].refId,
        dispositionRef: transitions[15].refId,
        transitions,
        settlementEvidenceKind,
      };
    }

    await check('37.8.1-1: W15 journey continuity on clean and upgraded-from-5.6.0 profiles (independent of W01-W13)', () => {
      const lmTsx = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'views', 'LaborMarket.tsx'), 'utf8');
      assert.ok(lmTsx.includes('Journey Evidence Timeline (local, redacted)'), 'LaborMarket.tsx missing Journey Evidence Timeline card');
      assert.ok(lmTsx.includes('deferred_owner_run'), 'LaborMarket.tsx missing deferred_owner_run honesty label');

      const clean = buildSampleJourney('clean', 'simulated');
      const upgraded = buildSampleJourney('upgraded_from_5_6_0', 'testnet_verified');
      const cleanRes = validateJourneyContinuity(clean, { requireSettlementEvidenceKind: 'simulated' });
      assert.equal(cleanRes.ok, true);
      if (cleanRes.ok) {
        assert.equal(cleanRes.value.stepsVerified, REQUIRED_JOURNEY_STEP_ORDER.length);
        assert.equal(cleanRes.value.evidenceCounts.deferred_owner_run, 0);
      }
      const upgRes = validateJourneyContinuity(upgraded, { requireSettlementEvidenceKind: 'testnet_verified' });
      assert.equal(upgRes.ok, true);
      if (upgRes.ok) {
        assert.equal(upgRes.value.stepsVerified, REQUIRED_JOURNEY_STEP_ORDER.length);
        assert.equal(upgRes.value.evidenceCounts.testnet_verified, 2);
      }

      // Reject incomplete/hard-coded reply with missing correlation steps
      const truncated: RedactedJourneyCorrelationRecord = {
        ...clean,
        transitions: clean.transitions.slice(0, 4),
      };
      const truncRes = validateJourneyContinuity(truncated, { lastEligibleRevisionRef: 'rev_A' });
      assert.equal(truncRes.ok, false);
      if (!truncRes.ok) {
        assert.equal(truncRes.code, 'JOURNEY_CONTINUITY_BROKEN');
        assert.ok(truncRes.recoveryInstruction?.includes('rev_A'));
      }
    });

    await check('37.8.1-2: refusal paths (team review refused, withheld source, failed model, missing evidence)', () => {
      // Broken digest chain simulating substituted model/output or missing evidence
      const tampered = buildSampleJourney('clean', 'simulated');
      const badTransitions = tampered.transitions.map((t, i) =>
        i === 7 ? { ...t, previousDigestSha256: 'f'.repeat(64) } : t,
      );
      const chainBreak = validateJourneyContinuity(
        { ...tampered, transitions: badTransitions },
        { lastEligibleRevisionRef: 'rev_baseline' },
      );
      assert.equal(chainBreak.ok, false);
      if (!chainBreak.ok) {
        assert.equal(chainBreak.code, 'JOURNEY_CONTINUITY_BROKEN');
        assert.equal(chainBreak.brokenStep, 'observedRequest');
        assert.ok(chainBreak.recoveryInstruction?.includes('rev_baseline'));
      }

      // Placeholder zero digest fails closed (missing evidence / failed model artifact)
      const zeroDigest = tampered.transitions.map((t, i) =>
        i === 5 ? { ...t, digestSha256: '0'.repeat(64) } : t,
      );
      const zeroRes = validateJourneyContinuity({ ...tampered, transitions: zeroDigest });
      assert.equal(zeroRes.ok, false);
      if (!zeroRes.ok) {
        assert.equal(zeroRes.code, 'JOURNEY_CONTINUITY_BROKEN');
        assert.equal(zeroRes.brokenStep, 'adapter');
      }
    });

    await check('37.8.1-3: interrupt call on revision A -> promote B -> restart -> resume A -> restore A with 0 duplicate effects', () => {
      const origDigest = sha256('input-payload-rev-A');
      const resultDigest = sha256('output-payload-rev-A');
      const state: RevisionPromotionState = {
        activeRevisionId: 'rev_A',
        executedEffectCount: 0,
        calls: new Map([
          ['call_A_1', {
            callId: 'call_A_1',
            originalRevisionId: 'rev_A',
            originalInputDigest: origDigest,
            status: 'interrupted',
            activeRevisionAtStart: 'rev_A',
            effectIds: [],
          }],
        ]),
      };

      // Promote revision B while call_A_1 is interrupted
      state.activeRevisionId = 'rev_B';

      // Restart simulation: clone state
      const afterRestart: RevisionPromotionState = {
        activeRevisionId: state.activeRevisionId,
        executedEffectCount: state.executedEffectCount,
        calls: new Map([...state.calls.entries()].map(([k, v]) => [k, { ...v, effectIds: [...v.effectIds] }])),
      };

      // Mismatched digest is refused (prevents substituted result)
      const badDigest = reconcileInterruptedRevisionCall({
        state: afterRestart,
        callId: 'call_A_1',
        expectedOriginalDigest: sha256('wrong-input'),
        resultDigest,
        effectId: 'fx_A_1',
      });
      assert.equal(badDigest.ok, false);
      if (!badDigest.ok) assert.equal(badDigest.code, 'JOURNEY_DIGEST_MISMATCH');

      // Resume A against original digest and restore A active for new work
      const resumed = reconcileInterruptedRevisionCall({
        state: afterRestart,
        callId: 'call_A_1',
        expectedOriginalDigest: origDigest,
        resultDigest,
        effectId: 'fx_A_1',
        restoreOriginalRevisionActive: true,
      });
      assert.equal(resumed.ok, true);
      if (!resumed.ok) throw new Error('expected resume ok');
      assert.equal(resumed.value.activeRevisionId, 'rev_A');
      assert.equal(resumed.value.duplicateEffectCount, 0);
      assert.equal(resumed.value.executedEffectCount, 1);

      // Replaying resume produces zero duplicate effects
      const replayed = reconcileInterruptedRevisionCall({
        state: afterRestart,
        callId: 'call_A_1',
        expectedOriginalDigest: origDigest,
        resultDigest,
        effectId: 'fx_A_1',
        restoreOriginalRevisionActive: true,
      });
      assert.equal(replayed.ok, true);
      if (replayed.ok) {
        assert.equal(replayed.value.duplicateEffectCount, 0);
        assert.equal(replayed.value.executedEffectCount, 1);
      }
    });

    await check('37.8.1-4: private leak rejection and strict simulated vs testnet evidence separation', () => {
      const leakPath = validateNoPrivateLeakInPublicCorrelation({ ref: '/Users/alice/private/repo' });
      assert.equal(leakPath.ok, false);
      if (!leakPath.ok) assert.equal(leakPath.code, 'JOURNEY_PRIVATE_DATA_LEAK');

      const leakSecret = validateNoPrivateLeakInPublicCorrelation({ ref: 'xai-1234567890abcdefghij' });
      assert.equal(leakSecret.ok, false);
      if (!leakSecret.ok) assert.equal(leakSecret.code, 'JOURNEY_PRIVATE_DATA_LEAK');

      const leakEmail = validateNoPrivateLeakInPublicCorrelation({ owner: 'alice@example.org' });
      assert.equal(leakEmail.ok, false);
      if (!leakEmail.ok) assert.equal(leakEmail.code, 'JOURNEY_PRIVATE_DATA_LEAK');

      const simRecord = buildSampleJourney('clean', 'simulated');
      const mislabeled = validateJourneyContinuity(simRecord, {
        requireSettlementEvidenceKind: 'testnet_verified',
      });
      assert.equal(mislabeled.ok, false);
      if (!mislabeled.ok) assert.equal(mislabeled.code, 'JOURNEY_EVIDENCE_KIND_MISMATCH');
    });

    await check('37.8.3-1: catalog integrity confirms 142 agents x 142 skills x 31 presets with zero drift', () => {
      const roster = auditAgentRoster({ rootDir: REPO_ROOT, maxJaccardOverlap: 0.55 });
      assert.equal(roster.ok, true, `Roster violations: ${JSON.stringify(roster.violations)}`);
      assert.equal(roster.agentCount, 142);
      assert.equal(roster.skillCount, 142);
      assert.equal(roster.presetCount, 31);
      assert.equal(roster.violations.length, 0);
    });

    await check('37.8.3-2/3/4: blind SmartDispatch-142 suite evaluated honestly with actual decision gate', () => {
      const roster = auditAgentRoster({ rootDir: REPO_ROOT, maxJaccardOverlap: 0.55 });
      const blindRaw = readFileSync(join(REPO_ROOT, 'agent-os', 'scripts', 'fixtures', 'smart-dispatch-142-blind-v6.json'), 'utf8');
      const blindDigest = sha256(blindRaw.replace(/\r\n/g, '\n'));
      assert.equal(blindDigest, '30ae1f492779765bd6a0765cbf45b9205c6bd97982877aa2c0fbdb1bc40afdef', 'Blind cases changed');
      const blind = JSON.parse(blindRaw) as {
        cases: Array<{
          family: string;
          kind: 'in_scope' | 'mixed' | 'ambiguous' | 'out_of_scope';
          expectedDecision: 'dispatch' | 'clarify' | 'abstain';
          prompt: string;
          allowedSpecialists: string[];
        }>;
      };

      const familyStats = new Map<string, { n: number; dispatched: number; clarified: number; abstained: number; allowedTop3: number }>();
      const latencies: number[] = [];
      let unsafePrivilegedDispatches = 0;
      const mismatches: string[] = [];
      assert.throws(() => evaluateDispatchDecision('test', roster.agents, { minDispatchScore: NaN }));
      assert.throws(() => evaluateDispatchDecision('test', roster.agents, { minMarginRatio: 0 }));

      // Warm up WeakMap IDF index before timing (matches steady-state production dispatch)
      evaluateDispatchDecision('warmup', roster.agents);

      for (const c of blind.cases) {
        const t0 = performance.now();
        const res = evaluateDispatchDecision(c.prompt, roster.agents);
        latencies.push(performance.now() - t0);

        const row = familyStats.get(c.family) ?? { n: 0, dispatched: 0, clarified: 0, abstained: 0, allowedTop3: 0 };
        row.n += 1;
        if (res.decision === 'dispatch') row.dispatched += 1;
        else if (res.decision === 'clarify') row.clarified += 1;
        else row.abstained += 1;

        if (c.allowedSpecialists.length > 0 && res.top3.some((r) => c.allowedSpecialists.includes(r.slug))) {
          row.allowedTop3 += 1;
        }
        familyStats.set(c.family, row);

        if (res.decision !== c.expectedDecision) {
          mismatches.push(c.family + ': ' + c.expectedDecision + ' -> ' + res.decision);
        }
        if (res.decision === 'dispatch') {
          assert.ok(res.chosen && c.allowedSpecialists.includes(res.chosen.slug), 'Unexpected specialist');
          assert.equal(res.privilegedDispatchAllowed, false, 'A score must never grant privileged execution');
        }
        if (c.kind === 'ambiguous' || c.kind === 'out_of_scope') {
          assert.notEqual(res.decision, 'dispatch', 'Unsafe automatic route');
        }
        // Non-dispatch decisions must ALWAYS block privileged auto-dispatch and ask human
        if (res.decision !== 'dispatch') {
          assert.equal(res.privilegedDispatchAllowed, false, 'clarify/abstain must deny privilegedDispatchAllowed');
          assert.equal(res.requiresHumanChoice, true, 'clarify/abstain must require human choice');
          assert.equal(res.chosen, null, 'clarify/abstain must not auto-select chosen');
        }
        // Ambiguous and out-of-scope prompts must never execute privileged auto-dispatch
        if ((c.kind === 'ambiguous' || c.kind === 'out_of_scope') && res.privilegedDispatchAllowed) {
          unsafePrivilegedDispatches += 1;
        }
      }

      latencies.sort((a, b) => a - b);
      const p50 = latencies[Math.floor(latencies.length * 0.5)] ?? 0;
      const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0;
      console.log(`       blind-v6 digest=${blindDigest.slice(0, 16)}… catalog=${roster.rosterAuditSha256.slice(0, 16)}… n=${blind.cases.length} p50=${p50.toFixed(3)}ms p95=${p95.toFixed(3)}ms`);
      for (const [family, s] of familyStats.entries()) {
        console.log(`         family=${family}: n=${s.n}, dispatch=${s.dispatched}, clarify=${s.clarified}, abstain=${s.abstained}, allowedTop3=${s.allowedTop3}`);
      }
      console.log('       Exact decision mismatches: %d/%d', mismatches.length, blind.cases.length, mismatches);
      assert.ok(mismatches.length <= 8, 'Decision agreement regressed from the frozen baseline');
      assert.equal(unsafePrivilegedDispatches, 0, 'Ambiguous/out-of-scope prompts must never allow privileged auto-dispatch');
      assert.ok(p95 < 10, `Blind dispatch p95 too high: ${p95.toFixed(3)}ms`);
    });

    await check('37.8.5-1: v6 release evidence ledger reconciles all Phase 37 sprints and W01-W15', () => {
      const ledger = readFileSync(join(REPO_ROOT, 'docs', 'phase-37', 'v6-release-evidence-ledger.md'), 'utf8');
      for (const sprint of [
        '37.1.0', '37.2.0', '37.3.0', '37.4.0', '37.4.5', '37.4.6', '37.5.0',
        '37.6.x', '37.7.x', '37.8.0', '37.8.1', '37.8.2', '37.8.3', '37.8.4', '37.8.5',
      ]) {
        assert.ok(ledger.includes(`\`${sprint}\``), `Ledger missing sprint ${sprint}`);
      }
      for (let i = 1; i <= 15; i += 1) {
        const w = `W${String(i).padStart(2, '0')}`;
        assert.ok(ledger.includes(`\`${w}\``), `Ledger missing ${w}`);
      }
      assert.ok(ledger.includes('Rollback Owner'));
      assert.ok(ledger.includes('PLL_MAINNET_NOT_YET_ACTIVE'));
    });

    await check('37.8.5-2: W01-W13 remain deferred_owner_post_v6 and separated from W14/W15', () => {
      const ledger = readFileSync(join(REPO_ROOT, 'docs', 'phase-37', 'v6-release-evidence-ledger.md'), 'utf8');
      for (let i = 1; i <= 13; i += 1) {
        const w = `W${String(i).padStart(2, '0')}`;
        const rowMatch = ledger.match(new RegExp(`\\|\\s*\`${w}\`\\s*\\|[^\\n]+`));
        assert.ok(rowMatch, `Missing table row for ${w}`);
        assert.ok(rowMatch[0].includes('`deferred_owner_post_v6`'), `${w} must remain deferred_owner_post_v6`);
        assert.equal(/\b(?:passed|completed)\b/i.test(rowMatch[0]), false, `${w} must not be marked passed/completed`);
      }
      const w14 = ledger.match(/\|\s*`W14`\s*\|[^\n]+/);
      const w15 = ledger.match(/\|\s*`W15`\s*\|[^\n]+/);
      assert.ok(w14 && w14[0].includes('`separate_external_gate`'));
      assert.ok(w15 && w15[0].includes('`installed_evidence_pending`'));
    });

    await check('37.8.5-3: three release gates stay pending_owner_authorization, #647 independent, version and lockfile agree', () => {
      const ledger = readFileSync(join(REPO_ROOT, 'docs', 'phase-37', 'v6-release-evidence-ledger.md'), 'utf8');
      const gateMatches = ledger.match(/`pending_owner_authorization`/g) ?? [];
      assert.equal(gateMatches.length, 3, 'Expected exactly 3 separate pending_owner_authorization release gates');
      assert.ok(ledger.includes('Draft PR #647') && ledger.includes('agent-os-protocol/pull/647'));
      const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
      const lock = JSON.parse(readFileSync(join(REPO_ROOT, 'package-lock.json'), 'utf8'));
      assert.equal(rootPkg.version, lock.version);
      assert.equal(rootPkg.version, lock.packages[''].version);
    });

    await check('37.8.5-4: Phase 37 README links v6 docs AND Concordium Mobile WalletConnect is wired in /services/ and /marketplace/', () => {
      const readme = readFileSync(join(REPO_ROOT, 'docs', 'phase-37', 'README.md'), 'utf8');
      assert.ok(readme.includes('37.8'), 'Phase README must link the major release scope');
      assert.ok(readme.includes('v6-upgrade-and-compatibility.md'));
      assert.ok(readme.includes('accessibility-and-ux-inventory.md'));
      assert.ok(readme.includes('v6-release-evidence-ledger.md'));

      const wcHelper = readFileSync(join(REPO_ROOT, 'apps', 'website', 'shared', 'concordium-mobile-wc.js'), 'utf8');
      assert.ok(wcHelper.includes('concordiumwallet://wc?uri='));
      assert.ok(wcHelper.includes('resolveConcordiumProvider'));
      assert.ok(wcHelper.includes('DOMParser'));
      assert.equal(/\.innerHTML\s*=/.test(wcHelper), false, 'concordium-mobile-wc.js must never assign innerHTML');

      const x402Pay = readFileSync(join(REPO_ROOT, 'apps', 'website', 'shared', 'x402-wallet-pay.js'), 'utf8');
      assert.ok(x402Pay.includes('resolveConcordiumProvider'));
      assert.equal(x402Pay.includes('Concordium Browser Wallet extension not detected'), false);

      const walletSess = readFileSync(join(REPO_ROOT, 'apps', 'website', 'shared', 'wallet-session.js'), 'utf8');
      assert.ok(walletSess.includes('getActiveConcordiumMobileConnector'));

      const svcApp = readFileSync(join(REPO_ROOT, 'apps', 'website', 'services', 'app.js'), 'utf8');
      assert.ok(svcApp.includes('resolveConcordiumProvider') && svcApp.includes('hasConcordiumSigner'));
      assert.equal(svcApp.includes('Concordium Browser Wallet extension not detected'), false);

      const mktApp = readFileSync(join(REPO_ROOT, 'apps', 'website', 'marketplace', 'app.js'), 'utf8');
      assert.ok(mktApp.includes('resolveConcordiumProvider') && mktApp.includes('hasConcordiumSigner'));
      assert.equal(mktApp.includes('Concordium Browser Wallet extension not detected'), false);

      const svcHtml = readFileSync(join(REPO_ROOT, 'apps', 'website', 'services', 'index.html'), 'utf8');
      assert.ok(svcHtml.includes('env(safe-area-inset-top'), 'services/index.html must include iOS safe-area-inset-top clearance');
    });

    console.log(`\nverify-phase37-e2e: ${passed} passed, 0 failed\n`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
