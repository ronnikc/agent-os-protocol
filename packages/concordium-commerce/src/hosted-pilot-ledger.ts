// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Production Hosted Mainnet Balance Double-Entry Ledger & Resumable Deposit Scanner
 * (`@agent-os-protocol/concordium-commerce`, Phase 36 / v5.0.0).
 *
 * CRITICAL PRODUCTION SAFEGUARDS:
 *  - STRICTLY OFF BY DEFAULT (`AGENT_OS_HOSTED_ALLOWANCE_PILOT_ENABLED === '1'` required).
 *  - Requires explicit `AGENT_OS_ALLOWANCE_TREASURY_CCD` (ZERO fallback treasury address ever!).
 *  - Transactional ACID storage (`sqlite-wal` on Node 22+, OS `O_CREAT | O_EXCL` `locked-file` on Node 20).
 *  - Double-entry append-only journal: every transaction must balance (`sum(debits) === sum(credits)`).
 *  - Resumable finalized-transfer deposit scanner (`/v3/accTransactions/<treasury>`): ONLY finalized
 *    successful transfers to the exact configured treasury are credited, deduplicated strictly by
 *    `txHash`, with an explicit `unmatched_deposits` reconciliation queue for unrecognized senders.
 *  - Explicit fee-payer attribution (`buyer` vs `operator`) on every on-chain withdrawal & settlement:
 *    user-paid fees are disclosed before reservation and never charged twice; operator-paid fees are
 *    recorded separately in `operator_fee_expense`.
 *  - Pinned-origin withdrawal exit controls: owner withdrawals return strictly to the owner's pinned
 *    originating Concordium account (`WITHDRAWAL_DESTINATION_NOT_PINNED`), remain accessible even while
 *    agent spending is frozen, and never permit an agent to withdraw or redirect destinations.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { AccountAddress } from '@concordium/web-sdk';
import {
  fetchConcordiumAccountTransactions,
  type ConcordiumAccountTransactionRecord,
  type ConcordiumChainReaderOptions,
} from './concordium-chain-reader.js';
import { ensureSharedSqliteFile } from './shared-sqlite-file.js';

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

function loadHostedNodeSqlite(): { DatabaseSync: new (path: string) => DatabaseSyncLike } | null {
  try {
    return requireSqlite('node:sqlite') as { DatabaseSync: new (path: string) => DatabaseSyncLike };
  } catch (err: any) {
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    if (
      code === 'ERR_UNKNOWN_BUILTIN_MODULE' ||
      code === 'MODULE_NOT_FOUND' ||
      msg.includes('No such built-in module: node:sqlite') ||
      msg.includes("Cannot find module 'node:sqlite'")
    ) {
      return null;
    }
    throw err;
  }
}

export const HOSTED_PILOT_ERROR_CODES = {
  PILOT_DISABLED: 'HOSTED_PILOT_DISABLED',
  TREASURY_UNCONFIGURED: 'HOSTED_TREASURY_UNCONFIGURED',
  TREASURY_INVALID: 'HOSTED_TREASURY_INVALID',
  LEDGER_IMBALANCE: 'HOSTED_LEDGER_IMBALANCE',
  DEPOSIT_NOT_FINALIZED: 'HOSTED_DEPOSIT_NOT_FINALIZED',
  DEPOSIT_ALREADY_CREDITED: 'HOSTED_DEPOSIT_ALREADY_CREDITED',
  DEPOSIT_RECIPIENT_MISMATCH: 'HOSTED_DEPOSIT_RECIPIENT_MISMATCH',
  DEPOSIT_UNMATCHED_NOT_FOUND: 'HOSTED_DEPOSIT_UNMATCHED_NOT_FOUND',
  INSUFFICIENT_AVAILABLE_BALANCE: 'HOSTED_INSUFFICIENT_AVAILABLE_BALANCE',
  WITHDRAWAL_DESTINATION_NOT_PINNED: 'HOSTED_WITHDRAWAL_DESTINATION_NOT_PINNED',
  WITHDRAWAL_NOT_FOUND: 'HOSTED_WITHDRAWAL_NOT_FOUND',
  PAYOUT_NOT_FOUND: 'HOSTED_PAYOUT_NOT_FOUND',
  HOLD_NOT_FOUND: 'HOSTED_HOLD_NOT_FOUND',
  HOLD_ALREADY_EXISTS: 'HOSTED_HOLD_ALREADY_EXISTS',
  INVALID_AMOUNT: 'HOSTED_INVALID_AMOUNT',
  INVALID_STATE: 'HOSTED_INVALID_STATE',
  DUPLICATE_JOURNAL_REF: 'HOSTED_DUPLICATE_JOURNAL_REF',
  FEE_EXCEEDS_SIGNED_CEILING: 'HOSTED_FEE_EXCEEDS_SIGNED_CEILING',
} as const;

export type HostedFeePayer = 'buyer' | 'operator';

export interface HostedPilotConfig {
  /** Must be explicitly `true` (e.g. `process.env.AGENT_OS_HOSTED_ALLOWANCE_PILOT_ENABLED === '1'`). */
  enabled: boolean;
  /** Explicit Concordium treasury account address (ZERO fallback default allowed!). */
  treasuryAddress?: string;
  network: 'ccd:mainnet' | 'ccd:testnet';
  persistPath?: string;
  storageBackend?: 'auto' | 'sqlite' | 'locked-file';
}

export interface DoubleEntryLeg {
  account: string;
  direction: 'debit' | 'credit';
  amountAtomic: string;
}

export type HostedJournalKind =
  | 'deposit_finalized'
  | 'deposit_unmatched_recorded'
  | 'deposit_unmatched_assigned'
  | 'order_hold'
  | 'order_release'
  | 'order_payable_commit'
  | 'order_external_payout'
  | 'order_refund'
  | 'withdrawal_request'
  | 'withdrawal_settled'
  | 'withdrawal_cancelled'
  | 'seller_payout_request'
  | 'seller_payout_settled'
  | 'seller_payout_cancelled';

export interface HostedJournalEntry {
  entryId: string;
  kind: HostedJournalKind;
  referenceId: string;
  legs: DoubleEntryLeg[];
  createdAt: string;
  entryDigest: string;
}

export interface HostedOrderHoldRecord {
  orderId: string;
  ownerDid: string;
  purchaseAtomic: string;
  feeReserveAtomic: string;
  feePayer: HostedFeePayer;
  status: 'active' | 'committed' | 'released';
  createdAt: string;
  updatedAt: string;
}

export interface HostedUnmatchedDepositRecord {
  txHash: string;
  supportReference?: string;
  quarantineReason?: string;
  senderAddress: string;
  recipientAddress: string;
  amountAtomic: string;
  finalizedBlockHeight: string;
  memoUtf8?: string;
  txId?: string;
  status: 'unmatched' | 'assigned';
  assignedOwnerDid?: string;
  recordedAt: string;
  assignedAt?: string;
}

export interface HostedDepositIntentRecord {
  intentId: string;
  ownerDid: string;
  expectedSenderAddress: string;
  treasuryAddress: string;
  network: 'ccd:mainnet' | 'ccd:testnet';
  amountAtomic: string;
  memoCode: string;
  status: 'created' | 'submitted' | 'finalized' | 'cancelled';
  txHash?: string;
  createdAt: string;
  updatedAt: string;
}

export interface HostedDepositBindingRecord {
  ownerDid: string;
  depositMemoCode: string;
  pinnedOriginAddress?: string;
  createdAt: string;
}

export interface HostedWithdrawalRecord {
  withdrawalId: string;
  idempotencyKey?: string;
  ownerDid: string;
  pinnedDestinationAddress: string;
  amountAtomic: string;
  feePayer: HostedFeePayer;
  reservedFeeAtomic: string;
  actualFeeAtomic?: string;
  status: 'pending_payout' | 'broadcasting' | 'settled' | 'cancelled' | 'rejected';
  payoutTxHash?: string;
  nonce?: string;
  requestedAt: string;
  broadcastAt?: string;
  settledAt?: string;
}

export interface HostedSellerPayoutRecord {
  payoutId: string;
  sellerDid: string;
  destinationAddress: string;
  amountAtomic: string;
  feePayer: HostedFeePayer;
  reservedFeeAtomic: string;
  actualFeeAtomic?: string;
  status: 'pending_payout' | 'broadcasting' | 'settled' | 'cancelled' | 'rejected';
  payoutTxHash?: string;
  nonce?: string;
  requestedAt: string;
  broadcastAt?: string;
  settledAt?: string;
}

export interface HostedExternalPayoutRecord {
  payoutId: string;
  orderId: string;
  ownerDid: string;
  destinationAddress: string;
  amountAtomic: string;
  feePayer: HostedFeePayer;
  reservedFeeAtomic: string;
  /** Signed owner max buyer fee ceiling (if buyer pays fee); post-broadcast fee excess NEVER debits buyer above this cap! */
  maxBuyerFeeAtomic?: string;
  actualFeeAtomic?: string;
  /** Separate fee accounting: exact portion debited to buyer (always <= maxBuyerFeeAtomic). */
  buyerChargedFeeAtomic?: string;
  /** Separate fee accounting: exact excess absorbed by operator_fee_expense. */
  operatorFeeExcessAtomic?: string;
  status: 'pending_payout' | 'broadcasting' | 'settled' | 'rejected' | 'cancelled';
  payoutTxHash?: string;
  nonce?: string;
  cancelReason?: string;
  requestedAt: string;
  broadcastAt?: string;
  settledAt?: string;
}

interface PersistedHostedPilotState {
  schema: 'agent-os-hosted-pilot-ledger/v2';
  lastScannedFinalizedHeight: string;
  lastScannedTxId?: string;
  creditedDepositTxHashes: string[];
  pinnedOwnerOrigins: Record<string, string>;
  depositBindings: Record<string, HostedDepositBindingRecord>; // ownerDid -> binding
  depositIntents: Record<string, HostedDepositIntentRecord>; // intentId -> intent
  unmatchedDeposits: Record<string, HostedUnmatchedDepositRecord>; // txHash -> record
  orderHolds: Record<string, HostedOrderHoldRecord>; // orderId -> hold
  committedInternalOrders: Record<string, { internalPaymentId: string; entryId: string }>; // orderId -> committed internal payable
  refundedInternalOrders: Record<
    string,
    {
      caseId: string;
      entryId: string;
      ownerDid: string;
      sellerDid: string;
      amountAtomic: string;
      refundedAt: string;
      reason: string;
    }
  >;
  balances: Record<string, string>;
  journal: HostedJournalEntry[];
  withdrawals: Record<string, HostedWithdrawalRecord>;
  sellerPayouts: Record<string, HostedSellerPayoutRecord>;
  externalPayouts: Record<string, HostedExternalPayoutRecord>;
}

function emptyHostedState(): PersistedHostedPilotState {
  return {
    schema: 'agent-os-hosted-pilot-ledger/v2',
    lastScannedFinalizedHeight: '0',
    lastScannedTxId: undefined,
    creditedDepositTxHashes: [],
    pinnedOwnerOrigins: {},
    depositBindings: {},
    depositIntents: {},
    unmatchedDeposits: {},
    orderHolds: {},
    committedInternalOrders: {},
    refundedInternalOrders: {},
    balances: {},
    journal: [],
    withdrawals: {},
    sellerPayouts: {},
    externalPayouts: {},
  };
}

function normalizeLoadedHostedState(raw: any): PersistedHostedPilotState {
  if (!raw || (raw.schema !== 'agent-os-hosted-pilot-ledger/v1' && raw.schema !== 'agent-os-hosted-pilot-ledger/v2')) {
    throw new Error('Unsupported or corrupt hosted allowance ledger state schema.');
  }
  return {
    schema: 'agent-os-hosted-pilot-ledger/v2',
    lastScannedFinalizedHeight: String(raw.lastScannedFinalizedHeight || '0'),
    lastScannedTxId: typeof raw.lastScannedTxId === 'string' ? raw.lastScannedTxId : undefined,
    creditedDepositTxHashes: Array.isArray(raw.creditedDepositTxHashes) ? raw.creditedDepositTxHashes : [],
    pinnedOwnerOrigins: raw.pinnedOwnerOrigins || {},
    depositBindings: raw.depositBindings || {},
    depositIntents: raw.depositIntents || {},
    unmatchedDeposits: raw.unmatchedDeposits || {},
    orderHolds: raw.orderHolds || {},
    committedInternalOrders: raw.committedInternalOrders || {},
    refundedInternalOrders: raw.refundedInternalOrders || {},
    balances: raw.balances || {},
    journal: Array.isArray(raw.journal) ? raw.journal : [],
    withdrawals: raw.withdrawals || {},
    sellerPayouts: raw.sellerPayouts || {},
    externalPayouts: raw.externalPayouts || {},
  };
}

