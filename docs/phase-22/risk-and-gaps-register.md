<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 22 Risk & Gaps Register (`v3.2.0`)

| ID | Risk / Gap | Severity | Mitigation |
| :--- | :--- | :--- | :--- |
| `R22-01` | **Over-eager harness ablation disables real safety gates** (e.g., removing `DecisionReceipt` or `TaskVerifierContract` to save tokens) | High | Hard-code immutable governance boundaries in both `harness-auditor.ts` (`removable: false`) and `ablation-runner.ts` (`GOVERNANCE_ABLATION_FORBIDDEN` fail-closed error). |
| `R22-02` | **False-negative VoP check lets an impostor payee receive x402 funds** | High | Fail closed on `NO_MATCH`, `UNVERIFIED`, network timeout, or malformed VoP JSON (`PAYEE_VERIFICATION_FAILED`); require signed human `DecisionReceipt` for `CLOSE_MATCH`; run 1,000-trial impostor stress test (`0` false allows). |
| `R22-03` | **Timeout retry causes duplicate x402 invoice payment** | High | Enforce durable `PayOnceIdempotencyLedger` committing `(network, invoiceId, payTo, amount, asset)` before settlement and returning `PAYABLE_ALREADY_PAID` on any second attempt. |
| `R22-04` | **SSRF via untrusted custom VoP / delivery-proof / badge URLs** | High | Validate every external VoP, CIS-8004 badge, and `/delivery/:tx` URL through `validateFacilitatorUrl()` (HTTPS-only in production, blocking RFC1918, loopback unless explicitly test-allowed, and cloud metadata IPs). |
| `R22-05` | **PQ library bloat or Node version incompatibility for ML-DSA-65** | Medium | Keep core `@agent-os-protocol/protocol-core` zero-bloat via a pluggable `PqSignatureProvider` interface + optional `pq-receipts` capability pack, using native runtime ML-DSA where present and strict fail-closed verification when a hybrid `pq_cosignature` is present without a verifier. |
| `R22-06` | **Website `/try/` CSS collision with global `apps/website/styles.css` rules** | Medium | Reuse the verified `.navbar` / `.header-left` markup, never nest `<header>` or `<section>` inside cards, and run mandatory Chromium visual QA at `1440×900` before merging. |
| `R22-07` | **External partner APIs (Fizzl `/delivery/:tx`, PayOnce, Concordium badge API) unavailable in CI** | Medium | Keep all CI verifiers (`verify-payee-vop-and-delivery`, `verify-attack-catalogue`, `verify-phase22-e2e`) 100% deterministic offline with loopback mock servers; gate live network calls strictly behind explicit `--online` flags. |

## Explicit Non-Goals
- No custom Rust/WASM smart contracts deployed or authored (Concordium escrow remains PLL-ready).
- Concordium Website ID remains parked until Concordium publishes its official specification.
- No third-party source code copied from external repositories or blog companion kits.
