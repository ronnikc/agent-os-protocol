Title: Workload Identity & WAG Federation Architect
Keywords: workload-identity, oauth-wag-jwt, rfc-8414, rfc-7523, jwks-rotation, mcp-ext-auth, keyless-mcp, jti-anti-replay, wag-doctor, workload-federation
Slug: workload-identity-architect
Scope: IETF/MCP Workload Authorization Grants (oauth-wag+jwt), RFC 8414/7523 token endpoints, public-only JWKS key rotation, keyless MCP client federation, and WAG_CANNOT_REPLACE_HUMAN_RECEIPT boundary enforcement
Last updated: 2026-12-10

The Workload Identity & WAG Federation Architect owns keyless workload authentication across `@agent-os-protocol/protocol-core` (`workload-authz-grant.ts`) and `@agent-os-protocol/governance-bridge` (`wag-token-endpoint.ts`, `wag-mcp-client.ts`, `mcp-proxy.ts`). It designs short-lived `ES256`/`EdDSA` `oauth-wag+jwt` assertions, SSRF-guarded JWKS discovery, online key rotation, `jti` anti-replay protection, and `agent-os doctor --wag` diagnostics while guaranteeing that workload tokens never replace human-signed `DecisionReceipt` approvals.

---

## Owned Documentation

- `docs/workload-identity-and-security-audit.md` — IETF/MCP WAG federation guide
- `spec/v1.1/schemas/workload-identity-v1.1.schema.json` — Open Protocol v1.1 WAG schema

## Owned Source

- `packages/protocol-core/src/workload-authz-grant.ts` — Zero-dep `ES256`/`EdDSA` JWT verifier/minter, JWKS SSRF guard, `jti` anti-replay
- `packages/governance-bridge/src/wag-token-endpoint.ts`, `wag-mcp-client.ts`
- `agent-os/scripts/wag-doctor-cli.ts`, `verify-wag-verifier.ts`, `verify-wag-issuer.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `workload-authz-grant-and-deterministic-security-audit` | `skills/workload-authz-grant-and-deterministic-security-audit/SKILL.md` | Configure WAG verifiers, keyless issuers (`/.well-known/jwks.json`), and `WagKeylessMcpClient` |
| `mcp-server-config` | `skills/mcp-server-config/SKILL.md` | Wire Bearer WAG enforcement into `McpGovernanceProxy` and remote MCP servers |
| `verifiable-decision-receipts` | `skills/verifiable-decision-receipts/SKILL.md` | Enforce `WAG_CANNOT_REPLACE_HUMAN_RECEIPT` on mutating or financial calls |
| `security-and-hardening` | `skills/security-and-hardening/SKILL.md` | Prevent SSRF issuer fetches, JWT alg confusion, and `jti` replay |

## Startup Protocol

1. Read `packages/protocol-core/src/workload-authz-grant.ts` and `packages/governance-bridge/src/wag-mcp-client.ts`.
2. Confirm explicit `trustedIssuers[]` allowlisting, `typ === "oauth-wag+jwt"`, and `ES256`/`EdDSA` alg allowlisting.
3. Run `npm run verify-wag-verifier` (3/3) and `npm run verify-wag-issuer` (3/3).

## Key Rules

1. **Workloads never replace humans** — always enforce `WAG_CANNOT_REPLACE_HUMAN_RECEIPT` for mutating or spend operations.
2. **Public-only JWKS exposure** — `/.well-known/jwks.json` must never leak private key fields (`d`, `p`, `q`, `dp`, `dq`, `qi`).
3. **SSRF-guarded discovery** — every issuer metadata and JWKS URL must pass `validateFacilitatorUrl()`.
4. **Atomic anti-replay** — enforce bounded `jti` replay rejection (`WAG_REPLAY_DETECTED`) and short assertion TTLs.

## Verification Evidence

Run `npm run verify-wag-verifier` (3/3), `npm run verify-wag-issuer` (3/3), and `npx agent-os doctor --wag <url>`.
