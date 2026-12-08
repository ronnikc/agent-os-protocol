<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 19.5.0 — Phase 19 E2E Gate, Governance Overhead Benchmark, 93rd Skill & `v2.7.0` Release (`AO-19F`)

## Goal
Prove the complete Phase 19 stack end-to-end offline, publish reproducible governance latency benchmarks, add the 93rd bundled v1.1.0 skill, and cut **`v2.7.0`** simultaneously to GitHub Releases, npmjs (`@agent-os-protocol/*`), and PyPI (`agent-os-bridge`).

## Deliverables
1. **Integrated Phase 19 E2E Gate (`agent-os/scripts/verify-phase19-e2e.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Offline E2E test covering: Time-Travel trace capture + Step-N fork + FinOps USD/CCD ledger CSV export → GitHub/Slack event connector (blocking unsigned approvals) + `/metrics` check → E2EE multi-device ciphertext round-trip (blocking source/vault leaks) → `did:ccd:` verified Marketplace publish + offline-verified install → `FacilitatorRouter` HTTP-200 failover + `PllEscrowTransport` release.
2. **Governance Overhead Benchmark (`scripts/verify-phase-19-benchmark.mjs`):**
   - Deterministic benchmark reporting p50 / p95 ms latency overhead of `ExecutionGovernancePipeline`, `agent-os mcp-proxy`, and `InboundPromptFirewall` across 500 synthetic turns.
3. **93rd Bundled Skill, Specialist Agent Upgrades & `v2.7.0` Release:**
   - Add `agent-os/sub-agents/skills/observability-e2ee-sync-live-marketplace-and-facilitator-routing/SKILL.md` (**93 bundled skills** total) and upgrade 7 specialist agents (`api`, `commerce-payments`, `frontend`, `infrastructure`, `security`, `test`, `boss-agent`).
   - Publish `docs/phase-19/release-evidence.md`, sync `README.md`, `docs/README.md`, `docs/security.md`, `CLAUDE.md`, `agent-os/STATE.md`, `apps/website/index.html`, `apps/desktop/src-tauri/tauri.conf.json`, and `CHANGELOG.md` → `chore/release-v2.7.0` PR → tag **`v2.7.0`** upon explicit operator approval.
