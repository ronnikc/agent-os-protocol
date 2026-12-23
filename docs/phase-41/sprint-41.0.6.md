<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 41.0.6 | Concordium and Evidence (`v6.4.0`)

[Phase overview](README.md) · [Prev: Sprint 41.0.5](sprint-41.0.5.md) · [Content & Claim Sources](content-and-claim-sources.md) · [Next: Sprint 41.0.7](sprint-41.0.7.md)

## 1. User Outcome & Owner

Rework the trust overview (`/trust/`), air-gapped proof verifiers (`/verify/`, `/mainnet-proof`), Concordium identity narrative, and partner demonstrations (`/demo/persona-concordium/`, `/try/`, `/try/mission-control.html`, `/apps/age-of-jarls/`) so every public claim links to dated, scoped evidence and strictly distinguishes registration, delegated authority, settlement, fee sponsorship, delivery, entitlement, recovery, availability, and acceptance.

- **Responsible Owner:** Trust & Security Lead
- **Dependencies:** Checkpoint B (`41.0.5`), `apps/website/verify/`, `apps/website/demo/persona-concordium/`, `apps/website/try/`, `apps/website/apps/age-of-jarls/`.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Trust & Security Lead** | Scoped proof-boundary UX, offline WebCrypto verification parity, dated independent vs project-run evidence labels |
| **Website Frontend Engineer** | `/trust/`, `/verify/`, `/mainnet-proof`, partner demo status badges & stale entry replacements |
| **Accessibility Specialist** | Accessible proof-check tablists, non-color-only verification verdicts, keyboard file/JSON verification |

## 2. Affected Files, States, Negative Cases & Technical Requirements

- **Affected files:** `apps/website/verify/*`, `apps/website/demo/persona-concordium/*`, `apps/website/try/*`, `apps/website/apps/age-of-jarls/*`, `apps/website/trust/*`, `agent-os/scripts/verify-phase41-trust-evidence.ts`.
- **Proof-separation & honesty rules:**
  - Explicitly distinguish: **Agent identity / registration**, **Delegated authority**, **Payment settlement**, **Fee sponsorship**, **Artifact delivery**, **Buyer entitlement**, **Order recovery**, **Service availability**, and **User acceptance** — demonstrating that verifying one does **not** prove the rest (`W64-09`).
  - Include explicit states: `Verified (offline)`, `Independently reproduced`, `Project-run`, `Unverified`, `Stale`, `Unsupported`, and `Offline`.
  - Never imply live smart-contract escrow (preserve `pll-ready-no-custom-contract`), unverified device qualification, or unconfirmed third-party endorsement.
  - Review stale `lobby/#marketplace`, `/panel/x401-test.html`, and `/panel/x402-merchant.html` links and map them to their supported modern destinations (`W64-20`).
- **C.1 API Contract Trace:** `/verify/` executes strictly client-side offline W3C WebCrypto (`connect-src 'none'` preserved where offline); read-only evidence metadata displays exact date, environment (`Testnet` / `Mainnet` / `Local`), and scope.
- **C.2 Form Completeness Gate:** Proof verifier file/JSON input validates format inline, accepts paste, announces verification verdict via `aria-live="polite"`, and disables verify button while running (`disabled={loading}`).
- **Pagination unwrap (R-23):** N/A — single-artifact verifier and bounded evidence claim tables.
- **Error parsing pattern:** Parse malformed receipts, invalid signatures, or unpinned signers (`err?.response?.data?.error || error.message`) into fail-closed plain-language verdicts (never claiming partial validity as full proof).
- **Button loading state pattern:** `Verify offline`, `Check sample`, and `Clear` enforce `disabled={loading}` while hashing/verifying.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Keyboard tablist for proof dimensions, text + symbol verdicts (never color alone), and zero private key/passphrase inputs on public pages (`W64-09`, `W64-12`).

## 3. Tests, Evidence, Rollback & Exclusions

- **Tests & Evidence:** `verify-phase41-trust-evidence` verifies offline verifier fail-closed cases, distinct proof-scope disclosures, operational status labels on `/try/` & `/apps/age-of-jarls/`, and zero secret inputs (`W64-09`, `W64-19`).
- **Rollback:** Static trust & verifier pages revert cleanly without modifying protocol specs or receipts.

| Item | Classification | Action |
|---|---|---|
| Live Mainnet transactions or escrow claims | Scope boundary | Strictly excluded without separate evidence & owner authorization |
| Replacing isolated `wallet.agent-os-protocol.com` | Scope boundary | Preserved on its own trusted origin |
| Desktop downloads & archived news | Scope boundary | Implemented in Sprint `41.0.7` |

## 4. Exit Criteria

1. `/trust/`, `/verify/`, `/mainnet-proof`, and `/demo/persona-concordium/` distinguish all 9 proof dimensions and show dated, scoped, independent vs project-run status (`W64-09`).
2. Offline verification works cleanly fail-closed; zero secrets or signing prompts appear on public pages.
3. All demos (`/try/`, `/try/mission-control.html`, `/apps/age-of-jarls/`) display accurate operational status; stale `x401`/`x402` demo links point to supported destinations.
