<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 11 — Local-First Native API Agent Harness, Local LLM Turnkey Setup & Adaptive Execution Profiles

**Status** — **Complete (`v1.9.0`)** · Sprints `11.0.0`–`11.4.0` delivered and verified.

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Release Evidence](release-evidence.md) · [Local LLM Quickstart](../local-llm-quickstart.md) · [Phase 10 status](../phase-10/README.md)

---

## Release objective

Phases 1–10 delivered multi-CLI orchestration (Claude Code, Codex CLI, Gemini CLI), server-side hosted API agents, built-in local sandboxes, and an end-to-end verifiable governance plane. **Phase 11 makes Agent OS Protocol work natively out-of-the-box on a brand-new Windows, macOS, or Linux machine using ONLY a local or remote model API (such as Unsloth Desktop, Ollama, LM Studio, or cloud Anthropic/OpenAI/Gemini APIs) — with full local workspace tools, terminal execution, `git`/`gh`, MCP, adaptive execution profiles, and optional bridging into a remote lobby:**

1. **First-Class Local API Providers & Unsloth Desktop Support (`AO-11A`).** Add `Authorization: Bearer` (`ANTHROPIC_AUTH_TOKEN`) and optional keyless local loopback support to `AnthropicCompatibleProvider`, add full OpenAI `tool_calls` parsing to `LocalOfflineProvider`, add Unsloth Desktop (`http://127.0.0.1:8888`) auto-discovery to `discoverLocalModels()`, and register the `api` runtime first-class in `AdapterRegistry` and Local Mode `MultiplexedAgentHost` so local teams run with zero external CLI required.
2. **Cross-Platform Local Workspace Tool-Use Engine (`AO-11B`).** Equip `ApiRuntimeAdapter` with a sandboxed `LocalWorkspaceToolExecutor` providing workspace-confined file CRUD/search/patch (`resolveWorkspaceSafePath` + secret-file denylist), cross-platform shell execution (Windows PowerShell 7 `pwsh` / Windows PowerShell 5.1 / optional `git-bash`; macOS `zsh`/`bash`/`pwsh`; Linux `bash`/`sh`/`pwsh`) with `buildSanitizedChildEnv()`, model-selected timeouts & background job polling, `git`/`gh` helpers, and a **Local MCP Tool Bridge** exposing the 13 `lobby-mcp-server` tools plus user-enabled Local MCP servers — all gated by `LocalSnapshotSandbox` and optional Phase 10 `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`.
3. **Adaptive Harness Profiles (`structured` | `minimal-shell` | `auto`), Per-Turn Resource Meter & Model-Editable Context (`AO-11C`).** Support two distinct, clean execution profiles across both Localhost and Remote Hosted Lobby:
   - **`structured` (default for local open-weights models):** full typed tool schemas (`read_file`, `edit_file`, `search_files`, `run_shell`, `git`/`gh`, MCP tools) with structured guidance for maximum reliability on 7B–32B local models.
   - **`minimal-shell` (opt-in / `auto` for frontier cloud models):** compact ~200-word environment prompt + single sandboxed shell tool (model-chosen timeouts & async jobs) + model-editable working context pruning to eliminate bloated tool menus and slash frontier API token costs.
   - **Per-Turn Resource Meter (both profiles, Local + Hosted):** injects live `[meter: ctx % | tokens (cached) | turn | budget_usd | elapsed_s]` into every tool turn so agents self-regulate context and FinOps spend before hitting caps.
