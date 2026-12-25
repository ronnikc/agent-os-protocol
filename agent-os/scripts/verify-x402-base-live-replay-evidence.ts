// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Offline verification of the independently corroborated Base Mainnet five-purchase
 * live replay run published by Fizzl (@Fizzl13) in x402#4774#issuecomment-8055134914
 * (Fizzl13/x402-doctor actions run 51668237938).
 *
 * Strict scope boundary:
 *  - Zero network calls, zero wallet keys, zero live payments.
 *  - Verifies exact LF SHA-256 & byte integrity of observations.json, redaction of
 *    payer/payee addresses and raw nonces, all 5 receipts (status=0x1), matching USDC
 *    AuthorizationUsed + Transfer logs totaling 34000 micro-USDC (0.034 USDC), 5 consumed
 *    original authorizations, 4 unused replacement authorizations strictly past validBefore
 *    at block 74784858, zero additional outgoing transfers across blocks 74782857..74784858,
 *    and exact two-node balanceOf delta (34000 micro-USDC).
 *  - Strictly separates independently verified chain facts from Fizzl-reported application
 *    behaviors and counts zero additional Agent OS live recovery runs.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const EVIDENCE_DIR = new URL('../../spec/conformance/evidence/base-live-replay-2026-12-24/', import.meta.url);
const USDC_CONTRACT = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

const readUtf8Lf = (url: URL): string => readFileSync(url, 'utf8').replace(/\r\n/g, '\n');
const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

interface BaseLiveReplayManifest {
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
    publishedRunUrl: string;
    publishedRunCommit: string;
  };
  expectedValues: {
    network: string;
    chainId: number;
    contract: string;
    preRunBlock: number;
    scanFromBlock: number;
    scanToBlock: number;
    scanToBlockTimestamp: number;
    purchaseCount: number;
    consumedOriginalAuthorizations: number;
    unusedReplacementAuthorizationsAfterExpiry: number;
    outgoingUsdcTransferCount: number;
    outgoingUsdcAuthUsedCount: number;
    additionalOutgoingTransfers: number;
    totalMicroUsdc: string;
    totalUsdcDecimal: string;
    balanceDeltaMicroUsdc: string;
    receiptRpcNodesAgreed: number;
    qualificationsCount: number;
  };
  claimSeparation: Record<string, boolean>;
  preservedQualifications: string[];
  files: Record<string, { sha256: string; bytes: number }>;
}

interface BaseLiveReplayObservations {
  preparedAtUtc: string;
  sourceComment: string;
  publishedRunUrl: string;
  publishedRunCommit: string;
  network: string;
  chainId: number;
  contract: string;
  rpcsVerifiedForReceiptsStateAndBalance: string[];
  rpcsVerifiedForExhaustiveWindowLogScan: string[];
  rpcConsensus: boolean;
  redactionPolicy: {
    rawPayerAddressPublished: boolean;
    rawPayeeAddressesPublished: boolean;
    rawAuthorizationNoncesPublished: boolean;
    payerAddressSha256: string;
  };
  finalizedHeightCorroboration: {
    mainnetBaseOrgFinalizedHeight: number;
    publicNodeFinalizedHeight: number;
    allObservedBlocksFinalizedAtRead: boolean;
  };
  windowVerification: {
    preRunBlock: { height: number; blockHash: string; timestamp: number; rpcConsensusCount: number };
    scanFromBlock: { height: number; blockHash: string; timestamp: number; rpcConsensusCount: number };
    scanToBlock: { height: number; blockHash: string; timestamp: number; rpcConsensusCount: number };
    balancePreBlockMicroUsdc: string;
    balanceEndBlockMicroUsdc: string;
    balanceDeltaMicroUsdc: string;
    balanceDeltaRpcConsensusCount: number;
    outgoingUsdcTransferCount: number;
    outgoingUsdcAuthUsedCount: number;
    additionalOutgoingTransfers: number;
    totalMicroUsdc: string;
    totalUsdcDecimal: string;
  };
  verifiedPurchases: Array<{
    id: string;
    service: string;
    kind: string;
    transactionHash: string;
    status: string;
    blockNumber: number;
    blockHash: string;
    blockTimestamp: number;
    transactionIndex: number;
    totalLogCount: number;
    usdcLogCount: number;
    usdcAuthorizationUsedLogIndex: number;
    usdcTransferLogIndex: number;
    payerAddressSha256: string;
    payeeAddressSha256: string;
    originalNonceSha256: string;
    originalValidBeforeSec: number;
    transferFromMatchesAuthorizer: boolean;
    transferValueMicroUsdc: string;
    authorizationStateAtPriorBlock: boolean;
    authorizationStateAtTxBlock: boolean;
    authorizationStateAtEndBlock: boolean;
    replacementAuthorization: null | {
      replacementNonceSha256: string;
      validBeforeSec: number;
      authorizationStateAtEndBlock: boolean;
      endBlockTimestampMinusValidBeforeSec: number;
      strictlyPastValidBeforeAtEndBlock: boolean;
      rpcConsensusCount: number;
    };
    rpcConsensusCount: number;
  }>;
  fizzlReportedApplicationBehaviors: {
    reportedByPublisherNotIndependentlyObservedOnWire: boolean;
    servicesTested: string[];
    paidReplayReportedCounts: Record<string, number>;
    unpaidProbeReportedCounts: Record<string, number>;
    publisherDeclaredTestOnlyVerdicts: string[];
  };
  qualifications: string[];
}

