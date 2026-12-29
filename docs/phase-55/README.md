<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 55 (`v8.0.0`) — Flagship Daily-Use Proof & Major Release

**Anchored Baseline:** Live published `v7.7.0` (`76442abf`, PRs `#880`–`#886`, `Release` `52473367940`, `Deploy sites` `52480756190`)  
**Roadmap Reference:** [`docs/roadmap-v7.1-to-v8.0.md`](../roadmap-v7.1-to-v8.0.md) (Sections 2.1, 4, 5, 6, 7)  
**Operator Setup:** [`docs/phase-55/operator-setup.md`](operator-setup.md) · [`Traceability Matrix`](traceability-matrix.csv) · [`Evidence Register`](evidence-register.csv)

---

## 1. User Outcome & Major-Release Proof Promise

> **Give your team a job once. Change agents or machines when you need to. Get back the work, its cost and evidence you can check yourself.**

Phase 55 (`v8.0.0`) proves end-to-end daily-driver readiness on a clean machine across two independent domains — **Software** and **Non-Code Business** — backed by a hash-pinned 20-trial matched evaluation report, lossless upgrade/restore rehearsal from both `v7.0.0` and `v7.7.0`, and transparent **Proof Pack v2** witness bundles verifiable completely offline:

1. **Track A — Software Proof ("AOS Uses AOS" Bounded Dogfooding Repair):** Executes a bounded software repair inside a clean-machine disposable repository with deliberate mid-run worker interruption, previewed cross-provider handoff (`0` inherited tokens/wallet grants), independent `aos_verified` check execution, separate reviewer sign-off (`SELF_REVIEW_FORBIDDEN`), trimmed-hunk retest expiration (`409 SELECTION_RETEST_REQUIRED`), Ed25519 `DecisionReceipt`-bound Draft PR (`readiness != merge authority`), signed Delivery Record v1.0, offline two-language verification (TypeScript + zero-dependency Python), and 1-byte tamper rejection.
2. **Track B — Non-Code Business Proof (Three-Supplier Comparison, Zero Repo / Zero Wallet / Zero Paid Service / Zero Training Consent):** Builds on `SUPPLIER_QUOTE_COMPARISON_JOB_ID` / `JobDefinitionContract` (`packages/protocol-core/src/job-trials.ts`) to produce a source-linked **Three-Supplier Comparison** from three approved local/uploaded supplier documents, proving:
   - Exact claim-to-source SHA-256 linkage (`claimId -> sourceIds + sourceDigests`);
   - **Partial Invalidation:** Modifying one supplier quote flags strictly the conclusions linked to that modified source for fresh review while keeping unrelated verified conclusions intact;
   - **Withheld-Source Visibility:** Exporting an operator-authorized recipient-redacted Delivery Record omitting one required supplier source surfaces an explicit `coverage: 'incomplete_omissions'` gap in both TypeScript and zero-dependency Python offline verifiers;
   - **Reusable Public Job Template:** Exports a validated public template (`agent-os/public-job-template/v1`) with input schema, acceptance checks, public sample inputs, and honest cost range — keeping private work private and commercial ordering isolated inside existing Services and Marketplace flows.
3. **Matched 20-Trial Baseline vs. `v8.0.0` Evaluation Report:** Evaluates a hash-pinned set of 20 preselected matched trials across 4 cohorts (`code_local_zero_usd`, `code_metered`, `document_local_zero_usd`, `document_metered`), counting every original job once, keeping failed/paused/withdrawn/expired/unknown outcomes visible alongside all incurred cost, and strictly separating **unplanned rescue / context-reconstruction interventions** (halved median vs `v7.0.0` baseline) from **required human governance decisions** (never hidden or optimized away).
4. **Lossless `v7.0.0` & `v7.7.0` → `v8.0.0` Upgrade, Interrupted-Migration Restore & External-Action Reconciliation:** Verifies pre-migration SHA-256 backups (`backup → migrate → verify → commit`), atomic rollback on injected mid-migration failure, explicit preservation of legacy `v7.0.0` `verified_tests_passed: true` records as `verification_provenance: 'legacy_worker_reported'` (never silently upgraded to `aos_verified` and never erased), and mandatory `reconciliation_required` (`409 RECONCILIATION_REQUIRED`) gating for `active`/`publishing` outbox attempts until external PR and cost reservation state are reconciled (`0` duplicate PRs, `0` duplicate charges, explicit `dbRestoreDoesNotReverseExternalActions: true`).
5. **Proof Pack v2 & Air-Gapped `/verify/` Verification:** Publishes reproducible offline witness bundles in `apps/website/proof-pack/`, Desktop & Hosted Phase 55 routes behind paired operator auth & live 6-role RBAC, and strict-CSP `/proof-pack/` + `/verify/` Chromium CDP verification at `1440×900` and `390×844` (`0` CSP/console errors, `0px` overflow).

