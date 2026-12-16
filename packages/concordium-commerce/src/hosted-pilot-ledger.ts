// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Feature-Flagged Hosted Allowance Pilot Double-Entry Ledger
 * (`@agent-os-protocol/concordium-commerce`, Phase 36 Sprint 3 / v5.0.0).
 *
 * CRITICAL PRODUCTION SAFEGUARDS:
 *  - STRICTLY OFF BY DEFAULT (`AGENT_OS_HOSTED_ALLOWANCE_PILOT_ENABLED === '1'` required).
 *  - Requires explicit `AGENT_OS_ALLOWANCE_TREASURY_CCD` (ZERO fallback treasury address ever!).
 *  - Double-entry append-only journal: every transaction must balance (`sum(debits) === sum(credits)`).
 *  - Resumable finalized-block deposit scanner: ONLY finalized on-chain transfers are credited,
 *    deduplicated strictly by `txHash`, never double-credited across restarts.
 *  - Pinned-origin withdrawal exit controls: withdrawals are strictly restricted to the owner's
 *    pinned originating Concordium account (`WITHDRAWAL_DESTINATION_NOT_PINNED`), never allowing
 *    arbitrary third-party payout addresses or negative available balances.
 *  - Internal seller payables are tracked separately from direct on-chain settlements.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { AccountAddress } from '@concordium/web-sdk';

export const HOSTED_PILOT_ERROR_CODES = {
  PILOT_DISABLED: 'HOSTED_PILOT_DISABLED',
  TREASURY_UNCONFIGURED: 'HOSTED_TREASURY_UNCONFIGURED',
  TREASURY_INVALID: 'HOSTED_TREASURY_INVALID',
  LEDGER_IMBALANCE: 'HOSTED_LEDGER_IMBALANCE',
  DEPOSIT_NOT_FINALIZED: 'HOSTED_DEPOSIT_NOT_FINALIZED',
  DEPOSIT_ALREADY_CREDITED: 'HOSTED_DEPOSIT_ALREADY_CREDITED',
  DEPOSIT_RECIPIENT_MISMATCH: 'HOSTED_DEPOSIT_RECIPIENT_MISMATCH',
  INSUFFICIENT_AVAILABLE_BALANCE: 'HOSTED_INSUFFICIENT_AVAILABLE_BALANCE',
  WITHDRAWAL_DESTINATION_NOT_PINNED: 'HOSTED_WITHDRAWAL_DESTINATION_NOT_PINNED',
  WITHDRAWAL_NOT_FOUND: 'HOSTED_WITHDRAWAL_NOT_FOUND',
  INVALID_AMOUNT: 'HOSTED_INVALID_AMOUNT',
} as const;

export interface HostedPilotConfig {
  /** Must be explicitly `true` (e.g. `process.env.AGENT_OS_HOSTED_ALLOWANCE_PILOT_ENABLED === '1'`). */
  enabled: boolean;
  /** Explicit Concordium treasury account address (ZERO fallback default allowed!). */
  treasuryAddress?: string;
  network: 'ccd:mainnet' | 'ccd:testnet';
  persistPath?: string;
}

export interface DoubleEntryLeg {
  account: string;
  direction: 'debit' | 'credit';
  amountAtomic: string;
}

export interface HostedJournalEntry {
  entryId: string;
  kind: 'deposit_finalized' | 'order_hold' | 'order_release' | 'order_payable_commit' | 'withdrawal_request' | 'withdrawal_settled';
  referenceId: string;
  legs: DoubleEntryLeg[];
  createdAt: string;
  entryDigest: string;
}

export interface HostedWithdrawalRecord {
  withdrawalId: string;
  ownerDid: string;
  pinnedDestinationAddress: string;
  amountAtomic: string;
  status: 'pending_payout' | 'settled';
  payoutTxHash?: string;
  requestedAt: string;
  settledAt?: string;
}

interface PersistedHostedPilotState {
  schema: 'agent-os-hosted-pilot-ledger/v1';
  lastScannedFinalizedHeight: string;
  creditedDepositTxHashes: string[];
  pinnedOwnerOrigins: Record<string, string>; // ownerDid -> pinned Concordium address
  balances: Record<string, string>; // account key -> atomic integer string
  journal: HostedJournalEntry[];
  withdrawals: Record<string, HostedWithdrawalRecord>;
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

export class HostedAllowancePilotLedger {
  private readonly enabled: boolean;
  private readonly treasuryAddress: string;
  private readonly network: 'ccd:mainnet' | 'ccd:testnet';
  private readonly persistPath?: string;

  private lastScannedFinalizedHeight = 0n;
  private creditedDepositTxHashes = new Set<string>();
  private pinnedOwnerOrigins = new Map<string, string>();
  private balances = new Map<string, bigint>();
  private journal: HostedJournalEntry[] = [];
  private withdrawals = new Map<string, HostedWithdrawalRecord>();

  constructor(config: HostedPilotConfig) {
    this.enabled = config.enabled === true;
    this.network = config.network;
    this.persistPath = config.persistPath;
    this.treasuryAddress = (config.treasuryAddress || '').trim();
    this.loadFromDisk();
  }

