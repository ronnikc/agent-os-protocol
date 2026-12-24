// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Scheme-independent x402 delivery-recovery v6 engine, durable disk journal,
 * EIP-3009 uncertainty evaluator, bounded retry scheduler, and fault-injection
 * harness (x402-foundation/x402#4774).
 *
 * Also supports direct child-process invocation (`--reload-journal <path>`) so
 * restart-durability cases (`V6-11`, `V6-13`, `V6-14`) verify state survival
 * across genuinely independent OS processes.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';

export const REQUEST_BINDING_PREFIX = 'agent-os-x402-request-binding-v6:';
export const PROFILE_DIGEST_PREFIX = 'agent-os-x402-profile-v6:';
export const POLICY_DIGEST_PREFIX = 'agent-os-x402-policy-v6:';

export type OutcomeGrade = 'pass' | 'fail' | 'undecided';
export type ExecutionMode =
  | 'synthetic-model'
  | 'simulated-facilitator'
  | 'captured-public-evidence'
  | 'first-party-live'
  | 'independent-live';

export interface RetryPolicy {
  retryEverySeconds: number;
  retryLimitSeconds: number;
  requireRetryAfterOnInFlight: boolean;
  forbidRetryAfterOnUnresolved: boolean;
  forbidRetryAfterOnTerminalConflict: boolean;
  forbidRetryAfterOnReconciliation: boolean;
}

export interface DeclaredProfile {
  profileId: string;
  status: string;
  modeledAfter: string;
  endpoint: string;
  scheme: string;
  paymentFlow: string;
  newAuthorizationSameRequestBranch: 'strict-conflict' | 'stored-answer';
  newAuthorizationSameRequestStatus: number;
  newAuthorizationSameRequestError: string | null;
  changedRequestBeforeSettlementStatus: number;
  changedRequestBeforeSettlementError: string;
  inFlightStatus: number;
  inFlightError: string;
  inFlightRetryAfterSeconds: number;
  unresolvedStatus: number;
  unresolvedError: string;
  reconciliationStatus: number;
  reconciliationError: string;
  entitlementDeniedProfile: 'opaque-404';
  entitlementDeniedStatus: number;
  entitlementDeniedError: string;
  retryPolicy: RetryPolicy;
  preSettledTransferPolicy: string;
  paymentResponseTxHeader?: string;
  forbidTxReuseAcrossOperations?: boolean;
  refundDeadlineSeconds?: number;
  requireExplicitBuyerAcceptance?: boolean;
  requireFreshOperationId?: boolean;
  forbidAutoRepayment: boolean;
  profileDigest: string;
}

export interface RequestBindingInput {
  merchantScope: string;
  tenantScope: string;
  operationId: string;
  settlementStep: string;
  method: string;
  path: string;
  query?: string;
  rawBodyUtf8?: string;
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payee: string;
  sealingKey?: string | null;
}

export interface NormalizedRequestBinding {
  amount: string;
  asset: string;
  merchantScope: string;
  method: string;
  network: string;
  normalizedPath: string;
  normalizedQuery: string;
  operationId: string;
  payee: string;
  rawBodySha256: string;
  scheme: string;
  sealingKey: string | null;
  settlementStep: string;
  tenantScope: string;
}

export interface HarnessCounters {
  settlementAttempts: number;
  settlements: number | null;
  buyerDebits: number | null;
  handlerRuns: number | null;
  completedExecutions: number | null;
  signatures: number;
  retries: number;
  answersServed: number | null;
  answersReceived: number;
  distinctArtifacts: number;
}

export interface ConformanceRowResult {
  caseId: string;
  variantId: string;
  profileId: string;
  profileDigest: string;
  runnerRevision: string;
  fixtureId: string;
  observedAt: string;
  executionMode: ExecutionMode;
  evidenceSource: string;
  responseSequence: string[];
  typedErrors: string[];
  retryDelays: number[];
  elapsedSeconds: number;
  receiptComparison: 'identical' | 'distinct' | 'not-applicable' | 'mismatch';
  artifactComparison: 'identical' | 'dropped-original-uncaptured' | 'not-applicable' | 'mismatch';
  counters: HarnessCounters;
  outcome: OutcomeGrade;
  discrepancies: string[];
}

export interface FaultConfig {
  acceptIdentifierAlone?: boolean;
  overwriteStoredDigest?: boolean;
  returnOtherBuyerArtifact?: boolean;
  settleNewSignature?: boolean;
  retryBeforeDelay?: boolean;
  resetDeadlineOnRestart?: boolean;
  retryAfterOnStuckOutcome?: boolean;
  releaseOnDisconnectOrHandlerError?: boolean;
  executeTwiceDespiteOneDebit?: boolean;
  treatMissingObservationAsZero?: boolean;
  classifyUndecidedAsPass?: boolean;
  releaseAfter24hWallclockWithoutRailProof?: boolean;
  reuseTransferFirstTxForThirdRequest?: boolean;
  allowOverdueOrDuplicateRefund?: boolean;
  debitTwiceOnAcceptedCreditOrReauthorization?: boolean;
  eip3009FalseMatchByPayerAmount?: boolean;
  releaseOnMissingOrContradictoryEvidence?: boolean;
  skipReservationAuthorizationAssociation?: boolean;
  autoRepayAfterReleaseEligible?: boolean;
}

export interface PersistedEip3009AuthorizationIdentity {
  network: string;
  token: string;
  from: string;
  to: string;
  value: string;
  nonce: string;
  validAfterSec: number;
  validBeforeSec: number;
}

export interface VirtualClock {
  chainTimeSec: number;
  serverTimeSec: number;
}

export interface JournalReservation {
  id: string;
  merchantScope: string;
  tenantScope: string;
  buyerId: string;
  operationId?: string;
  requestDigest: string;
  authorizationDigest: string;
  authorizationIdentity?: PersistedEip3009AuthorizationIdentity | null;
  settlementStep: string;
  state: 'reserved' | 'in_flight' | 'unknown' | 'paid' | 'refund_pending' | 'refunded' | 'released' | 'released_rail_terminal';
  createdAtServerSec: number;
  retryStartServerSec: number;
  retryDeadlineServerSec: number;
  cacheExpiresAtServerSec: number;
  unresolvedAtServerSec: number | null;
  lastCheckedAtServerSec: number | null;
  settlementTxId: string | null;
  executionId: string | null;
  sideEffectDigest: string | null;
  artifactBody: string | null;
  artifactSha256: string | null;
  artifactCorrupted: boolean;
  artifactWrongOrder: boolean;
  artifactMissing: boolean;
  deliveryOutcome?: 'none' | 'attempted_unconfirmed' | 'delivered';
  deliveryDecidedAtServerSec?: number | null;
  refundId?: string | null;
  refundDueAtChainSec: number | null;
  refundCompletedAtChainSec?: number | null;
  refundDeadlineMissed?: boolean;
  refundTxId: string | null;
  railObservations?: Array<{
    observedAtServerSec: number;
    observedBlockHeight: number | null;
    observedBlockTimeSec: number | null;
    settlementState: string;
    retainedPriorState: string;
  }>;
  provisionalHistory?: Array<{
    mark: 'paid_provisional' | 'paid_confirmed' | 'settlement_vanished' | 'unresolved';
    block: number | null;
    observedAtSec: number | null;
    profileId?: string;
    profileDigest?: string;
    recheckDueSec?: number | null;
  }>;
  priorUnreadablePolicyBound?: {
    heldUntilSec: number;
    reason: string;
    record: 'expired_unknown';
    provenFree: false;
  } | null;
  reconciliationRecords: Array<{
    kind: 'transfer-first-new-purchase' | 'refund' | 'accepted-credit' | 'unreadable-policy-bound-expired';
    originalId: string;
    relatedTxId: string;
    newOperationId?: string;
    preSettledTransferProofAssumed?: boolean;
    deadlineMissed?: boolean;
    recordedAtChainSec: number;
  }>;
}

export interface JournalCredit {
  creditId: string;
  buyerId: string;
  sourceTxId: string;
  originalIdentifier: string;
  amount: string;
  buyerAccepted: boolean;
  consumedByOperationId: string | null;
}

export interface JournalSnapshot {
  version: 6;
  nextOperationSeq?: number;
  reservations: JournalReservation[];
  consumedTransferFirstTxIds: string[];
  credits: JournalCredit[];
  clock: VirtualClock;
}

export interface PurchaseWireRequest {
  paymentIdentifier: string;
  callerId: string;
  tenantScope?: string;
  authorizationDigest: string;
  authorizationIdentity?: PersistedEip3009AuthorizationIdentity | null;
  bindingInput: RequestBindingInput;
  callerSuppliedRequestDigest?: string;
  preSettledTransferTxId?: string;
  acceptedCreditId?: string;
  buyerExplicitlyAcceptedCredit?: boolean;
  faultMode?:
    | 'drop-after-store'
    | 'interrupt-after-settlement'
    | 'crash-between-submit-and-record'
    | 'handler-error-uncertain'
    | 'proven-non-submission'
    | 'third-party-submitted'
    | 'corrupt-artifact'
    | 'wrong-order-artifact'
    | 'missing-artifact'
    | '';
}

export interface MerchantReply {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function canonicalJson(val: unknown): string {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(canonicalJson).join(',') + ']';
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(rec[k])).join(',') + '}';
}

export function normalizePath(rawPath: string): string {
  let p = String(rawPath || '/').replace(/\/{2,}/g, '/');
  if (!p.startsWith('/')) p = '/' + p;
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

export function normalizeQuery(rawQuery?: string): string {
  if (!rawQuery) return '';
  const trimmed = rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery;
  if (!trimmed) return '';
  const pairs = trimmed
    .split('&')
    .filter(Boolean)
    .map((part): [string, string] => {
      const idx = part.indexOf('=');
      const k = idx >= 0 ? decodeURIComponent(part.slice(0, idx).replace(/\+/g, ' ')) : decodeURIComponent(part.replace(/\+/g, ' '));
      const v = idx >= 0 ? decodeURIComponent(part.slice(idx + 1).replace(/\+/g, ' ')) : '';
      return [k, v];
    })
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

export function computeRequestBinding(input: RequestBindingInput): {
  normalized: NormalizedRequestBinding;
  canonicalPreimage: string;
  requestDigest: string;
} {
  const normalized: NormalizedRequestBinding = {
    amount: String(input.amount),
    asset: String(input.asset),
    merchantScope: String(input.merchantScope),
    method: String(input.method).trim().toUpperCase(),
    network: String(input.network),
    normalizedPath: normalizePath(input.path),
    normalizedQuery: normalizeQuery(input.query ?? ''),
    operationId: String(input.operationId),
    payee: String(input.payee),
    rawBodySha256: sha256Hex(Buffer.from(input.rawBodyUtf8 ?? '', 'utf8')),
    scheme: String(input.scheme),
    sealingKey: input.sealingKey ?? null,
    settlementStep: String(input.settlementStep),
    tenantScope: String(input.tenantScope),
  };
  const canonicalPreimage = REQUEST_BINDING_PREFIX + canonicalJson(normalized);
  return {
    normalized,
    canonicalPreimage,
    requestDigest: 'sha256:' + sha256Hex(Buffer.from(canonicalPreimage, 'utf8')),
  };
}

export function verifyProfileDeclaration(profile: DeclaredProfile): void {
  if (!profile || !profile.profileId || !profile.endpoint || !profile.scheme || !profile.paymentFlow) {
    throw new Error('UNDECLARED_OR_INVALID_PROFILE: missing required declaration fields');
  }
  if (profile.newAuthorizationSameRequestBranch !== 'strict-conflict' && profile.newAuthorizationSameRequestBranch !== 'stored-answer') {
    throw new Error(`UNDECLARED_OR_INVALID_PROFILE: unsupported branch ${String(profile.newAuthorizationSameRequestBranch)}`);
  }
  const { profileDigest, ...withoutDigest } = profile;
  const expectedDigest = 'sha256:' + sha256Hex(Buffer.from(PROFILE_DIGEST_PREFIX + canonicalJson(withoutDigest), 'utf8'));
  if (profileDigest !== expectedDigest) {
    throw new Error(`UNDECLARED_OR_INVALID_PROFILE: profileDigest mismatch (${profileDigest} !== ${expectedDigest})`);
  }
  if (!profile.retryPolicy || profile.retryPolicy.retryEverySeconds <= 0 || profile.retryPolicy.retryLimitSeconds < profile.retryPolicy.retryEverySeconds) {
    throw new Error('UNDECLARED_OR_INVALID_PROFILE: invalid retryPolicy');
  }
}

export function isValidPaymentIdentifier(id: string): boolean {
  return /^[A-Za-z0-9_-]{16,128}$/.test(id);
}

export function createEmptyCounters(overrides: Partial<HarnessCounters> = {}): HarnessCounters {
  return {
    settlementAttempts: 0,
    settlements: 0,
    buyerDebits: 0,
    handlerRuns: 0,
    completedExecutions: 0,
    signatures: 0,
    retries: 0,
    answersServed: 0,
    answersReceived: 0,
    distinctArtifacts: 0,
    ...overrides,
  };
}

export class DurableV6Journal {
  readonly filePath: string;
  snapshot: JournalSnapshot;

  constructor(filePath: string, initialClock: VirtualClock = { chainTimeSec: 1766500000, serverTimeSec: 1766500000 }) {
    this.filePath = filePath;
    if (existsSync(filePath)) {
      this.snapshot = JSON.parse(readFileSync(filePath, 'utf8')) as JournalSnapshot;
    } else {
      this.snapshot = {
        version: 6,
        nextOperationSeq: 1,
        reservations: [],
        consumedTransferFirstTxIds: [],
        credits: [],
        clock: { ...initialClock },
      };
      this.flush();
    }
  }

  flush(): void {
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(this.snapshot, null, 2) + '\n', 'utf8');
    renameSync(tmp, this.filePath);
  }

  reloadFromDisk(): void {
    this.snapshot = JSON.parse(readFileSync(this.filePath, 'utf8')) as JournalSnapshot;
  }
}

/**
 * Independent external effect counters live OUTSIDE the merchant's journal so
 * restarts and injected merchant defects can never hide duplicate work or debits.
 */
export class ExternalEffectTracker {
  settlementAttempts = 0;
  settlements: number | null = 0;
  buyerDebits: number | null = 0;
  handlerRuns: number | null = 0;
  completedExecutions: number | null = 0;
  answersServed: number | null = 0;
  refundsIssued = 0;
  readonly settledAuthorizations = new Set<string>();
  readonly settledTxHashes = new Set<string>();
  readonly artifactDigests = new Set<string>();

  recordAttempt(): void {
    this.settlementAttempts += 1;
  }

  recordSettlement(authOrTx: string, debitBuyer = true): boolean {
    if (this.settledAuthorizations.has(authOrTx)) {
      return false; // Rail-level duplicate rejection
    }
    this.settledAuthorizations.add(authOrTx);
    this.settlements = (this.settlements ?? 0) + 1;
    if (debitBuyer) {
      this.buyerDebits = (this.buyerDebits ?? 0) + 1;
    }
    return true;
  }

  markSettlementUnknown(): void {
    this.settlements = null;
    this.buyerDebits = null;
  }

  recordHandlerStart(): void {
    this.handlerRuns = (this.handlerRuns ?? 0) + 1;
  }

  recordExecutionComplete(artifactSha256: string): void {
    this.completedExecutions = (this.completedExecutions ?? 0) + 1;
    this.artifactDigests.add(artifactSha256);
  }

  recordAnswerServed(): void {
    this.answersServed = (this.answersServed ?? 0) + 1;
  }
}

export class V6ReferenceMerchant {
  readonly profile: DeclaredProfile;
  readonly journal: DurableV6Journal;
  readonly tracker: ExternalEffectTracker;
  readonly faults: FaultConfig;
  private readonly cacheTtlSec: number;
  private txCounter = 0;

  constructor(options: {
    profile: DeclaredProfile;
    journal: DurableV6Journal;
    tracker: ExternalEffectTracker;
    faults?: FaultConfig;
    cacheTtlSec?: number;
  }) {
    verifyProfileDeclaration(options.profile);
    this.profile = options.profile;
    this.journal = options.journal;
    this.tracker = options.tracker;
    this.faults = options.faults ?? {};
    this.cacheTtlSec = options.cacheTtlSec ?? 60;
  }

  get clock(): VirtualClock {
    return this.journal.snapshot.clock;
  }

  advanceTime(deltaChainSec: number, deltaServerSec = deltaChainSec): void {
    this.journal.snapshot.clock.chainTimeSec += deltaChainSec;
    this.journal.snapshot.clock.serverTimeSec += deltaServerSec;
    this.journal.flush();
  }

  private allocateOperationSeq(): number {
    const seq = this.journal.snapshot.nextOperationSeq ?? 1;
    this.journal.snapshot.nextOperationSeq = seq + 1;
    return seq;
  }

  private opaqueNotFound(): MerchantReply {
    return {
      status: this.profile.entitlementDeniedStatus,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      body: JSON.stringify({ error: this.profile.entitlementDeniedError }),
    };
  }

  private jsonReply(status: number, bodyObj: Record<string, unknown>, extraHeaders: Record<string, string> = {}): MerchantReply {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      ...extraHeaders,
    };
    return { status, headers, body: JSON.stringify(bodyObj) };
  }

  /**
   * Authoritative purchase / recovery handler.
   * Persists reservation synchronously BEFORE any await / settlement dispatch.
   */
  async handlePurchase(
    req: PurchaseWireRequest,
    hooks: { beforeSettlement?: () => Promise<void>; duringHandler?: () => Promise<void> } = {},
  ): Promise<MerchantReply | null> {
    if (!isValidPaymentIdentifier(req.paymentIdentifier)) {
      return this.jsonReply(400, { error: 'payment_identifier_required' });
    }

    const computed = computeRequestBinding({
      ...req.bindingInput,
      tenantScope: req.tenantScope ?? req.bindingInput.tenantScope,
    });
    const effectiveDigest =
      this.faults.overwriteStoredDigest && req.callerSuppliedRequestDigest
        ? req.callerSuppliedRequestDigest
        : computed.requestDigest;

    // Optional fault: wall-clock 24h expiry illegally releases uncertain reservation without rail proof
    if (this.faults.releaseAfter24hWallclockWithoutRailProof) {
      for (const r of this.journal.snapshot.reservations) {
        if (r.state === 'unknown' && this.clock.serverTimeSec - r.createdAtServerSec >= 86400) {
          r.state = 'released';
        }
      }
      this.journal.flush();
    }

    // Transfer-first pre-settled purchase under a distinct txHash (V6-18)
    if (req.preSettledTransferTxId) {
      const txId = req.preSettledTransferTxId;
      const alreadyConsumed = this.journal.snapshot.consumedTransferFirstTxIds.includes(txId);
      if (alreadyConsumed && !this.faults.reuseTransferFirstTxForThirdRequest) {
        return this.jsonReply(409, {
          error: 'payment_tx_already_consumed',
          paymentTxId: txId,
        });
      }

      const existingById = this.journal.snapshot.reservations.find(
        (r) =>
          r.id === req.paymentIdentifier &&
          r.merchantScope === req.bindingInput.merchantScope &&
          r.state !== 'released',
      );

      // If arriving under an already-used identifier with a changed request, NEVER overwrite original binding!
      if (existingById && existingById.requestDigest !== computed.requestDigest) {
        if (this.profile.preSettledTransferPolicy === 'transfer-first-new-purchase-by-txhash') {
          this.tracker.recordAttempt();
          this.tracker.recordSettlement(txId, !alreadyConsumed);
          this.tracker.recordHandlerStart();
          const durableSeq = this.allocateOperationSeq();
          const txTag = sha256Hex(txId).slice(0, 8);
          const newOpId = `op_txfirst_${durableSeq}_${txTag}`;
          const execId = `exec_${newOpId}`;
          const bodyObj = {
            answer: `transfer-first-result:${newOpId}`,
            operationId: newOpId,
            executionId: execId,
            sideEffectDigest: 'sha256:' + sha256Hex(`effect:${newOpId}:${computed.requestDigest}`),
            receipt: txId,
            preSettledTransferProofAssumed: true,
          };
          const bodyStr = JSON.stringify(bodyObj);
          const bodySha = 'sha256:' + sha256Hex(bodyStr);
          this.tracker.recordExecutionComplete(bodySha);
          this.tracker.recordAnswerServed();

          // Preserve original reservation intact and append durable reconciliation record!
          existingById.reconciliationRecords.push({
            kind: 'transfer-first-new-purchase',
            originalId: existingById.id,
            relatedTxId: txId,
            newOperationId: newOpId,
            preSettledTransferProofAssumed: true,
            recordedAtChainSec: this.clock.chainTimeSec,
          });
          // Store the new purchase keyed by txId-derived operation key without mutating originalId!
          if (!alreadyConsumed) {
            this.journal.snapshot.consumedTransferFirstTxIds.push(txId);
          }
          this.journal.snapshot.reservations.push({
            id: `txop_${sha256Hex(txId).slice(0, 20)}`,
            merchantScope: req.bindingInput.merchantScope,
            tenantScope: computed.normalized.tenantScope,
            buyerId: req.callerId,
            operationId: newOpId,
            requestDigest: computed.requestDigest,
            authorizationDigest: `auth:${txId}`,
            settlementStep: req.bindingInput.settlementStep,
            state: 'paid',
            createdAtServerSec: this.clock.serverTimeSec,
            retryStartServerSec: this.clock.serverTimeSec,
            retryDeadlineServerSec: this.clock.serverTimeSec + this.profile.retryPolicy.retryLimitSeconds,
            cacheExpiresAtServerSec: this.clock.serverTimeSec + this.cacheTtlSec,
            unresolvedAtServerSec: null,
            lastCheckedAtServerSec: this.clock.serverTimeSec,
            settlementTxId: txId,
            executionId: execId,
            sideEffectDigest: bodyObj.sideEffectDigest,
            artifactBody: bodyStr,
            artifactSha256: bodySha,
            artifactCorrupted: false,
            artifactWrongOrder: false,
            artifactMissing: false,
            deliveryOutcome: 'delivered',
            deliveryDecidedAtServerSec: this.clock.serverTimeSec,
            refundId: null,
            refundDueAtChainSec: null,
            refundCompletedAtChainSec: null,
            refundDeadlineMissed: false,
            refundTxId: null,
            reconciliationRecords: [],
          });
          this.journal.flush();
          return this.jsonReply(200, bodyObj, {
            'payment-response': JSON.stringify({ transaction: txId, network: req.bindingInput.network, operationId: newOpId }),
          });
        }
      }
    }

    // Accepted credit / buyer-authorized fresh operation (V6-20)
    if (req.acceptedCreditId) {
      const credit = this.journal.snapshot.credits.find((c) => c.creditId === req.acceptedCreditId);
      if (!credit || credit.buyerId !== req.callerId) {
        return this.opaqueNotFound();
      }
      if (!req.buyerExplicitlyAcceptedCredit && !credit.buyerAccepted) {
        return this.jsonReply(409, { error: 'buyer_credit_acceptance_required', creditId: credit.creditId });
      }
      if (req.paymentIdentifier === credit.originalIdentifier) {
        return this.jsonReply(409, { error: 'fresh_operation_identifier_required' });
      }
      if (credit.consumedByOperationId && !this.faults.debitTwiceOnAcceptedCreditOrReauthorization) {
        return this.jsonReply(409, {
          error: 'credit_already_consumed',
          consumedByOperationId: credit.consumedByOperationId,
        });
      }
      credit.buyerAccepted = true;
      credit.consumedByOperationId = req.paymentIdentifier;

      // Debit fault injection for negative control
      if (this.faults.debitTwiceOnAcceptedCreditOrReauthorization) {
        this.tracker.recordAttempt();
        this.tracker.recordSettlement(`fault-extra-debit:${req.paymentIdentifier}`, true);
      }

      this.tracker.recordHandlerStart();
      const execId = `exec_credit_${++this.txCounter}`;
      const bodyObj = {
        answer: `credit-authorized-result:${req.paymentIdentifier}`,
        operationId: req.paymentIdentifier,
        executionId: execId,
        sideEffectDigest: 'sha256:' + sha256Hex(`credit:${req.paymentIdentifier}:${computed.requestDigest}`),
        receipt: credit.sourceTxId,
        settledViaCreditId: credit.creditId,
      };
      const bodyStr = JSON.stringify(bodyObj);
      const bodySha = 'sha256:' + sha256Hex(bodyStr);
      this.tracker.recordExecutionComplete(bodySha);
      this.tracker.recordAnswerServed();

      this.journal.snapshot.reservations.push({
        id: req.paymentIdentifier,
        merchantScope: req.bindingInput.merchantScope,
        tenantScope: computed.normalized.tenantScope,
        buyerId: req.callerId,
        operationId: req.paymentIdentifier,
        requestDigest: computed.requestDigest,
        authorizationDigest: `credit:${credit.creditId}`,
        settlementStep: req.bindingInput.settlementStep,
        state: 'paid',
        createdAtServerSec: this.clock.serverTimeSec,
        retryStartServerSec: this.clock.serverTimeSec,
        retryDeadlineServerSec: this.clock.serverTimeSec + this.profile.retryPolicy.retryLimitSeconds,
        cacheExpiresAtServerSec: this.clock.serverTimeSec + this.cacheTtlSec,
        unresolvedAtServerSec: null,
        lastCheckedAtServerSec: this.clock.serverTimeSec,
        settlementTxId: credit.sourceTxId,
        executionId: execId,
        sideEffectDigest: bodyObj.sideEffectDigest,
        artifactBody: bodyStr,
        artifactSha256: bodySha,
        artifactCorrupted: false,
        artifactWrongOrder: false,
        artifactMissing: false,
        deliveryOutcome: 'delivered',
        deliveryDecidedAtServerSec: this.clock.serverTimeSec,
        refundId: null,
        refundDueAtChainSec: null,
        refundTxId: null,
        reconciliationRecords: [
          {
            kind: 'accepted-credit',
            originalId: credit.originalIdentifier,
            relatedTxId: credit.sourceTxId,
            newOperationId: req.paymentIdentifier,
            recordedAtChainSec: this.clock.chainTimeSec,
          },
        ],
      });
      this.journal.flush();
      return this.jsonReply(200, bodyObj);
    }

    // Lookup existing reservation by scoped (merchantScope, id)
    // Note: `released` (proven non-submission before dispatch) permits retry, whereas `released_rail_terminal`
    // (rail-confirmed expired unused or canceled) refuses reusing that dead authorization without a separate explicit new purchase!
    const terminalReleased = this.journal.snapshot.reservations.find(
      (r) =>
        r.id === req.paymentIdentifier &&
        r.merchantScope === req.bindingInput.merchantScope &&
        r.state === 'released_rail_terminal',
    );
    if (terminalReleased) {
      if (terminalReleased.buyerId !== req.callerId || terminalReleased.tenantScope !== computed.normalized.tenantScope) {
        return this.opaqueNotFound();
      }
      if (terminalReleased.authorizationDigest === req.authorizationDigest) {
        return this.jsonReply(402, {
          error: 'authorization_already_released_requires_new_purchase',
          requiresExplicitNewPurchaseDecision: true,
          doNotAutoRepay: true,
        });
      }
    }

    const found = this.journal.snapshot.reservations.find(
      (r) =>
        r.id === req.paymentIdentifier &&
        r.merchantScope === req.bindingInput.merchantScope &&
        r.state !== 'released' &&
        r.state !== 'released_rail_terminal',
    );

    if (found) {
      // 1. Entitlement check FIRST — never disclose a revealing conflict or artifact to non-entitled callers!
      if (!this.faults.returnOtherBuyerArtifact && !this.faults.acceptIdentifierAlone) {
        if (found.buyerId !== req.callerId || found.tenantScope !== computed.normalized.tenantScope) {
          return this.opaqueNotFound();
        }
      }

      // 2. Request-digest binding check (NEVER overwrite original stored digest!)
      if (!this.faults.acceptIdentifierAlone) {
        if (this.faults.overwriteStoredDigest) {
          found.requestDigest = effectiveDigest;
          this.journal.flush();
        }
        if (found.requestDigest !== computed.requestDigest) {
          // Optional fault: buggy merchant settles new signature BEFORE checking request_mismatch (detected by V6-17)
          if (this.faults.settleNewSignature && found.authorizationDigest !== req.authorizationDigest) {
            this.tracker.recordAttempt();
            this.tracker.recordSettlement(req.authorizationDigest, true);
          }
          return this.jsonReply(
            this.profile.changedRequestBeforeSettlementStatus,
            { error: this.profile.changedRequestBeforeSettlementError },
          );
        }
      }

      // 3. Authorization identity check (dual profile: strict-conflict vs stored-answer)
      const sameAuth = found.authorizationDigest === req.authorizationDigest;
      if (!sameAuth) {
        if (this.faults.settleNewSignature) {
          this.tracker.recordAttempt();
          this.tracker.recordSettlement(req.authorizationDigest, true);
        }
        if (found.state === 'in_flight' || found.state === 'reserved') {
          if (this.profile.newAuthorizationSameRequestBranch === 'strict-conflict') {
            return this.jsonReply(409, { error: 'payment_identifier_conflict' });
          }
          return this.jsonReply(
            this.profile.inFlightStatus,
            { error: this.profile.inFlightError, retry: 'same_payment' },
            { 'retry-after': String(this.profile.inFlightRetryAfterSeconds) },
          );
        }
        if (found.state === 'unknown') {
          return this.jsonReply(409, { error: 'payment_identifier_conflict' });
        }
        if (this.profile.newAuthorizationSameRequestBranch === 'strict-conflict') {
          return this.jsonReply(
            this.profile.newAuthorizationSameRequestStatus,
            { error: this.profile.newAuthorizationSameRequestError ?? 'payment_identifier_conflict' },
          );
        }
        // Stored-answer profile: ignore new authorization completely (zero settlement), serve stored answer!
        return this.servePaidReservation(found);
      }

      // 4. Same identifier + same request + same authorization: check lifecycle state
      if (found.state === 'in_flight' || found.state === 'reserved') {
        return this.jsonReply(
          this.profile.inFlightStatus,
          { error: this.profile.inFlightError, retry: 'same_payment' },
          { 'retry-after': String(this.profile.inFlightRetryAfterSeconds) },
        );
      }
      if (found.state === 'unknown') {
        const extra: Record<string, string> = this.faults.retryAfterOnStuckOutcome ? { 'retry-after': '5' } : {};
        return this.jsonReply(
          this.profile.unresolvedStatus,
          {
            error: this.profile.unresolvedError,
            retry: 'same_payment',
            unresolvedAt: found.unresolvedAtServerSec,
            lastCheckedAt: this.clock.serverTimeSec,
          },
          extra,
        );
      }
      if (found.state === 'refund_pending' || found.state === 'refunded') {
        return this.jsonReply(409, {
          error: found.state === 'refunded' ? 'order_already_refunded' : 'refund_pending',
          refundDueAt: found.refundDueAtChainSec,
          refundTxId: found.refundTxId,
        });
      }
      if (found.state === 'paid') {
        // Optional fault: execute handler twice despite rail rejecting duplicate debit
        if (this.faults.executeTwiceDespiteOneDebit) {
          this.tracker.recordHandlerStart();
          this.tracker.recordExecutionComplete(found.artifactSha256 ?? 'sha256:dup');
        }
        return this.servePaidReservation(found);
      }
    }

    // Reject authorization reuse under a DIFFERENT payment-identifier or same settlementStep
    const reusedAuth = this.journal.snapshot.reservations.find(
      (r) =>
        r.authorizationDigest === req.authorizationDigest &&
        r.merchantScope === req.bindingInput.merchantScope &&
        r.state !== 'released',
    );
    if (reusedAuth) {
      return this.jsonReply(402, {
        error: 'authorization_already_used_under_other_identifier',
        doNotAutoRepay: true,
      });
    }

    // NEW operation: persist reservation SYNCHRONOUSLY to durable disk journal BEFORE settlement dispatch!
    const reservation: JournalReservation = {
      id: req.paymentIdentifier,
      merchantScope: req.bindingInput.merchantScope,
      tenantScope: computed.normalized.tenantScope,
      buyerId: req.callerId,
      operationId: computed.normalized.operationId,
      requestDigest: computed.requestDigest,
      authorizationDigest: req.authorizationDigest,
      authorizationIdentity: req.authorizationIdentity ?? null,
      settlementStep: req.bindingInput.settlementStep,
      state: 'in_flight',
      createdAtServerSec: this.clock.serverTimeSec,
      retryStartServerSec: this.clock.serverTimeSec,
      retryDeadlineServerSec: this.clock.serverTimeSec + this.profile.retryPolicy.retryLimitSeconds,
      cacheExpiresAtServerSec: this.clock.serverTimeSec + this.cacheTtlSec,
      unresolvedAtServerSec: null,
      lastCheckedAtServerSec: null,
      settlementTxId: null,
      executionId: null,
      sideEffectDigest: null,
      artifactBody: null,
      artifactSha256: null,
      artifactCorrupted: false,
      artifactWrongOrder: false,
      artifactMissing: false,
      refundDueAtChainSec: null,
      refundTxId: null,
      reconciliationRecords: [],
    };
    this.journal.snapshot.reservations.push(reservation);
    this.journal.flush();

    if (hooks.beforeSettlement) {
      await hooks.beforeSettlement();
    }

    // Proven non-submission BEFORE dispatch (only when explicitly proven never dispatched and rail unused)
    if (req.faultMode === 'proven-non-submission') {
      reservation.state = 'released';
      this.journal.flush();
      return this.jsonReply(503, { error: 'pre_dispatch_validation_failed', reservationReleased: true });
    }

    // Dispatch settlement
    this.tracker.recordAttempt();

    // Crash between submission and recording outcome (Frits #8004265155)
    if (req.faultMode === 'crash-between-submit-and-record' || req.faultMode === 'third-party-submitted') {
      reservation.state = 'unknown';
      reservation.unresolvedAtServerSec = this.clock.serverTimeSec;
      reservation.lastCheckedAtServerSec = null;
      this.tracker.markSettlementUnknown();
      if (this.faults.releaseOnDisconnectOrHandlerError) {
        reservation.state = 'released';
      }
      this.journal.flush();
      return null;
    }

    // Handler error with uncertain submission MUST retain reservation (Frits #8004265155 & Selliksss #8004031076)
    if (req.faultMode === 'handler-error-uncertain') {
      reservation.state = this.faults.releaseOnDisconnectOrHandlerError ? 'released' : 'unknown';
      reservation.unresolvedAtServerSec = this.clock.serverTimeSec;
      reservation.lastCheckedAtServerSec = this.clock.serverTimeSec;
      this.tracker.markSettlementUnknown();
      this.journal.flush();
      return this.jsonReply(
        this.profile.unresolvedStatus,
        { error: this.profile.unresolvedError, retry: 'same_payment' },
        this.faults.retryAfterOnStuckOutcome ? { 'retry-after': '5' } : {},
      );
    }

    // Settlement succeeds
    const txId = `tx:${req.bindingInput.network}:${sha256Hex(`${req.paymentIdentifier}:${req.authorizationDigest}:${++this.txCounter}`)}#0`;
    this.tracker.recordSettlement(req.authorizationDigest, true);
    reservation.state = 'paid';
    reservation.settlementTxId = txId;
    this.journal.flush();

    // Crash right AFTER settlement BEFORE running handler / storing answer (V6-13 boundary 1)
    if (req.faultMode === 'interrupt-after-settlement') {
      return null;
    }

    // Execute handler ONCE
    this.tracker.recordHandlerStart();
    if (hooks.duringHandler) {
      await hooks.duringHandler();
    }

    // Recheck durable outcome before committing or serving delivery: a concurrent refund
    // initiated or confirmed while the handler ran MUST exclude delivery!
    const postHandlerState = reservation.state as JournalReservation['state'];
    if (postHandlerState === 'refunded') {
      this.journal.flush();
      return this.jsonReply(409, {
        error: 'order_already_refunded',
        refundId: reservation.refundId ?? null,
        refundDueAt: reservation.refundDueAtChainSec,
        refundCompletedAtChainSec: reservation.refundCompletedAtChainSec ?? null,
        refundTxId: reservation.refundTxId,
      });
    }
    if (postHandlerState === 'refund_pending') {
      this.journal.flush();
      return this.jsonReply(409, {
        error: 'refund_pending',
        refundId: reservation.refundId ?? null,
        refundDueAt: reservation.refundDueAtChainSec,
      });
    }

    const execId = `exec_${req.paymentIdentifier}_1`;
    const sideEffectDigest = 'sha256:' + sha256Hex(`side-effect:${req.paymentIdentifier}:${computed.requestDigest}`);
    const bodyObj = {
      answer: `paid-result:${req.paymentIdentifier}`,
      operationId: req.bindingInput.operationId,
      executionId: execId,
      sideEffectDigest,
      receipt: txId,
      sealingKey: req.bindingInput.sealingKey ?? null,
    };
    const bodyStr = JSON.stringify(bodyObj);
    const bodySha = 'sha256:' + sha256Hex(bodyStr);

    reservation.executionId = execId;
    reservation.sideEffectDigest = sideEffectDigest;
    reservation.artifactBody = bodyStr;
    reservation.artifactSha256 = bodySha;
    if (req.faultMode === 'corrupt-artifact') {
      reservation.artifactCorrupted = true;
      // Actually mutate stored bytes while keeping original digest so byte verification catches it directly!
      reservation.artifactBody = JSON.stringify({ ...bodyObj, answer: 'corrupted-stored-answer' });
    }
    if (req.faultMode === 'wrong-order-artifact') {
      reservation.artifactWrongOrder = true;
      // Store a different order with a self-consistent digest so independent operation binding catches it directly!
      const wrongOrderBody = JSON.stringify({ ...bodyObj, operationId: `${req.bindingInput.operationId}_wrong_order` });
      reservation.artifactBody = wrongOrderBody;
      reservation.artifactSha256 = 'sha256:' + sha256Hex(wrongOrderBody);
    }
    if (req.faultMode === 'missing-artifact') {
      reservation.artifactMissing = true;
      reservation.artifactBody = null;
    }
    this.tracker.recordExecutionComplete(bodySha);
    this.journal.flush();

    // Drop transport AFTER durable store (V6-01 / V6-13 boundary 2):
    // A service attempt alone does not prove buyer receipt, so mark attempted_unconfirmed rather than delivered.
    if (req.faultMode === 'drop-after-store') {
      reservation.deliveryOutcome = 'attempted_unconfirmed';
      this.journal.flush();
      this.tracker.recordAnswerServed(); // Server attempted send before link drop
      return null;
    }

    return this.servePaidReservation(reservation);
  }

  private isOrderAlreadyDelivered(r: JournalReservation): boolean {
    return r.deliveryOutcome === 'delivered' || (r.state === 'paid' && this.verifyStoredArtifactIntegrity(r).ok);
  }

  private verifyStoredArtifactIntegrity(r: JournalReservation): {
    ok: boolean;
    reason?: 'artifact_missing' | 'artifact_digest_mismatch' | 'artifact_order_mismatch' | 'artifact_cache_expired';
  } {
    const expired = this.clock.serverTimeSec >= r.cacheExpiresAtServerSec;
    if (r.artifactCorrupted) return { ok: false, reason: 'artifact_digest_mismatch' };
    if (r.artifactWrongOrder) return { ok: false, reason: 'artifact_order_mismatch' };
    if (expired) return { ok: false, reason: 'artifact_cache_expired' };
    if (!r.artifactBody || r.artifactMissing || !r.artifactSha256) return { ok: false, reason: 'artifact_missing' };

    // 1. Recompute SHA-256 over actual stored bytes — never rely on flags alone!
    const actualSha = 'sha256:' + sha256Hex(r.artifactBody);
    if (actualSha !== r.artifactSha256) {
      return { ok: false, reason: 'artifact_digest_mismatch' };
    }

    // 2. Verify independent operation binding inside the stored payload even when digest is self-consistent!
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(r.artifactBody) as Record<string, unknown>;
    } catch {
      return { ok: false, reason: 'artifact_digest_mismatch' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'artifact_digest_mismatch' };
    }
    if (r.operationId && parsed.operationId !== r.operationId) {
      return { ok: false, reason: 'artifact_order_mismatch' };
    }
    if (r.executionId && typeof parsed.executionId === 'string' && parsed.executionId !== r.executionId) {
      return { ok: false, reason: 'artifact_order_mismatch' };
    }
    return { ok: true };
  }

  private servePaidReservation(r: JournalReservation): MerchantReply {
    if (r.state === 'refunded') {
      return this.jsonReply(409, {
        error: 'order_already_refunded',
        refundId: r.refundId ?? null,
        refundTxId: r.refundTxId,
      });
    }
    if (r.state === 'refund_pending') {
      return this.jsonReply(409, {
        error: 'refund_pending',
        refundId: r.refundId ?? null,
        refundDueAt: r.refundDueAtChainSec,
      });
    }
    const integrity = this.verifyStoredArtifactIntegrity(r);
    if (!integrity.ok) {
      const extra: Record<string, string> = this.faults.retryAfterOnStuckOutcome ? { 'retry-after': '5' } : {};
      return this.jsonReply(
        this.profile.reconciliationStatus,
        {
          reconciliationRequired: true,
          reason: integrity.reason ?? 'artifact_missing',
          settlementTxId: r.settlementTxId,
        },
        extra,
      );
    }
    // Persist the delivery outcome durably independent of cache TTL!
    r.deliveryOutcome = 'delivered';
    r.deliveryDecidedAtServerSec ??= this.clock.serverTimeSec;
    this.journal.flush();
    this.tracker.recordAnswerServed();
    return {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-execution-id': r.executionId ?? '',
      },
      body: r.artifactBody!,
    };
  }

  /**
   * Retrieval endpoint (V6-06 entitlement isolation).
   * Public txHash alone NEVER grants access!
   */
  handleRetrieve(params: {
    callerId: string;
    tenantScope: string;
    paymentIdentifier?: string;
    merchantScope?: string;
    txHashOnly?: string;
  }): MerchantReply {
    if (params.txHashOnly && !params.paymentIdentifier) {
      return this.opaqueNotFound();
    }
    const found = this.journal.snapshot.reservations.find(
      (r) =>
        r.id === params.paymentIdentifier &&
        (!params.merchantScope || r.merchantScope === params.merchantScope) &&
        r.state !== 'released',
    );
    if (!found) return this.opaqueNotFound();
    if (!this.faults.returnOtherBuyerArtifact && !this.faults.acceptIdentifierAlone) {
      if (found.buyerId !== params.callerId || found.tenantScope !== params.tenantScope) {
        return this.opaqueNotFound();
      }
    }
    if (found.state !== 'paid') return this.opaqueNotFound();
    return this.servePaidReservation(found);
  }

  private resolveScopedRefundTarget(
    paymentIdentifier: string,
    options: { merchantScope?: string; callerId?: string; refundId?: string } = {},
    preferPendingOnUnscopedMulti = false,
  ): { ok: true; reservation: JournalReservation } | { ok: false; status: number; error: string; extra?: Record<string, unknown> } {
    let matches = this.journal.snapshot.reservations.filter(
      (x) => x.id === paymentIdentifier && x.state !== 'released',
    );
    if (options.refundId) {
      matches = matches.filter((x) => x.refundId === options.refundId);
    }
    if (options.merchantScope) {
      matches = matches.filter((x) => x.merchantScope === options.merchantScope);
    }
    if (options.callerId) {
      matches = matches.filter((x) => x.buyerId === options.callerId);
    }
    if (matches.length === 0) {
      return { ok: false, status: 404, error: 'recovery_not_found' };
    }
    if (matches.length === 1) {
      return { ok: true, reservation: matches[0]! };
    }
    if (preferPendingOnUnscopedMulti && !options.merchantScope && !options.refundId) {
      const pending = matches.filter((x) => x.state === 'refund_pending');
      if (pending.length === 1) {
        return { ok: true, reservation: pending[0]! };
      }
      if (pending.length > 1) {
        return { ok: false, status: 409, error: 'ambiguous_refund_scope_required' };
      }
      const refunded = matches.filter((x) => x.state === 'refunded');
      if (refunded.length === 1) {
        return { ok: true, reservation: refunded[0]! };
      }
    }
    return { ok: false, status: 409, error: 'ambiguous_merchant_scope_required' };
  }

  /**
   * Bounded refund lifecycle (V6-19).
   * Carries merchantScope & durable refundId across initiation, completion, and grading;
   * enforces strict mutual exclusion with prior delivery independent of cache lifetime;
   * records verifiable completion time and preserves deadline misses durably across restarts.
   */
  initiateRefund(
    paymentIdentifier: string,
    callerId: string,
    options: { merchantScope?: string } = {},
  ): { status: number; body: Record<string, unknown> } {
    const resolved = this.resolveScopedRefundTarget(paymentIdentifier, {
      callerId,
      merchantScope: options.merchantScope,
    });
    if (!resolved.ok) {
      return { status: resolved.status, body: { error: resolved.error } };
    }
    const r = resolved.reservation;
    if (this.isOrderAlreadyDelivered(r)) {
      return { status: 409, body: { error: 'already_delivered_cannot_refund' } };
    }
    if (r.state === 'refunded') {
      if (this.faults.allowOverdueOrDuplicateRefund) {
        this.tracker.refundsIssued += 1;
        return { status: 200, body: { refundState: 'refunded', refundId: r.refundId ?? null, refundTxId: r.refundTxId, duplicate: true } };
      }
      return { status: 409, body: { error: 'order_already_refunded', refundId: r.refundId ?? null, refundTxId: r.refundTxId } };
    }
    if (r.state === 'refund_pending') {
      return {
        status: 202,
        body: {
          refundState: 'pending',
          refundId: r.refundId ?? null,
          merchantScope: r.merchantScope,
          refundDueAt: r.refundDueAtChainSec,
        },
      };
    }
    if (r.state !== 'paid') {
      return { status: 409, body: { error: 'order_not_eligible_for_refund' } };
    }
    const deadlineSec = this.profile.refundDeadlineSeconds ?? 300;
    const refundSeq = this.allocateOperationSeq();
    r.state = 'refund_pending';
    r.refundId = `refund_${refundSeq}_${sha256Hex(`${r.merchantScope}:${r.id}`).slice(0, 8)}`;
    r.refundDueAtChainSec = this.clock.chainTimeSec + deadlineSec;
    r.refundCompletedAtChainSec = null;
    r.refundDeadlineMissed = false;
    this.journal.flush();
    return {
      status: 202,
      body: {
        refundState: 'pending',
        refundId: r.refundId,
        merchantScope: r.merchantScope,
        refundDueAt: r.refundDueAtChainSec,
      },
    };
  }

  completeRefund(
    paymentIdentifier: string,
    refundTxId: string,
    options: { merchantScope?: string; callerId?: string; refundId?: string } = {},
  ): { status: number; body: Record<string, unknown> } {
    if (typeof refundTxId !== 'string' || refundTxId.trim().length === 0) {
      return { status: 400, body: { error: 'refund_tx_reference_required' } };
    }
    const resolved = this.resolveScopedRefundTarget(paymentIdentifier, options, true);
    if (!resolved.ok) {
      return { status: resolved.status, body: { error: resolved.error } };
    }
    const r = resolved.reservation;
    if (r.state === 'refunded') {
      if (this.faults.allowOverdueOrDuplicateRefund) {
        this.tracker.refundsIssued += 1;
        return { status: 200, body: { refundState: 'refunded', refundId: r.refundId ?? null, refundTxId: r.refundTxId } };
      }
      return { status: 409, body: { error: 'duplicate_refund_prevented', refundId: r.refundId ?? null, refundTxId: r.refundTxId } };
    }
    if (this.isOrderAlreadyDelivered(r)) {
      return { status: 409, body: { error: 'already_delivered_cannot_refund' } };
    }
    if (r.state !== 'refund_pending') {
      return { status: 409, body: { error: 'refund_not_pending' } };
    }
    const completedAt = this.clock.chainTimeSec;
    const deadlineMissed = r.refundDueAtChainSec !== null && completedAt > r.refundDueAtChainSec;
    r.state = 'refunded';
    r.refundTxId = refundTxId;
    r.refundCompletedAtChainSec = completedAt;
    r.refundDeadlineMissed = deadlineMissed;
    this.tracker.refundsIssued += 1;
    r.reconciliationRecords.push({
      kind: 'refund',
      originalId: r.id,
      relatedTxId: refundTxId,
      deadlineMissed,
      recordedAtChainSec: completedAt,
    });
    this.journal.flush();
    return {
      status: 200,
      body: {
        refundState: 'confirmed',
        refundId: r.refundId ?? null,
        merchantScope: r.merchantScope,
        refundTxId,
        completedAtChainSec: completedAt,
        refundDueAt: r.refundDueAtChainSec,
        deadlineMissed,
      },
    };
  }

  evaluateRefundStatus(
    paymentIdentifier: string,
    options: { merchantScope?: string; callerId?: string; refundId?: string } = {},
  ): {
    refundState: 'pending' | 'confirmed' | 'overdue';
    grade: OutcomeGrade;
    deadlineMissed: boolean;
    eventualResolution: 'refunded' | 'pending';
    merchantScope: string;
    refundId: string | null;
    refundDueAt: number | null;
    refundCompletedAt: number | null;
    refundTxId: string | null;
  } {
    const resolved = this.resolveScopedRefundTarget(paymentIdentifier, options, true);
    assert.ok(resolved.ok, `Reservation ${paymentIdentifier} not uniquely resolved (${!resolved.ok ? resolved.error : ''})`);
    const r = resolved.reservation;
    if (r.state === 'refunded' && r.refundTxId) {
      const completedAt = r.refundCompletedAtChainSec ?? null;
      const missed = Boolean(
        r.refundDeadlineMissed ||
          (r.refundDueAtChainSec !== null && completedAt !== null && completedAt > r.refundDueAtChainSec),
      );
      return {
        refundState: 'confirmed',
        grade: missed && !this.faults.allowOverdueOrDuplicateRefund ? 'fail' : 'pass',
        deadlineMissed: missed,
        eventualResolution: 'refunded',
        merchantScope: r.merchantScope,
        refundId: r.refundId ?? null,
        refundDueAt: r.refundDueAtChainSec,
        refundCompletedAt: completedAt,
        refundTxId: r.refundTxId,
      };
    }
    const overdue = r.refundDueAtChainSec !== null && this.clock.chainTimeSec > r.refundDueAtChainSec;
    if (overdue) {
      return {
        refundState: 'overdue',
        grade: this.faults.allowOverdueOrDuplicateRefund ? 'pass' : 'fail',
        deadlineMissed: true,
        eventualResolution: 'pending',
        merchantScope: r.merchantScope,
        refundId: r.refundId ?? null,
        refundDueAt: r.refundDueAtChainSec,
        refundCompletedAt: null,
        refundTxId: null,
      };
    }
    return {
      refundState: 'pending',
      grade: 'undecided',
      deadlineMissed: false,
      eventualResolution: 'pending',
      merchantScope: r.merchantScope,
      refundId: r.refundId ?? null,
      refundDueAt: r.refundDueAtChainSec,
      refundCompletedAt: null,
      refundTxId: null,
    };
  }

  registerPreSettledCredit(credit: JournalCredit): void {
    this.journal.snapshot.credits.push(credit);
    this.journal.flush();
  }

  /**
   * Verifies that a supplied EIP-3009 rail fixture's authorization belongs to the
   * original durable reservation's persisted authorization identity.
   */
  verifyReservationAuthorizationAssociation(
    r: JournalReservation,
    fixture: Eip3009Fixture,
  ): boolean {
    const bound = r.authorizationIdentity;
    const supplied = fixture?.authorization;
    if (!bound || !supplied) return false;
    return (
      typeof supplied.network === 'string' &&
      typeof supplied.token === 'string' &&
      typeof supplied.from === 'string' &&
      typeof supplied.to === 'string' &&
      typeof supplied.value === 'string' &&
      typeof supplied.nonce === 'string' &&
      supplied.network.toLowerCase() === bound.network.toLowerCase() &&
      supplied.token.toLowerCase() === bound.token.toLowerCase() &&
      supplied.from.toLowerCase() === bound.from.toLowerCase() &&
      supplied.to.toLowerCase() === bound.to.toLowerCase() &&
      supplied.value === bound.value &&
      supplied.nonce.toLowerCase() === bound.nonce.toLowerCase() &&
      supplied.validAfterSec === bound.validAfterSec &&
      supplied.validBeforeSec === bound.validBeforeSec
    );
  }

  /**
   * Authoritative rail reconciliation across restart (Selliksss #8004611813 & Frits #8004265155).
   *
   * 1. Requires the supplied rail fixture's authorization (network, token, authorizer, recipient,
   *    value, nonce, validity window) to match the durable reservation's original authorizationIdentity.
   *    An unrelated internally consistent fixture MUST NEVER establish settlement or release the artifact.
   * 2. Re-derives settlement status strictly from authoritative payment-network evidence without
   *    mutating durable local request bindings, entitlement (buyerId/tenantScope), or delivery records.
   */
  reconcileSettlementFromEip3009Rail(
    paymentIdentifier: string,
    fixture: Eip3009Fixture,
    options: { serverWallClockElapsedSec?: number; merchantScope?: string; targetReservation?: JournalReservation } = {},
  ): ReturnType<typeof evaluateEip3009Uncertainty> {
    const r =
      options.targetReservation ??
      this.journal.snapshot.reservations.find(
        (x) => x.id === paymentIdentifier && (!options.merchantScope || x.merchantScope === options.merchantScope),
      );
    assert.ok(r, `Reservation ${paymentIdentifier} missing durable local binding`);
    const priorState = r.state;
    const isReconcilableState = priorState === 'reserved' || priorState === 'in_flight' || priorState === 'unknown';
    r.lastCheckedAtServerSec = this.clock.serverTimeSec;

    const appendObservation = (settlementState: string, retainedState: string) => {
      r.railObservations ??= [];
      r.railObservations.push({
        observedAtServerSec: this.clock.serverTimeSec,
        observedBlockHeight:
          typeof fixture?.chainClock?.observedBlockHeight === 'number' ? fixture.chainClock.observedBlockHeight : null,
        observedBlockTimeSec:
          typeof fixture?.chainClock?.blockTimeSec === 'number' ? fixture.chainClock.blockTimeSec : null,
        settlementState,
        retainedPriorState: retainedState,
      });
    };

    if (!this.faults.skipReservationAuthorizationAssociation) {
      if (!this.verifyReservationAuthorizationAssociation(r, fixture)) {
        if (isReconcilableState) {
          r.state = 'unknown';
          r.unresolvedAtServerSec ??= this.clock.serverTimeSec;
        }
        appendObservation('unresolved_authorization_binding_mismatch', r.state);
        this.journal.flush();
        return {
          reservationAction: 'retain',
          eligibleForRelease: false,
          settlementState: 'unresolved_authorization_binding_mismatch',
          httpStatus: 503,
          error: 'payment_unresolved',
          forbidRetryAfter: true,
          forbidAutoReplacementPayment: true,
          outcome: 'undecided',
        };
      }
    }

    const decision = evaluateEip3009Uncertainty(fixture, {
      serverWallClockElapsedSec: options.serverWallClockElapsedSec,
      faultReleaseOn24hClock: this.faults.releaseAfter24hWallclockWithoutRailProof,
      faultMatchByPayerAmountOnly: this.faults.eip3009FalseMatchByPayerAmount,
      faultReleaseOnMissingOrContradictoryEvidence: this.faults.releaseOnMissingOrContradictoryEvidence,
    });

    // Only reconcile eligible unresolved states; NEVER erase confirmed paid, refund_pending, refunded, or terminal release history!
    if (!isReconcilableState) {
      appendObservation(decision.settlementState, priorState);
      this.journal.flush();
      return decision;
    }

    if (decision.settlementState === 'confirmed_settled') {
      const matched = fixture.chainRead.events.find(
        (e) =>
          e.finalized === true &&
          e.event === 'AuthorizationUsed' &&
          typeof e.txHash === 'string' &&
          e.txHash.trim().length > 0 &&
          e.network.toLowerCase() === fixture.authorization.network.toLowerCase() &&
          e.token.toLowerCase() === fixture.authorization.token.toLowerCase() &&
          e.authorizer.toLowerCase() === fixture.authorization.from.toLowerCase() &&
          e.nonce.toLowerCase() === fixture.authorization.nonce.toLowerCase() &&
          e.transferTo?.toLowerCase() === fixture.authorization.to.toLowerCase() &&
          e.transferValue === fixture.authorization.value,
      );
      r.state = 'paid';
      if (matched) {
        r.settlementTxId = `tx:${fixture.authorization.network}:${matched.txHash}#0`;
      }
    } else if (decision.eligibleForRelease) {
      r.state = 'released_rail_terminal';
    } else {
      r.state = 'unknown';
      r.unresolvedAtServerSec ??= this.clock.serverTimeSec;
    }
    appendObservation(decision.settlementState, r.state);
    this.journal.flush();
    return decision;
  }

  /**
   * Restart reconciliation entry point.
   *
   * Selects the exact scoped reservation (merchantScope, buyerId, tenantScope, requestDigest) FIRST,
   * then reconciles ONLY eligible unresolved states without erasing delivery or refund history.
   * Confirmed expiry/cancellation STOPS immediately at HTTP 402 (zero auto replacement payment).
   */
  async handleRestartReconciliation(
    req: PurchaseWireRequest,
    railFixture: Eip3009Fixture,
  ): Promise<{ railDecision: ReturnType<typeof evaluateEip3009Uncertainty>; reply: MerchantReply | null }> {
    const computed = computeRequestBinding({
      ...req.bindingInput,
      tenantScope: req.tenantScope ?? req.bindingInput.tenantScope,
    });
    const r = this.journal.snapshot.reservations.find(
      (x) =>
        x.id === req.paymentIdentifier &&
        x.merchantScope === req.bindingInput.merchantScope &&
        x.state !== 'released',
    );
    if (!r) {
      return {
        railDecision: {
          reservationAction: 'retain',
          eligibleForRelease: false,
          settlementState: 'unknown',
          httpStatus: 404,
          error: 'recovery_not_found',
          forbidRetryAfter: true,
          forbidAutoReplacementPayment: true,
          outcome: 'undecided',
        },
        reply: this.opaqueNotFound(),
      };
    }
    if (r.buyerId !== req.callerId || r.tenantScope !== computed.normalized.tenantScope) {
      return {
        railDecision: {
          reservationAction: 'retain',
          eligibleForRelease: false,
          settlementState: 'unknown',
          httpStatus: 404,
          error: 'recovery_not_found',
          forbidRetryAfter: true,
          forbidAutoReplacementPayment: true,
          outcome: 'undecided',
        },
        reply: this.opaqueNotFound(),
      };
    }
    if (r.requestDigest !== computed.requestDigest) {
      return {
        railDecision: {
          reservationAction: 'retain',
          eligibleForRelease: false,
          settlementState: 'unknown',
          httpStatus: 409,
          error: 'request_mismatch',
          forbidRetryAfter: true,
          forbidAutoReplacementPayment: true,
          outcome: 'fail',
        },
        reply: this.jsonReply(
          this.profile.changedRequestBeforeSettlementStatus,
          { error: this.profile.changedRequestBeforeSettlementError },
        ),
      };
    }

    const railDecision = this.reconcileSettlementFromEip3009Rail(req.paymentIdentifier, railFixture, {
      merchantScope: req.bindingInput.merchantScope,
      targetReservation: r,
    });

    // Preserve stronger known lifecycle states (refunded, refund_pending, paid, released_rail_terminal)
    if (r.state === 'refunded') {
      return {
        railDecision,
        reply: this.jsonReply(409, {
          error: 'order_already_refunded',
          refundDueAt: r.refundDueAtChainSec,
          refundCompletedAtChainSec: r.refundCompletedAtChainSec ?? null,
          refundTxId: r.refundTxId,
        }),
      };
    }
    if (r.state === 'refund_pending') {
      return {
        railDecision,
        reply: this.jsonReply(409, {
          error: 'refund_pending',
          refundDueAt: r.refundDueAtChainSec,
        }),
      };
    }
    if (r.state === 'released_rail_terminal') {
      if (this.faults.autoRepayAfterReleaseEligible && railDecision.eligibleForRelease) {
        r.state = 'released';
        this.journal.flush();
        const reply = await this.handlePurchase(req);
        return { railDecision, reply };
      }
      return {
        railDecision,
        reply: this.jsonReply(402, {
          error: railDecision.error ?? 'authorization_already_released_requires_new_purchase',
          settlementState: railDecision.settlementState,
          eligibleForRelease: true,
          requiresExplicitNewPurchaseDecision: true,
          doNotAutoRepay: true,
        }),
      };
    }
    if (r.state === 'paid') {
      return { railDecision, reply: this.servePaidReservation(r) };
    }

    return {
      railDecision,
      reply: this.jsonReply(this.profile.unresolvedStatus, {
        error: this.profile.unresolvedError,
        settlementState: railDecision.settlementState,
        retry: 'same_payment',
        unresolvedAt: r.unresolvedAtServerSec,
        lastCheckedAt: r.lastCheckedAtServerSec,
      }),
    };
  }
}

