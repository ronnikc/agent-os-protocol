<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 16.2.0 — HA Multi-Instance Lobby (`PostgresStore` + Pub/Sub) & Enterprise OIDC/SAML SSO (`AO-16C`)

## Goal
Enable horizontally scaled, high-availability enterprise Remote Swarm Lobby deployments via a transactional PostgreSQL `LobbyStore` with advisory-lock fencing and pub-sub WebSocket fanout, paired with Enterprise OIDC/SAML SSO → Org RBAC role mapping while keeping approval signing strictly non-custodial.

## Deliverables
1. **Transactional `PostgresLobbyStore` & Pub/Sub Fanout (`packages/lobby-server/src/postgres-store.ts`, `packages/lobby-server/src/pubsub-adapter.ts`):**
   - Implements the canonical `LobbyStore` contract over PostgreSQL with schema migrations, optimistic concurrency checks, and `pg_try_advisory_xact_lock` worker fencing so multi-instance budget reservations and M-of-N quorum writes remain atomic.
   - Pluggable `LobbyPubSubAdapter` (`InMemoryPubSubAdapter` for local/CI tests + Redis/Upstash HTTP/RESP pub-sub adapter for multi-pod WebSocket broadcast fanout).
2. **Enterprise OIDC & SAML 2.0 SSO Bridge (`packages/lobby-server/src/enterprise-sso.ts`):**
   - Verifies OIDC ID tokens (JWKS / issuer / audience / exp) and SAML 2.0 signed assertions for Okta, Microsoft Entra ID, and Keycloak.
   - Maps verified IdP group claims onto 4-tier Org RBAC roles (`owner` | `approver` | `operator` | `viewer`) with fail-closed default (`viewer` or `403` when unmapped).
   - **Non-Custodial Boundary:** SSO grants lobby session & RBAC scope ONLY — M-of-N approvals and `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1` gates still reject bare SSO tokens (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`) and require verified Passkey / Concordium / EUDI `DecisionReceipt`s.
3. **Verification (`agent-os/scripts/verify-ha-lobby-sso.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies transactional store concurrency & advisory-lock fencing (against an in-process SQL/PG contract driver), two-instance pub-sub WebSocket fanout, OIDC/SAML group → Org RBAC mapping, unmapped-group rejection, and fail-closed rejection when an SSO session attempts to bypass cryptographic `DecisionReceipt` signing.
