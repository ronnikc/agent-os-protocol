<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 28.1.0 (`AO-28B`) — Usage-Based Metering, Entitlements & Dual-Rail Billing

## Objective
Deliver deterministic usage metering, plan entitlements, and dual-rail enterprise billing via both Stripe and Concordium x402 / PLT invoices while keeping self-hosted Apache-2.0 completely free.

## Deliverables
- `UsageMeteringLedger` tracking governed approvals, hybrid PQ verifications, compliance pack exports, and active seats per `tenant_id`.
- `EntitlementPolicyEvaluator` enforcing plan quotas with configurable grace windows (strictly fail-closed on security invariants).
- Dual-rail billing adapters: Stripe webhook (`Stripe-Signature` HMAC-SHA256) + Concordium x402/PLT invoice generator & on-chain settlement reconciler.
- Verification gate: `agent-os/scripts/verify-saas-billing.ts` (`npm run verify-saas-billing`).
