<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 15.5.0 — Phase 15 E2E Gate, 86th Bundled Skill, Docs/Website Sync & `v2.3.0` Release (`AO-15F`)

## Goal
Prove the complete federated cross-org A2A economy, signed Marketplace, verifier-gated x402 escrow, enterprise compliance packs, and rootless OS sandbox stack end-to-end, add the 86th bundled skill and updated specialist agents, publish full docs & release evidence, and cut **`v2.3.0`**.

## Deliverables
1. **Integrated Phase 15 E2E Gate (`agent-os/scripts/verify-phase15-e2e.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Runs deterministically offline across Ubuntu & Windows:
     - Org A discovers Org B's signed CIS-8004 Agent Card → negotiates x402 quote + IEEE 7012 consent terms → locks verifier-gated CCD/PLT escrow backed by M-of-N `DecisionReceipt` → installs a signed Marketplace Verifier Pack (verifying publisher signature, SHA-256, and static lint) → executes Org B's task inside rootless OS sandbox diagnostics → runs `TaskVerifierContract` (`VerificationVerdict.passed === true`) → auto-releases escrow → exports & verifies an EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Pack offline with zero secret or PII leaks.
2. **86th Bundled Skill & Specialist Agent Upgrades:**
   - Add v1.1.0 skill `agent-os/sub-agents/skills/federated-a2a-escrow-and-compliance-packs/SKILL.md` (**86 bundled skills** total), registered in `agent-os/sub-agents/skills/README.md` and `apps/website/index.html`.
   - Upgrade specialist agents (`commerce-payments.md`, `lobby-architect.md`, `security.md`, `identity.md`, `privacy-engineer.md`, `infrastructure.md`, `boss-agent.md`).
3. **Documentation, Website & `v2.3.0` Release:**
   - Publish `docs/federated-a2a-and-compliance.md` and `docs/phase-15/release-evidence.md`.
   - Sync `README.md`, `docs/README.md`, `docs/security.md`, `CLAUDE.md`, `agent-os/STATE.md`, `apps/website/index.html`, and `CHANGELOG.md` → `chore/release-v2.3.0` PR → tag **`v2.3.0`** upon explicit operator approval.
