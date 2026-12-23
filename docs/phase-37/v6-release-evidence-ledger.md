<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# v6.0.0 Release Evidence Ledger & Acceptance Gate (Sprint 37.8.5)

**Phase:** 37 / AO-37H  
**Current Repository Version:** `6.0.0` (release PR preparing; `v5.9.0` remains latest published tag until Gate 2 authorization)
**Target Major Release:** `v6.0.0` (awaiting review, fix PR, and separate owner authorizations)  
**License:** Apache-2.0  
**[Draft PR #647](https://github.com/ronnikc/agent-os-protocol/pull/647)** remains independent (`x402-foundation/x402#4774`).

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
| `37.8.4` | `v6.0.0` | Merged (`#746`, `0b1aa5de`) | `inventory_only` | `release-plan.mjs rehearsal --version 6.0.0`, `verify-v6-distribution-rehearsal`, `verify-release-workflows` | Maintainer (rollback to `v5.9.0` downloads/images) |
| `37.8.5` | `v6.0.0` | Merged (`#747`, `b60d97b6`) | `ci_verified` | `verify-phase37-e2e` (`37.8.5-1`..`37.8.5-4`), `verify-phase37-owner-consent`, `verify-prompt-and-readme` + Concordium Mobile WalletConnect wiring | Maintainer (hold release until owner signs off) |

## 3. Acceptance Work Packages (`W01` – `W15`)

| Package | Scope | Evidence Status | Separation Note |
| --- | --- | --- | --- |
| `W01` | Install, pair locally and reopen offline | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) until public `v6.0.0` Windows installer is published |
| `W02` | Choose, start and reconnect a local model | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W03` | Qualify on 20 tasks and freeze the baseline | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W04` | Check disabled learning and memory-only consent | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W05` | Review permitted sources, omissions and licenses | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W06` | Capture a verified fix and corrected attempt | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W07` | Build a trainer package and dry-run the notebook | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W08` | Train locally or on a compatible paired route | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W09` | Import and validate the returned adapter | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W10` | Compare the candidate and frozen baseline | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W11` | Activate a named agent, restart and roll back | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W12` | Run a second opt-in learning cycle | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W13` | Author a task, run a measured trial, validate and promote | `deferred_owner_post_v6` | Deferred by owner decision (`#727`) |
| `W14` | Second device, form and authenticated MCP, revoke, rotate and recover | `separate_external_gate` | Physical rehearsal pending. Live paid delivery is a separate gate. |
| `W15` | Clean and upgraded-from-`5.6.0` profiles, including W14 | `installed_evidence_pending` | The offline fixtures exercise record validation. Engineering must still supply installer digests, actual profile journeys and rollback observations. |

## 4. Known Limitations & Honest Boundaries

- **Concordium Simple PLL:** Locks **PLTs only** (not native `CCD`), and live `ccd:mainnet` calls remain blocked (`PLL_MAINNET_NOT_YET_ACTIVE`) until Concordium activates Simple PLL on mainnet (targeted **January 27, 2027**).
- **Concordium Mobile Wallet (WalletConnect v2):** Wired into `/services/`, `/marketplace/`, `x402-wallet-pay.js`, and `wallet-session.js` in Sprint `37.8.5` (matching `/launch/`); requires `walletConnectProjectId` from `/api/public-config.json` and live mobile device confirmation rehearsal post-deploy.
- **Windows Take Over under heavy racing terminal load:** Passes cleanly with `--no-race` (`p95 = 32.9 ms` ack / `52.4 ms` abort), exceeds `100 ms` under heavy racing dispatch load (`p95 = 127.8 ms` ack / `165.0 ms` abort). See [`docs/benchmarks.md`](../benchmarks.md).
- **UI Benchmark scope:** `benchmark-workbench-ui` measures pure Node.js state derivation (`p95 < 0.02 ms`), not browser layout/paint or screen-reader latency.
- **Human Assistive Technology (AT) sign-off:** Automated ARIA/keyboard checks pass; human NVDA/VoiceOver/Narrator and 200% zoom testing remain pending engineering evidence.
- **SmartDispatch-142 blind-v6:** `0/4` unsafe privileged auto-dispatches on ambiguous/out-of-scope prompts (`p95 = 0.883 ms`), conservative `clarify` behavior on paraphrased in-scope requests, and `1/2` dispatched on `blind_mixed_tasks` — zero tuning performed against the blind fixture.
- **Physical GPU training matrix:** ROCm/CUDA/MLX runs remain hardware-gated outside CI.
- **Invariants preserved:** Apache-2.0, Browse-Only `$0` Spend Control default, `?legacy=1` fallback, and independent draft #647.


## 5. Independent review of the candidate

Base `b60d97b6` includes #728, #730, #729, #732 and #742 through #747. #731 was closed with TypeScript 7 deferred. All six sprint heads and four merged dependency heads passed their GitHub jobs. The post-merge audits, platform checks and site deployment succeeded. The release stays **on hold** for the outstanding evidence below. This ledger records the pre-release review and grants no publishing authority.

