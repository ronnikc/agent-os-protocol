<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 20 — Open Protocol v1.0 Conformance Standard, Hierarchical Delegation Chains, Enterprise Fleet Kit, Browser Auditor Portal & Polyglot Bridges (`v3.0.0`)

**Status** — **Shipped (`v3.0.0` Milestone)** · Sprints `20.0.0`–`20.5.0` implemented, verified on dual-OS CI (Node + Python + Go + Rust), and merged to `main`.

[Architecture Spec](architecture-spec.md) · [Release Evidence](release-evidence.md) · [Open Protocol & Enterprise Fleet Guide](../open-protocol-and-enterprise-fleet.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Phase 19 plan](../phase-19/README.md) · [Phase 18 plan](../phase-18/README.md)

---

## Release objective

Phases 1–19 (`v2.5.0`–`v2.7.0`) established the sovereign Desktop workstation, unified `ExecutionGovernancePipeline` spine, live npm (`@agent-os-protocol/*`) & PyPI (`agent-os-bridge`) registries, zero-code `agent-os mcp-proxy`, CDP headless browser automation, cohesive live Panel UI + SSE + Pair-Phone QR, SQLite WAL hosted Lobby, Time-Travel Trace Debugger, FinOps Cost Ledger, governed GitHub/Slack/Discord connectors, zero-knowledge E2EE multi-device sync, live `did:ccd:` signed Marketplace registry, and `FacilitatorRouter` + `PllEscrowTransport`.

**Phase 20 (`v3.0.0`) elevates Agent OS Protocol into an open, independently verifiable industry protocol standard and turnkey enterprise autonomous fleet:**

1. **Open Protocol v1.0 Specification & Independent Conformance Suite (`AO-20A`):** Publish canonical RFC-style specifications (`spec/v1/*.md`) and JSON Schemas (Draft 2020-12, `spec/v1/schemas/*.schema.json`) for `DecisionReceipt v1`, `GovernanceAuditBundle v1`, `ComplianceEvidencePack v1`, `TaskVerifierContract v1`, `agent-os-package/v1`, `FederatedAgentCard v1`, and refusal reason codes; ship standalone **`@agent-os-protocol/conformance`** (`npx @agent-os-protocol/conformance`) so any third-party agent framework, facilitator (such as Fizzl), or auditor can verify 100% wire-level interoperability in one command.
2. **Hierarchical Sub-Agent Delegation Chains & Least-Privilege Attenuation (`AO-20B`):** Ship cryptographic **`DelegationChain`** permitting parent agents to delegate strictly narrower subsets of tools, browser origins, spend caps (`childCap <= remainingParentCap`), and TTLs (`childExpiry <= parentExpiry`) up to a human-configured `maxDelegationDepth` (default `2`), with instant **cascading revocation** (`DELEGATION_CHAIN_REVOKED`) and cryptographic root-human attribution in every child audit entry.
3. **Enterprise Fleet Control Plane & Self-Hosted Docker / Helm Kit (`AO-20C`):** Ship turnkey, security-hardened **`deploy/enterprise/`** (rootless multi-stage Dockerfiles, Docker Compose for Lobby + Postgres + Redis + OTel, and `deploy/helm/agent-os-lobby/` Helm Chart with `restricted` PodSecurity, NetworkPolicies, HPA, `/health` & `/metrics`) plus signed **`OrgPolicyDistributor`** pushing org-wide `PolicyRuleSet` baselines, mandatory sandbox tiers, and **`FLEET_EMERGENCY_HALT`** kill-switch while strictly preserving non-custodial local signing.
4. **Zero-Install Browser Auditor Portal & Air-Gapped Enterprise Bundle (`AO-20D`):** Ship standalone client-side **`apps/auditor-portal/`** (works via `file://` or hosted, zero server uploads) letting external legal/compliance auditors drag-and-drop any `.agent-os-audit.json`, EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Pack, `DecisionReceipt`, or CycloneDX 1.5 SBOM for **in-browser WebCrypto (`Ed25519`/`ES256`/`SHA-256`) verification + printable Executive Audit Report**; plus **`agent-os airgap bundle|verify`** packaging offline local-LLM configs, signed packs, schemas, and SBOMs for zero-egress networks.
5. **Cross-Language Governance Bridges (Go + Rust) & Polyglot Conformance (`AO-20E`):** Add zero-dependency **Go (`sdks/go/agentosbridge`)** and minimal **Rust (`sdks/rust/agent-os-bridge`)** governance bridge clients implementing Open Protocol v1.0 (`terms_digest`, `DecisionReceipt` verification, local spend-cap/refusal ledger, offline audit bundle, and Lobby/Panel HTTP client), proving byte-identical digest parity across **TypeScript, Python, Go, and Rust** against the Phase 20 Conformance Suite (Rust verified in `verify-desktop-rust.yml`; Go verified conditionally when `go` is installed + dedicated CI check so `verify-all` stays fast on Node-only machines).
6. **Phase 20 E2E Gate, 94th Bundled Skill & `v3.0.0` Milestone Release (`AO-20F`):** Add deterministic offline `npm run verify-phase20-e2e` (in `verify-all`), add the 94th bundled v1.1.0 skill (`open-protocol-conformance-delegation-chains-and-enterprise-fleet`), upgrade 7 specialist agents, publish `docs/open-protocol-and-enterprise-fleet.md` & `docs/phase-20/release-evidence.md`, and release **`v3.0.0`** across GitHub Releases, npmjs (`@agent-os-protocol/*`), and PyPI (`agent-os-bridge`).

