<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 28 — Enterprise SaaS Multi-Tenant Control Plane, Usage Billing, Persona KYC Live Partnership Demo & Live Concordium PLL / Fizzl Commerce (`v3.9.0`)

**Status** — **Planned (Spec Suite Ready — Deferred Until Post-Phase 27 & External Launches)** · Targets **`v3.9.0`** across Hosted Enterprise SaaS, Billing, Identity Partnerships, and Live Concordium Mainnet/Testnet Commerce.

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Phase 27 plan](../phase-27/README.md) · [Phase 26 plan](../phase-26/README.md)

---

## Release objective

After Phase 27 delivers frictionless developer adoption, live approval channels, framework middleware, and verifiable execution provenance, **Phase 28 (`v3.9.0`) commercializes and operationalizes Agent OS Protocol for multi-tenant Enterprise SaaS deployments, formal IdP partnerships (Persona → Concordium), and live on-chain Concordium PLL + Fizzl delivery-proof settlement:**

1. **Multi-Tenant Enterprise SaaS Control Plane & Self-Service Org Onboarding (`AO-28A`):** Strict PostgreSQL Row-Level Security (RLS) tenant isolation, automated org provisioning, custom domain & OIDC/SAML/SCIM directory sync, and a zero-custody SaaS guarantee (the control plane never holds customer private keys or workspace source secrets).
2. **Usage-Based Metering, Plan Entitlements & Dual-Rail Billing (`AO-28B`):** Deterministic usage metering (governed actions, hybrid PQ verifications, audit exports, active agent seats) with plan entitlements, grace-window quota guards, and dual-rail billing supporting both **Stripe** subscriptions/usage invoices and **Concordium x402 / PLT** enterprise invoices.
3. **Persona KYC Live Sandbox Partnership Demo & Native Concordium IdP Showcase (`AO-28C`):** Turnkey live Persona Inquiry sandbox integration (real `Persona-Signature` webhooks + Inquiry API fetch), interactive partner pitch demo (`/demo/persona-concordium`) showcasing Stage 1 permissionless CIS-4 Web3 ID ZKPs live today alongside Stage 2 Native Concordium Base ID + L1 Accountability Anchor handoff, plus a co-branded Partner Integration Kit for formal Persona & Concordium outreach.
4. **Live Concordium PLL Escrow Transport & Fizzl Live `/delivery/:tx` Commerce Harness (`AO-28D`):** Timed cleanly after **Fizzl `/delivery/:tx` launches (Dec 16, 2026)** and **Concordium Protocol-Level Escrow (PLL) launches (Jan 27, 2027)**—replaces in-memory escrow stubs with a live on-chain `ConcordiumPllEscrowTransport`, executes automated live testnet/mainnet smoke tests against Fizzl `/delivery/:tx` + Jev verdicts + daily mainnet root anchors, and validates live PayOnce VoP + `buyer-requirements` settlement end-to-end.
5. **Enterprise Governance Analytics, Compliance Posture & External Auditor Workspaces (`AO-28E`):** Org-wide governance telemetry dashboards (approval latency p50/p95, refusal taxonomy, Hybrid PQ `v1.2` coverage %, FinOps spend by team/model/agent), read-only time-scoped external auditor portals, and scheduled EU AI Act / ISO 27001 / SOC 2 compliance evidence drops.
6. **Multi-Region HA Blueprints, Tenant Isolation Chaos Tests & Phase 28 E2E Gate (`AO-28F`):** Production Terraform/Helm multi-region deployment templates, cross-tenant isolation & billing-abuse chaos suite, and `verify-phase28-e2e` CI gate.

---

## Sprint map

| Sprint | Ticket | Theme | Timing Dependency | Verification Gate |
|---|---|---|---|---|
| [28.0.0](sprint-28.0.0.md) | `AO-28A` | Multi-Tenant Enterprise SaaS Control Plane & Org Onboarding | Ready post-Phase 27 | `npm run verify-saas-multitenancy` |
| [28.1.0](sprint-28.1.0.md) | `AO-28B` | Usage-Based Metering, Entitlements & Dual-Rail Billing (Stripe + x402) | Ready post-Phase 27 | `npm run verify-saas-billing` |
| [28.2.0](sprint-28.2.0.md) | `AO-28C` | Persona KYC Live Sandbox Partnership Demo & Native IdP Showcase | Persona Sandbox API key | `npm run verify-persona-sandbox-demo` |
| [28.3.0](sprint-28.3.0.md) | `AO-28D` | Live Concordium PLL Escrow & Fizzl Live `/delivery/:tx` Harness | Fizzl (Dec 16) + Concordium PLL (Jan 27) | `npm run verify-live-pll-and-fizzl` |
| [28.4.0](sprint-28.4.0.md) | `AO-28E` | Enterprise Governance Analytics & External Auditor Workspaces | Ready post-`AO-28A` | `npm run verify-enterprise-analytics` |
| [28.5.0](sprint-28.5.0.md) | `AO-28F` | Multi-Region HA Blueprints, Tenant Chaos & Phase 28 E2E Gate | All Phase 28 sprints | `npm run verify-phase28-e2e` |
