<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 18 Architecture Specification (`v2.6.0`)

## 1. Live npm (`@agent-os-protocol/*`) + PyPI (`agent-os-bridge`) Launch & Universal MCP Governance Proxy (`AO-18A`)

- **Public Package Scope & Registry Alignment:**
  - Migrate the 5 public standalone SDK package manifests from `@agent-os/*` (whose org is unavailable on npmjs.org) to **`@agent-os-protocol/*`** owned by the project:
    1. `@agent-os-protocol/protocol-core`
    2. `@agent-os-protocol/lobby-client`
    3. `@agent-os-protocol/concordium-commerce`
    4. `@agent-os-protocol/local-wallet`
    5. `@agent-os-protocol/governance-bridge`
  - Update workspace imports, `tsconfig.json`, `agent-os/scripts/verify-sdk-packages.ts`, and `.github/workflows/publish-sdk.yml`.
  - Add a Python wheel + sdist build and **PyPI OIDC Trusted Publishing** job (`pypa/gh-action-pypi-publish`) to `.github/workflows/publish-sdk.yml` for `agent-os-bridge` (`sdks/python/agent_os_bridge/`).
- **Zero-Code MCP Governance Proxy (`packages/governance-bridge/src/mcp-proxy.ts`, CLI `agent-os mcp-proxy`):**
  - Wraps **any** upstream stdio or Streamable-HTTP MCP server (`2024-11-05` JSON-RPC) without modifying either the MCP client (Claude Desktop, Cursor, Windsurf, LangGraph, CrewAI) or the upstream MCP server.
  - Classifies tool calls (`readOnly` vs `mutating` / `payment` via explicit policy rules or tool-name patterns):
    - Applies `PolicyRuleSet` + `AgentDelegationGrant` mandate check before forwarding `tools/call`.
    - Requires a verified human `DecisionReceipt` bound to canonical tool `terms_digest` for mutating/high-risk tool calls (fails closed with JSON-RPC `-32001 APPROVAL_REQUIRED` + `terms_digest` when absent).
    - Scans upstream tool outputs through `InboundPromptFirewall` (`scanAndSanitizeUntrustedInput`) to defang indirect prompt injections and redact leaked secrets before returning responses to the LLM.
    - Records every allowed call, refusal, and receipt into `.agent-os-audit.json` / Compliance Evidence Packs.
- **Runnable Starter Kits (`examples/`):**
  - `examples/langgraph-python/` (zero-server `LocalGovernanceBridge` + remote Lobby toggle)
  - `examples/vercel-ai-sdk/` (`@agent-os-protocol/governance-bridge` `wrapGovernedTool`)
  - `examples/mcp-governance-proxy/` (wrapping a mock stdio MCP server with `agent-os mcp-proxy`)

## 2. Unified `ExecutionGovernancePipeline` Spine (`AO-18B`)

- **Single Composable Pipeline (`packages/protocol-core/src/execution-pipeline.ts`):**
  - Defines `ExecutionGovernancePipeline` with deterministic ordered stages:
    1. `preflightMandateAndPolicy`: evaluates `AgentDelegationGrant` + `PolicyRuleSet` (and optional SSRF-guarded OPA hook), emitting typed `CapabilityRefusalRecord` on denial.
    2. `scanUntrustedInputs`: runs inbound arguments/context through `InboundPromptFirewall`.
    3. `enforceDecisionGate`: verifies single or M-of-N `DecisionReceipt`s against canonical `terms_digest` whenever `requireApproval` is active (supporting Desktop Panel & Mobile Companion PWA co-signing while rejecting bare SSO tokens and voice-only commands).
    4. `executeConfined`: delegates execution to the bound confined executor (`execConfinedProcess` / `LocalEgressProxy`, `PolicyScopedBrowserSession`, x402 `FacilitatorRegistry`, or upstream MCP proxy).
    5. `verifyOutcome`: executes any attached `TaskVerifierContract` (including `browser-assert`) and records hash-linked `VerificationVerdict`.
    6. `recordEvidence`: appends receipts, refusals, verdicts, and redacted execution traces to a unified sink (`auditBundle`, `compliancePack`, optional `EnterpriseSiemDispatcher`, and `.agent-os-eval.json` fixture buffer).
- **Platform-Wide Wiring:**
  - Wire `LocalWorkspaceToolExecutor` (`packages/adapters`), `LocalApiRuntimeAdapter`, `BackgroundAgentRunner` (`packages/lobby-server`), `AgentOsGovernanceBridge`, and `agent-os mcp-proxy` onto `ExecutionGovernancePipeline` so every runtime shares identical fail-closed guarantees and audit schema.

## 3. Real Headless Browser Engine (CDP Transport) & Visual Verifier (`AO-18C`)

