<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 12.5.0 — Phase 12 Integrated E2E Gate, Security Audit, 83rd Bundled Skill & `v2.0.0` Release (`AO-12F`)

## Goal
Prove the complete zero-Chrome, zero-prerequisite `v2.0.0` sovereign identity & desktop workflow end-to-end, add the 83rd bundled skill and upgraded specialist agents, publish complete documentation and release evidence, and cut **`v2.0.0`**.

## Deliverables
1. **Integrated Phase 12 E2E Gate (`agent-os/scripts/verify-phase12-e2e.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Generate 24-word local Concordium vault → complete mocked Human ID issuance & zero-PII on-chain account deployment → bind Device Passkey (`ES256` + PRF) with cross-binding proof → export `.agent-os-recovery.json` & recover full account via Passkey on a clean vault directory → rotate & revoke lost-device Passkey via 24-word recovery → batch-mint gasless CIS-8004 Agent ID & issue scoped `AgentDelegationGrant` → sign a Phase 10 `DecisionReceipt` in-app (zero Chrome) and verify it offline in a tamper-evident `.agent-os-audit.json` Governance Audit Bundle.
2. **Bundled Skill & Specialist Agent Upgrades:**
   - Add v1.1.0 skill `agent-os/sub-agents/skills/embedded-concordium-wallet-and-passkeys/SKILL.md` (**83 bundled skills** total), registered in `agent-os/sub-agents/skills/README.md` and `apps/website/index.html`.
   - Upgrade specialist agent definitions (`identity.md`, `security.md`, `frontend.md`, `developer-experience-engineer.md`, `lobby-architect.md`, `boss-agent.md`) with Phase 12 embedded wallet, Passkey recovery, and self-contained Desktop runtime capabilities.
3. **Documentation, Website & `v2.0.0` Release:**
   - Publish `docs/desktop-identity-wallet.md` (plain-English user guide for creating Human ID, Passkey, Recovery Backup, and Agent IDs without Chrome) and `docs/phase-12/release-evidence.md`.
   - Sync `README.md`, `docs/README.md`, `docs/security.md`, `CLAUDE.md`, `agent-os/STATE.md`, `apps/website/index.html`, and `CHANGELOG.md` → `chore/release-v2.0.0` PR (all dual-OS `verify` + `rust-check` green).
   - Tag `v2.0.0` (only upon explicit operator approval) to publish self-contained Desktop installers + public standalone SDKs (`@agent-os-protocol/protocol-core`, `@agent-os-protocol/lobby-client`, `@agent-os-protocol/concordium-commerce`, `@agent-os-protocol/local-wallet`).