> **Strategic Boundaries Preserved:**
> - **No custom Rust/WASM smart contracts:** Escrow remains **PLL-ready** (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'` + `PllEscrowTransport`) waiting for Concordium's native Protocol-Level Locking upgrade.
> - **Concordium Website ID:** Remains cleanly parked awaiting Concordium's official specification.

---

## Architecture overview

```mermaid
flowchart TB
    STD["20.0 · Open Protocol v1.0 Spec &\nConformance Suite (JSON Schema 2020-12 +\nnpx @agent-os-protocol/conformance)"]
    DEL["20.1 · Hierarchical Sub-Agent\nDelegation Chains\n(Strict Attenuation + Cascading Revocation)"]
    FLT["20.2 · Enterprise Fleet Kit\n(Rootless Docker + Helm Chart +\nSigned Org Policies + Fleet Kill-Switch)"]
    AUD["20.3 · Zero-Install Browser Auditor Portal\n(WebCrypto Offline Verifier + PDF Report)\n& Air-Gap Bundle"]
    SDK["20.4 · Cross-Language Bridges\n(Zero-Dep Go + Minimal Rust Clients\npassing Conformance v1.0)"]

    STD --> DEL & SDK
    DEL --> FLT --> AUD
    SDK --> AUD
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [20.0.0 — Open Protocol v1.0 Spec & Independent Conformance Suite (`AO-20A`)](sprint-20.0.0.md) | `spec/v1/*.md` + JSON Schemas (Draft 2020-12), canonical golden test vectors, standalone `@agent-os-protocol/conformance` runner | `npm run verify-protocol-conformance` · `npm run verify-sdk-packages` |
| [20.1.0 — Hierarchical Sub-Agent Delegation Chains & Attenuation (`AO-20B`)](sprint-20.1.0.md) | `DelegationChain` strict scope/cap/TTL attenuation, `maxDelegationDepth` cap, instant cascading revocation (`DELEGATION_CHAIN_REVOKED`), root-human audit attribution | `npm run verify-delegation-chains` · `npm run verify-mandate-gates` · `npm run verify-execution-spine` |
| [20.2.0 — Enterprise Fleet Control Plane & Self-Hosted Docker / Helm Kit (`AO-20C`)](sprint-20.2.0.md) | Rootless Dockerfiles + Compose + Helm Chart (`deploy/enterprise/`, `deploy/helm/agent-os-lobby/`), signed `OrgPolicyDistributor` + `FLEET_EMERGENCY_HALT` kill-switch | `npm run verify-enterprise-fleet` · `npm run verify-ha-lobby-sso` |
| [20.3.0 — Zero-Install Browser Auditor Portal & Air-Gapped Enterprise Bundle (`AO-20D`)](sprint-20.3.0.md) | Zero-upload WebCrypto `apps/auditor-portal/` (`.agent-os-audit.json`, Compliance Packs, `DecisionReceipt`, CycloneDX SBOM + printable Executive Report), `agent-os airgap bundle\|verify` | `npm run verify-auditor-portal-airgap` · `npm run verify-compliance-packs` |
| [20.4.0 — Cross-Language Governance Bridges (Go + Rust) & Polyglot Conformance (`AO-20E`)](sprint-20.4.0.md) | Zero-dep Go (`sdks/go/agentosbridge`) + minimal Rust (`sdks/rust/agent-os-bridge`) clients passing Open Protocol v1.0 byte-identical digest parity (TS + Python + Go + Rust) | `npm run verify-polyglot-conformance` · `verify-desktop-rust.yml` |
| [20.5.0 — Phase 20 E2E Gate, 94th Bundled Skill & `v3.0.0` Milestone Release (`AO-20F`)](sprint-20.5.0.md) | `verify-phase20-e2e` (in `verify-all`), 94th bundled v1.1.0 skill, 7 specialist agent upgrades, `docs/open-protocol-and-enterprise-fleet.md`, `docs/phase-20/release-evidence.md` → **`v3.0.0`** | `npm run verify-phase20-e2e` · `npm run verify-all` · `npm run verify-launch` |
