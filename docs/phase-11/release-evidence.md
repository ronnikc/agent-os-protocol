<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 11 Release Evidence (`v1.9.0`)

**Phase:** Phase 11 — Local-First Native API Agent Harness, Local LLM Turnkey Setup & Adaptive Execution Profiles
**Status:** Complete (`Sprints 11.0.0–11.4.0`)

## Sprint Delivery Matrix

| Sprint | Track | PR | Key Deliverables | Verification Gate |
| :--- | :--- | :--- | :--- | :--- |
| **11.0.0** | `AO-11A` | PR #396 | `ANTHROPIC_AUTH_TOKEN` Bearer auth + keyless loopback + `cache_read_input_tokens` in `AnthropicCompatibleProvider`, `unslothLocalProvider` (`http://127.0.0.1:8888`) + Unsloth auto-discovery, OpenAI `tool_calls` parsing in `LocalOfflineProvider`, `LocalApiRuntimeAdapter` (`id: 'api'`) registered in `runtimeRegistry` | `npm run verify-local-api-providers` (5/5) · `npm run verify-providers` · `npm run verify-adapters` |
| **11.1.0** | `AO-11B` | PR #397 | `LocalWorkspaceToolExecutor` (workspace-safe file CRUD/search/edit, `git_status`/`git_diff`, cross-platform `resolveLocalShell()` for Windows `pwsh`/`powershell.exe`/`git-bash`, macOS `zsh`/`bash`, Linux `bash`/`sh`, `buildSanitizedToolEnv()`, model timeouts & async `poll_shell_job`), `StdioMcpToolBridge`, `LocalSnapshotSandbox` integration | `npm run verify-local-agent-tools` (4/4) · `npm run verify-local-sandbox` (9/9) |
| **11.2.0** | `AO-11C` | PR #398 | Adaptive harness profiles (`structured` \| `minimal-shell` \| `auto`), per-turn `ResourceMeter` (`[meter: ctx % \| cached % \| turn N/M \| $spend \| elapsed]`, `$0.00 local`, FinOps `spendCapUsd` hard-stop), `WorkingContextManager` (`context_manage` `list_turns`/`prune_tool_output`/`compact_range`), configurable `maxToolTurns` (default 25), Hosted Lobby parity | `npm run verify-adaptive-harness` (5/5) · `npm run verify-hosted` · `npm run verify-lobby` (42/42) |
| **11.3.0** | `AO-11D` | PR #399 | `inspectMachinePrerequisites()` with OS-specific install recipes (Windows `winget`/`scoop` + PowerShell 7, macOS `brew`, Linux `apt`/`dnf`/`pacman`), `testProviderConnection()` (1-turn `ping_tool` probe), `probeRemoteLobbyBridge()`, `agent-os doctor` v2 & `agent-os setup` CLI, `/api/setup/*` & `/api/providers/test-connection` routes, non-developer Panel UX (API runtime + Adaptive Harness selectors, Setup Wizard modal, ready-made Agent Templates with 1-click deploy, 1-Click Skill Packs + Quick Add Skill), `docs/local-llm-quickstart.md` | `npm run verify-onboarding-setup` (6/6) · `npm run verify-panel-live` (15/15) · `npm run verify-ui` (24/24) |
| **11.4.0** | `AO-11E` | Sprint 11.4.0 PR | Integrated `verify-phase11-e2e` gate (5/5), new v1.1.0 skill `local-api-and-adaptive-harness` (**82 bundled skills**), 6 specialist agent upgrades, public SDK manifests (`@agent-os-protocol/protocol-core`, `@agent-os-protocol/lobby-client`, `@agent-os-protocol/concordium-commerce` with `publishConfig.access = "public"` + `npm pack --dry-run` gate + `.github/workflows/publish-sdk.yml`), full docs & website sync | `npm run verify-phase11-e2e` (5/5) · `npm run verify-sdk-packages` (3/3) · `npm run verify-launch` · `npm run verify-all` |

## Security & Governance Invariants Verified

- **Loopback SSRF isolation:** `unsloth-local`, `ollama-local`, and `lmstudio-local` reject non-loopback endpoints (`169.254.169.254`, remote HTTP/HTTPS) fail-closed.
- **Secret-scrubbed subprocess execution:** `buildSanitizedToolEnv()` strips BYOK keys, Unsloth tokens, AWS credentials, and Agent OS hook/webhook secrets from every `run_shell` and `StdioMcpToolBridge` subprocess.
- **Workspace confinement:** `LocalWorkspaceToolExecutor` enforces `resolveWorkspaceSafePath` and `isBlockedWorkspacePath`, blocking traversal (`../../`) and sensitive files (`.env`, private keys, `secrets.vault.json`).
- **Safe Remote Lobby Bridge defaults:** `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` remains OFF by default, and `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1` gates high-trust execution fail-closed.
- **Public Standalone SDK hygiene:** Only the 3 compiled ESM + `.d.ts` SDKs (`@agent-os-protocol/protocol-core`, `@agent-os-protocol/lobby-client`, `@agent-os-protocol/concordium-commerce`) are marked public with `publishConfig.access = "public"` and verified via `npm pack --dry-run`; all internal monorepo packages remain `"private": true`.