interface HostedLedgerStorageBackend {
  readonly kind: 'sqlite-wal' | 'locked-file';
  runTx<T>(fn: (state: PersistedHostedPilotState) => T): T;
  readSnapshot(): PersistedHostedPilotState;
  close(): void;
}

class SqliteHostedLedgerBackend implements HostedLedgerStorageBackend {
  readonly kind = 'sqlite-wal' as const;
  private closed = false;

  constructor(private readonly db: DatabaseSyncLike, legacyJsonPath?: string) {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 10000;
      CREATE TABLE IF NOT EXISTS hosted_ledger_state (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
    `);
    if (legacyJsonPath && existsSync(legacyJsonPath)) {
      const existing = this.db.prepare('SELECT payload_json FROM hosted_ledger_state WHERE singleton_id = 1').get();
      if (!existing) {
        const parsed = normalizeLoadedHostedState(JSON.parse(readFileSync(legacyJsonPath, 'utf8')));
        this.saveStateDirect(parsed);
      }
    }
  }

  private loadStateDirect(): PersistedHostedPilotState {
    const row = this.db.prepare('SELECT payload_json FROM hosted_ledger_state WHERE singleton_id = 1').get();
    if (!row || typeof row.payload_json !== 'string') return emptyHostedState();
    return normalizeLoadedHostedState(JSON.parse(row.payload_json));
  }

  private saveStateDirect(state: PersistedHostedPilotState): void {
    this.db
      .prepare('INSERT OR REPLACE INTO hosted_ledger_state(singleton_id, updated_at, payload_json) VALUES (1, ?, ?)')
      .run(new Date().toISOString(), JSON.stringify(state));
  }

  readSnapshot(): PersistedHostedPilotState {
    return this.loadStateDirect();
  }

  runTx<T>(fn: (state: PersistedHostedPilotState) => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const state = this.loadStateDirect();
      const result = fn(state);
      this.saveStateDirect(state);
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // already rolled back
      }
      throw err;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}

class LockedFileHostedLedgerBackend implements HostedLedgerStorageBackend {
  readonly kind = 'locked-file' as const;
  private readonly filePath?: string;
  private readonly lockPath?: string;
  private memState: PersistedHostedPilotState = emptyHostedState();

  constructor(persistPath?: string) {
    if (persistPath) {
      this.filePath = persistPath.endsWith('.sqlite') ? `${persistPath}.json` : persistPath;
      this.lockPath = `${this.filePath}.lock`;
      mkdirSync(dirname(this.filePath), { recursive: true });
      this.reloadFromDisk();
    }
  }

  private reloadFromDisk(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    const raw = readFileSync(this.filePath, 'utf8').trim();
    if (!raw) return;
    this.memState = normalizeLoadedHostedState(JSON.parse(raw));
  }

  private persistAtomically(state: PersistedHostedPilotState): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  private acquireLock(): number | null {
    if (!this.lockPath) return null;
    const deadline = Date.now() + 10_000;
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    while (true) {
      try {
        return openSync(this.lockPath, 'wx', 0o600);
      } catch (err: any) {
        if (err?.code !== 'EEXIST') throw err;
        try {
          const st = statSync(this.lockPath);
          if (Date.now() - st.mtimeMs > 30_000) {
            unlinkSync(this.lockPath);
            continue;
          }
        } catch {
          // lock released
        }
        if (Date.now() >= deadline) throw new Error('Timed out acquiring hosted ledger file lock.');
        Atomics.wait(sleepBuf, 0, 0, 10);
      }
    }
  }

  private releaseLock(fd: number | null): void {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    if (this.lockPath) {
      try {
        unlinkSync(this.lockPath);
      } catch {
        // ignore
      }
    }
  }

  readSnapshot(): PersistedHostedPilotState {
    this.reloadFromDisk();
    return structuredClone(this.memState);
  }

  runTx<T>(fn: (state: PersistedHostedPilotState) => T): T {
    const fd = this.acquireLock();
    try {
      this.reloadFromDisk();
      const draft = structuredClone(this.memState);
      const out = fn(draft);
      this.memState = draft;
      this.persistAtomically(draft);
      return out;
    } finally {
      this.releaseLock(fd);
    }
  }

  close(): void {
    // no handle
  }
}

function isValidConcordiumAddressStrict(addr: string): boolean {
  try {
    AccountAddress.fromBase58(addr.trim());
    return true;
  } catch {
    return false;
  }
}

function assertPositiveAtomic(val: string): bigint {
  if (!/^\d+$/.test(String(val || '').trim())) {
    throw new Error(`${HOSTED_PILOT_ERROR_CODES.INVALID_AMOUNT}: Amount must be a non-negative integer string.`);
  }
  const n = BigInt(val);
  if (n <= 0n) {
    throw new Error(`${HOSTED_PILOT_ERROR_CODES.INVALID_AMOUNT}: Amount must be > 0.`);
  }
  return n;
}

function assertNonNegativeAtomic(val: string): bigint {
  if (!/^\d+$/.test(String(val || '').trim())) {
    throw new Error(`${HOSTED_PILOT_ERROR_CODES.INVALID_AMOUNT}: Amount must be a non-negative integer string.`);
  }
  return BigInt(val);
}

function isAssetOrExpenseAccount(account: string): boolean {
  return account === 'treasury_control' || account === 'operator_fee_expense';
}

export class HostedAllowancePilotLedger {
  private readonly enabled: boolean;
  private readonly treasuryAddress: string;
  private readonly network: 'ccd:mainnet' | 'ccd:testnet';
  private readonly backend: HostedLedgerStorageBackend;

  constructor(config: HostedPilotConfig) {
    this.enabled = config.enabled === true;
    this.network = config.network;
    this.treasuryAddress = (config.treasuryAddress || '').trim();

    const mode = config.storageBackend ?? 'auto';
    if (mode !== 'locked-file') {
      const sqliteMod = loadHostedNodeSqlite();
      if (sqliteMod) {
        const sqlitePath = !config.persistPath
          ? ':memory:'
          : config.persistPath.endsWith('.json')
            ? `${config.persistPath}.sqlite`
            : config.persistPath;
        if (sqlitePath !== ':memory:') mkdirSync(dirname(sqlitePath), { recursive: true });
        // Shared setgid ledger dir: make the file group-writable before SQLite creates it as 0640.
        ensureSharedSqliteFile(sqlitePath);
        const db = new sqliteMod.DatabaseSync(sqlitePath);
        const legacyJson = config.persistPath?.endsWith('.json')
          ? config.persistPath
          : config.persistPath
            ? `${config.persistPath}.json`
            : undefined;
        this.backend = new SqliteHostedLedgerBackend(db, legacyJson !== sqlitePath ? legacyJson : undefined);
      } else if (mode === 'sqlite') {
        throw new Error('SQLite backend explicitly requested for HostedAllowancePilotLedger, but node:sqlite is unavailable.');
      } else {
        this.backend = new LockedFileHostedLedgerBackend(config.persistPath);
      }
    } else {
      this.backend = new LockedFileHostedLedgerBackend(config.persistPath);
    }
  }

  get storageBackendKind(): 'sqlite-wal' | 'locked-file' {
    return this.backend.kind;
  }

  get configuredTreasuryAddress(): string {
    return this.treasuryAddress;
  }

  get configuredNetwork(): 'ccd:mainnet' | 'ccd:testnet' {
    return this.network;
  }

  close(): void {
    this.backend.close();
  }

  /**
   * Fails closed unless hosted balance is explicitly enabled AND a valid non-fallback treasury address is configured.
   */
  assertPilotActive(): void {
    if (!this.enabled) {
      throw new Error(
        `${HOSTED_PILOT_ERROR_CODES.PILOT_DISABLED}: Hosted mainnet balance is OFF by default. Enable AGENT_OS_HOSTED_ALLOWANCE_PILOT_ENABLED=1 on operator host.`,
      );
    }
    if (!this.treasuryAddress) {
      throw new Error(
        `${HOSTED_PILOT_ERROR_CODES.TREASURY_UNCONFIGURED}: Explicit AGENT_OS_ALLOWANCE_TREASURY_CCD is mandatory when Hosted Balance is enabled (zero fallback address permitted).`,
      );
    }
    if (!isValidConcordiumAddressStrict(this.treasuryAddress)) {
      throw new Error(
        `${HOSTED_PILOT_ERROR_CODES.TREASURY_INVALID}: Configured AGENT_OS_ALLOWANCE_TREASURY_CCD is not a valid Concordium Base58 address.`,
      );
    }
  }

  private getBalanceFromState(state: PersistedHostedPilotState, account: string): bigint {
    return BigInt(state.balances[account] ?? '0');
  }

  private postBalancedEntryInTx(
    state: PersistedHostedPilotState,
    kind: HostedJournalKind,
    referenceId: string,
    legs: DoubleEntryLeg[],
  ): HostedJournalEntry {
    if (state.journal.some((e) => e.kind === kind && e.referenceId === referenceId)) {
      throw new Error(
        `${HOSTED_PILOT_ERROR_CODES.DUPLICATE_JOURNAL_REF}: Duplicate journal reference (${kind}, ${referenceId}).`,
      );
    }
    let debitSum = 0n;
    let creditSum = 0n;
    for (const leg of legs) {
      const amt = assertPositiveAtomic(leg.amountAtomic);
      if (leg.direction === 'debit') debitSum += amt;
      else creditSum += amt;
    }
    if (debitSum !== creditSum || debitSum <= 0n) {
      throw new Error(
        `${HOSTED_PILOT_ERROR_CODES.LEDGER_IMBALANCE}: Double-entry journal imbalance (debits=${debitSum}, credits=${creditSum}).`,
      );
    }

    for (const leg of legs) {
      const amt = BigInt(leg.amountAtomic);
      const cur = this.getBalanceFromState(state, leg.account);
      // Asset & expense accounts increase on debit; liability/user/seller/pending accounts increase on credit
      const next = isAssetOrExpenseAccount(leg.account)
        ? leg.direction === 'debit'
          ? cur + amt
          : cur - amt
        : leg.direction === 'credit'
          ? cur + amt
          : cur - amt;
      state.balances[leg.account] = next.toString();
    }

    const createdAt = new Date().toISOString();
    const entryId = `je_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const entryDigest = createHash('sha256')
      .update(JSON.stringify({ entryId, kind, referenceId, legs, createdAt }))
      .digest('hex');
    const entry: HostedJournalEntry = { entryId, kind, referenceId, legs, createdAt, entryDigest };
    state.journal.push(entry);
    return entry;
  }

  /**
   * Registers or retrieves a deterministic unique deposit reference code (`aos:<shortId>`) and
   * optional pinned Concordium sender address for an owner so the resumable deposit scanner matches
   * their incoming mainnet transfer automatically.
   */
  registerDepositBinding(ownerDid: string, pinnedOriginAddress?: string): HostedDepositBindingRecord {
    this.assertPilotActive();
    if (pinnedOriginAddress && !isValidConcordiumAddressStrict(pinnedOriginAddress)) {
      throw new Error(`${HOSTED_PILOT_ERROR_CODES.WITHDRAWAL_DESTINATION_NOT_PINNED}: Pinned origin must be a valid Concordium address.`);
    }
    return this.backend.runTx((state) => {
      const existing = state.depositBindings[ownerDid];
      if (existing) {
        if (pinnedOriginAddress && !existing.pinnedOriginAddress) {
          existing.pinnedOriginAddress = pinnedOriginAddress.trim();
        }
        if (pinnedOriginAddress && !state.pinnedOwnerOrigins[ownerDid]) {
          state.pinnedOwnerOrigins[ownerDid] = pinnedOriginAddress.trim();
        }
        return structuredClone(existing);
      }
      const codeHash = createHash('sha256').update(`${this.network}:${ownerDid}`).digest('hex').slice(0, 12);
      const binding: HostedDepositBindingRecord = {
        ownerDid,
        depositMemoCode: `aos:${codeHash}`,
        pinnedOriginAddress: pinnedOriginAddress?.trim() || state.pinnedOwnerOrigins[ownerDid],
        createdAt: new Date().toISOString(),
      };
      state.depositBindings[ownerDid] = binding;
      if (pinnedOriginAddress && !state.pinnedOwnerOrigins[ownerDid]) {
        state.pinnedOwnerOrigins[ownerDid] = pinnedOriginAddress.trim();
      }
      return structuredClone(binding);
    });
  }

  /**
   * Resumable finalized-block deposit scanner entry point.
   * Only finalized on-chain transfers sent to the exact configured treasury are credited.
   * Pins the owner's originating Concordium address on first deposit for safe withdrawal exits.
   */
  creditFinalizedDeposit(input: {
    ownerDid: string;
    senderAddress: string;
    recipientAddress: string;
    amountAtomic: string;
    txHash: string;
    finalizedBlockHeight: bigint;
    finalized: boolean;
    txId?: string;
  }): HostedJournalEntry {
    this.assertPilotActive();
    if (!input.finalized) {
      throw new Error(`${HOSTED_PILOT_ERROR_CODES.DEPOSIT_NOT_FINALIZED}: Unfinalized deposit tx ${input.txHash} cannot be credited.`);
    }
    if (input.recipientAddress.trim() !== this.treasuryAddress) {
      throw new Error(
        `${HOSTED_PILOT_ERROR_CODES.DEPOSIT_RECIPIENT_MISMATCH}: Deposit recipient does not match configured treasury ${this.treasuryAddress}.`,
      );
    }
    if (!isValidConcordiumAddressStrict(input.senderAddress)) {
      throw new Error(`${HOSTED_PILOT_ERROR_CODES.WITHDRAWAL_DESTINATION_NOT_PINNED}: Sender must be a valid Concordium address.`);
    }
    const txNorm = input.txHash.trim().toLowerCase();
    assertPositiveAtomic(input.amountAtomic);

    return this.backend.runTx((state) => {
      if (state.creditedDepositTxHashes.includes(txNorm) || state.unmatchedDeposits[txNorm]) {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.DEPOSIT_ALREADY_CREDITED}: Deposit tx ${txNorm} was already processed.`);
      }
      if (!state.pinnedOwnerOrigins[input.ownerDid]) {
        state.pinnedOwnerOrigins[input.ownerDid] = input.senderAddress.trim();
      }
      if (state.depositBindings[input.ownerDid] && !state.depositBindings[input.ownerDid]!.pinnedOriginAddress) {
        state.depositBindings[input.ownerDid]!.pinnedOriginAddress = input.senderAddress.trim();
      }
      state.creditedDepositTxHashes.push(txNorm);
      if (input.finalizedBlockHeight > BigInt(state.lastScannedFinalizedHeight || '0')) {
        state.lastScannedFinalizedHeight = input.finalizedBlockHeight.toString();
      }
      if (input.txId) state.lastScannedTxId = input.txId;
      for (const intent of Object.values(state.depositIntents)) {
        if (
          intent.ownerDid === input.ownerDid &&
          (intent.status === 'created' || intent.status === 'submitted') &&
          (intent.txHash?.toLowerCase() === txNorm || intent.amountAtomic === input.amountAtomic)
        ) {
          intent.status = 'finalized';
          intent.txHash = txNorm;
          intent.updatedAt = new Date().toISOString();
          break;
        }
      }

      return this.postBalancedEntryInTx(state, 'deposit_finalized', txNorm, [
        { account: 'treasury_control', direction: 'debit', amountAtomic: input.amountAtomic },
        { account: `user_available:${input.ownerDid}`, direction: 'credit', amountAtomic: input.amountAtomic },
      ]);
    });
  }

  /** Persists a deposit intent BEFORE wallet handoff so reload/reconnect can track and reconcile it. */
  createDepositIntent(input: {
    ownerDid: string;
    expectedSenderAddress: string;
    amountAtomic: string;
  }): HostedDepositIntentRecord {
    this.assertPilotActive();
    const amt = assertPositiveAtomic(input.amountAtomic);
    if (!isValidConcordiumAddressStrict(input.expectedSenderAddress)) {
      throw new Error(`${HOSTED_PILOT_ERROR_CODES.WITHDRAWAL_DESTINATION_NOT_PINNED}: Sender must be a valid Concordium address.`);
    }
    const binding = this.registerDepositBinding(input.ownerDid, input.expectedSenderAddress.trim());
    return this.backend.runTx((state) => {
      const now = new Date().toISOString();
      const intentId = `depint_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
      const rec: HostedDepositIntentRecord = {
        intentId,
        ownerDid: input.ownerDid,
        expectedSenderAddress: input.expectedSenderAddress.trim(),
        treasuryAddress: this.treasuryAddress,
        network: this.network,
        amountAtomic: amt.toString(),
        memoCode: binding.depositMemoCode,
        status: 'created',
        createdAt: now,
        updatedAt: now,
      };
      state.depositIntents[intentId] = rec;
      return structuredClone(rec);
    });
  }

  markDepositIntentSubmitted(intentId: string, txHash: string): HostedDepositIntentRecord {
    this.assertPilotActive();
    return this.backend.runTx((state) => {
      const rec = state.depositIntents[intentId];
      if (!rec) throw new Error(`${HOSTED_PILOT_ERROR_CODES.INVALID_STATE}: Deposit intent "${intentId}" not found.`);
      if (rec.status !== 'finalized') {
        rec.status = 'submitted';
        rec.txHash = txHash.trim().toLowerCase();
        rec.updatedAt = new Date().toISOString();
      }
      return structuredClone(rec);
    });
  }

  listDepositIntents(ownerDid?: string): HostedDepositIntentRecord[] {
    const state = this.backend.readSnapshot();
    return Object.values(state.depositIntents)
      .filter((d) => !ownerDid || d.ownerDid === ownerDid)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * Records a finalized incoming treasury deposit that could not be matched to a registered owner yet
   * (or had a conflicting/ambiguous sender vs memo) into `unmatched_deposits` with a visible support reference.
   */
  recordUnmatchedDeposit(input: {
    senderAddress: string;
    recipientAddress: string;
    amountAtomic: string;
    txHash: string;
    finalizedBlockHeight: bigint;
    finalized: boolean;
    memoUtf8?: string;
    quarantineReason?: string;
    txId?: string;
  }): HostedUnmatchedDepositRecord {
    this.assertPilotActive();
    if (!input.finalized) {
      throw new Error(`${HOSTED_PILOT_ERROR_CODES.DEPOSIT_NOT_FINALIZED}: Unfinalized deposit cannot be recorded.`);
    }
    if (input.recipientAddress.trim() !== this.treasuryAddress) {
      throw new Error(`${HOSTED_PILOT_ERROR_CODES.DEPOSIT_RECIPIENT_MISMATCH}: Recipient does not match treasury.`);
    }
    const txNorm = input.txHash.trim().toLowerCase();
    assertPositiveAtomic(input.amountAtomic);

    return this.backend.runTx((state) => {
      if (state.creditedDepositTxHashes.includes(txNorm) || state.unmatchedDeposits[txNorm]) {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.DEPOSIT_ALREADY_CREDITED}: Deposit tx ${txNorm} was already processed.`);
      }
      const supportReference = `depq_${createHash('sha256').update(txNorm).digest('hex').slice(0, 10)}`;
      const rec: HostedUnmatchedDepositRecord = {
        txHash: txNorm,
        supportReference,
        quarantineReason: input.quarantineReason || 'UNATTRIBUTED_DEPOSIT',
        senderAddress: input.senderAddress.trim(),
        recipientAddress: input.recipientAddress.trim(),
        amountAtomic: input.amountAtomic,
        finalizedBlockHeight: input.finalizedBlockHeight.toString(),
        memoUtf8: input.memoUtf8,
        txId: input.txId,
        status: 'unmatched',
        recordedAt: new Date().toISOString(),
      };
      state.unmatchedDeposits[txNorm] = rec;
      state.creditedDepositTxHashes.push(txNorm);
      if (input.finalizedBlockHeight > BigInt(state.lastScannedFinalizedHeight || '0')) {
        state.lastScannedFinalizedHeight = input.finalizedBlockHeight.toString();
      }
      if (input.txId) state.lastScannedTxId = input.txId;
      this.postBalancedEntryInTx(state, 'deposit_unmatched_recorded', txNorm, [
        { account: 'treasury_control', direction: 'debit', amountAtomic: input.amountAtomic },
        { account: `unmatched_deposit:${txNorm}`, direction: 'credit', amountAtomic: input.amountAtomic },
      ]);
      return structuredClone(rec);
    });
  }

  /** Reconciles an unmatched deposit by assigning it atomically to the verified ownerDid. */
  assignUnmatchedDeposit(txHash: string, ownerDid: string): HostedJournalEntry {
    this.assertPilotActive();
    const txNorm = txHash.trim().toLowerCase();
    return this.backend.runTx((state) => {
      const rec = state.unmatchedDeposits[txNorm];
      if (!rec || rec.status !== 'unmatched') {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.DEPOSIT_UNMATCHED_NOT_FOUND}: Unmatched deposit ${txNorm} not found.`);
      }
      rec.status = 'assigned';
      rec.assignedOwnerDid = ownerDid;
      rec.assignedAt = new Date().toISOString();
      if (!state.pinnedOwnerOrigins[ownerDid] && isValidConcordiumAddressStrict(rec.senderAddress)) {
        state.pinnedOwnerOrigins[ownerDid] = rec.senderAddress;
      }
      return this.postBalancedEntryInTx(state, 'deposit_unmatched_assigned', `${txNorm}:${ownerDid}`, [
        { account: `unmatched_deposit:${txNorm}`, direction: 'debit', amountAtomic: rec.amountAtomic },
        { account: `user_available:${ownerDid}`, direction: 'credit', amountAtomic: rec.amountAtomic },
      ]);
    });
  }