4. **Zero-Friction Fresh-Machine Onboarding & Optional Remote Lobby Bridge (`AO-11D`).** Upgrade `agent-os doctor` and add `agent-os setup` + Panel First-Run Setup Wizard across Windows, macOS, and Linux: detect `node`, `git`, `gh` (+ auth), `pwsh`/`powershell`/`bash`/`zsh`, SQLite WAL, optional Docker/Podman, CLI runtimes, and live local LLMs (Unsloth `:8888`, Ollama `:11434`, LM Studio `:1234`); surface OS-native install commands (`winget`/`scoop` on Windows, `brew` on macOS, `apt`/`dnf`/`pacman` on Linux) for any missing prerequisite (including installing PowerShell 7, Git, GitHub CLI, or Node.js — never silently installing without explicit user consent); run a live **Test Connection & Tool-Calling Probe** (`POST /api/providers/test-connection`); and provide a guided **"Work 100% Localhost" ↔ "Optional Remote Lobby Bridge"** flow with explicit local-execution & signed-approval safety guards.
5. **Phase 11 Integrated E2E Gate, Agent/Skill Upgrades, Docs/Website Sync & `v1.9.0` Release (`AO-11E`).** Add `npm run verify-phase11-e2e` (in `verify-all`), publish `docs/phase-11/release-evidence.md` and `docs/local-llm-quickstart.md`, add bundled local-LLM & adaptive-harness skills + update specialist agents, sync all docs & website, and cut `v1.9.0`.

---

## Architecture overview

```mermaid
flowchart LR
    SETUP["11.3 · Fresh-Machine Onboarding\n(doctor v2 + setup + OS install recipes\n+ live tool-calling probe)"]
    PROV["11.0 · Local & Cloud API Providers\n(Unsloth :8888 Bearer / Ollama / LM Studio\n+ Anthropic / OpenAI / Gemini)"]
    TOOLS["11.1 · Local Workspace Tool Engine\n(Files + Cross-Platform Shell + git/gh\n+ Local MCP Bridge + LocalSnapshotSandbox)"]
    HARNESS["11.2 · Adaptive Harness Profiles\n(structured | minimal-shell | auto\n+ Resource Meter + Editable Context)"]
    BRIDGE["11.3 · Optional Remote Lobby Bridge\n(Localhost default -> opt-in Swarm\n+ AGENT_OS_REQUIRE_SIGNED_APPROVALS=1)"]

    SETUP --> PROV --> HARNESS
    TOOLS --> HARNESS
    HARNESS --> BRIDGE
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [11.0.0 — Unsloth Desktop & Local API Providers (`AO-11A`)](sprint-11.0.0.md) | `ANTHROPIC_AUTH_TOKEN` Bearer auth, keyless loopback option, `LocalOfflineProvider` `tool_calls` parsing, Unsloth `:8888` discovery, Local Mode `api` runtime registration | `npm run verify-local-api-providers` · `npm run verify-providers` |
| [11.1.0 — Local Workspace Tool-Use Engine (`AO-11B`)](sprint-11.1.0.md) | `LocalWorkspaceToolExecutor`: workspace-safe file CRUD/search/patch, Windows/macOS/Linux sandboxed shell with timeouts & async jobs, `git`/`gh`, Local MCP tool bridge, `LocalSnapshotSandbox` & signed execution gates | `npm run verify-local-agent-tools` · `npm run verify-local-sandbox` |
| [11.2.0 — Adaptive Harness Profiles, Resource Meter & Editable Context (`AO-11C`)](sprint-11.2.0.md) | `structured` / `minimal-shell` / `auto` profiles, per-turn `ResourceMeter`, model-editable context pruning (`context_manage`), FinOps-capped loops, Hosted Sandbox `minimal-shell` support | `npm run verify-adaptive-harness` · `npm run verify-hosted` |
| [11.3.0 — Fresh-Machine Onboarding, Cross-Platform Prerequisite Setup & Remote Lobby Bridge (`AO-11D`)](sprint-11.3.0.md) | `agent-os doctor` v2 (Node, git, gh, pwsh/powershell/bash/zsh, local LLMs) + OS-specific install recipes (Win/Mac/Linux), `agent-os setup`, Panel Setup Wizard + live tool-calling probe, optional Remote Lobby Bridge UX, `docs/local-llm-quickstart.md` | `npm run verify-onboarding-setup` · `npm run verify-panel-live` · `npm run verify-ui` |
| [11.4.0 — Phase 11 E2E Gate, Agent/Skill Upgrades, Docs/Website Sync & `v1.9.0` (`AO-11E`)](sprint-11.4.0.md) | `verify-phase11-e2e` (in `verify-all`), `docs/phase-11/release-evidence.md`, new bundled skill & agent upgrades, full docs/website sync → `v1.9.0` | `npm run verify-phase11-e2e` · `npm run verify-all` · `npm run verify-launch` |
