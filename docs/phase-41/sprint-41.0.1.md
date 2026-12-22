<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 41.0.1 | Apply Revised `DESIGN.md` to Foundations and Navigation (`v6.4.0`)

[Phase overview](README.md) · [Prev: Sprint 41.0.0](sprint-41.0.0.md) · [Root Design System](../../DESIGN.md) · [Next: Sprint 41.0.2](sprint-41.0.2.md)

## 1. User Outcome & Owner

Implement the responsive public shell, shared templates, focus management, real accessible skip link, and safe cross-origin navigation strictly conforming to root [`DESIGN.md`](../../DESIGN.md), ensuring native `<a href>` links and useful HTML work even when JavaScript is disabled and that the labeled **GitHub** link stays immediately visible from `320px` phones through desktop widths.

- **Responsible Owner:** Design System & Frontend Lead
- **Dependencies:** Sprint `41.0.0`, root [`DESIGN.md`](../../DESIGN.md), `apps/website/shared/phase38-design-system.css`, `apps/website/shared/surface-shell.js`.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Design System & Frontend Lead** | Responsive 11-item header (`Features | Catalog | Quickstart | Lobby | Create | Services | Marketplace | Resources | GitHub | Download`), mobile `Site menu` dialog, footer, no-JS HTML |
| **Accessibility Specialist** | Real `.p38-skip-link` (fixing prototype's empty `.skip64`), `320px` GitHub visibility, `44×44px` targets, `52px`/`48px` CTAs, `200%` zoom, `prefers-reduced-motion` |
| **QA / Visual Regression Engineer** | Visual regression baselines across `320`, `390`, `768`, `1024`, `1366`, `1440` CSS px |

## 2. Affected Files, States, Negative Cases & Technical Requirements

- **Affected files:** `apps/website/shared/phase38-design-system.css`, `apps/website/shared/surface-shell.js`, `apps/website/styles.css`, `apps/website/server.ts`, `agent-os/scripts/verify-phase41-foundations.ts`.
- **Navigation contract:** Logo returns to `/`; primary nav `Features | Catalog | Quickstart | Lobby | Create | Services | Marketplace | Resources | GitHub | Download`; `Trust`, `Wallet`, `News`, and `Guest Panel` reachable from Home & mobile `Site menu`; labeled `GitHub` (`target="_blank" rel="noopener noreferrer"`, accessible name indicating external tab) visible at `320px` and desktop.
- **States & copy:** Active destination highlighted (`aria-current="page"`), `Browse only · $0` visible where relevant, practical `404`, moved (`301`/`410`), maintenance, and script-disabled HTML fallback states.
- **C.1 API Contract Trace:** N/A — static shell and template layer adds no mutating APIs; verifies canonical HTTP headers, CSP, and safe cross-origin navigation links (`no-referrer` on outbound external links).
- **C.2 Form Completeness Gate:** Mobile `Site menu` dialog (`role="dialog"`, `aria-modal="true"`) traps focus, supports `Escape`, restores focus to trigger, and contains zero sensitive URL state.
- **Pagination unwrap (R-23):** N/A — shell and navigation templates render bounded nav links only.
- **Error parsing pattern:** Parse unexpected template/route errors (`err?.response?.data?.error || error.message || 'Page unavailable'`) into practical `404`/moved/outage pages — never silently redirecting unrelated old URLs to `/`.
- **Button loading state pattern:** Async nav/menu/theme actions enforce `disabled={loading}` while transitioning.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Real `<a class="p38-skip-link" href="#main-content">Skip to main content</a>`, `3px solid #83d4ff` (`4px` offset) focus ring, `>= 44×44px` touch targets, zero horizontal overflow at `320`–`1440px`, `200%` zoom, and `prefers-reduced-motion` (`W64-12`, `W64-15`).
- **Negative Cases & Privacy:** Never place identities, raw tokens, untrusted return URLs, or wallet/session state in nav links; preserve `apps/wallet-signer/` strict CSP and separate byte-synced CSS.

## 3. Tests, Evidence, Rollback & Exclusions

- **Tests & Evidence:** `verify-phase41-foundations` (scripts-disabled HTML check, `320px` GitHub check, skip-link check, `DESIGN.md` token parity, visual regression snapshots) (`W64-12`, `W64-13`, `W64-15`).
- **Rollback:** Templates are versioned statically; rolling back restores prior verified template bundle without touching user data.

| Item | Classification | Action |
|---|---|---|
| Generated 315-page catalog content | Scope boundary | Implemented in Sprint `41.0.2` |
| Hosted Lobby / Panel runtime routes | Scope boundary | Reused from `6.2.0` & aligned in Sprint `41.0.3` |
| Prototype `innerHTML` shortcuts or lab controls | Scope boundary | Permanently excluded from production |

## 4. Exit Criteria

1. Shared shell matches root `DESIGN.md` tokens, typography, spacing, and 11-item navigation across desktop & mobile (`320`–`1440px`).
2. Real `.p38-skip-link` works via keyboard; labeled `GitHub` link stays visible at `320px` with `rel="noopener noreferrer"` (`W64-15`).
3. Core copy and native links work with JavaScript disabled (`W64-13`).
4. Independent visual review against root `DESIGN.md` passed.
