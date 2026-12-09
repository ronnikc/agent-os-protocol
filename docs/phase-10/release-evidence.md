<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 10 Release Evidence (`v1.8.0`)

**Status:** Complete · **Date:** 2026-12-07 · **Target Release:** `v1.8.0`

## Delivered Sprints & Pull Requests

| Sprint | Code | PR | Delivered Capabilities |
| :--- | :--- | :--- | :--- |
| **Phase 10 Specs** | — | [#387](https://github.com/ronnikc/agent-os-protocol/pull/387) | Architecture spec, risk & gaps register (`R10-01`–`R10-05`), and sprint specs `10.0.0`–`10.5.0` |
| **10.0.0** | `AO-10A` | [#388](https://github.com/ronnikc/agent-os-protocol/pull/388) | CSP-hardened interactive `/wallet-handoff` signing page (Concordium Browser Wallet + ES256 WebCrypto passkey, XSS-safe DOM `textContent` rendering) + `requests.js` Verifiable Receipt Ledger UI with source filters & 1-click JSON download |
| **10.1.0** | `AO-10B` | [#389](https://github.com/ronnikc/agent-os-protocol/pull/389) | `PaymentReceipt.decisionReceiptDigest` on-chain memo binding + `computeCommerceQuoteTermsDigest()` & `createReceiptGatedAuthorization()` fail-closed x402 authorization across Ed25519, ES256, and Concordium account receipts |
| **10.2.0** | `AO-10C` | [#390](https://github.com/ronnikc/agent-os-protocol/pull/390) | `verifySignedExecutionGate()` enforcing `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1` fail-closed on Loop checkpoint approval & Local Sandbox apply + `SqliteLobbyStore` WAL `lobby_requests` table & lossless `migrateJsonLobbyToSqlite()` auto-migration in Local Panel |
| **10.3.0** | `AO-10D` | [#391](https://github.com/ronnikc/agent-os-protocol/pull/391) | Secret-free, SHA-256 hash-chained `.agent-os-audit.json` Governance Audit Bundles (`exportGovernanceAuditBundle` / `verifyGovernanceAuditBundle`), `agent-os audit export|verify` CLI, Ops Cockpit `GET /api/ops/audit-bundle` export button, and OTel `agent_os.decision_receipt.*` span attribution |
| **10.4.0** | `AO-10E` | [#392](https://github.com/ronnikc/agent-os-protocol/pull/392) | Publishable compiled ESM + `.d.ts` standalone SDK packages (`@agent-os-protocol/protocol-core`, `@agent-os-protocol/lobby-client`, `@agent-os-protocol/concordium-commerce`, `npm run build-sdk`, `verify-sdk-packages`) + Wave 2 Panel route extraction (`apps-routes.ts`, `ops-routes.ts`, `files-routes.ts`) fixing pre-existing `FileScopeLease.scopes` & `GoalBlackboard` bugs |
| **10.5.0** | `AO-10F` | This sprint | Integrated `verify-phase10-e2e` (5/5), updated bundled agents (9 specialists) & skills (`verifiable-decision-receipts`, `governance-audit-bundles` + 5 enriched core skills → 81 total), release evidence, and docs/website sync for `v1.8.0` |

## Verification Gate Summary

All Phase 10 verification gates are wired into `npm run verify-all` and run on both `ubuntu-latest` and `windows-latest` in `.github/workflows/verify.yml`:

- `npm run build-sdk` (`tsc -b`): **Pass** (all 18 workspace packages compiled cleanly to `dist/`)
- `npm run typecheck-scripts`: **Pass** (strict `tsc` over `panel-routes/*`, CLIs, examples, and Phase 9–10 verify scripts)
- `npm run verify-panel-live`: **15/15 Pass** (includes `/wallet-handoff` CSP/XSS & canonical `receipt_payload` smoke test)
- `npm run verify-receipt-commerce`: **5/5 Pass** (Ed25519, ES256, `concordium-account`, on-chain memo binding, zero signer release on swapped refundability/amount/payee)
- `npm run verify-signed-execution`: **4/4 Pass** (SQLite WAL `LobbyRequest` persistence, lossless JSON migration, live Panel `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1` Loop & Sandbox fail-closed checks)
- `npm run verify-audit-bundle`: **5/5 Pass** (secret stripping, hash-chain integrity, tamper rejection, OTel spans, `agent-os audit export|verify` CLI, live Panel endpoints)
- `npm run verify-sdk-packages`: **2/2 Pass** (standalone compiled `dist/index.js` + `dist/index.d.ts` imported and executed in isolated plain `node` ESM outside repo cwd)
- `npm run verify-phase10-e2e`: **5/5 Pass** (full integrated cryptographic execution chain end-to-end)
- `npm run verify-ui`: **24/24 Pass**
- `npm run verify-launch`: **Pass**
