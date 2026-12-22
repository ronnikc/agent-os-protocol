<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 39 | Execution Order & Release Gates (`v6.2.0`)

[Phase overview](README.md) · [Architecture](architecture.md) · [Baseline & Backlog](baseline-and-backlog.md) · [Release Evidence Ledger](release-evidence-ledger.md)

## 1. Release Sequencing & Dependency Rules

- **Strict separation from `v6.1.0`:** Phase 38 (`v6.1.0` Agent Wallet, Commerce UX & Fizzl Interoperability) completes and passes its own release gates independently. Phase 39 (`v6.2.0`) implementation begins after this planning PR is reviewed and `v6.1.0` shared tokens/shell contracts are stable.
- **Prerequisite already merged:** PR `#754` (`b0ab0f97`) resolved the urgent hosted `/panel` entry failure on `main`. Public post-deploy verification runs immediately after authorized production deployment.
- **One PR per logical slice:** Each sprint (`39.0.0`–`39.0.6`) may split into focused PRs. Every user-facing PR must complete the [Permanent UX Standard](../ux-standard.md) evidence template (`.github/PULL_REQUEST_TEMPLATE.md`).

## 2. Sprint Sequence & Checkpoints

```text
PR #754 (Merged: /panel canonicalization & startup recovery)
  └─> 39.0.0 Establish the Baseline (Inventory, timings, annotated screenshots, approved design review)
        └─> 39.0.1 Make Startup Trustworthy (Decoupled states, polling cancellation, <=10s recovery, zero-for-unknown fix)
              ├─> 39.0.2 Redesign the Public Lobby for Observation (2x2 room layout, telemetry separation, clean timeline)
              └─> 39.0.3 Redesign the Panel by Role (Guest 4-tab / Member 5-tab / Owner 8-tab + server-side RBAC)
                    └─> 39.0.4 Simplify Navigation & Day-to-Day Work (Deep links, hosted/local clarity, legacy fallback)
                          └─> 39.0.5 Meeting-Ready Demonstration (60s guest journey, 5-chapter Presenter Mode, explicit replay)
                                └─> 39.0.6 Verify & Monitor (Clean/returning E2E, a11y, post-deploy browser check)
```

### Mandatory Checkpoints

| Checkpoint | After Sprint | Gate Condition | Reviewer |
|---|---|---|---|
| **Checkpoint 39-A (Baseline & Clickable Review)** | `39.0.0` | Complete public/role inventory, measured timings, severity-ranked backlog, and clickable design sign-off against `Agent_OS_6.2.0_Hosted_Experience_Lab.html`. | Product Owner + UX Reviewer |
| **Checkpoint 39-B (Trustworthy Startup & Role Separation)** | `39.0.3` | Zero `0`-for-unknown flashes, `<= 10s` stall recovery, zero guest red wallet warnings, and automated server-side RBAC denial matrix passing across all 6 roles. | Security Reviewer + QA |
| **Checkpoint 39-C (Meeting Readiness & Independent UX Audit)** | `39.0.6` | `< 60s` first-time guest meeting walkthrough, Presenter Mode redaction verified, post-deploy browser probe passing on `/panel`, `/panel/`, and Lobby, and independent UX review against the prototype completed. | Independent Reviewer (Codex) + Owner |

## 3. Release Hold & Governance

1. Consolidate independent review findings into a focused fix sprint and retest every failed journey on the exact candidate head.
2. Verify all 7 GitHub CI jobs green on the exact candidate commit.
3. **STOP before `v6.2.0` version bump, tagging, production deploy, or public announcement.** Explicit owner authorization is required before publication.
4. Retain Apache-2.0 licensing, Browse-Only `$0` defaults, `/panel/?legacy=1` escape route (until Phase 40/41 retirement gate), and untouched draft PR `#647`.
