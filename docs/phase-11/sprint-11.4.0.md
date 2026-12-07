<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 11.4.0 — Phase 11 Integrated E2E Gate, Agent/Skill Upgrades, Docs/Website Sync & `v1.9.0` Release (`AO-11E`)

## Goal
Prove the complete Phase 11 fresh-machine local-API & adaptive-harness chain end-to-end, upgrade bundled agents and skills with Phase 11 capabilities, publish release evidence, synchronize all documentation and website content, and release `v1.9.0`.

## Deliverables
1. **Integrated E2E Gate (`agent-os/scripts/verify-phase11-e2e.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Fresh-machine `GET /api/setup/doctor` report (Windows/macOS/Linux recipes) → `POST /api/providers/test-connection` against mocked Unsloth Anthropic Bearer `/v1/messages` → local `ApiRuntimeAdapter` (`structured` mode) reading/editing workspace files, running sandboxed shell, and invoking a local MCP tool → frontier agent (`minimal-shell` mode) emitting per-turn `ResourceMeter` & pruning context via `context_manage` → optional remote lobby bridge honoring `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`.
2. **Bundled Agent & Skill Upgrades:**
   - Add v1.1.0 skill `local-api-and-adaptive-harness/SKILL.md` (registered in `agent-os/sub-agents/skills/README.md` and `apps/website/index.html` — 82 bundled skills total).
   - Update specialist agent definitions (`runtime-adapter.md`, `backend.md`, `developer-experience-engineer.md`, `finops-steward.md`, `lobby-architect.md`, `boss-agent.md`) to build with and operate local API providers, cross-platform local tools, adaptive harness profiles, and fresh-machine onboarding.
3. **Release Evidence, Docs & Website Sync:**
   - Publish `docs/phase-11/release-evidence.md` and mark `docs/phase-11/README.md` Complete (`v1.9.0`).
   - Sync `README.md`, `docs/README.md`, `docs/security.md`, `CLAUDE.md`, `agent-os/STATE.md`, `.env.example`, `apps/website/index.html`, and `CHANGELOG.md` → `v1.9.0` release PR (dual-OS `verify` + `rust-check` green).
