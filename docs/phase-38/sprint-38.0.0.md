<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 38.0.0 | Architecture, Shared Design System & Implementation Audit

**Phase:** 38 · **Target Release:** `v6.1.0` (repo version frozen at `6.0.0`) · **Status:** Planned

## Objectives

Establish the shared Phase 38 design system tokens, navigation shell primitives, context sidebar, strict CSP-safe wallet copy, and automated drift/header checks across `/launch/`, `/marketplace/`, `/services/`, and the isolated Web Wallet origin. Complete an inventory of every CSS/JS overlap and legacy style rule before UI sprints begin.

## Dependencies

- Merged `docs/phase-38-plan` planning PR.
- Experience Lab prototype reference captured at desktop (`1280×900`) and mobile (`390×844`).

## Existing Implementation Assessment

- `apps/website/launch/index.html`, `apps/website/marketplace/index.html`, and `apps/website/services/index.html` currently embed large duplicated inline `<style>` blocks referencing `/styles.css?v=4.7.0-v4`.
- `apps/wallet-signer/public/index.html` defines a separate ad-hoc palette (`--bg:#030712`, `--cyan:#00e5d4`) with inline CSS and no shared navigation or context rail.
- `apps/wallet-signer/server.ts` enforces strict CSP (`script-src 'self' 'wasm-unsafe-eval'`, `frame-ancestors 'none'`, `X-Frame-Options: DENY`).

## Affected Components

- `apps/website/shared/phase38-design-system.css` (new canonical token & layout stylesheet)
- `apps/website/shared/surface-shell.js` (new shared 4-surface nav + `Your agent` context rail helper)
- `apps/wallet-signer/public/design-system.css` (synced self-hosted copy; zero external URLs)
- `agent-os/scripts/verify-phase38-design-system.ts` (new automated check wired into `package.json` and `verify-all`)

## Technical Requirements

1. Define all Experience Lab CSS custom properties (`--base:#080f1d`, `--paper:#101e31`, `--edge:#263952`, `--mint:#4ce4cd`, `--head:#f3f7ff`, `--ice:#c8d9ed`, `--grey:#a4b9d2`, `--purple:#bcb1ff`, `--amber:#ffd18a`, `--focus-ring: 3px solid #83d4ff`).
2. Implement responsive 2-column grid (`max-width: 1160px`, `minmax(0,1fr) 318px`, gap `54px`) with breakpoints at `930px`, `762px`, and `374px`, plus `>=44px` touch targets.
3. Provide a zero-dependency `surface-shell.js` module rendering `Launch | Marketplace | Services | Wallet` + `Browse only` (`$0`) badge and the `Your agent` status rail.
4. Keep `apps/wallet-signer/public/design-system.css` byte-synced with the canonical tokens and verify zero `http://`/`https://` font, script, or image URLs inside the wallet bundle.
5. Parse safe `error.message` codes when shell hydration reads cached session state; disable interactive navigation actions only while a transition/loading state is active (`button disabled` state helper).

### C.1 API Contract Trace

N/A — no new backend API endpoint. Read-only surface shell consumes existing `/api/public-config.json` and local session state. N/A — no paginated endpoint (`R-23` does not apply).

## UX Requirements

- Preserve exact visual hierarchy of the Experience Lab: calm dark canvas, rounded card gradients, crisp mint primary CTAs with dark `#052026` ink, `<details><summary>` progressive disclosure styling, and amber `.hold` banners.
- Maintain `Browse only` (`$0` automatic spending) visibility in the header on every surface and breakpoint.

### C.2 Form Completeness Gate

N/A — no forms introduced in Sprint `38.0.0`. Loading/disabled button utility classes (`[disabled]`, `aria-busy="true"`) are defined in the shared stylesheet for downstream sprints.

### Accessibility (WCAG 2.1 AA)

- Visible keyboard focus ring (`3px solid #83d4ff`, `outline-offset: 4px`) on all links, buttons, and `<summary>` disclosures.
- Skip-to-main-content link, `aria-current="page"` on active nav item, `aria-live="polite"` status region token styles, and minimum `4.5:1` text contrast.

## Security Controls

- Zero third-party CDNs, external fonts, or analytics in `apps/wallet-signer/public/design-system.css`.
- Preserve `apps/wallet-signer/server.ts` CSP, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`.
- Escape all dynamic values in `surface-shell.js` via `textContent` (zero `innerHTML` with untrusted strings).

## Regression Coverage

- New `verify-phase38-design-system` suite verifies: exact token presence, byte-sync between storefront and wallet CSS, zero external URLs in wallet CSS, CSP header assertions, and `surface-shell.js` escaping.
- Existing `verify-pr-d2-isolated-wallet-signer` and `verify-v5-wallet-and-ux-regressions` stay green.

## Acceptance Criteria

1. Shared CSS tokens and responsive breakpoints match [ux-and-design-system.md](ux-and-design-system.md).
2. `apps/wallet-signer/public/design-system.css` contains zero third-party URLs and stays synced with `apps/website/shared/phase38-design-system.css`.
3. `verify-phase38-design-system` is wired into `npm run verify-all` and passes on Ubuntu and Windows CI.
4. Existing storefront and wallet pages remain functional with zero regressions and version frozen at `6.0.0`.

## Definition of Done

- All new files include Apache-2.0 SPDX headers.
- `verify-phase38-design-system` and full CI green.
- Evidence recorded in [release-evidence-ledger.md](release-evidence-ledger.md).

## Agent Assignment

| Role | Accountable Work |
|---|---|
| Frontend / Design Systems Engineer | Canonical CSS tokens, `surface-shell.js`, wallet CSS sync |
| Security Engineer | CSP parity and zero-CDN wallet bundle verification |
| Accessibility Specialist | WCAG 2.1 AA contrast, focus ring, skip-link, and ARIA primitive review |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Migrating individual page layouts (`/launch/`, `/marketplace/`, `/services/`, wallet) | Planned downstream | Deliver in Sprints `38.0.1`–`38.0.6` |
| Desktop Tauri wallet UI styling | Planned downstream | Deliver in Sprint `38.0.8` |
| Bumping root version to `6.1.0` | Frozen | Hold until post-`38.0.12` Codex review and owner approval |
