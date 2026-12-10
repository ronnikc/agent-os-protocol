<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 25.0.0 — Policy-as-Code Impact Simulator & Risk-Tiered Approval Routing (`AO-25A`)

[Phase 25 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Give operators and security teams a deterministic, offline **Policy-as-Code Impact Simulator** (`agent-os policy simulate`) and declarative **Risk-Tiered Approval Router** (`routeApprovalPolicy`) so every policy or mandate change is proven against historical execution traces and adversarial attack fixtures *before* promotion — without ever permitting a policy to bypass human `DecisionReceipt` enforcement.

## Deliverables

1. **Policy Simulator & Approval Router (`packages/protocol-core/src/policy-simulator.ts` + `index.ts` exports):**
   - `simulatePolicyImpact({ baselinePolicy, candidatePolicy, traceEvents, attackFixtures })`:
     - Rejects any candidate rule attempting to skip human cryptographic receipts on gated/spend/mutation actions (`POLICY_CANNOT_BYPASS_HUMAN_RECEIPT`).
     - Replays every historical trace event and adversarial fixture under both baseline and candidate policies.
     - Computes `newlyBlocked[]`, `newlyAllowed[]`, `unchangedCount`, `spendDeltaUsd`, `spendDeltaMicroCcd`, `securityRegressions[]`, `verdict` (`safe_to_promote` | `review_required` | `blocked_regression`), and canonical `simulationSha256`.
     - Fails closed with `POLICY_SIMULATION_WEAKENS_SECURITY` when `securityRegressions.length > 0`.
   - `routeApprovalPolicy(actionEnvelope, routingPolicy)`:
     - Evaluates ordered declarative routing rules across `actionType`, `domain`, `riskTier` (`low` | `medium` | `high` | `critical`), `spendUsd`, `spendMicroCcd`, and `touchesProduction`.
     - Returns required signer quorum (`m`, `n`), `allowedRoles[]`, `requirePasskeyOrHardware`, `maxReceiptTtlSeconds`, and `requireMakerChecker`.
     - Fails closed (`APPROVAL_ROUTE_UNMATCHED`) on unmatched `high`/`critical` actions and forbids downgrading `critical` below `m >= 1` signed human receipt.
2. **CLI Entrypoint (`agent-os/scripts/policy-simulate-cli.ts`, wired in `bin/agent-os.mjs`):**
   - `agent-os policy simulate --baseline <path> --candidate <path> --traces <file-or-dir> [--no-attacks] [--json]`
   - `agent-os policy route --policy <path> --action <json-or-file> [--json]`
3. **Panel Loopback API & Control Plane Card:**
   - `POST /api/ops/policy/simulate` in `agent-os/scripts/panel-routes/ops-routes.ts` (loopback-only, workspace-jailed, read-only — never mutates active policy).
   - Live **Policy Impact Simulator** card in `agent-os-panel/tabs/control-plane-live.js` displaying `newlyBlocked`, `newlyAllowed`, `securityRegressions`, verdict badge, and `simulationSha256`.
4. **Verification Gate (`agent-os/scripts/verify-policy-simulator.ts`, `npm run verify-policy-simulator`):**
   - Proves offline: (1) safe policy tightening returns `safe_to_promote` with exact `newlyBlocked` count & deterministic `simulationSha256`; (2) permissive candidate allowing a Phase 22 attack fixture fails closed with `POLICY_SIMULATION_WEAKENS_SECURITY`; (3) candidate disabling human receipts fails closed with `POLICY_CANNOT_BYPASS_HUMAN_RECEIPT`; (4) `routeApprovalPolicy` enforces quorum + Passkey rules on critical x402/production actions and fails closed (`APPROVAL_ROUTE_UNMATCHED`) on uncovered high-risk actions; (5) loopback `POST /api/ops/policy/simulate` returns 200 with verified digest.

## Exit Criteria

- `npx tsc -b`, `npm run typecheck-scripts`, `npm run build-sdk`, `npm run verify-sdk-packages`, `npm run verify-policy-simulator`, and `npm run verify-attack-catalogue` pass on Ubuntu and Windows CI.
