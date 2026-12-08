Title: Multi-User Remote Swarm Lobby, Live EUDI OID4VP Verifier, Background Tray Agents & Local Voice Control
Keywords: multi-user-lobby, org-rbac, m-of-n-quorum, quorum-receipts, invite-tokens, workstation-bridge, file-leases, org-audit-bundle, eudi-wallet, openid4vp, sd-jwt, status-list, background-agents, sqlite-wal, tray-daemon, voice-control, voice-cannot-sign
Agents: lobby-architect, identity, security, boss-agent, frontend, developer-experience-engineer, privacy-engineer
When to use: When configuring or auditing multi-human Remote Swarm Lobbies (Org RBAC, signed invite tokens, M-of-N `DecisionReceipt` quorums, org FinOps budgets), cross-machine Desktop Workstation Bridges (`AGENT_OS_ALLOW_REMOTE_EXECUTION=0`, distributed File Leases, org-wide `.agent-os-audit.json`), live EUDI Wallet OpenID4VP (`dc+sd-jwt`) verification & Derived Passkey bridging, persistent SQLite WAL background tray agents, or local-first voice control (`VOICE_CANNOT_SIGN`).
Version: 1.1.0
Last updated: 2026-12-08

Operate and verify Phase 14 team collaboration, EU eIDAS 2.0 / EUDI Wallet verification, crash-safe background tray autonomy, and privacy-first voice control across Desktop, Local Panel, and Remote Swarm Lobby surfaces.

---

## Core Architecture

1. **Multi-User Org RBAC & M-of-N Cryptographic Quorums (`packages/protocol-core/src/quorum-receipts.ts`, `packages/lobby-server/src/org-rbac.ts`)**
   - 4-tier Org RBAC (`owner` | `approver` | `operator` | `viewer`) anchored to verified human identities (`did:ccd:`, Derived Passkey thumbprint, or verified EUDI credential).
   - Time-bounded, single-use HMAC-SHA256 invite tokens (`POST .../invites`, `POST .../join-invite`, `POST .../invites/:id/revoke`).
   - `QuorumApprovalPolicy` + `evaluateQuorumCoSignature()` require `M >= 2` distinct `approver`/`owner` `DecisionReceipt`s over the exact same canonical `terms_digest` (`202 quorum_pending` -> `200 approved`); duplicate co-signers (`409 DUPLICATE_QUORUM_SIGNER`), stale digests (`409 TERMS_DIGEST_MISMATCH`), and `viewer`/`operator` signing attempts (`403 ROLE_CANNOT_SIGN`) fail closed.

2. **Cross-Machine Workstation Bridges & Org-Wide Audits (`packages/lobby-server/src/workstation-bridge.ts`, `packages/lobby-client/src/workstation-bridge-client.ts`)**
   - Registers non-secret `BridgeNodeId` capability descriptors; rejects secret fields/patterns (`400 SECRET_MATERIAL_FORBIDDEN`).
   - Keeps `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` strictly OFF by default: remote collaborators can only propose handoffs that require local owner confirmation (`403 NOT_WORKSTATION_OWNER` for non-owners) + `TaskVerifierContract` verdict (`409 VERIFICATION_REQUIRED`).
   - Coordinates distributed `FileScopeLease` conflict arbitration (`409 FILE_LEASE_CONFLICT`), shared `GoalBlackboard` OCC, and `exportOrgGovernanceAuditBundle()` (`GET .../org/audit-export` and `agent-os audit export --org <lobbyId>`).

3. **Live EUDI Wallet OpenID4VP Verifier (`packages/identity-derived/src/oid4vp-verifier.ts`, `packages/lobby-server/src/routes/eudi-oid4vp-routes.ts`)**
   - Minimal-disclosure predicate allowlist (`age_over_18`, `age_over_21`, `issuing_country`, `nationality`, `org_attestation`, `professional_qualification`); raw PII claims fail closed (`400 RAW_PII_REQUEST_FORBIDDEN`).
   - Verifies `dc+sd-jwt` + KB-JWT holder binding against Trusted Issuer Registry (`EU LOTL` / sandbox) and fail-closed Status List revocation (`403 UNTRUSTED_ISSUER`, `403 CREDENTIAL_REVOKED`, `403 STATUS_LIST_UNAVAILABLE`, `409 NONCE_REPLAYED`), immediately discards raw `vp_token`/PII, and bridges 1-click into Derived Passkey (`national_authority`) + `AgentDelegationGrant`.

