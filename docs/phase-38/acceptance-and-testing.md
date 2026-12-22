<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 38 | Acceptance & Testing Strategy

[Phase overview](README.md) · [Execution order](execution.md) · [UX & Design System](ux-and-design-system.md) · [Release Evidence Ledger](release-evidence-ledger.md)

## 1. Pilot Usability & Safety Targets

| Metric | Target | Measurement Method |
|---|---|---|
| New-user first-step comprehension | `>= 9 / 10` find the right next step without help | Moderated pilot walkthrough on desktop + mobile |
| Returning-user unlock friction | `1` passphrase prompt (no confirmation field) | Automated E2E + rendered flow check |
| Duplicate charges under interruption | `0` | Automated interrupted-payment fault-injection matrix |
| Unauthorized key / artifact disclosures | `0` | Negative security & `404` sponsor-denial regression suites |
| Destructive wallet replacements on failed restore | `0` | Multi-wallet IndexedDB v2 failure & rollback tests |

## 2. Automated Verification Suites (Planned)

Each implementation sprint adds deterministic offline/loopback verification suites wired into `npm run verify-all` (or `cargo test` for Tauri Rust modules):
- `verify-phase38-design-system` (`38.0.0`): Token/CSS sync check between storefront and wallet copy, zero third-party URLs in wallet origin, CSP header assertions.
- `verify-phase38-wallet-entry` (`38.0.1`): Standalone entry states, Launch allowlist, origin/nonce/expiry negative tests, popup-blocked fallback, mobile tab resume.
- `verify-phase38-backup-recovery` (`38.0.2`): Single-purpose unlock form, one-file SHA-256 verification, legacy `backupVerified: false` migration without file mutation, generated vs raw-key recovery checks.
- `verify-phase38-multi-wallet` (`38.0.3`): IndexedDB v1 → v2 migration, multiple named wallets, full-match verification, staged switch, cross-tab grant revocation only on commit.
- `verify-phase38-storefront-ux` (`38.0.4`–`38.0.6`): `/launch/` task hub & Browse-Only `$0`, `/marketplace/` 4-step Creator dry run (disconnected), `/services/` free preview vs checkout review & double-tap guard.
- `verify-phase38-orders-recovery` (`38.0.7`): Orthogonal state machine, dual-signer pre-validation, persistent pre-dispatch journal, buyer-only retrieval (`0 CCD`), sponsor `404`, missing artifact `202` hold.
- `cargo test` (`apps/desktop/src-tauri`, `38.0.8`–`38.0.9`): Lightweight `--wallet-only` mode, tray menu state, autostart default off, pause/lock/re-lock hooks, deep-link review-only parsing, single-operation approval reset, keychain validation.
- `verify-phase38-fizzl-adapter` (`38.0.10`): External x402 adapter allowlist/redirect/term-drift guards, Fizzl Pay `POST /v1/pay` quote & invocation mock exchange, CCD amount converter (`1 CCD` → `1,000,000 microCCD`) fixture, dual-leg receipt correlation, untrusted `SKILL.md` boundary tests.
- `verify-phase38-matrix-and-a11y` (`38.0.11`): Interrupted-payment matrix, responsive breakpoints (`1280×900`, `930px`, `762px`, `390×844`, `375×667`), keyboard navigation, focus visibility, ARIA live regions, inline errors, accessible auth.

## 3. Interrupted-Payment Fault-Injection Matrix

Every boundary below must be tested deterministically with simulated failures and assert **zero duplicate broadcasts** and **preserved original state**:
1. Failure before buyer/sponsor unlock completes (nothing signed, nothing submitted).
2. Failure after buyer unlocks but before sponsor unlocks (nothing signed, nothing submitted).
3. Network drop before dispatch (safe pre-broadcast release, retryable).
4. **Blockchain acceptance succeeded, HTTP/network response lost** (local pre-broadcast `txHash` preserved; reconciled via read-only query; never resent).
5. Broadcast submitted, finality delayed beyond timeout (`submitted_uncertain` hold).
6. Finality confirmed, merchant response dropped before delivery (`available_buyer_only` recovery at `0 CCD`).
7. Finality confirmed, merchant artifact missing (`202` `delayed_hold` with support reference; zero new payment).
8. Sponsor or third-party requests buyer's artifact (`404` denied).
9. Browser tab reload, crash, or mobile wallet app switch mid-checkout (draft & order reference preserved).

## 4. Fizzl Pay + Forge External Items to Confirm Before Live Mainnet

Offline and mock integration testing proceeds autonomously in Sprint `38.0.10`. Before any separately authorized Mainnet validation, the owner should confirm these items with Frits (`@Fizzl13`):
1. Sandbox endpoint or redacted real HTTP 402 → `POST /v1/pay` → paid response exchange.
2. Exact request/response JSON schema (target URL encoding, HTTP method field, headers, payment proof encoding).
3. Fee sponsorship ceiling and who pays Concordium transaction energy fees.
4. Quote expiry duration and behavior if finality lands after quote expiry.
5. Lookup/recovery rights for interrupted or lost-response calls (idempotency & original response retrieval).
6. Duplicate-request ID semantics (safe replay vs rejection).
7. Canonical confirmation of the CCD amount converter endpoint/pricing and dual-leg receipt fields.

## 5. Preserved Physical Acceptance Suite (`W01–W15`)

All `W01–W15` physical acceptance packages remain preserved verbatim from [docs/phase-37/windows-learning-acceptance.md](../phase-37/windows-learning-acceptance.md). None are marked passed by automated Phase 38 CI checks. Track current status in [release-evidence-ledger.md](release-evidence-ledger.md).
