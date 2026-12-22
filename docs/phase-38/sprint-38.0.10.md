<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 38.0.10 | Fizzl Pay Sponsored x402 Compatibility Adapter & Forge Integration

**Phase:** 38 · **Target Release:** `v6.1.0` (repo version frozen at `6.0.0`) · **Status:** Planned

## Objectives

Establish a reusable external x402 provider adapter layer in `@agent-os-protocol/concordium-commerce` and resolve the verified CLI compatibility gap in `agent-os/scripts/pay-cli.ts` to enable native **Fizzl Pay** (`POST https://buy.fizzl.eu/v1/pay`) sponsored Concordium Mainnet payments for **x402 Forge** (`https://forge.fizzl.eu`, 9 Concordium tools). Use the **CCD amount converter** (`1 CCD` → `1,000,000 microCCD`) as the first integration fixture, support strict separation from Frits' forthcoming open-source `SKILL.md`, and model dual-leg cross-network delivery recovery grounded in `#647` research. **Offline and controlled mock testing only — zero Mainnet spend without separate authorization.**

## Dependencies

- [Sprint 38.0.6](sprint-38.0.6.md) `/services/` Forge via Fizzl Pay pilot card.
- [Sprint 38.0.7](sprint-38.0.7.md) shared Orders, orthogonal state machine, and pre-dispatch journal.

## Existing Implementation Assessment

- Confirmed directly in `agent-os/scripts/pay-cli.ts`:
  - Lines 593–594 rebuild quote URLs as `?format=quote`.
  - Lines 521 and 557 append `/invoke` for resume/recover calls.
- **Compatibility gap:** Fizzl Pay (`https://buy.fizzl.eu/v1/pay`) expects `POST /v1/pay` carrying an encoded target URL and HTTP method, followed by a paid request bound to that exact operation — bridging CCD-only buyers to Forge tools that settle in USDC on Base.
- Partner context (owner handles all communication with Frits `@Fizzl13` — **do NOT contact independently**): Forge currently offers 9 Concordium tools (transaction decoding before signing, address validation, PLT amounts, memo validation, agent card integrity, CCD payment terms, etc.), and Frits plans an open-source `SKILL.md` teaching agents when/how to select them.

## Affected Components

- `packages/concordium-commerce/src/external-x402-adapter.ts` (new reusable provider adapter interface)
- `packages/concordium-commerce/src/fizzl-pay-adapter.ts` (new narrow Fizzl Pay `POST /v1/pay` + Forge adapter)
- `packages/concordium-commerce/src/index.ts` (export new adapter types & helpers)
- `agent-os/scripts/pay-cli.ts` (route allowlisted external providers through adapter instead of forcing `?format=quote` and `/invoke`)
- `apps/website/services/app.js` (wire Forge via Fizzl Pay pilot card metadata cleanly, keeping live execution off until approved)
- `agent-os/scripts/verify-phase38-fizzl-adapter.ts` (deterministic offline & mock test suite + CCD converter fixture)

## Technical Requirements

1. **Reusable external x402 adapter (`external-x402-adapter.ts`):**
   - Strict HTTPS endpoint & HTTP method allowlist; **reject redirects** (`redirect: 'error'` / manual status check).
   - Bind immutable operation digest covering target URL, method, request body hash, network (via `toSpecCaip2Network()`), recipient, sponsor, quote expiry, and exact buyer debit.
   - Reject any drift between quote terms and paid request terms.
2. **Fizzl Pay + Forge adapter (`fizzl-pay-adapter.ts`):**
   - Request quote via `POST /v1/pay` with encoded allowlisted `https://forge.fizzl.eu/*` target URL and method (never `?format=quote` or `/invoke` for Fizzl Pay).
   - Separate conversion input (`1 CCD` → `1,000,000 microCCD`) from call price (never conflate input amount with fee/quote price).
   - Model **dual-leg receipt correlation** on one order record: Leg 1 (`Buyer → Fizzl Pay`, CCD on Concordium) and Leg 2 (`Fizzl Pay → Forge`, USDC on Base).
   - Cross-network delivery recovery grounded in `#647`: persist pre-dispatch journal entry before submitting Leg 1; hold uncertain Leg 1 or Leg 2 states without automatic resend.
