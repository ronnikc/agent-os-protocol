<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 17 — Unified Control-Plane UI, Universal Agent Governance Bridge (TS + Python), Policy-Scoped Browser Sandbox, Live Concordium Escrow/Fizzl Rehearsal & Supply-Chain/Chaos Hardening (`v2.5.0`)

**Status** — **Complete (`v2.5.0`)** · Sprints `17.0.0`–`17.5.0` implemented and verified.

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Release Evidence](release-evidence.md) · [External Bridge & Browser Guide](../external-agent-bridge-and-browser-sandbox.md) · [Phase 16 plan](../phase-16/README.md)

---

## Release objective

Phases 1–16 (`v2.4.0`) established the full sovereign Desktop workstation, embedded non-custodial Concordium Wallet, multi-user M-of-N Remote Swarm Lobbies, live EUDI OID4VP verification, federated cross-org A2A handoffs, signed Marketplace with proof-backed reputation, pluggable x402 facilitators (including opt-in Fizzl Mainnet/Testnet presets), verifier-gated escrow, EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Packs, live kernel OS sandboxing, HA Postgres + Enterprise SSO, Trace-to-Eval Replay, and the built-in Mobile Companion PWA.

**Phase 17 (`v2.5.0`) turns Agent OS Protocol into a 1-click unified UI control plane and the universal governance, payment, and compliance layer for any AI agent framework:**

1. **Live Panel & Remote Lobby Wiring for Phase 15–16 Controls (`AO-17A`):** Wire Phase 15–16 engines into live Desktop Panel & Remote Lobby HTTP routes and zero-CLI UI cards — **Federation & Escrow Console** (partner discovery, escrow lock/release/dispute, `FacilitatorRegistry` selector incl. Fizzl `/supported` + `/transactions` links), **Compliance & Policy Cockpit** (1-click EU AI Act / ISO 27001 / SOC 2 export + offline verify + SIEM test), and live **Mobile Companion QR Pairing & Co-Sign** routes (`/api/v1/agent-lobby/:id/companion/{pair,claim,approvals,cosign}`) wired directly into `apps/lobby-web/companion.html`.
2. **Universal External Agent Governance Bridge — TS + Python (`AO-17B`):** Ship the **5th public standalone npm SDK** (`@agent-os-protocol/governance-bridge`) and a **zero-dependency pure Python 3.10+ thin client** (`sdks/python/agent_os_bridge/`) so external LangGraph, CrewAI, AutoGen, OpenAI Agents SDK, Claude Agent SDK, and Vercel AI SDK agents inherit Agent OS M-of-N approvals, `TaskVerifierContract` gates, receipt-gated x402 payments (`FacilitatorRegistry`), and `.agent-os-audit.json` / EU AI Act Compliance Pack inclusion in ~5 lines of code.
3. **Policy-Scoped Agent Browser Sandbox & Visual Verifier (`AO-17C`):** Ship `@agent-os/browser-tools` giving agents safe, auditable web-app automation with per-mandate origin allowlists + SSRF blocking, mandatory human `DecisionReceipt` gating before form submissions / payment clicks / external navigation, automatic secret & PII redaction in DOM snapshots, and a `browser-assert` `TaskVerifierContract` verifier kind.
4. **Protocol-Level Escrow Commitment & Memo Schema (PLL-Ready, Zero Custom Smart Contracts) & Read-Only Fizzl Probes (`AO-17D`):** Agent OS intentionally avoids deploying custom Rust/WASM smart contracts and is waiting for Concordium's Protocol-Level Locking (PLL) upgrade. `escrow-contract-spec.ts` pairs `VerifierGatedEscrowEngine` with deterministic 32-byte commitment hashes and 34-byte `a0e5` Concordium transfer memos (`CCD` & `PLT`/`CIS2`) ready for native PLL binding, alongside strictly read-only Fizzl Testnet/Mainnet reachability probes (`scripts/probe-public-services.mjs fizzl-testnet|fizzl-mainnet`, `npm run verify-testnet-escrow-live` dry-run — zero mainnet spend, offline CI 100% network-independent).
5. **Supply-Chain Hygiene, GitHub Actions Node 24 Readiness, CycloneDX SBOM & Chaos Resilience Suite (`AO-17E`):** Remediate transitive `npm audit` findings cleanly, upgrade GitHub Actions workflows off deprecated Node 20 action pins, generate deterministic CycloneDX 1.5 SBOM artifacts attached to releases, and ship `verify-chaos-resilience` testing SQLite WAL crash recovery, Postgres advisory-lock contention failover, SIEM outage retry, facilitator `429` cap failover, and runaway confined-process termination.
6. **Phase 17 E2E Gate, 88th Bundled Skill & `v2.5.0` Release (`AO-17F`):** Add deterministic `npm run verify-phase17-e2e` (in `verify-all`), add the 88th bundled v1.1.0 skill (`universal-governance-bridge-browser-sandbox-and-live-cockpit`), upgrade 7 specialist agents, sync docs & website, and release **`v2.5.0`**.

