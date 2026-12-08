<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 16 Architecture Specification (`v2.4.0`)

## 1. Live Kernel OS Sandbox Execution (`AO-16A`)
- **Execution Seam (`packages/adapters/src/local-tools.ts`, `packages/adapters/src/os-process-sandbox.ts`, `apps/desktop/src-tauri/src/os_sandbox.rs`):**
  - `LocalWorkspaceToolExecutor` resolves an `OsSandboxExecutionPlan` before spawning shell/tool commands whenever `sandboxTier` is `os-native` or `os-native-strict`.
  - **macOS:** Spawns `/usr/bin/sandbox-exec -p <profile> <cmd>` directly with sanitized environment.
  - **Linux:** Spawns rootless `bwrap` directly with `--unshare-pid`, `--die-with-parent`, `--tmpfs /tmp`, workspace-only `--bind`, and `--unshare-net` unless egress is permitted.
  - **Windows:** Tauri Rust host spawns confined processes inside a Win32 Job Object (`CreateJobObjectW` + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` + `JOB_OBJECT_LIMIT_JOB_MEMORY` + `JOB_OBJECT_LIMIT_ACTIVE_PROCESS`) so children cannot outlive the parent or exceed memory/process caps; CLI/Node fallback enforces process-tree termination + sanitized env + workspace root binding.
- **Per-Mandate Egress Allowlist:** Integrates with `@agent-os/local-sandbox` credential-free egress proxy; blocked domains emit signed `CapabilityRefusalRecord`s (`SANDBOX_EGRESS_DENIED`) into `.agent-os-audit.json`.

## 2. Federated Marketplace Index, Verifier Reputation & Pluggable x402 Facilitators (`AO-16B`)
- **Marketplace Index & Proof-Backed Reputation (`packages/protocol-core/src/marketplace-reputation.ts`, `packages/lobby-server/src/marketplace-index.ts`):**
  - Publishers publish signed `agent-os-package/v1` entries anchored to `did:ccd:` with signed key-rotation and revocation lists (`revokedPackageDigests`, `revokedPublisherDids`).
  - **Anti-Sybil Reputation Rule:** Reputation scores are computed **exclusively** from cryptographically verified `VerificationVerdict (passed: true|false)` + settled `EscrowSettlementRecord` receipts tied to distinct verified buyer DIDs — unsigned ratings or unverified star counts are rejected.
- **Pluggable x402 Facilitator Registry (`packages/concordium-commerce/src/facilitator-registry.ts`):**
  - Maintains an ordered, explicit trust registry of x402 facilitators:
    1. `self-hosted` (**default**) — operator's local or private `agent-os facilitator` instance.
    2. `fizzl-mainnet-sponsored` (**opt-in community preset**) — `https://checkout.fizzl.eu` (`/supported`, `/transactions`, `/transactions.json`), Concordium Mainnet (`ccd:mainnet`), CCD & PLT with sponsored `feePayer` (daily cap `25/day`, `3 free/seller/day`; Agent Registry `payTo` check at settlement).
    3. `fizzl-testnet-sponsored` (**opt-in community preset**) — `https://ccd-facilitator.fizzl.eu` (`/supported`, `/transactions`, `/transactions.json`), Concordium Testnet (`ccd:testnet`), sponsored `feePayer` (daily cap `50/day`).
    4. `custom` — any operator-supplied `https://` URL passing SSRF guard + `GET /supported` preflight.
  - **Dynamic `/supported` Metadata & Cap Failover:** Parses optional backward-compatible `operator` metadata (`name`, `contact`, `termsUrl`, `transactionsUrl`, `transactionsJsonUrl`, `sponsorshipCaps`) from `/supported`. If a sponsored facilitator reports quota exhaustion (`429` / `SPONSOR_CAP_EXCEEDED`), preflight surfaces an explicit fallback choice (self-hosted or user-paid fee) rather than failing silently.
  - **On-Chain Memo & Transaction Reconciliation:** Links settled `PaymentReceipt.txHash` + `decisionReceiptDigest` memo directly to `<transactionsUrl>` and supports read-only reconciliation against `<transactionsJsonUrl>` in the Panel Receipt Ledger and `agent-os wallet statement`.

## 3. HA Multi-Instance Lobby & Enterprise OIDC/SAML SSO (`AO-16C`)
- **`PostgresLobbyStore` (`packages/lobby-server/src/postgres-store.ts`):** Implements the canonical `LobbyStore` interface with transactional writes, optimistic concurrency checks (`version`), and PostgreSQL advisory locks (`pg_try_advisory_xact_lock`) for multi-instance worker fencing, paired with a pluggable `LobbyPubSubAdapter` (in-memory for tests, Redis/Upstash pub-sub for multi-pod WebSocket fanout).
- **Enterprise OIDC/SAML SSO Bridge (`packages/lobby-server/src/enterprise-sso.ts`):** Validates signed OIDC ID tokens (JWKS) and SAML 2.0 assertions against configured IdPs (Okta, Microsoft Entra ID, Keycloak) and maps verified IdP groups to 4-tier Org RBAC roles (`owner` | `approver` | `operator` | `viewer`).
- **Strict Non-Custodial Separation:** SSO authenticates lobby membership and role scope ONLY — high-risk approvals still require a cryptographic `DecisionReceipt` signed via Passkey, Embedded/Chrome Concordium Wallet, WalletConnect v2, or verified EUDI credential (SSO session tokens alone can never forge a `DecisionReceipt`).

## 4. Deterministic Trace-to-Eval Replay Lab & Evidence-Based Model Router (`AO-16D`)
- **Golden Fixture Exporter (`packages/relay/src/eval-replay.ts`):** Converts completed Swarm runs, Loop runs, and `CapabilityRefusalRecord`s into secret-scrubbed `.agent-os-eval.json` golden fixtures (preserving prompt, workspace snapshot/mock tool responses, and `TaskVerifierContract` assertions).
- **Benchmark & Routing Loop (`agent-os/scripts/eval-replay-cli.ts`):** Runs deterministic multi-provider matrices (`unsloth-local`, `ollama-local`, `lmstudio-local`, `anthropic`, `openai`, `gemini`), scores `TaskVerifierContract` pass rate, p50/p95 latency, and USD cost, and generates a human-reviewable routing diff proposal for `SmartDispatcher` / `HybridModelTierRouter` (never mutating production routing without approval).

## 5. Mobile Companion PWA & Remote M-of-N Push-to-Sign (`AO-16E`)
- **Built-In PWA (`apps/lobby-web/companion.html`, `apps/lobby-web/manifest.webmanifest`, `apps/lobby-web/sw.js`):** Zero-install mobile companion hosted directly inside `apps/lobby-web`.
- **Short-Lived QR Pairing:** Desktop Panel or Remote Lobby generates a single-use, expiring pairing token (QR code) binding the mobile browser session to a specific lobby + org member identity.
- **Physical-Only Co-Signing:** Displays full `terms_digest`, action summary, diff/escrow terms, and verifier verdict; operator signs via mobile WebAuthn Passkey (`ES256`) or WalletConnect v2 mobile wallet to submit a verified M-of-N `DecisionReceipt`. Preserves `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` and `403 VOICE_CANNOT_SIGN`.
