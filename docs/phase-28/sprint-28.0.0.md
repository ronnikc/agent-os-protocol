<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 28.0.0 (`AO-28A`) — Multi-Tenant Enterprise SaaS Control Plane & Org Onboarding

## Objective
Build zero-custody multi-tenant organization isolation, self-service onboarding APIs, and OIDC/SAML/SCIM directory provisioning for Hosted Enterprise SaaS.

## Deliverables
- PostgreSQL Row-Level Security (RLS) tenant schema migrations & `TenantScopedRepository` middleware (`TENANT_ISOLATION_VIOLATION`).
- Self-service organization onboarding API (`POST /api/v1/orgs/provision`, custom domain verification, initial owner Passkey/Concordium root-of-trust binding).
- SCIM 2.0 user/group sync hooks mapped cleanly into 4-tier Org RBAC (`owner` | `approver` | `operator` | `viewer`).
- Verification gate: `agent-os/scripts/verify-saas-multitenancy.ts` (`npm run verify-saas-multitenancy`).
