<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 38.0.5 | Complete `/marketplace/` Discovery & Creator Experience

**Phase:** 38 · **Target Release:** `v6.1.0` (repo version frozen at `6.0.0`) · **Status:** Planned

## Objectives

Redesign `/marketplace/` around the Experience Lab discovery hub (`Find a specialist`, `Run a service`, `Post a task`, `Browse skill packs`) and add the plain-English 4-step **Sell an agent service** creator flow allowing users to offer their own trained agents and Agent IDs. Keep existing predefined jobs strictly as editable examples.

## Dependencies

- [Sprint 38.0.0](sprint-38.0.0.md) shared design system and `surface-shell.js`.
- [Sprint 38.0.4](sprint-38.0.4.md) `/launch/` navigation and `Your agent` context rail continuity.

## Existing Implementation Assessment

- `apps/website/marketplace/index.html` and `app.js` expose bounties, specialists, and Skill Packs through dense tabbed cards with developer-oriented headers.
- There is no guided creator flow for turning a user's trained agent and Agent ID into a listed offer with a disconnected free dry run before publishing.

## Affected Components

- `apps/website/marketplace/index.html`
- `apps/website/marketplace/app.js`
- `agent-os/scripts/verify-phase38-storefront-ux.ts` (extended with `/marketplace/` + creator flow)

## Technical Requirements

1. Render the 4 discovery tiles (`Find a specialist`, `Run a service`, `Post a task`, `Browse skill packs`) plus the prominent **Sell an agent service** card.
2. Implement the 4-step Creator flow:
   - **Create:** Bind user's own trained agent + Agent ID (no hardcoded template required; existing jobs shown as editable examples).
   - **Publish:** Define custom inputs, expected deliverable, and transparent price.
   - **Test:** Free dry run **strictly disconnected from live providers and payment networks** (clearly labeled simulated/local dry run).
   - **Published:** Listing preview; actual publication requires verified control/identity + explicit confirmation.
3. Unwrap paginated Marketplace endpoints (`R-23`: read `.data ?? items ?? []` and render explicit server totals/empty states).
4. Parse safe `error.message` codes on registry/bounty errors and disable publish/submit buttons while requests are in flight (`disabled` + `aria-busy="true"`).
5. Preserve existing Concordium Mobile WalletConnect v2 wiring and existing bounty/skill-pack verification features.

### C.1 API Contract Trace

- Reuses existing `GET /api/v1/marketplace/*` registry/bounty endpoints and seller service registration endpoints (`R-23` pagination unwrap verified on every list consumer). No live payment call during Creator Step 3 dry run.

## UX Requirements

- Match Experience Lab screens `market`, `specialists`, `task`, `packs`, `create`, `publish`, `test`, and `published`.
- Clear separation between discovery (browse-only `$0`), Creator dry run (free & offline/disconnected), and live publication (verified control required).

### C.2 Form Completeness Gate

- Creator form validates Agent ID format, title, input description, deliverable description, and price bounds; preserves user draft across step switches and errors; enforces publish button `disabled` while saving/loading state.

### Accessibility (WCAG 2.1 AA)

- Keyboard-accessible discovery tiles and 4-step creator wizard, visible focus ring, inline `role="alert"` validation errors, `aria-live="polite"` dry-run status, and `390×844` mobile layout parity.

## Security Controls

- Creator dry run must NEVER call a live paid provider, sign a transaction, or spend funds.
- Live publication remains fail-closed without verified owner/agent control and explicit confirmation.
- Preserve existing publisher moderation and safe HTML escaping (`textContent`).

## Regression Coverage

- Extend `verify-phase38-storefront-ux` to cover: 4 discovery tiles, editable example jobs, complete 4-step Creator flow with zero network payment calls during dry run, `R-23` paginated list unwrap, error parsing preserving draft, and mobile/desktop screenshot capture.

## Acceptance Criteria

1. Users can browse specialists, tasks, and skill packs from 4 clean discovery tiles.
2. Users can draft, preview, and dry-run their own agent service offering using their own Agent ID without spending funds or calling live providers.
3. Existing predefined jobs remain editable examples, never mandatory lock-ins.
4. Automated checks and desktop/mobile screenshots pass cleanly.

## Definition of Done

- Apache-2.0 headers preserved, tests wired into `npm run verify-all`, screenshots archived, ledger updated, CI green.

## Agent Assignment

| Role | Accountable Work |
|---|---|
| Marketplace Frontend Engineer | Discovery tiles, 4-step Creator flow, `R-23` pagination handling |
| Security Engineer | Disconnected dry-run guarantee, verified publication gate |
| Accessibility Specialist | Wizard keyboard navigation, inline errors, mobile responsiveness |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Live `/services/` checkout redesign | Planned downstream | Deliver in Sprint `38.0.6` |
| Paid service execution & delivery recovery | Planned downstream | Deliver in Sprint `38.0.7` |
| External Fizzl Pay provider listings | Planned downstream | Deliver in Sprint `38.0.10` |
