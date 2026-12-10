<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 25.5.0 — Interactive `/try/` Playground v2, Phase 25 E2E Gate & Release Readiness (`AO-25F`)

[Phase 25 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Bring Phase 24–25's flagship capabilities directly into the zero-wallet, zero-install browser experience at `agent-os-protocol.com/try/`, wire an integrated **Phase 25 E2E verification gate** into `npm run verify-all`, publish comprehensive Phase 25 documentation and release evidence, and verify desktop + mobile visual quality before cutting `v3.5.0`.

## Deliverables

1. **Interactive `/try/` Playground v2 (`apps/website/try/index.html` + generated compact index `apps/website/try/roster-index.js`):**
   - Preserves strict zero-egress client-side architecture (`connect-src 'none'` compatible, pure W3C WebCrypto + ES modules, zero wallets or API keys required).
   - **Tab 1 — Cryptographic DecisionReceipt (existing):** Ed25519 keygen, canonical JSON, `terms_digest`, live signing & tamper rejection.
   - **Tab 2 — 100-Agent SmartDispatch & Team Composer (new):** Pure-browser IDF routing over a compact generated 100-agent index (`< 25 KB`) + live Maker-Checker DAG + budget split preview in `< 5 ms`.
   - **Tab 3 — Concordium Contract Auditor & Policy Impact Simulator (new):** Built-in vulnerable & clean `concordium-std` Rust contract presets (or user-pasted code) running all 8 `CCD-SC-001..008` static rules live in-browser, plus interactive policy rule toggles running live trace + attack regression simulation.
   - Reuses the verified `.navbar` + mobile hamburger drawer and undergoes mandatory Chromium visual QA at `1440×900` and `390×844` with zero console errors or horizontal overflow.
2. **Integrated Phase 25 E2E Gate (`agent-os/scripts/verify-phase25-e2e.ts`, `npm run verify-phase25-e2e`):**
   - Runs a cohesive offline end-to-end scenario proving all 5 Phase 25 subsystems work together:
     1. Simulate a candidate policy against recorded traces + adversarial fixtures (`simulatePolicyImpact`) and verify `POLICY_SIMULATION_WEAKENS_SECURITY` blocks unsafe drafts.
     2. Compose a multi-agent DAG for a high-risk Concordium + security goal (`composeTeamPlan`) and verify Maker-Checker + budget conservation + `routeApprovalPolicy` quorum match.
     3. Run static Concordium contract audit and emit schema-valid SARIF 2.1.0 + JUnit XML (`toSarifLog`, `toJunitXml`).
     4. Verify `agent-os connect` dry-run/apply/restore + `doctor --fix` protection + `memory compact` SHA-256 chain continuity.
     5. Verify `/try/index.html` static integrity (all 3 tabs, compact 100-agent index, zero external network fetches).
3. **`package.json` `verify-all` Wiring:**
   - Wire `verify-policy-simulator`, `verify-team-composer`, `verify-sarif-and-connect`, `verify-self-healing-ops`, and `verify-phase25-e2e` into `package.json` scripts and `npm run verify-all`.
4. **Documentation & Release Evidence:**
   - Publish `docs/autonomous-team-composition-and-policy-simulation.md` (operator + CI/CD guide covering Policy Simulation, Dynamic Team Composer, SARIF + GitHub Action, `agent-os connect`, 4-language `v1.1` parity, `crates.io` / Go setup, and safe `doctor --fix` / `memory compact`).
   - Publish `docs/phase-25/release-evidence.md` capturing exact test counts, p95 latencies, 4-language conformance matrix, and CI proof.
   - Update `README.md`, `agent-os/STATE.md`, `docs/README.md`, `apps/website/llms.txt`, and `docs/phase-25/README.md` status.

## Exit Criteria

- `npm run verify-phase25-e2e`, `npm run verify-all`, `npm run verify-launch`, `npm run verify-ui`, `npm run typecheck-scripts`, and dual-OS GitHub Actions (`ubuntu-latest` + `windows-latest`) pass cleanly.
- Chromium visual QA confirms `/try/` desktop (`1440×900`) and mobile (`390×844`) render cleanly with all 3 interactive tabs functional.
- Team setup instructions for `crates.io` (`CARGO_REGISTRY_TOKEN` + crate ownership) and Go sub-module tag publishing are delivered alongside release readiness.
