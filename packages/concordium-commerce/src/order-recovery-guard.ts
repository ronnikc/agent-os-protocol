// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 38 Sprint 38.0.7 — Dual-Signer Pre-Dispatch Guard, Persistent Pre-Broadcast
 * Transaction Hash Journal & Orthogonal Order State Projection (`@agent-os-protocol/concordium-commerce`).
 *
 * Grounded in Draft PR #647 live Mainnet findings:
 *  - Validate and unlock BOTH buyer and sponsor signers BEFORE either signs or broadcasts.
 *  - Persist opaque `orderRef` and locally computed deterministic `txHash` BEFORE broadcast.
 *  - Halt on returned-vs-local `txHash` mismatch.
 *  - Never allow a second broadcast when `paymentStatus` is `submitted_uncertain` or `finalized`.
 */

import { createHash } from 'node:crypto';

export type OrthogonalPaymentStatus = 'unpaid' | 'submitted_uncertain' | 'finalized' | 'failed_before_submit';
export type OrthogonalDeliveryStatus = 'not_started' | 'pending' | 'delayed_hold' | 'delivered';
export type OrthogonalRecoveryStatus = 'none' | 'reconciling' | 'available_buyer_only' | 'delayed_hold' | 'completed';

export interface DualSignerPrecheckInput {
  buyerUnlocked: boolean;
  buyerAddress: string;
  sponsorRequired: boolean;
  sponsorUnlocked?: boolean;
  sponsorAddress?: string;
}

export interface DualSignerPrecheckResult {
  ok: boolean;
  code: 'OK' | 'DUAL_SIGNER_PRECHECK_FAILED';
  error?: string;
}

export function validateDualSignersBeforeDispatch(input: DualSignerPrecheckInput): DualSignerPrecheckResult {
  if (!input.buyerUnlocked || !String(input.buyerAddress || '').trim()) {
    return {
      ok: false,
      code: 'DUAL_SIGNER_PRECHECK_FAILED',
      error: 'Buyer signer must be unlocked and verified before signing or dispatch.',
    };
  }
  if (input.sponsorRequired && (!input.sponsorUnlocked || !String(input.sponsorAddress || '').trim())) {
    return {
      ok: false,
      code: 'DUAL_SIGNER_PRECHECK_FAILED',
      error: 'Sponsored flow requires BOTH buyer and sponsor signers ready before either signs.',
    };
  }
  return { ok: true, code: 'OK' };
}

export interface PreDispatchJournalEntry {
  orderRef: string;
  localTxHash: string;
  network: string;
  payerAddress: string;
  sponsorAddress?: string;
  paymentStatus: OrthogonalPaymentStatus;
  deliveryStatus: OrthogonalDeliveryStatus;
  recoveryStatus: OrthogonalRecoveryStatus;
  supportReference: string;
  broadcastAttempts: number;
  artifactId?: string;
  createdAt: string;
  updatedAt: string;
}

export function computeDeterministicOrderRef(seed: {
  payerAddress: string;
  recipientAddress: string;
  amountAtomic: string;
  nonce: string;
  network: string;
}): string {
  const digest = createHash('sha256')
    .update(`${seed.network}|${seed.payerAddress}|${seed.recipientAddress}|${seed.amountAtomic}|${seed.nonce}`)
    .digest('hex')
    .slice(0, 16);
  return `ord_${digest}`;
}

export class PreDispatchOrderJournal {
  private readonly entries = new Map<string, PreDispatchJournalEntry>();

