<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 8.5.0 — Phase 8 E2E Suite, Docs/Website Sync & `v1.6.0` Release (`AO-8F`)

## Goal
Verify all Phase 8 workflows end-to-end, synchronize documentation and the website (including Jog CI and the upgraded Panel tabs), and cut the `v1.6.0` multi-OS desktop release.

## Deliverables
1. `agent-os/scripts/verify-phase8-e2e.ts` (`npm run verify-phase8-e2e`, wired into `verify-all`) proving Workspace Files security & search, Jog CI workflow scaffold/conversion + Local MCP registry, Multi-source Gantt DAG & waves, Phase 6/7 native tab wiring, and Unified Approvals Inbox end-to-end.
2. `docs/phase-8/release-evidence.md`, updated `docs/phase-8/README.md`, `docs/README.md`, root `README.md`, and `apps/website/index.html` (featuring Phase 8 capabilities & Jog CI integration).
3. Release `v1.6.0`: bump `1.5.0` → `1.6.0`, update `CHANGELOG.md`, pass dual-OS Node + Rust CI, tag `v1.6.0`, and verify live multi-OS installers on GitHub Releases.