interface BaseLiveReplayCorrections {
  schema: string;
  recordedAtUtc: string;
  sealedObservationsFile: string;
  sealedObservationsSha256Lf: string;
  sealedObservationsPreservedUnchanged: boolean;
  supersedesFieldsInObservationsJson: string[];
  unpaidRetentionExpiredProbes: {
    presentInPublishedPaidReplayRun51668237938: boolean;
    mcpCallsPresentInPublishedPaidReplayRun51668237938: boolean;
    sourceComment: string;
    evidenceClassification: string;
    reportedTransports: string[];
    measuredObservationCount: number | null;
    observedAtUtc: string | null;
  };
  publishedPaidReplayRunTiming: {
    publishedRunUrl: string;
    workflowRunCreatedUtc: string;
    jobRunnerStartUtc: string;
    livePaymentsScriptStartUtc: string;
    perVerdictFirstObservedUtc: Record<string, string>;
    onChainWindowCheckCompletedUtc: string;
    workflowRunCompletedUtc: string;
  };
  correctedQualification4: string;
}

export function validateBaseLiveReplayCorrections(
  corrections: BaseLiveReplayCorrections,
  manifest: BaseLiveReplayManifest,
): void {
  assert.equal(corrections.schema, 'agent-os-x402-base-live-replay-corrections/v1');
  assert.equal(corrections.sealedObservationsFile, 'observations.json');
  assert.equal(corrections.sealedObservationsSha256Lf, manifest.files['observations.json']?.sha256);
  assert.strictEqual(corrections.sealedObservationsPreservedUnchanged, true);

  const probes = corrections.unpaidRetentionExpiredProbes;
  assert.strictEqual(probes.presentInPublishedPaidReplayRun51668237938, false);
  assert.strictEqual(probes.mcpCallsPresentInPublishedPaidReplayRun51668237938, false);
  assert.equal(probes.sourceComment, manifest.source.referenceComment);
  assert.equal(probes.evidenceClassification, 'reported_transport_coverage_uncounted');
  assert.deepEqual(probes.reportedTransports, ['http', 'mcp']);
  assert.strictEqual(probes.measuredObservationCount, null);
  assert.strictEqual(probes.observedAtUtc, null);

  const timing = corrections.publishedPaidReplayRunTiming;
  assert.equal(timing.publishedRunUrl, manifest.source.publishedRunUrl);
  const wfCreated = Date.parse(timing.workflowRunCreatedUtc);
  const jobStart = Date.parse(timing.jobRunnerStartUtc);
  const scriptStart = Date.parse(timing.livePaymentsScriptStartUtc);
  const onChainDone = Date.parse(timing.onChainWindowCheckCompletedUtc);
  const wfDone = Date.parse(timing.workflowRunCompletedUtc);
  assert.ok(wfCreated < jobStart && jobStart < scriptStart && scriptStart < onChainDone && onChainDone <= wfDone);
  for (const [verdict, ts] of Object.entries(timing.perVerdictFirstObservedUtc)) {
    const parsed = Date.parse(ts);
    assert.ok(
      Number.isFinite(parsed) && parsed > scriptStart && parsed <= onChainDone,
      `Per-verdict timestamp for ${verdict} must follow script start and not conflate workflow start`,
    );
  }
}

