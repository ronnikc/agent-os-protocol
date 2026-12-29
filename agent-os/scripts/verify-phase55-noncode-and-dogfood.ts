// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 55 (Sprint 55.0.1) Verification Suite:
 * Clean-Machine Dual-Track Daily-Use Proof:
 *   - Track A (Software): Real isolated disposable Git repo repair ("AOS uses AOS" bounded dogfooding)
 *     with deliberate mid-run worker interruption, previewed local runtime handoff (0 inherited authority),
 *     independent aos_verified check turning green, trimmed-hunk 409 SELECTION_RETEST_REQUIRED,
 *     separate reviewer sign-off, Ed25519 DecisionReceipt-bound draft intent and Delivery Record v1.0,
 *     strictly offline 2-language verification (TypeScript + zero-dep Python), and 1-byte tamper rejection.
 *   - Track B (Non-Code Business): Three-Supplier Comparison (zero repo/wallet/paid service/training consent),
 *     SHA-256 claim-to-source linkage, single-source change partial invalidation preserving unrelated verified claims,
 *     operator-authorized withheld-source recipient redaction surfaced as coverage gap in BOTH TS & Python,
 *     and reusable Public Job Template isolated from Services/Marketplace.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  applySupplierSourceUpdate,
  buildSupplierComparisonPublicTemplate,
  evaluateThreeSupplierComparison,
  exportRedactedSupplierDeliveryRecord,
  exportSupplierDeliveryRecord,
  reviewSupplierComparison,
  signDeliveryRecordEnvelope,
  SupplierComparisonError,
  verifyDeliveryRecordCrossOrg,
  type ApprovedSupplierSourceInput,
  type DeliveryActorIdentity,
  type SignedDeliveryRecordEnvelope,
} from '../../packages/protocol-core/src/index.js';

import { runPhase55SoftwareProof } from './phase55-software-proof.js';

const ROOT = resolve(process.cwd());
const TSX_CLI = join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const VERIFY_CLI = join(ROOT, 'agent-os', 'scripts', 'verify-delivery-cli.ts');
const PYTHON_SDK_DIR = join(ROOT, 'sdks', 'python', 'agent_os_bridge');

function findPythonBinary(): string {
  for (const bin of process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python']) {
    try {
      const out = execFileSync(bin, ['--version'], { encoding: 'utf8', stdio: 'pipe', windowsHide: true });
      if (/Python 3\./i.test(out)) return bin;
    } catch {
      // try next
    }
  }
  throw new Error('Python 3 binary not found for independent second-language verification.');
}

function verifyBothLanguagesCli(
  pythonBin: string,
  workDir: string,
  label: string,
  envelope: SignedDeliveryRecordEnvelope,
  trustedPubPem: string,
  nowIso: string,
  expectZeroExit: boolean,
): { ts: any; py: any } {
  const envFile = join(workDir, `${label}.envelope.json`);
  const keyFile = join(workDir, `${label}.pub.pem`);
  writeFileSync(envFile, JSON.stringify(envelope, null, 2), 'utf8');
  writeFileSync(keyFile, trustedPubPem, 'utf8');

  let tsOut = '';
  let tsCode = 0;
  try {
    tsOut = execFileSync(
      process.execPath,
      [TSX_CLI, VERIFY_CLI, envFile, '--trusted-key', keyFile, '--now', nowIso, '--json'],
      { cwd: ROOT, encoding: 'utf8', stdio: 'pipe', windowsHide: true },
    );
  } catch (err: any) {
    tsCode = Number(err.status ?? 1);
    tsOut = String(err.stdout ?? '');
  }

  let pyOut = '';
  let pyCode = 0;
  try {
    pyOut = execFileSync(
      pythonBin,
      ['-m', 'agent_os_bridge.delivery_record', envFile, '--trusted-key', keyFile, '--now', nowIso, '--json'],
      {
        cwd: PYTHON_SDK_DIR,
        encoding: 'utf8',
        stdio: 'pipe',
        windowsHide: true,
        env: { ...process.env, PYTHONPATH: PYTHON_SDK_DIR },
      },
    );
  } catch (err: any) {
    pyCode = Number(err.status ?? 1);
    pyOut = String(err.stdout ?? '');
  }

  if (expectZeroExit) {
    assert.equal(tsCode, 0, `TS CLI expected exit 0 for ${label}, got ${tsCode}: ${tsOut}`);
    assert.equal(pyCode, 0, `Python CLI expected exit 0 for ${label}, got ${pyCode}: ${pyOut}`);
  } else {
    assert.notEqual(tsCode, 0, `TS CLI expected non-zero exit for ${label}`);
    assert.notEqual(pyCode, 0, `Python CLI expected non-zero exit for ${label}`);
  }

  const ts = JSON.parse(tsOut);
  const py = JSON.parse(pyOut);
  assert.deepEqual(ts.verdicts, py.verdicts, `TS & Python verdicts must match identically for ${label}`);
  assert.equal(ts.executed_bundled_code, false);
  assert.equal(ts.made_network_calls, false);
  assert.equal(py.executed_bundled_code, false);
  assert.equal(py.made_network_calls, false);
  return { ts, py };
}

