// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Expectation-driven conformance verifier for `spec/conformance/x402-delivery-recovery-4774-vectors.json`
 * (proposed x402 asynchronous delivery-recovery profile, x402-foundation/x402#4774).
 *
 * - Vectors tagged `executable-all` or `executable-ts` execute against production
 *   `concordium-commerce` + `lobby-server` modules, driven directly from the JSON pack's
 *   `expected` fields and verified by mutation-negative controls.
 * - Vectors tagged `proposed-adapter` execute inside an explicit proposed scheme adapter
 *   harness (separate digest recomputation + Ed25519 signature verification + proposed
 *   `(merchantScope, paymentIdentifier)` conflict store) and are NEVER counted as live
 *   HTTP runtime passes.
 * - Rows tagged `planned` (e.g. independent Hedera validation) have their fixture
 *   structure validated and are reported separately as `planned` (never passed).
 */

import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { AccountAddress, buildAccountSigner, signMessage } from '@concordium/web-sdk';
import {
  AuthoritativeOrderEngine,
  DevicePairingStore,
  SPEND_CONTROL_POLICY_SCHEMA,
  X402ServiceMarketplaceStore,
  computeCanonicalX402RequestDigest,
  computeSpendControlPolicyDigest,
  encodeX402PaymentHeader,
  generatePairedDeviceKeyPair,
  parseStrictIJsonObject,
  type SignedSpendControlPolicy,
  type SpendControlPolicyPayload,
} from '../../packages/concordium-commerce/dist/index.js';
import { InMemoryLobbyStore } from '../../packages/lobby-server/dist/store.js';
import { startLobbyServer } from '../../packages/lobby-server/dist/server.js';
import { issueSessionToken } from '../../packages/lobby-server/dist/auth/identityProof.js';
import { setProviderKey } from '../../packages/lobby-server/dist/providers/key-custody.js';
import { HostedTreasuryWorker } from '../../packages/lobby-server/dist/hosted/hosted-treasury-worker.js';
import { HostedTaskRunner } from '../../packages/lobby-server/dist/hosted/hosted-task-runner.js';
import {
  checkMarket,
  decodeReply,
  partitionError,
  reportPartition,
  verifyPartitionVectors,
  verifyWireRefusal,
  type ObservationPack,
} from './x402-recovery-observations.js';

type ExecutionStatus = 'executable-all' | 'executable-ts' | 'proposed-adapter' | 'planned';

interface SchemeAdapterSpec {
  scheme: string;
  network?: string;
  signatureAlgorithm: string;
  digestAlgorithm: string;
  preimageEncoding?: string;
  domainSeparator: string;
  excludedFieldsFromPreimage: string[];
  publicTestKeyHex: string;
  verifiedPayer: string;
  changedSignedField?: string;
}

interface DeliveryRecoveryVectorPack {
  schema: string;
  referenceCommit: string;
  protocolSpecification: {
    evaluationOrder: string[];
    evaluationOrderRule: string;
    layerBoundary: {
      settlementRecovery3848: {
        source: string;
        owns: string[];
        transitionToDeliveryRecoveryRequiresConfirmedSettlement: boolean;
      };
      deliveryRecovery4774: {
        source: string;
        owns: string[];
        requiresIndependentlyEstablishedPayment: boolean;
      };
      escrowAndIndependentEvaluation: {
        owns: string[];
        criteriaHashMustBeCommittedBeforePayment: boolean;
        outsideDeliveryRecoveryExtension: boolean;
      };
    };
    evidenceSeparation: {
      requestTerms: string;
      credentialIdentity: string;
      settlementReference: string;
    };
    errorCodeTable: Array<{
      canonicalError: string;
      layer?: string;
      compatibilityOnly?: boolean;
      proposedCanonicalError?: string;
      proposedHttpStatus: number;
      retryAfterPolicy?: string;
      retryAfterWhenReconciliationRequired?: string;
      expectedClientBehavior?: string;
      proposedBindingField?: string;
      proposedBindingFields?: string[];
      neverDiscloseStoredValue?: boolean;
      legacyRuntimeCode: string;
      legacyRuntimeHttpStatus: number | string;
    }>;
  };
  runnerCoverageDeclaration: Record<string, string>;
  clientObservations: ObservationPack;
  canonicalRequestDigests: {
    valid: Array<{
      id: string;
      executionStatus: ExecutionStatus;
      rawInputs: string[];
      isEmptyPoll: boolean;
      expectedCanonicalJson: string;
      expectedDigest: string;
      distinctFromRawInput?: string;
      distinctExpectedDigest?: string;
    }>;
    invalidRawBodies: Array<{
      id: string;
      executionStatus: ExecutionStatus;
      rawBody: string;
      expectedErrorKind: string;
      expectedHttpStatus: number;
    }>;
  };
  recoveryBindingAndConflict: {
    vectors: Array<{
      id: string;
      executionStatus: ExecutionStatus;
      merchantScope?: string;
      schemeAdapter?: SchemeAdapterSpec;
      stored: Record<string, unknown>;
      recoveryRequest: Record<string, unknown>;
      expected: Record<string, unknown>;
    }>;
  };
  recoveryPrivacyAndEntitlement: {
    vectors: Array<{
      id: string;
      executionStatus: ExecutionStatus;
      preconditions?: Record<string, unknown>;
      probePair?: Record<string, unknown>;
      cases?: Array<Record<string, unknown>>;
      expected?: Record<string, unknown>;
    }>;
  };
  deliveryLeaseAndArtifactRace: {
    vectors: Array<{
      id: string;
      executionStatus: ExecutionStatus;
      expected: Record<string, unknown>;
    }>;
  };
  refundTwoPhaseAndIdempotency: {
    vectors: Array<{
      id: string;
      executionStatus: ExecutionStatus;
      initialRefundIdempotencyKey?: string;
      retrySuppliedRefundIdempotencyKey?: string;
      cases?: Array<Record<string, unknown>>;
      expected?: Record<string, unknown>;
    }>;
  };
  postDeliveryArtifactRepair: {
    vectors: Array<{
      id: string;
      executionStatus: ExecutionStatus;
      expected: Record<string, unknown>;
    }>;
  };
  settlementRecoveryBoundary3848: {
    scope: string;
    referenceEvidence: {
      verify402Commit: string;
      verify402TestRef: string;
      observedBaseSepoliaSettlementWindowSeconds: number;
      detentCrashVectorsRef: string;
      transitionTimingCriteria: string;
      clientBehaviorNormative: boolean;
      unconditional409To503To202Allowed: boolean;
      transitionTo202RequiresConfirmedSettlement: boolean;
    };
    vectors: Array<{
      id: string;
      executionStatus: ExecutionStatus;
      initialState: Record<string, unknown>;
      reconciledConfirmedSettlement?: { verifiedSettlement: boolean; paidId: string };
      reconciledConfirmedNonSettlement?: { verifiedSettlement: boolean; affirmativeNonSettlementEvidence: boolean };
      expected: Record<string, unknown>;
    }>;
  };
  portableDeliveryEvidence: {
    scope: string;
    vectors: Array<{
      id: string;
      executionStatus: ExecutionStatus;
      deliverableUtf8?: string;
      prePaymentCriteriaRawInputs?: string[];
      committedCriteriaHash?: string;
      mutatedCriteriaRaw?: string;
      settledPaidIds?: string[];
      evidenceBundle?: {
        paidId: string;
        deliverableUtf8: string;
        receiptDeliverableHash: string;
        httpContentDigest: string;
        prePaymentCriteriaHash: string;
        criteriaCommittedBeforePayment: boolean;
        independentEvaluatorVerdict: string;
      };
      expected: Record<string, unknown>;
    }>;
  };
  plannedInteroperabilityRuns: {
    hedera: {
      executionStatus: ExecutionStatus;
      collaborator: string;
      rail: string;
      fixtureRevision: string;
      adapterVersion: string | null;
      runRecordRequirements?: {
        requiredPreExecutionFields: string[];
        publishPerPaymentResultsIncludingDiscrepancies: boolean;
        useTestIdentifiersOnly: boolean;
        excludeCredentials: boolean;
      };
      schemes?: {
        'hedera-native-direct': {
          status: string;
          signedPreimageTarget: string;
          signedBodyRequiredFields: string[];
          excludedPostSubmissionFields: string[];
          verifyPayerIndependently: boolean;
          confirmedMultiNodeRecovery?: {
            status: string;
            consensusRecordAuthoritative: boolean;
            allowedAlternateEnvelopeDiffField: string;
            preserveSignedBodyDigestForEvidence: boolean;
            independentBuyerEntitlementRequired: boolean;
            paymentRelevantFieldsMustMatch: boolean;
            transactionIdAloneGrantsRecoveryRights: boolean;
            description: string;
          };
        };
        'hedera-x402-gateway': {
          status: string;
          digestInputs: unknown;
          notes: string;
        };
      };
      expectedRows: Array<{
        id: string;
        scheme?: string;
        status?: string;
        description: string;
        expected: Record<string, unknown>;
      }>;
      actualResults: unknown[];
    };
    agentkoin: {
      executionStatus: ExecutionStatus;
      collaborator: string;
      rail: string;
      fixtureRevision: string;
      adapterVersion: string | null;
      runRecordRequirements?: {
        requiredPreExecutionFields: string[];
        publishPerPaymentResultsIncludingDiscrepancies: boolean;
        useTestIdentifiersOnly: boolean;
        excludeCredentials: boolean;
      };
      expectedRows: Array<{
        id: string;
        status?: string;
        description: string;
        expected: Record<string, unknown>;
      }>;
      actualResults: unknown[];
    };
  };
}

/** RFC 8785 JCS canonical serializer (ECMAScript / UTF-16 code unit key order). */
function canonicalJcs(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && Object.is(value, -0)) return '0';
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJcs(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJcs(obj[k])}`).join(',')}}`;
}

interface ProposedAdapterVerificationResult {
  ok: boolean;
  scheme: string;
  network: string;
  payer: string;
  digestAlgorithm: string;
  credentialDigest: string;
  signatureVerified: boolean;
  tamperedSignatureRejected: boolean;
}

/**
 * Explicit Proposed Scheme Adapter Harness for `#4774` (`proposed-adapter`).
 * Computes the scheme preimage digest AND verifies the Ed25519 signature independently,
 * returning `{ ok, scheme, network, payer, digestAlgorithm, credentialDigest }`.
 */
function runProposedCredentialAdapter(
  adapter: SchemeAdapterSpec,
  signedAuth: Record<string, unknown>,
  signatureHex: string,
): ProposedAdapterVerificationResult {
  for (const forbidden of adapter.excludedFieldsFromPreimage) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(signedAuth, forbidden),
      false,
      `Scheme preimage MUST NOT contain excluded field "${forbidden}"`,
    );
  }
  assert.equal(adapter.digestAlgorithm, 'sha256');
  assert.equal(adapter.signatureAlgorithm, 'ed25519');
  assert.equal(adapter.preimageEncoding, 'domain-prefixed-rfc8785-jcs');
  const canonicalAuth = canonicalJcs(signedAuth);
  const preimage = Buffer.from(adapter.domainSeparator + canonicalAuth, 'utf8');
  const credentialDigest = `${adapter.digestAlgorithm}:${createHash('sha256').update(preimage).digest('hex')}`;

  const rawPub = Buffer.from(adapter.publicTestKeyHex, 'hex');
  assert.equal(rawPub.length, 32, 'Ed25519 publicTestKeyHex must be 32 bytes');
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  const pubKey = createPublicKey({ key: Buffer.concat([spkiPrefix, rawPub]), format: 'der', type: 'spki' });
  const sigBuf = Buffer.from(signatureHex, 'hex');
  assert.equal(sigBuf.length, 64, 'Ed25519 signatureHex must be 64 bytes');

  const signatureVerified = cryptoVerify(null, preimage, pubKey, sigBuf);
  const tampered = Buffer.from(sigBuf);
  tampered[0] ^= 0x01;
  const tamperedSignatureRejected = !cryptoVerify(null, preimage, pubKey, tampered);

  return {
    ok: signatureVerified && tamperedSignatureRejected,
    scheme: adapter.scheme,
    network: String(signedAuth.network ?? ''),
    payer: String(signedAuth.payer ?? ''),
    digestAlgorithm: adapter.digestAlgorithm,
    credentialDigest,
    signatureVerified,
    tamperedSignatureRejected,
  };
}

interface ProposedBindingRecord {
  merchantScope: string;
  paymentIdentifier: string;
  requestDigest: string;
  verifiedPayer: string;
  credentialDigest: string;
  verifiedSettlementReference?: string;
  receiptSha256: string;
}

/**
 * Proposed `#4774` `(merchantScope, paymentIdentifier)` binding evaluator.
 * Strictly separate from deployed HTTP runtime routes; enforces evaluation order:
 * authenticate caller -> entitlement (payer) -> compare bound fields -> single 409 conflict.
 */
class ProposedBindingHarness {
  private readonly records = new Map<string, ProposedBindingRecord>();
  public admissions = 0;
  public providerCalls = 0;
  public ledgerEntries = 0;

  private key(merchantScope: string, paymentIdentifier: string): string {
    return JSON.stringify([merchantScope, paymentIdentifier]);
  }

  admit(record: ProposedBindingRecord): void {
    this.records.set(this.key(record.merchantScope, record.paymentIdentifier), { ...record });
    this.admissions += 1;
    this.providerCalls += 1;
    this.ledgerEntries += 1;
  }

  snapshot(merchantScope: string, paymentIdentifier: string): ProposedBindingRecord | undefined {
    const r = this.records.get(this.key(merchantScope, paymentIdentifier));
    return r ? { ...r } : undefined;
  }

  recover(input: {
    merchantScope: string;
    paymentIdentifier: string;
    authenticatedCallerPayer: string;
    rawBody: string;
    verifiedCredential: ProposedAdapterVerificationResult;
    suppliedSettlementReference?: string;
  }): { httpStatus: number; body: Record<string, unknown> } {
    if (!input.verifiedCredential.ok || !input.verifiedCredential.signatureVerified) {
      return { httpStatus: 401, body: { error: 'recovery_auth_required' } };
    }
    const rec = this.records.get(this.key(input.merchantScope, input.paymentIdentifier));
    // Entitlement check (verified payer) MUST run before binding comparison; digest alone grants no rights.
    if (!rec || input.authenticatedCallerPayer !== rec.verifiedPayer || input.verifiedCredential.payer !== rec.verifiedPayer) {
      return { httpStatus: 404, body: { error: 'recovery_not_found' } };
    }
    const parsed = parseStrictIJsonObject(input.rawBody);
    if (computeCanonicalX402RequestDigest(parsed.value) !== rec.requestDigest) {
      return { httpStatus: 409, body: { error: 'recovery_binding_mismatch', bindingField: 'requestDigest' } };
    }
    if (input.verifiedCredential.credentialDigest !== rec.credentialDigest) {
      return { httpStatus: 409, body: { error: 'recovery_binding_mismatch', bindingField: 'credentialDigest' } };
    }
    // Compare supplied settlement reference (including event/instruction index) only after authentication & entitlement.
    // Preserves successful recovery when the original buyer never received a settlement hash (omitted).
    if (
      input.suppliedSettlementReference !== undefined &&
      rec.verifiedSettlementReference !== undefined &&
      input.suppliedSettlementReference !== rec.verifiedSettlementReference
    ) {
      return { httpStatus: 409, body: { error: 'recovery_binding_mismatch', bindingField: 'settlementReference' } };
    }
    return {
      httpStatus: 200,
      body: { ok: true, recoveredExisting: true, receiptSha256: rec.receiptSha256 },
    };
  }
}

/** Computes RFC 9530 HTTP Content-Digest header (`sha-256=:<base64>:`) and hex digest (`sha256:<hex>`). */
function computeRfc9530Sha256(bytes: Buffer): { deliverableHash: string; rfc9530ContentDigest: string } {
  const rawDigest = createHash('sha256').update(bytes).digest();
  return {
    deliverableHash: `sha256:${rawDigest.toString('hex')}`,
    rfc9530ContentDigest: `sha-256=:${rawDigest.toString('base64')}:`,
  };
}

/**
 * Proposed `#3848` <-> `#4774` settlement-to-fulfillment boundary harness.
 * Models the crash window after settlement may have succeeded but before durable
 * settlement state is recorded, strictly enforcing that entering `#4774`
 * (`202 reconciliationRequired: true`) requires independently verified settlement.
 */
class ProposedSettlementBoundaryHarness {
  private state: 'in_flight' | 'stuck' | 'reconciled_settled' | 'reconciled_unsettled' = 'in_flight';
  public paidIds: string[] = [];

  constructor(
    public readonly operationId: string,
    public readonly paymentIdentifier: string,
  ) {}

  markStuck(): void {
    if (this.state === 'in_flight') this.state = 'stuck';
  }

  retry(): {
    httpStatus: number;
    headers: Record<string, string>;
    body: Record<string, unknown>;
    fulfillmentAuthorized: boolean;
  } {
    if (this.state === 'in_flight') {
      return {
        httpStatus: 409,
        headers: { 'retry-after': '5' },
        body: { error: 'operation_in_flight', operationId: this.operationId },
        fulfillmentAuthorized: false,
      };
    }
    if (this.state === 'stuck') {
      return {
        httpStatus: 503,
        headers: {},
        body: { error: 'payment_unresolved', reason: 'payment_unresolved', operationId: this.operationId },
        fulfillmentAuthorized: false,
      };
    }
    throw new Error(`Unexpected state for retry(): ${this.state}`);
  }

  attemptEnter4774DeliveryRecovery(evidence?: {
    verifiedSettlement: boolean;
    paidId?: string;
    affirmativeNonSettlementEvidence?: boolean;
  }): {
    allowed: boolean;
    entered4774DeliveryRecovery: boolean;
    httpStatus: number;
    headers: Record<string, string>;
    body: Record<string, unknown>;
    requiresFreshTransactionId?: boolean;
    requiresExplicitNewPurchaseDecision?: boolean;
  } {
    // CRITICAL INVARIANT: Never allow unconditional 409 -> 503 -> 202 without confirmed settlement!
    if (!evidence) {
      return {
        allowed: false,
        entered4774DeliveryRecovery: false,
        httpStatus: 503,
        headers: {},
        body: { error: 'payment_unresolved', reason: 'payment_unresolved', operationId: this.operationId },
      };
    }
    if (evidence.verifiedSettlement === true && typeof evidence.paidId === 'string' && evidence.paidId.trim()) {
      assert.ok(!evidence.affirmativeNonSettlementEvidence);
      if (this.paidIds.length) assert.deepEqual(this.paidIds, [evidence.paidId]);
      this.state = 'reconciled_settled';
      if (!this.paidIds.includes(evidence.paidId)) this.paidIds.push(evidence.paidId);
      return {
        allowed: true,
        entered4774DeliveryRecovery: true,
        httpStatus: 202,
        headers: {},
        body: {
          reconciliationRequired: true,
          paymentIdentifier: this.paymentIdentifier,
          paidId: evidence.paidId,
        },
      };
    }
    if (evidence.verifiedSettlement === false && evidence.affirmativeNonSettlementEvidence === true) {
      this.state = 'reconciled_unsettled';
      return {
        allowed: false,
        entered4774DeliveryRecovery: false,
        httpStatus: 402,
        headers: {},
        body: { error: 'payment_not_settled', operationId: this.operationId },
        requiresFreshTransactionId: true,
        requiresExplicitNewPurchaseDecision: true,
      };
    }
    return {
      allowed: false,
      entered4774DeliveryRecovery: false,
      httpStatus: 503,
      headers: {},
      body: { error: 'payment_unresolved', reason: 'payment_unresolved', operationId: this.operationId },
    };
  }
}

// Model the client independently of the proposed server. The synthetic rail records
// one prior settlement in this crash scenario. Its outcome is unknown to the client.
type BoundaryReply = { httpStatus: number; headers: Record<string, string>; body: Record<string, unknown> };
type BoundaryAction = 'retry_same_payment' | 'charge' | 'refund' | 'fulfill' | 'pause';

function observeBoundaryReply(
  initial: Record<string, unknown>,
  reply: BoundaryReply,
  confirmedPaidId?: string,
) {
  const { httpStatus, body } = reply;
  const headers = new Headers(reply.headers);
  const delay = headers.get('retry-after');
  const identity = { operationId: initial.operationId, paymentIdentifier: initial.paymentIdentifier };
  if (confirmedPaidId !== undefined) {
    assert.equal(httpStatus, 202);
    assert.equal(delay, null);
    assert.equal(body.reconciliationRequired, true);
    assert.equal(body.paymentIdentifier, identity.paymentIdentifier);
    assert.equal(body.paidId, confirmedPaidId);
    return {
      ...identity, paidId: body.paidId, action: 'pause' as const,
      behavior: 'preserve_purchase_identity_pause_automatic_fulfillment_retries',
    };
  }
  assert.equal(body.operationId, identity.operationId);
  if (httpStatus === 409) {
    assert.equal(body.error, 'operation_in_flight');
    assert.match(delay ?? '', /^[0-9]+$/, '409 requires Retry-After in seconds');
    assert.ok(Number.isSafeInteger(Number(delay)));
    return { ...identity, action: 'retry_same_payment' as const, behavior: 'retry_same_payment_per_retry_after' };
  }
  assert.equal(httpStatus, 503, 'unconfirmed settlement cannot enter delivery recovery');
  assert.equal(body.error, 'payment_unresolved');
  assert.equal(body.reason, 'payment_unresolved');
  assert.equal(delay, null);
  return { ...identity, action: 'pause' as const, behavior: 'preserve_operation_identity_await_reconciliation_no_timed_retry' };
}

// A simulated timer tick dispatches only a scheduled action. Exercise the decision
// after serializing and restoring the test client state.
function probeBoundaryActions(initial: Record<string, unknown>) {
  const events: BoundaryAction[] = [];
  const dispatch = (action: BoundaryAction) => {
    if (action !== 'pause') events.push(action);
  };
  // The initial charge is visible only to the synthetic rail, never used as proof.
  dispatch('charge');
  const counts = () => ({
    settlementCalls: events.filter((e) => e === 'charge').length,
    secondChargeDelta: events.filter((e) => e === 'charge').length - 1,
    refundDelta: events.filter((e) => e === 'refund').length,
    providerCallsDelta: events.filter((e) => e === 'fulfill').length,
  });
  return {
    dispatch,
    counts,
    receive(reply: BoundaryReply, confirmedPaidId?: string) {
      const decision = observeBoundaryReply(initial, reply, confirmedPaidId);
      const restored = JSON.parse(JSON.stringify(decision)) as typeof decision;
      assert.deepEqual(restored, decision);
      assert.equal(restored.operationId, initial.operationId);
      assert.equal(restored.paymentIdentifier, initial.paymentIdentifier);
      const before = events.length;
      dispatch(restored.action);
      if (reply.httpStatus === 409) {
        assert.deepEqual(events.slice(before), ['retry_same_payment']);
      } else {
        assert.equal(events.length, before, 'no automatic action while reconciliation is pending');
      }
      return { ...decision, ...counts() };
    },
  };
}


function makeValidPngBuffer(width = 8, height = 8): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rawRows = Buffer.alloc((1 + width * 3) * height);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rawRows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function makePolicy(opts: {
  policyId: string;
  budgetId: string;
  ownerDid: string;
  ownerAddr: string;
  payerAddr: string;
  fundingSource: 'hosted_balance' | 'dedicated_payer';
  maxPerOrderAtomic?: string;
}): SignedSpendControlPolicy {
  const now = new Date();
  const payload: SpendControlPolicyPayload = {
    schema: SPEND_CONTROL_POLICY_SCHEMA,
    policyId: opts.policyId,
    budgetId: opts.budgetId,
    version: 1,
    ownerDid: opts.ownerDid,
    ownerAccountAddress: opts.ownerAddr,
    agentDid: 'did:ccd:testnet:agent:vec4774',
    network: 'ccd:testnet',
    payerAddress: opts.payerAddr,
    bindingNonce: '0',
    fundingSource: opts.fundingSource,
    approvalMode: 'auto_within_limits',
    allowedOperations: ['x402-pay'],
    asset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
    feeAsset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
    limits: {
      maxPerOrderAtomic: opts.maxPerOrderAtomic ?? '10000000',
      maxDailyAtomic: '50000000',
      dailyResetTz: 'UTC',
      maxTotalPolicy: { mode: 'capped', atomic: '50000000' },
      maxOrderCountPolicy: { mode: 'capped', count: 10 },
      maxBuyerFeeAtomic: '500000',
      autoApproveMaxAtomic: opts.maxPerOrderAtomic ?? '10000000',
      usdLimits: { enabled: false },
    },
    sellerScope: { mode: 'explicit_any_verified' },
    serviceScope: { mode: 'explicit_any_for_seller' },
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 7 * 86_400_000).toISOString(),
  };
  return {
    ...payload,
    policyDigest: computeSpendControlPolicyDigest(payload),
    ownerSignature: {
      scheme: 'concordium-ed25519',
      signerRef: opts.ownerAddr,
      signature: JSON.stringify({ 0: { 0: '00'.repeat(64) } }),
      signedAt: now.toISOString(),
    },
  };
}

/**
 * Captured observed behavior from a single deterministic run of the production code.
 * Separating observation collection from expectation evaluation lets us run the exact
 * same expectation checker against both the real pack AND mutated copies (proving
 * that changing any expectation in any executable group causes failure!).
 */
