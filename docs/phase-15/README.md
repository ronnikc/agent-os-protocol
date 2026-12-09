<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 15 — Federated Cross-Org A2A Economy, Signed Skill Marketplace, Verifier-Gated Escrow & Enterprise Compliance Packs (`v2.3.0`)

**Status** — **Complete (`v2.3.0`)** · Sprints `15.0.0`–`15.5.0` verified and documented ([Release Evidence](release-evidence.md) · [User Guide](../federated-a2a-and-compliance.md)).

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Phase 14 plan](../phase-14/README.md)

---

## Release objective

Phases 1–14 established a self-contained sovereign Desktop workstation, live Concordium Mainnet/Testnet wallet execution, configurable multi-wallet signing, verifier-gated autonomy, multi-user org lobbies with M-of-N approvals, live EUDI OID4VP verification, and always-on background/voice agents.

**Phase 15 (`v2.3.0`) opens Agent OS Protocol into an inter-organizational, cryptographically accountable Agent Economy & Enterprise Ecosystem:**

1. **Federated Cross-Org A2A Discovery & Verifiable Handoffs (`AO-15A`):** Connect independent Lobbies (Org A ↔ Org B) using signed CIS-8004 `did:ccd:` Agent Cards + standard A2A/MCP envelopes: discover external specialist agents, negotiate commercial (`x402`) and privacy (`IEEE 7012 / ePD 5(3)`) terms, attach M-of-N `DecisionReceipt`s, and run cross-org tasks with mutual `TaskVerifierContract` proof and zero internal secret exposure.
2. **Signed Community Skill, Agent & Setup Blueprint Marketplace (`AO-15B`):** Ship a decentralized, cryptographically signed registry where authors sign Skill Packs, Agent Templates, Verifier Packs, and `.agent-os-setup.json` Blueprints with their verified Concordium `did:ccd:` / Passkey identity — with static safety scoring (`validateSkillRecord`), offline signature verification before install, optional x402 paid/tip listings, and a 1-click **Marketplace** browser inside the Desktop & Lobby UI.
3. **Verifier-Gated x402 Escrow & Automated Settlement (`AO-15C`):** Upgrade `@agent-os-protocol/concordium-commerce` escrow into **Verifier-Gated Settlement**: lock CCD/PLT funds when hiring an external agent and release automatically once the mutually agreed `TaskVerifierContract` emits a signed `VerificationVerdict (passed: true)` — or route to M-of-N human dispute resolution backed by tamper-evident `.agent-os-audit.json` evidence.
4. **Enterprise Compliance Packs (EU AI Act / ISO 27001 / SOC 2) & Policy-as-Code / SIEM (`AO-15D`):** Add a 1-click **Regulatory Evidence Pack** generator mapping `DecisionReceipt`s, `VerificationVerdict`s, `CapabilityRefusalRecord`s, EUDI attestations, and `AesirX CMP` consent receipts directly to **EU AI Act (Art. 9/12/14)**, **ISO 27001**, and **SOC 2** controls — plus declarative Policy-as-Code hooks (JSON/Rego) and live OTLP / SIEM streaming (Splunk, Datadog, Sentinel).
5. **Rootless Cross-Platform OS Process Sandbox Tier (`AO-15E`):** Add an opt-in physical OS-level process confinement tier for high-security workspaces — strictly **rootless** across all three desktop OSes (macOS Seatbelt `sandbox-exec`, Windows Job Objects + Restricted Tokens / AppContainer, Linux rootless `bubblewrap`/namespaces) alongside `LocalSnapshotSandbox` and Docker/Podman, preserving zero-CLI Desktop ergonomics.
6. **Phase 15 E2E Gate, 86th Bundled Skill & `v2.3.0` Release (`AO-15F`):** Add deterministic `npm run verify-phase15-e2e` (in `verify-all`), add the 86th bundled v1.1.0 skill (`federated-a2a-escrow-and-compliance-packs`), upgrade specialist agents, sync docs & website, and release **`v2.3.0`**.

---

## Architecture overview

