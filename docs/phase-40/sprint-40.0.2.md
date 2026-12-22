<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 40.0.2 | Home and Navigation — Checkpoint A (`v6.3.0`)

[Phase overview](README.md) · [Prev: Sprint 40.0.1](sprint-40.0.1.md) · [Next: Sprint 40.0.3](sprint-40.0.3.md)

## 1. Goal & User Story

Build the unified desktop Home and 11-workspace navigation shell (`Home`, `My Agents`, `Teams`, `Work`, `Learning Studio`, `My Services`, `Marketplace`, `Wallet`, `Approvals`, `Advanced`, `Settings`) so fresh profiles immediately reach a useful offline sample task with zero setup while returning professionals resume yesterday's work or jump directly to expert tools via `Ctrl/Cmd+K` or a preferred starting page.

**User Story:** As a first-time desktop owner, I want the first screen to explain what I can do and let me try a private example without accounts or downloads; as a returning developer, I want immediate access to my recent task, pending approvals, command palette, and preferred expert starting workspace.

## 2. Owner, Dependencies & Agent Assignment

- **Responsible Owner:** Desktop Frontend Lead
- **Dependencies:** Sprint `40.0.1`, Phase 38 shared tokens (`apps/website/shared/phase38-design-system.css`), `Agent_OS_6.3.0_Desktop_Experience_Lab.html`.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Desktop Frontend Lead** | Unified 11-workspace shell, First Launch Wizard entry, returning Home cards, `Ctrl/Cmd+K` command palette, theme & expert start persistence |
| **Accessibility Specialist** | `960×640` / `1366×768` / `1920×1080` + `125/150/200%` scaling, Light/Dark/High-Contrast/Reduced-Motion, keyboard & focus audit |
| **QA Engineer** | Checkpoint A offline zero-credential discoverability verification (`D01`, `D12`) |

## 3. Affected Paths, States & Technical Requirements

- **Affected paths:** `apps/workbench-ui/src/App.tsx`, `apps/workbench-ui/src/styles.css`, `apps/workbench-ui/src/components/CommandPalette.tsx`, `apps/workbench-ui/src/views/HomeView.tsx`, `apps/workbench-ui/src/views/FirstLaunchWizard.tsx`, `apps/workbench-ui/src/views/SettingsView.tsx`.
- **States & copy:** Fresh profile (`Sample data`, `Browse only · $0`, `"Meet your first agent"`, `Get started` / `Try sample`, 5-step progress strip, `"This device"` card); Returning profile (resumable task, pending approvals badge, last delivered artifact, preferred starting page restore); Offline mode cleanly supported.
- **C.1 API Contract Trace:** `GET /api/workbench/snapshot` (resumable threads, active tasks, pending approval count, workspace capabilities) and `PUT /api/workbench/preferences` (`theme: 'system'|'light'|'dark'`, `preferredStartWorkspace`, `reducedMotion`, `largeType`).
- **C.2 Form Completeness Gate:** First Launch Wizard and Settings preference controls validate inputs inline, use `<select>` for enum choices, preserve drafts across Back/Next, and disable submit while saving (`disabled={saving}`).
- **Pagination unwrap (R-23):** Unwrap recent tasks, threads, and approvals arrays defensively (`res?.items ?? res?.data ?? []`).
- **Error parsing pattern:** Surface snapshot or preference errors via `err?.response?.data?.error || error.message || 'Operation failed'` with safe offline fallback copy.
- **Button loading state pattern:** `Get started`, `Try sample`, `Save preferences`, and `Pause all work` enforce `disabled={loading}` while active.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Full keyboard navigation across sidebar, command palette (`Ctrl/Cmd+K`), and wizard steps; Light, Dark, High-Contrast, Large-Type, and `prefers-reduced-motion` themes verified; zero clipping or obscured emergency controls at `960×640` and `200%` zoom (`D12`).

## 4. Tests, Evidence & Rollback

- **Tests & Evidence:** Checkpoint A review (`D01` zero-model/wallet/account/network discoverability, `D12` responsive/theme/a11y audit, verified against `Agent_OS_6.3.0_Desktop_Experience_Lab.html`).
- **Rollback:** Unified shell remains independently testable alongside the transition switch until Sprint `40.0.9` cutover.

## 5. Exclusions (Out of Scope)

| Item | Classification | Action |
|---|---|---|
| Live GPU/runtime probing & model downloads | Scope boundary | Implemented in Sprint `40.0.3` |
| Removing classic desktop bundle | Scope boundary | Executed in Sprint `40.0.9` Deletion PR |
| Lab-only OS switcher pill (`6.3.0 LAB`) | Scope boundary | Excluded from production builds |

## 6. Exit Criteria (Checkpoint A Gate)

1. Fresh profile with no model, wallet, account, or network answers all three first-screen questions and completes a labeled offline sample result in `<= 90s` (`D01`).
2. Returning user sees resumable task, pending approvals, last result, and can restore a preferred expert starting page.
3. All 11 workspaces, `Advanced` grouping, `Ctrl/Cmd+K`, `Pause all work`, `Emergency stop`, and Light/Dark/High-Contrast/Reduced-Motion work cleanly down to `960×640` (`D12`).
4. **Checkpoint A** signed off before advancing to `40.0.3`.
