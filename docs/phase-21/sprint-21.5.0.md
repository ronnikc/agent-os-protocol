<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 21.5.0 — Phase 21 E2E Gate, Zero-Token Benchmark, 95th Bundled Skill & `v3.1.0` Release (`AO-21F`)

## Goal
Prove the complete Phase 21 four-tier automatic-control & ACP stack end-to-end offline, benchmark zero-token reactive latency and token savings, ship the 95th bundled v1.1.0 skill & guide, and cut the **`v3.1.0`** release (including the folded Python/Rust offline Ed25519 signature verification security upgrade `d3c761c`) across GitHub Releases, npm (`@agent-os-protocol/*`), and PyPI (`agent-os-bridge`).

## Deliverables
1. **Integrated Phase 21 E2E Gate (`agent-os/scripts/verify-phase21-e2e.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Deterministic offline E2E gate proving: recurring event → Zero-Token Reactive Rule execution (0 LLM tokens, FinOps savings logged) → novel event escalation → trace-to-fixture Skill Compilation & Test-Before-Admit → live ACP / `agent-os run rpc` mid-turn steering + `HUMAN_INPUT_YIELD` → signed capability pack activation & `.agent-os-audit.json` WebCrypto verification.
2. **Reproducible Zero-Token Savings Benchmark (`scripts/verify-phase-21-benchmark.mjs`):**
   - 500-event mixed recurring/novel workload proving `< 1 ms` p95 reactive rule evaluation and `> 80%` LLM call reduction.
3. **95th Bundled Skill, Specialist Upgrades, Docs & `v3.1.0` Release:**
   - Add `agent-os/sub-agents/skills/reactive-behavior-trees-acp-and-cooperative-steering/SKILL.md` (**95 bundled skills** total) and upgrade 7 specialist agents (`api`, `backend`, `infrastructure`, `security`, `frontend`, `test`, `boss-agent`).
   - Publish `docs/reactive-control-and-acp.md` and `docs/phase-21/release-evidence.md`.
   - Sync `README.md`, `docs/README.md`, `docs/security.md`, `CLAUDE.md`, `agent-os/STATE.md`, `apps/website/index.html`, `apps/desktop/src-tauri/tauri.conf.json`, and `CHANGELOG.md` (explicitly documenting both Phase 21 and the folded polyglot Python/Rust offline Ed25519 signature verification upgrade) → `chore/release-v3.1.0` PR → tag **`v3.1.0`** upon explicit operator approval.
