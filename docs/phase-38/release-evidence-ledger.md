<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 38 | Release Evidence Ledger (`v6.1.0` Target)

- **Current Repository Version:** `6.0.0` (frozen throughout Phase 38 implementation — verified across root `package.json`, workspace packages, `apps/desktop/src-tauri/Cargo.toml`, and `apps/desktop/src-tauri/tauri.conf.json`)
- **Target Release:** `v6.1.0` (**STOPPED strictly before versioning, tagging, publishing, or announcing** — awaiting Astra / Codex independent review, final fix sprint, and explicit owner authorization)
- **Permanent UX Standard:** [docs/ux-standard.md](../ux-standard.md) · [Root Design System](../../DESIGN.md)
- **Draft PR #647 Status:** Frozen / untouched (`isDraft: true`, `state: OPEN`, Testnet 7/7 + Mainnet 7/7 preserved separately as independent conformance baseline)
- **License:** Apache-2.0

## 1. Evidence Level Taxonomy

| Level | Meaning |
|---|---|
| `automated` | Verified by deterministic CI/unit/integration test suites in this repository |
| `simulated` | Verified against controlled local doubles, mocks, or prototype fixtures |
| `physically_tested` | Observed on real target hardware, OS, or physical mobile wallet |
| `independently_verified` | Independently reproduced or reviewed by Astra / Codex / external witness |
| `pending_owner` | Requires owner credentials, hardware, signing keys, or external authorization |
| `deferred_owner` | Explicitly deferred by owner decision (see `W01–W13`) |

## 2. Phase 38 Sprint Inventory

