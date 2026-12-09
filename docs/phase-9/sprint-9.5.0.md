<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 9.5.0 — Phase 9 E2E Gate, SDK Package Readiness & `v1.7.0` Release Sync (`AO-9F`)

## Goal
Prove the complete Phase 9 verifiable governance pipeline end-to-end, verify standalone SDK exports for external agent kits, publish release evidence, synchronize docs & website, and prepare `v1.7.0`.

## Deliverables
1. `agent-os/scripts/verify-phase9-e2e.ts` (`npm run verify-phase9-e2e`, wired into `verify-all`) verifying:
   - External MCP `request_approval` with `mandate_ref` + structured `terms`
   - Mandate Policy Evaluator enforcing active delegation & spending cap
   - Non-custodial signing (Ed25519 + ES256 + Concordium account verification) across Unified Approvals
   - Signed outbound webhook delivery + offline `agent-os verify-receipt` pass on matching terms and fail on swapped terms
   - Standalone `@agent-os-protocol/protocol-core` & `@agent-os-protocol/lobby-client` export contract check
2. `docs/phase-9/release-evidence.md` recording full verification output and PR/commit provenance.
3. Synchronize `README.md`, `docs/README.md`, `CHANGELOG.md`, and `apps/website/index.html` for `v1.7.0` and run `npm run verify-all`.
