Title: Local API Runtime, Cross-Platform Tools & Adaptive Harness
Keywords: unsloth-local, local-api, api-runtime, adaptive-harness, structured, minimal-shell, resource-meter, context-manage, local-tools, run-shell, mcp-bridge, machine-setup, onboarding, remote-lobby-bridge
Agents: runtime-adapter, backend, developer-experience-engineer, finops-steward, lobby-architect, boss-agent
When to use: When wiring, debugging, or extending local API LLM providers (Unsloth Desktop `:8888`, Ollama `:11434`, LM Studio `:1234`), `LocalApiRuntimeAdapter` (`id: 'api'`), cross-platform local tools (`LocalWorkspaceToolExecutor`, `StdioMcpToolBridge`), adaptive harness profiles (`structured` | `minimal-shell` | `auto`), per-turn `ResourceMeter`, `context_manage` pruning, or fresh-machine onboarding (`agent-os doctor` / `agent-os setup` / `/api/setup/*`).
Version: 1.1.0
Last updated: 2026-12-07

Build, operate, and verify zero-CLI local and hosted API-runtime agents across Windows, macOS, and Linux using Phase 11 capabilities.

---

## Core Architecture

1. **First-Class Local API Providers (`@agent-os/providers`)**
   - `AnthropicCompatibleProvider`: supports `Authorization: Bearer` (`ANTHROPIC_AUTH_TOKEN` / `UNSLOTH_AUTH_TOKEN`), `x-api-key` (`ANTHROPIC_API_KEY`), keyless loopback gateways, and `cache_read_input_tokens` telemetry.
   - `unslothLocalProvider` (`id: 'unsloth-local'`, default `http://127.0.0.1:8888`, strict loopback SSRF guard).
   - `LocalOfflineProvider` (`ollama-local`, `lmstudio-local`): full OpenAI `tool_calls` parsing and `role: 'tool'` history formatting.
   - `discoverLocalModels()` probes Unsloth (`:8888/v1/models`), Ollama (`:11434/api/tags`), and LM Studio (`:1234/v1/models`).

2. **Cross-Platform Local Tools & MCP Bridge (`@agent-os/adapters`)**
   - `LocalApiRuntimeAdapter` (`id: 'api'`, registered in `runtimeRegistry`) drives local agents with zero external vendor CLI.
   - `resolveLocalShell()` selects Windows `pwsh` → `powershell.exe` / `git-bash`, macOS `zsh` → `bash` → `sh`, Linux `bash` → `sh` (overridable via `AGENT_OS_SHELL`).
   - `buildSanitizedToolEnv()` strips BYOK keys, cloud secrets, and Agent OS auth tokens from every child shell & MCP subprocess.
   - `LocalWorkspaceToolExecutor` confines `read_file`, `write_file`, `edit_file`, `list_files`, `search_files`, `git_status`, `git_diff`, `run_shell` (model-chosen `timeout_ms` + `background: true`), and `poll_shell_job` via `resolveWorkspaceSafePath` and `isBlockedWorkspacePath`.
   - `StdioMcpToolBridge` exposes `lobby-mcp-server` or user-enabled stdio MCP servers to API-runtime agents.

3. **Adaptive Harness Profiles, Resource Meter & Context Management**
   - `resolveHarnessProfile(requested, providerId)`: `auto` picks `structured` for local open-weights models (`unsloth-local`, `ollama-local`, `lmstudio-local`) and `minimal-shell` for frontier cloud models (`anthropic-compatible`, `openai-compatible`, `gemini-compatible`).
   - `ResourceMeter` appends compact per-turn `[meter: ctx % | cached % | turn N/M | $spend | elapsed]` telemetry (`$0.00 local` for offline models) and hard-stops cloud loops when `spendCapUsd` is reached.
   - `WorkingContextManager` (`context_manage`) supports `list_turns`, `prune_tool_output`, and `compact_range` while protecting the recent tail and prompt-cache prefix.