  /** Advances the scanner checkpoint atomically without crediting any deposit (e.g., outgoing or non-deposit tx). */
  advanceScannerCheckpoint(finalizedBlockHeight: bigint, txId?: string): void {
    this.assertPilotActive();
    this.backend.runTx((state) => {
      if (finalizedBlockHeight > BigInt(state.lastScannedFinalizedHeight || '0')) {
        state.lastScannedFinalizedHeight = finalizedBlockHeight.toString();
      }
      if (txId) state.lastScannedTxId = txId;
    });
  }

  /** Reserves a hosted balance hold (`user_available` -> `order_hold:<orderId>`) atomically before settlement. */
  reserveHostedOrderHold(input: {
    ownerDid: string;
    orderId: string;
    purchaseAtomic: string;
    feeReserveAtomic?: string;
    feePayer?: HostedFeePayer;
  }): HostedOrderHoldRecord {
    this.assertPilotActive();
    const purchase = assertPositiveAtomic(input.purchaseAtomic);
    const feePayer: HostedFeePayer = input.feePayer ?? 'buyer';
    const feeReserve = feePayer === 'buyer' ? assertNonNegativeAtomic(input.feeReserveAtomic ?? '0') : 0n;
    const totalHold = purchase + feeReserve;

    return this.backend.runTx((state) => {
      if (state.orderHolds[input.orderId]) {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.HOLD_ALREADY_EXISTS}: Hosted order hold already exists for ${input.orderId}.`);
      }
      const avail = this.getBalanceFromState(state, `user_available:${input.ownerDid}`);
      if (avail < totalHold) {
        throw new Error(
          `${HOSTED_PILOT_ERROR_CODES.INSUFFICIENT_AVAILABLE_BALANCE}: Available hosted balance (${avail}) < required hold (${totalHold}).`,
        );
      }
      const nowIso = new Date().toISOString();
      const hold: HostedOrderHoldRecord = {
        orderId: input.orderId,
        ownerDid: input.ownerDid,
        purchaseAtomic: purchase.toString(),
        feeReserveAtomic: feeReserve.toString(),
        feePayer,
        status: 'active',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      state.orderHolds[input.orderId] = hold;
      this.postBalancedEntryInTx(state, 'order_hold', input.orderId, [
        { account: `user_available:${input.ownerDid}`, direction: 'debit', amountAtomic: totalHold.toString() },
        { account: `order_hold:${input.orderId}`, direction: 'credit', amountAtomic: totalHold.toString() },
      ]);
      return structuredClone(hold);
    });
  }

  /** Releases an active hosted order hold cleanly back to `user_available` if the order was not settled. */
  releaseHostedOrderHold(orderId: string): HostedOrderHoldRecord {
    this.assertPilotActive();
    return this.backend.runTx((state) => {
      const hold = state.orderHolds[orderId];
      if (!hold || hold.status !== 'active') {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.HOLD_NOT_FOUND}: Active hosted hold for order "${orderId}" not found.`);
      }
      const totalHold = BigInt(hold.purchaseAtomic) + BigInt(hold.feeReserveAtomic);
      hold.status = 'released';
      hold.updatedAt = new Date().toISOString();
      this.postBalancedEntryInTx(state, 'order_release', orderId, [
        { account: `order_hold:${orderId}`, direction: 'debit', amountAtomic: totalHold.toString() },
        { account: `user_available:${hold.ownerDid}`, direction: 'credit', amountAtomic: totalHold.toString() },
      ]);
      return structuredClone(hold);
    });
  }

  /**
   * Read-only lookup for an already-committed internal hosted order debit.
   * Lets callers distinguish reconciling an existing debit from creating a first payable.
   */
  getCommittedOrderDebit(orderId: string): { entry: HostedJournalEntry; internalPaymentId: string } | null {
    const cleanId = String(orderId || '').trim();
    if (!cleanId) return null;
    const state = this.backend.readSnapshot();
    const already = state.committedInternalOrders[cleanId];
    if (already) {
      const prevEntry = state.journal.find((e) => e.entryId === already.entryId);
      if (prevEntry) {
        return { entry: structuredClone(prevEntry), internalPaymentId: already.internalPaymentId };
      }
    }
    const existingByRef = state.journal.find(
      (e) => e.kind === 'order_payable_commit' && e.referenceId.startsWith(`${cleanId}:`),
    );
    if (existingByRef) {
      return {
        entry: structuredClone(existingByRef),
        internalPaymentId: existingByRef.referenceId.slice(cleanId.length + 1),
      };
    }
    return null;
  }

  /**
   * Returns a cloned snapshot of an order's hosted hold record (active, committed, or released), if any.
   */
  getOrderHold(orderId: string): HostedOrderHoldRecord | null {
    const cleanId = String(orderId || '').trim();
    if (!cleanId) return null;
    const state = this.backend.readSnapshot();
    const hold = state.orderHolds[cleanId];
    return hold ? structuredClone(hold) : null;
  }

  /**
   * Verifies that an existing committed internal debit journal entry matches the exact expected
   * `(orderId, ownerDid, sellerDid, amountAtomic)` — preventing reconciliation of a mismatched
   * journal entry while allowing legitimate reconciliation even when a budget is frozen or revoked.
   */
  verifyCommittedOrderDebitMatch(
    debit: { entry: HostedJournalEntry; internalPaymentId: string },
    expected: { orderId: string; ownerDid: string; sellerDid: string; amountAtomic: string },
  ): boolean {
    if (!debit || !debit.entry || debit.entry.kind !== 'order_payable_commit') return false;
    if (debit.entry.referenceId !== `${expected.orderId}:${debit.internalPaymentId}`) return false;
    const expectedAmt = BigInt(expected.amountAtomic);
    if (expectedAmt <= 0n) return false;
    const sellerCredits = debit.entry.legs.filter(
      (l) => l.direction === 'credit' && l.account === `seller_payable:${expected.sellerDid}`,
    );
    if (sellerCredits.length !== 1 || sellerCredits[0].amountAtomic !== expected.amountAtomic) {
      return false;
    }
    const holdDebit = debit.entry.legs.find(
      (l) => l.direction === 'debit' && l.account === `order_hold:${expected.orderId}`,
    );
    const directOwnerDebit = debit.entry.legs.find(
      (l) => l.direction === 'debit' && l.account === `user_available:${expected.ownerDid}`,
    );
    if (holdDebit) {
      const hold = this.getOrderHold(expected.orderId);
      if (hold && hold.ownerDid !== expected.ownerDid) return false;
      const refundCredits = debit.entry.legs.filter(
        (l) => l.direction === 'credit' && l.account.startsWith('user_available:'),
      );
      if (refundCredits.some((l) => l.account !== `user_available:${expected.ownerDid}`)) return false;
      return BigInt(holdDebit.amountAtomic) >= expectedAmt;
    }
    if (directOwnerDebit) {
      return directOwnerDebit.amountAtomic === expected.amountAtomic;
    }
    return false;
  }

  /**
   * Commits an internal hosted allowance payable (`verifiedOnChain: false`) to an Agent OS merchant.
   * Strictly idempotent by `orderId`: replays return the original `{ entry, internalPaymentId }` with ZERO double-debit!
   * Uses an active `order_hold:<orderId>` if present (refunding any unused fee reserve cleanly!),
   * or debits `user_available:<ownerDid>` directly for single-step internal settlement.
   */
  debitForHostedOrder(input: {
    ownerDid: string;
    sellerDid: string;
    orderId: string;
    amountAtomic: string;
  }): { entry: HostedJournalEntry; internalPaymentId: string } {
    this.assertPilotActive();
    const amt = assertPositiveAtomic(input.amountAtomic);
    return this.backend.runTx((state) => {
      // Idempotency guard: if this order was already committed internally, return the original result!
      const already = state.committedInternalOrders[input.orderId];
      if (already) {
        const prevEntry = state.journal.find((e) => e.entryId === already.entryId);
        if (prevEntry) {
          return { entry: structuredClone(prevEntry), internalPaymentId: already.internalPaymentId };
        }
      }
      const existingByRef = state.journal.find(
        (e) => e.kind === 'order_payable_commit' && e.referenceId.startsWith(`${input.orderId}:`),
      );
      if (existingByRef) {
        const prevPaymentId = existingByRef.referenceId.slice(input.orderId.length + 1);
        state.committedInternalOrders[input.orderId] = {
          internalPaymentId: prevPaymentId,
          entryId: existingByRef.entryId,
        };
        return { entry: structuredClone(existingByRef), internalPaymentId: prevPaymentId };
      }

      // Cross-route mutual exclusion inside the ledger transaction:
      // Refuse creating an internal payable if this order already has a non-cancelled external payout
      // record or an `order_external_payout` journal entry!
      const conflictingExtPayout =
        state.externalPayouts[`ext_${input.orderId}`] ??
        Object.values(state.externalPayouts).find((p) => p.orderId === input.orderId);
      if (conflictingExtPayout && conflictingExtPayout.status !== 'cancelled') {
        throw new Error(
          `HOSTED_PILOT_CONFLICTING_SETTLEMENT: Order ${input.orderId} already has external payout "${conflictingExtPayout.payoutId}" (status: ${conflictingExtPayout.status}); refusing internal debit.`,
        );
      }
      const conflictingExtJournal = state.journal.find(
        (e) => e.kind === 'order_external_payout' && e.referenceId.startsWith(`${input.orderId}:`),
      );
      if (conflictingExtJournal) {
        throw new Error(
          `HOSTED_PILOT_CONFLICTING_SETTLEMENT: Order ${input.orderId} already has external payout journal entry "${conflictingExtJournal.entryId}"; refusing internal debit.`,
        );
      }

      const internalPaymentId = `hpay_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const hold = state.orderHolds[input.orderId];
      if (hold && hold.status === 'active') {
        if (hold.ownerDid !== input.ownerDid) {
          throw new Error(`${HOSTED_PILOT_ERROR_CODES.INVALID_STATE}: Hold owner mismatch for order ${input.orderId}.`);
        }
        const totalHold = BigInt(hold.purchaseAtomic) + BigInt(hold.feeReserveAtomic);
        if (totalHold < amt) {
          throw new Error(
            `${HOSTED_PILOT_ERROR_CODES.INSUFFICIENT_AVAILABLE_BALANCE}: Held amount (${totalHold}) < order amount (${amt}).`,
          );
        }
        hold.status = 'committed';
        hold.updatedAt = new Date().toISOString();
        const refundAmt = totalHold - amt;
        const legs: DoubleEntryLeg[] = [
          { account: `order_hold:${input.orderId}`, direction: 'debit', amountAtomic: totalHold.toString() },
          { account: `seller_payable:${input.sellerDid}`, direction: 'credit', amountAtomic: amt.toString() },
        ];
        if (refundAmt > 0n) {
          legs.push({ account: `user_available:${input.ownerDid}`, direction: 'credit', amountAtomic: refundAmt.toString() });
        }
        const entry = this.postBalancedEntryInTx(state, 'order_payable_commit', `${input.orderId}:${internalPaymentId}`, legs);
        state.committedInternalOrders[input.orderId] = { internalPaymentId, entryId: entry.entryId };
        return { entry, internalPaymentId };
      }
      if (hold && hold.status === 'committed') {
        throw new Error(
          `${HOSTED_PILOT_ERROR_CODES.INVALID_STATE}: Hold for order ${input.orderId} is already committed to another settlement.`,
        );
      }
      // Distinguish intentional single-step purchases (no prior orderHold row) from an order whose hold was already released!
      if (hold && hold.status === 'released') {
        throw new Error(
          `HOSTED_PILOT_HOLD_RELEASED: Hold for order ${input.orderId} was already released; refusing fallback debit from available funds.`,
        );
      }

      const avail = this.getBalanceFromState(state, `user_available:${input.ownerDid}`);
      if (avail < amt) {
        throw new Error(
          `${HOSTED_PILOT_ERROR_CODES.INSUFFICIENT_AVAILABLE_BALANCE}: Available balance (${avail}) < order amount (${amt}).`,
        );
      }
      const entry = this.postBalancedEntryInTx(state, 'order_payable_commit', `${input.orderId}:${internalPaymentId}`, [
        { account: `user_available:${input.ownerDid}`, direction: 'debit', amountAtomic: amt.toString() },
        { account: `seller_payable:${input.sellerDid}`, direction: 'credit', amountAtomic: amt.toString() },
      ]);
      state.committedInternalOrders[input.orderId] = { internalPaymentId, entryId: entry.entryId };
      return { entry, internalPaymentId };
    });
  }

  private commitExternalHostedOrderPayoutInTx(
    state: PersistedHostedPilotState,
    input: {
      ownerDid: string;
      orderId: string;
      amountAtomic: string;
      actualFeeAtomic: string;
      feePayer: HostedFeePayer;
      payoutTxHash: string;
      maxBuyerFeeAtomic?: string;
    },
  ): { entry: HostedJournalEntry; buyerChargedFeeAtomic: string; operatorFeeExpenseAtomic: string } {
    const existingEntry = state.journal.find(
      (e) =>
        e.kind === 'order_external_payout' &&
        (e.referenceId === `${input.orderId}:${input.payoutTxHash}` || e.referenceId.startsWith(`${input.orderId}:`)),
    );
    if (existingEntry) {
      const amt = assertPositiveAtomic(input.amountAtomic);
      let opExp = 0n;
      let treasuryOut = 0n;
      for (const leg of existingEntry.legs) {
        if (leg.account === 'operator_fee_expense' && leg.direction === 'debit') opExp += BigInt(leg.amountAtomic);
        if (leg.account === 'treasury_control' && leg.direction === 'credit') treasuryOut += BigInt(leg.amountAtomic);
      }
      const totalFee = treasuryOut > amt ? treasuryOut - amt : 0n;
      const buyerFee = totalFee > opExp ? totalFee - opExp : 0n;
      return {
        entry: structuredClone(existingEntry),
        buyerChargedFeeAtomic: buyerFee.toString(),
        operatorFeeExpenseAtomic: opExp.toString(),
      };
    }

    const amt = assertPositiveAtomic(input.amountAtomic);
    const actualFee = assertNonNegativeAtomic(input.actualFeeAtomic);
    const maxBuyerFee =
      input.maxBuyerFeeAtomic !== undefined ? assertNonNegativeAtomic(input.maxBuyerFeeAtomic) : undefined;
    const hold = state.orderHolds[input.orderId];
    const legs: DoubleEntryLeg[] = [];
    let postedBuyerFee = 0n;
    let postedOperatorExpense = 0n;

    if (hold && hold.status === 'active') {
      const totalHold = BigInt(hold.purchaseAtomic) + BigInt(hold.feeReserveAtomic);
      hold.status = 'committed';
      hold.updatedAt = new Date().toISOString();
      if (input.feePayer === 'buyer') {
        // NEVER charge buyer above their signed `maxBuyerFeeAtomic` ceiling or available balance!
        // Any unavoidable post-broadcast excess fee is absorbed by `operator_fee_expense`, and
        // the EXACT posted amounts are returned so journal, balance deltas, payout record, and Spend Control always agree!
        const cappedBuyerFee = maxBuyerFee !== undefined && actualFee > maxBuyerFee ? maxBuyerFee : actualFee;
        const operatorFeeExcess = actualFee - cappedBuyerFee;
        const buyerTarget = amt + cappedBuyerFee;
        const totalOutflow = amt + actualFee;

        if (totalHold >= buyerTarget) {
          postedBuyerFee = cappedBuyerFee;
          postedOperatorExpense = operatorFeeExcess;
          legs.push({ account: `order_hold:${input.orderId}`, direction: 'debit', amountAtomic: totalHold.toString() });
          if (operatorFeeExcess > 0n) {
            legs.push({ account: 'operator_fee_expense', direction: 'debit', amountAtomic: operatorFeeExcess.toString() });
          }
          legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: totalOutflow.toString() });
          if (totalHold > buyerTarget) {
            legs.push({
              account: `user_available:${input.ownerDid}`,
              direction: 'credit',
              amountAtomic: (totalHold - buyerTarget).toString(),
            });
          }
        } else {
          const extraWithinCeiling = buyerTarget - totalHold;
          const avail = this.getBalanceFromState(state, `user_available:${input.ownerDid}`);
          const userExtraDebit = avail >= extraWithinCeiling ? extraWithinCeiling : avail;
          const uncoveredOperatorAbsorb = operatorFeeExcess + (extraWithinCeiling - userExtraDebit);
          const buyerTotalPaid = totalHold + userExtraDebit;
          postedBuyerFee = buyerTotalPaid > amt ? buyerTotalPaid - amt : 0n;
          postedOperatorExpense = uncoveredOperatorAbsorb;
          legs.push({ account: `order_hold:${input.orderId}`, direction: 'debit', amountAtomic: totalHold.toString() });
          if (userExtraDebit > 0n) {
            legs.push({ account: `user_available:${input.ownerDid}`, direction: 'debit', amountAtomic: userExtraDebit.toString() });
          }
          if (uncoveredOperatorAbsorb > 0n) {
            legs.push({ account: 'operator_fee_expense', direction: 'debit', amountAtomic: uncoveredOperatorAbsorb.toString() });
          }
          legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: totalOutflow.toString() });
        }
      } else {
        // Operator-paid fee: buyer pays ONLY `amt`; operator records `actualFee` in `operator_fee_expense`!
        postedBuyerFee = 0n;
        postedOperatorExpense = actualFee;
        legs.push({ account: `order_hold:${input.orderId}`, direction: 'debit', amountAtomic: totalHold.toString() });
        if (totalHold > amt) {
          legs.push({ account: `user_available:${input.ownerDid}`, direction: 'credit', amountAtomic: (totalHold - amt).toString() });
        }
        if (actualFee > 0n) {
          legs.push({ account: 'operator_fee_expense', direction: 'debit', amountAtomic: actualFee.toString() });
        }
        legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: (amt + actualFee).toString() });
      }
    } else {
      const avail = this.getBalanceFromState(state, `user_available:${input.ownerDid}`);
      const cappedBuyerFee =
        input.feePayer === 'buyer'
          ? maxBuyerFee !== undefined && actualFee > maxBuyerFee
            ? maxBuyerFee
            : actualFee
          : 0n;
      const buyerTarget = amt + cappedBuyerFee;
      const operatorAbsorb = actualFee - cappedBuyerFee;
      if (avail < buyerTarget) {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.INSUFFICIENT_AVAILABLE_BALANCE}: Available balance (${avail}) < debit (${buyerTarget}).`);
      }
      postedBuyerFee = cappedBuyerFee;
      postedOperatorExpense = operatorAbsorb;
      legs.push({ account: `user_available:${input.ownerDid}`, direction: 'debit', amountAtomic: buyerTarget.toString() });
      if (operatorAbsorb > 0n) {
        legs.push({ account: 'operator_fee_expense', direction: 'debit', amountAtomic: operatorAbsorb.toString() });
      }
      legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: (amt + actualFee).toString() });
    }

    const entry = this.postBalancedEntryInTx(state, 'order_external_payout', `${input.orderId}:${input.payoutTxHash}`, legs);
    return {
      entry,
      buyerChargedFeeAtomic: postedBuyerFee.toString(),
      operatorFeeExpenseAtomic: postedOperatorExpense.toString(),
    };
  }

  /**
   * Records a finalized on-chain payment from the hosted treasury to an external merchant,
   * reconciling actual chain fee cleanly according to explicit `feePayer` (`buyer` vs `operator`)
   * without ever exceeding the owner's signed `maxBuyerFeeAtomic` ceiling or double-charging.
   */
  commitExternalHostedOrderPayout(input: {
    ownerDid: string;
    orderId: string;
    amountAtomic: string;
    actualFeeAtomic: string;
    feePayer: HostedFeePayer;
    payoutTxHash: string;
    maxBuyerFeeAtomic?: string;
  }): HostedJournalEntry {
    this.assertPilotActive();
    return this.backend.runTx((state) => this.commitExternalHostedOrderPayoutInTx(state, input).entry);
  }

  /** Lists orderIds that currently hold active funds in `HostedPilotLedger` for an owner (prevents double-deduction in OrderEngine). */
  listActiveOrderHoldIds(ownerDid: string): string[] {
    const state = this.backend.readSnapshot();
    return Object.values(state.orderHolds)
      .filter((h) => h.status === 'active' && h.ownerDid === ownerDid)
      .map((h) => h.orderId);
  }

  /** Looks up a committed internal hosted order payment in the double-entry journal (for independent `/settle` verification). */
  findInternalOrderPayment(
    orderId: string,
  ): { internalPaymentId: string; ownerDid: string; sellerDid: string; amountAtomic: string } | null {
    const state = this.backend.readSnapshot();
    const mapped = state.committedInternalOrders[orderId];
    const entry = mapped
      ? state.journal.find((e) => e.entryId === mapped.entryId)
      : state.journal.find((e) => e.kind === 'order_payable_commit' && e.referenceId.startsWith(`${orderId}:`));
    if (!entry) return null;
    const internalPaymentId =
      mapped?.internalPaymentId ||
      (entry.referenceId.startsWith(`${orderId}:`) ? entry.referenceId.slice(orderId.length + 1) : '');
    const sellerLeg = entry.legs.find((l) => l.account.startsWith('seller_payable:') && l.direction === 'credit');
    const hold = state.orderHolds[orderId];
    const userLeg = entry.legs.find((l) => l.account.startsWith('user_available:') && l.direction === 'debit');
    const ownerDid = hold?.ownerDid || (userLeg ? userLeg.account.slice('user_available:'.length) : '');
    if (!internalPaymentId || !sellerLeg || !ownerDid) return null;
    return {
      internalPaymentId,
      ownerDid,
      sellerDid: sellerLeg.account.slice('seller_payable:'.length),
      amountAtomic: sellerLeg.amountAtomic,
    };
  }

  /**
   * Pinned-origin withdrawal exit control: ONLY permits withdrawal to the owner's pinned originating Concordium account.
   * Remains callable even when the owner's agent spending budget is frozen!
   * Supports explicit `idempotencyKey` so retried requests never double-debit the owner.
   */
  requestWithdrawal(input: {
    ownerDid: string;
    destinationAddress: string;
    amountAtomic: string;
    feePayer?: HostedFeePayer;
    reservedFeeAtomic?: string;
    idempotencyKey?: string;
  }): HostedWithdrawalRecord {
    this.assertPilotActive();
    const amt = assertPositiveAtomic(input.amountAtomic);
    const feePayer: HostedFeePayer = input.feePayer ?? 'operator';
    const reservedFee = feePayer === 'buyer' ? assertNonNegativeAtomic(input.reservedFeeAtomic ?? '0') : 0n;
    const totalDebit = amt + reservedFee;
    const idempotencyKey = input.idempotencyKey?.trim() || undefined;

    return this.backend.runTx((state) => {
      if (idempotencyKey) {
        const existing = Object.values(state.withdrawals).find(
          (w) => w.ownerDid === input.ownerDid && w.idempotencyKey === idempotencyKey,
        );
        if (existing) {
          if (
            existing.pinnedDestinationAddress !== input.destinationAddress.trim() ||
            existing.amountAtomic !== amt.toString() ||
            existing.feePayer !== feePayer
          ) {
            throw new Error(
              `${HOSTED_PILOT_ERROR_CODES.INVALID_STATE}: Withdrawal idempotencyKey "${idempotencyKey}" already used with different terms.`,
            );
          }
          return structuredClone(existing);
        }
      }
      const pinned = state.pinnedOwnerOrigins[input.ownerDid];
      if (!pinned || input.destinationAddress.trim() !== pinned) {
        throw new Error(
          `${HOSTED_PILOT_ERROR_CODES.WITHDRAWAL_DESTINATION_NOT_PINNED}: Withdrawals may only return to the owner's pinned originating Concordium address.`,
        );
      }
      const avail = this.getBalanceFromState(state, `user_available:${input.ownerDid}`);
      if (avail < totalDebit) {
        throw new Error(
          `${HOSTED_PILOT_ERROR_CODES.INSUFFICIENT_AVAILABLE_BALANCE}: Available balance (${avail}) < withdrawal debit (${totalDebit}).`,
        );
      }
      const withdrawalId = `wdr_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
      this.postBalancedEntryInTx(state, 'withdrawal_request', withdrawalId, [
        { account: `user_available:${input.ownerDid}`, direction: 'debit', amountAtomic: totalDebit.toString() },
        { account: `withdrawal_pending:${withdrawalId}`, direction: 'credit', amountAtomic: totalDebit.toString() },
      ]);
      const rec: HostedWithdrawalRecord = {
        withdrawalId,
        idempotencyKey,
        ownerDid: input.ownerDid,
        pinnedDestinationAddress: pinned,
        amountAtomic: amt.toString(),
        feePayer,
        reservedFeeAtomic: reservedFee.toString(),
        status: 'pending_payout',
        requestedAt: new Date().toISOString(),
      };
      state.withdrawals[withdrawalId] = rec;
      return structuredClone(rec);
    });
  }

  /** Marks a withdrawal as broadcasting with its bound nonce & optional txHash (for crash-safe reconciliation). */
  markWithdrawalBroadcast(withdrawalId: string, patch: { nonce?: string; payoutTxHash?: string }): HostedWithdrawalRecord {
    this.assertPilotActive();
    return this.backend.runTx((state) => {
      const rec = state.withdrawals[withdrawalId];
      if (!rec || (rec.status !== 'pending_payout' && rec.status !== 'broadcasting')) {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.WITHDRAWAL_NOT_FOUND}: Pending withdrawal "${withdrawalId}" not found.`);
      }
      rec.status = 'broadcasting';
      if (patch.nonce) rec.nonce = patch.nonce;
      if (patch.payoutTxHash) rec.payoutTxHash = patch.payoutTxHash;
      rec.broadcastAt = rec.broadcastAt ?? new Date().toISOString();
      return structuredClone(rec);
    });
  }

  /** Cancels a withdrawal cleanly ONLY if broadcast definitely never occurred, returning full debit to owner. */
  cancelWithdrawalBeforeBroadcast(withdrawalId: string): HostedWithdrawalRecord {
    this.assertPilotActive();
    return this.backend.runTx((state) => {
      const rec = state.withdrawals[withdrawalId];
      if (!rec || rec.status !== 'pending_payout') {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.INVALID_STATE}: Can only cancel pending_payout withdrawal before broadcast.`);
      }
      const totalDebit = BigInt(rec.amountAtomic) + BigInt(rec.reservedFeeAtomic);
      this.postBalancedEntryInTx(state, 'withdrawal_cancelled', withdrawalId, [
        { account: `withdrawal_pending:${withdrawalId}`, direction: 'debit', amountAtomic: totalDebit.toString() },
        { account: `user_available:${rec.ownerDid}`, direction: 'credit', amountAtomic: totalDebit.toString() },
      ]);
      rec.status = 'cancelled';
      return structuredClone(rec);
    });
  }

  /**
   * Finalizes a settled withdrawal payout with actual on-chain fee reconciliation.
   * Never double-charges buyer; refunds excess reserved buyer fee or records operator fee expense accurately.
   */
  finalizeWithdrawal(withdrawalId: string, payoutTxHash: string, actualFeeAtomic = '0'): HostedWithdrawalRecord {
    this.assertPilotActive();
    const actualFee = assertNonNegativeAtomic(actualFeeAtomic);
    return this.backend.runTx((state) => {
      const rec = state.withdrawals[withdrawalId];
      if (!rec || (rec.status !== 'pending_payout' && rec.status !== 'broadcasting')) {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.WITHDRAWAL_NOT_FOUND}: Pending withdrawal "${withdrawalId}" not found.`);
      }
      const amt = BigInt(rec.amountAtomic);
      const reservedFee = BigInt(rec.reservedFeeAtomic || '0');
      const totalPending = amt + reservedFee;
      const legs: DoubleEntryLeg[] = [];

      if (rec.feePayer === 'buyer') {
        const required = amt + actualFee;
        if (totalPending >= required) {
          legs.push({ account: `withdrawal_pending:${withdrawalId}`, direction: 'debit', amountAtomic: totalPending.toString() });
          legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: required.toString() });
          if (totalPending > required) {
            legs.push({ account: `user_available:${rec.ownerDid}`, direction: 'credit', amountAtomic: (totalPending - required).toString() });
          }
        } else {
          // If actual chain fee slightly exceeded reserved fee, operator absorbs delta rather than overdrafting user!
          const operatorDelta = required - totalPending;
          legs.push({ account: `withdrawal_pending:${withdrawalId}`, direction: 'debit', amountAtomic: totalPending.toString() });
          legs.push({ account: 'operator_fee_expense', direction: 'debit', amountAtomic: operatorDelta.toString() });
          legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: required.toString() });
        }
      } else {
        legs.push({ account: `withdrawal_pending:${withdrawalId}`, direction: 'debit', amountAtomic: totalPending.toString() });
        if (actualFee > 0n) {
          legs.push({ account: 'operator_fee_expense', direction: 'debit', amountAtomic: actualFee.toString() });
        }
        legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: (amt + actualFee).toString() });
        if (reservedFee > 0n) {
          legs.push({ account: `user_available:${rec.ownerDid}`, direction: 'credit', amountAtomic: reservedFee.toString() });
        }
      }

      this.postBalancedEntryInTx(state, 'withdrawal_settled', `${withdrawalId}:${payoutTxHash}`, legs);
      rec.status = 'settled';
      rec.payoutTxHash = payoutTxHash;
      rec.actualFeeAtomic = actualFee.toString();
      rec.settledAt = new Date().toISOString();
      return structuredClone(rec);
    });
  }

  /** Checks whether a committed internal hosted order has already been refunded (excluded from seller payouts). */
  isInternalOrderRefunded(orderId: string): boolean {
    const state = this.backend.readSnapshot();
    return Boolean(state.refundedInternalOrders[orderId]);
  }

  /**
   * Atomically refunds an unrecoverable undelivered internal hosted order in ONE ledger transaction:
   * preserves the original debit and appends a balanced `order_refund` entry reversing
   * `seller_payable:${sellerDid}` -> `user_available:${ownerDid}` exactly once (idempotent on replay).
   */
  refundInternalHostedOrder(input: {
    orderId: string;
    ownerDid: string;
    sellerDid: string;
    amountAtomic: string;
    reason: string;
    caseId?: string;
  }): {
    entry: HostedJournalEntry;
    caseId: string;
    refundedAtomic: string;
    refundedAt: string;
    alreadyRefunded: boolean;
  } {
    this.assertPilotActive();
    const amt = assertPositiveAtomic(input.amountAtomic);
    return this.backend.runTx((state) => {
      const existingRefund = state.refundedInternalOrders[input.orderId];
      if (existingRefund) {
        if (existingRefund.ownerDid !== input.ownerDid || existingRefund.sellerDid !== input.sellerDid) {
          throw new Error(`${HOSTED_PILOT_ERROR_CODES.INVALID_STATE}: Refund record mismatch for order ${input.orderId}.`);
        }
        const prevEntry = state.journal.find((e) => e.entryId === existingRefund.entryId);
        if (prevEntry) {
          return {
            entry: structuredClone(prevEntry),
            caseId: existingRefund.caseId,
            refundedAtomic: existingRefund.amountAtomic,
            refundedAt: existingRefund.refundedAt,
            alreadyRefunded: true,
          };
        }
      }

      const committed = state.committedInternalOrders[input.orderId];
      const committedEntry = committed
        ? state.journal.find((e) => e.entryId === committed.entryId)
        : state.journal.find((e) => e.kind === 'order_payable_commit' && e.referenceId.startsWith(`${input.orderId}:`));
      if (!committedEntry) {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.INVALID_STATE}: Order ${input.orderId} has no committed internal payment to refund.`);
      }
      const sellerLeg = committedEntry.legs.find((l) => l.account === `seller_payable:${input.sellerDid}` && l.direction === 'credit');
      if (!sellerLeg || BigInt(sellerLeg.amountAtomic) !== amt) {
        throw new Error(
          `${HOSTED_PILOT_ERROR_CODES.INVALID_STATE}: Refund amount/seller does not match committed internal order ${input.orderId}.`,
        );
      }
      const sellerPayableBal = this.getBalanceFromState(state, `seller_payable:${input.sellerDid}`);
      if (sellerPayableBal < amt) {
        throw new Error(
          `${HOSTED_PILOT_ERROR_CODES.INSUFFICIENT_AVAILABLE_BALANCE}: Seller payable (${sellerPayableBal}) < refund (${amt}) for order ${input.orderId}.`,
        );
      }

      const caseId = input.caseId?.trim() || `case_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const refundedAt = new Date().toISOString();
      const entry = this.postBalancedEntryInTx(state, 'order_refund', `${input.orderId}:${caseId}`, [
        { account: `seller_payable:${input.sellerDid}`, direction: 'debit', amountAtomic: amt.toString() },
        { account: `user_available:${input.ownerDid}`, direction: 'credit', amountAtomic: amt.toString() },
      ]);
      state.refundedInternalOrders[input.orderId] = {
        caseId,
        entryId: entry.entryId,
        ownerDid: input.ownerDid,
        sellerDid: input.sellerDid,
        amountAtomic: amt.toString(),
        refundedAt,
        reason: input.reason.trim() || 'Unrecoverable delivery failure refund',
      };
      return {
        entry,
        caseId,
        refundedAtomic: amt.toString(),
        refundedAt,
        alreadyRefunded: false,
      };
    });
  }

  /** Requests an on-chain payout of a seller's accrued `seller_payable` balance. */
  requestSellerPayout(input: {
    sellerDid: string;
    destinationAddress: string;
    amountAtomic: string;
    feePayer?: HostedFeePayer;
    reservedFeeAtomic?: string;
  }): HostedSellerPayoutRecord {
    this.assertPilotActive();
    if (!isValidConcordiumAddressStrict(input.destinationAddress)) {
      throw new Error(`${HOSTED_PILOT_ERROR_CODES.TREASURY_INVALID}: Seller payout destination must be a valid Concordium address.`);
    }
    const amt = assertPositiveAtomic(input.amountAtomic);
    const feePayer: HostedFeePayer = input.feePayer ?? 'operator';
    const reservedFee = feePayer === 'buyer' ? assertNonNegativeAtomic(input.reservedFeeAtomic ?? '0') : 0n;
    const totalDebit = amt + reservedFee;

    return this.backend.runTx((state) => {
      const payable = this.getBalanceFromState(state, `seller_payable:${input.sellerDid}`);
      if (payable < totalDebit) {
        throw new Error(
          `${HOSTED_PILOT_ERROR_CODES.INSUFFICIENT_AVAILABLE_BALANCE}: Seller payable (${payable}) < payout debit (${totalDebit}).`,
        );
      }
      const payoutId = `spay_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
      this.postBalancedEntryInTx(state, 'seller_payout_request', payoutId, [
        { account: `seller_payable:${input.sellerDid}`, direction: 'debit', amountAtomic: totalDebit.toString() },
        { account: `seller_payout_pending:${payoutId}`, direction: 'credit', amountAtomic: totalDebit.toString() },
      ]);
      const rec: HostedSellerPayoutRecord = {
        payoutId,
        sellerDid: input.sellerDid,
        destinationAddress: input.destinationAddress.trim(),
        amountAtomic: amt.toString(),
        feePayer,
        reservedFeeAtomic: reservedFee.toString(),
        status: 'pending_payout',
        requestedAt: new Date().toISOString(),
      };
      state.sellerPayouts[payoutId] = rec;
      return structuredClone(rec);
    });
  }

  markSellerPayoutBroadcast(payoutId: string, patch: { nonce?: string; payoutTxHash?: string }): HostedSellerPayoutRecord {
    this.assertPilotActive();
    return this.backend.runTx((state) => {
      const rec = state.sellerPayouts[payoutId];
      if (!rec || (rec.status !== 'pending_payout' && rec.status !== 'broadcasting')) {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.PAYOUT_NOT_FOUND}: Seller payout "${payoutId}" not found.`);
      }
      rec.status = 'broadcasting';
      if (patch.nonce) rec.nonce = patch.nonce;
      if (patch.payoutTxHash) rec.payoutTxHash = patch.payoutTxHash;
      rec.broadcastAt = rec.broadcastAt ?? new Date().toISOString();
      return structuredClone(rec);
    });
  }

  finalizeSellerPayout(payoutId: string, payoutTxHash: string, actualFeeAtomic = '0'): HostedSellerPayoutRecord {
    this.assertPilotActive();
    const actualFee = assertNonNegativeAtomic(actualFeeAtomic);
    return this.backend.runTx((state) => {
      const rec = state.sellerPayouts[payoutId];
      if (!rec || (rec.status !== 'pending_payout' && rec.status !== 'broadcasting')) {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.PAYOUT_NOT_FOUND}: Seller payout "${payoutId}" not found.`);
      }
      const amt = BigInt(rec.amountAtomic);
      const reservedFee = BigInt(rec.reservedFeeAtomic || '0');
      const totalPending = amt + reservedFee;
      const legs: DoubleEntryLeg[] = [
        { account: `seller_payout_pending:${payoutId}`, direction: 'debit', amountAtomic: totalPending.toString() },
      ];
      if (rec.feePayer === 'buyer') {
        const required = amt + actualFee;
        if (totalPending >= required) {
          legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: required.toString() });
          if (totalPending > required) {
            legs.push({ account: `seller_payable:${rec.sellerDid}`, direction: 'credit', amountAtomic: (totalPending - required).toString() });
          }
        } else {
          legs.push({ account: 'operator_fee_expense', direction: 'debit', amountAtomic: (required - totalPending).toString() });
          legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: required.toString() });
        }
      } else {
        if (actualFee > 0n) {
          legs.push({ account: 'operator_fee_expense', direction: 'debit', amountAtomic: actualFee.toString() });
        }
        legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: (amt + actualFee).toString() });
        if (reservedFee > 0n) {
          legs.push({ account: `seller_payable:${rec.sellerDid}`, direction: 'credit', amountAtomic: reservedFee.toString() });
        }
      }
      this.postBalancedEntryInTx(state, 'seller_payout_settled', `${payoutId}:${payoutTxHash}`, legs);
      rec.status = 'settled';
      rec.payoutTxHash = payoutTxHash;
      rec.actualFeeAtomic = actualFee.toString();
      rec.settledAt = new Date().toISOString();
      return structuredClone(rec);
    });
  }

  getOwnerBalances(ownerDid: string): {
    availableAtomic: string;
    heldAtomic: string;
    pendingWithdrawalAtomic: string;
    pinnedOriginAddress: string | null;
    depositMemoCode: string | null;
    lastScannedFinalizedHeight: string;
    lastScannedTxId: string | null;
    treasuryControlAtomic: string;
    network: string;
  } {
    const state = this.backend.readSnapshot();
    let held = 0n;
    for (const h of Object.values(state.orderHolds)) {
      if (h.ownerDid === ownerDid && h.status === 'active') {
        held += BigInt(h.purchaseAtomic) + BigInt(h.feeReserveAtomic);
      }
    }
    let pendingWdr = 0n;
    for (const w of Object.values(state.withdrawals)) {
      if (w.ownerDid === ownerDid && (w.status === 'pending_payout' || w.status === 'broadcasting')) {
        pendingWdr += BigInt(w.amountAtomic) + BigInt(w.reservedFeeAtomic);
      }
    }
    return {
      availableAtomic: this.getBalanceFromState(state, `user_available:${ownerDid}`).toString(),
      heldAtomic: held.toString(),
      pendingWithdrawalAtomic: pendingWdr.toString(),
      pinnedOriginAddress: state.pinnedOwnerOrigins[ownerDid] ?? null,
      depositMemoCode: state.depositBindings[ownerDid]?.depositMemoCode ?? null,
      lastScannedFinalizedHeight: state.lastScannedFinalizedHeight,
      lastScannedTxId: state.lastScannedTxId ?? null,
      treasuryControlAtomic: this.getBalanceFromState(state, 'treasury_control').toString(),
      network: this.network,
    };
  }

  getSellerPayableAtomic(sellerDid: string): string {
    const state = this.backend.readSnapshot();
    return this.getBalanceFromState(state, `seller_payable:${sellerDid}`).toString();
  }

  listWithdrawals(ownerDid?: string): HostedWithdrawalRecord[] {
    const state = this.backend.readSnapshot();
    return Object.values(state.withdrawals)
      .filter((w) => !ownerDid || w.ownerDid === ownerDid)
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  }

  /** Queues an external merchant on-chain payout record BEFORE signing/broadcasting (crash-safe). */
  queueExternalMerchantPayout(input: {
    orderId: string;
    ownerDid: string;
    destinationAddress: string;
    amountAtomic: string;
    feePayer: HostedFeePayer;
    reservedFeeAtomic: string;
    maxBuyerFeeAtomic?: string;
  }): HostedExternalPayoutRecord {
    this.assertPilotActive();
    assertPositiveAtomic(input.amountAtomic);
    assertNonNegativeAtomic(input.reservedFeeAtomic);
    if (input.maxBuyerFeeAtomic !== undefined) {
      assertNonNegativeAtomic(input.maxBuyerFeeAtomic);
    }
    if (!isValidConcordiumAddressStrict(input.destinationAddress)) {
      throw new Error(`${HOSTED_PILOT_ERROR_CODES.INVALID_STATE}: External destination must be a valid Concordium address.`);
    }
    return this.backend.runTx((state) => {
      const payoutId = `ext_${input.orderId}`;
      const existing = state.externalPayouts[payoutId];
      if (existing) {
        if (input.maxBuyerFeeAtomic !== undefined && existing.maxBuyerFeeAtomic === undefined) {
          existing.maxBuyerFeeAtomic = input.maxBuyerFeeAtomic;
        }
        return structuredClone(existing);
      }
      // Reciprocal cross-route mutual exclusion inside the ledger transaction:
      // Refuse queueing an external payout if this order already committed an internal debit
      // OR if its explicit hosted order hold was already released!
      const committedInternal = state.committedInternalOrders[input.orderId];
      const existingInternalJournal = state.journal.find(
        (e) => e.kind === 'order_payable_commit' && e.referenceId.startsWith(`${input.orderId}:`),
      );
      if (committedInternal || existingInternalJournal) {
        throw new Error(
          `HOSTED_PILOT_CONFLICTING_SETTLEMENT: Order ${input.orderId} already has a committed internal debit; refusing external payout queue.`,
        );
      }
      const hold = state.orderHolds[input.orderId];
      if (hold && hold.status === 'released') {
        throw new Error(
          `HOSTED_PILOT_HOLD_RELEASED: Hold for order ${input.orderId} was already released; refusing external payout queue.`,
        );
      }
      const rec: HostedExternalPayoutRecord = {
        payoutId,
        orderId: input.orderId,
        ownerDid: input.ownerDid,
        destinationAddress: input.destinationAddress.trim(),
        amountAtomic: input.amountAtomic,
        feePayer: input.feePayer,
        reservedFeeAtomic: input.reservedFeeAtomic,
        maxBuyerFeeAtomic: input.maxBuyerFeeAtomic,
        status: 'pending_payout',
        requestedAt: new Date().toISOString(),
      };
      state.externalPayouts[payoutId] = rec;
      return structuredClone(rec);
    });
  }

  markExternalPayoutBroadcast(
    payoutId: string,
    patch: { nonce?: string; payoutTxHash?: string },
  ): HostedExternalPayoutRecord {
    this.assertPilotActive();
    return this.backend.runTx((state) => {
      const rec = state.externalPayouts[payoutId];
      if (!rec || (rec.status !== 'pending_payout' && rec.status !== 'broadcasting')) {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.PAYOUT_NOT_FOUND}: Pending external payout "${payoutId}" not found.`);
      }
      rec.status = 'broadcasting';
      if (patch.nonce) rec.nonce = patch.nonce;
      if (patch.payoutTxHash) rec.payoutTxHash = patch.payoutTxHash;
      rec.broadcastAt = rec.broadcastAt ?? new Date().toISOString();
      return structuredClone(rec);
    });
  }

  /** Atomically posts the external payout journal debit AND marks the payout record `settled` in ONE ledger transaction. */
  finalizeExternalPayout(payoutId: string, payoutTxHash: string, actualFeeAtomic: string): HostedExternalPayoutRecord {
    this.assertPilotActive();
    const actualFee = assertNonNegativeAtomic(actualFeeAtomic);
    return this.backend.runTx((state) => {
      const rec = state.externalPayouts[payoutId];
      if (!rec) {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.PAYOUT_NOT_FOUND}: External payout "${payoutId}" not found.`);
      }
      if (rec.status === 'settled') return structuredClone(rec);
      const hold = state.orderHolds[rec.orderId];
      const effectiveMaxBuyerFee =
        rec.feePayer === 'buyer'
          ? rec.maxBuyerFeeAtomic !== undefined
            ? assertNonNegativeAtomic(rec.maxBuyerFeeAtomic)
            : hold
              ? BigInt(hold.feeReserveAtomic)
              : BigInt(rec.reservedFeeAtomic || '0')
          : 0n;
      const posted = this.commitExternalHostedOrderPayoutInTx(state, {
        ownerDid: rec.ownerDid,
        orderId: rec.orderId,
        amountAtomic: rec.amountAtomic,
        actualFeeAtomic: actualFee.toString(),
        feePayer: rec.feePayer,
        payoutTxHash,
        maxBuyerFeeAtomic: rec.feePayer === 'buyer' ? effectiveMaxBuyerFee.toString() : '0',
      });
      rec.status = 'settled';
      rec.payoutTxHash = payoutTxHash;
      rec.actualFeeAtomic = actualFee.toString();
      rec.buyerChargedFeeAtomic = posted.buyerChargedFeeAtomic;
      rec.operatorFeeExcessAtomic = posted.operatorFeeExpenseAtomic;
      rec.settledAt = new Date().toISOString();
      return structuredClone(rec);
    });
  }

  /** Reconciles an on-chain rejected seller payout atomically, returning unpaid principal to `seller_payable` and recording actual chain fee. */
  reconcileRejectedSellerPayout(payoutId: string, actualFeeAtomic: string): HostedSellerPayoutRecord {
    this.assertPilotActive();
    const actualFee = assertNonNegativeAtomic(actualFeeAtomic);
    return this.backend.runTx((state) => {
      const rec = state.sellerPayouts[payoutId];
      if (!rec || rec.status !== 'broadcasting') {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.PAYOUT_NOT_FOUND}: Broadcasting seller payout "${payoutId}" not found.`);
      }
      const totalPending = BigInt(rec.amountAtomic) + BigInt(rec.reservedFeeAtomic || '0');
      const legs: DoubleEntryLeg[] = [
        { account: `seller_payout_pending:${payoutId}`, direction: 'debit', amountAtomic: totalPending.toString() },
      ];
      if (rec.feePayer === 'buyer' && actualFee > 0n) {
        const feeTaken = actualFee <= totalPending ? actualFee : totalPending;
        legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: feeTaken.toString() });
        if (totalPending > feeTaken) {
          legs.push({
            account: `seller_payable:${rec.sellerDid}`,
            direction: 'credit',
            amountAtomic: (totalPending - feeTaken).toString(),
          });
        }
      } else {
        legs.push({ account: `seller_payable:${rec.sellerDid}`, direction: 'credit', amountAtomic: totalPending.toString() });
        if (actualFee > 0n) {
          legs.push({ account: 'operator_fee_expense', direction: 'debit', amountAtomic: actualFee.toString() });
          legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: actualFee.toString() });
        }
      }
      this.postBalancedEntryInTx(state, 'seller_payout_cancelled', `${payoutId}:rejected`, legs);
      rec.status = 'rejected';
      rec.actualFeeAtomic = actualFee.toString();
      rec.settledAt = new Date().toISOString();
      return structuredClone(rec);
    });
  }

  reconcileRejectedExternalPayout(payoutId: string, actualFeeAtomic: string): HostedExternalPayoutRecord {
    this.assertPilotActive();
    const actualFee = assertNonNegativeAtomic(actualFeeAtomic);
    return this.backend.runTx((state) => {
      const rec = state.externalPayouts[payoutId];
      if (!rec || rec.status !== 'broadcasting') {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.PAYOUT_NOT_FOUND}: Broadcasting external payout "${payoutId}" not found.`);
      }
      const hold = state.orderHolds[rec.orderId];
      let buyerChargedFee = 0n;
      let operatorExcess = actualFee;
      if (hold && hold.status === 'active') {
        const totalHold = BigInt(hold.purchaseAtomic) + BigInt(hold.feeReserveAtomic);
        hold.status = 'released';
        hold.updatedAt = new Date().toISOString();
        const legs: DoubleEntryLeg[] = [
          { account: `order_hold:${rec.orderId}`, direction: 'debit', amountAtomic: totalHold.toString() },
        ];
        if (rec.feePayer === 'buyer' && actualFee > 0n) {
          // Enforce signed buyer fee ceiling even on rejected transfers; missing ceiling caps at feeReserveAtomic (never unlimited!)
          const buyerCap =
            rec.maxBuyerFeeAtomic !== undefined
              ? assertNonNegativeAtomic(rec.maxBuyerFeeAtomic)
              : BigInt(hold.feeReserveAtomic);
          const capped = actualFee <= buyerCap ? actualFee : buyerCap;
          buyerChargedFee = capped <= totalHold ? capped : totalHold;
          operatorExcess = actualFee - buyerChargedFee;
          if (operatorExcess > 0n) {
            legs.push({ account: 'operator_fee_expense', direction: 'debit', amountAtomic: operatorExcess.toString() });
          }
          legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: actualFee.toString() });
          if (totalHold > buyerChargedFee) {
            legs.push({
              account: `user_available:${rec.ownerDid}`,
              direction: 'credit',
              amountAtomic: (totalHold - buyerChargedFee).toString(),
            });
          }
        } else {
          buyerChargedFee = 0n;
          operatorExcess = actualFee;
          legs.push({ account: `user_available:${rec.ownerDid}`, direction: 'credit', amountAtomic: totalHold.toString() });
          if (actualFee > 0n) {
            legs.push({ account: 'operator_fee_expense', direction: 'debit', amountAtomic: actualFee.toString() });
            legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: actualFee.toString() });
          }
        }
        this.postBalancedEntryInTx(state, 'order_release', `${rec.orderId}:rejected`, legs);
      }
      rec.status = 'rejected';
      rec.actualFeeAtomic = actualFee.toString();
      rec.buyerChargedFeeAtomic = buyerChargedFee.toString();
      rec.operatorFeeExcessAtomic = operatorExcess.toString();
      rec.settledAt = new Date().toISOString();
      return structuredClone(rec);
    });
  }

  /**
   * Releases an UNSENDED queued external merchant payout hold ONCE when its Spend Control
   * policy/order becomes permanently non-payable (e.g. policy version rotated or budget expired)
   * BEFORE any transfer was ever signed or broadcast!
   * Strictly refuses if status !== 'pending_payout' or if a nonce/txHash already exists.
   */
  cancelUnsentExternalPayout(payoutId: string, reason = 'Cancelled before broadcast'): HostedExternalPayoutRecord {
    this.assertPilotActive();
    return this.backend.runTx((state) => {
      const rec = state.externalPayouts[payoutId];
      if (!rec) {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.PAYOUT_NOT_FOUND}: External payout "${payoutId}" not found.`);
      }
      if (rec.status === 'cancelled') {
        return structuredClone(rec);
      }
      if (rec.status !== 'pending_payout' || rec.payoutTxHash || rec.nonce) {
        throw new Error(
          `${HOSTED_PILOT_ERROR_CODES.INVALID_STATE}: Refusing to cancel external payout "${payoutId}" (status=${rec.status}, txHash=${rec.payoutTxHash || 'none'}, nonce=${rec.nonce || 'none'}); reconcile on-chain first.`,
        );
      }
      const hold = state.orderHolds[rec.orderId];
      if (hold && hold.status === 'active') {
        const totalHold = BigInt(hold.purchaseAtomic) + BigInt(hold.feeReserveAtomic);
        hold.status = 'released';
        hold.updatedAt = new Date().toISOString();
        this.postBalancedEntryInTx(state, 'order_release', `${rec.orderId}:cancelled_unsent`, [
          { account: `order_hold:${rec.orderId}`, direction: 'debit', amountAtomic: totalHold.toString() },
          { account: `user_available:${rec.ownerDid}`, direction: 'credit', amountAtomic: totalHold.toString() },
        ]);
      }
      rec.status = 'cancelled';
      rec.cancelReason = reason;
      rec.settledAt = new Date().toISOString();
      return structuredClone(rec);
    });
  }

  reconcileRejectedWithdrawal(withdrawalId: string, actualFeeAtomic: string): HostedWithdrawalRecord {
    this.assertPilotActive();
    const actualFee = assertNonNegativeAtomic(actualFeeAtomic);
    return this.backend.runTx((state) => {
      const rec = state.withdrawals[withdrawalId];
      if (!rec || rec.status !== 'broadcasting') {
        throw new Error(`${HOSTED_PILOT_ERROR_CODES.WITHDRAWAL_NOT_FOUND}: Broadcasting withdrawal "${withdrawalId}" not found.`);
      }
      const totalPending = BigInt(rec.amountAtomic) + BigInt(rec.reservedFeeAtomic || '0');
      const legs: DoubleEntryLeg[] = [
        { account: `withdrawal_pending:${withdrawalId}`, direction: 'debit', amountAtomic: totalPending.toString() },
      ];
      if (rec.feePayer === 'buyer' && actualFee > 0n) {
        const feeTaken = actualFee <= totalPending ? actualFee : totalPending;
        legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: feeTaken.toString() });
        if (totalPending > feeTaken) {
          legs.push({
            account: `user_available:${rec.ownerDid}`,
            direction: 'credit',
            amountAtomic: (totalPending - feeTaken).toString(),
          });
        }
      } else {
        legs.push({ account: `user_available:${rec.ownerDid}`, direction: 'credit', amountAtomic: totalPending.toString() });
        if (actualFee > 0n) {
          legs.push({ account: 'operator_fee_expense', direction: 'debit', amountAtomic: actualFee.toString() });
          legs.push({ account: 'treasury_control', direction: 'credit', amountAtomic: actualFee.toString() });
        }
      }
      this.postBalancedEntryInTx(state, 'withdrawal_cancelled', `${withdrawalId}:rejected`, legs);
      rec.status = 'rejected';
      rec.actualFeeAtomic = actualFee.toString();
      rec.settledAt = new Date().toISOString();
      return structuredClone(rec);
    });
  }

  listExternalPayouts(ownerDid?: string): HostedExternalPayoutRecord[] {
    const state = this.backend.readSnapshot();
    return Object.values(state.externalPayouts)
      .filter((p) => !ownerDid || p.ownerDid === ownerDid)
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  }

  listSellerPayouts(sellerDid?: string): HostedSellerPayoutRecord[] {
    const state = this.backend.readSnapshot();
    return Object.values(state.sellerPayouts)
      .filter((p) => !sellerDid || p.sellerDid === sellerDid)
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  }

  listUnmatchedDeposits(): HostedUnmatchedDepositRecord[] {
    const state = this.backend.readSnapshot();
    return Object.values(state.unmatchedDeposits).sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
  }

  listJournalEntries(limit = 50): HostedJournalEntry[] {
    const state = this.backend.readSnapshot();
    return state.journal.slice(-limit).reverse();
  }

  getScannerCheckpoint(): { lastScannedFinalizedHeight: bigint; lastScannedTxId?: string } {
    const state = this.backend.readSnapshot();
    return {
      lastScannedFinalizedHeight: BigInt(state.lastScannedFinalizedHeight || '0'),
      lastScannedTxId: state.lastScannedTxId,
    };
  }

  /**
   * Strict exact-match deposit owner resolution with Concordium alias consistency.
   * Quarantines conflicting memo-vs-sender transfers and ambiguous matches instead of guessing.
   */
  resolveDepositOwnerStrict(input: { senderAddress?: string; memoUtf8?: string }): {
    ownerDid: string | null;
    quarantineReason?: string;
  } {
    const state = this.backend.readSnapshot();
    const memo = input.memoUtf8?.trim() || '';
    const sender = input.senderAddress?.trim() || '';

    const isSameOrAlias = (a: string, b: string): boolean => {
      if (a === b) return true;
      try {
        return AccountAddress.isAlias(AccountAddress.fromBase58(a), AccountAddress.fromBase58(b));
      } catch {
        return false;
      }
    };

    const senderOwners: string[] = [];
    if (sender) {
      for (const [ownerDid, pinned] of Object.entries(state.pinnedOwnerOrigins)) {
        if (isSameOrAlias(pinned, sender)) senderOwners.push(ownerDid);
      }
    }

    const memoOwners: string[] = [];
    if (memo) {
      for (const binding of Object.values(state.depositBindings)) {
        if (memo.includes(binding.depositMemoCode)) {
          memoOwners.push(binding.ownerDid);
        }
      }
    }

    if (memoOwners.length > 1) {
      return { ownerDid: null, quarantineReason: 'DEPOSIT_MEMO_AMBIGUOUS' };
    }

    if (memoOwners.length === 1) {
      const memoOwner = memoOwners[0]!;
      const pinnedForMemoOwner = state.pinnedOwnerOrigins[memoOwner];
      if (sender) {
        const foreignOwner = senderOwners.find((o) => o !== memoOwner);
        if (foreignOwner) {
          return { ownerDid: null, quarantineReason: 'DEPOSIT_MEMO_SENDER_CONFLICT' };
        }
        if (pinnedForMemoOwner && !isSameOrAlias(pinnedForMemoOwner, sender)) {
          return { ownerDid: null, quarantineReason: 'DEPOSIT_SENDER_MISMATCH' };
        }
      }
      return { ownerDid: memoOwner };
    }

    if (senderOwners.length === 1) {
      return { ownerDid: senderOwners[0]! };
    }
    if (senderOwners.length > 1) {
      return { ownerDid: null, quarantineReason: 'DEPOSIT_SENDER_ALIAS_AMBIGUOUS' };
    }
    return { ownerDid: null, quarantineReason: memo ? 'DEPOSIT_UNKNOWN_MEMO' : 'DEPOSIT_UNATTRIBUTED' };
  }

  /** Backward-compatible convenience wrapper returning matched ownerDid or null. */
  resolveDepositOwner(input: { senderAddress?: string; memoUtf8?: string }): string | null {
    return this.resolveDepositOwnerStrict(input).ownerDid;
  }

  hasProcessedDeposit(txHash: string): boolean {
    const state = this.backend.readSnapshot();
    const norm = txHash.trim().toLowerCase();
    return state.creditedDepositTxHashes.includes(norm) || Boolean(state.unmatchedDeposits[norm]);
  }

  /**
   * Verifies accounting identity:
   * `treasury_control + operator_fee_expense == sum(all liability/user/seller/pending/unmatched accounts)`.
   */
  verifyLedgerConservation(): {
    balanced: boolean;
    treasuryAtomic: string;
    operatorFeeExpenseAtomic: string;
    liabilitiesAtomic: string;
  } {
    const state = this.backend.readSnapshot();
    const treasury = this.getBalanceFromState(state, 'treasury_control');
    const operatorFeeExpense = this.getBalanceFromState(state, 'operator_fee_expense');
    let liabilities = 0n;
    for (const [acct, valStr] of Object.entries(state.balances)) {
      if (isAssetOrExpenseAccount(acct)) continue;
      liabilities += BigInt(valStr || '0');
    }
    return {
      balanced: treasury + operatorFeeExpense === liabilities,
      treasuryAtomic: treasury.toString(),
      operatorFeeExpenseAtomic: operatorFeeExpense.toString(),
      liabilitiesAtomic: liabilities.toString(),
    };
  }

  /**
   * Reconciles all controlled liabilities against the live finalized on-chain Concordium treasury balance.
   */
  reconcileAgainstOnChainTreasury(onChainFinalizedBalanceAtomic: bigint): {
    solvent: boolean;
    ledgerBalanced: boolean;
    onChainFinalizedAtomic: string;
    ledgerTreasuryControlAtomic: string;
    totalLiabilitiesAtomic: string;
    operatorFeeExpenseAtomic: string;
    surplusOrDeficitAtomic: string;
  } {
    const cons = this.verifyLedgerConservation();
    const liabilities = BigInt(cons.liabilitiesAtomic);
    const surplus = onChainFinalizedBalanceAtomic - liabilities;
    return {
      solvent: onChainFinalizedBalanceAtomic >= liabilities,
      ledgerBalanced: cons.balanced,
      onChainFinalizedAtomic: onChainFinalizedBalanceAtomic.toString(),
      ledgerTreasuryControlAtomic: cons.treasuryAtomic,
      totalLiabilitiesAtomic: cons.liabilitiesAtomic,
      operatorFeeExpenseAtomic: cons.operatorFeeExpenseAtomic,
      surplusOrDeficitAtomic: surplus.toString(),
    };
  }
}

