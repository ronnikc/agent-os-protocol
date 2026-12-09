<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 19 — Time-Travel Observability, Governed Event Connectors, Zero-Knowledge E2EE Multi-Device Sync, Live Signed Marketplace & Autonomous Multi-Facilitator Routing (`v2.7.0`)

**Status** — **Shipped (`v2.7.0`)** · Sprints `19.0.0`–`19.5.0` implemented, verified on dual-OS CI, and documented in [Release Evidence](release-evidence.md).

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Release Evidence](release-evidence.md) · [Phase 18 plan](../phase-18/README.md)

---

## Release objective

Phase 18 (`v2.6.0`) unifies the entire Agent OS runtime behind one `ExecutionGovernancePipeline` spine, launches live npm (`@agent-os-protocol/*`) and PyPI (`agent-os-bridge`) packages, ships zero-code `agent-os mcp-proxy`, adds zero-dependency CDP headless browser automation, delivers cohesive live Panel UI views with SSE + Pair-Phone QR, and moves the hosted Lobby onto crash-safe SQLite WAL.

**Phase 19 (`v2.7.0`) turns Agent OS Protocol into a continuously observable, multi-device, community-powered autonomous operations platform:**

1. **Time-Travel Trace Debugger & Unified FinOps Cost Ledger (`AO-19A`):** Interactive step-by-step execution waterfall in Desktop Panel inspecting every LLM turn, `mcp-proxy` call, CDP redacted screenshot, `InboundPromptFirewall` defang, `DecisionReceipt`, x402 payment, and verifier verdict — with **1-click "Fork & Replay from Step N"** into a Local Sandbox or `.agent-os-eval.json` fixture, plus a unified per-org / per-agent / per-task **Token + USD + CCD/PLT Cost Ledger** with CSV/JSON finance exports.
2. **Governed Event Connectors (GitHub / Slack / Discord) & Prometheus `/metrics` (`AO-19B`):** Signature-verified inbound **GitHub PR/Issue Connector** (`X-Hub-Signature-256`) and **Slack/Discord Approval Cards** posting canonical `terms_digest` + 1-tap deep-links to Mobile Companion PWA / Desktop Panel (strictly preserving `403 CRYPTOGRAPHIC_RECEIPT_REQUIRED` so unsigned chat clicks or GitHub comments can never forge approvals), plus an OpenMetrics / Prometheus `/metrics` endpoint on Lobby & Panel for SRE dashboards.
3. **Zero-Knowledge E2EE Multi-Device Sync (`AO-19C`):** Client-side **AES-256-GCM** encrypted sync derived from Passkey PRF / recovery material covering **Living Memory, Custom Skills, Agent Presets, and FinOps Policies ONLY** (strictly excluding raw workspace source code and wallet/vault private keys) — the Lobby/relay server only ever stores authenticated ciphertext blobs with OCC conflict resolution.
4. **Live Hosted Signed Marketplace Registry & 1-Click Publish/Install (`AO-19D`):** Turn `lobby.agent-os-protocol.com/api/v1/marketplace/*` into a live, searchable community registry for signed `agent-os-package/v1` skills, agents, MCP wrappers, verifiers, and Setup Blueprints — **requiring a Concordium `did:ccd:` verified publisher identity to publish** (preventing anonymous spam) while keeping search and 1-click Panel install open to everyone, backed by server-side signature & static safety verification, revocation-list sync, and proof-backed trust scores.
5. **Autonomous Multi-Facilitator Failover Router & Concordium PLL Adapter Boundary (`AO-19E`):** Ship `FacilitatorRouter` in `@agent-os-protocol/concordium-commerce` with ordered failover chains (`fizzl-mainnet-sponsored` → partner facilitator → `self-hosted` / user-paid CCD) reacting automatically to HTTP `200` `*_limit` / `seller_fee_credit_needed` and HTTP `429`/`5xx`, plus a clean **`PllEscrowTransport`** adapter interface ready to bind `VerifierGatedEscrowEngine` directly onto Concordium's native Protocol-Level Locking (PLL) upgrade once released — with **zero custom Rust/WASM smart contracts**.
6. **Phase 19 E2E Gate, Governance Overhead Benchmark, 93rd Bundled Skill & `v2.7.0` Release (`AO-19F`):** Add deterministic offline `npm run verify-phase19-e2e` (in `verify-all`), reproducible `scripts/verify-phase-19-benchmark.mjs` measuring p50/p95 ms governance overhead, the 93rd bundled v1.1.0 skill (`observability-e2ee-sync-live-marketplace-and-facilitator-routing`), 7 specialist agent upgrades, docs/website sync, and **`v2.7.0`** release across GitHub, npm (`@agent-os-protocol/*`), and PyPI (`agent-os-bridge`).

