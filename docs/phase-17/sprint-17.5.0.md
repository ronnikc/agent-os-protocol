<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 17.5.0 — Phase 17 E2E Gate, 88th Bundled Skill, Docs/Website Sync & `v2.5.0` Release (`AO-17F`)

## Goal
Prove the complete Phase 17 stack end-to-end, add the 88th bundled v1.1.0 skill and upgraded specialist agents, publish external bridge & browser sandbox guides and release evidence, and cut **`v2.5.0`**.

## Deliverables
1. **Integrated Phase 17 E2E Gate (`agent-os/scripts/verify-phase17-e2e.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Runs deterministically offline across Ubuntu & Windows:
     - External agent using `@agent-os-protocol/governance-bridge` requests approval → live Lobby Mobile Companion QR pairing + remote `ES256` co-sign completes M-of-N approval → policy-scoped `@agent-os/browser-tools` session inspects an allowed origin (defanging prompt injection + redacting secrets), executes a receipt-gated form submit, and passes `browser-assert` verifier → encodes Concordium escrow commitment + reconciles Fizzl facilitator preset → exports Compliance Evidence Pack & CycloneDX SBOM offline.
2. **88th Bundled Skill & Specialist Agent Upgrades:**
   - Add v1.1.0 skill `agent-os/sub-agents/skills/universal-governance-bridge-browser-sandbox-and-live-cockpit/SKILL.md` (**88 bundled skills** total), registered in `agent-os/sub-agents/skills/README.md` and `apps/website/index.html`.
   - Upgrade 7 specialist agents (`api.md`, `commerce-payments.md`, `frontend.md`, `security.md`, `infrastructure.md`, `test.md`, `boss-agent.md`).
3. **Documentation, Website & `v2.5.0` Release:**
   - Publish `docs/external-agent-bridge-and-browser-sandbox.md` and `docs/phase-17/release-evidence.md`.
   - Sync `README.md`, `docs/README.md`, `docs/security.md`, `CLAUDE.md`, `agent-os/STATE.md`, `apps/website/index.html`, and `CHANGELOG.md` → `chore/release-v2.5.0` PR → tag **`v2.5.0`** upon explicit operator approval.
