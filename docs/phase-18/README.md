<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 18 — Unified Execution Spine, Official npm/PyPI Launch, Zero-Code MCP Governance Proxy, Real CDP Browser Engine, Cohesive Live Panel UI & SQLite WAL Production Lobby (`v2.6.0`)

**Status** — **Implemented (`v2.6.0` ready)** · Sprints `18.0.0`–`18.5.0` delivered and verified across Ubuntu & Windows CI.

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Release Evidence](release-evidence.md) · [Adopt in 30 Seconds](../adopt-in-30-seconds.md) · [Phase 17 plan](../phase-17/README.md)

---

## Release objective

Phases 1–17 (`v2.5.0`) built every major building block: self-contained Desktop installers, non-custodial Concordium embedded wallet + passkeys, multi-user M-of-N Remote Swarm Lobbies, live EUDI OID4VP verification, federated A2A, signed Marketplace with proof-backed reputation, pluggable x402 facilitators (self-hosted + Fizzl Mainnet/Testnet verified live), verifier-gated escrow (PLL-ready commitment schema), Compliance Evidence Packs + redacted SIEM, rootless kernel OS sandboxes, Mobile Companion PWA, `@agent-os-protocol/governance-bridge` + zero-dependency Python `LocalGovernanceBridge`, `@agent-os/browser-tools`, CycloneDX 1.5 SBOMs, and 69 specialist agents / 91 bundled skills.

**Phase 18 (`v2.6.0`) unifies the entire platform so every subsystem plays together through one spine — and removes the final distribution, browser, UI, and persistence friction for real-world adoption:**

1. **Live npm (`@agent-os-protocol/*`) + PyPI (`agent-os-bridge`) Launch & Zero-Code MCP Governance Proxy (`AO-18A`):** Rename the 5 public standalone SDKs to the owned `@agent-os-protocol/*` npm scope, add PyPI OIDC Trusted Publishing for `agent-os-bridge` to `.github/workflows/publish-sdk.yml`, ship **`agent-os mcp-proxy`** to wrap *any* existing stdio or HTTP MCP server with `DecisionReceipt` mutation gating, spend caps, `InboundPromptFirewall`, and offline `.agent-os-audit.json` logging without changing agent code, and add runnable starter kits (`examples/langgraph-python/`, `examples/vercel-ai-sdk/`, `examples/mcp-governance-proxy/`).
2. **Unified `ExecutionGovernancePipeline` Spine (`AO-18B`):** Replace per-subsystem ad-hoc wiring with a single composable execution spine (`Mandate & PolicyRuleSet/OPA` → `InboundPromptFirewall` → `Human / M-of-N DecisionReceipt Gate` → `Confined Executor [OS Sandbox | Browser Sandbox | x402 Facilitator]` → `Independent Verifier [TaskVerifierContract | browser-assert]` → `Unified Audit / Compliance / SIEM / Eval-Trace Sink`) wired into `LocalWorkspaceToolExecutor`, `LocalApiRuntimeAdapter`, `BackgroundAgentRunner`, `AgentOsGovernanceBridge`, and `agent-os mcp-proxy`.
3. **Real Headless Browser Engine (Zero-Bloat CDP Transport) & Visual Verifier (`AO-18C`):** Upgrade `@agent-os/browser-tools` with a zero-dependency **Chrome DevTools Protocol (`CdpBrowserTransport`)** using Node 22's built-in `WebSocket` (plus optional Playwright adapter interface), password/PII-masked screenshot capture, deterministic DOM + visual diff assertions, and first-class registration inside `LocalWorkspaceToolExecutor` & `ExecutionGovernancePipeline`.
4. **Cohesive Live Panel Control Plane — Zero-CLI Interactive UI + SSE + Pair-Phone QR (`AO-18D`):** Build first-class, real-time interactive views in `agent-os-panel` wired directly to live Phase 15–17 backend routes (Compliance & Policy-as-Code Cockpit, Escrow & Fizzl Facilitator Console, Eval Replay comparison table, OS & Browser Sandbox Refusal Timeline), add a **1-click "Pair Phone" SVG QR modal** in the header wired to `/companion/pair` → `apps/lobby-web/companion.html`, and add a real-time **Panel SSE event stream** so approvals, refusals, escrows, and co-signatures update live with zero refresh.
5. **Production SQLite WAL Lobby Store & Unified `agent-os doctor --full` (`AO-18E`):** Switch hosted `lobby-server` (`deploy/ecosystem.config.cjs`) to crash-safe **SQLite WAL** by default (`AGENT_OS_LOBBY_STORE_BACKEND=sqlite|postgres|json`) with automatic lossless one-time migration from `lobby-store-db.json` and `/health` store telemetry; ship `agent-os doctor --full` validating the complete integrated stack (Node 22, OS Sandbox, Browser CDP, Local LLM/BYOK, Concordium RPC + read-only Fizzl `/supported`, SQLite/Postgres store, MCP proxy, SBOM).
6. **Full-Stack Cross-Layer E2E Gate, 92nd Bundled Skill, 30-Second Adoption Guide & `v2.6.0` Release (`AO-18F`):** Add deterministic offline `npm run verify-phase18-e2e` exercising every layer in a single continuous flow, add the 92nd bundled v1.1.0 skill (`unified-execution-spine-mcp-proxy-and-live-control-plane`), upgrade 7 specialist agents, publish `docs/adopt-in-30-seconds.md` & `docs/phase-18/release-evidence.md`, and release **`v2.6.0`** simultaneously to GitHub Releases, npmjs (`@agent-os-protocol/*`), and PyPI (`agent-os-bridge`).

