<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 16.5.0 — Phase 16 E2E Gate, 87th Bundled Skill, Docs/Website Sync & `v2.4.0` Release (`AO-16F`)

## Goal
Prove the complete Phase 16 production stack end-to-end, add the 87th bundled v1.1.0 skill and upgraded specialist agents, publish enterprise scale & mobile approval guides and release evidence, and cut **`v2.4.0`**.

## Deliverables
1. **Integrated Phase 16 E2E Gate (`agent-os/scripts/verify-phase16-e2e.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Runs deterministically offline across Ubuntu & Windows:
     - Enterprise SSO maps two approvers into Org RBAC → runs a confined tool task under live rootless OS sandbox + per-mandate egress allowlist → unlocks a Marketplace Verifier Pack via the pluggable `FacilitatorRegistry` (opt-in Fizzl preset `/supported` + `/transactions.json` reconciliation) → pauses for M-of-N approval → second approver co-signs via paired Mobile Companion PWA (`ES256`) → exports a secret-scrubbed `.agent-os-eval.json` golden replay fixture and verifies multi-model scorecard ranking.
2. **87th Bundled Skill & Specialist Agent Upgrades:**
   - Add v1.1.0 skill `agent-os/sub-agents/skills/production-scale-sandbox-marketplace-and-mobile-signing/SKILL.md` (**87 bundled skills** total), registered in `agent-os/sub-agents/skills/README.md` and `apps/website/index.html`.
   - Upgrade 7 specialist agents (`infrastructure.md`, `commerce-payments.md`, `lobby-architect.md`, `security.md`, `frontend.md`, `test.md`, `boss-agent.md`).
3. **Documentation, Website & `v2.4.0` Release:**
   - Publish `docs/enterprise-scale-and-mobile-approvals.md` and `docs/phase-16/release-evidence.md`.
   - Sync `README.md`, `docs/README.md`, `docs/security.md`, `CLAUDE.md`, `agent-os/STATE.md`, `apps/website/index.html`, and `CHANGELOG.md` → `chore/release-v2.4.0` PR → tag **`v2.4.0`** upon explicit operator approval.
