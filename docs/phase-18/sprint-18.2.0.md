<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 18.2.0 — Real Headless Browser Engine (CDP Transport) & Visual Verifier (`AO-18C`)

## Goal
Upgrade `@agent-os/browser-tools` from HTTP-only mock/fetch transport to real interactive JS-rendered web-app automation via zero-dependency **Chrome DevTools Protocol (CDP)** over Node 22's native `WebSocket`, with secret/PII-masked screenshot capture and first-class agent tool wiring.

## Deliverables
1. **Zero-Dependency CDP Transport (`packages/browser-tools/src/cdp-transport.ts`):**
   - Implements `BrowserTransport` over CDP WebSocket (`Page.navigate`, `Runtime.evaluate`, form submit/click, `Page.captureScreenshot`) using Node 22's native `WebSocket` — zero Playwright binary bloat required.
   - Enforces loopback-only debugging endpoint guard by default (`127.0.0.1` / `localhost`) and inherits all `PolicyScopedBrowserSession` origin allowlist, SSRF, action-budget, and `BROWSER_MUTATION_RECEIPT_REQUIRED` guarantees.
   - Exposes `PlaywrightBrowserTransportAdapter` interface for teams using Playwright.
2. **Redacted Screenshots & Visual/DOM Diff Verifier:**
   - Injects a pre-capture masking pass over `<input type="password">` and secret/PII selectors before PNG capture so sensitive values never leak into visual artifacts.
   - Extends `runBrowserAssertVerifier()` with optional `baselineSnapshotSha256` / `maxDomDriftRatio` regression checks.
3. **Agent Tool Registration (`packages/adapters`):**
   - Registers `browser_inspect`, `browser_submit`, and `browser_assert` inside `LocalWorkspaceToolExecutor` routed through `ExecutionGovernancePipeline` (disabled unless explicit `allowedOrigins` are granted in the mandate).
4. **Verification (`agent-os/scripts/verify-browser-cdp.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Deterministic offline mock CDP WebSocket server testing real WebSocket JSON-RPC handshake, navigation, DOM extraction, prompt-injection defanging, password-masked screenshot capture, receipt-gated submit, and `LocalWorkspaceToolExecutor` browser tool integration.
