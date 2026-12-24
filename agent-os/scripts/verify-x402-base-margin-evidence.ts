// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Offline verification of Astra's captured 24 December 2026 Base Mainnet margin
 * observations for Fizzl's seven header rows in x402-foundation/x402#4774
 * (#issuecomment-8022568263).
 *
 * Strict scope boundary:
 *  - Zero network calls, zero wallet keys, zero live payments.
 *  - Verifies exact LF SHA-256 & byte integrity of the preserved JSON, all 8 Base
 *    Mainnet block timestamps, all 3 historical USDC authorizationState=false reads,
 *    and all 7 margin calculations (5 release comparisons via evaluateBranchMarginPolicy
 *    and 2 dedicated this_payment comparisons via evaluateThisPaymentMarginPolicy).
 *  - Preserves all five evidence qualifications: exact transfer selection among the
 *    two block-74504370 events, intended terms, and one-unit change remain unverified;
 *    zero protocol finality, durable provisional recheck, buyer receipt, signature,
 *    execution, cancellation, or additional live recovery case is established.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  evaluateBranchMarginPolicy,
  evaluateThisPaymentMarginPolicy,
  verifyVersionedRailPolicy,
  type VersionedRailPolicy,
} from './x402-recovery-v6-engine.js';

const EVIDENCE_DIR = new URL('../../spec/conformance/evidence/base-margin-2026-12-24/', import.meta.url);
const V6_PACK_URL = new URL('../../spec/conformance/x402-delivery-recovery-4774-v6.json', import.meta.url);

const readUtf8Lf = (url: URL): string => readFileSync(url, 'utf8').replace(/\r\n/g, '\n');
const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

interface BaseMarginManifest {
  schema: string;
  evidenceClassification: {
    executionMode: string;
    evidenceSource: string;
    classificationDetail: string;
    countsTowardIndependentRecoveryRuns: boolean;
    countedAsAgentOsResult: boolean;
    additionalLiveRecoveryCases: number;
  };
  preparedAtUtc: string;
  source: {
    referenceComment: string;
    v6EnginePin: string;
  };
  pinnedRailPolicy: {
    policyId: string;
    policyVersion: number;
    policyDigest: string;
    network: string;
    contract: string;
    thresholdSeconds: number;
    operator: '>' | '>=';
  };
  expectedCounts: {
    blockObservations: number;
    timestampAgreements: number;
    authorizationStateReads: number;
    authorizationStateFalseCount: number;
    reportedHeaderRows: number;
    marginComparisons: number;
    releaseComparisons: number;
    thisPaymentComparisons: number;
    referenceEventBlock: number;
    referenceEventBlockTimestamp: number;
    referenceEventBlockAuthorizationUsedCount: number;
    referenceEventBlockMatchingTransfers: number;
    expiryValidBefore: number;
    qualificationsCount: number;
  };
  claimSeparation: Record<string, boolean>;
  preservedQualifications: string[];
  remainingGapsNotedInSourceComment: string[];
  files: Record<string, { sha256: string; bytes: number }>;
}

interface BlockObservation {
  height: number;
  timestamp: number;
  reported: number;
  agrees: boolean;
  blockHash: string;
  authorizationState?: boolean;
  authorizationUsedCount?: number;
  withMatchingTransferInTransaction?: number;
}

interface ReportedHeaderField {
  branch: 'expired' | 'other_transfer' | 'this_payment';
  verdict: string;
  network: string;
  block: number;
  'block-time': number;
  'margin-seconds': number;
  'observed-seconds': number;
}

interface MarginComparisonRow {
  branch: 'expired' | 'other_transfer' | 'this_payment';
  height: number;
  anchor: number;
  age: number;
  reported: string;
  computed: string;
  method: string;
}

interface BaseMarginObservations {
  title: string;
  preparedAtUtc: string;
  classification: string;
  source: string;
  network: string;
  rpc: string;
  contract: string;
  contractSource: string;
  v6Engine: string;
  profile: string;
  comparison: {
    thresholdSeconds: number;
    operator: '>' | '>=';
    clock: string;
    mapping: Record<string, string>;
    policyInterpretation: string;
  };
  expiryInput: {
    address: string;
    nonce: string;
    validBefore: number;
    source: string;
  };
  referenceEventBlock: number;
  methods: string[];
  blockObservations: BlockObservation[];
  reportedHeaderFields: ReportedHeaderField[];
  comparisons: MarginComparisonRow[];
  qualifications: string[];
}

