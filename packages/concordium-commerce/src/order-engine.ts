// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Single Authoritative Order & Budget Reservation Engine (`@agent-os-protocol/concordium-commerce`, Phase 36 / v5.0.0).
 *
 * Guarantees:
 *  1. Transactional SQLite WAL (`BEGIN IMMEDIATE`) persistence across instances and OS processes:
 *     two separate instances or processes opening the same ledger cannot produce conflicting
 *     reservations, overwrite records, or miss a freeze.
 *  2. Payer-wide available balance accounting across all budgets sharing `(network, payerAddress)`,
 *     deducting BOTH prior purchase holds AND prior same-asset fee holds.
 *  3. Budget usage (settled spend, order count, open holds) survives policy edits, connector rotations,
 *     restarts, and UTC midnight rollovers. Policy edits invalidate superseded pending approvals AND
 *     un-submitted reserved orders.
 *  4. Mandatory owner cryptographic verification in production (`requireCryptographicVerification`),
 *     plus signing-boundary re-checks in `markSubmitted()` against current policy version, freeze,
 *     quote expiry, policy expiry, and finalized payer binding.
 *  5. Strict lifecycle separation: `quoted` -> `approval_pending` -> `authorized` -> `reserved` ->
 *     `submitted` -> `settled` -> `delivered`, plus `recovery_pending`, `paid_delivery_pending`,
 *     `failed_before_submit`, and `failed_onchain` (reconciling burned gas).
 *  6. Out-of-band owner approval only: requires explicit `'approve' | 'reject'` + fresh owner evidence
 *     bound to a single-use challenge; voice/chat/model origins are rejected fail-closed.
 *  7. Private delivery by default: issues expiring opaque retrieval tokens; never leaks prompts publicly.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import {
  SPEND_CONTROL_ERROR_CODES,
  evaluateSpendControlDecision,
  validateSpendControlPolicy,
  type PinnedUsdRate,
  type SignedSpendControlPolicy,
  type SpendOrderQuoteForDecision,
} from './spend-control-policy.js';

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

function openOrderEngineDb(dbPath: string): DatabaseSyncLike {
  const mod = requireSqlite('node:sqlite') as { DatabaseSync: new (path: string) => DatabaseSyncLike };
  return new mod.DatabaseSync(dbPath);
}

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
  | 'failed_before_submit'
  | 'failed_onchain';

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

interface LegacyJsonPersistedState {
  schema: 'agent-os-order-engine-state/v1';
  budgets: Record<string, AuthoritativeBudgetState>;
  orders: Record<string, AuthoritativeOrderRecord>;
  idempotencyIndex: Record<string, string>;
}

