<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 11 Architecture Specification

## 1. Unified Local & Cloud API Provider Layer (`AO-11A`)
- **Anthropic-Compatible Auth & Loopback Support (`packages/providers/src/anthropic-compatible.ts`):**
  - Support both standard `x-api-key` (`ANTHROPIC_API_KEY`) and `Authorization: Bearer <token>` (`ANTHROPIC_AUTH_TOKEN`, used by Unsloth Desktop and compatible Anthropic gateways).
  - Support optional keyless loopback endpoints (`allowKeylessLocal: true` strictly when `isSafeLocalBaseUrl(baseUrl)` passes loopback validation — never for remote hosts).
- **Local Offline Tool-Calling & Unsloth Discovery (`packages/providers/src/local-offline.ts`):**
  - Parse OpenAI-format `choices[0].message.tool_calls` (and streamed tool-call deltas) in `LocalOfflineProvider` so Ollama, LM Studio, and Unsloth OpenAI endpoints execute structured tool loops cleanly.
  - Extend `discoverLocalModels()` to probe **Unsloth Desktop** (`http://127.0.0.1:8888/v1/models` with optional `ANTHROPIC_AUTH_TOKEN`/`UNSLOTH_AUTH_TOKEN`, configurable via `UNSLOTH_BASE_URL`), alongside Ollama (`:11434`) and LM Studio (`:1234`).
  - Add `unsloth-local` preset in `loadProviderConfigsFromEnv()` defaulting to Anthropic `/v1/messages` dialect on `http://127.0.0.1:8888`.
- **First-Class Local `api` Runtime (`packages/adapters/`, `agent-os/scripts/agent-os-panel-server.ts`):**
  - Register a Local Mode `api` runtime factory in `MultiplexedAgentHost` and `/api/runtimes` so users with zero CLI runtimes installed can launch full specialist agent teams immediately against Unsloth Desktop, Ollama, LM Studio, or any cloud API.

## 2. Cross-Platform Local Workspace Tool-Use Engine (`AO-11B`)
- **`LocalWorkspaceToolExecutor` (`packages/adapters/src/local-tools.ts`):**
  - **File tools:** `read_file`, `write_file`, `edit_file`, `list_files`, `search_files` — all strictly confined inside `activeWorkspaceDir` (or active `LocalSnapshotSandbox.sandboxWorkDir`) via `resolveWorkspaceSafePath()` and `isBlockedWorkspacePath()` (`.env*`, `*.pem`, `*.key`, SSH keys, vault files, `.git` internals).
  - **Cross-platform shell tool (`run_shell` + `poll_shell_job`):**
    - OS-aware shell resolver (`resolveLocalShell()`):
      - **Windows:** `pwsh` (PowerShell 7+) → `powershell.exe` (Windows PowerShell 5.1), with optional `AGENT_OS_SHELL=git-bash` override.
      - **macOS:** `zsh` → `bash` → `sh` (optional `AGENT_OS_SHELL=pwsh` override).
      - **Linux:** `bash` → `sh` (optional `AGENT_OS_SHELL=pwsh` override).
    - Always runs with `buildSanitizedChildEnv()` (stripping BYOK API keys and cloud secrets from child processes), bounded model-chosen timeouts (clamped to operator max cap), output size caps + secret redaction, and optional detached background job handles for long builds/servers.
    - When `LocalSnapshotSandbox` is active, commands run rooted in `sandboxWorkDir` so host files remain untouched until approved Apply (with 1-click Undo) and optional Phase 10 `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1` gating.
  - **Local Git / GitHub CLI & MCP Tool Bridge:**
    - Safe structured `git_status`, `git_diff`, `git_branch` helpers plus controlled `gh` invocation (never bypassing push/merge approval rules).
    - Dynamic **Local MCP Tool Bridge** (`McpToolBridge`) that connects over stdio/HTTP to `lobby-mcp-server` (13 tools including `request_approval` and `get_decision_receipt`) and any enabled server in `LocalMcpRegistry`, translating MCP JSON Schemas into Anthropic/OpenAI/Gemini tool declarations automatically.

