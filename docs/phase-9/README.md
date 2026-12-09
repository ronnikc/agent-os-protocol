<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 9 — Verifiable Governance Plane, External Agent Kit Interop & Panel Runtime Hardening

**Status** — **Complete (`v1.7.0`)** · All Sprints `9.0.0`–`9.5.0` shipped on `main` with dual-OS CI verification.

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Release Evidence](release-evidence.md) · [Phase 8 status](../phase-8/README.md)

---

## Release objective

Releases `v1.1.0`–`v1.6.0` delivered all core vertical pillars (Skill Studio, Multi-Runtime parity, Concordium x402 Facilitator, EUDI/Derived Passkey Identity & Delegations, Compliant Consent Negotiation, Tauri v2 Desktop & Local Sandbox, Living Memory, Durable Live Loops, Offline Local AI & Citation RAG, Prompt-Injection Firewall & FinOps Guard, and complete Panel UI parity). **Phase 9 connects those pillars into a verifiable, interoperable governance & trust control plane and hardens the Local Panel runtime:**

1. **Pre-Commit Request Decision Hooks & Verifiable Operator Receipts (`AO-9A` — Delivered, PR #378).** Canonical `terms_digest` + `DecisionReceipt` v1 envelope (`@agent-os-protocol/protocol-core`), pre-commit hook runner (`AGENT_OS_DECISION_HOOK_URL`, `onRequestDecision`, client-signed `/decide` with `409` TOCTOU guard), unified local approval pipeline, verbatim Requests card rendering + Signed Receipt inspector, and `npm run verify-decision-hooks`.
2. **Native Wallet / Passkey Signing & Offline Receipt Verifier CLI (`AO-9B`).** Wire non-custodial Concordium Account (`concordium-account`) and WebAuthn Derived Passkey (`es256`) receipt verifiers + 1-click **Sign & Approve / Reject** flow inside `requests.js` via `/api/wallet-handoff/*`, plus `agent-os verify-receipt` CLI for offline downstream verification.
3. **Mandate-Aware Policy Gate & Signed Receipts Across All 6 Unified Approval Gates (`AO-9C`).** Extend deterministic `terms_digest` + `DecisionReceipt` + pre-commit hook coverage across all 6 Unified Approvals Inbox gates (`lobby`, `loop`, `skill`, `handoff`, `sandbox`, `finops`) and enforce optional live `mandate_ref` checks via `AgentDelegationManager` (expiry, revocation, allowed actions, spending caps).
4. **External Agent Kit Interop (`AO-9D`).** Add `request_approval` (structured `terms` + `mandate_ref`) and `get_decision_receipt` tools to `LobbyMcpServer`, add SSRF-guarded **signed outbound event webhooks** (`request.decided`, `loop.checkpoint`, `handoff.reviewed`, `task.completed`), and ship a runnable reference replay kit (`examples/verifiable-approvals/`).
5. **Panel Server Modularization, Strict Script Typecheck & Live Smoke Gate (`AO-9E`).** Modularize `agent-os-panel-server.ts` route groups into typed `agent-os/scripts/panel-routes/` modules, add a strict script typecheck (`npm run typecheck-scripts`) wired into CI, add `npm run verify-panel-live` booting the real local Panel server and probing every Phase 6–9 endpoint, and refresh `agent-os/STATE.md` + `CHANGELOG.md`.
6. **Phase 9 E2E Gate, Standalone SDK Exports & `v1.7.0` Release Sync (`AO-9F`).** Add `npm run verify-phase9-e2e` (in `verify-all`), verify clean standalone ESM/type exports for `@agent-os-protocol/protocol-core` & `@agent-os-protocol/lobby-client`, publish `docs/phase-9/release-evidence.md`, sync `README.md`, `docs/`, and `apps/website/index.html`, and prepare `v1.7.0`.

---

## Architecture overview

```mermaid
flowchart TB
    subgraph S90["9.0 · Pre-Commit Decision Hooks (Delivered · PR #378)"]
        TD["Canonical terms_digest + DecisionReceipt v1"]
        HK["Loopback/HTTPS Hook · onRequestDecision · /decide"]
    end

    subgraph S91["9.1 · Wallet/Passkey Signing & Offline Verifier"]
        WH["requests.js Sign & Decide (Wallet Handoff / ES256)"]
        CV["verifyDecisionReceiptConcordium / ES256 / Ed25519"]
        CLI["agent-os verify-receipt CLI"]
    end

    subgraph S92["9.2 · Mandate Gate & All 6 Unified Gates"]
        MG["Mandate Policy Gate (AgentDelegationManager)"]
        UG["Signed Receipts for Lobby · Loop · Skill · Handoff · Sandbox · FinOps"]
    end

    subgraph S93["9.3 · External Agent Kit Interop"]
        MCP["LobbyMcpServer: request_approval & get_decision_receipt"]
        OW["Signed Outbound Event Webhooks"]
        EX["examples/verifiable-approvals/"]
    end

    subgraph S94["9.4 · Panel Modularization & Live Gate"]
        PR["agent-os/scripts/panel-routes/*"]
        TC["npm run typecheck-scripts + verify-panel-live"]
    end

    TD --> HK --> WH --> CV --> CLI
    HK --> MG --> UG
    MCP --> HK --> OW --> EX
    PR --> TC
```

---

## Sprints & verification gates

| Sprint | Status | Scope | Verification Gate |
| :--- | :--- | :--- | :--- |
| [9.0.0 — Pre-Commit Request Decision Hooks (`AO-9A`)](sprint-9.0.0.md) | **Delivered (`PR #378`, `e2e8593`)** | Canonical `terms_digest`, `DecisionReceipt` v1, loopback/HTTPS hook, programmatic hook, client-signed `/decide`, verbatim Requests UI, unified local pipeline | `npm run verify-decision-hooks` (6/6) |
| [9.1.0 — Wallet/Passkey Signing & Verifier CLI (`AO-9B`)](sprint-9.1.0.md) | Active | `verifyDecisionReceiptEs256` & `verifyDecisionReceiptConcordium`, Requests card Wallet/Passkey Sign & Decide UX, `agent-os verify-receipt` CLI | `npm run verify-decision-hooks` · `npm run verify-ui` |
| [9.2.0 — Mandate Policy Gate & All 6 Unified Gates (`AO-9C`)](sprint-9.2.0.md) | Planned | Unified `terms_digest` + `DecisionReceipt` across all 6 approval gates + live `mandate_ref` enforcement via `AgentDelegationManager` | `npm run verify-approvals-inbox` · `npm run verify-mandate-gates` |
| [9.3.0 — External Agent Kit Interop (`AO-9D`)](sprint-9.3.0.md) | Planned | MCP `request_approval` / `get_decision_receipt` tools, signed outbound event webhooks, `examples/verifiable-approvals/` replay kit | `npm run verify-interop` · `npm run verify-lobby` |
| [9.4.0 — Panel Modularization & Live Smoke Gate (`AO-9E`)](sprint-9.4.0.md) | Planned | Extract `panel-routes/*`, strict `typecheck-scripts`, `verify-panel-live` booting & probing all Phase 6–9 routes, refresh `STATE.md` | `npm run typecheck-scripts` · `npm run verify-panel-live` |
| [9.5.0 — Phase 9 E2E Gate, SDK Exports & `v1.7.0` (`AO-9F`)](sprint-9.5.0.md) | Planned | `verify-phase9-e2e` (in `verify-all`), clean SDK export checks, `docs/phase-9/release-evidence.md`, README/docs/website sync → `v1.7.0` | `npm run verify-phase9-e2e` · `npm run verify-all` |
