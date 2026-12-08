<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 17.2.0 — Policy-Scoped Agent Browser Tool & Visual Verifier (`AO-17C`)

## Goal
Ship `@agent-os/browser-tools` providing safe, auditable web-app automation with per-mandate origin allowlists, SSRF protection, mandatory human `DecisionReceipt` gates for form submissions/payments/mutations, automatic DOM secret & PII redaction, and a `browser-assert` verifier emitting standard `VerificationVerdict`s.

## Deliverables
1. **Policy-Scoped Browser Sandbox (`packages/browser-tools/` — `@agent-os/browser-tools`):**
   - `PolicyScopedBrowserSession`: enforces `allowedOrigins`, blocks `file://`/`javascript:`/`data:` and RFC1918/link-local/metadata IPs (`169.254.169.254`), caps actions per run (`maxActionsPerRun`), and sanitizes DOM text via `InboundPromptFirewall` + secret/PII redaction (masking password inputs, API keys, card numbers, SSNs).
   - **Human Mutation Gate:** `submitForm()`, `clickPaymentOrSubmit()`, and `mutateDom()` fail closed (`BROWSER_MUTATION_RECEIPT_REQUIRED`) and emit a `CapabilityRefusalRecord` unless a verified `DecisionReceipt` bound to the canonical action `terms_digest` is supplied.
   - **`runBrowserAssertVerifier()`:** Deterministic DOM/assertion verifier (`expectedSelector`, `expectedText`, `forbiddenText`, `allowedOrigin`) emitting a canonical `VerificationVerdict`.
2. **Verification (`agent-os/scripts/verify-browser-sandbox.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies origin allowlist & SSRF/scheme blocking, prompt-injection defanging & secret/PII redaction on captured HTML DOM, fail-closed mutation rejection without `DecisionReceipt` & pass with signed Ed25519 receipt, and `runBrowserAssertVerifier()` emitting pass/fail `VerificationVerdict`s.