export function validateBaseLiveReplayRecords(
  obsRaw: string,
  obs: BaseLiveReplayObservations,
  manifest: BaseLiveReplayManifest,
): void {
  const exp = manifest.expectedValues;
  assert.equal(obs.preparedAtUtc, manifest.preparedAtUtc);
  assert.equal(obs.sourceComment, manifest.source.referenceComment);
  assert.equal(obs.publishedRunUrl, manifest.source.publishedRunUrl);
  assert.equal(obs.publishedRunCommit, manifest.source.publishedRunCommit);
  assert.equal(obs.network, exp.network);
  assert.equal(obs.chainId, exp.chainId);
  assert.equal(obs.contract, exp.contract);
  assert.strictEqual(obs.rpcConsensus, true);
  assert.equal(obs.rpcsVerifiedForReceiptsStateAndBalance.length, exp.receiptRpcNodesAgreed);
  assert.ok(obs.rpcsVerifiedForExhaustiveWindowLogScan.length >= 1);

  // Redaction check: only the official USDC contract 20-byte address may appear; no raw addresses or raw nonces
  assert.strictEqual(obs.redactionPolicy.rawPayerAddressPublished, false);
  assert.strictEqual(obs.redactionPolicy.rawPayeeAddressesPublished, false);
  assert.strictEqual(obs.redactionPolicy.rawAuthorizationNoncesPublished, false);
  assert.match(obs.redactionPolicy.payerAddressSha256, /^sha256:[0-9a-f]{64}$/);
  const foundAddrs = obsRaw.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) ?? [];
  assert.ok(foundAddrs.length >= 1, 'Expected USDC contract address');
  for (const addr of foundAddrs) {
    assert.equal(addr.toLowerCase(), USDC_CONTRACT.toLowerCase(), `Unredacted 20-byte address leaked: ${addr}`);
  }

  // Window checks
  const w = obs.windowVerification;
  assert.equal(w.preRunBlock.height, exp.preRunBlock);
  assert.equal(w.scanFromBlock.height, exp.scanFromBlock);
  assert.equal(w.scanToBlock.height, exp.scanToBlock);
  assert.equal(w.scanToBlock.timestamp, exp.scanToBlockTimestamp);
  assert.ok(w.preRunBlock.height < w.scanFromBlock.height && w.scanFromBlock.height < w.scanToBlock.height);
  assert.equal(w.balanceDeltaRpcConsensusCount, exp.receiptRpcNodesAgreed);
  assert.equal(BigInt(w.balancePreBlockMicroUsdc) - BigInt(w.balanceEndBlockMicroUsdc), BigInt(exp.balanceDeltaMicroUsdc));
  assert.equal(w.balanceDeltaMicroUsdc, exp.balanceDeltaMicroUsdc);
  assert.equal(w.outgoingUsdcTransferCount, exp.outgoingUsdcTransferCount);
  assert.equal(w.outgoingUsdcAuthUsedCount, exp.outgoingUsdcAuthUsedCount);
  assert.equal(w.additionalOutgoingTransfers, exp.additionalOutgoingTransfers);
  assert.equal(w.totalMicroUsdc, exp.totalMicroUsdc);
  assert.equal(w.totalUsdcDecimal, exp.totalUsdcDecimal);
  assert.ok(w.scanToBlock.height <= obs.finalizedHeightCorroboration.mainnetBaseOrgFinalizedHeight);
  assert.ok(w.scanToBlock.height <= obs.finalizedHeightCorroboration.publicNodeFinalizedHeight);
  assert.strictEqual(obs.finalizedHeightCorroboration.allObservedBlocksFinalizedAtRead, true);

  // All 5 purchases, 5 consumed original authorizations, 4 unused replacement authorizations past validBefore
  assert.equal(obs.verifiedPurchases.length, exp.purchaseCount);
  let sumMicro = 0n;
  let consumedCount = 0;
  let unusedRepCount = 0;
  let prevBlock = w.scanFromBlock.height - 1;
  const seenTx = new Set<string>();
  const seenNonceHashes = new Set<string>();

  for (const p of obs.verifiedPurchases) {
    assert.match(p.transactionHash, /^0x[0-9a-f]{64}$/);
    assert.ok(!seenTx.has(p.transactionHash), `Duplicate txHash ${p.transactionHash}`);
    seenTx.add(p.transactionHash);
    assert.equal(p.status, '0x1');
    assert.ok(p.blockNumber >= w.scanFromBlock.height && p.blockNumber <= w.scanToBlock.height);
    assert.ok(p.blockNumber > prevBlock, `Non-increasing purchase block order at ${p.id}`);
    prevBlock = p.blockNumber;
    assert.match(p.blockHash, /^0x[0-9a-f]{64}$/);
    assert.equal(p.totalLogCount, 2);
    assert.equal(p.usdcLogCount, 2);
    assert.strictEqual(p.transferFromMatchesAuthorizer, true);
    assert.equal(p.payerAddressSha256, obs.redactionPolicy.payerAddressSha256);
    assert.match(p.payeeAddressSha256, /^sha256:[0-9a-f]{64}$/);
    assert.match(p.originalNonceSha256, /^sha256:[0-9a-f]{64}$/);
    assert.ok(!seenNonceHashes.has(p.originalNonceSha256), `Duplicate original nonce hash in ${p.id}`);
    seenNonceHashes.add(p.originalNonceSha256);
    assert.strictEqual(p.authorizationStateAtPriorBlock, false);
    assert.strictEqual(p.authorizationStateAtTxBlock, true);
    assert.strictEqual(p.authorizationStateAtEndBlock, true);
    assert.equal(p.rpcConsensusCount, exp.receiptRpcNodesAgreed);
    consumedCount += 1;
    sumMicro += BigInt(p.transferValueMicroUsdc);

    if (p.replacementAuthorization !== null) {
      const rep = p.replacementAuthorization;
      assert.match(rep.replacementNonceSha256, /^sha256:[0-9a-f]{64}$/);
      assert.ok(!seenNonceHashes.has(rep.replacementNonceSha256), `Duplicate replacement nonce hash in ${p.id}`);
      seenNonceHashes.add(rep.replacementNonceSha256);
      assert.strictEqual(rep.authorizationStateAtEndBlock, false);
      assert.equal(w.scanToBlock.timestamp - rep.validBeforeSec, rep.endBlockTimestampMinusValidBeforeSec);
      assert.ok(rep.endBlockTimestampMinusValidBeforeSec > 60, `Replacement auth in ${p.id} not >60s past validBefore`);
      assert.strictEqual(rep.strictlyPastValidBeforeAtEndBlock, true);
      assert.equal(rep.rpcConsensusCount, exp.receiptRpcNodesAgreed);
      unusedRepCount += 1;
    }
  }

  assert.equal(consumedCount, exp.consumedOriginalAuthorizations);
  assert.equal(unusedRepCount, exp.unusedReplacementAuthorizationsAfterExpiry);
  assert.equal(sumMicro, BigInt(exp.totalMicroUsdc));
  assert.strictEqual(obs.fizzlReportedApplicationBehaviors.reportedByPublisherNotIndependentlyObservedOnWire, true);

  // Strict claim separation & qualifications
  assert.equal(obs.qualifications.length, exp.qualificationsCount);
  assert.deepEqual(obs.qualifications, manifest.preservedQualifications);
  for (const k of [
    'fiveBaseReceiptsVerifiedOnTwoRpcNodes',
    'fiveMatchingUsdcAuthAndTransferEventsVerified',
    'total0034UsdcOutflowAndBalanceDeltaVerified',
    'fiveConsumedOriginalAuthorizationsVerified',
    'fourUnusedReplacementAuthorizationsAfterExpiryVerified',
    'zeroAdditionalOutgoingTransfersInBlocks74782857To74784858Verified',
    'walletAddressesAndRawNoncesRedacted',
  ]) {
    assert.strictEqual(manifest.claimSeparation[k], true, `claimSeparation.${k} must be true`);
  }
  for (const k of [
    'fizzlReportedApplicationBehaviorsIndependentlyObservedByAgentOs',
    'unpaidRetentionExpiredProbesPresentInRun51668237938',
    'agentOsLiveRecoveryRunsAdded',
    'protocolFinalityEstablished',
    'buyerReceiptOrBodyFidelityIndependentlyVerified',
    'paymentInUseOrUsedOnChainOrSettlementUnclearObservedLive',
    'settlementVanishedOrMppRefusalsObservedLive',
    'vendorProfileIdImplied',
  ]) {
    assert.strictEqual(manifest.claimSeparation[k], false, `claimSeparation.${k} must be false`);
  }
}

