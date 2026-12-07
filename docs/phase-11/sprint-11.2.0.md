<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 11.2.0 — Adaptive Harness Profiles, Per-Turn Resource Meter & Model-Editable Context (`AO-11C`)

## Goal
Deliver adaptive, model-tier-aware agent execution across both Localhost and Remote Hosted Lobby: `structured` mode for local open-weights models, `minimal-shell` mode for frontier cloud models, a model-visible per-turn `ResourceMeter`, and model-editable working context pruning.

## Deliverables
1. **Adaptive Harness Profiles (`packages/adapters/src/harness-profiles.ts` & `api-runtime.ts`):**
   - Support `harnessProfile: 'structured' | 'minimal-shell' | 'auto'`.
   - `auto` selects `structured` (full typed file/search/shell/git/MCP tool schemas) for local open-weights models (`unsloth-local`, `ollama-local`, `lmstudio-local`) and `minimal-shell` (concise ~200-word environment prompt + single sandboxed `run_shell` tool + `context_manage` + room coordination tools) for frontier cloud models, with per-agent override in Panel & `.env` (`AGENT_OS_HARNESS_PROFILE`).
   - Replace hardcoded `maxLoops = 10` with FinOps-bounded configurable `maxToolTurns` (default `25`).
2. **Per-Turn Resource Meter (`packages/adapters/src/resource-meter.ts`):**
   - Tracks and appends a compact single-line meter to every tool turn: context window utilization (`%` + tokens), cached token share, turn counter, FinOps spend vs. budget cap (`$0.00 local` for offline providers), and elapsed wall-clock seconds.
3. **Model-Editable Working Context (`context_manage`):**
   - Lets agents inspect turn sizes (`list_turns`) and prune verbose historical tool outputs (`prune_tool_output` / `compact_range`) into short summaries while keeping recent turns and prompt-cache prefixes intact.
4. **Hosted Lobby Parity (`packages/lobby-server/src/server.ts`):**
   - Wire `harnessProfile`, `ResourceMeter`, `context_manage`, and sandboxed `run_shell` (inside disposable Hosted Sandbox Workspaces) into hosted `ApiRuntimeAdapter` agents.
5. **Verification:** `agent-os/scripts/verify-adaptive-harness.ts` (`npm run verify-adaptive-harness`, wired into `verify-all` and `tsconfig.scripts.json`) proving `auto` profile selection (`structured` vs `minimal-shell`), per-turn meter formatting, context pruning integrity, FinOps cap stop, and hosted sandbox shell gating.
