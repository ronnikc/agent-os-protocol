<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 38.0.4 | Complete `/launch/` Onboarding Redesign

**Phase:** 38 · **Target Release:** `v6.1.0` (repo version frozen at `6.0.0`) · **Status:** Planned

## Objectives

Redesign `/launch/` around the Experience Lab task-first onboarding journey: 4 simple starting tiles, persistent `Browse only` (`$0` automatic spending) default, guided 3-step owner → payer → confirm pairing flow, resume-last-unfinished-task banner, and clear entry to the Desktop Wallet. Preserve all existing live pairing, spending cap, and WalletConnect v2 capabilities behind progressive disclosure.

## Dependencies

- [Sprint 38.0.0](sprint-38.0.0.md) shared design system and `surface-shell.js`.
- [Sprint 38.0.1](sprint-38.0.1.md) standalone wallet entry and Launch return bridge.

## Existing Implementation Assessment

- `apps/website/launch/index.html` (1,214 lines) presents a dense 4-step sticky stepper, inline developer terminology, badges, and wallet/chat/x402 cards all stacked vertically on initial load.
- First-time visitors struggle to identify the single next action or distinguish browsing safely from authorizing spend.

## Affected Components

- `apps/website/launch/index.html`
- `apps/website/launch/app.js`
- `apps/website/shared/wallet-session.js`
- `agent-os/scripts/verify-phase38-storefront-ux.ts` (initial `/launch/` coverage)

## Technical Requirements

1. Replace the cluttered initial hero with the 4-tile Experience Lab hub: **Try a service** (`/services/`), **Create an agent**, **Connect or manage wallet**, and **Explore Marketplace** (`/marketplace/`).
2. Implement the guided 3-step pairing flow: Step 1 Connect owner wallet (mobile WalletConnect v2 / browser extension, QR inside `<details>`), Step 2 Choose agent's payer (Web Wallet handoff + popup/tab resume disclosure), Step 3 Confirm pairing summary (`ready`).
3. Persist non-sensitive onboarding progress (`lastStep`, `selectedTask`) locally to offer a calm "Resume where you left off" banner without storing keys, passphrases, or unconfirmed payment authorizations.
4. Keep `Browse only` (`$0` automatic spending) active by default with an explicit Desktop Wallet entry card linking to lightweight desktop mode guidance.
5. Preserve existing agent runner/MCP/spending-cap controls inside an accessible "Advanced controls" disclosure section so power users retain full `v6.0.0` functionality.
6. Handle errors with parsed safe `error.message` text and keep action buttons `disabled` during pending wallet/lobby calls.

### C.1 API Contract Trace

- Reuses existing `/api/public-config.json`, wallet-identity pairing endpoints, and WalletConnect v2 configuration (`walletConnectProjectId`). No new backend endpoint required. N/A — no paginated endpoint (`R-23`).

## UX Requirements

- Match Experience Lab screens `launch`, `connect`, `handoff`, and `ready`.
- Single primary CTA per step; 2-column compact icon+text tiles at `<=762px`; context sidebar (`Your agent`) updates live across all 3 steps.

### C.2 Form Completeness Gate

- Verify owner/payer inputs validate cleanly before advancing steps, preserve drafts on error/back, and enforce button `disabled` while loading/connecting state.

### Accessibility (WCAG 2.1 AA)

- Keyboard-navigable tiles and step controls, visible focus ring, `aria-live="polite"` pairing status updates, `>=44px` touch targets on desktop and mobile (`390×844`, `375×667`).

## Security Controls

- Zero automatic spending enabled during onboarding (`$0` default).
- Strictly enforce allowlisted wallet origin on handoff and WalletConnect v2 URI validation.
- Keep `agent-os://` deep links optional and review-only.

## Regression Coverage

- `verify-phase38-storefront-ux` asserts: 4 task tiles rendered, `Browse only` `$0` default visible, 3-step flow transitions cleanly without console errors, existing WalletConnect v2 wiring intact, desktop & mobile screenshots captured vs Experience Lab.
- Existing `verify-launch` suite stays green.

## Acceptance Criteria

1. First-time visitors immediately see 4 clear task choices and `Browse only` (`$0`) status.
2. Owner → payer → confirm flow matches Experience Lab and supports mobile WalletConnect v2 + popup-blocked resume.
3. All existing `v6.0.0` Launch capabilities remain reachable behind progressive disclosure.
4. Automated suites and visual checks pass at `1280×900` and `390×844`.

## Definition of Done

- Apache-2.0 headers preserved, `verify-phase38-storefront-ux` wired into `npm run verify-all`, screenshots archived, ledger updated, CI green.

## Agent Assignment

| Role | Accountable Work |
|---|---|
| Storefront Frontend Engineer | `/launch/` layout, 4-tile hub, 3-step flow, resume banner |
| Security Engineer | Zero-spend defaults, handoff origin guard, `verify-launch` parity |
| Accessibility Specialist | Keyboard flow, step announcements, mobile layout & touch targets |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| `/marketplace/` redesign | Planned downstream | Deliver in Sprint `38.0.5` |
| `/services/` redesign & checkout | Planned downstream | Deliver in Sprint `38.0.6` |
| Shared Orders view | Planned downstream | Deliver in Sprint `38.0.7` |
