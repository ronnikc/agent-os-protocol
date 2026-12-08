<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 14 Release Evidence (`v2.2.0`)

**Status:** Complete — All 6 Phase 14 sprints (`14.0.0`–`14.5.0`) delivered and verified across Ubuntu (`ubuntu-latest`) and Windows (`windows-latest`), including dual-OS Rust Desktop tray tests.

---

## Delivered Sprints & Pull Requests

| Sprint | Scope | PR | Verification Gate |
| :--- | :--- | :--- | :--- |
| **Spec Pack** | Phase 14 Architecture Spec, Risk & Gaps Register, Sprints `14.0.0`–`14.5.0` | [#412](https://github.com/ronnikc/agent-os-protocol/pull/412) | Dual-OS CI green |
| **14.0.0 (`AO-14A`)** | Multi-User Org RBAC (`owner` \| `approver` \| `operator` \| `viewer`), signed single-use HMAC invite tokens, M-of-N `DecisionReceipt` quorum engine (`packages/protocol-core/src/quorum-receipts.ts`, `packages/lobby-server/src/org-rbac.ts`), org FinOps budgets, live presence & Remote Lobby Team/Co-signing UI (`apps/lobby-web`) | [#421](https://github.com/ronnikc/agent-os-protocol/pull/421) | `npm run verify-multi-user-lobby` (4/4) · `verify-decision-hooks` (10/10) · `verify-hosted` (61/61) |
| **14.1.0 (`AO-14B`)** | Cross-Machine Workstation Bridge Protocol (`packages/lobby-server/src/workstation-bridge.ts`, `packages/lobby-client/src/workstation-bridge-client.ts`), zero-secret isolation (`400 SECRET_MATERIAL_FORBIDDEN`), `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` default (`403 REMOTE_EXECUTION_DISABLED`), distributed File Leases (`409 FILE_LEASE_CONFLICT`), shared Goal Blackboards OCC & org-wide `.agent-os-audit.json` (`exportOrgGovernanceAuditBundle`, `--org`) | [#422](https://github.com/ronnikc/agent-os-protocol/pull/422) | `npm run verify-team-bridge` (4/4) · `verify-coordination` (5/5) · `verify-audit-bundle` (5/5) |
| **14.2.0 (`AO-14C`)** | Live EUDI Wallet OpenID4VP (`dc+sd-jwt` + KB-JWT) Verifier (`packages/identity-derived/src/oid4vp-verifier.ts`, `packages/lobby-server/src/routes/eudi-oid4vp-routes.ts`), minimal-disclosure raw PII block (`400`), Trusted Issuer Registry & fail-closed Status List revocation (`403`), nonce anti-replay (`409`), zero raw PID retention & 1-click EUDI -> Derived Passkey (`national_authority`) -> `AgentDelegationGrant` bridge | [#423](https://github.com/ronnikc/agent-os-protocol/pull/423) | `npm run verify-eudi-oid4vp` (4/4) · `verify-identity` (34/34) · `verify-mandate-gates` (3/3) |
| **14.3.0 (`AO-14D`)** | Persistent SQLite WAL Background Agent Runner (`packages/lobby-server/src/background-runner.ts`), 4 trigger types (`cron`, debounced `fs_watch`, HMAC `webhook_event`, `inbox_request`), WAL crash-safe resume, `spendCapUsd` hard stops, `TaskVerifierContract` completion gates, Tauri Desktop system tray daemon (`tray.rs`, `lib.rs` with Pause-All kill switch, Pending Approvals, `--minimized` autostart & OS notifications) + Panel controls (`scheduled.js`) | [#424](https://github.com/ronnikc/agent-os-protocol/pull/424) | `npm run verify-background-agents` (4/4) · `verify-automations` (3/3) · dual-OS `rust-check` (Ubuntu + Windows) |
| **14.4.0 (`AO-14E`)** | Local-First Voice Provider Adapter (`packages/adapters/src/voice-provider.ts` — loopback-guarded local Whisper/Piper, Web Speech fallback, opt-in Cloud BYOK), Panel Voice Control Bar (`voice-bar.js`, `voice-routes.ts`), and fail-closed `403 VOICE_CANNOT_SIGN` guard across Local Panel `/decide`, Unified Approvals, Embedded Wallet signing/minting, and Remote Lobby `/decide` | [#425](https://github.com/ronnikc/agent-os-protocol/pull/425) | `npm run verify-voice-interface` (4/4) · `verify-ui` (24/24) · `verify-panel-live` (15/15) |
| **14.5.0 (`AO-14F`)** | Integrated `verify-phase14-e2e` (5/5), 85th bundled skill (`multi-user-swarm-eudi-and-background-agents`), 7 upgraded specialist agents, `docs/team-swarm-and-eudi.md`, `docs/phase-14/release-evidence.md` & full docs/website catalog sync | [#426](https://github.com/ronnikc/agent-os-protocol/pull/426) | `npm run verify-phase14-e2e` (5/5) · `verify-all` · `verify-launch` (58/58) |

---

## Security & Operational Invariants Verified

1. **M-of-N Quorum Integrity (`R14-01`):** High-risk approvals commit only once `M >= 2` distinct `owner`/`approver` `DecisionReceipt`s verify over the exact same `terms_digest`; duplicate signers (`409`), mismatched digests (`409`), and `viewer`/`operator` attempts (`403`) fail closed.
2. **Zero Implicit Remote Execution (`R14-02`):** `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` stays strictly OFF by default; bridge registration rejects secret material (`400`), remote execution fails closed (`403`), and cross-machine handoffs require local workstation owner + verifier confirmation.
3. **Zero Raw National ID PII Retention (`R14-03`):** EUDI OID4VP verifier blocks raw PII claim requests (`400`), rejects nonce replay (`409`), untrusted issuers (`403`), and revoked/unreachable Status Lists (`403`), and discards raw `vp_token` immediately after emitting minimal predicate attestations.
4. **Bounded Background Autonomy (`R14-04`):** Background agents persist checkpoints in SQLite WAL, enforce `maxToolTurns` + `spendCapUsd` hard stops + `TaskVerifierContract` gates, and honor persistent **Pause All Background Agents** kill switches.
5. **Physical-Only Cryptographic Signing (`R14-05`):** Voice input can only draft tasks, query status, or open approval modals — every approval commit and wallet signing/minting route fails closed (`403 VOICE_CANNOT_SIGN`) on voice-originated requests.
