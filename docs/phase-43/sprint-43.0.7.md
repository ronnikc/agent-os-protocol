<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `43.0.7` — Astra Independent Review, Remediation PR, Deploy Policy & Separately Authorized `v6.6.0` Release

**Release:** `v6.6.0` (Phase 43)  
**Traceability:** All Phase 43 items (`T01`–`T05`, `E43-00`–`E43-07`)

---

## 1. Reconciling Automatic `main` Deployments vs. Authorized Release Cuts

`.github/workflows/deploy.yml` triggers automatically whenever commits are pushed to `main` touching deployed website, Lobby, Hosted Panel, or isolated wallet paths (`apps/website/**`, `apps/lobby-web/**`, `apps/wallet-signer/**`, `packages/**`, `agent-os/**`, `deploy/**`). There is currently **no separate staging host** configured in `deploy.yml`. To eliminate any ambiguity between continuous mainline deployment and formal release publication:

1. **Routine Approved Sprint Merges (Pre-Release Mainline, Version Frozen at `6.5.0`):**
   - Merging an approved, CI-green sprint PR (`43.0.1`–`43.0.6` or Astra's consolidated fix PR) into `main` triggers the existing automatic `deploy.yml` sync to live hosts.
   - Therefore, every sprint PR touching deployed paths MUST pass full `[CI-FIXTURE]` and `[CANDIDATE-BROWSER]` checks *before* merge, and MUST record a routine post-merge `[DEPLOYED-PROBE]` confirming exact deployed commit SHA and healthy live operation on `https://lobby.agent-os-protocol.com/` and `/panel/`.
   - **Staging Specification Rule:** If the Owner prefers a separate staging environment before production auto-deploy on `main`, a dedicated staging host/branch target must be provisioned and wired into `deploy.yml` *prior* to starting sprint implementation; otherwise, routine `main` merges follow this pre-merge candidate gate + post-merge `[DEPLOYED-PROBE]` discipline with zero premature version bumps or release claims.
2. **Owner-Authorized Release Cut (`v6.6.0` — Strictly Separate Gate):**
   - Bumping `package.json` (`6.5.0 → 6.6.0`), writing the `v6.6.0` `CHANGELOG.md` entry, creating/pushing git tag `v6.6.0`, triggering `release-desktop.yml` (Desktop installers), `publish-sdk.yml` / image workflows, updating public website release numbers, and issuing any public release announcement **NEVER** happen automatically on sprint merge.
   - All release-cut actions remain strictly on hold until **Astra's independent review + consolidated fix PR** complete on `main` AND the **Owner issues separate explicit release authorization**.

---

## 2. Mandatory Pre-Release & Release Sequence

1. **Candidate Handover to Astra (Version Frozen at `6.5.0`):**
   - After Sprints `43.0.1`–`43.0.6` merge onto `main` with all CI checks green and routine post-merge `[DEPLOYED-PROBE]` recorded, deliver a complete handover containing:
     - Exact candidate `main` commit SHA and merged PR list.
     - Full CI run links (`verify (ubuntu-latest)`, `verify (windows-latest)`, `macos-port-check`, security audits, Go/Rust/Python SDK suites).
     - Complete [`evidence-register.csv`](evidence-register.csv) with separated `[CI-FIXTURE]`, `[CANDIDATE-BROWSER]`, `[NATIVE-CANDIDATE]` (where supported), and routine post-merge `[DEPLOYED-PROBE]` entries + exact `25,000+` and `5,000`-event `p50`/`p95` measurements.
     - Explicit list of known limitations, carry-forward items, and unexecuted `[OWNER-POST-V7]` checks.
2. **Independent Review & Consolidated Fix Sprint:**
   - **Astra** independently audits the candidate commit across security, 6-role × Public/Private × cross-thread RBAC, bounded pagination & export, non-destructive archiving, state/Git boundaries, CSP, desktop parity, and UX quality.
   - All confirmed findings are consolidated into **one dedicated remediation PR** with permanent failing-first regression tests, full green CI on the new head, and post-merge `[DEPLOYED-PROBE]`.
3. **Separately Authorized `v6.6.0` Release Cut & Final Post-Release Verification:**
   - Upon explicit separate Owner authorization: bump version to `6.6.0`, update `CHANGELOG.md`, tag `v6.6.0`, run release workflows, and execute the final **release-cut `[DEPLOYED-PROBE]`** in real Chromium against live `https://lobby.agent-os-protocol.com/` and `https://lobby.agent-os-protocol.com/panel/` confirming exact `v6.6.0` revision, bounded loads, scrolling, 6-role auth, Threads, Plan & Sprints, Files & Code, and Memory & KB with zero console or CSP errors.
   - Record final release-cut evidence in [`evidence-register.csv`](evidence-register.csv) before proceeding to Phase 44 (`v6.7.0`).
