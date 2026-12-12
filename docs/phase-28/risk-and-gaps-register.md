<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 28 Risk & Gaps Register (`R28-01`–`R28-07`)

| ID | Risk / Gap | Severity | Mitigation |
|---|---|---|---|
| `R28-01` | Cross-tenant data leakage in multi-tenant Hosted Control Plane | Critical | Enforce PostgreSQL RLS on every table + mandatory tenant-scoped JWT claims + dedicated cross-tenant chaos suite (`TENANT_ISOLATION_VIOLATION`). |
| `R28-02` | Billing quota outage causing governance gates to fail open | Critical | Quota enforcement is strictly orthogonal to security gates: over-quota or billing API outages NEVER allow unapproved actions—only fail-closed or grace-window metering. |
| `R28-03` | Stripe webhook replay or spoofed invoice settlement | High | Constant-time `Stripe-Signature` HMAC verification with 300s timestamp window + idempotent event-ID ledger; Concordium invoices verified on-chain via finalized transaction hash. |
| `R28-04` | Raw Persona KYC PII persisted in hosted SaaS logs or on-chain | Critical | Strip raw PII immediately after verification; persist only `evidenceRefHash`, CIS-4 commitment digests, and `assertNoOnChainPii` (`ONCHAIN_PII_REJECTED`) guards. |
| `R28-05` | Concordium PLL Jan 27 API schema shifts before mainnet release | High | Isolate all chain-specific PLL encoding behind `ConcordiumPllEscrowTransport` implementing the stable `PllEscrowTransport` contract; gate live tests behind opt-in testnet env flags. |
| `R28-06` | External auditor token over-privilege or leakage | High | Auditor tokens are strictly read-only, tenant-scoped, short-lived, and revoked immediately via `KillSwitchController`. |
| `R28-07` | Self-hosted open-source users impacted by SaaS billing code | Medium | Keep all SaaS billing/multi-tenancy modules strictly opt-in behind hosted control-plane packages; self-hosted Apache-2.0 CLI, Desktop, and SDKs remain 100% free and unencumbered. |