export function verifyBaseLiveReplayEvidenceFixture(): {
  verifiedChecks: string[];
  negativeControlsPassed: string[];
  counts: {
    purchasesVerified: number;
    consumedOriginalAuthorizations: number;
    unusedReplacementAuthorizationsAfterExpiry: number;
    totalMicroUsdc: string;
    additionalOutgoingTransfers: number;
    receiptRpcNodesAgreed: number;
    qualifications: number;
  };
  claimSeparation: Record<string, boolean>;
} {
  const verifiedChecks: string[] = [];
  const negativeControlsPassed: string[] = [];

  const manifest = JSON.parse(readUtf8Lf(new URL('manifest.json', EVIDENCE_DIR))) as BaseLiveReplayManifest;
  assert.equal(manifest.schema, 'agent-os-x402-base-live-replay-observations/v1');
  assert.equal(manifest.evidenceClassification.executionMode, 'captured-public-evidence');
  assert.equal(manifest.evidenceClassification.countsTowardIndependentRecoveryRuns, false);
  assert.equal(manifest.evidenceClassification.countedAsAgentOsResult, false);
  assert.equal(manifest.evidenceClassification.additionalLiveRecoveryCases, 0);

  // Check 1: Manifest SHA-256 and byte length integrity
  for (const [filename, expected] of Object.entries(manifest.files)) {
    const raw = Buffer.from(readUtf8Lf(new URL(filename, EVIDENCE_DIR)), 'utf8');
    assert.equal(raw.byteLength, expected.bytes, `${filename} byte length mismatch`);
    assert.equal(sha256Hex(raw), expected.sha256, `${filename} SHA-256 mismatch`);
  }
  verifiedChecks.push('manifest-sha256-and-byte-integrity');

  const obsRaw = readUtf8Lf(new URL('observations.json', EVIDENCE_DIR));
  const obs = JSON.parse(obsRaw) as BaseLiveReplayObservations;
  const corrections = JSON.parse(readUtf8Lf(new URL('corrections.json', EVIDENCE_DIR))) as BaseLiveReplayCorrections;
  validateBaseLiveReplayRecords(obsRaw, obs, manifest);
  validateBaseLiveReplayCorrections(corrections, manifest);
  verifiedChecks.push('redaction-no-raw-addresses-or-nonces');
  verifiedChecks.push('all-5-receipts-and-0034-usdc-sum-verified');
  verifiedChecks.push('all-5-consumed-original-authorizations-verified');
  verifiedChecks.push('all-4-unused-replacement-authorizations-past-validBefore');
  verifiedChecks.push('zero-additional-outgoing-transfers-and-balance-delta');
  verifiedChecks.push('claim-separation-and-6-qualifications-preserved');
  verifiedChecks.push('superseding-corrections-unpaid-probes-and-per-verdict-timing-verified');

  // Negative Control 1: Tampered purchase transfer value breaks 0.034 USDC total
  {
    const tampered = structuredClone(obs);
    tampered.verifiedPurchases[0]!.transferValueMicroUsdc = '2000';
    assert.throws(() => validateBaseLiveReplayRecords(obsRaw, tampered, manifest));
    negativeControlsPassed.push('nc-tampered-usdc-total-rejected');
  }
  // Negative Control 2: Additional outgoing transfer in window rejected
  {
    const tampered = structuredClone(obs);
    tampered.windowVerification.additionalOutgoingTransfers = 1;
    assert.throws(() => validateBaseLiveReplayRecords(obsRaw, tampered, manifest));
    negativeControlsPassed.push('nc-additional-outgoing-transfer-rejected');
  }
  // Negative Control 3: Replacement authorization unexpectedly consumed rejected
  {
    const tampered = structuredClone(obs);
    tampered.verifiedPurchases[0]!.replacementAuthorization!.authorizationStateAtEndBlock = true;
    assert.throws(() => validateBaseLiveReplayRecords(obsRaw, tampered, manifest));
    negativeControlsPassed.push('nc-consumed-replacement-authorization-rejected');
  }
  // Negative Control 4: Replacement authorization not past validBefore at end block rejected
  {
    const tampered = structuredClone(obs);
    tampered.verifiedPurchases[0]!.replacementAuthorization!.validBeforeSec = obs.windowVerification.scanToBlock.timestamp;
    tampered.verifiedPurchases[0]!.replacementAuthorization!.endBlockTimestampMinusValidBeforeSec = 0;
    assert.throws(() => validateBaseLiveReplayRecords(obsRaw, tampered, manifest));
    negativeControlsPassed.push('nc-unexpired-replacement-authorization-rejected');
  }
  // Negative Control 5: Leaked unredacted wallet address rejected
  {
    const leakedRaw = obsRaw + '\n"leaked":"0x1111111111111111111111111111111111111111"';
    assert.throws(() => validateBaseLiveReplayRecords(leakedRaw, obs, manifest));
    negativeControlsPassed.push('nc-unredacted-wallet-address-leak-rejected');
  }
  // Negative Control 6: Conflating Fizzl-reported app behavior as Agent OS wire observation rejected
  {
    const tamperedManifest = structuredClone(manifest);
    tamperedManifest.claimSeparation.fizzlReportedApplicationBehaviorsIndependentlyObservedByAgentOs = true;
    assert.throws(() => validateBaseLiveReplayRecords(obsRaw, obs, tamperedManifest));
    negativeControlsPassed.push('nc-conflated-application-behavior-claim-rejected');
  }
  // Negative Control 7: Attributing unpaid retention_expired probes to paid replay run 51668237938 rejected
  {
    const tamperedCorr = structuredClone(corrections);
    tamperedCorr.unpaidRetentionExpiredProbes.presentInPublishedPaidReplayRun51668237938 = true;
    tamperedCorr.unpaidRetentionExpiredProbes.measuredObservationCount = 2;
    assert.throws(() => validateBaseLiveReplayCorrections(tamperedCorr, manifest));
    negativeControlsPassed.push('nc-unpaid-probes-attributed-to-paid-run-rejected');
  }
  // Negative Control 8: Conflating workflow start time (21:15:03Z) as per-verdict observation time rejected
  {
    const tamperedCorr = structuredClone(corrections);
    tamperedCorr.publishedPaidReplayRunTiming.perVerdictFirstObservedUtc.payment_already_used =
      tamperedCorr.publishedPaidReplayRunTiming.workflowRunCreatedUtc;
    assert.throws(() => validateBaseLiveReplayCorrections(tamperedCorr, manifest));
    negativeControlsPassed.push('nc-workflow-start-conflated-as-verdict-time-rejected');
  }

  return {
    verifiedChecks,
    negativeControlsPassed,
    counts: {
      purchasesVerified: obs.verifiedPurchases.length,
      consumedOriginalAuthorizations: manifest.expectedValues.consumedOriginalAuthorizations,
      unusedReplacementAuthorizationsAfterExpiry: manifest.expectedValues.unusedReplacementAuthorizationsAfterExpiry,
      totalMicroUsdc: manifest.expectedValues.totalMicroUsdc,
      additionalOutgoingTransfers: manifest.expectedValues.additionalOutgoingTransfers,
      receiptRpcNodesAgreed: manifest.expectedValues.receiptRpcNodesAgreed,
      qualifications: obs.qualifications.length,
    },
    claimSeparation: manifest.claimSeparation,
  };
}

const isDirect = process.argv[1]?.replace(/\\/g, '/').endsWith('verify-x402-base-live-replay-evidence.ts');
if (isDirect) {
  const result = verifyBaseLiveReplayEvidenceFixture();
  console.log(
    JSON.stringify({
      suite: 'verify-x402-base-live-replay-evidence',
      executionMode: 'captured-public-evidence',
      evidenceSource: 'independent-reproduction',
      countsTowardIndependentRecoveryRuns: false,
      additionalLiveRecoveryCases: 0,
      verifiedChecks: result.verifiedChecks.length,
      negativeControlsPassed: result.negativeControlsPassed.length,
      counts: result.counts,
      claimSeparation: result.claimSeparation,
    }),
  );
}
