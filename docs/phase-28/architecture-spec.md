<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 28 Architecture Specification (`AO-28A`–`AO-28F`)

## 1. Zero-Custody Multi-Tenant SaaS Boundary (`AO-28A`)

```mermaid
flowchart TB
    ORG1["Tenant A (Org RLS Scope)\nSSO/SCIM · Pinned Keys · Concordium Accounts"]
    ORG2["Tenant B (Org RLS Scope)\nSSO/SCIM · Pinned Keys · Concordium Accounts"]
    CP["Agent OS Hosted Control Plane\nPostgreSQL RLS + Metering Ledger + Analytics"]
    BILL["Dual-Rail Billing\nStripe Subscriptions + Concordium x402/PLT"]
    EXT["Customer Runtimes & Wallets\nPrivate Keys NEVER Leave Customer Devices"]

    EXT -->|"Signed DecisionReceipts & Hashes Only"| CP
    CP --- ORG1
    CP --- ORG2
    CP --> BILL
```

- **Hard cryptographic multi-tenancy:** Every table in `PostgresStateCoordinator` enforces `tenant_id` with PostgreSQL Row-Level Security (`SET LOCAL app.current_tenant_id = $1`). Cross-tenant queries fail closed (`TENANT_ISOLATION_VIOLATION`).
- **Zero custody in SaaS:** Hosted Control Plane stores ONLY signed `DecisionReceipt`s, `ExecutionAttestation` digests, policies, and opaque E2EE ciphertext blobs—never customer signing keys, wallet seeds, or raw workspace code.

## 2. Usage-Based Metering & Dual-Rail Billing (`AO-28B`)

- **Metered dimensions:** `governed_approvals`, `pq_verifications`, `compliance_exports`, `active_agents`, `workstation_bridges`.
- **Plan tiers:** `Free / Community` (open-source self-hosted always free & unlimited), `Team Hosted`, `Enterprise Dedicated`.
- **Fail-safe quota policy:** Quota checks NEVER bypass security gates (an over-quota org cannot execute unapproved mutations—it fails closed or enters a configurable read-only grace window, never fail-open!).
- **Dual settlement rails:** Stripe webhook-verified subscription/metered billing (`Stripe-Signature` HMAC-SHA256) PLUS Concordium x402 / PLT invoice settlement reconciled via on-chain transaction hash & `PayOnceIdempotencyLedger`.

## 3. Persona KYC Live Sandbox Partnership Showcase (`AO-28C`)

- **Live Sandbox Mode + Deterministic Offline CI Mode:** Connects directly to Persona Sandbox Inquiry API (`https://withpersona.com/api/v1/inquiries/{id}`) and receives real `Persona-Signature` webhooks.
- **Two-stage live visual flow for Persona & Concordium executives:**
  - **Stage 1 (Live Today, Zero Consensus Changes):** Verified Persona Inquiry → permissionless Concordium CIS-4 Web3 ID credential + browser wallet `Web3IdProofRequest` proving `age >= 18` and `EU residence` with zero PII revealed on-chain.
  - **Stage 2 (Formal Persona Native IdP Partnership):** Single-use `ccd-ext-id-handoff+jwt` (optionally co-signed with Open Protocol `v1.2` `ML-DSA-65`) feeding Concordium `identity-provider-service` to mint a Native Concordium Base ID with L1 accountability anchors.

## 4. Live Concordium PLL Escrow & Fizzl `/delivery/:tx` Harness (`AO-28D`)

- **Post-Jan 27 Concordium PLL:** Implements `ConcordiumPllEscrowTransport` conforming to our existing `PllEscrowTransport` interface—locking funds via Concordium Protocol-Level Escrow, releasing on verified `VerificationVerdict` + `fizzl-fzdl-v1` delivery proof + Jev verdict, and arbitrating disputes via M-of-N `DecisionReceipt` quorums.
- **Post-Dec 16 Fizzl Live Smoke Harness:** Connects live to `ccd-facilitator.fizzl.eu/delivery/:tx` & `checkout.fizzl.eu/delivery/:tx`, fetches real delivery proofs + daily mainnet `{"FZDL":1,...}` anchor memos, and validates them byte-for-byte with `verifyFizzlDeliveryProofForEscrow`.

## 5. Enterprise Governance Analytics & External Auditor Workspaces (`AO-28E`)

- **Time-scoped read-only Auditor Capability Tokens:** Grants external auditors (SOC 2 / ISO 27001 / EU AI Act assessors) read-only access to a tenant's `.agent-os-audit.json` bundles, `ExecutionAttestation`s, and Compliance Evidence Packs—verified client-side with real browser Ed25519 + FIPS-204/205 cryptography.
- **Scheduled compliance exports:** Automated weekly/monthly signed Compliance Pack snapshots stored in customer S3/GCS or local archive.