interface ObservedConformanceResults {
  clientObservations: {
    wireRefusal: Record<string, { status: number; code: string; disposition: 'refused'; chargeDelta: number; rowDelta: number }>;
    partitions: Map<string, string>;
  };
  canonicalValid: Map<
    string,
    {
      canonicalFromExpected: string;
      inputChecks: Array<{ isEmpty: boolean; digest: string }>;
      distinctDigest?: string;
    }
  >;
  canonicalInvalid: Map<string, { unitErrorMessage?: string; httpStatus: number; httpCode?: string }>;
  binding: Map<
    string,
    {
      httpStatus: number;
      errorCode?: string;
      recoveredExisting?: boolean;
      outputText?: string;
      outputSha256?: string;
      receiptSha256?: string;
      expectedTextHash?: string;
      providerCallsDelta: number;
      admissionsDelta?: number;
      ledgerDeltaZero?: boolean;
      disclosesPrivateOutputOrToken?: boolean;
      matchesAbsentResponse?: boolean;
      originalBindingUnchanged: boolean;
      postRefusalOriginalRetryStatus?: number;
      postRefusalOriginalRetryRecoveredExisting?: boolean;
      postRefusalOriginalRetryOutputSha256?: string;
      postRefusalOriginalRetryReceiptSha256?: string;
      postRefusalOriginalRetryProviderCallsDelta?: number;
    }
  >;
  proposedAdapter: Map<
    string,
    {
      changedFieldNames: string[];
      storedAdapter: ProposedAdapterVerificationResult;
      reqAdapter: ProposedAdapterVerificationResult;
      foreignPayerRefusedStatus: number;
      invalidAuthStatus: number;
      conflictHttpStatus: number;
      conflictBody: Record<string, unknown>;
      conflictBodyJson: string;
      alternateEventIndexConflictStatus?: number;
      alternateEventIndexConflictBody?: Record<string, unknown>;
      omittedSettlementReferenceStatus?: number;
      omittedSettlementReferenceRecovered?: boolean;
      omittedSettlementReferenceReceiptMatches?: boolean;
      providerCallsDelta: number;
      admissionsDelta: number;
      ledgerDeltaZero: boolean;
      disclosesPrivateOutputOrToken: boolean;
      originalBindingUnchanged: boolean;
      postRefusalRetryStatus: number;
      postRefusalRetryRecoveredExisting: boolean;
      postRefusalRetryReceiptMatches: boolean;
    }
  >;
  postDeliveryRepair: {
    observations: {
      atDelivery: { paymentSettlement: string; merchantOutcome: string; buyerAcceptance: string; currentAvailability: string };
      whileMissing: { paymentSettlement: string; merchantOutcome: string; buyerAcceptance: string; currentAvailability: string };
      afterVerifiedRestoration: { paymentSettlement: string; merchantOutcome: string; buyerAcceptance: string; currentAvailability: string };
    };
    merchantMissingHttpStatus: number;
    merchantMissingCode: string;
    merchantMissingReconciliationRequired: boolean;
    merchantMissingRetryAfterPresent: boolean;
    merchantMissingRefundEligible: boolean;
    merchantMissingTokenIssued: boolean;
    mismatchedBytesRejectedHttpStatus: number;
    mismatchedBytesRetryAfterPresent: boolean;
    mismatchedBytesRejectedTokenIssued: boolean;
    paused: boolean;
    scheduledRetryCleared: boolean;
    pausedAfterRestart: boolean;
    totalRepairCallsDuringOutage: number;
    addedFailureAttempts: number;
    repairFailures: number;
    refundEligibleDuringOutage: boolean;
    refundGuardError: string;
    historicalOutcomeBucket: string;
    availabilityDuringOutage: string;
    paidIdCountUnchanged: number;
    paidIdAndReceiptHashPreservedAcrossStages: boolean;
    restoredStatus: string;
    restoredReconciliationRequired: boolean;
    restoredRefundEligible: boolean;
    restoredAvailability: string;
    restoredBytesMatchReceiptSha256: boolean;
    buyerAcceptanceAfterRestore: string;
    ledgerBalanced: boolean;
  };
  privacy: {
    unauthId: { existingStatus: number; absentStatus: number; existingBody: unknown; absentBody: unknown; providerCallsDelta: number };
    unauthRaw: Array<{
      existingStatus: number;
      absentStatus: number;
      existingCode?: string;
      absentCode?: string;
      settlementCallsDelta: number;
      providerCallsDelta: number;
    }>;
    bogusProof: Array<{
      mode: string;
      existingStatus: number;
      absentStatus: number;
      existingBody: unknown;
      absentBody: unknown;
      lookupDeltaExisting: number;
      lookupDeltaAbsent: number;
      providerCallsDelta: number;
    }>;
    foreignOwner: Array<{
      mode: string;
      state: string;
      existingStatus: number;
      absentStatus: number;
      existingCode?: string;
      absentCode?: string;
      freshAdmissionOccurred: boolean;
      providerCallsDelta: number;
    }>;
    pairedDeviceCases: Map<
      string,
      { status: number; code?: string; matchesAbsent?: boolean; foreignMatchesAbsent?: boolean }
    >;
    networkProvenanceCases: Map<string, { status: number }>;
    dedicatedRestart: {
      firstAttemptStatus: number;
      persistedOwnerDidMatches: boolean;
      persistedOrderIdMatches: boolean;
      postRestartPollStatus: number;
      secondChargeCount: number;
    };
    unadmittedTx: {
      unauthorizedStatus: number;
      authorizedStatus: number;
      unauthorizedAdmissionCount: number;
    };
  };
  leaseAndRace: {
    staleEpoch: { runner1Error: string; runner2FinalStatus: string };
    sameDigestRace: {
      orderStatusWhenLoserFails: string;
      sharedDigestFileStillExists: boolean;
      winnerCommitStatus: string;
      freshReaderExactSha: boolean;
    };
    nonIdemReconcile: {
      recoveryPollStatus: number;
      reconciliationRequired: boolean;
      retryAfterPresent: boolean;
      totalProviderCreationCalls: number;
    };
  };
  refund: {
    retryKey: {
      status: string;
      returnedKey?: string;
      mockBroadcasterTransmittedKey?: string;
    };
    evidenceCases: Map<string, { status?: string; refundState?: string; error?: string; orderRemainsStatus?: string }>;
  };
  boundary3848: {
    inFlightThenStuck: {
      inFlightRetry: {
        httpStatus: number;
        error: string;
        retryAfterPresent: boolean;
        clientBehavior: string;
        settlementCalls: number;
        secondChargeDelta: number;
        refundDelta: number;
        providerCallsDelta: number;
        fulfillmentAuthorized: boolean;
      };
      stuckRetry: {
        httpStatus: number;
        error: string;
        retryAfterPresent: boolean;
        clientBehavior: string;
        reason: string;
        operationIdentityPreserved: boolean;
        settlementCalls: number;
        secondChargeDelta: number;
        refundDelta: number;
        providerCallsDelta: number;
        fulfillmentAuthorized: boolean;
      };
      attemptedUnconfirmedTransitionTo4774: {
        allowed: boolean;
        remainsBlockedStatus: number;
        remainsBlockedError: string;
        reason: string;
        retryAfterPresent: boolean;
        secondChargeAuthorized: boolean;
        refundAuthorized: boolean;
        newFulfillmentAuthorized: boolean;
      };
    };
    reconciledBranch: {
      confirmedSettlementTransition: {
        entered4774DeliveryRecovery: boolean;
        httpStatus: number;
        reconciliationRequired: boolean;
        retryAfterPresent: boolean;
        clientBehavior: string;
        originalPurchaseIdentityPreserved: boolean;
        paidIdsCount: number;
        settlementCalls: number;
        secondChargeDelta: number;
        providerCallsDelta: number;
      };
      confirmedNonSettlementBranch: {
        entered4774DeliveryRecovery: boolean;
        paidIdsCount: number;
        requiresFreshTransactionId: boolean;
        requiresExplicitNewPurchaseDecision: boolean;
      };
    };
  };
  portableDeliveryEvidence: {
    contentDigestParity: {
      deliverableHash: string;
      rfc9530ContentDigest: string;
      criteriaCanonicalJsons: string[];
      criteriaHashes: string[];
    };
    criteriaMutation: {
      mutatedCriteriaHash: string;
      matchesCommittedCriteriaHash: boolean;
    };
    independentEvaluationRejection: {
      paymentSettlement: string;
      byteIntegrityVerified: boolean;
      contentDigestVerified: boolean;
      criteriaHashVerifiedPrePayment: boolean;
      merchantOutcome: string;
      buyerAcceptance: string;
      evaluatorIndependenceLayer: string;
      financialResolutionOwner: string;
      deliveryRecoveryMutatesOutcomeToRefunded: boolean;
      secondChargeDelta: number;
      paidIdsCount: number;
    };
  };
}

interface ConformanceEvaluationSummary {
  executableAllIds: string[];
  executableTsIds: string[];
  proposedAdapterIds: string[];
  plannedIds: string[];
  digestRecomputedCount: number;
  ed25519SignaturesVerifiedCount: number;
}

