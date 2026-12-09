<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 4.3.0 — Unified First-Layer CMP UX, Agent-Aware Access & x402 Pay-for-Access Showcase

**Status** — Proposed. [Phase 4 plan](README.md) · [Cross-repo delivery](delivery.md).

## Goal

Deliver an opt-in **Unified First-Layer CMP UI component** (`AX-4B` in `aesirxio/consent`), matching **WordPress manifest & negotiation bridge** (`AX-4C` in `aesirxio/wordpress-consent-plugin`), and a **single runnable end-to-end showcase** (`AO-4D` in Agent OS Protocol) proving the complete user + agent loop live: multi-wallet Verify & Access, ePD 5(3) / IEEE 7012 consent negotiation, GPC/CCPA opt-out, portable coarse interest sharing, x402 PLT micropayment pay-for-access, and instant revocation.

## Dependencies and affected modules

Requires [Sprint 4.1.0](sprint-4.1.0.md), [Sprint 4.2.0](sprint-4.2.0.md), and Phase 2/3 `@agent-os-protocol/concordium-commerce` (self-hosted x402 facilitator + PLT + memo-hash receipts). Candidate surfaces: `examples/phase4-cmp-showcase/` in Agent OS Protocol, opt-in React UI component under `src/phase4/` in `aesirxio/consent`, and opt-in REST routes under `includes/phase4-negotiation.php` in `aesirxio/wordpress-consent-plugin`.

## Work breakdown

1. **Opt-in First-Layer CMP UI (`AX-4B` in `aesirxio/consent`):**
   - Clean, accessible modal displaying:
     - Explicit ePD 5(3) Disclosure Summary (controller, data collected, named recipients, retention, immutable disclosure hash).
     - Active **GPC / CCPA Opt-Out** indicator when `navigator.globalPrivacyControl` or `Sec-GPC: 1` is detected.
     - **Multi-Wallet Verify & Access** picker (Concordium ID App, Concordium Browser Wallet, EUDI Wallet, Google Wallet, Trust-Inherited Derived Passkey — capability-gated truthfully per deployment).
     - **Agent-Aware Site** controls (IEEE 7012 MyTerms negotiation status, delegated agent receipt viewer, one-click revocation).
     - **Portable Coarse Interest** opt-in toggle (disabled by default; clearly labeled non-tracking).
     - **Reserved Website ID badge slot** (rendered as unavailable/pending until Concordium publishes its official Website ID spec in `4.4.0`).
   - Completely opt-in behind a feature flag; legacy `ConsentReact` / `ConsentNext` components remain untouched.
2. **WordPress Phase 4 bridge (`AX-4C` in `aesirxio/wordpress-consent-plugin`):**
   - Expose sanitized ePD 5(3) Disclosure Manifest and negotiation receipt endpoints behind an opt-in plugin setting (`phase4_negotiation_enabled`, default `false`).
3. **End-to-end live showcase (`AO-4D` in Agent OS Protocol):**
   - Self-contained local demo publisher/storefront exercising all 6 real-world scenarios in one scriptable walkthrough:
     1. EU visitor/agent auto-rejects non-essential tracking (fail-closed tracking gate verified).
     2. US visitor/agent sends `Sec-GPC: 1` + CCPA Do-Not-Sell-or-Share (automatically honored; silent override rejected).
     3. Agent proffers IEEE 7012 MyTerms + coarse interest profile to a matching first-party site → receives bilateral signed receipt + personalized non-tracking content.
     4. Site adds an undeclared third-party ad vendor → negotiation fails closed and escalates to mandatory human approval.
     5. Verified agent pays for a gated article via **x402 PLT micropayment** (strictly separate from privacy consent) and obtains a reconciled memo-hash receipt.
     6. Human clicks **Withdraw** → fail-closed tracking gate flips immediately, agent grant invalidates, and revocation outbox dispatches.

## Acceptance criteria

- [ ] All 6 showcase scenarios run end-to-end from a clean local clone with deterministic assertions passing (exit 0).
- [ ] Paying via x402 never enables tracking or modifies consent choices (strict separation of payment authority and privacy consent).
- [ ] `AX-4B` builds cleanly in `aesirxio/consent` CI (`yarn format:check`, `CI=false yarn build`, CodeQL) with all new UI flags inert by default.
- [ ] `AX-4C` passes PHP 7.4+ syntax & CLI conformance checks with zero impact on unprotected WordPress routes.
- [ ] Accessibility check confirms keyboard navigation, ARIA labels, and equal visual prominence for Reject vs Accept controls (zero dark patterns).

## Out of scope

- Live production Website ID verification badge (`Sprint 4.4.0`).
- Mainnet CCD/PLT funds in default showcase mode (uses Local Stack / Testnet / simulator fixtures by default).
