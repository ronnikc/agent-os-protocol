// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Usage-Based Metering, Plan Entitlements & Dual-Rail Enterprise Billing
 * (Stripe Subscriptions/Webhooks + Concordium x402 / PLT Invoices) (`AO-28B`).
 *
 * Security invariants:
 * - `R28-02` (Orthogonal Security & Quota Boundary): Billing quota exhaustion or
 *   billing service outages NEVER cause governance gates to fail open. An over-quota
 *   tenant enters a read-only grace window or fails closed — NEVER executes unapproved mutations!
 * - `R28-03` (Dual-Rail Cryptographic Verification): Stripe webhooks are verified with
 *   constant-time HMAC-SHA256 + 300s timestamp window + idempotent event-ID anti-replay;
 *   Concordium invoices are verified via finalized on-chain transaction hash & PayOnce idempotency.
 * - `R28-07`: Self-hosted Apache-2.0 (`free-self-hosted`) is ALWAYS free and unlimited.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalDecisionJson } from '@agent-os-protocol/protocol-core';
import {
  PAYABLE_ALREADY_PAID_CODE,
  PayOnceIdempotencyLedger,
} from '@agent-os-protocol/concordium-commerce';
import type { SaasPlanTier } from './saas-multitenancy.js';

export type MeteredDimension =
  | 'governed_approvals'
  | 'pq_verifications'
  | 'compliance_exports'
  | 'active_agents'
  | 'workstation_bridges';

export const QUOTA_EXCEEDED_READ_ONLY_CODE = 'QUOTA_EXCEEDED_READ_ONLY' as const;
export const QUOTA_CANNOT_BYPASS_SECURITY_GATE_CODE = 'QUOTA_CANNOT_BYPASS_SECURITY_GATE' as const;
export const STRIPE_SIGNATURE_INVALID_CODE = 'STRIPE_SIGNATURE_INVALID' as const;
export const STRIPE_WEBHOOK_EXPIRED_CODE = 'STRIPE_WEBHOOK_EXPIRED' as const;
export const STRIPE_EVENT_REPLAYED_CODE = 'STRIPE_EVENT_REPLAYED' as const;
export const CONCORDIUM_INVOICE_UNVERIFIED_CODE = 'CONCORDIUM_INVOICE_UNVERIFIED' as const;

export interface PlanEntitlementLimits {
  tier: SaasPlanTier;
  monthlyLimits: Record<MeteredDimension, number | null>; // null = unlimited
  graceMultiplier: number; // e.g., 1.10 = 10% read-only/soft grace buffer
  selfHostedFree: boolean;
}

export const PLAN_ENTITLEMENT_CATALOG: Readonly<Record<SaasPlanTier, PlanEntitlementLimits>> = Object.freeze({
  'free-self-hosted': {
    tier: 'free-self-hosted',
    monthlyLimits: {
      governed_approvals: null,
      pq_verifications: null,
      compliance_exports: null,
      active_agents: null,
      workstation_bridges: null,
    },
    graceMultiplier: 1.0,
    selfHostedFree: true,
  },
  'team-hosted': {
    tier: 'team-hosted',
    monthlyLimits: {
      governed_approvals: 25_000,
      pq_verifications: 10_000,
      compliance_exports: 50,
      active_agents: 25,
      workstation_bridges: 10,
    },
    graceMultiplier: 1.15,
    selfHostedFree: false,
  },
  'enterprise-dedicated': {
    tier: 'enterprise-dedicated',
    monthlyLimits: {
      governed_approvals: 500_000,
      pq_verifications: 250_000,
      compliance_exports: 1_000,
      active_agents: 250,
      workstation_bridges: 100,
    },
    graceMultiplier: 1.25,
    selfHostedFree: false,
  },
});

export interface UsageMeterEvent {
  eventId: string;
  tenantId: string;
  dimension: MeteredDimension;
  quantity: number;
  period: string; // YYYY-MM
  recordedAt: string;
}

export interface TenantUsageSnapshot {
  tenantId: string;
  period: string;
  totals: Record<MeteredDimension, number>;
  eventCount: number;
  snapshotSha256: string;
}

/**
 * Deterministic per-tenant usage metering ledger with idempotent event deduplication
 * and canonical SHA-256 period snapshots.
 */
export class UsageMeteringLedger {
  private readonly events: UsageMeterEvent[] = [];
  private readonly seenEventIds = new Set<string>();

