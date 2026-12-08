<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 18 Risk & Gaps Register (`v2.6.0`)

| ID | Risk / Gap | Severity | Mitigation in Phase 18 |
| :--- | :--- | :---: | :--- |
| **R18-01** | **Renaming 5 public SDKs (`@agent-os/*` → `@agent-os-protocol/*`) breaks workspace imports or downstream examples** | High | Execute the rename atomically in Sprint 18.0.0 across `package.json`, all 21 workspace manifests, `tsconfig*.json`, `verify-sdk-packages.ts`, `publish-sdk.yml`, `examples/`, and docs; verify in dual-OS CI (`tsc -b`, `typecheck-scripts`, `verify-all`) before merging. |
| **R18-02** | **First-time npm / PyPI OIDC publish misconfiguration fails release workflow** | High | Test `.github/workflows/publish-sdk.yml` via `workflow_dispatch` (`dry_run: true`) prior to tagging `v2.6.0`; support both `NPM_TRUSTED_PUBLISHING=true` (OIDC) and `NPM_TOKEN` fallback, plus PyPI Pending Publisher OIDC for `agent-os-bridge`. |
| **R18-03** | **Zero-code `agent-os mcp-proxy` forwarding uninspected tool outputs or bypassing approval on aliased tool names** | High | Default-deny mutating classification (allowlist read-only tools explicitly; require verified `DecisionReceipt` for all others) and pass 100% of upstream tool responses through `InboundPromptFirewall` before returning to the MCP client. |
| **R18-04** | **CDP WebSocket browser control exposing host debugging port or capturing unredacted passwords in screenshots** | High | Restrict `CdpBrowserTransport` strictly to loopback (`127.0.0.1` / `localhost`) by default, inherit `PolicyScopedBrowserSession` origin allowlist + SSRF guard, and inject a CSS/DOM password & PII masking pass before every `Page.captureScreenshot`. |
| **R18-05** | **Hosted `lobby-server` SQLite WAL migration losing live lobbies or encrypted provider keys on deploy** | Critical | Run atomic transactional import from `lobby-store-db.json` into `lobby-store.sqlite`, verify exact entity counts before marking migration complete, retain original JSON as `.migrated.bak`, and validate crash-recovery + rollback in `verify-lobby-sqlite-migration`. |
| **R18-06** | **Panel SSE stream leaking secrets or overwhelming clients on high-frequency events** | Medium | Scrub all SSE payloads through `redactSensitiveText`, bind `/api/events` strictly to loopback/origin allowlist, and apply bounded event ring buffer + heartbeat cleanup on client disconnect. |
| **R18-07** | **Smart-contract scope creep vs. Concordium PLL roadmap** | Low (Policy) | Enforce `PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'` across all Phase 18 docs and code — zero custom Rust/WASM smart contracts written until Concordium PLL is available. |
| **R18-08** | **Parked Concordium Website ID specification** | Low (Parked) | Kept cleanly parked awaiting Concordium's official specification. |
