<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 14 Architecture Specification (`v2.2.0`)

## 1. Multi-User Org RBAC & M-of-N Cryptographic Quorum (`@agent-os-protocol/protocol-core`, `@agent-os/lobby-server`)

### 1.1 Organization & Lobby Roles
Every hosted/remote lobby supports explicit role assignments anchored to verified human identities (`did:ccd:` Concordium account, Derived Passkey thumbprint, or verified EUDI credential):

| Role | View Lobby & Audits | Dispatch Tasks / Brief Agents | Sign Standard Approvals | Co-Sign M-of-N / High-Risk Approvals | Manage Members, Budgets & Policies |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `viewer` | Yes | No | No | No | No |
| `operator` | Yes | Yes | No | No | No |
| `approver` | Yes | Yes | Yes | Yes | No |
| `owner` | Yes | Yes | Yes | Yes | Yes |

### 1.2 M-of-N `DecisionReceipt` Quorum (`QuorumApprovalPolicy`)
High-risk approval categories (e.g., production deploys, x402 payments above threshold, new `verifier.json` activation, org policy changes) can configure `requiredSignatures: M` (`M >= 2`, distinct `signer.id` values from `approver`/`owner` members):
- Every co-signer signs the exact same canonical `terms_digest` via their chosen wallet (Chrome Browser Wallet `window.concordium`, Device Passkey `ES256`, WalletConnect v2, or Desktop Embedded Wallet).
- Duplicate signatures from the same `signer.id` or signatures over a stale `terms_digest` fail closed (`409`).
- A request transitions from `quorum_pending` (`1/2`) to `approved` (`2/2`) **only** once `M` cryptographically verified, distinct `DecisionReceipt` records are attached, and all `M` receipts are preserved inside `.agent-os-audit.json`.

---

## 2. Cross-Machine Workstation Bridge (Zero-Secret Team Collaboration)

Multiple team members can join the same Remote Swarm Lobby from their respective Desktop apps:
- Each workstation registers a scoped **`BridgeNodeId`** advertising only its non-secret capabilities (available local/cloud model IDs, room subscriptions, read-only status).
- **Zero-Secret Boundary:** Local `.env`, OS Keychain API keys, local Concordium vaults, and raw workspace files **never** leave the workstation.
- **Zero Implicit Remote Execution:** `AGENT_OS_ALLOW_REMOTE_EXECUTION` remains `0` by default — a remote collaborator or remote Boss Agent can **propose** a task or handoff to another member's workstation, which queues for that workstation owner's local approval + `TaskVerifierContract` check before touching local files.
- **Distributed File Leases:** Collaborating workstations acquire/renew time-bounded `FileScopeLease` records in the shared Lobby so two teammates' agents never silently clobber the same file.

---

## 3. Live EUDI Wallet OpenID4VP Verifier (`@agent-os/identity-derived`)

Upgrades the Phase 3 `dc+sd-jwt` verifier into a live, standards-aligned **OpenID4VP** presentation verifier:
1. **Presentation Request (`POST /api/eudi/oid4vp/request`):** Generates a signed/nonce-bound OpenID4VP request (`client_id`, `nonce`, `response_uri`, `presentation_definition` requesting strictly minimal predicates such as `age_over_18`, `issuing_country`, or organizational attestation — **never** full raw national ID payloads).
2. **Wallet Presentation (`POST /api/eudi/oid4vp/callback`):** Receives the `vp_token` (`dc+sd-jwt` + KB-JWT holder binding), validates:
   - Nonce freshness & exact audience match (anti-replay, single-use nonce consumption).
   - Issuer X.509 / JWK chain against a configurable **Trusted Issuer Registry** (`EU LOTL` / sandbox trust list, failing closed on untrusted issuers).
   - Live **Status List** revocation check (failing closed when revoked or when `strictRevocation: true` and status endpoint is unreachable).
   - Holder key-binding (`cnf.jwk` / `KB-JWT`).
3. **Zero-PII Persistence & Delegation Bridge:** Discards the raw `vp_token` immediately after verification, persisting only a salted non-reversible predicate attestation (`verifiedPredicates`, `issuerId`, `verifiedAt`, `expiresAt`) that can anchor a Derived Passkey (`national_authority`) and scoped `AgentDelegationGrant`.

---

## 4. Always-On Background Agents & Desktop Tray Daemon

- **Background Job Engine (`packages/lobby-server/src/background-runner.ts`):** Persists trigger subscriptions (`cron`, `fs_watch`, `webhook_event`, `inbox_request`) and execution checkpoints in SQLite WAL (`background_jobs`, `background_runs`) so jobs resume cleanly after sleep or app restart.
- **Guardrails by Default:** Every background job requires an explicit `maxToolTurns`, `spendCapUsd`, `allowedTools`, and optional `TaskVerifierContract`. Any action requiring approval pauses cleanly in `awaiting_signature`, fires a native Desktop notification via `tauri-plugin-notification`, and opens the in-app Signing Modal when clicked.
- **Tray Controls (`apps/desktop/src-tauri/src/tray.rs`):** Adds tray menu entries for *"Background Agents: Active / Pause All"*, *"Pending Approvals (N)"*, and *"Launch at Login"*.

---

## 5. Local-First Voice Control (`@agent-os/adapters` & Panel UI)

- **Pluggable Voice Provider Contract (`VoiceProviderAdapter`):**
  - `local-whisper-piper`: invokes local Whisper (`whisper.cpp` / local OpenAI-compatible STT loopback server) + local Piper TTS — **100% offline, zero audio leaves the machine**.
  - `browser-web-speech`: zero-dependency fallback using Web Speech API where available.
  - `cloud-byok`: optional user-supplied OpenAI / Gemini audio API key (strictly opt-in, clear recording indicator).
- **Non-Negotiable Signing Boundary (`VOICE_CANNOT_SIGN`):** Voice transcripts are classified as **untrusted operator input** until confirmed visually; voice can dictate prompts, brief the Boss Agent, ask for spoken status summaries, or open an approval modal, but **cannot invoke `/decide`, `/api/wallet/sign/*`, or mint/spend actions without physical click/Passkey/Wallet confirmation**.
