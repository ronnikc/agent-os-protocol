// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Offline verification of the independently corroborated Base Mainnet December 25 round
 * and provisional/recheck pair published by Fizzl (@Fizzl13) in x402#4774#issuecomment-8066883076
 * and #issuecomment-8067208559 (separate round from December 24).
 *
 * Strict scope boundary:
 *  - Zero network calls, zero wallet keys, zero live payments.
 *  - Verifies exact LF SHA-256 & byte integrity of observations.json, strict redaction of
 *    payer/payee addresses and raw nonces, all 9 block headers, all 5 receipts + direct USDC
 *    transferWithAuthorization calldata + matching AuthorizationUsed & Transfer logs totaling
 *    34000 micro-USDC (0.034 USDC), two-node balanceOf delta, exhaustive 75062819..75064754
 *    log scan (0 extra transfers, 0 cancellations), 5 consumed original authorizations, 4
 *    replacement authorizationState=false reads (with unverified replacement validBefore and
 *    same-identifier pairing explicitly labeled publisher-reported), provisional/recheck 2s/67s
 *    arithmetic, distinct denominators, and 8 permanent negative controls.
 *  - Counts zero additional Agent OS live recovery runs.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const EVIDENCE_DIR = new URL('../../spec/conformance/evidence/base-dec25-round-2026-12-25/', import.meta.url);
const USDC_CONTRACT = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

const readUtf8Lf = (url: URL): string => readFileSync(url, 'utf8').replace(/\r\n/g, '\n');
const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

interface BaseDec25Manifest {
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
    provisionalRecheckComment: string;
    fullRoundComment: string;
  };
  expectedValues: {
    network: string;
    chainId: number;
    contract: string;
    preRunBlock: number;
    scanFromBlock: number;
    scanToBlock: number;
    scanToBlockTimestamp: number;
    blocksVerified: number;
    purchaseCount: number;
    consumedOriginalAuthorizations: number;
    unusedReplacementAuthorizationsAtEndBlock: number;
    outgoingUsdcTransferCount: number;
    outgoingUsdcAuthUsedCount: number;
    outgoingUsdcAuthCanceledCount: number;
    additionalOutgoingTransfers: number;
    totalMicroUsdc: string;
    totalUsdcDecimal: string;
    balanceDeltaMicroUsdc: string;
    receiptRpcNodesAgreed: number;
    provisionalEventBlock: number;
    provisionalEventBlockTimestamp: number;
    provisionalInitialBlock: number;
    provisionalInitialBlockTimestamp: number;
    provisionalInitialOffsetSec: number;
    provisionalRecheckBlock: number;
    provisionalRecheckBlockTimestamp: number;
    provisionalRecheckOffsetSec: number;
    publisherReportedTotalChecks: number;
    publisherReportedSecondSignatureReplayedAnswers: number;
    provisionalRecheckObservationPairs: number;
    publisherReportedWrongNonceRefusedLive: number;
    qualificationsCount: number;
  };
  claimSeparation: Record<string, boolean>;
  preservedQualifications: string[];
  files: Record<string, { sha256: string; bytes: number }>;
}

