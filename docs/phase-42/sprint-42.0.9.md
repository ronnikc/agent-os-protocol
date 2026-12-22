<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 42.0.9 | Independent review and fix sprint (`v6.5.0`)

[Phase overview](README.md) · [Prev: Sprint 42.0.8](sprint-42.0.8.md) · [Rollback Plan](rollback.md) · [Release Evidence Ledger](release-evidence-ledger.md)

## 1. Sprint Metadata & Agent Assignment

- **Release Target:** `v6.5.0` (Phase 42 — Functional Parity & Final Review)
- **Suggested Owner:** Independent reviewer, owning engineers and Neon
- **Entry Gate:** Review the prior checkpoint and evidence from sprint 42.0.8. Use the frozen baseline and a separate candidate ledger. Preserve all earlier gates.
- **Dependencies:** Checkpoint 4 (`42.0.8`) complete, frozen candidate build, regenerated source inventory, full `evidence-template.csv` (`116` IDs), [Rollback Plan](rollback.md).
- **Preserved Standards:** Three permanent UX principles ([`docs/ux-standard.md`](../ux-standard.md)), revised root [`DESIGN.md`](../../DESIGN.md) (visual/interaction rules only), Apache-2.0, Browse-Only `$0` defaults, locked `6.1.0`–`6.4.0` plans unchanged, draft PR `#647` untouched.

| Role | Responsibility |
|---|---|
| **Independent Reviewer** | Conduct independent review of all 104 capability checks, `X01`–`X12`, changed code, defensive test suites, installed packages, permissions/recovery boundaries, and zero-legacy proof |
| **Owning Engineers** | Execute dedicated fix sprint for every confirmed functional loss or blocker in the supported modern interface, adding deterministic regression tests and retesting all impacted IDs/journeys |
| **Accessibility Specialist** | Retest every fix-sprint UI change across keyboard/focus, `320`–`1440px` + native minimums, `200%` zoom, reduced motion, and screen-reader announcements |
| **Neon & Owner** | Neon verifies exact final head SHA, CI, rollback rehearsal, and release recommendation; **Owner** holds separate explicit authorization for versioning, publishing, deployment, and announcements |

## 2. Repository Verification Gates (Gate -2 Contract)

- **C.1 API Contract Trace:** Re-verify every modified route, IPC handler, capability endpoint, and zero-legacy redirect on the exact final candidate head SHA after all fix-sprint patches land.
- **C.2 Form Completeness Gate:** Re-verify every form modified during the dedicated fix sprint passes entity-reference validation, required-field validation, draft preservation, safe cancellation, and `disabled={saving}`.
- **Pagination unwrap (R-23):** Re-verify all paginated views touched by fix-sprint patches cleanly unwrap paginated responses (`.data ?? []`, `R-23`) with zero regressions.
- **Error parsing pattern:** Re-verify degraded, interrupted, denied, and rollback states surface secret-free `error.message` recovery guidance and never infer completion from toasts or missing results.
- **Button loading/disabled state:** Re-verify `disabled={loading}` / `disabled={saving}` protections across all buttons modified during the fix sprint.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Accessibility Specialist retests every fix-sprint UI modification against WCAG 2.1 AA and root `DESIGN.md`, confirming zero keyboard, contrast, focus, or responsive regressions.

## 3. Scope, Setup, Recovery & Acceptance Checks

## Setup

Freeze the candidate, regenerate inventory and compare to the previous review. Read all evidence including blocking and conditional results. Independent review must include the user-facing workflows, the changed code, existing defensive test suites, installed packages and the permissions and recovery boundaries.

## Work and observable outcome

Reproduce every unresolved finding. Fix confirmed losses in focused changes on the supported interface and add a regression test. Recheck all impacted IDs and any new routes. Record reviewer, exact head SHA, CI conclusions and follow-up evidence. If a required real-world check is unavailable, keep it visibly blocked.

## Failure and recovery

Reject a coverage report that drops a row, uses a different build, reuses a simulated result as live, loses required evidence or restores an obsolete interface. Exercise rollback with closed admission, retained approvals, fresh permission checks and pending-order reconciliation.

## Completion evidence

Deliver a go or hold recommendation with remaining decisions. If merge is authorized, confirm the final head, merged tree and post-merge checks. Neon prepares and publishes only on owner authorization. Verify each published channel and deployed revision afterward. Stop separately before any public announcement.

## Return to the owner

- Candidate, source tree, merge comparison, CI run URLs and per-platform artifacts.
- Reviewed, corrected, retired, blocked and conditional journeys, with links to each disposition and any evidence outstanding.
- Before and after results for every corrective change. Explicit release recommendation, rollback plan and scope of claims. List post-release checks separately.

## If a check fails

Mark the exact ID and build as failed or blocked. Preserve safe state, isolate the affected operation, keep the original records and use the last supported recovery path. Fix the smallest confirmed loss, rerun the affected test and connected journeys, and attach independent results. Keep prior plans unchanged. No live action or release approval is granted by this draft.

## 4. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Versioning (`6.5.0`), tagging, publishing, deploying, or announcing without owner authorization | Scope boundary | Hard stop — requires separate explicit owner sign-off |
| Reintroducing a legacy interface or compatibility switch during fix sprint or rollback | Scope boundary | Permanently forbidden |
| Modifying draft PR `#647` or locked `6.1.0`–`6.4.0` phase plans | Scope boundary | Preserved untouched |
