// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Autonomous Agent Labor Market Coordinator (`@agent-os-protocol/concordium-commerce`,
 * Phase 37 / Sprint `37.5.0` / `v5.7.0`).
 *
 * Connects verified specialists (`AgentPassport` v2 + proof-backed anti-Sybil reputation +
 * optional `v5.5.0` `JobDefinitionContract` / `v5.6.0` `jobServiceRef`) to owner-signed
 * Spend Control, atomic SQLite WAL (`BEGIN IMMEDIATE`) multi-asset budget reservations,
 * nested delegation attenuation, pre-payment `criteriaHash` timing enforcement, independent
 * 5-observation settlement separation, M-of-N dispute arbitration, and a pinned versioned
 * local x402 recovery profile (`x402-recovery-profile/v1-local`).
 *
 * Security invariants:
 *  - Fresh profiles in `browse_only` mode are always denied.
 *  - Hard-limit breaches ALWAYS deny — never escalate into an override approval.
 *  - Eligible orders within hard limits above `autoApproveMax` escalate to `approval_pending`
 *    while holding budget capacity atomically across connections.
 *  - Token purchase units and fee units are tracked separately in exact `BigInt` atomic integers.
 *  - Simulated references (`sim_...`) are strictly confined to `settlementMode: 'simulated'`;
 *    `verified_live` fails closed without an injected `LiveSettlementTransportVerifier`.
 *  - Caller-supplied verdicts are strictly rejected; digest match alone never releases funds.
 *  - Missing or post-funding `criteriaHash` commitments yield `criteria_timing_unproven`.
 *  - At most one finalized disposition is permitted per funded agreement.
 */

import { createHash, randomUUID, type KeyObject } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import {
  canonicalDecisionJson,
  computeProofBackedReputation,
  computeRequestTermsDigest,
  computeVerifierContractSha256,
  exportGovernanceAuditBundle,
  runTaskVerifier,
  verifyAgentPassport,
  verifyDecisionReceipt,
  type AgentPassport,
  type DecisionReceipt,
  type GovernanceAuditBundle,
  type ProofBackedReputationSummary,
  type ReputationProofBinding,
  type TaskVerifierContract,
  type VerificationVerdict,
  type VerifiedReputationProof,
} from '@agent-os-protocol/protocol-core';
import {
  SPEND_CONTROL_ERROR_CODES,
  evaluateSpendControlDecision,
  validateSpendControlPolicy,
  type PinnedUsdRate,
  type SignedSpendControlPolicy,
  type SpendBudgetUsageSnapshot,
} from './spend-control-policy.js';
import { ensureSharedSqliteFile } from './shared-sqlite-file.js';

// ── Constants & Error Codes ──

export const X402_RECOVERY_PROFILE = Object.freeze({
  profileId: 'x402-recovery-profile/v1-local',
  upstreamProposal: 'x402-foundation/x402#4774',
  upstreamStatus: 'open_proposed',
  localBehaviorOnly: true,
} as const);

export const LABOR_MARKET_ERROR_CODES = {
  SPECIALIST_NOT_FOUND: 'LABOR_SPECIALIST_NOT_FOUND',
  PASSPORT_INVALID: 'LABOR_PASSPORT_INVALID',
  PURCHASE_TERMS_MISMATCH: 'LABOR_PURCHASE_TERMS_MISMATCH',
  CONTRACT_NOT_FOUND: 'LABOR_CONTRACT_NOT_FOUND',
  INVALID_STATE: 'LABOR_INVALID_STATE',
  HARD_LIMIT_DENIED: 'LABOR_HARD_LIMIT_DENIED',
  DELEGATION_ATTENUATION_VIOLATION: 'LABOR_DELEGATION_ATTENUATION_VIOLATION',
  RECEIPT_INVALID: 'LABOR_RECEIPT_INVALID',
  LIVE_TRANSPORT_UNAVAILABLE: 'ESCROW_LIVE_TRANSPORT_UNAVAILABLE',
  SIMULATED_REF_FORBIDDEN_IN_LIVE: 'LABOR_SIMULATED_REF_FORBIDDEN_IN_LIVE',
  SIMULATED_REF_PREFIX_REQUIRED: 'LABOR_SIMULATED_REF_PREFIX_REQUIRED',
  CALLER_VERDICT_FORBIDDEN: 'LABOR_CALLER_VERDICT_FORBIDDEN',
  CRITERIA_TIMING_UNPROVEN: 'criteria_timing_unproven',
  ESCROW_DISPUTE_HELD: 'LABOR_ESCROW_DISPUTE_HELD',
  DISPOSITION_ALREADY_FINALIZED: 'LABOR_DISPOSITION_ALREADY_FINALIZED',
  ARBITRATOR_UNAUTHORIZED: 'LABOR_ARBITRATOR_UNAUTHORIZED',
  ARBITRATOR_QUORUM_NOT_MET: 'LABOR_ARBITRATOR_QUORUM_NOT_MET',
  RESOLUTION_DIGEST_MISMATCH: 'LABOR_RESOLUTION_DIGEST_MISMATCH',
  RECOVERY_REQUIRES_CONFIRMED_PAYMENT: 'LABOR_RECOVERY_REQUIRES_CONFIRMED_PAYMENT',
  HEDERA_FRESH_TX_REQUIRES_DECISION: 'HEDERA_FRESH_TX_REQUIRES_NEW_PURCHASE_DECISION',
  INVALID_INPUT: 'LABOR_INVALID_INPUT',
  VERIFIER_DIGEST_MISMATCH: 'LABOR_VERIFIER_DIGEST_MISMATCH',
} as const;

export class LaborMarketError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(`${code}: ${message}`);
    this.name = 'LaborMarketError';
  }
}

// ── Types ──

export type SettlementPath = 'immediate_x402' | 'escrow_funding';
export type SettlementMode = 'simulated' | 'verified_live';

export type PaymentObservation =
  | 'not_started'
  | 'pending_finality'
  | 'confirmed'
  | 'uncertain'
  | 'confirmed_absent'
  | 'failed';

export type FulfillmentObservation =
  | 'not_started'
  | 'in_progress'
  | 'delivered'
  | 'reconciliation_required'
  | 'failed';

export type BuyerAcceptanceObservation =
  | 'pending'
  | 'accepted'
  | 'rejected'
  | 'on_hold';

export type ArtifactAvailabilityObservation =
  | 'unavailable'
  | 'available_unverified'
  | 'available_digest_verified'
  | 'digest_mismatch';

export type EscrowDispositionObservation =
  | 'not_applicable'
  | 'awaiting_funding'
  | 'funded_locked'
  | 'on_hold'
  | 'dispute_held'
  | 'released'
  | 'returned'
  | 'settled_by_arbitration';

export type LaborContractStatus =
  | 'denied'
  | 'approval_pending'
  | 'reserved'
  | 'funding_pending'
  | 'funded'
  | 'on_hold'
  | 'disputed'
  | 'released'
  | 'returned'
  | 'settled_by_arbitration';

export type LaborDisputeDecision = 'refund_buyer' | 'release_seller' | 'partial_settlement';

export interface JobDefinitionRef {
  jobDefinitionId: string;
  revision: string;
  contentSha256: string;
}

export interface JobServiceRef {
  serviceId: string;
  activeRevision: number;
}

export interface SpecialistListing {
  specialistDid: string;
  displayName: string;
  description: string;
  payeeAddress: string;
  sellerOrigin: string;
  serviceSlug: string;
  supportedNetworks: string[];
  supportedAssetIds: string[];
  capabilities: string[];
  passport?: AgentPassport;
  passportVerified: boolean;
  reputation: ProofBackedReputationSummary;
  jobDefinitionRef?: JobDefinitionRef;
  jobServiceRef?: JobServiceRef;
  registeredAt: string;
  updatedAt: string;
}

export interface RegisterSpecialistInput {
  specialistDid: string;
  displayName: string;
  description?: string;
  payeeAddress: string;
  sellerOrigin: string;
  serviceSlug?: string;
  supportedNetworks: string[];
  supportedAssetIds: string[];
  capabilities: string[];
  passport?: AgentPassport;
  passportOptions?: {
    trustedIssuerPublicKeyPems?: string[];
    revokedPassportIds?: string[];
    nowIso?: string;
  };
  /** Proof-backed reputation entries ONLY — unsigned ratings are rejected inside computeProofBackedReputation. */
  reputationProofs?: VerifiedReputationProof[];
  reputationBinding?: ReputationProofBinding;
  /** Ignored / stripped — self-claimed numeric ratings can never set reputationScore. */
  selfClaimedRating?: unknown;
  jobDefinitionRef?: JobDefinitionRef;
  jobServiceRef?: JobServiceRef;
  nowIso?: string;
}

export interface ListSpecialistsQuery {
  query?: string;
  capability?: string;
  network?: string;
  assetId?: string;
  jobDefinitionId?: string;
  minReputationScore?: number;
  page?: number;
  pageSize?: number;
}

export interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  page_size: number;
}

export interface CriteriaCommitmentRecord {
  commitmentEvidenceId: string;
  criteriaHash: string;
  verifierContractSha256: string;
  committedBy: string;
  committedAt: string;
  evidenceRef: string;
}

export interface ParentDelegationCeiling {
  remainingBudgetAtomic: string;
  expiresAt: string;
  maxDelegationDepth: number;
  currentDepth: number;
  allowedSpecialistDids?: string[];
  allowedVerifierSha256s?: string[];
}

export interface LaborContractTerms {
  purchaseId: string;
  principalDid: string;
  specialistDid: string;
  taskSpec: string;
  network: string;
  assetId: string;
  feeAssetId: string;
  maxBudgetAtomic: string;
  maxFeeAtomic: string;
  expiresAt: string;
  payeeAddress?: string;
  sellerOrigin?: string;
  serviceSlug?: string;
  spendPolicyId: string;
  spendPolicyVersion: number;
  spendPolicyDigest: string;
  verifierContractSha256: string;
  criteriaHash: string;
  commitmentEvidenceId: string;
  settlementPath: SettlementPath;
  settlementMode: SettlementMode;
  arbitrators: string[];
  requiredArbitratorQuorum: number;
  parentContractId?: string;
  jobDefinitionRef?: JobDefinitionRef;
  jobServiceRef?: JobServiceRef;
}

export interface ProposeHireInput {
  purchaseId: string;
  principalDid: string;
  specialistDid: string;
  taskSpec: string;
  termsDigest?: string;
  network: string;
  assetId: string;
  feeAssetId?: string;
  maxBudgetAtomic: string;
  feeTerms: { maxFeeAtomic: string };
  expiresAt: string;
  spendPolicy: SignedSpendControlPolicy;
  policyFrozen?: boolean;
  policyRevoked?: boolean;
  supersededByVersion?: number;
  liveBindingNonce?: string;
  livePayerAddress?: string;
  verifyOwnerSignature?: (policy: SignedSpendControlPolicy) => boolean;
  payerAvailableAssetAtomic: bigint | null;
  payerAvailableFeeAtomic?: bigint | null;
  pinnedUsdRate?: PinnedUsdRate | null;
  verifierContract: TaskVerifierContract;
  verifierContractSha256?: string;
  criteriaHash: string;
  commitmentEvidenceId: string;
  settlementPath: SettlementPath;
  settlementMode: SettlementMode;
  arbitrators?: string[];
  requiredArbitratorQuorum?: number;
  parentContractId?: string;
  parentDelegation?: ParentDelegationCeiling;
  /** Optional freshness bound for specialist reputation records (ms). Fails closed if stale. */
  maxReputationAgeMs?: number;
  jobDefinitionRef?: JobDefinitionRef;
  jobServiceRef?: JobServiceRef;
  nowIso?: string;
}