4. **Fresh-Machine Onboarding & Optional Remote Lobby Bridge**
   - `inspectMachinePrerequisites()` (`@agent-os-protocol/protocol-core`) checks Node (>= 22.19), Git (+ identity), `gh` (+ auth), shells (`pwsh`, `powershell.exe`, `zsh`, `bash`), `node:sqlite`, and Docker/Podman, returning OS-specific install recipes for Windows (`winget`/`scoop`), macOS (`brew`), and Linux (`apt`/`dnf`/`pacman`).
   - `testProviderConnection()` verifies loopback/HTTPS safety, lists models, and executes a 1-turn synthetic `ping_tool` call.
   - `probeRemoteLobbyBridge()` checks `/health` + `/discover` and surfaces `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` and `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`.

---

## Workflow

1. **Verify host environment first** — run `node bin/agent-os.mjs doctor` (or `GET /api/setup/doctor`) to confirm Node >= 22.19, Git, `gh`, shell, and running local LLM servers.
2. **Validate provider tool-calling before launching teams** — run `POST /api/providers/test-connection` or `node bin/agent-os.mjs setup --test` to confirm Bearer/API-key auth and real `tool_use`/`tool_calls` emission.
3. **Select the right harness profile** — default to `AGENT_OS_HARNESS_PROFILE=auto` so local open-weights models get typed `structured` schemas and frontier models get compact `minimal-shell` + `context_manage`.
4. **Enforce sandbox & secret boundaries** — point `LocalWorkspaceToolExecutor` at `LocalSnapshotSandbox.sandboxWorkDir` when previewing edits, never disable `buildSanitizedToolEnv()`, and keep `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` unless explicitly trusted.

---

## Input Schema

```yaml
provider_id: "unsloth-local | ollama-local | lmstudio-local | anthropic-compatible | openai-compatible | gemini-compatible"
base_url: "optional loopback URL (local) or https:// URL (remote)"
harness_profile: "auto | structured | minimal-shell"
shell_override: "optional pwsh | powershell | git-bash | zsh | bash"
workspace_dir: "active workspace or LocalSnapshotSandbox work directory"
```

## Output Schema

```yaml
status: "ready | degraded | blocked"
resolved_profile: "structured | minimal-shell"
tool_calling_verified: true
shell_resolved: "pwsh | powershell | git-bash | zsh | bash | sh"
verification_commands:
  - "npm run build-sdk"
  - "npm run verify-local-api-providers"
  - "npm run verify-local-agent-tools"
  - "npm run verify-adaptive-harness"
  - "npm run verify-onboarding-setup"
  - "npm run verify-phase11-e2e"
```

## Quality Gate

- [ ] Local providers (`unsloth-local`, `ollama-local`, `lmstudio-local`) strictly enforce loopback SSRF boundaries (`127.0.0.1` / `localhost` / `::1`).
- [ ] Child shell and MCP processes run with `buildSanitizedToolEnv()` (zero provider/cloud keys leaked).
- [ ] Workspace tools block path traversal and `.env` / private-key / vault reads.
- [ ] `npm run build-sdk && npm run verify-phase11-e2e` passes on both Ubuntu and Windows.

## Chain Metadata

```yaml
skill: local-api-and-adaptive-harness
stage: S1
suggested_next:
  - verifiable-decision-receipts
  - governance-audit-bundles
  - verification-gate
```

## Error Handling

- **Local LLM offline or missing tool template:** `testProviderConnection()` reports `reachable: false` or `toolCallingSupported: false` with actionable guidance — never fall back silently to unverified remote endpoints.
- **Missing OS tools on fresh laptop:** surface copyable OS-specific `winget`/`scoop` (Windows), `brew` (macOS), or `apt`/`dnf`/`pacman` (Linux) recipes without silently executing system installers.
- **Runaway cloud turns or context bloat:** `ResourceMeter` stops the loop at `spendCapUsd` / `maxToolTurns`; instruct the agent to call `context_manage` (`prune_tool_output` / `compact_range`).