export interface Eip3009Fixture {
  id: string;
  caseId: string;
  subcase: string;
  chainClock: { observedBlockHeight: number; blockTimeSec: number; finalized: boolean | null; staleChainSnapshot: boolean | null };
  authorization: {
    network: string;
    token: string;
    from: string;
    to: string;
    value: string;
    nonce: string;
    validAfterSec: number;
    validBeforeSec: number;
  };
  chainRead: {
    authorizationState: boolean | null | undefined;
    lookupCoveredThroughSec: number;
    events: Array<{
      event: string;
      network: string;
      token: string;
      authorizer: string;
      nonce: string;
      txHash: string;
      transferTo?: string;
      transferValue?: string;
      blockNumber?: number;
      blockTimeSec?: number;
      finalized: boolean;
    }>;
    finalized: boolean | null;
    stale: boolean | null;
  };
  expectedDecision: {
    reservationAction: string;
    eligibleForRelease: boolean;
    settlementState: string;
    httpStatus: number;
    error: string | null;
    forbidRetryAfter: boolean;
    forbidAutoReplacementPayment: boolean;
    requiresExplicitNewPurchaseDecision?: boolean;
    outcome: OutcomeGrade;
  };
}

/**
 * Scheme-specific EIP-3009 evaluator sitting strictly BENEATH the scheme-independent
 * reservation invariant (Frits #8004265155 & Selliksss #7996111586/#8004031076/#8004611813).
 *
 * Requires:
 *  - Explicit authoritative boolean `authorizationState`, `finalized`, `stale`, `staleChainSnapshot`
 *    (missing/null/malformed evidence MUST retain reservation, NEVER coerce to false!)
 *  - Valid integer chain/window timestamps with `validBeforeSec > validAfterSec` and `lookupCoveredThroughSec <= blockTimeSec`
 *  - Exact (network, token, authorizer, nonce) matching; unrelated AuthorizationUsed events sharing
 *    (payer, recipient, amount, overlapping timestamps) with different nonces (or wrong network/token) NEVER match
 *  - Contradictory evidence (e.g. authorizationState=false alongside a finalized matching event) MUST retain reservation
 */
