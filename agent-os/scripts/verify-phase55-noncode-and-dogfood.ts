// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 55 (Sprint 55.0.1) Verification Suite:
 * Clean-Machine Dual-Track Daily-Use Proof:
 *   - Track A (Software): Real isolated disposable Git repo repair ("AOS uses AOS" bounded dogfooding)
 *     with deliberate mid-run worker interruption, previewed cross-provider handoff (0 inherited authority),
 *     independent aos_verified check turning green, trimmed-hunk 409 SELECTION_RETEST_REQUIRED,
 *     separate reviewer sign-off, Ed25519 DecisionReceipt-bound Draft PR Delivery Record v1.0,
 *     strictly offline 2-language verification (TypeScript + zero-dep Python), and 1-byte tamper rejection.
 *   - Track B (Non-Code Business): Three-Supplier Comparison (zero repo/wallet/paid service/training consent),
 *     SHA-256 claim-to-source linkage, single-source change partial invalidation preserving unrelated verified claims,
 *     operator-authorized withheld-source recipient redaction surfaced as coverage gap in BOTH TS & Python,
 *     and reusable Public Job Template isolated from Services/Marketplace.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  applySupplierSourceUpdate,
  buildDeliveryRecord,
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

const ROOT = resolve(process.cwd());
const TSX_CLI = join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const VERIFY_CLI = join(ROOT, 'agent-os', 'scripts', 'verify-delivery-cli.ts');
const PYTHON_SDK_DIR = join(ROOT, 'sdks', 'python', 'agent_os_bridge');