## 2. Linear R-35 Sprint Plan

| Sprint | Branch | Scope | Verification Gate |
|---|---|---|---|
| **55.0.0** | `sprint/55.0.0-baseline-docs` | Phase 55 specification, traceability matrix, 6-class evidence register & operator setup guide | Docs + CSV integrity |
| **55.0.1** | `sprint/55.0.1-supplier-comparison-and-public-template` | Three-Supplier Comparison engine (`supplier-comparison-proof.ts`), partial invalidation, redacted Delivery Record export, Public Job Template + clean-machine Track A (Software) & Track B (Non-Code) 2-language offline verifier suite | `npm run verify-phase55-noncode-and-dogfood` |
| **55.0.2** | `sprint/55.0.2-matched-trials-and-v8-upgrade-reconciliation` | Hash-pinned 20-trial baseline vs `v8.0.0` evaluator (`v8-matched-trials.ts`, `spec/conformance/v8-matched-trials-20.json`) + lossless `v7.0.0` & `v7.7.0` → `v8.0.0` Desktop/Hosted upgrade, interrupted-migration rollback, legacy provenance & external-action reconciliation (`v8-upgrade-reconciliation.ts`) | `npm run verify-phase55-trials-and-upgrade` |
| **55.0.3** | `sprint/55.0.3-proof-pack-v2-routes-and-ui` | Proof Pack v2 reproducible offline witness bundles (`apps/website/proof-pack/v8-*.json`), Desktop & Hosted Phase 55 routes (live 6-role RBAC), strict-CSP `/proof-pack/` v2 UI, and `1440px`/`390px` Chrome CDP `/proof-pack/` + `/verify/` integration gate wired into `verify-all` | `npm run verify-phase55` |
| **55.0.4** | Independent Astra Review | Multi-round independent Phase 55 audit, consolidated remediation PR, and separately authorized `v8.0.0` major release | Full CI + Astra sign-off |

## 3. Non-Negotiable Honesty, Authority & Boundary Invariants

- **Zero Fabrication Across Evidence Classes:** Deterministic CI fixtures (`[CI-FIXTURE]`) and headless candidate browser runs (`[CANDIDATE-BROWSER]`) are strictly separated from live authenticated provider calls (`[AUTH-PROVIDER-LIVE]`), post-tag deployed probes (`[DEPLOYED-PROBE]`), and deferred physical Owner hardware acceptance (`O1`–`O8`, `[OWNER-HARDWARE]`).
- **Four Separate Verdicts Never Collapsed:** Offline verification in TypeScript, Python, and `/verify/` always emits `integrity`, `coverage`, `freshness`, and `reproduction` separately. Self-supplied unknown signer keys always fail closed as `untrusted`.
- **Legacy Provenance & External Reconciliation Honesty:** Legacy `v7.0.0` outbox records without AOS verifier digests stay `legacy_worker_reported` forever; database backup restore explicitly discloses `dbRestoreDoesNotReverseExternalActions: true` and blocks retries (`409 RECONCILIATION_REQUIRED`) until live external PR and cost reservation states are reconciled.
- **Preserved Platform Boundaries:** Apache-2.0, `DESIGN.md`, strict CSP (`script-src 'self'`, `script-src-attr 'none'`), zero classic `agent-os-panel/`, 6-role RBAC, isolated Wallet (`wallet.agent-os-protocol.com`), Browse-Only `$0`, `VOICE_CANNOT_SIGN`, `readiness != merge authority`, locked `docs/phase-38/`..`docs/phase-42/`, and untouched Draft PRs `#647` & `#781`.