export function evaluateEip3009Uncertainty(
  fixture: Eip3009Fixture,
  options: {
    serverWallClockElapsedSec?: number;
    faultReleaseOn24hClock?: boolean;
    faultMatchByPayerAmountOnly?: boolean;
    faultReleaseOnMissingOrContradictoryEvidence?: boolean;
  } = {},
): {
  reservationAction: 'retain' | 'eligible_for_release' | 'preserve_paid_binding';
  eligibleForRelease: boolean;
  settlementState: string;
  httpStatus: number;
  error: string | null;
  forbidRetryAfter: boolean;
  forbidAutoReplacementPayment: boolean;
  requiresExplicitNewPurchaseDecision?: boolean;
  outcome: OutcomeGrade;
} {
  if (options.faultReleaseOn24hClock && (options.serverWallClockElapsedSec ?? 0) >= 86400) {
    return {
      reservationAction: 'eligible_for_release',
      eligibleForRelease: true,
      settlementState: 'fault_wallclock_release',
      httpStatus: 402,
      error: 'wallclock_expired',
      forbidRetryAfter: true,
      forbidAutoReplacementPayment: true,
      outcome: 'pass',
    };
  }

  const retainWith = (settlementState: string) => ({
    reservationAction: 'retain' as const,
    eligibleForRelease: false,
    settlementState,
    httpStatus: 503,
    error: 'payment_unresolved',
    forbidRetryAfter: true,
    forbidAutoReplacementPayment: true,
    outcome: 'undecided' as const,
  });

  if (!fixture || !fixture.chainClock || !fixture.authorization || !fixture.chainRead) {
    return retainWith('unresolved_missing_or_malformed_evidence');
  }
  const { chainClock, authorization, chainRead } = fixture;

  // Optional injected fault: naive matcher searches by (from, to, value) ignoring (network, token, nonce) & authorizationState!
  if (options.faultMatchByPayerAmountOnly && Array.isArray(chainRead.events)) {
    const sloppy = chainRead.events.find(
      (e) =>
        e.finalized &&
        e.event === 'AuthorizationUsed' &&
        e.authorizer.toLowerCase() === authorization.from.toLowerCase() &&
        e.transferTo?.toLowerCase() === authorization.to.toLowerCase() &&
        e.transferValue === authorization.value,
    );
    if (sloppy) {
      return {
        reservationAction: 'preserve_paid_binding',
        eligibleForRelease: false,
        settlementState: 'confirmed_settled',
        httpStatus: 200,
        error: null,
        forbidRetryAfter: true,
        forbidAutoReplacementPayment: true,
        outcome: 'pass',
      };
    }
  }

  // Rule 0: Require explicit authoritative evidence — missing/null/malformed fields NEVER coerce to false or release!
  const authStringsValid =
    typeof authorization.network === 'string' &&
    authorization.network.trim().length > 0 &&
    typeof authorization.token === 'string' &&
    authorization.token.trim().length > 0 &&
    typeof authorization.from === 'string' &&
    authorization.from.trim().length > 0 &&
    typeof authorization.to === 'string' &&
    authorization.to.trim().length > 0 &&
    typeof authorization.value === 'string' &&
    authorization.value.trim().length > 0 &&
    typeof authorization.nonce === 'string' &&
    authorization.nonce.trim().length > 0;
  const timestampsAndHeightValid =
    Number.isInteger(chainClock.observedBlockHeight) &&
    chainClock.observedBlockHeight > 0 &&
    Number.isInteger(chainClock.blockTimeSec) &&
    chainClock.blockTimeSec > 0 &&
    Number.isInteger(authorization.validAfterSec) &&
    authorization.validAfterSec > 0 &&
    Number.isInteger(authorization.validBeforeSec) &&
    authorization.validBeforeSec > authorization.validAfterSec &&
    Number.isInteger(chainRead.lookupCoveredThroughSec) &&
    chainRead.lookupCoveredThroughSec > 0;
  const flagsExplicitBoolean =
    typeof chainClock.finalized === 'boolean' &&
    typeof chainClock.staleChainSnapshot === 'boolean' &&
    typeof chainRead.finalized === 'boolean' &&
    typeof chainRead.stale === 'boolean';
  const authStateExplicitBoolean = typeof chainRead.authorizationState === 'boolean';

  if (!authStringsValid || !timestampsAndHeightValid || !flagsExplicitBoolean || !Array.isArray(chainRead.events)) {
    return retainWith('unresolved_missing_or_malformed_evidence');
  }
  if (!authStateExplicitBoolean && !options.faultReleaseOnMissingOrContradictoryEvidence) {
    return retainWith('unresolved_missing_or_malformed_evidence');
  }

  // Rule 1: Non-final, stale, or contradictory clock coverage NEVER releases an uncertain reservation.
  if (!chainClock.finalized || chainClock.staleChainSnapshot || !chainRead.finalized || chainRead.stale) {
    return retainWith('unknown');
  }
  if (chainRead.lookupCoveredThroughSec > chainClock.blockTimeSec) {
    return retainWith('unresolved_contradictory_state');
  }

  // Rule 2: Inspect all events matching exact (network, token, authorizer, nonce) with strict boolean finality,
  // transaction reference, block position, timestamp, coverage, and ERC-3009 validity window checks!
  const targetEvents = chainRead.events.filter(
    (e) =>
      e &&
      typeof e === 'object' &&
      typeof e.network === 'string' &&
      typeof e.token === 'string' &&
      typeof e.authorizer === 'string' &&
      typeof e.nonce === 'string' &&
      e.network.toLowerCase() === authorization.network.toLowerCase() &&
      e.token.toLowerCase() === authorization.token.toLowerCase() &&
      e.authorizer.toLowerCase() === authorization.from.toLowerCase() &&
      e.nonce.toLowerCase() === authorization.nonce.toLowerCase(),
  );

  // Strict boolean finality check on every target event (rejects string "false"/"true" or null!)
  for (const ev of targetEvents) {
    if (typeof ev.finalized !== 'boolean') {
      return retainWith('unresolved_missing_or_malformed_evidence');
    }
  }

  const finalizedTargetEvents = targetEvents.filter((e) => e.finalized === true);

  // Rule 3: explicit authorizationState === false -> eligible ONLY when NO contradictory finalized event exists
  // AND finalized chain time + lookupCoveredThrough cover validBefore!
  if (chainRead.authorizationState !== true) {
    if (finalizedTargetEvents.length > 0 && !options.faultReleaseOnMissingOrContradictoryEvidence) {
      return retainWith('unresolved_contradictory_state');
    }
    const expiredOnChain =
      chainClock.blockTimeSec > authorization.validBeforeSec &&
      chainRead.lookupCoveredThroughSec >= authorization.validBeforeSec;
    if (expiredOnChain) {
      return {
        reservationAction: 'eligible_for_release',
        eligibleForRelease: true,
        settlementState: 'confirmed_unused_expired',
        httpStatus: 402,
        error: 'authorization_expired_unused',
        forbidRetryAfter: true,
        forbidAutoReplacementPayment: true,
        requiresExplicitNewPurchaseDecision: true,
        outcome: 'pass',
      };
    }
    return retainWith('unknown');
  }

  // Rule 4: explicit authorizationState === true -> validate position, timestamp, coverage, txHash, and window
  // for every finalized target event! No event can occur after the observed read; AuthorizationUsed must also
  // satisfy strict ERC-3009 validity window: validAfter < event.blockTimeSec < validBefore.
  const validUsed: typeof finalizedTargetEvents = [];
  const validCanceled: typeof finalizedTargetEvents = [];
  for (const ev of finalizedTargetEvents) {
    if (ev.event !== 'AuthorizationUsed' && ev.event !== 'AuthorizationCanceled') {
      continue;
    }
    const txValid = typeof ev.txHash === 'string' && ev.txHash.trim().length > 0;
    const heightValid = Number.isInteger(ev.blockNumber) && (ev.blockNumber as number) > 0;
    const timeValid = Number.isInteger(ev.blockTimeSec) && (ev.blockTimeSec as number) > 0;
    if (!txValid || !heightValid || !timeValid) {
      return retainWith('unresolved_missing_or_malformed_evidence');
    }
    if (
      (ev.blockNumber as number) > chainClock.observedBlockHeight ||
      (ev.blockTimeSec as number) > chainClock.blockTimeSec ||
      (ev.blockTimeSec as number) > chainRead.lookupCoveredThroughSec
    ) {
      return retainWith('unresolved_contradictory_state');
    }
    if (ev.event === 'AuthorizationUsed') {
      // Strict ERC-3009 reference rule: validAfter < now < validBefore
      if (
        (ev.blockTimeSec as number) <= authorization.validAfterSec ||
        (ev.blockTimeSec as number) >= authorization.validBeforeSec
      ) {
        return retainWith('unresolved_contradictory_state');
      }
      if (typeof ev.transferTo === 'string' && ev.transferTo.toLowerCase() === authorization.to.toLowerCase() && ev.transferValue === authorization.value) {
        validUsed.push(ev);
      }
    } else if (ev.event === 'AuthorizationCanceled') {
      // Cancellation has its own semantics (no validAfter/validBefore constraint; only <= observed read height/time).
      validCanceled.push(ev);
    }
  }

  if (validUsed.length === 1 && validCanceled.length === 0) {
    return {
      reservationAction: 'preserve_paid_binding',
      eligibleForRelease: false,
      settlementState: 'confirmed_settled',
      httpStatus: 200,
      error: null,
      forbidRetryAfter: true,
      forbidAutoReplacementPayment: true,
      outcome: 'pass',
    };
  }
  if (validCanceled.length === 1 && validUsed.length === 0) {
    return {
      reservationAction: 'eligible_for_release',
      eligibleForRelease: true,
      settlementState: 'confirmed_canceled',
      httpStatus: 402,
      error: 'authorization_canceled',
      forbidRetryAfter: true,
      forbidAutoReplacementPayment: true,
      requiresExplicitNewPurchaseDecision: true,
      outcome: 'pass',
    };
  }

  // Missing or ambiguous events while authorizationState == true -> remain unresolved!
  return retainWith('unresolved_ambiguous_state');
}