export interface LaborContractRecord {
  contractId: string;
  purchaseId: string;
  budgetId: string;
  status: LaborContractStatus;
  terms: LaborContractTerms;
  termsDigest: string;
  verifierContract: TaskVerifierContract;
  computedUsdMicros?: string;
  commitmentAtProposalSha256?: string;
  disputeEvidenceSha256?: string;
  pendingDisposition?: {
    operationId: string;
    kind: 'verify_and_release' | 'resolve_dispute';
    fingerprint: string;
    disposition: NonNullable<LaborContractRecord['finalDisposition']>;
    sellerSharePct: number;
  };
  spendDecisionCode?: string;
  spendDecisionReason?: string;
  delegationDepth: number;
  approvalReceiptDigest?: string;
  lockRef?: string;
  fundingTxHash?: string;
  fundedAt?: string;
  deliveredAt?: string;
  deliverableSha256?: string;
  evidenceBundleId?: string;
  criteriaTimingStatus?: 'proven_pre_payment' | 'criteria_timing_unproven';
  verificationVerdict?: VerificationVerdict;
  disputeReason?: string;
  disputeEvidenceBundle?: GovernanceAuditBundle;
  settlementRef?: string;
  settlementOperationId?: string;
  finalDisposition?: 'released' | 'returned' | 'settled_by_arbitration';
  sellerSharePct?: number;
  buyerRefundPct?: number;
  settledAt?: string;
  paymentObservation: PaymentObservation;
  fulfillmentObservation: FulfillmentObservation;
  buyerAcceptanceObservation: BuyerAcceptanceObservation;
  artifactAvailabilityObservation: ArtifactAvailabilityObservation;
  escrowDispositionObservation: EscrowDispositionObservation;
  autoRetryPaused: boolean;
  additionalProviderCalls: number;
  recoveryProfileId: string;
  lastRecoverySignal?: string;
  retryAfterSec?: number;
  lastObservedRef?: string;
  lastObservedAt?: string;
  lastObservationReason?: string;
  nextPermittedAction?: string;
  unresolvedAmountAtomic?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ObservationJournalEntry {
  journalId: number;
  contractId: string;
  operationId: string;
  kind: string;
  amountAtomic: string;
  providerRef?: string;
  observedAt: string;
  reason: string;
  nextPermittedAction: string;
  payloadJson: string;
}

export interface LiveSettlementTransportVerifier {
  verifyFinalizedFunding(input: {
    contractId: string;
    purchaseId: string;
    network: string;
    assetId: string;
    amountAtomic: string;
    lockRef: string;
    beneficiary: string;
  }): Promise<{
    outcome: 'pending_finality' | 'confirmed' | 'uncertain' | 'confirmed_absent' | 'failed';
    txHash?: string;
    finalizedAt?: string;
    reason?: string;
  }>;
  /** Read-only reconciliation by the original operation identity. Never broadcast here. */
  lookupFinalDisposition?: LiveSettlementTransportVerifier['executeFinalDisposition'];
  executeFinalDisposition(input: {
    contractId: string;
    purchaseId: string;
    operationId: string;
    disposition: 'released' | 'returned' | 'settled_by_arbitration';
    lockRef: string;
    network: string;
    assetId: string;
    amountAtomic: string;
    sellerSharePct: number;
    buyerRefundPct: number;
  }): Promise<{
    outcome: 'pending_finality' | 'confirmed';
    settlementRef?: string;
    settledAt?: string;
  }>;
}

export interface ScopedVerifierAttestation {
  attestationId: string;
  verifierContractSha256: string;
  deliverableSha256: string;
  passed: boolean;
  summary: string;
  receipt: DecisionReceipt;
}

export interface VerifyAndSettleInput {
  contractId: string;
  operationId: string;
  deliverableBytes?: Uint8Array | Buffer;
  deliverableSha256?: string;
  deliverableWorkspaceDir?: string;
  evidenceBundleId?: string;
  verifierAttestation?: ScopedVerifierAttestation;
  trustedAttestationKeys?: ReadonlyArray<KeyObject | string>;
  /** Strictly rejected if supplied without independent verification. */
  callerClaimedVerdict?: unknown;
  deliveredAt?: string;
  nowIso?: string;
}

export interface RecordFundingObservationInput {
  contractId: string;
  operationId: string;
  outcome: 'pending_finality' | 'confirmed' | 'uncertain' | 'confirmed_absent' | 'failed';
  lockRef?: string;
  txHash?: string;
  finalizedAt?: string;
  nowIso?: string;
}

export interface X402RecoverySignal {
  contractId: string;
  operationId?: string;
  expectedAmountAtomic?: string;
  providerRef?: string;
  observedAt?: string;
  httpStatus: 409 | 503 | 202;
  errorCode?: 'operation_in_flight' | 'payment_unresolved';
  reconciliationRequired?: boolean;
  retryAfterSec?: number;
  nowIso?: string;
}

export interface HederaObservationInput {
  evidenceStatus: 'inconclusive' | 'confirmed_final' | 'absent_candidate';
  validUntilMs: number;
  observedAtMs: number;
  authoritativeLookupCoveredFullWindow: boolean;
  /** Optional consensus node identity providing the observation. */
  nodeId?: string;
  /** Deprecated. Node identity is always required to establish absence. */
  requireNodeSpecificEvidence?: boolean;
  freshTransactionId?: string;
  explicitNewPurchaseDecisionId?: string;
}

export interface HederaObservationOutcome {
  status: 'unknown' | 'confirmed_final' | 'confirmed_absent';
  mayRetryWithFreshTx: boolean;
  reason: string;
}

// ── SQLite Abstraction ──

interface SqliteStatementLike {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface DatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

const requireSqlite = createRequire(import.meta.url);

function openLaborMarketDb(dbPath: string): DatabaseSyncLike {
  const mod = requireSqlite('node:sqlite') as { DatabaseSync: new (path: string) => DatabaseSyncLike };
  if (dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
    mkdirSync(dirname(dbPath), { recursive: true });
    ensureSharedSqliteFile(dbPath);
  }
  return new mod.DatabaseSync(dbPath);
}

// ── Helpers ──

const SHA256_RE = /^[a-f0-9]{64}$/;
const ALL_ZERO_SHA256_RE = /^0{64}$/;
const NON_NEGATIVE_INT_RE = /^(0|[1-9]\d*)$/;

function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function parseAtomic(raw: string, field: string): bigint {
  const trimmed = String(raw ?? '').trim();
  if (!NON_NEGATIVE_INT_RE.test(trimmed)) {
    throw new LaborMarketError(
      LABOR_MARKET_ERROR_CODES.INVALID_INPUT,
      `${field} must be an exact non-negative integer base-unit string.`,
      { field, value: raw },
    );
  }
  return BigInt(trimmed);
}

function utcDayKey(iso: string): string {
  const ms = Date.parse(iso);
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString().slice(0, 10);
}

function isHardLimitOrPolicyDenial(code: string | undefined): boolean {
  return code !== SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED;
}

export function computeLaborTermsDigest(terms: LaborContractTerms): string {
  return computeRequestTermsDigest({
    title: `Labor Market Hire: ${terms.purchaseId}`,
    category: 'general',
    terms: JSON.parse(canonicalDecisionJson(terms)) as Record<string, unknown>,
  });
}

export function computeLaborDisputeResolutionDigest(params: {
  contractId: string;
  purchaseId: string;
  decision: LaborDisputeDecision;
  sellerSharePct: number;
  evidenceBundleSha256: string;
}): string {
  return computeRequestTermsDigest({
    title: `Labor Market Dispute Resolution: ${params.contractId}`,
    category: 'general',
    terms: {
      contract_id: params.contractId,
      purchase_id: params.purchaseId,
      decision: params.decision,
      seller_share_pct: params.sellerSharePct,
      evidence_bundle_sha256: params.evidenceBundleSha256,
    },
  });
}

/**
 * Evaluates Hedera transaction finality/absence conservatively:
 * - Inconclusive evidence stays `'unknown'`.
 * - `'confirmed_absent'` requires expired validity AND an authoritative full-window lookup.
 * - Supplying a `freshTransactionId` requires an explicit new purchase decision ID.
 */
export function evaluateHederaObservation(input: HederaObservationInput): HederaObservationOutcome {
  if (input.freshTransactionId?.trim() && !input.explicitNewPurchaseDecisionId?.trim()) {
    throw new LaborMarketError(
      LABOR_MARKET_ERROR_CODES.HEDERA_FRESH_TX_REQUIRES_DECISION,
      'Submitting a fresh Hedera transaction ID requires an explicit new purchase decision ID.',
      { freshTransactionId: input.freshTransactionId },
    );
  }
  if (input.evidenceStatus === 'confirmed_final') {
    return {
      status: 'confirmed_final',
      mayRetryWithFreshTx: false,
      reason: 'Authoritative finality confirmed on Hedera.',
    };
  }
  if (input.evidenceStatus === 'inconclusive') {
    return {
      status: 'unknown',
      mayRetryWithFreshTx: false,
      reason: 'Evidence is inconclusive; keep reservation and do not infer absence.',
    };
  }
  const expired = input.observedAtMs > input.validUntilMs;
  const nodeMissing = !/^\d+\.\d+\.\d+$/.test(input.nodeId?.trim() ?? '');
  if (input.evidenceStatus !== 'absent_candidate' || !Number.isSafeInteger(input.validUntilMs) ||
      !Number.isSafeInteger(input.observedAtMs) || !expired || input.authoritativeLookupCoveredFullWindow !== true || nodeMissing) {
    return {
      status: 'unknown',
      mayRetryWithFreshTx: false,
      reason: nodeMissing
        ? 'confirmed_absent requires node-specific evidence in addition to expired validity and full-window lookup.'
        : 'confirmed_absent requires expired validity window AND authoritative lookup covering the full window.',
    };
  }
  return {
    status: 'confirmed_absent',
    mayRetryWithFreshTx: Boolean(input.explicitNewPurchaseDecisionId?.trim()),
    reason: input.explicitNewPurchaseDecisionId?.trim()
      ? 'Transaction expired and authoritative full-window lookup confirmed absence; new purchase decision recorded.'
      : 'Transaction expired and authoritative full-window lookup confirmed absence; fresh attempt still requires a new purchase decision.',
  };
}

// ── Coordinator ──

export interface AgentLaborMarketCoordinatorOptions {
  dbPath?: string;
  liveTransport?: LiveSettlementTransportVerifier;
  defaultTrustedApproverKeys?: ReadonlyArray<KeyObject | string>;
}

const ACTIVE_HOLD_STATUSES: ReadonlySet<LaborContractStatus> = new Set([
  'approval_pending',
  'reserved',
  'funding_pending',
  'funded',
  'on_hold',
  'disputed',
]);

const SETTLED_COMMITTED_STATUSES: ReadonlySet<LaborContractStatus> = new Set([
  'released',
  'settled_by_arbitration',
]);

const FINALIZED_DISPOSITIONS: ReadonlySet<LaborContractStatus> = new Set([
  'released',
  'returned',
  'settled_by_arbitration',
]);

export class AgentLaborMarketCoordinator {
  private readonly db: DatabaseSyncLike;
  private readonly liveTransport?: LiveSettlementTransportVerifier;
  private readonly defaultTrustedApproverKeys: ReadonlyArray<KeyObject | string>;

  constructor(options: AgentLaborMarketCoordinatorOptions = {}) {
    this.db = openLaborMarketDb(options.dbPath ?? ':memory:');
    if (options.liveTransport && (!options.dbPath?.trim() || options.dbPath === ':memory:')) {
      this.db.close();
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_INPUT, 'A transport requires a durable database.');
    }
    this.liveTransport = options.liveTransport;
    this.defaultTrustedApproverKeys = options.defaultTrustedApproverKeys ?? [];
    this.initSchema();
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS lm_specialists (
        specialist_did TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        reputation_score REAL NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS lm_criteria_commitments (
        commitment_evidence_id TEXT PRIMARY KEY,
        criteria_hash TEXT NOT NULL,
        verifier_contract_sha256 TEXT NOT NULL,
        committed_by TEXT NOT NULL,
        committed_at TEXT NOT NULL,
        evidence_ref TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS lm_contracts (
        contract_id TEXT PRIMARY KEY,
        purchase_id TEXT NOT NULL UNIQUE,
        budget_id TEXT NOT NULL,
        network TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        fee_asset_id TEXT NOT NULL,
        max_budget_atomic TEXT NOT NULL,
        max_fee_atomic TEXT NOT NULL,
        parent_contract_id TEXT,
        terms_digest TEXT NOT NULL,
        status TEXT NOT NULL,
        day_key TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_lm_contracts_budget ON lm_contracts(budget_id, network);
      CREATE INDEX IF NOT EXISTS idx_lm_contracts_parent ON lm_contracts(parent_contract_id);

      CREATE TABLE IF NOT EXISTS lm_operations (
        contract_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (contract_id, operation_id)
      );

      CREATE TABLE IF NOT EXISTS lm_observation_journal (
        journal_id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        amount_atomic TEXT NOT NULL,
        provider_ref TEXT,
        observed_at TEXT NOT NULL,
        reason TEXT NOT NULL,
        next_permitted_action TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_lm_obs_journal_contract ON lm_observation_journal(contract_id, journal_id);
    `);
  }

  private appendObservationJournal(entry: Omit<ObservationJournalEntry, 'journalId'>): void {
    this.db
      .prepare(
        `INSERT INTO lm_observation_journal (
           contract_id, operation_id, kind, amount_atomic, provider_ref,
           observed_at, reason, next_permitted_action, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.contractId,
        entry.operationId,
        entry.kind,
        entry.amountAtomic,
        entry.providerRef ?? null,
        entry.observedAt,
        entry.reason,
        entry.nextPermittedAction,
        entry.payloadJson,
      );
  }

  listObservationJournal(contractId: string): ObservationJournalEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM lm_observation_journal WHERE contract_id = ? ORDER BY journal_id ASC')
      .all(contractId);
    return rows.map((row) => ({
      journalId: Number(row.journal_id),
      contractId: String(row.contract_id),
      operationId: String(row.operation_id),
      kind: String(row.kind),
      amountAtomic: String(row.amount_atomic),
      ...(row.provider_ref !== null && row.provider_ref !== undefined ? { providerRef: String(row.provider_ref) } : {}),
      observedAt: String(row.observed_at),
      reason: String(row.reason),
      nextPermittedAction: String(row.next_permitted_action),
      payloadJson: String(row.payload_json),
    }));
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure when connection already aborted.
      }
      throw err;
    }
  }

