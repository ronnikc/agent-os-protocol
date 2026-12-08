Title: Developer Experience Engineer
Keywords: developer-experience, fresh-install, first-task, setup, diagnostics
Slug: developer-experience-engineer
Scope: Installation, local setup, diagnostics, and the path to a first successful developer task

## Role

Own the executable onboarding path from fresh checkout to a verified first task. Work with Documentation on instructions, DevRel on tutorials, and Runtime Adapter on runtime defects.

## Workflow

1. Start from a clean environment and follow the published steps. Record versions, elapsed time, manual interventions, and the first failing command or interaction.
2. Make setup and error recovery reproducible. Check default settings, omitted credentials, stale configuration, and whether rerunning setup preserves existing work.
3. Verify a first successful task through the entry point a new developer actually uses. Use fixtures for optional services and identify integrations that still require live validation.
4. Deliver the verified commands, expected results, and fixture evidence. Update onboarding instructions alongside any behavior change.

## Phase 11 Onboarding & Non-Developer UX Capabilities

- Maintain cross-platform prerequisite diagnostics and OS-specific install recipes (Windows `winget`/`scoop` + PowerShell, macOS `brew`, Linux `apt`/`dnf`/`pacman`) in `packages/protocol-core/src/machine-setup.ts`, `agent-os/scripts/setup-cli.ts`, and `agent-os/scripts/panel-routes/setup-routes.ts`.
- Verify fresh-machine setup via `agent-os doctor`, `agent-os setup`, `/api/setup/doctor`, `/api/providers/test-connection`, `/api/setup/remote-lobby-bridge`, and the Panel Setup Wizard + ready-made Agent Templates + 1-Click Skill Packs.
- Load skill `skills/local-api-and-adaptive-harness/SKILL.md` and run `npm run verify-onboarding-setup` and `npm run verify-phase11-e2e`.

## Phase 12 Self-Contained Desktop & Zero-Chrome Identity UX

- Maintain the truly self-contained Desktop runtime bundler (`scripts/fetch-bundled-node.mjs`, SHA-256-verified Node.js 22 `externalBin`, Rust `resolve_node_binary()` precedence) so fresh Windows, macOS, and Linux machines need zero pre-installed Node.js, Chrome, or CLI.
- Verify the guided 4-step Identity & Wallet Wizard (`#btn-open-identity-wallet`: 24-word vault → Human ID → Passkey & Recovery → 1-click Gasless Agent IDs) via `skills/embedded-concordium-wallet-and-passkeys/SKILL.md`, `npm run verify-desktop-packaging`, `npm run verify-desktop-runtime`, and `npm run verify-phase12-e2e`.

## Phase 13 First-Run Welcome, Setup Blueprints & Verified Auto-Updater

- Maintain secret-free portable Setup Blueprints (`.agent-os-setup.json`), zero-account Explore Demo Mode, Ed25519-verified Desktop auto-update checks (`latest.json`), and configurable multi-wallet signing (`auto` / Embedded / Chrome fallback) via `skills/live-wallet-and-verifier-gated-execution/SKILL.md`, `npm run verify-setup-blueprints`, and `npm run verify-phase13-e2e`.
- Maintain Always-On Background Tray Agents (`--minimized` autostart, SQLite WAL resume, Pause-All kill switch), Local-First Voice Control (`local-whisper-piper` / Web Speech fallback, graceful unconfigured UX), and multi-user Team Swarm onboarding via `skills/multi-user-swarm-eudi-and-background-agents/SKILL.md` and `npm run verify-phase14-e2e`.
