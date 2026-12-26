// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Offline verification of the independently verified Base Mainnet provisional-to-confirmed
 * recheck pair from Fizzl's #8036086766 (x402-foundation/x402#4774).
 *
 * Strict scope boundary:
 *  - Zero network calls, zero wallet keys, zero live payments.
 *  - Verifies exact LF SHA-256 & byte integrity of observations.json, all 3 Base Mainnet
 *    block timestamps (74634052, 74634061, 74634392), two-node RPC consensus, tx receipt
 *    0x53f0b897...03 (status 0x1, block 74634052, txIndex 5), single USDC AuthorizationUsed
 *    + matching Transfer (20000 micro-USDC), authorizationState transition (false at 74634051
 *    -> true at 74634052/74634061/74634392), elapsed times (1s/68s), strict >60s margin
 *    (margin-rule=more_than), and decision deadline (decide-by=1798120846).
 *  - Preserves all 5 qualifications: public third-party payment with silent facilitator,
 *    no Fizzl-controlled buyer request, no buyer receipt, zero additional live recovery cases,
 *    and settlement_vanished remains test_only (liveCount=0).
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  evaluateProvisionalRecheckLifecycle,
  evaluateThisPaymentMarginPolicy,
  verifyVersionedRailPolicy,
  type VersionedRailPolicy,
} from './x402-recovery-v6-engine.js';

const EVIDENCE_DIR = new URL('../../spec/conformance/evidence/base-recheck-2026-12-24/', import.meta.url);
const V6_PACK_URL = new URL('../../spec/conformance/x402-delivery-recovery-4774-v6.json', import.meta.url);

const readUtf8Lf = (url: URL): string => readFileSync(url, 'utf8').replace(/\r\n/g, '\n');
const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

interface BaseRecheckManifest {
  schema: string;
  evidenceClassification: {
    executionMode: string;
    evidenceSource: string;
    countsTowardIndependentRecoveryRuns: boolean;
    countedAsAgentOsResult: boolean;
    additionalLiveRecoveryCases: number;
  };
  preparedAtUtc: string;
  source: {
    referenceComment: string;
    rpcsVerified: string[];
  };
  pinnedRailPolicy: {
    policyId: string;
    policyVersion: number;
    policyDigest: string;
    network: string;
    chainId: number;
    contract: string;
    marginRule: 'more_than' | 'at_least';
    operator: '>' | '>=';
    thresholdSeconds: number;
    decideByOffsetAfterMarginSeconds: number;
  };
  expectedValues: {
    transactionHash: string;
    transactionStatus: string;
    transactionIndex: number;
    eventBlock: number;
    eventBlockTimestamp: number;
    initialReadBlock: number;
    initialReadTimestamp: number;
    initialElapsedSeconds: number;
    recheckBlock: number;
    recheckTimestamp: number;
    recheckElapsedSeconds: number;
    marginEndsAtSec: number;
    decisionDeadlineSec: number;
    usdcAuthorizationUsedCount: number;
    usdcTransferCount: number;
    transferValueMicroUsdc: string;
    rpcNodesAgreed: number;
    qualificationsCount: number;
  };
  claimSeparation: Record<string, boolean>;
  preservedQualifications: string[];
  files: Record<string, { sha256: string; bytes: number }>;
}

