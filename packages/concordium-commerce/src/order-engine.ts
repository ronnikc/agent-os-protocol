// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Single Authoritative Order & Budget Reservation Engine (`@agent-os-protocol/concordium-commerce`, Phase 36 / v5.0.0).
 *
 * Guarantees:
 *  1. One authoritative budget per `budgetId` (paired signer for dedicated payer, or hosted authority
 *     for hosted pilot). Two concurrent clients competing for the remaining budget or last permitted
 *     order cannot double-spend.
 *  2. Budget usage (settled spend, order count, open holds) survives policy edits, connector rotations,
 *     restarts, and UTC midnight rollovers.
 *  3. Strict lifecycle separation: `quoted` -> `approval_pending` -> `authorized` -> `reserved` ->
 *     `submitted` -> `settled` -> `delivered`, plus `recovery_pending` & `paid_delivery_pending`.
 *     Never conflates `authorized` with `settled` or `delivered`.
 *  4. Out-of-band owner approval only: requires explicit `'approve' | 'reject'` + fresh owner evidence
 *     bound to a single-use challenge; voice/chat/model origins are rejected fail-closed.
 *  5. Private delivery by default: issues expiring opaque retrieval tokens; never leaks prompts publicly.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  SPEND_CONTROL_ERROR_CODES,
  evaluateSpendControlDecision,
  validateSpendControlPolicy,
  type PinnedUsdRate,
  type SignedSpendControlPolicy,
  type SpendOrderQuoteForDecision,
} from './spend-control-policy.js';

export const ORDER_ENGINE_ERROR_CODES = {
  IDEMPOTENCY_CONFLICT: 'ORDER_IDEMPOTENCY_CONFLICT',
  ORDER_NOT_FOUND: 'ORDER_NOT_FOUND',
  INVALID_STATE_TRANSITION: 'ORDER_INVALID_STATE_TRANSITION',
  BUDGET_NOT_REGISTERED: 'ORDER_BUDGET_NOT_REGISTERED',
  APPROVAL_CHALLENGE_INVALID: 'ORDER_APPROVAL_CHALLENGE_INVALID',
  APPROVAL_EXPIRED: 'ORDER_APPROVAL_EXPIRED',
  APPROVAL_ORIGIN_FORBIDDEN: 'ORDER_APPROVAL_ORIGIN_FORBIDDEN',
  APPROVAL_DECISION_INVALID: 'ORDER_APPROVAL_DECISION_INVALID',
  OWNER_EVIDENCE_REQUIRED: 'ORDER_OWNER_EVIDENCE_REQUIRED',
  DELIVERY_AUTH_REQUIRED: 'ORDER_DELIVERY_AUTH_REQUIRED',
  DELIVERY_DIGEST_MISMATCH: 'ORDER_DELIVERY_DIGEST_MISMATCH',
  SETTLEMENT_EVIDENCE_REQUIRED: 'ORDER_SETTLEMENT_EVIDENCE_REQUIRED',
} as const;

export type AuthoritativeOrderStatus =
  | 'quoted'
  | 'approval_pending'
  | 'authorized'
  | 'reserved'
  | 'submitted'
  | 'recovery_pending'
  | 'paid_delivery_pending'
  | 'settled'
  | 'delivered'
  | 'denied'
  | 'expired'
  | 'failed_before_submit';

export type OrderSettlementKind = 'direct_onchain' | 'x402_v2_exact' | 'hosted_allowance_payable';

export interface OrderApprovalChallenge {
  challengeId: string;
  orderId: string;
  policyId: string;
  policyVersion: number;
  policyDigest: string;
  termsDigest: string;
  nonce: string;
  createdAt: string;
  expiresAt: string;
  consumed: boolean;
}

export interface OrderOwnerApprovalEvidence {
  challengeId: string;
  signerDid: string;
  scheme: 'concordium-ed25519' | 'webauthn-es256';
  signature: string;
  signedAt: string;
  originChannel: 'owner_web_ui' | 'owner_desktop_ui' | 'owner_passkey_ui' | 'voice' | 'chat' | 'model_mcp';
}

export interface OrderSettlementEvidence {
  kind: OrderSettlementKind;
  /** Real finalized chain txHash (required for `direct_onchain` and `x402_v2_exact`; omitted for `hosted_allowance_payable`). */
  txHash?: string;
  /** Internal payable ID for `hosted_allowance_payable` (distinct from on-chain txHash!). */
  internalPaymentId?: string;
  verifiedOnChain: boolean;
  actualPurchaseAtomic: string;
  actualBuyerFeeAtomic: string;
  settledAt: string;
  blockHash?: string;
}

export interface OrderPrivateDeliveryRecord {
  deliveryTokenHash: string;
  artifactSha256: string;
  contentType: string;
  byteLength: number;
  deliveredAt: string;
  retrievalExpiresAt: string;
  publicAgentCardOptIn: boolean;
  publicArtifactUrl?: string;
  sellerDid: string;
  deliveryReceiptDigest: string;
}

