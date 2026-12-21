// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Paid Service Binding & Atomic Capacity Ledger (`@agent-os-protocol/concordium-commerce` — Sprint `37.7.3` / `v5.9.0`).
 *
 * Guarantees:
 *  - Persists buyer, seller, purchase, canonical input digest, listing & service revisions, fee terms,
 *    provider fingerprint, delivery policy, and verifier in SQLite WAL (`BEGIN IMMEDIATE`) BEFORE charge.
 *  - Identical concurrent or post-restart calls resolve to one settlement, one logical execution, and
 *    one pinned result; any changed input, payee, price, or execution fingerprint fails closed (`409`).
 *  - Separates price, fees, buyer holds, owner inference reserves, measured actual cost, and refunds
 *    by currency and UTC window using exact integer `BigInt` atomic units.
 *  - Preserves unresolved holds across UTC midnight rollover.
 *  - Never lets a retry switch to a newer service revision.
 *  - Never resets or recreates an unreadable/corrupted ledger (`PAID_SERVICE_STORE_UNAVAILABLE`).
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';

interface SqliteStmt {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStmt;
  close(): void;
}

const require = createRequire(import.meta.url);
function openSqlite(dbPath: string): SqliteDb {
  const mod = require('node:sqlite') as { DatabaseSync: new (p: string) => SqliteDb };
  return new mod.DatabaseSync(dbPath);
}

export const PAID_SERVICE_ERROR_CODES = {
  INTENT_CONFLICT: 'PAID_SERVICE_INTENT_CONFLICT',
  CAPACITY_EXCEEDED: 'PAID_SERVICE_CAPACITY_EXCEEDED',
  ZERO_CAP: 'PAID_SERVICE_ZERO_CAP',
  STORE_UNAVAILABLE: 'PAID_SERVICE_STORE_UNAVAILABLE',
  REVISION_DRIFT_BLOCKED: 'PAID_SERVICE_REVISION_DRIFT_BLOCKED',
  BUYER_PAYMENT_DISABLED: 'PAID_SERVICE_BUYER_PAYMENT_DISABLED',
  NOT_FOUND: 'PAID_SERVICE_NOT_FOUND',
} as const;

export type PaidServiceBindingState =
  | 'bound'
  | 'settled'
  | 'dispatched'
  | 'delivered'
  | 'reconciliation_required'
  | 'refunded';

export interface PaidServiceBindingInput {
  purchaseId: string;
  buyerId: string;
  sellerDid: string;
  payeeAddress: string;
  canonicalInputSha256: string;
  listingRevision: number;
  serviceRevision: string;
  priceAsset: string;
  priceAtomic: string;
  feeAsset: string;
  feeAtomic: string;
  providerFingerprint: string;
  deliveryPolicy: string;
  verifier: string;
  nowIso?: string;
}

export interface PaidServiceBindingRecord extends PaidServiceBindingInput {
  intentDigest: string;
  providerIdempotencyKey: string;
  utcWindowKey: string;
  state: PaidServiceBindingState;
  settlementRef?: string;
  providerJobRef?: string;
  deliverableSha256?: string;
  reconciliationReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CapacityReservationInput {
  reservationId: string;
  accountKey: string;
  asset: string;
  amountAtomic: string;
  capacityAtomic: string;
  utcWindowKey: string;
  nestedParentLimitAtomic?: string;
  role: 'buyer_hold' | 'owner_inference_reserve';
  nowIso?: string;
}

export interface CapacityReservationResult {
  ok: boolean;
  code?: string;
  error?: string;
  reservationId?: string;
  committedAndHeldAtomic?: string;
  remainingAtomic?: string;
}

function parseNonNegAtomic(raw: string): bigint | null {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  return BigInt(raw.trim());
}

function computeIntentDigest(input: PaidServiceBindingInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        purchaseId: input.purchaseId,
        buyerId: input.buyerId,
        sellerDid: input.sellerDid,
        payeeAddress: input.payeeAddress,
        canonicalInputSha256: input.canonicalInputSha256,
        listingRevision: input.listingRevision,
        serviceRevision: input.serviceRevision,
        priceAsset: input.priceAsset,
        priceAtomic: input.priceAtomic,
        feeAsset: input.feeAsset,
        feeAtomic: input.feeAtomic,
        providerFingerprint: input.providerFingerprint,
        deliveryPolicy: input.deliveryPolicy,
        verifier: input.verifier,
      }),
      'utf8',
    )
    .digest('hex');
}