- **Zero-Dependency CDP WebSocket Transport (`packages/browser-tools/src/cdp-transport.ts`):**
  - Implements `BrowserTransport` over **Chrome DevTools Protocol (CDP)** using Node 22's native `WebSocket` client (zero Playwright binary bloat required; connects to any local Chrome/Edge/Chromium `--remote-debugging-port` with strict loopback-only default guard).
  - Supports `Page.navigate`, `Runtime.evaluate` (read-only DOM extraction), controlled form fill/submit & click actions (gated by `PolicyScopedBrowserSession`'s human `DecisionReceipt` check), and `Page.captureScreenshot`.
  - Also exposes a clean `PlaywrightBrowserTransportAdapter` interface for teams already running Playwright.
- **Redacted Screenshot Capture & Visual/DOM Diff Verifier:**
  - Masks `<input type="password">` and secret/PII DOM selectors via injected redaction style overlay prior to PNG capture so sensitive fields never appear in saved screenshots.
  - Extends `runBrowserAssertVerifier()` with optional `baselineSnapshotSha256` / `maxDomDriftRatio` visual-DOM regression checks.
- **First-Class Agent Tool Registration:**
  - Registers `browser_inspect`, `browser_submit`, and `browser_assert` inside `LocalWorkspaceToolExecutor` routed through `ExecutionGovernancePipeline` (off by default unless `allowedOrigins` are explicitly granted in the workspace mandate).

## 4. Cohesive Live Panel Control Plane — Zero-CLI Interactive UI + SSE + Pair-Phone QR (`AO-18D`)

- **Panel Live Event Bus (`agent-os/scripts/panel-routes/events-routes.ts`):**
  - `GET /api/events` (Server-Sent Events `text/event-stream`, loopback-bound, zero secrets) broadcasting real-time events for `approval_updated`, `companion_cosigned`, `capability_refused`, `escrow_updated`, `background_run_updated`, and `eval_replay_completed`.
- **Cohesive Panel Interactive Views (`agent-os-panel/tabs/`):**
  - **Compliance & Policy Cockpit** (`ops-cockpit.js`): 1-click EU AI Act / ISO 27001 / SOC 2 export + download, drag/paste offline pack verifier, interactive `PolicyRuleSet` tester, and SIEM dry-run indicator wired to `/api/compliance/*`.
  - **Escrow & Facilitator Console**: live list of `VerifierGatedEscrowEngine` records, PLL-ready 32-byte commitment & `a0e5` memo preview, and interactive `FacilitatorRegistry` selector (`self-hosted` default + opt-in Fizzl Mainnet/Testnet presets with `/supported` & `/transactions` links) wired to `/api/escrow/*`.
  - **1-Click "Pair Phone" SVG QR Modal** in Panel header: calls `/companion/pair`, renders a zero-dependency inline SVG QR code pointing to `companion.html#pair=<token>`, displays countdown TTL, and reflects live Mobile Companion co-signs via SSE.
  - **Eval Replay & Sandbox Refusal Timeline**: renders `.agent-os-eval.json` model comparison matrices + live OS/Browser sandbox `CapabilityRefusalRecord` feeds.

## 5. Production SQLite WAL Lobby Store & Unified `agent-os doctor --full` (`AO-18E`)

- **Hosted Lobby SQLite WAL Store (`packages/lobby-server/src/sqlite-lobby-store.ts`):**
  - Implements durable `node:sqlite` WAL storage (`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;`) behind `AGENT_OS_LOBBY_STORE_BACKEND=sqlite|postgres|json`.
  - Automatic, atomic, idempotent one-time migration: on startup with `sqlite`, if `lobby-store.sqlite` is empty and a legacy `lobby-store-db.json` exists, imports all lobbies, encrypted provider keys, tasks, requests, KB entries, integrations, and nicknames without data loss and leaves the original JSON intact as `.migrated.bak`.
  - Updates `deploy/ecosystem.config.cjs` to default to `AGENT_OS_LOBBY_STORE_BACKEND=sqlite` and exposes `{ storeBackend, storeSchemaVersion, migratedFromJson }` on `/health` (zero secrets).
- **Unified `agent-os doctor --full` (`agent-os/scripts/setup-cli.ts`):**
  - Single diagnostic command inspecting: Node 22 version, OS Sandbox backend (`seatbelt`/`bwrap`/`CreateJobObjectW`), Browser CDP binary availability, Local LLM endpoints (Unsloth/Ollama/LM Studio) & BYOK env presence (masked), Concordium RPC & read-only Fizzl `/supported` reachability (`--online` opt-in), Lobby store backend health, `mcp-proxy` readiness, and CycloneDX SBOM freshness.

## 6. Full-Stack E2E Gate, 92nd Skill & `v2.6.0` Release (`AO-18F`)

- **`verify-phase18-e2e.ts` (offline, in `verify-all`):** Executes one integrated end-to-end scenario crossing `mcp-proxy` + `@agent-os-protocol/governance-bridge` (TS + Python `LocalGovernanceBridge`) → `ExecutionGovernancePipeline` → Mobile Companion QR + Desktop M-of-N approval → OS-confined tool + mock CDP Browser Sandbox (`browser-assert`) → Fizzl HTTP-200 cap fallback & reconciliation → SQLite WAL migration & persistence → Compliance Pack + CycloneDX 1.5 SBOM.
- **92nd Bundled Skill & Docs:** Adds `unified-execution-spine-mcp-proxy-and-live-control-plane` (v1.1.0), upgrades 7 specialist agents, publishes `docs/adopt-in-30-seconds.md` and `docs/phase-18/release-evidence.md`, and releases **`v2.6.0`** simultaneously across GitHub Releases, npmjs (`@agent-os-protocol/*`), and PyPI (`agent-os-bridge`).