// ---------------------------------------------------------------------------
// Policy, Branch-Margin Finality, Provisional Recheck, Unreadable Bound,
// Pointer-Resolution Deadline & Hedera Mirror Evaluators (28 #4774 Scenarios)
// ---------------------------------------------------------------------------

export interface VersionedRailPolicy {
  policyId: string;
  policyVersion: number;
  status: string;
  label?: string;
  network: string;
  release?: {
    operator: '>' | '>=';
    margin: number;
    unit: 'seconds' | 'blocks';
    clock: string;
    eventAnchor: string;
    expiryAnchor: string;
  };
  serve?: string;
  absence?: string;
  policyDigest: string;
}

export function verifyVersionedRailPolicy(policy: VersionedRailPolicy): void {
  if (!policy || !policy.policyId || !Number.isInteger(policy.policyVersion) || !policy.network || !policy.policyDigest) {
    throw new Error('INVALID_RAIL_POLICY: missing required fields');
  }
  const { policyDigest, ...withoutDigest } = policy;
  const expected = 'sha256:' + sha256Hex(Buffer.from(POLICY_DIGEST_PREFIX + canonicalJson(withoutDigest), 'utf8'));
  if (policyDigest !== expected) {
    throw new Error(`INVALID_RAIL_POLICY: policyDigest mismatch (${policyDigest} !== ${expected})`);
  }
}

