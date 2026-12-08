<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 20.5.0 — Phase 20 E2E Gate, 94th Bundled Skill & `v3.0.0` Milestone Release (`AO-20F`)

## Goal
Prove the complete Phase 20 Open Protocol & Enterprise Fleet stack end-to-end offline, add the 94th bundled v1.1.0 skill and enterprise guide, and cut the **`v3.0.0`** milestone release across GitHub Releases, npmjs (`@agent-os-protocol/*`), and PyPI (`agent-os-bridge`).

## Deliverables
1. **Integrated Phase 20 E2E Gate (`agent-os/scripts/verify-phase20-e2e.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Deterministic offline E2E gate proving: Open Protocol v1.0 Conformance Suite pass (TS + Python + Go/Rust vectors) → 3-level `DelegationChain` attenuation + cascading root revocation → signed Org Fleet policy baseline + `FLEET_EMERGENCY_HALT` → Browser Auditor Portal WebCrypto verification → Air-Gap bundle verification.
2. **94th Bundled Skill & Specialist Agent Upgrades:**
   - Add `agent-os/sub-agents/skills/open-protocol-conformance-delegation-chains-and-enterprise-fleet/SKILL.md` (**94 bundled skills** total) and upgrade 7 specialist agents (`api`, `backend`, `infrastructure`, `security`, `frontend`, `test`, `boss-agent`).
3. **Documentation, Website Sync & `v3.0.0` Milestone Release:**
   - Publish `docs/open-protocol-and-enterprise-fleet.md` and `docs/phase-20/release-evidence.md`.
   - Sync `README.md`, `docs/README.md`, `docs/security.md`, `CLAUDE.md`, `agent-os/STATE.md`, `apps/website/index.html`, `apps/desktop/src-tauri/tauri.conf.json`, and `CHANGELOG.md` → `chore/release-v3.0.0` PR → tag **`v3.0.0`** upon explicit operator approval, verifying live GitHub Release (installers + SBOM + SLSA), npmjs (`@agent-os-protocol/*`), and PyPI (`agent-os-bridge`).
