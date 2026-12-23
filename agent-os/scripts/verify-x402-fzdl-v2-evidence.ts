// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Offline historical FZDL v2 delivery-anchor verification module (x402#4774).
 *
 * Replays Astra's independently captured 22/23 December 2026 public observations for
 * Fizzl's FZDL v2 Concordium Mainnet anchor, ML-DSA-65 (FIPS-204) cosignature, key
 * continuity against the 19 December FZTI v4 fixture, and supplemental Base snapshot.
 *
 * Strict scope boundary:
 *  - Zero network calls, zero wallet keys, zero live payments.
 *  - Verifies the published delivery record, Merkle root, registration, signature,
 *    key continuity, and on-chain commitment.
 *  - Explicitly keeps delivery-record verification SEPARATE from payment settlement,
 *    buyer receipt / body fidelity, execution count, entitlement, and recovery claims.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  PQ_ATTESTATION_ARTIFACT_DOMAIN_PREFIX,
  PQ_COSIGNATURE_DOMAIN_PREFIX,
  PQ_COSIGNATURE_INVALID_CODE,
  PQ_DIGEST_BINDING_MISMATCH_CODE,
  PQ_DOWNGRADE_REJECTED_CODE,
  UNTRUSTED_PQ_SIGNER_CODE,
  verifyPqArtifactCosignature,
  type PqArtifactCosignatureEnvelope,
} from '@agent-os-protocol/protocol-core';
import {
  createMlDsa65Provider,
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
} from '@agent-os-protocol/pq-crypto';

const EVIDENCE_DIR = new URL('../../spec/conformance/evidence/fzdl-v2-2026-12-22/', import.meta.url);
const HIST_FZTI_FIXTURE = new URL('../../spec/v1.2/vectors/fizzl-fzti-v4-2026-12-19.json', import.meta.url);

const readUtf8Lf = (url: URL): string => readFileSync(url, 'utf8').replace(/\r\n/g, '\n');
const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

function decodeCanonicalBase64Url(value: string, expectedBytes: number): Buffer {
  const bytes = Buffer.from(value, 'base64url');
  assert.equal(bytes.length, expectedBytes, `Expected ${expectedBytes} bytes, got ${bytes.length}`);
  assert.equal(bytes.toString('base64url'), value, 'Expected canonical unpadded base64url');
  return bytes;
}

function decodeCborTextRegisterData(hex: string): Record<string, unknown> {
  const buf = Buffer.from(hex, 'hex');
  assert.ok(buf.length >= 3, 'RegisterData CBOR buffer too short');
  assert.equal(buf[0], 0x78, 'Expected 1-byte length CBOR text string major type 0x78');
  assert.equal(buf[1], buf.length - 2, 'CBOR text length byte must match remaining payload bytes');
  const jsonText = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(2));
  return JSON.parse(jsonText) as Record<string, unknown>;
}

function computeFzdlLeaf(key: string, record: Record<string, unknown>): string {
  // Preserve exact property order of the returned record object — field order is part of the commitment.
  const payload = Buffer.from(JSON.stringify([key, record]), 'utf8');
  return sha256Hex(Buffer.concat([Buffer.of(0x00), payload]));
}

function computeOnChainPqCommitment(rootHex: string, signatureBytes: Buffer): string {
  assert.match(rootHex, /^[0-9a-f]{64}$/);
  return sha256Hex(Buffer.concat([Buffer.from(rootHex, 'hex'), signatureBytes]));
}

interface FzdlManifest {
  schema: string;
  evidenceClassification: {
    executionMode: string;
    evidenceSource: string;
    countsTowardIndependentRecoveryRuns: boolean;
  };
  historicalContinuityPin: {
    historicalTx: string;
    expectedPublicKeySha256: string;
    expectedSender: string;
  };
  expectedAnchors: {
    concordiumGenesis: string;
    concordiumTx: string;
    concordiumBlock: string;
    concordiumBlockHeight: number;
    day: string;
    fzdlVersion: number;
    recordVersion: number;
    recordCount: number;
    recordKey: string;
    leafAndRootSha256: string;
    onChainPqCommitmentSha256: string;
    reportedAnswerBodySha256: string;
    mlDsa65Algorithm: string;
    mlDsa65NistFips: string;
    mlDsa65DomainPrefix: string;
    publicKeyBytes: number;
    signatureBytes: number;
    supplementalBaseTx: string;
    supplementalBaseChainId: number;
    supplementalBaseHeight: number;
  };
  claimSeparation: Record<string, boolean>;
  files: Record<string, { sha256: string; bytes: number }>;
}