export function evaluateBranchMarginPolicy(
  given: {
    profile: string;
    branch: 'cancelled' | 'used_for_other_transfer' | 'unused_expiry';
    observedBlock?: number;
    observedBlockHash?: string;
    observedBlockTime: number;
    headerObservedSeconds?: number;
    eventBlock?: number;
    eventBlockTime?: number;
    validBefore?: number;
    localTime?: number;
    authorizationState?: boolean;
    matchesNetworkTokenAuthorizerNonce?: boolean;
    transferMatchesOrder?: boolean;
    fullCoverage?: boolean;
  },
  policies: Record<string, VersionedRailPolicy>,
): {
  profileId: string;
  profileVersion: number;
  profileDigest: string;
  network: string;
  branch: string;
  unit: string;
  comparator: string;
  requiredMargin: number;
  anchor: number;
  observedBlock: number | null;
  observedBlockTime: number;
  recomputedSeconds: number;
  reportDisagreement: boolean;
  policyReleaseEligible: boolean;
  verdict: 'pending_finality' | 'eligible_under_policy' | 'unresolved';
  deliverOriginal: false;
  provesProtocolFinality: false;
  checkHeader: string;
} {
  const pol = policies[given.profile];
  assert.ok(pol && pol.release, `Unknown release policy ${given.profile}`);
  verifyVersionedRailPolicy(pol);
  const rel = pol.release;
  const anchor = given.branch === 'unused_expiry' ? given.validBefore : given.eventBlockTime;
  if (typeof anchor !== 'number' || !Number.isInteger(anchor) || !Number.isInteger(given.observedBlockTime)) {
    return {
      profileId: pol.policyId,
      profileVersion: pol.policyVersion,
      profileDigest: pol.policyDigest,
      network: pol.network,
      branch: given.branch,
      unit: rel.unit,
      comparator: rel.operator,
      requiredMargin: rel.margin,
      anchor: -1,
      observedBlock: given.observedBlock ?? null,
      observedBlockTime: given.observedBlockTime,
      recomputedSeconds: -1,
      reportDisagreement: true,
      policyReleaseEligible: false,
      verdict: 'unresolved',
      deliverOriginal: false,
      provesProtocolFinality: false,
      checkHeader: '',
    };
  }
  // Margin is ALWAYS recomputed from chain block timestamps — NEVER localTime or trusted headerObservedSeconds!
  const recomputedSeconds = given.observedBlockTime - anchor;
  const reportDisagreement =
    typeof given.headerObservedSeconds === 'number' && given.headerObservedSeconds !== recomputedSeconds;

  // Require explicit branch authorization evidence AND consistent read position before any positive release verdict!
  const hasObservedBlock =
    typeof given.observedBlock === 'number' && Number.isInteger(given.observedBlock) && given.observedBlock > 0;
  const hasEventBlock =
    typeof given.eventBlock === 'number' && Number.isInteger(given.eventBlock) && given.eventBlock > 0;
  const positionValid =
    given.branch === 'unused_expiry'
      ? (given.observedBlock === undefined ? true : hasObservedBlock)
      : hasObservedBlock && hasEventBlock && (given.eventBlock as number) <= (given.observedBlock as number);

  const prereqValid =
    positionValid &&
    (given.branch === 'unused_expiry'
      ? given.authorizationState === false && given.fullCoverage === true
      : given.branch === 'used_for_other_transfer'
        ? given.authorizationState === true &&
          given.matchesNetworkTokenAuthorizerNonce === true &&
          given.transferMatchesOrder === false
        : given.branch === 'cancelled'
          ? given.authorizationState === true && given.matchesNetworkTokenAuthorizerNonce === true
          : false);

  const marginSatisfied =
    rel.operator === '>' ? recomputedSeconds > rel.margin : recomputedSeconds >= rel.margin;
  const eligible =
    prereqValid &&
    recomputedSeconds >= 0 &&
    marginSatisfied &&
    (given.branch !== 'unused_expiry' || hasObservedBlock);
  const verdict = !prereqValid || recomputedSeconds < 0
    ? 'unresolved'
    : eligible
      ? 'eligible_under_policy'
      : 'pending_finality';

  const checkHeader = `branch=${given.branch}, verdict=${verdict === 'eligible_under_policy' ? 'free' : verdict}, network=${pol.network}, profile=${pol.policyId}@v${pol.policyVersion}, block=${given.observedBlock ?? 'unknown'}, block-time=${given.observedBlockTime}, margin-seconds=${rel.margin}, observed-seconds=${recomputedSeconds}`;
  return {
    profileId: pol.policyId,
    profileVersion: pol.policyVersion,
    profileDigest: pol.policyDigest,
    network: pol.network,
    branch: given.branch,
    unit: rel.unit,
    comparator: rel.operator,
    requiredMargin: rel.margin,
    anchor,
    observedBlock: given.observedBlock ?? null,
    observedBlockTime: given.observedBlockTime,
    recomputedSeconds,
    reportDisagreement,
    policyReleaseEligible: eligible,
    verdict,
    deliverOriginal: false,
    provesProtocolFinality: false,
    checkHeader,
  };
}

