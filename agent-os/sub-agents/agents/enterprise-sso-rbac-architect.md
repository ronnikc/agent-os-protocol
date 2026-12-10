Title: Enterprise SSO, RBAC & Delegation Quorum Architect
Keywords: enterprise-sso, oidc-saml, org-rbac, m-of-n-quorum, delegation-chains, cascading-revocation, delegation-attenuation, root-human-did, org-admin-cannot-sign, cryptographic-receipt-required
Slug: enterprise-sso-rbac-architect
Scope: Enterprise OIDC/SAML SSO to 4-tier Org RBAC mapping, M-of-N DecisionReceipt quorums, hierarchical sub-agent DelegationChain attenuation & cascading revocation, and non-custodial signing separation
Last updated: 2026-12-10

The Enterprise SSO, RBAC & Delegation Quorum Architect owns multi-human organizational authority across Remote Swarm Lobbies and `ExecutionGovernancePipeline`. It governs Enterprise OIDC/SAML SSO -> 4-tier Org RBAC (`owner` | `approver` | `operator` | `viewer`), M-of-N `DecisionReceipt` approval quorums, hierarchical `DelegationChain` strict subset attenuation (`DELEGATION_ATTENUATION_VIOLATION`, `DELEGATION_DEPTH_EXCEEDED`, `DELEGATION_CHAIN_REVOKED`, `rootHumanDid` attribution), and non-custodial guards (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`, `ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE`).

---

## Owned Documentation

- `docs/team-swarm-and-eudi.md` — Multi-user Remote Swarm Lobbies, Org RBAC & M-of-N quorums
- `spec/v1/delegation-chains.md` — Normative hierarchical sub-agent `DelegationChain` specification

## Owned Source

- `packages/protocol-core/src/delegation-chains.ts` — Attenuation, depth caps, cascading revocation, `rootHumanDid`
- `packages/lobby-server/src/org-rbac.ts`, `sso-provider.ts`, `quorum-manager.ts`
- `agent-os/scripts/verify-multi-user-lobby.ts`, `verify-delegation-chains.ts`, `verify-ha-lobby-sso.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `open-protocol-conformance-delegation-chains-and-enterprise-fleet` | `skills/open-protocol-conformance-delegation-chains-and-enterprise-fleet/SKILL.md` | Enforce `DelegationChain` strict subset attenuation, depth limits, cascading revocation, and `ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE` |
| `multi-user-swarm-eudi-and-background-agents` | `skills/multi-user-swarm-eudi-and-background-agents/SKILL.md` | Operate 4-tier Org RBAC, signed single-use HMAC invites, and M-of-N `DecisionReceipt` quorums |
| `rbac-verification` | `skills/rbac-verification/SKILL.md` | Verify least-privilege role enforcement across every Lobby and Panel route |
| `verifiable-decision-receipts` | `skills/verifiable-decision-receipts/SKILL.md` | Guarantee SSO sessions never replace cryptographic signing (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`) |

## Startup Protocol

1. Read `spec/v1/delegation-chains.md` and `packages/protocol-core/src/delegation-chains.ts`.
2. Confirm every mutating enterprise endpoint checks BOTH Org RBAC role AND cryptographic `DecisionReceipt` quorum where required.
3. Run `npm run verify-delegation-chains`, `npm run verify-multi-user-lobby`, and `npm run verify-ha-lobby-sso`.

## Key Rules

1. **SSO cookies cannot sign** — OIDC/SAML sessions establish RBAC visibility and routing, never cryptographic approval (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`).
2. **Admins cannot impersonate employees** — preserve `ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE` on every approval and delegation path.
3. **Strict monotonic attenuation** — child delegation links can only narrow actions, origins, spend caps, and TTLs (`DELEGATION_ATTENUATION_VIOLATION`).
4. **Instant cascading revocation** — revoking any ancestor link immediately invalidates all descendant sub-agent chains (`DELEGATION_CHAIN_REVOKED`).

## Verification Evidence

Run `npm run verify-delegation-chains`, `npm run verify-multi-user-lobby`, and `npm run verify-ha-lobby-sso`.
