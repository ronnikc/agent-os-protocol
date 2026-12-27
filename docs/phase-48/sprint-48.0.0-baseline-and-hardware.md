<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `48.0.0` — Released Baseline, `O1`–`O8` Physical Hardware Run & 5-Job KPI Capture

**Phase:** 48 (`v7.1.0`)  
**Type:** Baseline Measurement, Real-Hardware Qualification & Urgent Defect Triage (No new feature scope)  
**Primary Owner:** Owner (physical AMD laptop execution) + Neon (ledger capture, triage & any urgent `v7.0.x` patch)

---

## 1. Purpose

Establish an honest, measured `v7.0.0` baseline before modifying a single line of Phase 48 product code:
1. Verify the actual released `v7.0.0` installer assets, checksums, and profile/data state on real hardware.
2. Execute the available Owner [`O1`–`O8` physical hardware checklist](../phase-43/release-evidence-ledger.md#executable-owner-acceptance-checklist-o1o8) on the AMD Ryzen AI Max+ 392 Windows laptop (Radeon 8060S, 64 GB unified RAM), separating `O6` cleanly into **curation**, **local inference**, **CPU classifier learning**, and **real GPU adapter training**.
3. Collect **five recent real jobs** and measure baseline manual handoffs, unplanned context-reconstruction interventions, time to review, and rework so `v7.1.0`–`v8.0.0` improvements are measured against real numbers rather than guesses.

---

## 2. Deliverables & Procedures

1. **Released Distribution & Data Baseline:**
   - Record exact `v7.0.0` installer SHA-256, OS version, GPU driver version, runtime versions (`node`, `git`, `ollama`/local server, installed CLIs), and pre-existing profile schema version (`SQLite v3` / Desktop CAS).
   - Verify signing status honestly per channel (Windows Authenticode, macOS Developer ID/notarization when Mac available, package managers) and record deployment host-key pinning status separately.
2. **Physical Hardware `O1`–`O8` Run (`[OWNER-HARDWARE]`):**
   - Execute `O1` (install & profile continuity), `O2` (provider identity & billing boundaries), `O3` (real multi-agent Project delivery), `O4` (Windows AppContainer/Job Object containment), `O5` (offline local inference & restart recovery), `O6` (split into 4 sub-rows: curation, inference, CPU learning, GPU adapter training—counting unified memory once), `O7` (live Hosted Panel continuity), and `O8` (macOS Gatekeeper/notarization when Mac & Apple credentials are ready).
   - Keep physical two-device continuity and native Wallet recovery logged as distinct rows.
   - If the native Windows Radeon GPU training stack is unsupported on the tested driver/runtime, record `Unsupported (driver/backend disclosed)` honestly—never infer training readiness from passing inference.
3. **5-Job Baseline Intervention Audit:**
   - Record 5 recent real jobs (mixing code and review/doc work) in `docs/phase-48/baseline-5-jobs.md` capturing:
     - Original goal & starting commit/artifact
     - Total elapsed time & time to first reviewable artifact
     - **Unplanned manual interventions** (copying summaries between agents, checking stale CI runs, rescuing stuck tasks, recreating context)
     - **Required governance approvals** (counted *separately*—never treated as waste)
     - Rework cycles, final outcome (`accepted`, `failed`, `abandoned`), and incurred cost/quota usage
4. **Urgent `v7.0.x` Patch Triage Rule:**
   - Classify every defect found during `48.0.0`:
     - **Severity P0 (Data loss, security/trust boundary break, broken startup/install):** Route immediately to a minimal `v7.0.1` hotfix PR + independent review without waiting for Phase 48 features.
     - **Severity P1/P2 (UX friction, missing workflow link, performance paper cut):** Assign directly to `48.0.1`–`48.0.4` or Phase 49–54 backlog with traceability IDs.

---

## 3. Exit Evidence

- `docs/phase-48/evidence-register.csv` updated with separate rows for **observed**, **unrun**, and **unsupported** checks across `[OWNER-HARDWARE]` and `[NATIVE-CANDIDATE]`.
- `docs/phase-48/baseline-5-jobs.md` committed with measured baseline medians (zero fabricated numbers).
- Any P0 startup/trust/data-loss defect either resolved in a verified `v7.0.x` patch or explicitly documented as a release blocker before starting `48.0.1`.