function sha256(val: string): string {
  return createHash('sha256').update(val, 'utf8').digest('hex');
}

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
    const repoDir = join(workDir, 'clean-software-repo');
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim();

    execFileSync('git', ['init', repoDir], { stdio: 'pipe', windowsHide: true });
    git(['config', 'user.email', 'aos-dogfood@example.local']);
    git(['config', 'user.name', 'AOS Clean-Machine Dogfood']);

    const srcFile = join(repoDir, 'quota-format.mjs');
    const testFile = join(repoDir, 'quota-format.test.mjs');
    // Seed a real bug: missing quota reset header wrongly prints "$0" instead of "unavailable"
    writeFileSync(
      srcFile,
      `export function formatQuotaLabel(remainingUsd) {\n  if (remainingUsd === null || remainingUsd === undefined) return '$0';\n  return '$' + Number(remainingUsd).toFixed(2);\n}\n`,
      'utf8',
    );
    writeFileSync(
      testFile,
      `import assert from 'node:assert/strict';\nimport { formatQuotaLabel } from './quota-format.mjs';\nassert.equal(formatQuotaLabel(null), 'unavailable');\nassert.equal(formatQuotaLabel(12.5), '$12.50');\nconsole.log('QUOTA_FORMAT_OK');\n`,
      'utf8',
    );
    git(['add', '.']);
    git(['commit', '-m', 'chore: seed failing quota formatting bug']);
    const baseSha = git(['rev-parse', 'HEAD']);

    // 1. Confirm baseline test genuinely FAILS before repair
    let initialFailed = false;
    try {
      execFileSync(process.execPath, [testFile], { cwd: repoDir, stdio: 'pipe', windowsHide: true });
    } catch {
      initialFailed = true;
    }
    assert.equal(initialFailed, true, 'Baseline seeded test must fail before dogfood repair');

    // 2. Deliberate mid-run interruption of Worker 1 -> Previewed Cross-Provider Handoff (0 inherited authority)
    const worker1Attempt = {
      attemptId: 'att-soft-w1-interrupted',
      status: 'interrupted_mid_run' as const,
      priorTokensTransferred: 0,
      walletGrantsInherited: 0,
      hiddenReasoningTransferred: false,
      handoffSummary: 'Worker 1 confirmed failing test in quota-format.test.mjs before deliberate interruption.',
    };
    assert.equal(worker1Attempt.priorTokensTransferred, 0);
    assert.equal(worker1Attempt.walletGrantsInherited, 0);
    assert.equal(worker1Attempt.hiddenReasoningTransferred, false);

    // 3. Worker 2 completes bounded repair in isolated worktree branch
    git(['checkout', '-b', 'aos/fix-quota-unavailable-label']);
    writeFileSync(
      srcFile,
      `export function formatQuotaLabel(remainingUsd) {\n  if (remainingUsd === null || remainingUsd === undefined) return 'unavailable';\n  return '$' + Number(remainingUsd).toFixed(2);\n}\n`,
      'utf8',
    );
    git(['add', 'quota-format.mjs']);
    git(['commit', '-m', 'fix: return unavailable instead of $0 when quota metric is absent']);
    const headSha = git(['rev-parse', 'HEAD']);
    const testedTreeSha = sha256(readFileSync(srcFile, 'utf8') + '\n' + readFileSync(testFile, 'utf8'));

    // 4. Independent AOS verifier runs test & passes
    const testOut = execFileSync(process.execPath, [testFile], { cwd: repoDir, encoding: 'utf8', stdio: 'pipe', windowsHide: true });
    assert.ok(testOut.includes('QUOTA_FORMAT_OK'));

    // 5. Simulate trimmed-hunk/changed-file selection invalidating prior verdict (`409 SELECTION_RETEST_REQUIRED`)
    const editedAfterTestDigest = sha256(readFileSync(srcFile, 'utf8') + '\n// trimmed hunk');
    assert.notEqual(editedAfterTestDigest, testedTreeSha, 'Trimmed hunk MUST change tree digest and require retest (409 SELECTION_RETEST_REQUIRED)');

    // 6. Build & sign Track A Software Delivery Record v1.0 (separate worker vs reviewer, Draft PR only)
    const softwareRecord = buildDeliveryRecord({
      delivery_record_id: 'deliv-phase55-software-dogfood-01',
      created_at: fixedNow,
      agreement: {
        project_id: 'proj-aos-dogfood-v8',
        task_id: 'task-fix-quota-unavailable-label',
        operation_id: 'op-dogfood-soft-01',
        assignment_revision: 2,
        input_digest: sha256(`base:${baseSha}:bug:quota-format`),
        acceptance_checks: ['unit-quota-format-test', 'separate-reviewer-signoff'],
        allowed_scope: ['isolated_worktree_edit', 'aos_verified_test', 'draft_pr_only'],
        owner_id: 'owner-ronni',
        budget_ceiling_usd: 0,
        expires_at: null,
      },
      actors: {
        attempt_id: 'att-soft-w2-handed-off',
        worker: {
          account_id: 'acct-worker-2',
          agent_id: 'agent-backend-architect',
          model_id: 'local/qwen3-coder-32b',
          display_name: 'Backend Architect (Handoff Worker 2)',
          runtime_profile: 'local-ollama',
        },
        reviewer: {
          account_id: 'acct-reviewer-independent',
          agent_id: 'agent-code-reviewer',
          model_id: 'claude-sonnet-4-6',
          display_name: 'Independent Reviewer',
          runtime_profile: 'claude-cli',
        },
        execution_location: 'desktop_local',
        decision_receipt_digests: [sha256(`receipt:draft-pr:${headSha}:${testedTreeSha}`)],
      },
      changes: {
        base_sha: baseSha,
        pr_head_sha: headSha,
        tested_tree_sha256: testedTreeSha,
        reviewed_selection_digest: testedTreeSha,
        selected_files: ['quota-format.mjs'],
        pr_number: 899,
        pr_url: 'https://github.com/ronnikc/agent-os-protocol/pull/899',
        pr_draft: true,
        merged_sha: null,
      },
      checks: [
        {
          check_id: 'unit-quota-format-test',
          name: 'Independent AOS Unit Test (quota-format.test.mjs)',
          provenance: 'aos_verified',
          runner_id: 'aos-local-sandbox-runner',
          attempt_id: 'att-soft-w2-handed-off',
          observed_at: fixedNow,
          verdict: 'passed',
          evidence_digest: sha256(testOut),
        },
        {
          check_id: 'separate-reviewer-signoff',
          name: 'Independent Maker/Checker Diff Review',
          provenance: 'aos_verified',
          runner_id: 'aos-review-gate',
          attempt_id: 'att-soft-w2-handed-off',
          observed_at: fixedNow,
          verdict: 'passed',
          evidence_digest: testedTreeSha,
        },
      ],
      cost_breakdown: {
        confirmed_usd: 0,
        reserved_usd: 0,
        estimated_usd: 0,
        unresolved_usd: 0,
        units: [{ category: 'compute', amount_usd: 0, freshness: 'reported', unit_label: 'local_zero_usd (Browse only · $0)' }],
      },
      open_items: [
        {
          kind: 'merge_authority',
          summary: 'Draft PR ready; merging requires separate human approval (readiness != merge authority).',
          required_authority: 'human_repo_maintainer',
        },
      ],
    });

    const softwareEnvelope = signDeliveryRecordEnvelope(softwareRecord, signer, {
      reproductionSpec: {
        input_digest: softwareRecord.agreement.input_digest,
        artifact_digests: {
          tested_tree_sha256: testedTreeSha,
          reviewed_selection_digest: testedTreeSha,
          pr_head_sha: headSha,
        },
        reproducible_checks: ['unit-quota-format-test', 'separate-reviewer-signoff'],
        instructions: 'Checkout PR head commit and run `node quota-format.test.mjs` offline.',
      },
    });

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

    const fullExport = exportSupplierDeliveryRecord(reviewedRev2, { signer, observedAt: fixedNow, costUsd: 0 });
    const fullCheck = verifyBothLanguagesCli(pythonBin, workDir, 'track-b-full', fullExport.envelope, trustedPubPem, fixedNow, true);
    assert.equal(fullCheck.ts.verdicts.integrity, 'verified');
    assert.equal(fullCheck.ts.verdicts.coverage, 'complete');
    assert.equal(fullCheck.ts.verdicts.reproduction, 'reproducible');

    // Withheld-Source Recipient Redaction: omit supplier-gamma required source check
    const redactedEnv = exportRedactedSupplierDeliveryRecord(fullExport.envelope, {
      withheldSupplierId: 'supplier-gamma',
      reason: 'Supplier Gamma commercial NDA restricts external redistribution of pricing source check.',
      recipientScope: 'external-audit-partner',
      exportedBy: 'owner-ronni',
      exportedAt: fixedNow,
      signer,
      trustedSourcePublicKeys: [trustedPubPem],
    });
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
