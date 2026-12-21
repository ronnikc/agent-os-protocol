<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# v6.0.0 Release Evidence Ledger & Acceptance Gate (Sprint 37.8.5)

**Phase:** 37 / AO-37H  
**Current Repository Version:** `5.9.0` (no version bump, tag, or release cut yet)  
**Target Major Release:** `v6.0.0` (awaiting review, fix PR, and separate owner authorizations)  
**License:** Apache-2.0  
**Draft PR #647 (`258fd999`):** Untouched and independent (`x402-foundation/x402#4774`).

## 1. Three Independent Release Gates

Green CI **never** triggers an automatic release. Each gate requires a separate explicit owner decision:

| Gate | Status | Notes |
| --- | --- | --- |
| **1. Prepare release PR** (version sync, changelog, website news) | `pending_owner_authorization` | Blocked until owner reviews `37.8.0`–`37.8.5` and merges any fix PR |
| **2. Publish & tag `v6.0.0`** (npm, PyPI, crates.io, Go, GHCR, GitHub Release, 20 assets) | `pending_owner_authorization` | Runs through `publish-sdk.yml` single release owner only after Gate 1 |
| **3. Public announcement** (website highlights, social posts) | `pending_owner_authorization` | Only after Gate 2 verifies all registries, GHCR digests, and installers |

## 2. Phase 37 Sprint Reconciliation (`37.1.0` – `37.8.5`)

| Sprint | Release | Status | Evidence Level | Automated Verification | Owner / Rollback Owner |
| --- | --- | --- | --- | --- | --- |
| `37.1.0` | `v5.1.0` | Released | `ci_verified` | `verify-phase37-workbench`, `verify-phase37-workbench-packaging`, `verify-phase37-workbench-publish`, `verify-phase37-workbench-recovery` | Maintainer (`?legacy=1` fallback retained) |
| `37.2.0` | `v5.2.0` | Released | `ci_verified` | `verify-phase37-forge-*`, `verify-phase37-forge-import`, `test-forge-worker` | Maintainer (Forge rollback to prior generation) |
| `37.3.0` | `v5.3.0` | Released | `ci_verified` | `verify-phase37-noca-*`, `verify-phase37-controller-drivers`, `verify-phase37-controller-capabilities` | Maintainer (Emergency Take Over / Kill preserved) |
| `37.4.0` | `v5.4.0` | Released | `ci_verified` | `verify-phase37-feast-*`, `verify-phase37-watercooler`, `verify-phase37-xai-and-feast`, `verify-release-workflows` | Maintainer (ACL revocation & prior release tag) |
| `37.4.5` | `v5.5.0` | Released | `ci_verified` | `verify-phase37-job-trials-*` | Maintainer (`JobDefinitionContract` v1 immutable) |
| `37.4.6` | `v5.6.0` | Released | `ci_verified` | `verify-phase37-job-services-*` | Maintainer (revision rollback & pinning) |
| `37.5.0` | `v5.7.0` | Released | `ci_verified` | `verify-phase37-labor-market-*`, `verify-phase37-e2e` | Maintainer (Browse-Only `$0` Spend Control) |
| `37.6.x` | `v5.8.0` | Released | `ci_verified` | `verify-phase37-forge-*`, `verify-phase37-controller-*`, `verify-mobile-companion` | Maintainer (prior tag `v5.7.0`) |
| `37.7.x` | `v5.9.0` | Released | `ci_verified` | `verify-phase37-job-services-*`, `verify-governed-x402-pipeline`, `verify-phase37-labor-market-and-provenance`, `verify-phase37-e2e` | Maintainer (prior tag `v5.8.0`) |
| `37.8.0` | `v6.0.0` | Merged (`#742`, `4e6c0cd8`) | `ci_verified` | `verify-phase37-workbench-recovery`, `verify-phase37-labor-market-core` (incl. Simple PLL `PLT`-only + `PLL_MAINNET_NOT_YET_ACTIVE`) | Maintainer (`restoreWithAdmissionClosed`) |
| `37.8.1` | `v6.0.0` | Merged (`#743`, `f0fbd91e`) | `ci_verified` | `verify-phase37-e2e` (`37.8.1-1`..`37.8.1-4`), `verify-phase37-job-services-lifecycle`, `verify-governed-x402-pipeline` | Maintainer (halt & restore last eligible revision) |
| `37.8.2` | `v6.0.0` | Merged (`#744`, `8bbde6c1`) | `ci_verified` / `local_verified` | `verify-phase37-controller-capabilities` (`37.8.2-1`..`37.8.2-4`), `benchmark-workbench-ui` | Maintainer (prior UI default / `?legacy=1`) |
| `37.8.3` | `v6.0.0` | Merged (`#745`, `b1583196`) | `ci_verified` | `verify-roster-auditor`, `verify-smart-dispatch-100`, `verify-phase37-e2e` (`37.8.3-1`..`37.8.3-4`, blind-v6) | Maintainer (no keyword tuning; fail-closed gate) |
| `37.8.4` | `v6.0.0` | Merged (`#746`, `0b1aa5de`) | `rehearsal_verified` | `release-plan.mjs rehearsal --version 6.0.0`, `verify-v6-distribution-rehearsal`, `verify-release-workflows` | Maintainer (rollback to `v5.9.0` downloads/images) |
| `37.8.5` | `v6.0.0` | Candidate PR (this PR) | `ci_verified` | `verify-phase37-e2e` (`37.8.5-1`..`37.8.5-4`), `verify-phase37-owner-consent`, `verify-prompt-and-readme` + Concordium Mobile WalletConnect wiring | Maintainer (hold release until owner signs off) |