interface BaseRecheckObservations {
  title: string;
  preparedAtUtc: string;
  classification: string;
  source: string;
  network: string;
  chainId: number;
  rpcsVerified: string[];
  rpcConsensus: boolean;
  contract: string;
  profile: string;
  rule: {
    marginRule: 'more_than' | 'at_least';
    operator: '>' | '>=';
    marginSeconds: number;
    decideByOffsetAfterMarginSeconds: number;
  };
  transactionReceipt: {
    transactionHash: string;
    status: string;
    blockNumber: number;
    blockHash: string;
    transactionIndex: number;
    totalLogCount: number;
    usdcLogCount: number;
    usdcAuthorizationUsedCount: number;
    usdcAuthorizationUsedLogIndex: number;
    usdcTransferCount: number;
    usdcTransferLogIndex: number;
    transferFromMatchesAuthorizer: boolean;
    transferValueMicroUsdc: string;
    unrelatedBuyerDetailsIncluded: boolean;
  };
  blockObservations: Array<{
    role: string;
    height: number;
    timestamp: number;
    reported: number;
    agrees: boolean;
    blockHash: string;
    parentHash: string;
    authorizationStateAtBlock: boolean;
    authorizationStateAtPriorBlock74634051?: boolean;
    rpcConsensusCount: number;
  }>;
  finalizedHeightCorroboration: {
    mainnetBaseOrgFinalizedHeight: number;
    publicNodeFinalizedHeight: number;
    allThreeBlocksFinalizedAtRead: boolean;
  };
  reportedHeaders: {
    initialCheck: {
      branch: string;
      verdict: string;
      network: string;
      block: number;
      'block-time': number;
      'event-block': number;
      'event-block-time': number;
      'margin-rule': string;
      'margin-seconds': number;
      'observed-seconds': number;
    };
    initialRecheck: {
      verdict: string;
      'decide-by': number;
    };
    confirmedRecheck: {
      verdict: string;
      branch: string;
      network: string;
      block: number;
      'block-time': number;
      'event-block': number;
      'event-block-time': number;
      'margin-rule': string;
      'margin-seconds': number;
      'observed-seconds': number;
      transaction: string;
      'decide-by': number;
    };
  };
  verifiedCalculations: {
    initialElapsedSeconds: number;
    initialMarginSatisfied: boolean;
    initialComputedVerdict: string;
    recheckElapsedSeconds: number;
    recheckMarginSatisfied: boolean;
    recheckComputedVerdict: string;
    marginEndsAtSec: number;
    decisionDeadlineSec: number;
    recheckWithinDeadline: boolean;
    blockOrderValid: boolean;
  };
  qualifications: string[];
}