export function verifyBaseMarginEvidenceFixture(): {
  verifiedChecks: string[];
  negativeControlsPassed: string[];
  counts: {
    blockObservations: number;
    timestampAgreements: number;
    authorizationStateFalseReads: number;
    marginComparisons: number;
    releaseComparisons: number;
    thisPaymentComparisons: number;
    qualifications: number;
  };
  claimSeparation: Record<string, boolean>;
} {
  const verifiedChecks: string[] = [];
  const negativeControlsPassed: string[] = [];

  const manifest = JSON.parse(readUtf8Lf(new URL('manifest.json', EVIDENCE_DIR))) as BaseMarginManifest;
  assert.equal(manifest.schema, 'agent-os-x402-base-margin-observations/v1');
  assert.equal(manifest.evidenceClassification.executionMode, 'captured-public-evidence');
  assert.equal(manifest.evidenceClassification.countsTowardIndependentRecoveryRuns, false);
  assert.equal(manifest.evidenceClassification.countedAsAgentOsResult, false);
  assert.equal(manifest.evidenceClassification.additionalLiveRecoveryCases, 0);

  // 1. Verify exact LF byte length & SHA-256 checksum of preserved observations.json
  for (const [filename, expected] of Object.entries(manifest.files)) {
    const raw = Buffer.from(readUtf8Lf(new URL(filename, EVIDENCE_DIR)), 'utf8');
    assert.equal(raw.byteLength, expected.bytes, `${filename} byte length mismatch`);
    assert.equal(sha256Hex(raw), expected.sha256, `${filename} SHA-256 mismatch`);
  }
  verifiedChecks.push('manifest-sha256-and-byte-integrity');

  const obs = JSON.parse(readUtf8Lf(new URL('observations.json', EVIDENCE_DIR))) as BaseMarginObservations;
  const v6Pack = JSON.parse(readUtf8Lf(V6_PACK_URL)) as {
    policyAndFinalityScenarios: { policies: Record<string, VersionedRailPolicy> };
  };
  const policies = v6Pack.policyAndFinalityScenarios.policies;
  const demoEvmV1 = policies[obs.profile];
  assert.ok(demoEvmV1 && demoEvmV1.release, `Missing policy ${obs.profile}`);
  verifyVersionedRailPolicy(demoEvmV1);

  // Verify pinned metadata & policy alignment
  assert.equal(obs.preparedAtUtc, manifest.preparedAtUtc);
  assert.equal(obs.source, manifest.source.referenceComment);
  assert.equal(obs.v6Engine, manifest.source.v6EnginePin);
  assert.equal(obs.network, manifest.pinnedRailPolicy.network);
  assert.equal(obs.contract, manifest.pinnedRailPolicy.contract);
  assert.equal(obs.profile, manifest.pinnedRailPolicy.policyId);
  assert.equal(demoEvmV1.policyDigest, manifest.pinnedRailPolicy.policyDigest);
  assert.equal(obs.comparison.thresholdSeconds, manifest.pinnedRailPolicy.thresholdSeconds);
  assert.equal(obs.comparison.operator, manifest.pinnedRailPolicy.operator);
  assert.equal(demoEvmV1.release.margin, obs.comparison.thresholdSeconds);
  assert.equal(demoEvmV1.release.operator, obs.comparison.operator);
  assert.equal(obs.expiryInput.address, '0x2e4f4a4fcef47bdf5fe6587c171b251a126abe64');
  assert.equal(obs.expiryInput.nonce, '0xebd4465b96495175d62c713e5c68764402dd4b864c9c6bc985d41f81ce53b7c2');
  assert.equal(obs.expiryInput.validBefore, manifest.expectedCounts.expiryValidBefore);
  assert.equal(obs.referenceEventBlock, manifest.expectedCounts.referenceEventBlock);
  verifiedChecks.push('pinned-policy-digest-and-source-metadata');

  // 2. Verify all 8 block timestamps, unique heights, 32-byte block hashes, and reference event block counts
  assert.equal(obs.blockObservations.length, manifest.expectedCounts.blockObservations);
  const blockByHeight = new Map<number, BlockObservation>();
  let timestampAgreements = 0;
  const authStateBlocks: BlockObservation[] = [];

  for (const b of obs.blockObservations) {
    assert.ok(Number.isInteger(b.height) && b.height > 0, `Invalid block height ${b.height}`);
    assert.ok(!blockByHeight.has(b.height), `Duplicate block height ${b.height}`);
    assert.match(b.blockHash, /^0x[0-9a-f]{64}$/, `Invalid 32-byte blockHash at ${b.height}`);
    assert.ok(Number.isInteger(b.timestamp) && b.timestamp > 0);
    assert.equal(b.timestamp, b.reported, `Timestamp disagreement at block ${b.height}`);
    assert.equal(b.agrees, true, `Expected agrees=true at block ${b.height}`);
    timestampAgreements += 1;
    if (b.authorizationState !== undefined) {
      authStateBlocks.push(b);
    }
    blockByHeight.set(b.height, b);
  }
  assert.equal(timestampAgreements, manifest.expectedCounts.timestampAgreements);

  const refBlock = blockByHeight.get(obs.referenceEventBlock);
  if (!refBlock) {
    throw new Error(`Missing reference event block ${obs.referenceEventBlock}`);
  }
  const refBlockTimestamp: number = refBlock.timestamp;
  assert.equal(refBlockTimestamp, manifest.expectedCounts.referenceEventBlockTimestamp);
  assert.equal(refBlock.authorizationUsedCount, manifest.expectedCounts.referenceEventBlockAuthorizationUsedCount);
  assert.equal(
    refBlock.withMatchingTransferInTransaction,
    manifest.expectedCounts.referenceEventBlockMatchingTransfers,
  );
  verifiedChecks.push('all-8-base-block-timestamps-and-event-block-counts');

  // 3. Verify all 3 historical USDC authorizationState observations returned strict boolean false
  assert.equal(authStateBlocks.length, manifest.expectedCounts.authorizationStateReads);
  let authStateFalseCount = 0;
  for (const ab of authStateBlocks) {
    assert.strictEqual(ab.authorizationState, false, `Expected authorizationState === false at block ${ab.height}`);
    authStateFalseCount += 1;
  }
  assert.equal(authStateFalseCount, manifest.expectedCounts.authorizationStateFalseCount);
  assert.deepEqual(
    authStateBlocks.map((b) => b.height),
    [74504400, 74504405, 74504410],
    'Expected authorizationState reads on the exact 3 expiry heights',
  );
  verifiedChecks.push('all-3-authorizationState-false-observations');

  // 4. Verify all 7 reported header rows and all 7 margin calculations against the v6 evaluators
  assert.equal(obs.reportedHeaderFields.length, manifest.expectedCounts.reportedHeaderRows);
  assert.equal(obs.comparisons.length, manifest.expectedCounts.marginComparisons);

  let releaseComparisons = 0;
  let thisPaymentComparisons = 0;

  for (let i = 0; i < obs.comparisons.length; i += 1) {
    const cmp = obs.comparisons[i]!;
    const hdr = obs.reportedHeaderFields[i]!;
    const blk = blockByHeight.get(cmp.height);
    assert.ok(blk, `Missing block observation for comparison[${i}] height ${cmp.height}`);

    // Cross-check reportedHeaderFields <-> blockObservations <-> comparisons
    assert.equal(hdr.branch, cmp.branch);
    assert.equal(hdr.block, cmp.height);
    assert.equal(hdr['block-time'], blk.timestamp);
    assert.equal(hdr.network, obs.network);
    assert.equal(hdr['margin-seconds'], obs.comparison.thresholdSeconds);
    assert.equal(hdr['observed-seconds'], cmp.age);
    assert.equal(hdr.verdict, cmp.reported);
    assert.equal(cmp.reported, cmp.computed);

    const expectedAnchor: number =
      cmp.branch === 'expired' ? obs.expiryInput.validBefore : refBlockTimestamp;
    assert.equal(cmp.anchor, expectedAnchor, `Anchor mismatch at row ${i} (${cmp.branch})`);
    const recomputedAge = blk.timestamp - expectedAnchor;
    assert.equal(recomputedAge, cmp.age, `Age subtraction mismatch at row ${i} (${cmp.branch})`);

    if (cmp.branch === 'expired') {
      releaseComparisons += 1;
      assert.strictEqual(blk.authorizationState, false);
      const res = evaluateBranchMarginPolicy(
        {
          profile: obs.profile,
          branch: 'unused_expiry',
          observedBlock: blk.height,
          observedBlockHash: blk.blockHash,
          observedBlockTime: blk.timestamp,
          headerObservedSeconds: hdr['observed-seconds'],
          validBefore: obs.expiryInput.validBefore,
          authorizationState: blk.authorizationState,
          fullCoverage: true, // Stated branch assumption preserved in qualification #2
        },
        policies,
      );
      const mappedVerdict = res.verdict === 'eligible_under_policy' ? 'free' : res.verdict;
      assert.equal(res.recomputedSeconds, cmp.age);
      assert.equal(res.reportDisagreement, false);
      assert.equal(mappedVerdict, cmp.computed);
      assert.equal(res.deliverOriginal, false);
      assert.equal(res.provesProtocolFinality, false);
      assert.equal(res.policyReleaseEligible, cmp.age > 60);
    } else if (cmp.branch === 'other_transfer') {
      releaseComparisons += 1;
      assert.ok(obs.referenceEventBlock <= blk.height);
      const res = evaluateBranchMarginPolicy(
        {
          profile: obs.profile,
          branch: 'used_for_other_transfer',
          observedBlock: blk.height,
          observedBlockHash: blk.blockHash,
          observedBlockTime: blk.timestamp,
          headerObservedSeconds: hdr['observed-seconds'],
          eventBlock: obs.referenceEventBlock,
          eventBlockTime: refBlockTimestamp,
          authorizationState: true, // Stated branch assumption preserved in qualification #2
          matchesNetworkTokenAuthorizerNonce: true,
          transferMatchesOrder: false,
        },
        policies,
      );
      const mappedVerdict = res.verdict === 'eligible_under_policy' ? 'free' : res.verdict;
      assert.equal(res.recomputedSeconds, cmp.age);
      assert.equal(res.reportDisagreement, false);
      assert.equal(mappedVerdict, cmp.computed);
      assert.equal(res.deliverOriginal, false);
      assert.equal(res.provesProtocolFinality, false);
      assert.equal(res.policyReleaseEligible, cmp.age > 60);
    } else if (cmp.branch === 'this_payment') {
      thisPaymentComparisons += 1;
      assert.ok(obs.referenceEventBlock <= blk.height);
      const res = evaluateThisPaymentMarginPolicy(
        {
          profile: obs.profile,
          branch: 'this_payment',
          observedBlock: blk.height,
          observedBlockHash: blk.blockHash,
          observedBlockTime: blk.timestamp,
          eventBlock: obs.referenceEventBlock,
          eventBlockTime: refBlockTimestamp,
          headerObservedSeconds: hdr['observed-seconds'],
          comparisonMode: 'arithmetic_time_only',
        },
        policies,
      );
      assert.equal(res.recomputedSeconds, cmp.age);
      assert.equal(res.reportDisagreement, false);
      assert.equal(res.verdict, cmp.computed);
      assert.equal(res.marginSatisfied, cmp.age > 60);
      assert.equal(res.exactTransferSelectionVerified, false);
      assert.equal(res.policyReleaseEligible, false);
      assert.equal(res.provesProtocolFinality, false);
      assert.equal(res.establishesDurableRecheck, false);
      assert.equal(res.establishesBuyerReceipt, false);
    } else {
      assert.fail(`Unexpected branch ${String(cmp.branch)}`);
    }
  }
  assert.equal(releaseComparisons, manifest.expectedCounts.releaseComparisons);
  assert.equal(thisPaymentComparisons, manifest.expectedCounts.thisPaymentComparisons);
  verifiedChecks.push('all-7-margin-calculations-5-release-and-2-this-payment');

  // 5. Verify all 5 qualifications and strict claim separation are preserved verbatim
  assert.equal(obs.qualifications.length, manifest.expectedCounts.qualificationsCount);
  assert.deepEqual(obs.qualifications, manifest.preservedQualifications);
  assert.equal(manifest.claimSeparation.eightBaseBlockTimestampsVerified, true);
  assert.equal(manifest.claimSeparation.threeAuthorizationStateFalseReadsVerified, true);
  assert.equal(manifest.claimSeparation.sevenMarginCalculationsVerified, true);
  assert.equal(manifest.claimSeparation.fiveReleaseComparisonsEvaluatedUnderStatedAssumptions, true);
  assert.equal(manifest.claimSeparation.twoThisPaymentComparisonsVerifiedArithmetically, true);
  for (const falseFlag of [
    'exactTransferSelectionVerified',
    'intendedTermsAndOneUnitChangeVerified',
    'protocolFinalityEstablished',
    'durableProvisionalRecheckEstablished',
    'buyerRequestOrSignatureOrExecutionEstablished',
    'buyerReceiptOrBodyFidelityEstablished',
    'liveRecoveryOrCancellationEstablished',
    'vendorProfileIdImplied',
  ]) {
    assert.strictEqual(
      manifest.claimSeparation[falseFlag],
      false,
      `claimSeparation.${falseFlag} must remain false`,
    );
  }
  verifiedChecks.push('all-5-qualifications-and-strict-claim-separation');

  // 6. Negative Controls on the Captured Evidence (6 distinct controls)
  // NC-1: Tampered expiry authorizationState=true fails closed even at 61s (block 74504410)
  const exp61 = blockByHeight.get(74504410)!;
  const ncExpUsed = evaluateBranchMarginPolicy(
    {
      profile: obs.profile,
      branch: 'unused_expiry',
      observedBlock: exp61.height,
      observedBlockTime: exp61.timestamp,
      validBefore: obs.expiryInput.validBefore,
      authorizationState: true,
      fullCoverage: true,
    },
    policies,
  );
  assert.equal(ncExpUsed.verdict, 'unresolved');
  assert.equal(ncExpUsed.policyReleaseEligible, false);
  negativeControlsPassed.push('nc-expiry-authorizationState-true-rejected');

  // NC-2: Running the two captured this_payment rows in full_payment_match mode WITHOUT
  // verified transfer-match evidence fails closed to unresolved (exact transfer selection unverified)
  for (const h of [74504670, 74504677]) {
    const b = blockByHeight.get(h)!;
    const ncUnverified = evaluateThisPaymentMarginPolicy(
      {
        profile: obs.profile,
        branch: 'this_payment',
        observedBlock: b.height,
        observedBlockTime: b.timestamp,
        eventBlock: obs.referenceEventBlock,
        eventBlockTime: refBlock.timestamp,
        comparisonMode: 'full_payment_match',
      },
      policies,
    );
    assert.equal(ncUnverified.verdict, 'unresolved');
    assert.equal(ncUnverified.marginSatisfied, false);
    assert.equal(ncUnverified.exactTransferSelectionVerified, false);
  }
  negativeControlsPassed.push('nc-this-payment-full-match-without-transfer-evidence-unresolved');

  // NC-3: this_payment at 62s with transferMatchesOrder=false (one-unit mismatch!) fails closed
  const b62 = blockByHeight.get(74504677)!;
  const ncMismatch = evaluateThisPaymentMarginPolicy(
    {
      profile: obs.profile,
      branch: 'this_payment',
      observedBlock: b62.height,
      observedBlockTime: b62.timestamp,
      eventBlock: obs.referenceEventBlock,
      eventBlockTime: refBlock.timestamp,
      comparisonMode: 'full_payment_match',
      authorizationState: true,
      matchesNetworkTokenAuthorizerNonce: true,
      transferMatchesOrder: false,
    },
    policies,
  );
  assert.equal(ncMismatch.verdict, 'unresolved');
  assert.equal(ncMismatch.marginSatisfied, false);
  negativeControlsPassed.push('nc-this-payment-amount-mismatch-rejected');

  // NC-4: Header claiming 62s on the 60s block (74504670) reports disagreement and stays paid_provisional
  const b60 = blockByHeight.get(74504670)!;
  const ncHeaderDrift = evaluateThisPaymentMarginPolicy(
    {
      profile: obs.profile,
      branch: 'this_payment',
      observedBlock: b60.height,
      observedBlockTime: b60.timestamp,
      eventBlock: obs.referenceEventBlock,
      eventBlockTime: refBlock.timestamp,
      headerObservedSeconds: 62,
      comparisonMode: 'arithmetic_time_only',
    },
    policies,
  );
  assert.equal(ncHeaderDrift.recomputedSeconds, 60);
  assert.equal(ncHeaderDrift.reportDisagreement, true);
  assert.equal(ncHeaderDrift.verdict, 'paid_provisional');
  assert.equal(ncHeaderDrift.marginSatisfied, false);
  negativeControlsPassed.push('nc-this-payment-header-disagreement-stays-provisional');

  // NC-5: Wall-clock drift (+250s localTime) on the 60s block (74504670) stays paid_provisional
  const ncWallDrift = evaluateThisPaymentMarginPolicy(
    {
      profile: obs.profile,
      branch: 'this_payment',
      observedBlock: b60.height,
      observedBlockTime: b60.timestamp,
      eventBlock: obs.referenceEventBlock,
      eventBlockTime: refBlock.timestamp,
      localTime: b60.timestamp + 250,
      comparisonMode: 'arithmetic_time_only',
    },
    policies,
  );
  assert.equal(ncWallDrift.recomputedSeconds, 60);
  assert.equal(ncWallDrift.verdict, 'paid_provisional');
  assert.equal(ncWallDrift.marginSatisfied, false);
  negativeControlsPassed.push('nc-this-payment-wall-clock-drift-stays-provisional');

  // NC-6: Tampered eventBlock > observedBlock fails closed even on 62s timestamps
  const ncFutureEvent = evaluateThisPaymentMarginPolicy(
    {
      profile: obs.profile,
      branch: 'this_payment',
      observedBlock: b62.height,
      observedBlockTime: b62.timestamp,
      eventBlock: b62.height + 1,
      eventBlockTime: refBlock.timestamp,
      comparisonMode: 'arithmetic_time_only',
    },
    policies,
  );
  assert.equal(ncFutureEvent.verdict, 'unresolved');
  assert.equal(ncFutureEvent.marginSatisfied, false);
  negativeControlsPassed.push('nc-this-payment-event-after-observed-block-rejected');

  return {
    verifiedChecks,
    negativeControlsPassed,
    counts: {
      blockObservations: obs.blockObservations.length,
      timestampAgreements,
      authorizationStateFalseReads: authStateFalseCount,
      marginComparisons: obs.comparisons.length,
      releaseComparisons,
      thisPaymentComparisons,
      qualifications: obs.qualifications.length,
    },
    claimSeparation: manifest.claimSeparation,
  };
}

