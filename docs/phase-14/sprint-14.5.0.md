<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 14.5.0 — Phase 14 E2E Gate, 85th Bundled Skill, Docs/Website Sync & `v2.2.0` Release (`AO-14F`)

## Goal
Verify the complete Phase 14 team collaboration, live EUDI OID4VP verifier, background daemon, and local voice stack end-to-end, add the 85th bundled skill and updated specialist agents, publish documentation and release evidence, and cut **`v2.2.0`**.

## Deliverables
1. **Integrated Phase 14 E2E Gate (`agent-os/scripts/verify-phase14-e2e.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves deterministically offline across Ubuntu & Windows:
     - Multi-user org invite join & RBAC (`viewer`/`operator` blocked, 2-of-2 distinct `approver` `DecisionReceipt` quorum commits cleanly) → cross-machine workstation bridge enforces `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` and arbitrates File Leases → live OID4VP EUDI Wallet presentation verifies `dc+sd-jwt` + Status List (zero raw PID persisted) and anchors a Derived Passkey + `AgentDelegationGrant` → background trigger executes, resumes across WAL restart, passes `TaskVerifierContract`, and stops at `spendCapUsd` → voice command drafts a task cleanly and fails closed (`403 VOICE_CANNOT_SIGN`) on approval commit → org-wide `.agent-os-audit.json` verifies offline with zero secret leaks.
2. **85th Bundled Skill & Specialist Agent Upgrades:**
   - Add v1.1.0 skill `agent-os/sub-agents/skills/multi-user-swarm-eudi-and-background-agents/SKILL.md` (**85 bundled skills** total), registered in `agent-os/sub-agents/skills/README.md` and `apps/website/index.html`.
   - Upgrade specialist agents (`lobby-architect.md`, `identity.md`, `security.md`, `boss-agent.md`, `frontend.md`, `developer-experience-engineer.md`, `privacy-engineer.md`).
3. **Documentation, Website & `v2.2.0` Release:**
   - Publish `docs/team-swarm-and-eudi.md` and `docs/phase-14/release-evidence.md`.
   - Sync `README.md`, `docs/README.md`, `docs/security.md`, `CLAUDE.md`, `agent-os/STATE.md`, `apps/website/index.html`, and `CHANGELOG.md` → `chore/release-v2.2.0` PR → tag **`v2.2.0`** upon explicit operator approval.
