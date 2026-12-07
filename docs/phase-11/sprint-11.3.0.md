<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 11.3.0 — Fresh-Machine Onboarding, Cross-Platform Prerequisite Setup & Optional Remote Lobby Bridge (`AO-11D`)

## Goal
Enable a brand-new user on Windows, macOS, or Linux to install Agent OS Protocol, verify or install every required local prerequisite (Node, Git, GitHub CLI `gh`, PowerShell / Bash / Zsh), connect a local LLM (Unsloth Desktop, Ollama, LM Studio) or remote API/CLI with a live tool-calling test, start working in localhost immediately, and optionally bridge into a remote lobby safely.

## Deliverables
1. **Cross-Platform Environment Doctor v2 & Prerequisite Recipes (`packages/protocol-core/src/machine-setup.ts`, `bin/agent-os.mjs`):**
   - Inspect `node` (≥ 22.19), `git` (+ identity config), `gh` (+ `gh auth status`), shells (`pwsh`, `powershell.exe`, `git-bash`, `bash`, `zsh`), `node:sqlite`, optional `docker`/`podman`, CLI runtimes (`claude`, `codex`, `gemini`), and running local LLMs (Unsloth `:8888`, Ollama `:11434`, LM Studio `:1234`).
   - Return structured **OS-specific install recipes** for every missing tool across **Windows** (`winget` / `scoop` — including PowerShell 7 `Microsoft.PowerShell`, `Git.Git`, `GitHub.cli`, `OpenJS.NodeJS.LTS`), **macOS** (`brew install node git gh powershell`), and **Linux** (`apt` / `dnf` / `pacman` recipes for Node, Git, `gh`, and PowerShell).
   - Add interactive `agent-os setup` CLI walking through missing prerequisites (running OS package-manager installs ONLY on explicit user confirmation) and writing non-secret `.env` configuration.
2. **Live Provider Connection & Tool-Calling Probe (`agent-os/scripts/panel-routes/setup-routes.ts`):**
   - `GET /api/setup/doctor` — live structured prerequisite + local LLM discovery report.
   - `POST /api/providers/test-connection` — validates local/remote endpoint safety, tests auth header (`Authorization: Bearer` vs `x-api-key`), lists models, and runs a 1-turn synthetic tool-calling verification before saving.
   - `POST /api/setup/remote-lobby-bridge` — validates target remote lobby `/health` & `/discover`, saves optional Swarm Mode URL, and presents explicit consent controls for `AGENT_OS_ALLOW_REMOTE_EXECUTION` and `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`.
3. **Panel First-Run Setup Wizard & Localhost ↔ Remote Lobby Switcher (`agent-os-panel/`):**
   - Upgrade onboarding UI with: (a) System Prerequisites checklist with copyable OS install commands (Windows/macOS/Linux), (b) Local LLM / Cloud API / CLI connector card with 1-click **Auto-Detect Unsloth / Ollama / LM Studio** + **Test Tool-Calling**, and (c) **Optional Remote Lobby Bridge** toggle with security status badges.
4. **Documentation:** `docs/local-llm-quickstart.md` covering fresh Windows (Unsloth Desktop + PowerShell + `git` + `gh`), macOS, and Linux setup through first local agent team and optional remote lobby bridge.
5. **Verification:** `agent-os/scripts/verify-onboarding-setup.ts` (`npm run verify-onboarding-setup`, wired into `verify-all` and `tsconfig.scripts.json`) + `npm run verify-panel-live` + `npm run verify-ui`.