export interface DepositScanResult {
  scannedCount: number;
  creditedCount: number;
  unmatchedCount: number;
  skippedCount: number;
  lastScannedFinalizedHeight: string;
  lastScannedTxId?: string;
  creditedTxHashes: string[];
  unmatchedTxHashes: string[];
}

/**
 * Resumable Concordium finalized-transfer deposit scanner for `HostedAllowancePilotLedger`.
 * Polls `/v3/accTransactions/<treasury>` forward from the persisted transaction ID checkpoint,
 * verifies finalized incoming transfers to the exact configured treasury, credits matched owners once,
 * routes unrecognized deposits to `unmatched_deposits`, and advances the checkpoint atomically.
 */
export class ConcordiumDepositScanner {
  private readonly ledger: HostedAllowancePilotLedger;
  private readonly readerOpts: ConcordiumChainReaderOptions;
  private readonly fetchTxFn?: (
    fromId?: string,
  ) => Promise<{ count: number; transactions: ConcordiumAccountTransactionRecord[] }>;

  constructor(options: {
    ledger: HostedAllowancePilotLedger;
    readerOpts?: ConcordiumChainReaderOptions;
    fetchTransactionsFn?: (
      fromId?: string,
    ) => Promise<{ count: number; transactions: ConcordiumAccountTransactionRecord[] }>;
  }) {
    this.ledger = options.ledger;
    this.readerOpts = options.readerOpts ?? {};
    this.fetchTxFn = options.fetchTransactionsFn;
  }

