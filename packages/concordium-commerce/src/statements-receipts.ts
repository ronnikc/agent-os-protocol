// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Chain-derived agent spend statements and deterministic memo-hash payment
 * receipts for verifiable x402 accounting across restarts.
 */

import { createHash } from 'node:crypto';
import { AccountAddress, type BlockItemSummary } from '@concordium/web-sdk';
import {
  CONCORDIUM_MAINNET_CAIP2,
  CONCORDIUM_TESTNET_CAIP2,
} from '@x402/concordium';
import type { ConcordiumCaip2Network } from './facilitator.js';
import { verifyFinalizedTransferSummary } from './plt.js';
import type { SellerIdentityReport } from './proof-policy.js';

export interface PaymentReceipt {
  version: 1;
  resource: string;
  payTo: string;
  asset: string;
  amount: string;
  network: ConcordiumCaip2Network;
  taskId?: string;
  /** Optional SHA-256 hex payload_digest of the operator-signed DecisionReceipt approving this payment. */
  decisionReceiptDigest?: string;
  issuedAt: string;
  nonce: string;
}

export interface ReceiptVerificationResult {
  valid: boolean;
  receiptHash: string;
  reason?: string;
}

export interface ChainTransferEntry {
  timestamp: string;
  txHash: string;
  network: ConcordiumCaip2Network;
  asset: string;
  amount: string;
  payer: string;
  payTo: string;
  sponsor?: string;
  feeMicroCcd?: string;
  memoHex?: string;
}

export interface SpendStatementPayeeSummary {
  payTo: string;
  totalsByAsset: Record<string, string>;
  paymentCount: number;
  identity?: SellerIdentityReport;
}

export interface AgentSpendStatement {
  account: string;
  generatedAt: string;
  paymentCount: number;
  totalsByAsset: Record<string, string>;
  payees: SpendStatementPayeeSummary[];
  payments: ChainTransferEntry[];
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.keys(item as Record<string, unknown>)
          .sort()
          .map((k) => [k, (item as Record<string, unknown>)[k]]),
      );
    }
    return item;
  });
}

export function validatePaymentReceipt(receipt: PaymentReceipt): void {
  if (!receipt || receipt.version !== 1) {
    throw new Error('Unsupported payment receipt version');
  }
  if (![CONCORDIUM_MAINNET_CAIP2, CONCORDIUM_TESTNET_CAIP2].includes(receipt.network)) {
    throw new Error('Unsupported Concordium network in receipt');
  }
  if (!receipt.resource || typeof receipt.resource !== 'string') {
    throw new Error('Receipt resource is required');
  }
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,31}$/.test(receipt.asset)) {
    throw new Error('Invalid receipt asset');
  }
  if (!/^[1-9][0-9]{0,19}$/.test(receipt.amount)) {
    throw new Error('Invalid receipt amount');
  }
  if (!receipt.nonce || receipt.nonce.length > 128) {
    throw new Error('Invalid receipt nonce');
  }
  if (
    receipt.decisionReceiptDigest !== undefined &&
    !/^[a-f0-9]{64}$/.test(receipt.decisionReceiptDigest)
  ) {
    throw new Error('Invalid receipt decisionReceiptDigest (expected 64-char lowercase hex)');
  }
  AccountAddress.fromBase58(receipt.payTo);
}

/**
 * Produces the canonical JSON representation of a PaymentReceipt.
 */
export function canonicalReceiptJson(receipt: PaymentReceipt): string {
  validatePaymentReceipt(receipt);
  return stableStringify({
    version: receipt.version,
    resource: receipt.resource,
    payTo: AccountAddress.fromBase58(receipt.payTo).address,
    asset: receipt.asset,
    amount: receipt.amount,
    network: receipt.network,
    ...(receipt.taskId ? { taskId: receipt.taskId } : {}),
    ...(receipt.decisionReceiptDigest
      ? { decisionReceiptDigest: receipt.decisionReceiptDigest }
      : {}),
    issuedAt: receipt.issuedAt,
    nonce: receipt.nonce,
  });
}