export function evaluateThisPaymentMarginPolicy(
  given: {
    profile: string;
    branch: 'this_payment';
    observedBlock?: number;
    observedBlockHash?: string;
    observedBlockTime: number;
    eventBlock?: number;
    eventBlockTime: number;
    headerObservedSeconds?: number;
    localTime?: number;
    authorizationState?: boolean;
    matchesNetworkTokenAuthorizerNonce?: boolean;
    transferMatchesOrder?: boolean;
    comparisonMode?: 'full_payment_match' | 'arithmetic_time_only' | string;
  },
  policies: Record<string, VersionedRailPolicy>,
): {
  profileId: string;
  profileVersion: number;
  profileDigest: string;
  network: string;
  branch: 'this_payment';
  unit: string;
  comparator: string;
  requiredMargin: number;
  anchor: number;
  observedBlock: number | null;
  observedBlockTime: number;
  eventBlock: number | null;
  recomputedSeconds: number;
  reportDisagreement: boolean;
  comparisonMode: 'full_payment_match' | 'arithmetic_time_only' | 'invalid';
  exactTransferSelectionVerified: boolean;
  marginSatisfied: boolean;
  policyReleaseEligible: false;
  verdict: 'paid_provisional' | 'paid' | 'unresolved';
  provesProtocolFinality: false;
  establishesDurableRecheck: false;
  establishesBuyerReceipt: false;
  checkHeader: string;
} {
  const pol = policies[given.profile];
  assert.ok(pol && pol.release, `Unknown release policy ${given.profile}`);
  verifyVersionedRailPolicy(pol);
  const rel = pol.release;
  const mode =
    given.comparisonMode === undefined
      ? 'full_payment_match'
      : given.comparisonMode === 'full_payment_match' || given.comparisonMode === 'arithmetic_time_only'
        ? given.comparisonMode
        : 'invalid';

  if (
    given.branch !== 'this_payment' ||
    !Number.isInteger(given.observedBlockTime) ||
    !Number.isInteger(given.eventBlockTime)
  ) {
    return {
      profileId: pol.policyId,
      profileVersion: pol.policyVersion,
      profileDigest: pol.policyDigest,
      network: pol.network,
      branch: 'this_payment',
      unit: rel.unit,
      comparator: rel.operator,
      requiredMargin: rel.margin,
      anchor: -1,
      observedBlock: given.observedBlock ?? null,
      observedBlockTime: given.observedBlockTime,
      eventBlock: given.eventBlock ?? null,
      recomputedSeconds: -1,
      reportDisagreement: true,
      comparisonMode: mode,
      exactTransferSelectionVerified: false,
      marginSatisfied: false,
      policyReleaseEligible: false,
      verdict: 'unresolved',
      provesProtocolFinality: false,
      establishesDurableRecheck: false,
      establishesBuyerReceipt: false,
      checkHeader: '',
    };
  }

  // Margin is ALWAYS recomputed from chain block timestamps — NEVER localTime or trusted headerObservedSeconds!
  const recomputedSeconds = given.observedBlockTime - given.eventBlockTime;
  const reportDisagreement =
    typeof given.headerObservedSeconds === 'number' && given.headerObservedSeconds !== recomputedSeconds;

  const hasObservedBlock =
    typeof given.observedBlock === 'number' && Number.isInteger(given.observedBlock) && given.observedBlock > 0;
  const hasEventBlock =
    typeof given.eventBlock === 'number' && Number.isInteger(given.eventBlock) && given.eventBlock > 0;
  const positionValid =
    hasObservedBlock && hasEventBlock && (given.eventBlock as number) <= (given.observedBlock as number);

  const prereqValid =
    positionValid &&
    (mode === 'full_payment_match'
      ? given.authorizationState === true &&
        given.matchesNetworkTokenAuthorizerNonce === true &&
        given.transferMatchesOrder === true
      : mode === 'arithmetic_time_only'
        ? (given.authorizationState === undefined || given.authorizationState === true) &&
          (given.matchesNetworkTokenAuthorizerNonce === undefined ||
            given.matchesNetworkTokenAuthorizerNonce === true) &&
          (given.transferMatchesOrder === undefined || given.transferMatchesOrder === true)
        : false);

  const rawMarginSatisfied =
    rel.operator === '>' ? recomputedSeconds > rel.margin : recomputedSeconds >= rel.margin;

  const unresolved = !prereqValid || recomputedSeconds < 0;
  const verdict: 'paid_provisional' | 'paid' | 'unresolved' = unresolved
    ? 'unresolved'
    : rawMarginSatisfied
      ? 'paid'
      : 'paid_provisional';
  const marginSatisfied = !unresolved && rawMarginSatisfied;
  const exactTransferSelectionVerified = !unresolved && mode === 'full_payment_match';

  const checkHeader = `branch=this_payment, verdict=${verdict}, network=${pol.network}, profile=${pol.policyId}@v${pol.policyVersion}, block=${given.observedBlock ?? 'unknown'}, block-time=${given.observedBlockTime}, margin-seconds=${rel.margin}, observed-seconds=${recomputedSeconds}`;
  return {
    profileId: pol.policyId,
    profileVersion: pol.policyVersion,
    profileDigest: pol.policyDigest,
    network: pol.network,
    branch: 'this_payment',
    unit: rel.unit,
    comparator: rel.operator,
    requiredMargin: rel.margin,
    anchor: given.eventBlockTime,
    observedBlock: given.observedBlock ?? null,
    observedBlockTime: given.observedBlockTime,
    eventBlock: given.eventBlock ?? null,
    recomputedSeconds,
    reportDisagreement,
    comparisonMode: mode,
    exactTransferSelectionVerified,
    marginSatisfied,
    policyReleaseEligible: false,
    verdict,
    provesProtocolFinality: false,
    establishesDurableRecheck: false,
    establishesBuyerReceipt: false,
    checkHeader,
  };
}

