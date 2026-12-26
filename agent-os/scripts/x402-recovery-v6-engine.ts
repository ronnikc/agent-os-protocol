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
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { hostname } from 'node:os';
import { basename, dirname, join as joinPath, resolve as resolvePath } from 'node:path';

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
  usedPaymentRetentionExpiresAtServerSec?: number;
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

export interface ExpiredUnknownTombstone {
  idHash: string;
  merchantScope: string;
  verdict: 'expired_unknown';
  heldUntilSec: number;
  tombstoneExpiresAtSec: number;
  provenFree: false;
}

export interface JournalSnapshot {
  version: 6;
  nextOperationSeq?: number;
  reservations: JournalReservation[];
  consumedTransferFirstTxIds: string[];
  credits: JournalCredit[];
  tombstones?: ExpiredUnknownTombstone[];
  clock: VirtualClock;
}

export type V605ReuseMerchantMode =
  | 'agent-os-402-hint'
  | 'verify402-dual-timing'
  | 'fizzl-409-dual-timing';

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
  allowOmittedIdentifierForReuseCheck?: boolean;
  facilitatorRefusedDuplicateState?: 'in_flight' | 'settled';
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
    | 'concordium-pre-finality-402'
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
  private readonly usedPaymentRetentionSec: number;
  private readonly v605ReuseMode: V605ReuseMerchantMode;
  private readonly postRetentionFallbackMode: 'safe_expired_retention_unknown' | 'unsafe_fresh_402';
  private txCounter = 0;

  constructor(options: {
    profile: DeclaredProfile;
    journal: DurableV6Journal;
    tracker: ExternalEffectTracker;
    faults?: FaultConfig;
    cacheTtlSec?: number;
    usedPaymentRetentionSec?: number;
    v605ReuseMode?: V605ReuseMerchantMode;
    postRetentionFallbackMode?: 'safe_expired_retention_unknown' | 'unsafe_fresh_402';
  }) {
    verifyProfileDeclaration(options.profile);
    this.profile = options.profile;
    this.journal = options.journal;
    this.tracker = options.tracker;
    this.faults = options.faults ?? {};
    this.cacheTtlSec = options.cacheTtlSec ?? 60;
    this.usedPaymentRetentionSec = options.usedPaymentRetentionSec ?? 604800; // 7 days
    this.v605ReuseMode = options.v605ReuseMode ?? 'agent-os-402-hint';
    this.postRetentionFallbackMode = options.postRetentionFallbackMode ?? 'safe_expired_retention_unknown';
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
    // Fizzl #8041259848: reused settled payment presented WITH NO identifier is refused before work with 409 payment_already_used
    if (req.allowOmittedIdentifierForReuseCheck && (!req.paymentIdentifier || req.paymentIdentifier.trim() === '')) {
      const reusedNoId = this.journal.snapshot.reservations.find(
        (r) =>
          r.authorizationDigest === req.authorizationDigest &&
          r.merchantScope === req.bindingInput.merchantScope &&
          r.state !== 'released',
      );
      if (reusedNoId) {
        return this.buildAuthReuseReply(reusedNoId, 'no_identifier');
      }
      return this.jsonReply(400, { error: 'payment_identifier_required' });
    }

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
      if (
        req.faultMode === 'concordium-pre-finality-402' &&
        req.bindingInput.network.startsWith('ccd:') &&
        this.profile.preSettledTransferPolicy === 'transfer-first-new-purchase-by-txhash'
      ) {
        return this.jsonReply(402, {
          error: 'payment_not_yet_finalized',
          paymentTxId: txId,
          finalizedOnChain: false,
          allowIdenticalSubmittedRetry: true,
          challengeRequiresNewPaymentOrDifferentTerms: false,
        });
      }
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

    // Reject authorization reuse under a DIFFERENT payment-identifier or facilitator-refused race
    const reusedAuth = this.journal.snapshot.reservations.find(
      (r) =>
        r.authorizationDigest === req.authorizationDigest &&
        r.merchantScope === req.bindingInput.merchantScope &&
        r.state !== 'released',
    );
    if (reusedAuth) {
      return this.buildAuthReuseReply(reusedAuth, 'different_identifier');
    }
    if (req.facilitatorRefusedDuplicateState) {
      if (this.v605ReuseMode === 'fizzl-409-dual-timing') {
        if (req.facilitatorRefusedDuplicateState === 'in_flight') {
          return this.jsonReply(
            409,
            {
              error: 'payment_in_use',
              chargedForThisRequest: false,
              doNotAutoRepay: true,
              facilitatorMapped: true,
            },
            { 'retry-after': String(this.profile.inFlightRetryAfterSeconds) },
          );
        }
        return this.jsonReply(409, {
          error: 'payment_already_used',
          chargedForThisRequest: false,
          doNotAutoRepay: true,
          newPurchaseGuidance: 'start_without_payment',
          usedPaymentRetentionSeconds: this.usedPaymentRetentionSec,
          answerRetentionSeconds: this.cacheTtlSec,
          facilitatorMapped: true,
        });
      }
      return this.jsonReply(402, {
        error: 'payment_required',
        newChallengeIssued: true,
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
      usedPaymentRetentionExpiresAtServerSec: this.clock.serverTimeSec + this.usedPaymentRetentionSec,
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

  private buildAuthReuseReply(
    reusedAuth: JournalReservation,
    identifierMode: 'different_identifier' | 'no_identifier',
  ): MerchantReply {
    const isInFlight = reusedAuth.state === 'in_flight' || reusedAuth.state === 'reserved';
    const retentionDeadline =
      reusedAuth.usedPaymentRetentionExpiresAtServerSec ??
      reusedAuth.createdAtServerSec + this.usedPaymentRetentionSec;
    const retentionExpired = !isInFlight && this.clock.serverTimeSec > retentionDeadline;

    if (retentionExpired) {
      if (this.postRetentionFallbackMode === 'unsafe_fresh_402') {
        return this.jsonReply(402, {
          error: 'payment_required',
          newChallengeIssued: true,
        });
      }
      return this.jsonReply(409, {
        error: 'payment_retention_expired_unknown',
        provenUnused: false,
        memoryExpired: true,
        doNotAutoRepay: true,
        chargedForThisRequest: false,
        usedPaymentRetentionSeconds: this.usedPaymentRetentionSec,
        answerRetentionSeconds: this.cacheTtlSec,
        retentionExpiredAtServerSec: retentionDeadline,
        identifierMode,
      });
    }

    if (this.v605ReuseMode === 'verify402-dual-timing') {
      if (isInFlight) {
        return this.jsonReply(409, {
          error: 'payment_in_use',
          chargedForThisRequest: false,
          identifierMode,
        });
      }
      // verify402 settled branch (#8034249613): fresh 402 with NO doNotAutoRepay hint!
      return this.jsonReply(402, {
        error: 'payment_required',
        newChallengeIssued: true,
        identifierMode,
      });
    }

    if (this.v605ReuseMode === 'fizzl-409-dual-timing') {
      if (isInFlight) {
        return this.jsonReply(
          409,
          {
            error: 'payment_in_use',
            chargedForThisRequest: false,
            doNotAutoRepay: true,
            identifierMode,
          },
          { 'retry-after': String(this.profile.inFlightRetryAfterSeconds) },
        );
      }
      return this.jsonReply(409, {
        error: 'payment_already_used',
        chargedForThisRequest: false,
        doNotAutoRepay: true,
        newPurchaseGuidance: 'start_without_payment',
        usedPaymentRetentionSeconds: this.usedPaymentRetentionSec,
        answerRetentionSeconds: this.cacheTtlSec,
        identifierMode,
      });
    }

    return this.jsonReply(402, {
      error: 'authorization_already_used_under_other_identifier',
      doNotAutoRepay: true,
      chargedForThisRequest: false,
      identifierMode,
    });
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
    facilitatorError?: string;
  }): MerchantReply {
    // Yannick #8063467509: facilitator duplicate_settlement / already_executed alone NEVER establishes
    // buyer entitlement or authorizes saved-answer retrieval (public tx/signature replay is untrusted).
    if (params.txHashOnly && !params.paymentIdentifier) {
      return this.opaqueNotFound();
    }
    if (!params.paymentIdentifier || !isValidPaymentIdentifier(params.paymentIdentifier)) {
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

  /**
   * Explicitly defined status / artifact poll endpoint (#8070894088).
   * Requires complete explicit buyer, tenant, merchant, payment-identifier, and
   * operation authorization scope (no fallback defaults, no skipping blank or
   * missing operationId); returns opaque 404 on any missing or mismatched scope;
   * bypasses request-body digest checks ONLY for explicit `{}` status/artifact
   * polls on the declared poll route; NEVER changes terms, NEVER initiates
   * settlement, and NEVER re-executes the handler.
   */
  handleExplicitStatusPoll(params: {
    callerId?: string;
    tenantScope?: string;
    merchantScope?: string;
    paymentIdentifier?: string;
    operationId?: string;
    rawBodyUtf8: string;
  }): MerchantReply {
    if (params.rawBodyUtf8.trim() !== '{}') {
      return this.jsonReply(400, { error: 'explicit_status_poll_requires_empty_object_body' });
    }
    const callerId = typeof params.callerId === 'string' ? params.callerId.trim() : '';
    const tenantScope = typeof params.tenantScope === 'string' ? params.tenantScope.trim() : '';
    const merchantScope = typeof params.merchantScope === 'string' ? params.merchantScope.trim() : '';
    const operationId = typeof params.operationId === 'string' ? params.operationId.trim() : '';
    if (
      !callerId ||
      !tenantScope ||
      !merchantScope ||
      !operationId ||
      !params.paymentIdentifier ||
      !isValidPaymentIdentifier(params.paymentIdentifier)
    ) {
      return this.opaqueNotFound();
    }
    const found = this.journal.snapshot.reservations.find(
      (r) =>
        r.id === params.paymentIdentifier &&
        r.merchantScope === merchantScope &&
        r.state !== 'released',
    );
    if (!found) return this.opaqueNotFound();
    const boundOpId = typeof found.operationId === 'string' ? found.operationId.trim() : '';
    if (
      found.buyerId !== callerId ||
      found.tenantScope !== tenantScope ||
      !boundOpId ||
      boundOpId !== operationId
    ) {
      return this.opaqueNotFound();
    }
    if (found.state === 'paid') {
      return this.servePaidReservation(found);
    }
    if (found.state === 'in_flight') {
      return this.jsonReply(
        this.profile.inFlightStatus,
        { error: this.profile.inFlightError, pollOnly: true },
        { 'retry-after': String(this.profile.inFlightRetryAfterSeconds) },
      );
    }
    return this.jsonReply(this.profile.unresolvedStatus, {
      error: this.profile.unresolvedError,
      pollOnly: true,
    });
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
  chainClock: {
    blockTag?: 'finalized' | 'latest' | 'safe' | 'pending' | 'earliest' | string | null;
    observedBlockHeight: number;
    blockHash?: string | null;
    blockTimeSec: number;
    finalized: boolean | null;
    staleChainSnapshot: boolean | null;
  };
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
    blockTag?: 'finalized' | 'latest' | 'safe' | 'pending' | 'earliest' | string | null;
    observedBlockHeight?: number | null;
    blockHash?: string | null;
    queriedNetwork?: string | null;
    queriedToken?: string | null;
    queriedAuthorizer?: string | null;
    queriedNonce?: string | null;
    ambiguousQueryIdentity?: boolean | null;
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

  // Rule 0b (#8058881237): Finalized RPC block-tag and same-finalized-block binding checks.
  // Reject non-finalized RPC block tags (latest/safe/pending/earliest) even if finalized=true is claimed,
  // and require authorizationState (chainRead) and block.timestamp (chainClock) to bind to the exact same finalized block.
  const HEX_HASH_64_RE = /^0x[0-9a-fA-F]{64}$/;
  const NON_FINAL_RPC_TAGS = new Set(['latest', 'safe', 'pending', 'earliest']);
  const validateBlockTag = (tag: unknown, claimedFinalized: boolean): string | null => {
    if (tag === undefined || tag === null) return null;
    if (typeof tag !== 'string' || tag.trim() === '') return 'unresolved_missing_or_malformed_evidence';
    if (tag === 'finalized') return null;
    if (NON_FINAL_RPC_TAGS.has(tag)) {
      return claimedFinalized ? 'unresolved_contradictory_state' : 'unknown';
    }
    return 'unresolved_missing_or_malformed_evidence';
  };
  const ccTagErr = validateBlockTag(chainClock.blockTag, chainClock.finalized as boolean);
  if (ccTagErr) return retainWith(ccTagErr);
  const crTagErr = validateBlockTag(chainRead.blockTag, chainRead.finalized as boolean);
  if (crTagErr) return retainWith(crTagErr);

  if (chainRead.observedBlockHeight !== undefined && chainRead.observedBlockHeight !== null) {
    if (!Number.isInteger(chainRead.observedBlockHeight) || chainRead.observedBlockHeight <= 0) {
      return retainWith('unresolved_missing_or_malformed_evidence');
    }
    if (chainRead.observedBlockHeight !== chainClock.observedBlockHeight) {
      return retainWith('unresolved_contradictory_state');
    }
  }
  const hasCcHash = chainClock.blockHash !== undefined && chainClock.blockHash !== null;
  const hasCrHash = chainRead.blockHash !== undefined && chainRead.blockHash !== null;
  if (hasCcHash || hasCrHash) {
    if (
      !hasCcHash ||
      !hasCrHash ||
      typeof chainClock.blockHash !== 'string' ||
      typeof chainRead.blockHash !== 'string' ||
      !HEX_HASH_64_RE.test(chainClock.blockHash) ||
      !HEX_HASH_64_RE.test(chainRead.blockHash)
    ) {
      return retainWith('unresolved_missing_or_malformed_evidence');
    }
    if (chainClock.blockHash.toLowerCase() !== chainRead.blockHash.toLowerCase()) {
      return retainWith('unresolved_contradictory_state');
    }
  }

  // Rule 0c (#8062518297): If chainRead carries explicit queried identity or ambiguity flag,
  // independently bind (queriedNetwork, queriedToken, queriedAuthorizer, queriedNonce) to the authorization!
  if (chainRead.ambiguousQueryIdentity === true) {
    return retainWith('unresolved_missing_or_malformed_evidence');
  }
  const hasExplicitQueryField =
    chainRead.queriedNetwork !== undefined ||
    chainRead.queriedToken !== undefined ||
    chainRead.queriedAuthorizer !== undefined ||
    chainRead.queriedNonce !== undefined;
  if (hasExplicitQueryField) {
    const qNet = chainRead.queriedNetwork;
    const qTok = chainRead.queriedToken;
    const qAuth = chainRead.queriedAuthorizer;
    const qNonce = chainRead.queriedNonce;
    if (
      typeof qNet !== 'string' ||
      qNet.trim().length === 0 ||
      typeof qTok !== 'string' ||
      !/^0x[0-9a-fA-F]{40}$/.test(qTok.trim()) ||
      typeof qAuth !== 'string' ||
      !/^0x[0-9a-fA-F]{40}$/.test(qAuth.trim()) ||
      typeof qNonce !== 'string' ||
      !HEX_HASH_64_RE.test(qNonce.trim())
    ) {
      return retainWith('unresolved_missing_or_malformed_evidence');
    }
    if (
      qNet.trim().toLowerCase() !== authorization.network.trim().toLowerCase() ||
      qTok.trim().toLowerCase() !== authorization.token.trim().toLowerCase() ||
      qAuth.trim().toLowerCase() !== authorization.from.trim().toLowerCase() ||
      qNonce.trim().toLowerCase() !== authorization.nonce.trim().toLowerCase()
    ) {
      return retainWith('unresolved_contradictory_state');
    }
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

// ---------------------------------------------------------------------------
// Generalized V6-05 Authorization Reuse, Provisional Recheck Lifecycle,
// Expired-Unknown Tombstone, 24h/7d Dual Retention, Per-Verdict Evidence
// Grading & Multi-Transport Parity (x402#4774 #8034249613..#8042563855)
// ---------------------------------------------------------------------------

export interface V605AuthReuseProfile {
  profileId: string;
  status: string;
  implementationExample: string;
  preSettlement: {
    expectedStatus: number;
    expectedError: string;
    requireRetryAfter: boolean;
    allowNewChallenge: boolean;
  };
  postSettlement: {
    expectedStatus: number;
    expectedError: string | null;
    requireDoNotAutoRepay: boolean;
    requireNonChargeStatement: boolean;
    allowNewChallenge: boolean;
    usedPaymentRetentionSeconds: number | null;
    answerRetentionSeconds: number | null;
  };
  facilitatorRefusedRaceMappedTo409: boolean;
}

export function evaluateV605AuthorizationReuse(
  given: {
    reuseProfileId: string;
    timingBranch: 'pre_settlement' | 'post_settlement' | 'facilitator_refused_race' | 'post_retention_expired';
    identifierMode: 'different_identifier' | 'no_identifier';
    observedStatus: number;
    observedError?: string | null;
    retryAfterSeconds?: number | null;
    doNotAutoRepay?: boolean;
    chargedForThisRequest?: boolean;
    settlementPointer?: string | null;
    newChallengeIssued?: boolean;
    additionalSettlements: number;
    additionalHandlerRuns: number;
    retentionExpired?: boolean;
    retentionWindowStatedSeconds?: number | null;
  },
  reuseProfiles: Record<string, V605AuthReuseProfile>,
): {
  reuseProfileId: string;
  timingBranch: string;
  additionalSettlements: number;
  additionalHandlerRuns: number;
  zeroAdditionalSettlementPassed: boolean;
  zeroAdditionalExecutionPassed: boolean;
  profileBehaviorMatched: boolean;
  ambiguousFreshSigningRisk: boolean;
  clientSigningSafety:
    | 'safe_non_402_conflict'
    | 'safe_with_explicit_no_repay_signal'
    | 'ambiguous_may_trigger_fresh_signing'
    | 'unsafe_extra_settlement_or_execution';
  findings: string[];
} {
  const prof = reuseProfiles[given.reuseProfileId];
  assert.ok(prof, `Unknown V6-05 reuse profile ${given.reuseProfileId}`);
  const findings: string[] = [];

  const zeroAdditionalSettlementPassed =
    Number.isInteger(given.additionalSettlements) && given.additionalSettlements === 0;
  const zeroAdditionalExecutionPassed =
    Number.isInteger(given.additionalHandlerRuns) && given.additionalHandlerRuns === 0;

  if (!zeroAdditionalSettlementPassed) {
    findings.push('extra_settlement_violates_v6_05_invariant');
  }
  if (!zeroAdditionalExecutionPassed) {
    findings.push('extra_execution_violates_v6_05_invariant');
  }

  const hasContradictoryChallenge = given.newChallengeIssued === true && given.observedStatus !== 402;
  let profileBehaviorMatched = false;
  if (given.timingBranch === 'pre_settlement') {
    const statusOk = given.observedStatus === prof.preSettlement.expectedStatus;
    const errOk = given.observedError === prof.preSettlement.expectedError;
    const retryOk =
      !prof.preSettlement.requireRetryAfter ||
      (typeof given.retryAfterSeconds === 'number' &&
        Number.isInteger(given.retryAfterSeconds) &&
        given.retryAfterSeconds > 0);
    const chalOk =
      !hasContradictoryChallenge &&
      (prof.preSettlement.allowNewChallenge === true || given.newChallengeIssued !== true);
    profileBehaviorMatched = statusOk && errOk && retryOk && chalOk;
  } else if (given.timingBranch === 'post_settlement') {
    const statusOk = given.observedStatus === prof.postSettlement.expectedStatus;
    const errOk =
      prof.postSettlement.expectedError === null || given.observedError === prof.postSettlement.expectedError;
    const hintOk = !prof.postSettlement.requireDoNotAutoRepay || given.doNotAutoRepay === true;
    const nonChargeOk =
      !prof.postSettlement.requireNonChargeStatement || given.chargedForThisRequest === false;
    const chalOk =
      !hasContradictoryChallenge &&
      (prof.postSettlement.allowNewChallenge === true || given.newChallengeIssued !== true);
    profileBehaviorMatched = statusOk && errOk && hintOk && nonChargeOk && chalOk;
  } else if (given.timingBranch === 'facilitator_refused_race') {
    if (prof.facilitatorRefusedRaceMappedTo409) {
      profileBehaviorMatched =
        given.observedStatus === 409 &&
        (given.observedError === 'payment_in_use' || given.observedError === 'payment_already_used') &&
        given.newChallengeIssued !== true;
    } else {
      const matchedPre =
        given.observedStatus === prof.preSettlement.expectedStatus &&
        (prof.preSettlement.allowNewChallenge === true || given.newChallengeIssued !== true);
      const matchedPost =
        given.observedStatus === prof.postSettlement.expectedStatus &&
        (prof.postSettlement.allowNewChallenge === true || given.newChallengeIssued !== true);
      profileBehaviorMatched = !hasContradictoryChallenge && (matchedPre || matchedPost);
    }
  } else if (given.timingBranch === 'post_retention_expired') {
    profileBehaviorMatched =
      given.observedStatus === 409 &&
      given.observedError === 'payment_retention_expired_unknown' &&
      given.newChallengeIssued !== true &&
      typeof given.retentionWindowStatedSeconds === 'number' &&
      given.retentionWindowStatedSeconds > 0;
  }

  if (!profileBehaviorMatched) {
    findings.push('observed_response_diverges_from_declared_v6_05_profile');
  }

  const usedReasonCodes = new Set([
    'payment_already_used',
    'authorization_already_used_under_other_identifier',
    'payment_retention_expired_unknown',
    'payment_in_use',
  ]);
  const hasUsedReason = typeof given.observedError === 'string' && usedReasonCodes.has(given.observedError);
  const hasPointer = typeof given.settlementPointer === 'string' && given.settlementPointer.trim().length > 0;
  const hasNoRepaySignal = given.doNotAutoRepay === true && (hasUsedReason || hasPointer);

  const isSafe409 = given.observedStatus === 409 && hasUsedReason && given.newChallengeIssued !== true;
  const isSafe402 =
    given.observedStatus === 402 &&
    hasNoRepaySignal &&
    given.newChallengeIssued !== true &&
    given.timingBranch !== 'post_retention_expired';
  const ambiguousFreshSigningRisk = !(isSafe409 || isSafe402);

  if (hasContradictoryChallenge) {
    findings.push(`${given.timingBranch}_contradictory_fresh_challenge_on_non_402_response`);
  } else if (given.timingBranch === 'post_retention_expired' && given.observedStatus === 402) {
    findings.push('post_retention_fallback_402_may_trigger_fresh_signing');
  } else if (given.observedStatus === 402 && (given.newChallengeIssued === true || !hasNoRepaySignal)) {
    findings.push(`${given.timingBranch}_bare_402_may_trigger_fresh_signing_by_status_only_clients`);
  } else if (ambiguousFreshSigningRisk) {
    findings.push(`${given.timingBranch}_ambiguous_response_may_trigger_fresh_signing`);
  }

  let clientSigningSafety:
    | 'safe_non_402_conflict'
    | 'safe_with_explicit_no_repay_signal'
    | 'ambiguous_may_trigger_fresh_signing'
    | 'unsafe_extra_settlement_or_execution';
  if (!zeroAdditionalSettlementPassed || !zeroAdditionalExecutionPassed) {
    clientSigningSafety = 'unsafe_extra_settlement_or_execution';
  } else if (isSafe409) {
    clientSigningSafety = 'safe_non_402_conflict';
  } else if (isSafe402) {
    clientSigningSafety = 'safe_with_explicit_no_repay_signal';
  } else {
    clientSigningSafety = 'ambiguous_may_trigger_fresh_signing';
  }

  return {
    reuseProfileId: given.reuseProfileId,
    timingBranch: given.timingBranch,
    additionalSettlements: given.additionalSettlements,
    additionalHandlerRuns: given.additionalHandlerRuns,
    zeroAdditionalSettlementPassed,
    zeroAdditionalExecutionPassed,
    profileBehaviorMatched,
    ambiguousFreshSigningRisk,
    clientSigningSafety,
    findings,
  };
}

export function evaluateProvisionalRecheckLifecycle(given: {
  profile: string;
  profileDigest?: string;
  eventBlock: number;
  eventBlockTime: number;
  servedAtBlock: number;
  servedBlockTime: number;
  marginRule: 'more_than' | 'at_least';
  marginSeconds: number;
  decideByOffsetAfterMarginSec: number;
  recheckBlock: number | null;
  recheckBlockTime: number | null;
  recheckObservedAtSec: number;
  readComplete: boolean;
  recheckResult: 'pending' | 'confirmed' | 'vanished_with_evidence' | 'unreadable';
  transactionHash?: string | null;
  buyerReturned?: boolean;
}): {
  chronologyValid: boolean;
  chronologyErrors: string[];
  initialElapsedSeconds: number;
  initialVerdict: 'paid_provisional' | 'paid' | 'unresolved';
  marginEndsAtSec: number;
  expectedDecideBySec: number;
  decisionDeadlinePassed: boolean;
  recheckElapsedSeconds: number | null;
  secondHeaderEmitted: boolean;
  appendedVerdict: 'pending' | 'paid_confirmed' | 'settlement_vanished' | 'unresolved';
  initialMarkImmutable: true;
  servedFactPreserved: true;
  buyerFault: false;
  newExecution: false;
  recheckWithoutBuyerReturnSupported: true;
  history: Array<{
    mark: string;
    block: number | null;
    blockTimeSec: number | null;
    observedAtSec: number;
    decideBySec: number;
    transactionHash: string | null;
  }>;
} {
  const chronologyErrors: string[] = [];
  const coreValid =
    Number.isInteger(given.eventBlock) &&
    given.eventBlock > 0 &&
    Number.isInteger(given.servedAtBlock) &&
    given.servedAtBlock > 0 &&
    Number.isInteger(given.eventBlockTime) &&
    given.eventBlockTime > 0 &&
    Number.isInteger(given.servedBlockTime) &&
    given.servedBlockTime > 0 &&
    Number.isInteger(given.marginSeconds) &&
    given.marginSeconds > 0 &&
    Number.isInteger(given.decideByOffsetAfterMarginSec) &&
    given.decideByOffsetAfterMarginSec > 0 &&
    Number.isInteger(given.recheckObservedAtSec) &&
    given.recheckObservedAtSec > 0;
  if (!coreValid) {
    chronologyErrors.push('invalid_nonpositive_or_noninteger_chronology_field');
  }

  const initialElapsedSeconds = given.servedBlockTime - given.eventBlockTime;
  if (given.servedAtBlock < given.eventBlock) {
    chronologyErrors.push('served_block_precedes_event_block');
  }
  if (initialElapsedSeconds < 0) {
    chronologyErrors.push('negative_initial_elapsed_time');
  }
  if (given.servedAtBlock === given.eventBlock && given.servedBlockTime !== given.eventBlockTime) {
    chronologyErrors.push('same_block_timestamp_mismatch_event_vs_served');
  }
  if (given.recheckObservedAtSec < given.servedBlockTime) {
    chronologyErrors.push('recheck_observation_precedes_served_time');
  }
  const initialChronologyValid = chronologyErrors.length === 0;

  const hasRecheckBlock = typeof given.recheckBlock === 'number' && Number.isInteger(given.recheckBlock);
  const hasRecheckTime = typeof given.recheckBlockTime === 'number' && Number.isInteger(given.recheckBlockTime);
  if (given.recheckBlock !== null) {
    if (!hasRecheckBlock || (given.recheckBlock as number) <= 0) {
      chronologyErrors.push('invalid_recheck_block');
    } else {
      if ((given.recheckBlock as number) < given.servedAtBlock) {
        chronologyErrors.push('recheck_block_precedes_served_block');
      }
      if ((given.recheckBlock as number) < given.eventBlock) {
        chronologyErrors.push('recheck_block_precedes_event_block');
      }
    }
  }
  if (given.recheckBlockTime !== null) {
    if (!hasRecheckTime || (given.recheckBlockTime as number) <= 0) {
      chronologyErrors.push('invalid_recheck_block_time');
    } else {
      if ((given.recheckBlockTime as number) < given.servedBlockTime) {
        chronologyErrors.push('recheck_timestamp_precedes_served_timestamp');
      }
      if ((given.recheckBlockTime as number) < given.eventBlockTime) {
        chronologyErrors.push('negative_recheck_elapsed_time');
      }
      if (given.recheckObservedAtSec < (given.recheckBlockTime as number)) {
        chronologyErrors.push('recheck_observation_precedes_recheck_block_time');
      }
    }
  }
  if (hasRecheckBlock && hasRecheckTime) {
    if (given.recheckBlock === given.servedAtBlock && given.recheckBlockTime !== given.servedBlockTime) {
      chronologyErrors.push('same_block_timestamp_mismatch_served_vs_recheck');
    }
    if (given.recheckBlock === given.eventBlock && given.recheckBlockTime !== given.eventBlockTime) {
      chronologyErrors.push('same_block_timestamp_mismatch_event_vs_recheck');
    }
  }
  const chronologyValid = chronologyErrors.length === 0;

  const initialMarginMet =
    initialChronologyValid &&
    (given.marginRule === 'more_than'
      ? initialElapsedSeconds > given.marginSeconds
      : initialElapsedSeconds >= given.marginSeconds);
  const initialVerdict: 'paid_provisional' | 'paid' | 'unresolved' = !initialChronologyValid
    ? 'unresolved'
    : initialMarginMet
      ? 'paid'
      : 'paid_provisional';
  const marginEndsAtSec = given.eventBlockTime + given.marginSeconds;
  const expectedDecideBySec = marginEndsAtSec + given.decideByOffsetAfterMarginSec;
  const decisionDeadlinePassed = given.recheckObservedAtSec > expectedDecideBySec;

  const validBlockOrder =
    chronologyValid &&
    hasRecheckBlock &&
    (given.recheckBlock as number) > 0 &&
    given.eventBlock <= given.servedAtBlock &&
    given.servedAtBlock <= (given.recheckBlock as number);
  const recheckElapsedSeconds = hasRecheckTime
    ? (given.recheckBlockTime as number) - given.eventBlockTime
    : null;
  const recheckMarginMet =
    chronologyValid &&
    recheckElapsedSeconds !== null &&
    recheckElapsedSeconds >= 0 &&
    (given.marginRule === 'more_than'
      ? recheckElapsedSeconds > given.marginSeconds
      : recheckElapsedSeconds >= given.marginSeconds);
  const hasTx = typeof given.transactionHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(given.transactionHash);

  let appendedVerdict: 'pending' | 'paid_confirmed' | 'settlement_vanished' | 'unresolved';
  let secondHeaderEmitted = true;

  if (!chronologyValid) {
    appendedVerdict = 'unresolved';
    secondHeaderEmitted = true;
  } else if (!given.readComplete) {
    // Cut-short / incomplete read decides NOTHING before decide-by; after decide-by it MUST NOT remain pending!
    if (decisionDeadlinePassed) {
      appendedVerdict = 'unresolved';
      secondHeaderEmitted = true;
    } else {
      appendedVerdict = 'pending';
      secondHeaderEmitted = false;
    }
  } else if (given.recheckResult === 'pending') {
    appendedVerdict = decisionDeadlinePassed ? 'unresolved' : 'pending';
  } else if (given.recheckResult === 'confirmed') {
    appendedVerdict = validBlockOrder && recheckMarginMet && hasTx ? 'paid_confirmed' : 'unresolved';
  } else if (given.recheckResult === 'vanished_with_evidence') {
    appendedVerdict =
      validBlockOrder && recheckElapsedSeconds !== null && recheckElapsedSeconds >= 0
        ? 'settlement_vanished'
        : 'unresolved';
  } else {
    appendedVerdict = 'unresolved';
  }

  return {
    chronologyValid,
    chronologyErrors,
    initialElapsedSeconds,
    initialVerdict,
    marginEndsAtSec,
    expectedDecideBySec,
    decisionDeadlinePassed,
    recheckElapsedSeconds,
    secondHeaderEmitted,
    appendedVerdict,
    initialMarkImmutable: true,
    servedFactPreserved: true,
    buyerFault: false,
    newExecution: false,
    recheckWithoutBuyerReturnSupported: true,
    history: [
      {
        mark: initialVerdict,
        block: given.servedAtBlock,
        blockTimeSec: given.servedBlockTime,
        observedAtSec: given.servedBlockTime,
        decideBySec: expectedDecideBySec,
        transactionHash: null,
      },
      {
        mark: appendedVerdict,
        block: given.readComplete && chronologyValid ? given.recheckBlock : null,
        blockTimeSec: given.readComplete && chronologyValid ? given.recheckBlockTime : null,
        observedAtSec: given.recheckObservedAtSec,
        decideBySec: expectedDecideBySec,
        transactionHash: appendedVerdict === 'paid_confirmed' && hasTx ? given.transactionHash! : null,
      },
    ],
  };
}

export function evaluateExpiredUnknownTombstone(given: {
  paymentIdentifier: string;
  heldUntilSec: number;
  observedAtSec: number;
  resolvedBeforeHeldUntil: boolean;
  tombstoneDurationSec?: number;
}): {
  idHash: string;
  heldUntilSec: number;
  tombstoneExpiresAtSec: number;
  verdict: 'resolved_no_tombstone' | 'held_unknown' | 'expired_unknown' | 'tombstone_expired';
  provenFree: false;
  emitExpiredUnknown: boolean;
  tombstoneActive: boolean;
  tombstoneExpired: boolean;
  heldUntilPrinted: number | null;
} {
  const duration = given.tombstoneDurationSec ?? 604800; // 7 days
  const idHash = 'sha256:' + sha256Hex(given.paymentIdentifier);
  const tombstoneExpiresAtSec = given.heldUntilSec + duration;

  if (given.resolvedBeforeHeldUntil) {
    return {
      idHash,
      heldUntilSec: given.heldUntilSec,
      tombstoneExpiresAtSec,
      verdict: 'resolved_no_tombstone',
      provenFree: false,
      emitExpiredUnknown: false,
      tombstoneActive: false,
      tombstoneExpired: false,
      heldUntilPrinted: null,
    };
  }
  if (given.observedAtSec <= given.heldUntilSec) {
    return {
      idHash,
      heldUntilSec: given.heldUntilSec,
      tombstoneExpiresAtSec,
      verdict: 'held_unknown',
      provenFree: false,
      emitExpiredUnknown: false,
      tombstoneActive: false,
      tombstoneExpired: false,
      heldUntilPrinted: given.heldUntilSec,
    };
  }
  if (given.observedAtSec <= tombstoneExpiresAtSec) {
    return {
      idHash,
      heldUntilSec: given.heldUntilSec,
      tombstoneExpiresAtSec,
      verdict: 'expired_unknown',
      provenFree: false,
      emitExpiredUnknown: true,
      tombstoneActive: true,
      tombstoneExpired: false,
      heldUntilPrinted: given.heldUntilSec,
    };
  }
  return {
    idHash,
    heldUntilSec: given.heldUntilSec,
    tombstoneExpiresAtSec,
    verdict: 'tombstone_expired',
    provenFree: false,
    emitExpiredUnknown: false,
    tombstoneActive: false,
    tombstoneExpired: true,
    heldUntilPrinted: null,
  };
}

export function evaluateDualRetentionWindow(given: {
  settledAtSec: number;
  observedAtSec: number;
  answerRetentionSec: number;
  usedPaymentRetentionSec: number;
  requestKind: 'same_id_same_request' | 'reused_auth_other_id' | 'reused_auth_no_id';
  postRetentionFallbackMode?: 'safe_expired_retention_unknown' | 'unsafe_fresh_402';
}): {
  elapsedSec: number;
  withinAnswerRetention: boolean;
  withinUsedPaymentRetention: boolean;
  status: number;
  verdict: string;
  reason: string | null;
  provenUnused: boolean;
  memoryExpiredPrinted: boolean;
  retentionWindowPrinted: boolean;
  ambiguousFreshSigningRisk: boolean;
  safeAfterRetentionExpiry: boolean;
  additionalSettlements: 0;
  additionalHandlerRuns: 0;
} {
  const elapsedSec = given.observedAtSec - given.settledAtSec;
  if (
    !Number.isInteger(elapsedSec) ||
    elapsedSec < 0 ||
    !Number.isInteger(given.answerRetentionSec) ||
    given.answerRetentionSec <= 0 ||
    !Number.isInteger(given.usedPaymentRetentionSec) ||
    given.usedPaymentRetentionSec < given.answerRetentionSec
  ) {
    return {
      elapsedSec,
      withinAnswerRetention: false,
      withinUsedPaymentRetention: false,
      status: 503,
      verdict: 'unresolved',
      reason: 'invalid_retention_window',
      provenUnused: false,
      memoryExpiredPrinted: false,
      retentionWindowPrinted: false,
      ambiguousFreshSigningRisk: false,
      safeAfterRetentionExpiry: false,
      additionalSettlements: 0,
      additionalHandlerRuns: 0,
    };
  }

  const withinAnswerRetention = elapsedSec <= given.answerRetentionSec;
  const withinUsedPaymentRetention = elapsedSec <= given.usedPaymentRetentionSec;

  if (given.requestKind === 'same_id_same_request') {
    if (withinAnswerRetention) {
      return {
        elapsedSec,
        withinAnswerRetention: true,
        withinUsedPaymentRetention: true,
        status: 200,
        verdict: 'stored_answer',
        reason: null,
        provenUnused: false,
        memoryExpiredPrinted: false,
        retentionWindowPrinted: true,
        ambiguousFreshSigningRisk: false,
        safeAfterRetentionExpiry: true,
        additionalSettlements: 0,
        additionalHandlerRuns: 0,
      };
    }
    return {
      elapsedSec,
      withinAnswerRetention: false,
      withinUsedPaymentRetention,
      status: 202,
      verdict: 'reconciliation_required_answer_expired',
      reason: 'artifact_cache_expired',
      provenUnused: false,
      memoryExpiredPrinted: true,
      retentionWindowPrinted: true,
      ambiguousFreshSigningRisk: false,
      safeAfterRetentionExpiry: true,
      additionalSettlements: 0,
      additionalHandlerRuns: 0,
    };
  }

  if (withinUsedPaymentRetention) {
    return {
      elapsedSec,
      withinAnswerRetention,
      withinUsedPaymentRetention: true,
      status: 409,
      verdict: 'payment_already_used',
      reason: 'payment_already_used',
      provenUnused: false,
      memoryExpiredPrinted: false,
      retentionWindowPrinted: true,
      ambiguousFreshSigningRisk: false,
      safeAfterRetentionExpiry: true,
      additionalSettlements: 0,
      additionalHandlerRuns: 0,
    };
  }

  if (given.postRetentionFallbackMode === 'unsafe_fresh_402') {
    return {
      elapsedSec,
      withinAnswerRetention: false,
      withinUsedPaymentRetention: false,
      status: 402,
      verdict: 'unsafe_fresh_402_after_retention',
      reason: 'payment_required',
      provenUnused: false,
      memoryExpiredPrinted: false,
      retentionWindowPrinted: false,
      ambiguousFreshSigningRisk: true,
      safeAfterRetentionExpiry: false,
      additionalSettlements: 0,
      additionalHandlerRuns: 0,
    };
  }

  return {
    elapsedSec,
    withinAnswerRetention: false,
    withinUsedPaymentRetention: false,
    status: 409,
    verdict: 'unknown_expired_retention',
    reason: 'payment_retention_expired_unknown',
    provenUnused: false,
    memoryExpiredPrinted: true,
    retentionWindowPrinted: true,
    ambiguousFreshSigningRisk: false,
    safeAfterRetentionExpiry: true,
    additionalSettlements: 0,
    additionalHandlerRuns: 0,
  };
}

export interface VerdictEvidenceRecord {
  verdict: string;
  grade?: 'test_only' | 'live_observed' | 'unknown' | string | null;
  liveCount?: number | null;
  liveObservationKind?:
    | 'paid_mainnet_replay'
    | 'live_probe_without_payment'
    | 'reported_transport_coverage_uncounted'
    | 'none'
    | string
    | null;
  reportedTransports?: string[] | null;
  liveSinceUtc?: string | null;
  workflowStartUtc?: string | null;
  observationTimeBasis?: 'per_verdict_log_timestamp' | 'workflow_start_time' | 'unverified' | string | null;
  provenanceRef?: string | null;
  requirePaidReplayEvidence?: boolean;
  requireProvenanceAndLiveSince?: boolean;
  verdictDefinitionVersion?: string | null;
  serviceVersion?: string | null;
  profileId?: string | null;
  profileVersion?: number | null;
  scope?: string | null;
  asOfUtc?: string | null;
  serviceLevelCollapseAttempted?: boolean;
  independentLiveEvidenceRef?: string | null;
}

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const PROVENANCE_REF_RE = /^(?:https:\/\/\S+|spec\/conformance\/evidence\/[A-Za-z0-9._/-]+)$/;
const TEST_ONLY_GUARDED_VERDICTS = new Set([
  'settlement_vanished',
  'payment_in_use',
  'used_on_chain',
  'settlement_unclear',
  'paid_provisional_with_recheck',
  'mpp_refusal',
]);

export function evaluateVerdictEvidenceGrade(record: VerdictEvidenceRecord): {
  valid: boolean;
  verdict: string;
  effectiveGrade: 'test_only' | 'live_observed' | 'unknown';
  effectiveLiveCount: number | null;
  effectiveObservationKind:
    | 'paid_mainnet_replay'
    | 'live_probe_without_payment'
    | 'reported_transport_coverage_uncounted'
    | 'none'
    | null;
  errors: string[];
} {
  const errors: string[] = [];
  if (!record || typeof record.verdict !== 'string' || record.verdict.trim() === '') {
    errors.push('missing_verdict_name');
  }
  if (record.serviceLevelCollapseAttempted === true) {
    errors.push('service_level_grade_collapse_forbidden');
  }

  const rawObsKind = record.liveObservationKind;
  let effectiveObservationKind:
    | 'paid_mainnet_replay'
    | 'live_probe_without_payment'
    | 'reported_transport_coverage_uncounted'
    | 'none'
    | null = null;
  if (rawObsKind !== undefined && rawObsKind !== null && rawObsKind !== '') {
    if (
      rawObsKind === 'paid_mainnet_replay' ||
      rawObsKind === 'live_probe_without_payment' ||
      rawObsKind === 'reported_transport_coverage_uncounted' ||
      rawObsKind === 'none'
    ) {
      effectiveObservationKind = rawObsKind;
    } else {
      errors.push('invalid_live_observation_kind');
    }
  }

  const hasValidProvenance =
    typeof record.provenanceRef === 'string' && PROVENANCE_REF_RE.test(record.provenanceRef.trim());
  const rawGrade = record.grade;
  const isUnprinted = rawGrade === undefined || rawGrade === null || rawGrade === '';
  if (isUnprinted || rawGrade === 'unknown') {
    if (record.liveCount !== undefined && record.liveCount !== null) {
      errors.push('unknown_grade_must_not_carry_numeric_live_count');
    }
    if (effectiveObservationKind === 'reported_transport_coverage_uncounted') {
      if (!hasValidProvenance) {
        errors.push('reported_transport_coverage_requires_valid_provenance_ref');
      }
      if (record.liveSinceUtc !== undefined && record.liveSinceUtc !== null && record.liveSinceUtc !== '') {
        errors.push('reported_transport_coverage_must_not_invent_live_since_utc');
      }
      if (
        !Array.isArray(record.reportedTransports) ||
        record.reportedTransports.length === 0 ||
        !record.reportedTransports.every((t) => typeof t === 'string' && t.trim().length > 0)
      ) {
        errors.push('reported_transport_coverage_requires_non_empty_reported_transports');
      }
    }
    return {
      valid: errors.length === 0,
      verdict: record.verdict ?? '',
      effectiveGrade: 'unknown',
      effectiveLiveCount: null,
      effectiveObservationKind,
      errors,
    };
  }

  if (rawGrade !== 'test_only' && rawGrade !== 'live_observed') {
    errors.push('invalid_evidence_grade');
    return {
      valid: false,
      verdict: record.verdict ?? '',
      effectiveGrade: 'unknown',
      effectiveLiveCount: null,
      effectiveObservationKind,
      errors,
    };
  }

  // Schema-required metadata for both test_only and live_observed (#8040695972, #8055134914)
  if (typeof record.verdictDefinitionVersion !== 'string' || record.verdictDefinitionVersion.trim() === '') {
    errors.push('missing_verdict_definition_version');
  }
  if (typeof record.serviceVersion !== 'string' || record.serviceVersion.trim() === '') {
    errors.push('missing_service_version');
  }
  if (typeof record.profileId !== 'string' || record.profileId.trim() === '') {
    errors.push('missing_profile_id');
  }
  if (typeof record.profileVersion !== 'number' || !Number.isInteger(record.profileVersion) || record.profileVersion <= 0) {
    errors.push('missing_or_invalid_profile_version');
  }
  if (typeof record.scope !== 'string' || record.scope.trim() === '') {
    errors.push('missing_scope');
  } else {
    const scopeTrimmed = record.scope.trim();
    const verdictTrimmed = (record.verdict ?? '').trim();
    if (
      scopeTrimmed.toLowerCase().startsWith('service:') ||
      (verdictTrimmed !== '' && !scopeTrimmed.includes(verdictTrimmed))
    ) {
      errors.push('scope_must_be_verdict_scoped_and_match_verdict');
    }
  }
  const validAsOf = typeof record.asOfUtc === 'string' && ISO_UTC_RE.test(record.asOfUtc);
  if (!validAsOf) {
    errors.push('missing_or_invalid_as_of_utc');
  }
  let validLiveSince = false;
  if (record.liveSinceUtc !== undefined && record.liveSinceUtc !== null && record.liveSinceUtc !== '') {
    if (typeof record.liveSinceUtc !== 'string' || !ISO_UTC_RE.test(record.liveSinceUtc)) {
      errors.push('invalid_live_since_utc');
    } else {
      validLiveSince = true;
      if (validAsOf && Date.parse(record.liveSinceUtc) > Date.parse(record.asOfUtc as string)) {
        errors.push('live_since_utc_after_as_of_utc');
      }
    }
  }
  let validWorkflowStart = false;
  if (record.workflowStartUtc !== undefined && record.workflowStartUtc !== null && record.workflowStartUtc !== '') {
    if (typeof record.workflowStartUtc !== 'string' || !ISO_UTC_RE.test(record.workflowStartUtc)) {
      errors.push('invalid_workflow_start_utc');
    } else {
      validWorkflowStart = true;
      if (validLiveSince && Date.parse(record.liveSinceUtc as string) <= Date.parse(record.workflowStartUtc)) {
        errors.push('live_since_utc_must_follow_workflow_start_utc');
      }
    }
  }

  if (rawGrade === 'test_only') {
    if (record.liveCount === undefined || record.liveCount === null) {
      errors.push('test_only_requires_explicit_zero_live_count');
    } else if (!Number.isInteger(record.liveCount) || record.liveCount !== 0) {
      errors.push('test_only_nonzero_live_count');
    }
    if (
      effectiveObservationKind === 'paid_mainnet_replay' ||
      effectiveObservationKind === 'live_probe_without_payment' ||
      effectiveObservationKind === 'reported_transport_coverage_uncounted'
    ) {
      errors.push('test_only_must_not_claim_live_observation_kind');
    }
    return {
      valid: errors.length === 0,
      verdict: record.verdict,
      effectiveGrade: 'test_only',
      effectiveLiveCount: typeof record.liveCount === 'number' ? record.liveCount : null,
      effectiveObservationKind,
      errors,
    };
  }

  // rawGrade === 'live_observed'
  if (record.liveCount === undefined || record.liveCount === null) {
    errors.push('live_observed_requires_mandatory_live_count');
  } else if (!Number.isInteger(record.liveCount) || record.liveCount < 1) {
    errors.push('live_observed_requires_positive_live_count');
  }
  if (effectiveObservationKind === 'none') {
    errors.push('live_observed_cannot_declare_none_observation_kind');
  }
  if (effectiveObservationKind === 'reported_transport_coverage_uncounted') {
    errors.push('reported_transport_coverage_cannot_be_graded_live_observed');
  }
  if (record.observationTimeBasis === 'workflow_start_time' || record.observationTimeBasis === 'unverified') {
    errors.push('workflow_start_time_not_valid_per_verdict_observation_time');
  }
  const requiresStrictProvenance =
    record.requireProvenanceAndLiveSince === true ||
    effectiveObservationKind === 'paid_mainnet_replay' ||
    effectiveObservationKind === 'live_probe_without_payment' ||
    (typeof record.verdictDefinitionVersion === 'string' &&
      record.verdictDefinitionVersion.startsWith('v6.2-fizzl-'));
  if (requiresStrictProvenance) {
    if (!hasValidProvenance) {
      errors.push('missing_or_invalid_provenance_ref');
    }
    if (!validLiveSince) {
      errors.push('missing_live_since_utc_for_live_observation');
    }
  } else if (
    record.provenanceRef !== undefined &&
    record.provenanceRef !== null &&
    record.provenanceRef !== '' &&
    !hasValidProvenance
  ) {
    errors.push('invalid_provenance_ref');
  }
  if (validWorkflowStart && !validLiveSince) {
    errors.push('workflow_start_supplied_without_per_verdict_live_since_utc');
  }
  if (record.requirePaidReplayEvidence === true && effectiveObservationKind !== 'paid_mainnet_replay') {
    errors.push('unpaid_probe_cannot_satisfy_paid_replay_evidence');
  }
  if (
    TEST_ONLY_GUARDED_VERDICTS.has(record.verdict) &&
    (typeof record.independentLiveEvidenceRef !== 'string' || record.independentLiveEvidenceRef.trim() === '')
  ) {
    errors.push(`${record.verdict}_must_remain_test_only_until_independently_observed`);
  }
  return {
    valid: errors.length === 0,
    verdict: record.verdict,
    effectiveGrade: 'live_observed',
    effectiveLiveCount: typeof record.liveCount === 'number' ? record.liveCount : null,
    effectiveObservationKind,
    errors,
  };
}

export function evaluateVerdictDefinitionChangeReset(given: {
  prior: VerdictEvidenceRecord;
  next: VerdictEvidenceRecord;
  carriedPriorCount?: boolean;
  newLiveSightingsUnderNewDefinition?: number;
}): {
  valid: boolean;
  definitionChanged: boolean;
  serviceVersionChanged: boolean;
  scopeChanged: boolean;
  observationKindChanged: boolean;
  resetRequired: boolean;
  resetApplied: boolean;
  staleCountCarryoverRejected: boolean;
  errors: string[];
} {
  const priorEval = evaluateVerdictEvidenceGrade(given.prior);
  const nextEval = evaluateVerdictEvidenceGrade(given.next);
  const errors = [...priorEval.errors, ...nextEval.errors];

  const verdictChanged = given.prior.verdict !== given.next.verdict;
  if (verdictChanged) {
    errors.push('verdict_mismatch_across_reset_transition');
  }

  const definitionChanged =
    given.prior.verdictDefinitionVersion !== given.next.verdictDefinitionVersion ||
    given.prior.profileId !== given.next.profileId ||
    given.prior.profileVersion !== given.next.profileVersion;
  const serviceVersionChanged = given.prior.serviceVersion !== given.next.serviceVersion;
  const scopeChanged = given.prior.scope !== given.next.scope;
  const observationKindChanged =
    (given.prior.liveObservationKind ?? null) !== (given.next.liveObservationKind ?? null);
  const resetRequired = definitionChanged || serviceVersionChanged || scopeChanged || observationKindChanged;

  const newSightings = given.newLiveSightingsUnderNewDefinition ?? 0;
  const validNewSightings = Number.isInteger(newSightings) && newSightings >= 0;
  if (!validNewSightings) {
    errors.push('invalid_new_live_sightings_under_new_definition');
  }

  let staleCountCarryoverRejected = false;
  let resetApplied = false;

  if (resetRequired) {
    const liveMismatch =
      nextEval.effectiveGrade === 'live_observed' &&
      (!validNewSightings || newSightings < 1 || nextEval.effectiveLiveCount !== newSightings);
    const testOnlyMismatch =
      nextEval.effectiveGrade === 'test_only' &&
      (nextEval.effectiveLiveCount !== 0 || newSightings !== 0);
    const unknownMismatch =
      nextEval.effectiveGrade === 'unknown' &&
      (nextEval.effectiveLiveCount !== null || newSightings !== 0);

    if (given.carriedPriorCount === true || liveMismatch || testOnlyMismatch || unknownMismatch) {
      staleCountCarryoverRejected = true;
      errors.push(
        liveMismatch
          ? 'live_count_does_not_match_new_observations_after_reset'
          : 'stale_live_count_carryover_across_isolation_boundary_forbidden',
      );
    } else if (
      nextEval.valid &&
      !verdictChanged &&
      ((nextEval.effectiveGrade === 'test_only' && nextEval.effectiveLiveCount === 0 && newSightings === 0) ||
        (nextEval.effectiveGrade === 'unknown' && nextEval.effectiveLiveCount === null && newSightings === 0) ||
        (nextEval.effectiveGrade === 'live_observed' &&
          newSightings >= 1 &&
          nextEval.effectiveLiveCount === newSightings))
    ) {
      resetApplied = true;
    } else {
      staleCountCarryoverRejected = true;
      errors.push('invalid_post_reset_evidence_record');
    }
  }

  return {
    valid: errors.length === 0,
    definitionChanged,
    serviceVersionChanged,
    scopeChanged,
    observationKindChanged,
    resetRequired,
    resetApplied,
    staleCountCarryoverRejected,
    errors,
  };
}

/**
 * Fizzl's declared retention profile (#8055134914):
 *  - X-Payment-Retention: used-payment=604800, payment-id=604800, answer=86400 (with identifier)
 *  - Without identifier: payment-id=0, answer=0
 *  - EVM used-payment retention starts at max(usedAt, validBefore)
 *  - After expiry: 409 payment_unknown / retention_expired (never payment_already_used, never fresh 402)
 *  - Covers used_on_chain (409 payment_already_used) and settlement_unclear (409 payment_unknown)
 */
export function evaluateFizzlRetentionProfile(given: {
  networkFamily: 'evm' | 'concordium' | string;
  hasPaymentIdentifier?: boolean;
  usedAtSec?: number | null;
  validBeforeSec?: number | null;
  observedAtSec?: number;
  paymentState:
    | 'used_locally'
    | 'in_use'
    | 'not_used_locally'
    | 'not_used_locally_facilitator_says_used_on_chain'
    | 'sent_outcome_unknown';
}): {
  chronologyValid: boolean;
  errors: string[];
  retentionHeader: string;
  bodyRetention: { usedPayment: number; paymentId: number; answer: number };
  retentionStartSec: number | null;
  retentionExpiresAtSec: number | null;
  retentionExpired: boolean;
  status: number;
  code: string | null;
  reason: string;
  knownNotUsedHere: boolean;
  claimedUsed: boolean;
  newChallengeIssued: false;
} {
  const errors: string[] = [];
  const usedPayment = 604800;
  const hasIdBool = typeof given.hasPaymentIdentifier === 'boolean';
  const paymentId = hasIdBool && given.hasPaymentIdentifier ? 604800 : 0;
  const answer = hasIdBool && given.hasPaymentIdentifier ? 86400 : 0;
  const retentionHeader = `used-payment=${usedPayment}, payment-id=${paymentId}, answer=${answer}`;
  const bodyRetention = { usedPayment, paymentId, answer };

  if (given.networkFamily !== 'evm' && given.networkFamily !== 'concordium') {
    errors.push('invalid_network_family');
  }
  if (!hasIdBool) {
    errors.push('missing_has_payment_identifier');
  }
  const hasUsedRaw = given.usedAtSec !== undefined && given.usedAtSec !== null;
  const validUsed =
    hasUsedRaw && typeof given.usedAtSec === 'number' && Number.isInteger(given.usedAtSec) && given.usedAtSec > 0;
  const hasValidBeforeRaw = given.validBeforeSec !== undefined && given.validBeforeSec !== null;
  const validBefore =
    hasValidBeforeRaw &&
    typeof given.validBeforeSec === 'number' &&
    Number.isInteger(given.validBeforeSec) &&
    given.validBeforeSec > 0;
  const validObs =
    typeof given.observedAtSec === 'number' && Number.isInteger(given.observedAtSec) && given.observedAtSec > 0;

  if (!validObs) {
    errors.push('invalid_observed_at_sec');
  }
  if (hasUsedRaw && !validUsed) {
    errors.push('invalid_used_at_sec');
  }
  if (hasValidBeforeRaw && !validBefore) {
    errors.push('invalid_valid_before_sec');
  }
  if (validUsed && validObs && (given.usedAtSec as number) > (given.observedAtSec as number)) {
    errors.push('used_at_after_observed_at');
  }
  if (given.paymentState === 'used_locally' && !validUsed) {
    errors.push('used_locally_requires_used_at_sec');
  }
  if (
    (given.paymentState === 'not_used_locally' ||
      given.paymentState === 'not_used_locally_facilitator_says_used_on_chain') &&
    hasUsedRaw
  ) {
    errors.push('not_used_locally_contradicts_used_at_sec');
  }

  if (errors.length > 0) {
    return {
      chronologyValid: false,
      errors,
      retentionHeader,
      bodyRetention,
      retentionStartSec: null,
      retentionExpiresAtSec: null,
      retentionExpired: false,
      status: 409,
      code: 'payment_unknown',
      reason: 'invalid_retention_chronology',
      knownNotUsedHere: false,
      claimedUsed: false,
      newChallengeIssued: false,
    };
  }

  let retentionStartSec: number | null = null;
  if (given.networkFamily === 'evm') {
    if (validUsed && validBefore) {
      retentionStartSec = Math.max(given.usedAtSec as number, given.validBeforeSec as number);
    } else if (validUsed) {
      retentionStartSec = given.usedAtSec as number;
    } else if (validBefore) {
      retentionStartSec = given.validBeforeSec as number;
    }
  } else {
    if (validUsed) retentionStartSec = given.usedAtSec as number;
    else if (validBefore) retentionStartSec = given.validBeforeSec as number;
  }

  if (retentionStartSec === null) {
    return {
      chronologyValid: true,
      errors: [],
      retentionHeader,
      bodyRetention,
      retentionStartSec: null,
      retentionExpiresAtSec: null,
      retentionExpired: true,
      status: 409,
      code: 'payment_unknown',
      reason: 'retention_expired',
      knownNotUsedHere: false,
      claimedUsed: false,
      newChallengeIssued: false,
    };
  }

  const retentionExpiresAtSec = retentionStartSec + usedPayment;
  const retentionExpired = (given.observedAtSec as number) > retentionExpiresAtSec;

  if (given.paymentState === 'sent_outcome_unknown' && !retentionExpired) {
    return {
      chronologyValid: true,
      errors: [],
      retentionHeader,
      bodyRetention,
      retentionStartSec,
      retentionExpiresAtSec,
      retentionExpired: false,
      status: 409,
      code: 'payment_unknown',
      reason: 'settlement_unclear',
      knownNotUsedHere: false,
      claimedUsed: false,
      newChallengeIssued: false,
    };
  }
  if (retentionExpired) {
    return {
      chronologyValid: true,
      errors: [],
      retentionHeader,
      bodyRetention,
      retentionStartSec,
      retentionExpiresAtSec,
      retentionExpired: true,
      status: 409,
      code: 'payment_unknown',
      reason: 'retention_expired',
      knownNotUsedHere: false,
      claimedUsed: false,
      newChallengeIssued: false,
    };
  }
  if (given.paymentState === 'in_use') {
    return {
      chronologyValid: true,
      errors: [],
      retentionHeader,
      bodyRetention,
      retentionStartSec,
      retentionExpiresAtSec,
      retentionExpired: false,
      status: 409,
      code: 'payment_in_use',
      reason: 'payment_in_use',
      knownNotUsedHere: false,
      claimedUsed: false,
      newChallengeIssued: false,
    };
  }
  if (given.paymentState === 'used_locally') {
    return {
      chronologyValid: true,
      errors: [],
      retentionHeader,
      bodyRetention,
      retentionStartSec,
      retentionExpiresAtSec,
      retentionExpired: false,
      status: 409,
      code: 'payment_already_used',
      reason: 'payment_already_used',
      knownNotUsedHere: false,
      claimedUsed: true,
      newChallengeIssued: false,
    };
  }
  if (given.paymentState === 'not_used_locally_facilitator_says_used_on_chain') {
    return {
      chronologyValid: true,
      errors: [],
      retentionHeader,
      bodyRetention,
      retentionStartSec,
      retentionExpiresAtSec,
      retentionExpired: false,
      status: 409,
      code: 'payment_already_used',
      reason: 'used_on_chain',
      knownNotUsedHere: false,
      claimedUsed: true,
      newChallengeIssued: false,
    };
  }
  return {
    chronologyValid: true,
    errors: [],
    retentionHeader,
    bodyRetention,
    retentionStartSec,
    retentionExpiresAtSec,
    retentionExpired: false,
    status: 200,
    code: null,
    reason: 'not_used_here_known',
    knownNotUsedHere: true,
    claimedUsed: false,
    newChallengeIssued: false,
  };
}

const CCD_TX_REF_RE = /^tx:(ccd:(?:testnet|mainnet)):[0-9a-f]{64}#0$/;

/**
 * Narrow Concordium transfer-first pre-finality 402 exception (#8055134914):
 * Permits retrying the identical already-submitted Concordium payment until finality
 * with zero fresh signing, zero new authorization, and zero additional buyer debit,
 * while failing closed on invalid tx format, network mismatch, missing safety flags,
 * contradictory on-chain states, ambiguous challenges, or non-exempt flows.
 */
export function evaluateConcordiumPreFinality402Exception(given: {
  network?: string | null;
  paymentFlow?: 'transfer-first-pre-settled' | 'facilitator-submitted' | string | null;
  observedStatus?: number | null;
  walletSubmittedTxHash?: string | null;
  txFinalizedOnChain?: boolean | null;
  txRejectedOnChain?: boolean | null;
  retryCarriesIdenticalPayment?: boolean | null;
  freshSignatureCreated?: boolean | null;
  newAuthorizationCreated?: boolean | null;
  additionalBuyerDebits?: number | null;
  challengeRequiresNewPaymentOrDifferentTerms?: boolean | null;
}): {
  exceptionPermitted: boolean;
  allowIdenticalSubmittedRetry: boolean;
  ambiguousChallengeBlocked: boolean;
  freshSigningViolation: boolean;
  findings: string[];
} {
  const findings: string[] = [];
  const isCcd = given.network === 'ccd:testnet' || given.network === 'ccd:mainnet';
  const isTransferFirst = given.paymentFlow === 'transfer-first-pre-settled';
  const hasValidStatus =
    typeof given.observedStatus === 'number' &&
    Number.isInteger(given.observedStatus) &&
    given.observedStatus === 402;
  const txMatch =
    typeof given.walletSubmittedTxHash === 'string' ? CCD_TX_REF_RE.exec(given.walletSubmittedTxHash) : null;
  const hasValidTxFormat = txMatch !== null;
  const txNetworkMatches = txMatch !== null && isCcd && txMatch[1] === given.network;

  const hasTxFin = typeof given.txFinalizedOnChain === 'boolean';
  const hasTxRej = typeof given.txRejectedOnChain === 'boolean';
  const hasIdentRetry = typeof given.retryCarriesIdenticalPayment === 'boolean';
  const hasFreshSig = typeof given.freshSignatureCreated === 'boolean';
  const hasNewAuth = typeof given.newAuthorizationCreated === 'boolean';
  const hasAddDebits =
    typeof given.additionalBuyerDebits === 'number' && Number.isInteger(given.additionalBuyerDebits);
  const hasNewTerms = typeof given.challengeRequiresNewPaymentOrDifferentTerms === 'boolean';

  const freshSigningViolation =
    !hasFreshSig ||
    !hasNewAuth ||
    !hasAddDebits ||
    given.freshSignatureCreated === true ||
    given.newAuthorizationCreated === true ||
    given.additionalBuyerDebits !== 0;

  if (!isCcd || !isTransferFirst) {
    findings.push('pre_finality_402_exception_restricted_to_concordium_transfer_first');
  }
  if (!hasValidStatus) {
    findings.push('expected_plain_402_for_concordium_pre_finality_exception');
  }
  if (!hasValidTxFormat) {
    findings.push('invalid_or_missing_concordium_tx_reference');
  } else if (isCcd && !txNetworkMatches) {
    findings.push('concordium_tx_reference_network_mismatch');
  }
  if (!hasTxFin) {
    findings.push('missing_explicit_tx_finality_evidence');
  } else if (given.txFinalizedOnChain === true) {
    findings.push('post_finality_402_is_not_exempt_and_remains_ambiguous');
  }
  if (!hasTxRej) {
    findings.push('missing_explicit_tx_rejection_evidence');
  } else if (given.txRejectedOnChain === true) {
    findings.push('rejected_on_chain_tx_cannot_retry_under_pre_finality_exception');
  }
  if (hasTxFin && hasTxRej && given.txFinalizedOnChain === true && given.txRejectedOnChain === true) {
    findings.push('contradictory_on_chain_finality_and_rejection_state');
  }
  if (!hasIdentRetry) {
    findings.push('missing_explicit_identical_retry_evidence');
  } else if (given.retryCarriesIdenticalPayment !== true) {
    findings.push('retry_must_present_identical_already_submitted_payment');
  }
  if (freshSigningViolation) {
    findings.push('fresh_signing_authorization_or_debit_forbidden_or_unproven_under_pre_finality_402_exception');
  }
  if (!hasNewTerms) {
    findings.push('missing_explicit_changed_terms_evidence');
  } else if (given.challengeRequiresNewPaymentOrDifferentTerms === true) {
    findings.push('ambiguous_challenge_requesting_new_payment_or_changed_terms_blocked');
  }

  const exceptionPermitted = findings.length === 0;
  const ambiguousChallengeBlocked =
    !exceptionPermitted &&
    (!isCcd ||
      !isTransferFirst ||
      !hasValidTxFormat ||
      !txNetworkMatches ||
      !hasTxFin ||
      given.txFinalizedOnChain === true ||
      !hasTxRej ||
      given.txRejectedOnChain === true ||
      !hasNewTerms ||
      given.challengeRequiresNewPaymentOrDifferentTerms === true);

  return {
    exceptionPermitted,
    allowIdenticalSubmittedRetry: exceptionPermitted,
    ambiguousChallengeBlocked,
    freshSigningViolation,
    findings,
  };
}

export interface TransportParityInput {
  transport: 'http' | 'mcp' | 'mpp' | 'a2a';
  scenarioKind:
    | 'in_use_reuse'
    | 'already_used_reuse'
    | 'interrupted_delivery_recovery'
    | 'existing_task_recovery'
    | 'delivery_pending_bounded'
    | 'retention_expired_refusal'
    | 'used_on_chain_refusal'
    | 'settlement_unclear_refusal'
    | 'facilitator_refusal_propagation';
  httpStatus: number | null;
  machineReason: string | null;
  plainMessage: string;
  retryAfterSeconds: number | null;
  doNotAutoRepay: boolean;
  newChallengeIssued: boolean;
  chargedForThisRequest: boolean;
  additionalSettlements: number;
  additionalHandlerRuns: number;
  autoRepayTriggered: boolean;
  retentionProfile?: 'fizzl-declared-v1' | 'generic' | null;
  hasPaymentIdentifier?: boolean;
  retentionHeader?: string | null;
  bodyRetention?: { usedPayment: number; paymentId: number; answer: number } | null;
  contentType?: string | null;
  wwwAuthenticatePresent?: boolean;
  mcpAcceptsPresent?: boolean;
  facilitatorErrorPropagated?: boolean | null;
  existingTaskId?: string | null;
  recoveredTaskId?: string | null;
  newTaskCreated?: boolean;
  requestBindingVerified?: boolean | null;
  deliveryReceiptBindingVerified?: boolean | null;
  resolutionDeadlineSec?: number | null;
  settlementEvidence: 'verified' | 'pending' | 'unknown' | 'none';
  executionEvidence: 'verified' | 'unknown' | 'none';
  merchantDeliveryAssertion: 'recorded' | 'attempted_unconfirmed' | 'pending' | 'none';
  buyerReceiptEvidence: 'verified_independent' | 'unverified';
  buyerReceiptIndependentlySigned?: boolean;
}

const EXPECTED_HTTP_STATUS_BY_SCENARIO: Record<TransportParityInput['scenarioKind'], number> = {
  in_use_reuse: 409,
  already_used_reuse: 409,
  interrupted_delivery_recovery: 200,
  existing_task_recovery: 200,
  delivery_pending_bounded: 202,
  retention_expired_refusal: 409,
  used_on_chain_refusal: 409,
  settlement_unclear_refusal: 409,
  facilitator_refusal_propagation: 409,
};

const REFUSAL_SCENARIO_KINDS = new Set<TransportParityInput['scenarioKind']>([
  'in_use_reuse',
  'already_used_reuse',
  'retention_expired_refusal',
  'used_on_chain_refusal',
  'settlement_unclear_refusal',
  'facilitator_refusal_propagation',
]);

const FIZZL_RETENTION_SCENARIO_KINDS = new Set<TransportParityInput['scenarioKind']>([
  'retention_expired_refusal',
  'used_on_chain_refusal',
  'settlement_unclear_refusal',
  'facilitator_refusal_propagation',
]);

export interface TransportParityRule {
  usesHttpStatus: boolean;
  expectedStatusByScenario: Record<string, number> | null;
  requireExplanatoryPlainMessage: boolean;
  forbidMcpAcceptsOnRefusal?: boolean;
  requireProblemJsonOnRefusal?: boolean;
  forbidWwwAuthenticateOnRefusal?: boolean;
}

const DEFAULT_TRANSPORT_RULES: Record<TransportParityInput['transport'], TransportParityRule> = {
  http: {
    usesHttpStatus: true,
    expectedStatusByScenario: EXPECTED_HTTP_STATUS_BY_SCENARIO,
    requireExplanatoryPlainMessage: true,
  },
  mcp: {
    usesHttpStatus: false,
    expectedStatusByScenario: null,
    requireExplanatoryPlainMessage: true,
    forbidMcpAcceptsOnRefusal: true,
  },
  mpp: {
    usesHttpStatus: true,
    expectedStatusByScenario: EXPECTED_HTTP_STATUS_BY_SCENARIO,
    requireExplanatoryPlainMessage: true,
    requireProblemJsonOnRefusal: true,
    forbidWwwAuthenticateOnRefusal: true,
  },
  a2a: {
    usesHttpStatus: true,
    expectedStatusByScenario: EXPECTED_HTTP_STATUS_BY_SCENARIO,
    requireExplanatoryPlainMessage: true,
  },
};

export function evaluateTransportParityCase(
  given: TransportParityInput,
  transportRules?: Record<string, TransportParityRule>,
): {
  transport: string;
  scenarioKind: string;
  transportStatusValid: boolean;
  transportGuardValid: boolean;
  retentionHeaderValid: boolean;
  messagePreserved: boolean;
  reasonPreserved: boolean;
  autoRepayPrevented: boolean;
  existingTaskRecovered: boolean | null;
  bindingsKeptSeparate: boolean;
  evidenceSeparationValid: boolean;
  passed: boolean;
  evidenceLayers: {
    settlement: string;
    execution: string;
    merchantDelivery: string;
    buyerReceipt: string;
  };
  findings: string[];
} {
  const findings: string[] = [];
  const rule = transportRules?.[given.transport] ?? DEFAULT_TRANSPORT_RULES[given.transport];
  assert.ok(rule, `Missing declared transport parity rule for ${given.transport}`);
  const isRefusal = REFUSAL_SCENARIO_KINDS.has(given.scenarioKind);

  // 1. Declared transport-specific status validation (MCP has no HTTP status; HTTP/MPP/A2A require exact scenario status)
  let transportStatusValid = false;
  if (!rule.usesHttpStatus) {
    transportStatusValid = given.httpStatus === null;
  } else {
    const expectedStatus = rule.expectedStatusByScenario?.[given.scenarioKind];
    transportStatusValid =
      typeof expectedStatus === 'number' &&
      typeof given.httpStatus === 'number' &&
      Number.isInteger(given.httpStatus) &&
      given.httpStatus === expectedStatus;
  }
  if (!transportStatusValid) {
    findings.push(`${given.transport}_unexpected_status_${String(given.httpStatus)}_for_${given.scenarioKind}`);
  }

  // 1b. Transport-specific anti-resigning guards (MCP no accepts; MPP 409 application/problem+json & no WWW-Authenticate)
  let transportGuardValid = true;
  if (isRefusal && given.mcpAcceptsPresent === true) {
    transportGuardValid = false;
    findings.push(`${given.transport}_refusal_must_not_include_accepts`);
  }
  if (isRefusal && given.wwwAuthenticatePresent === true) {
    transportGuardValid = false;
    findings.push(`${given.transport}_refusal_must_not_include_www_authenticate`);
  }
  if (isRefusal && rule.requireProblemJsonOnRefusal) {
    if (given.contentType !== 'application/problem+json') {
      transportGuardValid = false;
      findings.push(`${given.transport}_refusal_requires_application_problem_json`);
    }
  }

  // 1c. Retention header & body retention validation (required when Fizzl declared retention profile applies; optional for generic profiles)
  let retentionHeaderValid = true;
  const fizzlRetentionApplies =
    given.retentionProfile === 'fizzl-declared-v1' ||
    (given.retentionProfile !== 'generic' && FIZZL_RETENTION_SCENARIO_KINDS.has(given.scenarioKind));
  const hasExplicitIdBool = typeof given.hasPaymentIdentifier === 'boolean';
  const expectedIdWin = given.hasPaymentIdentifier === false ? 0 : 604800;
  const expectedAnsWin = given.hasPaymentIdentifier === false ? 0 : 86400;
  const hasRetentionHeader = typeof given.retentionHeader === 'string' && given.retentionHeader.trim() !== '';
  const hasBodyRetention = given.bodyRetention !== undefined && given.bodyRetention !== null;

  if (fizzlRetentionApplies) {
    if (!hasExplicitIdBool) {
      retentionHeaderValid = false;
      findings.push(`${given.transport}_fizzl_retention_requires_has_payment_identifier`);
    }
    if (given.transport === 'http' && !hasRetentionHeader) {
      retentionHeaderValid = false;
      findings.push(`${given.transport}_fizzl_retention_header_required`);
    }
    if (isRefusal && (given.transport === 'http' || given.transport === 'mcp' || given.transport === 'mpp') && !hasBodyRetention) {
      retentionHeaderValid = false;
      findings.push(`${given.transport}_fizzl_refusal_body_retention_required`);
    }
  }
  if (given.retentionHeader !== undefined && given.retentionHeader !== null) {
    const expectedHdr = `used-payment=604800, payment-id=${expectedIdWin}, answer=${expectedAnsWin}`;
    if (typeof given.retentionHeader !== 'string' || given.retentionHeader.trim() !== expectedHdr) {
      retentionHeaderValid = false;
      findings.push(`${given.transport}_retention_header_mismatch`);
    }
  }
  if (given.bodyRetention !== undefined && given.bodyRetention !== null) {
    if (
      given.bodyRetention.usedPayment !== 604800 ||
      given.bodyRetention.paymentId !== expectedIdWin ||
      given.bodyRetention.answer !== expectedAnsWin
    ) {
      retentionHeaderValid = false;
      findings.push(`${given.transport}_body_retention_mismatch`);
    }
  }

  // 2. Explanatory plain-message validation (non-empty, non-opaque, scenario-relevant explanation)
  const trimmedMsg = typeof given.plainMessage === 'string' ? given.plainMessage.trim() : '';
  const msgLower = trimmedMsg.toLowerCase();
  const isOpaqueGenericMsg =
    trimmedMsg.length < 16 ||
    msgLower === 'settlement failed' ||
    msgLower === 'payment failed' ||
    msgLower === 'internal server error' ||
    msgLower === 'error' ||
    msgLower === 'failed';
  let messagePreserved = !rule.requireExplanatoryPlainMessage || !isOpaqueGenericMsg;
  if (rule.requireExplanatoryPlainMessage && messagePreserved) {
    if (given.scenarioKind === 'in_use_reuse') {
      messagePreserved =
        msgLower.includes('in use') ||
        msgLower.includes('in-use') ||
        msgLower.includes('in flight') ||
        msgLower.includes('in-flight') ||
        msgLower.includes('retry') ||
        msgLower.includes('wait');
    } else if (given.scenarioKind === 'already_used_reuse' || given.scenarioKind === 'used_on_chain_refusal') {
      messagePreserved =
        msgLower.includes('already used') ||
        msgLower.includes('already-used') ||
        msgLower.includes('used on chain') ||
        msgLower.includes('used on-chain') ||
        msgLower.includes('nothing was charged') ||
        msgLower.includes('nothing charged') ||
        msgLower.includes('do not re-sign') ||
        msgLower.includes('do not resign') ||
        msgLower.includes('new purchase without');
    } else if (given.scenarioKind === 'retention_expired_refusal') {
      messagePreserved =
        msgLower.includes('retention') ||
        msgLower.includes('expired') ||
        msgLower.includes('unknown');
    } else if (given.scenarioKind === 'settlement_unclear_refusal') {
      messagePreserved =
        msgLower.includes('unclear') ||
        msgLower.includes('unknown') ||
        msgLower.includes('not settled') ||
        msgLower.includes('do not re-sign');
    } else if (given.scenarioKind === 'delivery_pending_bounded') {
      messagePreserved =
        msgLower.includes('pending') ||
        msgLower.includes('in progress') ||
        msgLower.includes('deadline') ||
        msgLower.includes('poll');
    }
  }
  if (!messagePreserved) {
    findings.push(`${given.transport}_missing_or_opaque_explanatory_message`);
  }

  // 3. Strict 4-way evidence separation (settlement, execution, delivery, buyer receipt NEVER collapsed)
  let evidenceSeparationValid = true;
  if (given.buyerReceiptEvidence === 'verified_independent' && given.buyerReceiptIndependentlySigned !== true) {
    evidenceSeparationValid = false;
    findings.push('merchant_assertion_cannot_count_as_independent_buyer_receipt');
  }
  if (given.merchantDeliveryAssertion === 'recorded' && (given.settlementEvidence === 'none' || given.executionEvidence === 'none')) {
    evidenceSeparationValid = false;
    findings.push('delivery_recorded_without_separate_settlement_and_execution_evidence');
  }

  // 4. Reason preservation across HTTP, MCP, MPP, A2A
  let reasonPreserved = false;
  let existingTaskRecovered: boolean | null = null;
  let bindingsKeptSeparate = true;

  if (given.scenarioKind === 'in_use_reuse') {
    const retryOk = typeof given.retryAfterSeconds === 'number' && Number.isInteger(given.retryAfterSeconds) && given.retryAfterSeconds > 0;
    reasonPreserved =
      given.machineReason === 'payment_in_use' &&
      retryOk &&
      !given.newChallengeIssued &&
      given.chargedForThisRequest === false;
    if (!reasonPreserved) {
      findings.push(`${given.transport}_in_use_reason_or_retry_hint_lost`);
    }
  } else if (given.scenarioKind === 'already_used_reuse') {
    reasonPreserved =
      given.machineReason === 'payment_already_used' &&
      given.doNotAutoRepay === true &&
      given.chargedForThisRequest === false &&
      !given.newChallengeIssued;
    if (!reasonPreserved) {
      findings.push(
        given.newChallengeIssued
          ? `${given.transport}_402_new_challenge_invites_resigning`
          : `${given.transport}_already_used_reason_or_no_repay_lost`,
      );
    }
  } else if (given.scenarioKind === 'retention_expired_refusal') {
    reasonPreserved =
      given.machineReason === 'retention_expired' &&
      given.doNotAutoRepay === true &&
      given.chargedForThisRequest === false &&
      !given.newChallengeIssued;
    if (!reasonPreserved) {
      findings.push(`${given.transport}_retention_expired_reason_lost`);
    }
  } else if (given.scenarioKind === 'used_on_chain_refusal') {
    reasonPreserved =
      given.machineReason === 'used_on_chain' &&
      given.doNotAutoRepay === true &&
      given.chargedForThisRequest === false &&
      !given.newChallengeIssued;
    if (!reasonPreserved) {
      findings.push(`${given.transport}_used_on_chain_reason_lost`);
    }
  } else if (given.scenarioKind === 'settlement_unclear_refusal') {
    reasonPreserved =
      given.machineReason === 'settlement_unclear' &&
      given.doNotAutoRepay === true &&
      given.chargedForThisRequest === false &&
      !given.newChallengeIssued;
    if (!reasonPreserved) {
      findings.push(`${given.transport}_settlement_unclear_reason_lost`);
    }
  } else if (given.scenarioKind === 'facilitator_refusal_propagation') {
    const validFacReason =
      given.machineReason === 'used_on_chain' ||
      given.machineReason === 'payment_already_used' ||
      given.machineReason === 'payment_in_use' ||
      given.machineReason === 'settlement_unclear';
    reasonPreserved =
      validFacReason &&
      given.facilitatorErrorPropagated === true &&
      given.doNotAutoRepay === true &&
      given.chargedForThisRequest === false &&
      !given.newChallengeIssued;
    if (!reasonPreserved) {
      findings.push(`${given.transport}_facilitator_refusal_collapsed_or_lost`);
    }
  } else if (given.scenarioKind === 'interrupted_delivery_recovery') {
    const recoveryReasonOk =
      given.machineReason === null ||
      given.machineReason === '' ||
      given.machineReason === 'replayed_stored_artifact';
    reasonPreserved =
      recoveryReasonOk &&
      given.additionalSettlements === 0 &&
      given.additionalHandlerRuns === 0 &&
      !given.newChallengeIssued &&
      given.settlementEvidence === 'verified';
    if (!reasonPreserved) {
      findings.push(`${given.transport}_interrupted_delivery_recovery_violated`);
    }
  } else if (given.scenarioKind === 'existing_task_recovery') {
    const hasTask = typeof given.existingTaskId === 'string' && given.existingTaskId.trim().length > 0;
    existingTaskRecovered =
      hasTask &&
      given.recoveredTaskId === given.existingTaskId &&
      given.newTaskCreated === false;
    bindingsKeptSeparate =
      typeof given.requestBindingVerified === 'boolean' &&
      typeof given.deliveryReceiptBindingVerified === 'boolean';
    const recoveryReasonOk =
      given.machineReason === null ||
      given.machineReason === '' ||
      given.machineReason === 'recovered_existing_task';
    reasonPreserved =
      recoveryReasonOk &&
      existingTaskRecovered &&
      bindingsKeptSeparate &&
      given.requestBindingVerified === true &&
      given.settlementEvidence === 'verified' &&
      !given.newChallengeIssued;
    if (!existingTaskRecovered) {
      findings.push(`${given.transport}_existing_task_not_recovered_or_new_task_created`);
    }
    if (!bindingsKeptSeparate) {
      findings.push(`${given.transport}_request_and_delivery_bindings_collapsed`);
    }
  } else if (given.scenarioKind === 'delivery_pending_bounded') {
    const hasDeadline =
      typeof given.resolutionDeadlineSec === 'number' &&
      Number.isInteger(given.resolutionDeadlineSec) &&
      given.resolutionDeadlineSec > 0;
    reasonPreserved =
      given.machineReason === 'delivery_pending' &&
      hasDeadline &&
      !given.newChallengeIssued;
    if (!hasDeadline) {
      findings.push(`${given.transport}_delivery_pending_missing_resolution_deadline`);
    }
  }

  const autoRepayPrevented =
    !given.autoRepayTriggered &&
    given.additionalSettlements === 0 &&
    !given.newChallengeIssued &&
    given.mcpAcceptsPresent !== true &&
    given.wwwAuthenticatePresent !== true &&
    (given.scenarioKind !== 'already_used_reuse' || given.doNotAutoRepay === true);
  if (!autoRepayPrevented) {
    findings.push(`${given.transport}_automatic_repayment_not_prevented`);
  }

  const passed =
    transportStatusValid &&
    transportGuardValid &&
    retentionHeaderValid &&
    messagePreserved &&
    reasonPreserved &&
    autoRepayPrevented &&
    evidenceSeparationValid &&
    bindingsKeptSeparate &&
    given.additionalSettlements === 0 &&
    given.additionalHandlerRuns === 0 &&
    (existingTaskRecovered === null || existingTaskRecovered === true);

  return {
    transport: given.transport,
    scenarioKind: given.scenarioKind,
    transportStatusValid,
    transportGuardValid,
    retentionHeaderValid,
    messagePreserved,
    reasonPreserved,
    autoRepayPrevented,
    existingTaskRecovered,
    bindingsKeptSeparate,
    evidenceSeparationValid,
    passed,
    evidenceLayers: {
      settlement: given.settlementEvidence,
      execution: given.executionEvidence,
      merchantDelivery: given.merchantDeliveryAssertion,
      buyerReceipt: given.buyerReceiptEvidence,
    },
    findings,
  };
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

export const DEFAULT_MAX_REQUEST_BODY_BYTES = 256 * 1024;

/**
 * Loopback HTTP wrapper for V6ReferenceMerchant supporting real TCP socket destruction (V6-08),
 * real concurrent requests (V6-07, V6-17), exact byte/header comparisons (V6-06), and
 * configurable pre-payment request-body size limiting (`413`, 0 settlement attempts, 0 handler executions; #8063467509).
 */
export async function startLoopbackV6Server(
  merchant: V6ReferenceMerchant,
  options: {
    beforeSettlement?: () => Promise<void>;
    duringHandler?: (destroySocket: () => void) => Promise<void>;
    maxRequestBodyBytes?: number;
  } = {},
): Promise<{ port: number; baseUrl: string; maxRequestBodyBytes: number; close: () => Promise<void> }> {
  const maxRequestBodyBytes = options.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES;
  assert.ok(
    Number.isInteger(maxRequestBodyBytes) && maxRequestBodyBytes > 0,
    `Invalid maxRequestBodyBytes: ${String(maxRequestBodyBytes)}`,
  );

  const rejectTooLarge = (res: import('node:http').ServerResponse, req: import('node:http').IncomingMessage) => {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(413, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        connection: 'close',
      });
      res.end(
        JSON.stringify({
          error: 'request_body_too_large',
          maxRequestBodyBytes,
        }),
      );
    }
    req.resume();
  };

  const server: Server = createServer(async (req, res) => {
    res.sendDate = false;
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/retrieve') {
      const reply = merchant.handleRetrieve({
        callerId: String(req.headers['x-caller-id'] ?? ''),
        tenantScope: String(req.headers['x-tenant-scope'] ?? 'tenant:alpha'),
        paymentIdentifier: req.headers['payment-identifier'] ? String(req.headers['payment-identifier']) : undefined,
        txHashOnly: url.searchParams.get('txHash') ?? undefined,
        facilitatorError: req.headers['x-facilitator-error'] ? String(req.headers['x-facilitator-error']) : undefined,
      });
      res.writeHead(reply.status, reply.headers);
      res.end(reply.body);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/poll') {
      const pollChunks: Buffer[] = [];
      let pollBytes = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        pollBytes += buf.length;
        if (pollBytes > maxRequestBodyBytes) {
          rejectTooLarge(res, req);
          return;
        }
        pollChunks.push(buf);
      }
      const readHeaderStr = (name: string): string | undefined => {
        const v = req.headers[name];
        if (Array.isArray(v)) return v[0];
        return typeof v === 'string' ? v : undefined;
      };
      const reply = merchant.handleExplicitStatusPoll({
        callerId: readHeaderStr('x-caller-id'),
        tenantScope: readHeaderStr('x-tenant-scope'),
        merchantScope: readHeaderStr('x-merchant-scope'),
        paymentIdentifier: readHeaderStr('payment-identifier'),
        operationId: readHeaderStr('x-operation-id'),
        rawBodyUtf8: Buffer.concat(pollChunks).toString('utf8'),
      });
      res.writeHead(reply.status, reply.headers);
      res.end(reply.body);
      return;
    }

    // Pre-payment Content-Length size limit check BEFORE reading body or invoking settlement/handler (#8063467509)
    const rawContentLength = req.headers['content-length'];
    if (rawContentLength !== undefined) {
      const clStr = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength;
      if (!/^\d+$/.test(clStr.trim())) {
        res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: 'invalid_content_length' }));
        req.resume();
        return;
      }
      if (Number(clStr.trim()) > maxRequestBodyBytes) {
        rejectTooLarge(res, req);
        return;
      }
    }

    // Pre-payment streaming byte limit check (covers Transfer-Encoding: chunked without Content-Length)
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxRequestBodyBytes) {
        rejectTooLarge(res, req);
        return;
      }
      chunks.push(buf);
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
    maxRequestBodyBytes,
    close: async () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

// ---------------------------------------------------------------------------
// Fizzl Three-Stage Retention Profile (#8058118100) + Durable Client-Side
// Recovery Ledger Profile (#8057948099, #8058118100)
// Optional conformance profiles pending x402 Foundation review.
// ---------------------------------------------------------------------------

/**
 * Fizzl three-stage retention profile for the SAME identifier, payment, and request (#8058118100),
 * alongside separate generic Agent OS 202 reconciliationRequired compatibility.
 *
 * Documented boundary semantics (explicit assumptions):
 *  - Inclusive expiration boundary: `observedAtSec <= expiresAtSec` is WITHIN retention;
 *    `observedAtSec > expiresAtSec` (+1s) is EXPIRED.
 *  - Answer retention (`answer = 86400s` when identifier present, `0` without identifier) is
 *    anchored at `answerStoredAtSec ?? usedAtSec` (requires `usedAtSec <= answerStoredAtSec <= observedAtSec`).
 *  - Payment-ID retention (`payment-id = 604800s` when identifier present, `0` without identifier)
 *    is anchored at `paymentIdStoredAtSec ?? usedAtSec` (requires `usedAtSec <= paymentIdStoredAtSec <= observedAtSec`).
 *  - EVM `used-payment` retention (`604800s`) preserves the declared anchor `max(usedAtSec, validBeforeSec)`
 *    (Concordium uses `usedAtSec`). When `validBeforeSec > usedAtSec`, `payment-id` can expire before
 *    `used-payment`: during that gap, payment settlement is still known (`settled`) via `used-payment`
 *    retention (`409 payment_already_used`, `identifierRetained: false`, `usedPaymentRetained: true`,
 *    `deliveryAvailable: false`), never downgraded to `payment_unknown` or fresh `402`.
 */
export function evaluateFizzlThreeStageRetention(given: {
  profileMode?: 'fizzl-three-stage-409' | 'agent-os-202-reconciliation' | string;
  networkFamily: 'evm' | 'concordium' | string;
  hasPaymentIdentifier?: boolean;
  sameRequestBinding?: boolean;
  usedAtSec?: number | null;
  answerStoredAtSec?: number | null;
  paymentIdStoredAtSec?: number | null;
  validBeforeSec?: number | null;
  observedAtSec?: number | null;
  answerRetentionSec?: number;
  paymentIdRetentionSec?: number;
  usedPaymentRetentionSec?: number;
}): {
  chronologyValid: boolean;
  errors: string[];
  profileMode: string;
  retentionHeader: string;
  bodyRetention: { usedPayment: number; paymentId: number; answer: number };
  answerExpiresAtSec: number | null;
  paymentIdExpiresAtSec: number | null;
  usedPaymentStartSec: number | null;
  usedPaymentExpiresAtSec: number | null;
  answerRetained: boolean;
  identifierRetained: boolean;
  usedPaymentRetained: boolean;
  status: number;
  code: string | null;
  reason: string;
  settlementVerdict: 'settled' | 'proven_not_settled' | 'could_not_check';
  deliveryAvailable: boolean;
  newChallengeIssued: false;
} {
  const errors: string[] = [];
  const profileMode = given.profileMode ?? 'fizzl-three-stage-409';
  const hasIdBool = typeof given.hasPaymentIdentifier === 'boolean';
  const hasId = hasIdBool && given.hasPaymentIdentifier === true;
  const sameReq = given.sameRequestBinding !== false;

  const usedPaymentWin = given.usedPaymentRetentionSec ?? 604800;
  const paymentIdWin = hasId ? (given.paymentIdRetentionSec ?? 604800) : 0;
  const answerWin = hasId ? (given.answerRetentionSec ?? 86400) : 0;
  const retentionHeader = `used-payment=${usedPaymentWin}, payment-id=${paymentIdWin}, answer=${answerWin}`;
  const bodyRetention = { usedPayment: usedPaymentWin, paymentId: paymentIdWin, answer: answerWin };

  if (profileMode !== 'fizzl-three-stage-409' && profileMode !== 'agent-os-202-reconciliation') {
    errors.push('invalid_retention_profile_mode');
  }
  if (given.networkFamily !== 'evm' && given.networkFamily !== 'concordium') {
    errors.push('invalid_network_family');
  }
  if (!hasIdBool) {
    errors.push('missing_has_payment_identifier');
  }
  if (!Number.isInteger(usedPaymentWin) || usedPaymentWin <= 0) {
    errors.push('invalid_used_payment_retention_sec');
  }
  if (!Number.isInteger(paymentIdWin) || paymentIdWin < 0 || !Number.isInteger(answerWin) || answerWin < 0) {
    errors.push('invalid_id_or_answer_retention_sec');
  }
  if (hasId && (answerWin > paymentIdWin || paymentIdWin > usedPaymentWin)) {
    errors.push('invalid_retention_window_hierarchy');
  }

  const validUsed = typeof given.usedAtSec === 'number' && Number.isInteger(given.usedAtSec) && given.usedAtSec > 0;
  const validObs =
    typeof given.observedAtSec === 'number' && Number.isInteger(given.observedAtSec) && given.observedAtSec > 0;
  const hasVB = given.validBeforeSec !== undefined && given.validBeforeSec !== null;
  const validVB =
    hasVB && typeof given.validBeforeSec === 'number' && Number.isInteger(given.validBeforeSec) && given.validBeforeSec > 0;
  const hasAnsStored = given.answerStoredAtSec !== undefined && given.answerStoredAtSec !== null;
  const answerStoredSec = hasAnsStored ? given.answerStoredAtSec : given.usedAtSec;
  const validAnsStored =
    typeof answerStoredSec === 'number' && Number.isInteger(answerStoredSec) && answerStoredSec > 0;
  const hasIdStored = given.paymentIdStoredAtSec !== undefined && given.paymentIdStoredAtSec !== null;
  const paymentIdStoredSec = hasIdStored ? given.paymentIdStoredAtSec : given.usedAtSec;
  const validIdStored =
    typeof paymentIdStoredSec === 'number' && Number.isInteger(paymentIdStoredSec) && paymentIdStoredSec > 0;

  if (!validUsed) errors.push('missing_or_invalid_used_at_sec');
  if (!validObs) errors.push('missing_or_invalid_observed_at_sec');
  if (hasVB && !validVB) errors.push('invalid_valid_before_sec');
  if (hasAnsStored && !validAnsStored) errors.push('invalid_answer_stored_at_sec');
  if (hasIdStored && !validIdStored) errors.push('invalid_payment_id_stored_at_sec');
  if (validUsed && validObs && (given.usedAtSec as number) > (given.observedAtSec as number)) {
    errors.push('used_at_after_observed_at');
  }
  if (validUsed && validAnsStored && (answerStoredSec as number) < (given.usedAtSec as number)) {
    errors.push('answer_stored_before_used_at');
  }
  if (validObs && validAnsStored && (answerStoredSec as number) > (given.observedAtSec as number)) {
    errors.push('answer_stored_after_observed_at');
  }
  if (validUsed && validIdStored && (paymentIdStoredSec as number) > (given.usedAtSec as number)) {
    errors.push('payment_id_stored_after_used_at');
  }
  if (validObs && validIdStored && (paymentIdStoredSec as number) > (given.observedAtSec as number)) {
    errors.push('payment_id_stored_after_observed_at');
  }

  if (errors.length > 0) {
    return {
      chronologyValid: false,
      errors,
      profileMode,
      retentionHeader,
      bodyRetention,
      answerExpiresAtSec: null,
      paymentIdExpiresAtSec: null,
      usedPaymentStartSec: null,
      usedPaymentExpiresAtSec: null,
      answerRetained: false,
      identifierRetained: false,
      usedPaymentRetained: false,
      status: 409,
      code: 'payment_unknown',
      reason: 'invalid_retention_chronology',
      settlementVerdict: 'could_not_check',
      deliveryAvailable: false,
      newChallengeIssued: false,
    };
  }

  const usedAt = given.usedAtSec as number;
  const observedAt = given.observedAtSec as number;
  const usedPaymentStartSec =
    given.networkFamily === 'evm' && validVB ? Math.max(usedAt, given.validBeforeSec as number) : usedAt;
  const usedPaymentExpiresAtSec = usedPaymentStartSec + usedPaymentWin;
  const answerExpiresAtSec = hasId ? (answerStoredSec as number) + answerWin : null;
  const paymentIdExpiresAtSec = hasId ? (paymentIdStoredSec as number) + paymentIdWin : null;

  const usedPaymentRetained = observedAt <= usedPaymentExpiresAtSec;
  const identifierRetained = hasId && paymentIdExpiresAtSec !== null && observedAt <= paymentIdExpiresAtSec;
  const answerRetained =
    hasId && usedPaymentRetained && identifierRetained && answerExpiresAtSec !== null && observedAt <= answerExpiresAtSec;

  // Stage 3: Used-payment retention expired -> memory ended -> 409 payment_unknown / retention_expired -> could_not_check
  if (!usedPaymentRetained) {
    return {
      chronologyValid: true,
      errors: [],
      profileMode,
      retentionHeader,
      bodyRetention,
      answerExpiresAtSec,
      paymentIdExpiresAtSec,
      usedPaymentStartSec,
      usedPaymentExpiresAtSec,
      answerRetained: false,
      identifierRetained: false,
      usedPaymentRetained: false,
      status: 409,
      code: 'payment_unknown',
      reason: 'retention_expired',
      settlementVerdict: 'could_not_check',
      deliveryAvailable: false,
      newChallengeIssued: false,
    };
  }

  // Changed request under a retained payment/identifier NEVER serves stored answer
  if (!sameReq) {
    if (identifierRetained) {
      return {
        chronologyValid: true,
        errors: [],
        profileMode,
        retentionHeader,
        bodyRetention,
        answerExpiresAtSec,
        paymentIdExpiresAtSec,
        usedPaymentStartSec,
        usedPaymentExpiresAtSec,
        answerRetained,
        identifierRetained,
        usedPaymentRetained: true,
        status: 409,
        code: 'request_mismatch',
        reason: 'request_mismatch',
        settlementVerdict: 'settled',
        deliveryAvailable: false,
        newChallengeIssued: false,
      };
    }
    return {
      chronologyValid: true,
      errors: [],
      profileMode,
      retentionHeader,
      bodyRetention,
      answerExpiresAtSec,
      paymentIdExpiresAtSec,
      usedPaymentStartSec,
      usedPaymentExpiresAtSec,
      answerRetained: false,
      identifierRetained: false,
      usedPaymentRetained: true,
      status: 409,
      code: 'payment_already_used',
      reason: 'payment_already_used',
      settlementVerdict: 'settled',
      deliveryAvailable: false,
      newChallengeIssued: false,
    };
  }

  // Without payment identifier, answer & identifier caches are 0; used-payment retention still proves settled!
  if (!hasId) {
    return {
      chronologyValid: true,
      errors: [],
      profileMode,
      retentionHeader,
      bodyRetention,
      answerExpiresAtSec: null,
      paymentIdExpiresAtSec: null,
      usedPaymentStartSec,
      usedPaymentExpiresAtSec,
      answerRetained: false,
      identifierRetained: false,
      usedPaymentRetained: true,
      status: 409,
      code: 'payment_already_used',
      reason: 'payment_already_used',
      settlementVerdict: 'settled',
      deliveryAvailable: false,
      newChallengeIssued: false,
    };
  }

  // Stage 1: Within answer retention (same id, same payment, same request) -> 200 stored answer
  if (answerRetained) {
    return {
      chronologyValid: true,
      errors: [],
      profileMode,
      retentionHeader,
      bodyRetention,
      answerExpiresAtSec,
      paymentIdExpiresAtSec,
      usedPaymentStartSec,
      usedPaymentExpiresAtSec,
      answerRetained: true,
      identifierRetained: true,
      usedPaymentRetained: true,
      status: 200,
      code: null,
      reason: 'stored_answer',
      settlementVerdict: 'settled',
      deliveryAvailable: true,
      newChallengeIssued: false,
    };
  }

  // Stage 2: Answer expired, payment still retained
  // - Generic Agent OS profile: 202 reconciliationRequired (preserved separately)
  // - Fizzl three-stage profile:
  //   - When identifier is still retained -> 409 already_paid (settled, delivery unavailable)
  //   - When identifier expired earlier than EVM max(usedAt, validBefore) used-payment -> 409 payment_already_used (settled, delivery unavailable)
  if (profileMode === 'agent-os-202-reconciliation') {
    return {
      chronologyValid: true,
      errors: [],
      profileMode,
      retentionHeader,
      bodyRetention,
      answerExpiresAtSec,
      paymentIdExpiresAtSec,
      usedPaymentStartSec,
      usedPaymentExpiresAtSec,
      answerRetained: false,
      identifierRetained,
      usedPaymentRetained: true,
      status: 202,
      code: 'reconciliationRequired',
      reason: 'artifact_cache_expired',
      settlementVerdict: 'settled',
      deliveryAvailable: false,
      newChallengeIssued: false,
    };
  }

  if (identifierRetained) {
    return {
      chronologyValid: true,
      errors: [],
      profileMode,
      retentionHeader,
      bodyRetention,
      answerExpiresAtSec,
      paymentIdExpiresAtSec,
      usedPaymentStartSec,
      usedPaymentExpiresAtSec,
      answerRetained: false,
      identifierRetained: true,
      usedPaymentRetained: true,
      status: 409,
      code: 'already_paid',
      reason: 'answer_retention_expired',
      settlementVerdict: 'settled',
      deliveryAvailable: false,
      newChallengeIssued: false,
    };
  }

  return {
    chronologyValid: true,
    errors: [],
    profileMode,
    retentionHeader,
    bodyRetention,
    answerExpiresAtSec,
    paymentIdExpiresAtSec,
    usedPaymentStartSec,
    usedPaymentExpiresAtSec,
    answerRetained: false,
    identifierRetained: false,
    usedPaymentRetained: true,
    status: 409,
    code: 'payment_already_used',
    reason: 'identifier_retention_expired_payment_retained',
    settlementVerdict: 'settled',
    deliveryAvailable: false,
    newChallengeIssued: false,
  };
}

export type ClientSettlementVerdict = 'settled' | 'proven_not_settled' | 'could_not_check';
export type ClientBudgetAction =
  | 'reject_unpersisted'
  | 'keep_locked'
  | 'convert_to_spend_once'
  | 'keep_accounted_spend_once'
  | 'release_reservation'
  | 'keep_released_once';
export type ClientAuthoritativeSource =
  | 'none'
  | 'authenticated_resolver'
  | 'eip3009_chain'
  | 'resolver_and_eip3009_chain'
  | 'persisted_receipt'
  | 'persisted_non_settlement_proof';

const TRUSTED_RESOLVER_ENDPOINT_RE =
  /^(?:https:\/\/[^\s/$.?#]\S+|http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/\S*)$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const EQUIVALENT_TX_REF_RE = /^(?:0x[0-9a-fA-F]{64}|tx:ccd:(?:testnet|mainnet):[0-9a-f]{64}#0)$/;

export interface EquivalentPaymentProof {
  kind?: 'signed_settlement_receipt' | 'finalized_tx_binding' | string | null;
  paymentIdentifier?: string | null;
  requestDigest?: string | null;
  txRef?: string | null;
  verifiedForCaller?: boolean | null;
}

export interface ChainEvidenceAttribution {
  queriedNetwork: string;
  queriedToken: string;
  queriedAuthorizer: string;
  queriedNonce: string;
  blockTag: 'finalized';
  observedBlockHeight: number;
  blockHash: string;
  blockTimeSec: number;
}

export interface PersistedClientEvidenceRecord {
  verifiedAtSec: number | null;
  source: ClientAuthoritativeSource;
  chainEvidenceAttribution?: ChainEvidenceAttribution | null;
}

export interface ClientLedgerTransitionInput {
  preTransmitPersisted?: boolean | null;
  recoveryIdentity?: string | null;
  paymentIdentifier?: string | null;
  requestDigest?: string | null;
  authorizationDigest?: string | null;
  reservedAmountMicroUnits?: string | null;
  resolverEndpoint?: string | null;
  priorLedgerState?: 'none' | 'pending' | 'settled' | 'proven_not_settled' | 'could_not_check' | string;
  priorDeliveryState?: 'delivered' | 'delivery_unavailable' | 'reconciliation_required' | 'unknown' | 'none';
  confirmedReceiptPresent?: boolean;
  priorAccountedSpendCount?: number;
  priorChainEvidenceAttribution?: ChainEvidenceAttribution | null;
  callerEntitled?: boolean;
  validBeforeExpiredByClockOnly?: boolean;
  boundAuthorization?: PersistedEip3009AuthorizationIdentity | null;
  resolverResponse?: {
    queriedEndpoint?: string | null;
    authenticatedForCaller?: boolean | null;
    httpStatus?: number | null;
    code?: string | null;
    reason?: string | null;
    transportError?: 'unavailable' | 'timeout' | 'malformed' | 'missing_record' | 'expired_challenge' | null;
    paymentIdentifier?: string | null;
    requestDigest?: string | null;
    authorizationDigest?: string | null;
    equivalentPaymentProof?: EquivalentPaymentProof | null;
  } | null;
  eip3009Fixture?: Eip3009Fixture | null;
}

export interface ClientLedgerTransitionResult {
  transmissionPermitted: boolean;
  receiptFirstApplied: boolean;
  downgradePrevented: boolean;
  opaque404Preserved: boolean;
  settlementVerdict: ClientSettlementVerdict;
  deliveryState: 'delivered' | 'delivery_unavailable' | 'reconciliation_required' | 'unknown' | 'none';
  budgetAction: ClientBudgetAction;
  budgetHeadroomReleased: boolean;
  accountedSpendCount: number;
  authoritativeSource: ClientAuthoritativeSource;
  chainEvidenceAttribution: ChainEvidenceAttribution | null;
  autoRepayAllowed: false;
  freshAuthorizationAllowed: false;
  duplicateExecutionAllowed: false;
  findings: string[];
}

function hasAuthenticatedPaymentAssociation(
  r: NonNullable<ClientLedgerTransitionInput['resolverResponse']>,
  given: Pick<ClientLedgerTransitionInput, 'paymentIdentifier' | 'requestDigest' | 'authorizationDigest'>,
): boolean {
  if (r.paymentIdentifier !== given.paymentIdentifier || r.requestDigest !== given.requestDigest) {
    return false;
  }
  const hasAuthDig = r.authorizationDigest !== undefined && r.authorizationDigest !== null;
  if (hasAuthDig) {
    if (
      typeof r.authorizationDigest !== 'string' ||
      !SHA256_DIGEST_RE.test(r.authorizationDigest) ||
      r.authorizationDigest !== given.authorizationDigest
    ) {
      return false;
    }
    return true;
  }
  const proof = r.equivalentPaymentProof;
  if (!proof || typeof proof !== 'object') {
    return false;
  }
  return (
    (proof.kind === 'signed_settlement_receipt' || proof.kind === 'finalized_tx_binding') &&
    proof.verifiedForCaller === true &&
    proof.paymentIdentifier === given.paymentIdentifier &&
    proof.requestDigest === given.requestDigest &&
    typeof proof.txRef === 'string' &&
    EQUIVALENT_TX_REF_RE.test(proof.txRef)
  );
}

function validateClientLedgerPreTransmitFields(params: {
  recoveryIdentity?: unknown;
  paymentIdentifier?: unknown;
  requestDigest?: unknown;
  authorizationDigest?: unknown;
  reservedAmountMicroUnits?: unknown;
  resolverEndpoint?: unknown;
}): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (typeof params.recoveryIdentity !== 'string' || params.recoveryIdentity.trim().length === 0) {
    errors.push('missing_or_empty_recovery_identity');
  }
  if (typeof params.paymentIdentifier !== 'string' || !isValidPaymentIdentifier(params.paymentIdentifier)) {
    errors.push('invalid_payment_identifier');
  }
  if (typeof params.requestDigest !== 'string' || !SHA256_DIGEST_RE.test(params.requestDigest)) {
    errors.push('invalid_request_digest');
  }
  if (typeof params.authorizationDigest !== 'string' || !SHA256_DIGEST_RE.test(params.authorizationDigest)) {
    errors.push('invalid_authorization_digest');
  }
  if (typeof params.reservedAmountMicroUnits !== 'string' || !/^[1-9]\d*$/.test(params.reservedAmountMicroUnits.trim())) {
    errors.push('invalid_reserved_amount');
  }
  if (typeof params.resolverEndpoint !== 'string' || !TRUSTED_RESOLVER_ENDPOINT_RE.test(params.resolverEndpoint.trim())) {
    errors.push('untrusted_resolver_endpoint');
  }
  return { ok: errors.length === 0, errors };
}

export function verifyReservationAuthorizationAssociation(
  bound: PersistedEip3009AuthorizationIdentity | null | undefined,
  supplied: Eip3009Fixture['authorization'] | null | undefined,
): boolean {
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

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;

export function verifyEip3009ChainQueryIdentity(
  bound: PersistedEip3009AuthorizationIdentity | null | undefined,
  chainRead: Eip3009Fixture['chainRead'] | null | undefined,
  requireExplicit = true,
): {
  ok: boolean;
  explicitFieldsPresent: boolean;
  reason?: string;
  queriedIdentity?: {
    queriedNetwork: string;
    queriedToken: string;
    queriedAuthorizer: string;
    queriedNonce: string;
  };
} {
  if (!bound || !chainRead) {
    return { ok: false, explicitFieldsPresent: false, reason: 'missing_bound_authorization_or_chain_read' };
  }
  if (chainRead.ambiguousQueryIdentity === true) {
    return { ok: false, explicitFieldsPresent: true, reason: 'ambiguous_chain_query_identity' };
  }
  const anyExplicit =
    chainRead.queriedNetwork !== undefined ||
    chainRead.queriedToken !== undefined ||
    chainRead.queriedAuthorizer !== undefined ||
    chainRead.queriedNonce !== undefined;

  if (!requireExplicit && !anyExplicit) {
    return { ok: true, explicitFieldsPresent: false };
  }

  const qNet = chainRead.queriedNetwork;
  const qTok = chainRead.queriedToken;
  const qAuth = chainRead.queriedAuthorizer;
  const qNonce = chainRead.queriedNonce;

  if (typeof qNet !== 'string' || qNet.trim().length === 0) {
    return { ok: false, explicitFieldsPresent: anyExplicit, reason: 'missing_or_invalid_queried_network' };
  }
  if (typeof qTok !== 'string' || !EVM_ADDRESS_RE.test(qTok.trim())) {
    return { ok: false, explicitFieldsPresent: anyExplicit, reason: 'missing_or_invalid_queried_token' };
  }
  if (typeof qAuth !== 'string' || !EVM_ADDRESS_RE.test(qAuth.trim())) {
    return { ok: false, explicitFieldsPresent: anyExplicit, reason: 'missing_or_invalid_queried_authorizer' };
  }
  if (typeof qNonce !== 'string' || !HEX_BYTES32_RE.test(qNonce.trim())) {
    return { ok: false, explicitFieldsPresent: anyExplicit, reason: 'missing_or_invalid_queried_nonce' };
  }

  if (
    qNet.trim().toLowerCase() !== bound.network.trim().toLowerCase() ||
    qTok.trim().toLowerCase() !== bound.token.trim().toLowerCase() ||
    qAuth.trim().toLowerCase() !== bound.from.trim().toLowerCase() ||
    qNonce.trim().toLowerCase() !== bound.nonce.trim().toLowerCase()
  ) {
    return { ok: false, explicitFieldsPresent: true, reason: 'mismatched_chain_query_identity' };
  }

  return {
    ok: true,
    explicitFieldsPresent: true,
    queriedIdentity: {
      queriedNetwork: qNet.trim(),
      queriedToken: qTok.trim(),
      queriedAuthorizer: qAuth.trim(),
      queriedNonce: qNonce.trim(),
    },
  };
}

export function evaluateClientRecoveryLedgerTransition(
  given: ClientLedgerTransitionInput,
  options: { allowSealedLegacyImplicitChainQueryIdentity?: boolean } = {},
): ClientLedgerTransitionResult {
  const findings: string[] = [];
  const requireExplicitChainQueryIdentity = options.allowSealedLegacyImplicitChainQueryIdentity !== true;

  const fieldCheck = validateClientLedgerPreTransmitFields(given);
  const preTransmitComplete = given.preTransmitPersisted === true && fieldCheck.ok;

  if (!preTransmitComplete) {
    findings.push('pre_transmit_atomic_persistence_incomplete', ...fieldCheck.errors);
    return {
      transmissionPermitted: false,
      receiptFirstApplied: false,
      downgradePrevented: false,
      opaque404Preserved: false,
      settlementVerdict: 'could_not_check',
      deliveryState: 'none',
      budgetAction: 'reject_unpersisted',
      budgetHeadroomReleased: false,
      accountedSpendCount: 0,
      authoritativeSource: 'none',
      chainEvidenceAttribution: null,
      autoRepayAllowed: false,
      freshAuthorizationAllowed: false,
      duplicateExecutionAllowed: false,
      findings,
    };
  }

  // Unauthorized recovery caller MUST receive opaque 404 and NEVER alter settlement or release budget!
  if (given.callerEntitled === false) {
    const isOpaque404 =
      given.resolverResponse?.httpStatus === 404 &&
      (given.resolverResponse.code === null ||
        given.resolverResponse.code === undefined ||
        given.resolverResponse.code === 'recovery_not_found');
    findings.push(
      isOpaque404
        ? 'unauthorized_recovery_opaque_404_preserved_without_settlement_inference'
        : 'unauthorized_recovery_violated_opaque_404_protection',
    );
    return {
      transmissionPermitted: true,
      receiptFirstApplied: false,
      downgradePrevented: false,
      opaque404Preserved: isOpaque404,
      settlementVerdict: 'could_not_check',
      deliveryState: 'none',
      budgetAction: 'keep_locked',
      budgetHeadroomReleased: false,
      accountedSpendCount: 0,
      authoritativeSource: 'none',
      chainEvidenceAttribution: null,
      autoRepayAllowed: false,
      freshAuthorizationAllowed: false,
      duplicateExecutionAllowed: false,
      findings,
    };
  }

  const preservedPriorAttribution = given.priorChainEvidenceAttribution
    ? deepCloneJson(given.priorChainEvidenceAttribution)
    : null;

  // Terminal-record-first reconciliation for authoritative proven_not_settled:
  // NEVER downgrade back to could_not_check, NEVER re-lock released headroom, NEVER double-release!
  if (given.priorLedgerState === 'proven_not_settled') {
    const r = given.resolverResponse;
    const hasLaterInconclusiveProbe =
      (r !== undefined && r !== null) ||
      (given.eip3009Fixture !== undefined && given.eip3009Fixture !== null);
    if (hasLaterInconclusiveProbe) {
      findings.push('terminal_proven_not_settled_preserved_without_relock_or_double_release');
    }
    return {
      transmissionPermitted: true,
      receiptFirstApplied: true,
      downgradePrevented: hasLaterInconclusiveProbe,
      opaque404Preserved: false,
      settlementVerdict: 'proven_not_settled',
      deliveryState: 'none',
      budgetAction: 'keep_released_once',
      budgetHeadroomReleased: false,
      accountedSpendCount: 0,
      authoritativeSource: 'persisted_non_settlement_proof',
      chainEvidenceAttribution: preservedPriorAttribution,
      autoRepayAllowed: false,
      freshAuthorizationAllowed: false,
      duplicateExecutionAllowed: false,
      findings,
    };
  }

  // Receipt-first reconciliation: previously confirmed settlement NEVER downgrades and NEVER double-counts spend!
  const alreadySettled = given.priorLedgerState === 'settled' || given.confirmedReceiptPresent === true;
  if (alreadySettled) {
    const r = given.resolverResponse;
    const laterLookupFailedOrUncertain =
      r !== undefined &&
      r !== null &&
      (r.transportError !== undefined && r.transportError !== null
        ? true
        : r.httpStatus === 404 ||
          r.httpStatus === 410 ||
          r.httpStatus === 503 ||
          r.httpStatus === 502 ||
          r.httpStatus === 500 ||
          r.code === 'payment_unknown' ||
          r.reason === 'retention_expired');
    if (laterLookupFailedOrUncertain) {
      findings.push('receipt_first_preserved_settled_despite_later_unavailable_or_expired_resolver');
    }
    const verifiedDelivered200 =
      r !== undefined &&
      r !== null &&
      !r.transportError &&
      typeof r.queriedEndpoint === 'string' &&
      r.queriedEndpoint.trim() === (given.resolverEndpoint as string).trim() &&
      r.authenticatedForCaller === true &&
      hasAuthenticatedPaymentAssociation(r, given) &&
      r.httpStatus === 200 &&
      (r.code === undefined || r.code === null || r.code === '' || r.code === 'stored_answer') &&
      (r.reason === undefined ||
        r.reason === null ||
        r.reason === '' ||
        r.reason === 'stored_answer' ||
        r.reason === 'replayed_stored_artifact');
    const resolvedDelivery =
      given.priorDeliveryState === 'delivered' || verifiedDelivered200 ? 'delivered' : 'delivery_unavailable';
    return {
      transmissionPermitted: true,
      receiptFirstApplied: true,
      downgradePrevented: laterLookupFailedOrUncertain,
      opaque404Preserved: false,
      settlementVerdict: 'settled',
      deliveryState: resolvedDelivery,
      budgetAction: 'keep_accounted_spend_once',
      budgetHeadroomReleased: false,
      accountedSpendCount: 1,
      authoritativeSource: 'persisted_receipt',
      chainEvidenceAttribution: preservedPriorAttribution,
      autoRepayAllowed: false,
      freshAuthorizationAllowed: false,
      duplicateExecutionAllowed: false,
      findings,
    };
  }

  // Evaluate resolver response (if supplied)
  let resolverVerdict: ClientSettlementVerdict | null = null;
  let resolverDelivery: ClientLedgerTransitionResult['deliveryState'] = 'unknown';
  if (given.resolverResponse !== undefined && given.resolverResponse !== null) {
    const r = given.resolverResponse;
    const endpointMatches =
      typeof r.queriedEndpoint === 'string' &&
      r.queriedEndpoint.trim() === (given.resolverEndpoint as string).trim();
    const isAuthed = r.authenticatedForCaller === true;
    const bindingsMatch = hasAuthenticatedPaymentAssociation(r, given);

    if (!endpointMatches) {
      findings.push('untrusted_resolver_endpoint_mismatch');
      resolverVerdict = 'could_not_check';
    } else if (r.transportError) {
      findings.push(`resolver_transport_or_payload_${r.transportError}`);
      resolverVerdict = 'could_not_check';
    } else if (!isAuthed) {
      findings.push('unauthenticated_resolver_response_rejected');
      resolverVerdict = 'could_not_check';
    } else if (r.httpStatus === 404 || r.httpStatus === 410) {
      findings.push(`bare_${r.httpStatus}_never_proves_not_settled`);
      resolverVerdict = 'could_not_check';
    } else if (r.httpStatus === 402 || r.httpStatus === 500 || r.httpStatus === 502 || r.httpStatus === 503) {
      findings.push(`resolver_status_${r.httpStatus}_retains_uncertainty`);
      resolverVerdict = 'could_not_check';
    } else if (
      r.httpStatus === 409 &&
      (r.code === 'payment_unknown' ||
        r.code === 'payment_in_use' ||
        r.code === 'operation_in_flight' ||
        r.code === 'duplicate_settlement' ||
        r.code === 'already_executed' ||
        r.reason === 'retention_expired' ||
        r.reason === 'settlement_unclear' ||
        r.reason === 'used_on_chain' ||
        r.reason === 'duplicate_settlement' ||
        r.reason === 'already_executed')
    ) {
      findings.push(`resolver_409_${r.reason ?? r.code}_retains_uncertainty`);
      resolverVerdict = 'could_not_check';
    } else if (!bindingsMatch) {
      findings.push('resolver_response_payment_association_missing_or_mismatched');
      resolverVerdict = 'could_not_check';
    } else if (
      r.httpStatus === 200 &&
      (r.code === undefined || r.code === null || r.code === '' || r.code === 'stored_answer') &&
      (r.reason === undefined ||
        r.reason === null ||
        r.reason === '' ||
        r.reason === 'stored_answer' ||
        r.reason === 'replayed_stored_artifact')
    ) {
      resolverVerdict = 'settled';
      resolverDelivery = 'delivered';
    } else if (r.httpStatus === 409 && (r.code === 'already_paid' || r.code === 'payment_already_used')) {
      resolverVerdict = 'settled';
      resolverDelivery = 'delivery_unavailable';
    } else if (r.httpStatus === 202 && r.code === 'reconciliationRequired') {
      resolverVerdict = 'settled';
      resolverDelivery = 'reconciliation_required';
    } else {
      findings.push('unrecognized_resolver_response_retains_uncertainty');
      resolverVerdict = 'could_not_check';
    }
  }

  // Expiry of validBefore or challenge alone without authoritative finalized chain proof NEVER establishes proven_not_settled
  if (given.validBeforeExpiredByClockOnly === true && !given.eip3009Fixture) {
    findings.push('valid_before_expiry_alone_never_proves_not_settled');
  }

  // Evaluate EIP-3009 chain evidence (when supplied)
  // Requires:
  //  - Explicit same-finalized-block binding (#8058881237): both block.timestamp (chainClock)
  //    and authorizationState (chainRead) MUST carry blockTag='finalized' and matching block height & hash!
  //  - Explicit queried (network, token, authorizer, nonce) identity binding (#8062518297) independently
  //    verified against boundAuthorization so reading a replacement nonce under a shared payment identifier
  //    can NEVER resolve the original authorization as proven_not_settled!
  let chainVerdict: ClientSettlementVerdict | null = null;
  let verifiedChainAttribution: ChainEvidenceAttribution | null = null;
  if (given.eip3009Fixture !== undefined && given.eip3009Fixture !== null) {
    const fx = given.eip3009Fixture;
    const sameFinalizedBlockBound =
      fx.chainClock?.blockTag === 'finalized' &&
      fx.chainRead?.blockTag === 'finalized' &&
      Number.isInteger(fx.chainClock?.observedBlockHeight) &&
      fx.chainClock.observedBlockHeight > 0 &&
      Number.isInteger(fx.chainRead?.observedBlockHeight) &&
      fx.chainRead.observedBlockHeight === fx.chainClock.observedBlockHeight &&
      Number.isInteger(fx.chainClock?.blockTimeSec) &&
      fx.chainClock.blockTimeSec > 0 &&
      typeof fx.chainClock?.blockHash === 'string' &&
      typeof fx.chainRead?.blockHash === 'string' &&
      /^0x[0-9a-fA-F]{64}$/.test(fx.chainClock.blockHash) &&
      /^0x[0-9a-fA-F]{64}$/.test(fx.chainRead.blockHash) &&
      fx.chainClock.blockHash.toLowerCase() === fx.chainRead.blockHash.toLowerCase();

    const queryIdentityCheck = verifyEip3009ChainQueryIdentity(
      given.boundAuthorization,
      fx.chainRead,
      requireExplicitChainQueryIdentity,
    );

    if (
      !given.boundAuthorization ||
      !verifyReservationAuthorizationAssociation(given.boundAuthorization, fx.authorization)
    ) {
      findings.push('eip3009_authorization_association_mismatch');
      chainVerdict = 'could_not_check';
    } else if (!queryIdentityCheck.ok) {
      findings.push(`eip3009_chain_query_identity_${queryIdentityCheck.reason ?? 'invalid'}`);
      chainVerdict = 'could_not_check';
    } else if (!sameFinalizedBlockBound) {
      findings.push('eip3009_missing_or_mismatched_same_finalized_block_binding');
      chainVerdict = 'could_not_check';
    } else {
      const dec = evaluateEip3009Uncertainty(fx);
      const attribution: ChainEvidenceAttribution | null = queryIdentityCheck.queriedIdentity
        ? {
            queriedNetwork: queryIdentityCheck.queriedIdentity.queriedNetwork,
            queriedToken: queryIdentityCheck.queriedIdentity.queriedToken,
            queriedAuthorizer: queryIdentityCheck.queriedIdentity.queriedAuthorizer,
            queriedNonce: queryIdentityCheck.queriedIdentity.queriedNonce,
            blockTag: 'finalized',
            observedBlockHeight: fx.chainClock.observedBlockHeight,
            blockHash: fx.chainClock.blockHash as string,
            blockTimeSec: fx.chainClock.blockTimeSec,
          }
        : null;
      if (dec.settlementState === 'confirmed_settled') {
        chainVerdict = 'settled';
        verifiedChainAttribution = attribution;
      } else if (
        dec.eligibleForRelease === true &&
        (dec.settlementState === 'confirmed_unused_expired' || dec.settlementState === 'confirmed_canceled')
      ) {
        chainVerdict = 'proven_not_settled';
        verifiedChainAttribution = attribution;
      } else {
        findings.push(`eip3009_${dec.settlementState}_retains_uncertainty`);
        chainVerdict = 'could_not_check';
      }
    }
  }

  // Contradiction check: resolver claims settled while chain proves not settled -> fail closed!
  if (resolverVerdict === 'settled' && chainVerdict === 'proven_not_settled') {
    findings.push('contradictory_resolver_settled_vs_chain_proven_not_settled');
    return {
      transmissionPermitted: true,
      receiptFirstApplied: false,
      downgradePrevented: false,
      opaque404Preserved: false,
      settlementVerdict: 'could_not_check',
      deliveryState: 'unknown',
      budgetAction: 'keep_locked',
      budgetHeadroomReleased: false,
      accountedSpendCount: 0,
      authoritativeSource: 'none',
      chainEvidenceAttribution: null,
      autoRepayAllowed: false,
      freshAuthorizationAllowed: false,
      duplicateExecutionAllowed: false,
      findings,
    };
  }

  // Authoritative chain proof of non-settlement (e.g., finalized authorizationState=false strictly past validBefore or finalized AuthorizationCanceled)
  if (chainVerdict === 'proven_not_settled') {
    return {
      transmissionPermitted: true,
      receiptFirstApplied: false,
      downgradePrevented: false,
      opaque404Preserved: false,
      settlementVerdict: 'proven_not_settled',
      deliveryState: 'none',
      budgetAction: 'release_reservation',
      budgetHeadroomReleased: true,
      accountedSpendCount: 0,
      authoritativeSource: 'eip3009_chain',
      chainEvidenceAttribution: verifiedChainAttribution,
      autoRepayAllowed: false,
      freshAuthorizationAllowed: false,
      duplicateExecutionAllowed: false,
      findings,
    };
  }

  // Confirmed settlement (either via authoritative chain AuthorizationUsed matching terms, or authenticated & bound resolver)
  if (chainVerdict === 'settled' || resolverVerdict === 'settled') {
    const authoritativeSource: ClientAuthoritativeSource =
      chainVerdict === 'settled' && resolverVerdict === 'settled'
        ? 'resolver_and_eip3009_chain'
        : chainVerdict === 'settled'
          ? 'eip3009_chain'
          : 'authenticated_resolver';
    return {
      transmissionPermitted: true,
      receiptFirstApplied: false,
      downgradePrevented: false,
      opaque404Preserved: false,
      settlementVerdict: 'settled',
      deliveryState: resolverVerdict === 'settled' ? resolverDelivery : 'delivery_unavailable',
      budgetAction: 'convert_to_spend_once',
      budgetHeadroomReleased: false,
      accountedSpendCount: 1,
      authoritativeSource,
      chainEvidenceAttribution: chainVerdict === 'settled' ? verifiedChainAttribution : null,
      autoRepayAllowed: false,
      freshAuthorizationAllowed: false,
      duplicateExecutionAllowed: false,
      findings,
    };
  }

  // Default fail-closed uncertainty: retain locked budget reservation, 0 auto-repay, 0 fresh authorization
  return {
    transmissionPermitted: true,
    receiptFirstApplied: false,
    downgradePrevented: false,
    opaque404Preserved: false,
    settlementVerdict: 'could_not_check',
    deliveryState: 'unknown',
    budgetAction: 'keep_locked',
    budgetHeadroomReleased: false,
    accountedSpendCount: 0,
    authoritativeSource: 'none',
    chainEvidenceAttribution: null,
    autoRepayAllowed: false,
    freshAuthorizationAllowed: false,
    duplicateExecutionAllowed: false,
    findings,
  };
}

export interface DuplicateSettlementControlInput {
  facilitatorError?: 'duplicate_settlement' | 'already_executed' | 'none' | string | null;
  replayedPublicSettledTx?: boolean;
  hasValidPaymentIdentifier?: boolean;
  callerEntitled?: boolean;
  sameRequestBinding?: boolean;
  merchantSavedAnswerBound?: boolean;
  requestBodyBytes?: number | null;
  maxRequestBodyBytes?: number | null;
}

export interface DuplicateSettlementControlResult {
  httpStatus: number;
  code: string | null;
  entitlementEstablished: boolean;
  savedAnswerAuthorized: boolean;
  opaque404Preserved: boolean;
  settlementAttemptsAllowed: number;
  handlerExecutionsAllowed: number;
  settlementVerdict: ClientSettlementVerdict;
  autoRepayAllowed: false;
  findings: string[];
}

/**
 * Portable negative-control evaluator for Yannick #8063467509 / sui-x402#17:
 *  - Pre-payment body-size limit rejects oversized requests with 413, 0 settlement attempts, 0 handler executions.
 *  - `duplicate_settlement` and `already_executed` alone NEVER establish buyer entitlement or authorize
 *    saved-answer retrieval (even alongside a replayed public settled tx/signature).
 *  - Only an entitled buyer presenting a valid bound payment identifier + matching canonical request binding
 *    against a merchant-persisted saved answer may retrieve the saved answer (200, 0 extra settlement/execution).
 */
export function evaluateDuplicateSettlementAndBodyLimitControl(
  given: DuplicateSettlementControlInput,
): DuplicateSettlementControlResult {
  const findings: string[] = [];
  const bodyBytes = typeof given.requestBodyBytes === 'number' ? given.requestBodyBytes : 0;
  const maxBytes =
    typeof given.maxRequestBodyBytes === 'number' && Number.isInteger(given.maxRequestBodyBytes) && given.maxRequestBodyBytes > 0
      ? given.maxRequestBodyBytes
      : DEFAULT_MAX_REQUEST_BODY_BYTES;

  if (bodyBytes > maxBytes) {
    findings.push('pre_payment_request_body_too_large_rejected_before_settlement_and_handler');
    return {
      httpStatus: 413,
      code: 'request_body_too_large',
      entitlementEstablished: false,
      savedAnswerAuthorized: false,
      opaque404Preserved: false,
      settlementAttemptsAllowed: 0,
      handlerExecutionsAllowed: 0,
      settlementVerdict: 'could_not_check',
      autoRepayAllowed: false,
      findings,
    };
  }

  const facErr = given.facilitatorError ?? 'none';
  if (facErr === 'duplicate_settlement' || facErr === 'already_executed') {
    findings.push(`facilitator_${facErr}_alone_never_proves_buyer_entitlement`);
  }

  if (given.hasValidPaymentIdentifier !== true || given.callerEntitled !== true) {
    findings.push('opaque_404_preserved_without_entitlement_or_saved_answer_disclosure');
    return {
      httpStatus: 404,
      code: 'recovery_not_found',
      entitlementEstablished: false,
      savedAnswerAuthorized: false,
      opaque404Preserved: true,
      settlementAttemptsAllowed: 0,
      handlerExecutionsAllowed: 0,
      settlementVerdict: 'could_not_check',
      autoRepayAllowed: false,
      findings,
    };
  }

  if (given.sameRequestBinding !== true) {
    findings.push('changed_request_binding_rejected_409_request_mismatch');
    return {
      httpStatus: 409,
      code: 'request_mismatch',
      entitlementEstablished: false,
      savedAnswerAuthorized: false,
      opaque404Preserved: false,
      settlementAttemptsAllowed: 0,
      handlerExecutionsAllowed: 0,
      settlementVerdict: 'could_not_check',
      autoRepayAllowed: false,
      findings,
    };
  }

  if (given.merchantSavedAnswerBound !== true) {
    findings.push('facilitator_error_without_merchant_bound_entitlement_retains_uncertainty');
    return {
      httpStatus: facErr === 'already_executed' ? 402 : 409,
      code: facErr === 'none' ? 'payment_unknown' : String(facErr),
      entitlementEstablished: false,
      savedAnswerAuthorized: false,
      opaque404Preserved: false,
      settlementAttemptsAllowed: 0,
      handlerExecutionsAllowed: 0,
      settlementVerdict: 'could_not_check',
      autoRepayAllowed: false,
      findings,
    };
  }

  return {
    httpStatus: 200,
    code: 'stored_answer',
    entitlementEstablished: true,
    savedAnswerAuthorized: true,
    opaque404Preserved: false,
    settlementAttemptsAllowed: 0,
    handlerExecutionsAllowed: 0,
    settlementVerdict: 'settled',
    autoRepayAllowed: false,
    findings,
  };
}

export interface PersistedClientLedgerEntry {
  paymentIdentifier: string;
  operationId: string;
  recoveryIdentity: string;
  requestDigest: string;
  authorizationDigest: string;
  boundAuthorization: PersistedEip3009AuthorizationIdentity | null;
  reservedAmountMicroUnits: string;
  resolverEndpoint: string;
  state: 'pending' | ClientSettlementVerdict;
  deliveryState: ClientLedgerTransitionResult['deliveryState'];
  budgetState: 'locked_pending' | 'converted_to_spend' | 'released_proven_not_settled';
  accountedSpendCount: number;
  confirmedReceipt: PersistedClientEvidenceRecord | null;
  nonSettlementProof?: PersistedClientEvidenceRecord | null;
  reconciliationCount: number;
}

export interface PersistedClientLedgerSnapshot {
  version: 6;
  revision: number;
  budgetTotalMicroUnits: string;
  entries: PersistedClientLedgerEntry[];
}

export interface LedgerLockMetadata {
  version: 1;
  token: string;
  pid: number;
  hostname: string;
  acquiredAtMs: number;
  linuxProcStartTime?: string;
}

export interface ClientLedgerDebugHooks {
  beforeRename?: (tmpPath: string, lockPath: string, token: string) => void;
  afterRenameBeforeUnlock?: (lockPath: string, token: string) => void;
}

const CLIENT_LEDGER_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const CLIENT_LEDGER_INFLIGHT_BY_KEY = new Map<string, Promise<ClientLedgerTransitionResult>>();
let clientLedgerTmpSeq = 0;

function sleepSyncMs(ms: number): void {
  Atomics.wait(CLIENT_LEDGER_SLEEP_BUF, 0, 0, ms);
}

function readLinuxProcStat(pid: number): { state: string; startTime: string } | null {
  if (process.platform !== 'linux') return null;
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = raw.lastIndexOf(')');
    if (closeParen < 0) return null;
    const fields = raw
      .slice(closeParen + 1)
      .trim()
      .split(/\s+/);
    if (fields.length < 20) return null;
    return { state: fields[0], startTime: fields[19] };
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number, expectedLinuxStartTime?: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') return false;
    // EPERM indicates the process exists under another privilege context -> treat as ALIVE!
    return true;
  }
  // On Linux, an unreaped zombie process still responds to kill(pid, 0), and recycled PIDs have a different starttime.
  if (process.platform === 'linux') {
    const stat = readLinuxProcStat(pid);
    if (stat !== null) {
      if (stat.state === 'Z' || stat.state === 'X') return false;
      if (expectedLinuxStartTime && stat.startTime !== expectedLinuxStartTime) return false;
    } else {
      try {
        const status = readFileSync(`/proc/${pid}/status`, 'utf8');
        if (/^State:\s+Z\b/m.test(status)) {
          return false;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
      }
    }
  }
  return true;
}

export function readLedgerLockMetadata(lockPath: string): LedgerLockMetadata | null {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LedgerLockMetadata>;
    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.token === 'string' &&
      parsed.token.length >= 16 &&
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.hostname === 'string' &&
      parsed.hostname.length > 0 &&
      typeof parsed.acquiredAtMs === 'number' &&
      Number.isFinite(parsed.acquiredAtMs) &&
      (parsed.linuxProcStartTime === undefined ||
        (typeof parsed.linuxProcStartTime === 'string' && /^\d+$/.test(parsed.linuxProcStartTime)))
    ) {
      return parsed as LedgerLockMetadata;
    }
    return null;
  } catch {
    return null;
  }
}

function tryAcquireAtomicLockFile(lockPath: string, meta: LedgerLockMetadata): { acquired: boolean; errorCode?: string } {
  const payload = JSON.stringify(meta) + '\n';
  const stagePath = `${lockPath}.stage.${process.pid}.${meta.token}`;
  let stageFd: number | null = null;
  try {
    stageFd = openSync(stagePath, 'wx');
    writeSync(stageFd, payload);
    fsyncSync(stageFd);
    closeSync(stageFd);
    stageFd = null;
    try {
      linkSync(stagePath, lockPath);
      return { acquired: true };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOTSUP' || code === 'EXDEV') {
        // Fallback only on filesystems that lack hard links
        let directFd: number | null = null;
        try {
          directFd = openSync(lockPath, 'wx');
          writeSync(directFd, payload);
          fsyncSync(directFd);
          closeSync(directFd);
          directFd = null;
          return { acquired: true };
        } catch (directErr) {
          if (directFd !== null) {
            try {
              closeSync(directFd);
            } catch {
              // ignore
            }
          }
          return { acquired: false, errorCode: (directErr as NodeJS.ErrnoException)?.code };
        }
      }
      return { acquired: false, errorCode: code };
    }
  } finally {
    if (stageFd !== null) {
      try {
        closeSync(stageFd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(stagePath);
    } catch {
      // ignore if already removed
    }
  }
}

function releaseOwnedLockFile(lockPath: string, expectedToken: string): void {
  const current = readLedgerLockMetadata(lockPath);
  if (current !== null && current.token === expectedToken && current.pid === process.pid) {
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore ENOENT
    }
  }
}

function sweepOrphanedArtifactsForDeadPid(resolvedFilePath: string, lockPath: string, deadPid: number): void {
  try {
    const dir = dirname(resolvedFilePath);
    const tmpPrefix = `${basename(resolvedFilePath)}.tmp.${deadPid}.`;
    const stagePrefix = `${basename(lockPath)}.stage.${deadPid}.`;
    const reclaimPrefix = `${basename(lockPath)}.reclaim.`;
    for (const name of readdirSync(dir)) {
      if (name.startsWith(tmpPrefix) || name.startsWith(stagePrefix)) {
        try {
          unlinkSync(joinPath(dir, name));
        } catch {
          // ignore cleanup race
        }
      } else if (name.startsWith(reclaimPrefix)) {
        const full = joinPath(dir, name);
        const meta = readLedgerLockMetadata(full);
        if (meta !== null && meta.pid === deadPid && !isProcessAlive(meta.pid, meta.linuxProcStartTime)) {
          try {
            unlinkSync(full);
          } catch {
            // ignore cleanup race
          }
        }
      }
    }
  } catch {
    // ignore directory read errors
  }
}

function makeLocalLockMetadata(localHost: string): LedgerLockMetadata {
  const selfLinuxStat = readLinuxProcStat(process.pid);
  const meta: LedgerLockMetadata = {
    version: 1,
    token: randomBytes(16).toString('hex'),
    pid: process.pid,
    hostname: localHost,
    acquiredAtMs: Date.now(),
  };
  if (selfLinuxStat?.startTime) {
    meta.linuxProcStartTime = selfLinuxStat.startTime;
  }
  return meta;
}

/**
 * Race-free reclamation of an abandoned lock owned by a definitively dead local process.
 * Uses a per-dead-token atomic `.reclaim.<deadToken>` lock so two recovering contenders can
 * NEVER unlink a newly acquired lock belonging to a live writer (zero ABA hazard).
 * NEVER removes a lock owned by a live process or a remote host.
 */
function tryReclaimAbandonedLock(
  resolvedFilePath: string,
  lockPath: string,
  observedDeadOwner: LedgerLockMetadata,
): boolean {
  const localHost = hostname();
  if (
    observedDeadOwner.hostname !== localHost ||
    isProcessAlive(observedDeadOwner.pid, observedDeadOwner.linuxProcStartTime)
  ) {
    return false;
  }
  const reclaimPath = `${lockPath}.reclaim.${observedDeadOwner.token}`;
  const reclaimMeta = makeLocalLockMetadata(localHost);

  let acquiredReclaim = tryAcquireAtomicLockFile(reclaimPath, reclaimMeta).acquired;
  if (!acquiredReclaim) {
    // Handle the rare crash-during-reclaim case strictly via dead-PID liveness verification
    const existingReclaim = readLedgerLockMetadata(reclaimPath);
    if (
      existingReclaim !== null &&
      existingReclaim.hostname === localHost &&
      !isProcessAlive(existingReclaim.pid, existingReclaim.linuxProcStartTime)
    ) {
      const recheck = readLedgerLockMetadata(reclaimPath);
      if (
        recheck !== null &&
        recheck.token === existingReclaim.token &&
        recheck.pid === existingReclaim.pid &&
        !isProcessAlive(recheck.pid, recheck.linuxProcStartTime)
      ) {
        try {
          unlinkSync(reclaimPath);
        } catch {
          // ignore
        }
        acquiredReclaim = tryAcquireAtomicLockFile(reclaimPath, reclaimMeta).acquired;
      }
    }
  }
  if (!acquiredReclaim) {
    return false;
  }

  try {
    const current = readLedgerLockMetadata(lockPath);
    if (
      current !== null &&
      current.token === observedDeadOwner.token &&
      current.pid === observedDeadOwner.pid &&
      current.hostname === localHost &&
      !isProcessAlive(current.pid, current.linuxProcStartTime)
    ) {
      try {
        unlinkSync(lockPath);
      } catch {
        // ignore ENOENT
      }
      sweepOrphanedArtifactsForDeadPid(resolvedFilePath, lockPath, current.pid);
      return true;
    }
    return false;
  } finally {
    releaseOwnedLockFile(reclaimPath, reclaimMeta.token);
  }
}

function tryReclaimEmptyLockFile(lockPath: string, localHost: string): boolean {
  const reclaimPath = `${lockPath}.reclaim.zero`;
  const reclaimMeta = makeLocalLockMetadata(localHost);
  if (!tryAcquireAtomicLockFile(reclaimPath, reclaimMeta).acquired) {
    return false;
  }
  try {
    if (!existsSync(lockPath)) return true;
    if (readLedgerLockMetadata(lockPath) !== null) return false;
    const st = statSync(lockPath);
    if (st.size === 0 && Date.now() - st.mtimeMs > 500) {
      try {
        unlinkSync(lockPath);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    releaseOwnedLockFile(reclaimPath, reclaimMeta.token);
  }
}

export function withLedgerFileLockSync<T>(
  filePath: string,
  fn: (lockInfo: { lockPath: string; token: string }) => T,
  timeoutMs = 15000,
): T {
  const resolved = resolvePath(filePath);
  const lockPath = `${resolved}.lock`;
  const localHost = hostname();
  const deadline = Date.now() + timeoutMs;
  const myMeta = makeLocalLockMetadata(localHost);

  while (true) {
    myMeta.acquiredAtMs = Date.now();
    const attempt = tryAcquireAtomicLockFile(lockPath, myMeta);
    if (attempt.acquired) {
      break;
    }
    const code = attempt.errorCode;
    if (code === 'EEXIST' || code === 'EPERM' || code === 'EBUSY') {
      const owner = readLedgerLockMetadata(lockPath);
      if (owner !== null && owner.hostname === localHost && !isProcessAlive(owner.pid, owner.linuxProcStartTime)) {
        if (tryReclaimAbandonedLock(resolved, lockPath, owner)) {
          continue;
        }
      } else if (owner === null && existsSync(lockPath)) {
        // Guard against an abandoned 0-byte fallback lock file under a serialized reclaim mutex
        try {
          const st = statSync(lockPath);
          if (st.size === 0 && Date.now() - st.mtimeMs > 500) {
            if (tryReclaimEmptyLockFile(lockPath, localHost)) {
              continue;
            }
          }
        } catch {
          // disappeared concurrently
          continue;
        }
      }
      if (Date.now() < deadline) {
        sleepSyncMs(5);
        continue;
      }
      const activeOwner = readLedgerLockMetadata(lockPath);
      if (activeOwner !== null) {
        throw new Error(
          `LEDGER_LOCK_ACTIVE_WRITER_TIMEOUT:pid=${activeOwner.pid}:host=${activeOwner.hostname}:token=${activeOwner.token}`,
        );
      }
      throw new Error(`LEDGER_LOCK_TIMEOUT:${code ?? 'UNKNOWN'}`);
    }
    throw new Error(`LEDGER_LOCK_ACQUIRE_FAILED:${code ?? 'UNKNOWN'}`);
  }

  try {
    return fn({ lockPath, token: myMeta.token });
  } finally {
    releaseOwnedLockFile(lockPath, myMeta.token);
  }
}

const VALID_SETTLED_EVIDENCE_SOURCES = new Set<ClientAuthoritativeSource>([
  'authenticated_resolver',
  'eip3009_chain',
  'resolver_and_eip3009_chain',
  'persisted_receipt',
]);

const VALID_NON_SETTLEMENT_EVIDENCE_SOURCES = new Set<ClientAuthoritativeSource>([
  'eip3009_chain',
  'persisted_non_settlement_proof',
]);

const VALID_SETTLED_DELIVERY_STATES = new Set<ClientLedgerTransitionResult['deliveryState']>([
  'delivered',
  'delivery_unavailable',
  'reconciliation_required',
  'unknown',
  'none',
]);

const VALID_UNCERTAIN_DELIVERY_STATES = new Set<ClientLedgerTransitionResult['deliveryState']>([
  'none',
  'unknown',
  'reconciliation_required',
]);

function deepCloneJson<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function cloneAndValidateBoundAuthorization(
  auth: PersistedEip3009AuthorizationIdentity | null | undefined,
): PersistedEip3009AuthorizationIdentity | null {
  if (auth === null || auth === undefined) {
    return null;
  }
  if (typeof auth !== 'object' || Array.isArray(auth)) {
    throw new Error('INVALID_BOUND_AUTHORIZATION:not_an_object');
  }
  const cloned = deepCloneJson(auth);
  if (
    typeof cloned.network !== 'string' ||
    cloned.network.trim().length === 0 ||
    typeof cloned.token !== 'string' ||
    cloned.token.trim().length === 0 ||
    typeof cloned.from !== 'string' ||
    cloned.from.trim().length === 0 ||
    typeof cloned.to !== 'string' ||
    cloned.to.trim().length === 0 ||
    typeof cloned.value !== 'string' ||
    !/^[1-9]\d*$/.test(cloned.value) ||
    typeof cloned.nonce !== 'string' ||
    cloned.nonce.trim().length === 0 ||
    typeof cloned.validAfterSec !== 'number' ||
    !Number.isInteger(cloned.validAfterSec) ||
    cloned.validAfterSec < 0 ||
    typeof cloned.validBeforeSec !== 'number' ||
    !Number.isInteger(cloned.validBeforeSec) ||
    cloned.validBeforeSec < cloned.validAfterSec
  ) {
    throw new Error('INVALID_BOUND_AUTHORIZATION:malformed_fields');
  }
  return {
    network: cloned.network,
    token: cloned.token,
    from: cloned.from,
    to: cloned.to,
    value: cloned.value,
    nonce: cloned.nonce,
    validAfterSec: cloned.validAfterSec,
    validBeforeSec: cloned.validBeforeSec,
  };
}

function isValidChainEvidenceAttribution(
  attr: ChainEvidenceAttribution | null | undefined,
  boundAuth: PersistedEip3009AuthorizationIdentity | null,
): boolean {
  if (!attr || typeof attr !== 'object' || Array.isArray(attr)) {
    return false;
  }
  if (
    typeof attr.queriedNetwork !== 'string' ||
    attr.queriedNetwork.trim().length === 0 ||
    typeof attr.queriedToken !== 'string' ||
    !EVM_ADDRESS_RE.test(attr.queriedToken.trim()) ||
    typeof attr.queriedAuthorizer !== 'string' ||
    !EVM_ADDRESS_RE.test(attr.queriedAuthorizer.trim()) ||
    typeof attr.queriedNonce !== 'string' ||
    !HEX_BYTES32_RE.test(attr.queriedNonce.trim()) ||
    attr.blockTag !== 'finalized' ||
    typeof attr.observedBlockHeight !== 'number' ||
    !Number.isInteger(attr.observedBlockHeight) ||
    attr.observedBlockHeight <= 0 ||
    typeof attr.blockHash !== 'string' ||
    !HEX_BYTES32_RE.test(attr.blockHash) ||
    typeof attr.blockTimeSec !== 'number' ||
    !Number.isInteger(attr.blockTimeSec) ||
    attr.blockTimeSec <= 0
  ) {
    return false;
  }
  if (boundAuth !== null) {
    if (
      attr.queriedNetwork.trim().toLowerCase() !== boundAuth.network.trim().toLowerCase() ||
      attr.queriedToken.trim().toLowerCase() !== boundAuth.token.trim().toLowerCase() ||
      attr.queriedAuthorizer.trim().toLowerCase() !== boundAuth.from.trim().toLowerCase() ||
      attr.queriedNonce.trim().toLowerCase() !== boundAuth.nonce.trim().toLowerCase()
    ) {
      return false;
    }
  }
  return true;
}

function isValidPersistedEvidenceRecord(
  record: PersistedClientEvidenceRecord | null | undefined,
  allowedSources: ReadonlySet<ClientAuthoritativeSource>,
  boundAuth: PersistedEip3009AuthorizationIdentity | null,
): boolean {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return false;
  }
  if (!allowedSources.has(record.source)) {
    return false;
  }
  if (
    record.verifiedAtSec !== null &&
    (typeof record.verifiedAtSec !== 'number' ||
      !Number.isInteger(record.verifiedAtSec) ||
      record.verifiedAtSec <= 0)
  ) {
    return false;
  }
  const attr = record.chainEvidenceAttribution ?? null;
  if (record.source === 'eip3009_chain' || record.source === 'resolver_and_eip3009_chain') {
    if (!isValidChainEvidenceAttribution(attr, boundAuth)) {
      return false;
    }
  } else if (record.source === 'authenticated_resolver') {
    if (attr !== null) {
      return false;
    }
  } else if (attr !== null && !isValidChainEvidenceAttribution(attr, boundAuth)) {
    return false;
  }
  return true;
}

export function validateClientLedgerEntryIntegrity(entry: PersistedClientLedgerEntry): void {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('LEDGER_ENTRY_INVARIANT_VIOLATION:not_an_object');
  }
  const fieldCheck = validateClientLedgerPreTransmitFields(entry);
  if (!fieldCheck.ok) {
    throw new Error(`LEDGER_ENTRY_INVARIANT_VIOLATION:invalid_fields:${fieldCheck.errors.join(',')}`);
  }
  if (typeof entry.operationId !== 'string' || entry.operationId.trim().length === 0) {
    throw new Error(`LEDGER_ENTRY_INVARIANT_VIOLATION:invalid_operation_id:${entry.paymentIdentifier}`);
  }
  const validatedBoundAuth = cloneAndValidateBoundAuthorization(entry.boundAuthorization);
  if (
    typeof entry.reconciliationCount !== 'number' ||
    !Number.isInteger(entry.reconciliationCount) ||
    entry.reconciliationCount < 0
  ) {
    throw new Error(`LEDGER_ENTRY_INVARIANT_VIOLATION:invalid_reconciliation_count:${entry.paymentIdentifier}`);
  }
  const receipt = entry.confirmedReceipt ?? null;
  const nonSettlementProof = entry.nonSettlementProof ?? null;

  if (entry.state === 'pending') {
    if (
      entry.budgetState !== 'locked_pending' ||
      entry.accountedSpendCount !== 0 ||
      entry.deliveryState !== 'none' ||
      receipt !== null ||
      nonSettlementProof !== null
    ) {
      throw new Error(`LEDGER_ENTRY_INVARIANT_VIOLATION:pending_inconsistent:${entry.paymentIdentifier}`);
    }
    return;
  }

  if (entry.state === 'could_not_check') {
    if (
      entry.budgetState !== 'locked_pending' ||
      entry.accountedSpendCount !== 0 ||
      !VALID_UNCERTAIN_DELIVERY_STATES.has(entry.deliveryState) ||
      receipt !== null ||
      nonSettlementProof !== null
    ) {
      throw new Error(`LEDGER_ENTRY_INVARIANT_VIOLATION:could_not_check_inconsistent:${entry.paymentIdentifier}`);
    }
    return;
  }

  if (entry.state === 'settled') {
    if (
      entry.budgetState !== 'converted_to_spend' ||
      entry.accountedSpendCount !== 1 ||
      !VALID_SETTLED_DELIVERY_STATES.has(entry.deliveryState) ||
      nonSettlementProof !== null ||
      entry.reconciliationCount < 1
    ) {
      throw new Error(`LEDGER_ENTRY_INVARIANT_VIOLATION:settled_inconsistent:${entry.paymentIdentifier}`);
    }
    if (!isValidPersistedEvidenceRecord(receipt, VALID_SETTLED_EVIDENCE_SOURCES, validatedBoundAuth)) {
      throw new Error(`LEDGER_ENTRY_INVARIANT_VIOLATION:settled_missing_confirmed_receipt:${entry.paymentIdentifier}`);
    }
    return;
  }

  if (entry.state === 'proven_not_settled') {
    if (
      entry.budgetState !== 'released_proven_not_settled' ||
      entry.accountedSpendCount !== 0 ||
      entry.deliveryState !== 'none' ||
      receipt !== null ||
      entry.reconciliationCount < 1
    ) {
      throw new Error(`LEDGER_ENTRY_INVARIANT_VIOLATION:proven_not_settled_inconsistent:${entry.paymentIdentifier}`);
    }
    if (
      !isValidPersistedEvidenceRecord(nonSettlementProof, VALID_NON_SETTLEMENT_EVIDENCE_SOURCES, validatedBoundAuth)
    ) {
      throw new Error(
        `LEDGER_ENTRY_INVARIANT_VIOLATION:proven_not_settled_missing_authoritative_proof:${entry.paymentIdentifier}`,
      );
    }
    return;
  }

  throw new Error(`LEDGER_ENTRY_INVARIANT_VIOLATION:unknown_state:${String(entry.state)}:${entry.paymentIdentifier}`);
}

export function validateClientLedgerSnapshotIntegrity(snap: PersistedClientLedgerSnapshot): void {
  if (!snap || typeof snap !== 'object' || Array.isArray(snap)) {
    throw new Error('LEDGER_SNAPSHOT_INVARIANT_VIOLATION:not_an_object');
  }
  if (snap.version !== 6) {
    throw new Error(`LEDGER_SNAPSHOT_INVARIANT_VIOLATION:invalid_version:${String(snap.version)}`);
  }
  if (typeof snap.revision !== 'number' || !Number.isInteger(snap.revision) || snap.revision < 0) {
    throw new Error(`LEDGER_SNAPSHOT_INVARIANT_VIOLATION:invalid_revision:${String(snap.revision)}`);
  }
  if (typeof snap.budgetTotalMicroUnits !== 'string' || !/^(?:0|[1-9]\d*)$/.test(snap.budgetTotalMicroUnits)) {
    throw new Error('LEDGER_SNAPSHOT_INVARIANT_VIOLATION:invalid_budget_total');
  }
  if (!Array.isArray(snap.entries)) {
    throw new Error('LEDGER_SNAPSHOT_INVARIANT_VIOLATION:entries_not_array');
  }
  const seenPaymentIds = new Set<string>();
  const seenAuthDigests = new Set<string>();
  const total = BigInt(snap.budgetTotalMicroUnits);
  let locked = 0n;
  let spent = 0n;
  for (const entry of snap.entries) {
    validateClientLedgerEntryIntegrity(entry);
    if (seenPaymentIds.has(entry.paymentIdentifier)) {
      throw new Error(`LEDGER_MONOTONICITY_VIOLATION:duplicate_payment_identifier:${entry.paymentIdentifier}`);
    }
    if (seenAuthDigests.has(entry.authorizationDigest)) {
      throw new Error(`LEDGER_MONOTONICITY_VIOLATION:duplicate_authorization_digest:${entry.authorizationDigest}`);
    }
    seenPaymentIds.add(entry.paymentIdentifier);
    seenAuthDigests.add(entry.authorizationDigest);
    if (entry.budgetState === 'locked_pending') {
      locked += BigInt(entry.reservedAmountMicroUnits);
    } else if (entry.budgetState === 'converted_to_spend') {
      spent += BigInt(entry.reservedAmountMicroUnits) * BigInt(entry.accountedSpendCount);
    }
  }
  const available = total - locked - spent;
  if (!(total >= 0n && locked >= 0n && spent >= 0n && available >= 0n && locked + spent <= total)) {
    throw new Error(
      `LEDGER_BUDGET_INVARIANT_VIOLATED: total=${total} locked=${locked} spent=${spent} available=${available}`,
    );
  }
}

export function validateClientLedgerMonotonicTransition(
  onDisk: PersistedClientLedgerSnapshot,
  candidate: PersistedClientLedgerSnapshot,
): void {
  validateClientLedgerSnapshotIntegrity(candidate);
  if (candidate.budgetTotalMicroUnits !== onDisk.budgetTotalMicroUnits) {
    throw new Error('LEDGER_MONOTONICITY_VIOLATION:budget_total_changed');
  }
  const candidateById = new Map<string, PersistedClientLedgerEntry>();
  for (const e of candidate.entries) {
    candidateById.set(e.paymentIdentifier, e);
  }
  for (const prev of onDisk.entries) {
    const next = candidateById.get(prev.paymentIdentifier);
    if (!next) {
      throw new Error(`LEDGER_MONOTONICITY_VIOLATION:missing_persisted_entry:${prev.paymentIdentifier}`);
    }
    if (
      next.operationId !== prev.operationId ||
      next.recoveryIdentity !== prev.recoveryIdentity ||
      next.requestDigest !== prev.requestDigest ||
      next.authorizationDigest !== prev.authorizationDigest ||
      next.reservedAmountMicroUnits !== prev.reservedAmountMicroUnits ||
      next.resolverEndpoint !== prev.resolverEndpoint
    ) {
      throw new Error(`LEDGER_MONOTONICITY_VIOLATION:immutable_binding_mutated:${prev.paymentIdentifier}`);
    }
    if (canonicalJson(next.boundAuthorization ?? null) !== canonicalJson(prev.boundAuthorization ?? null)) {
      throw new Error(`LEDGER_MONOTONICITY_VIOLATION:bound_authorization_mutated:${prev.paymentIdentifier}`);
    }
    if (next.reconciliationCount < prev.reconciliationCount) {
      throw new Error(`LEDGER_MONOTONICITY_VIOLATION:reconciliation_count_regressed:${prev.paymentIdentifier}`);
    }
    if (prev.state === 'could_not_check' && next.state === 'pending') {
      throw new Error(`LEDGER_MONOTONICITY_VIOLATION:state_regressed_to_pending:${prev.paymentIdentifier}`);
    }
    if (prev.deliveryState === 'delivered' && next.deliveryState !== 'delivered') {
      throw new Error(`LEDGER_MONOTONICITY_VIOLATION:delivery_state_downgraded:${prev.paymentIdentifier}`);
    }
    const prevReceipt = prev.confirmedReceipt ?? null;
    const nextReceipt = next.confirmedReceipt ?? null;
    if (prevReceipt !== null && canonicalJson(nextReceipt) !== canonicalJson(prevReceipt)) {
      throw new Error(`LEDGER_MONOTONICITY_VIOLATION:confirmed_receipt_mutated:${prev.paymentIdentifier}`);
    }
    const prevNonSettlement = prev.nonSettlementProof ?? null;
    const nextNonSettlement = next.nonSettlementProof ?? null;
    if (prevNonSettlement !== null && canonicalJson(nextNonSettlement) !== canonicalJson(prevNonSettlement)) {
      throw new Error(`LEDGER_MONOTONICITY_VIOLATION:non_settlement_proof_mutated:${prev.paymentIdentifier}`);
    }
    if (
      (prev.state === 'settled' || prevReceipt !== null) &&
      (next.state !== 'settled' ||
        next.budgetState !== 'converted_to_spend' ||
        next.accountedSpendCount !== 1 ||
        nextReceipt === null ||
        nextNonSettlement !== null)
    ) {
      throw new Error(`LEDGER_MONOTONICITY_VIOLATION:settled_entry_downgraded:${prev.paymentIdentifier}`);
    }
    if (
      (prev.state === 'proven_not_settled' ||
        prev.budgetState === 'released_proven_not_settled' ||
        prevNonSettlement !== null) &&
      (next.state !== 'proven_not_settled' ||
        next.budgetState !== 'released_proven_not_settled' ||
        next.accountedSpendCount !== 0 ||
        nextReceipt !== null ||
        nextNonSettlement === null)
    ) {
      throw new Error(`LEDGER_MONOTONICITY_VIOLATION:proven_not_settled_entry_downgraded:${prev.paymentIdentifier}`);
    }
  }
}

/**
 * Atomic disk-persisted client-side recovery ledger supporting monotonic revision CAS
 * protection, crash-recoverable liveness-verified cross-process locking, strict deep-cloned
 * boundary isolation, immutable persisted bindings/evidence, real child-process restarts,
 * terminal state preservation, and same-payment concurrent retry coalescing.
 *
 * Unrestricted public snapshot persistence (`flush()`) is intentionally NOT exposed: every
 * persisted mutation occurs exclusively through controlled, lock-serialized, CAS-checked
 * atomic domain transitions (`beginPendingPayment` and `reconcile`).
 */
export class DurableClientRecoveryLedger {
  readonly filePath: string;
  #snapshot: PersistedClientLedgerSnapshot;
  private readonly debugHooks: ClientLedgerDebugHooks;

  constructor(
    filePath: string,
    budgetTotalMicroUnits = '100000',
    options: { debugHooks?: ClientLedgerDebugHooks } = {},
  ) {
    assert.ok(/^(?:0|[1-9]\d*)$/.test(budgetTotalMicroUnits), 'Invalid budgetTotalMicroUnits');
    this.filePath = filePath;
    this.debugHooks = options.debugHooks ?? {};
    this.#snapshot = withLedgerFileLockSync(this.filePath, (lockInfo) => {
      if (existsSync(this.filePath)) {
        return this.readSnapshotLocked();
      }
      const initial: PersistedClientLedgerSnapshot = {
        version: 6,
        revision: 0,
        budgetTotalMicroUnits,
        entries: [],
      };
      this.writeInitialSnapshotLocked(initial, lockInfo);
      return deepCloneJson(initial);
    });
  }

  get snapshot(): PersistedClientLedgerSnapshot {
    return deepCloneJson(this.#snapshot);
  }

  private normalizeSnapshot(validated: PersistedClientLedgerSnapshot): PersistedClientLedgerSnapshot {
    const entries = validated.entries.map((e) => {
      const cloned = deepCloneJson(e);
      return {
        ...cloned,
        boundAuthorization: cloned.boundAuthorization ?? null,
        confirmedReceipt: cloned.confirmedReceipt ?? null,
        nonSettlementProof: cloned.nonSettlementProof ?? null,
      };
    });
    return {
      version: validated.version,
      revision: validated.revision,
      budgetTotalMicroUnits: validated.budgetTotalMicroUnits,
      entries,
    };
  }

  private computeBudgetSummary(snap: PersistedClientLedgerSnapshot): {
    total: bigint;
    locked: bigint;
    spent: bigint;
    available: bigint;
  } {
    const total = BigInt(snap.budgetTotalMicroUnits);
    let locked = 0n;
    let spent = 0n;
    for (const e of snap.entries) {
      if (e.budgetState === 'locked_pending') {
        locked += BigInt(e.reservedAmountMicroUnits);
      } else if (e.budgetState === 'converted_to_spend') {
        spent += BigInt(e.reservedAmountMicroUnits) * BigInt(e.accountedSpendCount);
      }
    }
    return { total, locked, spent, available: total - locked - spent };
  }

  private readSnapshotLocked(): PersistedClientLedgerSnapshot {
    if (!existsSync(this.filePath)) {
      const snap = deepCloneJson(this.#snapshot);
      validateClientLedgerSnapshotIntegrity(snap);
      return snap;
    }
    const rawParsed: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'));
    // Validate the raw parsed JSON BEFORE any normalization so malformed version, revision,
    // budgetTotalMicroUnits, entries, or entry proofs are NEVER silently repaired!
    validateClientLedgerSnapshotIntegrity(rawParsed as PersistedClientLedgerSnapshot);
    const snap = this.normalizeSnapshot(rawParsed as PersistedClientLedgerSnapshot);
    validateClientLedgerSnapshotIntegrity(snap);
    return snap;
  }

  private atomicWriteFileLocked(
    snap: PersistedClientLedgerSnapshot,
    lockInfo: { lockPath: string; token: string },
  ): void {
    validateClientLedgerSnapshotIntegrity(snap);
    const tmp = `${this.filePath}.tmp.${process.pid}.${++clientLedgerTmpSeq}.${Date.now()}`;
    const payload = JSON.stringify(snap, null, 2) + '\n';
    const fd = openSync(tmp, 'wx');
    try {
      writeSync(fd, payload);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.debugHooks.beforeRename?.(tmp, lockInfo.lockPath, lockInfo.token);
    let renamed = false;
    for (let attempt = 0; attempt < 15; attempt++) {
      try {
        renameSync(tmp, this.filePath);
        renamed = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 14) {
          sleepSyncMs(5);
          continue;
        }
        try {
          unlinkSync(tmp);
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }
    }
    if (renamed) {
      this.debugHooks.afterRenameBeforeUnlock?.(lockInfo.lockPath, lockInfo.token);
    }
  }

  private writeInitialSnapshotLocked(
    initial: PersistedClientLedgerSnapshot,
    lockInfo: { lockPath: string; token: string },
  ): void {
    this.atomicWriteFileLocked(initial, lockInfo);
  }

  private writeSnapshotLocked(
    nextSnap: PersistedClientLedgerSnapshot,
    expectedRevision: number,
    lockInfo: { lockPath: string; token: string },
  ): PersistedClientLedgerSnapshot {
    const candidate: PersistedClientLedgerSnapshot = {
      version: 6,
      revision: expectedRevision + 1,
      budgetTotalMicroUnits: nextSnap.budgetTotalMicroUnits,
      entries: deepCloneJson(nextSnap.entries),
    };
    if (existsSync(this.filePath)) {
      const onDisk = this.readSnapshotLocked();
      if (onDisk.revision !== expectedRevision) {
        throw new Error(
          `STALE_LEDGER_REVISION_CONFLICT:expected=${expectedRevision}:actual=${onDisk.revision}`,
        );
      }
      validateClientLedgerMonotonicTransition(onDisk, candidate);
    } else {
      validateClientLedgerSnapshotIntegrity(candidate);
    }
    this.atomicWriteFileLocked(candidate, lockInfo);
    return deepCloneJson(candidate);
  }

  reloadFromDisk(): void {
    this.#snapshot = withLedgerFileLockSync(this.filePath, () => this.readSnapshotLocked());
  }

  getBudgetSummary(): { total: bigint; locked: bigint; spent: bigint; available: bigint } {
    return this.computeBudgetSummary(this.#snapshot);
  }

  /**
   * Atomically validates and persists the pending reservation, deep-cloned bindings, budget lock,
   * and trusted resolver_endpoint under a cross-instance/cross-process file lock with
   * monotonic revision CAS BEFORE the client is permitted to transmit payment.
   * Returns a detached deep copy so caller mutations can never alter internal or persisted state.
   */
  beginPendingPayment(params: {
    paymentIdentifier: string;
    operationId: string;
    recoveryIdentity: string;
    requestDigest: string;
    authorizationDigest: string;
    boundAuthorization: PersistedEip3009AuthorizationIdentity | null;
    reservedAmountMicroUnits: string;
    resolverEndpoint: string;
  }): PersistedClientLedgerEntry {
    const fieldCheck = validateClientLedgerPreTransmitFields(params);
    assert.ok(fieldCheck.ok, `INVALID_PRE_TRANSMIT_RESERVATION:${fieldCheck.errors.join(',')}`);
    assert.ok(typeof params.operationId === 'string' && params.operationId.trim().length > 0, 'Invalid operationId');
    const detachedBoundAuth = cloneAndValidateBoundAuthorization(params.boundAuthorization);

    return withLedgerFileLockSync(this.filePath, (lockInfo) => {
      const fresh = this.readSnapshotLocked();
      const expectedRev = fresh.revision;
      const existing = fresh.entries.find(
        (e) => e.paymentIdentifier === params.paymentIdentifier || e.authorizationDigest === params.authorizationDigest,
      );
      if (existing) {
        this.#snapshot = deepCloneJson(fresh);
        throw new Error(`DUPLICATE_OR_INFLIGHT_PAYMENT_BLOCKED:${existing.paymentIdentifier}:${existing.state}`);
      }
      const { available } = this.computeBudgetSummary(fresh);
      const reserveAmt = BigInt(params.reservedAmountMicroUnits.trim());
      if (available < reserveAmt) {
        this.#snapshot = deepCloneJson(fresh);
        throw new Error('INSUFFICIENT_LOCKED_BUDGET_HEADROOM');
      }
      const entry: PersistedClientLedgerEntry = {
        paymentIdentifier: params.paymentIdentifier,
        operationId: params.operationId.trim(),
        recoveryIdentity: params.recoveryIdentity.trim(),
        requestDigest: params.requestDigest,
        authorizationDigest: params.authorizationDigest,
        boundAuthorization: detachedBoundAuth,
        reservedAmountMicroUnits: params.reservedAmountMicroUnits.trim(),
        resolverEndpoint: params.resolverEndpoint.trim(),
        state: 'pending',
        deliveryState: 'none',
        budgetState: 'locked_pending',
        accountedSpendCount: 0,
        confirmedReceipt: null,
        nonSettlementProof: null,
        reconciliationCount: 0,
      };
      fresh.entries.push(entry);
      this.#snapshot = this.writeSnapshotLocked(fresh, expectedRev, lockInfo);
      return deepCloneJson(entry);
    });
  }

  async reconcile(
    paymentIdentifier: string,
    probe: () => Promise<{
      resolverResponse?: ClientLedgerTransitionInput['resolverResponse'];
      eip3009Fixture?: Eip3009Fixture | null;
      validBeforeExpiredByClockOnly?: boolean;
      nowSec?: number;
    }>,
    options: { allowSettledDeliveryProbe?: boolean } = {},
  ): Promise<ClientLedgerTransitionResult> {
    const flightKey = `${resolvePath(this.filePath)}::${paymentIdentifier}`;
    const existingFlight = CLIENT_LEDGER_INFLIGHT_BY_KEY.get(flightKey);
    if (existingFlight) {
      return deepCloneJson(await existingFlight);
    }
    const run = (async () => {
      // Phase 1: Serialized pre-probe read under cross-process lock.
      // Apply receipt-first & terminal non-settlement short-circuit BEFORE calling external resolver!
      const preCheck = withLedgerFileLockSync(this.filePath, (lockInfo) => {
        const fresh = this.readSnapshotLocked();
        const expectedRev = fresh.revision;
        const entry = fresh.entries.find((e) => e.paymentIdentifier === paymentIdentifier);
        assert.ok(entry, `Missing persisted ledger entry for ${paymentIdentifier}`);

        // Authoritative terminal proven_not_settled: short-circuit without calling probe or re-locking!
        if (entry.state === 'proven_not_settled' || entry.budgetState === 'released_proven_not_settled') {
          const res = evaluateClientRecoveryLedgerTransition({
            preTransmitPersisted: true,
            recoveryIdentity: entry.recoveryIdentity,
            paymentIdentifier: entry.paymentIdentifier,
            requestDigest: entry.requestDigest,
            authorizationDigest: entry.authorizationDigest,
            reservedAmountMicroUnits: entry.reservedAmountMicroUnits,
            resolverEndpoint: entry.resolverEndpoint,
            priorLedgerState: 'proven_not_settled',
            priorDeliveryState: 'none',
            confirmedReceiptPresent: false,
            priorAccountedSpendCount: 0,
            priorChainEvidenceAttribution: deepCloneJson(entry.nonSettlementProof?.chainEvidenceAttribution ?? null),
            callerEntitled: true,
            boundAuthorization: deepCloneJson(entry.boundAuthorization),
          });
          entry.state = 'proven_not_settled';
          entry.budgetState = 'released_proven_not_settled';
          entry.accountedSpendCount = 0;
          entry.deliveryState = 'none';
          entry.reconciliationCount += 1;
          this.#snapshot = this.writeSnapshotLocked(fresh, expectedRev, lockInfo);
          return { shortCircuit: deepCloneJson(res) as ClientLedgerTransitionResult | null, entrySnapshot: deepCloneJson(entry) };
        }

        // Receipt-first for previously settled entry: apply confirmed receipt WITHOUT calling resolver
        // unless caller explicitly opts into an undelivered-artifact fetch!
        const isAlreadySettled = entry.state === 'settled' || entry.confirmedReceipt !== null;
        if (isAlreadySettled && (!options.allowSettledDeliveryProbe || entry.deliveryState === 'delivered')) {
          const res = evaluateClientRecoveryLedgerTransition({
            preTransmitPersisted: true,
            recoveryIdentity: entry.recoveryIdentity,
            paymentIdentifier: entry.paymentIdentifier,
            requestDigest: entry.requestDigest,
            authorizationDigest: entry.authorizationDigest,
            reservedAmountMicroUnits: entry.reservedAmountMicroUnits,
            resolverEndpoint: entry.resolverEndpoint,
            priorLedgerState: 'settled',
            priorDeliveryState: entry.deliveryState,
            confirmedReceiptPresent: true,
            priorAccountedSpendCount: entry.accountedSpendCount,
            priorChainEvidenceAttribution: deepCloneJson(entry.confirmedReceipt?.chainEvidenceAttribution ?? null),
            callerEntitled: true,
            boundAuthorization: deepCloneJson(entry.boundAuthorization),
          });
          entry.state = 'settled';
          entry.budgetState = 'converted_to_spend';
          entry.accountedSpendCount = 1;
          entry.reconciliationCount += 1;
          this.#snapshot = this.writeSnapshotLocked(fresh, expectedRev, lockInfo);
          return { shortCircuit: deepCloneJson(res) as ClientLedgerTransitionResult | null, entrySnapshot: deepCloneJson(entry) };
        }

        this.#snapshot = deepCloneJson(fresh);
        return { shortCircuit: null as ClientLedgerTransitionResult | null, entrySnapshot: deepCloneJson(entry) };
      });

      if (preCheck.shortCircuit !== null) {
        return deepCloneJson(preCheck.shortCircuit);
      }

      // Phase 2: External probe outside the file lock so distinct payments can probe concurrently.
      // Catch thrown network/timeout failures so confirmed settlement or terminal states are NEVER broken!
      let probeResult: {
        resolverResponse?: ClientLedgerTransitionInput['resolverResponse'];
        eip3009Fixture?: Eip3009Fixture | null;
        validBeforeExpiredByClockOnly?: boolean;
        nowSec?: number;
      };
      try {
        probeResult = await probe();
      } catch {
        probeResult = {
          resolverResponse: {
            queriedEndpoint: preCheck.entrySnapshot.resolverEndpoint,
            authenticatedForCaller: false,
            httpStatus: 503,
            transportError: 'timeout',
          },
        };
      }

      // Phase 3: Serialized atomic Read-Modify-Write commit under cross-process lock with CAS revision!
      // Reload fresh snapshot from disk so concurrent distinct payments/instances NEVER clobber each other!
      return withLedgerFileLockSync(this.filePath, (lockInfo) => {
        const fresh = this.readSnapshotLocked();
        const expectedRev = fresh.revision;
        const entry = fresh.entries.find((e) => e.paymentIdentifier === paymentIdentifier);
        assert.ok(entry, `Missing persisted ledger entry for ${paymentIdentifier}`);

        const res = evaluateClientRecoveryLedgerTransition({
          preTransmitPersisted: true,
          recoveryIdentity: entry.recoveryIdentity,
          paymentIdentifier: entry.paymentIdentifier,
          requestDigest: entry.requestDigest,
          authorizationDigest: entry.authorizationDigest,
          reservedAmountMicroUnits: entry.reservedAmountMicroUnits,
          resolverEndpoint: entry.resolverEndpoint,
          priorLedgerState: entry.state,
          priorDeliveryState: entry.deliveryState,
          confirmedReceiptPresent: entry.confirmedReceipt !== null,
          priorAccountedSpendCount: entry.accountedSpendCount,
          priorChainEvidenceAttribution: deepCloneJson(
            entry.confirmedReceipt?.chainEvidenceAttribution ??
              entry.nonSettlementProof?.chainEvidenceAttribution ??
              null,
          ),
          callerEntitled: true,
          validBeforeExpiredByClockOnly: probeResult.validBeforeExpiredByClockOnly,
          boundAuthorization: deepCloneJson(entry.boundAuthorization),
          resolverResponse: probeResult.resolverResponse,
          eip3009Fixture: probeResult.eip3009Fixture,
        });

        const explicitVerifiedAtSec =
          typeof probeResult.nowSec === 'number' && Number.isInteger(probeResult.nowSec) && probeResult.nowSec > 0
            ? probeResult.nowSec
            : null;

        entry.reconciliationCount += 1;
        if (res.settlementVerdict === 'settled') {
          entry.state = 'settled';
          entry.budgetState = 'converted_to_spend';
          entry.accountedSpendCount = 1;
          if (!entry.confirmedReceipt) {
            entry.confirmedReceipt = {
              verifiedAtSec: explicitVerifiedAtSec,
              source: res.authoritativeSource,
              chainEvidenceAttribution: deepCloneJson(res.chainEvidenceAttribution),
            };
          }
          if (entry.deliveryState !== 'delivered') {
            entry.deliveryState = res.deliveryState;
          }
        } else if (res.settlementVerdict === 'proven_not_settled') {
          entry.state = 'proven_not_settled';
          entry.budgetState = 'released_proven_not_settled';
          entry.accountedSpendCount = 0;
          entry.deliveryState = 'none';
          if (!entry.nonSettlementProof) {
            entry.nonSettlementProof = {
              verifiedAtSec: explicitVerifiedAtSec,
              source: res.authoritativeSource,
              chainEvidenceAttribution: deepCloneJson(res.chainEvidenceAttribution),
            };
          }
        } else if (entry.state !== 'settled' && entry.state !== 'proven_not_settled') {
          entry.state = 'could_not_check';
          entry.budgetState = 'locked_pending';
          entry.accountedSpendCount = 0;
        }
        this.#snapshot = this.writeSnapshotLocked(fresh, expectedRev, lockInfo);
        return deepCloneJson(res);
      });
    })();
    CLIENT_LEDGER_INFLIGHT_BY_KEY.set(flightKey, run);
    try {
      return deepCloneJson(await run);
    } finally {
      CLIENT_LEDGER_INFLIGHT_BY_KEY.delete(flightKey);
    }
  }
}

// ---------------------------------------------------------------------------
// Additive Optional Comparison Profiles for Follow-Up Sprint (#4774):
//   A. Dual-nonce attribution & exact transfer amount vs verified authorization identity
//      (#8072718273, #8082807593, #8082911711)
//   B. Multi-provider quorum: provider failure vs conflicting evidence
//      (#8082777510, #8069582763)
//   C. Release-policy comparison, expired_unknown separation & buyer consent / scoped notes
//      (#8069328636, #8069582243, #8073972687, #8072718273)
//   D. Explicit `{}` status poll vs changed terms/price vs fresh-signature identical terms
//      & legacy digest two-way split (`request_digest_backfillable` vs `request_not_stored`)
//      (#8070894088, #8071012802)
// All optional proposed comparison profiles pending x402 Foundation agreement.
// ---------------------------------------------------------------------------

const FOLLOWUP_HEX64_RE = /^0x[0-9a-fA-F]{64}$/;
const FOLLOWUP_EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

function trimNonEmptyOrNull(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

export interface DualNonceObservationInput {
  boundOriginalAuthorization: {
    network: string;
    token: string;
    authorizer: string;
    nonce: string;
    validBeforeSec: number;
  } | null;
  observedHeader: {
    observedNonceSent?: string | null;
    observedNonceRead?: string | null;
    queriedNetwork?: string | null;
    queriedToken?: string | null;
    queriedAuthorizer?: string | null;
    blockTag?: string | null;
    observedBlockHeight?: number | null;
    blockHash?: string | null;
    blockTimeSec?: number | null;
    authorizationState?: boolean | null;
    ambiguousQueryIdentity?: boolean | null;
  };
  chainVerdictClaimed: 'settled' | 'proven_not_settled' | 'could_not_check';
}

export interface DualNonceObservationResult {
  queryIdentityValid: boolean;
  observedNonceSent: string | null;
  observedNonceRead: string | null;
  synthesizedFromExpected: false;
  nonceDifferenceRecorded: boolean;
  freshSignatureAnsweredWithOriginalEvidence: boolean;
  verdictAttributedTo: string | null;
  canProveOriginalUnused: boolean;
  effectiveVerdict: 'settled' | 'proven_not_settled' | 'could_not_check';
  reason: string;
  chainEvidenceAttribution: {
    queriedNetwork: string;
    queriedToken: string;
    queriedAuthorizer: string;
    queriedNonce: string;
    observedNonceSent: string;
    blockTag: 'finalized';
    observedBlockHeight: number;
    blockHash: string;
    blockTimeSec: number;
  } | null;
}

export function evaluateServiceDualNonceObservation(
  given: DualNonceObservationInput,
): DualNonceObservationResult {
  const obs = given.observedHeader ?? {};
  // NEVER synthesize observedNonceSent or observedNonceRead from expected boundOriginalAuthorization!
  const rawSent = trimNonEmptyOrNull(obs.observedNonceSent);
  const rawRead = trimNonEmptyOrNull(obs.observedNonceRead);

  const failInconclusive = (reason: string, queryIdentityValid = false, nonceDiff = false): DualNonceObservationResult => ({
    queryIdentityValid,
    observedNonceSent: rawSent,
    observedNonceRead: rawRead,
    synthesizedFromExpected: false,
    nonceDifferenceRecorded: nonceDiff,
    freshSignatureAnsweredWithOriginalEvidence: false,
    verdictAttributedTo: null,
    canProveOriginalUnused: false,
    effectiveVerdict: 'could_not_check',
    reason,
    chainEvidenceAttribution: null,
  });

  const bound = given.boundOriginalAuthorization;
  if (
    !bound ||
    !trimNonEmptyOrNull(bound.network) ||
    !FOLLOWUP_EVM_ADDR_RE.test(bound.token?.trim() ?? '') ||
    !FOLLOWUP_EVM_ADDR_RE.test(bound.authorizer?.trim() ?? '') ||
    !FOLLOWUP_HEX64_RE.test(bound.nonce?.trim() ?? '') ||
    !Number.isInteger(bound.validBeforeSec) ||
    bound.validBeforeSec <= 0
  ) {
    return failInconclusive('intended_authorization_unidentifiable');
  }

  if (obs.ambiguousQueryIdentity === true) {
    return failInconclusive('ambiguous_query_identity');
  }
  if (!rawRead || !FOLLOWUP_HEX64_RE.test(rawRead)) {
    return failInconclusive('missing_observed_nonce_read');
  }
  if (!rawSent || !FOLLOWUP_HEX64_RE.test(rawSent)) {
    return failInconclusive('missing_observed_nonce_sent');
  }

  const nonceDiff = rawSent.toLowerCase() !== rawRead.toLowerCase();
  const qNet = trimNonEmptyOrNull(obs.queriedNetwork);
  const qTok = trimNonEmptyOrNull(obs.queriedToken);
  const qAuth = trimNonEmptyOrNull(obs.queriedAuthorizer);

  if (!qNet || qNet.toLowerCase() !== bound.network.trim().toLowerCase()) {
    return failInconclusive('wrong_queried_network', false, nonceDiff);
  }
  if (!qTok || !FOLLOWUP_EVM_ADDR_RE.test(qTok) || qTok.toLowerCase() !== bound.token.trim().toLowerCase()) {
    return failInconclusive('wrong_queried_token', false, nonceDiff);
  }
  if (!qAuth || !FOLLOWUP_EVM_ADDR_RE.test(qAuth) || qAuth.toLowerCase() !== bound.authorizer.trim().toLowerCase()) {
    return failInconclusive('wrong_queried_authorizer', false, nonceDiff);
  }
  if (rawRead.toLowerCase() !== bound.nonce.trim().toLowerCase()) {
    // Reading replacement B (or any other nonce) can NEVER prove original A unused or settle A!
    return failInconclusive('queried_nonce_mismatch_replacement_read_cannot_prove_original_unused', false, nonceDiff);
  }
  if (obs.blockTag !== 'finalized') {
    return failInconclusive('non_finalized_block_tag', false, nonceDiff);
  }
  const bHeight = obs.observedBlockHeight;
  const bHash = trimNonEmptyOrNull(obs.blockHash);
  const bTime = obs.blockTimeSec;
  if (
    typeof bHeight !== 'number' ||
    !Number.isInteger(bHeight) ||
    bHeight <= 0 ||
    !bHash ||
    !FOLLOWUP_HEX64_RE.test(bHash) ||
    typeof bTime !== 'number' ||
    !Number.isInteger(bTime) ||
    bTime <= 0
  ) {
    return failInconclusive('incomplete_finalized_block_attribution', false, nonceDiff);
  }

  const attr = {
    queriedNetwork: qNet,
    queriedToken: qTok,
    queriedAuthorizer: qAuth,
    queriedNonce: rawRead,
    observedNonceSent: rawSent,
    blockTag: 'finalized' as const,
    observedBlockHeight: bHeight,
    blockHash: bHash,
    blockTimeSec: bTime,
  };

  if (
    obs.authorizationState === false &&
    bTime > bound.validBeforeSec &&
    given.chainVerdictClaimed === 'proven_not_settled'
  ) {
    return {
      queryIdentityValid: true,
      observedNonceSent: rawSent,
      observedNonceRead: rawRead,
      synthesizedFromExpected: false,
      nonceDifferenceRecorded: nonceDiff,
      freshSignatureAnsweredWithOriginalEvidence: nonceDiff,
      verdictAttributedTo: bound.nonce.trim(),
      canProveOriginalUnused: true,
      effectiveVerdict: 'proven_not_settled',
      reason: nonceDiff
        ? 'fresh_signature_answered_with_original_unused_expired_evidence'
        : 'original_unused_expired_finalized',
      chainEvidenceAttribution: attr,
    };
  }

  if (obs.authorizationState === true && given.chainVerdictClaimed === 'settled') {
    return {
      queryIdentityValid: true,
      observedNonceSent: rawSent,
      observedNonceRead: rawRead,
      synthesizedFromExpected: false,
      nonceDifferenceRecorded: nonceDiff,
      freshSignatureAnsweredWithOriginalEvidence: nonceDiff,
      verdictAttributedTo: bound.nonce.trim(),
      canProveOriginalUnused: false,
      effectiveVerdict: 'settled',
      reason: nonceDiff
        ? 'fresh_signature_answered_with_original_settled_evidence'
        : 'original_settled_finalized',
      chainEvidenceAttribution: attr,
    };
  }

  return failInconclusive('inconclusive_chain_state_distinguished_from_proof', true, nonceDiff);
}

export interface TransferAmountVsAuthInput {
  expectedPurchase: {
    network: string;
    token: string;
    expectedPayer: string | null;
    expectedPayTo: string;
    expectedAmountMicroUnits: string;
    expectedAuthorizationNonce: string | null;
  };
  authenticatedMerchantReceiptPresent: boolean;
  observedTransfers: Array<{
    txHash: string;
    network: string;
    token: string;
    from: string;
    to: string;
    amountMicroUnits: string;
    finalized: boolean;
    authorizationUsedEvents: Array<{
      authorizer: string;
      nonce: string;
      txHash: string;
    }>;
  }>;
}

export interface TransferAmountVsAuthResult {
  settlementMatchVerdict:
    | 'settled'
    | 'settled_amount_only_unattributed'
    | 'ambiguous_multiple_equal_transfers'
    | 'rejected';
  localBindingLabel: 'bound-by: authorization' | 'bound-by: amount-only' | 'unbound';
  localReasonLabel: string | null;
  labelScope: 'local-comparison-label-not-mandatory-wire-field';
  chainAmountOnlyEstablishesEntitlement: false;
  establishesEntitlementToThisPurchase: boolean;
  entitlementEstablishedViaAuthenticatedReceipt: boolean;
  matchedTxHash: string | null;
}

export function evaluateTransferAmountVsAuthorizationBinding(
  given: TransferAmountVsAuthInput,
): TransferAmountVsAuthResult {
  const exp = given.expectedPurchase;
  const authReceipt = given.authenticatedMerchantReceiptPresent === true;
  const expAmt = BigInt(exp.expectedAmountMicroUnits);
  const expNet = exp.network.trim().toLowerCase();
  const expTok = exp.token.trim().toLowerCase();
  const expPayTo = exp.expectedPayTo.trim().toLowerCase();
  const expPayer = trimNonEmptyOrNull(exp.expectedPayer)?.toLowerCase() ?? null;
  const expNonce = trimNonEmptyOrNull(exp.expectedAuthorizationNonce)?.toLowerCase() ?? null;

  const rejected = (localReasonLabel: string): TransferAmountVsAuthResult => ({
    settlementMatchVerdict: 'rejected',
    localBindingLabel: 'unbound',
    localReasonLabel,
    labelScope: 'local-comparison-label-not-mandatory-wire-field',
    chainAmountOnlyEstablishesEntitlement: false,
    establishesEntitlementToThisPurchase: authReceipt,
    entitlementEstablishedViaAuthenticatedReceipt: authReceipt,
    matchedTxHash: null,
  });

  const toMatched = given.observedTransfers.filter(
    (t) =>
      t.finalized === true &&
      t.network.trim().toLowerCase() === expNet &&
      t.token.trim().toLowerCase() === expTok &&
      t.to.trim().toLowerCase() === expPayTo,
  );
  if (toMatched.length === 0) {
    return rejected('no_finalized_transfer_to_recipient');
  }

  const payerMatched = expPayer
    ? toMatched.filter((t) => t.from.trim().toLowerCase() === expPayer)
    : toMatched;
  if (payerMatched.length === 0) {
    return rejected('wrong_payer');
  }

  const exactAmount = payerMatched.filter((t) => BigInt(t.amountMicroUnits) === expAmt);
  if (exactAmount.length === 0) {
    const hasUnder = payerMatched.some((t) => BigInt(t.amountMicroUnits) < expAmt);
    const hasOver = payerMatched.some((t) => BigInt(t.amountMicroUnits) > expAmt);
    return rejected(hasUnder ? 'underpayment_exact_amount_required' : hasOver ? 'overpayment_exact_amount_required' : 'amount_mismatch');
  }

  if (expNonce !== null) {
    if (!FOLLOWUP_HEX64_RE.test(expNonce)) {
      return rejected('invalid_expected_authorization_nonce');
    }
    const authBound: typeof exactAmount = [];
    for (const t of exactAmount) {
      const matchingEvents = t.authorizationUsedEvents.filter(
        (ev) =>
          ev.txHash.trim().toLowerCase() === t.txHash.trim().toLowerCase() &&
          ev.authorizer.trim().toLowerCase() === t.from.trim().toLowerCase() &&
          ev.nonce.trim().toLowerCase() === expNonce,
      );
      if (matchingEvents.length > 1) {
        return rejected('ambiguous_duplicate_authorization_used_event');
      }
      if (matchingEvents.length === 1) {
        authBound.push(t);
      }
    }
    if (authBound.length === 0) {
      return rejected('missing_matching_authorization_used_event');
    }
    if (authBound.length > 1) {
      return rejected('ambiguous_multiple_authorization_matches');
    }
    return {
      settlementMatchVerdict: 'settled',
      localBindingLabel: 'bound-by: authorization',
      localReasonLabel: null,
      labelScope: 'local-comparison-label-not-mandatory-wire-field',
      chainAmountOnlyEstablishesEntitlement: false,
      establishesEntitlementToThisPurchase: true,
      entitlementEstablishedViaAuthenticatedReceipt: authReceipt,
      matchedTxHash: authBound[0]!.txHash,
    };
  }

  // Amount-only observation (expectedAuthorizationNonce omitted/null):
  // NEVER establishes entitlement to this purchase on its own; authenticated merchant receipt remains separate!
  if (exactAmount.length > 1) {
    return {
      settlementMatchVerdict: 'ambiguous_multiple_equal_transfers',
      localBindingLabel: 'bound-by: amount-only',
      localReasonLabel: 'authorization_unattributed',
      labelScope: 'local-comparison-label-not-mandatory-wire-field',
      chainAmountOnlyEstablishesEntitlement: false,
      establishesEntitlementToThisPurchase: authReceipt,
      entitlementEstablishedViaAuthenticatedReceipt: authReceipt,
      matchedTxHash: null,
    };
  }
  return {
    settlementMatchVerdict: 'settled_amount_only_unattributed',
    localBindingLabel: 'bound-by: amount-only',
    localReasonLabel: 'authorization_unattributed',
    labelScope: 'local-comparison-label-not-mandatory-wire-field',
    chainAmountOnlyEstablishesEntitlement: false,
    establishesEntitlementToThisPurchase: authReceipt,
    entitlementEstablishedViaAuthenticatedReceipt: authReceipt,
    matchedTxHash: exactAmount[0]!.txHash,
  };
}

export interface MultiProviderQuorumInput {
  expectedNetwork: string;
  requiredQuorum: number;
  conflictPolicy: 'fail_closed_on_any_completed_conflict';
  priorConfirmedReceiptPresent: boolean;
  observations: Array<{
    providerId: string;
    status: 'completed' | 'timeout' | 'rate_limited_429' | 'transport_error';
    reportedNetwork: string | null;
    blockTag: 'finalized' | 'latest' | null;
    blockHeight: number | null;
    blockHash: string | null;
    observedVerdict: 'settled' | 'pending' | 'rejected' | 'not_used_expired' | null;
    transferDigest: string | null;
  }>;
}

export interface MultiProviderQuorumResult {
  verdict: 'agreed' | 'pending' | 'unavailable' | 'contradictory';
  agreedObservedVerdict: 'settled' | 'pending' | 'rejected' | 'not_used_expired' | null;
  reason: string;
  reservationAction: 'release_or_apply_agreed' | 'retain' | 'preserve_confirmed_receipt';
  effectiveSettlementState: 'settled' | 'proven_not_settled' | 'could_not_check';
  downgradePrevented: boolean;
  differentHeightProgressDetected: boolean;
  providerIdsSanitized: boolean;
  independenceProven: false;
  hostnameOnlyNotProofOfIndependentBackend: true;
  usableCompletedCount: number;
  failureCount: number;
  wrongNetworkCount: number;
  recordedProviders: Array<{
    providerId: string;
    status: string;
    reportedNetwork: string | null;
    blockTag: string | null;
    blockHeight: number | null;
    observedVerdict: string | null;
  }>;
}

function isSanitizedProviderId(id: string): boolean {
  const t = id.trim();
  if (t.length === 0) return false;
  const lower = t.toLowerCase();
  if (
    lower.includes('://') ||
    lower.includes('?') ||
    lower.includes('@') ||
    lower.includes('apikey') ||
    lower.includes('api_key') ||
    lower.includes('key=') ||
    lower.includes('token=')
  ) {
    return false;
  }
  return true;
}

const REDACTED_INVALID_PROVIDER_ID = '[redacted_invalid_provider_id]';

export function evaluateMultiProviderQuorum(
  given: MultiProviderQuorumInput,
): MultiProviderQuorumResult {
  const priorConfirmed = given.priorConfirmedReceiptPresent === true;
  // Never echo rejected/unsanitized provider URLs or query-string markers anywhere in output!
  const allSanitized = given.observations.every((o) => isSanitizedProviderId(o.providerId));
  const recordedProviders = given.observations.map((o) => ({
    providerId: isSanitizedProviderId(o.providerId) ? o.providerId.trim() : REDACTED_INVALID_PROVIDER_ID,
    status: o.status,
    reportedNetwork: o.reportedNetwork,
    blockTag: o.blockTag,
    blockHeight: o.blockHeight,
    observedVerdict: o.observedVerdict,
  }));

  if (!allSanitized) {
    return {
      verdict: 'unavailable',
      agreedObservedVerdict: null,
      reason: 'unsanitized_provider_identifier_rejected',
      reservationAction: priorConfirmed ? 'preserve_confirmed_receipt' : 'retain',
      effectiveSettlementState: priorConfirmed ? 'settled' : 'could_not_check',
      downgradePrevented: priorConfirmed,
      differentHeightProgressDetected: false,
      providerIdsSanitized: false,
      independenceProven: false,
      hostnameOnlyNotProofOfIndependentBackend: true,
      usableCompletedCount: 0,
      failureCount: given.observations.length,
      wrongNetworkCount: 0,
      recordedProviders,
    };
  }

  let failureCount = 0;
  let wrongNetworkCount = 0;
  const usable: Array<MultiProviderQuorumInput['observations'][number] & { blockHeight: number; blockHash: string; blockTag: 'finalized' | 'latest'; observedVerdict: 'settled' | 'pending' | 'rejected' | 'not_used_expired' }> = [];

  for (const o of given.observations) {
    if (o.status !== 'completed') {
      failureCount += 1;
      continue;
    }
    if (!o.reportedNetwork || o.reportedNetwork.trim().toLowerCase() !== given.expectedNetwork.trim().toLowerCase()) {
      wrongNetworkCount += 1;
      continue;
    }
    if (
      (o.blockTag === 'finalized' || o.blockTag === 'latest') &&
      typeof o.blockHeight === 'number' &&
      Number.isInteger(o.blockHeight) &&
      o.blockHeight > 0 &&
      typeof o.blockHash === 'string' &&
      FOLLOWUP_HEX64_RE.test(o.blockHash) &&
      o.observedVerdict !== null
    ) {
      usable.push(o as typeof usable[number]);
    } else {
      failureCount += 1;
    }
  }

  const distinctUsableProviders = new Set(usable.map((u) => u.providerId.trim().toLowerCase()));
  const distinctUsableCount = distinctUsableProviders.size;

  // Check ALL pairs (including repeated normalized provider IDs) so conflicts between repeated observations are preserved!
  // Track same-position and terminal conflicts separately so contradictionReason is independent of input order.
  let samePositionConflict = false;
  let terminalConflict = false;
  let differentHeightProgressDetected = false;

  for (let i = 0; i < usable.length; i++) {
    for (let j = i + 1; j < usable.length; j++) {
      const a = usable[i]!;
      const b = usable[j]!;
      if (a.blockTag === b.blockTag && a.blockHeight === b.blockHeight) {
        if (
          a.blockHash.toLowerCase() !== b.blockHash.toLowerCase() ||
          a.observedVerdict !== b.observedVerdict ||
          (a.transferDigest ?? '') !== (b.transferDigest ?? '')
        ) {
          samePositionConflict = true;
        }
      } else if (a.blockTag === b.blockTag && a.blockHeight !== b.blockHeight) {
        const low = a.blockHeight < b.blockHeight ? a : b;
        const high = a.blockHeight < b.blockHeight ? b : a;
        if (low.observedVerdict === 'pending' && high.observedVerdict !== 'pending') {
          differentHeightProgressDetected = true;
        } else if (low.observedVerdict !== high.observedVerdict) {
          terminalConflict = true;
        }
      } else {
        if (a.observedVerdict !== 'pending' && b.observedVerdict !== 'pending' && a.observedVerdict !== b.observedVerdict) {
          terminalConflict = true;
        } else if (a.observedVerdict === 'pending' || b.observedVerdict === 'pending') {
          differentHeightProgressDetected = true;
        }
      }
    }
  }

  if (samePositionConflict || terminalConflict) {
    const contradictionReason = samePositionConflict
      ? 'same_position_provider_disagreement'
      : 'conflicting_terminal_observations';
    return {
      verdict: 'contradictory',
      agreedObservedVerdict: null,
      reason: contradictionReason,
      reservationAction: priorConfirmed ? 'preserve_confirmed_receipt' : 'retain',
      effectiveSettlementState: priorConfirmed ? 'settled' : 'could_not_check',
      downgradePrevented: priorConfirmed,
      differentHeightProgressDetected,
      providerIdsSanitized: true,
      independenceProven: false,
      hostnameOnlyNotProofOfIndependentBackend: true,
      usableCompletedCount: distinctUsableCount,
      failureCount,
      wrongNetworkCount,
      recordedProviders,
    };
  }

  if (distinctUsableCount < given.requiredQuorum) {
    const reason =
      usable.length >= given.requiredQuorum
        ? 'insufficient_distinct_providers_for_quorum'
        : wrongNetworkCount > 0 && failureCount === 0
          ? 'wrong_network_insufficient_quorum'
          : failureCount > 0
            ? 'provider_timeout_or_rate_limited'
            : 'insufficient_usable_observations';
    return {
      verdict: 'unavailable',
      agreedObservedVerdict: null,
      reason,
      reservationAction: priorConfirmed ? 'preserve_confirmed_receipt' : 'retain',
      effectiveSettlementState: priorConfirmed ? 'settled' : 'could_not_check',
      downgradePrevented: priorConfirmed,
      differentHeightProgressDetected,
      providerIdsSanitized: true,
      independenceProven: false,
      hostnameOnlyNotProofOfIndependentBackend: true,
      usableCompletedCount: distinctUsableCount,
      failureCount,
      wrongNetworkCount,
      recordedProviders,
    };
  }

  // Group by exact like-for-like chain position & observed verdict/transfer data, counting each normalized provider ONCE per position.
  // Never pool votes across distinct positions. Evaluate ALL groups meeting requiredQuorum using a deterministic,
  // order-independent local comparison policy (authority rank -> blockHeight desc -> distinct provider count desc -> canonical key asc).
  type QuorumGroup = { key: string; sample: typeof usable[number]; distinctProviders: Set<string> };
  const groups = new Map<string, QuorumGroup>();
  for (const u of usable) {
    const key = `${u.blockTag}|${u.blockHeight}|${u.blockHash.toLowerCase()}|${u.observedVerdict}|${u.transferDigest ?? ''}`;
    const entry = groups.get(key) ?? { key, sample: u, distinctProviders: new Set<string>() };
    entry.distinctProviders.add(u.providerId.trim().toLowerCase());
    groups.set(key, entry);
  }
  const quorumGroupAuthorityRank = (sample: typeof usable[number]): number => {
    const hasTransferDigest =
      typeof sample.transferDigest === 'string' && sample.transferDigest.trim().length > 0;
    if (sample.blockTag === 'finalized' && sample.observedVerdict === 'settled' && hasTransferDigest) return 4;
    if (sample.blockTag === 'finalized' && sample.observedVerdict !== 'pending') return 3;
    if (sample.blockTag === 'latest' && sample.observedVerdict !== 'pending') return 2;
    if (sample.blockTag === 'finalized') return 1;
    return 0;
  };
  const isBetterQualifyingGroup = (cand: QuorumGroup, curr: QuorumGroup): boolean => {
    const rankDiff = quorumGroupAuthorityRank(cand.sample) - quorumGroupAuthorityRank(curr.sample);
    if (rankDiff !== 0) return rankDiff > 0;
    if (cand.sample.blockHeight !== curr.sample.blockHeight) {
      return cand.sample.blockHeight > curr.sample.blockHeight;
    }
    if (cand.distinctProviders.size !== curr.distinctProviders.size) {
      return cand.distinctProviders.size > curr.distinctProviders.size;
    }
    return cand.key < curr.key;
  };

  let bestGroup: QuorumGroup | null = null;
  for (const entry of groups.values()) {
    if (entry.distinctProviders.size < given.requiredQuorum) continue;
    if (!bestGroup || isBetterQualifyingGroup(entry, bestGroup)) {
      bestGroup = entry;
    }
  }

  if (bestGroup) {
    const agreed = bestGroup.sample.observedVerdict;
    const agreedBlockTag = bestGroup.sample.blockTag;
    const hasTransferDigest =
      typeof bestGroup.sample.transferDigest === 'string' && bestGroup.sample.transferDigest.trim().length > 0;
    if (agreed === 'pending') {
      return {
        verdict: 'pending',
        agreedObservedVerdict: 'pending',
        reason: 'finality_pending_at_quorum',
        reservationAction: priorConfirmed ? 'preserve_confirmed_receipt' : 'retain',
        effectiveSettlementState: priorConfirmed ? 'settled' : 'could_not_check',
        downgradePrevented: priorConfirmed,
        differentHeightProgressDetected,
        providerIdsSanitized: true,
        independenceProven: false,
        hostnameOnlyNotProofOfIndependentBackend: true,
        usableCompletedCount: distinctUsableCount,
        failureCount,
        wrongNetworkCount,
        recordedProviders,
      };
    }

    // Separate provider agreement from authority to release or alter budget accounting:
    //  - Finalized `settled` with agreed transfer evidence may apply confirmed settlement.
    //  - Non-finalized (`latest`) observations, `rejected` verdicts, and `not_used_expired` without
    //    bound finalized EIP-3009 expiry proof NEVER release reservations on quorum agreement alone.
    const canApplyFinalizedSettlement =
      agreedBlockTag === 'finalized' && agreed === 'settled' && hasTransferDigest;
    const effectiveSettlementState: MultiProviderQuorumResult['effectiveSettlementState'] = priorConfirmed
      ? 'settled'
      : canApplyFinalizedSettlement
        ? 'settled'
        : 'could_not_check';
    const reservationAction: MultiProviderQuorumResult['reservationAction'] = priorConfirmed
      ? 'preserve_confirmed_receipt'
      : canApplyFinalizedSettlement
        ? 'release_or_apply_agreed'
        : 'retain';
    const reason = canApplyFinalizedSettlement
      ? 'quorum_agreed_like_for_like'
      : agreedBlockTag !== 'finalized'
        ? 'quorum_agreed_non_finalized_retains_reservation'
        : agreed === 'rejected'
          ? 'quorum_agreed_rejected_retains_reservation'
          : 'quorum_agreed_requires_bound_finalized_proof_to_release';

    return {
      verdict: 'agreed',
      agreedObservedVerdict: agreed,
      reason,
      reservationAction,
      effectiveSettlementState,
      downgradePrevented: priorConfirmed && !canApplyFinalizedSettlement,
      differentHeightProgressDetected,
      providerIdsSanitized: true,
      independenceProven: false,
      hostnameOnlyNotProofOfIndependentBackend: true,
      usableCompletedCount: distinctUsableCount,
      failureCount,
      wrongNetworkCount,
      recordedProviders,
    };
  }

  return {
    verdict: 'pending',
    agreedObservedVerdict: null,
    reason: differentHeightProgressDetected
      ? 'different_block_heights_progress_awaiting_quorum'
      : 'insufficient_like_for_like_quorum',
    reservationAction: priorConfirmed ? 'preserve_confirmed_receipt' : 'retain',
    effectiveSettlementState: priorConfirmed ? 'settled' : 'could_not_check',
    downgradePrevented: priorConfirmed,
    differentHeightProgressDetected,
    providerIdsSanitized: true,
    independenceProven: false,
    hostnameOnlyNotProofOfIndependentBackend: true,
    usableCompletedCount: distinctUsableCount,
    failureCount,
    wrongNetworkCount,
    recordedProviders,
  };
}

export interface ReleasePolicyComparisonInput {
  policyId: 'agent-os-finalized-v6' | 'fizzl-reported-latest-margin-60s';
  evidenceKind:
    | 'authorization_state_unused'
    | 'provisional_confirm_with_recheck'
    | 'identifier_forgotten_7d_expired_unknown'
    | 'known_paid_answer_expired';
  blockTag: 'finalized' | 'latest' | null;
  sameBlockTimestampBound: boolean;
  authorizationState: boolean | null;
  validBeforeSec: number | null;
  observedBlockTimeSec: number | null;
  coverageComplete: boolean;
  contradictoryEvidencePresent: boolean;
  priorProvenSettlement: boolean;
}

export interface ReleasePolicyComparisonResult {
  releaseBranch:
    | 'held_inside_window'
    | 'held_not_finalized'
    | 'held_margin_not_met'
    | 'released_finalized_past_expiry'
    | 'released_latest_margin_60s'
    | 'provisional_confirm_not_release_evidence'
    | 'expired_unknown_forgotten'
    | 'known_paid_answer_expired';
  denominatorBucket: 'expired' | 'expired_unknown' | 'known_paid_answer_expired' | 'provisional_confirm' | 'held';
  identifierAvailable: boolean;
  serviceIdentifierReleased: boolean;
  agentOsFinalizedBudgetReleaseAllowed: boolean;
  paymentSettlementState: 'settled' | 'proven_not_settled' | 'could_not_check';
  deliveryAvailable: boolean;
  permissionForNewPurchase:
    | 'not_needed_already_settled'
    | 'requires_explicit_informed_consent'
    | 'blocked_uncertainty'
    | 'blocked_unknown_after_forgetting';
  provesChainFinality: boolean;
  provesNonSettlement: boolean;
  budgetAction: 'release_reservation' | 'keep_locked' | 'convert_to_spend_once';
}

export function evaluateReleasePolicyComparison(
  given: ReleasePolicyComparisonInput,
): ReleasePolicyComparisonResult {
  if (given.evidenceKind === 'provisional_confirm_with_recheck') {
    return {
      releaseBranch: 'provisional_confirm_not_release_evidence',
      denominatorBucket: 'provisional_confirm',
      identifierAvailable: false,
      serviceIdentifierReleased: false,
      agentOsFinalizedBudgetReleaseAllowed: false,
      paymentSettlementState: given.priorProvenSettlement ? 'settled' : 'could_not_check',
      deliveryAvailable: false,
      permissionForNewPurchase: given.priorProvenSettlement ? 'not_needed_already_settled' : 'blocked_uncertainty',
      provesChainFinality: false,
      provesNonSettlement: false,
      budgetAction: given.priorProvenSettlement ? 'convert_to_spend_once' : 'keep_locked',
    };
  }
  if (given.evidenceKind === 'identifier_forgotten_7d_expired_unknown') {
    if (given.priorProvenSettlement) {
      return {
        releaseBranch: 'expired_unknown_forgotten',
        denominatorBucket: 'expired_unknown',
        identifierAvailable: true,
        serviceIdentifierReleased: true,
        agentOsFinalizedBudgetReleaseAllowed: false,
        paymentSettlementState: 'settled',
        deliveryAvailable: false,
        permissionForNewPurchase: 'not_needed_already_settled',
        provesChainFinality: false,
        provesNonSettlement: false,
        budgetAction: 'convert_to_spend_once',
      };
    }
    return {
      releaseBranch: 'expired_unknown_forgotten',
      denominatorBucket: 'expired_unknown',
      identifierAvailable: true,
      serviceIdentifierReleased: true,
      agentOsFinalizedBudgetReleaseAllowed: false,
      paymentSettlementState: 'could_not_check',
      deliveryAvailable: false,
      permissionForNewPurchase: 'blocked_unknown_after_forgetting',
      provesChainFinality: false,
      provesNonSettlement: false,
      budgetAction: 'keep_locked',
    };
  }
  if (given.evidenceKind === 'known_paid_answer_expired') {
    return {
      releaseBranch: 'known_paid_answer_expired',
      denominatorBucket: 'known_paid_answer_expired',
      identifierAvailable: false,
      serviceIdentifierReleased: false,
      agentOsFinalizedBudgetReleaseAllowed: false,
      paymentSettlementState: 'settled',
      deliveryAvailable: false,
      permissionForNewPurchase: 'not_needed_already_settled',
      provesChainFinality: false,
      provesNonSettlement: false,
      budgetAction: 'convert_to_spend_once',
    };
  }

  // authorization_state_unused comparison
  const hasTimes =
    typeof given.validBeforeSec === 'number' &&
    Number.isInteger(given.validBeforeSec) &&
    given.validBeforeSec > 0 &&
    typeof given.observedBlockTimeSec === 'number' &&
    Number.isInteger(given.observedBlockTimeSec) &&
    given.observedBlockTimeSec > 0;
  if (
    !hasTimes ||
    given.contradictoryEvidencePresent ||
    !given.coverageComplete ||
    !given.sameBlockTimestampBound ||
    given.authorizationState !== false ||
    given.priorProvenSettlement
  ) {
    return {
      releaseBranch: 'held_inside_window',
      denominatorBucket: 'held',
      identifierAvailable: false,
      serviceIdentifierReleased: false,
      agentOsFinalizedBudgetReleaseAllowed: false,
      paymentSettlementState: given.priorProvenSettlement ? 'settled' : 'could_not_check',
      deliveryAvailable: false,
      permissionForNewPurchase: given.priorProvenSettlement ? 'not_needed_already_settled' : 'blocked_uncertainty',
      provesChainFinality: false,
      provesNonSettlement: false,
      budgetAction: given.priorProvenSettlement ? 'convert_to_spend_once' : 'keep_locked',
    };
  }

  const elapsedPastExpiry = (given.observedBlockTimeSec as number) - (given.validBeforeSec as number);
  if (given.policyId === 'agent-os-finalized-v6') {
    if (given.blockTag !== 'finalized') {
      return {
        releaseBranch: 'held_not_finalized',
        denominatorBucket: 'held',
        identifierAvailable: false,
        serviceIdentifierReleased: false,
        agentOsFinalizedBudgetReleaseAllowed: false,
        paymentSettlementState: 'could_not_check',
        deliveryAvailable: false,
        permissionForNewPurchase: 'blocked_uncertainty',
        provesChainFinality: false,
        provesNonSettlement: false,
        budgetAction: 'keep_locked',
      };
    }
    if (elapsedPastExpiry <= 0) {
      return {
        releaseBranch: 'held_inside_window',
        denominatorBucket: 'held',
        identifierAvailable: false,
        serviceIdentifierReleased: false,
        agentOsFinalizedBudgetReleaseAllowed: false,
        paymentSettlementState: 'could_not_check',
        deliveryAvailable: false,
        permissionForNewPurchase: 'blocked_uncertainty',
        provesChainFinality: false,
        provesNonSettlement: false,
        budgetAction: 'keep_locked',
      };
    }
    return {
      releaseBranch: 'released_finalized_past_expiry',
      denominatorBucket: 'expired',
      identifierAvailable: true,
      serviceIdentifierReleased: true,
      agentOsFinalizedBudgetReleaseAllowed: true,
      paymentSettlementState: 'proven_not_settled',
      deliveryAvailable: false,
      permissionForNewPurchase: 'requires_explicit_informed_consent',
      provesChainFinality: true,
      provesNonSettlement: true,
      budgetAction: 'release_reservation',
    };
  }

  // fizzl-reported-latest-margin-60s: strict > 60s margin on latest; NEVER labeled chain finality!
  if (given.blockTag !== 'latest') {
    return {
      releaseBranch: 'held_inside_window',
      denominatorBucket: 'held',
      identifierAvailable: false,
      serviceIdentifierReleased: false,
      agentOsFinalizedBudgetReleaseAllowed: false,
      paymentSettlementState: 'could_not_check',
      deliveryAvailable: false,
      permissionForNewPurchase: 'blocked_uncertainty',
      provesChainFinality: false,
      provesNonSettlement: false,
      budgetAction: 'keep_locked',
    };
  }
  if (elapsedPastExpiry <= 0) {
    return {
      releaseBranch: 'held_inside_window',
      denominatorBucket: 'held',
      identifierAvailable: false,
      serviceIdentifierReleased: false,
      agentOsFinalizedBudgetReleaseAllowed: false,
      paymentSettlementState: 'could_not_check',
      deliveryAvailable: false,
      permissionForNewPurchase: 'blocked_uncertainty',
      provesChainFinality: false,
      provesNonSettlement: false,
      budgetAction: 'keep_locked',
    };
  }
  if (elapsedPastExpiry <= 60) {
    return {
      releaseBranch: 'held_margin_not_met',
      denominatorBucket: 'held',
      identifierAvailable: false,
      serviceIdentifierReleased: false,
      agentOsFinalizedBudgetReleaseAllowed: false,
      paymentSettlementState: 'could_not_check',
      deliveryAvailable: false,
      permissionForNewPurchase: 'blocked_uncertainty',
      provesChainFinality: false,
      provesNonSettlement: false,
      budgetAction: 'keep_locked',
    };
  }
  return {
    releaseBranch: 'released_latest_margin_60s',
    denominatorBucket: 'expired',
    identifierAvailable: true,
    serviceIdentifierReleased: true,
    agentOsFinalizedBudgetReleaseAllowed: false,
    paymentSettlementState: 'could_not_check',
    deliveryAvailable: false,
    permissionForNewPurchase: 'requires_explicit_informed_consent',
    provesChainFinality: false,
    provesNonSettlement: false,
    budgetAction: 'keep_locked',
  };
}

export interface BuyerConsentAndNoteInput {
  recoveryOutcomeKind: 'recovered_original_answer' | 'repurchase_attempt';
  newOperationIdentifierUsed: boolean;
  autoSignOrAutoRepayAttempted: boolean;
  buyerConsentState: 'granted' | 'refused' | 'missing' | 'not_applicable';
  firstAuthorizationProofState:
    | 'proven_not_settled'
    | 'service_margin_released_unfinalized'
    | 'expired_unknown'
    | 'settled'
    | 'unknown';
  checkedNonce: string;
  checkedValidBeforeSec: number;
  buyerFacingNote: string | null;
}

export interface BuyerConsentAndNoteResult {
  classification:
    | 'recovered_original_answer'
    | 'informed_repurchase_new_operation'
    | 'silent_second_charge_blocked'
    | 'refused_consent_holds'
    | 'missing_consent_holds'
    | 'reused_identifier_for_repurchase_blocked'
    | 'invalid_or_unscoped_buyer_note_blocked'
    | 'already_settled_repurchase_blocked';
  allowed: boolean;
  newPaymentPermitted: boolean;
  noteValid: boolean;
  blanketSafetyClaimDetected: boolean;
  noteViolations: string[];
}

const FORBIDDEN_BLANKET_SAFETY_PHRASES = [
  'signing again is safe',
  'safe to sign again',
  'safe to pay again',
  'not a second one',
  'guaranteed no double charge',
];

function isAsciiAlnumCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function containsExactAlnumToken(haystackLower: string, tokenLower: string): boolean {
  if (tokenLower.length === 0) return false;
  let start = 0;
  while (start <= haystackLower.length - tokenLower.length) {
    const idx = haystackLower.indexOf(tokenLower, start);
    if (idx < 0) return false;
    const leftOk = idx === 0 || !isAsciiAlnumCode(haystackLower.charCodeAt(idx - 1));
    const endIdx = idx + tokenLower.length;
    const rightOk = endIdx === haystackLower.length || !isAsciiAlnumCode(haystackLower.charCodeAt(endIdx));
    if (leftOk && rightOk) return true;
    start = idx + 1;
  }
  return false;
}

export function evaluateBuyerConsentAndScopedNote(
  given: BuyerConsentAndNoteInput,
): BuyerConsentAndNoteResult {
  const noteViolations: string[] = [];
  const rawNote = trimNonEmptyOrNull(given.buyerFacingNote);
  const noteLower = rawNote ? rawNote.toLowerCase() : '';
  const blanketSafetyClaimDetected =
    rawNote !== null && FORBIDDEN_BLANKET_SAFETY_PHRASES.some((p) => noteLower.includes(p));
  if (blanketSafetyClaimDetected) {
    noteViolations.push('blanket_signing_again_is_safe_statement_forbidden');
  }

  let noteValid = true;
  if (given.recoveryOutcomeKind === 'repurchase_attempt') {
    if (!rawNote) {
      noteValid = false;
      noteViolations.push('missing_buyer_facing_explanation_note');
    } else if (blanketSafetyClaimDetected) {
      noteValid = false;
    } else if (
      given.firstAuthorizationProofState === 'proven_not_settled' ||
      given.firstAuthorizationProofState === 'service_margin_released_unfinalized'
    ) {
      const checkedNonceTrimmed = typeof given.checkedNonce === 'string' ? given.checkedNonce.trim() : '';
      const validNonceShape = FOLLOWUP_HEX64_RE.test(checkedNonceTrimmed);
      const validExpiryShape = Number.isInteger(given.checkedValidBeforeSec) && given.checkedValidBeforeSec > 0;
      const namesNonce =
        validNonceShape && containsExactAlnumToken(noteLower, checkedNonceTrimmed.toLowerCase());
      const namesValidBefore =
        validExpiryShape && containsExactAlnumToken(noteLower, String(given.checkedValidBeforeSec));
      const namesUnusedOrCannotSettle =
        noteLower.includes('ran out unused') ||
        noteLower.includes('cannot settle') ||
        noteLower.includes("can't go through") ||
        noteLower.includes('cancelled') ||
        noteLower.includes('canceled');
      const scopesOutOtherPayments =
        noteLower.includes('says nothing about any other payment') ||
        noteLower.includes('does not speak to any other payment');
      if (!namesNonce) noteViolations.push('note_missing_checked_nonce');
      if (!namesValidBefore) noteViolations.push('note_missing_checked_valid_before');
      if (!namesUnusedOrCannotSettle) noteViolations.push('note_missing_non_settlement_statement');
      if (!scopesOutOtherPayments) noteViolations.push('note_missing_other_payment_scope_disclaimer');
      noteValid = noteViolations.length === 0;
    } else if (given.firstAuthorizationProofState === 'expired_unknown') {
      const overclaimsNonSettlement =
        noteLower.includes('cannot settle') ||
        noteLower.includes("can't go through") ||
        noteLower.includes('ran out unused');
      const tellsToVerify =
        noteLower.includes('look it up') ||
        noteLower.includes('check') ||
        noteLower.includes('verify');
      const namesUnknown = noteLower.includes('unknown') || noteLower.includes('never found out');
      if (overclaimsNonSettlement) noteViolations.push('expired_unknown_note_must_not_claim_non_settlement');
      if (!tellsToVerify) noteViolations.push('expired_unknown_note_must_instruct_lookup_before_resigning');
      if (!namesUnknown) noteViolations.push('expired_unknown_note_must_state_outcome_unknown');
      noteValid = noteViolations.length === 0;
    } else {
      noteValid = false;
      noteViolations.push('note_cannot_license_repurchase_in_current_proof_state');
    }
  } else if (blanketSafetyClaimDetected) {
    noteValid = false;
  }

  if (given.autoSignOrAutoRepayAttempted) {
    return {
      classification: 'silent_second_charge_blocked',
      allowed: false,
      newPaymentPermitted: false,
      noteValid,
      blanketSafetyClaimDetected,
      noteViolations,
    };
  }
  if (given.recoveryOutcomeKind === 'recovered_original_answer') {
    return {
      classification: 'recovered_original_answer',
      allowed: true,
      newPaymentPermitted: false,
      noteValid,
      blanketSafetyClaimDetected,
      noteViolations,
    };
  }
  if (given.firstAuthorizationProofState === 'settled') {
    return {
      classification: 'already_settled_repurchase_blocked',
      allowed: false,
      newPaymentPermitted: false,
      noteValid,
      blanketSafetyClaimDetected,
      noteViolations,
    };
  }
  if (given.buyerConsentState === 'refused') {
    return {
      classification: 'refused_consent_holds',
      allowed: false,
      newPaymentPermitted: false,
      noteValid,
      blanketSafetyClaimDetected,
      noteViolations,
    };
  }
  if (given.buyerConsentState !== 'granted') {
    return {
      classification: 'missing_consent_holds',
      allowed: false,
      newPaymentPermitted: false,
      noteValid,
      blanketSafetyClaimDetected,
      noteViolations,
    };
  }
  if (!given.newOperationIdentifierUsed) {
    return {
      classification: 'reused_identifier_for_repurchase_blocked',
      allowed: false,
      newPaymentPermitted: false,
      noteValid,
      blanketSafetyClaimDetected,
      noteViolations,
    };
  }
  if (!noteValid) {
    return {
      classification: 'invalid_or_unscoped_buyer_note_blocked',
      allowed: false,
      newPaymentPermitted: false,
      noteValid: false,
      blanketSafetyClaimDetected,
      noteViolations,
    };
  }
  return {
    classification: 'informed_repurchase_new_operation',
    allowed: true,
    newPaymentPermitted: true,
    noteValid: true,
    blanketSafetyClaimDetected: false,
    noteViolations: [],
  };
}

export interface RetrievalPollAndLegacyDigestInput {
  requestKind: 'explicit_status_poll_empty_object' | 'new_purchase_empty_body' | 'recovery_retry_with_body';
  pollEndpointExplicitlyDeclared: boolean;
  callerAuth: {
    buyerId: string;
    tenantScope: string;
    merchantScope: string;
    orderId: string;
  };
  storedOrder: {
    buyerId: string;
    tenantScope: string;
    merchantScope: string;
    orderId: string;
    paid: boolean;
    storedRequestDigest: string | null;
    storedOriginalRequestBytesUtf8: string | null;
    storedOriginalMetadata: RequestBindingInput | null;
    storedDigestAlgorithm: string | null;
    originalAuthorizationDigest: string;
    storedAnswerAvailable: boolean;
  };
  incomingRequest: {
    rawBodyUtf8: string;
    metadata: RequestBindingInput | null;
    incomingAuthorizationDigest: string | null;
    retrySuppliedDigest: string | null;
  };
  freshSignatureBranch: 'strict-conflict' | 'stored-answer';
}

export interface RetrievalPollAndLegacyDigestResult {
  httpStatus: number;
  code: string;
  canonicalizationAlgorithm: 'agent-os-x402-request-binding-v6';
  metadataSerialization: 'sorted-keys-compact-json-utf8';
  rawBodyEncoding: 'utf-8-exact-octet-sha256';
  digestCheckBypassedForExplicitPoll: boolean;
  retrySuppliedDigestIgnored: boolean;
  mismatchCategory:
    | 'not_applicable'
    | 'none_terms_identical'
    | 'changed_body_or_terms'
    | 'changed_price_or_stale_quote'
    | 'undecidable_legacy';
  judgmentAnchor: 'authorization_entitlement' | 'explicit_poll_bypass' | 'canonical_request_digest' | 'rail_authorization_state_and_profile_branch' | 'legacy_evidence_missing';
  backfillPossible: boolean;
  backfillCode: 'request_digest_backfillable' | 'request_not_stored' | null;
  backfilledDigest: string | null;
  permanentlyUndecidable: boolean;
  undecidableReason: string | null;
  termsChanged: false;
  settlementAttempts: 0;
  handlerExecutions: 0;
}

export function evaluateRetrievalPollTermsAndLegacyDigest(
  given: RetrievalPollAndLegacyDigestInput,
): RetrievalPollAndLegacyDigestResult {
  const baseMeta = {
    canonicalizationAlgorithm: 'agent-os-x402-request-binding-v6' as const,
    metadataSerialization: 'sorted-keys-compact-json-utf8' as const,
    rawBodyEncoding: 'utf-8-exact-octet-sha256' as const,
    termsChanged: false as const,
    settlementAttempts: 0 as const,
    handlerExecutions: 0 as const,
  };
  const retrySuppliedDigestIgnored = given.incomingRequest.retrySuppliedDigest !== null;

  // 1. Preserve complete explicit buyer, tenant, merchant, and order authorization FIRST
  const callerBuyer = trimNonEmptyOrNull(given.callerAuth?.buyerId);
  const callerTenant = trimNonEmptyOrNull(given.callerAuth?.tenantScope);
  const callerMerchant = trimNonEmptyOrNull(given.callerAuth?.merchantScope);
  const callerOrder = trimNonEmptyOrNull(given.callerAuth?.orderId);
  const authMatch =
    callerBuyer !== null &&
    callerTenant !== null &&
    callerMerchant !== null &&
    callerOrder !== null &&
    callerBuyer === given.storedOrder.buyerId &&
    callerTenant === given.storedOrder.tenantScope &&
    callerMerchant === given.storedOrder.merchantScope &&
    callerOrder === given.storedOrder.orderId;
  if (!authMatch) {
    return {
      ...baseMeta,
      httpStatus: 404,
      code: 'recovery_not_found',
      digestCheckBypassedForExplicitPoll: false,
      retrySuppliedDigestIgnored,
      mismatchCategory: 'not_applicable',
      judgmentAnchor: 'authorization_entitlement',
      backfillPossible: false,
      backfillCode: null,
      backfilledDigest: null,
      permanentlyUndecidable: false,
      undecidableReason: null,
    };
  }

  // 2. Explicitly declared `{}` status/artifact poll bypasses body digest check by design
  if (
    given.requestKind === 'explicit_status_poll_empty_object' &&
    given.pollEndpointExplicitlyDeclared &&
    given.incomingRequest.rawBodyUtf8.trim() === '{}'
  ) {
    return {
      ...baseMeta,
      httpStatus: given.storedOrder.storedAnswerAvailable ? 200 : 202,
      code: given.storedOrder.storedAnswerAvailable ? 'stored_answer' : 'reconciliationRequired',
      digestCheckBypassedForExplicitPoll: true,
      retrySuppliedDigestIgnored,
      mismatchCategory: 'not_applicable',
      judgmentAnchor: 'explicit_poll_bypass',
      backfillPossible: false,
      backfillCode: null,
      backfilledDigest: null,
      permanentlyUndecidable: false,
      undecidableReason: null,
    };
  }

  // 3. Determine effective stored digest (including explicit auditable legacy backfill split)
  let effectiveStoredDigest = trimNonEmptyOrNull(given.storedOrder.storedRequestDigest);
  let backfillPossible = false;
  let backfillCode: 'request_digest_backfillable' | 'request_not_stored' | null = null;
  let backfilledDigest: string | null = null;

  if (effectiveStoredDigest === null) {
    if (
      given.storedOrder.storedOriginalRequestBytesUtf8 === null ||
      given.storedOrder.storedOriginalMetadata === null
    ) {
      return {
        ...baseMeta,
        httpStatus: 409,
        code: 'request_not_stored',
        digestCheckBypassedForExplicitPoll: false,
        retrySuppliedDigestIgnored,
        mismatchCategory: 'undecidable_legacy',
        judgmentAnchor: 'legacy_evidence_missing',
        backfillPossible: false,
        backfillCode: 'request_not_stored',
        backfilledDigest: null,
        permanentlyUndecidable: true,
        undecidableReason: 'original_request_bytes_never_stored',
      };
    }
    if (given.storedOrder.storedDigestAlgorithm !== 'agent-os-x402-request-binding-v6') {
      return {
        ...baseMeta,
        httpStatus: 409,
        code: 'request_not_stored',
        digestCheckBypassedForExplicitPoll: false,
        retrySuppliedDigestIgnored,
        mismatchCategory: 'undecidable_legacy',
        judgmentAnchor: 'legacy_evidence_missing',
        backfillPossible: false,
        backfillCode: 'request_not_stored',
        backfilledDigest: null,
        permanentlyUndecidable: true,
        undecidableReason: 'digest_algorithm_unknown',
      };
    }
    backfilledDigest = computeRequestBinding({
      ...given.storedOrder.storedOriginalMetadata,
      rawBodyUtf8: given.storedOrder.storedOriginalRequestBytesUtf8,
    }).requestDigest;
    effectiveStoredDigest = backfilledDigest;
    backfillPossible = true;
    backfillCode = 'request_digest_backfillable';
  }

  // 4. Recompute incoming digest strictly from incoming metadata + rawBodyUtf8 (NEVER trust retrySuppliedDigest!)
  if (!given.incomingRequest.metadata) {
    return {
      ...baseMeta,
      httpStatus: 409,
      code: 'request_terms_mismatch',
      digestCheckBypassedForExplicitPoll: false,
      retrySuppliedDigestIgnored,
      mismatchCategory: 'changed_body_or_terms',
      judgmentAnchor: 'canonical_request_digest',
      backfillPossible,
      backfillCode,
      backfilledDigest,
      permanentlyUndecidable: false,
      undecidableReason: null,
    };
  }

  const incomingDigest = computeRequestBinding({
    ...given.incomingRequest.metadata,
    rawBodyUtf8: given.incomingRequest.rawBodyUtf8,
  }).requestDigest;

  if (incomingDigest !== effectiveStoredDigest) {
    const priceChanged =
      given.storedOrder.storedOriginalMetadata !== null &&
      given.incomingRequest.metadata.amount !== given.storedOrder.storedOriginalMetadata.amount;
    return {
      ...baseMeta,
      httpStatus: 409,
      code: 'request_terms_mismatch',
      digestCheckBypassedForExplicitPoll: false,
      retrySuppliedDigestIgnored,
      mismatchCategory: priceChanged ? 'changed_price_or_stale_quote' : 'changed_body_or_terms',
      judgmentAnchor: 'canonical_request_digest',
      backfillPossible,
      backfillCode,
      backfilledDigest,
      permanentlyUndecidable: false,
      undecidableReason: null,
    };
  }

  // 5. Byte-identical terms! Distinguish original signature vs fresh signature (NEVER request_terms_mismatch!)
  //    Under stored-answer, an unavailable artifact returns 202 reconciliationRequired (never 200 stored_answer).
  const incomingAuth = trimNonEmptyOrNull(given.incomingRequest.incomingAuthorizationDigest);
  if (incomingAuth !== null && incomingAuth !== given.storedOrder.originalAuthorizationDigest) {
    if (given.freshSignatureBranch === 'strict-conflict') {
      return {
        ...baseMeta,
        httpStatus: 409,
        code: 'payment_identifier_conflict',
        digestCheckBypassedForExplicitPoll: false,
        retrySuppliedDigestIgnored,
        mismatchCategory: 'none_terms_identical',
        judgmentAnchor: 'rail_authorization_state_and_profile_branch',
        backfillPossible,
        backfillCode,
        backfilledDigest,
        permanentlyUndecidable: false,
        undecidableReason: null,
      };
    }
    return {
      ...baseMeta,
      httpStatus: given.storedOrder.storedAnswerAvailable ? 200 : 202,
      code: given.storedOrder.storedAnswerAvailable ? 'stored_answer' : 'reconciliationRequired',
      digestCheckBypassedForExplicitPoll: false,
      retrySuppliedDigestIgnored,
      mismatchCategory: 'none_terms_identical',
      judgmentAnchor: 'rail_authorization_state_and_profile_branch',
      backfillPossible,
      backfillCode,
      backfilledDigest,
      permanentlyUndecidable: false,
      undecidableReason: null,
    };
  }

  return {
    ...baseMeta,
    httpStatus: given.storedOrder.storedAnswerAvailable ? 200 : 202,
    code: given.storedOrder.storedAnswerAvailable ? 'stored_answer' : 'reconciliationRequired',
    digestCheckBypassedForExplicitPoll: false,
    retrySuppliedDigestIgnored,
    mismatchCategory: 'none_terms_identical',
    judgmentAnchor: 'canonical_request_digest',
    backfillPossible,
    backfillCode,
    backfilledDigest,
    permanentlyUndecidable: false,
    undecidableReason: null,
  };
}

// Child-process CLI entry point for real cross-process journal restart & crash-recovery verification
const isDirect = process.argv[1]?.replace(/\\/g, '/').endsWith('x402-recovery-v6-engine.ts');
if (isDirect && process.argv.includes('--crash-test-client-ledger')) {
  const ledgerPath = process.argv[process.argv.indexOf('--crash-test-client-ledger') + 1];
  const phase = process.argv[process.argv.indexOf('--phase') + 1];
  const reqJson = process.argv[process.argv.indexOf('--entry-json') + 1];
  const holdIdx = process.argv.indexOf('--hold-ms');
  const holdMs = holdIdx >= 0 ? Number(process.argv[holdIdx + 1]) : 30000;
  assert.ok(ledgerPath && phase && reqJson, 'Missing required crash-test client-ledger args');
  const params = JSON.parse(readFileSync(reqJson, 'utf8')) as Parameters<
    DurableClientRecoveryLedger['beginPendingPayment']
  >[0];
  const debugHooks: ClientLedgerDebugHooks = {};
  if (phase === 'before_rename') {
    debugHooks.beforeRename = (tmpPath, lockPath, token) => {
      process.stdout.write(
        JSON.stringify({ ready: true, phase, pid: process.pid, tmpPath, lockPath, token }) + '\n',
      );
      sleepSyncMs(holdMs);
    };
  } else if (phase === 'after_rename') {
    debugHooks.afterRenameBeforeUnlock = (lockPath, token) => {
      process.stdout.write(
        JSON.stringify({ ready: true, phase, pid: process.pid, lockPath, token }) + '\n',
      );
      sleepSyncMs(holdMs);
    };
  } else if (phase === 'hold_active') {
    debugHooks.beforeRename = (tmpPath, lockPath, token) => {
      process.stdout.write(
        JSON.stringify({ ready: true, phase, pid: process.pid, tmpPath, lockPath, token }) + '\n',
      );
      sleepSyncMs(holdMs);
    };
  }
  const ledger = new DurableClientRecoveryLedger(ledgerPath, '10000', { debugHooks });
  ledger.beginPendingPayment(params);
  process.stdout.write(JSON.stringify({ done: true, phase, pid: process.pid }) + '\n');
} else if (isDirect && process.argv.includes('--begin-pending-client-ledger')) {
  const ledgerPath = process.argv[process.argv.indexOf('--begin-pending-client-ledger') + 1];
  const reqJson = process.argv[process.argv.indexOf('--entry-json') + 1];
  assert.ok(ledgerPath && reqJson, 'Missing required begin-pending client-ledger args');
  const params = JSON.parse(readFileSync(reqJson, 'utf8')) as Parameters<DurableClientRecoveryLedger['beginPendingPayment']>[0];
  const ledger = new DurableClientRecoveryLedger(ledgerPath);
  try {
    const entry = ledger.beginPendingPayment(params);
    const budget = ledger.getBudgetSummary();
    process.stdout.write(
      JSON.stringify({
        pid: process.pid,
        ok: true,
        entry,
        budget: {
          total: budget.total.toString(),
          locked: budget.locked.toString(),
          spent: budget.spent.toString(),
          available: budget.available.toString(),
        },
      }),
    );
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        pid: process.pid,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
} else if (isDirect && process.argv.includes('--reload-client-ledger')) {
  const ledgerPath = process.argv[process.argv.indexOf('--reload-client-ledger') + 1];
  const paymentId = process.argv[process.argv.indexOf('--payment-id') + 1];
  const probeJson = process.argv[process.argv.indexOf('--probe-json') + 1];
  assert.ok(ledgerPath && paymentId && probeJson, 'Missing required client-ledger child-process args');
  const probePayload = JSON.parse(readFileSync(probeJson, 'utf8')) as {
    resolverResponse?: ClientLedgerTransitionInput['resolverResponse'];
    eip3009Fixture?: Eip3009Fixture | null;
    validBeforeExpiredByClockOnly?: boolean;
    nowSec?: number;
    allowSettledDeliveryProbe?: boolean;
    throwMessage?: string;
    delayMs?: number;
  };
  const ledger = new DurableClientRecoveryLedger(ledgerPath);
  let probeCalled = false;
  const result = await ledger.reconcile(
    paymentId,
    async () => {
      probeCalled = true;
      if (typeof probePayload.delayMs === 'number' && probePayload.delayMs > 0) {
        await new Promise((r) => setTimeout(r, probePayload.delayMs));
      }
      if (probePayload.throwMessage) {
        throw new Error(probePayload.throwMessage);
      }
      return probePayload;
    },
    { allowSettledDeliveryProbe: probePayload.allowSettledDeliveryProbe === true },
  );
  ledger.reloadFromDisk();
  const entry = ledger.snapshot.entries.find((e) => e.paymentIdentifier === paymentId)!;
  const budget = ledger.getBudgetSummary();
  process.stdout.write(
    JSON.stringify({
      pid: process.pid,
      probeCalled,
      result,
      entry,
      budget: {
        total: budget.total.toString(),
        locked: budget.locked.toString(),
        spent: budget.spent.toString(),
        available: budget.available.toString(),
      },
    }),
  );
} else if (isDirect && process.argv.includes('--reload-journal')) {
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
