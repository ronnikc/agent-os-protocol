<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 17 Release Evidence (`v2.5.0`)

**Status:** Complete · All Phase 17 sprints (`17.0.0`–`17.5.0`) verified offline across Ubuntu & Windows CI with zero Node 20 GitHub Actions deprecation warnings, plus live Concordium Testnet & Mainnet Fizzl facilitator rehearsal.

---

## Sprint Delivery & Verification Matrix

| Sprint | Deliverable | Verification Gate(s) | Result |
| :--- | :--- | :--- | :--- |
| **17.0.0 (`AO-17A`)** | Live Desktop Panel `/api/compliance/*` & `/api/escrow/*` routes, Remote Lobby `/api/v1/agent-lobby/:id/companion/{pair,claim,approvals,cosign}` routes, interactive `companion.html` live API wiring | `verify-phase17-ui-wiring` (4/4), `verify-panel-live` (15/15), `verify-ui` (24/24) | **PASS** (PR #444) |
| **17.1.0 (`AO-17B`)** | 5th public standalone SDK `@agent-os-protocol/governance-bridge` (`AgentOsGovernanceBridge`, `wrapGovernedTool`) + zero-dependency Python 3.10+ thin client `sdks/python/agent_os_bridge/` (`dependencies = []`) | `verify-governance-bridge` (4/4 incl. live Python runtime), `verify-sdk-packages` (3/3 across all 5 SDKs), `verify-interop` (3/3) | **PASS** (PR #445) |
| **17.2.0 (`AO-17C`)** | Policy-scoped `@agent-os/browser-tools` (`PolicyScopedBrowserSession` origin allowlist + SSRF block, DOM secret/PII redaction + prompt-injection defanging, human `DecisionReceipt` mutation gate, `runBrowserAssertVerifier()` `browser-assert` verdict) | `verify-browser-sandbox` (4/4), `verify-security-firewall` (4/4) | **PASS** (PR #446) |
| **17.3.0 (`AO-17D`)** | Protocol-level Concordium escrow 32-byte commitment & `a0e5` transfer memo encoders ([escrow-contract-spec.ts](../../packages/concordium-commerce/src/escrow-contract-spec.ts), zero custom smart contracts — waiting for Concordium PLL), Frits (Fizzl) HTTP-200 `errorReason` (`seller_fee_credit_needed` / `*_limit`) & `items[]` reconciliation hardening, read-only `probe-public-services.mjs` `fizzl-testnet` / `fizzl-mainnet` reachability targets & opt-in read-only dry-run `verify-testnet-escrow-live` | `verify-escrow-contract-spec` (4/4), `verify-escrow-settlement` (3/3), `verify-marketplace-reputation` (4/4), read-only Fizzl Testnet & Mainnet probes (`ok: true`) | **PASS** (PR #447) |
| **17.4.0 (`AO-17E`)** | Transitive `npm audit` remediation (`cross-spawn` critical & `minimatch` low cleared + workspace `ws` `^8.23.1`), all 5 GitHub Actions workflows upgraded to native Node 24 (`checkout@v7`, `setup-node@v7`, `upload-artifact@v7`, `download-artifact@v8`, `attest-build-provenance@v4`), zero-dependency CycloneDX 1.5 SBOM (`scripts/generate-sbom.mjs`), `verify-chaos-resilience` | `verify-chaos-resilience` (5/5), `verify-desktop-packaging` (6/6), `verify-hosted` (61/61), dual-OS `verify` + `rust-check` (zero Node 20 warnings) | **PASS** (PR #448) |
| **17.5.0 (`AO-17F`)** | Integrated offline `verify-phase17-e2e` (4/4), 88th bundled v1.1.0 skill (`universal-governance-bridge-browser-sandbox-and-live-cockpit`), 7 specialist agent upgrades, External Agent Bridge & Browser Sandbox guide, docs & website catalog sync | `verify-phase17-e2e` (4/4), `verify-launch` (58/58), `verify-ui` (24/24), `verify-sdk-packages` (3/3 — 5 SDKs), `verify-all` | **PASS** (PR #450) |

---

## Read-Only Reachability & Facilitator Verification Snapshot (Fizzl — 2026-12-08)

> **Scope note:** The probes below are strictly read-only `GET /supported` and `GET /transactions.json` reachability checks (zero on-chain escrow txs submitted; 0 CCD spent). Agent OS intentionally avoids deploying custom Rust/WASM smart contracts and waits for Concordium's Protocol-Level Locking (PLL) upgrade for native on-chain escrow locks. Independently, Fizzl confirmed running `v2.5.0`'s `FacilitatorRegistry` directly against both live facilitators: presets resolve, payments reconcile against `/transactions.json`, and every HTTP-200 sponsorship-cap refusal maps to the right fallback.

- **Fizzl Testnet (`https://ccd-facilitator.fizzl.eu`):** `GET /supported` HTTP 200 · CAIP-2 `ccd:4221332d34e1694168c2a0c0b3fd0f27` · `feePayer: 4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6` · `operator.name: Fizzl` · `sponsorshipCaps: { daily: 50, perBuyerDaily: 10 }` · `/transactions.json` reachable (50 entries).
- **Fizzl Mainnet (`https://checkout.fizzl.eu`):** `GET /supported` HTTP 200 · CAIP-2 `ccd:9dd9ca4d19e9393877d2c44b70f89acb` · `feePayer: 4HxSuKYFJw4wZaDFt3buyTTX7kogz3SxWTnXwvBDAHbq9poqQJ` · `operator.name: Fizzl` · `sponsorshipCaps: { daily: 25, perBuyerDaily: 10, perSellerDailyFree: 3, feesUrl: https://checkout.fizzl.eu/fees?payTo= }` · `/transactions.json` reachable (50 entries).

---

## Security & Non-Custodial Invariants Confirmed

- **Zero private keys or raw PII** in `@agent-os-protocol/governance-bridge`, `sdks/python/agent_os_bridge`, `@agent-os/browser-tools` DOM snapshots, Concordium escrow payloads, CycloneDX SBOMs, or SIEM/Compliance exports.
- **Strictly fail-closed mutation & approval gates:** unapproved external tool calls, unapproved browser form submissions (`BROWSER_MUTATION_RECEIPT_REQUIRED`), SSRF/metadata browser targets (`BROWSER_SSRF_BLOCKED`), and non-passing escrow releases all fail closed.
- **5 Public Standalone SDKs verified in clean Node ESM + `npm pack --dry-run`:** `@agent-os-protocol/protocol-core`, `@agent-os-protocol/lobby-client`, `@agent-os-protocol/concordium-commerce`, `@agent-os-protocol/local-wallet`, `@agent-os-protocol/governance-bridge`.