## 3. Acceptance Work Packages (`W01` – `W15`)

| Package | Scope | Evidence Status | Separation Note |
| --- | --- | --- | --- |
| `W01` | Owner laptop clean install & first startup | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) until public `v6.0.0` Windows installer is published |
| `W02` | Local workspace onboarding & private boundary check | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W03` | Daily task capture into private Forge manifest | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W04` | Explicit training-reuse consent & grant review | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W05` | Local model qualification & tool-call harness check | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W06` | Radeon 8060S / 64 GB local GPU training run | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W07` | Held-out regression evaluation & promotion gate | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W08` | Reload & inference with promoted generation | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W09` | Second opt-in improvement cycle | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W10` | Rollback to prior approved generation | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W11` | Author custom local job & run Job Trials | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W12` | Share as private service with spend limits | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W13` | Revoke service & confirm withheld output | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W14` | Independent two-device access & external payment verification | `separate_external_gate` | Distinct from `W01–W13` and offline CI; requires separate live device/rail observations |
| `W15` | Engineering clean & upgraded-from-`5.6.0` continuity profile | `ci_verified` | Covered offline by `verify-phase37-e2e` (`37.8.1-1`..`37.8.1-4`), independent of `W01–W13` |

## 4. Known Limitations & Honest Boundaries

- **Concordium Simple PLL:** Locks **PLTs only** (not native `CCD`), and live `ccd:mainnet` calls remain blocked (`PLL_MAINNET_NOT_YET_ACTIVE`) until Concordium activates Simple PLL on mainnet (targeted **January 27, 2027**).
- **Concordium Mobile Wallet (WalletConnect v2):** Wired into `/services/`, `/marketplace/`, `x402-wallet-pay.js`, and `wallet-session.js` in Sprint `37.8.5` (matching `/launch/`); requires `walletConnectProjectId` from `/api/public-config.json` and live mobile device confirmation rehearsal post-deploy.
- **Windows Take Over under heavy racing terminal load:** Passes cleanly with `--no-race` (`p95 = 32.9 ms` ack / `52.4 ms` abort), exceeds `100 ms` under heavy racing dispatch load (`p95 = 127.8 ms` ack / `165.0 ms` abort). See [`docs/benchmarks.md`](../benchmarks.md).
- **UI Benchmark scope:** `benchmark-workbench-ui` measures pure Node.js state derivation (`p95 < 0.02 ms`), not browser layout/paint or screen-reader latency.
- **Human Assistive Technology (AT) sign-off:** Automated ARIA/keyboard checks pass; human NVDA/VoiceOver/Narrator and 200% zoom testing remain `deferred_owner_post_v6`.
- **SmartDispatch-142 blind-v6:** `0/4` unsafe privileged auto-dispatches on ambiguous/out-of-scope prompts (`p95 = 0.883 ms`), conservative `clarify` behavior on paraphrased in-scope requests, and `1/2` dispatched on `blind_mixed_tasks` — zero tuning performed against the blind fixture.
- **Physical GPU training matrix:** ROCm/CUDA/MLX runs remain hardware-gated outside CI.
- **Invariants preserved:** Apache-2.0, Browse-Only `$0` Spend Control default, `?legacy=1` fallback, and Draft PR `#647` untouched (`258fd999`).