export interface AuthoritativeOrderEngineOptions {
  /** Path to SQLite WAL ledger (`.sqlite`/`.db`, or legacy `.json` path which maps to `<path>.sqlite`). Omit for `:memory:`. */
  persistPath?: string;
  nowMs?: () => number;
  approvalTtlMs?: number;
  /**
   * When true (default in `NODE_ENV === 'production'`), live policy registration and out-of-band
   * approvals FAIL CLOSED unless cryptographic owner verifiers are supplied and return true.
   */
  requireCryptographicVerification?: boolean;
  verifyOwnerPolicySignature?: (policy: SignedSpendControlPolicy) => boolean | Promise<boolean>;
  verifyOwnerApprovalEvidence?: (
    challenge: OrderApprovalChallenge,
    evidence: OrderOwnerApprovalEvidence,
    policy: SignedSpendControlPolicy,
    decision: 'approve' | 'reject',
  ) => boolean | Promise<boolean>;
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

export function resolveOrderEngineSqlitePath(persistPath?: string): string {
  if (!persistPath) return ':memory:';
  return persistPath.endsWith('.json') ? `${persistPath}.sqlite` : persistPath;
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
  private readonly db: DatabaseSyncLike;
  private readonly dbPath: string;
  private readonly nowFn: () => number;
  private readonly approvalTtlMs: number;
  private readonly requireCryptoVerify: boolean;
  private readonly verifyPolicySig?: (policy: SignedSpendControlPolicy) => boolean | Promise<boolean>;
  private readonly verifyApprovalEv?: (
    challenge: OrderApprovalChallenge,
    evidence: OrderOwnerApprovalEvidence,
    policy: SignedSpendControlPolicy,
    decision: 'approve' | 'reject',
  ) => boolean | Promise<boolean>;
  private mutexTail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(options: AuthoritativeOrderEngineOptions = {}) {
    this.dbPath = resolveOrderEngineSqlitePath(options.persistPath);
    this.nowFn = options.nowMs ?? (() => Date.now());
    this.approvalTtlMs = options.approvalTtlMs ?? 5 * 60_000;
    this.requireCryptoVerify = options.requireCryptographicVerification ?? process.env.NODE_ENV === 'production';
    this.verifyPolicySig = options.verifyOwnerPolicySignature;
    this.verifyApprovalEv = options.verifyOwnerApprovalEvidence;

    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }
    this.db = openOrderEngineDb(this.dbPath);
    this.initSchema();
    if (options.persistPath && options.persistPath.endsWith('.json') && existsSync(options.persistPath)) {
      this.migrateLegacyJsonIfEmpty(options.persistPath);
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 10000;
      CREATE TABLE IF NOT EXISTS budgets (
        budget_id TEXT PRIMARY KEY,
        owner_did TEXT NOT NULL,
        network TEXT NOT NULL,
        payer_address TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_budgets_owner ON budgets(owner_did);
      CREATE INDEX IF NOT EXISTS idx_budgets_payer ON budgets(network, payer_address);

      CREATE TABLE IF NOT EXISTS orders (
        order_id TEXT PRIMARY KEY,
        budget_id TEXT NOT NULL,
        owner_did TEXT NOT NULL,
        network TEXT NOT NULL,
        payer_address TEXT NOT NULL,
        status TEXT NOT NULL,
        reservation_active INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_orders_budget ON orders(budget_id);
      CREATE INDEX IF NOT EXISTS idx_orders_payer_active ON orders(network, payer_address, reservation_active);

      CREATE TABLE IF NOT EXISTS idempotency_index (
        idem_key TEXT PRIMARY KEY,
        order_id TEXT NOT NULL
      );
    `);
  }

  private migrateLegacyJsonIfEmpty(legacyJsonPath: string): void {
    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM budgets').get();
    if (Number(countRow?.cnt ?? 0) > 0) return;
    try {
      const raw = readFileSync(legacyJsonPath, 'utf8');
      const parsed = JSON.parse(raw) as LegacyJsonPersistedState;
      if (parsed?.schema !== 'agent-os-order-engine-state/v1') return;
      this.runImmediateTxSync(() => {
        for (const b of Object.values(parsed.budgets || {})) this.saveBudgetRow(b);
        for (const o of Object.values(parsed.orders || {})) this.saveOrderRow(o);
        for (const [k, oid] of Object.entries(parsed.idempotencyIndex || {})) {
          this.db.prepare('INSERT OR REPLACE INTO idempotency_index(idem_key, order_id) VALUES (?, ?)').run(k, oid);
        }
      });
    } catch {
      // Never silently zero corrupt legacy JSON; fail closed on missing lookups
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // ignore double close
    }
  }

  /** Serializes in-process async calls and wraps every SQLite write in BEGIN IMMEDIATE for multi-process ACID isolation. */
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

  private runImmediateTxSync<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // already rolled back
      }
      throw err;
    }
  }

  private async withImmediateTx<T>(fn: () => T): Promise<T> {
    return this.withLock(() => this.runImmediateTxSync(fn));
  }

  private loadBudgetRow(budgetId: string): AuthoritativeBudgetState | null {
    const row = this.db.prepare('SELECT payload_json FROM budgets WHERE budget_id = ?').get(budgetId);
    if (!row || typeof row.payload_json !== 'string') return null;
    return JSON.parse(row.payload_json) as AuthoritativeBudgetState;
  }

  private saveBudgetRow(b: AuthoritativeBudgetState): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO budgets(budget_id, owner_did, network, payer_address, updated_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        b.budgetId,
        b.policy.ownerDid,
        b.policy.network,
        b.policy.payerAddress,
        b.updatedAt,
        JSON.stringify(b),
      );
  }

  private loadOrderRow(orderId: string): AuthoritativeOrderRecord | null {
    const row = this.db.prepare('SELECT payload_json FROM orders WHERE order_id = ?').get(orderId);
    if (!row || typeof row.payload_json !== 'string') return null;
    return JSON.parse(row.payload_json) as AuthoritativeOrderRecord;
  }

  private saveOrderRow(o: AuthoritativeOrderRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO orders(order_id, budget_id, owner_did, network, payer_address, status, reservation_active, created_at, updated_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        o.orderId,
        o.budgetId,
        o.ownerDid,
        o.quote.network,
        o.payerAddress,
        o.status,
        o.reservationActive ? 1 : 0,
        o.createdAt,
        o.updatedAt,
        JSON.stringify(o),
      );
  }

  private loadIdempotencyOrderId(idemKey: string): string | null {
    const row = this.db.prepare('SELECT order_id FROM idempotency_index WHERE idem_key = ?').get(idemKey);
    return row && typeof row.order_id === 'string' ? row.order_id : null;
  }

  private saveIdempotencyOrderId(idemKey: string, orderId: string): void {
    this.db.prepare('INSERT OR REPLACE INTO idempotency_index(idem_key, order_id) VALUES (?, ?)').run(idemKey, orderId);
  }

  private rollDailyWindowIfNeeded(budget: AuthoritativeBudgetState, nowMs: number): void {
    const today = utcDayKey(nowMs);
    if (budget.dailyWindowKey !== today) {
      budget.dailyWindowKey = today;
      budget.dailyCommittedAtomic = '0';
      budget.dailyCommittedUsdMicros = '0';
      // Open holds remain active and carry across UTC midnight!
    }
  }

  private computeBudgetOpenHolds(budgetId: string): {
    openHoldPurchaseAtomic: bigint;
    openHoldFeeAtomic: bigint;
    openHoldOrderCount: number;
    openHoldUsdMicros: bigint;
  } {
    const rows = this.db
      .prepare('SELECT payload_json FROM orders WHERE budget_id = ? AND reservation_active = 1')
      .all(budgetId);
    let openHoldPurchaseAtomic = 0n;
    let openHoldFeeAtomic = 0n;
    let openHoldOrderCount = 0;
    let openHoldUsdMicros = 0n;
    for (const row of rows) {
      if (typeof row.payload_json !== 'string') continue;
      const order = JSON.parse(row.payload_json) as AuthoritativeOrderRecord;
      openHoldPurchaseAtomic += BigInt(order.reservedPurchaseAtomic || '0');
      openHoldFeeAtomic += BigInt(order.reservedFeeAtomic || '0');
      openHoldOrderCount += 1;
      if (order.reservedUsdMicros) openHoldUsdMicros += BigInt(order.reservedUsdMicros);
    }
    return { openHoldPurchaseAtomic, openHoldFeeAtomic, openHoldOrderCount, openHoldUsdMicros };
  }

  /**
   * Computes payer-wide open holds across ALL budgets sharing `(network, payerAddress)`,
   * grouped cleanly by assetId and feeAssetId so multiple agents sharing one dedicated payer
   * can never overspend its available funds — and same-asset fees are ALWAYS deducted!
   */
  private computePayerWideOpenHolds(
    network: string,
    payerAddress: string,
    assetId: string,
    feeAssetId: string,
  ): { sameAssetHeldTotal: bigint; distinctFeeAssetHeldTotal: bigint } {
    const rows = this.db
      .prepare('SELECT payload_json FROM orders WHERE network = ? AND payer_address = ? AND reservation_active = 1')
      .all(network, payerAddress);
    let sameAssetHeldTotal = 0n;
    let distinctFeeAssetHeldTotal = 0n;
    for (const row of rows) {
      if (typeof row.payload_json !== 'string') continue;
      const order = JSON.parse(row.payload_json) as AuthoritativeOrderRecord;
      if (order.quote.assetId === assetId) {
        sameAssetHeldTotal += BigInt(order.reservedPurchaseAtomic || '0');
      }
      if (order.quote.feeAssetId === assetId) {
        sameAssetHeldTotal += BigInt(order.reservedFeeAtomic || '0');
      } else if (order.quote.feeAssetId === feeAssetId) {
        distinctFeeAssetHeldTotal += BigInt(order.reservedFeeAtomic || '0');
      }
    }
    return { sameAssetHeldTotal, distinctFeeAssetHeldTotal };
  }

  /**
   * Registers or updates an owner-signed Spend Control policy for a `budgetId`.
   * Preserves all accrued spend, order counts, and open holds on already-submitted orders,
   * while invalidating superseded `approval_pending` tickets AND un-submitted `reserved`/`authorized` orders.
   */
  async registerOrUpdatePolicy(policy: SignedSpendControlPolicy): Promise<AuthoritativeBudgetState> {
    const preNow = this.nowFn();
    const preVal = validateSpendControlPolicy(policy, { requireSignature: true, nowMs: preNow });
    if (!preVal.valid) {
      throw new Error(`${preVal.errors[0]?.code}: ${preVal.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
    }
    if (this.verifyPolicySig) {
      const ok = await this.verifyPolicySig(policy);
      if (!ok) {
        throw new Error(`${SPEND_CONTROL_ERROR_CODES.POLICY_UNSIGNED}: Owner cryptographic signature verification failed.`);
      }
    } else if (this.requireCryptoVerify) {
      throw new Error(
        `${SPEND_CONTROL_ERROR_CODES.POLICY_UNSIGNED}: Production Spend Control requires a configured owner cryptographic signature verifier.`,
      );
    }

    return this.withImmediateTx(() => {
      const now = this.nowFn();
      const validation = validateSpendControlPolicy(policy, { requireSignature: true, nowMs: now });
      if (!validation.valid) {
        throw new Error(`${validation.errors[0]?.code}: ${validation.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
      }

      const existing = this.loadBudgetRow(policy.budgetId);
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
        this.saveBudgetRow(existing);

        // Invalidate pending approvals AND un-submitted reserved/authorized orders bound to superseded policy versions!
        const openRows = this.db
          .prepare("SELECT payload_json FROM orders WHERE budget_id = ? AND status IN ('approval_pending', 'reserved', 'authorized')")
          .all(policy.budgetId);
        for (const row of openRows) {
          if (typeof row.payload_json !== 'string') continue;
          const order = JSON.parse(row.payload_json) as AuthoritativeOrderRecord;
          if (order.policyVersion < policy.version) {
            order.status = 'expired';
            order.reservationActive = false;
            order.decisionReason = `Invalidated because Spend Control policy updated to version ${policy.version}.`;
            if (order.approvalChallenge) order.approvalChallenge.consumed = true;
            order.updatedAt = nowIso;
            this.saveOrderRow(order);
          }
        }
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
      this.saveBudgetRow(created);
      return structuredClone(created);
    });
  }

  async freezeBudget(budgetId: string, reason = 'Frozen by owner'): Promise<AuthoritativeBudgetState> {
    return this.withImmediateTx(() => {
      const b = this.loadBudgetRow(budgetId);
      if (!b) throw new Error(`${ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED}: Unknown budgetId "${budgetId}".`);
      b.frozen = true;
      b.frozenReason = reason;
      b.updatedAt = new Date(this.nowFn()).toISOString();
      this.saveBudgetRow(b);
      return structuredClone(b);
    });
  }

  async unfreezeBudget(budgetId: string): Promise<AuthoritativeBudgetState> {
    return this.withImmediateTx(() => {
      const b = this.loadBudgetRow(budgetId);
      if (!b) throw new Error(`${ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED}: Unknown budgetId "${budgetId}".`);
      if (b.revoked) throw new Error(`${SPEND_CONTROL_ERROR_CODES.POLICY_REVOKED}: Revoked budget cannot be unfrozen.`);
      b.frozen = false;
      b.frozenReason = undefined;
      b.updatedAt = new Date(this.nowFn()).toISOString();
      this.saveBudgetRow(b);
      return structuredClone(b);
    });
  }

  async revokeBudget(budgetId: string): Promise<AuthoritativeBudgetState> {
    return this.withImmediateTx(() => {
      const b = this.loadBudgetRow(budgetId);
      if (!b) throw new Error(`${ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED}: Unknown budgetId "${budgetId}".`);
      b.revoked = true;
      b.frozen = true;
      b.updatedAt = new Date(this.nowFn()).toISOString();
      this.saveBudgetRow(b);
      return structuredClone(b);
    });
  }

  /**
   * Atomically evaluates Spend Control inside SQLite `BEGIN IMMEDIATE` and either reserves funds (`reserved`),
   * creates a 5-min out-of-band approval ticket (`approval_pending`), or denies (`denied`).
   * Concurrent calls from multiple clients, instances, or OS processes serialize cleanly on the same ledger.
   */
  async requestOrderReservation(input: RequestOrderReservationInput): Promise<RequestOrderReservationResult> {
    return this.withImmediateTx(() => {
      const now = this.nowFn();
      const nowIso = new Date(now).toISOString();
      const budget = this.loadBudgetRow(input.budgetId);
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

      const idemKey = `${input.budgetId}:${input.idempotencyKey}`;
      const existingOrderId = this.loadIdempotencyOrderId(idemKey);
      if (existingOrderId) {
        const existing = this.loadOrderRow(existingOrderId);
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
      this.saveBudgetRow(budget);
      const holds = this.computeBudgetOpenHolds(budget.budgetId);
      const payerHolds = this.computePayerWideOpenHolds(
        budget.policy.network,
        budget.policy.payerAddress,
        budget.policy.asset.assetId,
        budget.policy.feeAsset.assetId,
      );
      const orderId = `ord_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

      const fullQuote: SpendOrderQuoteForDecision = { ...input.quote, orderId };
      const sameFeeAsset = budget.policy.asset.assetId === budget.policy.feeAsset.assetId;
      // Deduct payer-wide open purchase holds AND same-asset fee holds!
      const effectiveAvailableAsset =
        input.payerAvailableAssetAtomic === null
          ? null
          : input.payerAvailableAssetAtomic > payerHolds.sameAssetHeldTotal
            ? input.payerAvailableAssetAtomic - payerHolds.sameAssetHeldTotal
            : 0n;
      const effectiveAvailableFee =
        input.payerAvailableFeeAtomic === null
          ? null
          : sameFeeAsset
            ? effectiveAvailableAsset
            : input.payerAvailableFeeAtomic > payerHolds.distinctFeeAssetHeldTotal
              ? input.payerAvailableFeeAtomic - payerHolds.distinctFeeAssetHeldTotal
              : 0n;

      const decision = evaluateSpendControlDecision({
        policy: budget.policy,
        policyFrozen: budget.frozen,
        policyRevoked: budget.revoked,
        liveBindingNonce: input.liveBindingNonce,
        livePayerAddress: input.livePayerAddress,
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
        this.saveOrderRow(deniedOrder);
        this.saveIdempotencyOrderId(idemKey, orderId);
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
        this.saveOrderRow(pendingOrder);
        this.saveIdempotencyOrderId(idemKey, orderId);
        return {
          ok: true,
          reusedExisting: false,
          code: SPEND_CONTROL_ERROR_CODES.APPROVAL_REQUIRED,
          reason: decision.reason,
          order: structuredClone(pendingOrder),
        };
      }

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
      this.saveOrderRow(reservedOrder);
      this.saveIdempotencyOrderId(idemKey, orderId);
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
   * Rejects voice/chat/model origins, missing/unverified owner evidence, implicit decisions,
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

    // Run async cryptographic verification BEFORE opening the SQLite write transaction!
    const snapshotOrder = this.loadOrderRow(input.orderId);
    if (!snapshotOrder) {
      return { ok: false, code: ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND, reason: `Order "${input.orderId}" not found.` };
    }
    if (snapshotOrder.status !== 'approval_pending' || !snapshotOrder.approvalChallenge) {
      return {
        ok: false,
        code: ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION,
        reason: `Order "${snapshotOrder.orderId}" is not awaiting approval (status: ${snapshotOrder.status}).`,
        order: structuredClone(snapshotOrder),
      };
    }
    const snapshotBudget = this.loadBudgetRow(snapshotOrder.budgetId);
    if (!snapshotBudget) {
      return { ok: false, code: ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED, reason: 'Budget not found.' };
    }
    if (!input.evidence.signature?.trim() || input.evidence.signerDid !== snapshotBudget.policy.ownerDid) {
      return {
        ok: false,
        code: ORDER_ENGINE_ERROR_CODES.OWNER_EVIDENCE_REQUIRED,
        reason: 'Fresh owner signature from the policy owner is required.',
      };
    }
    if ((input.evidence.scheme as string) === 'demo-preview-only') {
      return {
        ok: false,
        code: ORDER_ENGINE_ERROR_CODES.OWNER_EVIDENCE_REQUIRED,
        reason: 'Demo preview signatures cannot approve or reject live orders.',
      };
    }
    if (this.verifyApprovalEv) {
      const verified = await this.verifyApprovalEv(
        snapshotOrder.approvalChallenge,
        input.evidence,
        snapshotBudget.policy,
        input.decision,
      );
      if (!verified) {
        return {
          ok: false,
          code: ORDER_ENGINE_ERROR_CODES.OWNER_EVIDENCE_REQUIRED,
          reason: 'Owner approval cryptographic signature verification failed.',
        };
      }
    } else if (this.requireCryptoVerify) {
      return {
        ok: false,
        code: ORDER_ENGINE_ERROR_CODES.OWNER_EVIDENCE_REQUIRED,
        reason: 'Production Spend Control requires a configured owner approval signature verifier.',
      };
    }

    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(input.orderId);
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
      const budget = this.loadBudgetRow(order.budgetId);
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
        this.saveOrderRow(order);
        return {
          ok: false,
          code: ORDER_ENGINE_ERROR_CODES.APPROVAL_EXPIRED,
          reason: 'Approval ticket expired before owner decision.',
          order: structuredClone(order),
        };
      }

      if (input.decision === 'reject') {
        ch.consumed = true;
        order.status = 'denied';
        order.decisionReason = 'Rejected explicitly by owner.';
        order.ownerApprovalEvidence = structuredClone(input.evidence);
        order.updatedAt = nowIso;
        this.saveOrderRow(order);
        return { ok: true, reason: 'Order rejected by owner.', order: structuredClone(order) };
      }

      if (budget.policy.version !== ch.policyVersion || budget.policy.policyDigest !== ch.policyDigest) {
        ch.consumed = true;
        order.status = 'expired';
        order.decisionReason = 'Spend Control policy changed while approval was pending; fresh order required.';
        order.updatedAt = nowIso;
        this.saveOrderRow(order);
        return {
          ok: false,
          code: SPEND_CONTROL_ERROR_CODES.POLICY_SUPERSEDED,
          reason: order.decisionReason,
          order: structuredClone(order),
        };
      }

      this.rollDailyWindowIfNeeded(budget, now);
      this.saveBudgetRow(budget);
      const holds = this.computeBudgetOpenHolds(budget.budgetId);
      const payerHolds = this.computePayerWideOpenHolds(
        budget.policy.network,
        budget.policy.payerAddress,
        budget.policy.asset.assetId,
        budget.policy.feeAsset.assetId,
      );
      const sameFeeAsset = budget.policy.asset.assetId === budget.policy.feeAsset.assetId;
      const effectiveAvailableAsset =
        input.payerAvailableAssetAtomic === null
          ? null
          : input.payerAvailableAssetAtomic > payerHolds.sameAssetHeldTotal
            ? input.payerAvailableAssetAtomic - payerHolds.sameAssetHeldTotal
            : 0n;
      const effectiveAvailableFee =
        input.payerAvailableFeeAtomic === null
          ? null
          : sameFeeAsset
            ? effectiveAvailableAsset
            : input.payerAvailableFeeAtomic > payerHolds.distinctFeeAssetHeldTotal
              ? input.payerAvailableFeeAtomic - payerHolds.distinctFeeAssetHeldTotal
              : 0n;

      const recheck = evaluateSpendControlDecision({
        policy: budget.policy,
        policyFrozen: budget.frozen,
        policyRevoked: budget.revoked,
        liveBindingNonce: input.liveBindingNonce,
        livePayerAddress: input.livePayerAddress,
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
        this.saveOrderRow(order);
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
      this.saveOrderRow(order);
      return { ok: true, reason: order.decisionReason, order: structuredClone(order) };
    });
  }

  /**
   * Signing-boundary re-check & durable submission journaling BEFORE transmitting to the chain.
   * Reloads durable budget & order inside SQLite `BEGIN IMMEDIATE` and refuses submission if
   * frozen, revoked, policy superseded, quote expired, policy expired, or payer binding rotated!
   */
  async markSubmitted(
    orderId: string,
    attempt: { attemptId: string; txHash?: string; nonce?: string },
    liveChecks?: { liveBindingNonce?: string; livePayerAddress?: string },
  ): Promise<AuthoritativeOrderRecord> {
    return this.withImmediateTx(() => {
      const now = this.nowFn();
      const nowIso = new Date(now).toISOString();
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status !== 'reserved' && order.status !== 'authorized') {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot submit order in status "${order.status}".`);
      }
      const budget = this.loadBudgetRow(order.budgetId);
      if (!budget || budget.frozen || budget.revoked) {
        throw new Error(`${SPEND_CONTROL_ERROR_CODES.POLICY_FROZEN}: Budget frozen or revoked before submission.`);
      }
      if (order.policyVersion !== budget.policy.version || order.policyDigest !== budget.policy.policyDigest) {
        order.status = 'expired';
        order.reservationActive = false;
        order.decisionReason = `Order bound to policy v${order.policyVersion} superseded by v${budget.policy.version}.`;
        order.updatedAt = nowIso;
        this.saveOrderRow(order);
        throw new Error(`${SPEND_CONTROL_ERROR_CODES.POLICY_SUPERSEDED}: ${order.decisionReason}`);
      }
      if (Date.parse(budget.policy.expiresAt) <= now) {
        order.status = 'expired';
        order.reservationActive = false;
        order.decisionReason = 'Spend Control policy expired before submission.';
        order.updatedAt = nowIso;
        this.saveOrderRow(order);
        throw new Error(`${SPEND_CONTROL_ERROR_CODES.POLICY_EXPIRED}: ${order.decisionReason}`);
      }
      if (Date.parse(order.quote.quoteExpiresAt) <= now) {
        order.status = 'expired';
        order.reservationActive = false;
        order.decisionReason = 'Merchant quote expired before submission.';
        order.updatedAt = nowIso;
        this.saveOrderRow(order);
        throw new Error(`${SPEND_CONTROL_ERROR_CODES.POLICY_EXPIRED}: ${order.decisionReason}`);
      }
      if (liveChecks?.liveBindingNonce !== undefined && liveChecks.liveBindingNonce !== budget.policy.bindingNonce) {
        throw new Error(`${SPEND_CONTROL_ERROR_CODES.PAYER_BINDING_MISMATCH}: Finalized on-chain binding nonce rotated before submission.`);
      }
      if (liveChecks?.livePayerAddress !== undefined && liveChecks.livePayerAddress !== budget.policy.payerAddress) {
        throw new Error(`${SPEND_CONTROL_ERROR_CODES.PAYER_BINDING_MISMATCH}: Connected payer address changed before submission.`);
      }

      order.status = 'submitted';
      order.submissionAttempt = { ...attempt, submittedAt: nowIso };
      order.updatedAt = nowIso;
      this.saveOrderRow(order);
      return structuredClone(order);
    });
  }

  /**
   * Journals the returned chain transaction hash/nonce immediately on an active `submitted` or
   * `recovery_pending` order so recovery always reconciles against the exact txHash.
   */
  async recordSubmittedTxHash(
    orderId: string,
    patch: { txHash: string; nonce?: string },
  ): Promise<AuthoritativeOrderRecord> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status !== 'submitted' && order.status !== 'recovery_pending') {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot journal txHash in status "${order.status}".`);
      }
      const nowIso = new Date(this.nowFn()).toISOString();
      order.submissionAttempt = {
        attemptId: order.submissionAttempt?.attemptId ?? `att_${order.orderId}`,
        submittedAt: order.submissionAttempt?.submittedAt ?? nowIso,
        ...order.submissionAttempt,
        txHash: patch.txHash,
        ...(patch.nonce ? { nonce: patch.nonce } : {}),
      };
      order.updatedAt = nowIso;
      this.saveOrderRow(order);
      return structuredClone(order);
    });
  }

  /**
   * Keeps the reservation locked when submission finality is unknown (dropped connection / timeout).
   * Preserves any structured `txHash` / `nonce` on `submissionAttempt` so recovery reconciles cleanly.
   */
  async markUncertainRecoveryPending(
    orderId: string,
    recoveryNote: string,
    attemptPatch?: { txHash?: string; nonce?: string },
  ): Promise<AuthoritativeOrderRecord> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status !== 'submitted' && order.status !== 'recovery_pending') {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Order "${orderId}" cannot enter recovery_pending from "${order.status}".`);
      }
      const nowIso = new Date(this.nowFn()).toISOString();
      order.status = 'recovery_pending';
      order.reservationActive = true;
      order.recoveryNote = recoveryNote;
      if (attemptPatch && (attemptPatch.txHash || attemptPatch.nonce)) {
        order.submissionAttempt = {
          attemptId: order.submissionAttempt?.attemptId ?? `att_${order.orderId}`,
          submittedAt: order.submissionAttempt?.submittedAt ?? nowIso,
          ...order.submissionAttempt,
          ...(attemptPatch.txHash ? { txHash: attemptPatch.txHash } : {}),
          ...(attemptPatch.nonce ? { nonce: attemptPatch.nonce } : {}),
        };
      }
      order.updatedAt = nowIso;
      this.saveOrderRow(order);
      return structuredClone(order);
    });
  }

  /** Releases a reservation cleanly ONLY if submission never occurred. */
  async markFailedBeforeSubmit(orderId: string, reason: string): Promise<AuthoritativeOrderRecord> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status !== 'reserved' && order.status !== 'authorized') {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot release hold after submission (status: ${order.status}).`);
      }
      order.status = 'failed_before_submit';
      order.reservationActive = false;
      order.decisionReason = reason;
      order.updatedAt = new Date(this.nowFn()).toISOString();
      this.saveOrderRow(order);
      return structuredClone(order);
    });
  }

