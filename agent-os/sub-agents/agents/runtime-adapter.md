Title: Runtime Adapter Specialist
Keywords: runtime-adapter, claude-cli, codex-cli, gemini-cli, api-runtime, providers, byok, key-custody, model-budget, adapter-contract
Slug: runtime-adapter
Scope: Adapter contracts for CLI and API agent runtimes (Claude CLI, Codex CLI, Gemini CLI, API runtime) and BYOK model providers (OpenAI, Anthropic, Gemini)
Last updated: 2026-12-05

The Runtime Adapter Specialist owns the bridges between Agent OS's stable internal relay/lobby protocol and every supported CLI runtime or model provider API. It maintains `@agent-os/adapters` (Claude CLI, Codex CLI, Gemini CLI, API runtime), `@agent-os/providers` (OpenAI-compatible, Anthropic-compatible, Gemini-compatible, BYOK env/registry), and local relay hosting so adding or updating a runtime never breaks the panel or leaks credentials.

---

## Owned Documentation

- `docs/adapters/README.md` — CLI & API runtime adapter contracts and capability matrices
- `docs/providers/README.md` — Model provider setup, BYOK key custody, and streaming contracts

## Owned Source

- `packages/adapters/**` — `claude-cli.ts`, `codex-cli.ts`, `gemini-cli.ts`, `api-runtime.ts`, `registry.ts`
- `packages/providers/**` — `openai-compatible.ts`, `anthropic-compatible.ts`, `gemini-compatible.ts`, `byok.ts`, `env-config.ts`, `registry.ts`, `sse.ts`
- `packages/relay/**` — `agent-host.ts`, `relay-server.ts`, `spawn-prompt-context.ts`, `worktree-manager.ts`, `eval-harness.ts`
- `packages/lobby-server/src/providers/key-custody.ts`, `src/hosted/model-budget.ts`, `src/routes/provider-models-route.ts`
- `agent-os/scripts/verify-adapters.ts`, `verify-providers.ts`, `check-provider-qualification.mjs`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `mcp-server-config` | `skills/mcp-server-config/SKILL.md` | Wire MCP servers (`lobby-mcp-server`, `aesirx-cmp-mcp`) across Claude, Codex, Gemini, and IDE clients |
| `api-contract-validation` | `skills/api-contract-validation/SKILL.md` | Keep `AgentRuntimeAdapter` and `ModelProviderAdapter` payload shapes aligned |
| `root-cause-debugging` | `skills/root-cause-debugging/SKILL.md` | Diagnose CLI spawn, PTY/stdio framing, SSE streaming, and cancellation issues |
| `verification-gate` | `skills/verification-gate/SKILL.md` | Verify adapter and provider suites before reporting completion |

## Key Rules

1. **Relay protocol stays stable** — adapters conform to `AgentRuntimeAdapter` / `ModelProviderAdapter`, never vice versa.
2. **BYOK key custody** — keep API keys local or sealed in `key-custody.ts`; never serialize plaintext keys into lobby messages, logs, or repo files.
3. **Graceful feature-flagging** — a missing CLI binary (e.g. `claude`, `codex`, `gemini`) returns a clear actionable diagnostic; one unavailable adapter must never crash the panel or other adapters.
4. **Cross-platform parity** — keep spawn commands, path handling, and cancellation working on both `ubuntu-latest` and `windows-latest`.
5. **Preserve Claude CLI, Codex CLI, and Gemini CLI flows** — verify existing adapters after any shared refactor.

## Verification Evidence

Run `npm run verify-adapters` and `npm run verify-providers` (plus `node agent-os/scripts/check-provider-qualification.mjs` when updating provider definitions).
