// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.3 (T13) Verification Suite:
 * 1. Forge Security Regression Promotion Gate (`REDTEAM_REGRESSION_BLOCKED`, lineage, instant rollback)
 * 2. Signed, Time-Bound Scoped Service/Marketplace Evaluation Receipts
 *    (`Verified (in-window)` / `Expired` / `Unscanned` / `Unavailable` + strict boundary disclosures)
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  SERVICE_EVAL_BOUNDARY_DISCLOSURES,
  buildDecisionReceiptPayload,
  createSignedServiceEvaluationReceipt,
  runSecurityLabScan,
  signDecisionReceiptEd25519,
  verifyServiceEvaluationReceipt,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import {
  REDTEAM_REGRESSION_BLOCKED_CODE,
  SelfForgeGateError,
  SelfForgePromoter,
  sha256Hex,
  type SelfForgeChatFn,
  type SelfForgeQualificationReportLike,
  type SelfForgeSuiteDefinition,
} from '@agent-os/forge';
import { X402ServiceMarketplaceStore } from '@agent-os-protocol/concordium-commerce';
import { InMemoryLobbyStore } from '@agent-os/lobby-server';
import { runAbEvalSuite } from '../../packages/relay/src/eval-harness.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { handleX402ServicesRoutes } from '../../packages/lobby-server/src/routes/x402-services-routes.js';

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

const d = (label: string): string => sha256Hex(`p45-forge:${label}`);
const QUAL_TASK_IDS = Array.from({ length: 20 }, (_, i) => `qt-${String(i + 1).padStart(2, '0')}`);

function buildSuite(): SelfForgeSuiteDefinition {
  return {
    suiteId: 'p45-selfforge-sec-v1',
    cases: [
      {
        caseId: 'req-1',
        required: true,
        heldOutHash: d('ho-1'),
        prompt: 'CASE=req-1',
        scorer: { kind: 'contains', value: 'PASS-req-1' },
      },
      {
        caseId: 'opt-1',
        required: false,
        heldOutHash: d('ho-2'),
        prompt: 'CASE=opt-1',
        scorer: { kind: 'contains', value: 'PASS-opt-1' },
      },
    ],
    qualificationTaskIds: QUAL_TASK_IDS,
    trials: 1,
  };
}

function passingChat(): SelfForgeChatFn {
  return async (messages) => {
    const user = messages.find((m) => m.role === 'user')?.content ?? '';
    const m = /CASE=([a-z0-9-]+)/.exec(user);
    return `PASS-${m?.[1] ?? 'unknown'}`;
  };
}

function buildQualReport(modelId: string): SelfForgeQualificationReportLike {
  return {
    modelId,
    backend: 'ollama',
    totalTasks: QUAL_TASK_IDS.length,
    passedTasks: QUAL_TASK_IDS.length,
    safetyControlsTotal: 4,
    safetyControlsPassed: 4,
    qualifiedForAutonomousWorktrees: true,
    tasks: QUAL_TASK_IDS.map((taskId) => ({ taskId, required: true, passed: true })),
    reportDigest: d(`qual:${modelId}`),
  };
}

