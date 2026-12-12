<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 27 — Live Human-in-the-Loop Channels, Drop-In Framework Adapters, Unified x402 Commerce & Verifiable Agent Provenance (`v3.8.0`)

**Status** — **Implemented & Verified ([Release Evidence](release-evidence.md))** · Targets **`v3.8.0`** across TypeScript, Python, Go, Rust, Browser Auditor Portal, CLI, and Concordium Commerce surfaces.

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Phase 28 plan](../phase-28/README.md) · [Phase 26 plan](../phase-26/README.md)

---

## Release objective

With **Phase 26 (`v3.7.0`)**, Agent OS Protocol established production Open Protocol `v1.2` Hybrid Post-Quantum Cryptography (`FIPS-203/204/205`) across 4 languages, Concordium on-chain root-of-trust verifiers, Identity Evidence Bridge, and the x402 `buyer-requirements` / `concordium-buyer-proof` second implementation.

**Phase 27 (`v3.8.0`) closes the "last mile" between cryptographic protocol excellence and effortless day-one developer adoption & live operations:**

1. **Async Human-in-the-Loop Approval Channels (`AO-27A`):** Add `bridge.requestAndWaitForApproval()` across TypeScript & Python with non-authorizing push-to-approve notifications (Desktop Panel, Mobile Companion PWA, Slack, Discord, Webhooks) that open signed Passkey / Concordium / Hybrid `ML-DSA-65` handoff URLs (`CHAT_NOTIFICATION_CANNOT_SIGN`), automatically resuming paused external agents once a verified `DecisionReceipt` arrives.
2. **Drop-In Framework Middleware Adapters (`AO-27B`):** Ship zero-bloat framework adapters (`1 import, 3 lines`) for **Vercel AI SDK**, **OpenAI Agents SDK**, **Anthropic Claude Agent SDK / Claude Code**, **LangGraph (TS & Python)**, **CrewAI**, and **Google ADK**, plus `agent-os init --framework <name>` scaffolding runnable governed starters in 10 seconds.
3. **Unified Governed x402 Commerce Pipeline (`AO-27C`):** Unify all 6 x402 safety primitives into a single fail-closed orchestrator (`payGovernedX402`) covering `402` preflight + `buyer-requirements`, `x402-doctor` seller badge verification, PayOnce EU VoP + idempotency, human approval + linkable `concordium-buyer-proof` consent, multi-facilitator settlement, and post-settlement `fizzl-fzdl-v1` Merkle delivery-proof + Jev verdict verification (keeping escrow abstracted behind `PllEscrowTransport` until Concordium PLL launches Jan 27 and Fizzl `/delivery/:tx` launches Dec 16, scheduled for live smoke testing in Phase 28).
4. **Cryptographic `ExecutionAttestation` (`AO-27D`):** Extend Open Protocol `v1.2` with SLSA-style provenance for AI agents (`spec/v1.2/execution-attestation.md` + Draft 2020-12 schema + real FIPS-204/205 vectors) binding human `DecisionReceipt`, `DelegationChain`, model/provider/skill hashes, tool-call & file-diff Merkle roots (zero raw secrets/PII), and `VerificationVerdict` under Hybrid `Ed25519 + ML-DSA-65` / `SLH-DSA-SHA2-128s`.
5. **Real-Time Fleet Kill-Switch, Zero-Token Behavioral Circuit Breakers & `agent-os watch` (`AO-27E`):** Sub-second emergency revocation stream (`KillSwitchController` + SSE/in-process broadcast across Panel, Lobby, MCP Proxy, and `GovernanceBridge`), deterministic velocity/loop/spend-spike circuit breakers (`CIRCUIT_BREAKER_TRIPPED`), and a live `agent-os watch` terminal cockpit.
6. **Real Browser-Side FIPS-204/205 Verification & Conformance CLI (`AO-27F`):** Bundle real pure-JS `@noble/post-quantum` FIPS-204 `ML-DSA-65` & FIPS-205 `SLH-DSA-SHA2-128s` verification directly into `apps/auditor-portal` and `/try/#pqc`, polish `npx @agent-os-protocol/conformance verify --v1.2`, and lock `verify-phase27-e2e` into dual-OS CI.

---

## Sprint map

| Sprint | Ticket | Theme | Verification Gate |
|---|---|---|---|
| [27.0.0](sprint-27.0.0.md) | `AO-27A` | Async Human-in-the-Loop Approval Channels (`requestAndWaitForApproval`) | `npm run verify-approval-channels` |
| [27.1.0](sprint-27.1.0.md) | `AO-27B` | Drop-In Framework Middleware Adapters (TS & Python) + `agent-os init --framework` | `npm run verify-framework-adapters` |
| [27.2.0](sprint-27.2.0.md) | `AO-27C` | Unified Governed x402 Commerce Orchestrator (`payGovernedX402`) | `npm run verify-governed-x402-pipeline` |
| [27.3.0](sprint-27.3.0.md) | `AO-27D` | Cryptographic `ExecutionAttestation` (Open Protocol `v1.2` + Hybrid PQ) | `npm run verify-execution-attestation` |
| [27.4.0](sprint-27.4.0.md) | `AO-27E` | Real-Time Fleet Kill-Switch, Behavioral Circuit Breakers & `agent-os watch` | `npm run verify-kill-switch-and-breakers` |
| [27.5.0](sprint-27.5.0.md) | `AO-27F` | Real Browser-Side FIPS-204/205 Auditor Portal, Conformance CLI & Phase 27 E2E | `npm run verify-phase27-e2e` |

---

## External dependency timing discipline

- **Fizzl `/delivery/:tx` live launch:** December 16, 2026 — Phase 27 wires `payGovernedX402` offline against the locked `fizzl-fzdl-v1` schema and golden vectors; live testnet/mainnet smoke verification runs in **Phase 28 (`AO-28D`)**.
- **Concordium Protocol-Level Escrow (PLL) launch:** January 27, 2027 — Phase 27 keeps escrow cleanly behind `PllEscrowTransport`; the live on-chain PLL transport adapter ships in **Phase 28 (`AO-28D`)**.
