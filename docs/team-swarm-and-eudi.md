<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Multi-User Team Swarms, Live EUDI Wallet OID4VP, Background Agents & Local Voice (`v2.2.0`)

Agent OS Protocol `v2.2.0` scales from an individual sovereign Desktop workstation to multi-human teams, live EU eIDAS 2.0 / EUDI Wallet verification, crash-safe background tray autonomy, and privacy-first voice control — while preserving non-custodial key ownership and fail-closed verification boundaries.

---

## 1. Multi-User Remote Swarm Lobby & M-of-N Signed Approvals

- **Organization RBAC (`packages/lobby-server/src/org-rbac.ts`):** Every Remote Swarm Lobby enforces 4 roles bound to verified human identities (`did:ccd:`, Derived Passkey thumbprint, or verified EUDI credential): `owner`, `approver`, `operator`, and `viewer`.
- **Signed Single-Use Invites:** Owners mint HMAC-SHA256 signed invite tokens (`POST /api/v1/agent-lobby/lobbies/:id/invites`, redeemed via `/join-invite` and revocable via `/invites/:inviteId/revoke`). Raw tokens are returned once at creation and never persisted plaintext.
- **M-of-N `DecisionReceipt` Quorums (`packages/protocol-core/src/quorum-receipts.ts`):** High-risk approvals require `M >= 2` distinct `owner`/`approver` signatures (Chrome Browser Wallet, Device Passkey `ES256`, WalletConnect v2, or Desktop Embedded Wallet) over the exact same canonical `terms_digest`. Duplicate co-signers (`409 DUPLICATE_QUORUM_SIGNER`), stale digests (`409 TERMS_DIGEST_MISMATCH`), and `viewer`/`operator` signing attempts (`403 ROLE_CANNOT_SIGN`) fail closed.
- **Org FinOps Budgets:** Configure hard-stop monthly USD caps (`POST .../org/budget`, `POST .../org/budget/spend` returning `402 ORG_BUDGET_EXCEEDED` on overrun).

---

## 2. Cross-Machine Workstation Bridges & Org-Wide Governance Audits

- **Zero-Secret Isolation (`packages/lobby-server/src/workstation-bridge.ts`):** Connected Desktop workstations register scoped `BridgeNodeId` descriptors advertising only non-secret capabilities (local Unsloth/Ollama model IDs, room subscriptions, platform). Any secret field or key pattern is rejected fail-closed (`400 SECRET_MATERIAL_FORBIDDEN`).
- **Zero Implicit Remote Execution:** `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` remains strictly OFF by default. Remote collaborators can propose handoffs (`POST .../bridges/:nodeId/proposals`), which queue for the target workstation owner's local approval (`403 NOT_WORKSTATION_OWNER` for anyone else) and optional `TaskVerifierContract` verdict (`409 VERIFICATION_REQUIRED`).
- **Distributed File Leases & Shared Goal Blackboards:** Collaborating workstations acquire TTL-bounded `FileScopeLease` locks (`409 FILE_LEASE_CONFLICT` on overlap) and coordinate on optimistic-concurrency `GoalBlackboard` records (`409` on stale revision).
- **Org-Wide Audit Exports:** Export all M-of-N `DecisionReceipt`s, `VerificationVerdict`s, `CapabilityRefusalRecord`s, and cross-machine bridge handoff traces into a tamper-evident, secret-free `.agent-os-audit.json` archive via `GET .../org/audit-export` or `agent-os audit export --org <lobbyId>`, and verify offline via `agent-os audit verify <file>`.

---

## 3. Live EUDI Wallet OpenID4VP (`dc+sd-jwt`) Verifier

- **Minimal-Disclosure Only (`packages/identity-derived/src/oid4vp-verifier.ts`):** Only minimal predicates (`age_over_18`, `age_over_21`, `issuing_country`, `nationality`, `org_attestation`, `professional_qualification`) may be requested. Requests asking for raw national ID PII (`given_name`, `birth_date`, `personal_administrative_number`, etc.) fail closed (`400 RAW_PII_REQUEST_FORBIDDEN`).
- **Standards-Aligned Verification:** `POST /api/eudi/oid4vp/request` returns a single-use, nonce-bound `openid4vp://` QR / deep-link URI. `POST /api/eudi/oid4vp/callback` validates `dc+sd-jwt` + KB-JWT holder binding, Trusted Issuer Registry (`EU LOTL` / sandbox), and fail-closed Status List revocation (`403 UNTRUSTED_ISSUER`, `403 CREDENTIAL_REVOKED`, `403 STATUS_LIST_UNAVAILABLE`, `409 NONCE_REPLAYED`).
- **Zero Raw PID Persistence & 1-Click Bridge:** The raw `vp_token` and disclosed claims are discarded immediately after predicate evaluation. Verified attestations bridge directly into a `national_authority` Derived Passkey (`POST /api/eudi/oid4vp/bridge-passkey`) and scoped `AgentDelegationGrant`.

---

## 4. Always-On Background Tray Agents & Local-First Voice Control

- **Crash-Safe SQLite WAL Background Runner (`packages/lobby-server/src/background-runner.ts`):** Supports `cron`, debounced `fs_watch`, HMAC-signed `webhook_event`, and `inbox_request` triggers with step checkpoints persisted in Node `node:sqlite` WAL (`background_jobs`, `background_runs`, `background_meta`), mandatory `maxToolTurns` + `spendCapUsd` hard stops, `TaskVerifierContract` completion gates, and native Desktop tray controls (**Pause All Background Agents** kill switch, **Pending Approvals (N)**, **Launch Minimized at Login**, `agent-os://open-approval?request_id=...` notifications).
- **Local-First Voice Control (`packages/adapters/src/voice-provider.ts`):** Supports 100% offline local Whisper/Piper (strictly loopback-guarded `127.0.0.1` / `localhost`), Browser Web Speech API fallback, and strictly opt-in Cloud BYOK. Enforces **`403 VOICE_CANNOT_SIGN`** fail-closed on every approval, wallet signing, minting, deploy, faucet, and passkey route — voice can draft tasks or open approval modals, never sign cryptographically.

---

## Verification

```bash
npm run verify-multi-user-lobby
npm run verify-team-bridge
npm run verify-eudi-oid4vp
npm run verify-background-agents
npm run verify-voice-interface
npm run verify-phase14-e2e
```