  /**
   * Reconciles a definitively rejected on-chain transaction: releases the purchase hold while
   * recording any actual buyer gas fee consumed by the chain!
   */
  async markFailedOnChain(
    orderId: string,
    evidence: { txHash?: string; actualBuyerFeeAtomic: string; reason: string },
  ): Promise<AuthoritativeOrderRecord> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
      if (!order) throw new Error(`${ORDER_ENGINE_ERROR_CODES.ORDER_NOT_FOUND}: Order "${orderId}" not found.`);
      if (order.status !== 'submitted' && order.status !== 'recovery_pending') {
        throw new Error(`${ORDER_ENGINE_ERROR_CODES.INVALID_STATE_TRANSITION}: Cannot mark failed_onchain from "${order.status}".`);
      }
      const budget = this.loadBudgetRow(order.budgetId);
      if (!budget) throw new Error(`${ORDER_ENGINE_ERROR_CODES.BUDGET_NOT_REGISTERED}: Budget not found.`);
      const nowIso = new Date(this.nowFn()).toISOString();
      const feeBurned = BigInt(evidence.actualBuyerFeeAtomic || '0');
      budget.totalCommittedFeeAtomic = (BigInt(budget.totalCommittedFeeAtomic) + feeBurned).toString();
      budget.updatedAt = nowIso;
      this.saveBudgetRow(budget);

