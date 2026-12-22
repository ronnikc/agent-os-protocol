<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 38 | Agent Wallet, Commerce UX & Interoperability

**Start here** · [Architecture](architecture.md) · [Execution order](execution.md) · [UX & Design System](ux-and-design-system.md) · [Security & Threat Model](security-and-threat-model.md) · [Acceptance & Testing](acceptance-and-testing.md) · [Release Evidence Ledger](release-evidence-ledger.md) · [Codex Handover](codex-handover.md)

**Target release:** `v6.1.0` (repository version remains `6.0.0` throughout Phase 38 implementation; versioning, tagging, publication, and announcement occur only after Codex independent review, final fix sprint, and explicit owner authorization).

Phase 38 turns the post-`v6.0.0` Experience Plan and interactive Experience Lab prototype into production Web Wallet, Storefront (`/launch/`, `/marketplace/`, `/services/`), Shared Orders & Delivery Recovery, Native Tauri Desktop Agent Wallet, and Fizzl Pay + Forge interoperability implementations.

## Sprint Roadmap (`38.0.0` – `38.0.12`)

| Sprint | Deliverable | Primary Surfaces | Status |
|---|---|---|---|
| [38.0.0](sprint-38.0.0.md) | Architecture, shared design system and existing implementation audit | Shared CSS tokens, shell, CSP parity, audit | Merged (`#753`) |
| [38.0.1](sprint-38.0.1.md) | Standalone wallet entry and guided Launch integration | `wallet.agent-os-protocol.com`, `/launch/` bridge | Merged (`#759`) |
| [38.0.2](sprint-38.0.2.md) | Passphrase, backup, verification and recovery redesign | `apps/wallet-signer/public/{index.html,app.js,wallet-core.js}` | Merged (`#759`) |
| [38.0.3](sprint-38.0.3.md) | Multiple named wallets, account switching and wallet management | IndexedDB multi-wallet store, cross-tab grants | Merged (`#759`) |
| [38.0.4](sprint-38.0.4.md) | Complete `/launch/` onboarding redesign | `apps/website/launch/` | Merged (`#761`) |
| [38.0.5](sprint-38.0.5.md) | Complete `/marketplace/` discovery and creator experience | `apps/website/marketplace/` | Merged (`#761`) |
| [38.0.6](sprint-38.0.6.md) | Complete `/services/` catalog, preview and checkout redesign | `apps/website/services/`, shared checkout | Merged (`#761`) |
| [38.0.7](sprint-38.0.7.md) | Shared Orders, payment status and delivery recovery | Shared Orders client + Lobby/Commerce recovery | Merged (`#761`) |
| [38.0.8](sprint-38.0.8.md) | Native desktop Agent Wallet and system tray integration | `apps/desktop/` (Tauri v2 lightweight wallet mode) | Merged (`#762`) |
| [38.0.9](sprint-38.0.9.md) | Device authentication, secure local signing and approval lifecycle | OS keychain, biometric unlock, private approval window | Merged (`#762`) |
| [38.0.10](sprint-38.0.10.md) | Fizzl Pay sponsored x402 compatibility adapter and Forge integration | `packages/concordium-commerce/`, `agent-os/scripts/pay-cli.ts` | Implemented (`feat/phase-38-fizzl-a11y-handover-10-12-pr`) |
| [38.0.11](sprint-38.0.11.md) | Cross-platform, mobile, accessibility and interrupted-payment testing | Automated matrix, WCAG 2.1 AA, fault injection | Implemented (`feat/phase-38-fizzl-a11y-handover-10-12-pr`) |
| [38.0.12](sprint-38.0.12.md) | Security hardening, migration, documentation and release readiness | Upgrade verification, screenshots, Codex handover | Implemented (`feat/phase-38-fizzl-a11y-handover-10-12-pr`) |

## Non-Negotiable Product & Architecture Invariants