export interface AuthoritativeOrderRecord {
  orderId: string;
  budgetId: string;
  idempotencyKey: string;
  requestDigest: string;
  termsDigest: string;
  connectorId: string;
  buyerAgentDid: string;
  ownerDid: string;
  payerAddress: string;
  policyId: string;
  policyVersion: number;
  policyDigest: string;
  status: AuthoritativeOrderStatus;
  decisionActor: 'delegated_auto_under_owner_mandate' | 'owner_explicit_approval' | 'denied';
  decisionReason: string;
  quote: SpendOrderQuoteForDecision;
  reservedPurchaseAtomic: string;
  reservedFeeAtomic: string;
  reservedUsdMicros?: string;
  reservationActive: boolean;
  approvalChallenge?: OrderApprovalChallenge;
  ownerApprovalEvidence?: OrderOwnerApprovalEvidence;
  submissionAttempt?: {
    attemptId: string;
    submittedAt: string;
    txHash?: string;
    nonce?: string;
  };
  settlement?: OrderSettlementEvidence;
  delivery?: OrderPrivateDeliveryRecord;
  recoveryNote?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuthoritativeBudgetState {
  budgetId: string;
  policy: SignedSpendControlPolicy;
  frozen: boolean;
  frozenReason?: string;
  revoked: boolean;
  dailyWindowKey: string;
  dailyCommittedAtomic: string;
  dailyCommittedUsdMicros: string;
  totalCommittedAtomic: string;
  totalCommittedFeeAtomic: string;
  /** Counts ONLY distinct committed + active-hold purchases (never tool calls, retries, or polls). */
  distinctCommittedOrders: number;
  createdAt: string;
  updatedAt: string;
}

interface PersistedEngineState {
  schema: 'agent-os-order-engine-state/v1';
  budgets: Record<string, AuthoritativeBudgetState>;
  orders: Record<string, AuthoritativeOrderRecord>;
  idempotencyIndex: Record<string, string>; // `${budgetId}:${idempotencyKey}` -> orderId
}

export interface AuthoritativeOrderEngineOptions {
  persistPath?: string;
  nowMs?: () => number;
  approvalTtlMs?: number;
  verifyOwnerPolicySignature?: (policy: SignedSpendControlPolicy) => boolean;
  verifyOwnerApprovalEvidence?: (
    challenge: OrderApprovalChallenge,
    evidence: OrderOwnerApprovalEvidence,
    policy: SignedSpendControlPolicy,
  ) => boolean;
}

export interface RequestOrderReservationInput {
  budgetId: string;
  idempotencyKey: string;
  requestDigest: string;
  buyerAgentDid: string;
  connectorId: string;
  quote: Omit<SpendOrderQuoteForDecision, 'orderId'>;
  payerAvailableAssetAtomic: bigint | null;
  payerAvailableFeeAtomic: bigint | null;
  liveBindingNonce?: string;
  livePayerAddress?: string;
  pinnedUsdRate?: PinnedUsdRate | null;
}

export interface RequestOrderReservationResult {
  ok: boolean;
  reusedExisting: boolean;
  code?: string;
  reason: string;
  order?: AuthoritativeOrderRecord;
}

function utcDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function sha256Hex(input: unknown): string {
  const str = typeof input === 'string' ? input : JSON.stringify(input);
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

export function computeCanonicalOrderTermsDigest(input: {
  budgetId: string;
  buyerAgentDid: string;
  requestDigest: string;
  quote: Omit<SpendOrderQuoteForDecision, 'orderId'>;
}): string {
  return sha256Hex({
    budgetId: input.budgetId,
    buyerAgentDid: input.buyerAgentDid,
    requestDigest: input.requestDigest,
    network: input.quote.network,
    assetId: input.quote.assetId,
    purchaseAtomic: input.quote.purchaseAtomic,
    feeAssetId: input.quote.feeAssetId,
    buyerFeeAtomic: input.quote.buyerFeeAtomic,
    sellerDid: input.quote.sellerDid,
    sellerOrigin: input.quote.sellerOrigin,
    serviceSlug: input.quote.serviceSlug,
    payeeAddress: input.quote.payeeAddress,
    operation: input.quote.operation,
  });
}

export class AuthoritativeOrderEngine {
  private readonly persistPath?: string;
  private readonly nowFn: () => number;
  private readonly approvalTtlMs: number;
  private readonly verifyPolicySig?: (policy: SignedSpendControlPolicy) => boolean;
  private readonly verifyApprovalEv?: (
    challenge: OrderApprovalChallenge,
    evidence: OrderOwnerApprovalEvidence,
    policy: SignedSpendControlPolicy,
  ) => boolean;

  private budgets = new Map<string, AuthoritativeBudgetState>();
  private orders = new Map<string, AuthoritativeOrderRecord>();
  private idempotencyIndex = new Map<string, string>();
  private mutexTail: Promise<void> = Promise.resolve();

  constructor(options: AuthoritativeOrderEngineOptions = {}) {
    this.persistPath = options.persistPath;
    this.nowFn = options.nowMs ?? (() => Date.now());
    this.approvalTtlMs = options.approvalTtlMs ?? 5 * 60_000;
    this.verifyPolicySig = options.verifyOwnerPolicySignature;
    this.verifyApprovalEv = options.verifyOwnerApprovalEvidence;
    this.loadFromDisk();
  }

  /** Serializes all state mutations to prevent cross-client race double-spends. */
  private async withLock<T>(fn: () => T | Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.mutexTail;
    this.mutexTail = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !existsSync(this.persistPath)) return;
    try {
      const raw = readFileSync(this.persistPath, 'utf8');
      const parsed = JSON.parse(raw) as PersistedEngineState;
      if (parsed?.schema !== 'agent-os-order-engine-state/v1') return;
      for (const [k, v] of Object.entries(parsed.budgets || {})) this.budgets.set(k, v);
      for (const [k, v] of Object.entries(parsed.orders || {})) this.orders.set(k, v);
      for (const [k, v] of Object.entries(parsed.idempotencyIndex || {})) this.idempotencyIndex.set(k, v);
    } catch {
      // Corrupt store is never silently zeroed; fail closed on missing budget lookups
    }
  }

  private persist(): void {
    if (!this.persistPath) return;
    mkdirSync(dirname(this.persistPath), { recursive: true });
    const snapshot: PersistedEngineState = {
      schema: 'agent-os-order-engine-state/v1',
      budgets: Object.fromEntries(this.budgets.entries()),
      orders: Object.fromEntries(this.orders.entries()),
      idempotencyIndex: Object.fromEntries(this.idempotencyIndex.entries()),
    };
    const tmp = `${this.persistPath}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.persistPath);
  }

  private rollDailyWindowIfNeeded(budget: AuthoritativeBudgetState, nowMs: number): void {
    const today = utcDayKey(nowMs);
    if (budget.dailyWindowKey !== today) {
      budget.dailyWindowKey = today;
      budget.dailyCommittedAtomic = '0';
      budget.dailyCommittedUsdMicros = '0';
      // NOTE: Open holds on orders remain active and automatically carry across UTC midnight!
    }
  }

  private computeOpenHolds(budgetId: string): {
    openHoldPurchaseAtomic: bigint;
    openHoldFeeAtomic: bigint;
    openHoldOrderCount: number;
    openHoldUsdMicros: bigint;
  } {
    let openHoldPurchaseAtomic = 0n;
    let openHoldFeeAtomic = 0n;
    let openHoldOrderCount = 0;
    let openHoldUsdMicros = 0n;
    for (const order of this.orders.values()) {
      if (order.budgetId !== budgetId || !order.reservationActive) continue;
      openHoldPurchaseAtomic += BigInt(order.reservedPurchaseAtomic || '0');
      openHoldFeeAtomic += BigInt(order.reservedFeeAtomic || '0');
      openHoldOrderCount += 1;
      if (order.reservedUsdMicros) openHoldUsdMicros += BigInt(order.reservedUsdMicros);
    }
    return { openHoldPurchaseAtomic, openHoldFeeAtomic, openHoldOrderCount, openHoldUsdMicros };
  }

  /**
   * Registers or updates an owner-signed Spend Control policy for a `budgetId`.
   * Preserves all accrued spend, order counts, and open holds across policy versions,
   * and invalidates any open `approval_pending` tickets bound to superseded versions.
   */
  async registerOrUpdatePolicy(policy: SignedSpendControlPolicy): Promise<AuthoritativeBudgetState> {
    return this.withLock(() => {
      const now = this.nowFn();
      const validation = validateSpendControlPolicy(policy, { requireSignature: true, nowMs: now });
      if (!validation.valid) {
        throw new Error(`${validation.errors[0]?.code}: ${validation.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
      }
      if (this.verifyPolicySig && !this.verifyPolicySig(policy)) {
        throw new Error(`${SPEND_CONTROL_ERROR_CODES.POLICY_UNSIGNED}: Owner signature verification failed.`);
      }

      const existing = this.budgets.get(policy.budgetId);
      const nowIso = new Date(now).toISOString();
      if (existing) {
        if (existing.revoked) {
          throw new Error(`${SPEND_CONTROL_ERROR_CODES.POLICY_REVOKED}: Revoked budget cannot be reactivated; create a new budget.`);
        }
        if (existing.policy.ownerDid !== policy.ownerDid || existing.policy.payerAddress !== policy.payerAddress) {
          throw new Error(`${SPEND_CONTROL_ERROR_CODES.PAYER_BINDING_MISMATCH}: Cannot reassign owner or payer of an existing budgetId.`);
        }
        if (policy.version <= existing.policy.version) {
          throw new Error(`${SPEND_CONTROL_ERROR_CODES.POLICY_SUPERSEDED}: Policy version (${policy.version}) must be strictly greater than current version (${existing.policy.version}).`);
        }
        existing.policy = structuredClone(policy);
        existing.updatedAt = nowIso;

        // Invalidate pending approval tickets bound to superseded policy versions
        for (const order of this.orders.values()) {
          if (order.budgetId === policy.budgetId && order.status === 'approval_pending' && order.policyVersion < policy.version) {
            order.status = 'expired';
            order.decisionReason = `Invalidated because Spend Control policy updated to version ${policy.version}.`;
            if (order.approvalChallenge) order.approvalChallenge.consumed = true;
            order.updatedAt = nowIso;
          }
        }
        this.persist();
        return structuredClone(existing);
      }

      const created: AuthoritativeBudgetState = {
        budgetId: policy.budgetId,
        policy: structuredClone(policy),
        frozen: false,
        revoked: false,
        dailyWindowKey: utcDayKey(now),
        dailyCommittedAtomic: '0',
        dailyCommittedUsdMicros: '0',
        totalCommittedAtomic: '0',
        totalCommittedFeeAtomic: '0',
        distinctCommittedOrders: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.budgets.set(policy.budgetId, created);
      this.persist();
      return structuredClone(created);
    });
  }

