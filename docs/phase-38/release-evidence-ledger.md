<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 38 | Release Evidence Ledger (`v6.1.0` Target)

**Current Repository Version:** `6.0.0` (frozen throughout Phase 38 implementation)  
**Target Release:** `v6.1.0` (STOP before versioning, tagging, publishing, or announcing — awaiting Codex independent review, final fix sprint, and explicit owner authorization)  
**Permanent UX Standard:** [docs/ux-standard.md](../ux-standard.md) · [Root Design System](../../DESIGN.md)  
**Draft PR #647 Status:** Frozen / untouched (`d6fddc2ebd65b60bd242dd3752343a28d8101f9b`, `isDraft: true`, Testnet 7/7 + Mainnet 7/7 preserved separately as independent conformance baseline)  
**License:** Apache-2.0

## 1. Evidence Level Taxonomy

| Level | Meaning |
|---|---|
| `automated` | Verified by deterministic CI/unit/integration test suites in this repository |
| `simulated` | Verified against controlled local doubles, mocks, or prototype fixtures |
| `physically_tested` | Observed on real target hardware, OS, or physical mobile wallet |
| `independently_verified` | Independently reproduced or reviewed by Codex / external witness |
| `pending_owner` | Requires owner credentials, hardware, signing keys, or external authorization |
| `deferred_owner` | Explicitly deferred by owner decision (see `W01–W13`) |

## 2. Phase 38 Sprint Inventory

| Sprint | Title | PR / Commit | Status | Evidence Level | Verification Suites | Notes |
|---|---|---|---|---|---|---|
| `Plan` | Phase 38 planning suite | PR `#752` (`7979b0c3`) | Merged | `automated` (docs lint + 7/7 CI) | `lint-sprint-spec.sh`, `verify-prompt-and-readme` | Prototype & before-baseline screenshots captured |
| `38.0.0` | Architecture, shared design system & audit | PR `#753` (`8f8a307a`) | Merged | `automated` (7/7 CI) | `verify-phase38-design-system` | Byte-synced zero-CDN wallet CSS + `surface-shell.js` |
| `Hotfix` | Hosted `/panel` entry canonicalization & startup recovery (6.2.0 Priority 1) | PR `#754` (`b0ab0f97`) | Merged | `automated` + clean-browser local (7/7 CI) | `verify-hosted-panel-parity`, clean-browser `/panel` + `/panel/` | Public post-deploy check pending deployment |
| `UX Std` | Permanent UX Standard & `J01`–`J08` acceptance matrix | `docs/ux-standard-and-phase38-acceptance` | In progress | `automated` (docs/launch) | `verify-launch`, `verify-prompt-and-readme` | Adds `docs/ux-standard.md`, PR template, `J01`–`J08` |
| `38.0.1` | Standalone wallet entry & Launch integration | — | Planned | Pending | `verify-phase38-wallet-entry` | Desktop + mobile screenshots vs Lab |
| `38.0.2` | Passphrase, backup, verification & recovery | — | Planned | Pending | `verify-phase38-backup-recovery` | Non-mutating legacy `backupVerified: false` check |
| `38.0.3` | Multiple named wallets & account switching | — | Planned | Pending | `verify-phase38-multi-wallet` | IDB v1 -> v2 migration + cross-tab revocation |
| `38.0.4` | Complete `/launch/` onboarding redesign | — | Planned | Pending | `verify-phase38-storefront-ux` | Desktop + mobile screenshots vs Lab |
| `38.0.5` | Complete `/marketplace/` discovery & creator | — | Planned | Pending | `verify-phase38-storefront-ux` | 4-step Creator dry run disconnected |
| `38.0.6` | Complete `/services/` catalog, preview & checkout | — | Planned | Pending | `verify-phase38-storefront-ux` | Includes Fizzl Pay pilot card |
| `38.0.7` | Shared Orders, payment status & delivery recovery | — | Planned | Pending | `verify-phase38-orders-recovery` | `0 CCD` recovery, `404` sponsor deny, `202` hold |
| `38.0.8` | Native desktop Agent Wallet & system tray | — | Planned | Pending | `cargo test` (`apps/desktop/src-tauri`) | `--wallet-only` mode, tray/menu bar |
| `38.0.9` | Device auth, local signing & approval lifecycle | — | Planned | Pending | `cargo test` + migration tests | Single-op approval, re-lock hooks |
| `38.0.10` | Fizzl Pay sponsored x402 & Forge adapter | — | Planned | Pending | `verify-phase38-fizzl-adapter` | Zero Mainnet spend; mocks only |
| `38.0.11` | Cross-platform, mobile, a11y & interrupted payments | — | Planned | Pending | `verify-phase38-matrix-and-a11y` | WCAG 2.1 AA + fault matrix |
| `38.0.12` | Security hardening, migration, docs & handover | — | Planned | Pending | `verify-all` + full handover | Stops before `v6.1.0` version/tag |

## 3. Owner-Dependent Signing, Distribution & Hardware Credentials