4. **Always-On Background Agents & Desktop Tray Daemon (`packages/lobby-server/src/background-runner.ts`, `apps/desktop/src-tauri/src/tray.rs`)**
   - Persists jobs, step checkpoints, and global pause-all state in Node `node:sqlite` WAL (`background_jobs`, `background_runs`, `background_meta`) across 4 trigger types (`cron`, debounced `fs_watch`, HMAC-signed `webhook_event`, `inbox_request`).
   - Enforces `maxToolTurns`, `spendCapUsd` hard stops, `TaskVerifierContract` gates, approval pauses (`awaiting_signature` + `agent-os://open-approval?request_id=...`), and tray **Pause All Background Agents** kill switch.

5. **Local-First Voice Control & `VOICE_CANNOT_SIGN` Guard (`packages/adapters/src/voice-provider.ts`, `agent-os-panel/tabs/voice-bar.js`)**
   - `local-whisper-piper` enforces loopback-only SSRF guard (`127.0.0.1`/`localhost`/`[::1]`); `browser-web-speech` provides zero-install fallback; `cloud-byok` requires explicit `optInCloudAudio: true`.
   - `assertNotVoiceSigned()` enforces fail-closed `403 VOICE_CANNOT_SIGN` across Local Panel `/decide`, Unified Approvals `/api/approvals/unified/decide`, Embedded Wallet `/api/wallet/sign/*` + `/agents/mint*`, and Remote Lobby `/decide`.

---

## Workflow

1. **Configure team governance** — create single-use role-scoped invite tokens, set `QuorumApprovalPolicy` (`M >= 2`) for high-risk categories, and cap org FinOps budgets.
2. **Bridge workstations safely** — keep `AGENT_OS_ALLOW_REMOTE_EXECUTION=0`, acquire distributed `FileScopeLease`s before concurrent edits, and export org-wide `.agent-os-audit.json` archives for offline verification.
3. **Verify human identity with zero raw PID** — run `/api/eudi/oid4vp/request` -> `/callback` -> `/bridge-passkey` and anchor scoped `AgentDelegationGrant`s to `national_authority`.
4. **Operate background & voice autonomy within strict guardrails** — attach `spendCapUsd` + `TaskVerifierContract` to every background job, verify tray kill switch persistence, and confirm voice can only draft tasks or open approval modals (`VOICE_CANNOT_SIGN`).

---

## Input Schema

```yaml
lobby_id: "string (org swarm lobby ID)"
quorum_policy: "optional QuorumApprovalPolicy (requiredSignatures >= 2)"
eudi_predicates: "array of minimal predicates (age_over_18, issuing_country, org_attestation)"
background_trigger: "cron | fs_watch | webhook_event | inbox_request"
voice_provider: "local-whisper-piper | browser-web-speech | cloud-byok | disabled"
```

## Output Schema

```yaml
status: "verified | blocked"
quorum_met: true
zero_raw_pid_persisted: true
voice_cannot_sign_enforced: true
org_audit_bundle_valid: true
verification_commands:
  - "npm run build-sdk"
  - "npm run verify-multi-user-lobby"
  - "npm run verify-team-bridge"
  - "npm run verify-eudi-oid4vp"
  - "npm run verify-background-agents"
  - "npm run verify-voice-interface"
  - "npm run verify-phase14-e2e"
```

## Quality Gate

- [ ] `viewer` and `operator` roles are blocked (`403`) from signing approvals and editing org quorum/budget policies.
- [ ] `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` blocks direct remote execution (`403 REMOTE_EXECUTION_DISABLED`).
- [ ] EUDI OID4VP verifier rejects raw PII requests (`400`), nonce replays (`409`), untrusted issuers (`403`), and revoked/unreachable Status Lists (`403`).
- [ ] Background agents resume cleanly from SQLite WAL checkpoints, enforce `spendCapUsd` + `TaskVerifierContract`, and honor persistent Pause-All.
- [ ] Voice-originated signing/approval attempts fail closed (`403 VOICE_CANNOT_SIGN`) across all Panel, Wallet, and Remote Lobby routes.

## Chain Metadata

```yaml
skill_slug: multi-user-swarm-eudi-and-background-agents
stage: S4
suggested_next:
  - live-wallet-and-verifier-gated-execution
  - audit-trail-verification
  - security-and-hardening
```

## Error Handling

- **`409 DUPLICATE_QUORUM_SIGNER` / `TERMS_DIGEST_MISMATCH`:** Have a second distinct `approver`/`owner` sign the exact current `terms_digest` returned by `GET .../requests/:id/receipt`.
- **`403 REMOTE_EXECUTION_DISABLED`:** Submit a standard cross-machine handoff proposal without `execute_immediately` so the target workstation owner approves locally.
- **`403 STATUS_LIST_UNAVAILABLE`:** Verify EU LOTL / Status List endpoint reachability; never bypass `strictRevocation` in production.
- **`403 VOICE_CANNOT_SIGN`:** Review the approval modal visually and complete signing via physical click + Passkey / Embedded Wallet / Chrome Wallet / WalletConnect.