| Sprint | Evidence available | Required before sign-off |
| --- | --- | --- |
| 37.8.0 | Journal transition, authority, restore, pending order, asset and activation checks in `verify-v6-review` and the existing recovery suite | Engineering must demonstrate actual profile persistence, interrupted writes and rollback on all supported installers. |
| 37.8.1 | Redacted synthetic journeys, replay checks, governed delivery fixtures | Engineering must record W14 and W15 on the installed candidate and a separately witnessed service delivery. See the [acceptance matrix](windows-learning-acceptance.md). |
| 37.8.2 | Automated accessibility checks and Node state timings | Engineering must collect input-to-paint measurements for all three interactions, keyboard and assistive technology evidence and loaded stop latency. Keep the legacy fallback available. |
| 37.8.3 | Frozen 12-case set, 4 exact decisions, 8 differences. Four in-scope prompts clarified, one mixed prompt routed, two ambiguous prompts abstained and one out-of-scope prompt clarified. Zero automatic routes on the four ambiguous or unsupported prompts. | Keep human control of privileged actions. Record operator corrections, time, retries and accepted-task cost separately. The suite measures recommendations only. |
| 37.8.4 | Expected inventory and SDK source checks | Release engineering must compare the frozen builds, signatures, hashes, installed consumers, images and origin probes with the plan. Publication requires its own subsequent reconciliation. |
| 37.8.5 | Local wallet contract tests and CI, draft #647 isolated | Confirm pairing, sign-in, cancellation and payment recovery on physical phones. Record independent witnesses and the final candidate commit and tree for the owner. |

Only W01–W13 have the owner-approved laptop deferral. Record explicit scope decisions for other missing evidence. Safety, privacy and financial integrity failures block release. The maintainer owns rollback to the last verified release and must reconcile unresolved effects before reopening admission.

## 6. Security review from 5.1.0 to the major candidate

Each historical tag below resolves to its release commit. The links cover the completed dependency jobs for npm, Rust, Go and Python at release time. A historical pass records the policy and dependency data in effect on that run. It does not establish that today's advisory databases would give the same result.

| Release | Commit | Dependency checks | Controls reviewed for continuity in the candidate |
| --- | --- | --- | --- |
| [5.1.0](https://github.com/ronnikc/agent-os-protocol/releases/tag/v5.1.0) | `397dc287` | [4/4](https://github.com/ronnikc/agent-os-protocol/actions/runs/50465270566) | Workbench profile scope, consent and recovery |
| [5.2.0](https://github.com/ronnikc/agent-os-protocol/releases/tag/v5.2.0) | `8989888e` | [4/4](https://github.com/ronnikc/agent-os-protocol/actions/runs/50484315661) | Forge grants, source filtering and model promotions |
| [5.3.0](https://github.com/ronnikc/agent-os-protocol/releases/tag/v5.3.0) | `9bfc7ce7` | [4/4](https://github.com/ronnikc/agent-os-protocol/actions/runs/50505655500) | Controller isolation, pause, takeover and authority |
| [5.4.0](https://github.com/ronnikc/agent-os-protocol/releases/tag/v5.4.0) | `76ee106e` | [4/4](https://github.com/ronnikc/agent-os-protocol/actions/runs/50577891060) | Panel permissions, local pairing and release ownership |
| [5.5.0](https://github.com/ronnikc/agent-os-protocol/releases/tag/v5.5.0) | `bcd8fe83` | [4/4](https://github.com/ronnikc/agent-os-protocol/actions/runs/50604775105) | Job Trial eligibility, replay and bounded delegations |
| [5.6.0](https://github.com/ronnikc/agent-os-protocol/releases/tag/v5.6.0) | `105ce85b` | [4/4](https://github.com/ronnikc/agent-os-protocol/actions/runs/50625086940) | Private service revisions, sharing and revocation |
| [5.7.0](https://github.com/ronnikc/agent-os-protocol/releases/tag/v5.7.0) | `825fa630` | [4/4](https://github.com/ronnikc/agent-os-protocol/actions/runs/50671987262) | Labor Market spend limits, escrow and provenance |
| [5.8.0](https://github.com/ronnikc/agent-os-protocol/releases/tag/v5.8.0) | `7a585dae` | [4/4](https://github.com/ronnikc/agent-os-protocol/actions/runs/50748724673) | Learning consent, model import and controller recovery |
| [5.9.0](https://github.com/ronnikc/agent-os-protocol/releases/tag/v5.9.0) | `06127c43` | [4/4](https://github.com/ronnikc/agent-os-protocol/actions/runs/50797695392) | Remote service authority, pinned quotes and one-effect recovery |

- **Distribution.** Releases 5.1.0 through 5.3.0 used separate desktop and SDK jobs. The [5.4.0 release workflow](https://github.com/ronnikc/agent-os-protocol/actions/runs/50577918040) added a single release owner, image jobs and a completeness check. Do not infer image parity for the earlier releases.
- **Signing.** The desktop manifest jobs from 5.4.0 through [5.9.0](https://github.com/ronnikc/agent-os-protocol/actions/runs/50797732528/job/156767401373) reported ad-hoc macOS signing, missing Tauri signatures and unsigned updater metadata. A signed 6.0.0 claim requires separate verification of the artifacts. The Panel requires a pinned public key. Without it, verified updates are unavailable. See [desktop signing](../../RELEASING.md#desktop-signing-keys).
- **Dependencies.** The [first review head](https://github.com/ronnikc/agent-os-protocol/actions/runs/50875298073) passed all four jobs. The optional Concordium Rust verifier still carries its existing [upstream exception](../../sdks/rust/agent-os-protocol-concordium/README.md) for RUSTSEC-2026-0620. The core bridge uses no ignore. Cargo reported three desktop warnings and four optional-verifier warnings. The Go checks reported zero affected calls, with required-module findings outside the reported call paths. Keep the optional verifier separate from claims about the core bridge.
- **Mobile.** Chromium at 375 × 550 exercised the Services and Marketplace dialogs on both networks with local doubles. A second run used the pinned Concordium connector, SDK and QR package with controlled relay and finality responses. Sign-in and transfer requests selected the intended Testnet account. No live wallet, chain transaction or independent operator was involved.
- **Retest.** Use the final PR head and merged tree for the dependency and platform jobs. Confirm the deployed module revision on both public pages, then have the phone operator check cancellation, sign-in, reload, network selection and disconnection. Do not authorize a payment as part of the sign-in check.
