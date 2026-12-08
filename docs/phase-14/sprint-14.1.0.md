<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 14.1.0 — Shared Team Rooms, Cross-Machine Agent Bridges & Team Audit Exports (`AO-14B`)

## Goal
Let multiple team members bridge their local Desktop workstations into shared Remote Swarm Lobby rooms with zero-secret isolation, distributed conflict-free File Leases, shared Goal Blackboards, and org-wide tamper-evident `.agent-os-audit.json` compliance exports.

## Deliverables
1. **Cross-Machine Workstation Bridge Protocol (`packages/lobby-server/src/workstation-bridge.ts`, `packages/lobby-client/`):**
   - Registers scoped `BridgeNodeId` records advertising only non-secret capabilities (model IDs, room subscriptions, online status).
   - Keeps `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` strictly OFF by default: remote task/handoff proposals queue in the target workstation's local Unified Approvals Inbox for owner confirmation + `TaskVerifierContract` validation.
2. **Distributed File Leases & Shared Team Goal Blackboards:**
   - Extend `FileScopeLease` and `GoalBlackboard` across connected collaborators so overlapping file edits trigger explicit conflict arbitration instead of silent overwrites.
3. **Org-Wide Governance Audit Bundle Exports (`exportOrgGovernanceAuditBundle`):**
   - Aggregate M-of-N `DecisionReceipt` quorums, `VerificationVerdict` records, `CapabilityRefusalRecord` events, and cross-machine handoff traces into a single secret-free, SHA-256 hash-chained `.agent-os-audit.json` archive (`agent-os audit export --org <lobbyId>`).
4. **Verification (`agent-os/scripts/verify-team-bridge.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves two isolated workstation bridges collaborating in one shared room, remote execution blocked without local approval, conflicting File Lease arbitration, and offline verification of the org-wide `.agent-os-audit.json` bundle.