| Sprint | Title | PR / Branch | Status | Evidence Level | Verification Suites | Notes |
|---|---|---|---|---|---|---|
| `Plan` | Phase 38 planning suite | PR `#752` (`7979b0c3`) | Merged | `automated` (7/7 CI) | `lint-sprint-spec.sh`, `verify-prompt-and-readme` | Gate -2 lint passed |
| `38.0.0` | Architecture, shared design system & audit | PR `#753` (`8f8a307a`) | Merged | `automated` (7/7 CI) | `verify-phase38-design-system` | Byte-synced zero-CDN wallet CSS + `surface-shell.js` |
| `Hotfix` | Hosted `/panel` entry canonicalization & startup recovery | PR `#754` (`b0ab0f97`) | Merged | `automated` + local clean-browser (7/7 CI) | `verify-hosted-panel-parity` | Deployed live via `Deploy sites` (`51101536512`, `51108527903`) |
| `UX Std` | Permanent UX Standard & `J01`–`J08` acceptance matrix | PR `#755` (`8f9e357f`) | Merged | `automated` (7/7 CI) | `verify-launch`, `verify-prompt-and-readme` | Added `docs/ux-standard.md`, PR template, `J01`–`J08` |
| `38.0.1` | Standalone wallet entry & Launch integration | PR `#759` (`e7e547da`) | Merged | `automated` + real Chromium (`1280`/`390`/`320px`, 7/7 CI) | `verify-phase38-wallet-entry` | Standalone First Visit / Returning entry, popup & mobile resume; live deployed (`51101536512`) |
| `38.0.2` | Passphrase, backup, verification & recovery | PR `#759` (`e7e547da`) | Merged | `automated` + real Chromium (7/7 CI) | `verify-phase38-backup-recovery` | 1-field unlock, non-mutating raw-byte/BOM SHA-256 verify, pending authority vs full check, `threshold===1` |
| `38.0.3` | Multiple named wallets & account switching | PR `#759` (`e7e547da`) | Merged | `automated` + real Chromium (7/7 CI) | `verify-phase38-multi-wallet` | IDB v1 → v2 atomic single-tx migration, real UI add/rename/backup/remove, staged switch, cross-tab revocation, J04 regression suite (28/28) |
| `38.0.4` | Complete `/launch/` onboarding redesign | PR `#761` (`fc133473`) | Merged | `automated` + real Chromium (`1280`/`390`/`320px`, 7/7 CI) | `verify-phase38-storefront-ux` | 4-tile goal hub, Browse-Only `$0`, live DOM mount, secret-free resume; live deployed (`51108527903`) |
| `38.0.5` | Complete `/marketplace/` discovery & creator | PR `#761` (`fc133473`) | Merged | `automated` + real Chromium (7/7 CI) | `verify-phase38-storefront-ux` | Disconnected 4-step Creator dry run (`$0 / 0 network calls`), canonical CSS parity gate & `R-23` unwrap |
| `38.0.6` | Complete `/services/` catalog, preview & checkout | PR `#761` (`fc133473`) | Merged | `automated` + real Chromium (7/7 CI) | `verify-phase38-storefront-ux` | Wallet-free preview (`$0`), 6-field review, double-tap guard, draft retention, Fizzl pilot card |
| `38.0.7` | Shared Orders, payment status & delivery recovery | PR `#761` (`fc133473`) | Merged | `automated` + real Chromium (7/7 CI) | `verify-phase38-orders-recovery` | Orthogonal state machine, dual-signer pre-check, pre-dispatch journal, `0 CCD` recovery, real Lobby `404` sponsor deny & `202` hold |
| `38.0.8` | Native desktop Agent Wallet & system tray | PR `#762` (`205ba736`) | Merged | `automated` + local clean-browser (9/9 CI incl. Ubuntu & Windows `cargo test`) | `verify-phase38-desktop-migration`, `verify-desktop-shell`, `verify-desktop-packaging`, Rust `cargo test` (`verify-desktop-rust.yml`) | `--wallet-only` skips Workbench sidecar, tray/menu bar, persistent pause-all, `6.0.0` freeze |
| `38.0.9` | Device auth, local signing & approval lifecycle | PR `#762` (`205ba736`) | Merged | `automated` + local clean-browser (9/9 CI incl. Ubuntu & Windows `cargo test`) | `verify-phase38-desktop-migration`, `verify-wallet-pairing`, Rust `cargo test` | `NOTIFICATION_CANNOT_SIGN`, single-op unlock + immediate re-lock, lock/sleep/idle/close/pause/restart hooks, disposable-copy migration |
| `38.0.10` | Fizzl Pay sponsored x402 & Forge adapter | PR `#763` (`cda59778`) | Merged | `automated` + `simulated` (mocks only) | `verify-phase38-fizzl-adapter` | Zero Mainnet spend; `POST /v1/pay` routing, CCD converter fixture, dual-leg receipts, untrusted `SKILL.md` block |
| `38.0.11` | Cross-platform, mobile, a11y & interrupted payments | PR `#763` (`cda59778`) | Merged | `automated` + local clean-browser | `verify-phase38-matrix-and-a11y` | All 9 interrupted-payment cases, 5 breakpoints, WCAG 2.1 AA automated audit, clean-browser desktop/mobile zero-overflow check |
| `38.0.12` | Security hardening, migration, docs & handover | PR `#763` (`cda59778`) | Merged | `automated` | `verify-all`, `typecheck-scripts`, `verify-prompt-and-readme` | Final audit + [codex-handover.md](codex-handover.md); stopped before `v6.1.0` |

## 3. Owner-Dependent Signing, Distribution & Hardware Credentials

| Item | Status | Current Limitation | Owner Action Needed |
|---|---|---|---|
| Windows Authenticode code signing | `pending_owner` | Unsigned installers trigger SmartScreen warnings | Supply EV/OV signing cert & CI secrets |
| Apple Developer enrollment | `pending_owner` | macOS builds use ad-hoc signing only | Enroll & provision Developer ID cert |
| macOS notarization & stapling | `pending_owner` | Unnotarized `.dmg`/`.app` shows Gatekeeper warning | Supply notary API credentials post-enrollment |
| Signed Tauri updater credentials | `pending_owner` | Unsigned updater metadata; verified auto-updates unavailable | Generate Ed25519 updater keypair & pin pubkey |
| Physical Touch ID / Windows Hello hardware sign-off | `pending_owner` | Unit/state-machine tested in Rust; biometric hardware prompt not exercised on CI | Run physical sign-off on Windows Hello & macOS Touch ID devices |

## 4. Fizzl Pay + Forge External Dependencies (Owner-Handled Comms)

**Zero Mainnet expenditure performed and zero independent partner outreach made.** Owner handles all communication with Frits (`@Fizzl13`):