1. **Standalone Web Wallet Entry:** Opening `wallet.agent-os-protocol.com` directly presents a complete, guided experience (First Visit vs Returning Local Mode), with fixed trusted Launch handoff, popup-blocked recovery, and mobile tab resume.
2. **Three Distinct Credentials:** Main owner wallet proves agent ownership; vault passphrase unlocks the local encrypted copy; device authentication releases access on enrolled devices. **None alone authorizes a transfer.**
3. **Non-Destructive Multi-Wallet Management:** Multiple named wallets live side-by-side in IndexedDB without overwriting `primary_v1` destructively. Full-match verification (network, owner, dedicated account, key, recovery mode, on-chain authority) governs switches; failed restores leave active wallet and grants untouched.
4. **Backward-Compatible Encrypted Backups:** Preserve full compatibility with existing `agent-os-isolated-web-wallet/v1` `.aos-vault.json` files. Legacy `backupVerified: false` exports are verified locally by exact SHA-256 content hash without mutating the exported file or weakening verification.
5. **Lightweight Native Desktop Wallet:** Built on existing Tauri v2 (`apps/desktop/src-tauri/`), providing Windows system tray, macOS menu bar, and Linux status menu plus normal window/keyboard access. Independent lightweight wallet mode, opt-in start-locked-at-login, signing locked by default, private single-operation approval window, and architecture prepared for a standalone lightweight wallet installer.
6. **Browse-Only & `$0` Automatic Spend Defaults:** All four surfaces default to `Browse only` (`$0` automatic spending). Pricing, network fee ceiling, sponsor identity, quote expiry, and maximum total expenditure are shown explicitly before confirmation.
7. **Never Auto-Resubmit Uncertain Payments:** Apply signer-recovery lessons from live Concordium validation: validate/unlock both signers before either signs, persist pre-dispatch journal entries atomically, hold uncertain attempts, and provide buyer-only authenticated recovery of original delivered bytes (`0 CCD` additional cost, sponsor denied `404`, missing artifact `202` hold).
8. **External x402 Interoperability & Untrusted Skills:** Fizzl Pay (`POST https://buy.fizzl.eu/v1/pay`) and Forge (`https://forge.fizzl.eu`) integrate through a narrow, allowlisted external x402 provider adapter. Tool selection instructions (such as an external open-source `SKILL.md`) remain strictly separated from payment authorization and Spend Control.
9. **Apache-2.0 & Backward Compatibility:** Preserve Apache-2.0 licensing across all repository code and maintain backward compatibility with `v6.0.0` backups, ledgers, and APIs.

## Boundaries & Preserved Workstreams

- **Draft PR `#647` (Frozen Conformance Baseline):** [Draft PR #647](https://github.com/ronnikc/agent-os-protocol/pull/647) (`x402-foundation/x402#4774`) remains untouched — do not merge, close, or modify it during Phase 38. Its live Concordium validation findings inform Phase 38 production changes landed through separate Phase 38 PRs. First-party validation and independent reproduction remain clearly distinguished.
- **Separate Operational Security Workstream:** Any production key-rotation runbook covering external operational deployments is maintained **privately outside this public repository** and outside the release pipeline. No production rotation, credential change, or irreversible operational action occurs without explicit owner authorization.
- **Owner-Dependent Signing & Distribution Credentials:** Windows Authenticode code signing, Apple Developer enrollment, macOS notarization, and signed Tauri updater credentials remain explicitly tracked as owner-dependent work in the [Release Evidence Ledger](release-evidence-ledger.md).
- **Physical Acceptance Suite (`W01–W15`):** Outstanding `W01–W15` observations carried forward from [Phase 37](../phase-37/windows-learning-acceptance.md) remain preserved and tracked separately from automated CI results.
- **No Unapproved External Spend or Comms:** No Mainnet expenditure and no external partner outreach occur during Phase 38 implementation without separate explicit owner authorization.

## Verification Commands

```bash
# Gate -2 structural lint for Phase 38 sprint specifications
bash agent-os/scripts/lint-sprint-spec.sh docs/phase-38/sprint-38.*.md

# Documentation and prompt integrity
npm run verify-prompt-and-readme

# Full workspace regression verification (each implementation sprint wires new suites here)
npm run verify-all
```