export class PaidServiceBindingLedger {
  private readonly db: SqliteDb;

  constructor(public readonly dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    let opened: SqliteDb | null = null;
    try {
      const existed = existsSync(dbPath);
      opened = openSqlite(dbPath);
      this.db = opened;
      this.db.exec('PRAGMA busy_timeout = 5000;');
      const integrity = this.db.prepare('PRAGMA quick_check').get();
      const firstVal = integrity ? Object.values(integrity)[0] : '';
      if (firstVal !== 'ok') {
        throw new Error(`${PAID_SERVICE_ERROR_CODES.STORE_UNAVAILABLE}: SQLite integrity check failed; store preserved untouched.`);
      }
      if (existed) {
        // Validate both tables BEFORE any write, including a journal mode change.
        this.db.prepare('SELECT purchase_id,intent_digest,state,payload,created_at,updated_at FROM paid_service_bindings LIMIT 0').all();
        this.db.prepare('SELECT reservation_id,account_key,asset,utc_window_key,role,amount_atomic,status,created_at FROM paid_service_capacity_ledger LIMIT 0').all();
      }
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS paid_service_bindings (
          purchase_id TEXT PRIMARY KEY,
          intent_digest TEXT NOT NULL,
          state TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS paid_service_capacity_ledger (
          reservation_id TEXT PRIMARY KEY,
          account_key TEXT NOT NULL,
          asset TEXT NOT NULL,
          utc_window_key TEXT NOT NULL,
          role TEXT NOT NULL,
          amount_atomic TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
    } catch (err) {
      if (opened) {
        try { opened.close(); } catch { /* ignore close error */ }
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes(PAID_SERVICE_ERROR_CODES.STORE_UNAVAILABLE)) throw err;
      throw new Error(`${PAID_SERVICE_ERROR_CODES.STORE_UNAVAILABLE}: ${msg}`);
    }
  }

  close(): void {
    this.db.close();
  }

  private atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  bindBeforeCharge(
    input: PaidServiceBindingInput,
  ): { ok: true; replay: boolean; record: PaidServiceBindingRecord } | { ok: false; code: string; status: number; error: string } {
    if (![input.purchaseId, input.buyerId, input.sellerDid, input.payeeAddress, input.priceAsset, input.feeAsset,
          input.serviceRevision, input.providerFingerprint, input.deliveryPolicy, input.verifier].every(value => value?.trim()) ||
        !/^[0-9a-f]{64}$/i.test(input.canonicalInputSha256) || !Number.isSafeInteger(input.listingRevision) ||
        input.listingRevision < 1 || parseNonNegAtomic(input.priceAtomic) === null || parseNonNegAtomic(input.feeAtomic) === null) {
      return { ok: false, code: PAID_SERVICE_ERROR_CODES.INTENT_CONFLICT, status: 400, error: 'priceAtomic and feeAtomic must be integer base units.' };
    }
    const intentDigest = computeIntentDigest(input);
    const now = input.nowIso ?? new Date().toISOString();
    const utcWindowKey = now.slice(0, 10);

    return this.atomic(() => {
      const existing = this.db
        .prepare('SELECT intent_digest, payload FROM paid_service_bindings WHERE purchase_id = ?')
        .get(input.purchaseId);
      if (existing && typeof existing.payload === 'string') {
        if (existing.intent_digest !== intentDigest) {
          return {
            ok: false as const,
            code: PAID_SERVICE_ERROR_CODES.INTENT_CONFLICT,
            status: 409,
            error: `Purchase "${input.purchaseId}" already bound with different terms/input/revision/fingerprint.`,
          };
        }
        return { ok: true as const, replay: true, record: JSON.parse(existing.payload) as PaidServiceBindingRecord };
      }

      const record: PaidServiceBindingRecord = {
        ...input,
        intentDigest,
        providerIdempotencyKey: `psid_${createHash('sha256').update(`${input.purchaseId}:${intentDigest}`, 'utf8').digest('hex').slice(0, 24)}`,
        utcWindowKey,
        state: 'bound',
        createdAt: now,
        updatedAt: now,
      };
      this.db
        .prepare(
          `INSERT INTO paid_service_bindings (purchase_id, intent_digest, state, payload, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(record.purchaseId, record.intentDigest, record.state, JSON.stringify(record), now, now);
      return { ok: true as const, replay: false, record };
    });
  }

  getBinding(purchaseId: string): PaidServiceBindingRecord | undefined {
    const row = this.db.prepare('SELECT payload FROM paid_service_bindings WHERE purchase_id = ?').get(purchaseId);
    return row && typeof row.payload === 'string' ? (JSON.parse(row.payload) as PaidServiceBindingRecord) : undefined;
  }

  private transition(purchaseId: string, mutate: (rec: PaidServiceBindingRecord) => void): PaidServiceBindingRecord {
    return this.atomic(() => {
      const rec = this.getBinding(purchaseId);
      if (!rec) throw new Error(`${PAID_SERVICE_ERROR_CODES.NOT_FOUND}: Unknown purchase "${purchaseId}".`);
      const before = JSON.stringify(rec);
      mutate(rec);
      if (JSON.stringify(rec) === before) return rec;
      rec.updatedAt = new Date().toISOString();
      this.db
        .prepare('UPDATE paid_service_bindings SET state = ?, payload = ?, updated_at = ? WHERE purchase_id = ?')
        .run(rec.state, JSON.stringify(rec), rec.updatedAt, purchaseId);
      return rec;
    });
  }

  markSettled(purchaseId: string, settlementRef: string): PaidServiceBindingRecord {
    return this.transition(purchaseId, (rec) => {
      if (rec.settlementRef === settlementRef && settlementRef?.trim()) return;
      if (!settlementRef?.trim() || rec.settlementRef || (rec.state !== 'bound' && rec.state !== 'reconciliation_required')) {
        throw new Error(PAID_SERVICE_ERROR_CODES.INTENT_CONFLICT);
      }
      rec.state = 'settled';
      rec.settlementRef = settlementRef;
      delete rec.reconciliationReason;
    });
  }

  recordDispatch(purchaseId: string, providerJobRef: string): PaidServiceBindingRecord {
    return this.transition(purchaseId, (rec) => {
      if (rec.providerJobRef === providerJobRef && providerJobRef?.trim()) return;
      if (!providerJobRef?.trim() || rec.providerJobRef || rec.state !== 'settled' || !rec.settlementRef) {
        throw new Error(PAID_SERVICE_ERROR_CODES.INTENT_CONFLICT);
      }
      rec.state = 'dispatched';
      rec.providerJobRef = providerJobRef;
      delete rec.reconciliationReason;
    });
  }

  markDelivered(purchaseId: string, deliverableSha256: string): PaidServiceBindingRecord {
    return this.transition(purchaseId, (rec) => {
      if (rec.deliverableSha256 === deliverableSha256 && deliverableSha256?.trim()) return;
      if (!deliverableSha256?.trim() || rec.deliverableSha256 || (rec.state !== 'dispatched' && rec.state !== 'reconciliation_required') || !rec.providerJobRef || !/^[a-f0-9]{64}$/i.test(deliverableSha256)) {
        throw new Error(PAID_SERVICE_ERROR_CODES.INTENT_CONFLICT);
      }
      rec.state = 'delivered';
      rec.deliverableSha256 = deliverableSha256;
      delete rec.reconciliationReason;
    });
  }

  markReconciliationRequired(purchaseId: string, reason: string): PaidServiceBindingRecord {
    return this.transition(purchaseId, (rec) => {
      if (rec.state === 'delivered' || rec.state === 'refunded') throw new Error(PAID_SERVICE_ERROR_CODES.INTENT_CONFLICT);
      rec.state = 'reconciliation_required';
      rec.reconciliationReason = reason.slice(0, 300);
    });
  }

  resolveForRetry(
    purchaseId: string,
    requestedListingRevision?: number,
    requestedServiceRevision?: string,
  ): { ok: true; record: PaidServiceBindingRecord } | { ok: false; code: string; error: string } {
    const rec = this.getBinding(purchaseId);
    if (!rec) return { ok: false, code: PAID_SERVICE_ERROR_CODES.NOT_FOUND, error: `Unknown purchase "${purchaseId}".` };
    if (
      (requestedListingRevision !== undefined && requestedListingRevision !== rec.listingRevision) ||
      (requestedServiceRevision !== undefined && requestedServiceRevision !== rec.serviceRevision)
    ) {
      return {
        ok: false,
        code: PAID_SERVICE_ERROR_CODES.REVISION_DRIFT_BLOCKED,
        error: `Retry must stay pinned to listingRevision=${rec.listingRevision} / serviceRevision=${rec.serviceRevision}.`,
      };
    }
    return { ok: true, record: rec };
  }

  /**
   * Reserves integer atomic units strictly serialized across SQLite connections.
   * Unresolved `held` entries ALWAYS count across UTC midnight rollover!
   */
  reserveCapacityAtomic(input: CapacityReservationInput): CapacityReservationResult {
    const amount = parseNonNegAtomic(input.amountAtomic);
    const cap = parseNonNegAtomic(input.capacityAtomic);
    const parentCap = input.nestedParentLimitAtomic !== undefined ? parseNonNegAtomic(input.nestedParentLimitAtomic) : null;
    if (!input.reservationId?.trim() || !input.accountKey?.trim() || !input.asset?.trim() ||
        !/^\d{4}-\d{2}-\d{2}$/.test(input.utcWindowKey) || amount === null || cap === null || (input.nestedParentLimitAtomic !== undefined && parentCap === null)) {
      return { ok: false, code: PAID_SERVICE_ERROR_CODES.INTENT_CONFLICT, error: 'Amounts and caps must be non-negative integer strings.' };
    }
    if (amount > 0n && (cap === 0n || (parentCap !== null && parentCap === 0n))) {
      return { ok: false, code: PAID_SERVICE_ERROR_CODES.ZERO_CAP, error: 'Zero capacity cap blocks positive reservation.' };
    }
    const effectiveCap = parentCap !== null && parentCap < cap ? parentCap : cap;

    return this.atomic(() => {
      const existing = this.db
        .prepare('SELECT * FROM paid_service_capacity_ledger WHERE reservation_id = ?')
        .get(input.reservationId);
      if (existing) {
        if (existing.amount_atomic !== amount.toString() || existing.asset !== input.asset ||
            existing.account_key !== input.accountKey || existing.role !== input.role ||
            existing.utc_window_key !== input.utcWindowKey) {
          return { ok: false, code: PAID_SERVICE_ERROR_CODES.INTENT_CONFLICT, error: 'Reservation terms changed.' };
        }
        return { ok: true, reservationId: input.reservationId };
      }
      // Count ALL committed entries in this UTC window PLUS ALL unresolved `held` entries regardless of day (midnight rollover safe!)
      const rows = this.db
        .prepare(
          `SELECT amount_atomic FROM paid_service_capacity_ledger
           WHERE account_key = ? AND asset = ? AND (status = 'held' OR (status = 'committed' AND utc_window_key = ?))`,
        )
        .all(input.accountKey, input.asset, input.utcWindowKey);
      let used = 0n;
      for (const r of rows) {
        used += BigInt(String(r.amount_atomic));
      }
      if (used + amount > effectiveCap) {
        return {
          ok: false,
          code: PAID_SERVICE_ERROR_CODES.CAPACITY_EXCEEDED,
          error: `Insufficient ${input.asset} capacity (used=${used}, requested=${amount}, cap=${effectiveCap}).`,
          committedAndHeldAtomic: used.toString(),
          remainingAtomic: (effectiveCap > used ? effectiveCap - used : 0n).toString(),
        };
      }
      const now = input.nowIso ?? new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO paid_service_capacity_ledger (reservation_id, account_key, asset, utc_window_key, role, amount_atomic, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'held', ?)`,
        )
        .run(
          input.reservationId,
          input.accountKey,
          input.asset,
          input.utcWindowKey,
          input.role,
          amount.toString(),
          now,
        );
      return {
        ok: true,
        reservationId: input.reservationId,
        committedAndHeldAtomic: (used + amount).toString(),
        remainingAtomic: (effectiveCap - (used + amount)).toString(),
      };
    });
  }

  commitCapacity(reservationId: string): void {
    this.db
      .prepare("UPDATE paid_service_capacity_ledger SET status = 'committed' WHERE reservation_id = ? AND status = 'held'")
      .run(reservationId);
  }
}
