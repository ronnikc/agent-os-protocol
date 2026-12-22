<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 38.0.11 | Cross-Platform, Mobile, Accessibility & Interrupted-Payment Testing

**Phase:** 38 · **Target Release:** `v6.1.0` (repo version frozen at `6.0.0`) · **Status:** Planned

## Objectives

Execute and automate the complete cross-platform, responsive mobile (`390×844`, `375×667`), desktop (`1280×900`, `930px`, `762px`), WCAG 2.1 AA accessibility, and full 9-case interrupted-payment fault-injection test suite across Web Wallet, Launch, Marketplace, Services, Shared Orders, Desktop Wallet, and Fizzl Pay adapter.

## Dependencies

- Sprints [38.0.0](sprint-38.0.0.md) through [38.0.10](sprint-38.0.10.md) merged on `main`.

## Existing Implementation Assessment

- Individual sprint suites cover isolated modules; there is no unified cross-surface regression harness asserting responsive breakpoints, accessible authentication, keyboard navigation, and every payment-interruption boundary together.
- Earlier `v6.0.0` verification noted that human AT (NVDA/VoiceOver/Narrator) and physical mobile device checks remain distinct from automated checks; Phase 38 preserves that honest distinction.

## Affected Components

- `agent-os/scripts/verify-phase38-matrix-and-a11y.ts` (new integrated verification suite wired into `npm run verify-all`)
- `docs/phase-38/acceptance-and-testing.md` (record actual automated results vs physical/owner-pending items)
- `docs/phase-38/release-evidence-ledger.md`

## Technical Requirements

1. **Interrupted-payment fault matrix:** Run all 9 deterministic fault cases from [acceptance-and-testing.md](acceptance-and-testing.md) asserting `0` duplicate broadcasts, `0` silent resets, and preserved original state/references.
2. **Responsive layout assertions:** Verify zero horizontal overflow, clean nav reflow (`order: 5`, `49px` row at `<=762px`), sidebar collapse (`930px` → `762px`), compact 2-column tiles, and `>=44px` touch targets at `1280×900`, `930×800`, `762×800`, `390×844`, and `375×667`.
3. **Accessibility assertions (WCAG 2.1 AA):** Verify landmark regions, skip links, heading hierarchy, focus-ring tokens, `aria-describedby` / `role="alert"` inline errors, `aria-live="polite"` status regions, accessible authentication (`autocomplete="current-password"`, paste/reveal allowed, no confirm input on unlock), and button `disabled`/`aria-busy` loading states.
4. **Pagination & error audit:** Verify all paginated list consumers unwrap totals safely (`R-23`) and all mutation surfaces parse safe `error.message` codes without losing user drafts.
5. **Cross-platform CI check:** Verify automated suites execute cleanly on both Ubuntu and Windows GitHub Actions runners (respecting Windows symlink/path semantics without false skips).

### C.1 API Contract Trace

N/A — verification and test-harness sprint; introduces no new production API endpoints. Validates existing list consumers follow `R-23` pagination unwrap contracts.

## UX Requirements

- Confirm every screen matches the Experience Lab prototype visually and interactively at desktop (`1280×900`) and mobile (`390×844`).
- Capture any remaining visual defects as focused fixes before Sprint `38.0.12`.

### C.2 Form Completeness Gate

- Programmatically verify every interactive form across Web Wallet, Launch, Marketplace Creator, Services Checkout, and Desktop Approval disables submit buttons while busy, retains input on error, and renders accessible inline error text.

### Accessibility (WCAG 2.1 AA)

- Automated ARIA/DOM/contrast/focus/accessible-auth verification. Explicitly record human screen-reader (NVDA/VoiceOver/Narrator) and 200% zoom testing honestly as `pending_owner` / `physically_tested` if not performed on hardware.

## Security Controls

- Zero mock shortcuts that bypass production origin checks, CSP headers, `__authenticatedMeta`, or buyer-only `404` checks.
- Confirm zero secret strings appear in logs, screenshots, DOM attributes, or error responses.

## Regression Coverage

- Full 9-case interrupted-payment matrix + cross-surface responsive & accessibility harness + existing `npm run verify-all` + Tauri `cargo test`.

## Acceptance Criteria

1. All 9 interrupted-payment scenarios pass with `0` duplicate broadcasts and `0` destructive resets.
2. Zero horizontal overflow and `>=44px` touch targets verified across all 5 breakpoints.
3. All automated WCAG 2.1 AA, keyboard, and accessible-auth checks pass on Ubuntu and Windows CI.
4. Evidence ledger accurately distinguishes `automated` / `simulated` checks from `physically_tested` / `pending_owner` items.

## Definition of Done

- Apache-2.0 headers preserved, `verify-phase38-matrix-and-a11y` wired into `npm run verify-all`, screenshots captured, ledger updated, CI green.

## Agent Assignment

| Role | Accountable Work |
|---|---|
| QA / Test Automation Engineer | 9-case interrupted-payment matrix, cross-platform CI |
| Accessibility Specialist | WCAG 2.1 AA automated audit, keyboard/focus/auth checks, AT gap logging |
| Security Engineer | Negative-control integrity review, secret-in-screenshot/log check |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Claiming human AT or physical mobile wallet sign-off without hardware | Honest boundary | Track separately as `pending_owner` |
| Executing `W01–W15` on owner hardware | Owner-dependent | Preserved verbatim in ledger |
| Final `v6.1.0` version bump or release | Frozen | Held past Sprint `38.0.12` and Codex review |