> **Strategic Boundaries Preserved:**
> - **No custom Rust/WASM smart contracts:** Escrow remains **PLL-ready** (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`) waiting for Concordium's Protocol-Level Locking upgrade.
> - **Zero-Knowledge Sync Boundary:** Raw workspace source files (owned by Git) and wallet/vault private keys (device-local only) are **never** included in E2EE cloud sync payloads.
> - **Concordium Website ID:** Remains cleanly parked awaiting Concordium's official specification.

---

## Architecture overview

```mermaid
flowchart LR
    EXT["19.1 · Governed Event Connectors\nGitHub PR/Issues · Slack/Discord\nApproval Deep-Links · /metrics"] --> OBS
    OBS["19.0 · Time-Travel Debugger &\nUnified FinOps Cost Ledger\n(Fork & Replay Step N + USD/CCD)"] --> SYNC
    SYNC["19.2 · Zero-Knowledge E2EE Sync\nMemory · Custom Skills · Presets · FinOps\n(No Source Code · No Vault Keys)"] --> MKT
    MKT["19.3 · Live Signed Marketplace\n(did:ccd: Verified Publish +\nOpen Search & 1-Click Panel Install)"] --> PAY
    PAY["19.4 · Multi-Facilitator Failover\nRouter & Concordium PLL Adapter\n(Fizzl -> Partner -> Self-Hosted)"]
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [19.0.0 — Time-Travel Trace Debugger & Unified FinOps Cost Ledger (`AO-19A`)](sprint-19.0.0.md) | Step-by-step execution waterfall, 1-click Fork & Replay from Step N into Local Sandbox / `.agent-os-eval.json`, unified Token + USD + CCD/PLT Cost Ledger (CSV/JSON export) | `npm run verify-time-travel-debugger` · `npm run verify-eval-replay` |
| [19.1.0 — Governed Event Connectors (GitHub / Slack / Discord) & Prometheus `/metrics` (`AO-19B`)](sprint-19.1.0.md) | `X-Hub-Signature-256` GitHub PR/Issue connector, Slack/Discord Approval Cards deep-linking to signed Desktop/Mobile Companion receipts (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`), OpenMetrics `/metrics` | `npm run verify-governed-connectors` · `npm run verify-interop` |
| [19.2.0 — Zero-Knowledge E2EE Multi-Device Sync (`AO-19C`)](sprint-19.2.0.md) | Passkey PRF / recovery-derived AES-256-GCM E2EE sync for Living Memory, Custom Skills, Agent Presets & FinOps Policies only (strictly blocking workspace code & vault keys), server ciphertext-only store + OCC | `npm run verify-e2ee-sync` · `npm run verify-memory-v3` |
| [19.3.0 — Live Hosted Signed Marketplace Registry & 1-Click Publish/Install (`AO-19D`)](sprint-19.3.0.md) | Live `/api/v1/marketplace/{publish,search,package,revocations}` on hosted Lobby requiring verified Concordium `did:ccd:` publisher identity to publish while keeping browse/install open, `agent-os marketplace publish`, 1-click Panel install | `npm run verify-live-marketplace-registry` · `npm run verify-signed-marketplace` · `npm run verify-marketplace-reputation` |
| [19.4.0 — Autonomous Multi-Facilitator Failover Router & Concordium PLL Adapter (`AO-19E`)](sprint-19.4.0.md) | Ordered `FacilitatorRouter` failover chains (HTTP 200 `*_limit` / `seller_fee_credit_needed` & 429/5xx -> re-signed `feePayer` binding) + zero-custom-contract `PllEscrowTransport` adapter boundary | `npm run verify-facilitator-router-pll` · `npm run verify-escrow-contract-spec` |
| [19.5.0 — Phase 19 E2E Gate, Governance Overhead Benchmark, 93rd Skill & `v2.7.0` Release (`AO-19F`)](sprint-19.5.0.md) | `verify-phase19-e2e` (in `verify-all`), `scripts/verify-phase-19-benchmark.mjs` p50/p95 overhead report, 93rd bundled skill, 7 agent upgrades, docs/website sync → **`v2.7.0`** across GitHub + npm + PyPI | `npm run verify-phase19-e2e` · `npm run verify-phase-19-benchmark` · `npm run verify-all` · `npm run verify-launch` |