> **Strategic Boundaries Preserved:**
> - **No custom Rust/WASM smart contracts:** Escrow remains **PLL-ready** (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`) waiting for Concordium's Protocol-Level Locking upgrade.
> - **Concordium Website ID:** Remains cleanly parked awaiting Concordium's official specification.

---

## Architecture overview

```mermaid
flowchart TB
    subgraph Callers["Any Agent / Client"]
        A1["Desktop Panel & Local CLI / API Agents"]
        A2["Background Tray Agents (SQLite WAL)"]
        A3["External TS / Python Agents\n(@agent-os-protocol/governance-bridge & agent-os-bridge)"]
        A4["Any MCP Client via\nagent-os mcp-proxy (Zero-Code)"]
    end

    subgraph Spine["18.1 · ExecutionGovernancePipeline (Single Shared Spine)"]
        P1["Mandate + PolicyRuleSet / OPA Gate"]
        P2["InboundPromptFirewall"]
        P3["Human / M-of-N DecisionReceipt Gate\n(Desktop Panel + Mobile Companion QR)"]
        P4["Confined Executors\nOS Sandbox · CDP Browser Sandbox · x402 Facilitator"]
        P5["Independent Verifiers\nTaskVerifierContract · browser-assert"]
        P6["Unified Evidence Sink\n.agent-os-audit.json · Compliance Pack · SIEM · Eval Replay"]
    end

    subgraph ControlPlane["18.3–18.4 · Durable Control Plane & Live UI"]
        S1["Hosted / Local Lobby\nSQLite WAL (default, auto-migrated) | Postgres | JSON"]
        S2["Live Panel UI + SSE Push\nCompliance · Escrow/Fizzl · Eval Lab · Sandbox · Pair Phone QR"]
    end

    A1 & A2 & A3 & A4 --> P1 --> P2 --> P3 --> P4 --> P5 --> P6
    P3 <--> S2
    P6 --> S1 --> S2
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [18.0.0 — Live npm (`@agent-os-protocol/*`) + PyPI (`agent-os-bridge`) Launch & Zero-Code MCP Governance Proxy (`AO-18A`)](sprint-18.0.0.md) | 5 public SDKs scoped to `@agent-os-protocol/*`, PyPI OIDC publish workflow, `agent-os mcp-proxy` stdio/HTTP gateway, 3 runnable starter kits | `npm run verify-mcp-proxy` · `npm run verify-sdk-packages` · `npm run verify-governance-bridge` |
| [18.1.0 — Unified `ExecutionGovernancePipeline` Spine (`AO-18B`)](sprint-18.1.0.md) | Single composable governance spine wired across `LocalWorkspaceToolExecutor`, `LocalApiRuntimeAdapter`, `BackgroundAgentRunner`, `AgentOsGovernanceBridge`, and `mcp-proxy` | `npm run verify-execution-spine` · `npm run verify-signed-execution` · `npm run verify-mandate-gates` |
| [18.2.0 — Real Headless Browser Engine (CDP Transport) & Visual Verifier (`AO-18C`)](sprint-18.2.0.md) | Zero-dependency Node 22 WebSocket `CdpBrowserTransport` + optional Playwright adapter, password/PII-masked screenshot capture, visual/DOM diff verifier, `LocalWorkspaceToolExecutor` tool wiring | `npm run verify-browser-cdp` · `npm run verify-browser-sandbox` |
| [18.3.0 — Cohesive Live Panel Control Plane (Zero-CLI UI + SSE + Pair-Phone QR) (`AO-18D`)](sprint-18.3.0.md) | Live interactive Panel UI views (Compliance/Policy Cockpit, Escrow/Fizzl Console, Eval Replay Lab, OS+Browser Sandbox Refusal Timeline), 1-click Pair Phone SVG QR modal, live SSE event bus | `npm run verify-panel-cockpit-live` · `npm run verify-phase17-ui-wiring` · `npm run verify-ui` |
| [18.4.0 — Production SQLite WAL Lobby Store & Unified `agent-os doctor --full` (`AO-18E`)](sprint-18.4.0.md) | `AGENT_OS_LOBBY_STORE_BACKEND=sqlite\|postgres\|json` (SQLite WAL default in `deploy/ecosystem.config.cjs` with lossless one-time migration from `lobby-store-db.json`), `/health` backend telemetry, unified `agent-os doctor --full` | `npm run verify-lobby-sqlite-migration` · `npm run verify-ha-lobby-sso` · `npm run verify-chaos-resilience` |
| [18.5.0 — Full-Stack Cross-Layer E2E Gate, 92nd Skill, 30-Second Adoption Guide & `v2.6.0` Release (`AO-18F`)](sprint-18.5.0.md) | `verify-phase18-e2e` (in `verify-all`), 92nd bundled v1.1.0 skill, 7 specialist agent upgrades, `docs/adopt-in-30-seconds.md`, `docs/phase-18/release-evidence.md`, simultaneous GitHub + npm + PyPI **`v2.6.0`** release | `npm run verify-phase18-e2e` · `npm run verify-all` · `npm run verify-launch` |