  /**
   * Fails closed unless pilot flag is explicitly enabled AND a valid non-fallback treasury address is configured.
   */
  assertPilotActive(): void {
    if (!this.enabled) {
      throw new Error(
        `${HOSTED_PILOT_ERROR_CODES.PILOT_DISABLED}: Hosted pooled allowance pilot is OFF by default. Enable AGENT_OS_HOSTED_ALLOWANCE_PILOT_ENABLED=1 only for gated pilot environments.`,
      );
    }
    if (!this.treasuryAddress) {
      throw new Error(
        `${HOSTED_PILOT_ERROR_CODES.TREASURY_UNCONFIGURED}: Explicit AGENT_OS_ALLOWANCE_TREASURY_CCD is mandatory when Hosted Pilot is enabled (zero fallback address permitted).`,
      );
    }
    if (!isValidConcordiumAddressStrict(this.treasuryAddress)) {
      throw new Error(
        `${HOSTED_PILOT_ERROR_CODES.TREASURY_INVALID}: Configured AGENT_OS_ALLOWANCE_TREASURY_CCD is not a valid Concordium Base58 address.`,
      );
    }
  }

  private getBalance(account: string): bigint {
    return this.balances.get(account) ?? 0n;
  }

  private postBalancedEntry(
    kind: HostedJournalEntry['kind'],
    referenceId: string,
    legs: DoubleEntryLeg[],
  ): HostedJournalEntry {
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
      const cur = this.getBalance(leg.account);
      // Asset/treasury accounts increase on debit; liability/user/seller accounts increase on credit
      const isAssetAcct = leg.account === 'treasury_control';
      const next = isAssetAcct
        ? leg.direction === 'debit'
          ? cur + amt
          : cur - amt
        : leg.direction === 'credit'
          ? cur + amt
          : cur - amt;
      this.balances.set(leg.account, next);
    }

    const createdAt = new Date().toISOString();
    const entryId = `je_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const entryDigest = createHash('sha256')
      .update(JSON.stringify({ entryId, kind, referenceId, legs, createdAt }))
      .digest('hex');
    const entry: HostedJournalEntry = { entryId, kind, referenceId, legs, createdAt, entryDigest };
    this.journal.push(entry);
    this.persist();
    return entry;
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
    if (this.creditedDepositTxHashes.has(txNorm)) {
      throw new Error(`${HOSTED_PILOT_ERROR_CODES.DEPOSIT_ALREADY_CREDITED}: Deposit tx ${txNorm} was already credited.`);
    }
    assertPositiveAtomic(input.amountAtomic);

    if (!this.pinnedOwnerOrigins.has(input.ownerDid)) {
      this.pinnedOwnerOrigins.set(input.ownerDid, input.senderAddress.trim());
    }
    this.creditedDepositTxHashes.add(txNorm);
    if (input.finalizedBlockHeight > this.lastScannedFinalizedHeight) {
      this.lastScannedFinalizedHeight = input.finalizedBlockHeight;
    }

    return this.postBalancedEntry('deposit_finalized', txNorm, [
      { account: 'treasury_control', direction: 'debit', amountAtomic: input.amountAtomic },
      { account: `user_available:${input.ownerDid}`, direction: 'credit', amountAtomic: input.amountAtomic },
    ]);
  }

  /**
   * Reserves & commits an internal hosted allowance payable (`verifiedOnChain: false`) to a seller.
   */
  debitForHostedOrder(input: {
    ownerDid: string;
    sellerDid: string;
    orderId: string;
    amountAtomic: string;
  }): { entry: HostedJournalEntry; internalPaymentId: string } {
    this.assertPilotActive();
    const amt = assertPositiveAtomic(input.amountAtomic);
    const avail = this.getBalance(`user_available:${input.ownerDid}`);
    if (avail < amt) {
      throw new Error(
        `${HOSTED_PILOT_ERROR_CODES.INSUFFICIENT_AVAILABLE_BALANCE}: Available balance (${avail}) < order amount (${amt}).`,
      );
    }
    const internalPaymentId = `hpay_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const entry = this.postBalancedEntry('order_payable_commit', `${input.orderId}:${internalPaymentId}`, [
      { account: `user_available:${input.ownerDid}`, direction: 'debit', amountAtomic: amt.toString() },
      { account: `seller_payable:${input.sellerDid}`, direction: 'credit', amountAtomic: amt.toString() },
    ]);
    return { entry, internalPaymentId };
  }

