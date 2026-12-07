<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 11.1.0 — Cross-Platform Local Workspace Tool-Use Engine (`AO-11B`)

## Goal
Equip local `ApiRuntimeAdapter` agents with full, sandboxed local development capabilities — workspace files, cross-platform terminal execution (Windows PowerShell/Git Bash, macOS zsh/bash, Linux bash/sh), `git`/`gh` helpers, and automatic access to all local MCP tools — without requiring an external vendor CLI.

## Deliverables
1. **`packages/adapters/src/local-tools.ts` (`LocalWorkspaceToolExecutor`):**
   - **Workspace file tools:** `read_file`, `write_file`, `edit_file` (targeted find/replace with uniqueness check), `list_files`, `search_files` — strictly confined via `resolveWorkspaceSafePath()` + `isBlockedWorkspacePath()`.
   - **Cross-platform shell (`run_shell` + `poll_shell_job`):**
     - `resolveLocalShell()` auto-detects the best available shell per OS: Windows (`pwsh` → `powershell.exe`, optional `AGENT_OS_SHELL=git-bash`), macOS (`zsh` → `bash` → `sh`, optional `pwsh`), Linux (`bash` → `sh`, optional `pwsh`).
     - Executes via `buildSanitizedChildEnv()` (stripping BYOK/cloud secrets), supports model-selected timeouts (clamped to operator max), bounded/redacted stdout+stderr, and detached background job polling.
   - **Local `git` & `gh` helpers:** `git_status`, `git_diff`, and read/PR helpers gated by existing branch/push safety rules.
   - **Local MCP Tool Bridge (`McpToolBridge`):** Connects to `lobby-mcp-server` (13 tools including `request_approval` & `get_decision_receipt`) and enabled `LocalMcpRegistry` servers, dynamically exposing their tools to Anthropic/OpenAI/Gemini API agents.
2. **Sandbox & Phase 10 Governance Integration (`packages/adapters/src/api-runtime.ts`, `agent-os-panel-server.ts`):**
   - Root file & shell execution inside `LocalSnapshotSandbox` when Sandbox Mode is active (diff review + 1-click Undo) and enforce `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1` on workspace apply / commit gates.
3. **Verification:** `agent-os/scripts/verify-local-agent-tools.ts` (`npm run verify-local-agent-tools`, wired into `verify-all` and `tsconfig.scripts.json`) running an end-to-end mocked Unsloth `/v1/messages` agent performing file read/edit, cross-platform shell execution, secret-denylist & path-traversal rejection, and MCP tool invocation.