  record(input: {
    eventId: string;
    tenantId: string;
    dimension: MeteredDimension;
    quantity: number;
    period: string;
    recordedAt?: string;
  }): { recorded: boolean; duplicate: boolean } {
    if (!Number.isFinite(input.quantity) || input.quantity < 0) {
      throw new Error(`Invalid usage quantity: ${input.quantity}`);
    }
    const dedupeKey = `${input.tenantId}:${input.eventId}`;
    if (this.seenEventIds.has(dedupeKey)) {
      return { recorded: false, duplicate: true };
    }
    this.seenEventIds.add(dedupeKey);
    this.events.push({
      eventId: input.eventId,
      tenantId: input.tenantId,
      dimension: input.dimension,
      quantity: input.quantity,
      period: input.period,
      recordedAt: input.recordedAt ?? new Date().toISOString(),
    });
    return { recorded: true, duplicate: false };
  }

  getTenantSnapshot(tenantId: string, period: string): TenantUsageSnapshot {
    const totals: Record<MeteredDimension, number> = {
      governed_approvals: 0,
      pq_verifications: 0,
      compliance_exports: 0,
      active_agents: 0,
      workstation_bridges: 0,
    };
    let count = 0;
    for (const ev of this.events) {
      if (ev.tenantId === tenantId && ev.period === period) {
        totals[ev.dimension] += ev.quantity;
        count += 1;
      }
    }
    const snapshotSha256 = createHash('sha256')
      .update(canonicalDecisionJson({ tenantId, period, totals, eventCount: count }), 'utf8')
      .digest('hex');
    return {
      tenantId,
      period,
      totals,
      eventCount: count,
      snapshotSha256,
    };
  }
}

export interface EntitlementEvaluationInput {
  tenantId: string;
  planTier: SaasPlanTier;
  dimension: MeteredDimension;
  period: string;
  requestedIncrement?: number;
  /** Security gate result MUST remain strictly orthogonal (R28-02). */
  securityGateApproved: boolean;
  /** Simulated or live billing provider outage — MUST fail closed for unapproved mutations! */
  billingServiceUnavailable?: boolean;
}

export interface EntitlementEvaluationResult {
  allowed: boolean;
  status: 'ok' | 'grace-window' | 'quota-exceeded-read-only' | 'security-blocked';
  code?: string;
  currentUsage: number;
  limit: number | null;
  graceLimit: number | null;
  reason?: string;
}

/**
 * Evaluates plan entitlements and grace windows while guaranteeing that billing
 * state or outages can NEVER bypass a security/approval gate (`R28-02`).
 */
export class EntitlementPolicyEvaluator {
  constructor(private readonly ledger: UsageMeteringLedger) {}

  evaluate(input: EntitlementEvaluationInput): EntitlementEvaluationResult {
    // CRITICAL INVARIANT R28-02: Security gate ALWAYS runs first and fails closed!
    if (!input.securityGateApproved) {
      return {
        allowed: false,
        status: 'security-blocked',
        code: QUOTA_CANNOT_BYPASS_SECURITY_GATE_CODE,
        currentUsage: 0,
        limit: null,
        graceLimit: null,
        reason: 'Security/approval gate denied action; plan entitlements or billing state can never bypass governance.',
      };
    }

    const plan = PLAN_ENTITLEMENT_CATALOG[input.planTier];
    const snapshot = this.ledger.getTenantSnapshot(input.tenantId, input.period);
    const current = snapshot.totals[input.dimension];
    const projected = current + (input.requestedIncrement ?? 1);
    const limit = plan.monthlyLimits[input.dimension];

    if (limit === null) {
      return {
        allowed: true,
        status: 'ok',
        currentUsage: current,
        limit: null,
        graceLimit: null,
      };
    }

    // If billing API is unavailable during an already-approved action, allow within grace-window
    // metering (never fail-open on security, since securityGateApproved was already enforced above).
    if (input.billingServiceUnavailable) {
      return {
        allowed: true,
        status: 'grace-window',
        currentUsage: current,
        limit,
        graceLimit: Math.ceil(limit * plan.graceMultiplier),
        reason: 'Billing backend temporarily unavailable; metering locally under bounded grace window.',
      };
    }

    const graceLimit = Math.ceil(limit * plan.graceMultiplier);
    if (projected <= limit) {
      return {
        allowed: true,
        status: 'ok',
        currentUsage: current,
        limit,
        graceLimit,
      };
    }
    if (projected <= graceLimit) {
      return {
        allowed: true,
        status: 'grace-window',
        currentUsage: current,
        limit,
        graceLimit,
        reason: `Tenant ${input.tenantId} exceeded base quota (${limit}) for ${input.dimension}; operating inside grace window (${graceLimit}).`,
      };
    }

    return {
      allowed: false,
      status: 'quota-exceeded-read-only',
      code: QUOTA_EXCEEDED_READ_ONLY_CODE,
      currentUsage: current,
      limit,
      graceLimit,
      reason: `Tenant ${input.tenantId} exceeded grace limit (${graceLimit}) for ${input.dimension}; mutating SaaS quota paused fail-closed.`,
    };
  }
}

