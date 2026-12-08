<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 16 — Live Kernel Sandbox Confinement, Federated Marketplace & Pluggable x402 Facilitators, HA Enterprise Lobby + SSO, Eval Replay & Mobile Companion PWA (`v2.4.0`)

**Status** — **Complete (`v2.4.0`)** · Sprints `16.0.0`–`16.5.0` verified and documented ([Release Evidence](release-evidence.md) · [User Guide](../enterprise-scale-and-mobile-approvals.md)).

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Phase 15 plan](../phase-15/README.md)

---

## Release objective

Phases 1–15 (`v2.3.0`) delivered a self-contained sovereign Desktop workstation, embedded non-custodial Concordium Wallet, multi-user M-of-N Remote Swarm Lobbies, live EUDI OID4VP verification, background tray agents, local voice control, federated cross-org A2A handoffs, signed Marketplace manifests, verifier-gated x402 escrow, enterprise Compliance Evidence Packs, and cross-platform rootless OS sandbox specifications.

**Phase 16 (`v2.4.0`) hardens Agent OS Protocol for multi-instance enterprise production, gasless community x402 commerce, and always-reachable human governance:**

1. **Live Kernel OS Sandbox Execution & Per-Mandate Egress Allowlist (`AO-16A`):** Wire Sprint 15.4's rootless sandbox plans directly into live `LocalWorkspaceToolExecutor` and `BackgroundAgentRunner` execution across macOS (`sandbox-exec`), Linux (`bwrap`), and Windows (real Win32 Job Objects `CreateJobObjectW` + `KILL_ON_JOB_CLOSE` + memory/process caps in Tauri Rust), with per-mandate domain allowlists and violation `CapabilityRefusalRecord`s.
2. **Federated Marketplace Index, Verifier-Backed Reputation & Pluggable x402 Facilitator Registry (`AO-16B`):** Upgrade `agent-os-package/v1` into a live federated registry with publisher `did:ccd:` key-rotation/revocation lists, anti-Sybil **proof-backed reputation scores** computed strictly from signed `VerificationVerdict` + settled escrow receipts, 1-click x402 paid Skill/Verifier unlocks, and a **Pluggable x402 Facilitator Registry** (`self-hosted` default + opt-in community sponsored presets including **Fizzl** on Mainnet `https://checkout.fizzl.eu` and Testnet `https://ccd-facilitator.fizzl.eu` with `/supported`, `/transactions`, `/transactions.json` reconciliation, and graceful cap fallback).
3. **HA Multi-Instance Lobby (`PostgresStore` + Pub/Sub) & Enterprise OIDC/SAML SSO (`AO-16C`):** Lift the single-writer SQLite constraint on hosted lobbies with a transactional **PostgreSQL `LobbyStore` + advisory-lock worker fencing** and Redis/Upstash WebSocket fanout; add **OIDC/SAML SSO** (Okta, Entra ID, Keycloak) mapping enterprise groups → Org RBAC roles while keeping cryptographic approval signing strictly non-custodial (Passkey / Concordium / EUDI).
4. **Deterministic Trace-to-Eval Replay Lab & Evidence-Based Model Router (`AO-16D`):** Turn any Swarm run, Loop run, or `CapabilityRefusalRecord` into a reproducible golden benchmark fixture (`agent-os eval replay`), benchmark local & cloud models (Unsloth, Ollama, LM Studio, Claude, Gemini, OpenAI) side-by-side on `TaskVerifierContract` pass rate, latency, and USD cost, and feed human-approved win rates into `SmartDispatcher` / `HybridModelTierRouter`.
5. **Mobile Companion PWA & Remote M-of-N Push-to-Sign Approvals (`AO-16E`):** Build a zero-install Mobile Companion PWA directly inside `apps/lobby-web`, paired via QR + WebAuthn Passkey (`ES256`) or WalletConnect v2, so operators away from their desktop can inspect the exact `terms_digest`, diff summary, and verifier output on their phone and physically co-sign M-of-N `DecisionReceipt`s (zero server-held keys; `VOICE_CANNOT_SIGN` & `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` preserved).
6. **Phase 16 E2E Gate, 87th Bundled Skill & `v2.4.0` Release (`AO-16F`):** Add deterministic `npm run verify-phase16-e2e` (in `verify-all`), add the 87th bundled v1.1.0 skill (`production-scale-sandbox-marketplace-and-mobile-signing`), upgrade specialist agents, sync docs & website, and release **`v2.4.0`**.

