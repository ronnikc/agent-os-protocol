// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 55 / Sprint 55.0.3 — Local Proof Pack v2 rehearsal with a one-use demonstration key.
 *
 * Generates strictly public, secret-free, offline-verifiable Proof Pack v2 witness artifacts
 * in a new private temporary directory:
 *   - `v8-proof-pack-witness-key.pub.pem` (public SPKI PEM only — never writes private key)
 *   - `v8-software-delivery-record-v1.json` (Track A Software dogfooding Delivery Record v1.0)
 *   - `v8-supplier-comparison-delivery-record-v1.json` (Track B Three-Supplier Comparison Delivery Record v1.0)
 *   - `v8-supplier-redacted-delivery-record-v1.json` (Track B recipient-redacted Delivery Record omitting supplier-gamma)
 *   - `v8-supplier-comparison-template-v1.json` (Zero-wallet Public Job Template isolated from Services/Marketplace)
 *   - `v8-matched-trials-report-v1.json` (Hash-pinned 20-trial baseline vs v8.0.0 report)
 */

import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { runPhase55SoftwareProof } from './phase55-software-proof.js';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  applySupplierSourceUpdate,
  buildSupplierComparisonPublicTemplate,
  evaluateThreeSupplierComparison,
  evaluateV8MatchedTrialsSuite,
  exportRedactedSupplierDeliveryRecord,
  exportSupplierDeliveryRecord,
  reviewSupplierComparison,
  type ApprovedSupplierSourceInput,
  type DeliveryActorIdentity,
  type V8MatchedTrialsFixture,
} from '../../packages/protocol-core/src/index.js';

const ROOT = resolve(process.cwd());
const WITNESS_ISO = '2026-12-29T09:00:00.000Z'; // Fixed fixture clock, not a production signing timestamp.

async function main() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const signer = { signerId: 'phase55-example-only', privateKeyPem: privateKey, publicKeyPem };
  const { envelope: softEnvelope } = await runPhase55SoftwareProof(signer, WITNESS_ISO);

  // 2. Track B — Three-Supplier Non-Code Comparison (Full + Withheld-Source Redacted)
  const workerDoc: DeliveryActorIdentity = {
    account_id: 'acct-analyst-worker',
    agent_id: 'agent-procurement-analyst',
    model_id: 'deterministic-local-comparator',
    display_name: 'Procurement Analyst',
    runtime_profile: 'local-fixture',
  };
  const reviewerDoc: DeliveryActorIdentity = {
    account_id: 'acct-procurement-reviewer',
    agent_id: 'agent-compliance-reviewer',
    model_id: 'scripted-review-fixture',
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
      rawDocumentText: 'Nordic Components Sample Co. Quote rev-1: 100 units @ $42.50 + $180 shipping, 14 days, 24m warranty.',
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
      rawDocumentText: 'Baltic Industrial Sample Ltd. Quote rev-1: 100 units @ $41.00 + $260 shipping, 9 days, 18m warranty.',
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
      rawDocumentText: 'Alpine Precision Sample GmbH Quote rev-1: 100 units @ $44.00 + $95 shipping, 11 days, 36m warranty.',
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
      rawDocumentText: 'Baltic Industrial Sample Ltd. Quote rev-2: 100 units @ $47.00 + $260 shipping, 16 days, 18m warranty.',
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

  const PROOF_DIR = mkdtempSync(join(tmpdir(), 'aos-phase55-samples-'));
  writeFileSync(join(PROOF_DIR, 'v8-proof-pack-witness-key.pub.pem'), publicKeyPem, 'utf8');
  writeFileSync(join(PROOF_DIR, 'v8-software-delivery-record-v1.json'), JSON.stringify(softEnvelope, null, 2) + '\n', 'utf8');
  writeFileSync(join(PROOF_DIR, 'v8-supplier-comparison-delivery-record-v1.json'), JSON.stringify(supplierFull.envelope, null, 2) + '\n', 'utf8');
  writeFileSync(join(PROOF_DIR, 'v8-supplier-redacted-delivery-record-v1.json'), JSON.stringify(supplierRedacted, null, 2) + '\n', 'utf8');
  writeFileSync(join(PROOF_DIR, 'v8-supplier-comparison-template-v1.json'), JSON.stringify(template, null, 2) + '\n', 'utf8');
  writeFileSync(join(PROOF_DIR, 'v8-matched-trials-report-v1.json'), JSON.stringify(trialsReport, null, 2) + '\n', 'utf8');
  console.log('Generated local examples in', PROOF_DIR);
}

main();
