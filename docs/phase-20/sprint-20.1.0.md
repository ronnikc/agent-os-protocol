<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 20.1.0 — Hierarchical Sub-Agent Delegation Chains & Attenuation (`AO-20B`)

## Goal
Enable safe multi-hop agent delegation (`Boss Agent -> Specialist -> External Agent`) using cryptographically verified capability attenuation chains with hard depth caps and instant cascading revocation back to the human root identity.

## Deliverables
1. **Delegation Chain Engine (`packages/protocol-core/src/delegation-chains.ts`):**
   - `issueChildDelegation()`, `verifyDelegationChain()`, and `revokeDelegationNode()`.
   - Enforces strict mathematical subset attenuation (`DELEGATION_ATTENUATION_VIOLATION` on any wider tool, origin, spend cap, or TTL) and `maxDelegationDepth` cap (default `2`, max `5`).
   - Instant cascading revocation (`DELEGATION_CHAIN_REVOKED`) when the root human mandate or any ancestor node is revoked.
2. **`ExecutionGovernancePipeline` & Audit Attribution Wiring:**
   - Recomputes full `DelegationChain` validity on every pipeline preflight and stamps `rootHumanDid` + `delegationChainDigest` onto every child `DecisionReceipt`, refusal, and `.agent-os-audit.json` entry.
3. **Verification (`agent-os/scripts/verify-delegation-chains.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies valid 3-level attenuation chain, rejects wider tool/origin/spend/TTL escalation (`DELEGATION_ATTENUATION_VIOLATION`), rejects excess depth, proves instant cascading revocation from root & mid-chain nodes, and verifies root-human audit attribution offline.
