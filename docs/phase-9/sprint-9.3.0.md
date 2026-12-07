<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 9.3.0 — External Agent Kit Interop: MCP Approval Tools, Signed Outbound Webhooks & Replay Kit (`AO-9D`)

## Goal
Make it effortless for external agent frameworks (Concordium Agent Kit, Claude Code, Codex, Gemini CLI, Cursor, custom runtimes) to request structured human approval, subscribe to signed decision events, and replay/verify receipts offline.

## Deliverables
1. `packages/relay/src/lobby-mcp-server.ts`: add `request_approval` (accepting `title`, `description`, `category`, `mandate_ref`, `terms`, `context`) and `get_decision_receipt` (`request_id`) MCP tools (expanding Lobby MCP from 11 to 13 tools).
2. `packages/lobby-server/src/outbound-webhooks.ts`: `OutboundWebhookDispatcher` delivering SSRF-guarded signed event payloads (`request.decided`, `loop.checkpoint`, `handoff.reviewed`, `task.completed`) with `X-Agent-OS-Signature-256` (HMAC-SHA256) and optional Ed25519 signatures, bounded retries, and delivery audit logs; wired into `LobbyServer` and Local Panel (`AGENT_OS_OUTBOUND_WEBHOOK_URL`).
3. `examples/verifiable-approvals/`: runnable product-neutral reference kit containing a standalone loopback operator signer daemon and offline receipt replay verifier demonstrating acceptance of matching terms and rejection of mutated terms.
4. Verification script `agent-os/scripts/verify-interop.ts` (`npm run verify-interop`, wired into `verify-all`).