| Item | Status | Notes |
|---|---|---|
| Sandbox / redacted `POST /v1/pay` exchange | `pending_owner` | Validate mocked fixture against real redacted exchange |
| Exact request/response schema & payment proof format | `pending_owner` | Confirm target URL encoding, HTTP method field, headers, payment proof format |
| Fee sponsorship ceiling & quote expiry behavior | `pending_owner` | Confirm energy fee payer and post-expiry finality semantics |
| Duplicate-ID & lost-response lookup rights | `pending_owner` | Confirm idempotent replay vs rejection semantics |
| Forthcoming open-source `SKILL.md` | `pending_owner` | Treated strictly as untrusted advisory tool-selection input when published |
| Joint live Mainnet transaction | `pending_owner` | Explicitly unauthorized until separate owner sign-off |

## 5. Preserved Physical Acceptance Matrix (`W01–W15`)

Carried forward verbatim from [docs/phase-37/v6-release-evidence-ledger.md](../phase-37/v6-release-evidence-ledger.md) — none are marked passed by automated CI:

| Package | Scope | Status | Evidence Note |
|---|---|---|---|
| `W01`–`W13` | Windows laptop learning, Forge, training, trial & private service run | `deferred_owner` | Deferred by owner decision (`#727`) on AMD Ryzen AI Max+ / Radeon 8060S / 64 GB RAM |
| `W14` | Second device, form & authenticated MCP, revoke, rotate & recover | `pending_owner` | Separate physical rehearsal gate; live paid delivery remains separate |
| `W15` | Clean & upgraded profiles including W14 | `pending_owner` | Installed profile migration & rollback observations still required |

## 6. First-Time User Acceptance Tracking (`J01`–`J08`) {#j01-j08}

