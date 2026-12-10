<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 22.5.0 — Zero-Wallet Interactive Tour (`/try`), `/llms.txt`, Phase 22 E2E Gate, 96th Skill & `v3.2.0` Release (`AO-22F`)

## Goal
Make Agent OS Protocol effortless to evaluate in 60 seconds with zero wallet install (`/try`) and machine-readable for AI agents (`/llms.txt`), prove the entire Phase 22 stack end-to-end offline, ship the 96th bundled v1.1.0 skill, and prepare the **`v3.2.0`** release across all 6 npm packages, PyPI, GitHub Releases, Desktop installers, and Website News.

## Deliverables
1. **Zero-Wallet Interactive Browser Tour (`apps/website/try/index.html`) & `/llms.txt` (`apps/website/llms.txt`):**
   - Pure client-side WebCrypto guided 5-step tour (zero-token reactive reflex → blocked mutation → VoP `MATCH` vs impostor `NO_MATCH` → live browser Ed25519 `DecisionReceipt` signing → verified `.agent-os-audit.json` & Attack Scoreboard), wired into website navigation & `apps/website/server.ts`, and visually QA-verified in headless Chromium (`1440×900`).
   - Publish structured `apps/website/llms.txt` indexing Open Protocol v1.0 specs, all 6 npm SDKs, PyPI/Go/Rust bridges, CLI commands, and verification gates.
2. **Integrated Phase 22 E2E Gate (`agent-os/scripts/verify-phase22-e2e.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Deterministic offline E2E gate proving: `harness audit` → `eval ablate` (savings + `GOVERNANCE_ABLATION_FORBIDDEN`) → VoP `MATCH`/`CLOSE_MATCH`/`NO_MATCH` + `PAYABLE_ALREADY_PAID` + Delivery Merkle proof → 40+ Attack Catalogue (0/1,000 false greens) → Hybrid PQ co-signed receipt verification → `/try/` & `/llms.txt` static integrity checks.
3. **96th Bundled Skill, Specialist Upgrades, Docs & `v3.2.0` Release:**
   - Add `agent-os/sub-agents/skills/unhobbled-adaptive-harness-vop-and-adversarial-proof/SKILL.md` (**96 bundled skills** total) and upgrade 7 specialist agents (`api`, `backend`, `commerce-payments`, `infrastructure`, `security`, `frontend`, `test`, `boss-agent`).
   - Publish `docs/unhobbled-harnesses-and-verified-commerce.md` and `docs/phase-22/release-evidence.md`.
   - Sync `README.md`, `docs/README.md`, `docs/security.md`, `CLAUDE.md`, `agent-os/STATE.md`, `apps/website/index.html`, `apps/website/news-posts.mjs` (`v3.2.0` release post + RSS/sitemap), all manifests & `CHANGELOG.md` → `chore/release-v3.2.0` PR → tag **`v3.2.0`** upon explicit approval.
