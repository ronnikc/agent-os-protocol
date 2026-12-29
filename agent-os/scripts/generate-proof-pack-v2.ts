// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 55 / Sprint 55.0.3 — Deterministic Proof Pack v2 Witness Generator.
 *
 * Generates strictly public, secret-free, offline-verifiable Proof Pack v2 witness artifacts
 * under `apps/website/proof-pack/`:
 *   - `v8-proof-pack-witness-key.pub.pem` (public SPKI PEM only — never writes private key)
 *   - `v8-software-delivery-record-v1.json` (Track A Software dogfooding Delivery Record v1.0)
 *   - `v8-supplier-comparison-delivery-record-v1.json` (Track B Three-Supplier Comparison Delivery Record v1.0)
 *   - `v8-supplier-redacted-delivery-record-v1.json` (Track B recipient-redacted Delivery Record omitting supplier-gamma)
 *   - `v8-supplier-comparison-template-v1.json` (Zero-wallet Public Job Template isolated from Services/Marketplace)
 *   - `v8-matched-trials-report-v1.json` (Hash-pinned 20-trial baseline vs v8.0.0 report)
 */

import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  applySupplierSourceUpdate,
  buildDeliveryRecord,
  buildSupplierComparisonPublicTemplate,
  evaluateThreeSupplierComparison,
  evaluateV8MatchedTrialsSuite,
  exportRedactedSupplierDeliveryRecord,
  exportSupplierDeliveryRecord,
  reviewSupplierComparison,
  signDeliveryRecordEnvelope,
  type ApprovedSupplierSourceInput,
  type DeliveryActorIdentity,
  type V8MatchedTrialsFixture,
} from '../../packages/protocol-core/src/index.js';