export function verifyBaseRecheckEvidenceFixture(): {
  verifiedChecks: string[];
  negativeControlsPassed: string[];
  counts: {
    blocksVerified: number;
    rpcNodesAgreed: number;
    initialElapsedSeconds: number;
    recheckElapsedSeconds: number;
    decisionDeadlineSec: number;
    qualifications: number;
  };
  claimSeparation: Record<string, boolean>;
} {
  const verifiedChecks: string[] = [];
  const negativeControlsPassed: string[] = [];

  const manifest = JSON.parse(readUtf8Lf(new URL('manifest.json', EVIDENCE_DIR))) as BaseRecheckManifest;
  assert.equal(manifest.schema, 'agent-os-x402-base-recheck-observations/v1');
  assert.equal(manifest.evidenceClassification.executionMode, 'captured-public-evidence');
  assert.equal(manifest.evidenceClassification.countsTowardIndependentRecoveryRuns, false);
  assert.equal(manifest.evidenceClassification.countedAsAgentOsResult, false);
  assert.equal(manifest.evidenceClassification.additionalLiveRecoveryCases, 0);

  // 1. Verify exact LF byte length & SHA-256 of observations.json
  for (const [filename, expected] of Object.entries(manifest.files)) {
    const raw = Buffer.from(readUtf8Lf(new URL(filename, EVIDENCE_DIR)), 'utf8');
    assert.equal(raw.byteLength, expected.bytes, `${filename} byte length mismatch`);
    assert.equal(sha256Hex(raw), expected.sha256, `${filename} SHA-256 mismatch`);
  }
  verifiedChecks.push('manifest-sha256-and-byte-integrity');

  const obs = JSON.parse(readUtf8Lf(new URL('observations.json', EVIDENCE_DIR))) as BaseRecheckObservations;
  const v6Pack = JSON.parse(readUtf8Lf(V6_PACK_URL)) as {
    policyAndFinalityScenarios: { policies: Record<string, VersionedRailPolicy> };
  };
  const policies = v6Pack.policyAndFinalityScenarios.policies;
  const demoEvmV1 = policies[obs.profile];
  assert.ok(demoEvmV1 && demoEvmV1.release, `Missing policy ${obs.profile}`);
  verifyVersionedRailPolicy(demoEvmV1);

  const exp = manifest.expectedValues;
  assert.equal(obs.preparedAtUtc, manifest.preparedAtUtc);
  assert.equal(obs.source, manifest.source.referenceComment);
  assert.equal(obs.network, manifest.pinnedRailPolicy.network);
  assert.equal(obs.chainId, manifest.pinnedRailPolicy.chainId);
  assert.equal(obs.contract, manifest.pinnedRailPolicy.contract);
  assert.equal(obs.rpcConsensus, true);
  assert.equal(obs.rpcsVerified.length, exp.rpcNodesAgreed);
  assert.equal(demoEvmV1.policyDigest, manifest.pinnedRailPolicy.policyDigest);
  assert.equal(obs.rule.marginRule, manifest.pinnedRailPolicy.marginRule);
  assert.equal(obs.rule.operator, manifest.pinnedRailPolicy.operator);
  assert.equal(obs.rule.marginSeconds, manifest.pinnedRailPolicy.thresholdSeconds);
  assert.equal(obs.rule.decideByOffsetAfterMarginSeconds, manifest.pinnedRailPolicy.decideByOffsetAfterMarginSeconds);
  verifiedChecks.push('pinned-policy-digest-and-two-node-rpc-metadata');

  // 2. Verify all 3 Base Mainnet block timestamps, hashes, consensus counts, and authorizationState transition
  assert.equal(obs.blockObservations.length, 3);
  const byHeight = new Map<number, BaseRecheckObservations['blockObservations'][number]>();
  for (const b of obs.blockObservations) {
    assert.ok(Number.isInteger(b.height) && b.height > 0);
    assert.ok(!byHeight.has(b.height), `Duplicate block ${b.height}`);
    assert.match(b.blockHash, /^0x[0-9a-f]{64}$/);
    assert.match(b.parentHash, /^0x[0-9a-f]{64}$/);
    assert.equal(b.timestamp, b.reported);
    assert.equal(b.agrees, true);
    assert.equal(b.rpcConsensusCount, exp.rpcNodesAgreed);
    assert.strictEqual(b.authorizationStateAtBlock, true);
    byHeight.set(b.height, b);
  }
  const evBlk = byHeight.get(exp.eventBlock);
  const initBlk = byHeight.get(exp.initialReadBlock);
  const recBlk = byHeight.get(exp.recheckBlock);
  if (!evBlk || !initBlk || !recBlk) {
    throw new Error('Missing one of the three expected Base Mainnet blocks');
  }
  assert.equal(evBlk.timestamp, exp.eventBlockTimestamp);
  assert.strictEqual(evBlk.authorizationStateAtPriorBlock74634051, false);
  assert.equal(initBlk.timestamp, exp.initialReadTimestamp);
  assert.equal(recBlk.timestamp, exp.recheckTimestamp);
  assert.ok(evBlk.height <= initBlk.height && initBlk.height <= recBlk.height);
  assert.ok(recBlk.height <= obs.finalizedHeightCorroboration.mainnetBaseOrgFinalizedHeight);
  assert.ok(recBlk.height <= obs.finalizedHeightCorroboration.publicNodeFinalizedHeight);
  assert.strictEqual(obs.finalizedHeightCorroboration.allThreeBlocksFinalizedAtRead, true);
  verifiedChecks.push('all-3-base-block-timestamps-and-authorizationState-transition');

  // 3. Verify transaction receipt and unambiguous single USDC AuthorizationUsed + matching Transfer pair
  const rcpt = obs.transactionReceipt;
  assert.equal(rcpt.transactionHash, exp.transactionHash);
  assert.match(rcpt.transactionHash, /^0x[0-9a-f]{64}$/);
  assert.equal(rcpt.status, exp.transactionStatus);
  assert.equal(rcpt.blockNumber, evBlk.height);
  assert.equal(rcpt.blockHash, evBlk.blockHash);
  assert.equal(rcpt.transactionIndex, exp.transactionIndex);
  assert.equal(rcpt.usdcAuthorizationUsedCount, exp.usdcAuthorizationUsedCount);
  assert.equal(rcpt.usdcTransferCount, exp.usdcTransferCount);
  assert.strictEqual(rcpt.transferFromMatchesAuthorizer, true);
  assert.equal(rcpt.transferValueMicroUsdc, exp.transferValueMicroUsdc);
  assert.strictEqual(rcpt.unrelatedBuyerDetailsIncluded, false);
  verifiedChecks.push('transaction-receipt-and-single-usdc-event-pair');

  // 4. Verify elapsed times (1s / 68s), strict >60s margin, and decide-by deadline via v6 engine evaluators
  const initHdr = obs.reportedHeaders.initialCheck;
  const initRecHdr = obs.reportedHeaders.initialRecheck;
  const confHdr = obs.reportedHeaders.confirmedRecheck;

  assert.equal(initHdr.block, initBlk.height);
  assert.equal(initHdr['block-time'], initBlk.timestamp);
  assert.equal(initHdr['event-block'], evBlk.height);
  assert.equal(initHdr['event-block-time'], evBlk.timestamp);
  assert.equal(initHdr['margin-rule'], 'more_than');
  assert.equal(initHdr['margin-seconds'], 60);
  assert.equal(initHdr['observed-seconds'], exp.initialElapsedSeconds);
  assert.equal(initRecHdr.verdict, 'pending');
  assert.equal(initRecHdr['decide-by'], exp.decisionDeadlineSec);

  assert.equal(confHdr.block, recBlk.height);
  assert.equal(confHdr['block-time'], recBlk.timestamp);
  assert.equal(confHdr['event-block'], evBlk.height);
  assert.equal(confHdr['event-block-time'], evBlk.timestamp);
  assert.equal(confHdr['margin-rule'], 'more_than');
  assert.equal(confHdr['margin-seconds'], 60);
  assert.equal(confHdr['observed-seconds'], exp.recheckElapsedSeconds);
  assert.equal(confHdr.transaction, rcpt.transactionHash);
  assert.equal(confHdr['decide-by'], exp.decisionDeadlineSec);

  const tpInitial = evaluateThisPaymentMarginPolicy(
    {
      profile: obs.profile,
      branch: 'this_payment',
      observedBlock: initBlk.height,
      observedBlockHash: initBlk.blockHash,
      observedBlockTime: initBlk.timestamp,
      eventBlock: evBlk.height,
      eventBlockTime: evBlk.timestamp,
      headerObservedSeconds: initHdr['observed-seconds'],
      comparisonMode: 'arithmetic_time_only',
    },
    policies,
  );
  assert.equal(tpInitial.recomputedSeconds, 1);
  assert.equal(tpInitial.reportDisagreement, false);
  assert.equal(tpInitial.marginSatisfied, false);
  assert.equal(tpInitial.verdict, 'paid_provisional');
  assert.equal(tpInitial.policyReleaseEligible, false);
  assert.equal(tpInitial.provesProtocolFinality, false);

  const tpRecheck = evaluateThisPaymentMarginPolicy(
    {
      profile: obs.profile,
      branch: 'this_payment',
      observedBlock: recBlk.height,
      observedBlockHash: recBlk.blockHash,
      observedBlockTime: recBlk.timestamp,
      eventBlock: evBlk.height,
      eventBlockTime: evBlk.timestamp,
      headerObservedSeconds: confHdr['observed-seconds'],
      comparisonMode: 'arithmetic_time_only',
    },
    policies,
  );
  assert.equal(tpRecheck.recomputedSeconds, 68);
  assert.equal(tpRecheck.reportDisagreement, false);
  assert.equal(tpRecheck.marginSatisfied, true);
  assert.equal(tpRecheck.verdict, 'paid');
  assert.equal(tpRecheck.policyReleaseEligible, false);
  assert.equal(tpRecheck.provesProtocolFinality, false);

  const lifecycle = evaluateProvisionalRecheckLifecycle({
    profile: obs.profile,
    profileDigest: demoEvmV1.policyDigest,
    eventBlock: evBlk.height,
    eventBlockTime: evBlk.timestamp,
    servedAtBlock: initBlk.height,
    servedBlockTime: initBlk.timestamp,
    marginRule: 'more_than',
    marginSeconds: 60,
    decideByOffsetAfterMarginSec: 3600,
    recheckBlock: recBlk.height,
    recheckBlockTime: recBlk.timestamp,
    recheckObservedAtSec: recBlk.timestamp,
    readComplete: true,
    recheckResult: 'confirmed',
    transactionHash: rcpt.transactionHash,
    buyerReturned: false,
  });
  assert.equal(lifecycle.initialElapsedSeconds, 1);
  assert.equal(lifecycle.initialVerdict, 'paid_provisional');
  assert.equal(lifecycle.marginEndsAtSec, exp.marginEndsAtSec);
  assert.equal(lifecycle.expectedDecideBySec, exp.decisionDeadlineSec);
  assert.equal(lifecycle.decisionDeadlinePassed, false);
  assert.equal(lifecycle.recheckElapsedSeconds, 68);
  assert.equal(lifecycle.secondHeaderEmitted, true);
  assert.equal(lifecycle.appendedVerdict, 'paid_confirmed');
  assert.equal(lifecycle.history[0]?.mark, 'paid_provisional');
  assert.equal(lifecycle.history[1]?.mark, 'paid_confirmed');
  assert.equal(lifecycle.history[1]?.transactionHash, rcpt.transactionHash);
  verifiedChecks.push('elapsed-1s-68s-strict-margin-and-decide-by-verified');

  // 5. Verify all 5 qualifications and strict claim separation
  assert.equal(obs.qualifications.length, exp.qualificationsCount);
  assert.deepEqual(obs.qualifications, manifest.preservedQualifications);
  for (const trueFlag of [
    'threeBaseBlockTimestampsVerified',
    'transactionReceiptAndSingleUsdcEventPairVerified',
    'authorizationStateTransitionVerified',
    'elapsedTimes1sAnd68sVerified',
    'strictGreaterThan60sMarginAndDecideByVerified',
    'twoIndependentBaseRpcNodesAgreed',
    'unrelatedBuyerDetailsOmitted',
  ]) {
    assert.strictEqual(manifest.claimSeparation[trueFlag], true, `claimSeparation.${trueFlag} must be true`);
  }
  for (const falseFlag of [
    'fizzlControlledBuyerPaymentVerified',
    'protocolFinalityEstablished',
    'buyerRequestOrSignatureOrExecutionEstablished',
    'buyerReceiptOrBodyFidelityEstablished',
    'liveRecoveryOrRefundEstablished',
    'settlementVanishedObservedLive',
    'vendorProfileIdImplied',
  ]) {
    assert.strictEqual(manifest.claimSeparation[falseFlag], false, `claimSeparation.${falseFlag} must be false`);
  }
  verifiedChecks.push('all-5-qualifications-and-strict-claim-separation');

  // 6. Negative Controls on the Captured Recheck Evidence (6 distinct controls)
  // NC-1: Cut-short / incomplete read before decide-by MUST decide nothing (secondHeaderEmitted=false, stays pending)
  const ncIncomplete = evaluateProvisionalRecheckLifecycle({
    profile: obs.profile,
    eventBlock: evBlk.height,
    eventBlockTime: evBlk.timestamp,
    servedAtBlock: initBlk.height,
    servedBlockTime: initBlk.timestamp,
    marginRule: 'more_than',
    marginSeconds: 60,
    decideByOffsetAfterMarginSec: 3600,
    recheckBlock: recBlk.height,
    recheckBlockTime: recBlk.timestamp,
    recheckObservedAtSec: recBlk.timestamp,
    readComplete: false,
    recheckResult: 'confirmed',
    transactionHash: rcpt.transactionHash,
  });
  assert.equal(ncIncomplete.appendedVerdict, 'pending');
  assert.equal(ncIncomplete.secondHeaderEmitted, false);
  negativeControlsPassed.push('nc-incomplete-read-emits-no-decision');

  // NC-2: Past decide-by (1798120847 > 1798120846) MUST NEVER remain pending -> unresolved
  const ncPastDeadline = evaluateProvisionalRecheckLifecycle({
    profile: obs.profile,
    eventBlock: evBlk.height,
    eventBlockTime: evBlk.timestamp,
    servedAtBlock: initBlk.height,
    servedBlockTime: initBlk.timestamp,
    marginRule: 'more_than',
    marginSeconds: 60,
    decideByOffsetAfterMarginSec: 3600,
    recheckBlock: null,
    recheckBlockTime: null,
    recheckObservedAtSec: exp.decisionDeadlineSec + 1,
    readComplete: true,
    recheckResult: 'pending',
    transactionHash: null,
  });
  assert.equal(ncPastDeadline.decisionDeadlinePassed, true);
  assert.equal(ncPastDeadline.appendedVerdict, 'unresolved');
  negativeControlsPassed.push('nc-past-decide-by-never-stays-pending');

  // NC-3: Premature confirmation at exact 60s (1798117246 - 1798117186 = 60, strict > fails!) -> unresolved
  const ncAt60s = evaluateProvisionalRecheckLifecycle({
    profile: obs.profile,
    eventBlock: evBlk.height,
    eventBlockTime: evBlk.timestamp,
    servedAtBlock: initBlk.height,
    servedBlockTime: initBlk.timestamp,
    marginRule: 'more_than',
    marginSeconds: 60,
    decideByOffsetAfterMarginSec: 3600,
    recheckBlock: recBlk.height,
    recheckBlockTime: evBlk.timestamp + 60,
    recheckObservedAtSec: evBlk.timestamp + 60,
    readComplete: true,
    recheckResult: 'confirmed',
    transactionHash: rcpt.transactionHash,
  });
  assert.equal(ncAt60s.appendedVerdict, 'unresolved');
  negativeControlsPassed.push('nc-confirmation-at-60s-boundary-rejected');

  // NC-4: Recheck block earlier than initial read block -> unresolved
  const ncEarlierBlock = evaluateProvisionalRecheckLifecycle({
    profile: obs.profile,
    eventBlock: evBlk.height,
    eventBlockTime: evBlk.timestamp,
    servedAtBlock: initBlk.height,
    servedBlockTime: initBlk.timestamp,
    marginRule: 'more_than',
    marginSeconds: 60,
    decideByOffsetAfterMarginSec: 3600,
    recheckBlock: initBlk.height - 1,
    recheckBlockTime: recBlk.timestamp,
    recheckObservedAtSec: recBlk.timestamp,
    readComplete: true,
    recheckResult: 'confirmed',
    transactionHash: rcpt.transactionHash,
  });
  assert.equal(ncEarlierBlock.appendedVerdict, 'unresolved');
  negativeControlsPassed.push('nc-recheck-block-before-initial-read-rejected');

  // NC-5: Claiming paid_confirmed without transaction hash -> unresolved
  const ncMissingTx = evaluateProvisionalRecheckLifecycle({
    profile: obs.profile,
    eventBlock: evBlk.height,
    eventBlockTime: evBlk.timestamp,
    servedAtBlock: initBlk.height,
    servedBlockTime: initBlk.timestamp,
    marginRule: 'more_than',
    marginSeconds: 60,
    decideByOffsetAfterMarginSec: 3600,
    recheckBlock: recBlk.height,
    recheckBlockTime: recBlk.timestamp,
    recheckObservedAtSec: recBlk.timestamp,
    readComplete: true,
    recheckResult: 'confirmed',
    transactionHash: null,
  });
  assert.equal(ncMissingTx.appendedVerdict, 'unresolved');
  negativeControlsPassed.push('nc-paid-confirmed-without-txhash-rejected');

  // NC-6: full_payment_match without verified order terms stays unresolved
  const ncUnverifiedTerms = evaluateThisPaymentMarginPolicy(
    {
      profile: obs.profile,
      branch: 'this_payment',
      observedBlock: recBlk.height,
      observedBlockTime: recBlk.timestamp,
      eventBlock: evBlk.height,
      eventBlockTime: evBlk.timestamp,
      comparisonMode: 'full_payment_match',
    },
    policies,
  );
  assert.equal(ncUnverifiedTerms.verdict, 'unresolved');
  assert.equal(ncUnverifiedTerms.exactTransferSelectionVerified, false);
  negativeControlsPassed.push('nc-full-match-without-order-terms-unresolved');

  return {
    verifiedChecks,
    negativeControlsPassed,
    counts: {
      blocksVerified: obs.blockObservations.length,
      rpcNodesAgreed: obs.rpcsVerified.length,
      initialElapsedSeconds: exp.initialElapsedSeconds,
      recheckElapsedSeconds: exp.recheckElapsedSeconds,
      decisionDeadlineSec: exp.decisionDeadlineSec,
      qualifications: obs.qualifications.length,
    },
    claimSeparation: manifest.claimSeparation,
  };
}

const isDirect = process.argv[1]?.replace(/\\/g, '/').endsWith('verify-x402-base-recheck-evidence.ts');
if (isDirect) {
  const res = verifyBaseRecheckEvidenceFixture();
  console.log(
    JSON.stringify({
      suite: 'verify-x402-base-recheck-evidence',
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
    `PASS Base Mainnet recheck evidence offline verification: ${res.counts.blocksVerified}/3 block timestamps (${res.counts.rpcNodesAgreed} RPC nodes agreed), tx 0x53f0b897...03 + single USDC event pair, 1s->paid_provisional / 68s->paid_confirmed, decide-by=${res.counts.decisionDeadlineSec}, ${res.counts.qualifications}/5 qualifications preserved, and ${res.negativeControlsPassed.length} negative controls (0 additional live recovery cases; settlement_vanished remains test_only).`,
  );
}
