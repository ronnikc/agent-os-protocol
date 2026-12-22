<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 38.0.6 | Complete `/services/` Catalog, Preview & Checkout Redesign

**Phase:** 38 · **Target Release:** `v6.1.0` (repo version frozen at `6.0.0`) · **Status:** Planned

## Objectives

Redesign `/services/` around the Experience Lab catalog, strictly separated free sample preview, and transparent unified checkout review (showing payer, recipient, service price, network fee cap, sponsor, quote expiry, and maximum total expenditure). Add double-tap prevention, mobile draft preservation, and the **Forge via Fizzl Pay** pilot discovery card (read-only/pilot labeled until `38.0.10`).

## Dependencies

- [Sprint 38.0.0](sprint-38.0.0.md) shared design system and `surface-shell.js`.
- [Sprint 38.0.5](sprint-38.0.5.md) Marketplace cross-linking continuity.

## Existing Implementation Assessment

- `apps/website/services/index.html` and `app.js` combine catalog filters, Seller Studio, live interactive console, metrics, and checkout modal with heavy visual density and inconsistent fee/sponsor disclosure.
- Mobile wallet app switches can interrupt active checkout drafts without explicit recovery messaging.

## Affected Components

- `apps/website/services/index.html`
- `apps/website/services/app.js`
- `apps/website/shared/x402-wallet-pay.js`
- `agent-os/scripts/verify-phase38-storefront-ux.ts` (extended with `/services/` preview & checkout)

## Technical Requirements

1. **Catalog view (`services`):** Clean service cards highlighting plain-English purpose, verified badge, indicative price, supported rails, and a **Forge via Fizzl Pay (Pilot)** discovery card clearly marked as preview/pilot until Sprint `38.0.10`.
2. **Free Preview (`preview`):** Pre-rendered sample output viewable with **zero wallet connection** and strictly separated from live paid orders.
3. **Unified Checkout Review (`review`):** Display payer account, recipient address, service price, network fee ceiling, sponsor (if sponsored), quote expiry countdown, and **maximum total expenditure** before confirmation.
4. **Double-tap & duplicate guard:** Generate an opaque idempotency key bound to the immutable quote terms; disable confirm button immediately on tap (`disabled` + `aria-busy="true"`).
5. **Mobile draft preservation:** Persist non-sensitive checkout form draft (service slug, prompt brief, selected rail — zero keys/signatures) so switching to Concordium Mobile Wallet and returning preserves the user's state cleanly.
6. **Pagination & errors:** Unwrap catalog responses using `R-23` pattern (`.services ?? .data ?? []` + server total), and surface safe parsed `error.message` codes without clearing the user's brief.

### C.1 API Contract Trace

- Consumes existing `GET /x402/directory.json`, `GET /x402/services/:slug?format=quote`, and Seller Studio routes (`R-23` unwrap verified). Checkout confirmation preserves existing Concordium Browser + Mobile WalletConnect v2 payment transport.

## UX Requirements

- Match Experience Lab screens `services`, `preview`, and `review`.
- Prominent "Free preview — no wallet needed" action on every eligible card; crystal-clear price + fee cap + max total breakdown in checkout review; protocol JSON tucked inside `<details><summary>`.

### C.2 Form Completeness Gate

- Verify prompt brief, selected rail, and quote expiry validate before enabling Confirm & Pay; button stays `disabled` while saving/loading; expired quote forces explicit refresh rather than silent re-pricing.

### Accessibility (WCAG 2.1 AA)

- Accessible checkout modal/drawer with focus trap, `Escape` close (preserving draft), `role="alert"` on expired quote/errors, `aria-live="polite"` quote refresh updates, and `>=44px` touch targets on `390×844` / `375×667`.

## Security Controls

- Never auto-submit payment on expired quote or changed fee/recipient terms.
- Preserve `Browse only` (`$0`) default until explicit user confirmation.
- Keep WalletConnect v2 serialization free of broken third-party ESM shims (preserving `#751` fix).

## Regression Coverage

- Extend `verify-phase38-storefront-ux` to cover: free preview loads with zero wallet, checkout review displays all 6 mandatory cost/identity fields, double-tap creates only 1 pending request, expired quote refuses confirm, mobile draft survives simulated reload, and `R-23` catalog unwrap.

## Acceptance Criteria

1. Users can inspect a free sample output for any eligible service without connecting a wallet.
2. Checkout review transparently shows payer, recipient, service price, fee cap, sponsor, quote expiry, and max total.
3. Double-taps and mobile app switches never duplicate requests or lose drafts.
4. Automated checks and desktop/mobile screenshots pass cleanly.

## Definition of Done

- Apache-2.0 headers preserved, tests wired into `npm run verify-all`, screenshots archived, ledger updated, CI green.

## Agent Assignment

| Role | Accountable Work |
|---|---|
| Services Frontend Engineer | Catalog, free preview, checkout review, mobile draft persistence |
| Security Engineer | Idempotency/double-tap guard, quote-expiry enforcement, `#751` parity |
| Accessibility Specialist | Modal focus trap, contrast on fee/sponsor breakdown, mobile UX audit |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Shared Orders list and `0 CCD` recovery UI | Planned downstream | Deliver in Sprint `38.0.7` |
| Live Fizzl Pay `POST /v1/pay` adapter execution | Planned downstream | Deliver in Sprint `38.0.10` |
| Native Desktop Wallet approval window | Planned downstream | Deliver in Sprint `38.0.9` |
