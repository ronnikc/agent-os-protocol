<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 11.0.0 — Unsloth Desktop & First-Class Local API Providers (`AO-11A`)

## Goal
Make local and remote model APIs — specifically including **Unsloth Desktop** (Anthropic `/v1/messages` with `Authorization: Bearer`), **Ollama**, **LM Studio**, and cloud Anthropic/OpenAI/Gemini endpoints — first-class local runtimes in Agent OS Protocol with zero CLI prerequisites.

## Deliverables
1. **`packages/providers/src/anthropic-compatible.ts`:**
   - Support `Authorization: Bearer <token>` via `ANTHROPIC_AUTH_TOKEN` (or `authScheme: 'bearer'`) alongside standard `x-api-key` (`ANTHROPIC_API_KEY`).
   - Support optional keyless local loopback gateways (`allowKeylessLocal: true` only when `isSafeLocalBaseUrl(baseUrl)` succeeds; remote URLs still require credentials).
2. **`packages/providers/src/local-offline.ts` & `env-config.ts`:**
   - Parse OpenAI `tool_calls` (and tool-result message formatting) in `LocalOfflineProvider.complete()` and `stream()` so Ollama, LM Studio, and Unsloth OpenAI endpoints run full tool loops.
   - Add **Unsloth Desktop (`unsloth-local`)** preset (`http://127.0.0.1:8888`, `UNSLOTH_BASE_URL`, `UNSLOTH_AUTH_TOKEN` / `ANTHROPIC_AUTH_TOKEN`, `UNSLOTH_MODEL`) and extend `discoverLocalModels()` to probe Unsloth (`:8888/v1/models`) alongside Ollama (`:11434`) and LM Studio (`:1234`).
3. **Local Mode `api` Runtime Registration (`packages/adapters/`, `agent-os/scripts/agent-os-panel-server.ts`):**
   - Wire `createLocalApiRuntimeAdapter()` into `AdapterRegistry` / `MultiplexedAgentHost` and `/api/runtimes` so Local Mode detects configured local/cloud API providers as an immediately usable runtime (`api`) even when no CLI (`claude`, `codex`, `gemini`) is installed.
4. **Verification:** `agent-os/scripts/verify-local-api-providers.ts` (`npm run verify-local-api-providers`, wired into `verify-all` and `tsconfig.scripts.json`) testing mocked Unsloth Anthropic Bearer `/v1/messages` tool-calling, Ollama/LM Studio OpenAI `tool_calls` parsing, loopback SSRF rejection, and Local Mode `/api/runtimes` `api` availability.
