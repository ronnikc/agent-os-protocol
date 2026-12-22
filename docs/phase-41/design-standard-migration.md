<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 41 | Root `DESIGN.md` Complete Replacement & Migration Record

[Phase overview](README.md) · [Root Design System](../../DESIGN.md) · [Component Map](component-map.md) · [Permanent UX Standard](../ux-standard.md)

## 1. Before-and-After Outline of Root `DESIGN.md`

The repository root [`DESIGN.md`](../../DESIGN.md) (previously 652 lines focused on an early investor-deck Panel mockup) has been **replaced in full** with the concise 106-line permanent design standard covering every Agent OS Protocol surface (`website`, `Launch`, `Marketplace`, `Services`, `Wallet`, `Public Lobby`, `Guest Panel`, `Member/Owner views`, `Installed Desktop`, `Compact Desktop Wallet`, and `Presenter Mode`).

| Previous `DESIGN.md` Section (Retired / Moved) | Disposition | New Location / Replacement |
|---|---|---|
| `Purpose` (investor deck platform preview, glass-panel cockpit pitch) | **Retired** | Replaced by concise 3-question user-first opening (*What can I do here? What will happen? How do I stay in control?*) |
| `1. Visual Direction` (glassmorphism, neon borders, orbital glows) | **Superseded** | Replaced by `Visual language` (solid dark navy surfaces, one mint primary action, modest depth, accessible focus) |
| `2. Brand Elements` (brand keywords list) | **Condensed** | Approved cyan-to-violet mark + wordmark rules kept in `Visual language`; pitch buzzwords removed |
| `3. Color System` & `4. Optional Light Theme` (old `--color-bg: #050B18`, `--color-cyan: #00E5D4`) | **Superseded** | Replaced by `Color and shape` matching Sprint `38.0.0` canonical tokens (`--base: #080f1d`, `--mint: #4ce4cd`, etc.) |
| `5. Typography` & `6. Layout System` (old 10-tab classic Panel layout) | **Superseded** | Replaced by `Type and spacing` (`16px/1.55`, tabular numerals) and `Layout and navigation` (9-surface table + responsive `1160/930/762/374px` shell) |
| `7. Navigation & Header` & `8. Agent List / Table Design` (classic Panel top bar) | **Superseded** | Replaced by `Layout and navigation` and `Components and behavior` |
| `9. Dashboard Stats` & `10. Stats Dev Task Outline` (`GET /api/overview-stats` JSON payload & dev ticket) | **Moved / Retired** | Implementation tickets and API payloads do not belong in `DESIGN.md`; live panel metrics live in `docs/phase-39/` & `api/` |
| `11. Component Guidelines` (gradient CSS snippets) | **Superseded** | Replaced by token-backed `Components and behavior` (`Actions`, `Forms`, `Dialogs`, `Lists and tables`, `Charts`, `Motion`) |
| `12. Status Language`, `13. Motion`, `14. Accessibility` | **Consolidated & Upgraded** | Merged into `States and recovery` (8-state table), `High-consequence interactions`, and `Ready for design review` (`44×44px`, `52px`/`48px`, WCAG AA, `200%` zoom) |
| `15. Implementation Notes` & `16. Design Principle Summary` (product thesis) | **Retired / Relocated** | CSS class prefixes live in `apps/website/shared/phase38-design-system.css`; thesis lives in `README.md` |

## 2. Token Parity Audit (`DESIGN.md` vs. `apps/website/shared/phase38-design-system.css`)

Verified 100% exact value parity on `main` (`8f9e357f`):

| Token | Root `DESIGN.md` Value | `phase38-design-system.css` & `apps/wallet-signer/public/design-system.css` | Status |
|---|---|---|---|
| `--base`, `--header-bg`, `--paper` | `#080f1d`, `#0b1525`, `#101e31` | `#080f1d`, `#0b1525`, `#101e31` | Exact match |
| `--inside`, `--aside-bg`, `--edge` | `#0a1424`, `#0c1829`, `#263952` | `#0a1424`, `#0c1829`, `#263952` | Exact match |
| `--head`, `--ice`, `--grey` | `#f3f7ff`, `#c8d9ed`, `#a4b9d2` | `#f3f7ff`, `#c8d9ed`, `#a4b9d2` | Exact match |
| `--mint`, `--mint-ink`, `--mint-hover` | `#4ce4cd`, `#052026`, `#8cf5e4` | `#4ce4cd`, `#052026`, `#8cf5e4` | Exact match |
| `--purple`, `--amber`, `--danger-ink` | `#bcb1ff`, `#ffd18a`, `#ffc4cf` | `#bcb1ff`, `#ffd18a`, `#ffc4cf` | Exact match |
| `--focus-ring` | `3 px solid #83d4ff` with `4 px` offset | `3px solid #83d4ff`; `outline-offset: 4px` | Exact match |
| Radii (`panel/aside/inset/btn`) | `21`, `18`, `13`, `12 px` | `21px`, `18px`, `13px`, `12px` | Exact match |

## 3. Superseded Guidance & Cross-Reference Audit

- **Contributor guidance (`CLAUDE.md`)**, **Docs Index (`docs/README.md`)**, **Sprint Playbook (`agent-os/SPRINTS.md`)**, **PR Template (`.github/PULL_REQUEST_TEMPLATE.md`)**, and **Permanent UX Standard (`docs/ux-standard.md`)** all reference root `DESIGN.md` directly with zero broken `#anchor` links (verified via repository-wide grep).
- Earlier `design-specs/` mockups and pre-v6 panel CSS conventions (`#050B18` / `#00E5D4` glassmorphism) are formally **superseded** by root [`DESIGN.md`](../../DESIGN.md).
- Any future PR modifying visible reusable UI behavior must update root `DESIGN.md` in the same PR.
