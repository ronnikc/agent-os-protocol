<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 12 Release Evidence (`v2.0.0`)

**Status:** Complete — All 6 Phase 12 sprints (`12.0.0`–`12.5.0`) delivered and verified across Ubuntu (`ubuntu-latest`) and Windows (`windows-latest`), including dual-OS Rust Tauri v2 (`rust-check`) suites.

---

## Delivered Sprints & Pull Requests

| Sprint | Scope | PR | Verification Gate |
| :--- | :--- | :--- | :--- |
| **Spec Pack** | Phase 12 Architecture Spec, Risk & Gaps Register, Sprints `12.0.0`–`12.5.0` | [#402](https://github.com/ronnikc/agent-os-protocol/pull/402) | Dual-OS CI green |
| **12.0.0 (`AO-12A`)** | `@agent-os-protocol/local-wallet` non-custodial BIP-39 24-word vault, `ConcordiumHdWallet`, AES-256-GCM + scrypt, `.ccd-wallet` export/import, Rust OS Keychain sealing (`wallet_seal_unlock_key`), loopback `/api/wallet/*` routes, offline-verifiable Concordium `DecisionReceipt` signing | [#403](https://github.com/ronnikc/agent-os-protocol/pull/403) | `npm run verify-local-wallet` (5/5) + `rust-check` (Ubuntu + Windows) |
| **12.1.0 (`AO-12B`)** | Zero-Chrome Concordium Human ID issuance (`wallet-proxy` `/v1/ip_info`), strict-CSP static fragment relay (`apps/website/wallet-callback.html`) → `agent-os://identity-callback`, zero-PII on-chain account deployment (`revealedAttributes: []`), 24-word identity/account recovery | [#404](https://github.com/ronnikc/agent-os-protocol/pull/404) | `npm run verify-identity-ceremony` (4/4) + `rust-check` (Ubuntu + Windows) |
| **12.2.0 (`AO-12C`)** | Device Passkey (`ES256` + WebAuthn PRF) Concordium cross-binding (`agent-os-passkey-binding-v1`), `.agent-os-recovery.json` 1-tap PRF recovery (+ passphrase fallback), lost-device 24-word Passkey rotation & fail-closed revocation in `DerivedPasskeyRegistry` | [#405](https://github.com/ronnikc/agent-os-protocol/pull/405) | `npm run verify-passkey-ceremony` (5/5) + dual-OS CI |
| **12.3.0 (`AO-12D`)** | 1-click gasless CIS-8004 Agent ID batch minting (`mintAgentIdsWithEmbeddedWallet`), plain-English mandate presets (`read-only`, `workspace-builder`, `commerce-capped`), unified 4-step Zero-Chrome Identity & Wallet Wizard (`#btn-open-identity-wallet` / `agent-os-panel/tabs/identity-wallet.js`) | [#406](https://github.com/ronnikc/agent-os-protocol/pull/406) | `npm run verify-agent-id-flow` (3/3) · `verify-panel-live` (15/15) · `verify-ui` (24/24) |
| **12.4.0 (`AO-12E`)** | Truly self-contained Win/Mac(arm64+x64)/Linux installers with pinned SHA-256-verified bundled Node.js 22 runtime (`scripts/fetch-bundled-node.mjs`, Tauri `externalBin: ["binaries/agent-os-node"]`, Rust `resolve_node_binary()` precedence & unit tests, `release-desktop.yml` + `verify-desktop-rust.yml`) | [#407](https://github.com/ronnikc/agent-os-protocol/pull/407) | `npm run verify-desktop-packaging` (6/6) · `verify-desktop-runtime` (9/9) · `rust-check` (Ubuntu + Windows) |
| **12.5.0 (`AO-12F`)** | Integrated Phase 12 E2E gate (`verify-phase12-e2e`), 4th public standalone SDK (`@agent-os-protocol/local-wallet` in `verify-sdk-packages` & `publish-sdk.yml`), 83rd bundled v1.1.0 skill (`embedded-concordium-wallet-and-passkeys`), 6 upgraded specialist agents, user guide & docs/website sync | [#408](https://github.com/ronnikc/agent-os-protocol/pull/408) | `npm run verify-phase12-e2e` (6/6) · `verify-sdk-packages` (3/3, 4 SDKs) · `verify-ui` (24/24) · `verify-launch` (58/58) |

---

## Security & Non-Custodial Invariants Verified

1. **Zero Plaintext Secret Leakage:** Verified across disk vaults (`wallet.vault.json`), portable `.ccd-wallet` backups, `.agent-os-recovery.json` envelopes, `/api/wallet/status` JSON, and `.agent-os-audit.json` Governance Audit Bundles.
2. **Fail-Closed Signing Confirmation:** Single-use confirmation tokens required for every message, `DecisionReceipt`, transaction, and Agent ID mint signature; replay and missing tokens fail closed.
3. **Strict Callback SSRF & CSP Hardening:** `wallet-callback.html` (`default-src 'none'`), `parseIdentityCallbackUrl()`, and Rust `parse_identity_callback_deep_link()` reject `javascript:`, `file:`, private/metadata IPs (`169.254.169.254`), and non-HTTPS hosts.
4. **Fail-Closed Lost-Device Passkey Revocation:** `rotatePasskeyAfterSeedRecovery()` revokes compromised device credentials in `DerivedPasskeyRegistry` so stale attestations immediately fail verification.
5. **Fail-Closed Bundled Node.js 22 Checksum Gate:** `scripts/fetch-bundled-node.mjs` verifies exact SHA-256 digests against official `nodejs.org` `SHASUMS256.txt` before extracting `agent-os-node` (avoiding Linux `/usr/bin/node` `.deb` collisions).
6. **Public Standalone SDK Verification:** All 4 public SDKs (`@agent-os-protocol/protocol-core`, `@agent-os-protocol/lobby-client`, `@agent-os-protocol/concordium-commerce`, `@agent-os-protocol/local-wallet`) pass compiled ESM + `.d.ts` Node import and `npm pack --dry-run` checks.