async function main(): Promise<void> {
  console.log('\n=== Phase 55 (Sprint 55.0.1) — Clean-Machine Software Dogfooding & Three-Supplier Non-Code Proof ===');

  const pythonBin = findPythonBinary();
  const workDir = mkdtempSync(join(tmpdir(), 'aos-phase55-s1-'));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const trustedPubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const signer = { signerId: 'aos-phase55-operator-ed25519', privateKeyPem, publicKeyPem: trustedPubPem };
  const fixedNow = new Date(Date.now() - 60_000).toISOString();

  try {
    // ────────────────────────────────────────────────────────────────────────
    // TRACK A — Clean-Machine Software Dogfooding ("AOS Uses AOS")
    // ────────────────────────────────────────────────────────────────────────
    const { record: softwareRecord, envelope: softwareEnvelope } = await runPhase55SoftwareProof(signer, fixedNow);
    assert.equal(softwareRecord.changes.pr_url, null);

    // Verify valid Software Delivery Record in BOTH TypeScript and zero-dep Python CLIs!
    const softValid = verifyBothLanguagesCli(pythonBin, workDir, 'track-a-valid', softwareEnvelope, trustedPubPem, fixedNow, true);
    assert.equal(softValid.ts.verdicts.integrity, 'verified');
    assert.equal(softValid.ts.verdicts.coverage, 'complete');
    assert.equal(softValid.ts.verdicts.reproduction, 'reproducible');

    // 7. 1-byte tamper rejection in BOTH TypeScript and zero-dep Python!
    const tamperedSoft = structuredClone(softwareEnvelope);
    tamperedSoft.record.changes.tested_tree_sha256 =
      (tamperedSoft.record.changes.tested_tree_sha256[0] === 'a' ? 'b' : 'a') +
      tamperedSoft.record.changes.tested_tree_sha256.slice(1);
    const softTampered = verifyBothLanguagesCli(pythonBin, workDir, 'track-a-tampered', tamperedSoft, trustedPubPem, fixedNow, false);
    assert.equal(softTampered.ts.verdicts.integrity, 'tampered');
    assert.equal(softTampered.py.verdicts.integrity, 'tampered');

    // 8. Unknown self-supplied signer fails closed as `untrusted`
    const rogueKeys = generateKeyPairSync('ed25519');
    const rogueEnvelope = signDeliveryRecordEnvelope(softwareRecord, {
      signerId: 'rogue-untrusted',
      privateKeyPem: rogueKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      publicKeyPem: rogueKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    });
    const rogueRes = verifyDeliveryRecordCrossOrg(rogueEnvelope, { trustedPublicKeys: [trustedPubPem], now: fixedNow });
    assert.equal(rogueRes.verdicts.integrity, 'untrusted');
    assert.equal(rogueRes.overall_acceptable, false);

    console.log('  PASS 1 [NATIVE-CANDIDATE] Track A Software dogfood repair: clean Git worktree, mid-run handoff, independent check, 2-lang TS+Python offline verify, 1-byte tamper & untrusted-signer rejection');

    // ────────────────────────────────────────────────────────────────────────
    // TRACK B — Non-Code Business Proof (Three-Supplier Comparison)
    // ────────────────────────────────────────────────────────────────────────
    const workerDoc: DeliveryActorIdentity = {
      account_id: 'acct-analyst-worker',
      agent_id: 'agent-procurement-analyst',
      model_id: 'local/llama-3.3-70b',
      display_name: 'Procurement Analyst',
      runtime_profile: 'local-ollama',
    };
    const reviewerDoc: DeliveryActorIdentity = {
      account_id: 'acct-procurement-reviewer',
      agent_id: 'agent-compliance-reviewer',
      model_id: 'claude-sonnet-4-6',
      display_name: 'Procurement Reviewer',
    };

    const supplierSources: ApprovedSupplierSourceInput[] = [
      {
        supplierId: 'supplier-alpha',
        supplierName: 'Nordic Components AB',
        documentFilename: 'quote-alpha-r1.txt',
        documentRevision: 'rev-1',
        approved: true,
        approvedBy: 'owner-ronni',
        unitPriceUsd: 42.5,
        quantity: 100,
        shippingUsd: 180,
        leadTimeDays: 14,
        warrantyMonths: 24,
        rawDocumentText: 'Nordic Components AB Quote rev-1: 100 units @ $42.50 + $180 freight = $4430.00, 14 days, 24m warranty.',
      },
      {
        supplierId: 'supplier-beta',
        supplierName: 'Baltic Industrial OÜ',
        documentFilename: 'quote-beta-r1.txt',
        documentRevision: 'rev-1',
        approved: true,
        approvedBy: 'owner-ronni',
        unitPriceUsd: 41.0,
        quantity: 100,
        shippingUsd: 260,
        leadTimeDays: 9,
        warrantyMonths: 18,
        rawDocumentText: 'Baltic Industrial OÜ Quote rev-1: 100 units @ $41.00 + $260 freight = $4360.00, 9 days, 18m warranty.',
      },
      {
        supplierId: 'supplier-gamma',
        supplierName: 'Alpine Precision GmbH',
        documentFilename: 'quote-gamma-r1.txt',
        documentRevision: 'rev-1',
        approved: true,
        approvedBy: 'owner-ronni',
        unitPriceUsd: 44.0,
        quantity: 100,
        shippingUsd: 95,
        leadTimeDays: 11,
        warrantyMonths: 36,
        rawDocumentText: 'Alpine Precision GmbH Quote rev-1: 100 units @ $44.00 + $95 freight = $4495.00, 11 days, 36m warranty.',
      },
    ];

    // Fail-closed checks: unapproved source, secret in source, mismatched claimed SHA-256
    assert.throws(
      () =>
        evaluateThreeSupplierComparison({
          projectId: 'proj-supplier-v8',
          taskId: 'task-compare-q4',
          ownerId: 'owner-ronni',
          worker: workerDoc,
          sources: [{ ...supplierSources[0]!, approved: false }, supplierSources[1]!, supplierSources[2]!],
          now: fixedNow,
        }),
      (err: any) => err instanceof SupplierComparisonError && err.code === 'UNAPPROVED_SOURCE_REFUSED' && err.httpStatus === 403,
    );
    assert.throws(
      () =>
        evaluateThreeSupplierComparison({
          projectId: 'proj-supplier-v8',
          taskId: 'task-compare-q4',
          ownerId: 'owner-ronni',
          worker: workerDoc,
          sources: [
            { ...supplierSources[0]!, rawDocumentText: 'Quote with leaked sk-ant-secretkey1234567890' },
            supplierSources[1]!,
            supplierSources[2]!,
          ],
          now: fixedNow,
        }),
      (err: any) => err instanceof SupplierComparisonError && err.code === 'SECRET_IN_SOURCE_DOCUMENT_BLOCKED',
    );
    assert.throws(
      () =>
        evaluateThreeSupplierComparison({
          projectId: 'proj-supplier-v8',
          taskId: 'task-compare-q4',
          ownerId: 'owner-ronni',
          worker: workerDoc,
          sources: [{ ...supplierSources[0]!, claimedSourceSha256: '0'.repeat(64) }, supplierSources[1]!, supplierSources[2]!],
          now: fixedNow,
        }),
      (err: any) => err instanceof SupplierComparisonError && err.code === 'SOURCE_DIGEST_MISMATCH',
    );

    const cmpRev1 = evaluateThreeSupplierComparison({
      projectId: 'proj-supplier-v8',
      taskId: 'task-compare-q4',
      ownerId: 'owner-ronni',
      worker: workerDoc,
      sources: supplierSources,
      now: fixedNow,
    });
    assert.equal(cmpRev1.requirements.repositoryRequired, false);
    assert.equal(cmpRev1.requirements.walletRequired, false);
    assert.equal(cmpRev1.requirements.paidServiceRequired, false);
    assert.equal(cmpRev1.requirements.trainingConsentRequired, false);
    assert.equal(cmpRev1.lowestLandedSupplierId, 'supplier-beta'); // $4360
    assert.equal(cmpRev1.fastestDeliverySupplierId, 'supplier-beta'); // 9d

    assert.ok(cmpRev1.claims.every(c => c.status === 'pending'));
    assert.throws(() => applySupplierSourceUpdate(cmpRev1, supplierSources[0]!), SupplierComparisonError);
    for (const change of [{ unitPriceUsd: 0.01 }, { quantity: 1 }, { documentFilename: '../private' },
      { rawDocumentText: 'Not a quote' }, { approvedBy: 'someone-else' }, { unitPriceUsd: 42.501 }]) {
      assert.throws(() => evaluateThreeSupplierComparison({
        projectId: 'proj-supplier-v8', taskId: 'task-compare-q4', ownerId: 'owner-ronni', worker: workerDoc,
        sources: [{ ...supplierSources[0]!, ...change }, ...supplierSources.slice(1)],
      }), SupplierComparisonError);
    }
    assert.throws(() => reviewSupplierComparison(cmpRev1, {
      reviewer: { ...reviewerDoc, account_id: workerDoc.account_id.toUpperCase() }, expectedRevision: 1,
      expectedDeliverableSha256: cmpRev1.deliverableSha256, acknowledgedClaimIds: cmpRev1.claims.map(c => c.claimId),
    }), { code: 'SELF_REVIEW_FORBIDDEN' });

    // Self-review must be blocked (403 SELF_REVIEW_FORBIDDEN)
    assert.throws(
      () =>
        reviewSupplierComparison(cmpRev1, {
          reviewer: workerDoc,
          expectedRevision: cmpRev1.revision,
          expectedDeliverableSha256: cmpRev1.deliverableSha256,
          acknowledgedClaimIds: cmpRev1.claims.map((c) => c.claimId),
          now: fixedNow,
        }),
      (err: any) => err instanceof SupplierComparisonError && err.code === 'SELF_REVIEW_FORBIDDEN' && err.httpStatus === 403,
    );

    const reviewedRev1 = reviewSupplierComparison(cmpRev1, {
      reviewer: reviewerDoc,
      expectedRevision: cmpRev1.revision,
      expectedDeliverableSha256: cmpRev1.deliverableSha256,
      acknowledgedClaimIds: cmpRev1.claims.map((c) => c.claimId),
      now: fixedNow,
    });

    // Partial Invalidation: update ONLY supplier-beta (price jumps from $41 to $47, lead time 9d -> 16d)
    const partial = applySupplierSourceUpdate(
      reviewedRev1,
      {
        ...supplierSources[1]!,
        documentFilename: 'quote-beta-r2.txt',
        documentRevision: 'rev-2',
        unitPriceUsd: 47.0,
        leadTimeDays: 16,
        rawDocumentText: 'Baltic Industrial OÜ Quote rev-2: 100 units @ $47.00 + $260 freight = $4960.00, 16 days, 18m warranty.',
      },
      fixedNow,
    );
    // Exact partial invalidation: supplier-alpha & supplier-gamma standalone claims MUST stay preserved_verified!
    assert.deepEqual(
      partial.preservedClaimIds.sort(),
      ['claim-supplier-alpha-terms', 'claim-supplier-gamma-terms'],
      'Unrelated supplier claims must remain preserved_verified when only supplier-beta changes',
    );
    assert.deepEqual(
      partial.invalidatedClaimIds.sort(),
      ['claim-fastest-delivery', 'claim-lowest-landed-cost', 'claim-supplier-beta-terms'],
      'Only conclusions linked to supplier-beta must require fresh re-review',
    );
    assert.equal(partial.state.lowestLandedSupplierId, 'supplier-alpha'); // now $4430 wins!
    assert.equal(partial.state.fastestDeliverySupplierId, 'supplier-gamma'); // now 11d wins!

    // Exporting Delivery Record BEFORE re-reviewing affected claims MUST fail closed (409 STALE_SOURCE_REVIEW_REQUIRED)
    assert.throws(
      () => exportSupplierDeliveryRecord(partial.state, { signer, observedAt: fixedNow }),
      (err: any) => err instanceof SupplierComparisonError && err.code === 'STALE_SOURCE_REVIEW_REQUIRED' && err.httpStatus === 409,
    );

    // Partial re-review acknowledging strictly the 3 affected claims succeeds cleanly!
    const reviewedRev2 = reviewSupplierComparison(partial.state, {
      reviewer: reviewerDoc,
      expectedRevision: partial.state.revision,
      expectedDeliverableSha256: partial.state.deliverableSha256,
      acknowledgedClaimIds: partial.invalidatedClaimIds,
      now: fixedNow,
    });

    assert.equal(reviewedRev2.deliverableSha256, partial.state.deliverableSha256);
    assert.throws(() => exportSupplierDeliveryRecord(reviewedRev1, { signer }), SupplierComparisonError);
    assert.throws(() => exportSupplierDeliveryRecord(structuredClone(reviewedRev2), { signer }), SupplierComparisonError);
    assert.throws(() => exportSupplierDeliveryRecord(reviewedRev2, { signer, costUsd: NaN }), SupplierComparisonError);
    assert.throws(() => buildSupplierComparisonPublicTemplate({ revision: 'customer-private' }), SupplierComparisonError);
    const fullExport = exportSupplierDeliveryRecord(reviewedRev2, { signer, observedAt: fixedNow, costUsd: 0 });
    const fullCheck = verifyBothLanguagesCli(pythonBin, workDir, 'track-b-full', fullExport.envelope, trustedPubPem, fixedNow, true);
    assert.equal(fullCheck.ts.verdicts.integrity, 'verified');
    assert.equal(fullCheck.ts.verdicts.coverage, 'complete');
    assert.equal(fullCheck.ts.verdicts.reproduction, 'reproducible');

    // Withheld-Source Recipient Redaction: omit supplier-gamma required source check
    assert.throws(() => exportRedactedSupplierDeliveryRecord(fullExport.envelope, {
      exportedBy: 'other-operator', recipientScope: 'audit', reason: 'Withheld',
      withheldSupplierId: 'supplier-gamma', signer,
    }), { code: 'UNAPPROVED_SOURCE_REFUSED' });
    const redactedEnv = exportRedactedSupplierDeliveryRecord(fullExport.envelope, {
      withheldSupplierId: 'supplier-gamma',
      reason: 'Supplier Gamma commercial NDA restricts external redistribution of pricing source check.',
      recipientScope: 'external-audit-partner',
      exportedBy: 'owner-ronni',
      exportedAt: fixedNow,
      signer,
      trustedSourcePublicKeys: [trustedPubPem],
    });
    for (const secret of [supplierSources[2]!.documentFilename, supplierSources[2]!.supplierName, reviewedRev2.sources[2]!.sourceSha256]) {
      assert.ok(!JSON.stringify(redactedEnv).includes(secret));
    }
    const update = (idx: number) => ({
      ...supplierSources[idx]!, documentRevision: 'rev-2',
      rawDocumentText: supplierSources[idx]!.rawDocumentText.replace('rev-1', 'rev-2'),
    });
    const first = applySupplierSourceUpdate(reviewedRev2, update(0));
    const second = applySupplierSourceUpdate(first.state, update(2));
    assert.equal(second.invalidatedClaimIds.length, 4);
    assert.ok(first.invalidatedClaimIds.every(id => second.invalidatedClaimIds.includes(id)));
    assert.throws(() => reviewSupplierComparison(second.state, {
      reviewer: reviewerDoc, expectedRevision: second.state.revision, expectedDeliverableSha256: second.state.deliverableSha256,
      acknowledgedClaimIds: first.invalidatedClaimIds,
    }), { code: 'INCOMPLETE_PARTIAL_REVIEW' });
    const redactedCheck = verifyBothLanguagesCli(pythonBin, workDir, 'track-b-redacted', redactedEnv, trustedPubPem, fixedNow, false);
    assert.equal(redactedCheck.ts.verdicts.integrity, 'verified', 'Redacted envelope signature itself must still verify');
    assert.equal(redactedCheck.ts.verdicts.coverage, 'incomplete_omissions', 'Withheld required supplier source must surface explicit coverage gap');
    assert.equal(redactedCheck.py.verdicts.coverage, 'incomplete_omissions');
    assert.ok(redactedCheck.ts.reason_codes.includes('DELIVERY_EVIDENCE_WITHHELD'));
    assert.ok(redactedCheck.py.reason_codes.includes('DELIVERY_EVIDENCE_WITHHELD'));

    // Reusable Public Job Template export (isolated from private work & commercial Services/Marketplace)
    const template = buildSupplierComparisonPublicTemplate({
      revision: '8.0.0',
      privateCanaryTokens: ['Nordic Components AB', 'Baltic Industrial OÜ', 'Alpine Precision GmbH'],
    });
    assert.equal(template.boundaries.requiresRepo, false);
    assert.equal(template.boundaries.requiresWallet, false);
    assert.equal(template.boundaries.privateWorkKeptPrivate, true);
    assert.equal(template.boundaries.commercialOrderingIsolatedToServicesAndMarketplace, true);
    assert.equal(template.expectedCostRange.localZeroUsdSupported, true);
    assert.equal(template.publicSampleInputs.length, 3);
    assert.ok(template.publicSampleInputs.every(src => src.approved === false));
    const rehearsal = evaluateThreeSupplierComparison({
      projectId: 'template', taskId: 'test', worker: workerDoc, ownerId: 'tester',
      sources: template.publicSampleInputs.map(src => ({ ...src, approved: true, approvedBy: 'tester' })),
    });
    assert.equal(rehearsal.lowestLandedSupplierId, 'supplier-beta');
    assert.equal(rehearsal.claims.length, 5);
    assert.match(template.templateSha256, /^[0-9a-f]{64}$/);

    console.log('  PASS 2 [NATIVE-CANDIDATE] Track B Three-Supplier Comparison: zero-repo/wallet, partial invalidation, redacted coverage gap in TS+Python & isolated Public Job Template');
    console.log('\nPhase 55 (Sprint 55.0.1) — ALL 2/2 DUAL-TRACK PROOF CHECKS PASSED.\n');
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

main().catch((err) => {
  console.error('[verify-phase55-noncode-and-dogfood] FAILED:', err);
  process.exit(1);
});
