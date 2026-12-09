<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 10 — End-to-End Cryptographic Execution Chain, Verifiable Audit Bundles & Publishable SDKs

**Status** — **Complete (`v1.8.0`)** · Sprints `10.0.0`–`10.5.0` delivered and verified.

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Release Evidence](release-evidence.md) · [Phase 9 status](../phase-9/README.md)

---

## Release objective

Phases 1–9 shipped the complete local/desktop/swarm orchestration stack and landed the Verifiable Governance Plane (`DecisionReceipt` v1, pre-commit decision hooks, Mandate Policy Gates, 13-tool Lobby MCP, and signed outbound webhooks). **Phase 10 closes the end-to-end cryptographic loop across those existing pillars:**

1. **Interactive Non-Custodial Signing & Receipt Ledger UI (`AO-10A`).** Upgrade `GET /wallet-handoff` into a live, CSP-hardened signing page supporting Concordium Browser Wallet (`window.concordium`) and WebCrypto/Passkey `ES256` over `canonicalDecisionReceiptBytes`, and add a filterable **Verifiable Receipt Ledger** panel in `requests.js` across all 6 Unified Approvals gates.
2. **Receipt-Gated x402 Commerce & On-Chain Memo Binding (`AO-10B`).** Connect `DecisionReceipt` directly to `@agent-os-protocol/concordium-commerce` (`createReceiptGatedAuthorization()`) so x402 payment authorization fails closed without a verified operator receipt matching the exact quote + terms, and bind `decisionReceiptDigest` into `PaymentReceipt` / Concordium transfer memo hashes.
3. **Fail-Closed Signed Execution for Loops & Sandbox + SQLite WAL Local Lobby (`AO-10C`).** Add opt-in strict enforcement (`AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`) requiring a verified `DecisionReceipt` matching the exact checkpoint/diff `terms_digest` before Loop checkpoint resume or Local Sandbox diff apply, and upgrade Local Panel storage to `SqliteLobbyStore` WAL mode with automatic migration from legacy JSON state.
4. **Tamper-Evident Governance Audit Bundles & OTel Receipt Attribution (`AO-10D`).** Add `exportGovernanceAuditBundle()` / `verifyGovernanceAuditBundle()` (`@agent-os-protocol/protocol-core`), `agent-os audit export|verify` CLI, Ops Cockpit 1-click export (`GET /api/ops/audit-bundle`), and `decision_receipt.payload_digest` + `terms_digest` attributes on OTel trace spans.
5. **Publishable Standalone SDK Packages & Panel Modularization Wave 2 (`AO-10E`).** Ship clean ESM + `.d.ts` `dist/` exports for `@agent-os-protocol/protocol-core`, `@agent-os-protocol/lobby-client`, and `@agent-os-protocol/concordium-commerce` verified via `npm run verify-sdk-packages` (`npm pack --dry-run` + out-of-repo ESM import), and extract Files, Apps, Ops, and Wallet Handoff routes out of `agent-os-panel-server.ts` into strictly typechecked `agent-os/scripts/panel-routes/*`.
6. **Phase 10 E2E Gate, Docs/Website Sync & `v1.8.0` Release (`AO-10F`).** Add `npm run verify-phase10-e2e` (in `verify-all`), publish `docs/phase-10/release-evidence.md`, synchronize `README.md`, `docs/`, `CLAUDE.md`, `CHANGELOG.md`, and `apps/website/index.html`, and cut `v1.8.0`.

---

## Architecture overview

```mermaid
flowchart LR
    WH["10.0 · Interactive /wallet-handoff\n(Concordium Wallet / ES256 Passkey)\n& Receipt Ledger UI"]
    X402["10.1 · Receipt-Gated x402 Commerce\nDecisionReceipt -> PaymentReceipt Memo"]
    EXEC["10.2 · Signed Loop & Sandbox Gates\n+ SQLite WAL Local Lobby"]
    AUD["10.3 · Governance Audit Bundles\n(agent-os audit export/verify + OTel)"]
    SDK["10.4 · Publishable Standalone SDKs\n& Panel Modularization Wave 2"]

    WH --> X402 --> AUD
    WH --> EXEC --> AUD
    AUD --> SDK
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [10.0.0 — Interactive Signing UX & Receipt Ledger UI (`AO-10A`)](sprint-10.0.0.md) | Live `/wallet-handoff` Concordium Wallet & ES256 WebCrypto signing + `requests.js` Verifiable Receipt Ledger | `npm run verify-ui` · `npm run verify-decision-hooks` · `npm run verify-panel-live` |
| [10.1.0 — Receipt-Gated x402 Commerce & Memo Binding (`AO-10B`)](sprint-10.1.0.md) | `createReceiptGatedAuthorization()` + `PaymentReceipt.decisionReceiptDigest` on-chain memo binding | `npm run verify-receipt-commerce` · `npm run verify-commerce` |
| [10.2.0 — Signed Execution & SQLite WAL Local Lobby (`AO-10C`)](sprint-10.2.0.md) | `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1` for Loop checkpoints & Sandbox apply + `SqliteLobbyStore` local panel store with JSON migration | `npm run verify-signed-execution` · `npm run verify-loop-live` |
| [10.3.0 — Tamper-Evident Audit Bundles & OTel Attribution (`AO-10D`)](sprint-10.3.0.md) | `exportGovernanceAuditBundle()` / `verifyGovernanceAuditBundle()`, `agent-os audit export|verify`, Ops Cockpit `/api/ops/audit-bundle`, OTel receipt spans | `npm run verify-audit-bundle` · `npm run verify-phase7-e2e` |
| [10.4.0 — Publishable SDKs & Panel Modularization Wave 2 (`AO-10E`)](sprint-10.4.0.md) | Compiled ESM + `.d.ts` exports for `protocol-core`, `lobby-client`, `concordium-commerce` (`verify-sdk-packages`), extract `files`/`apps`/`ops`/`wallet-handoff` routes | `npm run verify-sdk-packages` · `npm run typecheck-scripts` · `npm run verify-panel-live` |
| [10.5.0 — Phase 10 E2E Gate, Docs/Website Sync & `v1.8.0` (`AO-10F`)](sprint-10.5.0.md) | `verify-phase10-e2e` (in `verify-all`), `docs/phase-10/release-evidence.md`, full docs/website sync → `v1.8.0` | `npm run verify-phase10-e2e` · `npm run verify-all` |