> **Parked External Dependency:** Concordium Website ID remains cleanly parked awaiting Concordium's official specification.

---

## Architecture overview

```mermaid
flowchart LR
    UI["17.0 · Live Control-Plane UI\n(Federation/Escrow, Compliance/SIEM,\nLive Mobile Companion QR Routes)"]
    BRG["17.1 · Universal Governance Bridge\n(5th Public SDK @agent-os-protocol/governance-bridge\n+ Pure Python stdlib Client)"]
    BRW["17.2 · Policy-Scoped Browser Sandbox\n(@agent-os/browser-tools Origin Allowlist\n+ Human Submit Gate + DOM Redaction)"]
    CCD["17.3 · Concordium Escrow Spec &\nLive Testnet / Fizzl Rehearsal\n(CIS-2/PLT Schema + Live /supported Probe)"]
    SEC["17.4 · Supply-Chain, SBOM &\nChaos Resilience Suite\n(CycloneDX 1.5 + Node 24 Actions + Chaos)"]

    BRG --> UI
    BRW --> UI
    CCD --> UI
    SEC --> BRG
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [17.0.0 — Live Panel & Remote Lobby Wiring for Phase 15–16 Controls (`AO-17A`)](sprint-17.0.0.md) | Live `/api/compliance/*`, `/api/escrow/*`, `/api/v1/agent-lobby/:id/companion/{pair,claim,approvals,cosign}` routes, Panel Federation/Escrow & Compliance/SIEM UI wiring, interactive `companion.html` live API wiring | `npm run verify-phase17-ui-wiring` · `npm run verify-panel-live` · `npm run verify-ui` |
| [17.1.0 — Universal External Agent Governance Bridge (TS + Python) (`AO-17B`)](sprint-17.1.0.md) | 5th public standalone SDK `@agent-os-protocol/governance-bridge` (compiled ESM + `.d.ts` + `.tgz`), zero-dependency Python 3.10+ stdlib client `sdks/python/agent_os_bridge/`, LangGraph/CrewAI/Vercel AI SDK examples | `npm run verify-governance-bridge` · `npm run verify-sdk-packages` · `npm run verify-interop` |
| [17.2.0 — Policy-Scoped Agent Browser Tool & Visual Verifier (`AO-17C`)](sprint-17.2.0.md) | `@agent-os/browser-tools` per-mandate origin allowlist + SSRF block, human `DecisionReceipt` gate for submits/payments, secret/PII DOM redaction, `browser-assert` `TaskVerifierContract` kind | `npm run verify-browser-sandbox` · `npm run verify-security-firewall` |
| [17.3.0 — Protocol-Level Escrow Commitment Schema (PLL-Ready) & Read-Only Fizzl Probes (`AO-17D`)](sprint-17.3.0.md) | Canonical 32-byte escrow commitment & `a0e5` transfer memo encoders (`escrow-contract-spec.ts`, zero custom smart contracts — waiting for Concordium PLL), Fizzl HTTP-200 `errorReason` & `items[]` hardening, read-only `scripts/probe-public-services.mjs` Fizzl probes & offline commitment dry-run | `npm run verify-escrow-contract-spec` · `npm run verify-escrow-settlement` |
| [17.4.0 — Supply-Chain Hygiene, Node 24 Actions, CycloneDX SBOM & Chaos Suite (`AO-17E`)](sprint-17.4.0.md) | Transitive `npm audit` remediation, Node 24-ready GitHub Actions upgrades, CycloneDX 1.5 SBOM generator (`scripts/generate-sbom.mjs`) wired into releases, `verify-chaos-resilience` fault-injection suite | `npm run verify-chaos-resilience` · `npm run verify-desktop-packaging` |
| [17.5.0 — Phase 17 E2E Gate, 88th Bundled Skill & `v2.5.0` Release (`AO-17F`)](sprint-17.5.0.md) | `verify-phase17-e2e` (in `verify-all`), `docs/external-agent-bridge-and-browser-sandbox.md`, `docs/phase-17/release-evidence.md`, 88th bundled skill (`universal-governance-bridge-browser-sandbox-and-live-cockpit`), 7 specialist agent upgrades, docs/website sync → `v2.5.0` | `npm run verify-phase17-e2e` · `npm run verify-all` · `npm run verify-launch` |