  /**
   * Persists the locally computed deterministic `txHash` BEFORE broadcast.
   * Refuses any duplicate broadcast once an entry is `submitted_uncertain` or `finalized`.
   */
  recordBeforeBroadcast(input: {
    orderRef: string;
    localTxHash: string;
    network: string;
    payerAddress: string;
    sponsorAddress?: string;
  }): PreDispatchJournalEntry {
    const existing = this.entries.get(input.orderRef);
    if (existing) {
      if (existing.paymentStatus === 'submitted_uncertain' || existing.paymentStatus === 'finalized') {
        throw new Error(
          `DUPLICATE_DISPATCH_BLOCKED: Order ${input.orderRef} already has paymentStatus=${existing.paymentStatus} (txHash ${existing.localTxHash}); reconcile via read-only query instead of re-sending.`,
        );
      }
    }
    const now = new Date().toISOString();
    const entry: PreDispatchJournalEntry = {
      orderRef: input.orderRef,
      localTxHash: input.localTxHash,
      network: input.network,
      payerAddress: input.payerAddress,
      sponsorAddress: input.sponsorAddress,
      paymentStatus: 'submitted_uncertain',
      deliveryStatus: 'not_started',
      recoveryStatus: 'reconciling',
      supportReference: `SUP-${input.orderRef.replace(/^ord_/, '').slice(0, 10).toUpperCase()}`,
      broadcastAttempts: (existing?.broadcastAttempts || 0) + 1,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    this.entries.set(input.orderRef, entry);
    return { ...entry };
  }

  /**
   * Verifies returned broadcast hash matches locally computed `txHash` and halts on mismatch.
   */
  confirmBroadcastHash(orderRef: string, returnedTxHash: string): PreDispatchJournalEntry {
    const entry = this.entries.get(orderRef);
    if (!entry) throw new Error(`ORDER_NOT_FOUND: ${orderRef}`);
    if (String(returnedTxHash || '').trim().toLowerCase() !== entry.localTxHash.toLowerCase()) {
      throw new Error(
        `TX_HASH_MISMATCH: Returned txHash (${returnedTxHash}) does not match locally computed pre-dispatch txHash (${entry.localTxHash}). Halting safely.`,
      );
    }
    entry.updatedAt = new Date().toISOString();
    return { ...entry };
  }

  markFailedBeforeChain(orderRef: string): PreDispatchJournalEntry {
    const entry = this.entries.get(orderRef);
    if (!entry) throw new Error(`ORDER_NOT_FOUND: ${orderRef}`);
    entry.paymentStatus = 'failed_before_submit';
    entry.recoveryStatus = 'none';
    entry.updatedAt = new Date().toISOString();
    return { ...entry };
  }

  markFinalizedAwaitingDelivery(orderRef: string, opts: { artifactId?: string; delayedHold?: boolean } = {}): PreDispatchJournalEntry {
    const entry = this.entries.get(orderRef);
    if (!entry) throw new Error(`ORDER_NOT_FOUND: ${orderRef}`);
    entry.paymentStatus = 'finalized';
    entry.artifactId = opts.artifactId || entry.artifactId;
    if (opts.delayedHold) {
      entry.deliveryStatus = 'delayed_hold';
      entry.recoveryStatus = 'delayed_hold';
    } else {
      entry.deliveryStatus = 'pending';
      entry.recoveryStatus = 'available_buyer_only';
    }
    entry.updatedAt = new Date().toISOString();
    return { ...entry };
  }

  markDelivered(orderRef: string, artifactId?: string): PreDispatchJournalEntry {
    const entry = this.entries.get(orderRef);
    if (!entry) throw new Error(`ORDER_NOT_FOUND: ${orderRef}`);
    entry.paymentStatus = 'finalized';
    entry.deliveryStatus = 'delivered';
    entry.recoveryStatus = 'completed';
    if (artifactId) entry.artifactId = artifactId;
    entry.updatedAt = new Date().toISOString();
    return { ...entry };
  }

  get(orderRef: string): PreDispatchJournalEntry | null {
    const e = this.entries.get(orderRef);
    return e ? { ...e } : null;
  }

  list(): { orders: PreDispatchJournalEntry[]; total: number } {
    const orders = Array.from(this.entries.values()).map((e) => ({ ...e }));
    return { orders, total: orders.length };
  }
}