const ROOT = resolve(process.cwd());
const PROOF_DIR = join(ROOT, 'apps', 'website', 'proof-pack');
const WITNESS_ISO = '2026-12-29T09:00:00.000Z';

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function buildDeterministicDemoEd25519Keypair() {
  // Deterministic non-secret demonstration witness key for public Proof Pack v2 offline replay ONLY.
  // Never used for production signing; private key is never written to disk.
  const seed = createHash('sha256').update('agent-os-protocol/proof-pack-v2/public-demo-witness-seed/v8.0.0', 'utf8').digest();
  const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  const privateKey = createPrivateKey({ key: Buffer.concat([pkcs8Prefix, seed]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey);
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { privateKey, publicKeyPem };
}

function main(): void {
  const { privateKey, publicKeyPem } = buildDeterministicDemoEd25519Keypair();
  const signer = {
    signerId: 'example-proof-pack-v2-witness-ed25519',
    privateKeyPem: privateKey,
    publicKeyPem,
  };

  // 1. Track A — Software Dogfooding Delivery Record v1.0
  const baseSha = '76442abf06d1d5fa0fa04aed8588257f48112a2b';
  const headSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const testedTreeSha = sha256('proof-pack-v2:software-dogfood:quota-format.mjs:unavailable-fix:v8.0.0');
  const inputDigest = sha256(`base:${baseSha}:task:fix-quota-unavailable-label`);
  const testOutDigest = sha256('QUOTA_FORMAT_OK\n2/2 checks passed (aos_verified)\n');

  const softRecord = buildDeliveryRecord({
    delivery_record_id: 'deliv-v8-proof-pack-software-dogfood-01',
    created_at: WITNESS_ISO,
    agreement: {
      project_id: 'proj-aos-dogfood-v8',
      task_id: 'task-fix-quota-unavailable-label',
      operation_id: 'op-v8-proof-soft-01',
      assignment_revision: 2,
      input_digest: inputDigest,
      acceptance_checks: ['unit-quota-format-test', 'separate-reviewer-signoff'],
      allowed_scope: ['isolated_worktree_edit', 'aos_verified_test', 'draft_pr_only'],
      owner_id: 'owner-example',
      budget_ceiling_usd: 0,
      expires_at: null,
    },
    actors: {
      attempt_id: 'att-v8-soft-handoff-w2',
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
      decision_receipt_digests: [sha256(`receipt:v8-soft:${headSha}:${testedTreeSha}`)],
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
        attempt_id: 'att-v8-soft-handoff-w2',
        observed_at: WITNESS_ISO,
        verdict: 'passed',
        evidence_digest: testOutDigest,
      },
      {
        check_id: 'separate-reviewer-signoff',
        name: 'Independent Maker/Checker Diff Review',
        provenance: 'aos_verified',
        runner_id: 'aos-review-gate',
        attempt_id: 'att-v8-soft-handoff-w2',
        observed_at: WITNESS_ISO,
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

  const softEnvelope = signDeliveryRecordEnvelope(softRecord, signer, {
    reproductionSpec: {
      input_digest: inputDigest,
      artifact_digests: {
        tested_tree_sha256: testedTreeSha,
        reviewed_selection_digest: testedTreeSha,
        pr_head_sha: headSha,
      },
      reproducible_checks: ['unit-quota-format-test', 'separate-reviewer-signoff'],
      instructions: 'Run `npm run verify-phase55-noncode-and-dogfood` on a clean checkout to reproduce Track A offline.',
    },
  });

  // 2. Track B — Three-Supplier Non-Code Comparison (Full + Withheld-Source Redacted)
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
    display_name: 'Independent Procurement Reviewer',
  };

  const sources: ApprovedSupplierSourceInput[] = [
    {
      supplierId: 'supplier-alpha',
      supplierName: 'Nordic Components Sample Co.',
      documentFilename: 'sample-quote-alpha-r1.txt',
      documentRevision: 'rev-1',
      approved: true,
      approvedBy: 'owner-example',
      unitPriceUsd: 42.5,
      quantity: 100,
      shippingUsd: 180,
      leadTimeDays: 14,
      warrantyMonths: 24,
      rawDocumentText: 'Public sample quote Nordic Components rev-1: 100 units @ $42.50 + $180 shipping, 14 days, 24m warranty.',
    },
    {
      supplierId: 'supplier-beta',
      supplierName: 'Baltic Industrial Sample Ltd.',
      documentFilename: 'sample-quote-beta-r1.txt',
      documentRevision: 'rev-1',
      approved: true,
      approvedBy: 'owner-example',
      unitPriceUsd: 41.0,
      quantity: 100,
      shippingUsd: 260,
      leadTimeDays: 9,
      warrantyMonths: 18,
      rawDocumentText: 'Public sample quote Baltic Industrial rev-1: 100 units @ $41.00 + $260 shipping, 9 days, 18m warranty.',
    },
    {
      supplierId: 'supplier-gamma',
      supplierName: 'Alpine Precision Sample GmbH',
      documentFilename: 'sample-quote-gamma-r1.txt',
      documentRevision: 'rev-1',
      approved: true,
      approvedBy: 'owner-example',
      unitPriceUsd: 44.0,
      quantity: 100,
      shippingUsd: 95,
      leadTimeDays: 11,
      warrantyMonths: 36,
      rawDocumentText: 'Public sample quote Alpine Precision rev-1: 100 units @ $44.00 + $95 shipping, 11 days, 36m warranty.',
    },
  ];

  const rev1 = evaluateThreeSupplierComparison({
    comparisonId: 'supcmp-v8-proof-pack-01',
    projectId: 'proj-v8-supplier-comparison',
    taskId: 'task-v8-three-supplier-proof',
    operationId: 'op-v8-supplier-01',
    ownerId: 'owner-example',
    worker: workerDoc,
    sources,
    now: WITNESS_ISO,
  });
  const rev1Reviewed = reviewSupplierComparison(rev1, {
    reviewer: reviewerDoc,
    expectedRevision: rev1.revision,
    expectedDeliverableSha256: rev1.deliverableSha256,
    acknowledgedClaimIds: rev1.claims.map((c) => c.claimId),
    now: WITNESS_ISO,
  });
  // Exercise single-source update partial invalidation + targeted re-review before export
  const updated = applySupplierSourceUpdate(
    rev1Reviewed,
    {
      ...sources[1]!,
      documentFilename: 'sample-quote-beta-r2.txt',
      documentRevision: 'rev-2',
      unitPriceUsd: 47.0,
      leadTimeDays: 16,
      rawDocumentText: 'Public sample quote Baltic Industrial rev-2: 100 units @ $47.00 + $260 shipping, 16 days, 18m warranty.',
    },
    WITNESS_ISO,
  );
  const rev2Reviewed = reviewSupplierComparison(updated.state, {
    reviewer: reviewerDoc,
    expectedRevision: updated.state.revision,
    expectedDeliverableSha256: updated.state.deliverableSha256,
    acknowledgedClaimIds: updated.invalidatedClaimIds,
    now: WITNESS_ISO,
  });

  const supplierFull = exportSupplierDeliveryRecord(rev2Reviewed, {
    signer,
    observedAt: WITNESS_ISO,
    costUsd: 0,
  });
  const supplierRedacted = exportRedactedSupplierDeliveryRecord(supplierFull.envelope, {
    withheldSupplierId: 'supplier-gamma',
    reason: 'External NDA redaction demo: Supplier Gamma quote check withheld to prove explicit coverage omission.',
    recipientScope: 'external-procurement-auditor',
    exportedBy: 'owner-example',
    exportedAt: WITNESS_ISO,
    signer,
    trustedSourcePublicKeys: [publicKeyPem],
  });

  // 3. Public Job Template & Hash-Pinned 20-Trial Matched Report
  const template = buildSupplierComparisonPublicTemplate({ revision: '8.0.0' });
  const trialsFixture = JSON.parse(
    readFileSync(join(ROOT, 'spec', 'conformance', 'v8-matched-trials-20.json'), 'utf8'),
  ) as V8MatchedTrialsFixture;
  const trialsReport = evaluateV8MatchedTrialsSuite(trialsFixture);

  writeFileSync(join(PROOF_DIR, 'v8-proof-pack-witness-key.pub.pem'), publicKeyPem, 'utf8');
  writeFileSync(join(PROOF_DIR, 'v8-software-delivery-record-v1.json'), JSON.stringify(softEnvelope, null, 2) + '\n', 'utf8');
  writeFileSync(join(PROOF_DIR, 'v8-supplier-comparison-delivery-record-v1.json'), JSON.stringify(supplierFull.envelope, null, 2) + '\n', 'utf8');
  writeFileSync(join(PROOF_DIR, 'v8-supplier-redacted-delivery-record-v1.json'), JSON.stringify(supplierRedacted, null, 2) + '\n', 'utf8');
  writeFileSync(join(PROOF_DIR, 'v8-supplier-comparison-template-v1.json'), JSON.stringify(template, null, 2) + '\n', 'utf8');
  writeFileSync(join(PROOF_DIR, 'v8-matched-trials-report-v1.json'), JSON.stringify(trialsReport, null, 2) + '\n', 'utf8');
  console.log('Generated 6 Proof Pack v2 witness files in apps/website/proof-pack/.');
}

main();
