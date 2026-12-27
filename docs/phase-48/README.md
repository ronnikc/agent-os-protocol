<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 48 (`v7.1.0`) — Detailed Specification: Finish One Real Job

**Document Type:** Documentation-Only Planning Specification (No product code edits, version bumps, tags, or deployments in this PR.)  
**Roadmap Reference:** [`docs/roadmap-v7.1-to-v8.0.md`](../roadmap-v7.1-to-v8.0.md)  
**Target Release:** `v7.1.0` (after independent review, consolidated remediation, and separate Owner authorization)  
**Sprint Specs:**
- [`sprint-48.0.0-baseline-and-hardware.md`](sprint-48.0.0-baseline-and-hardware.md) — Released Baseline, `O1`–`O8` AMD Laptop Execution & 5-Job KPI Measurement
- [`sprint-48.0.1-event-history-and-pr-replay.md`](sprint-48.0.1-event-history-and-pr-replay.md) — Shared Event History, Offline `#827` Replay & Rate-Limited Public PR Check
- [`sprint-48.0.2-isolated-worktree-execution.md`](sprint-48.0.2-isolated-worktree-execution.md) — Explicit Desktop Isolated Worktree Execution & Independent AOS Test Verification
- [`sprint-48.0.3-review-publication-and-delivery-record.md`](sprint-48.0.3-review-publication-and-delivery-record.md) — Exact-Tree Separate Review, Changed-Hunk Retest, Single-PR Draft Publication & Delivery Record v1
- [`sprint-48.0.4-unified-decision-surface-and-tray.md`](sprint-48.0.4-unified-decision-surface-and-tray.md) — Unified Home / Project / Tray / CLI Answer, Quota/Spend Source-and-Age Display & Upgrade Rehearsal
- [`sprint-48.0.5-review-remediation-and-release.md`](sprint-48.0.5-review-remediation-and-release.md) — Independent Review, Remediation PR, Parallel Signing Checks & Separately Authorized `v7.1.0` Release

**Machine-Readable Ledgers:** [`traceability-matrix.csv`](traceability-matrix.csv) · [`evidence-register.csv`](evidence-register.csv)

---

## 1. Objective & Release-Earning Exit Test

Phase 48 (`v7.1.0`) closes the single highest-impact gap in `v7.0.0`: turning a **Project assignment** from a text-only proposal into a **real, tested, independently reviewed, single-PR delivery**, while giving first-time and returning users one clear decision view within 60 seconds—even before connecting a model or wallet.

### Two Mandatory Anchor Tests (Must Pass Before `v7.1.0` Cut)
1. **Anchor Test A — `#827` Historical Event-History Replay (`48.0.1`):**
   - Replay the real `2026-12-27` PR `#827` timeline (`bb4105aa` pass at `01:05:35`, merge `e567cd8f` at `01:06:15`, late timeout on earlier `d07ea7e4` arriving 94s later at `01:07:09`, main pass at `01:27:28`, deployment success at `01:30:10`) forward, out-of-order, and with success/failure **reversed** (proving a late green from an earlier commit can *never* mask a current failure on the reviewed/merged revision).
2. **Anchor Test B — Real Disposable-Repo Project Repair Through Workbench (`48.0.2` + `48.0.3`):**
   - Start from a real failing test in a disposable Git repository; run an explicitly selected file-editing Desktop profile inside an isolated worktree (leaving unrelated local changes untouched); verify the repair with an independent AOS `task-verifiers.ts` command run; send the exact tested tree to a separate reviewer; trim one hunk and prove the prior pass expires until retested; approve one draft PR; restart Desktop mid/post-publication and confirm idempotent recovery to the **exact same single PR** with zero duplicate publication.

---

## 2. Strict Scope Rule

> **If Sprint `48.0.2` (isolated worktree execution + independent test verification) or Sprint `48.0.3` (exact-tree review, hunk retest, single-PR draft publication & Delivery Record v1) slips, defer extra tray telemetry, additional installer channels, and peripheral UX polish first.** Keep the end-to-end path to the first finished, independently checked job completely intact.

Urgent data-loss, trust, or startup defects discovered during `48.0.0` physical laptop installation go directly to a focused **`v7.0.x` patch** rather than blocking or conflating with Phase 48 features.

---

## 3. End-to-End Architecture

```mermaid
flowchart LR
  subgraph Entry["First-Minute Entry (Zero Setup Required)"]
    Replay["Offline PR #827 Replay (connect-src none)"]
    CheckPR["Check Public PR (ETag / Auth Guarded)"]
    NewJob["Start a Job (Outcome + Acceptance Check)"]
  end

  subgraph History["Shared Reconciled Event History (48.0.1)"]
    Ledger["Revision-Pinned Check & Observation Store"]
  end

  subgraph Exec["Isolated Desktop Worktree Execution (48.0.2)"]
    Worker["Explicit File-Editing Runtime (ACP/CLI or Tool Harness)"]
    Sandbox["OS Sandbox + Scope/Time/Network/Cost Caps"]
    Verifier["Independent AOS Verifier (task-verifiers.ts)"]
  end

  subgraph Review["Exact-Tree Review & Publication (48.0.3)"]
    Reviewer["Separate Reviewer & Hunk Selection"]
    Pub["Workbench Publisher + GitHub Draft PR (Single-PR Fence)"]
    DelRec["Delivery Record v1 (audit-bundle + execution-attestation)"]
  end

  subgraph Surface["Unified Decision Surface (48.0.4)"]
    UI["Home + Project + Tray + CLI (One Answer + Source/Age)"]
  end

  Replay --> Ledger
  CheckPR --> Ledger
  NewJob --> Worker
  Worker --> Sandbox
  Sandbox --> Verifier
  Verifier -->|"aos_verified digest"| Reviewer
  Reviewer -->|"hunk changed -> retest"| Verifier
  Reviewer -->|"DecisionReceipt"| Pub
  Pub --> DelRec
  Ledger --> UI
  DelRec --> UI
```