      order.status = 'failed_onchain';
      order.reservationActive = false;
      order.decisionReason = evidence.reason;
      order.updatedAt = nowIso;
      if (evidence.txHash && order.submissionAttempt) {
        order.submissionAttempt.txHash = evidence.txHash;
      }
      this.saveOrderRow(order);
      return structuredClone(order);
    });
  }

  /**
   * Commits verified settlement evidence (direct on-chain finality, x402 v2 settlement, or hosted payable).
   * Transitions to `paid_delivery_pending` so payment and delivery remain strictly separate!
   */
  async markSettled(orderId: string, evidence: OrderSettlementEvidence): Promise<AuthoritativeOrderRecord> {
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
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

      const budget = this.loadBudgetRow(order.budgetId);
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
      this.saveBudgetRow(budget);

      order.settlement = structuredClone(evidence);
      order.reservationActive = false;
      order.status = 'paid_delivery_pending';
      order.updatedAt = budget.updatedAt;
      this.saveOrderRow(order);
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
    return this.withImmediateTx(() => {
      const order = this.loadOrderRow(orderId);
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
      this.saveOrderRow(order);
      return { order: structuredClone(order), privateRetrievalToken: rawToken };
    });
  }

  /** Verifies an expiring private delivery retrieval token directly against durable SQLite state. */
  verifyPrivateDeliveryToken(orderId: string, rawToken: string): boolean {
    const order = this.loadOrderRow(orderId);
    if (!order?.delivery || !rawToken) return false;
    if (Date.parse(order.delivery.retrievalExpiresAt) <= this.nowFn()) return false;
    return sha256Hex(rawToken) === order.delivery.deliveryTokenHash;
  }

  /** Read-only owner-scoped order inspection directly from SQLite (never stale across processes). */
  getOrderStatus(orderId: string, ownerDid?: string): AuthoritativeOrderRecord | null {
    const order = this.loadOrderRow(orderId);
    if (!order) return null;
    if (ownerDid && order.ownerDid !== ownerDid) return null;
    return structuredClone(order);
  }

  listOrdersForBudget(budgetId: string, ownerDid?: string): AuthoritativeOrderRecord[] {
    const rows = ownerDid
      ? this.db
          .prepare('SELECT payload_json FROM orders WHERE budget_id = ? AND owner_did = ? ORDER BY created_at DESC')
          .all(budgetId, ownerDid)
      : this.db
          .prepare('SELECT payload_json FROM orders WHERE budget_id = ? ORDER BY created_at DESC')
          .all(budgetId);
    const out: AuthoritativeOrderRecord[] = [];
    for (const row of rows) {
      if (typeof row.payload_json !== 'string') continue;
      out.push(JSON.parse(row.payload_json) as AuthoritativeOrderRecord);
    }
    return out;
  }

  /** Read-only list of authoritative Spend Control budgets for an owner (newest updated first). */
  listBudgetsForOwner(ownerDid?: string): Array<NonNullable<ReturnType<AuthoritativeOrderEngine['getBudgetSummary']>>> {
    const rows = ownerDid
      ? this.db
          .prepare('SELECT budget_id FROM budgets WHERE owner_did = ? ORDER BY updated_at DESC')
          .all(ownerDid)
      : this.db.prepare('SELECT budget_id FROM budgets ORDER BY updated_at DESC').all();
    const out: Array<NonNullable<ReturnType<AuthoritativeOrderEngine['getBudgetSummary']>>> = [];
    for (const row of rows) {
      if (typeof row.budget_id !== 'string') continue;
      const summary = this.getBudgetSummary(row.budget_id, ownerDid);
      if (summary) out.push(summary);
    }
    return out;
  }

  /** Read-only budget summary including active holds and remaining limits (fresh from SQLite). */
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
    const b = this.loadBudgetRow(budgetId);
    if (!b) return null;
    if (ownerDid && b.policy.ownerDid !== ownerDid) return null;
    const now = this.nowFn();
    const today = utcDayKey(now);
    const dailyCommitted = b.dailyWindowKey === today ? BigInt(b.dailyCommittedAtomic) : 0n;
    const holds = this.computeBudgetOpenHolds(budgetId);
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