  async scanOnce(maxPages = 5): Promise<DepositScanResult> {
    this.ledger.assertPilotActive();
    const treasury = this.ledger.configuredTreasuryAddress;
    const network = this.ledger.configuredNetwork;

    let scannedCount = 0;
    let creditedCount = 0;
    let unmatchedCount = 0;
    let skippedCount = 0;
    const creditedTxHashes: string[] = [];
    const unmatchedTxHashes: string[] = [];

    for (let page = 0; page < maxPages; page++) {
      const cp = this.ledger.getScannerCheckpoint();
      const batch = this.fetchTxFn
        ? await this.fetchTxFn(cp.lastScannedTxId)
        : await fetchConcordiumAccountTransactions(network, treasury, {
            ...this.readerOpts,
            fromId: cp.lastScannedTxId,
            order: 'ascending',
            limit: 100,
          });

      if (!batch.transactions.length) break;

      let progressed = false;
      for (const tx of batch.transactions) {
        // wallet-proxy `?from=<id>` is inclusive on some versions; skip already-seen checkpoint ID cleanly
        if (cp.lastScannedTxId && tx.id === cp.lastScannedTxId) continue;
        progressed = true;
        scannedCount += 1;

        const isIncomingTransfer =
          tx.outcome === 'success' &&
          (tx.type === 'transfer' || tx.type === 'transferWithMemo') &&
          tx.transferDestination === treasury &&
          tx.transferSource &&
          tx.transferSource !== treasury &&
          tx.transferAmountAtomic &&
          /^\d+$/.test(tx.transferAmountAtomic) &&
          BigInt(tx.transferAmountAtomic) > 0n;

        if (!isIncomingTransfer) {
          this.ledger.advanceScannerCheckpoint(tx.blockHeight, tx.id);
          skippedCount += 1;
          continue;
        }

        if (this.ledger.hasProcessedDeposit(tx.transactionHash)) {
          this.ledger.advanceScannerCheckpoint(tx.blockHeight, tx.id);
          skippedCount += 1;
          continue;
        }

        const resolved = this.ledger.resolveDepositOwnerStrict({
          senderAddress: tx.transferSource,
          memoUtf8: tx.memoUtf8,
        });

        if (resolved.ownerDid) {
          this.ledger.creditFinalizedDeposit({
            ownerDid: resolved.ownerDid,
            senderAddress: tx.transferSource!,
            recipientAddress: tx.transferDestination!,
            amountAtomic: tx.transferAmountAtomic!,
            txHash: tx.transactionHash,
            finalizedBlockHeight: tx.blockHeight,
            finalized: true,
            txId: tx.id,
          });
          creditedCount += 1;
          creditedTxHashes.push(tx.transactionHash);
        } else {
          this.ledger.recordUnmatchedDeposit({
            senderAddress: tx.transferSource!,
            recipientAddress: tx.transferDestination!,
            amountAtomic: tx.transferAmountAtomic!,
            txHash: tx.transactionHash,
            finalizedBlockHeight: tx.blockHeight,
            finalized: true,
            memoUtf8: tx.memoUtf8,
            quarantineReason: resolved.quarantineReason,
            txId: tx.id,
          });
          unmatchedCount += 1;
          unmatchedTxHashes.push(tx.transactionHash);
        }
      }

      if (!progressed || batch.transactions.length < 100) break;
    }

    const finalCp = this.ledger.getScannerCheckpoint();
    return {
      scannedCount,
      creditedCount,
      unmatchedCount,
      skippedCount,
      lastScannedFinalizedHeight: finalCp.lastScannedFinalizedHeight.toString(),
      lastScannedTxId: finalCp.lastScannedTxId,
      creditedTxHashes,
      unmatchedTxHashes,
    };
  }
}
