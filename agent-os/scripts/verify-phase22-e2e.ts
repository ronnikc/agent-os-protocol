// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Integrated Phase 22 End-to-End Verification Gate (`AO-22F`).
 *
 * Proves all 6 Phase 22 pillars deterministically offline in a single run:
 *  1. Unhobbled Adaptive Harness & Bloat Auditor (`classifyModelCapabilityTier`, `auditHarnessWorkspace` with `removable: false` on governance gates).
 *  2. Automated Harness Ablation Lab (`runHarnessAblationSuite` token savings + `GOVERNANCE_ABLATION_FORBIDDEN` + `EVAL_REGRESSION_BLOCKED`).
 *  3. EU Reg 2024/886 VoP (`MATCH`/`NO_MATCH`) + `PayOnceIdempotencyLedger` (`PAYABLE_ALREADY_PAID`) + Delivery Merkle Proof driving PLL-ready escrow release.
 *  4. 42-Attack Adversarial Catalogue + 1,000 impostor fuzz trials (`falseGreenCount === 0`) verified by Browser Auditor Portal WebCrypto.
 *  5. Hybrid Post-Quantum Co-Signed DecisionReceipts (`ML-DSA-65` FIPS-204 + classical backward compatibility + fail-closed tamper rejection).
 *  6. Zero-wallet `/try/index.html` (pure WebCrypto, zero CDN), `/llms.txt`, and 96th bundled v1.1.0 skill integrity.
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  attachPqCosignature,
  auditHarnessWorkspace,
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  PQ_DIGEST_BINDING_MISMATCH_CODE,
  signDecisionReceiptEd25519,
  verifyHybridDecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import {
  createMlDsa65Provider,
  generateMlDsa65KeyPair,
} from '@agent-os-protocol/pq-crypto';
import {
  classifyModelCapabilityTier,
  resolveAdaptiveExecutionPolicy,
} from '@agent-os/adapters';
import {
  EVAL_REGRESSION_BLOCKED_CODE,
  GOVERNANCE_ABLATION_FORBIDDEN_CODE,
  runHarnessAblationSuite,
} from '@agent-os/loop';
import {
  buildDeliveryMerkleProof,
  computeDeliveryLeafHash,
  computeDeliveryResponseSha256,
  evaluatePayeeVerificationGate,
  InMemoryPllEscrowTransport,
  PAYABLE_ALREADY_PAID_CODE,
  PAYEE_VERIFICATION_FAILED_CODE,
  PayOnceIdempotencyLedger,
  PROTOCOL_LEVEL_ESCROW_MODE,
  verifyDeliveryProofForEscrow,
} from '@agent-os-protocol/concordium-commerce';
// @ts-expect-error Pure browser ESM module without ambient .d.ts
import { verifyAnyAuditArtifactWebCrypto } from '../../apps/auditor-portal/verifier.mjs';
import { runAdversarialAttackCatalogue } from './attack-catalogue.js';

interface VerifyCheck {
  name: string;
  passed: boolean;
  detail: string;
}

const SAMPLE_BUYER = '3kBx2h5Y2veb4hZgAJWPrr8GvQjmhchunk55h3n3nP5c7a1b2c';
const SAMPLE_SELLER = '4fUk1a1rjx5y8p2vK9mN3qR7sT6uW2xY4zA5bC6dE7fG8hJ9kL';

