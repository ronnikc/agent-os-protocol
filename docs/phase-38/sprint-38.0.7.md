<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 38.0.7 | Shared Orders, Payment Status & Delivery Recovery

**Phase:** 38 · **Target Release:** `v6.1.0` (repo version frozen at `6.0.0`) · **Status:** Planned

## Objectives

Deliver one unified **Orders** view shared across all four surfaces (`/launch/`, `/marketplace/`, `/services/`, and Web Wallet). Implement explicit orthogonal `paymentStatus` / `deliveryStatus` / `recoveryStatus` handling, opaque pre-dispatch order references, dual-signer pre-validation, persistent pre-dispatch journal entries (applying `#647` Mainnet lessons), never-auto-resubmit recovery, and authenticated buyer-only retrieval of original delivered bytes (`0 CCD` additional cost, sponsor denied `404`, missing artifact `202` hold).

## Dependencies

- [Sprint 38.0.3](sprint-38.0.3.md) multi-wallet identity and session switching.
- [Sprint 38.0.6](sprint-38.0.6.md) unified `/services/` checkout review and idempotency keys.

## Existing Implementation Assessment

- `packages/concordium-commerce/src/autonomous-payer.ts` and `order-engine.ts` already separate `paid_delivery_pending` from `delivered` and implement `recoverOrder()`.
- `packages/lobby-server/src/routes/x402-services-routes.ts` serves `/x402/artifacts/:id` and recovery lookups.
- Gap: there is no shared cross-surface **Orders** UI component, and live `#647` validation proved the importance of validating/unlocking *both* signers before either signs and atomically persisting the locally calculated `txHash` before broadcast.

## Affected Components

- `apps/website/shared/orders-client.js` (new shared Orders & recovery UI module)
- `apps/website/launch/index.html`, `apps/website/marketplace/index.html`, `apps/website/services/index.html`, `apps/wallet-signer/public/index.html` (mount shared Orders panel/link)
- `packages/concordium-commerce/src/order-engine.ts`
- `packages/concordium-commerce/src/autonomous-payer.ts`
- `packages/lobby-server/src/routes/x402-services-routes.ts`
- `agent-os/scripts/verify-phase38-orders-recovery.ts`

## Technical Requirements

1. **Orthogonal state machine:** Expose `paymentStatus`, `deliveryStatus`, and `recoveryStatus` separately so users never see an ambiguous "failed" state after funds finalized.
2. **Pre-dispatch dual-signer & journal invariant (`#647` lesson):** Validate/unlock *both* buyer and sponsor (for sponsored flows) **before** either signs. Compute deterministic `txHash` locally before broadcast and persist both opaque order reference and `txHash` atomically in the persistent journal before dispatch.
3. **Never auto-resubmit on uncertain outcome:** When a broadcast response is lost or finality times out, transition to `submitted_uncertain` (`waiting` screen), reconcile via read-only status queries, and block any automatic resend or replacement charge.
4. **Buyer-only recovery (`0 CCD`):** Retrieve original delivered bytes via authenticated buyer proof (`GET /x402/artifacts/:id`), zero additional charge, zero provider re-run. Verify sponsor or unrelated callers receive **`404`**.
5. **Missing artifact hold (`202`):** When payment is finalized but artifact bytes are temporarily delayed/missing, return `202` (`delayed_hold`) displaying a calm amber hold banner and support reference — never prompt for a new payment.
6. **Pagination & errors:** Unwrap order list responses with `R-23` pattern (`.orders ?? .data ?? []` + total count), parse safe `error.message` codes, and disable recovery/check-status buttons while querying.

### C.1 API Contract Trace

- `GET /x402/artifacts/:id`: buyer-authenticated retrieval (`200` original bytes, `202` delayed hold, `404` sponsor/unauthorized denied).
- Order recovery/status endpoints return `{ paymentStatus, deliveryStatus, recoveryStatus, txHash, supportReference, orderId }`.
- Order list responses follow `R-23` array + total envelope.

## UX Requirements

- Match Experience Lab screens `waiting` (`A-1042` Checking payment after disconnect), `recover` (Paid. Get your result. `0 CCD`), `hold` (Payment confirmed, result delayed), and `done` (`1` transfer, `1` provider run, `0 CCD` recovery charge).
- Highlight active pending/recoverable order directly in the `Your agent` context sidebar across all 4 surfaces.

### C.2 Form Completeness Gate

- Verify recover / check-status buttons disable while polling (`disabled` + `aria-busy="true"`), preserve order context on network error, and never expose a "Pay again" CTA when `paymentStatus` is `submitted_uncertain` or `finalized`.

### Accessibility (WCAG 2.1 AA)

- Status transitions announce via `aria-live="polite"`; amber `.hold` banners maintain `>=4.5:1` contrast; keyboard-accessible recovery actions and `<details>` transaction reference disclosure.

## Security Controls

- Constant-time/fail-closed buyer proof verification on artifact recovery; sponsor strictly denied (`404`).
- Atomic journal locking prevents concurrent duplicate dispatches.
- Compare returned `txHash` against locally computed `txHash` and halt on mismatch.
- Preserve Draft PR `#647` untouched — all production improvements live here in Phase 38.

## Regression Coverage

- New `verify-phase38-orders-recovery` suite tests:
  - Buyer unlocks + sponsor fails -> zero signatures, zero broadcasts.
  - Accepted tx + lost response -> original `txHash` recovered via read-only query, zero resend.
  - Finalized payment + dropped merchant response -> original bytes recovered at `0 CCD`, 1 provider run.
  - Sponsor calling `GET /x402/artifacts/:id` -> `404`.
  - Finalized payment + missing artifact -> `202` hold with support reference.
  - `R-23` order list unwrap and button loading state check.

## Acceptance Criteria

1. Active and completed orders appear consistently across Launch, Marketplace, Services, and Wallet.
2. No uncertain or finalized payment ever offers or triggers an automatic second payment.
3. Buyer-only recovery returns exact original bytes (`0 CCD`); sponsor receives `404`; missing artifact returns `202` hold.
4. All automated suites and desktop/mobile screenshots pass cleanly.

## Definition of Done

- Apache-2.0 headers preserved, `verify-phase38-orders-recovery` wired into `npm run verify-all`, ledger updated, CI green.

## Agent Assignment

| Role | Accountable Work |
|---|---|
| Commerce Backend Engineer | Orthogonal state machine, pre-dispatch journal, `404`/`202` enforcement |
| Frontend Engineer | Shared `orders-client.js` mounted across all 4 surfaces |
| Security Engineer | Dual-signer pre-check, lost-response reconciliation, buyer-proof audit |
| Accessibility Specialist | Live-region announcements, hold banner contrast, keyboard recovery flow |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Modifying Draft PR `#647` or `qa647` evidence | Frozen | Preserve `#647` untouched |
| Native Desktop Wallet approval history sync | Planned downstream | Deliver in Sprints `38.0.8`–`38.0.9` |
| External Fizzl Pay dual-leg receipt UI | Planned downstream | Deliver in Sprint `38.0.10` |
