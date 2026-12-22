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

## 5. First-Time User Acceptance Matrix (`J01`–`J08`)

Governed by the [Permanent UX Standard](../ux-standard.md). In human acceptance runs, participants receive **only the goal** without a click-by-click script. Every journey starts from a **clean browser/OS profile** unless a returning-state fixture is explicitly specified. Automated end-to-end runs and human observation runs are recorded in **separate columns** in [release-evidence-ledger.md](release-evidence-ledger.md).

| ID | Journey | Sprint(s) | Automated Test Suite | Evidence File | Owner | Pass Condition |
|---|---|---|---|---|---|---|
| **`J01`** | **Try something free** — From the home page, find a service and get a clearly marked sample without an account, wallet, API key, or payment. Identify what a real order would cost and leave without starting one. | `38.0.6`, `38.0.11` | `verify-phase38-storefront-ux`, `verify-phase38-matrix-and-a11y` | `docs/phase-38/release-evidence-ledger.md#j01-j08` | Frontend / Commerce UX Lead + Independent Reviewer | Sample clearly marked at entry & result; zero account/wallet/API prompts; real-order cost visible; exit leaves zero active order or spend grant. |
| **`J02`** | **Create a personal agent** — Start in Launch, name the agent, and give it a purpose. Identify the active agent, its identity status, and permitted actions. Distinguish a draft ID from verified ownership. Browse-Only remains `$0`. Close and resume the setup. | `38.0.4`, `38.0.11` | `verify-phase38-storefront-ux` | `docs/phase-38/release-evidence-ledger.md#j01-j08` | Launch UX Lead + Independent Reviewer | Active agent name, purpose, draft-vs-verified status, and permissions clear; Browse-Only `$0` preserved; closing tab and reopening resumes draft intact. |
| **`J03`** | **Open the wallet directly** — With no Launch tab, identify how to connect a main wallet and how to manage a local wallet. Complete the guided return through Launch. Repeat with a blocked popup, expired request, and mobile app switch. No manual owner-address entry or unexplained handshake wait. | `38.0.1`, `38.0.4`, `38.0.11` | `verify-phase38-wallet-entry`, `verify-phase38-matrix-and-a11y` | `docs/phase-38/release-evidence-ledger.md#j01-j08` | Wallet Signer Lead + Independent Reviewer | Standalone entry explains main vs local wallet; guided return completes without manual address entry; blocked popup, expired nonce, and mobile tab switch recover cleanly. |
| **`J04`** | **Protect and recover a wallet** — Use synthetic generated and imported accounts. Download and verify one encrypted backup. Restore on a clean profile with the original passphrase. A wrong passphrase retains the selection and gives safe guidance. Verify an older backup safely. A matching wallet needs no destructive replacement. Cancel a different-wallet switch without loss of data or permissions. Returning unlock takes one prompt. | `38.0.2`, `38.0.3`, `38.0.11` | `verify-phase38-backup-recovery`, `verify-phase38-multi-wallet` | `docs/phase-38/release-evidence-ledger.md#j01-j08` | Wallet Security Lead + Independent Reviewer | Single-prompt returning unlock; one-file backup verify; legacy `backupVerified: false` verified without mutation; wrong passphrase keeps selection; same-wallet restore non-destructive; cancelled switch preserves data & grants. |
| **`J05`** | **Understand and decline** — Review a direct and a sponsored quote in a sandbox. Explain the payer, merchant, network, sponsor, maximum debit, and approval duration before acting. Decline and verify zero charge, zero execution, and zero standing grant. Require a new decision after a price change. | `38.0.6`, `38.0.10`, `38.0.11` | `verify-phase38-storefront-ux`, `verify-phase38-fizzl-adapter` | `docs/phase-38/release-evidence-ledger.md#j01-j08` | Commerce & Protocol Lead + Independent Reviewer | Participant accurately distinguishes owner/payer/sponsor/merchant/max total/duration; decline produces 0 charge, 0 execution, 0 standing grant; term/price drift forces fresh decision. |
| **`J06`** | **Buy once and recover** — On a controlled test rail, approve a single order. Simulate a double tap, lost reply, tab closure, and reconnect. Find the original order from another surface. Verify one finalized payment, one provider execution, and the same delivered bytes. A sponsor cannot retrieve the buyer's result. Keep uncertain payment or missing output in reconciliation with a useful next action. | `38.0.7`, `38.0.11` | `verify-phase38-orders-recovery`, `verify-phase38-matrix-and-a11y` | `docs/phase-38/release-evidence-ledger.md#j01-j08` | Orders & Settlement Lead + Independent Reviewer | Exactly 1 payment, 1 execution, byte-identical recovered deliverable at `0 CCD` from another surface; sponsor returns `404`; uncertain/missing output stays in reconciliation hold with safe support ref. |
| **`J07`** | **Publish your own service** — Use a trained agent with its own ID to define a service outside the example jobs. Specify custom inputs, deliverable, permissions, price, and fulfillment terms. Dry-run, preview, publish in a test workspace, discover from a separate buyer profile, and complete the test purchase. The creator can locate the order, understand the amount earned, and pause the offer. Preserve evidence of actual capability gaps. | `38.0.5`, `38.0.6`, `38.0.7`, `38.0.11` | `verify-phase38-storefront-ux`, `verify-phase38-orders-recovery` | `docs/phase-38/release-evidence-ledger.md#j01-j08` | Marketplace & Creator Lead + Independent Reviewer | Non-example custom service created, dry-run, previewed, published in test workspace, discovered & purchased by separate buyer profile, earnings visible, offer pausable; capability gaps recorded honestly. |
| **`J08`** | **Control the desktop wallet** — Start locked. Locate a pending request, inspect it, decline or approve once, pause requests, and quit. Verify lock on sleep and restart. Exercise the ordinary window when no tray is available. Record operating-system coverage separately. | `38.0.8`, `38.0.9`, `38.0.11` | `cargo test` (`apps/desktop/src-tauri`), `verify-phase38-matrix-and-a11y` | `docs/phase-38/release-evidence-ledger.md#j01-j08` | Desktop Rust/Tauri Lead + Owner OS Verification | Starts locked; pending request inspected & single-op decided; pause & quit clear; re-locks on sleep/restart; trayless ordinary window works; Windows/macOS/Linux recorded separately. |

