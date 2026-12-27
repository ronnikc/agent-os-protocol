<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `48.0.3` — Exact-Tree Separate Review, Hunk Retest, Single-PR Publication & Delivery Record v1

**Phase:** 48 (`v7.1.0`)  
**Primary Modules:** `packages/relay/src/workbench-publisher.ts`, `packages/relay/src/workbench-github-pr-provider.ts`, `packages/protocol-core/src/delivery-workflow.ts`, `packages/protocol-core/src/audit-bundle.ts`, `packages/protocol-core/src/execution-attestation.ts`, `packages/protocol-core/src/delivery-record.ts` (new), `agent-os/scripts/panel-routes/desktop-project-routes.ts`, `apps/workbench-ui/src/views/ProjectsWorkspaceView.tsx`, `apps/workbench-ui/src/views/WorktreeReviewPane.tsx`

---

## 1. Purpose

Connect `48.0.2`'s verified isolated worktree repair directly into the existing Workbench exact-tree review and publication pipeline (`workbench-publisher.ts` + `workbench-github-pr-provider.ts`), guarantee that changing selected hunks invalidates prior test passes until retested, enforce single-PR recovery across crashes/restarts, and emit **Delivery Record v1**.

---

## 2. Functional Requirements

### 2.1 Separate Review & Changed-Hunk Retest Gate
- Hand off the `48.0.2` isolated worktree diff into `WorktreeReviewPane` linked directly to the originating `project_id`, `operation_id`, and `assignment_revision`.
- **Distinct Reviewer Enforcement:** Review approval requires a distinct reviewer identity (human operator or separate reviewer agent) and refuses self-review (`403 SELF_REVIEW_FORBIDDEN`).
- **Exact-Selection Binding (`reviewed_selection_digest`):**
  - When the reviewer accepts the full tested diff (`reviewed_selection_digest === tested_tree_sha256`), the existing `aos_verified` `VerificationVerdict` remains valid.
  - **If the operator selects fewer hunks or edits the selection**, AOS materializes that exact selected tree into a disposable verification checkout, marks the prior test pass **stale (`SELECTION_RETEST_REQUIRED`)**, and requires a fresh `task-verifiers.ts` pass on the exact selected tree before draft PR publication is allowed.
- **Wrong-Revision Refusal:** Attempting to review or publish against an outdated `assignment_revision`, drifted base branch, or unverified `worker_reported` test state fails closed (`409 REVISION_MISMATCH` / `409 VERIFICATION_REQUIRED`).

### 2.2 Authorized Single-PR Draft Publication & Interrupted-Publish Recovery
- Require an explicit human single-use Ed25519 `DecisionReceipt` bound to `(project_id, operation_id, assignment_revision, reviewed_selection_digest, target_repo, target_base_branch, action: 'publish_draft_pr')`.
- Persist a durable **publish idempotency intent** (`workbench_publish_op_id`, deterministic branch name, selection digest) *before* invoking `workbench-github-pr-provider.ts`.
- **Always publish as a Draft PR only** (`draft: true`); automated merge, release, or deployment remain strictly forbidden.
- **Crash / Restart Recovery:** If Desktop restarts after GitHub created the draft PR but before local state persisted the PR URL, startup reconciliation queries existing open PRs for the deterministic branch/idempotency marker, links the exact existing `pr_number` + `pr_url` back to the Project outbox, and never opens a duplicate second PR.

### 2.3 Delivery Record v1 (`packages/protocol-core/src/delivery-record.ts`)
- Emit a secret-scrubbed, hash-chained **Project Delivery Record (`schemaVersion: "1.0"`)** linking existing `audit-bundle.ts`, `execution-attestation.ts`, `decision-receipts.ts`, and `task-verifiers.ts` records:
  - Agreed task, input & acceptance-check revisions, owner, budget ceiling, and expiry
  - Attempt ID, worker and distinct reviewer identities (account, model ID, display name kept separate), runtime profile, and execution location
  - Base SHA, PR head SHA, `tested_tree_sha256`, `reviewed_selection_digest`, and linked `pr_url`
  - All checks with explicit provenance (`aos_verified` / `ci_observed` / `worker_reported` / `legacy_worker_reported`), timestamps, and evidence digests
  - Cost breakdown (`confirmed`, `reserved`, `estimated`, `unresolved`) separating subscription usage from metered API and wallet transfers
  - Open items (remaining review/merge authority, exclusions, stale checks)
- Ship one redacted sample Delivery Record fixture for `/proof-pack/` (never publishing private customer runs).

---

## 3. Acceptance & Regression Tests (`verify-phase48-review-and-publish.ts`)

| Case | Verification Requirement | Evidence Class |
|---|---|---|
| **Full Hunk Selection → Draft PR** | Separate reviewer approves exact tested selection with signed `DecisionReceipt`; mocked/disposable GitHub provider opens exactly one Draft PR linked back to Project outbox and writes Delivery Record v1. | `[CI-FIXTURE]` |
| **Changed-Hunk Retest Enforcement** | Deselecting one hunk changes `reviewed_selection_digest`; publication is refused (`409 SELECTION_RETEST_REQUIRED`) until AOS retests the trimmed tree and emits a fresh passing `VerificationVerdict`. | `[CI-FIXTURE]` |
| **Wrong Revision & Self-Review Refusal** | Stale `assignment_revision`, tampered `DecisionReceipt` digest, self-review, or `worker_reported`-only test status all fail closed with zero GitHub writes. | `[CI-FIXTURE]` |
| **Interrupted Publish → Single-PR Recovery** | Simulate crash immediately after provider creates PR `#1` before local state saves; restart store, reconcile, and retry—confirm exact same PR `#1` is recovered with `0` duplicate PRs. | `[CI-FIXTURE]` |
| **Delivery Record v1 Secret Hygiene & Integrity** | Verify secret redaction, hash-chain validation, provenance distinction, and rejection of modified record bytes. | `[CI-FIXTURE]` |
| **Workbench → Project Link UI** | Chromium verifies hunk selection, stale-pass warning, retest button, Draft PR link, and Delivery Record inspection on Desktop Workbench (`1440px`, `960px`). | `[CANDIDATE-BROWSER]` |
