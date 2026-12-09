<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 21.2.0 — Native ACP Server/Client & Headless CLI / JSONL RPC (`AO-21C`)

## Goal
Make Agent OS Protocol a first-class **Agent Client Protocol (ACP)** agent for modern editors (Zed, JetBrains, Neovim, VS Code, Cursor, Antigravity), enable delegation-bounded external ACP agent orchestration, and ship crisp headless CLI ergonomics (`agent-os run`, `agent-os run rpc`, `agent-os replay`).

## Deliverables
1. **Native ACP JSON-RPC 2.0 Server (`packages/relay/src/acp-server.ts`, `agent-os acp`):**
   - Implement stdio ACP lifecycle (`initialize`, `session/new`, `session/prompt`, `session/cancel`, streaming `session/update`, and `session/request_permission` wired to `ExecutionGovernancePipeline` + canonical `terms_digest` signing deep-links).
2. **Governed External ACP Client Adapter (`packages/adapters/src/acp-client-adapter.ts`):**
   - Allow Agent OS Boss Agents to invoke external ACP coding agents under their own local sign-ins while enforcing `DelegationChain` bounds, `buildSanitizedToolEnv()` secret scrubbing, and `InboundPromptFirewall` output sanitization.
3. **Headless CLI & Terminal Replay (`agent-os/scripts/run-cli.ts`, wired in `bin/agent-os.mjs`):**
   - `agent-os run "<task>" [--json] [--agent <id>] [--budget-usd <n>]`
   - `agent-os run rpc` (line-delimited JSON-RPC session driver)
   - `agent-os replay <trace-or-audit-file>` (deterministic terminal trace/audit timeline viewer)
4. **Verification (`agent-os/scripts/verify-acp-and-cli.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves full ACP stdio handshake + governed permission refusal/approval round-trip, `AcpClientRuntimeAdapter` delegation enforcement, `agent-os run --json`, `agent-os run rpc`, and `agent-os replay` offline.
