<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 4 Live Showcase — Compliant Agentic Web Walkthrough

Runnable end-to-end showcase demonstrating how **Origin Wallets (EUDI PID)**, **Trust-Inherited Derived Passkeys**, **ePD 5(3) / GDPR / IEEE 7012 ("MyTerms") / CCPA-GPC Consent Negotiation**, **Portable Coarse Interest Profiles**, and **x402 PLT Pay-for-Access** work together cleanly from a fresh clone.

## Run locally

Launch the **interactive browser sandbox** (opens on `http://127.0.0.1:4140` by default):

```bash
npm run demo-phase4
```

Or run the **automated 7-scenario verification suite** (including HTTP server checks):

```bash
npm run verify-phase4-showcase
```

## Scenarios verified

1. **EU visitor/agent auto-reject (`ePD 5(3)`)** — fail-closed tracking gate remains closed, zero coarse interests shared.
2. **US visitor/agent `Sec-GPC: 1` + CCPA Do-Not-Sell-or-Share** — automatically honored without silent override.
3. **EUDI PID SD-JWT VC → Trust-Inherited Derived Passkey (`national_authority`) → IEEE 7012 MyTerms + Coarse Interest Personalization** — bilateral signed receipt verified and non-tracking interest categories delivered.
4. **Undeclared third-party ad vendor injection** — fails closed and escalates to mandatory human approval.
5. **x402 PLT pay-for-access micropayment (`PLT:EUDemo`)** — canonical memo-hash payment receipt and spend statement reconciled while keeping payment strictly isolated from privacy consent.
6. **Instant human withdrawal** — flips the tracking gate to `false`, strips shared coarse interests, and dispatches a signed revocation signal to the downstream outbox.