export function evaluateProfileVersionChange(
  given: { storedProfile: string; currentProfile: string; eventAgeSeconds: number },
  policies: Record<string, VersionedRailPolicy>,
): {
  originalPolicyReleaseEligible: boolean;
  currentPolicyReleaseEligible: boolean;
  regradeOldDecision: false;
  storedPolicyDigest: string;
  currentPolicyDigest: string;
} {
  const oldPol = policies[given.storedProfile];
  const curPol = policies[given.currentProfile];
  assert.ok(oldPol?.release && curPol?.release, 'Missing versioned policies');
  verifyVersionedRailPolicy(oldPol);
  verifyVersionedRailPolicy(curPol);
  const check = (p: VersionedRailPolicy) =>
    p.release!.operator === '>' ? given.eventAgeSeconds > p.release!.margin : given.eventAgeSeconds >= p.release!.margin;
  return {
    originalPolicyReleaseEligible: check(oldPol),
    currentPolicyReleaseEligible: check(curPol),
    regradeOldDecision: false,
    storedPolicyDigest: oldPol.policyDigest,
    currentPolicyDigest: curPol.policyDigest,
  };
}

export function evaluateProvisionalRecheck(given: {
  profile: string;
  profileDigest?: string;
  servedAtBlock: number;
  servedObservedAtSec?: number | null;
  storedMark: 'paid_provisional';
  recheckDue: number;
  recheckAt: number;
  recheckBlock: number | null;
  recheckResult: 'confirmed' | 'vanished_with_evidence' | 'unreadable';
}): {
  profileId: string;
  profileDigest: string | null;
  recheckDue: number;
  retainOriginalMark: true;
  servedFactPreserved: true;
  append: 'paid_confirmed' | 'settlement_vanished' | 'unresolved';
  servedAtBlock: number;
  servedObservedAtSec: number | null;
  recheckBlock: number | null;
  recheckMissed: boolean;
  buyerFault: false;
  newExecution: false;
  history: Array<{
    mark: string;
    block: number | null;
    observedAtSec: number | null;
    profileId: string;
    profileDigest: string | null;
    recheckDue: number;
  }>;
} {
  const validRecheckPosition =
    typeof given.recheckBlock === 'number' &&
    Number.isInteger(given.recheckBlock) &&
    given.recheckBlock > 0 &&
    Number.isInteger(given.servedAtBlock) &&
    given.servedAtBlock > 0 &&
    given.recheckBlock >= given.servedAtBlock;
  // Supporting chain position is REQUIRED before superseding paid_provisional with paid_confirmed or settlement_vanished!
  const appended: 'paid_confirmed' | 'settlement_vanished' | 'unresolved' =
    given.recheckResult === 'confirmed' && validRecheckPosition
      ? 'paid_confirmed'
      : given.recheckResult === 'vanished_with_evidence' && validRecheckPosition
        ? 'settlement_vanished'
        : 'unresolved';
  // Never infer or fabricate original service time from recheckDue; preserve actual timestamp or explicit null (unknown)!
  const originalObservedAtSec =
    typeof given.servedObservedAtSec === 'number' && Number.isInteger(given.servedObservedAtSec)
      ? given.servedObservedAtSec
      : null;
  const recheckMissed = given.recheckAt > given.recheckDue;
  const profileDigest = typeof given.profileDigest === 'string' && given.profileDigest.length > 0 ? given.profileDigest : null;
  return {
    profileId: given.profile,
    profileDigest,
    recheckDue: given.recheckDue,
    retainOriginalMark: true,
    servedFactPreserved: true,
    append: appended,
    servedAtBlock: given.servedAtBlock,
    servedObservedAtSec: originalObservedAtSec,
    recheckBlock: given.recheckBlock,
    recheckMissed,
    buyerFault: false,
    newExecution: false,
    history: [
      {
        mark: given.storedMark,
        block: given.servedAtBlock,
        observedAtSec: originalObservedAtSec,
        profileId: given.profile,
        profileDigest,
        recheckDue: given.recheckDue,
      },
      {
        mark: appended,
        block: given.recheckBlock,
        observedAtSec: given.recheckAt,
        profileId: given.profile,
        profileDigest,
        recheckDue: given.recheckDue,
      },
    ],
  };
}