| Item | Status | Current Limitation | Owner Action Needed |
|---|---|---|---|
| Windows Authenticode code signing | `pending_owner` | Unsigned installers trigger SmartScreen warnings | Supply EV/OV signing cert & CI secrets |
| Apple Developer enrollment | `pending_owner` | macOS builds use ad-hoc signing only | Enroll & provision Developer ID cert |
| macOS notarization & stapling | `pending_owner` | Unnotarized `.dmg`/`.app` shows Gatekeeper "damaged" alert | Supply notary API credentials post-enrollment |
| Signed Tauri updater credentials | `pending_owner` | Unsigned updater metadata; verified auto-updates unavailable | Generate Ed25519 updater keypair & pin pubkey |

## 4. Fizzl Pay + Forge External Dependencies (Owner-Handled Comms)

| Item | Status | Notes |
|---|---|---|
| Sandbox / redacted `POST /v1/pay` exchange | `pending_owner` | Owner coordinates with Frits (`@Fizzl13`); do not contact independently |
| Exact request/response schema & payment proof format | `pending_owner` | Validate adapter fixture against confirmed schema |
| Fee sponsorship ceiling & quote expiry behavior | `pending_owner` | Required before any live Mainnet dry run |
| Duplicate-ID & lost-response lookup rights | `pending_owner` | Required for cross-network delivery recovery verification |
| Forthcoming open-source `SKILL.md` | `pending_owner` | Treated strictly as untrusted tool-selection guidance |
| Joint live Mainnet transaction | `pending_owner` | Explicitly unauthorized until separate owner sign-off |

## 5. Preserved Physical Acceptance Matrix (`W01–W15`)

Carried forward verbatim from [docs/phase-37/v6-release-evidence-ledger.md](../phase-37/v6-release-evidence-ledger.md):

| Package | Scope | Status | Evidence Note |
|---|---|---|---|
| `W01`–`W13` | Windows laptop learning, Forge, training, trial & private service run | `deferred_owner` | Deferred by owner decision (`#727`) on AMD Ryzen AI Max+ / Radeon 8060S / 64 GB RAM |
| `W14` | Second device, form & authenticated MCP, revoke, rotate & recover | `pending_owner` | Separate physical rehearsal gate; live paid delivery remains separate |
| `W15` | Clean & upgraded profiles including W14 | `pending_owner` | Installed profile migration & rollback observations still required |

## 6. First-Time User Acceptance Tracking (`J01`–`J08`) {#j01-j08}

Automated E2E results and moderated human observation results are tracked separately per [acceptance-and-testing.md](acceptance-and-testing.md#5-first-time-user-acceptance-matrix-j01j08) and [docs/ux-standard.md](../ux-standard.md).

| ID | Journey | Sprint(s) | Automated E2E Status | Human Observation (`n/N`, time, first wrong turn, help) | Viewport & A11y (`320/390/768/1366/1440`, kb, `200%`, SR) | Safety Gates (0 dup / 0 leak / 0 destructive) |
|---|---|---|---|---|---|---|
| `J01` | Try something free | `38.0.6`, `38.0.11` | `planned` | `pending` (`0/10` — requires moderated pilot) | `planned` | `pending` |
| `J02` | Create a personal agent | `38.0.4`, `38.0.11` | `planned` | `pending` (`0/10` — requires moderated pilot) | `planned` | `pending` |
| `J03` | Open the wallet directly | `38.0.1`, `38.0.4`, `38.0.11` | `planned` | `pending` (`0/10` — requires moderated pilot + real mobile return) | `planned` | `pending` |
| `J04` | Protect and recover a wallet | `38.0.2`, `38.0.3`, `38.0.11` | `planned` | `pending` (`0/10` — requires moderated pilot) | `planned` | `pending` |
| `J05` | Understand and decline | `38.0.6`, `38.0.10`, `38.0.11` | `planned` | `pending` (`0/10` — requires moderated pilot) | `planned` | `pending` |
| `J06` | Buy once and recover | `38.0.7`, `38.0.11` | `planned` | `pending` (`0/10` — requires moderated pilot on test rail) | `planned` | `pending` |
| `J07` | Publish your own service | `38.0.5`–`38.0.7`, `38.0.11` | `planned` | `pending` (`0/10` — requires moderated pilot) | `planned` | `pending` |
| `J08` | Control the desktop wallet | `38.0.8`, `38.0.9`, `38.0.11` | `planned` (`cargo test`) | `pending` (Win / macOS / Linux recorded separately) | `planned` | `pending` |

## 7. Three Independent Release Gates (`v6.1.0`)

| Gate | Status | Condition |
|---|---|---|
| **1. Codex Independent Review & Fix Sprint** | `not_started` | Begins after Sprint `38.0.12` handover |
| **2. Prepare `v6.1.0` Release PR & Tag/Publish** | `held` | Requires separate explicit owner authorization after Gate 1 |
| **3. Public Announcement** | `held` | Requires verified published artifacts, registries & installers |
