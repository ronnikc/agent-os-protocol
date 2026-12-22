<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 41 | Accessibility, Performance & Privacy Budgets (`v6.4.0`)

[Phase overview](README.md) · [Root Design System](../../DESIGN.md) · [Testing Matrix](testing-matrix.md)

## 1. Accessibility Standard (`W64-12` — WCAG 2.1 AA)

- **Viewports verified:** `320`, `390`, `768`, `1024`, `1366`, and `1440` CSS pixels across real meeting laptop, real phone, and desktop browsers — zero horizontal overflow, zero clipped controls, zero nested scrolling traps.
- **Interactive targets:** Minimum `44 × 44 px` touch targets across all links, buttons, tabs, and menu triggers; primary CTA buttons `>= 52 px` desktop / `>= 48 px` mobile.
- **Keyboard & Focus:** Real visible skip-to-main-content link (`.p38-skip-link`, fixing prototype's empty `.skip64`), logical tab order, `3px solid #83d4ff` (`4px` offset) visible focus ring, dialog focus trapping + `Escape` + focus restoration, and preserved browser Back/Forward history.
- **Zoom, Motion & Screen Readers:** Readable without loss of function at `200%` zoom; `prefers-reduced-motion` pauses auto-advance and reduces transitions; status/copy/filter updates announce politely via `aria-live="polite"`; human assistive-technology checks recorded separately from automated axe scans.
- **No-JS Resilience:** Core copy, primary navigation, GitHub link, catalog links, Quickstart commands, and archived news articles remain readable and navigable with JavaScript disabled.

## 2. Performance Budgets (`W64-13`)

| Metric | Proposed Target | Lab vs. Field Rule |
|---|---|---|
| **Largest Contentful Paint (LCP)** | `p75 <= 2.5 s` | Lab Lighthouse/throttled measurements and field measurements recorded in separate columns |
| **Interaction to Next Paint (INP)** | `p75 <= 200 ms` | Measured on real mobile + meeting laptop hardware |
| **Cumulative Layout Shift (CLS)** | `p75 <= 0.1` | Explicit image dimensions & reserved skeleton space |
| **Stalled dependency recovery** | `<= 10 s` | Actionable retry/sample/return path on slow or dropped network |

## 3. Privacy & Telemetry Guardrails

- Aggregate, consent-aware performance metrics only where permitted; zero third-party ad/tracking scripts.
- **Strict zero-capture rule:** Never log or transmit user prompts, account identifiers, wallet addresses, private files, invitation URLs, or raw payment payloads in analytics, diagnostics, or error reports.
- Outbound external links (`GitHub`, partner sites, external docs) use `rel="noopener noreferrer"` and pass zero private referrers (`W64-20`).
