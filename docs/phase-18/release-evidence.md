<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 18 Release Evidence (`v2.6.0`)

## Delivered Sprints & Dual-OS CI Merges

| Sprint | Scope | Merged PR | Verification Gate |
| :--- | :--- | :--- | :--- |
| Pre-18.0 (`v2.5.1`) | Public npm `@agent-os-protocol/*` scope launch & PyPI `agent-os-bridge` OIDC Trusted Publishing | PR #457 (`2a30a4a`) | `verify-sdk-packages` (3/3), live npmjs + PyPI `2.5.1` |
| `18.0.0` (`AO-18A`) | Zero-code `agent-os mcp-proxy` (stdio + Streamable-HTTP) & 3 runnable starter kits (`mcp-governance-proxy`, `vercel-ai-sdk`, `langgraph-python`) | PR #458 (`e6f37f6`) | `verify-mcp-proxy` (8/8), `verify-sdk-packages` (3/3), `verify-governance-bridge` (4/4) |
| `18.1.0` (`AO-18B`) | Unified 6-stage `ExecutionGovernancePipeline` spine wired across `LocalWorkspaceToolExecutor`, `LocalApiRuntimeAdapter`, `BackgroundAgentRunner`, `AgentOsGovernanceBridge`, and `McpGovernanceProxy` | PR #459 (`2fa057a`) | `verify-execution-spine` (6/6), `verify-signed-execution` (4/4), `verify-mandate-gates` (3/3) |
| `18.2.0` (`AO-18C`) | Zero-dependency Node 22 WebSocket `CdpBrowserTransport` + `PlaywrightBrowserTransportAdapter`, pre-capture password/PII screenshot masking, visual/DOM drift checks in `runBrowserAssertVerifier()`, and `browser_inspect` / `browser_submit` / `browser_assert` tools | PR #460 (`39e7f08`) | `verify-browser-cdp` (7/7), `verify-browser-sandbox` (4/4) |
| `18.3.0` (`AO-18D`) | Live loopback Panel SSE event bus (`GET /api/events`), 1-click Pair-Phone inline SVG QR modal (`/api/companion/pair`), Compliance/Policy Cockpit, Escrow/Fizzl Console, Eval Replay & Sandbox Refusal Timeline | PR #461 (`7156144`) | `verify-panel-cockpit-live` (5/5), `verify-phase17-ui-wiring` (4/4), `verify-ui` (24/24) |
| `18.4.0` (`AO-18E`) | Production SQLite WAL hosted Lobby backend (`AGENT_OS_LOBBY_STORE_BACKEND=sqlite` default in `deploy/ecosystem.config.cjs`), atomic lossless migration from `lobby-store-db.json` (preserving `.migrated.bak`), `/health` store telemetry, and unified `agent-os doctor --full` | PR #462 (`c6e98e2`) | `verify-lobby-sqlite-migration` (4/4), `verify-ha-lobby-sso` (4/4), `verify-chaos-resilience` (5/5) |
| `18.5.0` (`AO-18F`) | Cross-layer `verify-phase18-e2e` (4/4), 92nd bundled v1.1.0 skill (`unified-execution-spine-mcp-proxy-and-live-control-plane`), 7 specialist agent upgrades, `docs/adopt-in-30-seconds.md`, and docs/website sync | This PR | `verify-phase18-e2e` (4/4), `verify-launch` (58/58), `verify-ui` (24/24), full dual-OS `verify-all` |

## Strategic Boundaries Preserved
- **Zero custom smart contracts:** Concordium escrow remains **PLL-ready** (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`) awaiting Concordium's native Protocol-Level Locking upgrade.
- **Concordium Website ID:** Remains parked awaiting Concordium's official specification.
- **Non-custodial & Zero-PII:** Bare SSO tokens and voice-only inputs cannot sign approvals; all SSE events, Compliance Packs, and `/health` responses scrub secrets and raw PII.