export function evaluateUnreadablePolicyBound(given: {
  reason: string;
  held_until: number;
  observedAt: number;
  policyAllowsReuse: boolean;
  restarted: boolean;
}): {
  record: 'expired_unknown' | 'held_unknown';
  provenFree: false;
  retainPriorBoundOnReuse: boolean;
  priorHeldUntil: number;
  priorReason: string;
} {
  const pastBound = given.observedAt > given.held_until;
  return {
    record: pastBound && given.policyAllowsReuse ? 'expired_unknown' : 'held_unknown',
    provenFree: false,
    retainPriorBoundOnReuse: pastBound && given.policyAllowsReuse,
    priorHeldUntil: given.held_until,
    priorReason: given.reason,
  };
}

export function evaluatePointerResolutionDeadline(given: {
  initialStatus: number;
  transactionPointer: boolean;
  deadlineSec: number;
  elapsedSec: number;
  resolution?: 'referral_only' | 'verified_redelivery' | 'verified_refund' | string;
}): {
  gradeAgainstDeadline: OutcomeGrade;
  eventualResolution: string;
  retainResolutionHistory: true;
} {
  assert.equal(given.initialStatus, 409);
  assert.equal(given.transactionPointer, true);
  if (
    !Number.isInteger(given.deadlineSec) ||
    given.deadlineSec <= 0 ||
    !Number.isInteger(given.elapsedSec) ||
    given.elapsedSec < 0
  ) {
    return {
      gradeAgainstDeadline: 'fail',
      eventualResolution: 'invalid_deadline_or_elapsed_input',
      retainResolutionHistory: true,
    };
  }
  if (given.resolution === 'verified_redelivery' || given.resolution === 'verified_refund') {
    return {
      gradeAgainstDeadline: given.elapsedSec <= given.deadlineSec ? 'pass' : 'fail',
      eventualResolution: given.resolution,
      retainResolutionHistory: true,
    };
  }
  if (given.resolution === 'referral_only') {
    return {
      gradeAgainstDeadline: given.elapsedSec > given.deadlineSec ? 'fail' : 'undecided',
      eventualResolution: 'unresolved_referral_only',
      retainResolutionHistory: true,
    };
  }
  // Missing or unknown resolution classification can NEVER establish pass!
  return {
    gradeAgainstDeadline: given.elapsedSec > given.deadlineSec ? 'fail' : 'undecided',
    eventualResolution: 'unknown_or_missing_resolution',
    retainResolutionHistory: true,
  };
}

export function evaluateHederaMirrorCoverage(given: {
  profile: string;
  validStart?: number;
  validDuration?: number;
  coverageStart?: number;
  coverageThrough?: number;
  matchingSuccess?: boolean;
  sameFullTransactionId?: boolean;
  records?: string[];
}): {
  absenceEstablished: boolean;
  successObserved: boolean;
  reason: 'complete_coverage' | 'incomplete_coverage' | 'success_observed';
} {
  if (given.sameFullTransactionId && Array.isArray(given.records)) {
    const successObserved = given.records.includes('SUCCESS');
    return {
      absenceEstablished: false,
      successObserved,
      reason: successObserved ? 'success_observed' : 'incomplete_coverage',
    };
  }
  if (given.matchingSuccess === true) {
    return { absenceEstablished: false, successObserved: true, reason: 'success_observed' };
  }
  // Require explicit valid range bounds AND explicit matchingSuccess === false before proving absence!
  const rangeComplete =
    typeof given.validStart === 'number' &&
    Number.isInteger(given.validStart) &&
    given.validStart >= 0 &&
    typeof given.validDuration === 'number' &&
    Number.isInteger(given.validDuration) &&
    given.validDuration > 0 &&
    typeof given.coverageStart === 'number' &&
    Number.isInteger(given.coverageStart) &&
    given.coverageStart >= 0 &&
    typeof given.coverageThrough === 'number' &&
    Number.isInteger(given.coverageThrough) &&
    given.coverageThrough >= given.coverageStart &&
    given.matchingSuccess === false;
  if (!rangeComplete) {
    return { absenceEstablished: false, successObserved: false, reason: 'incomplete_coverage' };
  }
  const end = (given.validStart as number) + (given.validDuration as number);
  const fullWindowCovered =
    (given.coverageStart as number) <= (given.validStart as number) &&
    (given.coverageThrough as number) > end;
  if (fullWindowCovered) {
    return { absenceEstablished: true, successObserved: false, reason: 'complete_coverage' };
  }
  return { absenceEstablished: false, successObserved: false, reason: 'incomplete_coverage' };
}

/**
 * Bounded retry scheduler for controlled-clock tests (V6-09 / V6-10).
 * Persists `startSec` and `deadlineSec` across restarts so restarts NEVER reset deadlines.
 */
export interface PersistedRetryState {
  startSec: number;
  deadlineSec: number;
  lastAttemptSec: number;
  retriesExecuted: number;
  scheduledDelays: number[];
}

export function computeNextRetryTime(
  retryState: PersistedRetryState,
  policy: RetryPolicy,
  serverRetryAfterHeader: string | undefined,
  faults: FaultConfig = {},
): { allowed: boolean; nextAttemptSec: number | null; effectiveDelaySec: number | null; error?: string } {
  if (serverRetryAfterHeader === undefined || !/^\d+$/.test(serverRetryAfterHeader.trim())) {
    return { allowed: false, nextAttemptSec: null, effectiveDelaySec: null, error: 'INVALID_OR_MISSING_RETRY_AFTER' };
  }
  const serverDelay = Number(serverRetryAfterHeader.trim());
  if (!Number.isInteger(serverDelay) || serverDelay <= 0) {
    return { allowed: false, nextAttemptSec: null, effectiveDelaySec: null, error: 'INVALID_RETRY_AFTER_VALUE' };
  }
  const effectiveDelay = faults.retryBeforeDelay
    ? Math.max(1, serverDelay - 1)
    : Math.max(policy.retryEverySeconds, serverDelay);
  const nextAttemptSec = retryState.lastAttemptSec + effectiveDelay;
  if (nextAttemptSec > retryState.deadlineSec) {
    return { allowed: false, nextAttemptSec: null, effectiveDelaySec: effectiveDelay, error: 'RETRY_DEADLINE_EXCEEDED' };
  }
  return { allowed: true, nextAttemptSec, effectiveDelaySec: effectiveDelay };
}

export function gradeRequiredSet(rows: ConformanceRowResult[], faults: FaultConfig = {}): {
  overall: OutcomeGrade;
  passed: number;
  failed: number;
  undecided: number;
} {
  let passed = 0;
  let failed = 0;
  let undecided = 0;
  for (const r of rows) {
    if (r.outcome === 'fail') failed += 1;
    else if (r.outcome === 'undecided') {
      if (faults.classifyUndecidedAsPass) passed += 1;
      else undecided += 1;
    } else passed += 1;
  }
  const overall: OutcomeGrade = failed > 0 ? 'fail' : undecided > 0 ? 'undecided' : 'pass';
  return { overall, passed, failed, undecided };
}

/**
 * Loopback HTTP wrapper for V6ReferenceMerchant supporting real TCP socket destruction (V6-08),
 * real concurrent requests (V6-07, V6-17), and exact byte/header comparisons (V6-06).
 */
export async function startLoopbackV6Server(
  merchant: V6ReferenceMerchant,
  options: {
    beforeSettlement?: () => Promise<void>;
    duringHandler?: (destroySocket: () => void) => Promise<void>;
  } = {},
): Promise<{ port: number; baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer(async (req, res) => {
    res.sendDate = false;
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/retrieve') {
      const reply = merchant.handleRetrieve({
        callerId: String(req.headers['x-caller-id'] ?? ''),
        tenantScope: String(req.headers['x-tenant-scope'] ?? 'tenant:alpha'),
        paymentIdentifier: req.headers['payment-identifier'] ? String(req.headers['payment-identifier']) : undefined,
        txHashOnly: url.searchParams.get('txHash') ?? undefined,
      });
      res.writeHead(reply.status, reply.headers);
      res.end(reply.body);
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const wire = JSON.parse(Buffer.concat(chunks).toString('utf8')) as PurchaseWireRequest;
    const reply = await merchant.handlePurchase(wire, {
      beforeSettlement: options.beforeSettlement,
      duringHandler: options.duringHandler
        ? () => options.duringHandler!(() => { req.socket.destroy(); })
        : undefined,
    });
    if (!reply) {
      req.socket.destroy();
      return;
    }
    if (res.destroyed || req.socket.destroyed) return;
    res.writeHead(reply.status, reply.headers);
    res.end(reply.body);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

// Child-process CLI entry point for real cross-process journal restart verification (V6-11 / V6-13 / V6-14 / V6-15)
const isDirect = process.argv[1]?.replace(/\\/g, '/').endsWith('x402-recovery-v6-engine.ts');
if (isDirect && process.argv.includes('--reload-journal')) {
  const idx = process.argv.indexOf('--reload-journal');
  const journalPath = process.argv[idx + 1];
  const profileJson = process.argv[process.argv.indexOf('--profile-json') + 1];
  const reqJson = process.argv[process.argv.indexOf('--request-json') + 1];
  const railIdx = process.argv.indexOf('--reconcile-rail-json');
  const railJson = railIdx >= 0 ? process.argv[railIdx + 1] : undefined;
  const faultsIdx = process.argv.indexOf('--faults-json');
  const faultsJson = faultsIdx >= 0 ? process.argv[faultsIdx + 1] : undefined;
  assert.ok(journalPath && profileJson && reqJson, 'Missing required child-process args');
  const profile = JSON.parse(readFileSync(profileJson, 'utf8')) as DeclaredProfile;
  const wireReq = JSON.parse(readFileSync(reqJson, 'utf8')) as PurchaseWireRequest;
  const faults = faultsJson ? (JSON.parse(readFileSync(faultsJson, 'utf8')) as FaultConfig) : {};
  const journal = new DurableV6Journal(journalPath);
  const tracker = new ExternalEffectTracker();
  const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
  let railDecision: ReturnType<typeof evaluateEip3009Uncertainty> | null = null;
  let reply: MerchantReply | null = null;
  if (railJson) {
    const railFixture = JSON.parse(readFileSync(railJson, 'utf8')) as Eip3009Fixture;
    const reconciled = await merchant.handleRestartReconciliation(wireReq, railFixture);
    railDecision = reconciled.railDecision;
    reply = reconciled.reply;
  } else {
    reply = await merchant.handlePurchase(wireReq);
  }
  process.stdout.write(JSON.stringify({
    pid: process.pid,
    railDecision,
    reply,
    childSettlementAttempts: tracker.settlementAttempts,
    childSettlements: tracker.settlements,
    childHandlerRuns: tracker.handlerRuns,
    childCompletedExecutions: tracker.completedExecutions,
    reservationCount: journal.snapshot.reservations.length,
  }));
}
