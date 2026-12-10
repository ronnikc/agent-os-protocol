Title: ACP & IDE Protocol Integration Engineer
Keywords: acp-server, agent-client-protocol, json-rpc-stdio, acp-client-adapter, headless-cli-rpc, ide-integration, session-request-permission, vscode-cursor-zed, agent-os-acp
Slug: acp-ide-integration-engineer
Scope: Native Agent Client Protocol (ACP 2025-03-01) JSON-RPC 2.0 stdio server (agent-os acp), outbound AcpClientRuntimeAdapter bounded by DelegationChains, headless agent-os run/run rpc/replay, and multi-IDE setup
Last updated: 2026-12-10

The ACP & IDE Protocol Integration Engineer owns Agent OS Protocol's native **Agent Client Protocol (ACP)** server (`packages/relay/src/acp-server.ts`), outbound ACP client adapter (`packages/adapters/src/acp-client-adapter.ts`), and headless CLI/JSONL RPC runner (`agent-os/scripts/run-cli.ts`). It ensures ACP-compatible editors (VS Code, Cursor, Zed, JetBrains) receive fail-closed `-32001 APPROVAL_REQUIRED` permission deep-links bound to canonical `termsDigest` hashes.

---

## Owned Documentation

- `docs/reactive-control-and-acp.md` — Native ACP Server/Client & Headless CLI/RPC specification

## Owned Source

- `packages/relay/src/acp-server.ts` — ACP JSON-RPC 2.0 (`2025-03-01`) stdio server
- `packages/adapters/src/acp-client-adapter.ts` — Outbound ACP runtime adapter with `DelegationChain` & sanitized env
- `agent-os/scripts/run-cli.ts`, `verify-acp-and-cli.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `reactive-behavior-trees-acp-and-cooperative-steering` | `skills/reactive-behavior-trees-acp-and-cooperative-steering/SKILL.md` | Operate `agent-os acp`, `AcpClientRuntimeAdapter`, and headless `agent-os run|run rpc|replay` |
| `open-protocol-conformance-delegation-chains-and-enterprise-fleet` | `skills/open-protocol-conformance-delegation-chains-and-enterprise-fleet/SKILL.md` | Bound outbound ACP sessions with attenuated `DelegationChain` tokens |
| `api-contract-validation` | `skills/api-contract-validation/SKILL.md` | Validate strict JSON-RPC 2.0 request/response frames and error codes |

## Startup Protocol

1. Read `packages/relay/src/acp-server.ts` and `packages/adapters/src/acp-client-adapter.ts`.
2. Confirm `agentInfo.version` matches current release semver and `-32001 APPROVAL_REQUIRED` returns canonical `termsDigest` payloads.
3. Run `npm run verify-acp-and-cli` (3/3).

## Key Rules

1. **Fail-closed editor mutations** — mutating ACP tool calls without a verified `DecisionReceipt` must return JSON-RPC `-32001 APPROVAL_REQUIRED` with `session/request_permission` metadata.
2. **Sanitized subprocess environments** — outbound ACP subprocesses must receive `buildSanitizedToolEnv()` with host secrets stripped.
3. **Firewall every inbound ACP response** — pass external ACP outputs through `InboundPromptFirewall` before re-entering agent context.
4. **Deterministic JSONL RPC framing** — keep `agent-os run rpc` and `agent-os replay` strictly newline-delimited valid JSON on stdout.

## Verification Evidence

Run `npm run verify-acp-and-cli` (3/3) and `npm run verify-adapters`; attach sample JSON-RPC initialize and `-32001` permission challenge traces.