## 3. Adaptive Execution Harness Profiles, Resource Meter & Editable Context (`AO-11C`)
- **Dual Harness Profiles (`harnessProfile: 'structured' | 'minimal-shell' | 'auto'`):**
  - **`structured`:** Full typed toolset (`read_file`, `write_file`, `edit_file`, `list_files`, `search_files`, `run_shell`, `git_*`, `lobby` & MCP tools) plus concise role/skill instructions. Automatically chosen by `auto` for local open-weights models (`unsloth-local`, `ollama-local`, `lmstudio-local`) and smaller cloud models where explicit schemas maximize tool reliability.
  - **`minimal-shell`:** Concise ~200-word environment prompt + single sandboxed `run_shell` tool (with model-chosen timeouts & async jobs) + `context_manage` tool (plus lobby coordination tools when in a multi-agent room). Automatically selectable by `auto` (or explicit per-agent override) for frontier cloud models to eliminate tool-schema bloat and reduce token costs.
- **Per-Turn Resource Meter (`ResourceMeter`):**
  - Appends a compact single-line telemetry footer to every tool-result turn:
    `[meter: ctx 22% (28.4k/128k) | cached 64% | turn 5/25 | spent $0.03/$2.00 | elapsed 14.2s]`
  - Gives both local (smaller context window) and cloud models real-time visibility into context pressure, cache hit ratio, remaining turns, FinOps budget, and wall-clock time.
- **Model-Editable Working Context (`context_manage`):**
  - Exposes a safe `context_manage` operation (`list_turns`, `prune_tool_output`, `compact_range`) allowing the model to trim verbose historical tool outputs (e.g., old test/build logs) into concise summaries without losing active diffs or breaking prompt-cache prefixes on recent turns.
  - Replaces hardcoded `maxLoops = 10` with configurable `maxToolTurns` (default `25`, bounded by `WorkspaceFinOpsGuard`).
- **Hosted Lobby Alignment (`packages/lobby-server/src/server.ts`):**
  - Hosted `ApiRuntimeAdapter` sessions gain the same `harnessProfile` selector, `ResourceMeter`, `context_manage` pruning, and optional sandboxed `run_shell` inside disposable Hosted Sandbox Workspaces (with FinOps + wall-clock caps and audit logging).

## 4. Brand-New Machine Onboarding & Optional Remote Lobby Bridge (`AO-11D`)
- **Cross-Platform Environment Doctor (`agent-os doctor` v2 & `GET /api/setup/doctor`):**
  - Checks every prerequisite cleanly on Windows, macOS, and Linux: `node` (≥ 22.19), `git` (+ configured `user.name`/`user.email`), `gh` (+ `gh auth status`), shells (`pwsh`, `powershell.exe`, `git-bash`, `bash`, `zsh`), `node:sqlite` WAL, optional `docker`/`podman`, CLI runtimes (`claude`, `codex`, `gemini`), and running local LLM servers (Unsloth `:8888`, Ollama `:11434`, LM Studio `:1234`).
  - For every missing tool, returns exact **OS-specific install recipes** (`winget`/`scoop` on Windows, `brew` on macOS, `apt`/`dnf`/`pacman` on Linux — including PowerShell 7, Git, GitHub CLI, and Node.js LTS) plus optional interactive execution in `agent-os setup` ONLY after explicit user confirmation.
- **Live Provider & Tool-Calling Probe (`POST /api/providers/test-connection`):**
  - Validates URL safety (`isSafeLocalBaseUrl` for local presets; HTTPS for remote), tests authentication (`Authorization: Bearer` vs `x-api-key`), lists available models, and runs a tiny 1-turn synthetic tool-calling probe to confirm the loaded model actually emits valid tool calls before launching an agent team.
- **Guided Optional Remote Lobby Bridge:**
  - Localhost works 100% standalone by default (zero account, zero wallet, zero remote server required).
  - Panel Setup Wizard & Lobby tab add a clear **"Bridge to Remote Lobby (Optional)"** card that tests connectivity to a target lobby URL, walks through non-custodial wallet sign-in if the lobby is private, and surfaces explicit opt-in toggles for `AGENT_OS_ALLOW_REMOTE_EXECUTION` and `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1` so remote lobbies cannot execute local shell commands without operator consent.