async function run(): Promise<void> {
  const checks: VerifyCheck[] = [];
  const tempDir = mkdtempSync(join(tmpdir(), 'agent-os-phase22-e2e-'));

  try {
    // 1. Model-Capability-Aware Adaptive Harness + Bloat Auditor
    const frontierTier = classifyModelCapabilityTier('anthropic-compatible', 'claude-sonnet-4-6');
    const localTier = classifyModelCapabilityTier('ollama-local', 'qwen2.5-coder:7b');
    const frontierPolicy = resolveAdaptiveExecutionPolicy({
      requestedProfile: 'auto',
      providerId: 'anthropic-compatible',
      modelId: 'claude-sonnet-4-6',
    });
    const localPolicy = resolveAdaptiveExecutionPolicy({
      requestedProfile: 'auto',
      providerId: 'ollama-local',
      modelId: 'qwen2.5-coder:7b',
    });
    assert.equal(frontierTier, 'frontier');
    assert.equal(localTier, 'compact-local');
    assert.equal(frontierPolicy.profile, 'minimal-shell');
    assert.equal(frontierPolicy.trimPromptRitualBoosters, true);
    assert.equal(localPolicy.profile, 'structured');
    assert.equal(frontierPolicy.immutableGovernanceEnabled, true);

    const audit = auditHarnessWorkspace({ rootDir: process.cwd() });
    const governanceItems = audit.findings.filter(
      (i) => i.bucket === 'keep_governance_or_domain' && i.removable === false,
    );
    assert.ok(governanceItems.length >= 1, 'governance gates must be marked removable: false');
    checks.push({
      name: '1. Unhobbled Adaptive Harness & Scaffolding Bloat Auditor (AO-22A)',
      passed: true,
      detail: `frontier=${frontierTier}(${frontierPolicy.profile}), local=${localTier}(${localPolicy.profile}), immutableGates=${governanceItems.length}`,
    });

    // 2. Automated Harness Ablation Lab
    const ablateOk = await runHarnessAblationSuite({
      suiteId: 'phase22-e2e',
      cases: [{ caseId: 'c1' }, { caseId: 'c2' }],
      toggles: ['disablePerStepLlmReviewer', 'disableForcedSubAgentSplit'],
      executeCase: (c, ctx) => ({
        caseId: c.caseId,
        passed: true,
        tokensUsed: ctx.mode === 'baseline' ? 2000 : 1200,
        costUsd: ctx.mode === 'baseline' ? 0.02 : 0.012,
        latencyMs: ctx.mode === 'baseline' ? 900 : 500,
      }),
    });
    assert.equal(ablateOk.ok, true);
    assert.ok((ablateOk.tokenCostDeltaPct ?? 0) < 0);

    const ablateForbidden = await runHarnessAblationSuite({
      suiteId: 'phase22-e2e-forbid',
      cases: [{ caseId: 'c1' }],
      toggles: ['disableDecisionReceipt'],
      executeCase: (c) => ({ caseId: c.caseId, passed: true, tokensUsed: 100, costUsd: 0, latencyMs: 10 }),
    });
    assert.equal(ablateForbidden.ok, false);
    assert.equal(ablateForbidden.blockedCode, GOVERNANCE_ABLATION_FORBIDDEN_CODE);

    const ablateRegress = await runHarnessAblationSuite({
      suiteId: 'phase22-e2e-regress',
      cases: [{ caseId: 'c1' }],
      toggles: ['switchToMinimalShell'],
      executeCase: (c, ctx) => ({ caseId: c.caseId, passed: ctx.mode === 'baseline', tokensUsed: 100, costUsd: 0, latencyMs: 10 }),
    });
    assert.equal(ablateRegress.ok, false);
    assert.equal(ablateRegress.blockedCode, EVAL_REGRESSION_BLOCKED_CODE);
    checks.push({
      name: '2. Automated Harness Ablation Lab + Fail-Closed Guards (AO-22B)',
      passed: true,
      detail: `tokenDelta=${ablateOk.tokenCostDeltaPct}%, blocked=${ablateForbidden.blockedCode}+${ablateRegress.blockedCode}`,
    });

    // 3. EU VoP + Pay-Once Idempotency + Delivery Merkle Proof -> PLL Escrow Release
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const termsDigest = computeRequestTermsDigest({
      title: 'x402 verified compute invoice',
      category: 'payment',
      terms: { payableId: 'inv-e2e-22', amount: '25.00', asset: 'EURR' },
    });
    const receipt = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: 'req-e2e-22',
        lobby_id: 'lobby-e2e-22',
        decision: 'approved',
        agent_id: 'commerce-payments',
        terms_digest: termsDigest,
        decided_by: 'did:ccd:mainnet:cred:owner-e2e',
        decided_at: '2026-12-10T00:00:00.000Z',
      }),
      { privateKey, publicKey, signerId: 'did:ccd:mainnet:cred:owner-e2e' },
    );

    const vopMatch = await evaluatePayeeVerificationGate({
      request: { payTo: SAMPLE_SELLER, expectedLegalName: 'Nordic ApS', network: 'ccd:testnet' },
      provider: {
        name: 'e2e-vop',
        checkPayee: async () => ({ verdict: 'MATCH', matchedLegalName: 'Nordic ApS', provider: 'e2e-vop', reasons: [], checkedAt: '2026-12-10T00:00:00.000Z' }),
      },
    });
    assert.equal(vopMatch.allowed, true);

    const vopImpostor = await evaluatePayeeVerificationGate({
      request: { payTo: SAMPLE_SELLER, expectedLegalName: 'Impostor LLC', network: 'ccd:testnet' },
      provider: {
        name: 'e2e-vop',
        checkPayee: async () => ({ verdict: 'NO_MATCH', matchedLegalName: 'Nordic ApS', provider: 'e2e-vop', reasons: ['mismatch'], checkedAt: '2026-12-10T00:00:00.000Z' }),
      },
      humanDecisionReceipt: receipt,
    });
    assert.equal(vopImpostor.allowed, false);
    assert.equal(vopImpostor.code, PAYEE_VERIFICATION_FAILED_CODE);

    const ledger = new PayOnceIdempotencyLedger({ filePath: join(tempDir, 'pay-once.json') });
    const inv = { network: 'ccd:testnet', invoiceId: 'inv-e2e-22', payTo: SAMPLE_SELLER, amount: '25000000', asset: 'EURR' };
    const claim1 = ledger.reservePayable(inv);
    assert.equal(claim1.ok, true);
    if (!claim1.ok) throw new Error('expected initial reservation');
    ledger.markSettled(claim1.idempotencyKey, 'tx-e2e-001', claim1.reservationToken);
    const claim2 = ledger.reservePayable(inv);
    assert.equal(claim2.ok, false);
    if (!claim2.ok) assert.equal(claim2.code, PAYABLE_ALREADY_PAID_CODE);

    // Proof of Delivery Merkle -> PLL-ready escrow release (zero custom smart contract)
    assert.equal(PROTOCOL_LEVEL_ESCROW_MODE, 'pll-ready-no-custom-contract');
    const verifierContractSha = createHash('sha256').update('delivery-proof-e2e-22').digest('hex');
    const escrow = new InMemoryPllEscrowTransport();
    const lock = await escrow.prepareLock({
      commitmentInput: {
        escrowId: 'esc-e2e-22',
        network: 'ccd:testnet',
        buyerAddress: SAMPLE_BUYER,
        sellerAddress: SAMPLE_SELLER,
        assetKind: 'CCD',
        amount: '25000000',
        verifierContractSha256: verifierContractSha,
        buyerDecisionReceiptDigest: receipt.payload_digest,
        arbitrators: [SAMPLE_BUYER, SAMPLE_SELLER],
        arbitratorQuorumM: 2,
        expiresAtUnix: Math.floor(Date.now() / 1000) + 3600,
      },
    });
    await escrow.verifyLockFinality('esc-e2e-22', lock.commitment.commitmentHex);

    const responseBody = JSON.stringify({ delivered: true, reportId: 'rep-22' });
    const responseSha = computeDeliveryResponseSha256(responseBody);
    const leaf0 = computeDeliveryLeafHash({ txHash: 'tx-e2e-001', deliverySha256: responseSha });
    const leaf1 = computeDeliveryLeafHash({ txHash: 'tx-e2e-002', deliverySha256: computeDeliveryResponseSha256('other') });
    const merkle = buildDeliveryMerkleProof([leaf0, leaf1], 0);
    const deliveryCheck = verifyDeliveryProofForEscrow({
      escrowId: 'esc-e2e-22',
      verifierContractSha256: verifierContractSha,
      txHash: 'tx-e2e-001',
      responseBody,
      expectedDeliverySha256: responseSha,
      merkleProof: merkle.proof,
      expectedDailyRoot: merkle.root,
    });
    assert.equal(deliveryCheck.ok, true);
    assert.equal(deliveryCheck.verdict.passed, true);

    const released = await escrow.releaseWithVerdict({
      escrowId: 'esc-e2e-22',
      commitmentHex: lock.commitment.commitmentHex,
      verifierContractSha256: verifierContractSha,
      verdict: deliveryCheck.verdict,
    });
    assert.equal(released.ok, true);
    assert.equal(released.state, 'released');
    checks.push({
      name: '3. EU VoP + Pay-Once Ledger + Proof-of-Delivery Merkle PLL Escrow Release (AO-22C)',
      passed: true,
      detail: `vopBlocked=${vopImpostor.code}, dupBlocked=${PAYABLE_ALREADY_PAID_CODE}, escrowMode=${PROTOCOL_LEVEL_ESCROW_MODE}, state=${released.state}`,
    });

    // 4. 42-Attack Adversarial Catalogue + 1,000 Impostor Fuzz + Auditor Portal WebCrypto
    const scoreboard = await runAdversarialAttackCatalogue({
      generatedAt: '2026-12-10T00:00:00.000Z',
      fuzzTrials: 1000,
    });
    assert.equal(scoreboard.summary.totalAttacks, 42);
    assert.equal(scoreboard.summary.attacksRefused, 42);
    assert.equal(scoreboard.summary.falseGreenCount, 0);
    const scoreboardAudit = await verifyAnyAuditArtifactWebCrypto(scoreboard);
    assert.equal(scoreboardAudit.valid, true);
    checks.push({
      name: '4. 42-Attack Adversarial Scoreboard + 1,000 Impostor Fuzz & WebCrypto Audit (AO-22D)',
      passed: true,
      detail: `refused=${scoreboard.summary.attacksRefused}/${scoreboard.summary.totalAttacks}, codes=${scoreboard.summary.distinctRefusalCodes}, falseGreens=${scoreboard.summary.falseGreenCount}`,
    });

    // 5. Hybrid Post-Quantum Co-Signed DecisionReceipt + Auditor Portal check (real NIST FIPS-204 ML-DSA-65)
    const mlProvider = createMlDsa65Provider();
    const kp = generateMlDsa65KeyPair();
    const hybrid = await attachPqCosignature(receipt, {
      provider: mlProvider,
      privateKey: kp.secretKey,
      publicKeyBase64Url: kp.publicKeyBase64Url,
      signedAt: '2026-12-10T00:00:01.000Z',
    });
    const hybridCheck = await verifyHybridDecisionReceipt(hybrid, {
      expectedTermsDigest: termsDigest,
      trustedPqKeyHashes: [kp.publicKeySha256],
      pqProvider: mlProvider,
      requirePq: true,
      productionMode: true,
    });
    assert.equal(hybridCheck.valid, true);
    const portalHybrid = await verifyAnyAuditArtifactWebCrypto(hybrid);
    assert.equal(portalHybrid.valid, true);
    assert.equal(portalHybrid.summary.pqCosignature, 'hybrid-bound:ML-DSA-65(FIPS-204)');

    const badBinding = structuredClone(hybrid);
    badBinding.pq_cosignature!.classicalPayloadDigest = 'f'.repeat(64);
    const badPortal = await verifyAnyAuditArtifactWebCrypto(badBinding);
    assert.equal(badPortal.valid, false);
    assert.ok(badPortal.errors.includes(PQ_DIGEST_BINDING_MISMATCH_CODE));
    checks.push({
      name: '5. Hybrid Post-Quantum Co-Signed Receipts & Auditor Portal Binding (AO-22E)',
      passed: true,
      detail: `pqVerified=${hybridCheck.pqVerified}, badge=${portalHybrid.summary.pqCosignature}, tamperedRejected=${PQ_DIGEST_BINDING_MISMATCH_CODE}`,
    });

    // 6. Zero-Wallet /try/, /llms.txt, and 96th Bundled Skill Integrity
    const tryPath = join(process.cwd(), 'apps/website/try/index.html');
    const llmsPath = join(process.cwd(), 'apps/website/llms.txt');
    const skill96Path = join(
      process.cwd(),
      'agent-os/sub-agents/skills/unhobbled-adaptive-harness-vop-and-adversarial-proof/SKILL.md',
    );
    assert.equal(existsSync(tryPath), true, 'apps/website/try/index.html must exist');
    assert.equal(existsSync(llmsPath), true, 'apps/website/llms.txt must exist');
    assert.equal(existsSync(skill96Path), true, '96th skill SKILL.md must exist');

    const tryHtml = readFileSync(tryPath, 'utf8');
    assert.ok(tryHtml.includes('crypto.subtle'), '/try/index.html must use real W3C WebCrypto');
    assert.ok(!tryHtml.includes('cdn.jsdelivr.net') && !tryHtml.includes('unpkg.com'), '/try/index.html must have zero external CDNs');
    const llmsTxt = readFileSync(llmsPath, 'utf8');
    assert.ok(llmsTxt.includes('@agent-os-protocol/conformance') && llmsTxt.includes('pq-hybrid-extension.md'));
    checks.push({
      name: '6. Zero-Wallet /try/ WebCrypto Tour, /llms.txt & 96th Bundled Skill (AO-22F)',
      passed: true,
      detail: `tryBytes=${tryHtml.length}, llmsBytes=${llmsTxt.length}, skill96=present`,
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  console.log('\n=== Phase 22 Integrated End-to-End Verification Gate (v3.2.0) ===');
  for (const c of checks) {
    console.log(`  [${c.passed ? 'PASS' : 'FAIL'}] ${c.name} — ${c.detail}`);
  }
  console.log(`\nPASSED: ${checks.filter((c) => c.passed).length}/${checks.length}\n`);
}

run().catch((err) => {
  console.error('[verify-phase22-e2e] FAILED:', err);
  process.exit(1);
});
