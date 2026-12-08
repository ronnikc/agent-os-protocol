<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 13.4.0 — Desktop Verified Auto-Updater, First-Run Welcome Wizard, Explore Demo & Setup Blueprints (`AO-13E`)

## Goal
Make installing and configuring Agent OS Protocol Desktop effortless for non-developers and teams: verify in-app updates with Ed25519 signatures, greet first-time users with a calm Welcome Wizard + zero-account Explore Demo Mode, and let teams share 1-click secret-free **Setup Blueprints (`.agent-os-setup.json`)**.

## Deliverables
1. **Ed25519-Verified Desktop Auto-Updater (`packages/protocol-core/src/update-checker.ts`, Desktop UI & Rust command):**
   - Check `https://github.com/ronnikc/agent-os-protocol/releases/latest/download/latest.json` (opt-outable via Settings, non-blocking).
   - Verify Ed25519 signature over `latest.json` against the pinned public key before surfacing an **"Update Available (`vX.Y.Z`)"** banner with release notes, SHA-256 verification, and 1-click installer download/open. Reject unsigned or tampered feeds fail-closed.
2. **Portable Secret-Free Setup Blueprints (`packages/protocol-core/src/setup-blueprints.ts`, `/api/setup/blueprint/*`):**
   - Define `agent-os-setup-blueprint/v1` (`.agent-os-setup.json`): captures starter squad, provider preset (`unsloth-local` / `ollama-local` / `lmstudio-local` / cloud preset), model ID, adaptive harness profile, enabled Skill Packs, signing provider preference (`auto` / `embedded-wallet` / `chrome-wallet`), and default mandate preset.
   - **Fail-closed secret scrubbing:** structurally omits and scans against secret/seed/token patterns so `.agent-os-setup.json` can be safely committed to a repo or emailed to teammates.
   - Add `GET /api/setup/blueprint/export` and `POST /api/setup/blueprint/import` (preview + apply).
3. **First-Run Desktop Welcome Wizard & Zero-Account Explore Demo Mode (`agent-os-panel/`):**
   - On clean `USER_DATA_DIR`, greet users with 3 clear choices:
     1. **Connect AI Brain & Launch** (auto-detects local Unsloth Desktop `:8888`, Ollama `:11434`, LM Studio `:1234`, or saves a Cloud BYOK key in OS Keychain) + optional Identity & Wallet step.
     2. **Import Setup Blueprint (`.agent-os-setup.json`)** (pre-fills the wizard in 1 click).
     3. **Explore Demo Workspace (Read-Only)** (zero API key, zero wallet — lets new users browse pre-seeded sample tasks, signed receipts, verification verdicts, and 84 skills immediately, with a persistent banner to exit demo mode anytime).
4. **Verification (`agent-os/scripts/verify-setup-blueprints.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Tests `.agent-os-setup.json` export/import round-trip, fail-closed rejection of embedded secrets/seeds, Ed25519 `latest.json` update verifier (valid vs tampered/downgrade), and Explore Demo read-only mutation guard + UI checks (`verify-ui`).
