<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.7.2 | Launch, Agent Wallet and Spend Control parity

**Phase:** 37 / AO-37G

**Target Release:** v5.9.0

**Status:** Planned

**Created:** 2026-12-20

**Priority:** Required for v5.9.0

**Trace:** 9C · Buyer authority · [Release sequence and gates](execution.md)

## Goal

Preserve browser onboarding and demonstrate identical authority decisions in Launch, CLI and MCP for a newly discovered service.

## Dependencies

Use the accepted outputs of [37.7.1](sprint-37.7.1.md) in the v5.9.0 candidate. Resolve missing evidence before declaring the release ready. Keep every new paid listing disabled until 37.7.3–37.7.5 are proven. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [apps/website/launch](../../apps/website/launch)
- [packages/local-wallet](../../packages/local-wallet)
- [packages/concordium-commerce/src/spend-control-authority.ts](../../packages/concordium-commerce/src/spend-control-authority.ts)
- [packages/concordium-commerce/src/spend-control-policy.ts](../../packages/concordium-commerce/src/spend-control-policy.ts)
- [packages/concordium-commerce/src/x402-buyer-requirements.ts](../../packages/concordium-commerce/src/x402-buyer-requirements.ts)
- [packages/identity-concordium](../../packages/identity-concordium)

## Work Breakdown

1. Start with browsing and spending off. Show identity binding, required proofs, delegated agent scope, compatible assets, balances and recovery. Distinguish sandbox, sponsored and owner-funded flows. Keep public hosting non-custodial and self-hosted options explicit.
2. Resolve current signed policy, payee, wallet capabilities, chain, exact asset, fee asset, price freshness and expiry server-side. Respect explicit zero, per-order, aggregate, automatic and ask-every-time limits. Child authority only narrows.
3. Bind every approval to the exact expiring terms. Freeze, rotate and revoke across sessions. Preserve isolated signing and trusted previews. Restore a previous configuration without restoring revoked authority.

## C.1 API Contract Trace

Trace Launch, CLI and MCP through the same governed purchase path and wallet binding. Combine explicit x401 proof requirements and eligible x402 payment options without conflating identity and payment. Return browse, deny, ask or execute with redacted reason and policy revision.

## C.2 Form Completeness Gate and accessibility

Show proof scope, compatible wallet and network, exact payee and fees, available and reserved balances, signed policy, expiry and freeze. Never reveal secrets to chat, automation or the agent. Hide unusable assets with an explanation.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Replay the same policy matrix in all three clients. Zero, hard breach, stale quote, failed proof, frozen account and wrong wallet produce no signature or charge. Only an eligible action can request approval.
2. Test below, equal to and above each owner limit, including one atomic unit. Explicitly cover separate fees, unknown valuation and multiple children competing for the same parent balance.
3. Revoke between preview and signing, rotate the wallet and recover the account. Stale confirmations fail. Verify no credential in logs, exported jobs or mobile notifications.
4. Document the actual wallet, provider, chain and asset matrix including Concordium, compatible EVM and Solana options. Independently qualify any sponsored path. Unsupported pairs stay unavailable.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.7.2-1 through 37.7.2-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-launch
npm run verify-v5-wallet-and-ux-regressions
npm run verify-pr-d2-isolated-wallet-signer
npm run verify-x402-buyer-requirements
npm run verify-phase36-autonomous-agent-payments
```

## Risk Assessment and rollback

Inconsistent policy snapshots can spend stale authority. Freeze new orders, keep outstanding obligations and require a fresh signed policy and evaluation before reopening.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Identity, wallet and buyer governance | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Default spending allowance | Scope boundary | Only a current owner decision may enable spending. |