function assertPackAgainstObservations(
  pack: DeliveryRecoveryVectorPack,
  obs: ObservedConformanceResults,
): ConformanceEvaluationSummary {
  assert.equal(pack.schema, 'agent-os-x402-delivery-recovery-4774-vectors/v2');
  assert.deepEqual(pack.protocolSpecification.evaluationOrder, [
    'wire_size_and_syntax',
    'authenticate_caller',
    'scope_and_entitlement_check',
    'parse_and_digest_request',
    'verify_binding_and_disclose_conflict',
  ]);
  const mismatchRow = pack.protocolSpecification.errorCodeTable.find((r) => r.canonicalError === 'recovery_binding_mismatch');
  assert.ok(mismatchRow, 'protocolSpecification.errorCodeTable must define recovery_binding_mismatch');
  assert.equal(mismatchRow.proposedHttpStatus, 409);
  assert.deepEqual(mismatchRow.proposedBindingFields, ['requestDigest', 'settlementReference', 'credentialDigest']);
  assert.equal(mismatchRow.neverDiscloseStoredValue, true);
  assert.equal(mismatchRow.legacyRuntimeHttpStatus, 409);

  const legacyCompatRow = pack.protocolSpecification.errorCodeTable.find((r) => r.canonicalError === 'legacy_recovery_reference_mismatch');
  assert.ok(legacyCompatRow, 'protocolSpecification.errorCodeTable must separate legacy_recovery_reference_mismatch compatibility entry');
  assert.equal(legacyCompatRow.compatibilityOnly, true);
  assert.equal(legacyCompatRow.legacyRuntimeHttpStatus, 403);
  assert.equal(legacyCompatRow.legacyRuntimeCode, 'RECOVERY_REFERENCE_MISMATCH');
  assert.equal(legacyCompatRow.proposedHttpStatus, 409);
  assert.equal(legacyCompatRow.proposedCanonicalError, 'recovery_binding_mismatch');
  assert.equal(legacyCompatRow.proposedBindingField, 'settlementReference');

  // Verify three-layer boundary (#3848 <-> #4774 <-> Escrow/Evaluator) and Retry-After policies
  assert.equal(pack.protocolSpecification.layerBoundary.settlementRecovery3848.transitionToDeliveryRecoveryRequiresConfirmedSettlement, true);
  assert.equal(pack.protocolSpecification.layerBoundary.deliveryRecovery4774.requiresIndependentlyEstablishedPayment, true);
  assert.equal(pack.protocolSpecification.layerBoundary.escrowAndIndependentEvaluation.criteriaHashMustBeCommittedBeforePayment, true);
  assert.equal(pack.protocolSpecification.layerBoundary.escrowAndIndependentEvaluation.outsideDeliveryRecoveryExtension, true);
  const inFlightRow = pack.protocolSpecification.errorCodeTable.find((r) => r.canonicalError === 'operation_in_flight');
  const unresolvedRow = pack.protocolSpecification.errorCodeTable.find((r) => r.canonicalError === 'payment_unresolved');
  const pendingRow = pack.protocolSpecification.errorCodeTable.find((r) => r.canonicalError === 'delivery_pending');
  const artReqRow = pack.protocolSpecification.errorCodeTable.find((r) => r.canonicalError === 'artifact_recovery_required');
  assert.ok(inFlightRow && unresolvedRow && pendingRow && artReqRow, 'Missing #3848/#4774 typed response rows in errorCodeTable');
  assert.equal(inFlightRow.proposedHttpStatus, 409);
  assert.equal(inFlightRow.retryAfterPolicy, 'must-include');
  assert.equal(inFlightRow.expectedClientBehavior, 'retry_same_payment_per_retry_after');
  assert.equal(unresolvedRow.expectedClientBehavior, 'preserve_operation_identity_await_reconciliation_no_timed_retry');
  assert.equal(artReqRow.expectedClientBehavior, 'preserve_purchase_identity_pause_automatic_fulfillment_retries');
  assert.equal(unresolvedRow.proposedHttpStatus, 503);
  assert.equal(unresolvedRow.retryAfterPolicy, 'must-omit');
  assert.equal(pendingRow.proposedHttpStatus, 202);
  assert.equal(pendingRow.retryAfterPolicy, 'may-include');
  assert.equal(pendingRow.retryAfterWhenReconciliationRequired, 'must-omit');
  assert.equal(artReqRow.proposedHttpStatus, 202);
  assert.equal(artReqRow.retryAfterPolicy, 'must-omit');

  // Count only vectors in their declared execution category.
  for (const row of [
    ...pack.clientObservations.partitions, ...pack.canonicalRequestDigests.valid,
    ...pack.canonicalRequestDigests.invalidRawBodies,
  ]) assert.equal(row.executionStatus, 'executable-all', row.id);
  for (const row of [
    ...pack.clientObservations.wireRefusal, ...pack.recoveryPrivacyAndEntitlement.vectors,
    ...pack.deliveryLeaseAndArtifactRace.vectors, ...pack.refundTwoPhaseAndIdempotency.vectors,
    ...pack.postDeliveryArtifactRepair.vectors,
  ]) assert.equal(row.executionStatus, 'executable-ts', row.id);
  for (const row of pack.recoveryBindingAndConflict.vectors) {
    const proposed = ['signed-payment-credential-digest-mismatch-409', 'settlement-reference-mismatch-409'].includes(row.id);
    assert.equal(row.executionStatus, proposed ? 'proposed-adapter' : 'executable-ts', row.id);
  }
  const allDeclaredIds = new Set<string>();
  const registerId = (id: string) => {
    assert.ok(id && id.trim().length > 0, 'Vector ID must be non-empty');
    assert.ok(!allDeclaredIds.has(id), `Duplicate vector ID "${id}"`);
    allDeclaredIds.add(id);
  };

  const executableAllIds: string[] = [];
  const executableTsIds: string[] = [];
  const proposedAdapterIds: string[] = [];
  const plannedIds: string[] = [];
  let digestRecomputedCount = 0;
  let ed25519SignaturesVerifiedCount = 0;

  // 0. Client wire refusals & paid-ID partition controls
  for (const wv of pack.clientObservations.wireRefusal) {
    registerId(wv.id);
    const observed = obs.clientObservations.wireRefusal[wv.id];
    assert.ok(observed, `Missing wire refusal observation for ${wv.id}`);
    assert.deepEqual(observed, wv.expected, `${wv.id}: wire refusal mismatch`);
    executableTsIds.push(wv.id);
  }
  const seenPartitionVerdicts = new Set<string>();
  for (const pv of pack.clientObservations.partitions) {
    registerId(pv.id);
    const observed = obs.clientObservations.partitions.get(pv.id);
    assert.ok(observed, `Missing partition observation for ${pv.id}`);
    assert.equal(observed, pv.expected, `${pv.id}: partition verdict mismatch`);
    seenPartitionVerdicts.add(observed);
    executableAllIds.push(pv.id);
  }
  for (const requiredVerdict of ['ok', 'overlap', 'duplicate-row', 'duplicate-paid', 'missing', 'unpaid', 'mixed-evidence']) {
    assert.ok(seenPartitionVerdicts.has(requiredVerdict), `Missing partition verdict coverage: ${requiredVerdict}`);
  }

  // 1. Canonical valid & invalid
  for (const vec of pack.canonicalRequestDigests.valid) {
    registerId(vec.id);
    const r = obs.canonicalValid.get(vec.id);
    assert.ok(r, `Missing observation for canonical valid vector ${vec.id}`);
    assert.equal(vec.expectedDigest, r.canonicalFromExpected, `${vec.id}: expectedDigest != SHA-256(expectedCanonicalJson)`);
    for (const ic of r.inputChecks) {
      assert.equal(ic.isEmpty, vec.isEmptyPoll, `${vec.id}: isEmptyPoll mismatch`);
      assert.equal(ic.digest, vec.expectedDigest, `${vec.id}: canonical digest mismatch`);
      digestRecomputedCount += 1;
    }
    if (vec.distinctExpectedDigest) {
      assert.equal(r.distinctDigest, vec.distinctExpectedDigest, `${vec.id}: distinct digest mismatch`);
      assert.notEqual(r.distinctDigest, vec.expectedDigest);
      digestRecomputedCount += 1;
    }
    executableAllIds.push(vec.id);
  }
  for (const bad of pack.canonicalRequestDigests.invalidRawBodies) {
    registerId(bad.id);
    const r = obs.canonicalInvalid.get(bad.id);
    assert.ok(r, `Missing observation for invalid body vector ${bad.id}`);
    assert.ok(r.unitErrorMessage, `${bad.id}: expected strict parser rejection`);
    assert.match(r.unitErrorMessage!, new RegExp(bad.expectedErrorKind), `${bad.id}: error kind mismatch`);
    assert.equal(r.httpStatus, bad.expectedHttpStatus, `${bad.id}: HTTP status mismatch`);
    assert.equal(r.httpCode, 'INVALID_REQUEST_BODY', `${bad.id}: HTTP error code mismatch`);
    executableAllIds.push(bad.id);
  }

  // 2. Recovery binding & conflict (HTTP runtime vs explicit proposed-adapter harness)
  for (const vec of pack.recoveryBindingAndConflict.vectors) {
    registerId(vec.id);
    if (vec.executionStatus === 'proposed-adapter') {
      const pa = obs.proposedAdapter.get(vec.id);
      assert.ok(pa, `Missing proposed-adapter observation for ${vec.id}`);
      // These are fixture invariants. Recheck even when replaying cached observations.
      assert.equal(vec.recoveryRequest.merchantScope, vec.stored.merchantScope);
      assert.equal(vec.recoveryRequest.paymentIdentifier, vec.stored.paymentIdentifier);
      assert.equal(vec.stored.digestAlgorithm, 'sha256');
      assert.equal(vec.recoveryRequest.digestAlgorithm, 'sha256');
      assert.equal(vec.recoveryRequest.computedRequestDigest, vec.stored.requestDigest);
      const parsedRequest = parseStrictIJsonObject(String(vec.recoveryRequest.rawBody));
      assert.equal(computeCanonicalX402RequestDigest(parsedRequest.value), vec.stored.requestDigest);
      assert.ok(vec.schemeAdapter, `${vec.id}: schemeAdapter definition required`);
      assert.equal(pa.storedAdapter.ok, true, `${vec.id}: stored credential adapter must verify`);
      assert.equal(pa.reqAdapter.ok, true, `${vec.id}: recovery credential adapter must verify`);
      assert.equal(pa.storedAdapter.signatureVerified, true, `${vec.id}: stored Ed25519 signature must verify`);
      assert.equal(pa.reqAdapter.signatureVerified, true, `${vec.id}: recovery Ed25519 signature must verify`);
      assert.equal(pa.storedAdapter.tamperedSignatureRejected, true, `${vec.id}: tampered stored signature must fail`);
      assert.equal(pa.reqAdapter.tamperedSignatureRejected, true, `${vec.id}: tampered recovery signature must fail`);
      assert.equal(pa.storedAdapter.scheme, vec.schemeAdapter.scheme);
      assert.equal(pa.reqAdapter.scheme, vec.schemeAdapter.scheme);
      assert.equal(pa.storedAdapter.payer, vec.schemeAdapter.verifiedPayer);
      assert.equal(pa.reqAdapter.payer, vec.schemeAdapter.verifiedPayer);
      assert.equal(pa.storedAdapter.credentialDigest, vec.stored.credentialDigest, `${vec.id}: stored credentialDigest mismatch`);
      assert.equal(pa.reqAdapter.credentialDigest, vec.recoveryRequest.credentialDigest, `${vec.id}: req credentialDigest mismatch`);

      if (vec.id === 'settlement-reference-mismatch-409') {
        assert.deepEqual(pa.changedFieldNames, [], `${vec.id}: signedAuthorization must remain identical when testing settlementReference conflict`);
        assert.equal(pa.storedAdapter.credentialDigest, pa.reqAdapter.credentialDigest);
        assert.ok(typeof vec.stored.settlementReference === 'string' && vec.stored.settlementReference.length > 0);
        assert.ok(typeof vec.recoveryRequest.suppliedSettlementReference === 'string');
        assert.notEqual(vec.recoveryRequest.suppliedSettlementReference, vec.stored.settlementReference);
        assert.equal(pa.alternateEventIndexConflictStatus, 409, `${vec.id}: conflicting event index must return 409`);
        assert.deepEqual(pa.alternateEventIndexConflictBody, {
          error: 'recovery_binding_mismatch',
          bindingField: 'settlementReference',
        });
        assert.equal(pa.omittedSettlementReferenceStatus, 200, `${vec.id}: omitted settlement reference must still recover`);
        assert.equal(pa.omittedSettlementReferenceRecovered, Boolean(vec.expected.omittedSettlementReferenceRecovers));
        assert.equal(pa.omittedSettlementReferenceReceiptMatches, true);
        if (vec.expected.mustNotDiscloseStoredValue) {
          assert.equal(pa.conflictBodyJson.includes(String(vec.stored.settlementReference)), false);
          assert.equal(pa.conflictBodyJson.includes(String(vec.stored.credentialDigest)), false);
        }
        assert.equal(pa.disclosesPrivateOutputOrToken, vec.expected.disclosesPrivateOutputOrToken);
        assert.equal(pa.ledgerDeltaZero, vec.expected.ledgerDeltaZero);
        assert.equal(pa.invalidAuthStatus, vec.expected.invalidAuthStatus);
        assert.equal(pa.foreignPayerRefusedStatus, vec.expected.foreignAndUnknownStatus);
      } else {
        assert.ok(vec.schemeAdapter.changedSignedField, `${vec.id}: changedSignedField required`);
        assert.deepEqual(pa.changedFieldNames, [vec.schemeAdapter.changedSignedField], `${vec.id}: must change exactly one signed field`);
        assert.notEqual(pa.storedAdapter.credentialDigest, pa.reqAdapter.credentialDigest);
        if (vec.expected.mustNotEchoStoredDigest) {
          assert.equal(
            pa.conflictBodyJson.includes(String(vec.stored.credentialDigest)),
            false,
            `${vec.id}: conflict response MUST NOT echo stored credentialDigest`,
          );
        }
      }

      // Independent payer comparison: foreign caller presenting same digest gets 404
      assert.equal(pa.foreignPayerRefusedStatus, 404, `${vec.id}: digest alone must confer no retrieval rights`);
      // Proposed 409 conflict assertions driven directly from JSON pack (each test accepts exactly one status/body!)
      assert.equal(pa.conflictHttpStatus, vec.expected.httpStatus, `${vec.id}: proposed HTTP status mismatch`);
      assert.equal(pa.conflictBody.error, vec.expected.error, `${vec.id}: proposed error mismatch`);
      assert.equal(pa.conflictBody.bindingField, vec.expected.bindingField, `${vec.id}: proposed bindingField mismatch`);
      assert.equal(pa.providerCallsDelta, vec.expected.providerCallsDelta, `${vec.id}: adapter providerCallsDelta mismatch`);
      assert.equal(pa.admissionsDelta, vec.expected.admissionsDelta, `${vec.id}: adapter admissionsDelta mismatch`);
      assert.equal(pa.originalBindingUnchanged, vec.expected.originalBindingUnchanged, `${vec.id}: adapter binding mutated`);
      assert.equal(
        pa.postRefusalRetryStatus === 200 && pa.postRefusalRetryRecoveredExisting === true && pa.postRefusalRetryReceiptMatches === true,
        Boolean(vec.expected.postRefusalOriginalCredentialRecovers),
        `${vec.id}: post-refusal original credential recovery mismatch`,
      );
      digestRecomputedCount += 2;
      ed25519SignaturesVerifiedCount += 2;
      proposedAdapterIds.push(vec.id);
      continue;
    }
    if (vec.id === 'tx-reference-mismatch-403') {
      assert.equal('proposedEquivalent' in vec.expected, false, 'Each conflict test must accept strictly one response');
    }
    const r = obs.binding.get(vec.id);
    assert.ok(r, `Missing HTTP observation for binding vector ${vec.id}`);
    assert.equal(r.httpStatus, vec.expected.httpStatus, `${vec.id}: HTTP status mismatch`);
    assert.equal(r.providerCallsDelta, vec.expected.providerCallsDelta, `${vec.id}: providerCallsDelta mismatch`);
    if (vec.expected.errorCode) {
      assert.equal(r.errorCode, vec.expected.errorCode, `${vec.id}: errorCode mismatch`);
    }
    if (vec.expected.admissionsDelta !== undefined) {
      assert.equal(r.admissionsDelta, vec.expected.admissionsDelta, `${vec.id}: admissionsDelta mismatch`);
    }
    if (vec.expected.ledgerDeltaZero !== undefined) {
      assert.equal(r.ledgerDeltaZero, vec.expected.ledgerDeltaZero, `${vec.id}: ledgerDeltaZero mismatch`);
    }
    if (vec.expected.disclosesPrivateOutputOrToken !== undefined) {
      assert.equal(
        r.disclosesPrivateOutputOrToken,
        vec.expected.disclosesPrivateOutputOrToken,
        `${vec.id}: disclosesPrivateOutputOrToken mismatch`,
      );
    }
    if (vec.expected.matchesAbsentResponse !== undefined) {
      assert.equal(r.matchesAbsentResponse, vec.expected.matchesAbsentResponse, `${vec.id}: matchesAbsentResponse mismatch`);
    }
    if (vec.expected.recoveredExisting !== undefined) {
      assert.equal(r.recoveredExisting, vec.expected.recoveredExisting, `${vec.id}: recoveredExisting mismatch`);
      assert.equal(r.outputSha256, r.expectedTextHash, `${vec.id}: output SHA-256 mismatch`);
      assert.equal(r.receiptSha256, r.expectedTextHash, `${vec.id}: receipt outputSha256 mismatch`);
    }
    if (vec.expected.originalBindingUnchanged !== undefined) {
      assert.equal(r.originalBindingUnchanged, vec.expected.originalBindingUnchanged, `${vec.id}: originalBindingUnchanged mismatch`);
    }
    if (vec.expected.postRefusalOriginalRetryStatus !== undefined) {
      assert.equal(r.postRefusalOriginalRetryStatus, vec.expected.postRefusalOriginalRetryStatus, `${vec.id}: post-refusal retry status mismatch`);
      assert.equal(
        r.postRefusalOriginalRetryRecoveredExisting,
        vec.expected.postRefusalOriginalRetryRecoveredExisting,
        `${vec.id}: post-refusal retry recoveredExisting mismatch`,
      );
      assert.equal(
        r.postRefusalOriginalRetryProviderCallsDelta,
        vec.expected.postRefusalOriginalRetryProviderCallsDelta,
        `${vec.id}: post-refusal retry providerCallsDelta mismatch`,
      );
      assert.equal(r.postRefusalOriginalRetryOutputSha256, r.expectedTextHash, `${vec.id}: post-refusal retry output SHA-256 mismatch`);
      assert.equal(r.postRefusalOriginalRetryReceiptSha256, r.expectedTextHash, `${vec.id}: post-refusal retry receipt SHA-256 mismatch`);
    }
    executableTsIds.push(vec.id);
  }

  // 3. Recovery privacy & entitlement
  for (const vec of pack.recoveryPrivacyAndEntitlement.vectors) {
    registerId(vec.id);
    if (vec.id === 'unauthenticated-identifier-only-parity') {
      const r = obs.privacy.unauthId;
      assert.equal(r.existingStatus, vec.expected!.existingStatus);
      assert.equal(r.absentStatus, vec.expected!.absentStatus);
      assert.equal((r.existingBody as { code?: string })?.code, vec.expected!.errorCode);
      if (vec.expected!.equivalentStatusAndJsonBody) assert.deepEqual(r.existingBody, r.absentBody);
      assert.equal(r.providerCallsDelta, vec.expected!.providerCallsDelta);
    } else if (vec.id === 'unauthenticated-raw-header-parity') {
      assert.ok(obs.privacy.unauthRaw.length >= 4);
      for (const r of obs.privacy.unauthRaw) {
        assert.equal(r.existingStatus, vec.expected!.existingStatus);
        assert.equal(r.absentStatus, vec.expected!.absentStatus);
        assert.equal(r.existingCode, vec.expected!.errorCode);
        if (vec.expected!.equivalentStatusAndCode) assert.equal(r.existingCode, r.absentCode);
        assert.equal(r.settlementCallsDelta, vec.expected!.settlementVerifierCallsDelta);
        assert.equal(r.providerCallsDelta, vec.expected!.providerCallsDelta);
      }
    } else if (vec.id === 'bogus-proof-header-parity') {
      assert.deepEqual(obs.privacy.bogusProof.map((r) => r.mode).sort(), [...(vec.probePair!.headerNames as string[])].sort());
      for (const r of obs.privacy.bogusProof) {
        assert.equal(r.existingStatus, vec.expected!.existingStatus);
        assert.equal(r.absentStatus, vec.expected!.absentStatus);
        assert.equal((r.existingBody as { code?: string })?.code, vec.expected!.errorCode);
        if (vec.expected!.equivalentStatusAndJsonBody) assert.deepEqual(r.existingBody, r.absentBody);
        if (vec.expected!.externalVerifierLookupDeltaEqual) assert.equal(r.lookupDeltaExisting, r.lookupDeltaAbsent);
        assert.equal(r.providerCallsDelta, vec.expected!.providerCallsDelta);
      }
    } else if (vec.id === 'foreign-owner-identifier-and-raw-header-parity') {
      const expectedPairs = (vec.probePair!.headerNames as string[]).flatMap((mode) =>
        (vec.probePair!.existingStates as string[]).map((state) => mode + '/' + state));
      assert.deepEqual(obs.privacy.foreignOwner.map((r) => r.mode + '/' + r.state).sort(), expectedPairs.sort());
      for (const r of obs.privacy.foreignOwner) {
        assert.equal(r.existingStatus, vec.expected!.existingStatus);
        assert.equal(r.absentStatus, vec.expected!.absentStatus);
        assert.equal(r.existingCode, vec.expected!.errorCode);
        if (vec.expected!.equivalentStatusAndCode) assert.equal(r.existingCode, r.absentCode);
        assert.equal(r.freshAdmissionOccurred, Boolean(vec.expected!.freshAdmissionAllowed));
        assert.equal(r.providerCallsDelta, vec.expected!.providerCallsDelta);
      }
    } else if (vec.id === 'paired-device-budget-isolation') {
      for (const c of vec.cases ?? []) {
        const cid = String(c.caseId);
        const r = obs.privacy.pairedDeviceCases.get(cid);
        assert.ok(r, `Missing paired-device observation for ${cid}`);
        assert.equal(r.status, c.expectedStatus, `${cid}: status mismatch`);
        if (c.errorCode) assert.equal(r.code, c.errorCode, `${cid}: errorCode mismatch`);
        if (c.matchesAbsentResponse) assert.equal(r.matchesAbsent, true, `${cid}: must match absent response`);
        if (c.foreignAliasMatchesAbsentAliasResponse) {
          assert.equal(r.foreignMatchesAbsent, true, `${cid}: foreign alias must match absent alias`);
        }
      }
    } else if (vec.id === 'network-provenance-proof-and-wallet-did') {
      for (const c of vec.cases ?? []) {
        const cid = String(c.caseId);
        const r = obs.privacy.networkProvenanceCases.get(cid);
        assert.ok(r, `Missing network-provenance observation for ${cid}`);
        assert.equal(r.status, c.expectedStatus, `${cid}: status mismatch`);
      }
    } else if (vec.id === 'dedicated-self-custody-owner-binding-across-restart') {
      const r = obs.privacy.dedicatedRestart;
      assert.equal(r.firstAttemptStatus, vec.expected!.firstAttemptOnOutageStatus);
      assert.equal(r.persistedOwnerDidMatches, vec.expected!.persistedOwnerDidMatchesAuthenticatedOwner);
      assert.equal(r.persistedOrderIdMatches, vec.expected!.persistedOrderIdMatchesAuthoritativeOrder);
      assert.equal(r.postRestartPollStatus, vec.expected!.postRestartOwnerIdentifierPollStatus);
      assert.equal(r.secondChargeCount, vec.expected!.secondChargeCount);
    } else if (vec.id === 'unauthorized-unadmitted-onchain-tx-refused') {
      const r = obs.privacy.unadmittedTx;
      assert.equal(r.unauthorizedStatus, vec.expected!.unauthorizedStatus);
      assert.equal(r.authorizedStatus, vec.expected!.authorizedOwnerStatus);
      assert.equal(r.unauthorizedAdmissionCount, vec.expected!.unauthorizedAdmissionCount);
    } else {
      throw new Error(`Unhandled executable privacy vector: ${vec.id}`);
    }
    executableTsIds.push(vec.id);
  }

  // 4. Delivery lease & artifact race
  for (const vec of pack.deliveryLeaseAndArtifactRace.vectors) {
    registerId(vec.id);
    if (vec.id === 'stale-epoch-fenced-out') {
      assert.match(obs.leaseAndRace.staleEpoch.runner1Error, new RegExp(String(vec.expected.runner1Error)));
      assert.equal(obs.leaseAndRace.staleEpoch.runner2FinalStatus, vec.expected.runner2FinalStatus);
    } else if (vec.id === 'same-digest-loser-must-not-unlink-shared-artifact') {
      const r = obs.leaseAndRace.sameDigestRace;
      assert.equal(r.orderStatusWhenLoserFails, vec.expected.orderStatusWhenLoserFails);
      assert.equal(r.sharedDigestFileStillExists, vec.expected.sharedDigestFileStillExistsAfterLoserFails);
      assert.equal(r.winnerCommitStatus, vec.expected.winnerCommitStatus);
      assert.equal(r.freshReaderExactSha, vec.expected.freshReaderRetrievesExactCommittedSha256);
    } else if (vec.id === 'non-idempotent-provider-interrupted-requires-reconciliation') {
      const r = obs.leaseAndRace.nonIdemReconcile;
      assert.equal(r.recoveryPollStatus, vec.expected.recoveryPollStatus);
      assert.equal(r.reconciliationRequired, vec.expected.reconciliationRequired);
      assert.equal(r.retryAfterPresent, vec.expected.retryAfterPresent);
      assert.equal(r.totalProviderCreationCalls, vec.expected.totalProviderCreationCalls);
    } else {
      throw new Error(`Unhandled executable lease/race vector: ${vec.id}`);
    }
    executableTsIds.push(vec.id);
  }

  // 5. Refund two-phase & idempotency
  for (const vec of pack.refundTwoPhaseAndIdempotency.vectors) {
    registerId(vec.id);
    if (vec.id === 'retry-begin-refund-preserves-original-idempotency-key') {
      assert.equal(obs.refund.retryKey.status, vec.expected!.status);
      assert.equal(obs.refund.retryKey.returnedKey, vec.expected!.returnedRefundIdempotencyKey);
      assert.equal(obs.refund.retryKey.mockBroadcasterTransmittedKey, vec.expected!.mockBroadcasterTransmittedKey);
    } else if (vec.id === 'external-refund-requires-verified-finalized-evidence') {
      for (const c of vec.cases ?? []) {
        const cid = String(c.caseId);
        const r = obs.refund.evidenceCases.get(cid);
        assert.ok(r, `Missing refund evidence observation for ${cid}`);
        if (c.expectedStatus) assert.equal(r.status, c.expectedStatus, `${cid}: status mismatch`);
        if (c.expectedRefundState) assert.equal(r.refundState, c.expectedRefundState, `${cid}: refundState mismatch`);
        if (c.expectedError) assert.match(String(r.error || ''), new RegExp(String(c.expectedError)), `${cid}: error mismatch`);
        if (c.orderRemainsStatus) assert.equal(r.orderRemainsStatus, c.orderRemainsStatus, `${cid}: orderRemainsStatus mismatch`);
      }
    } else {
      throw new Error(`Unhandled executable refund vector: ${vec.id}`);
    }
    executableTsIds.push(vec.id);
  }

  // 6. Post-delivery artifact repair (ported from merged #648)
  for (const vec of pack.postDeliveryArtifactRepair.vectors) {
    registerId(vec.id);
    if (vec.id === 'post-delivery-missing-artifact-manual-reconciliation-and-restore') {
      const r = obs.postDeliveryRepair;
      assert.deepEqual(r.observations, vec.expected.observations);
      assert.equal(r.merchantMissingHttpStatus, vec.expected.merchantMissingHttpStatus);
      assert.equal(r.merchantMissingCode, vec.expected.merchantMissingCode);
      assert.equal(r.merchantMissingReconciliationRequired, vec.expected.merchantMissingReconciliationRequired);
      assert.equal(r.merchantMissingRetryAfterPresent, vec.expected.merchantMissingRetryAfterPresent);
      assert.equal(r.merchantMissingRefundEligible, vec.expected.merchantMissingRefundEligible);
      assert.equal(r.merchantMissingTokenIssued, vec.expected.merchantMissingTokenIssued);
      assert.equal(r.mismatchedBytesRejectedHttpStatus, vec.expected.mismatchedBytesRejectedHttpStatus);
      assert.equal(r.mismatchedBytesRetryAfterPresent, vec.expected.mismatchedBytesRetryAfterPresent);
      assert.equal(r.mismatchedBytesRejectedTokenIssued, vec.expected.mismatchedBytesRejectedTokenIssued);
      assert.equal(r.paused, vec.expected.paused);
      assert.equal(r.scheduledRetryCleared, vec.expected.scheduledRetryCleared);
      assert.equal(r.pausedAfterRestart, vec.expected.pausedAfterRestart);
      assert.equal(r.totalRepairCallsDuringOutage, vec.expected.totalRepairCallsDuringOutage);
      assert.equal(r.addedFailureAttempts, vec.expected.addedFailureAttempts);
      assert.equal(r.repairFailures, vec.expected.repairFailures);
      assert.equal(r.refundEligibleDuringOutage, vec.expected.refundEligibleDuringOutage);
      assert.match(r.refundGuardError, new RegExp(String(vec.expected.refundGuardError)));
      assert.equal(r.historicalOutcomeBucket, vec.expected.historicalOutcomeBucket);
      assert.equal(r.availabilityDuringOutage, vec.expected.availabilityDuringOutage);
      assert.equal(r.paidIdCountUnchanged, vec.expected.paidIdCountUnchanged);
      assert.equal(r.paidIdAndReceiptHashPreservedAcrossStages, vec.expected.paidIdAndReceiptHashPreservedAcrossStages);
      assert.equal(r.restoredStatus, vec.expected.restoredStatus);
      assert.equal(r.restoredReconciliationRequired, vec.expected.restoredReconciliationRequired);
      assert.equal(r.restoredRefundEligible, vec.expected.restoredRefundEligible);
      assert.equal(r.restoredAvailability, vec.expected.restoredAvailability);
      assert.equal(r.restoredBytesMatchReceiptSha256, vec.expected.restoredBytesMatchReceiptSha256);
      assert.equal(r.buyerAcceptanceAfterRestore, vec.expected.buyerAcceptanceAfterRestore);
      assert.equal(r.ledgerBalanced, vec.expected.ledgerBalanced);
    } else {
      throw new Error(`Unhandled post-delivery repair vector: ${vec.id}`);
    }
    executableTsIds.push(vec.id);
  }

  // 6b. #3848 <-> #4774 Settlement-to-Fulfillment Boundary (proposed-adapter, never counted as live HTTP runtime)
  const b3848 = pack.settlementRecoveryBoundary3848;
  assert.equal(b3848.referenceEvidence.unconditional409To503To202Allowed, false, '409 -> 503 -> 202 must NEVER be unconditional');
  assert.equal(b3848.referenceEvidence.transitionTo202RequiresConfirmedSettlement, true);
  assert.equal(b3848.referenceEvidence.transitionTimingCriteria, 'implementation-dependent');
  assert.equal(b3848.referenceEvidence.clientBehaviorNormative, true);
  assert.equal(b3848.referenceEvidence.verify402Commit, '4c527c6');
  assert.equal(b3848.referenceEvidence.observedBaseSepoliaSettlementWindowSeconds, 606);
  assert.equal(b3848.vectors.length, 2);
  for (const vec of b3848.vectors) {
    for (const field of ['operationId', 'paymentIdentifier']) {
      const id = vec.initialState[field];
      assert.ok(typeof id === 'string' && id.trim().length > 0, field);
    }
    assert.equal(vec.initialState.settlementOutcome, 'unknown');
    assert.equal(vec.initialState.confirmedSettlementEvidence, false);
    registerId(vec.id);
    assert.equal(vec.executionStatus, 'proposed-adapter');
    if (vec.id === 'boundary-3848-in-flight-then-stuck-blocks-fulfillment') {
      assert.deepEqual(obs.boundary3848.inFlightThenStuck.inFlightRetry, vec.expected.inFlightRetry);
      assert.deepEqual(obs.boundary3848.inFlightThenStuck.stuckRetry, vec.expected.stuckRetry);
      assert.deepEqual(
        obs.boundary3848.inFlightThenStuck.attemptedUnconfirmedTransitionTo4774,
        vec.expected.attemptedUnconfirmedTransitionTo4774,
      );
    } else if (vec.id === 'boundary-3848-reconciled-confirmed-settlement-enters-4774-reconciliation') {
      const confirmation = vec.reconciledConfirmedSettlement;
      assert.ok(confirmation);
      assert.equal(confirmation.verifiedSettlement, true);
      assert.match(confirmation.paidId, /^tx:eip155:84532:0x[0-9a-f]{64}#0$/);
      assert.equal(vec.reconciledConfirmedNonSettlement?.verifiedSettlement, false);
      assert.equal(vec.reconciledConfirmedNonSettlement?.affirmativeNonSettlementEvidence, true);
      assert.deepEqual(obs.boundary3848.reconciledBranch.confirmedSettlementTransition, vec.expected.confirmedSettlementTransition);
      assert.deepEqual(obs.boundary3848.reconciledBranch.confirmedNonSettlementBranch, vec.expected.confirmedNonSettlementBranch);
    } else {
      throw new Error(`Unhandled #3848 boundary vector: ${vec.id}`);
    }
    proposedAdapterIds.push(vec.id);
  }

  // 6c. Portable delivery evidence (RFC 9530 Content-Digest + pre-payment criteriaHash + independent evaluation separation)
  for (const vec of pack.portableDeliveryEvidence.vectors) {
    registerId(vec.id);
    if (vec.id === 'rfc9530-content-digest-and-deliverable-hash-parity') {
      assert.equal(vec.executionStatus, 'executable-all');
      const r = obs.portableDeliveryEvidence.contentDigestParity;
      assert.equal(r.deliverableHash, vec.expected.deliverableHash);
      assert.equal(r.rfc9530ContentDigest, vec.expected.rfc9530ContentDigest);
      assert.equal(vec.expected.criteriaCommittedBeforePayment, true);
      assert.ok(r.criteriaHashes.length >= 2);
      for (let i = 0; i < r.criteriaHashes.length; i += 1) {
        assert.equal(r.criteriaCanonicalJsons[i], vec.expected.criteriaCanonicalJson);
        assert.equal(r.criteriaHashes[i], vec.expected.criteriaHash);
        digestRecomputedCount += 1;
      }
      digestRecomputedCount += 1;
      executableAllIds.push(vec.id);
    } else if (vec.id === 'prepayment-criteria-hash-mutation-rejected') {
      assert.equal(vec.executionStatus, 'executable-all');
      const r = obs.portableDeliveryEvidence.criteriaMutation;
      assert.equal(vec.committedCriteriaHash, obs.portableDeliveryEvidence.contentDigestParity.criteriaHashes[0],
        'Mutation must be checked against the original pre-payment commitment');
      assert.equal(r.mutatedCriteriaHash, vec.expected.mutatedCriteriaHash);
      assert.equal(r.matchesCommittedCriteriaHash, vec.expected.matchesCommittedCriteriaHash);
      assert.equal(r.matchesCommittedCriteriaHash, false);
      digestRecomputedCount += 1;
      executableAllIds.push(vec.id);
    } else if (vec.id === 'delivered-matching-digest-fails-independent-evaluation') {
      assert.equal(vec.executionStatus, 'proposed-adapter');
      const bundle = vec.evidenceBundle!;
      assert.match(bundle.paidId, /^tx:ccd:testnet:[0-9a-f]{64}#0$/);
      assert.deepEqual(vec.settledPaidIds, [bundle.paidId], 'evaluation requires the same single settled purchase');
      assert.equal(bundle.prePaymentCriteriaHash, obs.portableDeliveryEvidence.contentDigestParity.criteriaHashes[0]);
      assert.equal(bundle.independentEvaluatorVerdict, 'rejected');
      assert.equal(bundle.criteriaCommittedBeforePayment, true);
      assert.deepEqual(obs.portableDeliveryEvidence.independentEvaluationRejection, vec.expected);
      digestRecomputedCount += 1;
      proposedAdapterIds.push(vec.id);
    } else {
      throw new Error(`Unhandled portableDeliveryEvidence vector: ${vec.id}`);
    }
  }

  // 7. Planned independent interoperability fixtures (NEVER counted as passed runtime tests!)
  const hedera = pack.plannedInteroperabilityRuns.hedera;
  assert.equal(hedera.executionStatus, 'planned', 'Hedera interop fixture must remain labeled planned until executed');
  assert.equal(hedera.fixtureRevision, pack.schema, 'Hedera fixtureRevision must pin current pack schema');
  assert.equal(hedera.adapterVersion, null, 'Hedera adapterVersion must remain null until pinned for execution');
  assert.ok(hedera.runRecordRequirements, 'Hedera runRecordRequirements required');
  assert.deepEqual(hedera.runRecordRequirements.requiredPreExecutionFields, [
    'fixtureCommitSha',
    'adapterVersion',
    'scheme',
    'network',
    'expectedOutcomes',
  ]);
  assert.equal(hedera.runRecordRequirements.publishPerPaymentResultsIncludingDiscrepancies, true);
  assert.equal(hedera.runRecordRequirements.useTestIdentifiersOnly, true);
  assert.equal(hedera.runRecordRequirements.excludeCredentials, true);

  assert.ok(hedera.schemes, 'Hedera schemes block required');
  const nativeScheme = hedera.schemes['hedera-native-direct'];
  const gatewayScheme = hedera.schemes['hedera-x402-gateway'];
  assert.ok(nativeScheme && gatewayScheme, 'Both hedera-native-direct and reserved hedera-x402-gateway schemes required');
  assert.equal(nativeScheme.signedPreimageTarget, 'payer_signed_transaction_body_bytes');
  assert.ok(
    nativeScheme.signedBodyRequiredFields.includes('transactionID.accountID') &&
      nativeScheme.signedBodyRequiredFields.includes('transactionID.transactionValidStart'),
    'Hedera native direct scheme must require signed transactionID (accountID + transactionValidStart)',
  );
  assert.equal(
    nativeScheme.signedBodyRequiredFields.includes('consensusTimestamp') ||
      nativeScheme.signedBodyRequiredFields.includes('receiptStatus'),
    false,
    'Hedera native direct signed fields MUST NOT include consensusTimestamp or receiptStatus',
  );
  assert.ok(
    nativeScheme.excludedPostSubmissionFields.includes('consensusTimestamp') &&
      nativeScheme.excludedPostSubmissionFields.includes('receiptStatus'),
    'Hedera native direct scheme must exclude consensusTimestamp and receiptStatus',
  );
  assert.equal(nativeScheme.verifyPayerIndependently, true);
  assert.ok(nativeScheme.confirmedMultiNodeRecovery, 'Hedera confirmedMultiNodeRecovery block required');
  assert.equal(nativeScheme.confirmedMultiNodeRecovery.status, 'confirmed-for-planned-run');
  assert.equal(nativeScheme.confirmedMultiNodeRecovery.consensusRecordAuthoritative, true);
  assert.equal(nativeScheme.confirmedMultiNodeRecovery.allowedAlternateEnvelopeDiffField, 'nodeAccountID');
  assert.equal(nativeScheme.confirmedMultiNodeRecovery.preserveSignedBodyDigestForEvidence, true);
  assert.equal(nativeScheme.confirmedMultiNodeRecovery.independentBuyerEntitlementRequired, true);
  assert.equal(nativeScheme.confirmedMultiNodeRecovery.paymentRelevantFieldsMustMatch, true);
  assert.equal(nativeScheme.confirmedMultiNodeRecovery.transactionIdAloneGrantsRecoveryRights, false);
  assert.equal(gatewayScheme.status, 'reserved-pending-signing-format');
  assert.equal(gatewayScheme.digestInputs, null);

  assert.ok(hedera.expectedRows.length >= 6, 'Hedera planned fixture must pre-commit all 6 confirmed expected rows');
  assert.equal(hedera.actualResults.length, 0, 'Hedera actualResults must remain empty until independent execution');
  const splitRow = hedera.expectedRows.find((r) => r.id === 'hedera-atomic-98-2-split-single-purchase');
  assert.ok(splitRow);
  assert.equal(splitRow.expected.paidIdsCount, 1);
  assert.equal(splitRow.expected.offRailSplitStatus, 'unforwarded');
  assert.equal(splitRow.expected.offRailSplitRequiresTimestamp, true);

  const signedFields = hedera.expectedRows.find((r) => r.id === 'hedera-one-signed-field-credential-mismatch');
  assert.ok(signedFields);
  assert.equal(signedFields.scheme, 'hedera-native-direct');
  assert.equal(signedFields.expected.includeTransactionIdWhenSigned, true);
  assert.equal(signedFields.expected.verifyPayerIndependently, true);
  const reqSigned = signedFields.expected.signedBodyRequiredFields as string[];
  assert.ok(
    Array.isArray(reqSigned) &&
      reqSigned.includes('transactionID.accountID') &&
      reqSigned.includes('transactionID.transactionValidStart') &&
      !reqSigned.includes('consensusTimestamp') &&
      !reqSigned.includes('receiptStatus'),
  );
  assert.deepEqual(signedFields.expected.excludedPostSubmissionFields, ['consensusTimestamp', 'receiptStatus']);

  const multiNodeRow = hedera.expectedRows.find((r) => r.id === 'hedera-multi-node-alternate-envelope-recovery');
  assert.ok(multiNodeRow);
  assert.equal(multiNodeRow.status, 'confirmed-expected-pending-execution');
  assert.equal(multiNodeRow.expected.differsOnlyInField, 'nodeAccountID');
  assert.equal(multiNodeRow.expected.consensusRecordAuthoritative, true);
  assert.equal(multiNodeRow.expected.preserveSignedBodyDigestForEvidence, true);
  assert.equal(multiNodeRow.expected.expectedAlternateEnvelopeStatus, 200);
  assert.equal(multiNodeRow.expected.conflictingPaymentFieldStatus, 409);
  assert.equal(multiNodeRow.expected.conflictingPaymentFieldError, 'recovery_binding_mismatch');
  assert.equal(multiNodeRow.expected.paidIdsCount, 1);
  assert.equal(multiNodeRow.expected.providerCallsDelta, 0);
  assert.equal(multiNodeRow.expected.transactionIdAloneGrantsRecoveryRights, false);

  const expiredRow = hedera.expectedRows.find((r) => r.id === 'hedera-expired-unsettled-vs-inconclusive-lookup');
  assert.ok(expiredRow);
  const expUnsettled = expiredRow.expected.expiredConfirmedUnsettled as Record<string, unknown>;
  const expInconclusive = expiredRow.expected.inconclusiveConsensusLookup as Record<string, unknown>;
  assert.equal(expUnsettled.affirmativeNonSettlementEvidenceRequired, true);
  assert.equal(expUnsettled.duplicateTxResponseEstablishesSettlement, false);
  assert.equal(expUnsettled.paidIdsDelta, 0);
  assert.equal(expUnsettled.requiresFreshTransactionId, true);
  assert.equal(expUnsettled.requiresExplicitNewPurchaseDecision, true);
  assert.equal(expInconclusive.httpStatus, 503);
  assert.equal(expInconclusive.error, 'payment_unresolved');
  assert.equal(expInconclusive.retryAfterPresent, false);
  assert.equal(expInconclusive.declaresUnpaid, false);
  assert.equal(expInconclusive.authorizesNewChargeOrRefund, false);

  const hederaEvalRow = hedera.expectedRows.find((r) => r.id === 'hedera-paid-delivered-failed-independent-evaluation');
  assert.ok(hederaEvalRow);
  assert.equal(hederaEvalRow.expected.paidIdsCount, 1);
  assert.equal(hederaEvalRow.expected.merchantOutcome, 'delivered');
  assert.equal(hederaEvalRow.expected.buyerAcceptance, 'rejected');
  assert.equal(hederaEvalRow.expected.criteriaCommittedBeforePayment, true);
  assert.equal(hederaEvalRow.expected.financialResolutionOwner, 'external_escrow_or_dispute_layer');

  for (const row of hedera.expectedRows) {
    registerId(row.id);
    plannedIds.push(row.id);
  }

  // Planned AgentKoin escrow / independent evaluation interoperability fixture (explicitly planned until executed)
  const agentkoin = pack.plannedInteroperabilityRuns.agentkoin;
  assert.equal(agentkoin.executionStatus, 'planned', 'AgentKoin interop fixture must remain labeled planned until executed');
  assert.equal(agentkoin.fixtureRevision, pack.schema);
  assert.equal(agentkoin.adapterVersion, null, 'AgentKoin adapterVersion must remain null until executed');
  assert.equal(agentkoin.actualResults.length, 0, 'AgentKoin actualResults must remain empty until executed');
  assert.ok(agentkoin.runRecordRequirements);
  assert.equal(agentkoin.runRecordRequirements.publishPerPaymentResultsIncludingDiscrepancies, true);
  assert.equal(agentkoin.runRecordRequirements.useTestIdentifiersOnly, true);
  assert.equal(agentkoin.runRecordRequirements.excludeCredentials, true);
  assert.ok(agentkoin.expectedRows.length >= 2);
  const akEvalRow = agentkoin.expectedRows.find((r) => r.id === 'agentkoin-paid-delivered-valid-sha256-fails-independent-evaluation');
  assert.ok(akEvalRow);
  assert.equal(akEvalRow.expected.paidIdsCount, 1);
  assert.equal(akEvalRow.expected.merchantOutcome, 'delivered');
  assert.equal(akEvalRow.expected.byteIntegrityVerified, true);
  assert.equal(akEvalRow.expected.contentDigestVerified, true);
  assert.equal(akEvalRow.expected.criteriaCommittedBeforePayment, true);
  assert.equal(akEvalRow.expected.buyerAcceptance, 'rejected');
  assert.equal(akEvalRow.expected.financialResolutionOwner, 'external_escrow_or_dispute_layer');
  const akMutRow = agentkoin.expectedRows.find((r) => r.id === 'agentkoin-post-payment-criteria-mutation-rejected');
  assert.ok(akMutRow);
  assert.equal(akMutRow.expected.criteriaCommittedBeforePayment, true);
  assert.equal(akMutRow.expected.criteriaHashMismatchRejected, true);
  for (const row of agentkoin.expectedRows) {
    registerId(row.id);
    plannedIds.push(row.id);
  }

  // Every declared ID must be accounted for in exactly one category!
  assert.equal(
    executableAllIds.length + executableTsIds.length + proposedAdapterIds.length + plannedIds.length,
    allDeclaredIds.size,
    'Every declared vector ID must be accounted for in executable-all, executable-ts, proposed-adapter, or planned',
  );
  return {
    executableAllIds,
    executableTsIds,
    proposedAdapterIds,
    plannedIds,
    digestRecomputedCount,
    ed25519SignaturesVerifiedCount,
  };
}

async function main(): Promise<void> {
  console.log('\n=== x402 Delivery-Recovery Conformance Vectors Verification (x402#4774) ===');

  const packPath = resolve('spec/conformance/x402-delivery-recovery-4774-vectors.json');
  const pack = JSON.parse(readFileSync(packPath, 'utf8')) as DeliveryRecoveryVectorPack;

  // 0. Execute portable paid-ID partition controls + negative decoder/partition controls
  verifyPartitionVectors(pack.clientObservations);
  const partitionObs = new Map<string, string>();
  for (const pv of pack.clientObservations.partitions) {
    partitionObs.set(pv.id, partitionError(pv.paid, pv.outcomes));
  }
  // Injected negative controls for raw wire decoder (truncated chunk + malformed JSON)
  assert.throws(
    () => decodeReply(Buffer.from('HTTP/1.1 413 Payload Too Large\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n10\r\n{"ok":false')),
    /truncated chunk/,
  );
  assert.throws(
    () => decodeReply(Buffer.from('HTTP/1.1 413 Payload Too Large\r\nContent-Type: application/json\r\nContent-Length: 10\r\n\r\n{"ok":fals')),
    /SyntaxError|Unexpected end|JSON/,
  );

  // Collect canonical valid observations
  const canonicalValidObs: ObservedConformanceResults['canonicalValid'] = new Map();
  for (const vec of pack.canonicalRequestDigests.valid) {
    const canonicalFromExpected = `sha256:${createHash('sha256').update(vec.expectedCanonicalJson, 'utf8').digest('hex')}`;
    const inputChecks = vec.rawInputs.map((raw) => {
      const parsed = parseStrictIJsonObject(raw);
      return { isEmpty: parsed.isEmptyBody, digest: computeCanonicalX402RequestDigest(parsed.value) };
    });
    const distinctDigest = vec.distinctFromRawInput
      ? computeCanonicalX402RequestDigest(parseStrictIJsonObject(vec.distinctFromRawInput).value)
      : undefined;
    canonicalValidObs.set(vec.id, { canonicalFromExpected, inputChecks, distinctDigest });
  }

  const canonicalInvalidObs: ObservedConformanceResults['canonicalInvalid'] = new Map();
  const bindingObs: ObservedConformanceResults['binding'] = new Map();
  const proposedAdapterObs: ObservedConformanceResults['proposedAdapter'] = new Map();

  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-4774-vectors-'));
  const prevOrderEnv = process.env.AGENT_OS_ORDER_ENGINE_PATH;
  const prevAgentEnv = process.env.AGENT_OS_ENV;
  try {
    const sellerAddr = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 11) & 0xff).buffer).address;
    const buyerAAddr = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 22) & 0xff).buffer).address;
    const buyerCAddr = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 33) & 0xff).buffer).address;
    const dedicatedAddr = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 44) & 0xff).buffer).address;
    const hostedTreasury = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 55) & 0xff).buffer).address;

    const sellerDid = `did:ccd:testnet:${sellerAddr}`;
    const buyerADid = `did:ccd:testnet:${buyerAAddr}`;
    const buyerAMainDid = `did:ccd:mainnet:${buyerAAddr}`;
    const buyerCDid = `did:ccd:testnet:${buyerCAddr}`;

    const buyerAToken = issueSessionToken(buyerADid, 'seller-studio');
    const buyerAMainToken = issueSessionToken(buyerAMainDid, 'seller-studio');
    const buyerCToken = issueSessionToken(buyerCDid, 'seller-studio');

    // Real Ed25519 keys for testnet vs mainnet accountInfoSource
    const kpTest = generateKeyPairSync('ed25519');
    const pubTestHex = (kpTest.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32).toString('hex');
    const privTestHex = (kpTest.privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer).subarray(-32).toString('hex');
    const signerTest = buildAccountSigner(privTestHex);

    const kpMain = generateKeyPairSync('ed25519');
    const pubMainHex = (kpMain.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32).toString('hex');
    const privMainHex = (kpMain.privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer).subarray(-32).toString('hex');
    const signerMain = buildAccountSigner(privMainHex);

    const orderPath = join(tmpDir, 'orders.sqlite');
    const marketPath = join(tmpDir, 'market.json');
    const ledgerPath = join(tmpDir, 'ledger.sqlite');
    process.env.AGENT_OS_ORDER_ENGINE_PATH = orderPath;

    const worker = new HostedTreasuryWorker({
      enabled: true,
      network: 'ccd:testnet',
      treasuryAddress: hostedTreasury,
      persistPath: ledgerPath,
    });
    worker.ledger.creditFinalizedDeposit({
      ownerDid: buyerADid,
      senderAddress: buyerAAddr,
      recipientAddress: hostedTreasury,
      amountAtomic: '50000000',
      txHash: 'a1'.repeat(32),
      finalizedBlockHeight: 100n,
      finalized: true,
    });

    const seedEng = new AuthoritativeOrderEngine({ persistPath: orderPath, requireCryptographicVerification: false });
    const polB1 = makePolicy({
      policyId: 'pol_4774_b1',
      budgetId: 'bdg_4774_b1',
      ownerDid: buyerADid,
      ownerAddr: buyerAAddr,
      payerAddr: hostedTreasury,
      fundingSource: 'hosted_balance',
    });
    const polB2 = makePolicy({
      policyId: 'pol_4774_b2',
      budgetId: 'bdg_4774_b2',
      ownerDid: buyerADid,
      ownerAddr: buyerAAddr,
      payerAddr: hostedTreasury,
      fundingSource: 'hosted_balance',
    });
    const polDed = makePolicy({
      policyId: 'pol_4774_ded',
      budgetId: 'bdg_4774_ded',
      ownerDid: buyerADid,
      ownerAddr: buyerAAddr,
      payerAddr: dedicatedAddr,
      fundingSource: 'dedicated_payer',
    });
    await seedEng.registerOrUpdatePolicy(polB1);
    await seedEng.registerOrUpdatePolicy(polB2);
    await seedEng.registerOrUpdatePolicy(polDed);

    const baseQuote = {
      network: 'ccd:testnet',
      assetId: 'CCD',
      purchaseAtomic: '5000000',
      feeAssetId: 'CCD',
      buyerFeeAtomic: '0',
      sellerDid,
      sellerOrigin: 'https://agent-os-protocol.com',
      serviceSlug: 'vec-4774-service',
      payeeAddress: sellerAddr,
      operation: 'x402-pay' as const,
      quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
    };
    const ordB1 = (
      await seedEng.requestOrderReservation({
        budgetId: polB1.budgetId,
        idempotencyKey: 'vec_ord_b1',
        requestDigest: 'vec_req_b1',
        buyerAgentDid: polB1.agentDid,
        connectorId: 'vec-conn',
        fundingSource: 'hosted_balance',
        quote: baseQuote,
        payerAvailableAssetAtomic: 50_000_000n,
        payerAvailableFeeAtomic: 50_000_000n,
      })
    ).order!;
    const payB1 = worker.ledger.debitForHostedOrder({
      orderId: ordB1.orderId,
      ownerDid: buyerADid,
      sellerDid,
      amountAtomic: '5000000',
    });
    await seedEng.markSettled(ordB1.orderId, {
      kind: 'hosted_allowance_payable',
      internalPaymentId: payB1.internalPaymentId,
      verifiedOnChain: false,
      actualPurchaseAtomic: '5000000',
      actualBuyerFeeAtomic: '0',
      settledAt: new Date().toISOString(),
    });

    const ordB2 = (
      await seedEng.requestOrderReservation({
        budgetId: polB2.budgetId,
        idempotencyKey: 'vec_ord_b2',
        requestDigest: 'vec_req_b2',
        buyerAgentDid: polB2.agentDid,
        connectorId: 'vec-conn',
        fundingSource: 'hosted_balance',
        quote: baseQuote,
        payerAvailableAssetAtomic: 45_000_000n,
        payerAvailableFeeAtomic: 45_000_000n,
      })
    ).order!;
    const payB2 = worker.ledger.debitForHostedOrder({
      orderId: ordB2.orderId,
      ownerDid: buyerADid,
      sellerDid,
      amountAtomic: '5000000',
    });
    await seedEng.markSettled(ordB2.orderId, {
      kind: 'hosted_allowance_payable',
      internalPaymentId: payB2.internalPaymentId,
      verifiedOnChain: false,
      actualPurchaseAtomic: '5000000',
      actualBuyerFeeAtomic: '0',
      settledAt: new Date().toISOString(),
    });

    // Same buyer and budget, distinct purchase for the pending privacy case.
    const pendingAvailable = BigInt(worker.ledger.getOwnerBalances(buyerADid).availableAtomic);
    const ordPendingB1 = (
      await seedEng.requestOrderReservation({
        budgetId: polB1.budgetId,
        idempotencyKey: 'vec_ord_pending_b1',
        requestDigest: 'vec_req_pending_b1',
        buyerAgentDid: polB1.agentDid,
        connectorId: 'vec-conn',
        fundingSource: 'hosted_balance',
        quote: baseQuote,
        payerAvailableAssetAtomic: pendingAvailable,
        payerAvailableFeeAtomic: pendingAvailable,
      })
    ).order!;
    const payPendingB1 = worker.ledger.debitForHostedOrder({
      orderId: ordPendingB1.orderId,
      ownerDid: buyerADid,
      sellerDid,
      amountAtomic: '5000000',
    });
    await seedEng.markSettled(ordPendingB1.orderId, {
      kind: 'hosted_allowance_payable',
      internalPaymentId: payPendingB1.internalPaymentId,
      verifiedOnChain: false,
      actualPurchaseAtomic: '5000000',
      actualBuyerFeeAtomic: '0',
      settledAt: new Date().toISOString(),
    });

    const dedTx = 'c7'.repeat(32);
    const unadmittedTx = 'c6'.repeat(32);
    const nonIdemTx = 'cb'.repeat(32);
    const ordDed = (
      await seedEng.requestOrderReservation({
        budgetId: polDed.budgetId,
        idempotencyKey: 'vec_ord_ded',
        requestDigest: 'vec_req_ded',
        buyerAgentDid: polDed.agentDid,
        connectorId: 'vec-conn',
        fundingSource: 'dedicated_payer',
        quote: baseQuote,
        payerAvailableAssetAtomic: 40_000_000n,
        payerAvailableFeeAtomic: 40_000_000n,
      })
    ).order!;
    await seedEng.markSettled(ordDed.orderId, {
      kind: 'direct_onchain',
      txHash: dedTx,
      verifiedOnChain: true,
      actualPurchaseAtomic: '5000000',
      actualBuyerFeeAtomic: '0',
      settledAt: new Date().toISOString(),
    });
    seedEng.close();

    const pairing = new DevicePairingStore({ persistPath: join(tmpDir, 'pairing.json') });
    const pairDev = (budgetId: string) => {
      const code = pairing.createPairingCode({
        ownerDid: buyerADid,
        agentDid: polB1.agentDid,
        budgetId,
        policyVersion: 1,
        network: 'ccd:testnet',
        fundingSource: 'hosted_balance',
        payerAddress: hostedTreasury,
      }).code;
      return pairing.claimPairingCode({ code, devicePublicKeyHex: generatePairedDeviceKeyPair().publicKeyHex }).deviceToken;
    };
    const devB1Token = pairDev(polB1.budgetId);
    const devB2Token = pairDev(polB2.budgetId);

    // Mock upstream LLM provider with controlled outage modes
    let providerCalls = 0;
    let nonIdemProviderCalls = 0;
    let failNextDedicated = false;
    const mockProvider = (await import('node:http')).createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.includes('NON_IDEM_DROP')) {
        nonIdemProviderCalls += 1;
        res.destroy();
        return;
      }
      providerCalls += 1;
      if (failNextDedicated && raw.includes('DEDICATED_OUTAGE')) {
        failNextDedicated = false;
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Injected 502 outage' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'conformance-ok' } }] }));
    });
    await new Promise<void>((r) => mockProvider.listen(0, '127.0.0.1', () => r()));
    const providerPort = (mockProvider.address() as { port: number }).port;

    const lobbyStore = new InMemoryLobbyStore();
    const lobbyId = 'lby_vec4774';
    await setProviderKey(lobbyStore, {
      lobbyId,
      provider: 'openai',
      apiKey: 'sk-vec4774-test',
      baseUrl: `http://127.0.0.1:${providerPort}/v1`,
      model: 'gpt-4.1-mini',
      identityRef: sellerDid,
    });

    const market = new X402ServiceMarketplaceStore({ persistPath: marketPath, seedDefaults: false });
    const rails = [
      {
        chain: 'ccd:testnet',
        networkName: 'Concordium Testnet',
        asset: 'CCD',
        amountDisplay: '5',
        amountUsdEstimate: 0.02,
        payTo: sellerAddr,
        scheme: 'x402-concordium' as const,
      },
      {
        chain: 'ccd:mainnet',
        networkName: 'Concordium Mainnet',
        asset: 'CCD',
        amountDisplay: '5',
        amountUsdEstimate: 0.02,
        payTo: sellerAddr,
        scheme: 'x402-concordium' as const,
      },
    ];
    market.publishService({
      slug: 'vec-4774-service',
      title: 'x402 #4774 Conformance Service',
      description: 'Portable delivery-recovery vector harness',
      category: 'research',
      outputType: 'text/markdown',
      agentDid: 'did:ccd:testnet:agent:vec4774-svc',
      agentName: 'Vec4774 Agent',
      publisherDid: sellerDid,
      lobbyId,
      executionMode: 'lobby-api',
      provider: 'openai',
      modelId: 'gpt-4.1-mini',
      backendReady: true,
      providerSupportsIdempotency: true,
      buyerRequirements: { notInEmbargo: false, requiredFacts: [] },
      paymentRails: rails,
    });
    market.publishService({
      slug: 'vec-4774-non-idem',
      title: 'Non-Idempotent Service',
      description: 'Undeclared/disabled idempotency reconciliation control',
      category: 'research',
      outputType: 'text/markdown',
      agentDid: 'did:ccd:testnet:agent:vec4774-ni',
      agentName: 'Vec4774 NonIdem',
      publisherDid: sellerDid,
      lobbyId,
      executionMode: 'lobby-api',
      provider: 'openai',
      modelId: 'gpt-4.1-mini',
      backendReady: true,
      providerSupportsIdempotency: false,
      buyerRequirements: { notInEmbargo: false, requiredFacts: [] },
      paymentRails: rails,
    });

    // Helper: derive BOTH outputSha256 and receipt outputSha256 from the EXACT same text!
    const makeReceipt = (txHash: string, paymentId: string, text: string, network = 'ccd:testnet') => ({
      schema: 'agent-os-x402-delivery-receipt/v1' as const,
      receiptId: `rcpt_${paymentId}`,
      serviceSlug: 'vec-4774-service',
      agentDid: 'did:ccd:testnet:agent:vec4774-svc',
      publisherDid: sellerDid,
      paymentId,
      network,
      asset: 'CCD',
      amountDisplay: '5',
      payTo: sellerAddr,
      payer: buyerAAddr,
      txHash,
      verifiedOnChain: true,
      settlementMode: 'x402-instant' as const,
      dryRun: false,
      outputContentType: 'text/markdown',
      outputSha256: createHash('sha256').update(text, 'utf8').digest('hex'),
      deliveredAt: new Date().toISOString(),
    });

    const bindDigest = pack.canonicalRequestDigests.valid[0]!.expectedDigest;
    const bindTx = 'c3'.repeat(32);
    const okText = 'conformance-ok';
    const okHash = createHash('sha256').update(okText, 'utf8').digest('hex');
    const legacyText = 'legacy-conformance-ok';
    const legacyHash = createHash('sha256').update(legacyText, 'utf8').digest('hex');

    // Seed bound direct fulfilled (`pi_bind_01`), legacy (`pi_legacy_01`), direct pending (`pi_direct_pending_1`),
    // mainnet bare-payer (`pi_mainnet_bare_1`), and hosted B1 (`pi_priv_hosted_a`), B2 (`pi_priv_hosted_b2`), & pending B1 (`pi_priv_pending_b1`)
    const settled: string[] = [];
    const seedFulfilled = (opts: {
      txHash: string;
      paymentId: string;
      paymentIdentifier: string;
      text: string;
      ownerDid?: string;
      orderId?: string;
      payer?: string;
      network?: string;
      requestDigest?: string;
      stripDigest?: boolean;
    }) => {
      const textHash = createHash('sha256').update(opts.text, 'utf8').digest('hex');
      const net = opts.network ?? 'ccd:testnet';
      market.verifyAndConsumePayment(
        'vec-4774-service',
        {
          paymentId: opts.paymentId,
          paymentIdentifier: opts.paymentIdentifier,
          txEventIndex: 0,
          network: net,
          asset: 'CCD',
          payTo: sellerAddr,
          amountDisplay: '5',
          payer: opts.payer ?? buyerAAddr,
          txHash: opts.txHash,
        },
        {
          ownerDid: opts.ownerDid,
          orderId: opts.orderId,
          paymentIdentifier: opts.paymentIdentifier,
          txEventIndex: 0,
          evidenceType: 'simple_transfer',
        },
      );
      settled.push(`tx:${net}:${opts.txHash}#0`);
      market.recordFulfilledOrder({
        slug: 'vec-4774-service',
        txHash: opts.txHash,
        paymentId: opts.paymentId,
        paymentIdentifier: opts.paymentIdentifier,
        txEventIndex: 0,
        ...(opts.ownerDid ? { ownerDid: opts.ownerDid } : {}),
        ...(opts.orderId ? { orderId: opts.orderId } : {}),
        payer: opts.payer ?? buyerAAddr,
        ...(opts.requestDigest ? { requestDigest: opts.requestDigest } : {}),
        orderRef: `ord_ref_${opts.paymentId}`,
        contentType: 'text/markdown',
        text: opts.text,
        sha256: textHash,
        providerUsed: 'openai',
        modelUsed: 'gpt-4.1-mini',
        liveModelExecuted: true,
        receipt: makeReceipt(opts.txHash, opts.paymentId, opts.text, net),
        fulfilledAt: new Date().toISOString(),
      });
      if (opts.stripDigest) {
        for (const rec of (market as any).fulfilledOrders.values()) {
          if (rec.paymentIdentifier === opts.paymentIdentifier) delete rec.requestDigest;
        }
      }
    };

    seedFulfilled({
      txHash: bindTx,
      paymentId: 'pay_bind_01',
      paymentIdentifier: 'pi_bind_01',
      text: okText,
      requestDigest: bindDigest,
    });
    seedFulfilled({
      txHash: 'c9'.repeat(32),
      paymentId: 'pay_legacy_01',
      paymentIdentifier: 'pi_legacy_01',
      text: legacyText,
      stripDigest: true,
    });
    seedFulfilled({
      txHash: 'c8'.repeat(32),
      paymentId: 'pay_mainnet_bare_1',
      paymentIdentifier: 'pi_mainnet_bare_1',
      text: okText,
      network: 'ccd:mainnet',
      requestDigest: bindDigest,
    });
    seedFulfilled({
      txHash: `hosted:${payB1.internalPaymentId}`,
      paymentId: 'pay_priv_b1',
      paymentIdentifier: 'pi_priv_hosted_a',
      text: okText,
      ownerDid: buyerADid,
      orderId: ordB1.orderId,
      payer: buyerADid,
      requestDigest: bindDigest,
    });
    seedFulfilled({
      txHash: `hosted:${payB2.internalPaymentId}`,
      paymentId: 'pay_priv_b2',
      paymentIdentifier: 'pi_priv_hosted_b2',
      text: okText,
      ownerDid: buyerADid,
      orderId: ordB2.orderId,
      payer: buyerADid,
      requestDigest: bindDigest,
    });
    market.verifyAndConsumePayment(
      'vec-4774-service',
      {
        paymentId: 'pay_direct_pending_1',
        paymentIdentifier: 'pi_direct_pending_1',
        txEventIndex: 0,
        network: 'ccd:testnet',
        asset: 'CCD',
        payTo: sellerAddr,
        amountDisplay: '5',
        payer: buyerAAddr,
        txHash: 'ca'.repeat(32),
      },
      { paymentIdentifier: 'pi_direct_pending_1', txEventIndex: 0, evidenceType: 'simple_transfer' },
    );
    settled.push(`tx:ccd:testnet:${'ca'.repeat(32)}#0`);
    market.recordPendingDelivery({
      slug: 'vec-4774-service',
      txHash: 'ca'.repeat(32),
      paymentId: 'pay_direct_pending_1',
      paymentIdentifier: 'pi_direct_pending_1',
      txEventIndex: 0,
      payer: buyerAAddr,
      network: 'ccd:testnet',
      asset: 'CCD',
      amountDisplay: '5',
      paidRail: rails[0],
      originalInput: { prompt: 'Generate crest', agentName: 'Buyer A' },
      error: 'Simulated pending',
      recordedAt: new Date().toISOString(),
    });
    market.verifyAndConsumePayment(
      'vec-4774-service',
      {
        paymentId: 'pay_priv_pending_b1',
        paymentIdentifier: 'pi_priv_pending_b1',
        txEventIndex: 0,
        network: 'ccd:testnet',
        asset: 'CCD',
        payTo: sellerAddr,
        amountDisplay: '5',
        payer: buyerADid,
        txHash: `hosted:${payPendingB1.internalPaymentId}`,
      },
      { ownerDid: buyerADid, orderId: ordPendingB1.orderId, paymentIdentifier: 'pi_priv_pending_b1', txEventIndex: 0, evidenceType: 'simple_transfer' },
    );
    settled.push(`tx:ccd:testnet:hosted:${payPendingB1.internalPaymentId}#0`);
    market.recordPendingDelivery({
      slug: 'vec-4774-service',
      txHash: `hosted:${payPendingB1.internalPaymentId}`,
      paymentId: 'pay_priv_pending_b1',
      paymentIdentifier: 'pi_priv_pending_b1',
      txEventIndex: 0,
      ownerDid: buyerADid,
      orderId: ordPendingB1.orderId,
      payer: buyerADid,
      settlementKind: 'hosted_allowance_payable',
      internalPaymentId: payPendingB1.internalPaymentId,
      network: 'ccd:testnet',
      asset: 'CCD',
      amountDisplay: '5',
      paidRail: rails[0],
      originalInput: { prompt: 'Generate crest', agentName: 'Buyer A' },
      error: 'Pending hosted B1',
      recordedAt: new Date().toISOString(),
    });

    // The replay inventory can agree with a fabricated alias. Independently
    // reconcile the testnet hosted records with the actual SQLite debits.
    const hostedKey = (paidId: string) => 'tx:ccd:testnet:hosted:' + paidId + '#0';
    const readDebits = (id: string, ledger: typeof worker.ledger) => {
      const byOrder = new Map<string, string>();
      for (const entry of ledger.listJournalEntries(Number.MAX_SAFE_INTEGER)) {
        if (entry.kind !== 'order_payable_commit') continue;
        const pos = entry.referenceId.lastIndexOf(':');
        assert.ok(pos > 0 && pos < entry.referenceId.length - 1, id);
        const orderId = entry.referenceId.slice(0, pos);
        assert.ok(!byOrder.has(orderId), id + ': duplicate hosted debit');
        byOrder.set(orderId, entry.referenceId.slice(pos + 1));
      }
      return byOrder;
    };
    const checkHosted = (id: string) => {
      const byOrder = readDebits(id, worker.ledger);
      type Row = { txHash: string; orderId?: string; internalPaymentId?: string };
      const rows = JSON.parse(readFileSync(marketPath, 'utf8')) as {
        fulfilledOrders: Record<string, Row>;
        pendingDeliveries: Record<string, Row>;
      };
      const ids = (records: Record<string, Row>) => Object.values(records)
        .filter((r) => r.txHash.startsWith('hosted:') || r.internalPaymentId !== undefined || byOrder.has(r.orderId ?? ''))
        .map((r) => {
          const paidId = byOrder.get(r.orderId ?? '');
          assert.ok(paidId, id + ': hosted outcome without a ledger debit');
          assert.equal(r.txHash, 'hosted:' + paidId, id + ': hosted reference differs from ledger');
          if (r.internalPaymentId !== undefined) assert.equal(r.internalPaymentId, paidId, id);
          return hostedKey(paidId);
        });
      reportPartition(id + '-hosted-ledger', [...byOrder.values()].map(hostedKey), {
        delivered: ids(rows.fulfilledOrders), pending: ids(rows.pendingDeliveries), refunded: [], unknown: [],
      });
    };
    checkHosted('seed');

    // Spy admissions for wire-refusal zero-mutation check
    let admissions = 0;
    const origConsume = market.verifyAndConsumePayment.bind(market);
    market.verifyAndConsumePayment = (...args) => {
      admissions += 1;
      return origConsume(...args);
    };

    // Controlled on-chain settlement verifier spy
    let settlementVerifierCalls = 0;
    const verifyPaymentOnChain = async (params: {
      rail: { chain: string; asset: string; payTo: string };
      payment: { txHash?: string; amountAtomic?: string };
    }) => {
      settlementVerifierCalls += 1;
      if (params.payment.txHash === dedTx) {
        return {
          ok: true as const,
          txHash: dedTx,
          network: params.rail.chain,
          asset: params.rail.asset,
          sender: dedicatedAddr,
          recipient: params.rail.payTo,
          amountAtomic: params.payment.amountAtomic ?? '5000000',
          blockHash: 'd6'.repeat(32),
          verifiedEventIndex: 0,
          verifiedEvidenceType: 'simple_transfer' as const,
          verifiedAt: new Date().toISOString(),
        };
      }
      if (params.payment.txHash === unadmittedTx || params.payment.txHash === nonIdemTx) {
        return {
          ok: true as const,
          txHash: params.payment.txHash,
          network: params.rail.chain,
          asset: params.rail.asset,
          sender: buyerAAddr,
          recipient: params.rail.payTo,
          amountAtomic: params.payment.amountAtomic ?? '5000000',
          blockHash: 'd5'.repeat(32),
          verifiedEventIndex: 0,
          verifiedEvidenceType: 'simple_transfer' as const,
          verifiedAt: new Date().toISOString(),
        };
      }
      throw new Error('TX_NOT_FOUND_ON_CHAIN');
    };

    let accountInfoLookups = 0;
    const accountInfoSource = {
      getAccountInfo: async (address: string, network: 'mainnet' | 'testnet') => {
        accountInfoLookups += 1;
        if (address !== buyerAAddr) return null;
        return {
          accountAddress: AccountAddress.fromBase58(buyerAAddr),
          accountThreshold: 1,
          accountCredentials: {
            0: {
              value: {
                contents: {
                  credentialPublicKeys: {
                    threshold: 1,
                    keys: { 0: { verifyKey: network === 'mainnet' ? pubMainHex : pubTestHex } },
                  },
                },
              },
            },
          },
        } as any;
      },
    };

    process.env.AGENT_OS_ENV = 'production';
    const srv = await startLobbyServer({
      port: 0,
      store: lobbyStore,
      x402ServiceMarketplace: market,
      hostedTreasuryWorker: worker,
      devicePairingStore: pairing,
      accountInfoSource,
      verifyX402PaymentOnChain: verifyPaymentOnChain,
    });

    try {
      const base = `http://127.0.0.1:${srv.port}`;

      // 0b. Wire-level HTTP/1.1 413 BODY_TOO_LARGE refusals (content-length + chunked)
      // plus 1,048,576-byte boundary recovery check and store-delta verification
      const freshWireHeader = encodeX402PaymentHeader({
        paymentId: 'pay_wire_refusal',
        paymentIdentifier: 'pi_wire_refusal',
        network: 'ccd:testnet',
        asset: 'CCD',
        decimals: 6,
        amountAtomic: '5000000',
        payer: buyerAAddr,
        payTo: sellerAddr,
        txHash: 'ef'.repeat(32),
        txEventIndex: 0,
      });
      const wireRefusalObs = await verifyWireRefusal(
        pack.clientObservations,
        srv.port,
        freshWireHeader,
        marketPath,
        orderPath,
        settled,
        () => ({ verifier: settlementVerifierCalls, provider: providerCalls, admissions }),
      );

      const invokeWithPartitionCheck = async (id: string, init: RequestInit) => {
        const response = await fetch(`${base}/x402/services/vec-4774-service/invoke`, init);
        await response.clone().arrayBuffer();
        checkMarket(id, marketPath, settled);
        checkHosted(id);
        return response;
      };

      // Guard against an off-by-one or a fix that refuses every large request
      const atLimit = await invokeWithPartitionCheck('empty-poll-at-limit', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agent-os-recovery': '1',
          'x-payment-identifier': 'pi_bind_01',
          Authorization: `Bearer ${buyerAToken}`,
        },
        body: '{}'.padEnd(1_048_576),
      });
      assert.equal(atLimit.status, 200);
      assert.equal(((await atLimit.json()) as { recoveredExisting?: boolean }).recoveredExisting, true);

      // 1b. Invalid raw bodies (unit + live HTTP)
      for (const bad of pack.canonicalRequestDigests.invalidRawBodies) {
        let unitErr: string | undefined;
        try {
          parseStrictIJsonObject(bad.rawBody);
        } catch (err) {
          unitErr = err instanceof Error ? err.message : String(err);
        }
        const res = await invokeWithPartitionCheck(bad.id, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-agent-os-recovery': '1',
            'x-payment-identifier': 'pi_bind_01',
            Authorization: `Bearer ${buyerAToken}`,
          },
          body: bad.rawBody,
        });
        const body = (await res.json()) as { code?: string };
        canonicalInvalidObs.set(bad.id, { unitErrorMessage: unitErr, httpStatus: res.status, httpCode: body.code });
      }

      // 2. Recovery binding & conflict observations (HTTP runtime vs explicit proposed-adapter harness)
      for (const vec of pack.recoveryBindingAndConflict.vectors) {
        if (vec.executionStatus === 'proposed-adapter') {
          assert.ok(vec.schemeAdapter, `${vec.id}: schemeAdapter required`);
          const storedAuth = vec.stored.signedAuthorization as Record<string, unknown>;
          const reqAuth = vec.recoveryRequest.signedAuthorization as Record<string, unknown>;
          const allKeys = new Set([...Object.keys(storedAuth), ...Object.keys(reqAuth)]);
          const changedFieldNames = [...allKeys].filter(
            (k) => canonicalJcs(storedAuth[k]) !== canonicalJcs(reqAuth[k]),
          );
          const storedAdapter = runProposedCredentialAdapter(
            vec.schemeAdapter,
            storedAuth,
            String(vec.stored.signatureHex),
          );
          const reqAdapter = runProposedCredentialAdapter(
            vec.schemeAdapter,
            reqAuth,
            String(vec.recoveryRequest.signatureHex),
          );
          const harness = new ProposedBindingHarness();
          assert.ok(storedAdapter.ok && storedAdapter.signatureVerified);
          assert.equal(storedAdapter.payer, vec.schemeAdapter.verifiedPayer);
          const scope = String(vec.stored.merchantScope ?? '');
          const pid = String(vec.stored.paymentIdentifier ?? '');
          assert.ok(scope && pid);
          assert.equal(scope, vec.merchantScope);
          const reqDigest = String(vec.stored.requestDigest);
          const storedSettlementRef = typeof vec.stored.settlementReference === 'string' ? vec.stored.settlementReference : undefined;
          const suppliedSettlementRef =
            typeof vec.recoveryRequest.suppliedSettlementReference === 'string'
              ? vec.recoveryRequest.suppliedSettlementReference
              : undefined;
          const request = {
            merchantScope: String(vec.recoveryRequest.merchantScope ?? ''),
            paymentIdentifier: String(vec.recoveryRequest.paymentIdentifier ?? ''),
            authenticatedCallerPayer: vec.schemeAdapter.verifiedPayer,
            rawBody: String(vec.recoveryRequest.rawBody),
            verifiedCredential: reqAdapter,
            ...(suppliedSettlementRef !== undefined ? { suppliedSettlementReference: suppliedSettlementRef } : {}),
          };
          harness.admit({
            merchantScope: scope,
            paymentIdentifier: pid,
            requestDigest: reqDigest,
            verifiedPayer: storedAdapter.payer,
            credentialDigest: storedAdapter.credentialDigest,
            ...(storedSettlementRef !== undefined ? { verifiedSettlementReference: storedSettlementRef } : {}),
            receiptSha256: okHash,
          });
          const beforeSnap = harness.snapshot(scope, pid);
          const beforeAdmissions = harness.admissions;
          const beforeProviderCalls = harness.providerCalls;
          const beforeLedgerEntries = harness.ledgerEntries;
          const original = {
            merchantScope: scope,
            paymentIdentifier: pid,
            authenticatedCallerPayer: vec.schemeAdapter.verifiedPayer,
            rawBody: String(vec.recoveryRequest.rawBody),
            verifiedCredential: storedAdapter,
            ...(storedSettlementRef !== undefined ? { suppliedSettlementReference: storedSettlementRef } : {}),
          };
          const foreignCheck = harness.recover({ ...original, authenticatedCallerPayer: buyerCAddr });
          const foreignWithBadRef = suppliedSettlementRef
            ? harness.recover({ ...request, authenticatedCallerPayer: buyerCAddr })
            : foreignCheck;
          assert.deepEqual(foreignCheck, { httpStatus: 404, body: { error: 'recovery_not_found' } });
          assert.deepEqual(foreignWithBadRef, { httpStatus: 404, body: { error: 'recovery_not_found' } });
          for (const change of [{ merchantScope: scope + '/other' }, { paymentIdentifier: pid + '_other' }]) {
            const refused = harness.recover({ ...request, ...change });
            assert.deepEqual(refused, { httpStatus: 404, body: { error: 'recovery_not_found' } });
          }
          const invalid = runProposedCredentialAdapter(vec.schemeAdapter, storedAuth, '00'.repeat(64));
          assert.equal(invalid.ok, false);
          assert.equal(invalid.credentialDigest, storedAdapter.credentialDigest);
          let observedInvalidAuthStatus = 0;
          for (const merchantScope of [scope, scope + '/other']) {
            const refused = harness.recover({ ...original, merchantScope, verifiedCredential: invalid });
            assert.deepEqual(refused, { httpStatus: 401, body: { error: 'recovery_auth_required' } });
            observedInvalidAuthStatus = refused.httpStatus;
          }
          const changedBody = harness.recover({ ...request, rawBody: JSON.stringify({ prompt: 'other terms' }) });
          assert.deepEqual(changedBody, {
            httpStatus: 409, body: { error: 'recovery_binding_mismatch', bindingField: 'requestDigest' },
          });
          const conflictRes = harness.recover(request);
          const conflictBodyJson = JSON.stringify(conflictRes.body);
          let alternateEventIndexConflictStatus: number | undefined;
          let alternateEventIndexConflictBody: Record<string, unknown> | undefined;
          let omittedSettlementReferenceStatus: number | undefined;
          let omittedSettlementReferenceRecovered: boolean | undefined;
          let omittedSettlementReferenceReceiptMatches: boolean | undefined;
          if (vec.id === 'settlement-reference-mismatch-409') {
            assert.deepEqual(conflictRes, {
              httpStatus: 409,
              body: { error: 'recovery_binding_mismatch', bindingField: 'settlementReference' },
            });
            const altIdxRef = String(vec.recoveryRequest.alternateConflictingEventIndexReference ?? '');
            const altRes = harness.recover({ ...request, suppliedSettlementReference: altIdxRef });
            alternateEventIndexConflictStatus = altRes.httpStatus;
            alternateEventIndexConflictBody = altRes.body;
            // Omitting settlement reference preserves successful recovery when buyer never received tx hash
            const omittedRes = harness.recover({
              merchantScope: scope,
              paymentIdentifier: pid,
              authenticatedCallerPayer: vec.schemeAdapter.verifiedPayer,
              rawBody: String(vec.recoveryRequest.rawBody),
              verifiedCredential: storedAdapter,
            });
            omittedSettlementReferenceStatus = omittedRes.httpStatus;
            omittedSettlementReferenceRecovered = Boolean(omittedRes.body.recoveredExisting);
            omittedSettlementReferenceReceiptMatches = omittedRes.body.receiptSha256 === okHash;
          } else {
            assert.deepEqual(conflictRes, {
              httpStatus: 409, body: { error: 'recovery_binding_mismatch', bindingField: 'credentialDigest' },
            });
          }
          const afterSnap = harness.snapshot(scope, pid);
          const afterAdmissions = harness.admissions;
          const afterProviderCalls = harness.providerCalls;
          const afterLedgerEntries = harness.ledgerEntries;
          const originalRetry = harness.recover(original);
          assert.equal(originalRetry.body.receiptSha256, okHash);
          assert.equal(harness.admissions, beforeAdmissions);
          assert.equal(harness.providerCalls, beforeProviderCalls);
          assert.equal(harness.ledgerEntries, beforeLedgerEntries);
          assert.deepEqual(harness.snapshot(scope, pid), beforeSnap);
          const disclosesPrivateOutputOrToken =
            conflictBodyJson.includes(okHash) ||
            conflictBodyJson.includes('artifactAccessToken') ||
            conflictBodyJson.includes('artifactUrl') ||
            conflictBodyJson.includes('output');
          proposedAdapterObs.set(vec.id, {
            changedFieldNames,
            storedAdapter,
            reqAdapter,
            foreignPayerRefusedStatus: foreignCheck.httpStatus,
            invalidAuthStatus: observedInvalidAuthStatus,
            conflictHttpStatus: conflictRes.httpStatus,
            conflictBody: conflictRes.body,
            conflictBodyJson,
            alternateEventIndexConflictStatus,
            alternateEventIndexConflictBody,
            omittedSettlementReferenceStatus,
            omittedSettlementReferenceRecovered,
            omittedSettlementReferenceReceiptMatches,
            providerCallsDelta: afterProviderCalls - beforeProviderCalls,
            admissionsDelta: afterAdmissions - beforeAdmissions,
            ledgerDeltaZero: afterLedgerEntries === beforeLedgerEntries,
            disclosesPrivateOutputOrToken,
            originalBindingUnchanged: JSON.stringify(beforeSnap) === JSON.stringify(afterSnap),
            postRefusalRetryStatus: originalRetry.httpStatus,
            postRefusalRetryRecoveredExisting: Boolean(originalRetry.body.recoveredExisting),
            postRefusalRetryReceiptMatches: originalRetry.body.receiptSha256 === okHash,
          });
          continue;
        }
        const payId = String(vec.recoveryRequest.paymentIdentifier);
        const rawBody = String(vec.recoveryRequest.rawBody ?? '{}');
        const callerToken = vec.recoveryRequest.caller === 'authenticated-buyer-c' ? buyerCToken : buyerAToken;
        const extraHeaders: Record<string, string> = {};
        if (vec.recoveryRequest.suppliedTxHash) {
          extraHeaders['payment-signature'] = encodeX402PaymentHeader({
            paymentId: 'pay_bind_01',
            paymentIdentifier: payId,
            txEventIndex: 0,
            network: 'ccd:testnet',
            asset: 'CCD',
            payTo: sellerAddr,
            amountAtomic: '5000000',
            decimals: 6,
            payer: vec.recoveryRequest.caller === 'authenticated-buyer-c' ? buyerCAddr : buyerAAddr,
            txHash: String(vec.recoveryRequest.suppliedTxHash),
          });
        }
        const storedBefore = market.getFulfilledOrder('vec-4774-service', { paymentIdentifier: 'pi_bind_01', ownerScope: buyerAAddr });
        const beforeSnap = storedBefore
          ? {
              txHash: storedBefore.txHash,
              requestDigest: storedBefore.requestDigest,
              paymentId: storedBefore.paymentId,
              orderRef: storedBefore.orderRef,
              sha256: storedBefore.sha256,
            }
          : null;
        const ledgerBefore = {
          buyerA: worker.ledger.getOwnerBalances(buyerADid),
          sellerPayable: worker.ledger.getSellerPayableAtomic(sellerDid),
        };
        const beforeCalls = providerCalls;
        const beforeAdmissions = admissions;
        const res = await invokeWithPartitionCheck(vec.id, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-agent-os-recovery': '1',
            'x-payment-identifier': payId,
            Authorization: `Bearer ${callerToken}`,
            ...extraHeaders,
          },
          body: rawBody,
        });
        const j = (await res.json()) as {
          code?: string;
          recoveredExisting?: boolean;
          output?: { text?: string; sha256?: string; privateAccessToken?: string; artifactUrl?: string };
          privateAccessToken?: string;
          artifactUrl?: string;
          privateArtifactUrl?: string;
          deliveryReceipt?: { outputSha256?: string };
        };
        const storedAfter = market.getFulfilledOrder('vec-4774-service', { paymentIdentifier: 'pi_bind_01', ownerScope: buyerAAddr });
        const afterSnap = storedAfter
          ? {
              txHash: storedAfter.txHash,
              requestDigest: storedAfter.requestDigest,
              paymentId: storedAfter.paymentId,
              orderRef: storedAfter.orderRef,
              sha256: storedAfter.sha256,
            }
          : null;
        const ledgerAfter = {
          buyerA: worker.ledger.getOwnerBalances(buyerADid),
          sellerPayable: worker.ledger.getSellerPayableAtomic(sellerDid),
        };
        const refusalAdmissionsDelta = admissions - beforeAdmissions;
        const refusalCallsDelta = providerCalls - beforeCalls;
        const disclosesPrivateOutputOrToken = Boolean(
          j.output || j.privateAccessToken || j.artifactUrl || j.privateArtifactUrl,
        );

        let matchesAbsentResponse: boolean | undefined;
        if (vec.id === 'foreign-caller-conflicting-terms-404') {
          const absentRes = await invokeWithPartitionCheck('foreign-caller-conflicting-terms-absent-control', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': 'pi_foreign_conflict_absent_control',
              Authorization: `Bearer ${callerToken}`,
              'payment-signature': encodeX402PaymentHeader({
                paymentId: 'pay_bind_01',
                paymentIdentifier: 'pi_foreign_conflict_absent_control',
                txEventIndex: 0,
                network: 'ccd:testnet',
                asset: 'CCD',
                payTo: sellerAddr,
                amountAtomic: '5000000',
                decimals: 6,
                payer: buyerCAddr,
                txHash: String(vec.recoveryRequest.suppliedTxHash),
              }),
            },
            body: rawBody,
          });
          const absentBody = await absentRes.json();
          matchesAbsentResponse = res.status === absentRes.status && JSON.stringify(j) === JSON.stringify(absentBody);
        }

        let postRefusalOriginalRetryStatus: number | undefined;
        let postRefusalOriginalRetryRecoveredExisting: boolean | undefined;
        let postRefusalOriginalRetryOutputSha256: string | undefined;
        let postRefusalOriginalRetryReceiptSha256: string | undefined;
        let postRefusalOriginalRetryProviderCallsDelta: number | undefined;
        if (vec.id === 'tx-reference-mismatch-403') {
          const retryCallsBefore = providerCalls;
          const retryRes = await invokeWithPartitionCheck('tx-reference-mismatch-post-refusal-original-retry', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-recovery': '1',
              'x-payment-identifier': payId,
              Authorization: `Bearer ${buyerAToken}`,
              'payment-signature': encodeX402PaymentHeader({
                paymentId: 'pay_bind_01',
                paymentIdentifier: payId,
                txEventIndex: 0,
                network: 'ccd:testnet',
                asset: 'CCD',
                payTo: sellerAddr,
                amountAtomic: '5000000',
                decimals: 6,
                payer: buyerAAddr,
                txHash: bindTx,
              }),
            },
            body: rawBody,
          });
          const retryJson = (await retryRes.json()) as {
            recoveredExisting?: boolean;
            output?: { sha256?: string };
            deliveryReceipt?: { outputSha256?: string };
          };
          postRefusalOriginalRetryStatus = retryRes.status;
          postRefusalOriginalRetryRecoveredExisting = retryJson.recoveredExisting;
          postRefusalOriginalRetryOutputSha256 = retryJson.output?.sha256;
          postRefusalOriginalRetryReceiptSha256 = retryJson.deliveryReceipt?.outputSha256;
          postRefusalOriginalRetryProviderCallsDelta = providerCalls - retryCallsBefore;
        }

        bindingObs.set(vec.id, {
          httpStatus: res.status,
          errorCode: j.code,
          recoveredExisting: j.recoveredExisting,
          outputText: j.output?.text,
          outputSha256: j.output?.sha256,
          receiptSha256: j.deliveryReceipt?.outputSha256,
          expectedTextHash: payId === 'pi_legacy_01' ? legacyHash : okHash,
          providerCallsDelta: refusalCallsDelta,
          admissionsDelta: refusalAdmissionsDelta,
          ledgerDeltaZero: JSON.stringify(ledgerBefore) === JSON.stringify(ledgerAfter),
          disclosesPrivateOutputOrToken,
          matchesAbsentResponse,
          originalBindingUnchanged: JSON.stringify(beforeSnap) === JSON.stringify(afterSnap) && storedAfter?.txHash === bindTx && storedAfter?.requestDigest === bindDigest,
          postRefusalOriginalRetryStatus,
          postRefusalOriginalRetryRecoveredExisting,
          postRefusalOriginalRetryOutputSha256,
          postRefusalOriginalRetryReceiptSha256,
          postRefusalOriginalRetryProviderCallsDelta,
        });
      }

      // 3. Recovery privacy & entitlement observations
      const calls0 = providerCalls;
      const uEx = await fetch(`${base}/x402/services/vec-4774-service/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agent-os-recovery': '1', 'x-payment-identifier': 'pi_priv_hosted_a' },
        body: '{}',
      });
      const uAb = await fetch(`${base}/x402/services/vec-4774-service/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agent-os-recovery': '1', 'x-payment-identifier': 'pi_nonexistent_oracle_probe_999' },
        body: '{}',
      });
      const unauthIdObs = {
        existingStatus: uEx.status,
        absentStatus: uAb.status,
        existingBody: await uEx.json(),
        absentBody: await uAb.json(),
        providerCallsDelta: providerCalls - calls0,
      };

      const unauthRawObs: ObservedConformanceResults['privacy']['unauthRaw'] = [];
      for (const hdr of ['x-payment', 'payment-signature']) {
        for (const existingAlias of ['pi_bind_01', 'pi_direct_pending_1']) {
          const sBefore = settlementVerifierCalls;
          const pBefore = providerCalls;
          const rawReq = (id: string) =>
            fetch(`${base}/x402/services/vec-4774-service/invoke`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-agent-os-recovery': '1',
                'x-payment-identifier': id,
                [hdr]: encodeX402PaymentHeader({
                  paymentId: 'pay_probe',
                  paymentIdentifier: id,
                  txEventIndex: 0,
                  network: 'ccd:testnet',
                  asset: 'CCD',
                  payTo: sellerAddr,
                  amountAtomic: '5000000',
                  decimals: 6,
                  payer: buyerAAddr,
                  txHash: 'f7'.repeat(32),
                }),
              },
              body: '{}',
            });
          const ex = await rawReq(existingAlias);
          const ab = await rawReq('pi_raw_oracle_absent_fixture');
          unauthRawObs.push({
            existingStatus: ex.status,
            absentStatus: ab.status,
            existingCode: ((await ex.json()) as { code?: string }).code,
            absentCode: ((await ab.json()) as { code?: string }).code,
            settlementCallsDelta: settlementVerifierCalls - sBefore,
            providerCallsDelta: providerCalls - pBefore,
          });
        }
      }

      const bogusEnv = JSON.stringify({ account: buyerAAddr, signature: { 0: { 0: '00'.repeat(64) } } });
      const bogusProofObs: ObservedConformanceResults['privacy']['bogusProof'] = [];
      const foreignOwnerObs: ObservedConformanceResults['privacy']['foreignOwner'] = [];
      for (const mode of ['identifier-only', 'x-payment', 'payment-signature'] as const) {
        const probe = (id: string, auth: Record<string, string>) => {
          const fulfilled = id === 'pi_bind_01';
          const pending = id === 'pi_direct_pending_1';
          const headers: Record<string, string> = {
            'content-type': 'application/json',
            'x-agent-os-recovery': '1',
            'x-payment-identifier': id,
            ...auth,
          };
          if (mode !== 'identifier-only') {
            headers[mode] = encodeX402PaymentHeader({
              paymentId: fulfilled ? 'pay_bind_01' : pending ? 'pay_direct_pending_1' : 'pay_absent',
              paymentIdentifier: id, txEventIndex: 0, network: 'ccd:testnet', asset: 'CCD',
              payTo: sellerAddr, amountAtomic: '5000000', decimals: 6, payer: buyerAAddr,
              txHash: fulfilled ? bindTx : pending ? 'ca'.repeat(32) : 'f7'.repeat(32),
            });
          }
          return invokeWithPartitionCheck('parity-' + mode + '-' + id, { method: 'POST', headers, body: '{}' });
        };
        const badProof = { 'x-agent-os-recovery-network': 'ccd:testnet', 'x-agent-os-recovery-proof': bogusEnv };
        const bpCalls0 = providerCalls;
        const lBefore1 = accountInfoLookups;
        const bEx = await probe('pi_bind_01', badProof);
        const lBefore2 = accountInfoLookups;
        const bAb = await probe('pi_bogus_absent', badProof);
        bogusProofObs.push({
          mode, existingStatus: bEx.status, absentStatus: bAb.status,
          existingBody: await bEx.json(), absentBody: await bAb.json(),
          lookupDeltaExisting: lBefore2 - lBefore1, lookupDeltaAbsent: accountInfoLookups - lBefore2,
          providerCallsDelta: providerCalls - bpCalls0,
        });

        for (const [state, alias] of [['fulfilled', 'pi_bind_01'], ['pending', 'pi_direct_pending_1']] as const) {
          const pBefore = providerCalls;
          const beforeAdmissions = admissions;
          const foreign = { Authorization: `Bearer ${buyerCToken}` };
          const ex = await probe(alias, foreign);
          const ab = await probe('pi_foreign_absent', foreign);
          foreignOwnerObs.push({
            mode, state, existingStatus: ex.status, absentStatus: ab.status,
            existingCode: ((await ex.json()) as { code?: string }).code,
            absentCode: ((await ab.json()) as { code?: string }).code,
            freshAdmissionOccurred: admissions !== beforeAdmissions,
            providerCallsDelta: providerCalls - pBefore,
          });
        }
      }

      // Paired-device budget isolation (5 cases)
      const pairedDeviceCases: ObservedConformanceResults['privacy']['pairedDeviceCases'] = new Map();
      const callDev = async (tok: string, alias: string, rawOrd?: { orderId: string; payId: string }, body = '{}') => {
        const res = await fetch(`${base}/x402/services/vec-4774-service/invoke`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-agent-os-recovery': '1',
            'x-payment-identifier': alias,
            Authorization: `Bearer ${tok}`,
            ...(rawOrd
              ? {
                  'payment-signature': encodeX402PaymentHeader({
                    paymentId: 'pay_dev_raw',
                    paymentIdentifier: alias,
                    network: 'ccd:testnet',
                    asset: 'CCD',
                    payTo: sellerAddr,
                    amountAtomic: '5000000',
                    decimals: 6,
                    payer: buyerADid,
                    txHash: `hosted:${rawOrd.payId}`,
                    settlementKind: 'hosted_allowance_payable',
                    orderId: rawOrd.orderId,
                    internalPaymentId: rawOrd.payId,
                  }),
                }
              : {}),
          },
          body,
        });
        return { status: res.status, body: (await res.json()) as { code?: string } };
      };
      const devAbsentB2 = await callDev(devB2Token, 'pi_dev_absent');
      const devFulB2 = await callDev(devB2Token, 'pi_priv_hosted_a');
      const devPendB2 = await callDev(devB2Token, 'pi_priv_pending_b1', undefined, JSON.stringify({ prompt: 'DIFFERENT_BODY' }));
      const devRawB2 = await callDev(devB2Token, 'pi_priv_hosted_a', { orderId: ordB1.orderId, payId: payB1.internalPaymentId });
      const devCrossForeign = await callDev(devB1Token, 'pi_priv_hosted_b2', { orderId: ordB1.orderId, payId: payB1.internalPaymentId });
      const devCrossAbsent = await callDev(devB1Token, 'pi_cross_absent_alias', { orderId: ordB1.orderId, payId: payB1.internalPaymentId });
      const devRightB1 = await callDev(devB1Token, 'pi_priv_hosted_a');
      pairedDeviceCases.set('wrong-budget-identifier-only-fulfilled', {
        status: devFulB2.status,
        code: devFulB2.body.code,
        matchesAbsent: JSON.stringify(devFulB2) === JSON.stringify(devAbsentB2),
      });
      pairedDeviceCases.set('wrong-budget-identifier-only-pending-mismatched-body', {
        status: devPendB2.status,
        code: devPendB2.body.code,
        matchesAbsent: JSON.stringify(devPendB2) === JSON.stringify(devAbsentB2),
      });
      pairedDeviceCases.set('wrong-budget-raw-hosted-foreign-order', {
        status: devRawB2.status,
        code: devRawB2.body.code,
        matchesAbsent: JSON.stringify(devRawB2) === JSON.stringify(devAbsentB2),
      });
      pairedDeviceCases.set('own-order-fixed-foreign-budget-alias-vs-absent-alias', {
        status: devCrossForeign.status,
        code: devCrossForeign.body.code,
        foreignMatchesAbsent: JSON.stringify(devCrossForeign) === JSON.stringify(devCrossAbsent),
      });
      pairedDeviceCases.set('right-budget-positive-control', { status: devRightB1.status });

      // Network provenance (proof + wallet DID, 6 cases)
      const networkProvenanceCases: ObservedConformanceResults['privacy']['networkProvenanceCases'] = new Map();
      const recMsg = `agent-os-x402-recover-v1:vec-4774-service:pi_bind_01:${buyerAAddr}`;
      const sigTest = await signMessage(AccountAddress.fromBase58(buyerAAddr), recMsg, signerTest);
      const sigMain = await signMessage(AccountAddress.fromBase58(buyerAAddr), recMsg, signerMain);
      const proofReq = (net: string, sig: unknown) =>
        fetch(`${base}/x402/services/vec-4774-service/invoke`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-agent-os-recovery': '1',
            'x-payment-identifier': 'pi_bind_01',
            'x-agent-os-recovery-network': net,
            'x-agent-os-recovery-proof': JSON.stringify({ account: buyerAAddr, signature: sig }),
          },
          body: '{}',
        });
      networkProvenanceCases.set('mainnet-proof-against-testnet-record', { status: (await proofReq('ccd:mainnet', sigMain)).status });
      networkProvenanceCases.set('testnet-proof-against-testnet-record', { status: (await proofReq('ccd:testnet', sigTest)).status });
      networkProvenanceCases.set('unsupported-network-header', { status: (await proofReq('ccd:bogus-chain', sigMain)).status });
      const didReq = (tok: string, id: string) =>
        fetch(`${base}/x402/services/vec-4774-service/invoke`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-agent-os-recovery': '1',
            'x-payment-identifier': id,
            Authorization: `Bearer ${tok}`,
          },
          body: '{}',
        });
      networkProvenanceCases.set('mainnet-did-session-against-testnet-bare-payer', { status: (await didReq(buyerAMainToken, 'pi_bind_01')).status });
      networkProvenanceCases.set('testnet-did-session-against-mainnet-bare-payer', { status: (await didReq(buyerAToken, 'pi_mainnet_bare_1')).status });
      networkProvenanceCases.set('matching-network-did-session-positive-control', { status: (await didReq(buyerAMainToken, 'pi_mainnet_bare_1')).status });

      // Unauthorized unadmitted tx vs authorized owner
      const unauthUnadmittedRes = await fetch(`${base}/x402/services/vec-4774-service/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agent-os-recovery': '1',
          Authorization: `Bearer ${buyerCToken}`,
          'payment-signature': encodeX402PaymentHeader({
            paymentId: 'pay_unadmitted_1',
            paymentIdentifier: 'pi_unadmitted_1',
            network: 'ccd:testnet',
            asset: 'CCD',
            payTo: sellerAddr,
            amountAtomic: '5000000',
            decimals: 6,
            payer: buyerCAddr,
            txHash: unadmittedTx,
          }),
        },
        body: JSON.stringify({ prompt: 'Unadmitted attempt' }),
      });
      const unauthAdmittedCount = market.getFulfilledOrder('vec-4774-service', { paymentIdentifier: 'pi_unadmitted_1', ownerScope: buyerCDid }) ? 1 : 0;
      checkMarket('unauthorized-unadmitted-tx', marketPath, settled);
      checkHosted('unauthorized-unadmitted-tx');
      const authUnadmittedRes = await fetch(`${base}/x402/services/vec-4774-service/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agent-os-recovery': '1',
          Authorization: `Bearer ${buyerAToken}`,
          'payment-signature': encodeX402PaymentHeader({
            paymentId: 'pay_unadmitted_1',
            paymentIdentifier: 'pi_unadmitted_1',
            network: 'ccd:testnet',
            asset: 'CCD',
            payTo: sellerAddr,
            amountAtomic: '5000000',
            decimals: 6,
            payer: buyerAAddr,
            txHash: unadmittedTx,
          }),
        },
        body: JSON.stringify({ prompt: 'Authorized unadmitted recovery' }),
      });
      settled.push(`tx:ccd:testnet:${unadmittedTx}#0`);
      checkMarket('authorized-unadmitted-tx', marketPath, settled);
      checkHosted('authorized-unadmitted-tx');

      // Dedicated self-custody recovery with providerSupportsIdempotency=true across outage + restart
      failNextDedicated = true;
      const dedAlias = 'pi_ded_restart_4774';
      const dedFirst = await fetch(`${base}/x402/services/vec-4774-service/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agent-os-recovery': '1',
          'x-payment-identifier': dedAlias,
          Authorization: `Bearer ${buyerAToken}`,
          'payment-signature': encodeX402PaymentHeader({
            paymentId: 'pay_ded_4774',
            paymentIdentifier: dedAlias,
            network: 'ccd:testnet',
            asset: 'CCD',
            payTo: sellerAddr,
            amountAtomic: '5000000',
            decimals: 6,
            payer: dedicatedAddr,
            txHash: dedTx,
            orderId: ordDed.orderId,
          }),
        },
        body: JSON.stringify({ prompt: 'DEDICATED_OUTAGE test' }),
      });
      settled.push(`tx:ccd:testnet:${dedTx}#0`);
      checkMarket('dedicated-self-custody-outage-pending', marketPath, settled);
      checkHosted('dedicated-self-custody-outage-pending');
      const diskCheck = new X402ServiceMarketplaceStore({ persistPath: marketPath, seedDefaults: false });
      const dedPending = diskCheck.getPendingDeliveryByLookup('vec-4774-service', { paymentIdentifier: dedAlias, ownerScope: buyerADid });

      // Non-idempotent provider interrupted mid-flight -> 202 reconciliationRequired with 1 total provider creation call
      const nonIdemAlias = 'pi_non_idem_4774';
      await fetch(`${base}/x402/services/vec-4774-non-idem/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-payment-identifier': nonIdemAlias,
          Authorization: `Bearer ${buyerAToken}`,
          'payment-signature': encodeX402PaymentHeader({
            paymentId: 'pay_non_idem_4774',
            paymentIdentifier: nonIdemAlias,
            txEventIndex: 0,
            network: 'ccd:testnet',
            asset: 'CCD',
            payTo: sellerAddr,
            amountAtomic: '5000000',
            decimals: 6,
            payer: buyerAAddr,
            txHash: nonIdemTx,
          }),
        },
        body: JSON.stringify({ prompt: 'NON_IDEM_DROP first try' }),
      });
      settled.push(`tx:ccd:testnet:${nonIdemTx}#0`);
      checkMarket('non-idempotent-interrupted-pending', marketPath, settled);
      checkHosted('non-idempotent-interrupted-pending');

      // Restart fresh server #2 from disk to test BOTH dedicated restart poll (200) AND non-idempotent reconciliation (202)!
      const market2 = new X402ServiceMarketplaceStore({ persistPath: marketPath, seedDefaults: false });
      // Count successful admissions on the restarted merchant. A hosted
      // balance alone cannot tell us whether a dedicated payment was admitted.
      let secondChargeCount = 0;
      const consumeAfterRestart = market2.verifyAndConsumePayment.bind(market2);
      market2.verifyAndConsumePayment = (...args) => {
        const accepted = consumeAfterRestart(...args);
        secondChargeCount += 1;
        return accepted;
      };
      const srv2 = await startLobbyServer({
        port: 0, store: lobbyStore, x402ServiceMarketplace: market2, hostedTreasuryWorker: worker,
        verifyX402PaymentOnChain: verifyPaymentOnChain,
      });
      let dedPollStatus = 0;
      let nonIdemPollStatus = 0;
      let nonIdemReconcileFlag = false;
      let nonIdemRetryAfterPresent = true;
      try {
        const base2 = `http://127.0.0.1:${srv2.port}`;
        const balBefore = worker.ledger.getOwnerBalances(buyerADid).availableAtomic;
        const callsBeforeRecovery = settlementVerifierCalls;
        const dedPoll = await fetch(`${base2}/x402/services/vec-4774-service/invoke`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-agent-os-recovery': '1',
            'x-payment-identifier': dedAlias,
            Authorization: `Bearer ${buyerAToken}`,
          },
          body: '{}',
        });
        dedPollStatus = dedPoll.status;
        await dedPoll.arrayBuffer();
        assert.equal(secondChargeCount, 0, 'dedicated restart admitted a new payment');
        assert.equal(settlementVerifierCalls, callsBeforeRecovery, 'dedicated recovery attempted new settlement verification');
        checkMarket('dedicated-restart', marketPath, settled);
        checkHosted('dedicated-restart');
        assert.equal(worker.ledger.getOwnerBalances(buyerADid).availableAtomic, balBefore);

        const niPoll = await fetch(`${base2}/x402/services/vec-4774-non-idem/invoke`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-agent-os-recovery': '1',
            'x-payment-identifier': nonIdemAlias,
            Authorization: `Bearer ${buyerAToken}`,
          },
          body: JSON.stringify({ prompt: 'NON_IDEM_DROP first try' }),
        });
        nonIdemPollStatus = niPoll.status;
        nonIdemRetryAfterPresent = niPoll.headers.get('retry-after') !== null;
        const niBody = (await niPoll.json()) as { reconciliationRequired?: boolean };
        assert.equal(niBody.reconciliationRequired, true);
        nonIdemReconcileFlag = niBody.reconciliationRequired;
        assert.equal(secondChargeCount, 0, 'non-idempotent reconciliation admitted a new payment');
        checkMarket('post-restart-dedicated-and-non-idem', marketPath, settled);
        checkHosted('post-restart-dedicated-and-non-idem');
      } finally {
        await srv2.close();
      }

      // 4. Delivery lease fencing & same-digest artifact-pointer race observations
      const leaseOrderPath = join(tmpDir, 'lease-orders.sqlite');
      const leaseLedgerPath = join(tmpDir, 'lease-ledger.sqlite');
      const leaseEng1 = new AuthoritativeOrderEngine({ persistPath: leaseOrderPath, requireCryptographicVerification: false });
      const leaseEng2 = new AuthoritativeOrderEngine({ persistPath: leaseOrderPath, requireCryptographicVerification: false });
      const leaseW1 = new HostedTreasuryWorker({ enabled: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, persistPath: leaseLedgerPath });
      const leaseW2 = new HostedTreasuryWorker({ enabled: true, network: 'ccd:testnet', treasuryAddress: hostedTreasury, persistPath: leaseLedgerPath });
      let staleEpochObs = { runner1Error: '', runner2FinalStatus: '' };
      let sameDigestRaceObs = {
        orderStatusWhenLoserFails: '',
        sharedDigestFileStillExists: false,
        winnerCommitStatus: '',
        freshReaderExactSha: false,
      };
      try {
        leaseW1.ledger.creditFinalizedDeposit({
          ownerDid: buyerADid,
          senderAddress: buyerAAddr,
          recipientAddress: hostedTreasury,
          amountAtomic: '30000000',
          txHash: 'e1'.repeat(32),
          finalizedBlockHeight: 200n,
          finalized: true,
        });
        const leasePol = makePolicy({
          policyId: 'pol_lease_4774',
          budgetId: 'bdg_lease_4774',
          ownerDid: buyerADid,
          ownerAddr: buyerAAddr,
          payerAddr: hostedTreasury,
          fundingSource: 'hosted_balance',
        });
        await leaseEng1.registerOrUpdatePolicy(leasePol);
        const pngBuf = makeValidPngBuffer(8, 8);
        const pngSha = createHash('sha256').update(pngBuf).digest('hex');

        const checkLease = (id: string) => {
          const debits = readDebits(id, leaseW1.ledger);
          const delivered: string[] = [];
          const pending: string[] = [];
          for (const row of leaseEng2.listOrdersForBudget(leasePol.budgetId)) {
            const paidId = debits.get(row.orderId);
            assert.ok(paidId, id + ': missing debit');
            assert.equal(row.settlement?.internalPaymentId, paidId, id);
            if (row.status === 'delivered') delivered.push(hostedKey(paidId));
            else if (row.status === 'paid_delivery_pending') pending.push(hostedKey(paidId));
            else assert.fail(id + ': unexpected order state ' + row.status);
          }
          reportPartition(id, [...debits.values()].map(hostedKey), { delivered, pending, refunded: [], unknown: [] });
        };

        // 4a. Stale epoch fenced out
        const fOrd = (
          await leaseEng1.requestOrderReservation({
            budgetId: leasePol.budgetId,
            idempotencyKey: 'lease_fence_4774',
            requestDigest: 'lease_req_4774',
            buyerAgentDid: leasePol.agentDid,
            connectorId: 'vec-conn',
            fundingSource: 'hosted_balance',
            quote: baseQuote,
            payerAvailableAssetAtomic: 30_000_000n,
            payerAvailableFeeAtomic: 30_000_000n,
          })
        ).order!;
        const fenceDebit = leaseW1.ledger.debitForHostedOrder({
          orderId: fOrd.orderId, ownerDid: buyerADid, sellerDid, amountAtomic: baseQuote.purchaseAtomic,
        });
        await leaseEng1.markSettled(fOrd.orderId, {
          kind: 'hosted_allowance_payable',
          internalPaymentId: fenceDebit.internalPaymentId,
          verifiedOnChain: false,
          actualPurchaseAtomic: '5000000',
          actualBuyerFeeAtomic: '0',
          settledAt: new Date().toISOString(),
        });
        await leaseEng1.tryClaimDelivery(fOrd.orderId, 'c_1', 60);
        await new Promise((r) => setTimeout(r, 85));
        await leaseEng2.tryClaimDelivery(fOrd.orderId, 'c_2', 5_000);
        try {
          await leaseEng1.markDelivered(fOrd.orderId, {
            artifactBytes: pngBuf,
            contentType: 'image/png',
            sellerDid,
            expectedClaimId: 'c_1',
            expectedClaimEpoch: 1,
          });
        } catch (err) {
          staleEpochObs.runner1Error = err instanceof Error ? err.message : String(err);
        }
        const winDel = await leaseEng2.markDelivered(fOrd.orderId, {
          artifactBytes: pngBuf,
          contentType: 'image/png',
          sellerDid,
          expectedClaimId: 'c_2',
          expectedClaimEpoch: 2,
        });
        staleEpochObs.runner2FinalStatus = winDel.order.status;

        checkLease('stale-epoch-winner');

        // 4b. Same-digest loser race
        const raceDir = join(tmpDir, 'race-runner');
        const raceTasksPath = join(raceDir, 'tasks.json');
        const raceArtDir = join(raceDir, 'hosted-artifacts');
        let releaseLoser!: () => void;
        let loserStarted!: () => void;
        let releaseWinner!: () => void;
        let winnerStarted!: () => void;
        const loserGate = new Promise<void>((r) => { releaseLoser = r; });
        const loserStartedP = new Promise<void>((r) => { loserStarted = r; });
        const winnerGate = new Promise<void>((r) => { releaseWinner = r; });
        const winnerStartedP = new Promise<void>((r) => { winnerStarted = r; });
        let raceOrderId = '';
        const quoteFn = async ({ serviceSlug, network }: { serviceSlug: string; network: 'ccd:mainnet' | 'ccd:testnet' }) => ({
          route: 'internal_payable' as const,
          serviceSlug,
          serviceName: 'Vec4774 Race',
          sellerDid,
          sellerOrigin: 'https://agent-os-protocol.com',
          network,
          assetId: 'CCD',
          feeAssetId: 'CCD',
          purchaseAtomic: '5000000',
          buyerFeeAtomic: '0',
          feePayer: 'operator' as const,
          payeeAddress: sellerAddr,
          quoteExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        });
        const rr1 = new HostedTaskRunner({
          orderEngine: leaseEng1,
          hostedTreasuryWorker: leaseW1,
          persistPath: raceTasksPath,
          deliveryLeaseMs: 80,
          deliveryHeartbeatMs: 60_000,
          resolveServiceQuote: quoteFn,
          fulfillInternalService: async ({ order }) => {
            raceOrderId = order.orderId;
            loserStarted();
            await loserGate;
            return { artifactBytes: pngBuf, contentType: 'image/png', sellerDid: order.quote.sellerDid };
          },
        });
        const rr2 = new HostedTaskRunner({
          orderEngine: leaseEng2,
          hostedTreasuryWorker: leaseW2,
          persistPath: raceTasksPath,
          deliveryLeaseMs: 5_000,
          deliveryHeartbeatMs: 1_000,
          resolveServiceQuote: quoteFn,
          fulfillInternalService: async ({ order }) => {
            winnerStarted();
            await winnerGate;
            return { artifactBytes: pngBuf, contentType: 'image/png', sellerDid: order.quote.sellerDid };
          },
        });
        const tRace = rr1.createTask({
          ownerDid: buyerADid,
          agentDid: leasePol.agentDid,
          budgetId: leasePol.budgetId,
          serviceSlug: 'vec-race-svc',
          prompt: 'Same-digest artifact race',
          intentId: 'vec_race_intent_1',
        });
        const p1 = rr1.executeTask(tRace.taskId);
        await loserStartedP;
        await new Promise((r) => setTimeout(r, 110));
        const p2 = rr2.executeTask(tRace.taskId);
        await winnerStartedP;
        releaseLoser();
        await p1;
        sameDigestRaceObs.orderStatusWhenLoserFails = leaseEng2.getOrderStatus(raceOrderId)?.status ?? '';
        sameDigestRaceObs.sharedDigestFileStillExists = existsSync(join(raceArtDir, `${tRace.taskId}.${pngSha}.bin`));
        checkLease('same-digest-loser');
        releaseWinner();
        const winnerTask = await p2;
        sameDigestRaceObs.winnerCommitStatus = winnerTask.status;
        checkLease('same-digest-winner');
        const freshReader = new HostedTaskRunner({
          orderEngine: leaseEng2,
          hostedTreasuryWorker: leaseW2,
          persistPath: raceTasksPath,
          resolveServiceQuote: quoteFn,
          fulfillInternalService: async () => { throw new Error('unused'); },
        });
        const dlArt = freshReader.getPrivateArtifactForOwner(tRace.taskId, buyerADid);
        sameDigestRaceObs.freshReaderExactSha = Boolean(
          dlArt && createHash('sha256').update(dlArt.bytes).digest('hex') === pngSha,
        );
      } finally {
        leaseEng1.close();
        leaseEng2.close();
        leaseW1.close();
        leaseW2.close();
      }

      // 5. Refund two-phase idempotency (with mock broadcaster!) & all 6 external evidence cases
      const refundEng = new AuthoritativeOrderEngine({
        persistPath: join(tmpDir, 'refund-vectors.sqlite'),
        requireCryptographicVerification: false,
      });
      const evidenceCasesObs: ObservedConformanceResults['refund']['evidenceCases'] = new Map();
      let retryKeyObs: ObservedConformanceResults['refund']['retryKey'] = { status: '' };
      try {
        const pol = makePolicy({
          policyId: 'pol_ref_4774',
          budgetId: 'bdg_ref_4774',
          ownerDid: buyerADid,
          ownerAddr: buyerAAddr,
          payerAddr: dedicatedAddr,
          fundingSource: 'dedicated_payer',
        });
        await refundEng.registerOrUpdatePolicy(pol);
        const ord = (
          await refundEng.requestOrderReservation({
            budgetId: pol.budgetId,
            idempotencyKey: 'vec_refund_idem_1',
            requestDigest: bindDigest,
            buyerAgentDid: pol.agentDid,
            connectorId: 'vec-conn',
            fundingSource: 'dedicated_payer',
            quote: baseQuote,
            payerAvailableAssetAtomic: 20_000_000n,
            payerAvailableFeeAtomic: 20_000_000n,
          })
        ).order!;
        await refundEng.markSettled(ord.orderId, {
          kind: 'direct_onchain',
          txHash: 'd1'.repeat(32),
          verifiedOnChain: true,
          actualPurchaseAtomic: '5000000',
          actualBuyerFeeAtomic: '0',
          settledAt: new Date().toISOString(),
        });
        // Compare the original settlement with ALL persisted outcomes, including
        // retries. A refund tx is evidence for the original ID, never another sale.
        const checkRefund = (id: string): void => {
          const pending: string[] = [];
          const refunded: string[] = [];
          for (const row of refundEng.listOrdersForBudget(pol.budgetId)) {
            assert.ok(row.settlement?.txHash);
            const key = `tx:${row.quote.network}:${row.settlement.txHash}#0`;
            if (row.status === 'refunded') refunded.push(key);
            else if (row.status === 'paid_delivery_pending' || row.status === 'refund_pending') pending.push(key);
            else assert.fail(`Unexpected refund fixture state: ${row.status}`);
          }
          reportPartition(id, [`tx:ccd:testnet:${'d1'.repeat(32)}#0`], { delivered: [], refunded, pending, unknown: [] });
        };
        checkRefund('before-refund');

        const retryVec = pack.refundTwoPhaseAndIdempotency.vectors.find(
          (v) => v.id === 'retry-begin-refund-preserves-original-idempotency-key',
        )!;
        await refundEng.beginRefund(ord.orderId, {
          caseId: 'case_vec_1',
          refundedAtomic: '5000000',
          reason: 'Initial refund request',
          refundIdempotencyKey: retryVec.initialRefundIdempotencyKey!,
        });
        checkRefund('refund-pending');
        const retryBegin = await refundEng.beginRefund(ord.orderId, {
          caseId: 'case_vec_2',
          refundedAtomic: '5000000',
          reason: 'Retry with different key',
          refundIdempotencyKey: retryVec.retrySuppliedRefundIdempotencyKey!,
        });
        checkRefund(retryVec.id);
        // Mock broadcaster strictly reads the returned `retryBegin.refund.refundIdempotencyKey` (normative MUST)
        let transmittedKey: string | undefined;
        const mockRefundBroadcaster = (key: string) => {
          transmittedKey = key;
        };
        if (retryBegin.refund?.refundIdempotencyKey) {
          mockRefundBroadcaster(retryBegin.refund.refundIdempotencyKey);
        }
        retryKeyObs = {
          status: retryBegin.status,
          returnedKey: retryBegin.refund?.refundIdempotencyKey,
          mockBroadcasterTransmittedKey: transmittedKey,
        };

        // 5b. All 6 external evidence cases
        const bareRes = await refundEng.markRefunded(ord.orderId, {
          caseId: 'case_vec_bare',
          refundedAtomic: '5000000',
          reason: 'Bare string without evidence',
          refundSettlementRef: 'unverified_bare_string',
        });
        evidenceCasesObs.set('bare-unverified-string-stays-pending', { status: bareRes.status });

        const mismatchCases: Array<[string, Parameters<typeof refundEng.completeRefund>[1]]> = [
          [
            'underpayment-rejected',
            {
              refundSettlementRef: 'd2'.repeat(32),
              refundTxHash: 'd2'.repeat(32),
              verifiedEvidence: { source: 'onchain_finalized_tx', amountAtomic: '1000000', assetId: 'CCD', network: 'ccd:testnet', recipientAddress: dedicatedAddr },
            },
          ],
          [
            'wrong-asset-rejected',
            {
              refundSettlementRef: 'd2'.repeat(32),
              refundTxHash: 'd2'.repeat(32),
              verifiedEvidence: { source: 'onchain_finalized_tx', amountAtomic: '5000000', assetId: 'USDC', network: 'ccd:testnet', recipientAddress: dedicatedAddr },
            },
          ],
          [
            'wrong-network-rejected',
            {
              refundSettlementRef: 'd2'.repeat(32),
              refundTxHash: 'd2'.repeat(32),
              verifiedEvidence: { source: 'onchain_finalized_tx', amountAtomic: '5000000', assetId: 'CCD', network: 'ccd:mainnet', recipientAddress: dedicatedAddr },
            },
          ],
          [
            'wrong-recipient-rejected',
            {
              refundSettlementRef: 'd2'.repeat(32),
              refundTxHash: 'd2'.repeat(32),
              verifiedEvidence: { source: 'onchain_finalized_tx', amountAtomic: '5000000', assetId: 'CCD', network: 'ccd:testnet', recipientAddress: sellerAddr },
            },
          ],
        ];
        for (const [cid, payload] of mismatchCases) {
          let errMsg = '';
          try {
            await refundEng.completeRefund(ord.orderId, payload);
          } catch (err) {
            errMsg = err instanceof Error ? err.message : String(err);
          }
          evidenceCasesObs.set(cid, {
            error: errMsg,
            orderRemainsStatus: refundEng.getOrderStatus(ord.orderId)?.status,
          });
          checkRefund(`refund-evidence-rejected-${cid}`);
        }
        const doneRef = await refundEng.completeRefund(ord.orderId, {
          refundSettlementRef: 'd3'.repeat(32),
          refundTxHash: 'd3'.repeat(32),
          verifiedEvidence: { source: 'onchain_finalized_tx', amountAtomic: '5000000', assetId: 'CCD', network: 'ccd:testnet', recipientAddress: dedicatedAddr },
        });
        checkRefund('refund-evidence-verified');
        evidenceCasesObs.set('verified-finalized-transfer-completes-refund', {
          status: doneRef.status,
          refundState: doneRef.refund?.status,
        });
      } finally {
        refundEng.close();
      }

      // 6. Post-delivery artifact repair (live HTTP 202 ARTIFACT_RECOVERY_REQUIRED + HostedTaskRunner pause/restart/restore)
      const repairDir = join(tmpDir, 'post-delivery-repair');
      const repairOrderPath = join(repairDir, 'repair-orders.sqlite');
      const repairLedgerPath = join(repairDir, 'repair-ledger.sqlite');
      const repairMarketPath = join(repairDir, 'repair-market.json');
      const repairTasksPath = join(repairDir, 'repair-tasks.json');
      const repairEng = new AuthoritativeOrderEngine({ persistPath: repairOrderPath, requireCryptographicVerification: false });
      const repairWorker = new HostedTreasuryWorker({
        enabled: true,
        network: 'ccd:testnet',
        treasuryAddress: hostedTreasury,
        persistPath: repairLedgerPath,
      });
      const repairMarket = new X402ServiceMarketplaceStore({ persistPath: repairMarketPath, seedDefaults: false });
      repairMarket.publishService({
        slug: 'vec-4774-repair-png',
        title: 'x402 #4774 Repair PNG Service',
        description: 'Private artifact post-delivery repair conformance service',
        category: 'research',
        outputType: 'image/png',
        agentDid: 'did:ccd:testnet:agent:vec4774-repair',
        agentName: 'Vec4774 Repair Agent',
        publisherDid: sellerDid,
        lobbyId,
        executionMode: 'lobby-api',
        provider: 'openai',
        modelId: 'gpt-image-1',
        backendReady: true,
        providerSupportsIdempotency: true,
        buyerRequirements: { notInEmbargo: false, requiredFacts: [] },
        paymentRails: rails,
      });
      const repairSrv = await startLobbyServer({
        port: 0,
        store: new InMemoryLobbyStore(join(repairDir, 'repair-lobby.json'), true),
        x402ServiceMarketplace: repairMarket,
        hostedTreasuryWorker: repairWorker,
      });
      let postDeliveryRepairObs: ObservedConformanceResults['postDeliveryRepair'];
      try {
        const repairBase = `http://127.0.0.1:${repairSrv.port}`;
        repairWorker.ledger.creditFinalizedDeposit({
          ownerDid: buyerADid,
          senderAddress: buyerAAddr,
          recipientAddress: hostedTreasury,
          amountAtomic: '20000000',
          txHash: 'f1'.repeat(32),
          finalizedBlockHeight: 300n,
          finalized: true,
        });
        const repairPol = makePolicy({
          policyId: 'pol_repair_4774',
          budgetId: 'bdg_repair_4774',
          ownerDid: buyerADid,
          ownerAddr: buyerAAddr,
          payerAddr: hostedTreasury,
          fundingSource: 'hosted_balance',
        });
        await repairEng.registerOrUpdatePolicy(repairPol);

        const repairPng = makeValidPngBuffer(10, 10);
        const repairPngSha = createHash('sha256').update(repairPng).digest('hex');
        let merchantArtifactId = '';
        let repairPaymentIdentifier = '';
        let initialDelivered = false;
        let repairHttpCalls = 0;
        let merchantMissingHttpStatus = 0;
        let merchantMissingCode = '';
        let merchantMissingReconciliationRequired = false;
        let merchantMissingRetryAfterPresent = true;
        let merchantMissingRefundEligible = true;
        let merchantMissingTokenIssued = true;
        let repairNow = Date.now();

        const repairQuoteFn = async ({ serviceSlug, network }: { serviceSlug: string; network: 'ccd:mainnet' | 'ccd:testnet' }) => ({
          route: 'internal_payable' as const,
          serviceSlug,
          serviceName: 'Vec4774 Repair PNG',
          sellerDid,
          sellerOrigin: repairBase,
          network,
          assetId: 'CCD',
          feeAssetId: 'CCD',
          purchaseAtomic: '5000000',
          buyerFeeAtomic: '0',
          feePayer: 'operator' as const,
          payeeAddress: sellerAddr,
          quoteExpiresAt: new Date(repairNow + 3_600_000).toISOString(),
        });

        const makeRepairRunner = () =>
          new HostedTaskRunner({
            orderEngine: repairEng,
            hostedTreasuryWorker: repairWorker,
            persistPath: repairTasksPath,
            nowMs: () => repairNow,
            resolveServiceQuote: repairQuoteFn,
            fulfillInternalService: async ({ order }) => {
              const internalPaymentId = order.settlement?.internalPaymentId ?? '';
              assert.ok(internalPaymentId, 'repair fixture requires hosted internalPaymentId');
              if (!initialDelivered) {
                initialDelivered = true;
                repairPaymentIdentifier = `pi_repair_${order.orderId}`;
                const storedPriv = repairMarket.storePrivateArtifact(
                  'vec-4774-repair-png',
                  'image/png',
                  repairPng.toString('base64'),
                  { orderRef: `ord_ref_${order.orderId}`, buyerRef: buyerADid },
                );
                merchantArtifactId = storedPriv.artifact.id;
                repairMarket.verifyAndConsumePayment(
                  'vec-4774-repair-png',
                  {
                    paymentId: `pay_repair_${order.orderId}`,
                    paymentIdentifier: repairPaymentIdentifier,
                    txEventIndex: 0,
                    network: 'ccd:testnet',
                    asset: 'CCD',
                    payTo: sellerAddr,
                    amountDisplay: '5',
                    payer: buyerADid,
                    txHash: `hosted:${internalPaymentId}`,
                  },
                  {
                    ownerDid: buyerADid,
                    orderId: order.orderId,
                    paymentIdentifier: repairPaymentIdentifier,
                    txEventIndex: 0,
                    evidenceType: 'simple_transfer',
                  },
                );
                repairMarket.recordFulfilledOrder({
                  slug: 'vec-4774-repair-png',
                  txHash: `hosted:${internalPaymentId}`,
                  paymentId: `pay_repair_${order.orderId}`,
                  paymentIdentifier: repairPaymentIdentifier,
                  txEventIndex: 0,
                  ownerDid: buyerADid,
                  orderId: order.orderId,
                  payer: buyerADid,
                  orderRef: `ord_ref_${order.orderId}`,
                  contentType: 'image/png',
                  privateArtifactId: merchantArtifactId,
                  sha256: repairPngSha,
                  providerUsed: 'openai',
                  modelUsed: 'gpt-image-1',
                  liveModelExecuted: true,
                  receipt: {
                    schema: 'agent-os-x402-delivery-receipt/v1',
                    receiptId: `rcpt_repair_${order.orderId}`,
                    serviceSlug: 'vec-4774-repair-png',
                    agentDid: 'did:ccd:testnet:agent:vec4774-repair',
                    publisherDid: sellerDid,
                    paymentId: `pay_repair_${order.orderId}`,
                    network: 'ccd:testnet',
                    asset: 'CCD',
                    amountDisplay: '5',
                    payTo: sellerAddr,
                    payer: buyerADid,
                    txHash: `hosted:${internalPaymentId}`,
                    verifiedOnChain: false,
                    settlementMode: 'x402-instant',
                    dryRun: false,
                    outputContentType: 'image/png',
                    outputSha256: repairPngSha,
                    deliveredAt: new Date(repairNow).toISOString(),
                  },
                  fulfilledAt: new Date(repairNow).toISOString(),
                });
                return { artifactBytes: repairPng, contentType: 'image/png', sellerDid };
              }

              // Post-delivery repair calls the REAL live HTTP merchant recovery endpoint!
              repairHttpCalls += 1;
              const recRes = await fetch(`${repairBase}/x402/services/vec-4774-repair-png/invoke`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-agent-os-recovery': '1',
                  'x-payment-identifier': repairPaymentIdentifier,
                  Authorization: `Bearer ${buyerAToken}`,
                },
                body: '{}',
              });
              const recJson = (await recRes.json()) as {
                code?: string;
                reconciliationRequired?: boolean;
                refundEligible?: boolean;
                output?: { privateAccessToken?: string; artifactUrl?: string; delivery?: { retrievalPath?: string } };
                privateAccessToken?: string;
                privateArtifactUrl?: string;
              };
              if (recRes.status === 202 && recJson.reconciliationRequired) {
                merchantMissingHttpStatus = recRes.status;
                merchantMissingCode = String(recJson.code ?? '');
                assert.equal(recJson.reconciliationRequired, true);
                assert.equal(recJson.refundEligible, false);
                merchantMissingReconciliationRequired = recJson.reconciliationRequired;
                merchantMissingRetryAfterPresent = recRes.headers.get('retry-after') !== null;
                merchantMissingRefundEligible = recJson.refundEligible;
                merchantMissingTokenIssued = Boolean(
                  recJson.output?.privateAccessToken || recJson.privateAccessToken,
                );
                return {
                  status: 'pending' as const,
                  reconciliationRequired: true,
                  detail: recJson.code ?? 'ARTIFACT_RECOVERY_REQUIRED',
                };
              }
              assert.equal(recRes.status, 200, `Expected 200 after artifact restore, got ${recRes.status}`);
              const tok = recJson.output?.privateAccessToken ?? recJson.privateAccessToken ?? '';
              assert.ok(tok, 'Restored recovery must issue fresh privateAccessToken');
              const artUrl =
                recJson.output?.artifactUrl ||
                (recJson.output?.delivery?.retrievalPath ? `${repairBase}${recJson.output.delivery.retrievalPath}` : '') ||
                recJson.privateArtifactUrl ||
                '';
              assert.ok(artUrl, 'Restored recovery must return artifact URL');
              const dlRes = await fetch(artUrl, { headers: { Authorization: `Bearer ${tok}` } });
              assert.equal(dlRes.status, 200, 'Private artifact download after restore must return 200');
              const dlBytes = Buffer.from(await dlRes.arrayBuffer());
              return { artifactBytes: dlBytes, contentType: 'image/png', sellerDid };
            },
          });

        const repairRunner1 = makeRepairRunner();
        const repairTask = repairRunner1.createTask({
          ownerDid: buyerADid,
          agentDid: repairPol.agentDid,
          budgetId: repairPol.budgetId,
          serviceSlug: 'vec-4774-repair-png',
          prompt: 'Post-delivery repair conformance PNG',
          intentId: 'vec_repair_intent_1',
        });
        const deliveredTask = await repairRunner1.executeTask(repairTask.taskId);
        assert.equal(deliveredTask.status, 'delivered');
        const origLocalArt = repairRunner1.getPrivateArtifactForOwner(repairTask.taskId, buyerADid);
        assert.ok(origLocalArt && origLocalArt.sha256 === repairPngSha);

        assert.ok(deliveredTask.orderId);
        const originalOrderId = deliveredTask.orderId;
        const originalDebits = readDebits('post-delivery-repair-baseline', repairWorker.ledger);
        assert.equal(originalDebits.size, 1);
        assert.ok(originalDebits.get(originalOrderId));
        const receiptSha = repairEng.getOrderStatus(originalOrderId)?.delivery?.artifactSha256;
        assert.equal(receiptSha, repairPngSha);
        const checkRepairPartition = (label: string): { paidCount: number; historicalBucket: string } => {
          const debits = readDebits(label, repairWorker.ledger);
          assert.deepEqual(debits, originalDebits, label + ': order or paid ID changed');
          assert.equal(repairEng.getOrderStatus(originalOrderId)?.delivery?.artifactSha256, receiptSha);
          const delivered: string[] = [];
          const pending: string[] = [];
          const refunded: string[] = [];
          for (const row of repairEng.listOrdersForBudget(repairPol.budgetId)) {
            const paidId = debits.get(row.orderId);
            assert.ok(paidId, `${label}: missing hosted ledger debit`);
            const key = hostedKey(paidId);
            if (row.status === 'delivered') delivered.push(key);
            else if (row.status === 'refunded') refunded.push(key);
            else pending.push(key);
          }
          reportPartition(label, [...debits.values()].map(hostedKey), { delivered, pending, refunded, unknown: [] });
          return {
            paidCount: debits.size,
            historicalBucket: delivered.length === 1 && pending.length === 0 && refunded.length === 0 ? 'delivered' : 'unexpected',
          };
        };

        const atDeliveryPartition = checkRepairPartition('post-delivery-repair-at-delivery');
        const atDeliveryAvailability = repairRunner1.getPrivateArtifactForOwner(repairTask.taskId, buyerADid)
          ? 'available'
          : 'unavailable';

        // Remove BOTH local runner artifact AND merchant private artifact while keeping order, receipt, and ledger intact!
        rmSync(join(repairDir, 'hosted-artifacts', `${repairTask.taskId}.${repairPngSha}.bin`));
        const merchantArtPath = join(repairDir, 'x402-artifacts', merchantArtifactId);
        rmSync(merchantArtPath);
        const availabilityDuringOutage = repairRunner1.getPrivateArtifactForOwner(repairTask.taskId, buyerADid)
          ? 'available'
          : 'unavailable';

        const callsBeforeOutage = repairHttpCalls;
        const originalAttempts = deliveredTask.deliveryAttempts ?? 0;
        const repairRunner2 = makeRepairRunner();
        repairNow += 1_000;
        const pausedTask = await repairRunner2.retryTaskDelivery(repairTask.taskId, buyerADid);

        const repairRunner3 = makeRepairRunner();
        for (let tick = 0; tick < 6; tick += 1) {
          repairNow += 301_000;
          await repairRunner3.tickDueTasks();
        }
        const outageRepairCalls = repairHttpCalls - callsBeforeOutage;
        const afterTicksTask = repairRunner3.getTaskForOwner(repairTask.taskId, buyerADid);
        assert.ok(afterTicksTask, 'Task must remain readable after restart and ticks');
        let refundGuardError = '';
        try {
          await repairRunner3.resolveUnrecoverableTaskRefund(repairTask.taskId, buyerADid);
        } catch (err) {
          refundGuardError = err instanceof Error ? err.message : String(err);
        }
        const outagePartition = checkRepairPartition('post-delivery-repair-outage');

        // Attempt restoration with mismatched bytes -> merchant MUST refuse restoration (202, no retrieval token)!
        writeFileSync(merchantArtPath, Buffer.from('corrupted-non-matching-bytes'));
        const mismatchedResp = await fetch(`${repairBase}/x402/services/vec-4774-repair-png/invoke`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-agent-os-recovery': '1',
            'x-payment-identifier': repairPaymentIdentifier,
            Authorization: `Bearer ${buyerAToken}`,
          },
          body: '{}',
        });
        const mismatchedBody = (await mismatchedResp.json()) as {
          code?: string;
          refundEligible?: boolean;
          reconciliationRequired?: boolean;
          privateAccessToken?: string;
          output?: { privateAccessToken?: string };
        };
        const mismatchedBytesRejectedHttpStatus = mismatchedResp.status;
        const mismatchedBytesRetryAfterPresent = mismatchedResp.headers.get('retry-after') !== null;
        const mismatchedBytesRejectedTokenIssued = Boolean(
          mismatchedBody.output?.privateAccessToken || mismatchedBody.privateAccessToken,
        );
        assert.equal(mismatchedBody.code, 'ARTIFACT_RECOVERY_REQUIRED');
        assert.equal(mismatchedBody.reconciliationRequired, true);
        assert.equal(mismatchedBody.refundEligible, false);

        // Restore exact original PNG bytes to merchant disk -> manual retry recovers verified bytes without paying again!
        writeFileSync(merchantArtPath, repairPng);
        repairNow += 1_000;
        const restoredTask = await repairRunner3.retryTaskDelivery(repairTask.taskId, buyerADid);
        const restoredArt = repairRunner3.getPrivateArtifactForOwner(repairTask.taskId, buyerADid);
        const restoredAvailability = restoredArt ? 'available' : 'unavailable';
        const restoredBytesMatchReceiptSha256 = Boolean(
          restoredArt && createHash('sha256').update(restoredArt.bytes).digest('hex') === receiptSha,
        );
        const restoredPartition = checkRepairPartition('post-delivery-repair-restored');
        assert.equal(atDeliveryPartition.paidCount, 1);
        assert.equal(outagePartition.paidCount, 1);
        assert.equal(restoredPartition.paidCount, 1);
        const paidIdAndReceiptHashPreservedAcrossStages =
          repairEng.getOrderStatus(originalOrderId)?.delivery?.artifactSha256 === receiptSha &&
          atDeliveryPartition.paidCount === 1 &&
          outagePartition.paidCount === 1 &&
          restoredPartition.paidCount === 1;
        // Downloading or restoring matching bytes NEVER establishes buyer acceptance (no buyer ack supplied).
        const buyerAcceptanceObserved = 'unrecorded';

        postDeliveryRepairObs = {
          observations: {
            atDelivery: {
              paymentSettlement: 'settled',
              merchantOutcome: atDeliveryPartition.historicalBucket,
              buyerAcceptance: buyerAcceptanceObserved,
              currentAvailability: atDeliveryAvailability,
            },
            whileMissing: {
              paymentSettlement: 'settled',
              merchantOutcome: outagePartition.historicalBucket,
              buyerAcceptance: buyerAcceptanceObserved,
              currentAvailability: availabilityDuringOutage,
            },
            afterVerifiedRestoration: {
              paymentSettlement: 'settled',
              merchantOutcome: restoredPartition.historicalBucket,
              buyerAcceptance: buyerAcceptanceObserved,
              currentAvailability: restoredAvailability,
            },
          },
          merchantMissingHttpStatus,
          merchantMissingCode,
          merchantMissingReconciliationRequired,
          merchantMissingRetryAfterPresent,
          merchantMissingRefundEligible,
          merchantMissingTokenIssued,
          mismatchedBytesRejectedHttpStatus,
          mismatchedBytesRetryAfterPresent,
          mismatchedBytesRejectedTokenIssued,
          paused: Boolean(pausedTask.reconciliationRequired),
          scheduledRetryCleared: !pausedTask.nextRetryAfterIso,
          pausedAfterRestart: Boolean(afterTicksTask.reconciliationRequired),
          totalRepairCallsDuringOutage: outageRepairCalls,
          addedFailureAttempts: (afterTicksTask.deliveryAttempts ?? 0) - originalAttempts,
          repairFailures: afterTicksTask.repairFailureCount ?? 0,
          refundEligibleDuringOutage: Boolean(afterTicksTask.refundEligible),
          refundGuardError,
          historicalOutcomeBucket: outagePartition.historicalBucket,
          availabilityDuringOutage,
          paidIdCountUnchanged: outagePartition.paidCount,
          paidIdAndReceiptHashPreservedAcrossStages,
          restoredStatus: restoredTask.status,
          restoredReconciliationRequired: Boolean(restoredTask.reconciliationRequired),
          restoredRefundEligible: Boolean(restoredTask.refundEligible),
          restoredAvailability,
          restoredBytesMatchReceiptSha256,
          buyerAcceptanceAfterRestore: buyerAcceptanceObserved,
          ledgerBalanced: repairWorker.ledger.verifyLedgerConservation().balanced,
        };
      } finally {
        await repairSrv.close();
        repairEng.close();
        repairWorker.close();
      }

      // 6b. Execute #3848 <-> #4774 Settlement-to-Fulfillment Boundary Harness (`proposed-adapter`)
      const bInFlightVec = pack.settlementRecoveryBoundary3848.vectors.find(
        (v) => v.id === 'boundary-3848-in-flight-then-stuck-blocks-fulfillment',
      )!;
      const hBoundary1 = new ProposedSettlementBoundaryHarness(
        String(bInFlightVec.initialState.operationId),
        String(bInFlightVec.initialState.paymentIdentifier),
      );
      const pendingClient = probeBoundaryActions(bInFlightVec.initialState);
      const rInFlight = hBoundary1.retry();
      const inFlight = pendingClient.receive(rInFlight);
      hBoundary1.markStuck();
      const rStuck = hBoundary1.retry();
      const stuck = pendingClient.receive(rStuck);
      const rBlocked = hBoundary1.attemptEnter4774DeliveryRecovery(undefined);
      const blocked = pendingClient.receive(rBlocked);
      assert.deepEqual(hBoundary1.paidIds, [], 'an attempted settlement is not confirmation');
      const inconclusive = hBoundary1.attemptEnter4774DeliveryRecovery({ verifiedSettlement: false });
      assert.deepEqual(inconclusive, rBlocked, 'inconclusive lookup must stay blocked');

      const bReconciledVec = pack.settlementRecoveryBoundary3848.vectors.find(
        (v) => v.id === 'boundary-3848-reconciled-confirmed-settlement-enters-4774-reconciliation',
      )!;
      const hBoundary2 = new ProposedSettlementBoundaryHarness(
        String(bReconciledVec.initialState.operationId),
        String(bReconciledVec.initialState.paymentIdentifier),
      );
      hBoundary2.markStuck();
      const paidClient = probeBoundaryActions(bReconciledVec.initialState);
      paidClient.receive(hBoundary2.retry());
      const proof = bReconciledVec.reconciledConfirmedSettlement!;
      assert.equal(proof.verifiedSettlement, true);
      assert.ok(proof.paidId.trim());
      const rConfirmed = hBoundary2.attemptEnter4774DeliveryRecovery(proof);
      assert.equal(rConfirmed.allowed, true);
      const confirmed = paidClient.receive(rConfirmed, proof.paidId);
      assert.deepEqual(hBoundary2.paidIds, [proof.paidId]);
      const repeated = hBoundary2.attemptEnter4774DeliveryRecovery(proof);
      assert.deepEqual(paidClient.receive(repeated, proof.paidId), confirmed);
      assert.deepEqual(hBoundary2.paidIds, [proof.paidId]);

      // Positive controls on a separate probe demonstrate that each simulated effect is observable.
      const effects = probeBoundaryActions(bReconciledVec.initialState);
      effects.dispatch('charge');
      effects.dispatch('refund');
      effects.dispatch('fulfill');
      assert.deepEqual(effects.counts(), { settlementCalls: 2, secondChargeDelta: 1, refundDelta: 1, providerCallsDelta: 1 });
      const receiveChanged = (values: Record<string, unknown>) =>
        observeBoundaryReply(bReconciledVec.initialState, { ...rConfirmed, body: { ...rConfirmed.body, ...values } }, proof.paidId);
      assert.throws(() => receiveChanged({ paymentIdentifier: 'other-payment' }));
      assert.throws(() => receiveChanged({ paidId: 'other-paid-id' }));
      assert.throws(() => receiveChanged({ reconciliationRequired: 'false' }));
      assert.throws(() => observeBoundaryReply(bInFlightVec.initialState, { ...rInFlight, headers: {} }));
      assert.throws(() => observeBoundaryReply(bInFlightVec.initialState, { ...rStuck, headers: { 'Retry-After': '1' } }));
      assert.throws(() => observeBoundaryReply(bReconciledVec.initialState,
        { ...rConfirmed, headers: { 'Retry-After': '1' } }, proof.paidId));
      const hBoundary3 = new ProposedSettlementBoundaryHarness(
        String(bReconciledVec.initialState.operationId),
        String(bReconciledVec.initialState.paymentIdentifier),
      );
      hBoundary3.markStuck();
      const rNonSettled = hBoundary3.attemptEnter4774DeliveryRecovery(bReconciledVec.reconciledConfirmedNonSettlement);

      assert.equal(rNonSettled.requiresFreshTransactionId, true);
      assert.equal(rNonSettled.requiresExplicitNewPurchaseDecision, true);
      assert.equal(rNonSettled.allowed, false);
      assert.equal(rNonSettled.httpStatus, 402);
      assert.equal(rNonSettled.body.error, 'payment_not_settled');
      assert.equal(rNonSettled.body.operationId, bReconciledVec.initialState.operationId);

      const boundary3848Obs: ObservedConformanceResults['boundary3848'] = {
        inFlightThenStuck: {
          inFlightRetry: {
            httpStatus: rInFlight.httpStatus,
            error: String(rInFlight.body.error),
            retryAfterPresent: new Headers(rInFlight.headers).has('retry-after'),
            clientBehavior: inFlight.behavior,
            settlementCalls: inFlight.settlementCalls,
            secondChargeDelta: inFlight.secondChargeDelta,
            refundDelta: inFlight.refundDelta,
            providerCallsDelta: inFlight.providerCallsDelta,
            fulfillmentAuthorized: rInFlight.fulfillmentAuthorized,
          },
          stuckRetry: {
            httpStatus: rStuck.httpStatus,
            error: String(rStuck.body.error),
            reason: String(rStuck.body.reason),
            retryAfterPresent: new Headers(rStuck.headers).has('retry-after'),
            clientBehavior: stuck.behavior,
            settlementCalls: stuck.settlementCalls,
            operationIdentityPreserved: rStuck.body.operationId === bInFlightVec.initialState.operationId,
            secondChargeDelta: stuck.secondChargeDelta,
            refundDelta: stuck.refundDelta,
            providerCallsDelta: stuck.providerCallsDelta,
            fulfillmentAuthorized: rStuck.fulfillmentAuthorized,
          },
          attemptedUnconfirmedTransitionTo4774: {
            allowed: rBlocked.allowed,
            remainsBlockedStatus: rBlocked.httpStatus,
            remainsBlockedError: String(rBlocked.body.error),
            reason: String(rBlocked.body.reason),
            retryAfterPresent: new Headers(rBlocked.headers).has('retry-after'),
            secondChargeAuthorized: blocked.secondChargeDelta > 0,
            refundAuthorized: blocked.refundDelta > 0,
            newFulfillmentAuthorized: rBlocked.entered4774DeliveryRecovery || blocked.providerCallsDelta > 0,
          },
        },
        reconciledBranch: {
          confirmedSettlementTransition: {
            entered4774DeliveryRecovery: rConfirmed.entered4774DeliveryRecovery,
            httpStatus: rConfirmed.httpStatus,
            reconciliationRequired: rConfirmed.body.reconciliationRequired === true,
            retryAfterPresent: new Headers(rConfirmed.headers).has('retry-after'),
            clientBehavior: confirmed.behavior,
            settlementCalls: confirmed.settlementCalls,
            originalPurchaseIdentityPreserved: rConfirmed.body.paymentIdentifier === bReconciledVec.initialState.paymentIdentifier &&
              rConfirmed.body.paidId === proof.paidId,
            paidIdsCount: hBoundary2.paidIds.length,
            secondChargeDelta: confirmed.secondChargeDelta,
            providerCallsDelta: confirmed.providerCallsDelta,
          },
          confirmedNonSettlementBranch: {
            entered4774DeliveryRecovery: rNonSettled.entered4774DeliveryRecovery,
            paidIdsCount: hBoundary3.paidIds.length,
            requiresFreshTransactionId: Boolean(rNonSettled.requiresFreshTransactionId),
            requiresExplicitNewPurchaseDecision: Boolean(rNonSettled.requiresExplicitNewPurchaseDecision),
          },
        },
      };

      // 6c. Execute Portable Delivery Evidence (RFC 9530 Content-Digest, pre-payment criteriaHash, independent evaluation separation)
      const parityVec = pack.portableDeliveryEvidence.vectors.find(
        (v) => v.id === 'rfc9530-content-digest-and-deliverable-hash-parity',
      )!;
      const parityDigests = computeRfc9530Sha256(Buffer.from(parityVec.deliverableUtf8!, 'utf8'));
      const criteriaCanonicalJsons: string[] = [];
      const criteriaHashes: string[] = [];
      for (const rawCrit of parityVec.prePaymentCriteriaRawInputs!) {
        const parsedCrit = parseStrictIJsonObject(rawCrit);
        criteriaCanonicalJsons.push(canonicalJcs(parsedCrit.value));
        criteriaHashes.push(computeCanonicalX402RequestDigest(parsedCrit.value));
      }

      const mutCritVec = pack.portableDeliveryEvidence.vectors.find(
        (v) => v.id === 'prepayment-criteria-hash-mutation-rejected',
      )!;
      const mutParsed = parseStrictIJsonObject(mutCritVec.mutatedCriteriaRaw!);
      const mutatedCriteriaHash = computeCanonicalX402RequestDigest(mutParsed.value);

      const evalVec = pack.portableDeliveryEvidence.vectors.find(
        (v) => v.id === 'delivered-matching-digest-fails-independent-evaluation',
      )!;
      const bundle = evalVec.evidenceBundle!;
      const settledBundleIds = evalVec.settledPaidIds!;
      assert.deepEqual(settledBundleIds, [bundle.paidId]);
      const bundleDigests = computeRfc9530Sha256(Buffer.from(bundle.deliverableUtf8, 'utf8'));
      const byteIntegrityVerified = bundleDigests.deliverableHash === bundle.receiptDeliverableHash;
      const contentDigestVerified = bundleDigests.rfc9530ContentDigest === bundle.httpContentDigest;
      const criteriaHashVerifiedPrePayment =
        bundle.criteriaCommittedBeforePayment && bundle.prePaymentCriteriaHash === criteriaHashes[0];
      const portableDeliveryEvidenceObs: ObservedConformanceResults['portableDeliveryEvidence'] = {
        contentDigestParity: {
          deliverableHash: parityDigests.deliverableHash,
          rfc9530ContentDigest: parityDigests.rfc9530ContentDigest,
          criteriaCanonicalJsons,
          criteriaHashes,
        },
        criteriaMutation: {
          mutatedCriteriaHash,
          matchesCommittedCriteriaHash: mutatedCriteriaHash === mutCritVec.committedCriteriaHash,
        },
        independentEvaluationRejection: {
          paymentSettlement: settledBundleIds.includes(bundle.paidId) ? 'settled' : 'unknown',
          byteIntegrityVerified,
          contentDigestVerified,
          criteriaHashVerifiedPrePayment,
          merchantOutcome: byteIntegrityVerified ? 'delivered' : 'corrupted',
          buyerAcceptance: bundle.independentEvaluatorVerdict,
          evaluatorIndependenceLayer: 'external_escrow_or_dispute_layer',
          financialResolutionOwner: 'external_escrow_or_dispute_layer',
          deliveryRecoveryMutatesOutcomeToRefunded: false,
          secondChargeDelta: 0,
          paidIdsCount: settledBundleIds.length,
        },
      };

      const observations: ObservedConformanceResults = {
        clientObservations: {
          wireRefusal: wireRefusalObs,
          partitions: partitionObs,
        },
        canonicalValid: canonicalValidObs,
        canonicalInvalid: canonicalInvalidObs,
        binding: bindingObs,
        proposedAdapter: proposedAdapterObs,
        postDeliveryRepair: postDeliveryRepairObs,
        privacy: {
          unauthId: unauthIdObs,
          unauthRaw: unauthRawObs,
          bogusProof: bogusProofObs,
          foreignOwner: foreignOwnerObs,
          pairedDeviceCases,
          networkProvenanceCases,
          dedicatedRestart: {
            firstAttemptStatus: dedFirst.status,
            persistedOwnerDidMatches: dedPending?.ownerDid === buyerADid,
            persistedOrderIdMatches: dedPending?.orderId === ordDed.orderId,
            postRestartPollStatus: dedPollStatus,
            secondChargeCount,
          },
          unadmittedTx: {
            unauthorizedStatus: unauthUnadmittedRes.status,
            authorizedStatus: authUnadmittedRes.status,
            unauthorizedAdmissionCount: unauthAdmittedCount,
          },
        },
        leaseAndRace: {
          staleEpoch: staleEpochObs,
          sameDigestRace: sameDigestRaceObs,
          nonIdemReconcile: {
            recoveryPollStatus: nonIdemPollStatus,
            reconciliationRequired: nonIdemReconcileFlag,
            retryAfterPresent: nonIdemRetryAfterPresent,
            totalProviderCreationCalls: nonIdemProviderCalls,
          },
        },
        refund: {
          retryKey: retryKeyObs,
          evidenceCases: evidenceCasesObs,
        },
        boundary3848: boundary3848Obs,
        portableDeliveryEvidence: portableDeliveryEvidenceObs,
      };

      // Evaluate real pack against observations
      const summary = assertPackAgainstObservations(pack, observations);
      console.log(
        `  [PASS] executable-all=${summary.executableAllIds.length}, executable-ts(HTTP/runtime)=${summary.executableTsIds.length}, ` +
          `proposed-adapter=${summary.proposedAdapterIds.length} (${summary.proposedAdapterIds.join(', ')}), ` +
          `planned(hedera+agentkoin)=${summary.plannedIds.length} [not executed]`,
      );
      console.log(
        `  [INFO] cryptographic breakdown: digest-recomputed=${summary.digestRecomputedCount}, ed25519-signatures-verified=${summary.ed25519SignaturesVerifiedCount} (with tamper negative controls)`,
      );

      // 7. Mutation-negative control: mutate ONE expectation in EACH executable and adapter group and assert failure!
      const mutations: Array<[string, (p: DeliveryRecoveryVectorPack) => void]> = [
        ['clientObservations.wireRefusal', (p) => { p.clientObservations.wireRefusal[0]!.expected.status = 400; }],
        ['clientObservations.partitions', (p) => { p.clientObservations.partitions[2]!.expected = 'ok'; }],
        ['canonicalRequestDigests.valid', (p) => { p.canonicalRequestDigests.valid[0]!.expectedDigest = 'sha256:' + '00'.repeat(32); }],
        ['canonicalRequestDigests.invalidRawBodies', (p) => { p.canonicalRequestDigests.invalidRawBodies[0]!.expectedHttpStatus = 200; }],
        ['recoveryBindingAndConflict.httpRefusal', (p) => { p.recoveryBindingAndConflict.vectors.find((v) => v.id === 'tx-reference-mismatch-403')!.expected.httpStatus = 200; }],
        ['recoveryBindingAndConflict.postRefusalRetry', (p) => { p.recoveryBindingAndConflict.vectors.find((v) => v.id === 'tx-reference-mismatch-403')!.expected.postRefusalOriginalRetryStatus = 403; }],
        ['recoveryBindingAndConflict.foreignConflictOrder', (p) => { p.recoveryBindingAndConflict.vectors.find((v) => v.id === 'foreign-caller-conflicting-terms-404')!.expected.httpStatus = 409; }],
        ['recoveryBindingAndConflict.proposedCredentialAdapter', (p) => { p.recoveryBindingAndConflict.vectors.find((v) => v.id === 'signed-payment-credential-digest-mismatch-409')!.expected.bindingField = 'requestDigest'; }],
        ['recoveryBindingAndConflict.swapLegacyHttpTo409', (p) => { p.recoveryBindingAndConflict.vectors.find((v) => v.id === 'tx-reference-mismatch-403')!.expected.httpStatus = 409; }],
        ['recoveryBindingAndConflict.swapProposedSettlementTo403', (p) => { p.recoveryBindingAndConflict.vectors.find((v) => v.id === 'settlement-reference-mismatch-409')!.expected.httpStatus = 403; }],
        ['recoveryBindingAndConflict.wrongBindingFieldSettlement', (p) => { p.recoveryBindingAndConflict.vectors.find((v) => v.id === 'settlement-reference-mismatch-409')!.expected.bindingField = 'credentialDigest'; }],
        ['recoveryPrivacyAndEntitlement', (p) => { p.recoveryPrivacyAndEntitlement.vectors.find((v) => v.id === 'unauthenticated-identifier-only-parity')!.expected!.existingStatus = 200; }],
        ['deliveryLeaseAndArtifactRace', (p) => { p.deliveryLeaseAndArtifactRace.vectors.find((v) => v.id === 'same-digest-loser-must-not-unlink-shared-artifact')!.expected.sharedDigestFileStillExistsAfterLoserFails = false; }],
        ['deliveryLeaseAndArtifactRace.nonIdemRetryAfterPresent', (p) => { p.deliveryLeaseAndArtifactRace.vectors.find((v) => v.id === 'non-idempotent-provider-interrupted-requires-reconciliation')!.expected.retryAfterPresent = true; }],
        ['refundTwoPhaseAndIdempotency', (p) => { p.refundTwoPhaseAndIdempotency.vectors.find((v) => v.id === 'external-refund-requires-verified-finalized-evidence')!.cases![0]!.expectedStatus = 'refunded'; }],
        ['postDeliveryArtifactRepair', (p) => { p.postDeliveryArtifactRepair.vectors[0]!.expected.refundEligibleDuringOutage = true; }],
        ['postDeliveryArtifactRepair.missingRetryAfterPresent', (p) => { p.postDeliveryArtifactRepair.vectors[0]!.expected.merchantMissingRetryAfterPresent = true; }],
        ['postDeliveryArtifactRepair.buyerAcceptanceImplied', (p) => { (p.postDeliveryArtifactRepair.vectors[0]!.expected.observations as Record<string, Record<string, string>>).afterVerifiedRestoration!.buyerAcceptance = 'accepted'; }],
        ['boundary3848.reconciliationAllowsDelay', (p) => { p.protocolSpecification.errorCodeTable.find((r) => r.canonicalError === 'delivery_pending')!.retryAfterWhenReconciliationRequired = 'may-include'; }],
        ['boundary3848.optional409', (p) => { p.protocolSpecification.errorCodeTable.find((r) => r.canonicalError === 'operation_in_flight')!.retryAfterPolicy = 'may-include'; }],
        ['boundary3848.unknownOutcome', (p) => { p.settlementRecoveryBoundary3848.vectors[1]!.initialState.settlementOutcome = 'settled'; }],
        ['boundary3848.noPaymentIdentity', (p) => { delete p.settlementRecoveryBoundary3848.vectors[1]!.initialState.paymentIdentifier; }],
        ['boundary3848.blankPaidId', (p) => { p.settlementRecoveryBoundary3848.vectors[1]!.reconciledConfirmedSettlement!.paidId = ' '; }],
        ['portableDeliveryEvidence.changedCommitment', (p) => { p.portableDeliveryEvidence.vectors[1]!.committedCriteriaHash = 'sha256:' + 'ff'.repeat(32); }],
        ['portableDeliveryEvidence.differentPurchase', (p) => { p.portableDeliveryEvidence.vectors[2]!.evidenceBundle!.paidId = 'tx:ccd:testnet:' + 'aa'.repeat(32) + '#0'; }],
        ['boundary3848.allowUnconditional202', (p) => { (p.settlementRecoveryBoundary3848.vectors[0]!.expected.attemptedUnconfirmedTransitionTo4774 as Record<string, unknown>).allowed = true; }],
        ['boundary3848.stuckRetryAfterPresent', (p) => { (p.settlementRecoveryBoundary3848.vectors[0]!.expected.stuckRetry as Record<string, unknown>).retryAfterPresent = true; }],
        ['boundary3848.nonSettlementEnters4774', (p) => { (p.settlementRecoveryBoundary3848.vectors[1]!.expected.confirmedNonSettlementBranch as Record<string, unknown>).entered4774DeliveryRecovery = true; }],
        ['portableDeliveryEvidence.rfc9530ContentDigest', (p) => { p.portableDeliveryEvidence.vectors[0]!.expected.rfc9530ContentDigest = 'sha-256=:AAAA:'; }],
        ['portableDeliveryEvidence.criteriaMutationMatches', (p) => { p.portableDeliveryEvidence.vectors[1]!.expected.matchesCommittedCriteriaHash = true; }],
        ['portableDeliveryEvidence.deliveryMutatesToRefunded', (p) => { p.portableDeliveryEvidence.vectors[2]!.expected.deliveryRecoveryMutatesOutcomeToRefunded = true; }],
        ['hedera.dropSignedTransactionId', (p) => { p.plannedInteroperabilityRuns.hedera.schemes!['hedera-native-direct'].signedBodyRequiredFields = []; }],
        ['hedera.includeConsensusTimestampInSignedBody', (p) => { p.plannedInteroperabilityRuns.hedera.schemes!['hedera-native-direct'].signedBodyRequiredFields.push('consensusTimestamp'); }],
        ['hedera.includeReceiptStatusInSignedBody', (p) => { p.plannedInteroperabilityRuns.hedera.schemes!['hedera-native-direct'].signedBodyRequiredFields.push('receiptStatus'); }],
        ['hedera.allowTransactionIdAlone', (p) => { p.plannedInteroperabilityRuns.hedera.schemes!['hedera-native-direct'].confirmedMultiNodeRecovery!.transactionIdAloneGrantsRecoveryRights = true; }],
        ['hedera.duplicateTxEstablishesSettlement', (p) => { (p.plannedInteroperabilityRuns.hedera.expectedRows.find((r) => r.id === 'hedera-expired-unsettled-vs-inconclusive-lookup')!.expected.expiredConfirmedUnsettled as Record<string, unknown>).duplicateTxResponseEstablishesSettlement = true; }],
        ['agentkoin.notPlanned', (p) => { p.plannedInteroperabilityRuns.agentkoin.executionStatus = 'executable-all'; }],
      ];
      for (const [field, replacement] of Object.entries({
        merchantScope: 'https://other.invalid',
        paymentIdentifier: 'pi_unrelated',
        rawBody: '{"prompt":"changed terms"}',
        digestAlgorithm: 'sha512',
      })) {
        mutations.push(['proposed-adapter.request.' + field, (p) => {
          const vec = p.recoveryBindingAndConflict.vectors.find((v) => v.id === 'signed-payment-credential-digest-mismatch-409')!;
          vec.recoveryRequest[field] = replacement;
        }]);
      }
      for (const [groupName, mutate] of mutations) {
        const cloned = structuredClone(pack);
        mutate(cloned);
        assert.throws(
          () => assertPackAgainstObservations(cloned, observations),
          `Mutation-negative control MUST fail when expectation in ${groupName} is mutated!`,
        );
      }
      console.log(`  [PASS] Mutation-negative control (${mutations.length}/${mutations.length} mutated groups rejected)`);
    } finally {
      await srv.close();
      worker.close();
      await new Promise<void>((r) => mockProvider.close(() => r()));
    }
  } finally {
    if (prevOrderEnv === undefined) delete process.env.AGENT_OS_ORDER_ENGINE_PATH;
    else process.env.AGENT_OS_ORDER_ENGINE_PATH = prevOrderEnv;
    if (prevAgentEnv === undefined) delete process.env.AGENT_OS_ENV;
    else process.env.AGENT_OS_ENV = prevAgentEnv;
    try {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // ignore Windows cleanup race
    }
  }

  console.log('\nx402 #4774 portable delivery-recovery conformance suite passed cleanly.\n');
}

main().catch((err) => {
  console.error('FAIL verify-x402-delivery-recovery-vectors:', err);
  process.exit(1);
});