export function signStripeWebhookPayload(
  rawBody: string,
  webhookSecret: string,
  timestampSec = Math.floor(Date.now() / 1000),
): string {
  const sig = createHmac('sha256', webhookSecret)
    .update(`${timestampSec}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

export interface StripeWebhookVerificationResult {
  ok: boolean;
  code?:
    | typeof STRIPE_SIGNATURE_INVALID_CODE
    | typeof STRIPE_WEBHOOK_EXPIRED_CODE
    | typeof STRIPE_EVENT_REPLAYED_CODE;
  eventId?: string;
  eventType?: string;
  tenantId?: string;
  planTier?: SaasPlanTier;
  error?: string;
}

/**
 * Constant-time `Stripe-Signature` HMAC-SHA256 verifier with 300s timestamp window
 * and idempotent event-ID replay protection (`R28-03`).
 */
export class StripeBillingWebhookVerifier {
  private readonly processedEventIds = new Set<string>();

  constructor(
    private readonly webhookSecret: string,
    private readonly maxToleranceSeconds = 300,
  ) {}

  verifyAndConsume(
    rawBody: string,
    stripeSignatureHeader: string,
    nowSec = Math.floor(Date.now() / 1000),
  ): StripeWebhookVerificationResult {
    const header = String(stripeSignatureHeader ?? '').trim();
    if (!header || !this.webhookSecret) {
      return {
        ok: false,
        code: STRIPE_SIGNATURE_INVALID_CODE,
        error: 'Missing Stripe-Signature header or webhook secret.',
      };
    }

    let timestamp: number | null = null;
    const v1Sigs: string[] = [];
    for (const part of header.split(',')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      if (key === 't') timestamp = Number.parseInt(val, 10);
      if (key === 'v1') v1Sigs.push(val);
    }

    if (timestamp === null || !Number.isFinite(timestamp) || v1Sigs.length === 0) {
      return {
        ok: false,
        code: STRIPE_SIGNATURE_INVALID_CODE,
        error: 'Malformed Stripe-Signature header.',
      };
    }

    if (Math.abs(nowSec - timestamp) > this.maxToleranceSeconds) {
      return {
        ok: false,
        code: STRIPE_WEBHOOK_EXPIRED_CODE,
        error: `Stripe webhook timestamp skew exceeds ${this.maxToleranceSeconds}s window.`,
      };
    }

    const expectedHex = createHmac('sha256', this.webhookSecret)
      .update(`${timestamp}.${rawBody}`, 'utf8')
      .digest('hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');

    let matched = false;
    for (const candidate of v1Sigs) {
      if (!/^[0-9a-f]{64}$/i.test(candidate)) continue;
      const candBuf = Buffer.from(candidate, 'hex');
      if (candBuf.length === expectedBuf.length && timingSafeEqual(candBuf, expectedBuf)) {
        matched = true;
        break;
      }
    }

    if (!matched) {
      return {
        ok: false,
        code: STRIPE_SIGNATURE_INVALID_CODE,
        error: 'Stripe-Signature HMAC-SHA256 mismatch.',
      };
    }

    let parsed: { id?: string; type?: string; data?: { object?: { metadata?: { tenantId?: string; planTier?: SaasPlanTier } } } };
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return { ok: false, code: STRIPE_SIGNATURE_INVALID_CODE, error: 'Malformed JSON body.' };
    }

    const eventId = String(parsed.id ?? '').trim();
    if (!eventId) {
      return { ok: false, code: STRIPE_SIGNATURE_INVALID_CODE, error: 'Missing Stripe event id.' };
    }
    if (this.processedEventIds.has(eventId)) {
      return {
        ok: false,
        code: STRIPE_EVENT_REPLAYED_CODE,
        eventId,
        error: `Stripe webhook event "${eventId}" was already processed.`,
      };
    }
    this.processedEventIds.add(eventId);

    return {
      ok: true,
      eventId,
      eventType: parsed.type,
      tenantId: parsed.data?.object?.metadata?.tenantId,
      planTier: parsed.data?.object?.metadata?.planTier,
    };
  }
}

export interface ConcordiumEnterpriseInvoice {
  invoiceId: string;
  tenantId: string;
  period: string;
  network: 'ccd:mainnet' | 'ccd:testnet';
  asset: 'CCD' | 'PLT:EUROe' | 'PLT:USDC';
  amountAtomic: string;
  payToAccount: string;
  memoCommitmentHex: string;
  idempotencyKey: string;
  status: 'pending' | 'settled';
  settledTxHash?: string;
  createdAt: string;
}

export interface ConcordiumTxFinalityVerifier {
  verifyFinalizedTransfer(params: {
    txHash: string;
    expectedPayTo: string;
    expectedAmountAtomic: string;
    expectedMemoHex: string;
    network: 'ccd:mainnet' | 'ccd:testnet';
  }): Promise<{ finalized: boolean; reason?: string }>;
}

/**
 * Concordium x402 / PLT enterprise invoice generator & on-chain settlement reconciler
 * backed by `PayOnceIdempotencyLedger` (`R28-03`).
 */
export class ConcordiumEnterpriseBillingAdapter {
  private readonly invoices = new Map<string, ConcordiumEnterpriseInvoice>();
  private readonly idempotencyLedger = new PayOnceIdempotencyLedger();

  createInvoice(input: {
    invoiceId: string;
    tenantId: string;
    period: string;
    network: 'ccd:mainnet' | 'ccd:testnet';
    asset: 'CCD' | 'PLT:EUROe' | 'PLT:USDC';
    amountAtomic: string;
    payToAccount: string;
  }): ConcordiumEnterpriseInvoice {
    const memoCommitmentHex = createHash('sha256')
      .update(`agent-os-saas-invoice-v1:${input.tenantId}:${input.invoiceId}:${input.period}:${input.amountAtomic}`, 'utf8')
      .digest('hex')
      .slice(0, 64);

    const idempotencyKey = `saas-inv:${input.tenantId}:${input.invoiceId}`;
    const inv: ConcordiumEnterpriseInvoice = {
      ...input,
      memoCommitmentHex,
      idempotencyKey,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    this.invoices.set(input.invoiceId, inv);
    return inv;
  }

  async reconcileSettlement(
    invoiceId: string,
    txHash: string,
    verifier: ConcordiumTxFinalityVerifier,
  ): Promise<
    | { ok: true; invoice: ConcordiumEnterpriseInvoice }
    | { ok: false; code: typeof CONCORDIUM_INVOICE_UNVERIFIED_CODE | typeof PAYABLE_ALREADY_PAID_CODE; error: string }
  > {
    const inv = this.invoices.get(invoiceId);
    if (!inv) {
      return {
        ok: false,
        code: CONCORDIUM_INVOICE_UNVERIFIED_CODE,
        error: `Unknown Concordium invoice "${invoiceId}".`,
      };
    }

    const reservation = this.idempotencyLedger.reservePayable({
      invoiceId: inv.invoiceId,
      payTo: inv.payToAccount,
      amount: inv.amountAtomic,
      asset: inv.asset,
      network: inv.network,
    });
    if (!reservation.ok) {
      return {
        ok: false,
        code: PAYABLE_ALREADY_PAID_CODE,
        error: `Concordium invoice "${invoiceId}" was already settled (${reservation.code}).`,
      };
    }

    const check = await verifier.verifyFinalizedTransfer({
      txHash,
      expectedPayTo: inv.payToAccount,
      expectedAmountAtomic: inv.amountAtomic,
      expectedMemoHex: inv.memoCommitmentHex,
      network: inv.network,
    });
    if (!check.finalized) {
      this.idempotencyLedger.releaseUnsentReservation(reservation.idempotencyKey);
      return {
        ok: false,
        code: CONCORDIUM_INVOICE_UNVERIFIED_CODE,
        error: check.reason ?? `On-chain transfer ${txHash} did not match finalized invoice commitment.`,
      };
    }

    this.idempotencyLedger.markSettled(reservation.idempotencyKey, txHash);
    inv.status = 'settled';
    inv.settledTxHash = txHash;
    return { ok: true, invoice: inv };
  }
}