### How to Score (`J01`–`J08`)

- **Human usability threshold (proposed):** At least **9 of 10** first-time participants complete each applicable web journey unaided, including participants unfamiliar with crypto wallets and `x402`. Use prepared synthetic test accounts and test funds. Record each journey's **numerator, denominator, completion time, first wrong turn, and assistance required**. Report small or incomplete samples explicitly as `pending`.
- **Zero-tolerance safety gates:** Require **zero** duplicate charges, unintended executions, unauthorized disclosures, unintended spending grants, or destructive restore failures. Any single failure blocks release readiness.
- **Strict evidence separation:** Automated end-to-end runs and human observation runs must occupy **separate evidence columns** — never infer human comprehension or usability success from an automated script or offline prototype.
- **Responsive, accessibility, and mobile coverage:** Verify narrow mobile, tablet, meeting laptop, and desktop viewports (`320`, `390`, `768`, `1366`, and `1440` CSS pixels), keyboard-only operation, `200%` zoom, screen-reader status announcements, and real mobile wallet return where available. Record exact device and browser versions. Preserve existing owner-deferred hardware gates (`W01`–`W15`).
- **Honest gap reporting:** Execute all feasible verification autonomously and report unavailable human, device, or partner checks explicitly to the owner for a release decision.

## 6. Preserved Physical Acceptance Suite (`W01–W15`)

All `W01–W15` physical acceptance packages remain preserved verbatim from [docs/phase-37/windows-learning-acceptance.md](../phase-37/windows-learning-acceptance.md). None are marked passed by automated Phase 38 CI checks. Track current status in [release-evidence-ledger.md](release-evidence-ledger.md).