interface BaseDec25Observations {
  preparedAtUtc: string;
  sourceComments: {
    provisionalRecheckPair: string;
    fullRoundSummary: string;
  };
  network: string;
  chainId: number;
  contract: string;
  rpcsVerifiedForBlocksReceiptsCalldataStateAndBalance: string[];
  rpcsVerifiedForExhaustiveWindowLogScan: string[];
  rpcLimitations: {
    hostnameDifferenceProvesBackendIndependence: boolean;
    mainnetBaseOrgLogScanError: string;
    archiveCoverageNote: string;
  };
  rpcConsensus: boolean;
  redactionPolicy: {
    rawPayerAddressPublished: boolean;
    rawPayeeAddressesPublished: boolean;
    rawAuthorizationNoncesPublished: boolean;
    payerAddressSha256: string;
  };
  finalizedHeightCorroboration: {
    mainnetBaseOrgFinalizedHeight: number;
    mainnetBaseOrgFinalizedHash: string;
    mainnetBaseOrgFinalizedTimestamp: number;
    publicNodeFinalizedHeight: number;
    publicNodeFinalizedHash: string;
    publicNodeFinalizedTimestamp: number;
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
    logScanScope: {
      rpc: string;
      tokenContract: string;
      fromBlock: number;
      toBlock: number;
      blocksCovered: number;
      outgoingUsdcTransferCount: number;
      outgoingUsdcAuthUsedCount: number;
      outgoingUsdcAuthCanceledCount: number;
      additionalOutgoingTransfers: number;
      limits: string;
    };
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
    calldataSelector: string;
    calldataDirectUsdcEip3009: boolean;
    originalValidAfterSec: number;
    originalValidBeforeSec: number;
    originalValidBeforeSource: string;
    payerAddressSha256: string;
    payeeAddressSha256: string;
    originalNonceSha256: string;
    originalNonceMatchesComment8066883076: boolean | null;
    transferFromMatchesAuthorizer: boolean;
    transferValueMicroUsdc: string;
    authorizationStateAtPriorBlock: boolean;
    authorizationStateAtTxBlock: boolean;
    authorizationStateAtEndBlock: boolean;
    replacementAuthorization: null | {
      replacementNonceSha256: string;
      authorizationStateAtEndBlock: boolean;
      endBlockHeight: number;
      endBlockTimestamp: number;
      rpcConsensusCount: number;
      signedValidBeforeSec: number | null;
      replacementValidBeforeVerification: string;
      sameIdentifierAssociationVerification: string;
    };
    rpcConsensusCount: number;
  }>;
  provisionalRecheckPair: {
    sourceComment: string;
    linkedPurchaseId: string;
    transactionHash: string;
    nonceSha256: string;
    eventBlock: { height: number; blockHash: string; timestamp: number; rpcConsensusCount: number };
    initialObservation: {
      reportedHeaderName: string;
      reportedBranch: string;
      reportedVerdict: string;
      reportedBlockTag: string;
      marginRule: string;
      marginSeconds: number;
      blockHeight: number;
      blockHash: string;
      blockTimestamp: number;
      rpcConsensusCount: number;
      recomputedOffsetSeconds: number;
      strictMargin60Satisfied: boolean;
      provesChainFinality: boolean;
      preservedInHistory: boolean;
    };
    linkedRecheck: {
      reportedHeaderName: string;
      reportedBranch: string;
      reportedVerdict: string;
      reportedBlockTag: string;
      marginRule: string;
      marginSeconds: number;
      blockHeight: number;
      blockHash: string;
      blockTimestamp: number;
      rpcConsensusCount: number;
      recomputedOffsetSeconds: number;
      strictMargin60Satisfied: boolean;
      provesChainFinality: boolean;
      linkedToInitialObservation: boolean;
    };
    readBesidePurchaseNotFromServiceReply: boolean;
    historicalBlockDataCannotVerify: string[];
  };
  distinctDenominators: {
    publisherReportedTotalChecks: number;
    independentlyVerifiedPurchases: number;
    publisherReportedSecondSignatureReplayedAnswers: number;
    independentlyVerifiedUnusedReplacementAuthReads: number;
    provisionalRecheckObservationPairs: number;
    publisherReportedWrongNonceRefusedLive: number;
    agentOsIndependentLiveRecoveryRunsAdded: number;
  };
  publisherReportedBehaviors: {
    reportedByPublisherNotIndependentlyObservedOnWire: boolean;
    servicesTested: string[];
    reportedWrongNonceRefusedLiveCount: number;
  };
  qualifications: string[];
}

