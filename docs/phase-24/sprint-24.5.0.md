<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 24.5.0 — Phase 24 Integrated E2E Gate, Website 100×100 Sync & `v3.4.0` Readiness (`AO-24F`)

[Phase 24 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Unify all Phase 24 capabilities behind an integrated offline end-to-end verification gate (`npm run verify-phase24-e2e`), wire all Phase 24 gates into `npm run verify-all`, synchronize all public documentation and website surfaces to **100 Specialist Agents / 100 Bundled Skills / 16 Team Presets**, and publish Phase 24 release evidence ready for `v3.4.0`.

## Deliverables

1. **Integrated Phase 24 E2E Gate (`agent-os/scripts/verify-phase24-e2e.ts`, `npm run verify-phase24-e2e`):**
   - Verifies end-to-end in a single offline run:
     1. Concordium Smart Contract Toolkit: scaffold `cis2-token` + `cis4-credential` + `guarded-registry`, audit clean templates (`0` findings), detect all 8 planted `CCD-SC-001..008` vulnerabilities, and verify byte-exact `Serial` ABI vectors (`AO-24A`).
     2. Roster Quality Auditor & Catalog Sync: `auditAgentRoster` confirms `100` agents, `100` skills, `16` presets, `0` dangling/orphan skills, `0` overlap violations, and `sync-roster-catalog.mjs --check` clean (`AO-24B`–`24D`).
     3. SmartDispatcher 100-Agent Routing: `>= 85%` top-1, `>= 95%` top-3, `< 5 ms` p95 latency (`AO-24E`).
     4. Panel Live Loopback Contract Audit Route & Traversal Guard: valid `.rs` audit returns `auditSha256`, path traversal rejected fail-closed (`AO-24E`).
     5. Website & Docs 100×100 Parity: `apps/website/index.html`, `agent-os-panel/agents-list.json`, `apps/website/llms.txt`, and `docs/concordium-smart-contracts-and-century-roster.md` all reflect `100 Agents` / `100 Skills` / `16 Presets` (`AO-24F`).
   - Wired along with `verify-concordium-contract-toolkit`, `verify-roster-auditor`, and `verify-smart-dispatch-100` into `npm run verify-all` in `package.json`.
2. **Documentation & Release Evidence:**
   - `docs/concordium-smart-contracts-and-century-roster.md` — Developer guide covering the Concordium Smart Contract Toolkit, the 100-agent Century Roster, 100-skill catalog, 16 team presets, and `agent-os roster audit`.
   - `docs/phase-24/release-evidence.md` — Reproducible command outputs, benchmark tables (`verify-smart-dispatch-100`), and honest static-vs-live scope disclosures.
   - Sync `docs/README.md`, `README.md`, `agent-os/STATE.md`, and `apps/website/llms.txt`.

## Exit Criteria

- `npm run verify-phase24-e2e`, `npm run verify-all`, `npm run verify-launch`, `npm run verify-ui`, `npm run verify-memory`, `npx tsc -b`, and `npm run typecheck-scripts` all pass 100% green on both `ubuntu-latest` and `windows-latest` CI.
- Repository is ready for the `v3.4.0` release prep PR once explicitly authorized.