Automated E2E results and moderated human observation results are strictly separated per [acceptance-and-testing.md](acceptance-and-testing.md#5-first-time-user-acceptance-matrix-j01j08) and [docs/ux-standard.md](../ux-standard.md):

| ID | Journey | Sprint(s) | Automated E2E Status | Human Observation (`n/N`, time, first wrong turn, help) | Viewport & A11y (`1280/390` clean browser + automated WCAG) | Safety Gates (0 dup / 0 leak / 0 destructive) |
|---|---|---|---|---|---|---|
| `J01` | Try something free | `38.0.6`, `38.0.11` | `automated` (`verify-phase38-storefront-ux`, `verify-phase38-matrix-and-a11y`) | `pending_owner` (`0/10` — requires moderated pilot) | `automated` + clean browser `1280×900` & `390×844` (`0` overflow); human SR/`200%` `pending_owner` | `automated` pass (`0` dup / `0` leak) |
| `J02` | Create a personal agent | `38.0.4`, `38.0.11` | `automated` (`verify-phase38-storefront-ux`) | `pending_owner` (`0/10` — requires moderated pilot) | `automated` + clean browser `1280×900` & `390×844` (`0` overflow); human SR/`200%` `pending_owner` | `automated` pass (`$0` Browse-Only default) |
| `J03` | Open the wallet directly | `38.0.1`, `38.0.4`, `38.0.11` | `automated` (`verify-phase38-wallet-entry`, `verify-phase38-matrix-and-a11y`) | `pending_owner` (`0/10` — requires moderated pilot + real mobile wallet return) | `automated` + clean browser `1280×900` & `390×844` (`0` overflow); human SR/`200%` `pending_owner` | `automated` pass (origin/nonce/expiry fail-closed) |
| `J04` | Protect and recover a wallet | `38.0.2`, `38.0.3`, `38.0.11` | `automated` (`verify-phase38-backup-recovery`, `verify-phase38-multi-wallet`) | `pending_owner` (`0/10` — requires moderated pilot) | `automated` (1-field unlock, `current-password`); human SR `pending_owner` | `automated` pass (`0` destructive overwrites) |
| `J05` | Understand and decline | `38.0.6`, `38.0.10`, `38.0.11` | `automated` (`verify-phase38-storefront-ux`, `verify-phase38-fizzl-adapter`) | `pending_owner` (`0/10` — requires moderated pilot) | `automated` + clean browser `1280×900` & `390×844` (`0` overflow) | `automated` pass (`0` charge on decline / term drift) |
| `J06` | Buy once and recover | `38.0.7`, `38.0.11` | `automated` (`verify-phase38-orders-recovery`, `verify-phase38-matrix-and-a11y`) | `pending_owner` (`0/10` — requires moderated pilot on test rail) | `automated` + clean browser `1280×900` & `390×844` (`0` overflow) | `automated` pass (`0` dup broadcast, `0 CCD` buyer recovery, `404` sponsor deny, `202` hold) |
| `J07` | Publish your own service | `38.0.5`–`38.0.7`, `38.0.11` | `automated` (`verify-phase38-storefront-ux`, `verify-phase38-orders-recovery`) | `pending_owner` (`0/10` — requires moderated pilot) | `automated` + clean browser `1280×900` & `390×844` (`0` overflow) | `automated` pass (disconnected Creator dry run) |
| `J08` | Control the desktop wallet | `38.0.8`, `38.0.9`, `38.0.11` | `automated` (`verify-phase38-desktop-migration`, Rust `cargo test` in CI) | `pending_owner` (Win / macOS / Linux physical desktop checks recorded separately) | `automated` + clean browser `1280×900` preview (`wallet.html`, `approval.html`, `0` overflow, safe focus + `Escape`) | `automated` pass (`NOTIFICATION_CANNOT_SIGN`, single-op re-lock, no raw key IPC) |

### Independent review evidence for [#764](https://github.com/ronnikc/agent-os-protocol/pull/764)

The reviewer checked merges #759, #761, #762 and #763 against `cda59778`. All 30 source PR jobs passed. The Website, Lobby and isolated Wallet reported that revision before the fixes. The [PR checks](https://github.com/ronnikc/agent-os-protocol/pull/764/checks) record the exact candidate workflow results.

| Journey | Independent exercise | Limits |
|---|---|---|
| J01–J03 | Chromium 158 rendered the service sample without payment, restored the agent name and instructions with a zero limit, and returned from a blocked popup and expired handoff. | Disposable browser profiles. No live mobile wallet approval. |
| J04 | Chromium migrated disposable IndexedDB wallets, restored the original backup bytes, and repeated Verify and unlock after reload. An unavailable account service kept authority pending until a successful check. | Synthetic keys and controlled account responses. |
| J05–J06 | The real browser checkout stopped on Escape, expiry and increased CCD fee. A dropped reply after one simulated transfer and one provider invocation blocked repurchase. Marketplace retrieved the original bytes. A delayed or changed result did not download. The buyer checks receipt identifiers, payer, network, transaction and output digest on delivery and recovery. | Controlled CCD rail and intercepted network responses. The browser wallet determines the final network fee. It supplies the hash after sending, so this path records the reference first. The dedicated signer journals the deterministic hash before broadcast. |
| J07 | Separate Chromium seller and buyer profiles exercised a custom mobile accessibility report from Creator through Seller Studio, discovery, checkout, one receipt, 1.20 CCD of simulated earnings and pause. | Controlled catalog, settlement and publisher endpoints. No public listing, trained-model evaluation or Mainnet funds. Allowed actions in a description do not replace an enforced runtime policy. |
| J08 | Exercised desktop controllers with an IPC fixture, including pause, resume, review, Escape, a single decision and quit. Rust tests cover the application state, restart persistence and pinned terms. | Native device authentication and installed OS behavior remain owner checks. A local decision is separate from a submitted transfer. |

The visual archive pairs the baseline and fixes at 1280×900 and 390×844 for Launch, Marketplace, Services, Orders, isolated Wallet, desktop Wallet and private review. Additional width checks covered 320, 375, 640, 762, 768, 930, 1366 and 1440 CSS pixels. Browser measurements and markup tests do not certify WCAG conformance or replace human assistive technology testing.

The Services page shows an offline Forge quote example with separate conversion input and illustrative call price. Fizzl Pay stays a quote-only CLI pilot. Status, resume and recovery inspect the local journal without resubmission. Tests use mock responses and require the original first-leg transaction and a second-leg reference before recording delivery. Partner schema confirmation, human testing, W01–W15 and platform signing retain their separate evidence requirements above.

## 7. Three Independent Release Gates (`v6.1.0`)

| Gate | Status | Condition |
|---|---|---|
| **1. Astra / Codex Independent Review & Fix Sprint** | [#764](https://github.com/ronnikc/agent-os-protocol/pull/764) | Completion requires green checks on the reviewed head and independent reviewer merge |
| **2. Prepare `v6.1.0` Release PR & Tag/Publish** | `held` | Strictly halted — requires Gate 1 completion and separate explicit owner authorization |
| **3. Public Announcement** | `held` | Strictly halted — requires verified published artifacts, registries & installers |