export function validateBaseDec25Records(
  obsRaw: string,
  obs: BaseDec25Observations,
  manifest: BaseDec25Manifest,
): void {
  const exp = manifest.expectedValues;
  assert.equal(obs.preparedAtUtc, manifest.preparedAtUtc);
  assert.equal(obs.sourceComments.provisionalRecheckPair, manifest.source.provisionalRecheckComment);
  assert.equal(obs.sourceComments.fullRoundSummary, manifest.source.fullRoundComment);
  assert.equal(obs.network, exp.network);
  assert.equal(obs.chainId, exp.chainId);
  assert.equal(obs.contract, exp.contract);
  assert.strictEqual(obs.rpcConsensus, true);
  assert.equal(obs.rpcsVerifiedForBlocksReceiptsCalldataStateAndBalance.length, exp.receiptRpcNodesAgreed);
  assert.ok(obs.rpcsVerifiedForExhaustiveWindowLogScan.length >= 1);
  assert.strictEqual(obs.rpcLimitations.hostnameDifferenceProvesBackendIndependence, false);
  assert.ok(obs.rpcLimitations.mainnetBaseOrgLogScanError.includes('-32011'));

  // Strict redaction check: ONLY official USDC contract 20-byte address, and ONLY allowlisted public tx/block hashes for 32-byte 0x hex!
  assert.strictEqual(obs.redactionPolicy.rawPayerAddressPublished, false);
  assert.strictEqual(obs.redactionPolicy.rawPayeeAddressesPublished, false);
  assert.strictEqual(obs.redactionPolicy.rawAuthorizationNoncesPublished, false);
  assert.match(obs.redactionPolicy.payerAddressSha256, /^sha256:[0-9a-f]{64}$/);
  const foundAddrs = obsRaw.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) ?? [];
  assert.ok(foundAddrs.length >= 1, 'Expected official USDC contract address');
  for (const addr of foundAddrs) {
    assert.equal(addr.toLowerCase(), USDC_CONTRACT.toLowerCase(), `Unredacted 20-byte address leaked: ${addr}`);
  }
  const allowed32ByteHex = new Set<string>([
    obs.finalizedHeightCorroboration.mainnetBaseOrgFinalizedHash.toLowerCase(),
    obs.finalizedHeightCorroboration.publicNodeFinalizedHash.toLowerCase(),
    obs.windowVerification.preRunBlock.blockHash.toLowerCase(),
    obs.windowVerification.scanFromBlock.blockHash.toLowerCase(),
    obs.windowVerification.scanToBlock.blockHash.toLowerCase(),
    obs.provisionalRecheckPair.eventBlock.blockHash.toLowerCase(),
    obs.provisionalRecheckPair.initialObservation.blockHash.toLowerCase(),
    obs.provisionalRecheckPair.linkedRecheck.blockHash.toLowerCase(),
    obs.provisionalRecheckPair.transactionHash.toLowerCase(),
    ...obs.verifiedPurchases.flatMap((p) => [p.transactionHash.toLowerCase(), p.blockHash.toLowerCase()]),
  ]);
  const found32ByteHex = obsRaw.match(/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g) ?? [];
  for (const h of found32ByteHex) {
    assert.ok(allowed32ByteHex.has(h.toLowerCase()), `Unexpected unredacted 32-byte hex (potential raw nonce leak): ${h}`);
  }

  // Distinct block verification (9 blocks)
  const verifiedBlocks = new Set<number>([
    obs.windowVerification.preRunBlock.height,
    obs.windowVerification.scanFromBlock.height,
    obs.windowVerification.scanToBlock.height,
    obs.provisionalRecheckPair.eventBlock.height,
    obs.provisionalRecheckPair.initialObservation.blockHeight,
    obs.provisionalRecheckPair.linkedRecheck.blockHeight,
    ...obs.verifiedPurchases.map((p) => p.blockNumber),
  ]);
  assert.equal(verifiedBlocks.size, exp.blocksVerified);

  // Window & balanceOf & eth_getLogs checks
  const w = obs.windowVerification;
  assert.equal(w.preRunBlock.height, exp.preRunBlock);
  assert.equal(w.scanFromBlock.height, exp.scanFromBlock);
  assert.equal(w.scanToBlock.height, exp.scanToBlock);
  assert.equal(w.scanToBlock.timestamp, exp.scanToBlockTimestamp);
  assert.ok(w.preRunBlock.height < w.scanFromBlock.height && w.scanFromBlock.height < w.scanToBlock.height);
  assert.equal(w.balanceDeltaRpcConsensusCount, exp.receiptRpcNodesAgreed);
  assert.equal(BigInt(w.balancePreBlockMicroUsdc) - BigInt(w.balanceEndBlockMicroUsdc), BigInt(exp.balanceDeltaMicroUsdc));
  assert.equal(w.balanceDeltaMicroUsdc, exp.balanceDeltaMicroUsdc);
  assert.equal(w.logScanScope.fromBlock, exp.scanFromBlock);
  assert.equal(w.logScanScope.toBlock, exp.scanToBlock);
  assert.equal(w.logScanScope.blocksCovered, exp.scanToBlock - exp.scanFromBlock + 1);
  assert.equal(w.logScanScope.outgoingUsdcTransferCount, exp.outgoingUsdcTransferCount);
  assert.equal(w.logScanScope.outgoingUsdcAuthUsedCount, exp.outgoingUsdcAuthUsedCount);
  assert.equal(w.logScanScope.outgoingUsdcAuthCanceledCount, exp.outgoingUsdcAuthCanceledCount);
  assert.equal(w.logScanScope.additionalOutgoingTransfers, exp.additionalOutgoingTransfers);
  assert.ok(w.logScanScope.limits.trim().length > 20);
  assert.equal(w.totalMicroUsdc, exp.totalMicroUsdc);
  assert.equal(w.totalUsdcDecimal, exp.totalUsdcDecimal);
  assert.ok(w.scanToBlock.height <= obs.finalizedHeightCorroboration.mainnetBaseOrgFinalizedHeight);
  assert.ok(w.scanToBlock.height <= obs.finalizedHeightCorroboration.publicNodeFinalizedHeight);
  assert.strictEqual(obs.finalizedHeightCorroboration.allObservedBlocksFinalizedAtRead, true);

  // All 5 purchases + calldata validBefore + 5 consumed originals + 4 unused replacement auths (publisher-reported expiry!)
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
    assert.equal(p.calldataSelector, '0xe3ee160e');
    assert.strictEqual(p.calldataDirectUsdcEip3009, true);
    assert.equal(p.originalValidBeforeSource, 'on-chain-calldata-verified');
    assert.ok(p.originalValidBeforeSec > p.blockTimestamp);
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
      assert.equal(rep.endBlockHeight, exp.scanToBlock);
      assert.equal(rep.endBlockTimestamp, exp.scanToBlockTimestamp);
      assert.equal(rep.rpcConsensusCount, exp.receiptRpcNodesAgreed);
      // Unused EIP-3009 signatures never hit the chain -> expiry & same-ID pairing MUST stay publisher-reported!
      assert.strictEqual(rep.signedValidBeforeSec, null);
      assert.equal(rep.replacementValidBeforeVerification, 'publisher-reported');
      assert.equal(rep.sameIdentifierAssociationVerification, 'publisher-reported');
      unusedRepCount += 1;
    }
  }
  assert.equal(consumedCount, exp.consumedOriginalAuthorizations);
  assert.equal(unusedRepCount, exp.unusedReplacementAuthorizationsAtEndBlock);
  assert.equal(sumMicro, BigInt(exp.totalMicroUsdc));

  // Provisional / recheck pair (75062819 -> 75062830 = +2s; 75062819 -> 75063154 = +67s)
  const pair = obs.provisionalRecheckPair;
  const p1 = obs.verifiedPurchases[0]!;
  assert.equal(pair.linkedPurchaseId, p1.id);
  assert.equal(pair.transactionHash, p1.transactionHash);
  assert.equal(pair.nonceSha256, p1.originalNonceSha256);
  assert.strictEqual(p1.originalNonceMatchesComment8066883076, true);
  assert.equal(pair.eventBlock.height, exp.provisionalEventBlock);
  assert.equal(pair.eventBlock.timestamp, exp.provisionalEventBlockTimestamp);
  assert.equal(pair.eventBlock.blockHash, p1.blockHash);
  assert.equal(pair.initialObservation.blockHeight, exp.provisionalInitialBlock);
  assert.equal(pair.initialObservation.blockTimestamp, exp.provisionalInitialBlockTimestamp);
  assert.equal(
    pair.initialObservation.blockTimestamp - pair.eventBlock.timestamp,
    pair.initialObservation.recomputedOffsetSeconds,
  );
  assert.equal(pair.initialObservation.recomputedOffsetSeconds, exp.provisionalInitialOffsetSec);
  assert.strictEqual(pair.initialObservation.strictMargin60Satisfied, false);
  assert.strictEqual(pair.initialObservation.provesChainFinality, false);
  assert.strictEqual(pair.initialObservation.preservedInHistory, true);
  assert.equal(pair.linkedRecheck.blockHeight, exp.provisionalRecheckBlock);
  assert.equal(pair.linkedRecheck.blockTimestamp, exp.provisionalRecheckBlockTimestamp);
  assert.ok(pair.eventBlock.height < pair.initialObservation.blockHeight);
  assert.ok(pair.initialObservation.blockHeight < pair.linkedRecheck.blockHeight);
  assert.equal(
    pair.linkedRecheck.blockTimestamp - pair.eventBlock.timestamp,
    pair.linkedRecheck.recomputedOffsetSeconds,
  );
  assert.equal(pair.linkedRecheck.recomputedOffsetSeconds, exp.provisionalRecheckOffsetSec);
  assert.strictEqual(pair.linkedRecheck.strictMargin60Satisfied, true);
  assert.strictEqual(pair.linkedRecheck.provesChainFinality, false);
  assert.strictEqual(pair.linkedRecheck.linkedToInitialObservation, true);
  assert.strictEqual(pair.readBesidePurchaseNotFromServiceReply, true);
  assert.ok(pair.historicalBlockDataCannotVerify.length >= 3);

  // Distinct denominators & zero new Agent OS live recovery runs
  const d = obs.distinctDenominators;
  assert.equal(d.publisherReportedTotalChecks, exp.publisherReportedTotalChecks);
  assert.equal(d.independentlyVerifiedPurchases, exp.purchaseCount);
  assert.equal(d.publisherReportedSecondSignatureReplayedAnswers, exp.publisherReportedSecondSignatureReplayedAnswers);
  assert.equal(d.independentlyVerifiedUnusedReplacementAuthReads, exp.unusedReplacementAuthorizationsAtEndBlock);
  assert.equal(d.provisionalRecheckObservationPairs, exp.provisionalRecheckObservationPairs);
  assert.equal(d.publisherReportedWrongNonceRefusedLive, exp.publisherReportedWrongNonceRefusedLive);
  assert.equal(d.agentOsIndependentLiveRecoveryRunsAdded, 0);
  assert.strictEqual(obs.publisherReportedBehaviors.reportedByPublisherNotIndependentlyObservedOnWire, true);

  // Strict claim separation & qualifications
  assert.equal(obs.qualifications.length, exp.qualificationsCount);
  assert.deepEqual(obs.qualifications, manifest.preservedQualifications);
  for (const k of [
    'nineBaseBlocksAndTimestampsVerifiedOnTwoRpcNodes',
    'fiveBaseReceiptsCalldataAndUsdcEventsVerifiedOnTwoRpcNodes',
    'total0034UsdcOutflowAndBalanceDeltaVerifiedOnTwoRpcNodes',
    'fiveConsumedOriginalAuthorizationsVerifiedOnTwoRpcNodes',
    'fourReplacementAuthorizationStatesFalseAtBlock75064754VerifiedOnTwoRpcNodes',
    'provisionalRecheck2sAnd67sBlockArithmeticVerified',
    'zeroAdditionalOutgoingUsdcTransfersInScanWindowVerifiedOnOneRpcNode',
    'walletAddressesAndRawNoncesRedacted',
  ]) {
    assert.strictEqual(manifest.claimSeparation[k], true, `claimSeparation.${k} must be true`);
  }
  for (const k of [
    'rpcBackendIndependenceProvenByHostnames',
    'replacementSignedValidBeforeIndependentlyVerifiedOnChain',
    'replacementSameIdentifierAssociationIndependentlyVerifiedOnChain',
    'publisherReportedWireHeadersAndApplicationBehaviorsObservedByAgentOs',
    'protocolFinalityEstablishedBy67sMargin',
    'agentOsLiveRecoveryRunsAdded',
  ]) {
    assert.strictEqual(manifest.claimSeparation[k], false, `claimSeparation.${k} must be false`);
  }
}