interface RecordSnapshot {
  key: string;
  record: {
    v: number;
    day: string;
    at: string;
    network: string;
    tx: string | null;
    seller_tx: string;
    fingerprint: string;
    resource_sha256: string;
    status: number;
    body_sha256: string;
    jev: { verdict: string; p: number; by: string; q: string };
  };
  leaf: string;
  path: unknown[];
  root: string;
  day: string;
  count: number;
  root_final: boolean;
  anchor: {
    network: string;
    tx: string;
    time: string;
    root: string;
    records: number;
    matches: boolean;
  };
}

interface PqSnapshot {
  kind: string;
  day: string;
  root: string;
  tx: string;
  pq_cosignature: PqArtifactCosignatureEnvelope & { keyId: string };
  on_chain: { version: number; pq: string; binds: boolean };
}

interface ChainSnapshot {
  genesis: string;
  current: {
    tx: string;
    block: string;
    height: number;
    slotTime: string;
    sender: string;
    finalized: boolean;
    type: string;
    registeredHex: string;
    payload: Record<string, unknown>;
  };
  previous: {
    tx: string;
    sender: string;
    finalized: boolean;
    type: string;
    registeredHex: string;
    payload: Record<string, unknown>;
  };
}

interface BaseSnapshot {
  transactionHash: string;
  status: string;
  chainId: number;
  height: number;
  finalizedHeightAtRead: number;
}

