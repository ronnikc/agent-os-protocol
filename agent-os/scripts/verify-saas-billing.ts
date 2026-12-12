// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 28.1.0 Verification Gate (`AO-28B`):
 * Deterministic Usage Metering, Orthogonal Entitlement Evaluator & Dual-Rail
 * Enterprise Billing (Stripe HMAC Webhooks + Concordium x402 / PLT Invoices).
 */

import assert from 'node:assert/strict';
import {
  CONCORDIUM_INVOICE_UNVERIFIED_CODE,
  ConcordiumEnterpriseBillingAdapter,
  EntitlementPolicyEvaluator,
  PLAN_ENTITLEMENT_CATALOG,
  QUOTA_CANNOT_BYPASS_SECURITY_GATE_CODE,
  QUOTA_EXCEEDED_READ_ONLY_CODE,
  STRIPE_EVENT_REPLAYED_CODE,
  STRIPE_SIGNATURE_INVALID_CODE,
  STRIPE_WEBHOOK_EXPIRED_CODE,
  StripeBillingWebhookVerifier,
  UsageMeteringLedger,
  signStripeWebhookPayload,
} from '@agent-os/lobby-server';
import { PAYABLE_ALREADY_PAID_CODE } from '@agent-os-protocol/concordium-commerce';

async function main() {
  console.log('\n=== Sprint 28.1.0 — Usage Metering, Entitlements & Dual-Rail Billing (AO-28B) ===');

  // 1. Self-hosted Apache-2.0 tier is always free & unlimited (R28-07)
  assert.equal(PLAN_ENTITLEMENT_CATALOG['free-self-hosted'].selfHostedFree, true);
  assert.equal(PLAN_ENTITLEMENT_CATALOG['free-self-hosted'].monthlyLimits.governed_approvals, null);

  // 2. Deterministic idempotent metering ledger & orthogonal entitlement policy (R28-02)
  const ledger = new UsageMeteringLedger();
  const r1 = ledger.record({
    eventId: 'ev-1',
    tenantId: 'org_acme',
    dimension: 'compliance_exports',
    quantity: 50,
    period: '2026-12',
  });
  const dup = ledger.record({
    eventId: 'ev-1',
    tenantId: 'org_acme',
    dimension: 'compliance_exports',
    quantity: 50,
    period: '2026-12',
  });
  assert.equal(r1.recorded, true);
  assert.equal(dup.duplicate, true);
  const snap = ledger.getTenantSnapshot('org_acme', '2026-12');
  assert.equal(snap.totals.compliance_exports, 50);
  assert.equal(snap.snapshotSha256.length, 64);

  const evaluator = new EntitlementPolicyEvaluator(ledger);

  // CRITICAL R28-02: Unapproved security gate NEVER bypassed even on Enterprise or billing outage!
  const secDenied = evaluator.evaluate({
    tenantId: 'org_acme',
    planTier: 'enterprise-dedicated',
    dimension: 'compliance_exports',
    period: '2026-12',
    securityGateApproved: false,
    billingServiceUnavailable: true,
  });
  assert.equal(secDenied.allowed, false);
  assert.equal(secDenied.code, QUOTA_CANNOT_BYPASS_SECURITY_GATE_CODE);

  // Within grace window (50 limit -> 58 grace limit)
  const grace = evaluator.evaluate({
    tenantId: 'org_acme',
    planTier: 'team-hosted',
    dimension: 'compliance_exports',
    period: '2026-12',
    requestedIncrement: 5,
    securityGateApproved: true,
  });
  assert.equal(grace.allowed, true);
  assert.equal(grace.status, 'grace-window');

  // Beyond grace window fails closed read-only
  const exceeded = evaluator.evaluate({
    tenantId: 'org_acme',
    planTier: 'team-hosted',
    dimension: 'compliance_exports',
    period: '2026-12',
    requestedIncrement: 20,
    securityGateApproved: true,
  });
  assert.equal(exceeded.allowed, false);
  assert.equal(exceeded.code, QUOTA_EXCEEDED_READ_ONLY_CODE);
  console.log('  [PASS] Metering ledger, self-hosted free guarantee & orthogonal quota/security invariants (R28-02)');

  // 3. Stripe webhook verification (valid, tampered, expired, replayed)
  const stripeSecret = 'whsec_test_stripe_billing_secret_001';
  const stripeVerifier = new StripeBillingWebhookVerifier(stripeSecret, 300);
  const nowSec = 1_797_000_000;
  const body = JSON.stringify({
    id: 'evt_stripe_001',
    type: 'invoice.paid',
    data: { object: { metadata: { tenantId: 'org_acme', planTier: 'enterprise-dedicated' } } },
  });
  const validSig = signStripeWebhookPayload(body, stripeSecret, nowSec);
  const okStripe = stripeVerifier.verifyAndConsume(body, validSig, nowSec + 10);
  assert.equal(okStripe.ok, true);
  assert.equal(okStripe.tenantId, 'org_acme');

  const replayStripe = stripeVerifier.verifyAndConsume(body, validSig, nowSec + 20);
  assert.equal(replayStripe.ok, false);
  assert.equal(replayStripe.code, STRIPE_EVENT_REPLAYED_CODE);

  const expiredSig = signStripeWebhookPayload(body, stripeSecret, nowSec - 600);
  const expiredStripe = stripeVerifier.verifyAndConsume(body, expiredSig, nowSec);
  assert.equal(expiredStripe.ok, false);
  assert.equal(expiredStripe.code, STRIPE_WEBHOOK_EXPIRED_CODE);

  const badStripe = stripeVerifier.verifyAndConsume(body, `t=${nowSec},v1=${'0'.repeat(64)}`, nowSec);
  assert.equal(badStripe.ok, false);
  assert.equal(badStripe.code, STRIPE_SIGNATURE_INVALID_CODE);
  console.log('  [PASS] Stripe HMAC-SHA256 webhook verification, 300s expiry & anti-replay (R28-03)');

  // 4. Concordium x402 / PLT enterprise invoice settlement & idempotency
  const ccdBilling = new ConcordiumEnterpriseBillingAdapter();
  const inv = ccdBilling.createInvoice({
    invoiceId: 'inv-2026-12-acme',
    tenantId: 'org_acme',
    period: '2026-12',
    network: 'ccd:mainnet',
    asset: 'PLT:EUROe',
    amountAtomic: '499000000',
    payToAccount: '4UC8o4m8AgTxt5VBFbc2XeWR9dkRsf5n2p3r8u5k2s9m1w8v3x',
  });

  const unverified = await ccdBilling.reconcileSettlement(inv.invoiceId, 'tx-unconfirmed', {
    async verifyFinalizedTransfer() {
      return { finalized: false, reason: 'Transaction not finalized' };
    },
  });
  assert.equal(unverified.ok, false);
  if (!unverified.ok) assert.equal(unverified.code, CONCORDIUM_INVOICE_UNVERIFIED_CODE);

  const settled = await ccdBilling.reconcileSettlement(inv.invoiceId, 'tx-finalized-ccd-001', {
    async verifyFinalizedTransfer(params) {
      return { finalized: params.expectedMemoHex === inv.memoCommitmentHex };
    },
  });
  assert.equal(settled.ok, true);
  if (settled.ok) assert.equal(settled.invoice.status, 'settled');

  // Duplicate settlement blocked by PayOnceIdempotencyLedger
  const dupSettle = await ccdBilling.reconcileSettlement(inv.invoiceId, 'tx-finalized-ccd-002', {
    async verifyFinalizedTransfer() {
      return { finalized: true };
    },
  });
  assert.equal(dupSettle.ok, false);
  if (!dupSettle.ok) assert.equal(dupSettle.code, PAYABLE_ALREADY_PAID_CODE);
  console.log('  [PASS] Concordium x402/PLT enterprise invoice finality verification & PayOnce idempotency');
}

main().catch((err) => {
  console.error('[verify-saas-billing] FAILED:', err);
  process.exit(1);
});