export function verifyBaseDec25EvidenceFixture(): {
  verifiedChecks: string[];
  negativeControlsPassed: string[];
  counts: {
    blocksVerified: number;
    purchasesVerified: number;
    consumedOriginalAuthorizations: number;
    unusedReplacementAuthsAtEndBlock: number;
    totalMicroUsdc: string;
    additionalOutgoingTransfers: number;
    provisionalInitialOffsetSec: number;
    provisionalRecheckOffsetSec: number;
    receiptRpcNodesAgreed: number;
    qualifications: number;
  };
  claimSeparation: Record<string, boolean>;
} {
  const verifiedChecks: string[] = [];
  const negativeControlsPassed: string[] = [];

  const manifest = JSON.parse(readUtf8Lf(new URL('manifest.json', EVIDENCE_DIR))) as BaseDec25Manifest;
  assert.equal(manifest.schema, 'agent-os-x402-base-dec25-round-observations/v1');
  assert.equal(manifest.evidenceClassification.executionMode, 'captured-public-evidence');
  assert.equal(manifest.evidenceClassification.countsTowardIndependentRecoveryRuns, false);
  assert.equal(manifest.evidenceClassification.countedAsAgentOsResult, false);
  assert.equal(manifest.evidenceClassification.additionalLiveRecoveryCases, 0);

  for (const [filename, expected] of Object.entries(manifest.files)) {
    const raw = Buffer.from(readUtf8Lf(new URL(filename, EVIDENCE_DIR)), 'utf8');
    assert.equal(raw.byteLength, expected.bytes, `${filename} byte length mismatch`);
    assert.equal(sha256Hex(raw), expected.sha256, `${filename} SHA-256 mismatch`);
  }
  verifiedChecks.push('manifest-sha256-and-byte-integrity');

  const obsRaw = readUtf8Lf(new URL('observations.json', EVIDENCE_DIR));
  const obs = JSON.parse(obsRaw) as BaseDec25Observations;
  validateBaseDec25Records(obsRaw, obs, manifest);
  verifiedChecks.push('redaction-no-raw-addresses-or-nonces');
  verifiedChecks.push('all-9-blocks-and-5-receipts-with-calldata-verified');
  verifiedChecks.push('total-0034-usdc-and-two-node-balance-delta-verified');
  verifiedChecks.push('5-consumed-originals-and-4-unused-replacements-with-publisher-reported-expiry');
  verifiedChecks.push('provisional-2s-and-recheck-67s-arithmetic-verified');
  verifiedChecks.push('distinct-denominators-and-7-qualifications-preserved');

  // Negative Control 1: Tampered purchase transfer value breaks 0.034 USDC total
  {
    const tampered = structuredClone(obs);
    tampered.verifiedPurchases[0]!.transferValueMicroUsdc = '2000';
    assert.throws(() => validateBaseDec25Records(obsRaw, tampered, manifest));
    negativeControlsPassed.push('nc-tampered-usdc-total-rejected');
  }
  // Negative Control 2: Extra outgoing transfer in scan window rejected
  {
    const tampered = structuredClone(obs);
    tampered.windowVerification.logScanScope.additionalOutgoingTransfers = 1;
    assert.throws(() => validateBaseDec25Records(obsRaw, tampered, manifest));
    negativeControlsPassed.push('nc-additional-outgoing-transfer-rejected');
  }
  // Negative Control 3: Consumed replacement authorization at end block rejected
  {
    const tampered = structuredClone(obs);
    tampered.verifiedPurchases[0]!.replacementAuthorization!.authorizationStateAtEndBlock = true;
    assert.throws(() => validateBaseDec25Records(obsRaw, tampered, manifest));
    negativeControlsPassed.push('nc-consumed-replacement-authorization-rejected');
  }
  // Negative Control 4: Promoting unverified replacement validBefore to chain-verified rejected
  {
    const tampered = structuredClone(obs);
    tampered.verifiedPurchases[0]!.replacementAuthorization!.replacementValidBeforeVerification = 'on-chain-verified';
    assert.throws(() => validateBaseDec25Records(obsRaw, tampered, manifest));
    negativeControlsPassed.push('nc-unverified-replacement-expiry-promotion-rejected');
  }
  // Negative Control 5: Leaked unredacted wallet address OR raw 32-byte nonce rejected
  {
    const leakedAddr = obsRaw + '\n"leaked":"0x1111111111111111111111111111111111111111"';
    assert.throws(() => validateBaseDec25Records(leakedAddr, obs, manifest));
    const leakedNonce = obsRaw + '\n"leakedNonce":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"';
    assert.throws(() => validateBaseDec25Records(leakedNonce, obs, manifest));
    negativeControlsPassed.push('nc-unredacted-address-and-raw-nonce-leak-rejected');
  }
  // Negative Control 6: Tampered provisional/recheck offset arithmetic (2s / 67s) or claiming finality rejected
  {
    const tamperedOffset = structuredClone(obs);
    tamperedOffset.provisionalRecheckPair.linkedRecheck.recomputedOffsetSeconds = 60;
    assert.throws(() => validateBaseDec25Records(obsRaw, tamperedOffset, manifest));
    const tamperedFinality = structuredClone(obs);
    tamperedFinality.provisionalRecheckPair.linkedRecheck.provesChainFinality = true;
    assert.throws(() => validateBaseDec25Records(obsRaw, tamperedFinality, manifest));
    negativeControlsPassed.push('nc-tampered-provisional-offset-and-finality-claim-rejected');
  }
  // Negative Control 7: Claiming two public hostnames prove backend independence rejected
  {
    const tamperedInd = structuredClone(obs);
    tamperedInd.rpcLimitations.hostnameDifferenceProvesBackendIndependence = true;
    assert.throws(() => validateBaseDec25Records(obsRaw, tamperedInd, manifest));
    negativeControlsPassed.push('nc-hostname-proves-independence-claim-rejected');
  }
  // Negative Control 8: Counting Agent OS live recovery runs or conflating publisher wire behavior rejected
  {
    const tamperedCount = structuredClone(obs);
    tamperedCount.distinctDenominators.agentOsIndependentLiveRecoveryRunsAdded = 1;
    assert.throws(() => validateBaseDec25Records(obsRaw, tamperedCount, manifest));
    const tamperedManifest = structuredClone(manifest);
    tamperedManifest.claimSeparation.publisherReportedWireHeadersAndApplicationBehaviorsObservedByAgentOs = true;
    assert.throws(() => validateBaseDec25Records(obsRaw, obs, tamperedManifest));
    negativeControlsPassed.push('nc-conflated-publisher-behavior-or-agent-os-count-rejected');
  }

  return {
    verifiedChecks,
    negativeControlsPassed,
    counts: {
      blocksVerified: manifest.expectedValues.blocksVerified,
      purchasesVerified: obs.verifiedPurchases.length,
      consumedOriginalAuthorizations: manifest.expectedValues.consumedOriginalAuthorizations,
      unusedReplacementAuthsAtEndBlock: manifest.expectedValues.unusedReplacementAuthorizationsAtEndBlock,
      totalMicroUsdc: manifest.expectedValues.totalMicroUsdc,
      additionalOutgoingTransfers: manifest.expectedValues.additionalOutgoingTransfers,
      provisionalInitialOffsetSec: manifest.expectedValues.provisionalInitialOffsetSec,
      provisionalRecheckOffsetSec: manifest.expectedValues.provisionalRecheckOffsetSec,
      receiptRpcNodesAgreed: manifest.expectedValues.receiptRpcNodesAgreed,
      qualifications: obs.qualifications.length,
    },
    claimSeparation: manifest.claimSeparation,
  };
}

const isDirect = process.argv[1]?.replace(/\\/g, '/').endsWith('verify-x402-base-dec25-evidence.ts');
if (isDirect) {
  const res = verifyBaseDec25EvidenceFixture();
  console.log(JSON.stringify(res, null, 2));
  console.log(
    `PASS Base Mainnet Dec 25 round offline evidence: ${res.counts.blocksVerified} blocks, ${res.counts.purchasesVerified} receipts (${res.counts.totalMicroUsdc} micro-USDC, 0 extra transfers), ${res.counts.consumedOriginalAuthorizations} consumed originals, ${res.counts.unusedReplacementAuthsAtEndBlock} unused replacement auths (publisher-reported expiry), provisional ${res.counts.provisionalInitialOffsetSec}s->${res.counts.provisionalRecheckOffsetSec}s, ${res.negativeControlsPassed.length} negative controls passed (countsTowardIndependentRecoveryRuns=false, additionalLiveRecoveryCases=0).`,
  );
}
