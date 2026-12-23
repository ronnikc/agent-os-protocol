<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 42.0.0 | Reconcile the shipped product (`v6.5.0`)

[Phase overview](README.md) · [Execution Order](execution.md) · [Capability Register](capability-register.md) · [Next: Sprint 42.0.1](sprint-42.0.1.md)

## 1. Sprint Metadata & Agent Assignment

- **Release Target:** `v6.5.0` (Phase 42 — Functional Parity & Final Review)
- **Suggested Owner:** UX lead and release QA
- **Entry Gate:** Record the current main revision and reconcile the roadmap. Use the frozen baseline and a separate candidate ledger. Preserve all earlier gates.
- **Dependencies:** Verified `6.1.0`–`6.4.0` releases & tags, `origin/main` baseline (`c11376f1`), `docs/ux-standard.md`, root `DESIGN.md`, locked `docs/phase-38/`–`docs/phase-41/`.
- **Preserved Standards:** Three permanent UX principles ([`docs/ux-standard.md`](../ux-standard.md)), revised root [`DESIGN.md`](../../DESIGN.md) (visual/interaction rules only), Apache-2.0, Browse-Only `$0` defaults, locked `6.1.0`–`6.4.0` plans unchanged, draft PR `#647` untouched.

| Role | Responsibility |
|---|---|
| **UX Lead & Release QA** | Reconcile all 104 capability rows, 453 website rows, and newly discovered roots against actual `6.1.0`–`6.4.0` release builds |
| **Platform & Inventory Engineer** | Re-run `Inventory.py` + expanded roots (`apps/desktop/src/`, `apps/website/wallet-callback.html`, `apps/auditor-portal/`, `apps/age-of-jarls-agent/`, `packages/lobby-server/src/`, `bin/agent-os.mjs`) and runtime enumeration |
| **Accessibility Specialist** | Audit baseline keyboard discovery, command-menu reachability, and focus paths across all reconciled entry routes |

## 2. Repository Verification Gates (Gate -2 Contract)

- **C.1 API Contract Trace:** N/A — reconciliation audit adds no new API endpoints; verifies every existing web, wallet, hosted Lobby/Panel, desktop IPC, and CLI route maps cleanly to a candidate destination or explicit retirement decision.
- **C.2 Form Completeness Gate:** N/A — reconciliation audit modifies no forms; catalogs all static HTML controls (`453`) plus dynamic JSX/template forms (`1,819`+ hints) for required-field, entity-reference, and button-state checks in Sprints `42.0.1`–`42.0.8`.
- **Pagination unwrap (R-23):** N/A — reconciliation audit modifies no paginated endpoints; flags paginated lists across Marketplace, Lobby, Panel, and Labor Market for `.data ?? []` / pagination unwrap verification (`R-23`) in downstream sprints.
- **Error parsing pattern:** Verify every reconciled surface preserves secret-free `error.message` recovery guidance and bounded waits without blind retries.
- **Button loading/disabled state:** Catalog all consequential submit/action buttons for `disabled={saving}` / `disabled={loading}` double-submit protection in Sprints `42.0.1`–`42.0.8`.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Accessibility Specialist confirms every reconciled destination is reachable by keyboard alone, documents command-palette shortcuts, and records responsive viewport targets (`320`, `390`, `768`, `1366`, `1440` CSS px + native desktop minimums).

## 3. Scope, Setup, Recovery & Acceptance Checks

## Setup

Read the accepted Phase 38–41 documents, UX standard, cutover registers and actual tag and deployment history. Capture candidate tree, package digests and user-facing routes. A planning review may begin with the supplied snapshot. Implementation needs verified releases through 6.4.0.

## Work and observable outcome

Collect clean and returning profiles and previous supported artifacts. Run the source inventory at the reference and candidate revisions, look for moved roots, and use runtime enumeration to fill gaps. Inventory visible actions by user goal, menu, keyboard route, permission, feature flag, state, side effect, success, cancellation, error and recovery. Match published documentation and product capabilities both ways.

## Failure and recovery

Check that a deliberately unmapped dynamic command in a disposable fixture fails the comparison. Distinguish renamed behavior, unsupported planned behavior and a real loss. A duplicate location, hidden button or working backend alone cannot establish reachability.

## Completion evidence

Commit an additive register with stable IDs and named owners. Reconcile every removal to an explicit decision. Attach exact release references and a list of unresolved items. Correct false classifications before scheduling fixes. Keep all earlier plans untouched.

## Baseline inputs

- Read all 104 cases and reconcile the candidate inventory against the 89 product source files, 56 planning files and separate website checklist. Inspect new sources as well.
- Retain links to previous references and the final release trees. Link each workflow to the supported route, a named owner and a failing or passing test. Add a row for any newly discovered operation.
- Record why a previous prototype omitted or simplified a path when known. Do not equate a missing example with an implementation failure.

## If a check fails

Mark the exact ID and build as failed or blocked. Preserve safe state, isolate the affected operation, keep the original records and use the last supported recovery path. Fix the smallest confirmed loss, rerun the affected test and connected journeys, and attach independent results. Keep prior plans unchanged. No live action or release approval is granted by this draft.

## 4. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Modifying locked `6.1.0`–`6.4.0` phase plans (`docs/phase-38/`–`docs/phase-41/`) | Scope boundary | Permanently forbidden; preserve locked plans unchanged |
| Fixing product defects or bumping package versions during inventory | Scope boundary | Deferred to authorized fix paths and Sprint `42.0.9` |
| Committing offline HTML Experience Labs as product code | Scope boundary | Permanently excluded from production bundles |
