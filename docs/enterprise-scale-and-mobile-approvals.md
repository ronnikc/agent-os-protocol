<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Enterprise Scale, Live Kernel Sandbox, Pluggable x402 Facilitators, Eval Replay & Mobile Companion Approvals (`v2.4.0`)

Phase 16 (`v2.4.0`) hardens Agent OS Protocol for **production multi-instance enterprise deployments**, **gasless opt-in Concordium x402 commerce**, **deterministic regression replay**, and **always-reachable mobile M-of-N human governance**.

---

## 1. Live Kernel OS Sandbox & Per-Mandate Egress Allowlist (`AO-16A`)

- **Confined Tool Execution (`packages/adapters/src/os-process-sandbox.ts`, `local-tools.ts`):** `spawnConfinedProcess()` and `execConfinedProcess()` spawn real rootless OS-confined child processes with host API keys, wallet seeds, and cloud tokens stripped from `process.env`. Under `sandboxTier: 'os-native-strict'`, missing native backends fail closed (`SANDBOX_BACKEND_UNAVAILABLE`) and emit a `CapabilityRefusalRecord`.
- **Win32 Kernel Job Objects (`apps/desktop/src-tauri/src/os_sandbox.rs`):** Zero-dependency `kernel32` FFI creates real Windows Job Objects (`CreateJobObjectW` + `SetInformationJobObject`) enforcing `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, `JOB_OBJECT_LIMIT_ACTIVE_PROCESS`, and `JOB_OBJECT_LIMIT_JOB_MEMORY`.
- **Per-Mandate Egress Refusals (`packages/local-sandbox/src/egress-proxy.ts`):** Blocked outbound hostnames emit structured `SANDBOX_EGRESS_DENIED` `CapabilityRefusalRecord`s that hash-chain cleanly inside `.agent-os-audit.json`.

---

## 2. Marketplace Proof-Backed Reputation & Pluggable x402 Facilitator Registry (`AO-16B`)

- **Anti-Sybil Reputation & Revocation (`packages/protocol-core/src/marketplace-reputation.ts`):**
  - `verifyMarketplacePackageWithRevocation()` fails closed on revoked publisher DIDs, artifact SHA-256 digests, or rotated keys.
  - `computeProofBackedReputation()` computes Bayesian-smoothed trust scores strictly from cryptographically verified distinct buyer `DecisionReceipt`s + `VerificationVerdict`s (zero unsigned star ratings, zero Sybil duplicates).
- **Pluggable x402 Facilitator Registry (`packages/concordium-commerce/src/facilitator-registry.ts`):**
  - **`self-hosted` (Default):** Operator-run `agent-os facilitator`.
  - **`fizzl-mainnet-sponsored` (Community Opt-In):** `https://checkout.fizzl.eu` (`/supported`, `/transactions`, `/transactions.json`) — Concordium Mainnet CCD & PLT with sponsored gas (`25/day`, `3 free/seller/day` before seller prepaid CCD fees at `feesUrl`), Agent Registry `payTo` verification at settlement, and public memo/IdP transaction explorer.
  - **`fizzl-testnet-sponsored` (Community Opt-In):** `https://ccd-facilitator.fizzl.eu` (`/supported`, `/transactions`, `/transactions.json`) — Concordium Testnet rehearsal endpoint (`50/day`, no per-seller cap).
  - **`custom`:** Any operator-configured HTTPS URL passing SSRF validation + `GET /supported` preflight.
  - **CLI & Panel:**
    ```bash
    agent-os doctor --x402 --list-facilitators
    agent-os doctor --x402 https://seller.example/paid --facilitator fizzl-testnet-sponsored
    ```
    Supports read-only `/transactions.json` reconciliation by `txHash` or `decisionReceiptDigest` memo and surfaces actionable `429` cap fallback advice (`seller-prepaid-fees` with `feesUrl` or `self-hosted`).

---

## 3. HA Multi-Instance Lobby (`PostgresStore` + Pub/Sub) & Enterprise OIDC/SAML SSO (`AO-16C`)

- **Advisory-Lock Fencing & OCC (`packages/lobby-server/src/postgres-store.ts`, `pubsub-adapter.ts`):** `PostgresStateCoordinator` provides driver-agnostic `pg_try_advisory_xact_lock` worker fencing (`FENCE_LOCK_CONTENDED`) and versioned optimistic concurrency (`OCC_VERSION_CONFLICT`), paired with `LobbyPubSubAdapter` (`InMemoryPubSubAdapter` / `UpstashRestPubSubPublisher`) for echo-free multi-pod WebSocket fanout.
- **Non-Custodial Enterprise SSO (`packages/lobby-server/src/enterprise-sso.ts`):** `verifyOidcIdToken()` (`EdDSA` / `ES256` / `RS256`) and `verifySamlAssertion()` map verified IdP groups (Okta, Entra ID, Keycloak) onto 4-tier Org RBAC (`owner` | `approver` | `operator` | `viewer`). `assertNotBareSsoForSignedDecision()` enforces **`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`** so bare SSO tokens alone can never approve signed actions.

---

## 4. Trace-to-Eval Replay Lab & Evidence-Based Model Router (`AO-16D`)

- **Golden Benchmarks (`packages/providers/src/evidence-router.ts`, `agent-os/scripts/eval-replay-cli.ts`):**
  ```bash
  agent-os eval replay ./golden.agent-os-eval.json --models unsloth-local:qwen2.5-coder:14b,anthropic:claude-sonnet-4 --json
  ```
  Exports secret-scrubbed, SHA-256-sealed `.agent-os-eval.json` fixtures (`SECRET_LEAK_BLOCKED` on raw secrets), ranks models by `TaskVerifierContract` pass rate, USD per passed task, and p50/p95 latency, and emits human-reviewable routing diff proposals (`HUMAN_APPROVAL_REQUIRED` blocks silent routing changes).

---

## 5. Built-In Mobile Companion PWA & Remote M-of-N Push-to-Sign (`AO-16E`)

- **Zero-Install PWA (`apps/lobby-web/companion.html`, `manifest.webmanifest`, `sw.js`):** Served directly from `apps/lobby-web` with a hardened service worker that never caches `/api/` responses or auth tokens.
- **Short-Lived QR Pairing & Guards (`packages/lobby-server/src/companion-pairing.ts`):** Single-use, 5-minute TTL HMAC QR tokens (`409 PAIRING_TOKEN_REPLAYED`, `410 PAIRING_TOKEN_EXPIRED`), SSRF-guarded secret-redacted push alerts, and remote Passkey (`ES256`) / WalletConnect v2 co-signing preserving `403 VOICE_CANNOT_SIGN`, `409 TERMS_DIGEST_MISMATCH`, and `AGENT_OS_ALLOW_REMOTE_EXECUTION=0`.

---

## Verification Suite

```bash
npm run build-sdk
npm run typecheck-scripts
npm run verify-live-os-sandbox
npm run verify-marketplace-reputation
npm run verify-ha-lobby-sso
npm run verify-eval-replay
npm run verify-mobile-companion
npm run verify-phase16-e2e
```
