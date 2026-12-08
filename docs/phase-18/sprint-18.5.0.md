<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 18.5.0 — Full-Stack Cross-Layer E2E Gate, 92nd Skill, 30-Second Adoption Guide & `v2.6.0` Release (`AO-18F`)

## Goal
Prove every Phase 1–18 subsystem working together in one continuous offline E2E run, add the 92nd bundled v1.1.0 skill and 30-Second Adoption Guide, and ship **`v2.6.0`** simultaneously to GitHub Releases, npmjs (`@agent-os-protocol/*`), and PyPI (`agent-os-bridge`).

## Deliverables
1. **Full-Stack Cross-Layer E2E Gate (`agent-os/scripts/verify-phase18-e2e.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Executes one integrated offline workflow across Ubuntu & Windows:
     - External TS (`@agent-os-protocol/governance-bridge`) + Python (`LocalGovernanceBridge`) + `agent-os mcp-proxy` caller → `ExecutionGovernancePipeline` → PolicyRuleSet check → Mobile Companion QR + Desktop M-of-N approval → OS-confined tool + mock CDP Browser Sandbox (`browser-assert` + redacted screenshot) → Fizzl HTTP-200 cap fallback & `/transactions.json` reconciliation → SQLite WAL Lobby store migration & persistence → Trace-to-Eval Replay + EU AI Act Compliance Evidence Pack + CycloneDX 1.5 SBOM.
2. **92nd Bundled Skill & Specialist Agent Upgrades:**
   - Add `agent-os/sub-agents/skills/unified-execution-spine-mcp-proxy-and-live-control-plane/SKILL.md` (**92 bundled skills** total) and upgrade 7 specialist agents (`api`, `backend`, `frontend`, `infrastructure`, `security`, `test`, `boss-agent`).
3. **30-Second Adoption Guide, Docs/Website Sync & Simultaneous `v2.6.0` Release:**
   - Publish `docs/adopt-in-30-seconds.md` (real `npm install @agent-os-protocol/governance-bridge`, `pip install agent-os-bridge`, and `npx @agent-os-protocol/governance-bridge mcp-proxy` walkthroughs) and `docs/phase-18/release-evidence.md`.
   - Sync `README.md`, `docs/README.md`, `docs/security.md`, `CLAUDE.md`, `agent-os/STATE.md`, `apps/website/index.html`, `apps/desktop/src-tauri/tauri.conf.json`, and `CHANGELOG.md` → `chore/release-v2.6.0` PR → tag **`v2.6.0`** upon explicit operator approval, verifying live GitHub Release, npmjs (`@agent-os-protocol/*`), and PyPI (`agent-os-bridge`) artifacts.
