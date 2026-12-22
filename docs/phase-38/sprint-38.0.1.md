<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 38.0.1 | Standalone Wallet Entry & Guided Launch Integration

**Phase:** 38 · **Target Release:** `v6.1.0` (repo version frozen at `6.0.0`) · **Status:** Planned

## Objectives

Deliver a calm, complete standalone entry experience when opening `wallet.agent-os-protocol.com` directly, clearly distinguishing First Visit (`newWallet`), Returning Local Mode (`wallet`), and Launch-initiated pairing (`pair`). Harden the fixed trusted Launch return bridge with popup-blocked recovery and mobile tab resume.

## Dependencies

- [Sprint 38.0.0](sprint-38.0.0.md) shared design system and CSP parity checks.

## Existing Implementation Assessment

- `apps/wallet-signer/public/index.html` currently renders the full creation/import/restore form immediately and displays "Waiting for verified origin handshake from `https://agent-os-protocol.com`…" even when opened directly.
- `apps/wallet-signer/public/app.js` checks `isAllowedLauncherOrigin`, but lacks clear standalone First Visit vs Returning Local Mode states, popup-blocked instructions, and mobile tab resume messaging.

## Affected Components

- `apps/wallet-signer/public/index.html`
- `apps/wallet-signer/public/app.js`
- `apps/wallet-signer/public/wallet-core.js`
- `apps/website/shared/wallet-session.js`
- `agent-os/scripts/verify-phase38-wallet-entry.ts`

## Technical Requirements

1. Detect entry mode on load: standalone with no saved vault (`newWallet`), standalone with saved vault (`wallet`), or Launch handoff with validated query/origin (`connect`/`pair`).
2. Strictly enforce allowlisted Launch return origins via `isAllowedLauncherOrigin()`, validating `event.origin`, `window.opener` identity, single-use `nonce`, and short expiry. Reject unknown or malformed return URLs with safe `error.message` codes.
3. Provide explicit popup-blocked fallback instructions and mobile tab resume state persisted safely (no keys/passphrases in `sessionStorage` or URLs).
4. Clearly distinguish **Main Owner Wallet**, **Dedicated Agent Wallet**, and **Payment Sponsor** roles in plain English, with technical details inside `<details><summary>`.
5. Disable handoff/return buttons while in flight (`disabled` + loading state) to prevent duplicate postMessage handshakes.

### C.1 API Contract Trace

- Consumes existing `GET /config.json` from `apps/wallet-signer/server.ts` (`allowedLauncherOrigins`, `defaultNetwork`, `lobbyOrigin`, `walletProxy`).
- PostMessage handoff contract validates `{ type, origin, nonce, expiresAt }` on both sides. No paginated endpoint (`R-23`: N/A — no paginated endpoint).

## UX Requirements

- Match Experience Lab screens `newWallet`, `wallet`, and `pair`.
- First Visit shows 3 clear options: **Connect through Launch** (primary), **Already have a backup?**, and **Try desktop wallet**.
- Returning Local Mode shows **Unlock saved wallet** (primary), **Connect through Launch**, **Restore or add wallet**, and **Desktop wallet**.
- Context sidebar (`Your agent`) reflects owner link status, wallet status (`Locked` / `No wallet yet`), and `Automatic spend: $0 · Off`.

### C.2 Form Completeness Gate

- Verify handoff buttons disable while processing and re-enable cleanly on cancel or error.
- Inline error banner parses `error.message` safely without losing standalone mode or saved vault state.

### Accessibility (WCAG 2.1 AA)

- Keyboard-navigable cards and disclosures, visible `3px solid #83d4ff` focus ring, `aria-live="polite"` status announcements on handoff state changes, and `>=44px` touch targets at `390×844`.

## Security Controls

- Zero secret data in URL params, `localStorage`, or `sessionStorage`.
- Refuse return handoff to any origin not in `allowedLauncherOrigins`.
- Maintain `frame-ancestors 'none'` and `X-Frame-Options: DENY`.

## Regression Coverage

- New `verify-phase38-wallet-entry` suite tests: First Visit vs Returning state routing, forged origin rejection, expired nonce rejection, popup-blocked fallback, mobile tab resume metadata safety.
- Screenshots captured at `1280×900` and `390×844` comparing against Experience Lab `newWallet` and `wallet`.

## Acceptance Criteria

1. Opening `wallet.agent-os-protocol.com` directly never displays a broken "waiting for handshake" dead-end.
2. Forged origins, stale nonces, and unexpected `window.opener` messages are rejected fail-closed.
3. Popup-blocked desktop and tab-switched mobile users can resume pairing without restarting.
4. All automated tests and visual checks pass with root version at `6.0.0`.

## Definition of Done

- Apache-2.0 headers preserved, `verify-phase38-wallet-entry` wired into `npm run verify-all`, screenshots archived, ledger updated, CI green.

## Agent Assignment

| Role | Accountable Work |
|---|---|
| Wallet Frontend Engineer | Entry modes, Launch bridge UX, popup/mobile resume |
| Security Engineer | Origin, nonce, expiry, and storage hygiene tests |
| Accessibility Specialist | Focus order, screen-reader announcements, mobile touch target audit |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Passphrase and backup verification redesign | Planned downstream | Deliver in Sprint `38.0.2` |
| Multiple named wallets in IndexedDB v2 | Planned downstream | Deliver in Sprint `38.0.3` |
| Native Desktop Wallet app | Planned downstream | Deliver in Sprint `38.0.8` |
