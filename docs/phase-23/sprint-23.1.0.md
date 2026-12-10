<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 23.1.0 — Agent OS WAG Issuer & Keyless MCP Client (`AO-23B`)

[Phase 23 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Turn Agent OS Protocol into a conformant **Workload Identity Provider (WAG Issuer)** and **keyless MCP `ext-auth` Client**, allowing Agent OS agents to authenticate to external WAG-enabled MCP servers (Datadog, PostHog, Okta-protected enterprise APIs, etc.) using short-lived signed `oauth-wag+jwt` assertions bound to stable `agentDid` identities — eliminating stored long-lived API keys.

## Deliverables

1. **WAG Issuer & JWKS Discovery (`packages/protocol-core/src/workload-authz-grant.ts`, Lobby & Panel issuer routes):**
   - Publishes `/.well-known/oauth-authorization-server` and `/.well-known/jwks.json` exposing Ed25519/P-256 public verification keys only (zero private key exposure, strict key rotation via `kid`).
   - `mintWorkloadAuthorizationGrant({ agentDid, tenant, audience, scope, delegationDigest?, receiptDigest?, ttlSeconds? })`: signs short-lived (`<= 120s`) `oauth-wag+jwt` assertions with unique UUIDv4 `jti` and optional Agent OS governance extension claims (`delegation_digest`, `receipt_digest`).
2. **Keyless Outbound MCP Client (`packages/governance-bridge/src/wag-mcp-client.ts`):**
   - Discovers remote MCP Authorization Server RFC 8414 metadata (SSRF-guarded) and verifies `urn:ietf:params:oauth:grant-profile:wag` support.
   - Performs RFC 7523 `POST /token` exchange with `resource=<canonical-mcp-uri>`, caches audience-restricted access tokens per `(agentDid, resource)` until `exp - 30s`, and refreshes cleanly without persisted static credentials.
3. **Diagnostics CLI (`agent-os doctor --wag <url>`):**
   - Inspects a remote MCP server or Authorization Server’s RFC 8414 metadata + JWKS reachability and validates local Agent OS issuer readiness (`--json` supported).
4. **Verification Gate (`agent-os/scripts/verify-wag-issuer.ts`, `npm run verify-wag-issuer`):**
   - Proves offline round-trip: Agent OS Issuer mints `oauth-wag+jwt` → external mock MCP Authorization Server verifies signature against `/.well-known/jwks.json` → issues audience-restricted access token → Agent OS MCP Client calls protected MCP tool keyless → verifies `delegation_digest` propagation and zero static API keys in env/disk.
