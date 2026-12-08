<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 14.0.0 — Multi-User Remote Swarm Lobby, Org RBAC & M-of-N Signed Approvals (`AO-14A`)

## Goal
Enable organizations and teams to collaborate safely inside a shared Remote Swarm Lobby with cryptographic member roles, invite flows, M-of-N multi-human signed approvals (via Chrome Wallet, Passkey, or WalletConnect v2), and shared org FinOps budgets.

## Deliverables
1. **Organization Membership & Invite Engine (`packages/lobby-server/src/org-rbac.ts`):**
   - Role model: `owner`, `approver`, `operator`, `viewer` bound to verified `did:ccd:` / Passkey / EUDI member IDs.
   - Time-bounded, single-use signed invite tokens (`POST /api/v1/agent-lobby/lobbies/:id/invites`, `/join-invite`) with role assignment and revocation.
   - Server-side RBAC enforcement across all lobby dispatch, room ACL, approval, and policy endpoints.
2. **M-of-N `DecisionReceipt` Quorum Engine (`packages/protocol-core/src/quorum-receipts.ts`, `packages/lobby-server/`):**
   - `QuorumApprovalPolicy` (`requiredSignatures: M`, allowed co-signer roles, category/amount thresholds).
   - Tracks partial co-signatures (`quorum_pending`: `k/M`) on `LobbyRequest`, rejects duplicate signers or mismatched `terms_digest` (`409`), and commits `approved` only when `M` distinct valid `DecisionReceipt`s are verified.
3. **Remote Lobby Team & Co-Signing UX (`apps/lobby-web/`):**
   - Team Members & Invites management panel, live presence indicators, org FinOps budget bars, and M-of-N co-signing progress badges (`1/2 Approved — Co-sign with Chrome Wallet / Passkey / WalletConnect`).
4. **Verification (`agent-os/scripts/verify-multi-user-lobby.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves invite join, role enforcement (`viewer`/`operator` blocked from signing), 2-of-2 distinct signer quorum success, duplicate signer rejection, stale `terms_digest` rejection, and org budget enforcement.