  /**
   * Pinned-origin withdrawal exit control: ONLY permits withdrawal to the owner's pinned originating Concordium account.
   */
  requestWithdrawal(input: {
    ownerDid: string;
    destinationAddress: string;
    amountAtomic: string;
  }): HostedWithdrawalRecord {
    this.assertPilotActive();
    const amt = assertPositiveAtomic(input.amountAtomic);
    const pinned = this.pinnedOwnerOrigins.get(input.ownerDid);
    if (!pinned || input.destinationAddress.trim() !== pinned) {
      throw new Error(
        `${HOSTED_PILOT_ERROR_CODES.WITHDRAWAL_DESTINATION_NOT_PINNED}: Withdrawals may only return to the owner's pinned originating Concordium address.`,
      );
    }
    const avail = this.getBalance(`user_available:${input.ownerDid}`);
    if (avail < amt) {
      throw new Error(
        `${HOSTED_PILOT_ERROR_CODES.INSUFFICIENT_AVAILABLE_BALANCE}: Available balance (${avail}) < withdrawal amount (${amt}).`,
      );
    }
    const withdrawalId = `wdr_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    this.postBalancedEntry('withdrawal_request', withdrawalId, [
      { account: `user_available:${input.ownerDid}`, direction: 'debit', amountAtomic: amt.toString() },
      { account: `withdrawal_pending:${withdrawalId}`, direction: 'credit', amountAtomic: amt.toString() },
    ]);
    const rec: HostedWithdrawalRecord = {
      withdrawalId,
      ownerDid: input.ownerDid,
      pinnedDestinationAddress: pinned,
      amountAtomic: amt.toString(),
      status: 'pending_payout',
      requestedAt: new Date().toISOString(),
    };
    this.withdrawals.set(withdrawalId, rec);
    this.persist();
    return structuredClone(rec);
  }

  finalizeWithdrawal(withdrawalId: string, payoutTxHash: string): HostedWithdrawalRecord {
    this.assertPilotActive();
    const rec = this.withdrawals.get(withdrawalId);
    if (!rec || rec.status !== 'pending_payout') {
      throw new Error(`${HOSTED_PILOT_ERROR_CODES.WITHDRAWAL_NOT_FOUND}: Pending withdrawal "${withdrawalId}" not found.`);
    }
    this.postBalancedEntry('withdrawal_settled', `${withdrawalId}:${payoutTxHash}`, [
      { account: `withdrawal_pending:${withdrawalId}`, direction: 'debit', amountAtomic: rec.amountAtomic },
      { account: 'treasury_control', direction: 'credit', amountAtomic: rec.amountAtomic },
    ]);
    rec.status = 'settled';
    rec.payoutTxHash = payoutTxHash;
    rec.settledAt = new Date().toISOString();
    this.persist();
    return structuredClone(rec);
  }

  getOwnerBalances(ownerDid: string): {
    availableAtomic: string;
    pinnedOriginAddress: string | null;
    lastScannedFinalizedHeight: string;
    treasuryControlAtomic: string;
    network: string;
  } {
    return {
      availableAtomic: this.getBalance(`user_available:${ownerDid}`).toString(),
      pinnedOriginAddress: this.pinnedOwnerOrigins.get(ownerDid) ?? null,
      lastScannedFinalizedHeight: this.lastScannedFinalizedHeight.toString(),
      treasuryControlAtomic: this.getBalance('treasury_control').toString(),
      network: this.network,
    };
  }

  getSellerPayableAtomic(sellerDid: string): string {
    return this.getBalance(`seller_payable:${sellerDid}`).toString();
  }

  /** Verifies accounting identity: treasury_control == sum(all liability/user/seller/pending accounts). */
  verifyLedgerConservation(): { balanced: boolean; treasuryAtomic: string; liabilitiesAtomic: string } {
    const treasury = this.getBalance('treasury_control');
    let liabilities = 0n;
    for (const [acct, val] of this.balances.entries()) {
      if (acct === 'treasury_control') continue;
      liabilities += val;
    }
    return {
      balanced: treasury === liabilities,
      treasuryAtomic: treasury.toString(),
      liabilitiesAtomic: liabilities.toString(),
    };
  }

  private persist(): void {
    if (!this.persistPath) return;
    mkdirSync(dirname(this.persistPath), { recursive: true });
    const payload: PersistedHostedPilotState = {
      schema: 'agent-os-hosted-pilot-ledger/v1',
      lastScannedFinalizedHeight: this.lastScannedFinalizedHeight.toString(),
      creditedDepositTxHashes: [...this.creditedDepositTxHashes],
      pinnedOwnerOrigins: Object.fromEntries(this.pinnedOwnerOrigins.entries()),
      balances: Object.fromEntries([...this.balances.entries()].map(([k, v]) => [k, v.toString()])),
      journal: this.journal,
      withdrawals: Object.fromEntries(this.withdrawals.entries()),
    };
    const tmp = `${this.persistPath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.persistPath);
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !existsSync(this.persistPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.persistPath, 'utf8')) as PersistedHostedPilotState;
      if (parsed?.schema !== 'agent-os-hosted-pilot-ledger/v1') return;
      this.lastScannedFinalizedHeight = BigInt(parsed.lastScannedFinalizedHeight || '0');
      this.creditedDepositTxHashes = new Set(parsed.creditedDepositTxHashes || []);
      this.pinnedOwnerOrigins = new Map(Object.entries(parsed.pinnedOwnerOrigins || {}));
      this.balances = new Map(Object.entries(parsed.balances || {}).map(([k, v]) => [k, BigInt(v)]));
      this.journal = Array.isArray(parsed.journal) ? parsed.journal : [];
      this.withdrawals = new Map(Object.entries(parsed.withdrawals || {}));
    } catch {
      // ignore corrupted non-existent state
    }
  }
}