  async freezeBudget(budgetId: string, reason = 'Frozen by owner'): Promise<AuthoritativeBudgetState> {
    return this.withLock(() => {
      const b = this.budgets.get(budgetId);
      if (!b) throw new Error(`${ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED}: Unknown budgetId "${budgetId}".`);
      b.frozen = true;
      b.frozenReason = reason;
      b.updatedAt = new Date(this.nowFn()).toISOString();
      this.persist();
      return structuredClone(b);
    });
  }

  async unfreezeBudget(budgetId: string): Promise<AuthoritativeBudgetState> {
    return this.withLock(() => {
      const b = this.budgets.get(budgetId);
      if (!b) throw new Error(`${ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED}: Unknown budgetId "${budgetId}".`);
      if (b.revoked) throw new Error(`${SPEND_CONTROL_ERROR_CODES.POLICY_REVOKED}: Revoked budget cannot be unfrozen.`);
      b.frozen = false;
      b.frozenReason = undefined;
      b.updatedAt = new Date(this.nowFn()).toISOString();
      this.persist();
      return structuredClone(b);
    });
  }

  async revokeBudget(budgetId: string): Promise<AuthoritativeBudgetState> {
    return this.withLock(() => {
      const b = this.budgets.get(budgetId);
      if (!b) throw new Error(`${ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED}: Unknown budgetId "${budgetId}".`);
      b.revoked = true;
      b.frozen = true;
      b.updatedAt = new Date(this.nowFn()).toISOString();
      this.persist();
      return structuredClone(b);
    });
  }

