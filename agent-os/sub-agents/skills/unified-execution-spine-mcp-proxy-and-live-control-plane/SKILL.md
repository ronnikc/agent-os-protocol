Title: Unified Execution Spine, Zero-Code MCP Proxy, CDP Browser Engine & Live Control Plane
Keywords: execution-governance-pipeline, mcp-proxy, cdp-browser-transport, redacted-screenshot, panel-sse, pair-phone-qr, sqlite-wal-lobby, doctor-full, npm-agent-os-protocol, pypi-agent-os-bridge
Agents: api, backend, frontend, infrastructure, security, test, boss-agent
When to use: Operating or integrating the unified 6-stage ExecutionGovernancePipeline, wrapping any stdio/HTTP MCP server with `agent-os mcp-proxy`, driving headless browsers over zero-dependency CDP with password-masked screenshots, using the live Panel SSE & Pair-Phone SVG QR control plane, migrating hosted Lobbies to SQLite WAL, or running `agent-os doctor --full`.
Version: 1.1.0
Last updated: 2026-12-09

# Unified Execution Spine, Zero-Code MCP Proxy, CDP Browser Engine & Live Control Plane

## Overview

Phase 18 (`v2.6.0`) unifies all Agent OS execution surfaces through a single fail-closed **`ExecutionGovernancePipeline`** spine, launches live public packages on npmjs (`@agent-os-protocol/*`) and PyPI (`agent-os-bridge`), adds zero-code MCP wrapping (`agent-os mcp-proxy`), upgrades `@agent-os/browser-tools` to real headless Chrome DevTools Protocol (`CdpBrowserTransport`) with password/PII-masked screenshots, ships a live SSE + Pair-Phone SVG QR Panel Control Plane, and upgrades hosted `lobby-server` to crash-safe **SQLite WAL** by default with lossless JSON migration.

## Workflow

1. **Wrap Any External MCP Server Zero-Code (`AO-18A`):**
   - Run `npx agent-os mcp-proxy --read-only <tools> --audit-out .agent-os-audit.json -- <upstream-cmd> [args...]` (or `--upstream-http <https-url> --port 8787`).
   - Keep `--read-only` minimal: every unlisted tool defaults to `mutating` and fails closed with JSON-RPC `-32001 APPROVAL_REQUIRED` + canonical `termsDigest` until a verified human `DecisionReceipt` is supplied.
   - Verify all upstream MCP outputs pass through `InboundPromptFirewall` (defanging indirect prompt injections and redacting leaked credentials) and auto-flush `.agent-os-audit.json`.

2. **Route Every Execution Surface Through `ExecutionGovernancePipeline` (`AO-18B`):**
   - Construct one shared `ExecutionGovernancePipeline` (`@agent-os-protocol/protocol-core`) with active `mandate`, `policyRuleSet`, optional `opaEvaluator`, `quorumPolicy`, and `sink`.
   - Attach the shared pipeline to `LocalWorkspaceToolExecutor`, `LocalApiRuntimeAdapter`, `BackgroundAgentRunner`, `AgentOsGovernanceBridge`, and `McpGovernanceProxy` so mandate revocations, voice/SSO approval blocks, M-of-N quorums, and `TaskVerifierContract` verdicts apply uniformly and export into one hash-chained Compliance Evidence Pack.

3. **Run Policy-Scoped Headless Browser Automation Over Zero-Dep CDP (`AO-18C`):**
   - Connect `CdpBrowserTransport` strictly to loopback CDP endpoints (`ws://127.0.0.1:9222/...`, or opt-in `allowRemoteWss: true` for `wss://`).
   - Use `PolicyScopedBrowserSession.captureRedactedScreenshot()` so `<input type="password">` and secret/PII selectors are masked before `Page.captureScreenshot` and restored in `finally`.
   - Gate `browser_submit` behind canonical `computeBrowserMutationTermsDigest()` human `DecisionReceipt`s, and run `browser_assert` with `baselineSnapshotSha256` / `maxDomDriftRatio` regression checks.