> **Parked External Dependency:** Concordium Website ID remains cleanly parked in its dedicated identity slot until Concordium publishes the official specification.

---

## Architecture overview

```mermaid
flowchart LR
    KRN["16.0 · Live Kernel Sandbox\n(sandbox-exec · bwrap · Win32 Job\n+ Per-Mandate Egress Allowlist)"]
    MKT["16.1 · Federated Marketplace &\nPluggable x402 Facilitators\n(Proof Reputation + Fizzl Opt-In)"]
    HA["16.2 · HA Enterprise Lobby\n(PostgresStore + Pub/Sub\n+ OIDC/SAML SSO -> Org RBAC)"]
    EVL["16.3 · Trace-to-Eval Replay Lab\n(Golden Benchmarks + Evidence-\nBased SmartDispatcher Routing)"]
    MOB["16.4 · Mobile Companion PWA\n(apps/lobby-web QR Pairing +\nWebAuthn / WC2 M-of-N Co-Sign)"]

    KRN --> EVL
    MKT --> HA
    HA --> MOB
    EVL --> KRN
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [16.0.0 — Live Kernel OS Sandbox Execution & Per-Mandate Egress Allowlist (`AO-16A`)](sprint-16.0.0.md) | Real child-process confinement in `LocalWorkspaceToolExecutor` & `BackgroundAgentRunner` (`sandbox-exec`, `bwrap`, Win32 Job Object in Rust), per-mandate domain egress allowlist, violation `CapabilityRefusalRecord`s | `npm run verify-live-os-sandbox` · `npm run verify-os-sandbox` · dual-OS `rust-check` |
| [16.1.0 — Federated Marketplace Index, Verifier Reputation & Pluggable x402 Facilitators (`AO-16B`)](sprint-16.1.0.md) | Live Marketplace registry, `did:ccd:` publisher key rotation/revocation, proof-backed reputation (zero fake reviews), x402 paid pack unlocks, `FacilitatorRegistry` (`self-hosted` default + opt-in Fizzl Mainnet/Testnet presets + `/transactions.json` reconciliation) | `npm run verify-marketplace-reputation` · `npm run verify-signed-marketplace` · `npm run verify-receipt-commerce` |
| [16.2.0 — HA Multi-Instance Lobby (`PostgresStore` + Pub/Sub) & Enterprise SSO (`AO-16C`)](sprint-16.2.0.md) | Transactional PostgreSQL `LobbyStore` with advisory-lock fencing, Redis/Upstash pub-sub WS fanout, OIDC/SAML SSO group → Org RBAC mapping (non-custodial signing preserved) | `npm run verify-ha-lobby-sso` · `npm run verify-multi-user-lobby` · `npm run verify-hosted` |
| [16.3.0 — Deterministic Trace-to-Eval Replay Lab & Evidence-Based Model Router (`AO-16D`)](sprint-16.3.0.md) | `agent-os eval replay` golden fixtures from real runs/refusals, multi-provider benchmark matrix (`TaskVerifierContract` pass rate / latency / USD), human-approved `SmartDispatcher` routing updates | `npm run verify-eval-replay` · `npm run verify-self-learning` · `npm run verify-adaptive-harness` |
| [16.4.0 — Mobile Companion PWA & Remote M-of-N Push-to-Sign Approvals (`AO-16E`)](sprint-16.4.0.md) | Built-in `apps/lobby-web` installable Mobile Companion PWA, short-lived QR pairing, WebAuthn Passkey (`ES256`) & WalletConnect v2 remote M-of-N `DecisionReceipt` co-signing, push/webhook approval alerts | `npm run verify-mobile-companion` · `npm run verify-ui` · `npm run verify-in-app-signing` |
| [16.5.0 — Phase 16 E2E Gate, 87th Bundled Skill & `v2.4.0` Release (`AO-16F`)](sprint-16.5.0.md) | `verify-phase16-e2e` (in `verify-all`), `docs/enterprise-scale-and-mobile-approvals.md`, `docs/phase-16/release-evidence.md`, 87th bundled skill (`production-scale-sandbox-marketplace-and-mobile-signing`), specialist agent upgrades, docs/website sync → `v2.4.0` | `npm run verify-phase16-e2e` · `npm run verify-all` · `npm run verify-launch` |