export async function verifyFzdlV2HistoricalFixture(): Promise<{
  verifiedChecks: string[];
  negativeControlsPassed: string[];
  claimSeparation: Record<string, boolean>;
}> {
  const verifiedChecks: string[] = [];
  const negativeControlsPassed: string[] = [];

  const manifest = JSON.parse(readUtf8Lf(new URL('manifest.json', EVIDENCE_DIR))) as FzdlManifest;
  assert.equal(manifest.schema, 'agent-os-x402-fzdl-v2-historical-evidence/v1');
  assert.equal(manifest.evidenceClassification.executionMode, 'captured-public-evidence');
  assert.equal(manifest.evidenceClassification.countsTowardIndependentRecoveryRuns, false);

  // 1. Verify manifest checksums for all 4 offline evidence files
  for (const [filename, expected] of Object.entries(manifest.files)) {
    const raw = Buffer.from(readUtf8Lf(new URL(filename, EVIDENCE_DIR)), 'utf8');
    assert.equal(raw.byteLength, expected.bytes, `${filename} byte length mismatch`);
    assert.equal(sha256Hex(raw), expected.sha256, `${filename} SHA-256 mismatch`);
  }
  verifiedChecks.push('manifest-sha256-integrity');

  const proof = JSON.parse(readUtf8Lf(new URL('record.json', EVIDENCE_DIR))) as RecordSnapshot;
  const pq = JSON.parse(readUtf8Lf(new URL('pq.json', EVIDENCE_DIR))) as PqSnapshot;
  const chain = JSON.parse(readUtf8Lf(new URL('concordium-read.json', EVIDENCE_DIR))) as ChainSnapshot;
  const base = JSON.parse(readUtf8Lf(new URL('base-read.json', EVIDENCE_DIR))) as BaseSnapshot;
  const histFzti = JSON.parse(readUtf8Lf(HIST_FZTI_FIXTURE)) as {
    registerData: { tx: string; dataHex: string };
    anchor: { pq_cosignature: PqArtifactCosignatureEnvelope & { keyId: string } };
  };

  const exp = manifest.expectedAnchors;

  // 2. Verify Concordium Mainnet RegisterData CBOR framing & snapshot finality
  assert.equal(chain.genesis, exp.concordiumGenesis);
  assert.equal(chain.current.tx, exp.concordiumTx);
  assert.equal(chain.current.block, exp.concordiumBlock);
  assert.equal(chain.current.height, exp.concordiumBlockHeight);
  assert.equal(chain.current.finalized, true);
  assert.equal(chain.current.type, 'registerData');
  const decodedCurrent = decodeCborTextRegisterData(chain.current.registeredHex);
  assert.deepEqual(decodedCurrent, chain.current.payload);
  assert.equal(decodedCurrent.FZDL, exp.fzdlVersion);
  assert.equal(decodedCurrent.index, 'Fizzl deliveries');
  assert.equal(decodedCurrent.day, exp.day);
  assert.equal(decodedCurrent.records, exp.recordCount);
  assert.equal(decodedCurrent.root, exp.leafAndRootSha256);
  assert.equal(decodedCurrent.pq, exp.onChainPqCommitmentSha256);
  verifiedChecks.push('concordium-cbor-registerdata-and-finality');

  // 3. Verify historical FZTI v4 sender & raw RegisterData continuity
  assert.equal(chain.previous.tx, manifest.historicalContinuityPin.historicalTx);
  assert.equal(chain.previous.tx, histFzti.registerData.tx);
  assert.equal(chain.previous.registeredHex, histFzti.registerData.dataHex);
  assert.equal(chain.previous.finalized, true);
  assert.equal(chain.previous.type, 'registerData');
  const decodedPrev = decodeCborTextRegisterData(chain.previous.registeredHex);
  assert.equal(decodedPrev.FZTI, 4);
  assert.equal(chain.current.sender, manifest.historicalContinuityPin.expectedSender);
  assert.equal(chain.current.sender, chain.previous.sender);
  verifiedChecks.push('historical-sender-and-fzti-v4-continuity');

  // 4. Verify FZDL record, exact field order, single-leaf Merkle root, empty path, count=1, day=2026-12-22
  assert.equal(proof.key, exp.recordKey);
  assert.equal(proof.record.fingerprint, exp.recordKey);
  assert.equal(proof.record.v, exp.recordVersion);
  assert.equal(proof.record.day, exp.day);
  assert.equal(proof.day, exp.day);
  assert.equal(proof.count, exp.recordCount);
  assert.equal(proof.anchor.records, exp.recordCount);
  assert.deepEqual(proof.path, []);
  assert.equal(proof.record.status, 200);
  assert.equal(proof.record.body_sha256, exp.reportedAnswerBodySha256);
  assert.equal(proof.record.tx, null);
  assert.equal(proof.anchor.network, 'ccd:' + exp.concordiumGenesis.slice(0, 32));
  assert.equal(proof.anchor.tx, exp.concordiumTx);
  assert.equal(proof.anchor.time, chain.current.slotTime);

  const computedLeaf = computeFzdlLeaf(proof.key, proof.record as unknown as Record<string, unknown>);
  assert.equal(computedLeaf, exp.leafAndRootSha256);
  assert.equal(proof.leaf, computedLeaf);
  assert.equal(proof.root, computedLeaf);
  assert.equal(proof.anchor.root, computedLeaf);
  assert.equal(pq.root, computedLeaf);
  assert.equal(pq.pq_cosignature.classicalPayloadDigest, computedLeaf);
  verifiedChecks.push('record-order-and-merkle-root');

  // 5. Verify ML-DSA-65 (FIPS-204) signature, key continuity, and on-chain pq commitment
  assert.equal(pq.kind, 'delivery');
  assert.equal(pq.day, exp.day);
  assert.equal(pq.tx, exp.concordiumTx);
  assert.equal(pq.on_chain.version, exp.fzdlVersion);
  assert.equal(pq.on_chain.pq, exp.onChainPqCommitmentSha256);
  assert.equal(pq.on_chain.binds, true);

  const cosig = pq.pq_cosignature;
  assert.equal(cosig.algorithm, exp.mlDsa65Algorithm);
  assert.equal(cosig.nistFips, exp.mlDsa65NistFips);
  assert.equal(cosig.domainPrefix, exp.mlDsa65DomainPrefix);
  assert.equal(cosig.domainPrefix, PQ_ATTESTATION_ARTIFACT_DOMAIN_PREFIX);

  const pkBytes = decodeCanonicalBase64Url(cosig.publicKeyBase64Url, ML_DSA_65_PUBLIC_KEY_BYTES);
  const sigBytes = decodeCanonicalBase64Url(cosig.signatureBase64Url, ML_DSA_65_SIGNATURE_BYTES);
  assert.equal(pkBytes.length, exp.publicKeyBytes);
  assert.equal(sigBytes.length, exp.signatureBytes);

  const pkSha256 = sha256Hex(pkBytes);
  assert.equal(pkSha256, manifest.historicalContinuityPin.expectedPublicKeySha256);
  assert.equal(pkSha256, cosig.keyId);
  assert.equal(pkSha256, histFzti.anchor.pq_cosignature.keyId);
  assert.equal(cosig.publicKeyBase64Url, histFzti.anchor.pq_cosignature.publicKeyBase64Url);

  const recomputedPqCommitment = computeOnChainPqCommitment(computedLeaf, sigBytes);
  assert.equal(recomputedPqCommitment, exp.onChainPqCommitmentSha256);
  assert.equal(recomputedPqCommitment, decodedCurrent.pq);

  const pqProvider = createMlDsa65Provider();
  const policy = {
    pqProvider,
    productionMode: true,
    requirePq: true,
    trustedPqKeyHashes: [manifest.historicalContinuityPin.expectedPublicKeySha256],
  };
  const verifyCosig = (env: PqArtifactCosignatureEnvelope | undefined, opts = policy) =>
    verifyPqArtifactCosignature(computedLeaf, PQ_ATTESTATION_ARTIFACT_DOMAIN_PREFIX, env, opts);

  const verified = await verifyCosig(cosig);
  assert.equal(verified.valid, true, verified.reason);
  assert.equal(verified.pqVerified, true);
  assert.equal(verified.pqKeySha256, pkSha256);
  // Direct low-level provider check as well
  assert.equal(pqProvider.verify(Buffer.from(PQ_ATTESTATION_ARTIFACT_DOMAIN_PREFIX + computedLeaf, 'utf8'), sigBytes, pkBytes), true);
  verifiedChecks.push('ml-dsa-65-signature-key-continuity-and-pq-commitment');

  // 6. Verify supplemental Base read snapshot WITHOUT asserting buyer payment or causal link
  assert.equal(proof.record.network, 'eip155:8453');
  assert.equal(base.chainId, exp.supplementalBaseChainId);
  assert.equal(base.transactionHash, exp.supplementalBaseTx);
  assert.equal(base.transactionHash, proof.record.seller_tx);
  assert.equal(base.status, '0x1');
  assert.equal(base.height, exp.supplementalBaseHeight);
  assert.ok(base.height <= base.finalizedHeightAtRead);
  verifiedChecks.push('supplemental-base-tx-corroborated-only');

  // 7. Strict Claim Separation Checks
  assert.equal(manifest.claimSeparation.deliveryRecordAndInclusionVerified, true);
  assert.equal(manifest.claimSeparation.paymentSettlementEstablished, false);
  assert.equal(manifest.claimSeparation.buyerReceiptOrBodyFidelityEstablished, false);
  assert.equal(manifest.claimSeparation.buyerEntitlementGranted, false);
  assert.equal(manifest.claimSeparation.handlerExecutionCountEstablished, false);
  assert.equal(manifest.claimSeparation.recoveryOrRefundEstablished, false);
  assert.equal(manifest.claimSeparation.linkedToAgentOsFizzlTestnetRun, false);
  verifiedChecks.push('strict-claim-separation');

  // 8. Negative Controls (9 distinct adversarial / tamper mutations)
  // NC-1: Modified body_sha256 changes leaf and fails signature
  const modifiedBodyLeaf = computeFzdlLeaf(proof.key, { ...proof.record, body_sha256: '00'.repeat(32) });
  assert.notEqual(modifiedBodyLeaf, computedLeaf);
  const nc1 = await verifyPqArtifactCosignature(modifiedBodyLeaf, PQ_ATTESTATION_ARTIFACT_DOMAIN_PREFIX, cosig, policy);
  assert.equal(nc1.valid, false);
  assert.equal(nc1.code, PQ_DIGEST_BINDING_MISMATCH_CODE);
  negativeControlsPassed.push('nc-modified-body-digest-rejected');

  // NC-2: Reordered record fields (lexicographically sorted keys) change leaf
  const sortedEntries = Object.entries(proof.record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const reorderedRecord = Object.fromEntries(sortedEntries);
  assert.notEqual(computeFzdlLeaf(proof.key, reorderedRecord), computedLeaf);
  negativeControlsPassed.push('nc-reordered-record-fields-rejected');

  // NC-3: Altered ML-DSA-65 signature byte fails signature verification AND changes on-chain pq commitment
  const tamperedSig = Buffer.from(sigBytes);
  tamperedSig[0] ^= 0x01;
  assert.notEqual(computeOnChainPqCommitment(computedLeaf, tamperedSig), exp.onChainPqCommitmentSha256);
  const nc3 = await verifyCosig({ ...cosig, signatureBase64Url: tamperedSig.toString('base64url') });
  assert.equal(nc3.valid, false);
  assert.equal(nc3.code, PQ_COSIGNATURE_INVALID_CODE);
  negativeControlsPassed.push('nc-tampered-signature-and-pq-commitment-rejected');

  // NC-4: Wrong / untrusted public key rejected
  const nc4 = await verifyCosig(cosig, { ...policy, trustedPqKeyHashes: ['ff'.repeat(32)] });
  assert.equal(nc4.valid, false);
  assert.equal(nc4.code, UNTRUSTED_PQ_SIGNER_CODE);
  negativeControlsPassed.push('nc-untrusted-key-rejected');

  // NC-5: Wrong domain prefix rejected
  const nc5 = await verifyCosig({ ...cosig, domainPrefix: PQ_COSIGNATURE_DOMAIN_PREFIX });
  assert.equal(nc5.valid, false);
  assert.equal(nc5.code, PQ_COSIGNATURE_INVALID_CODE);
  negativeControlsPassed.push('nc-wrong-domain-prefix-rejected');

  // NC-6: Downgrade / missing PQ cosignature rejected
  const nc6 = await verifyCosig(undefined);
  assert.equal(nc6.valid, false);
  assert.equal(nc6.code, PQ_DOWNGRADE_REJECTED_CODE);
  negativeControlsPassed.push('nc-downgrade-rejected');

  // NC-7: Wrong anchor kind (`trust` / `FZTI` presented as `delivery` / `FZDL`) rejected
  const checkAnchorFamily = (kind: string, decoded: Record<string, unknown>, day: string, count: number, pathLen: number): boolean =>
    kind === 'delivery' &&
    decoded.FZDL === 2 &&
    decoded.index === 'Fizzl deliveries' &&
    decoded.day === day &&
    decoded.records === count &&
    (count === 1 ? pathLen === 0 : pathLen > 0);
  assert.equal(checkAnchorFamily('delivery', decodedCurrent, '2026-12-22', 1, 0), true);
  assert.equal(checkAnchorFamily('trust', decodedPrev, '2026-12-19', 133830, 0), false);
  assert.equal(checkAnchorFamily('delivery', decodedPrev, '2026-12-22', 1, 0), false);
  negativeControlsPassed.push('nc-wrong-anchor-kind-rejected');

  // NC-8: Bad record count or changed day rejected
  assert.equal(checkAnchorFamily('delivery', { ...decodedCurrent, records: 2 }, '2026-12-22', 2, 0), false);
  assert.equal(checkAnchorFamily('delivery', { ...decodedCurrent, day: '2026-12-23' }, '2026-12-22', 1, 0), false);
  negativeControlsPassed.push('nc-bad-count-and-changed-day-rejected');

  // NC-9: Valid FZDL v2 proof presented WITHOUT buyer entitlement grants ZERO access, ZERO settlement, ZERO recovery credit
  const evaluateRetrievalWithDeliveryProofOnly = (input: {
    deliveryProofVerified: boolean;
    entitledBuyerAuthenticated: boolean;
    settlementVerified: boolean;
  }) => {
    if (!input.entitledBuyerAuthenticated) {
      return { status: 404, error: 'recovery_not_found', artifactDisclosed: false, recoveryCredited: false };
    }
    if (!input.settlementVerified) {
      return { status: 503, error: 'payment_unresolved', artifactDisclosed: false, recoveryCredited: false };
    }
    return { status: 200, error: null, artifactDisclosed: true, recoveryCredited: true };
  };
  const unentitled = evaluateRetrievalWithDeliveryProofOnly({
    deliveryProofVerified: true,
    entitledBuyerAuthenticated: false,
    settlementVerified: false,
  });
  assert.deepEqual(unentitled, { status: 404, error: 'recovery_not_found', artifactDisclosed: false, recoveryCredited: false });
  const deliveryWithoutSettlement = evaluateRetrievalWithDeliveryProofOnly({
    deliveryProofVerified: true,
    entitledBuyerAuthenticated: true,
    settlementVerified: false,
  });
  assert.deepEqual(deliveryWithoutSettlement, { status: 503, error: 'payment_unresolved', artifactDisclosed: false, recoveryCredited: false });
  negativeControlsPassed.push('nc-valid-proof-without-entitlement-or-settlement-rejected');

  return {
    verifiedChecks,
    negativeControlsPassed,
    claimSeparation: manifest.claimSeparation,
  };
}

const isDirect = process.argv[1]?.replace(/\\/g, '/').endsWith('verify-x402-fzdl-v2-evidence.ts');
if (isDirect) {
  const res = await verifyFzdlV2HistoricalFixture();
  console.log(JSON.stringify({
    suite: 'verify-x402-fzdl-v2-evidence',
    executionMode: 'captured-public-evidence',
    evidenceSource: 'independent-verification-of-first-party-published-record',
    verifiedChecks: res.verifiedChecks.length,
    negativeControlsPassed: res.negativeControlsPassed.length,
    claimSeparation: res.claimSeparation,
  }));
  console.log(
    `PASS FZDL v2 historical offline verification: ${res.verifiedChecks.length} checks + ${res.negativeControlsPassed.length} negative controls (delivery record verified; settlement, buyer receipt, execution count, and recovery remain separately unverified).`,
  );
}