4. **Operate Live Panel Control Plane, SSE & Pair-Phone QR (`AO-18D`):**
   - Subscribe to loopback `GET /api/events` (`text/event-stream`) for real-time secret-redacted `approval_updated`, `companion_cosigned`, `capability_refused`, `escrow_updated`, `background_run_updated`, and `eval_replay_completed` events.
   - Use header `📱 Pair Phone` (`POST /api/companion/pair`) to render a short-lived inline SVG QR targeting `/companion.html#pair=<token>` (inspect & co-sign only; remote execution stays disabled).
   - Operate Compliance export/verify, `PolicyRuleSet` testing, Escrow/Fizzl facilitator presets (PLL-ready zero-contract schema), Eval Replay, and Sandbox Refusal timelines inside the Ops Cockpit modal.

5. **Run Production SQLite WAL Lobby & `agent-os doctor --full` (`AO-18E`):**
   - Deploy hosted `lobby-server` with `AGENT_OS_LOBBY_STORE_BACKEND=sqlite` (default in `deploy/ecosystem.config.cjs`). On first boot, legacy `lobby-store-db.json` migrates atomically into `lobby-store.sqlite` WAL, verifying exact counts across lobbies, sealed keys, tasks, requests, KB, integrations, messages, and nicknames while keeping `.migrated.bak`.
   - Verify `GET /health` reports `{ ok: true, storeBackend: "sqlite", storeSchemaVersion: 2, journalMode: "wal" }` with zero secrets.
   - Run `npx agent-os doctor --full` (optionally `--online` for read-only Fizzl `/supported` probes) to validate the entire integrated stack in one command.

## Input Schema

```yaml
mode: mcp-proxy | execution-spine | browser-cdp | panel-sse | sqlite-lobby | doctor-full
organizationId: string
lobbyId: string
agentId: string
readOnlyTools: list<string>         # explicit allowlist for mcp-proxy
allowedOrigins: list<string>        # explicit browser origins for CDP sandbox
storeBackend: sqlite | postgres | json
onlineProbes: boolean               # default false; opt-in read-only Fizzl /supported checks
```

## Output Schema

```yaml
ok: boolean
pipelineTraces: integer
auditBundleSha256: string
compliancePackValid: boolean
storeBackend: sqlite | postgres | json
journalMode: string
sbomSpecVersion: "1.5"
```

## Quality Gate

- `npm run verify-mcp-proxy` passes (8/8)
- `npm run verify-execution-spine` passes (6/6)
- `npm run verify-browser-cdp` passes (7/7)
- `npm run verify-panel-cockpit-live` passes (5/5)
- `npm run verify-lobby-sqlite-migration` passes (4/4)
- `npm run verify-phase18-e2e` passes (4/4)

## Chain Metadata

```yaml
slug: unified-execution-spine-mcp-proxy-and-live-control-plane
stage: S4
suggested_next:
  - universal-governance-bridge-browser-sandbox-and-live-cockpit
  - production-scale-sandbox-marketplace-and-mobile-signing
  - security-and-hardening
```

## Error Handling

- **Missing or mismatched `DecisionReceipt`:** Fail closed (`-32001 APPROVAL_REQUIRED`, `BROWSER_MUTATION_RECEIPT_REQUIRED`, or `TERMS_DIGEST_MISMATCH`); surface canonical `termsDigest` for Desktop Panel or Mobile Companion signing.
- **Voice or bare SSO approval attempt:** Hard-rejected with `VOICE_OR_SSO_APPROVAL_BLOCKED` / `VOICE_CANNOT_SIGN`.
- **Non-loopback CDP endpoint or SSRF MCP URL:** Blocked before socket open; require explicit HTTPS / opt-in `allowRemoteWss`.
- **SQLite migration count mismatch:** Roll back transaction immediately and preserve original `lobby-store-db.json` untouched.
