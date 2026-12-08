<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 13 Release Evidence (`v2.1.0`)

**Status:** Complete — All 6 Phase 13 sprints (`13.0.0`–`13.5.0`) delivered and verified across Ubuntu (`ubuntu-latest`) and Windows (`windows-latest`).

---

## Delivered Sprints & Pull Requests

| Sprint | Scope | PR | Verification Gate |
| :--- | :--- | :--- | :--- |
| **Spec Pack** | Phase 13 Architecture Spec, Risk & Gaps Register, Sprints `13.0.0`–`13.5.0` | [#411](https://github.com/ronnikc/agent-os-protocol/pull/411) | Dual-OS CI green |
| **13.0.0 (`AO-13A`)** | Live Concordium Mainnet/Testnet gRPC-Web & `wallet-proxy` transport (`packages/local-wallet/src/network-client.ts`), `/v1/global`, CCD+PLT balances, Testnet-only faucet (`TESTNET_ONLY` fail-closed on Mainnet), SSRF-validated gasless CIS-8004 sponsor transport, `/api/wallet/balances` & `/api/wallet/faucet` | [#414](https://github.com/ronnikc/agent-os-protocol/pull/414) | `npm run verify-live-wallet-transport` (4/4) · `verify-local-wallet` (5/5) · `verify-identity-ceremony` (4/4) |
| **13.1.0 (`AO-13B`)** | Configurable Multi-Wallet Signing (`SigningProviderPreference`: `auto` \| `embedded-wallet` \| `passkey` \| `chrome-wallet` \| `walletconnect`), unified in-app confirmation modal (`window.agentOsSignDecision`) with automatic Chrome Wallet (`/wallet-handoff`) fallback when no local wallet is configured, Remote Lobby `#remote-signer-provider` Chrome default | [#415](https://github.com/ronnikc/agent-os-protocol/pull/415) | `npm run verify-in-app-signing` (4/4) · `verify-panel-live` (15/15) · `verify-ui` (24/24) |
| **13.2.0 (`AO-13C`)** | Desktop Rust OS Keychain auto-seal/unseal wiring (`/api/wallet/keychain/export-key`, `/api/wallet/unlock-with-key`), optional WalletConnect v2 Mobile QR pairing (`WalletConnectPairingBridge`), multi-account Concordium HD derivation & switching | [#416](https://github.com/ronnikc/agent-os-protocol/pull/416) | `npm run verify-wallet-pairing` (3/3) · `verify-in-app-signing` (4/4) · `verify-local-wallet` (5/5) |
| **13.3.0 (`AO-13D`)** | Verifier-Gated Task Completion (`TaskVerifierContract`, `VerificationVerdict`, fail-closed `409 VERIFICATION_REQUIRED`), review-gated Skill Studio `verifier.json` linter, recomputed per-action mandate gate (`evaluateRecomputedActionGrant`), `RefusalAndVerdictLedger`, and hash-chained `.agent-os-audit.json` integration | [#417](https://github.com/ronnikc/agent-os-protocol/pull/417) | `npm run verify-verifier-gate` (4/4) · `verify-audit-bundle` (5/5) · `verify-signed-execution` (4/4) |
| **13.4.0 (`AO-13E`)** | Portable secret-free Setup Blueprints (`.agent-os-setup.json` with fail-closed secret & 24-word seed scanner), Ed25519-verified Desktop auto-updater (`checkForVerifiedDesktopUpdate`), zero-account read-only Explore Demo Mode & Panel Welcome/Blueprints modal | [#418](https://github.com/ronnikc/agent-os-protocol/pull/418) | `npm run verify-setup-blueprints` (3/3) · `verify-desktop-packaging` (6/6) · `verify-ui` (24/24) |
| **13.5.0 (`AO-13F`)** | Integrated `verify-phase13-e2e` (5/5), opt-in live Testnet smoke script (`verify-testnet-live`), npm OIDC Trusted Publishing support in `publish-sdk.yml`, 84th bundled skill (`live-wallet-and-verifier-gated-execution`), 7 upgraded specialist agents & docs/website sync | [#419](https://github.com/ronnikc/agent-os-protocol/pull/419) | `npm run verify-phase13-e2e` (5/5) · `verify-sdk-packages` (3/3, 4 SDKs) · `verify-ui` (24/24) · `verify-launch` (58/58) |

---

## Security & Operational Invariants Verified

1. **Mainnet Faucet Fail-Closed Guard:** `requestTestnetFaucetDrop()` strictly rejects `network !== 'testnet'` (`TESTNET_ONLY`).
2. **Zero Lock-In for Chrome Wallet & Remote Lobby Users:** `resolveEffectiveSigningProvider()` routes Desktop/Local `auto` to Chrome Wallet (`/wallet-handoff`) whenever no embedded wallet is set up, honors explicit `chrome-wallet` overrides everywhere, and defaults Remote Lobbies natively to Chrome Wallet / Passkey / WalletConnect v2.
3. **Model Claims Never Self-Certify Completion:** `enforceTaskCompletionGate()` blocks completion (`409 VERIFICATION_REQUIRED`) until every required `TaskVerifierContract` executes with scrubbed child env and passes.
4. **Secret-Free Setup Blueprints & Tamper-Proof Auto-Updates:** `.agent-os-setup.json` blocks API keys, Bearer tokens, private keys, and 24-word seeds fail-closed; `checkForVerifiedDesktopUpdate()` rejects unsigned/tampered Ed25519 `latest.json` manifests fail-closed.
