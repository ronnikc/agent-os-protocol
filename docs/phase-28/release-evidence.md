<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 28 Release Evidence (`AO-28A`–`AO-28F`, targeting `v3.9.0`)

| Sprint | Ticket | Deliverable | Verification Command |
|---|---|---|---|
| 28.0.0 | `AO-28A` | Multi-Tenant PostgreSQL RLS (`TenantScopedRepository`), Self-Service Org Onboarding & SCIM 2.0 RBAC Sync | `npm run verify-saas-multitenancy` |
| 28.1.0 | `AO-28B` | Deterministic Usage Metering, Orthogonal Entitlement Evaluator & Dual-Rail Billing (Stripe + Concordium x402/PLT) | `npm run verify-saas-billing` |
| 28.2.0 | `AO-28C` | Persona KYC Live Sandbox Webhook/Inquiry Endpoints, `/demo/persona-concordium/` & Partner Integration Kit | `npm run verify-persona-sandbox-demo` |
| 28.3.0 | `AO-28D` | `ConcordiumPllEscrowTransport` (`concordium-pll-node`), Fizzl `/delivery/:tx` SSRF Guard & Daily Mainnet Anchor Verifier | `npm run verify-live-pll-and-fizzl` |
| 28.4.0 | `AO-28E` | Enterprise Governance KPI Analytics, Read-Only External Auditor Tokens (`KillSwitchController`-linked) & Scheduled Compliance Drops | `npm run verify-enterprise-analytics` |
| 28.5.0 | `AO-28F` | Multi-Region HA Terraform/Helm Blueprints, Cross-Tenant & Billing-Abuse Chaos Suite & Integrated E2E Gate | `npm run verify-phase28-e2e` |