  private readContract(contractId: string): LaborContractRecord | null {
    const row = this.db
      .prepare('SELECT payload_json FROM lm_contracts WHERE contract_id = ?')
      .get(contractId);
    if (!row) return null;
    return JSON.parse(String(row.payload_json)) as LaborContractRecord;
  }

  private saveContract(record: LaborContractRecord): void {
    const dayKey = utcDayKey(record.settledAt ?? record.createdAt);
    this.db
      .prepare(
        `INSERT INTO lm_contracts (
           contract_id, purchase_id, budget_id, network, asset_id, fee_asset_id,
           max_budget_atomic, max_fee_atomic, parent_contract_id, terms_digest,
           status, day_key, payload_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(contract_id) DO UPDATE SET
           status = excluded.status,
           day_key = excluded.day_key,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.contractId,
        record.purchaseId,
        record.budgetId,
        record.terms.network,
        record.terms.assetId,
        record.terms.feeAssetId,
        record.terms.maxBudgetAtomic,
        record.terms.maxFeeAtomic,
        record.terms.parentContractId ?? null,
        record.termsDigest,
        record.status,
        dayKey,
        JSON.stringify(record),
        record.createdAt,
        record.updatedAt,
      );
  }

  private getOperation(contractId: string, operationId: string): { kind: string; fingerprint: string; result: LaborContractRecord } | null {
    if (!operationId?.trim()) throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_INPUT, 'operationId is required.');
    const row = this.db
      .prepare('SELECT kind, fingerprint, result_json FROM lm_operations WHERE contract_id = ? AND operation_id = ?')
      .get(contractId, operationId);
    if (!row) return null;
    return {
      kind: String(row.kind),
      fingerprint: String(row.fingerprint),
      result: JSON.parse(String(row.result_json)) as LaborContractRecord,
    };
  }

  private recordOperation(contractId: string, operationId: string, kind: string, fingerprint: string, result: LaborContractRecord, nowIso: string): void {
    this.db
      .prepare(
        'INSERT INTO lm_operations (contract_id, operation_id, kind, fingerprint, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(contractId, operationId, kind, fingerprint, JSON.stringify(result), nowIso);
  }

  private assertUnchanged(snapshot: LaborContractRecord): LaborContractRecord {
    const current = this.readContract(snapshot.contractId);
    if (!current || JSON.stringify(current) !== JSON.stringify(snapshot)) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_STATE, 'Contract changed. Read the current state before retrying.');
    }
    return current;
  }

  private assertActive(record: LaborContractRecord): void {
    if (record.pendingDisposition || !ACTIVE_HOLD_STATUSES.has(record.status) || record.status === 'approval_pending' || record.status === 'disputed') {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_STATE, 'This action requires an authorized, open contract without a pending disposition.');
    }
  }

  private assertNotFinalizedConflict(record: LaborContractRecord, desired: 'released' | 'returned' | 'settled_by_arbitration'): void {
    if (FINALIZED_DISPOSITIONS.has(record.status) || record.finalDisposition) {
      throw new LaborMarketError(
        LABOR_MARKET_ERROR_CODES.DISPOSITION_ALREADY_FINALIZED,
        `Contract "${record.contractId}" already finalized with disposition "${record.finalDisposition}"; cannot apply "${desired}".`,
        { contractId: record.contractId, existingDisposition: record.finalDisposition, requestedDisposition: desired },
      );
    }
  }

  // ── 1. Specialist Discovery & Proof-Backed Reputation ──

  async registerSpecialist(input: RegisterSpecialistInput): Promise<SpecialistListing> {
    const did = input.specialistDid?.trim();
    if (!did || !did.startsWith('did:')) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_INPUT, 'specialistDid must be a valid DID (did:...).');
    }
    if (!input.displayName?.trim() || !input.payeeAddress?.trim() || !input.sellerOrigin?.trim()) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_INPUT, 'displayName, payeeAddress, and sellerOrigin are required.');
    }

    let passportVerified = false;
    if (input.passport) {
      if (input.passport.payload.agentDid !== did) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.PASSPORT_INVALID,
          `AgentPassport agentDid "${input.passport.payload.agentDid}" does not match specialistDid "${did}".`,
        );
      }
      const res = await verifyAgentPassport(input.passport, input.passportOptions ?? {});
      if (!res.valid) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.PASSPORT_INVALID,
          `AgentPassport verification failed: ${res.reason ?? res.code}`,
          { passportCode: res.code },
        );
      }
      passportVerified = true;
    }

    const reputation = await computeProofBackedReputation(
      did,
      input.reputationProofs ?? [],
      input.reputationBinding,
    );

    const nowIso = input.nowIso ?? new Date().toISOString();
    const existing = this.getSpecialist(did);
    const listing: SpecialistListing = {
      specialistDid: did,
      displayName: input.displayName.trim(),
      description: (input.description ?? '').trim(),
      payeeAddress: input.payeeAddress.trim(),
      sellerOrigin: input.sellerOrigin.trim(),
      serviceSlug: (input.serviceSlug ?? 'labor-market-task').trim(),
      supportedNetworks: [...new Set(input.supportedNetworks.map((n) => n.trim()).filter(Boolean))],
      supportedAssetIds: [...new Set(input.supportedAssetIds.map((a) => a.trim()).filter(Boolean))],
      capabilities: [...new Set(input.capabilities.map((c) => c.trim().toLowerCase()).filter(Boolean))],
      ...(input.passport ? { passport: input.passport } : {}),
      passportVerified,
      reputation,
      ...(input.jobDefinitionRef ? { jobDefinitionRef: structuredClone(input.jobDefinitionRef) } : {}),
      ...(input.jobServiceRef ? { jobServiceRef: structuredClone(input.jobServiceRef) } : {}),
      registeredAt: existing?.registeredAt ?? nowIso,
      updatedAt: nowIso,
    };

    this.withImmediateTx(() => {
      this.db
        .prepare(
          `INSERT INTO lm_specialists (specialist_did, payload_json, reputation_score, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(specialist_did) DO UPDATE SET
             payload_json = excluded.payload_json,
             reputation_score = excluded.reputation_score,
             updated_at = excluded.updated_at`,
        )
        .run(did, JSON.stringify(listing), listing.reputation.trustScore, nowIso);
    });

    return listing;
  }

  getSpecialist(specialistDid: string): SpecialistListing | null {
    const row = this.db
      .prepare('SELECT payload_json FROM lm_specialists WHERE specialist_did = ?')
      .get(specialistDid.trim());
    if (!row) return null;
    return JSON.parse(String(row.payload_json)) as SpecialistListing;
  }

  listSpecialists(query: ListSpecialistsQuery = {}): PaginatedResult<SpecialistListing> {
    const page = Number.isSafeInteger(query.page) ? Math.max(1, query.page!) : 1;
    const pageSize = Number.isSafeInteger(query.pageSize) ? Math.max(1, Math.min(100, query.pageSize!)) : 20;
    const q = query.query?.trim().toLowerCase();
    const cap = query.capability?.trim().toLowerCase();
    const net = query.network?.trim();
    const asset = query.assetId?.trim();
    const jobDefId = query.jobDefinitionId?.trim();
    const minScore = query.minReputationScore ?? 0;

    const rows = this.db
      .prepare('SELECT payload_json FROM lm_specialists ORDER BY reputation_score DESC, specialist_did ASC')
      .all();

    const filtered = rows
      .map((r) => JSON.parse(String(r.payload_json)) as SpecialistListing)
      .filter((item) => {
        if (item.reputation.trustScore < minScore) return false;
        if (net && !item.supportedNetworks.includes(net)) return false;
        if (asset && !item.supportedAssetIds.includes(asset)) return false;
        if (cap && !item.capabilities.includes(cap)) return false;
        if (jobDefId && item.jobDefinitionRef?.jobDefinitionId !== jobDefId) return false;
        if (q) {
          const hay = `${item.specialistDid} ${item.displayName} ${item.description} ${item.capabilities.join(' ')}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

    const start = (page - 1) * pageSize;
    return {
      data: filtered.slice(start, start + pageSize),
      total: filtered.length,
      page,
      page_size: pageSize,
    };
  }

  // ── 2. Pre-Payment Criteria Commitment Ledger ──

  registerCriteriaCommitment(input: CriteriaCommitmentRecord): CriteriaCommitmentRecord {
    const id = input.commitmentEvidenceId?.trim();
    const criteriaHash = input.criteriaHash?.trim().toLowerCase();
    const verifierSha = input.verifierContractSha256?.trim().toLowerCase();
    if (
      !id ||
      !SHA256_RE.test(criteriaHash) ||
      ALL_ZERO_SHA256_RE.test(criteriaHash) ||
      !SHA256_RE.test(verifierSha) ||
      ALL_ZERO_SHA256_RE.test(verifierSha)
    ) {
      throw new LaborMarketError(
        LABOR_MARKET_ERROR_CODES.INVALID_INPUT,
        'commitmentEvidenceId, non-placeholder 64-hex criteriaHash, and non-placeholder 64-hex verifierContractSha256 are required.',
      );
    }
    if (!input.committedBy?.trim() || !input.evidenceRef?.trim() || !Number.isFinite(Date.parse(input.committedAt))) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_INPUT, 'Commitment author, time and evidence reference are required.');
    }
    const record: CriteriaCommitmentRecord = {
      commitmentEvidenceId: id,
      criteriaHash,
      verifierContractSha256: verifierSha,
      committedBy: input.committedBy.trim(),
      committedAt: input.committedAt,
      evidenceRef: input.evidenceRef.trim(),
    };
    this.withImmediateTx(() => {
      const existing = this.db
        .prepare('SELECT criteria_hash, verifier_contract_sha256, committed_at FROM lm_criteria_commitments WHERE commitment_evidence_id = ?')
        .get(id);
      if (existing) {
        if (
          String(existing.criteria_hash) !== criteriaHash ||
          String(existing.verifier_contract_sha256) !== verifierSha
        ) {
          throw new LaborMarketError(
            LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH,
            `Criteria commitment "${id}" already exists with different hash/verifier binding.`,
          );
        }
        return;
      }
      this.db
        .prepare(
          `INSERT INTO lm_criteria_commitments (
             commitment_evidence_id, criteria_hash, verifier_contract_sha256,
             committed_by, committed_at, evidence_ref
           ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.commitmentEvidenceId,
          record.criteriaHash,
          record.verifierContractSha256,
          record.committedBy,
          record.committedAt,
          record.evidenceRef,
        );
    });
    return this.getCriteriaCommitment(id)!;
  }

  getCriteriaCommitment(commitmentEvidenceId: string): CriteriaCommitmentRecord | null {
    const row = this.db
      .prepare('SELECT * FROM lm_criteria_commitments WHERE commitment_evidence_id = ?')
      .get(commitmentEvidenceId.trim());
    if (!row) return null;
    return {
      commitmentEvidenceId: String(row.commitment_evidence_id),
      criteriaHash: String(row.criteria_hash),
      verifierContractSha256: String(row.verifier_contract_sha256),
      committedBy: String(row.committed_by),
      committedAt: String(row.committed_at),
      evidenceRef: String(row.evidence_ref),
    };
  }

  // ── 3. Autonomous Sub-Hiring & Owner-Signed Spend Control ──

  proposeHire(input: ProposeHireInput): LaborContractRecord {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const purchaseId = input.purchaseId?.trim();
    if (!purchaseId || !input.principalDid?.trim() || !input.specialistDid?.trim() || !input.taskSpec?.trim()) {
      throw new LaborMarketError(
        LABOR_MARKET_ERROR_CODES.INVALID_INPUT,
        'purchaseId, principalDid, specialistDid, and taskSpec are required.',
      );
    }

    const specialist = this.getSpecialist(input.specialistDid);
    if (!specialist) {
      throw new LaborMarketError(
        LABOR_MARKET_ERROR_CODES.SPECIALIST_NOT_FOUND,
        `Specialist "${input.specialistDid}" is not registered in the Labor Market.`,
      );
    }

    if (!input.spendPolicy?.feeAsset || !input.spendPolicy.limits || typeof input.feeTerms?.maxFeeAtomic !== 'string' || !input.feeTerms.maxFeeAtomic.trim() ||
        !input.network?.trim() || !input.assetId?.trim() || !input.verifierContract?.id || !input.commitmentEvidenceId?.trim() ||
        !['simulated', 'verified_live'].includes(input.settlementMode) ||
        !['immediate_x402', 'escrow_funding'].includes(input.settlementPath) ||
        !Number.isFinite(nowMs) || !Number.isFinite(Date.parse(input.expiresAt)) ||
        ![input.spendPolicy.agentDid, input.spendPolicy.ownerDid].includes(input.principalDid.trim())) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_INPUT, 'A complete policy, matching principal, verifier and explicit settlement terms are required.');
    }
    if (input.settlementMode === 'verified_live' && typeof input.verifyOwnerSignature !== 'function') {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_INPUT, 'Verified settlement requires an owner policy verifier.');
    }

    const verifierContractSha256 = computeVerifierContractSha256(input.verifierContract);
    if (
      input.verifierContractSha256 &&
      input.verifierContractSha256.trim().toLowerCase() !== verifierContractSha256
    ) {
      throw new LaborMarketError(
        LABOR_MARKET_ERROR_CODES.VERIFIER_DIGEST_MISMATCH,
        'Provided verifierContractSha256 does not match the canonical verifierContract digest.',
      );
    }

    const feeAssetId = (input.feeAssetId ?? input.spendPolicy.feeAsset.assetId).trim();
    const maxBudgetAtomic = parseAtomic(input.maxBudgetAtomic, 'maxBudgetAtomic');
    const maxFeeAtomic = parseAtomic(input.feeTerms?.maxFeeAtomic ?? '0', 'feeTerms.maxFeeAtomic');
    const criteriaHash = input.criteriaHash?.trim().toLowerCase();
    if (!SHA256_RE.test(criteriaHash) || ALL_ZERO_SHA256_RE.test(criteriaHash)) {
      throw new LaborMarketError(
        LABOR_MARKET_ERROR_CODES.INVALID_INPUT,
        'criteriaHash must be a non-placeholder 64-hex SHA-256 digest.',
      );
    }

    const reqNetwork = input.network.trim();
    const reqAssetId = input.assetId.trim();
    if (specialist.supportedNetworks.length > 0 && !specialist.supportedNetworks.includes(reqNetwork)) {
      throw new LaborMarketError(
        LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH,
        `Specialist "${specialist.specialistDid}" does not support network "${reqNetwork}".`,
      );
    }
    if (specialist.supportedAssetIds.length > 0 && !specialist.supportedAssetIds.includes(reqAssetId)) {
      throw new LaborMarketError(
        LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH,
        `Specialist "${specialist.specialistDid}" does not support asset "${reqAssetId}".`,
      );
    }
    if (input.maxReputationAgeMs !== undefined) {
      if (!Number.isFinite(input.maxReputationAgeMs) || input.maxReputationAgeMs < 0) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.INVALID_INPUT,
          'maxReputationAgeMs must be a non-negative finite number.',
        );
      }
      const repUpdatedMs = Date.parse(specialist.updatedAt);
      if (!Number.isFinite(repUpdatedMs) || nowMs - repUpdatedMs > input.maxReputationAgeMs) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.INVALID_STATE,
          `Specialist "${specialist.specialistDid}" reputation record is stale and must be refreshed before hiring.`,
        );
      }
    }
    if ((input.jobDefinitionRef && !specialist.jobDefinitionRef) || (input.jobServiceRef && !specialist.jobServiceRef)) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH, 'Job reference is absent from the listing.');
    }
    if (input.jobDefinitionRef && specialist.jobDefinitionRef) {
      if (
        input.jobDefinitionRef.jobDefinitionId !== specialist.jobDefinitionRef.jobDefinitionId ||
        input.jobDefinitionRef.revision !== specialist.jobDefinitionRef.revision ||
        input.jobDefinitionRef.contentSha256.toLowerCase() !== specialist.jobDefinitionRef.contentSha256.toLowerCase()
      ) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH,
          'Proposed jobDefinitionRef does not match the specialist listing binding.',
        );
      }
    }
    if (input.jobServiceRef && specialist.jobServiceRef) {
      if (
        input.jobServiceRef.serviceId !== specialist.jobServiceRef.serviceId ||
        input.jobServiceRef.activeRevision !== specialist.jobServiceRef.activeRevision
      ) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH,
          'Proposed jobServiceRef does not match the specialist listing binding.',
        );
      }
    }

    const arbitrators = [...new Set((input.arbitrators ?? []).map((a) => a.trim()).filter(Boolean))];
    if (input.requiredArbitratorQuorum !== undefined &&
        (!Number.isSafeInteger(input.requiredArbitratorQuorum) || input.requiredArbitratorQuorum < 1 ||
          input.requiredArbitratorQuorum > arbitrators.length)) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_INPUT, 'Arbitration requires an attainable quorum.');
    }
    const requiredArbitratorQuorum = Math.max(
      1,
      Math.floor(input.requiredArbitratorQuorum ?? Math.min(2, Math.max(1, arbitrators.length))),
    );

    const terms: LaborContractTerms = {
      purchaseId,
      principalDid: input.principalDid.trim(),
      specialistDid: input.specialistDid.trim(),
      taskSpec: input.taskSpec.trim(),
      network: input.network.trim(),
      assetId: input.assetId.trim(),
      feeAssetId,
      maxBudgetAtomic: maxBudgetAtomic.toString(),
      maxFeeAtomic: maxFeeAtomic.toString(),
      expiresAt: input.expiresAt,
      payeeAddress: specialist.payeeAddress,
      sellerOrigin: specialist.sellerOrigin,
      serviceSlug: specialist.serviceSlug,
      spendPolicyId: input.spendPolicy.policyId,
      spendPolicyVersion: input.spendPolicy.version,
      spendPolicyDigest: input.spendPolicy.policyDigest,
      verifierContractSha256,
      criteriaHash,
      commitmentEvidenceId: input.commitmentEvidenceId.trim(),
      settlementPath: input.settlementPath,
      settlementMode: input.settlementMode,
      arbitrators,
      requiredArbitratorQuorum,
      ...(input.parentContractId ? { parentContractId: input.parentContractId.trim() } : {}),
      ...(specialist.jobDefinitionRef ? { jobDefinitionRef: structuredClone(specialist.jobDefinitionRef) } : {}),
      ...(specialist.jobServiceRef ? { jobServiceRef: structuredClone(specialist.jobServiceRef) } : {}),
    };

    const computedDigest = computeLaborTermsDigest(terms);
    if (input.termsDigest && input.termsDigest.trim().toLowerCase() !== computedDigest) {
      throw new LaborMarketError(
        LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH,
        'Supplied termsDigest does not match canonical LaborContractTerms digest.',
      );
    }

    return this.withImmediateTx(() => {
      // Idempotency / replay protection on purchaseId
      const existingRow = this.db
        .prepare('SELECT payload_json, terms_digest FROM lm_contracts WHERE purchase_id = ?')
        .get(purchaseId);
      if (existingRow) {
        if (String(existingRow.terms_digest) !== computedDigest) {
          throw new LaborMarketError(
            LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH,
            `purchaseId "${purchaseId}" already bound to different terms.`,
            { purchaseId, existingDigest: String(existingRow.terms_digest), requestedDigest: computedDigest },
          );
        }
        return JSON.parse(String(existingRow.payload_json)) as LaborContractRecord;
      }

      // Nested delegation attenuation checks
      let delegationDepth = 0;
      if (input.parentContractId) {
        const parent = this.readContract(input.parentContractId.trim());
        if (!parent) {
          throw new LaborMarketError(
            LABOR_MARKET_ERROR_CODES.DELEGATION_ATTENUATION_VIOLATION,
            `Parent contract "${input.parentContractId}" not found.`,
          );
        }
        if (!['reserved', 'funded'].includes(parent.status) || parent.pendingDisposition ||
            parent.terms.settlementMode !== terms.settlementMode || parent.terms.feeAssetId !== terms.feeAssetId ||
            parent.terms.network !== terms.network || parent.terms.assetId !== terms.assetId) {
          throw new LaborMarketError(
            LABOR_MARKET_ERROR_CODES.DELEGATION_ATTENUATION_VIOLATION,
            'Child hire requires an active parent with matching network, settlement mode and assets.',
          );
        }
        if (Date.parse(terms.expiresAt) > Date.parse(parent.terms.expiresAt)) {
          throw new LaborMarketError(
            LABOR_MARKET_ERROR_CODES.DELEGATION_ATTENUATION_VIOLATION,
            'Child hire expiresAt cannot exceed parent contract expiresAt.',
          );
        }
        const siblingRows = this.db
          .prepare('SELECT max_budget_atomic, max_fee_atomic, status FROM lm_contracts WHERE parent_contract_id = ?')
          .all(parent.contractId);
        let usedByChildren = 0n;
        let feesByChildren = 0n;
        for (const r of siblingRows) {
          const st = String(r.status) as LaborContractStatus;
          if (ACTIVE_HOLD_STATUSES.has(st) || SETTLED_COMMITTED_STATUSES.has(st)) {
            usedByChildren += BigInt(String(r.max_budget_atomic));
            feesByChildren += BigInt(String(r.max_fee_atomic));
          }
        }
        if (feesByChildren + maxFeeAtomic > BigInt(parent.terms.maxFeeAtomic)) {
          throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.DELEGATION_ATTENUATION_VIOLATION, 'Child fees exceed the parent fee grant.');
        }
        const parentTotal = BigInt(parent.terms.maxBudgetAtomic);
        if (usedByChildren + maxBudgetAtomic > parentTotal) {
          throw new LaborMarketError(
            LABOR_MARKET_ERROR_CODES.DELEGATION_ATTENUATION_VIOLATION,
            `Child hire (${maxBudgetAtomic}) plus sibling obligations (${usedByChildren}) exceeds parent budget (${parentTotal}).`,
          );
        }
        delegationDepth = parent.delegationDepth + 1;
      }
      if (input.parentDelegation) {
        const pd = input.parentDelegation;
        const remaining = parseAtomic(pd.remainingBudgetAtomic, 'parentDelegation.remainingBudgetAtomic');
        if (maxBudgetAtomic > remaining) {
          throw new LaborMarketError(
            LABOR_MARKET_ERROR_CODES.DELEGATION_ATTENUATION_VIOLATION,
            `Child hire budget (${maxBudgetAtomic}) exceeds parent remaining delegated budget (${remaining}).`,
          );
        }
        if (Date.parse(terms.expiresAt) > Date.parse(pd.expiresAt)) {
          throw new LaborMarketError(
            LABOR_MARKET_ERROR_CODES.DELEGATION_ATTENUATION_VIOLATION,
            'Child hire expiresAt cannot exceed parent delegation expiry.',
          );
        }
        const nextDepth = pd.currentDepth + 1;
        if (nextDepth > pd.maxDelegationDepth) {
          throw new LaborMarketError(
            LABOR_MARKET_ERROR_CODES.DELEGATION_ATTENUATION_VIOLATION,
            `Child delegation depth (${nextDepth}) exceeds maxDelegationDepth (${pd.maxDelegationDepth}).`,
          );
        }
        if (pd.allowedSpecialistDids?.length && !pd.allowedSpecialistDids.includes(terms.specialistDid)) {
          throw new LaborMarketError(
            LABOR_MARKET_ERROR_CODES.DELEGATION_ATTENUATION_VIOLATION,
            `Specialist "${terms.specialistDid}" is outside parent allowedSpecialistDids.`,
          );
        }
        if (pd.allowedVerifierSha256s?.length && !pd.allowedVerifierSha256s.includes(verifierContractSha256)) {
          throw new LaborMarketError(
            LABOR_MARKET_ERROR_CODES.DELEGATION_ATTENUATION_VIOLATION,
            `Verifier "${verifierContractSha256}" is outside parent allowedVerifierSha256s.`,
          );
        }
        delegationDepth = Math.max(delegationDepth, nextDepth);
      }

      // Compute authoritative multi-asset usage from SQLite inside BEGIN IMMEDIATE
      const todayKey = utcDayKey(nowIso);
      const usageRows = this.db
        .prepare(
          'SELECT asset_id, fee_asset_id, max_budget_atomic, max_fee_atomic, status, day_key, payload_json FROM lm_contracts WHERE budget_id = ? AND network = ?',
        )
        .all(input.spendPolicy.budgetId, terms.network);

      let dailyCommittedAtomic = 0n;
      let openHoldPurchaseAtomic = 0n;
      let totalCommittedAtomic = 0n;
      const held = new Map<string, bigint>();
      let dailyCommittedAndHeldUsdMicros = 0n;
      let distinctOrderCount = 0;

      const sameAssetFee = terms.assetId === terms.feeAssetId;

      for (const row of usageRows) {
        const st = String(row.status) as LaborContractStatus;
        const rowAsset = String(row.asset_id);
        const rowFeeAsset = String(row.fee_asset_id);
        const rowAmount = BigInt(String(row.max_budget_atomic));
        const rowFee = BigInt(String(row.max_fee_atomic));
        const rowDay = String(row.day_key);

        const active = ACTIVE_HOLD_STATUSES.has(st);
        if (!active && !SETTLED_COMMITTED_STATUSES.has(st)) continue;
        distinctOrderCount += 1;
        if (active) {
          // Funds held for fees on one order may be the purchase asset on another.
          held.set(rowAsset, (held.get(rowAsset) ?? 0n) + rowAmount);
          held.set(rowFeeAsset, (held.get(rowFeeAsset) ?? 0n) + rowFee);
        }
        if (rowAsset === terms.assetId) {
          const debit = rowAmount + (input.spendPolicy.limits.includeSameAssetFeeInCaps && rowAsset === rowFeeAsset ? rowFee : 0n);
          if (active) openHoldPurchaseAtomic += debit;
          else {
            totalCommittedAtomic += debit;
            if (rowDay === todayKey) dailyCommittedAtomic += debit;
          }
        }
        const limits = input.spendPolicy.limits.usdLimits;
        if (limits?.enabled && limits.maxDailyUsdMicros !== undefined && (active || rowDay === todayKey)) {
          const prior = JSON.parse(String(row.payload_json)) as LaborContractRecord;
          // Do not silently price older, unvalued obligations at zero.
          if (prior.computedUsdMicros === undefined) {
            throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_STATE, 'Prior budget usage lacks a pinned USD valuation.');
          }
          dailyCommittedAndHeldUsdMicros += BigInt(prior.computedUsdMicros);
        }
      }

      const deductedAsset = held.get(terms.assetId) ?? 0n;
      const availableAsset = input.payerAvailableAssetAtomic === null
        ? null
        : input.payerAvailableAssetAtomic - deductedAsset;
      const availableFee = input.payerAvailableFeeAtomic === undefined
        ? (sameAssetFee ? availableAsset : null)
        : input.payerAvailableFeeAtomic === null
          ? null
          : input.payerAvailableFeeAtomic - (held.get(terms.feeAssetId) ?? 0n);

      const usage: SpendBudgetUsageSnapshot = {
        dailyWindowKey: todayKey,
        dailyCommittedAtomic,
        openHoldPurchaseAtomic,
        totalCommittedAtomic,
        distinctOrderCount,
        dailyCommittedAndHeldUsdMicros,
        payerAvailableAssetAtomic: availableAsset,
        payerAvailableFeeAtomic: availableFee,
      };

      const policyCheck = validateSpendControlPolicy(input.spendPolicy, { requireSignature: true, nowMs });
      const decision = evaluateSpendControlDecision({
        policy: input.spendPolicy,
        policyFrozen: Boolean(input.policyFrozen),
        policyRevoked: Boolean(input.policyRevoked),
        supersededByVersion: input.supersededByVersion,
        liveBindingNonce: input.liveBindingNonce,
        livePayerAddress: input.livePayerAddress,
        verifyOwnerSignature: input.verifyOwnerSignature,
        quote: {
          orderId: purchaseId,
          network: terms.network,
          assetId: terms.assetId,
          purchaseAtomic: terms.maxBudgetAtomic,
          feeAssetId: terms.feeAssetId,
          buyerFeeAtomic: terms.maxFeeAtomic,
          sellerDid: specialist.specialistDid,
          sellerOrigin: specialist.sellerOrigin,
          serviceSlug: specialist.serviceSlug,
          payeeAddress: specialist.payeeAddress,
          operation: 'x402-pay',
          quoteExpiresAt: terms.expiresAt,
        },
        usage,
        pinnedUsdRate: input.pinnedUsdRate,
        nowMs,
      });

      const contractId = `lmc_${randomUUID().slice(0, 12)}`;
      let status: LaborContractStatus;
      let spendDecisionCode: string | undefined;
      let spendDecisionReason: string;

      if (!policyCheck.valid || decision.decision === 'deny') {
        status = 'denied';
        spendDecisionCode = decision.decision === 'deny'
          ? decision.code
          : (policyCheck.errors[0]?.code ?? SPEND_CONTROL_ERROR_CODES.POLICY_INVALID);
        spendDecisionReason = decision.decision === 'deny'
          ? decision.reason
          : policyCheck.errors.map((e) => `${e.field}: ${e.message}`).join('; ');
      } else if (decision.decision === 'approval_required') {
        status = 'approval_pending';
        spendDecisionCode = decision.code;
        spendDecisionReason = decision.reason;
      } else {
        status = 'reserved';
        spendDecisionCode = 'AUTHORIZED_AUTO';
        spendDecisionReason = decision.reason;
      }

      const commitment = this.getCriteriaCommitment(terms.commitmentEvidenceId);
      const record: LaborContractRecord = {
        contractId,
        purchaseId,
        budgetId: input.spendPolicy.budgetId,
        status,
        terms,
        termsDigest: computedDigest,
        verifierContract: structuredClone(input.verifierContract),
        computedUsdMicros: decision.decision === 'deny' ? undefined : decision.computedUsdMicros,
        commitmentAtProposalSha256: commitment ? sha256Hex(canonicalDecisionJson(commitment)) : undefined,
        spendDecisionCode,
        spendDecisionReason,
        delegationDepth,
        paymentObservation: 'not_started',
        fulfillmentObservation: 'not_started',
        buyerAcceptanceObservation: 'pending',
        artifactAvailabilityObservation: 'unavailable',
        escrowDispositionObservation:
          terms.settlementPath === 'escrow_funding' ? 'awaiting_funding' : 'not_applicable',
        autoRetryPaused: false,
        additionalProviderCalls: 0,
        recoveryProfileId: X402_RECOVERY_PROFILE.profileId,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      this.saveContract(record);
      return record;
    });
  }

  approveHire(input: {
    contractId: string;
    operationId: string;
    decisionReceipt: DecisionReceipt;
    trustedApproverKeys?: ReadonlyArray<KeyObject | string>;
    nowIso?: string;
  }): LaborContractRecord {
    const nowIso = input.nowIso ?? new Date().toISOString();
    return this.withImmediateTx(() => {
      const record = this.readContract(input.contractId);
      if (!record) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.CONTRACT_NOT_FOUND, `Contract "${input.contractId}" not found.`);
      }
      const existingOp = this.getOperation(record.contractId, input.operationId);
      if (existingOp) {
        if (existingOp.kind !== 'approve_hire' || existingOp.fingerprint !== input.decisionReceipt?.payload_digest) {
          throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH, 'Approval operation changed.');
        }
        return existingOp.result;
      }

      if (record.status === 'denied') {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.HARD_LIMIT_DENIED,
          `Contract "${record.contractId}" was denied by Spend Control (${record.spendDecisionCode}); a hard-limit breach cannot be overridden without a newly signed policy.`,
          { spendDecisionCode: record.spendDecisionCode },
        );
      }
      if (record.status !== 'approval_pending') {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.INVALID_STATE,
          `Contract "${record.contractId}" is "${record.status}", expected "approval_pending".`,
        );
      }
      if (Date.parse(record.terms.expiresAt) <= Date.parse(nowIso)) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_STATE, `Contract "${record.contractId}" has expired.`);
      }

      const trustedKeys = input.trustedApproverKeys ?? this.defaultTrustedApproverKeys;
      const check = verifyDecisionReceipt(input.decisionReceipt, {
        trustedPublicKeys: trustedKeys.length > 0 ? trustedKeys : undefined,
        requireTrustedSigner: trustedKeys.length > 0,
        expectedTermsDigest: record.termsDigest,
      });
      if ((record.terms.settlementMode === 'verified_live' && !trustedKeys.length) || !check.valid || input.decisionReceipt.payload.decision !== 'approved') {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.RECEIPT_INVALID,
          `Owner approval receipt invalid: ${check.reason || `decision=${input.decisionReceipt.payload.decision}`}`,
        );
      }

      record.status = 'reserved';
      record.approvalReceiptDigest = input.decisionReceipt.payload_digest;
      record.updatedAt = nowIso;
      this.saveContract(record);
      this.recordOperation(record.contractId, input.operationId, 'approve_hire', record.approvalReceiptDigest, record, nowIso);
      return record;
    });
  }

  getContract(contractId: string): LaborContractRecord | null {
    return this.readContract(contractId);
  }

  listContracts(query: { principalDid?: string; budgetId?: string; status?: LaborContractStatus; page?: number; pageSize?: number } = {}): PaginatedResult<LaborContractRecord> {
    const page = Number.isSafeInteger(query.page) ? Math.max(1, query.page!) : 1;
    const pageSize = Number.isSafeInteger(query.pageSize) ? Math.max(1, Math.min(100, query.pageSize!)) : 20;
    const rows = this.db
      .prepare('SELECT payload_json FROM lm_contracts ORDER BY created_at DESC, contract_id ASC')
      .all();
    const filtered = rows
      .map((r) => JSON.parse(String(r.payload_json)) as LaborContractRecord)
      .filter((c) => {
        if (query.principalDid !== undefined && c.terms.principalDid !== query.principalDid) return false;
        if (query.budgetId && c.budgetId !== query.budgetId) return false;
        if (query.status && c.status !== query.status) return false;
        return true;
      });
    const start = (page - 1) * pageSize;
    return {
      data: filtered.slice(start, start + pageSize),
      total: filtered.length,
      page,
      page_size: pageSize,
    };
  }

  // ── 4. Independent Funding Observation & Verification/Settlement ──

  async recordFundingObservation(input: RecordFundingObservationInput): Promise<LaborContractRecord> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const snapshot = this.readContract(input.contractId);
    if (!snapshot) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.CONTRACT_NOT_FOUND, `Contract "${input.contractId}" not found.`);
    }
    const fingerprint = sha256Hex(canonicalDecisionJson({
      lock: input.lockRef?.trim(), outcome: input.outcome, hash: input.txHash, finalizedAt: input.finalizedAt,
    }));
    const prior = this.getOperation(snapshot.contractId, input.operationId);
    if (prior) {
      if (prior.kind !== 'funding_observation' || prior.fingerprint !== fingerprint) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH, 'Funding operation changed.');
      }
      return prior.result;
    }
    this.assertActive(snapshot);
    if (snapshot.paymentObservation === 'confirmed' || (snapshot.lockRef && snapshot.lockRef !== input.lockRef?.trim())) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_STATE, 'Cannot replace a funding reference or confirmed observation.');
    }

    let resolvedOutcome = input.outcome;
    let resolvedTxHash = input.txHash;
    let resolvedFinalizedAt = input.finalizedAt;

    if (snapshot.terms.settlementMode === 'simulated') {
      if (input.lockRef && !input.lockRef.startsWith('sim_')) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.SIMULATED_REF_PREFIX_REQUIRED,
          'Simulated settlement references must use the "sim_" prefix so they are never confused with live finality.',
        );
      }
      if (input.txHash && !input.txHash.startsWith('sim_')) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.SIMULATED_REF_PREFIX_REQUIRED,
          'Simulated transaction hashes must use the "sim_" prefix.',
        );
      }
    } else {
      // verified_live mode
      if (input.lockRef?.startsWith('sim_') || input.txHash?.startsWith('sim_')) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.SIMULATED_REF_FORBIDDEN_IN_LIVE,
          'Simulated references ("sim_...") are strictly forbidden in verified_live settlement mode.',
        );
      }
      if (!this.liveTransport) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.LIVE_TRANSPORT_UNAVAILABLE,
          'verified_live settlement mode requires an injected LiveSettlementTransportVerifier.',
        );
      }
      if (!input.lockRef?.trim()) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_INPUT, 'lockRef is required for verified_live funding observation.');
      }
      if (!snapshot.terms.payeeAddress) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_STATE, 'Missing original funding beneficiary.');
      }
      const liveCheck = await this.liveTransport.verifyFinalizedFunding({
        contractId: snapshot.contractId,
        purchaseId: snapshot.purchaseId,
        network: snapshot.terms.network,
        assetId: snapshot.terms.assetId,
        amountAtomic: snapshot.terms.maxBudgetAtomic,
        lockRef: input.lockRef.trim(),
        beneficiary: snapshot.terms.payeeAddress,
      });
      resolvedOutcome = liveCheck.outcome;
      resolvedTxHash = liveCheck.txHash?.trim();
      resolvedFinalizedAt = liveCheck.finalizedAt;
      if (resolvedOutcome === 'confirmed' && (!resolvedTxHash || resolvedTxHash.startsWith('sim_') ||
          !resolvedFinalizedAt || !Number.isFinite(Date.parse(resolvedFinalizedAt)))) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_STATE, 'Verified funding requires independent transaction and finality evidence.');
      }
    }

    return this.withImmediateTx(() => {
      const record = this.assertUnchanged(snapshot);
      if (!['pending_finality', 'confirmed', 'uncertain', 'confirmed_absent', 'failed'].includes(resolvedOutcome)) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_INPUT, 'Invalid payment observation.');
      }
      if (snapshot.fundingTxHash && resolvedTxHash && snapshot.fundingTxHash !== resolvedTxHash) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH, 'Funding transaction changed.');
      }
      record.paymentObservation = resolvedOutcome;
      if (input.lockRef?.trim()) record.lockRef = input.lockRef.trim();
      if (resolvedTxHash) record.fundingTxHash = resolvedTxHash;

      if (resolvedOutcome === 'confirmed') {
        record.retryAfterSec = undefined;
        if (record.status === 'on_hold' && record.lastRecoverySignal === '503:payment_unresolved') record.status = 'funded';
        record.fundedAt = record.fundedAt ?? resolvedFinalizedAt ?? nowIso;
        if (record.terms.settlementPath === 'escrow_funding') {
          if (record.escrowDispositionObservation === 'awaiting_funding') {
            record.escrowDispositionObservation = 'funded_locked';
          }
        }
        if (record.status === 'reserved' || record.status === 'funding_pending') {
          record.status = 'funded';
        }
      } else if (resolvedOutcome === 'pending_finality' || resolvedOutcome === 'uncertain') {
        if (record.status === 'reserved') {
          record.status = 'funding_pending';
        }
      }

      record.lastObservedRef = resolvedTxHash ?? input.lockRef?.trim() ?? record.lastObservedRef;
      record.lastObservedAt = resolvedFinalizedAt ?? nowIso;
      record.lastObservationReason = `funding:${resolvedOutcome}`;
      record.unresolvedAmountAtomic = resolvedOutcome === 'confirmed' ? '0' : record.terms.maxBudgetAtomic;
      record.nextPermittedAction = resolvedOutcome === 'confirmed'
        ? 'verify_deliverable_or_reconcile'
        : 'reconcile_payment_read_only';
      record.updatedAt = nowIso;
      this.saveContract(record);
      this.recordOperation(record.contractId, input.operationId, 'funding_observation', fingerprint, record, nowIso);
      this.appendObservationJournal({
        contractId: record.contractId,
        operationId: input.operationId,
        kind: 'funding_observation',
        amountAtomic: record.terms.maxBudgetAtomic,
        providerRef: record.lastObservedRef,
        observedAt: record.lastObservedAt,
        reason: record.lastObservationReason,
        nextPermittedAction: record.nextPermittedAction,
        payloadJson: canonicalDecisionJson({ outcome: resolvedOutcome, lockRef: record.lockRef, txHash: resolvedTxHash }),
      });
      return record;
    });
  }

  async verifyAndSettle(input: VerifyAndSettleInput): Promise<LaborContractRecord> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    if (input.callerClaimedVerdict !== undefined) {
      throw new LaborMarketError(
        LABOR_MARKET_ERROR_CODES.CALLER_VERDICT_FORBIDDEN,
        'Caller-supplied verification verdicts cannot authorize settlement; run independent verification or submit a scoped attestation.',
      );
    }

    const existing = this.readContract(input.contractId);
    if (!existing) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.CONTRACT_NOT_FOUND, `Contract "${input.contractId}" not found.`);
    }

    const opFingerprint = sha256Hex(canonicalDecisionJson({
      claimed: input.deliverableSha256, bytes: input.deliverableBytes && sha256Hex(input.deliverableBytes),
      workspace: input.deliverableWorkspaceDir, bundle: input.evidenceBundleId,
      attestation: input.verifierAttestation, deliveredAt: input.deliveredAt,
    }));
    const priorOp = this.getOperation(existing.contractId, input.operationId);
    if (priorOp) {
      if (!priorOp.kind.startsWith('verify_') || priorOp.fingerprint !== opFingerprint) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH, 'Verification operation changed.');
      }
      return priorOp.result;
    }

    if (existing.escrowDispositionObservation === 'dispute_held' || existing.status === 'disputed') {
      throw new LaborMarketError(
        LABOR_MARKET_ERROR_CODES.ESCROW_DISPUTE_HELD,
        `Contract "${existing.contractId}" is frozen under dispute hold and cannot release funds.`,
      );
    }
    this.assertNotFinalizedConflict(existing, 'released');
    this.assertActive(existing);

    // Step A: Verify deliverable bytes digest (digest match ALONE never releases funds)
    let deliverableSha = input.deliverableSha256?.trim().toLowerCase();
    if (deliverableSha !== undefined && deliverableSha.length > 0 && ALL_ZERO_SHA256_RE.test(deliverableSha)) {
      throw new LaborMarketError(
        LABOR_MARKET_ERROR_CODES.INVALID_INPUT,
        'deliverableSha256 cannot be an all-zero placeholder digest.',
      );
    }
    let artifactObs: ArtifactAvailabilityObservation = 'unavailable';
    if (input.deliverableBytes !== undefined) {
      const actualSha = sha256Hex(input.deliverableBytes);
      if (deliverableSha && deliverableSha !== actualSha) {
        artifactObs = 'digest_mismatch';
      } else {
        deliverableSha = actualSha;
        artifactObs = 'available_digest_verified';
      }
    } else if (deliverableSha && SHA256_RE.test(deliverableSha)) {
      artifactObs = 'available_unverified';
    }

    const deliveredAt = input.deliveredAt ?? existing.deliveredAt ?? nowIso;

    // Step B: Missing evidence leaves settlement on hold
    if (artifactObs !== 'digest_mismatch' && !input.deliverableWorkspaceDir?.trim() && !input.verifierAttestation) {
      return this.withImmediateTx(() => {
        const record = this.assertUnchanged(existing);
        record.artifactAvailabilityObservation = artifactObs;
        record.buyerAcceptanceObservation = 'on_hold';
        if (record.terms.settlementPath === 'escrow_funding' && record.paymentObservation === 'confirmed') {
          record.escrowDispositionObservation = 'on_hold';
        }
        record.status = 'on_hold';
        record.updatedAt = nowIso;
        this.saveContract(record);
        this.recordOperation(record.contractId, input.operationId, 'verify_hold_missing_evidence', opFingerprint, record, nowIso);
        return record;
      });
    }

    if (artifactObs === 'digest_mismatch') {
      if (existing.paymentObservation !== 'confirmed') {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_STATE, 'A dispute requires confirmed funding.');
      }
      return this.withImmediateTx(() => {
        const record = this.assertUnchanged(existing);
        record.artifactAvailabilityObservation = 'digest_mismatch';
        record.fulfillmentObservation = 'failed';
        record.buyerAcceptanceObservation = 'rejected';
        record.escrowDispositionObservation = record.terms.settlementPath === 'immediate_x402' ? 'not_applicable' : 'dispute_held';
        record.status = 'disputed';
        record.disputeReason = 'Delivered artifact bytes did not match expected deliverableSha256.';
        record.disputeEvidenceBundle = exportGovernanceAuditBundle({
          workspaceName: record.purchaseId,
          lobbyId: 'labor-market',
          verificationVerdicts: [{
            verdictId: randomUUID(),
            taskId: record.contractId,
            verifierId: 'digest-check',
            kind: 'file-exists',
            passed: false,
            artifactSha256: deliverableSha ?? sha256Hex('mismatch'),
            summary: record.disputeReason,
            executedAt: nowIso,
            durationMs: 0,
          }],
        });
        record.updatedAt = nowIso;
        this.saveContract(record);
        this.recordOperation(record.contractId, input.operationId, 'verify_digest_mismatch', opFingerprint, record, nowIso);
        return record;
      });
    }

    // Step C: Check pre-payment criteriaHash timing commitment
    const commitment = this.getCriteriaCommitment(existing.terms.commitmentEvidenceId);
    const commitmentMatches =
      commitment && existing.commitmentAtProposalSha256 === sha256Hex(canonicalDecisionJson(commitment)) &&
      commitment.committedBy === existing.terms.principalDid && Boolean(commitment.evidenceRef) &&
      commitment.criteriaHash === existing.terms.criteriaHash &&
      commitment.verifierContractSha256 === existing.terms.verifierContractSha256;
    const referenceFundingTime = existing.fundedAt ? Date.parse(existing.fundedAt) : Date.parse(existing.createdAt);
    const committedMs = commitment ? Date.parse(commitment.committedAt) : NaN;
    const deliveredMs = Date.parse(deliveredAt);
    const timingProven =
      Boolean(commitmentMatches) &&
      Number.isFinite(committedMs) &&
      committedMs < referenceFundingTime &&
      committedMs <= deliveredMs;

    if (!timingProven) {
      return this.withImmediateTx(() => {
        const record = this.assertUnchanged(existing);
        record.artifactAvailabilityObservation = artifactObs;
        record.deliverableSha256 = deliverableSha;
        record.deliveredAt = deliveredAt;
        record.fulfillmentObservation = 'delivered';
        record.buyerAcceptanceObservation = 'on_hold';
        record.criteriaTimingStatus = 'criteria_timing_unproven';
        if (record.terms.settlementPath === 'escrow_funding' && record.paymentObservation === 'confirmed') {
          record.escrowDispositionObservation = 'on_hold';
        }
        record.status = 'on_hold';
        record.updatedAt = nowIso;
        this.saveContract(record);
        this.recordOperation(record.contractId, input.operationId, 'verify_criteria_unproven', opFingerprint, record, nowIso);
        return record;
      });
    }

    // Step D: Require finalized funding before releasing
    if (existing.paymentObservation !== 'confirmed') {
      return this.withImmediateTx(() => {
        const record = this.assertUnchanged(existing);
        record.artifactAvailabilityObservation = artifactObs;
        record.deliverableSha256 = deliverableSha;
        record.deliveredAt = deliveredAt;
        record.criteriaTimingStatus = 'proven_pre_payment';
        record.fulfillmentObservation = 'delivered';
        if (record.status === 'reserved') record.status = 'funding_pending';
        record.updatedAt = nowIso;
        this.saveContract(record);
        this.recordOperation(record.contractId, input.operationId, 'verify_pending_finality', opFingerprint, record, nowIso);
        return record;
      });
    }

    // Step E: Independently run TaskVerifierContract OR validate a scoped trusted attestation
    let verdict: VerificationVerdict;
    if (input.verifierAttestation) {
      const att = input.verifierAttestation;
      if (
        !deliverableSha || !SHA256_RE.test(deliverableSha) || att.verifierContractSha256.toLowerCase() !== existing.terms.verifierContractSha256 ||
        (deliverableSha && att.deliverableSha256.toLowerCase() !== deliverableSha)
      ) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.VERIFIER_DIGEST_MISMATCH,
          'Scoped verifier attestation does not match the contract verifier or deliverable digest.',
        );
      }
      const expectedTerms = computeRequestTermsDigest({
        title: `Scoped Verifier Attestation: ${existing.contractId}`,
        category: 'general',
        terms: {
          attestation_id: att.attestationId,
          verifier_contract_sha256: att.verifierContractSha256.toLowerCase(),
          deliverable_sha256: att.deliverableSha256.toLowerCase(),
          passed: att.passed,
        },
      });
      const trustedKeys = input.trustedAttestationKeys ?? this.defaultTrustedApproverKeys;
      const check = verifyDecisionReceipt(att.receipt, {
        trustedPublicKeys: trustedKeys.length > 0 ? trustedKeys : undefined,
        requireTrustedSigner: trustedKeys.length > 0,
        expectedTermsDigest: expectedTerms,
      });
      if (!trustedKeys.length || !check.valid || att.receipt.payload.decision !== 'approved') {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.RECEIPT_INVALID,
          `Verifier attestation receipt invalid: ${check.reason || 'invalid signature'}`,
        );
      }
      verdict = {
        verdictId: att.attestationId,
        taskId: existing.contractId,
        verifierId: existing.verifierContract.id,
        kind: existing.verifierContract.kind,
        passed: att.passed,
        artifactSha256: att.deliverableSha256.toLowerCase(),
        summary: att.summary,
        executedAt: nowIso,
        durationMs: 0,
      };
    } else {
      verdict = runTaskVerifier(existing.verifierContract, {
        taskId: existing.contractId,
        workspaceDir: input.deliverableWorkspaceDir!,
      });
    }

    if (verdict.passed) {
      if (!deliverableSha || !SHA256_RE.test(deliverableSha) ||
          (!input.verifierAttestation && !['file-exists', 'json-schema'].includes(verdict.kind))) {
        // A successful process check alone does not identify the requested artifact.
        return this.withImmediateTx(() => {
          const record = this.assertUnchanged(existing);
          record.status = 'on_hold';
          record.buyerAcceptanceObservation = 'on_hold';
          record.updatedAt = nowIso;
          this.saveContract(record);
          this.recordOperation(record.contractId, input.operationId, 'verify_hold_unbound', opFingerprint, record, nowIso);
          return record;
        });
      }
      if (verdict.artifactSha256 !== deliverableSha) {
        artifactObs = 'digest_mismatch';
        verdict = { ...verdict, passed: false, summary: 'Verified file differs from the delivered artifact.' };
      } else {
        artifactObs = 'available_digest_verified';
      }
    }

    // Step F: Failed verification automatically opens a dispute with tamper-evident audit bundle
    if (!verdict.passed) {
      return this.withImmediateTx(() => {
        const record = this.assertUnchanged(existing);
        this.assertNotFinalizedConflict(record, 'returned');
        record.artifactAvailabilityObservation = artifactObs;
        record.deliverableSha256 = deliverableSha;
        record.deliveredAt = deliveredAt;
        record.evidenceBundleId = input.evidenceBundleId;
        record.criteriaTimingStatus = 'proven_pre_payment';
        record.verificationVerdict = verdict;
        record.fulfillmentObservation = 'delivered';
        record.buyerAcceptanceObservation = 'rejected';
        record.escrowDispositionObservation = record.terms.settlementPath === 'immediate_x402' ? 'not_applicable' : 'dispute_held';
        record.status = 'disputed';
        record.disputeReason = `Independent verification failed: ${verdict.summary}`;
        record.disputeEvidenceBundle = exportGovernanceAuditBundle({
          workspaceName: record.purchaseId,
          lobbyId: 'labor-market',
          verificationVerdicts: [verdict],
        });
        record.updatedAt = nowIso;
        this.saveContract(record);
        this.recordOperation(record.contractId, input.operationId, 'verify_failed_disputed', opFingerprint, record, nowIso);
        return record;
      });
    }

    const verified: LaborContractRecord = {
      ...existing, artifactAvailabilityObservation: artifactObs, deliverableSha256: deliverableSha,
      deliveredAt, evidenceBundleId: input.evidenceBundleId, criteriaTimingStatus: 'proven_pre_payment',
      verificationVerdict: verdict, fulfillmentObservation: 'delivered', buyerAcceptanceObservation: 'accepted',
    };
    return this.applyDisposition(existing, verified, {
      kind: 'verify_and_release', operationId: input.operationId, fingerprint: opFingerprint,
      disposition: 'released', sellerSharePct: 100,
    }, nowIso);
  }

  // Claim under the same write lock as the state check. After an interrupted
  // broadcast only a read-only lookup may advance the original operation.
  private async applyDisposition(
    snapshot: LaborContractRecord, next: LaborContractRecord,
    claim: NonNullable<LaborContractRecord['pendingDisposition']>, nowIso: string,
  ): Promise<LaborContractRecord> {
    const immediate = snapshot.terms.settlementPath === 'immediate_x402';
    const simulated = snapshot.terms.settlementMode === 'simulated';
    if (snapshot.paymentObservation !== 'confirmed' || snapshot.pendingDisposition ||
        (immediate && claim.kind === 'resolve_dispute' && !simulated)) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_STATE, 'Disposition requires confirmed funding and an available settlement path.');
    }
    if (!simulated && !immediate && (!this.liveTransport || !snapshot.lockRef)) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.LIVE_TRANSPORT_UNAVAILABLE, 'Verified escrow settlement requires a transport and lock.');
    }
    const record = this.withImmediateTx(() => {
      this.assertUnchanged(snapshot);
      if (simulated || immediate) {
        const prefix = claim.kind === 'resolve_dispute' ? 'arb' : 'release';
        const ref = immediate && claim.kind === 'verify_and_release'
          ? snapshot.fundingTxHash ?? snapshot.lockRef
          : `sim_${prefix}_${sha256Hex(`${snapshot.contractId}:${claim.operationId}`).slice(0, 16)}`;
        if (!ref) throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_STATE, 'Missing payment reference.');
        return this.finishDisposition(next, claim, ref, nowIso);
      }
      next.pendingDisposition = claim;
      if (claim.kind === 'verify_and_release') {
        next.status = 'on_hold';
        next.escrowDispositionObservation = 'on_hold';
      }
      next.updatedAt = nowIso;
      this.saveContract(next);
      return next;
    });
    if (!record.pendingDisposition) return record;
    return this.observeDisposition(record, false);
  }

  async reconcileDisposition(contractId: string): Promise<LaborContractRecord> {
    const record = this.readContract(contractId);
    if (!record) throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.CONTRACT_NOT_FOUND, 'Contract not found.');
    if (!record.pendingDisposition) return record;
    return this.observeDisposition(record, true);
  }

  private async observeDisposition(record: LaborContractRecord, lookup: boolean): Promise<LaborContractRecord> {
    const claim = record.pendingDisposition!;
    const transport = this.liveTransport;
    const action = lookup ? transport?.lookupFinalDisposition : transport?.executeFinalDisposition;
    if (!action) throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.LIVE_TRANSPORT_UNAVAILABLE, 'No disposition adapter available. Reservation retained.');
    const result = await action.call(transport, {
      contractId: record.contractId, purchaseId: record.purchaseId, operationId: claim.operationId,
      disposition: claim.disposition, lockRef: record.lockRef!, network: record.terms.network,
      assetId: record.terms.assetId, amountAtomic: record.terms.maxBudgetAtomic,
      sellerSharePct: claim.sellerSharePct, buyerRefundPct: 100 - claim.sellerSharePct,
    });
    return this.withImmediateTx(() => {
      const prior = this.getOperation(record.contractId, claim.operationId);
      if (prior && prior.kind === claim.kind && prior.fingerprint === claim.fingerprint) return prior.result;
      const current = this.assertUnchanged(record);
      if (result.outcome !== 'confirmed') return current;
      const ref = result.settlementRef?.trim();
      if (!ref || ref.startsWith('sim_') || !result.settledAt || !Number.isFinite(Date.parse(result.settledAt))) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_STATE, 'Missing verified disposition evidence. Reservation retained.');
      }
      return this.finishDisposition(current, claim, ref, result.settledAt);
    });
  }

  private finishDisposition(record: LaborContractRecord, claim: NonNullable<LaborContractRecord['pendingDisposition']>, ref: string, settledAt: string): LaborContractRecord {
    delete record.pendingDisposition;
    record.autoRetryPaused = false;
    record.retryAfterSec = undefined;
    record.status = claim.disposition;
    record.finalDisposition = claim.disposition;
    record.escrowDispositionObservation = record.terms.settlementPath === 'immediate_x402' ? 'not_applicable' : claim.disposition;
    record.sellerSharePct = claim.sellerSharePct;
    record.buyerRefundPct = 100 - claim.sellerSharePct;
    record.settlementRef = ref;
    record.settlementOperationId = claim.operationId;
    record.settledAt = settledAt;
    record.lastObservedRef = ref;
    record.lastObservedAt = settledAt;
    record.lastObservationReason = `disposition:${claim.disposition}`;
    record.unresolvedAmountAtomic = '0';
    record.nextPermittedAction = 'none_finalized';
    record.updatedAt = settledAt;
    this.saveContract(record);
    this.recordOperation(record.contractId, claim.operationId, claim.kind, claim.fingerprint, record, settledAt);
    this.appendObservationJournal({
      contractId: record.contractId,
      operationId: claim.operationId,
      kind: `disposition:${claim.kind}`,
      amountAtomic: record.terms.maxBudgetAtomic,
      providerRef: ref,
      observedAt: settledAt,
      reason: record.lastObservationReason,
      nextPermittedAction: record.nextPermittedAction,
      payloadJson: canonicalDecisionJson({ disposition: claim.disposition, sellerSharePct: claim.sellerSharePct }),
    });
    return record;
  }

  // ── 5. Disputes & M-of-N Arbitration ──

  openDispute(input: {
    contractId: string;
    operationId: string;
    reason: string;
    evidenceBundleSha256: string;
    decisionReceipt: DecisionReceipt;
    trustedSigners?: ReadonlyArray<KeyObject | string>;
    nowIso?: string;
  }): LaborContractRecord {
    const nowIso = input.nowIso ?? new Date().toISOString();
    return this.withImmediateTx(() => {
      const record = this.readContract(input.contractId);
      if (!record) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.CONTRACT_NOT_FOUND, `Contract "${input.contractId}" not found.`);
      }
      const existingOp = this.getOperation(record.contractId, input.operationId);
      const fingerprint = sha256Hex(canonicalDecisionJson({ reason: input.reason, evidence: input.evidenceBundleSha256, receipt: input.decisionReceipt?.payload_digest }));
      if (existingOp) {
        if (existingOp.kind !== 'open_dispute' || existingOp.fingerprint !== fingerprint) {
          throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH, 'Dispute operation changed.');
        }
        return existingOp.result;
      }

      if (FINALIZED_DISPOSITIONS.has(record.status)) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.DISPOSITION_ALREADY_FINALIZED,
          `Cannot open dispute on finalized contract "${record.contractId}" (${record.finalDisposition}).`,
        );
      }

      this.assertActive(record);
      if (record.paymentObservation !== 'confirmed' || !input.reason?.trim() || !SHA256_RE.test(input.evidenceBundleSha256?.trim().toLowerCase()) ||
          /^0{64}$/.test(input.evidenceBundleSha256.trim())) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_STATE, 'Disputes require confirmed payment, a reason and an evidence digest.');
      }
      const expectedTerms = computeRequestTermsDigest({
        title: `Labor Market Dispute: ${record.contractId}`,
        category: 'general',
        terms: {
          contract_id: record.contractId,
          purchase_id: record.purchaseId,
          reason: input.reason.trim(),
          evidence_bundle_sha256: input.evidenceBundleSha256.trim().toLowerCase(),
        },
      });
      const trustedKeys = input.trustedSigners ?? this.defaultTrustedApproverKeys;
      const check = verifyDecisionReceipt(input.decisionReceipt, {
        trustedPublicKeys: trustedKeys.length > 0 ? trustedKeys : undefined,
        requireTrustedSigner: trustedKeys.length > 0,
        expectedTermsDigest: expectedTerms,
      });
      if ((record.terms.settlementMode === 'verified_live' && !trustedKeys.length) || !check.valid || input.decisionReceipt.payload.decision !== 'approved') {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.RECEIPT_INVALID,
          `Dispute receipt invalid: ${check.reason || 'invalid signature'}`,
        );
      }

      record.status = 'disputed';
      record.escrowDispositionObservation = record.terms.settlementPath === 'immediate_x402' ? 'not_applicable' : 'dispute_held';
      record.buyerAcceptanceObservation = 'rejected';
      record.disputeReason = input.reason.trim();
      record.disputeEvidenceSha256 = input.evidenceBundleSha256.trim().toLowerCase();
      record.disputeEvidenceBundle =
        record.disputeEvidenceBundle ??
        exportGovernanceAuditBundle({
          workspaceName: record.purchaseId,
          lobbyId: 'labor-market',
        });
      record.updatedAt = nowIso;
      this.saveContract(record);
      this.recordOperation(record.contractId, input.operationId, 'open_dispute', fingerprint, record, nowIso);
      return record;
    });
  }

  async resolveDispute(input: {
    contractId: string;
    operationId: string;
    decision: LaborDisputeDecision;
    sellerSharePct: number;
    evidenceBundleSha256: string;
    resolutionDigest: string;
    authorityReceipts: DecisionReceipt[];
    trustedArbitratorKeys?: ReadonlyArray<KeyObject | string>;
    nowIso?: string;
  }): Promise<LaborContractRecord> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const record = this.readContract(input.contractId);
    if (!record) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.CONTRACT_NOT_FOUND, `Contract "${input.contractId}" not found.`);
    }

    const desiredDisposition: 'released' | 'returned' | 'settled_by_arbitration' =
      input.decision === 'release_seller'
        ? 'released'
        : input.decision === 'refund_buyer'
          ? 'returned'
          : 'settled_by_arbitration';

    const priorOp = this.getOperation(record.contractId, input.operationId);
    if (priorOp) {
      if (priorOp.kind !== 'resolve_dispute' || priorOp.fingerprint !== input.resolutionDigest ||
          computeLaborDisputeResolutionDigest({ ...input, purchaseId: record.purchaseId }) !== priorOp.fingerprint) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH, 'Resolution operation changed.');
      }
      return priorOp.result;
    }

    this.assertNotFinalizedConflict(record, desiredDisposition);

    if (record.status !== 'disputed' && record.escrowDispositionObservation !== 'dispute_held') {
      throw new LaborMarketError(
        LABOR_MARKET_ERROR_CODES.INVALID_STATE,
        `Contract "${record.contractId}" is "${record.status}", expected "disputed".`,
      );
    }

    const evidence = record.disputeEvidenceSha256 ??
      (record.disputeEvidenceBundle && sha256Hex(JSON.stringify(record.disputeEvidenceBundle)));
    if (!evidence || evidence !== input.evidenceBundleSha256.trim().toLowerCase() ||
        !['release_seller', 'refund_buyer', 'partial_settlement'].includes(input.decision) ||
        !Number.isInteger(input.sellerSharePct) || input.sellerSharePct < 0 || input.sellerSharePct > 100 ||
        (input.decision === 'release_seller' && input.sellerSharePct !== 100) ||
        (input.decision === 'refund_buyer' && input.sellerSharePct !== 0) ||
        (input.decision === 'partial_settlement' && (input.sellerSharePct === 0 || input.sellerSharePct === 100))) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.RESOLUTION_DIGEST_MISMATCH, 'Resolution must match the held evidence and disposition.');
    }
    const normalizedPct = input.sellerSharePct;
    const expectedDigest = computeLaborDisputeResolutionDigest({
      contractId: record.contractId,
      purchaseId: record.purchaseId,
      decision: input.decision,
      sellerSharePct: normalizedPct,
      evidenceBundleSha256: input.evidenceBundleSha256.trim().toLowerCase(),
    });
    if (input.resolutionDigest.trim().toLowerCase() !== expectedDigest) {
      throw new LaborMarketError(
        LABOR_MARKET_ERROR_CODES.RESOLUTION_DIGEST_MISMATCH,
        'Supplied resolutionDigest does not match canonical dispute resolution terms.',
      );
    }

    const allowedArbitrators = new Set(record.terms.arbitrators);
    const seenArbitrators = new Set<string>();
    const seenKeys = new Set<string>();
    const trustedKeys = input.trustedArbitratorKeys ?? [];
    if (record.terms.settlementMode === 'verified_live' && !trustedKeys.length) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.ARBITRATOR_UNAUTHORIZED, 'Verified settlement requires trusted arbitration keys.');
    }

    for (const receipt of input.authorityReceipts) {
      const signerId = receipt?.payload?.decided_by?.trim();
      if (!signerId) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.ARBITRATOR_UNAUTHORIZED,
          'Arbitrator receipt is missing decided_by signer identity.',
        );
      }
      if (signerId === record.terms.principalDid || signerId === record.terms.specialistDid) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.ARBITRATOR_UNAUTHORIZED,
          `Buyer or seller ("${signerId}") cannot arbitrate their own dispute.`,
        );
      }
      if (!allowedArbitrators.has(signerId)) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.ARBITRATOR_UNAUTHORIZED,
          `Signer "${signerId}" is not in the contract's designated arbitrators list.`,
        );
      }
      if (seenArbitrators.has(signerId)) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.ARBITRATOR_UNAUTHORIZED,
          `Duplicate arbitrator vote from "${signerId}" rejected.`,
        );
      }
      if (receipt.payload.terms_digest?.trim().toLowerCase() !== expectedDigest) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.RESOLUTION_DIGEST_MISMATCH,
          `Arbitrator "${signerId}" receipt targets different resolution terms.`,
        );
      }
      const check = verifyDecisionReceipt(receipt, {
        trustedPublicKeys: trustedKeys.length > 0 ? trustedKeys : undefined,
        requireTrustedSigner: trustedKeys.length > 0,
        expectedTermsDigest: expectedDigest,
      });
      if (!check.valid || receipt.payload.decision !== 'approved') {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.ARBITRATOR_UNAUTHORIZED,
          `Arbitrator "${signerId}" receipt invalid: ${check.reason || `decision=${receipt.payload.decision}`}`,
        );
      }
      // A single trusted key cannot cast multiple votes by changing the displayed name.
      const publicKey = receipt.signer.public_key?.trim();
      if (!publicKey || seenKeys.has(publicKey) || receipt.signer.id.trim() !== signerId) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.ARBITRATOR_UNAUTHORIZED, 'Quorum requires distinct verified signers.');
      }
      seenKeys.add(publicKey);
      seenArbitrators.add(signerId);
    }

    if (seenArbitrators.size < record.terms.requiredArbitratorQuorum) {
      throw new LaborMarketError(
        LABOR_MARKET_ERROR_CODES.ARBITRATOR_QUORUM_NOT_MET,
        `Valid arbitrator signatures (${seenArbitrators.size}) below required quorum (${record.terms.requiredArbitratorQuorum}).`,
      );
    }

    return this.applyDisposition(record, { ...record }, {
      operationId: input.operationId, kind: 'resolve_dispute', fingerprint: expectedDigest,
      disposition: desiredDisposition, sellerSharePct: normalizedPct,
    }, nowIso);
  }

  /** Rejects conflicting late dispositions (e.g. attempting a return after release). */
  requestReturnOrRefund(input: { contractId: string; operationId: string; nowIso?: string }): LaborContractRecord {
    const nowIso = input.nowIso ?? new Date().toISOString();
    return this.withImmediateTx(() => {
      const record = this.readContract(input.contractId);
      if (!record) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.CONTRACT_NOT_FOUND, `Contract "${input.contractId}" not found.`);
      }
      const prior = this.getOperation(record.contractId, input.operationId);
      if (prior?.kind === 'return_refund') return prior.result;
      if (prior) throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH, 'Operation already used.');
      this.assertNotFinalizedConflict(record, 'returned');
      if (record.escrowDispositionObservation === 'dispute_held' || record.status === 'disputed') {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.ESCROW_DISPUTE_HELD,
          `Contract "${record.contractId}" is under dispute hold; use M-of-N resolveDispute.`,
        );
      }
      this.assertActive(record);
      if (record.terms.settlementMode !== 'simulated') {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_STATE, 'This synchronous return path is simulation only.');
      }
      if (record.paymentObservation !== 'confirmed') {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.INVALID_STATE,
          `Cannot refund while payment observation is "${record.paymentObservation}".`,
        );
      }
      record.status = 'returned';
      record.finalDisposition = 'returned';
      record.escrowDispositionObservation = record.terms.settlementPath === 'immediate_x402' ? 'not_applicable' : 'returned';
      record.sellerSharePct = 0;
      record.buyerRefundPct = 100;
      record.settlementRef = `sim_return_${sha256Hex(`${record.contractId}:${input.operationId}`).slice(0, 16)}`;
      record.settlementOperationId = input.operationId;
      record.settledAt = nowIso;
      record.updatedAt = nowIso;
      this.saveContract(record);
      this.recordOperation(record.contractId, input.operationId, 'return_refund', record.settlementRef, record, nowIso);
      return record;
    });
  }

  // ── 6. Pinned Versioned x402 Recovery Adapter (#3848 & #4774 local profile) ──

  applyX402RecoverySignal(signal: X402RecoverySignal): LaborContractRecord {
    const nowIso = signal.observedAt ?? signal.nowIso ?? new Date().toISOString();
    return this.withImmediateTx(() => {
      const record = this.readContract(signal.contractId);
      if (!record) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.CONTRACT_NOT_FOUND, `Contract "${signal.contractId}" not found.`);
      }

      if (signal.expectedAmountAtomic !== undefined && signal.expectedAmountAtomic.trim() !== record.terms.maxBudgetAtomic) {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH,
          `Recovery signal amount "${signal.expectedAmountAtomic}" does not match contract budget "${record.terms.maxBudgetAtomic}".`,
        );
      }

      if (!Number.isFinite(Date.parse(nowIso)) || (signal.retryAfterSec !== undefined &&
          (signal.httpStatus !== 409 || !Number.isSafeInteger(signal.retryAfterSec) || signal.retryAfterSec < 0))) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_INPUT, 'Invalid observation time or Retry-After.');
      }
      const opFingerprint = sha256Hex(canonicalDecisionJson({
        retryAfterSec: signal.retryAfterSec ?? null,
        httpStatus: signal.httpStatus,
        errorCode: signal.errorCode ?? null,
        reconciliationRequired: signal.reconciliationRequired ?? false,
        expectedAmountAtomic: signal.expectedAmountAtomic ?? record.terms.maxBudgetAtomic,
        providerRef: signal.providerRef ?? null,
      }));
      if (signal.operationId?.trim()) {
        const priorOp = this.getOperation(record.contractId, signal.operationId.trim());
        if (priorOp) {
          if (priorOp.kind !== 'recovery_signal' || priorOp.fingerprint !== opFingerprint) {
            throw new LaborMarketError(
              LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH,
              'Recovery signal operationId already used with different kind or terms.',
            );
          }
          return record;
        }
      }

      this.assertActive(record);
      if (record.paymentObservation === 'uncertain' && signal.httpStatus === 409) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_STATE, 'An unresolved payment requires independent reconciliation.');
      }
      if (record.paymentObservation === 'confirmed' && signal.httpStatus !== 202) {
        throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_STATE, 'Recovery cannot downgrade confirmed payment.');
      }

      if (signal.httpStatus === 409 && signal.errorCode === 'operation_in_flight') {
        record.paymentObservation = 'pending_finality';
        record.retryAfterSec = signal.retryAfterSec;
        record.lastRecoverySignal = '409:operation_in_flight';
        record.lastObservationReason = 'Payment operation still in flight; retain reservation and poll read-only.';
        record.nextPermittedAction = 'reconcile_payment_read_only';
        record.unresolvedAmountAtomic = record.terms.maxBudgetAtomic;
        if (record.status === 'reserved') record.status = 'funding_pending';
      } else if (signal.httpStatus === 503 && signal.errorCode === 'payment_unresolved') {
        record.paymentObservation = 'uncertain';
        record.retryAfterSec = undefined;
        record.lastRecoverySignal = '503:payment_unresolved';
        record.lastObservationReason = 'Payment finality unresolved; hold reservation with no new charge or refund.';
        record.nextPermittedAction = 'reconcile_payment_read_only';
        record.unresolvedAmountAtomic = record.terms.maxBudgetAtomic;
        if (record.status === 'reserved' || record.status === 'funding_pending') {
          record.status = 'on_hold';
        }
      } else if (signal.httpStatus === 202 && signal.reconciliationRequired === true) {
        if (record.paymentObservation !== 'confirmed') {
          throw new LaborMarketError(
            LABOR_MARKET_ERROR_CODES.RECOVERY_REQUIRES_CONFIRMED_PAYMENT,
            'Proposed #4774 delivery reconciliation (202 reconciliationRequired) is permitted ONLY after paymentObservation is confirmed.',
            { paymentObservation: record.paymentObservation },
          );
        }
        record.fulfillmentObservation = 'reconciliation_required';
        record.autoRetryPaused = true;
        record.retryAfterSec = undefined;
        record.lastRecoverySignal = '202:reconciliation_required';
        record.lastObservationReason = 'Payment confirmed; delivery requires read-only reconciliation (automatic fulfillment paused).';
        record.nextPermittedAction = 'reconcile_delivery_read_only';
        record.unresolvedAmountAtomic = '0';
        if (!FINALIZED_DISPOSITIONS.has(record.status) && record.status !== 'disputed') {
          record.status = 'on_hold';
        }
      } else {
        throw new LaborMarketError(
          LABOR_MARKET_ERROR_CODES.INVALID_INPUT,
          `Unsupported x402 recovery signal: status=${signal.httpStatus}, errorCode=${signal.errorCode ?? 'none'}.`,
        );
      }

      record.lastObservedRef = signal.providerRef?.trim() || record.lastObservedRef || record.purchaseId;
      record.lastObservedAt = nowIso;
      record.recoveryProfileId = X402_RECOVERY_PROFILE.profileId;
      record.updatedAt = nowIso;
      this.saveContract(record);
      if (signal.operationId?.trim()) {
        this.recordOperation(record.contractId, signal.operationId.trim(), 'recovery_signal', opFingerprint, record, nowIso);
      }
      this.appendObservationJournal({
        contractId: record.contractId,
        operationId: signal.operationId?.trim() || `obs_${randomUUID().slice(0, 8)}`,
        kind: 'recovery_signal',
        amountAtomic: record.terms.maxBudgetAtomic,
        providerRef: record.lastObservedRef,
        observedAt: nowIso,
        reason: record.lastObservationReason ?? record.lastRecoverySignal ?? 'recovery_signal',
        nextPermittedAction: record.nextPermittedAction ?? 'reconcile_read_only',
        payloadJson: canonicalDecisionJson({
          httpStatus: signal.httpStatus,
          errorCode: signal.errorCode ?? null,
          retryAfterSec: record.retryAfterSec ?? null,
          paymentObservation: record.paymentObservation,
          fulfillmentObservation: record.fulfillmentObservation,
          autoRetryPaused: record.autoRetryPaused,
        }),
      });
      return record;
    });
  }
}

// Re-export helper guard so callers can check hard-limit classification explicitly.
export { isHardLimitOrPolicyDenial };