/**
 * Computes the deterministic 32-byte lowercase hex SHA-256 memo hash for a PaymentReceipt.
 * Include this digest in a Concordium `TransferWithMemo` or PLT transfer memo to bind the
 * on-chain payment to the exact resource/task receipt without leaking details on chain.
 */
export function hashPaymentReceipt(receipt: PaymentReceipt): string {
  return createHash('sha256').update(canonicalReceiptJson(receipt), 'utf8').digest('hex');
}

/**
 * Cryptographically verifies that a finalized Concordium transaction summary paid the exact
 * amount, asset, and payee described by `receipt`, and carries `hashPaymentReceipt(receipt)`
 * in its on-chain memo.
 */
export function verifyPaymentReceiptOnChain(
  receipt: PaymentReceipt,
  expectedPayer: string,
  expectedSponsor: string,
  summary: BlockItemSummary | null | undefined,
): ReceiptVerificationResult {
  let receiptHash: string;
  try {
    receiptHash = hashPaymentReceipt(receipt);
  } catch (err) {
    return { valid: false, receiptHash: '', reason: (err as Error).message };
  }

  const matched = verifyFinalizedTransferSummary(summary, {
    payer: expectedPayer,
    recipient: receipt.payTo,
    sponsor: expectedSponsor,
    asset: receipt.asset,
    amount: receipt.amount,
    memoHex: receiptHash,
  });

  if (!matched) {
    return {
      valid: false,
      receiptHash,
      reason: 'transaction_does_not_match_receipt_or_memo_hash',
    };
  }

  return { valid: true, receiptHash };
}

function addBigIntString(current: string | undefined, delta: string): string {
  return (BigInt(current ?? '0') + BigInt(delta)).toString();
}

/**
 * Aggregates transfers paid by `account` (grouping Concordium aliases of the same account)
 * into a structured spend statement with per-asset totals and optional live Concordium
 * identity annotations per payee.
 */
export async function buildSpendStatement(
  account: string,
  transfers: readonly ChainTransferEntry[],
  options: {
    resolvePayeeIdentity?: (payTo: string) => Promise<SellerIdentityReport | undefined>;
    now?: () => Date;
  } = {},
): Promise<AgentSpendStatement> {
  const target = AccountAddress.fromBase58(account);
  const matched: ChainTransferEntry[] = [];
  const totalsByAsset: Record<string, string> = {};
  const byPayee = new Map<string, { payTo: string; totalsByAsset: Record<string, string>; paymentCount: number }>();

  for (const tx of transfers) {
    let payerAddr: AccountAddress.Type;
    let payeeAddr: AccountAddress.Type;
    try {
      payerAddr = AccountAddress.fromBase58(tx.payer);
      payeeAddr = AccountAddress.fromBase58(tx.payTo);
    } catch {
      continue;
    }
    if (!AccountAddress.isAlias(payerAddr, target)) continue;
    if (!/^[0-9]+$/.test(tx.amount)) continue;

    matched.push(tx);
    totalsByAsset[tx.asset] = addBigIntString(totalsByAsset[tx.asset], tx.amount);

    const payeeKey = Buffer.from(AccountAddress.toBuffer(payeeAddr)).subarray(0, 29).toString('hex');
    const existing = byPayee.get(payeeKey) ?? {
      payTo: payeeAddr.address,
      totalsByAsset: {},
      paymentCount: 0,
    };
    existing.paymentCount += 1;
    existing.totalsByAsset[tx.asset] = addBigIntString(existing.totalsByAsset[tx.asset], tx.amount);
    byPayee.set(payeeKey, existing);
  }

  const payees: SpendStatementPayeeSummary[] = [];
  for (const entry of byPayee.values()) {
    let identity: SellerIdentityReport | undefined;
    if (options.resolvePayeeIdentity) {
      try {
        identity = await options.resolvePayeeIdentity(entry.payTo);
      } catch {
        identity = undefined;
      }
    }
    payees.push({
      ...entry,
      ...(identity ? { identity } : {}),
    });
  }

  matched.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  return {
    account: target.address,
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
    paymentCount: matched.length,
    totalsByAsset,
    payees,
    payments: matched,
  };
}