---

## 4. Additive Data Contracts & Legacy Migration

All Phase 48 schema additions are strictly backward-compatible with `v7.0.0` Desktop JSON/CAS stores and Hosted SQLite v3:

1. **Execution Mode Separation (`ProjectOutboxRecord`):**
   - Adds explicit `execution_mode: 'draft_proposal' | 'isolated_worktree'` (default `'draft_proposal'` for legacy/text-only assignments).
   - Desktop text-only runtimes (`executeDesktop()`) stay strictly `'draft_proposal'` and never claim files were edited or tests ran.
   - Hosted Projects expose `eligible_executors` and `capability_reason` so operators see clearly why a `code_repo` unit requires a capable Desktop worktree executor (or future Phase 51 paired node).
2. **Test Verification Provenance (`VerificationProvenance`):**
   - Replaces ambiguous boolean-only trust on `verified_tests_passed` with explicit provenance:
     - `'aos_verified'` — executed directly by AOS (`task-verifiers.ts`) against `tested_tree_sha256` with command, exit code, stdout/stderr digest, and timestamp.
     - `'ci_observed'` — reconciled from GitHub Checks/Actions for exact `head_sha` and required job set.
     - `'worker_reported'` — self-reported by an agent/caller; displayed visually as **Unverified worker report** and **refused** for unattended progression or draft PR readiness.
     - `'legacy_worker_reported'` — automatically tagged on pre-`v7.1.0` records during lossless migration (never silently promoted to `'aos_verified'`).
3. **Linked Publication & Hunk-Selection Binding:**
   - Adds `reviewed_selection_digest`, `tested_tree_sha256`, `workbench_publish_op_id`, `pr_number`, `pr_url`, and `delivery_record_id` to `ProjectOutboxRecord`.
   - Any difference between `reviewed_selection_digest` and `tested_tree_sha256` immediately invalidates the prior `aos_verified` verdict (`409 SELECTION_RETEST_REQUIRED`).
4. **Reconciled Event & Observation Store (`48.0.1`):**
   - Stores revision-pinned check observations (`commit_sha`, `role: 'reviewed' | 'earlier' | 'merged'`, `check_name`, `status`, `observed_at`, `source_kind`, `source_url`) persisted across restarts so late arrivals never overwrite newer revision status.
5. **Delivery Record v1 (`48.0.3`):**
   - Additive schema (`schema_version: '1.0'`) wrapping `audit-bundle.ts` + `execution-attestation.ts` + `decision-receipts.ts` + `task-verifiers.ts` outputs with explicit `provenance`, `cost_breakdown` (`confirmed`, `reserved`, `estimated`, `unresolved`), and `open_items`.
6. **Early Governance & Invariant Specifications (`P15` & `P16` Seeds):**
   - Documents exact atomic reservation/settlement state transitions and the three formal invariant contracts (Spend Ledger, 3-Tier Policy Intersection, Single-Use `DecisionReceipt` Replay) in `spec/formal/` readiness notes so Phases 50–53 build on one fixed contract.

---

## 5. Manual vs. Automated Action Matrix (Phase 48)

| Action | Mode | Gate / Authority |
|---|---|---|
| Open bundled offline `#827` replay | Automatic (offline) | Zero network (`connect-src 'none'`), zero credentials, zero cost |
| Inspect public GitHub PR (`Check a PR`) | Explicit user URL / click | Read-only; ETag-cached; Desktop prefers local `gh` auth; Hosted restricted to authenticated/rate-limited allowlist |
| Provision isolated Git worktree & run read-only preflight | Automatic on explicit start | Bounded workspace path; zero mutation of user's primary working tree |
| Run file-editing worker in isolated worktree | Explicit operator action | Selected capable profile + OS sandbox + file/time/network/cost ceilings |
| Run AOS independent verifier command (`task-verifiers.ts`) | Automatic after edit / hunk change | Bounded timeout; stripped secret env; pinned to exact worktree tree digest |
| Independent review verdict | Separate actor / reviewer identity | Self-review refused (`403 SELF_REVIEW_FORBIDDEN`); bound to exact `reviewed_selection_digest` |
| Open / update GitHub **Draft PR** | Explicit human approval | Single-use Ed25519 `DecisionReceipt` bound to exact selection & verified digest; single-PR idempotency fence |
| Merge PR, deploy, cut release, transfer funds | **Never automated in Phase 48** | Explicitly out of scope for unattended progression; human-only |

---

## 6. Exit Criteria for Phase 48 (`v7.1.0`)

- All 6 sprints (`48.0.0`–`48.0.5`) complete with every acceptance test wired permanently into `npm run verify-phase48` and `verify-all`.
- Zero regressions across Phase 42 (`116` IDs), Phase 43–47 (`T01`–`T20`), strict CSP, WCAG AA keyboard/narrow-width (`320px`, `390px`, `1440px`), and `v7.0.0 → v7.1.0` upgrade/restore rehearsal.
- Independent review by Astra completed, consolidated remediation PR merged on green CI, `docs/phase-48/evidence-register.csv` honestly populated across all 6 evidence classes, and separate explicit Owner authorization obtained prior to version bump, tag `v7.1.0`, or publication.