const isDirect = process.argv[1]?.replace(/\\/g, '/').endsWith('verify-x402-base-margin-evidence.ts');
if (isDirect) {
  const res = verifyBaseMarginEvidenceFixture();
  console.log(
    JSON.stringify({
      suite: 'verify-x402-base-margin-evidence',
      executionMode: 'captured-public-evidence',
      evidenceSource: 'independent-reproduction',
      countsTowardIndependentRecoveryRuns: false,
      additionalLiveRecoveryCases: 0,
      verifiedChecks: res.verifiedChecks.length,
      negativeControlsPassed: res.negativeControlsPassed.length,
      counts: res.counts,
      claimSeparation: res.claimSeparation,
    }),
  );
  console.log(
    `PASS Base Mainnet margin evidence offline verification: ${res.counts.blockObservations}/8 block timestamps, ${res.counts.authorizationStateFalseReads}/3 authorizationState=false reads, ${res.counts.marginComparisons}/7 margin calculations (${res.counts.releaseComparisons} release + ${res.counts.thisPaymentComparisons} this_payment), ${res.counts.qualifications}/5 qualifications preserved, and ${res.negativeControlsPassed.length} negative controls (exact transfer selection unverified; 0 additional live recovery, durable recheck, or buyer receipt).`,
  );
}
