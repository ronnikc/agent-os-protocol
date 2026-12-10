<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 23 — Enterprise Workload Identity Federation (WAG), Deterministic Multi-Pass Security Auditing & Open Protocol v1.1 Interop (`v3.3.0`)

**Status** — **Implemented on `main` (Ready for `v3.3.0` Release)** · Sprints `23.0.0`–`23.5.0` implemented and verified end-to-end across dual-OS CI. See [Release Evidence](release-evidence.md) and [Workload Identity & Security Audit Guide](../workload-identity-and-security-audit.md).

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Phase 22 plan](../phase-22/README.md) · [Phase 21 plan](../phase-21/README.md)

---

## Release objective

Phase 22 (`v3.2.0`) shipped unhobbled model-capability-aware adaptive harnesses (including Gemini 4 `Neon`/`Carbon`/`Hydrogen`), the Automated Harness Ablation Lab (`agent-os eval ablate`), EU Regulation 2024/886 Verification of Payee (`VoP`) with live PayOnce VoP + non-custodial `payable_registry_v3` contract interop (`<10115,0>` Mainnet / `<13172,0>` Testnet) and live Fizzl `x402-doctor.fizzl.eu` badge/seller checks, the 42-attack continuous adversarial scoreboard (`0/1,000` false greens), optional Hybrid Post-Quantum ML-DSA-65/SLH-DSA co-signed receipts, and the zero-wallet WebCrypto `/try/` tour.

**Phase 23 (`v3.3.0`) bridges Agent OS Protocol natively into enterprise OAuth workload identity federation, replaces prompt-only security checklists with a deterministic multi-pass audit harness, and locks WAG + PQ + VoP into Open Protocol v1.1:**

1. **WAG Verifier & Governance Bridge Token Endpoint (`AO-23A`):** Implement the IETF Workload Authorization Grant (`draft-carleton-workload-authz-grant`, `typ: "oauth-wag+jwt"`) and MCP `ext-auth` Workload Identity Federation verifier inside `@agent-os-protocol/protocol-core`, `@agent-os-protocol/governance-bridge` (`mcp-proxy.ts`), and `@agent-os/lobby-server`. Expose RFC 8414 `/.well-known/oauth-authorization-server` (`authorization_grant_profiles_supported: ["urn:ietf:params:oauth:grant-profile:wag"]`) and `POST /oauth/token` so external agent platforms and enterprise IdP workloads plug straight into Agent OS policy gates, FinOps budgets, human `DecisionReceipt` workflows, and tamper-evident audit bundles with zero custom glue.
2. **Agent OS as a WAG Issuer & Keyless MCP Client (`AO-23B`):** Publish `/.well-known/jwks.json` and mint short-lived `oauth-wag+jwt` assertions from Agent OS’s stable cryptographic agent identities (`agentDid` + workspace `tenant` + optional `delegation_digest` / `receipt_digest` claims). Wire automatic MCP `ext-auth` RFC 7523 token exchange into Agent OS’s outbound MCP client and `agent-os doctor --wag` so Agent OS agents connect keyless to WAG-enabled enterprise MCP servers with zero long-lived static API keys.
3. **Deterministic Multi-Pass Security Audit Harness (`AO-23C`):** Ship `agent-os audit code` (`--diff <base>` / `--incremental` / `--full` / `--threat-model THREAT_MODEL.md`) — a code-orchestrated, read-only, zero-network-egress audit pipeline running inside the OS sandbox: **Deterministic Plan & Budget Estimate → Unit Chunking & Context-Matched Bug-Class Routing → 2-Pass Unit Review (present data flow + missing invariants) → Cross-Unit Lead Stitching → Independent Falsification Checker (`confirmed` / `disproved` / `unclear`) → Primitive Chaining & Invariant-First Report**. Add a root `THREAT_MODEL.md` and modernize `security-and-hardening/SKILL.md` for our real TypeScript/SQLite/Rust stack.
4. **Empirical Security Recall Benchmark & Governed Invariant Patch Verifier (`AO-23D`):** Add `agent-os eval security-recall` powered by a curated regression suite of real pre-fix vulnerabilities (including `agent-os/sub-agents/security/lessons/` + multi-file SSRF, auth-bypass, TOCTOU, signature-forgery, and primitive-chain fixtures) integrated with `agent-os eval ablate` (`SECURITY_RECALL_REGRESSION_BLOCKED`), plus a sandboxed **Invariant Patch Proposer** verifying red-before / green-after and requiring a human `DecisionReceipt` before any PR/merge (`PATCH_WEAKENS_SECURITY_GATE`).
5. **Open Protocol v1.1 Additive Conformance & Live Commerce UX (`AO-23E`):** Publish backward-compatible `spec/v1.1/` additive schemas & golden vectors covering **WAG identity binding**, **Hybrid Post-Quantum (`ML-DSA-65`) co-signatures**, and **EU VoP / PayOnce `CLOSE_MATCH` `DecisionReceipt` terms** inside `@agent-os-protocol/conformance` (verified across TypeScript, Python, Go, and Rust); wire non-custodial PayOnce `acknowledge_payee` / `pay_ccd` signing directly into the Desktop Panel & local Concordium vault; prepare a clean schema-ready adapter slot for live facilitator delivery-hash Merkle feeds (`GET /delivery/:tx`) once live; and expose Panel Control Plane cards for `/api/ops/wag-identities` and `/api/ops/code-audit/latest`.
6. **Phase 23 E2E Gate, 97th Bundled Skill, Specialist Upgrades & `v3.3.0` Release (`AO-23F`):** Ship deterministic offline `npm run verify-phase23-e2e`, reproducible WAG + multi-pass security audit benchmarks, the 97th bundled v1.1.0 skill (`workload-authz-grant-and-deterministic-security-audit`), specialist agent upgrades (`security`, `code-review`, `backend`, `infrastructure`, `commerce`, `qa`), docs, and website/news sync.