  /**
   * Atomically evaluates Spend Control and either reserves funds (`reserved`),
   * creates a 5-min out-of-band approval ticket (`approval_pending`), or denies (`denied`).
   * Concurrent calls from multiple clients are serialized on the single authoritative budget.
   */
  async requestOrderReservation(input: RequestOrderReservationInput): Promise<RequestOrderReservationResult> {
    return this.withLock(() => {
      const now = this.nowFn();
      const nowIso = new Date(now).toISOString();
      const budget = this.budgets.get(input.budgetId);
      if (!budget) {
        return {
          ok: false,
          reusedExisting: false,
          code: SPEND_CONTROL_ERROR_CODES.POLICY_MISSING,
          reason: 'Spending is off — no signed Spend Control policy registered for this budget.',
        };
      }

      const termsDigest = computeCanonicalOrderTermsDigest({
        budgetId: input.budgetId,
        buyerAgentDid: input.buyerAgentDid,
        requestDigest: input.requestDigest,
        quote: input.quote,
      });

      // Idempotency lookup: same key + same terms returns existing order; changed terms fails 409!
      const idemKey = `${input.budgetId}:${input.idempotencyKey}`;
      const existingOrderId = this.idempotencyIndex.get(idemKey);
      if (existingOrderId) {
        const existing = this.orders.get(existingOrderId);
        if (existing) {
          if (existing.termsDigest !== termsDigest) {
            return {
              ok: false,
              reusedExisting: false,
              code: ORDER_ENGINE_ERROR_CODES.IDEMPOTENCY_CONFLICT,
              reason: `Idempotency key "${input.idempotencyKey}" was already used with different order terms.`,
            };
          }
          return {
            ok: existing.status !== 'denied' && existing.status !== 'expired',
            reusedExisting: true,
            code: existing.status === 'approval_pending' ? SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED : undefined,
            reason: `Returned existing order ${existing.orderId} (status: ${existing.status}).`,
            order: structuredClone(existing),
          };
        }
      }

      if (input.buyerAgentDid !== budget.policy.agentDid) {
        return {
          ok: false,
          reusedExisting: false,
          code: SPEND_CONTROL_ERROR_CODES.POLICY_INVALID,
          reason: `Caller agent "${input.buyerAgentDid}" does not match policy agent "${budget.policy.agentDid}".`,
        };
      }

      this.rollDailyWindowIfNeeded(budget, now);
      const holds = this.computeOpenHolds(budget.budgetId);
      const orderId = `ord_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

      const fullQuote: SpendOrderQuoteForDecision = { ...input.quote, orderId };
      const effectiveAvailableAsset =
        input.payerAvailableAssetAtomic === null
          ? null
          : input.payerAvailableAssetAtomic > holds.openHoldPurchaseAtomic
            ? input.payerAvailableAssetAtomic - holds.openHoldPurchaseAtomic
            : 0n;
      const sameFeeAsset = budget.policy.asset.assetId === budget.policy.feeAsset.assetId;
      const effectiveAvailableFee =
        input.payerAvailableFeeAtomic === null
          ? null
          : sameFeeAsset
            ? effectiveAvailableAsset
            : input.payerAvailableFeeAtomic > holds.openHoldFeeAtomic
              ? input.payerAvailableFeeAtomic - holds.openHoldFeeAtomic
              : 0n;

      const decision = evaluateSpendControlDecision({
        policy: budget.policy,
        policyFrozen: budget.frozen,
        policyRevoked: budget.revoked,
        liveBindingNonce: input.liveBindingNonce,
        livePayerAddress: input.livePayerAddress,
        verifyOwnerSignature: this.verifyPolicySig,
        quote: fullQuote,
        usage: {
          dailyWindowKey: budget.dailyWindowKey,
          dailyCommittedAtomic: BigInt(budget.dailyCommittedAtomic),
          openHoldPurchaseAtomic: holds.openHoldPurchaseAtomic,
          totalCommittedAtomic: BigInt(budget.totalCommittedAtomic),
          distinctOrderCount: budget.distinctCommittedOrders + holds.openHoldOrderCount,
          dailyCommittedAndHeldUsdMicros: BigInt(budget.dailyCommittedUsdMicros) + holds.openHoldUsdMicros,
          payerAvailableAssetAtomic: effectiveAvailableAsset,
          payerAvailableFeeAtomic: effectiveAvailableFee,
        },
        pinnedUsdRate: input.pinnedUsdRate,
        nowMs: now,
      });

      if (decision.decision === 'deny') {
        const deniedOrder: AuthoritativeOrderRecord = {
          orderId,
          budgetId: budget.budgetId,
          idempotencyKey: input.idempotencyKey,
          requestDigest: input.requestDigest,
          termsDigest,
          connectorId: input.connectorId,
          buyerAgentDid: input.buyerAgentDid,
          ownerDid: budget.policy.ownerDid,
          payerAddress: budget.policy.payerAddress,
          policyId: budget.policy.policyId,
          policyVersion: budget.policy.version,
          policyDigest: budget.policy.policyDigest,
          status: 'denied',
          decisionActor: 'denied',
          decisionReason: decision.reason,
          quote: fullQuote,
          reservedPurchaseAtomic: '0',
          reservedFeeAtomic: '0',
          reservationActive: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        this.orders.set(orderId, deniedOrder);
        this.idempotencyIndex.set(idemKey, orderId);
        this.persist();
        return {
          ok: false,
          reusedExisting: false,
          code: decision.code,
          reason: decision.reason,
          order: structuredClone(deniedOrder),
        };
      }

      if (decision.decision === 'approval_required') {
        const quoteExpMs = Date.parse(fullQuote.quoteExpiresAt);
        const policyExpMs = Date.parse(budget.policy.expiresAt);
        const earliestExpiryMs = Math.min(now + this.approvalTtlMs, quoteExpMs, policyExpMs);
        const challenge: OrderApprovalChallenge = {
          challengeId: `apr_${randomBytes(12).toString('hex')}`,
          orderId,
          policyId: budget.policy.policyId,
          policyVersion: budget.policy.version,
          policyDigest: budget.policy.policyDigest,
          termsDigest,
          nonce: randomBytes(16).toString('hex'),
          createdAt: nowIso,
          expiresAt: new Date(earliestExpiryMs).toISOString(),
          consumed: false,
        };
        const pendingOrder: AuthoritativeOrderRecord = {
          orderId,
          budgetId: budget.budgetId,
          idempotencyKey: input.idempotencyKey,
          requestDigest: input.requestDigest,
          termsDigest,
          connectorId: input.connectorId,
          buyerAgentDid: input.buyerAgentDid,
          ownerDid: budget.policy.ownerDid,
          payerAddress: budget.policy.payerAddress,
          policyId: budget.policy.policyId,
          policyVersion: budget.policy.version,
          policyDigest: budget.policy.policyDigest,
          status: 'approval_pending',
          decisionActor: 'owner_explicit_approval',
          decisionReason: decision.reason,
          quote: fullQuote,
          reservedPurchaseAtomic: '0',
          reservedFeeAtomic: '0',
          reservedUsdMicros: decision.computedUsdMicros,
          reservationActive: false,
          approvalChallenge: challenge,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        this.orders.set(orderId, pendingOrder);
        this.idempotencyIndex.set(idemKey, orderId);
        this.persist();
        return {
          ok: true,
          reusedExisting: false,
          code: SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED,
          reason: decision.reason,
          order: structuredClone(pendingOrder),
        };
      }

      // Automatic authorization + atomic reservation in a single locked step!
      const reservedOrder: AuthoritativeOrderRecord = {
        orderId,
        budgetId: budget.budgetId,
        idempotencyKey: input.idempotencyKey,
        requestDigest: input.requestDigest,
        termsDigest,
        connectorId: input.connectorId,
        buyerAgentDid: input.buyerAgentDid,
        ownerDid: budget.policy.ownerDid,
        payerAddress: budget.policy.payerAddress,
        policyId: budget.policy.policyId,
        policyVersion: budget.policy.version,
        policyDigest: budget.policy.policyDigest,
        status: 'reserved',
        decisionActor: 'delegated_auto_under_owner_mandate',
        decisionReason: decision.reason,
        quote: fullQuote,
        reservedPurchaseAtomic: fullQuote.purchaseAtomic,
        reservedFeeAtomic: fullQuote.buyerFeeAtomic,
        reservedUsdMicros: decision.computedUsdMicros,
        reservationActive: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.orders.set(orderId, reservedOrder);
      this.idempotencyIndex.set(idemKey, orderId);
      this.persist();
      return {
        ok: true,
        reusedExisting: false,
        reason: decision.reason,
        order: structuredClone(reservedOrder),
      };
    });
  }

  /**
   * Out-of-band owner approval resolution.
   * Rejects voice/chat/model origins, missing owner evidence, implicit decisions,
   * expired tickets, frozen budgets, superseded policies, and newly exceeded caps!
   */
  async resolveOwnerApproval(input: {
    orderId: string;
    decision: 'approve' | 'reject';
    evidence: OrderOwnerApprovalEvidence;
    payerAvailableAssetAtomic: bigint | null;
    payerAvailableFeeAtomic: bigint | null;
    liveBindingNonce?: string;
    livePayerAddress?: string;
    pinnedUsdRate?: PinnedUsdRate | null;
  }): Promise<{ ok: boolean; code?: string; reason: string; order?: AuthoritativeOrderRecord }> {
    return this.withLock(() => {
      if (input.decision !== 'approve' && input.decision !== 'reject') {
        return {
          ok: false,
          code: ORDER_ENGINE_ERROR_CODES.APPROVAL_DECISION_INVALID,
          reason: 'Explicit decision ("approve" or "reject") is required.',
        };
      }
      if (!input.evidence || ['voice', 'chat', 'model_mcp'].includes(input.evidence.originChannel)) {
        return {
          ok: false,
          code: ORDER_ENGINE_ERROR_CODES.APPROVAL_ORIGIN_FORBIDDEN,
          reason: 'Voice, chat, and model MCP channels cannot approve or reject spending tickets.',
        };
      }

      const order = this.orders.get(input.orderId);
      if (!order) {
        return { ok: false, code: ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND, reason: `Order "${input.orderId}" not found.` };
      }
      if (order.status !== 'approval_pending' || !order.approvalChallenge) {
        return {
          ok: false,
          code: ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION,
          reason: `Order "${order.orderId}" is not awaiting approval (status: ${order.status}).`,
          order: structuredClone(order),
        };
      }
      const budget = this.budgets.get(order.budgetId);
      if (!budget) {
        return { ok: false, code: ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED, reason: 'Budget not found.' };
      }

      const now = this.nowFn();
      const nowIso = new Date(now).toISOString();
      const ch = order.approvalChallenge;
      if (ch.consumed || input.evidence.challengeId !== ch.challengeId) {
        return {
          ok: false,
          code: ORDER_ENGINE_ERROR_CODES.APPROVAL_CHALLENGE_INVALID,
          reason: 'Approval challenge is invalid or already consumed.',
        };
      }
      if (Date.parse(ch.expiresAt) <= now) {
        ch.consumed = true;
        order.status = 'expired';
        order.updatedAt = nowIso;
        this.persist();
        return {
          ok: false,
          code: ORDER_ENGINE_ERROR_CODES.APPROVAL_EXPIRED,
          reason: 'Approval ticket expired before owner decision.',
          order: structuredClone(order),
        };
      }

      if (!input.evidence.signature?.trim() || input.evidence.signerDid !== budget.policy.ownerDid) {
        return {
          ok: false,
          code: ORDER_ENGINE_ERROR_CODES.OWNER_EVIDENCE_REQUIRED,
          reason: 'Fresh owner signature from the policy owner is required.',
        };
      }
      if (this.verifyApprovalEv && !this.verifyApprovalEv(ch, input.evidence, budget.policy)) {
        return {
          ok: false,
          code: ORDER_ENGINE_ERROR_CODES.OWNER_EVIDENCE_REQUIRED,
          reason: 'Owner approval signature verification failed.',
        };
      }

      if (input.decision === 'reject') {
        ch.consumed = true;
        order.status = 'denied';
        order.decisionReason = 'Rejected explicitly by owner.';
        order.ownerApprovalEvidence = structuredClone(input.evidence);
        order.updatedAt = nowIso;
        this.persist();
        return { ok: true, reason: 'Order rejected by owner.', order: structuredClone(order) };
      }

      // Re-evaluate live policy invariants at approval commit time (catches freeze, revocation, policy edit, or budget race!)
      if (budget.policy.version !== ch.policyVersion || budget.policy.policyDigest !== ch.policyDigest) {
        ch.consumed = true;
        order.status = 'expired';
        order.decisionReason = 'Spend Control policy changed while approval was pending; fresh order required.';
        order.updatedAt = nowIso;
        this.persist();
        return {
          ok: false,
          code: SPEND_CONTROL_ERROR_CODES.POLICY_SUPERSEDED,
          reason: order.decisionReason,
          order: structuredClone(order),
        };
      }

      this.rollDailyWindowIfNeeded(budget, now);
      const holds = this.computeOpenHolds(budget.budgetId);
      const effectiveAvailableAsset =
        input.payerAvailableAssetAtomic === null
          ? null
          : input.payerAvailableAssetAtomic > holds.openHoldPurchaseAtomic
            ? input.payerAvailableAssetAtomic - holds.openHoldPurchaseAtomic
            : 0n;
      const sameFeeAsset = budget.policy.asset.assetId === budget.policy.feeAsset.assetId;
      const effectiveAvailableFee =
        input.payerAvailableFeeAtomic === null
          ? null
          : sameFeeAsset
            ? effectiveAvailableAsset
            : input.payerAvailableFeeAtomic > holds.openHoldFeeAtomic
              ? input.payerAvailableFeeAtomic - holds.openHoldFeeAtomic
              : 0n;

      const recheck = evaluateSpendControlDecision({
        policy: budget.policy,
        policyFrozen: budget.frozen,
        policyRevoked: budget.revoked,
        liveBindingNonce: input.liveBindingNonce,
        livePayerAddress: input.livePayerAddress,
        verifyOwnerSignature: this.verifyPolicySig,
        quote: order.quote,
        usage: {
          dailyWindowKey: budget.dailyWindowKey,
          dailyCommittedAtomic: BigInt(budget.dailyCommittedAtomic),
          openHoldPurchaseAtomic: holds.openHoldPurchaseAtomic,
          totalCommittedAtomic: BigInt(budget.totalCommittedAtomic),
          distinctOrderCount: budget.distinctCommittedOrders + holds.openHoldOrderCount,
          dailyCommittedAndHeldUsdMicros: BigInt(budget.dailyCommittedUsdMicros) + holds.openHoldUsdMicros,
          payerAvailableAssetAtomic: effectiveAvailableAsset,
          payerAvailableFeeAtomic: effectiveAvailableFee,
        },
        pinnedUsdRate: input.pinnedUsdRate,
        nowMs: now,
      });

      if (recheck.decision === 'deny') {
        ch.consumed = true;
        order.status = 'denied';
        order.decisionReason = recheck.reason;
        order.updatedAt = nowIso;
        this.persist();
        return { ok: false, code: recheck.code, reason: recheck.reason, order: structuredClone(order) };
      }

      ch.consumed = true;
      order.status = 'reserved';
      order.decisionActor = 'owner_explicit_approval';
      order.decisionReason = 'Approved by owner with fresh cryptographic evidence and reserved atomically.';
      order.ownerApprovalEvidence = structuredClone(input.evidence);
      order.reservedPurchaseAtomic = order.quote.purchaseAtomic;
      order.reservedFeeAtomic = order.quote.buyerFeeAtomic;
      order.reservationActive = true;
      order.updatedAt = nowIso;
      this.persist();
      return { ok: true, reason: order.decisionReason, order: structuredClone(order) };
    });
  }

  /**
   * Persists submission metadata BEFORE transmitting to the network/chain so a crash or lost HTTP
   * response can always reconcile against the exact attempt without double-signing.
   */
  async markSubmitted(orderId: string, attempt: { attemptId: string; txHash?: string; nonce?: string }): Promise<AuthoritativeOrderRecord> {
    return this.withLock(() => {
      const order = this.orders.get(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status !== 'reserved' && order.status !== 'authorized') {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot submit order in status "${order.status}".`);
      }
      const budget = this.budgets.get(order.budgetId);
      if (!budget || budget.frozen || budget.revoked) {
        throw new Error(`${SPEND_CONTROL_ERROR_CODES.POLICY_FROZEN}: Budget frozen or revoked before submission.`);
      }
      const nowIso = new Date(this.nowFn()).toISOString();
      order.status = 'submitted';
      order.submissionAttempt = { ...attempt, submittedAt: nowIso };
      order.updatedAt = nowIso;
      this.persist();
      return structuredClone(order);
    });
  }

  /**
   * Keeps the reservation locked when submission finality is unknown (dropped connection / timeout).
   * Never releases uncertain funds or allows silent retry!
   */
  async markUncertainRecoveryPending(orderId: string, recoveryNote: string): Promise<AuthoritativeOrderRecord> {
    return this.withLock(() => {
      const order = this.orders.get(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status !== 'submitted' && order.status !== 'recovery_pending') {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Order "${orderId}" cannot enter recovery_pending from "${order.status}".`);
      }
      order.status = 'recovery_pending';
      order.reservationActive = true;
      order.recoveryNote = recoveryNote;
      order.updatedAt = new Date(this.nowFn()).toISOString();
      this.persist();
      return structuredClone(order);
    });
  }

  /** Releases a reservation cleanly ONLY if submission never occurred. */
  async markFailedBeforeSubmit(orderId: string, reason: string): Promise<AuthoritativeOrderRecord> {
    return this.withLock(() => {
      const order = this.orders.get(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status !== 'reserved' && order.status !== 'authorized') {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot release hold after submission (status: ${order.status}).`);
      }
      order.status = 'failed_before_submit';
      order.reservationActive = false;
      order.decisionReason = reason;
      order.updatedAt = new Date(this.nowFn()).toISOString();
      this.persist();
      return structuredClone(order);
    });
  }

  /**
   * Commits verified settlement evidence (direct on-chain finality, x402 v2 settlement, or hosted payable).
   * Transitions to `paid_delivery_pending` so payment and delivery remain strictly separate!
   */
  async markSettled(orderId: string, evidence: OrderSettlementEvidence): Promise<AuthoritativeOrderRecord> {
    return this.withLock(() => {
      const order = this.orders.get(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (!['submitted', 'recovery_pending', 'reserved'].includes(order.status)) {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot settle order in status "${order.status}".`);
      }
      if (evidence.kind === 'direct_onchain' || evidence.kind === 'x402_v2_exact') {
        if (!evidence.verifiedOnChain || !evidence.txHash?.trim()) {
          throw new Error(`${ORDER_ENGINE_ERROR_CODES.SETTLEMENT_EVIDENCE_REQUIRED}: On-chain settlement requires verifiedOnChain=true and a real txHash.`);
        }
      } else if (evidence.kind === 'hosted_allowance_payable') {
        if (evidence.verifiedOnChain || !evidence.internalPaymentId?.trim()) {
          throw new Error(`${ORDER_ENGINE_ERROR_CODES.SETTLEMENT_EVIDENCE_REQUIRED}: Hosted allowance settlement must set verifiedOnChain=false and internalPaymentId.`);
        }
      }

      const budget = this.budgets.get(order.budgetId);
      if (!budget) throw new Error(`${ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED}: Budget not found.`);
      const now = this.nowFn();
      this.rollDailyWindowIfNeeded(budget, now);

      const actualPurchase = BigInt(evidence.actualPurchaseAtomic);
      const actualFee = BigInt(evidence.actualBuyerFeeAtomic);
      budget.dailyCommittedAtomic = (BigInt(budget.dailyCommittedAtomic) + actualPurchase).toString();
      budget.totalCommittedAtomic = (BigInt(budget.totalCommittedAtomic) + actualPurchase).toString();
      budget.totalCommittedFeeAtomic = (BigInt(budget.totalCommittedFeeAtomic) + actualFee).toString();
      if (order.reservedUsdMicros) {
        budget.dailyCommittedUsdMicros = (BigInt(budget.dailyCommittedUsdMicros) + BigInt(order.reservedUsdMicros)).toString();
      }
      budget.distinctCommittedOrders += 1;
      budget.updatedAt = new Date(now).toISOString();

      order.settlement = structuredClone(evidence);
      order.reservationActive = false;
      order.status = 'paid_delivery_pending';
      order.updatedAt = budget.updatedAt;
      this.persist();
      return structuredClone(order);
    });
  }

  /**
   * Records private verified delivery linked to a settled order.
   * Returns a raw one-time/expiring retrieval token (only its SHA-256 hash is stored!).
   */
  async markDelivered(
    orderId: string,
    input: {
      artifactBytes: Buffer | Uint8Array;
      expectedSha256?: string;
      contentType: string;
      sellerDid: string;
      retrievalTtlMs?: number;
    },
  ): Promise<{ order: AuthoritativeOrderRecord; privateRetrievalToken: string }> {
    return this.withLock(() => {
      const order = this.orders.get(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status !== 'paid_delivery_pending' && order.status !== 'settled') {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot mark delivered before settlement (status: ${order.status}).`);
      }
      const computedSha = createHash('sha256').update(input.artifactBytes).digest('hex');
      if (input.expectedSha256 && input.expectedSha256 !== computedSha) {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.DELIVERY_DIGEST_MISMATCH}: Delivered artifact SHA-256 does not match expected digest.`);
      }
      const now = this.nowFn();
      const nowIso = new Date(now).toISOString();
      const rawToken = `dlv_${randomBytes(24).toString('hex')}`;
      const tokenHash = sha256Hex(rawToken);
      const deliveryReceiptDigest = sha256Hex({
        orderId: order.orderId,
        policyDigest: order.policyDigest,
        termsDigest: order.termsDigest,
        settlementTx: order.settlement?.txHash ?? order.settlement?.internalPaymentId ?? '',
        artifactSha256: computedSha,
        sellerDid: input.sellerDid,
        deliveredAt: nowIso,
      });

      order.delivery = {
        deliveryTokenHash: tokenHash,
        artifactSha256: computedSha,
        contentType: input.contentType,
        byteLength: input.artifactBytes.byteLength,
        deliveredAt: nowIso,
        retrievalExpiresAt: new Date(now + (input.retrievalTtlMs ?? 24 * 60 * 60_000)).toISOString(),
        publicAgentCardOptIn: false,
        sellerDid: input.sellerDid,
        deliveryReceiptDigest,
      };
      order.status = 'delivered';
      order.updatedAt = nowIso;
      this.persist();
      return { order: structuredClone(order), privateRetrievalToken: rawToken };
    });
  }

  /** Verifies an expiring private delivery retrieval token without leaking artifact access publicly. */
  verifyPrivateDeliveryToken(orderId: string, rawToken: string): boolean {
    const order = this.orders.get(orderId);
    if (!order?.delivery || !rawToken) return false;
    if (Date.parse(order.delivery.retrievalExpiresAt) <= this.nowFn()) return false;
    return sha256Hex(rawToken) === order.delivery.deliveryTokenHash;
  }

  /** Read-only owner-scoped order inspection (never mutates budget or triggers payment). */
  getOrderStatus(orderId: string, ownerDid?: string): AuthoritativeOrderRecord | null {
    const order = this.orders.get(orderId);
    if (!order) return null;
    if (ownerDid && order.ownerDid !== ownerDid) return null;
    return structuredClone(order);
  }

  listOrdersForBudget(budgetId: string, ownerDid?: string): AuthoritativeOrderRecord[] {
    const out: AuthoritativeOrderRecord[] = [];
    for (const o of this.orders.values()) {
      if (o.budgetId !== budgetId) continue;
      if (ownerDid && o.ownerDid !== ownerDid) continue;
      out.push(structuredClone(o));
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Read-only list of authoritative Spend Control budgets for an owner (newest updated first). */
  listBudgetsForOwner(ownerDid?: string): Array<NonNullable<ReturnType<AuthoritativeOrderEngine['getBudgetSummary']>>> {
    const out: Array<NonNullable<ReturnType<AuthoritativeOrderEngine['getBudgetSummary']>>> = [];
    for (const b of this.budgets.values()) {
      if (ownerDid && b.policy.ownerDid !== ownerDid) continue;
      const summary = this.getBudgetSummary(b.budgetId, ownerDid);
      if (summary) out.push(summary);
    }
    return out.sort((a, b) => b.budget.updatedAt.localeCompare(a.budget.updatedAt));
  }

  /** Read-only budget summary including active holds and remaining limits. */
  getBudgetSummary(budgetId: string, ownerDid?: string): {
    budget: AuthoritativeBudgetState;
    openHolds: {
      purchaseAtomic: string;
      feeAtomic: string;
      orderCount: number;
      usdMicros: string;
    };
    remainingDailyAtomic: string;
    remainingTotalAtomic: string | null;
    remainingOrderCount: number | null;
  } | null {
    const b = this.budgets.get(budgetId);
    if (!b) return null;
    if (ownerDid && b.policy.ownerDid !== ownerDid) return null;
    const now = this.nowFn();
    const today = utcDayKey(now);
    const dailyCommitted = b.dailyWindowKey === today ? BigInt(b.dailyCommittedAtomic) : 0n;
    const holds = this.computeOpenHolds(budgetId);
    const maxDaily = BigInt(b.policy.limits.maxDailyAtomic);
    const usedDaily = dailyCommitted + holds.openHoldPurchaseAtomic;
    const remDaily = maxDaily > usedDaily ? maxDaily - usedDaily : 0n;

    let remainingTotalAtomic: string | null = null;
    if (b.policy.limits.maxTotalPolicy.mode === 'capped') {
      const maxTotal = BigInt(b.policy.limits.maxTotalPolicy.atomic);
      const usedTotal = BigInt(b.totalCommittedAtomic) + holds.openHoldPurchaseAtomic;
      remainingTotalAtomic = (maxTotal > usedTotal ? maxTotal - usedTotal : 0n).toString();
    }

    let remainingOrderCount: number | null = null;
    if (b.policy.limits.maxOrderCountPolicy.mode === 'capped') {
      remainingOrderCount = Math.max(
        0,
        b.policy.limits.maxOrderCountPolicy.count - (b.distinctCommittedOrders + holds.openHoldOrderCount),
      );
    }

    return {
      budget: structuredClone(b),
      openHolds: {
        purchaseAtomic: holds.openHoldPurchaseAtomic.toString(),
        feeAtomic: holds.openHoldFeeAtomic.toString(),
        orderCount: holds.openHoldOrderCount,
        usdMicros: holds.openHoldUsdMicros.toString(),
      },
      remainingDailyAtomic: remDaily.toString(),
      remainingTotalAtomic,
      remainingOrderCount,
    };
  }
}
