<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 38 | Execution Order & Release Gates

[Phase overview](README.md) · [Architecture](architecture.md) · [Acceptance & Testing](acceptance-and-testing.md) · [Release Evidence Ledger](release-evidence-ledger.md)

## 1. Execution Sequence

Phase 38 runs sequentially on top of `main` (`v6.0.0` codebase, starting at `dc074e9c`). Complete one focused PR per sprint, pass all required CI checks and visual comparisons against the Experience Lab, merge to `main`, and update `release-evidence-ledger.md` before beginning the next sprint.

| Order | Branch / PR Scope | Deliverable | Gate Before Next |
|---|---|---|---|
| 0 | `docs/phase-38-plan` | Complete `docs/phase-38/` planning suite | Gate -2 lint (`13/13`), hygiene check, green CI, merged |
| 1 | `feat/phase-38-0-0-design-system` | [Sprint 38.0.0](sprint-38.0.0.md) | Shared tokens/shell, CSP parity check, green CI, merged |
| 2 | `feat/phase-38-0-1-wallet-entry` | [Sprint 38.0.1](sprint-38.0.1.md) | Standalone wallet entry + Launch bridge tests, screenshots, merged |
| 3 | `feat/phase-38-0-2-passphrase-backup` | [Sprint 38.0.2](sprint-38.0.2.md) | Single-purpose unlock, 1-file verify, legacy migration tests, merged |
| 4 | `feat/phase-38-0-3-multi-wallet` | [Sprint 38.0.3](sprint-38.0.3.md) | Multi-wallet IDB v2, staged switch, cross-tab revocation, merged |
| 5 | `feat/phase-38-0-4-launch-redesign` | [Sprint 38.0.4](sprint-38.0.4.md) | `/launch/` redesign, Browse-Only `$0`, screenshots, merged |
| 6 | `feat/phase-38-0-5-marketplace-creator` | [Sprint 38.0.5](sprint-38.0.5.md) | `/marketplace/` discovery + 4-step Creator dry run, screenshots, merged |
| 7 | `feat/phase-38-0-6-services-checkout` | [Sprint 38.0.6](sprint-38.0.6.md) | `/services/` catalog, preview, checkout review, mobile draft, merged |
| 8 | `feat/phase-38-0-7-shared-orders-recovery` | [Sprint 38.0.7](sprint-38.0.7.md) | Shared Orders across 4 surfaces, `0 CCD` recovery, `404`/`202`, merged |
| 9 | `feat/phase-38-0-8-desktop-wallet-tray` | [Sprint 38.0.8](sprint-38.0.8.md) | Tauri lightweight wallet mode, tray/menu bar, pause/quit, merged |
| 10 | `feat/phase-38-0-9-desktop-auth-approval` | [Sprint 38.0.9](sprint-38.0.9.md) | Device auth, private approval window, re-lock, migration, merged |
| 11 | `feat/phase-38-0-10-fizzl-forge-adapter` | [Sprint 38.0.10](sprint-38.0.10.md) | External x402 adapter, Fizzl Pay + Forge fixture, mock tests, merged |
| 12 | `test/phase-38-0-11-matrix-a11y-faults` | [Sprint 38.0.11](sprint-38.0.11.md) | Cross-platform, mobile, WCAG 2.1 AA, interrupted-payment suite, merged |
| 13 | `chore/phase-38-0-12-hardening-handover` | [Sprint 38.0.12](sprint-38.0.12.md) | Security hardening, `v6.0.0` migration check, Codex handover |

## 2. Mandatory Per-Sprint PR Checklist

Every implementation PR must include:
- Exact sprint identifier, base commit SHA, and head commit SHA.
- Explicit list of trust boundaries touched and state/storage migration impact.
- Functional regression tests (wired into `npm run verify-all` or `cargo test`) with negative controls.
- Visual verification of actual rendered interfaces against the Experience Lab at desktop (`1280×900`) and mobile (`390×844`) where UI changes occur.
- Updated row in [release-evidence-ledger.md](release-evidence-ledger.md) distinguishing `automated`, `simulated`, `physically_tested`, and `independently_verified` evidence.
- Confirmation that root `package.json` version remains `6.0.0`, Apache-2.0 headers are present, and Draft PR `#647` is untouched.
- Clean green GitHub CI across all required jobs before merging.

## 3. Version Freeze & Final Release Boundary

- **Version freeze:** Root `package.json`, workspace packages, and `apps/desktop/src-tauri/tauri.conf.json` stay at `6.0.0` throughout Sprints `38.0.0`–`38.0.12`.
- **Stop before release:** After Sprint `38.0.12` merges, **STOP** before versioning, tagging, publishing, or announcing `v6.1.0`. Deliver the complete handover package:
  1. Complete sprint and PR inventory.
  2. Final CI results and commit references.
  3. Before-and-after desktop (`1280×900`) and mobile (`390×844`) screenshots.
  4. Security and migration assessment.
  5. Remaining external dependencies (including Fizzl Pay items for Frits and owner-dependent signing/notarization/updater credentials).
  6. Updated release-evidence ledger including `W01–W15` physical acceptance status.
  7. Handover brief for Codex's independent review and final fix sprint.

## 4. Owner-Dependent Items & External Dependencies

The following remain explicitly outside automated CI and must never be claimed as complete until verified with owner-supplied credentials or hardware:
- Windows Authenticode code-signing certificate and timestamp verification.
- Apple Developer Program enrollment and macOS Developer ID signing certificate.
- macOS notarization and Gatekeeper stapling.
- Signed Tauri updater Ed25519 keypair and pinned public key distribution.
- Outstanding `W01–W15` physical acceptance checks ([Phase 37 Windows acceptance](../phase-37/windows-learning-acceptance.md)).
- Any live Mainnet expenditure (including any future joint Fizzl Pay + Forge Mainnet transaction) or external partner outreach (owner handles communication with Frits directly).
- Private operational security key-rotation workstream (maintained outside this public repository).