```mermaid
flowchart LR
    FED["15.0 · Federated Cross-Org A2A\n(Org A <-> Org B via CIS-8004 Cards\n+ x402 & IEEE 7012 Negotiation)"]
    MKT["15.1 · Signed Marketplace\n(did:ccd / Passkey Signed Skills,\nAgents, Verifiers & Setup Blueprints)"]
    ESC["15.2 · Verifier-Gated x402 Escrow\n(CCD/PLT Lock -> VerificationVerdict\n-> Auto-Release or M-of-N Dispute)"]
    ENT["15.3 · Enterprise Compliance & SIEM\n(EU AI Act / SOC 2 / ISO 27001 Packs\n+ Policy-as-Code + Live OTLP/SIEM)"]
    ISO["15.4 · Rootless OS Process Sandbox\n(macOS Seatbelt · Win Restricted Token\n· Linux bubblewrap — Zero Root Daemon)"]

    FED --> ESC --> ENT
    MKT --> FED
    ISO --> FED
    ISO --> ENT
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [15.0.0 — Federated Cross-Org A2A Discovery & Verifiable Handoffs (`AO-15A`)](sprint-15.0.0.md) | Signed CIS-8004 `did:ccd:` Agent Card discovery, cross-lobby A2A/MCP envelope transport (SSRF-guarded HTTPS), commercial (`x402`) + consent (`IEEE 7012`) pre-task negotiation, M-of-N `DecisionReceipt` handoff, zero-secret boundary | `npm run verify-federated-a2a` · `npm run verify-identity` · `npm run verify-consent` |
| [15.1.0 — Signed Skill, Agent & Blueprint Marketplace (`AO-15B`)](sprint-15.1.0.md) | Cryptographically signed Marketplace manifests (`agent-os-package/v1`) verified offline via Concordium/Passkey keys, static safety score (`validateSkillRecord`), optional x402 paid/tip unlock, Desktop & Lobby 1-click **Marketplace** browser | `npm run verify-signed-marketplace` · `npm run verify-setup-blueprints` · `npm run verify-ui` |
| [15.2.0 — Verifier-Gated x402 Escrow & Automated Settlement (`AO-15C`)](sprint-15.2.0.md) | `@agent-os-protocol/concordium-commerce` verifier-gated escrow state machine (`locked` → `verifying` → `released` \| `disputed` \| `refunded`), automatic CCD/PLT release on signed `VerificationVerdict`, M-of-N human dispute resolution with `.agent-os-audit.json` evidence | `npm run verify-escrow-settlement` · `npm run verify-receipt-commerce` · `npm run verify-verifier-gate` |
| [15.3.0 — Enterprise Compliance Packs (EU AI Act / ISO 27001 / SOC 2) & Policy-as-Code / SIEM (`AO-15D`)](sprint-15.3.0.md) | One-click Regulatory Evidence Pack exporter + offline control-coverage verifier (EU AI Act Art. 9/12/14, ISO 27001, SOC 2), declarative JSON/Rego Policy-as-Code evaluation hook, live OTLP / SIEM webhook streaming with secret redaction | `npm run verify-compliance-packs` · `npm run verify-audit-bundle` · `npm run verify-security-firewall` |
| [15.4.0 — Rootless Cross-Platform OS Process Sandbox Tier (`AO-15E`)](sprint-15.4.0.md) | Opt-in rootless physical process confinement adapter (`macOS` Seatbelt `sandbox-exec`, `Windows` Job Objects + Restricted Tokens, `Linux` rootless `bubblewrap`/namespaces) with explicit workspace-root & network allowlists + fail-closed fallback diagnostics | `npm run verify-os-sandbox` · `npm run verify-local-sandbox-security` · dual-OS `rust-check` |
| [15.5.0 — Phase 15 E2E Gate, 86th Bundled Skill & `v2.3.0` Release (`AO-15F`)](sprint-15.5.0.md) | `verify-phase15-e2e` (in `verify-all`), `docs/phase-15/release-evidence.md`, `docs/federated-a2a-and-compliance.md`, 86th bundled skill (`federated-a2a-escrow-and-compliance-packs`), specialist agent upgrades, docs/website sync → `v2.3.0` | `npm run verify-phase15-e2e` · `npm run verify-all` · `npm run verify-launch` |