3. **Untrusted `SKILL.md` boundary:**
   - Parse/represent external tool-selection skills strictly as advisory input descriptors. A skill can **never** authorize Spend Control, widen the endpoint allowlist, bypass quote review, or trigger signing.
4. **CLI integration (`pay-cli.ts`):**
   - Add provider detection / `--adapter fizzl-pay` support for `--dry-run`, status, resume, and recover without breaking existing native `/x402/services/*` flows.
   - Print safe parsed `error.message` codes on refusal, redirect, term drift, or quote expiry.
   - **No live Mainnet calls** in automated tests or CI; flag missing external schema details from Frits cleanly in [release-evidence-ledger.md](release-evidence-ledger.md).

### C.1 API Contract Trace

- Outbound adapter contract: `POST https://buy.fizzl.eu/v1/pay` (mocked strictly in CI/tests). Target allowlist restricted to `https://forge.fizzl.eu/*`. Existing native Lobby `/x402/services/:slug` paths remain unchanged. Paginated endpoints: N/A — single-tool quote/invoke adapter (`R-23` does not apply).

## UX Requirements

- `/services/` Forge via Fizzl Pay pilot card clearly shows: 9 Concordium tools overview, "Sponsored CCD → Base USDC bridge (Pilot — live execution awaits verification)", separate input vs quote price explanation, and link to read-only inspection.

### C.2 Form Completeness Gate

- Verify pilot quote inspection button stays `disabled` while loading, handles expired/unavailable responses safely with parsed `error.message`, and never shows a live "Pay" action without verified adapter configuration and explicit user review.

### Accessibility (WCAG 2.1 AA)

- Accessible pilot card and `<details>` technical breakdown of the two-leg settlement model, keyboard navigable, `aria-live="polite"` quote status, `>=4.5:1` contrast.

## Security Controls

- Strict endpoint/method allowlist; zero redirects allowed.
- Quote term drift, expired quotes, and mismatched networks rejected fail-closed.
- Zero trust granted to external `SKILL.md` content for payment authorization.
- Zero Mainnet spend, zero unapproved partner contact, and zero private key leakage.

## Regression Coverage

- New `verify-phase38-fizzl-adapter` suite tests (100% offline/mocked):
  - `pay-cli.ts` resolves Fizzl Pay without `?format=quote` or `/invoke` rewrite.
  - Native `/x402/services/*` quotes remain unaffected.
  - CCD converter fixture (`1 CCD` → `1,000,000 microCCD`) separates input from quoted price.
  - Redirect (`301`/`302`/`307`) rejected fail-closed.
  - Unallowlisted host/method rejected fail-closed.
  - Changed recipient/price/expiry between quote and invoke rejected fail-closed.
  - Lost response on Leg 1 or Leg 2 holds order without duplicate retry.
  - Mocked malicious `SKILL.md` attempting to approve spend or override allowlist is blocked.

## Acceptance Criteria

1. Reusable external x402 adapter cleanly supports Fizzl Pay `POST /v1/pay` without breaking native Agent OS services.
2. CCD amount converter mock fixture passes end-to-end with dual-leg receipt correlation.
3. All redirect, allowlist, drift, lost-response, and untrusted-`SKILL.md` negative controls pass.
4. External questions for Frits are documented clearly; zero Mainnet expenditure performed.

## Definition of Done

- Apache-2.0 headers preserved, `verify-phase38-fizzl-adapter` wired into `npm run verify-all`, ledger updated with external items pending owner coordination, CI green.

## Agent Assignment

| Role | Accountable Work |
|---|---|
| Interoperability Engineer | `external-x402-adapter.ts`, `fizzl-pay-adapter.ts`, `pay-cli.ts` routing |
| Security Engineer | Allowlist, no-redirect, term-drift, and untrusted `SKILL.md` controls |
| Accessibility Specialist | Pilot card copy clarity, dual-leg disclosure, ARIA live status |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Contacting Frits (`@Fizzl13`) directly | Owner-only | Owner handles all external communication |
| Live Mainnet Fizzl Pay transaction | Authorization required | Held pending separate explicit owner approval |
| Authoring Frits' external open-source `SKILL.md` | External dependency | Treated as untrusted tool-selection input when published |
