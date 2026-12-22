<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 41.0.9 | Independent Review, Fixes and Delivery Handoff (`v6.4.0`)

[Phase overview](README.md) · [Prev: Sprint 41.0.8](sprint-41.0.8.md) · [Rollout & Rollback](rollout-and-rollback.md) · [Release Evidence Ledger](release-evidence-ledger.md)

## 1. User Outcome & Owner

Consolidate all independent UX, reliability, privacy, security, accessibility, and data-integrity review findings into a focused fix sprint, retest every defect on the exact candidate revision, verify exact-head CI, candidate artifact integrity, and read-only post-deployment browser journeys, confirm the reversible modern-only rollout plan, and **stop cleanly for separate owner authorization** before `v6.4.0` versioning, publication, or public announcement.

- **Responsible Owner:** Release & Security Lead
- **Dependencies:** Checkpoint C (`41.0.8`), [Rollout & Rollback](rollout-and-rollback.md), [Testing Matrix](testing-matrix.md) (`W64-01`–`W64-20`).
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Independent Reviewer (Codex / External)** | Final UX, reliability, privacy, security, `DESIGN.md` parity, and `6.x` retirement audit |
| **Release & Security Lead** | Consolidated fix sprint, exact-head CI verification, artifact checksums, rollout/rollback rehearsal |
| **Accessibility Specialist** | Retest any a11y fixes across `320`–`1440px`, keyboard, zoom, and screen-reader announcements |
| **Owner** | Separate explicit authorization for `v6.4.0` versioning, deployment, publication, and announcement |

## 2. Affected Files, States, Negative Cases & Technical Requirements

- **Affected files:** Fix-sprint targets identified by independent review + `docs/phase-41/release-evidence-ledger.md` + `docs/phase-41/website-coverage-ledger.csv` (final pre-cutover refresh) + root `DESIGN.md` (updated in the same PR only if a reusable visual/interaction rule changed).
- **C.1 API Contract Trace:** Re-verify every public canonical route, machine-readable file, `/panel` & `/panel/` cold-cache entry, and zero-legacy route (`W64-03`, `W64-14`, `W64-20`) on exact candidate head.
- **C.2 Form Completeness Gate:** Re-verify every user-facing form modified in the fix sprint passes inline validation, draft preservation, safe cancellation, and `disabled={saving}`.
- **Pagination unwrap (R-23):** Re-verify catalog, news, and Lobby pagination suites pass cleanly after all fix-sprint patches.
- **Error parsing pattern:** Re-verify degraded/outage/404/interrupted-order views render secret-free `error.message` recovery guidance with zero blind retries.
- **Button loading state pattern:** Re-verify `disabled={loading}` guards across all primary CTAs and recovery triggers.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Accessibility Specialist retests every modified UI element and confirms zero regressions in `W64-12`.

## 3. Tests, Evidence, Rollback & Exclusions

- **Tests & Evidence:** Full `W64-01`–`W64-20` ledger updated with honest status labels (`planned`, `simulated`, `ci_verified`, `deployed_verified`, `installed_verified`, `deferred`, `blocked`), exact candidate head SHA, all 7 CI checks green, artifact integrity hashes, and post-deployment read-only browser probe readiness.
- **Rollback:** Reversible rollback strictly to known-good modern `v6.3.x` build; never reactivate classic UI or silently revert user data.

| Item | Classification | Action |
|---|---|---|
| Versioning, tagging, publishing, or announcing `v6.4.0` | Scope boundary | Explicitly held pending separate owner authorization |
| Reactivating classic UI on rollback | Scope boundary | Permanently forbidden |
| Modifying draft PR `#647` | Scope boundary | Untouched / preserved independently |

## 4. Exit Criteria

1. Independent review completed, all findings consolidated and fixed in a focused fix sprint, and every issue retested with evidence.
2. Exact-head CI passes all jobs green; `website-coverage-ledger.csv` refreshed and verified with zero unresolved discrepancies (`W64-20`).
3. Complete `6.x` legacy retirement verified across website, hosted Panel, and packaged desktop (`W64-14`).
4. Rollout & modern-only rollback plan verified; stops cleanly for separate owner authorization before `v6.4.0` release publication.