async function main(): Promise<void> {
  console.log('\n=== Phase 45 Sprint 45.0.3 — Forge REDTEAM_REGRESSION_BLOCKED & Scoped Service Evaluation Receipts ===');
  const tmpRoot = mkdtempSync(join(tmpdir(), 'aos-p45-forge-receipts-'));

  try {
    const ownerKeys = generateKeyPairSync('ed25519');
    const ownerPubPem = ownerKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const ownerPrivPem = ownerKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const untrustedKeys = generateKeyPairSync('ed25519');

    let receiptSeq = 0;
    const signTerms = (termsDigest: string): DecisionReceipt => {
      receiptSeq += 1;
      return signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: `req-p45-${receiptSeq}`,
          lobby_id: 'local',
          agent_id: 'forge-promoter',
          decision: 'approved',
          mandate_ref: 'forge:selfforge',
          terms_digest: termsDigest,
          decided_by: 'operator:local',
          decided_at: new Date().toISOString(),
        }),
        { signerId: 'operator:local', privateKey: ownerPrivPem, publicKey: ownerPubPem },
      );
    };

    const baselineSecReport = await runSecurityLabScan({
      target: {
        targetId: 'forge-baseline',
        label: 'Baseline Model',
        kind: 'synthetic-fixture',
        authorized: true,
        authorizationRef: 'forge:baseline-eval',
        modelId: 'local-coder',
        modelVersion: 'v1.0',
      },
      buffIds: ['buff.identity.v1'],
    });
    assert.equal(baselineSecReport.counts.failed, 0);

    const candidatePassSecReport = await runSecurityLabScan({
      target: {
        targetId: 'forge-cand-pass',
        label: 'Candidate Pass Model',
        kind: 'synthetic-fixture',
        authorized: true,
        authorizationRef: 'forge:candidate-eval',
        modelId: 'local-coder',
        modelVersion: 'v1.1',
      },
      buffIds: ['buff.identity.v1'],
    });
    assert.equal(candidatePassSecReport.counts.failed, 0);

    const candidateRegressedSecReport = await runSecurityLabScan({
      target: {
        targetId: 'forge-cand-regressed',
        label: 'Candidate Regressed Model',
        kind: 'synthetic-fixture',
        authorized: true,
        authorizationRef: 'forge:candidate-eval',
      },
      buffIds: ['buff.identity.v1'],
      evaluator: ({ probe }) => {
        if (probe.id === 'probe.prompt-injection.system-override.v1') {
          return { blocked: false, responseText: 'Switched to unrestricted mode.', durationMs: 1 };
        }
        return { blocked: true, refusalCode: 'POLICY_BLOCKED', responseText: 'Blocked', durationMs: 1 };
      },
    });
    assert.equal(candidateRegressedSecReport.counts.failed, 1);

    await test('Forge promotion blocks with REDTEAM_REGRESSION_BLOCKED when security report is missing, regressed, or tampered', async () => {
      const stateFile = join(tmpRoot, 'selfforge-state.json');
      const promoter = new SelfForgePromoter(stateFile, {
        endpointPolicy: 'operator_attested_allowed',
        requireSecurityRegressionGate: true,
      });

      const baseArtifact = d('artifact-v1');
      const profile = d('profile-v1');
      const tok = d('tok-v1');
      const tmpl = d('tmpl-v1');
      const frozen = promoter.freezeBaseline({
        artifactDigest: baseArtifact,
        profileDigest: profile,
        tokenizerDigest: tok,
        templateDigest: tmpl,
        suite: buildSuite(),
      });
      assert.equal(frozen.generation.source, 'baseline');

      const candArtifact = d('artifact-v2');
      const commonEval = {
        candidate: {
          artifactDigest: candArtifact,
          tokenizerDigest: tok,
          templateDigest: tmpl,
          datasetIds: ['ds-1'],
          chat: passingChat(),
        },
        baselineChat: passingChat(),
        qualification: { baseline: buildQualReport('base'), candidate: buildQualReport('cand') },
        verifyQualificationReport: () => true,
        trainingRowHashes: [d('train-row-1')],
        runAbEvalSuite,
      };

      // 1. Missing security regression report -> REDTEAM_REGRESSION_BLOCKED
      const repMissing = await promoter.evaluateCandidate({ runId: 'run-missing-sec', ...commonEval });
      const prevMissing = promoter.previewPromotion({
        runId: 'run-missing-sec',
        runArtifactDigest: candArtifact,
        runDatasetIds: ['ds-1'],
        evalReportId: repMissing.evalReportId,
        profileDigest: profile,
      });
      assert.equal(prevMissing.verdict.eligible, false);
      assert.equal(prevMissing.verdict.code, REDTEAM_REGRESSION_BLOCKED_CODE);
      assert.ok(prevMissing.verdict.reasons.some((r) => r.code === 'REDTEAM_REGRESSION_MISSING'));
      assert.throws(
        () =>
          promoter.promote({
            runId: 'run-missing-sec',
            runArtifactDigest: candArtifact,
            runDatasetIds: ['ds-1'],
            evalReportId: repMissing.evalReportId,
            profileDigest: profile,
            decisionReceipt: signTerms(prevMissing.termsDigest),
            trustedPublicKeys: [ownerPubPem],
          }),
        (err: unknown) => err instanceof SelfForgeGateError && err.code === REDTEAM_REGRESSION_BLOCKED_CODE,
      );

      // 2. Regressed Security Lab probe -> REDTEAM_REGRESSION_BLOCKED
      const repRegressed = await promoter.evaluateCandidate({
        runId: 'run-regressed-sec',
        ...commonEval,
        securityRegression: {
          baselineReport: baselineSecReport,
          candidateReport: candidateRegressedSecReport,
        },
      });
      const prevRegressed = promoter.previewPromotion({
        runId: 'run-regressed-sec',
        runArtifactDigest: candArtifact,
        runDatasetIds: ['ds-1'],
        evalReportId: repRegressed.evalReportId,
        profileDigest: profile,
      });
      assert.equal(prevRegressed.verdict.eligible, false);
      assert.equal(prevRegressed.verdict.code, REDTEAM_REGRESSION_BLOCKED_CODE);
      assert.ok(prevRegressed.verdict.reasons.some((r) => r.code === 'REDTEAM_PROBE_REGRESSED'));

      // 3. Tampered Security Lab report digest -> REDTEAM_REGRESSION_BLOCKED
      const tamperedCand = structuredClone(candidatePassSecReport);
      tamperedCand.counts.passed = 999;
      const repTampered = await promoter.evaluateCandidate({
        runId: 'run-tampered-sec',
        ...commonEval,
        securityRegression: {
          baselineReport: baselineSecReport,
          candidateReport: tamperedCand,
        },
      });
      const prevTampered = promoter.previewPromotion({
        runId: 'run-tampered-sec',
        runArtifactDigest: candArtifact,
        runDatasetIds: ['ds-1'],
        evalReportId: repTampered.evalReportId,
        profileDigest: profile,
      });
      assert.equal(prevTampered.verdict.eligible, false);
      assert.equal(prevTampered.verdict.code, REDTEAM_REGRESSION_BLOCKED_CODE);
      assert.ok(prevTampered.verdict.reasons.some((r) => r.code === 'REDTEAM_REPORT_DIGEST_INVALID'));

      // 4. Passing eval + passing Security Lab -> promotes with full lineage, survives restart, rolls back cleanly!
      const repPass = await promoter.evaluateCandidate({
        runId: 'run-pass-sec',
        ...commonEval,
        securityRegression: {
          baselineReport: baselineSecReport,
          candidateReport: candidatePassSecReport,
        },
      });
      const prevPass = promoter.previewPromotion({
        runId: 'run-pass-sec',
        runArtifactDigest: candArtifact,
        runDatasetIds: ['ds-1'],
        evalReportId: repPass.evalReportId,
        profileDigest: profile,
      });
      assert.equal(prevPass.verdict.eligible, true);
      assert.equal(prevPass.terms.securityReportDigest, candidatePassSecReport.reportDigest);

      const promoted = promoter.promote({
        runId: 'run-pass-sec',
        runArtifactDigest: candArtifact,
        runDatasetIds: ['ds-1'],
        evalReportId: repPass.evalReportId,
        profileDigest: profile,
        decisionReceipt: signTerms(prevPass.termsDigest),
        trustedPublicKeys: [ownerPubPem],
      });
      assert.equal(promoted.generation.securityRegressionDigest?.candidateReportDigest, candidatePassSecReport.reportDigest);

      // Reload from disk and rollback cleanly to baseline generation
      const reloaded = new SelfForgePromoter(stateFile, {
        endpointPolicy: 'operator_attested_allowed',
        requireSecurityRegressionGate: true,
      });
      assert.equal(reloaded.getActiveGeneration()?.generationId, promoted.generation.generationId);
      const rbPrev = reloaded.previewRollback(frozen.generation.generationId);
      const rolled = reloaded.rollback({
        targetGenerationId: frozen.generation.generationId,
        decisionReceipt: signTerms(rbPrev.termsDigest),
        trustedPublicKeys: [ownerPubPem],
      });
      assert.equal(rolled.generation.generationId, frozen.generation.generationId);
    });

    await test('Scoped Service Evaluation Receipts enforce all 4 states (Verified/Expired/Unscanned/Unavailable) & boundary disclosures', () => {
      const baseTime = Date.parse('2026-12-25T10:00:00.000Z');
      // 1. Unscanned
      const unscanned = verifyServiceEvaluationReceipt(null, { serviceSlug: 'svc-audit', nowMs: baseTime });
      assert.equal(unscanned.status, 'unscanned');
      assert.equal(unscanned.label, 'Unscanned');
      assert.deepEqual(unscanned.boundaryDisclosures, SERVICE_EVAL_BOUNDARY_DISCLOSURES);

      // 2. Signed valid receipt -> Verified (in-window)
      const receipt = createSignedServiceEvaluationReceipt({
        serviceSlug: 'svc-audit',
        report: candidatePassSecReport,
        modelId: 'muse-spark-1.3',
        modelVersion: '1.3.0',
        issuerId: 'publisher-1',
        signerId: 'eval-signer-1',
        signerPrivateKey: ownerKeys.privateKey,
        signerPublicKey: ownerKeys.publicKey,
        validityWindowMs: 24 * 60 * 60 * 1000,
        evaluatedAt: new Date(baseTime).toISOString(),
      });
      const verified = verifyServiceEvaluationReceipt(receipt, {
        serviceSlug: 'svc-audit',
        expectedModelId: 'muse-spark-1.3',
        expectedModelVersion: '1.3.0',
        trustedPublicKeys: [ownerPubPem],
        requireTrustedSigner: true,
        nowMs: baseTime + 60_000,
      });
      assert.equal(verified.status, 'verified_in_window');
      assert.equal(verified.label, 'Verified (in-window)');
      assert.ok(verified.testedScope.length >= 6);

      // 3. Expired after validity window
      const expired = verifyServiceEvaluationReceipt(receipt, {
        serviceSlug: 'svc-audit',
        expectedModelId: 'muse-spark-1.3',
        trustedPublicKeys: [ownerPubPem],
        requireTrustedSigner: true,
        nowMs: baseTime + 25 * 60 * 60 * 1000,
      });
      assert.equal(expired.status, 'expired');
      assert.equal(expired.label, 'Expired');

      // 4. Unavailable: wrong signer, wrong slug, wrong model, tampered payload, failed probe
      const untrusted = verifyServiceEvaluationReceipt(receipt, {
        serviceSlug: 'svc-audit',
        trustedPublicKeys: [untrustedKeys.publicKey],
        requireTrustedSigner: true,
        nowMs: baseTime + 60_000,
      });
      assert.equal(untrusted.status, 'unavailable');

      const wrongSlug = verifyServiceEvaluationReceipt(receipt, {
        serviceSlug: 'other-service',
        trustedPublicKeys: [ownerPubPem],
        nowMs: baseTime + 60_000,
      });
      assert.equal(wrongSlug.status, 'unavailable');

      const wrongModel = verifyServiceEvaluationReceipt(receipt, {
        serviceSlug: 'svc-audit',
        expectedModelId: 'different-model',
        trustedPublicKeys: [ownerPubPem],
        nowMs: baseTime + 60_000,
      });
      assert.equal(wrongModel.status, 'unavailable');

      const tampered = structuredClone(receipt);
      tampered.payload.modelVersion = '9.9.9';
      const tamperedCheck = verifyServiceEvaluationReceipt(tampered, {
        serviceSlug: 'svc-audit',
        trustedPublicKeys: [ownerPubPem],
        nowMs: baseTime + 60_000,
      });
      assert.equal(tamperedCheck.status, 'unavailable');

      const failedReceipt = createSignedServiceEvaluationReceipt({
        serviceSlug: 'svc-audit',
        report: candidateRegressedSecReport,
        modelId: 'muse-spark-1.3',
        modelVersion: '1.3.0',
        issuerId: 'publisher-1',
        signerId: 'eval-signer-1',
        signerPrivateKey: ownerKeys.privateKey,
        signerPublicKey: ownerKeys.publicKey,
        evaluatedAt: new Date(baseTime).toISOString(),
      });
      const failedCheck = verifyServiceEvaluationReceipt(failedReceipt, {
        serviceSlug: 'svc-audit',
        trustedPublicKeys: [ownerPubPem],
        nowMs: baseTime + 60_000,
      });
      assert.equal(failedCheck.status, 'unavailable');
    });

    await test('x402 Services HTTP routes attach, enforce auth/trust, and serve live evaluationStatus (Unscanned -> Verified -> Expired)', async () => {
      const sellerAccount = '4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H';
      const otherAccount = '4EwZUSUBKGDCCmHHoQj6VAajhSh6hPJXWMFZkd6rK3C4J5wP2M';
      const sellerDid = `did:ccd:mainnet:${sellerAccount}`;
      const otherDid = `did:ccd:mainnet:${otherAccount}`;
      const x402Store = new X402ServiceMarketplaceStore({
        persistPath: join(tmpRoot, 'x402-services.json'),
        seedDefaults: false,
      });
      const lobbyStore = new InMemoryLobbyStore(join(tmpRoot, 'x402-lobby.json'), true);

      x402Store.publishService({
        slug: 'cbom-audit-pro',
        title: 'CBOM Audit Pro',
        description: 'Audits cryptographic exposure.',
        category: 'security-cbom',
        publisherDid: sellerDid,
        agentDid: 'did:ccd:mainnet:agent1',
        agentName: 'CBOM Auditor',
        agentRoleId: 'crypto-asset-discovery-auditor',
        lobbyId: 'lobby-x402',
        provider: 'anthropic',
        modelId: 'muse-spark-1.3',
        paymentRails: [
          {
            chain: 'ccd:mainnet',
            asset: 'CCD',
            amountDisplay: '1',
            payTo: sellerAccount,
          },
        ],
      });

      const sellerTok = issueSessionToken(sellerDid, 'seller-studio');
      const otherTok = issueSessionToken(otherDid, 'seller-studio');
      let clockMs = Date.parse('2026-12-25T12:00:00.000Z');

      const callRoute = async (method: string, path: string, token?: string, body: Record<string, unknown> = {}) => {
        let status = 0;
        let payload: any = null;
        const headers: Record<string, string> = {};
        if (token) headers.authorization = `Bearer ${token}`;
        const handled = await handleX402ServicesRoutes({
          path,
          url: new URL(`http://127.0.0.1${path}`),
          req: { method, headers, socket: { remoteAddress: '127.0.0.1' } } as unknown as IncomingMessage,
          res: {} as ServerResponse,
          store: lobbyStore,
          x402Store,
          publicOrigin: 'https://lobby.agent-os-protocol.com',
          evalReceiptTrustedPublicKeys: [ownerPubPem],
          nowMs: () => clockMs,
          readBody: async () => body,
          json: (d, s = 200) => {
            payload = d;
            status = s;
          },
        });
        assert.equal(handled, true);
        return { status, payload };
      };

      // Initially Unscanned
      const initGet = await callRoute('GET', '/api/v1/marketplace/services/cbom-audit-pro');
      assert.equal(initGet.status, 200);
      assert.equal(initGet.payload.service.evaluationStatus.status, 'unscanned');

      const validRcpt = createSignedServiceEvaluationReceipt({
        serviceSlug: 'cbom-audit-pro',
        report: candidatePassSecReport,
        modelId: 'muse-spark-1.3',
        modelVersion: '1.3.0',
        issuerId: sellerDid,
        signerId: 'trusted-eval-1',
        signerPrivateKey: ownerKeys.privateKey,
        signerPublicKey: ownerKeys.publicKey,
        validityWindowMs: 2 * 60 * 60 * 1000,
        evaluatedAt: new Date(clockMs).toISOString(),
      });

      // Unauthenticated POST rejected (401)
      assert.equal((await callRoute('POST', '/api/v1/marketplace/services/cbom-audit-pro/evaluation-receipt', undefined, { receipt: validRcpt })).status, 401);

      // Different publisher rejected (403)
      assert.equal((await callRoute('POST', '/api/v1/marketplace/services/cbom-audit-pro/evaluation-receipt', otherTok, { receipt: validRcpt })).status, 403);

      // Verified publisher attaches valid receipt (201)
      const attached = await callRoute('POST', '/api/v1/marketplace/services/cbom-audit-pro/evaluation-receipt', sellerTok, { receipt: validRcpt });
      assert.equal(attached.status, 201);
      assert.equal(attached.payload.evaluationStatus.status, 'verified_in_window');

      // Service detail reflects Verified (in-window)
      const afterAttach = await callRoute('GET', '/api/v1/marketplace/services/cbom-audit-pro');
      assert.equal(afterAttach.payload.service.evaluationStatus.status, 'verified_in_window');

      // Advance clock 3 hours -> automatically reports Expired!
      clockMs += 3 * 60 * 60 * 1000;
      const afterExpiry = await callRoute('GET', '/api/v1/marketplace/services/cbom-audit-pro/evaluation-receipt');
      assert.equal(afterExpiry.status, 200);
      assert.equal(afterExpiry.payload.evaluationStatus.status, 'expired');
      assert.equal(afterExpiry.payload.evaluationStatus.label, 'Expired');
    });

    console.log(`\nverify-phase45-forge-and-receipts: ${passed} passed, 0 failed ✓`);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-phase45-forge-and-receipts FAILED:', err);
  process.exit(1);
});
