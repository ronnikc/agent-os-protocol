<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 55 (`v8.0.0`) — Flagship Daily-Use Proof & Major Release

**Anchored Baseline:** Live published `v7.7.0` (`76442abf`, PRs `#880`–`#886`, `Release` `52473367940`, `Deploy sites` `52480756190`)  
**Roadmap Reference:** [`docs/roadmap-v7.1-to-v8.0.md`](../roadmap-v7.1-to-v8.0.md) (Sections 2.1, 4, 5, 6, 7)  
**Operator Setup:** [`docs/phase-55/operator-setup.md`](operator-setup.md) · [`Traceability Matrix`](traceability-matrix.csv) · [`Evidence Register`](evidence-register.csv)

---

## 1. User Outcome & Major-Release Proof Promise

> **Give your team a job once. Change agents or machines when you need to. Get back the work, its cost and evidence you can check yourself.**

Phase 55 is a release candidate. The reproducible checks cover two domains and distinguish scripted evidence from live use.

| Requirement | What can be verified |
| --- | --- |
| Software continuity | The AOS project store assigns a local worktree. A live child process stops mid-task. A one-use handoff rotates the lease, independent checks run, a reviewer drops a hunk and the changed selection must pass again before the signed draft intent. The public example uses scripted roles. It creates no remote PR. |
| Three suppliers | Three approved text quotes produce five linked claims. A changed quote requires review of that quote and both rankings. Pending changes accumulate. A redacted record omits filenames and discloses missing evidence. A public template includes sample inputs that require explicit approval. |
| Matched trials | The pinned fixture reports raw outcomes, time, cost, quality, rescue and governance decisions by job and cohort. Acceptance rises from 13/20 to 16/20. All accepted jobs record reconstruction, so the primary measure is 0/20 on both sides. This is a calculation check only. |
| Upgrade and restore | Both source version labels exercise a portable snapshot and native project store layouts. Rehearse an interruption, verify the original backup and recover to a fresh destination. In-flight work stays blocked through rollback. External observations are simulated in CI. |
| Proof Pack v2 | Six public samples are pinned separately from the downloads. Desktop and hosted previews use server-assigned scope. Desktop and phone browser tests check the verifier and public comparison. |

A real bounded change needs its own independent review, merge decision and deployed result. Live provider evidence, post-release probes, owner hardware evidence and publication permission remain separate. See the [operator guide](operator-setup.md) for the reproducible commands and recovery procedure.

## 2. Linear R-35 Sprint Plan

| Sprint | Branch | Scope | Verification Gate |
|---|---|---|---|
| **55.0.0** | `sprint/55.0.0-baseline-docs` | Phase 55 specification, traceability matrix, 6-class evidence register & operator setup guide | Docs + CSV integrity |
| **55.0.1** | `sprint/55.0.1-supplier-comparison-and-public-template` | Three-Supplier Comparison engine (`supplier-comparison-proof.ts`), partial invalidation, redacted Delivery Record export, Public Job Template + clean-machine Track A (Software) & Track B (Non-Code) 2-language offline verifier suite | `npm run verify-phase55-noncode-and-dogfood` |
| **55.0.2** | `sprint/55.0.2-matched-trials-and-v8-upgrade-reconciliation` | Hash-pinned 20-trial baseline vs `v8.0.0` evaluator (`v8-matched-trials.ts`, `spec/conformance/v8-matched-trials-20.json`) + lossless `v7.0.0` & `v7.7.0` → `v8.0.0` Desktop/Hosted upgrade, interrupted-migration rollback, legacy provenance & external-action reconciliation (`v8-upgrade-reconciliation.ts`) | `npm run verify-phase55-trials-and-upgrade` |
| **55.0.3** | `sprint/55.0.3-proof-pack-v2-routes-and-ui` | Proof Pack v2 reproducible offline witness bundles (`apps/website/proof-pack/v8-*.json`), Desktop & Hosted Phase 55 routes (live 6-role RBAC), strict-CSP `/proof-pack/` v2 UI, and `1440px`/`390px` Chrome CDP `/proof-pack/` + `/verify/` integration gate wired into `verify-all` | `npm run verify-phase55` |
| **55.0.4** | Independent Astra Review | Multi-round independent Phase 55 audit, consolidated remediation PR, and separately authorized `v8.0.0` major release | Full CI + independent review + separate owner authorization |

## 3. Non-Negotiable Honesty, Authority & Boundary Invariants

- **Zero Fabrication Across Evidence Classes:** Deterministic CI fixtures (`[CI-FIXTURE]`) and headless candidate browser runs (`[CANDIDATE-BROWSER]`) are strictly separated from live authenticated provider calls (`[AUTH-PROVIDER-LIVE]`), post-tag deployed probes (`[DEPLOYED-PROBE]`), and deferred physical Owner hardware acceptance (`O1`–`O8`, `[OWNER-HARDWARE]`).
- **Four Separate Verdicts Never Collapsed:** Offline verification in TypeScript, Python, and `/verify/` always emits `integrity`, `coverage`, `freshness`, and `reproduction` separately. Self-supplied unknown signer keys always fail closed as `untrusted`.
- **Legacy Provenance & External Reconciliation Honesty:** Legacy `v7.0.0` outbox records without AOS verifier digests stay `legacy_worker_reported` forever; database backup restore explicitly discloses `dbRestoreDoesNotReverseExternalActions: true` and blocks retries (`409 RECONCILIATION_REQUIRED`) until live external PR and cost reservation states are reconciled.
- **Preserved Platform Boundaries:** Apache-2.0, `DESIGN.md`, strict CSP (`script-src 'self'`, `script-src-attr 'none'`), zero classic `agent-os-panel/`, 6-role RBAC, isolated Wallet (`wallet.agent-os-protocol.com`), Browse-Only `$0`, `VOICE_CANNOT_SIGN`, `readiness != merge authority`, locked `docs/phase-38/`..`docs/phase-42/`, and untouched Draft PRs `#647` & `#781`.
