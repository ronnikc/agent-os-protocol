<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 23.0.0 — WAG Verifier & Governance Bridge Token Endpoint (`AO-23A`)

[Phase 23 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Enable external agent platforms and enterprise identity providers emitting IETF **Workload Authorization Grants** (`oauth-wag+jwt`, `draft-carleton-workload-authz-grant` + MCP `ext-auth` Workload Identity Federation) to authenticate directly to Agent OS Protocol’s Governance Bridge (`McpGovernanceProxy`) and Enterprise Lobby with zero static API keys, mapping every request to its verified `(iss, sub, tenant, jti)` inside `ExecutionGovernancePipeline` and `.agent-os-audit.json`.

## Deliverables

1. **WAG Core Verifier (`packages/protocol-core/src/workload-authz-grant.ts`):**
   - `verifyWorkloadAuthorizationGrant(assertion, options)`:
     - Enforces exact JWT header `typ === 'oauth-wag+jwt'` (`WAG_INVALID_TYP`).
     - Allowlists asymmetric algorithms `ES256` and `EdDSA` only (`WAG_UNSUPPORTED_ALG`).
     - Validates `iss` against an explicit operator-configured `trustedIssuers[]` allowlist (`WAG_UNTRUSTED_ISSUER`).
     - Fetches/caches JWKS via SSRF-guarded `validateFacilitatorUrl()` discovery (zero arbitrary/private-IP issuer fetches).
     - Enforces exact `aud` match (`WAG_AUDIENCE_MISMATCH`), strict `exp`/`iat` bounds (`maxAssertionTtlSeconds`, default `300s`, `WAG_EXPIRED`), and bounded `jti` anti-replay store (`WAG_REPLAY_DETECTED`).
   - Attaches verified `WorkloadIdentityContext` to `ExecutionGovernancePipeline` Stage 1 & `.agent-os-audit.json`.
   - Enforces non-custodial invariant `WAG_CANNOT_REPLACE_HUMAN_RECEIPT`: verified workload identity NEVER satisfies Stage 3 human `DecisionReceipt` approval for mutating or financial calls.
2. **RFC 8414 Metadata & Token Endpoint (`packages/governance-bridge/src/wag-token-endpoint.ts`, `mcp-proxy.ts`, Lobby routes):**
   - Serves `/.well-known/oauth-authorization-server` advertising `grant_types_supported: ["urn:ietf:params:oauth:grant-type:jwt-bearer"]` and `authorization_grant_profiles_supported: ["urn:ietf:params:oauth:grant-profile:wag"]`.
   - Implements `POST /oauth/token` (`application/x-www-form-urlencoded`, mandatory `resource` URI), intersecting requested `scope` with local tenant policy and returning short-lived audience-restricted access tokens (`aud === resource`).
   - Wires bearer access token verification into `McpGovernanceProxy` so remote WAG clients inherit Agent OS policy, FinOps caps, Prompt Firewall, and human approval deep-links automatically.
3. **Verification Gate (`agent-os/scripts/verify-wag-verifier.ts`, `npm run verify-wag-verifier`):**
   - Proves offline over loopback HTTP: valid `ES256` & `EdDSA` `oauth-wag+jwt` exchange, RFC 8414 metadata discovery, rejection of wrong `typ` (`WAG_INVALID_TYP`), untrusted `iss` (`WAG_UNTRUSTED_ISSUER`), `jti` replay (`WAG_REPLAY_DETECTED`), SSRF metadata `iss`, and `WAG_CANNOT_REPLACE_HUMAN_RECEIPT` enforcement on mutating MCP tool calls.