> **Strategic Boundaries Preserved:**
> - **Non-Custodial Human Authority:** WAG authenticates *workloads*; it can **never** replace a human-signed `DecisionReceipt` for destructive mutations, spend approval, or `CLOSE_MATCH` payees (`WAG_CANNOT_REPLACE_HUMAN_RECEIPT`).
> - **No Custom Rust/WASM Smart Contracts Authored by Agent OS:** Concordium escrow remains **PLL-ready** (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`); on-chain Payee Book interop targets third-party deployed `payable_registry_v3` contracts via non-custodial user wallet signing.
> - **Zero Unverified Live Claims:** External delivery-hash endpoints stay clearly flagged as schema-ready until live upstream endpoints are verified.
> - **Concordium Website ID:** Remains parked awaiting Concordium’s official specification.

---

## Architecture overview

```mermaid
flowchart TB
    EXT["External Agent Platforms & Enterprise IdPs\n(WAG Issuers · RFC 7523 oauth-wag+jwt)"]
    WAGV["WAG Verifier & Token Endpoint (23.0)\n(RFC 8414 · JWKS · jti Anti-Replay)"]
    WAGI["Agent OS WAG Issuer & Keyless MCP Client (23.1)\n(agentDid sub · /.well-known/jwks.json · ext-auth)"]
    SPINE["Immutable Governance Spine\n(Mandate / DelegationChain / DecisionReceipt / VoP / AuditBundle)"]
    AUDIT["Deterministic Multi-Pass Security Audit Harness (23.2–23.3)\n(Plan -> 2-Pass Unit -> Cross-Unit -> Falsifier -> Chain -> Recall Eval)"]
    CONF["Open Protocol v1.1 Conformance & Panel UX (23.4–23.5)\n(TS/Py/Go/Rust Vectors · PayOnce Vault UX · Control Plane)"]

    EXT -- "oauth-wag+jwt" --> WAGV
    WAGV -- "(iss, sub, tenant) attribution" --> SPINE
    SPINE --> WAGI
    SPINE --> AUDIT
    SPINE --> CONF
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [23.0.0 — WAG Verifier & Governance Bridge Token Endpoint (`AO-23A`)](sprint-23.0.0.md) | `workload-authz-grant.ts` (`oauth-wag+jwt` ES256/EdDSA verifier, SSRF-guarded JWKS, `jti` anti-replay), `wag-token-endpoint.ts` (RFC 8414 + `POST /oauth/token`), `ExecutionGovernancePipeline` `(iss, sub, tenant)` audit attribution | `npm run verify-wag-verifier` · `npm run verify-mcp-proxy` |
| [23.1.0 — Agent OS WAG Issuer & Keyless MCP Client (`AO-23B`)](sprint-23.1.0.md) | Local/Lobby `/.well-known/jwks.json` + short-lived `oauth-wag+jwt` minter (`agentDid` + `tenant` + optional `delegation_digest`/`receipt_digest`), outbound MCP `ext-auth` token exchange, `agent-os doctor --wag` | `npm run verify-wag-issuer` · `npm run verify-execution-spine` |
| [23.2.0 — Deterministic Multi-Pass Security Audit Harness (`AO-23C`)](sprint-23.2.0.md) | `security-audit-harness.ts` (`agent-os audit code --diff\|--incremental\|--full`), 2-pass unit review + cross-unit stitcher + independent falsifier (`confirmed`/`disproved`/`unclear`) + primitive chaining + OS sandbox execution + `THREAT_MODEL.md` + refreshed `security-and-hardening/SKILL.md` | `npm run verify-code-audit-harness` · `npm run verify-attack-catalogue` |
| [23.3.0 — Empirical Security Recall Benchmark & Governed Patch Verifier (`AO-23D`)](sprint-23.3.0.md) | `security-recall-benchmark.ts` (`agent-os eval security-recall`) wired into `agent-os eval ablate` (`SECURITY_RECALL_REGRESSION_BLOCKED`), sandboxed invariant patch proposer (`red -> green`, human `DecisionReceipt` gate, `PATCH_WEAKENS_SECURITY_GATE`) | `npm run verify-security-recall` · `npm run verify-eval-ablation` |
| [23.4.0 — Open Protocol v1.1 Additive Conformance & Live Commerce UX (`AO-23E`)](sprint-23.4.0.md) | `spec/v1.1/` additive schemas + golden vectors (WAG + Hybrid PQ + VoP) across TS/Python/Go/Rust, non-custodial PayOnce Panel/Vault signing UX, live delivery-hash ready hook, Panel `/api/ops/{wag-identities,code-audit/latest}` cards | `npm run verify-protocol-conformance` · `npm run verify-polyglot-conformance` · `npm run verify-payee-vop-and-delivery` |
| [23.5.0 — Phase 23 E2E Gate, 97th Skill, Specialist Upgrades & `v3.3.0` Release (`AO-23F`)](sprint-23.5.0.md) | `verify-phase23-e2e`, reproducible WAG & audit benchmarks, 97th bundled v1.1.0 skill, 6 specialist upgrades, `docs/workload-identity-and-security-audit.md`, website & `v3.3.0` news sync | `npm run verify-phase23-e2e` · `npm run verify-all` · `npm run verify-launch` · `npm run verify-ui` |
